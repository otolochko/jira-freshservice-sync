import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase, NotificationsUnreadableError } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import type { NotificationChannel, OpsgenieRegion } from '../types/index.js';

/** JFSHD-113: Teams Workflows (Adaptive Card) and Opsgenie / JSM Operations alert destinations. */

const KEY = 'abcd1234-ef56-7890-abcd-ef1234567890';
const TEAMS_URLS = [
  'https://prod-27.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=SECRET',
  'https://default0123.ab.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?api-version=1&sig=SECRET'
];
const REGION_URLS: Record<OpsgenieRegion, string> = {
  US: 'https://api.opsgenie.com/v2/alerts',
  EU: 'https://api.eu.opsgenie.com/v2/alerts',
  JSM: 'https://api.atlassian.com/jsm/ops/integration/v2/alerts'
};
const details = { title: 'Jira ABC-1 Sync Failure', message: 'Failed to synchronize ABC-1.', entityKey: 'ABC-1', triggerSource: 'POLLING', error: 'Request failed with status code 500', permanent: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 as const }];

interface Call { url: string; body: any; options: any }

function setup(destination: { channel: NotificationChannel; webhookUrl?: string; apiKey?: string; opsgenieRegion?: OpsgenieRegion; notifyOnPermanentFailOnly?: boolean }, fail = false) {
  let record: any = { id: 'd1', name: 'D', createdAt: '', updatedAt: '', enabled: true, webhookUrl: '', notifyOnFailure: true, notifyOnPermanentFailOnly: true, ...destination };
  const db: any = { getNotifications: () => [record] };
  const calls: Call[] = [];
  const post = async (url: string, body: any, options: any) => {
    if (fail) throw new Error(`failed ${url} ${JSON.stringify(options?.headers)}`);
    calls.push({ url, body, options });
    return { status: 200 };
  };
  return { service: new AlertService(db, { resolve: resolvePublic, post }), calls, change: (patch: object) => { record = { ...record, ...patch }; } };
}

test('Teams Workflow failure alert posts an Adaptive Card 1.4 envelope to a Power Automate URL', async () => {
  for (const webhookUrl of TEAMS_URLS) {
    const f = setup({ channel: 'TEAMS_WORKFLOW', webhookUrl });
    assert.equal(await f.service.sendFailureAlert(details), true);
    await tick();
    assert.equal(f.calls.length, 1, webhookUrl);
    assert.equal(f.calls[0].url, webhookUrl);
    assert.equal(f.calls[0].options.maxRedirects, 0);
    const { body } = f.calls[0];
    assert.equal(body.type, 'message');
    assert.equal(body.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
    assert.equal(body.attachments[0].contentUrl, null);
    const card = body.attachments[0].content;
    assert.equal(card.type, 'AdaptiveCard');
    assert.equal(card.version, '1.4');
    assert.deepEqual(card.msteams, { width: 'Full' });
    assert.equal(card.body[0].text, `🚨 ${details.title}`);
    assert.equal(card.body[0].color, 'Attention');
    assert.equal(card.body[1].text, details.message);
    assert.deepEqual(card.body[2].facts.slice(0, 2), [{ title: 'Entity', value: 'ABC-1' }, { title: 'Source', value: 'POLLING' }]);
    assert.equal(card.body[2].facts[2].title, 'Time');
    assert.equal(card.body[3].text, details.error);
    assert.equal(card.body[3].fontType, 'Monospace');
  }
});

test('Teams Workflow clips a huge message and error and falls back for missing facts', async () => {
  const f = setup({ channel: 'TEAMS_WORKFLOW', webhookUrl: TEAMS_URLS[0] });
  await f.service.sendFailureAlert({ title: 'T', message: 'm'.repeat(50_000), error: 'e'.repeat(50_000), permanent: true });
  await tick();
  const card = f.calls[0].body.attachments[0].content;
  assert.equal(card.body[1].text.length, 3000);
  assert.ok(card.body[3].text.length <= 3000);
  assert.deepEqual(card.body[2].facts.slice(0, 2), [{ title: 'Entity', value: 'N/A' }, { title: 'Source', value: 'SYSTEM' }]);
  assert.ok(JSON.stringify(f.calls[0].body).length < 28_000);
});

test('Teams Workflow test alert posts a Good-coloured card', async () => {
  const f = setup({ channel: 'TEAMS_WORKFLOW', webhookUrl: TEAMS_URLS[1] });
  assert.deepEqual(await f.service.sendTestAlert(), { success: true });
  const card = f.calls[0].body.attachments[0].content;
  assert.equal(card.version, '1.4');
  assert.equal(card.body[0].text, '✅ Jira ⟷ Freshworks Sync Hub: Test Alert');
  assert.equal(card.body[0].color, 'Good');
  assert.equal(card.body[0].weight, 'Bolder');
  assert.equal(card.body[1].text, 'This test message confirms that your Microsoft Teams Workflows webhook is working properly.');
});

test('Opsgenie failure alert goes to the fixed regional URL with the GenieKey header and an alias', async () => {
  for (const region of ['US', 'EU', 'JSM'] as const) {
    const f = setup({ channel: 'OPSGENIE', apiKey: KEY, opsgenieRegion: region });
    assert.equal(await f.service.sendFailureAlert(details), true);
    await tick();
    assert.equal(f.calls.length, 1);
    const call = f.calls[0];
    assert.equal(call.url, REGION_URLS[region]);
    assert.deepEqual(call.options.headers, { Authorization: `GenieKey ${KEY}` });
    assert.equal(call.options.maxRedirects, 0);
    assert.equal(call.options.proxy, false);
    assert.equal(call.body.message, `Jira ⟷ Freshworks Sync: ${details.title}`);
    assert.match(call.body.alias, /^jira-freshworks-sync:[0-9a-f]{32}$/);
    assert.equal(call.body.source, 'Jira ⟷ Freshworks Sync Hub');
    assert.equal(call.body.entity, 'ABC-1');
    assert.deepEqual(call.body.tags, ['jira-freshworks-sync', 'permanent-failure']);
    assert.deepEqual(call.body.details, { entity: 'ABC-1', source: 'POLLING', error: details.error });
    assert.match(call.body.description, /Entity: ABC-1\nSource: POLLING\nError: Request failed/);
    assert.equal('priority' in call.body, false);
  }
});

test('Opsgenie defaults to the US region, clips the message, omits an absent entity and keys the alias on the failure', async () => {
  const f = setup({ channel: 'OPSGENIE', apiKey: KEY, notifyOnPermanentFailOnly: false });
  const base = { title: 'T'.repeat(300), message: 'm', error: 'boom' };
  await f.service.sendFailureAlert({ ...base, permanent: false });
  await f.service.sendFailureAlert({ ...base, error: 'other', permanent: true });
  await tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, REGION_URLS.US);
  assert.equal(f.calls[0].body.message.length, 130);
  assert.equal('entity' in f.calls[0].body, false);
  assert.deepEqual(f.calls[0].body.tags, ['jira-freshworks-sync', 'transient-failure']);
  assert.notEqual(f.calls[0].body.alias, f.calls[1].body.alias);
  // The same entity and error give the same alias after the dedup window.
  const again = setup({ channel: 'OPSGENIE', apiKey: KEY, notifyOnPermanentFailOnly: false });
  await again.service.sendFailureAlert({ ...base, permanent: false });
  await tick();
  assert.equal(again.calls[0].body.alias, f.calls[0].body.alias);
});

