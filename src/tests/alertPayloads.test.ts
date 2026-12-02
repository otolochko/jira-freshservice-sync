import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import Fastify from 'fastify';
import { AlertService } from '../services/notifications/alertService.js';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';

const URLS = {
  SLACK: 'https://hooks.slack.test/services/T000/B000/XXXX',
  TEAMS: 'https://outlook.office.test/webhook/abc',
  DISCORD: 'https://discord.com/api/webhooks/123/secret?thread_id=456&wait=false',
  GENERIC_WEBHOOK: 'https://hooks.generic.test/in/1'
} as const;
type Channel = keyof typeof URLS;
const CHANNELS = Object.keys(URLS) as Channel[];
const tick = () => new Promise(resolve => setImmediate(resolve));
const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 as const }];

interface Call { url: string; body: any; options: any }

function setup(channel: Channel) {
  const db: any = { getNotifications: () => ([{ id: 'test-destination', name: 'Test', createdAt: '', updatedAt: '', enabled: true, channel, webhookUrl: URLS[channel], notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
  const calls: Call[] = [];
  const post = async (url: string, body: any, options: any) => { calls.push({ url, body, options }); return { status: 200 }; };
  return { service: new AlertService(db, { resolve: resolvePublic, post }), calls, restore: () => {} };
}

const details = {
  title: 'Jira ABC-1 Sync Failure', message: 'Failed to synchronize Jira issue ABC-1.', entityKey: 'ABC-1',
  triggerSource: 'POLLING', error: 'Request failed with status code 500', permanent: true
};

function assertRequestOptions(call: Call, channel: Channel): void {
  assert.equal(call.url, channel === 'DISCORD' ? URLS.DISCORD.replace('wait=false', 'wait=true') : URLS[channel]);
  assert.equal(call.options.timeout, 10000);
  assert.equal(call.options.maxRedirects, 0);
  assert.equal(call.options.proxy, false);
  assert.ok(call.options.httpAgent instanceof HttpAgent);
  assert.ok(call.options.httpsAgent instanceof HttpsAgent);
}

test('Slack failure alert posts the attachment shape to the configured URL without redirects', async () => {
  const f = setup('SLACK');
  try {
    assert.equal(await f.service.sendFailureAlert(details), true);
    await tick();
    assert.equal(f.calls.length, 1);
    const { body } = f.calls[0];
    assertRequestOptions(f.calls[0], 'SLACK');
    assert.ok(body.text.includes(details.title));
    assert.equal(body.attachments.length, 1);
    const attachment = body.attachments[0];
    assert.equal(attachment.title, details.title);
    assert.equal(attachment.text, details.message);
    assert.equal(attachment.color, '#ef4444');
    assert.equal(typeof attachment.ts, 'number');
    assert.deepEqual(attachment.fields, [
      { title: 'Entity', value: 'ABC-1', short: true },
      { title: 'Source', value: 'POLLING', short: true },
      { title: 'Error', value: '```Request failed with status code 500```', short: false }
    ]);
  } finally { f.restore(); }
});

test('Teams failure alert posts a MessageCard with title, entity and error facts', async () => {
  const f = setup('TEAMS');
  try {
    assert.equal(await f.service.sendFailureAlert(details), true);
    await tick();
    const { body } = f.calls[0];
    assertRequestOptions(f.calls[0], 'TEAMS');
    assert.equal(body['@type'], 'MessageCard');
    assert.equal(body['@context'], 'https://schema.org/extensions');
    assert.ok(body.title.includes(details.title));
    assert.equal(body.summary, details.title);
    assert.equal(body.sections.length, 1);
    assert.equal(body.sections[0].text, details.message);
    assert.deepEqual(body.sections[0].facts, [
      { name: 'Entity', value: 'ABC-1' },
      { name: 'Source', value: 'POLLING' },
      { name: 'Error', value: details.error }
    ]);
    assert.ok(!Number.isNaN(Date.parse(body.sections[0].activitySubtitle)));
  } finally { f.restore(); }
});

test('generic webhook failure alert posts the documented JSON fields', async () => {
  const f = setup('GENERIC_WEBHOOK');
  try {
    assert.equal(await f.service.sendFailureAlert(details), true);
    await tick();
    const { body } = f.calls[0];
    assertRequestOptions(f.calls[0], 'GENERIC_WEBHOOK');
    const { timestamp, ...rest } = body;
    assert.deepEqual(rest, {
      event: 'sync_failure', title: details.title, message: details.message,
      entityKey: 'ABC-1', triggerSource: 'POLLING', error: details.error
    });
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.doesNotThrow(() => JSON.stringify(body));
  } finally { f.restore(); }
});

test('Discord failure embeds are bounded and suppress mentions', async () => {
  const f = setup('DISCORD');
  try {
    await f.service.sendFailureAlert({ ...details, title: 't'.repeat(1000), message: '@everyone ' + 'm'.repeat(5000), entityKey: 'e'.repeat(2000), triggerSource: 's'.repeat(2000), error: 'x'.repeat(3000) });
    await tick();
    assertRequestOptions(f.calls[0], 'DISCORD');
    const { allowed_mentions, embeds } = f.calls[0].body;
    assert.deepEqual(allowed_mentions, { parse: [] });
    assert.equal(embeds.length, 1);
    const embed = embeds[0];
    assert.equal(embed.color, 0xef4444);
    assert.equal(embed.title.length, 256);
    assert.equal(embed.description.length, 3000);
    assert.deepEqual(embed.fields.map((field: any) => field.value.length), [256, 256, 1000]);
    assert.ok(embed.title.length + embed.description.length + embed.fields.reduce((n: number, field: any) => n + field.name.length + field.value.length, 0) <= 6000);
    assert.ok(!Number.isNaN(Date.parse(embed.timestamp)));
  } finally { f.restore(); }
});

test('missing entity key and source fall back to N/A and SYSTEM in the chat channels', async () => {
  for (const channel of ['SLACK', 'TEAMS'] as const) {
    const f = setup(channel);
    try {
      await f.service.sendFailureAlert({ title: 't', message: 'm', error: 'e', permanent: true });
      await tick();
      const rows = channel === 'SLACK' ? f.calls[0].body.attachments[0].fields.map((x: any) => x.value)
        : f.calls[0].body.sections[0].facts.map((x: any) => x.value);
      assert.deepEqual(rows.slice(0, 2), ['N/A', 'SYSTEM']);
    } finally { f.restore(); }
  }
});

for (const channel of CHANNELS) {
  test(`${channel} failure alert does not carry credential-looking text from the error`, async () => {
    const f = setup(channel);
    try {
      await f.service.sendFailureAlert({ ...details, error: 'Upstream said: Authorization: Basic abc123 and api_key=SECRETKEY99' });
      await tick();
      const serialized = JSON.stringify(f.calls[0].body);
      assert.ok(!serialized.includes('abc123'), 'Basic credential reached the payload');
      assert.ok(!serialized.includes('SECRETKEY99'), 'api key reached the payload');
    } finally { f.restore(); }
  });
}

test('test alerts use a per-channel body, the configured URL and the no-redirect options', async () => {
  const shapes: Record<Channel, (body: any) => void> = {
    SLACK: body => {
      assert.match(body.text, /Test notification successful/);
      assert.equal(body.attachments[0].title, 'Notification Channel Verification');
      assert.equal(body.attachments[0].color, '#10b981');
    },
    TEAMS: body => {
      assert.equal(body['@type'], 'MessageCard');
      assert.match(body.title, /Test Alert/);
      assert.equal(body.sections[0].activityTitle, 'Webhook Verification');
    },
    DISCORD: body => {
      assert.deepEqual(body.allowed_mentions, { parse: [] });
      assert.match(body.embeds[0].title, /Test Alert/);
      assert.equal(body.embeds[0].color, 0x10b981);
    },
    GENERIC_WEBHOOK: body => {
      assert.equal(body.event, 'test_notification');
      assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
    }
  };
  for (const channel of CHANNELS) {
    const f = setup(channel);
    try {
      assert.deepEqual(await f.service.sendTestAlert(), { success: true });
      assert.equal(f.calls.length, 1);
      assertRequestOptions(f.calls[0], channel);
      shapes[channel](f.calls[0].body);
    } finally { f.restore(); }
  }
});

test('test alert reports a missing webhook and a failing delivery without throwing', async () => {
  const none = new AlertService({ getNotifications: () => [] } as any);
  assert.deepEqual(await none.sendTestAlert(), { success: false, error: 'Webhook URL is not configured' });

  const db: any = { getNotifications: () => ([{ id: 'test-destination', name: 'Test', createdAt: '', updatedAt: '', enabled: true, channel: 'SLACK', webhookUrl: URLS.SLACK, notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
  const failing = new AlertService(db, {
    resolve: resolvePublic,
    post: async () => { throw new Error('connect ECONNREFUSED'); }
  });
  assert.deepEqual(await failing.sendTestAlert(), { success: false, error: 'Webhook delivery failed; check the destination and try again' });
});

test('POST /api/notifications/test delivers through the AlertService and returns its result', async () => {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'alert-test-token';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  db.setNotificationConfig({ enabled: true, channel: 'TEAMS', webhookUrl: URLS.TEAMS, notifyOnFailure: true, notifyOnPermanentFailOnly: true });
  const calls: Call[] = [];
  const alertService = new AlertService(db, {
    resolve: resolvePublic,
    post: async (url: string, body: any, options: any) => { calls.push({ url, body, options }); return { status: 200 }; }
  });
  const app = Fastify();
  try {
    await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService, syncEngine: {} as SyncEngine });
    await app.ready();
    assert.equal((await app.inject({ method: 'POST', url: '/api/notifications/test' })).statusCode, 401);
    assert.equal(calls.length, 0);
    const response = await app.inject({ method: 'POST', url: '/api/notifications/test', headers: { authorization: 'Bearer alert-test-token' } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { success: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, URLS.TEAMS);
    assert.equal(calls[0].body['@type'], 'MessageCard');
  } finally {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  }
});