test('Opsgenie test alert posts a P5 alert; a failed delivery returns a fixed text without the key', async () => {
  const ok = setup({ channel: 'OPSGENIE', apiKey: KEY, opsgenieRegion: 'EU' });
  assert.deepEqual(await ok.service.sendTestAlert(), { success: true });
  assert.equal(ok.calls[0].url, REGION_URLS.EU);
  assert.deepEqual(ok.calls[0].body, {
    message: 'Jira ⟷ Freshworks Sync Hub: Test alert', alias: 'jira-freshworks-sync:test',
    description: 'This test alert confirms that your Opsgenie integration is configured correctly. Close it in Opsgenie.',
    source: 'Jira ⟷ Freshworks Sync Hub', tags: ['jira-freshworks-sync', 'test'], priority: 'P5'
  });
  const bad = setup({ channel: 'OPSGENIE', apiKey: KEY }, true);
  const result = await bad.service.sendTestAlert();
  assert.deepEqual(result, { success: false, error: 'Opsgenie delivery failed; check the API key and region and try again' });
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test('an Opsgenie destination without an API key is skipped and its test alert says so', async () => {
  const f = setup({ channel: 'OPSGENIE', apiKey: '' });
  assert.equal(await f.service.sendFailureAlert(details), false);
  assert.deepEqual(await f.service.sendTestAlert(), { success: false, error: 'Opsgenie API key is not configured' });
  assert.equal(f.calls.length, 0);
});

test('changing the API key resets the destination deduplication', async () => {
  const f = setup({ channel: 'OPSGENIE', apiKey: KEY });
  await f.service.sendFailureAlert(details);
  assert.equal(await f.service.sendFailureAlert(details), false);
  f.change({ apiKey: 'another-key-1234' });
  assert.equal(await f.service.sendFailureAlert(details), true);
  await tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].options.headers.Authorization, 'GenieKey another-key-1234');
});

async function apiFixture() {
  const previous = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'teams-opsgenie-token';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db, { resolve: resolvePublic, post: async () => ({ status: 200 }) });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, alertService, migrationEngine: {} as MigrationEngine, syncEngine: {} as SyncEngine });
  await app.ready();
  return {
    db,
    request: (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url: '/api' + url, headers: { authorization: 'Bearer teams-opsgenie-token' }, payload }),
    async close() {
      await app.close();
      db.close();
      if (previous === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = previous;
    }
  };
}

const base = { enabled: true, notifyOnFailure: true, notifyOnPermanentFailOnly: true };

test('Opsgenie destinations validate the key, never return it and store no webhook URL', async () => {
  const f = await apiFixture();
  try {
    const opsgenie = { ...base, name: 'Ops', channel: 'OPSGENIE' };
    assert.equal((await f.request('POST', '/notifications', opsgenie)).statusCode, 400);
    const missing = await f.request('POST', '/notifications', { ...opsgenie, apiKey: '' });
    assert.deepEqual(missing.json(), { error: 'Opsgenie API key is required' });
    for (const apiKey of ['has space', 'new\nline', 'a'.repeat(129)]) {
      assert.equal((await f.request('POST', '/notifications', { ...opsgenie, apiKey })).statusCode, 400, apiKey);
    }
    const created = await f.request('POST', '/notifications', { ...opsgenie, apiKey: KEY });
    assert.equal(created.statusCode, 201);
    const body = created.json();
    assert.equal(body.apiKey, '');
    assert.equal(body.apiKeyConfigured, true);
    assert.equal(body.apiKeyMasked, `…${KEY.slice(-4)}`);
    assert.equal(body.opsgenieRegion, 'US');
    assert.equal(body.webhookConfigured, false);
    const stored = f.db.getNotification(body.id)!;
    assert.equal(stored.webhookUrl, '');
    assert.equal(stored.apiKey, KEY);
    for (const response of [created, await f.request('GET', '/notifications'), await f.request('GET', `/notifications/${body.id}`)]) {
      assert.ok(!response.body.includes(KEY));
    }
  } finally { await f.close(); }
});

test('PUT keeps the stored key on a blank one and drops the other type secret on a channel change', async () => {
  const f = await apiFixture();
  try {
    const { id } = (await f.request('POST', '/notifications', { ...base, name: 'Ops', channel: 'OPSGENIE', apiKey: KEY, opsgenieRegion: 'EU' })).json();
    const kept = await f.request('PUT', `/notifications/${id}`, { ...base, name: 'Ops', channel: 'OPSGENIE', apiKey: '' });
    assert.equal(kept.statusCode, 200);
    assert.equal(f.db.getNotification(id)!.apiKey, KEY);
    assert.equal(f.db.getNotification(id)!.opsgenieRegion, 'EU');
    const toSlack = { ...base, name: 'Ops', channel: 'SLACK' };
    assert.equal((await f.request('PUT', `/notifications/${id}`, toSlack)).statusCode, 400);
    const switched = await f.request('PUT', `/notifications/${id}`, { ...toSlack, webhookUrl: 'https://hooks.slack.com/services/T/B/X' });
    assert.equal(switched.statusCode, 200);
    const record = f.db.getNotification(id)!;
    assert.equal(record.channel, 'SLACK');
    assert.ok(!('apiKey' in record) && !('opsgenieRegion' in record));
    const back = await f.request('PUT', `/notifications/${id}`, { ...base, name: 'Ops', channel: 'OPSGENIE' });
    assert.deepEqual(back.json(), { error: 'Opsgenie API key is required' });
  } finally { await f.close(); }
});

test('a Teams Workflows destination accepts a Power Automate URL and stores no API key', async () => {
  const f = await apiFixture();
  try {
    const created = await f.request('POST', '/notifications', { ...base, name: 'Teams', channel: 'TEAMS_WORKFLOW', webhookUrl: TEAMS_URLS[0], apiKey: KEY });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().channel, 'TEAMS_WORKFLOW');
    assert.equal(created.json().apiKeyConfigured, false);
    assert.ok(!('apiKey' in f.db.getNotification(created.json().id)!));
  } finally { await f.close(); }
});

test('PUT keeps a blank webhook URL only for the same channel, so a Teams connector URL never becomes a workflow', async () => {
  const f = await apiFixture();
  try {
    const connectorUrl = 'https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def/ghi';
    const { id } = (await f.request('POST', '/notifications', { ...base, name: 'Teams', channel: 'TEAMS', webhookUrl: connectorUrl })).json();
    assert.equal((await f.request('PUT', `/notifications/${id}`, { ...base, name: 'Teams renamed', channel: 'TEAMS', webhookUrl: '' })).statusCode, 200);
    assert.equal(f.db.getNotification(id)!.webhookUrl, connectorUrl);
    const migrated = await f.request('PUT', `/notifications/${id}`, { ...base, name: 'Teams', channel: 'TEAMS_WORKFLOW', webhookUrl: '' });
    assert.deepEqual(migrated.json(), { error: 'Webhook URL is required' });
    assert.equal(f.db.getNotification(id)!.channel, 'TEAMS');
    assert.equal((await f.request('PUT', `/notifications/${id}`, { ...base, name: 'Teams', channel: 'TEAMS_WORKFLOW', webhookUrl: TEAMS_URLS[0] })).statusCode, 200);
    assert.equal(f.db.getNotification(id)!.webhookUrl, TEAMS_URLS[0]);
  } finally { await f.close(); }
});

test('a stored destination whose apiKey is not a string cannot be read', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.setSetting('notification_config', [{ id: 'a', channel: 'OPSGENIE', webhookUrl: '', apiKey: 42 }]);
    const error = db.notificationsReadError();
    assert.ok(error instanceof NotificationsUnreadableError);
    assert.throws(() => db.getNotifications(), NotificationsUnreadableError);
  } finally { db.close(); }
});
