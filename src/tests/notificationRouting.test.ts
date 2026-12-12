import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections } from './helpers/connections.js';

/** JFSHD-130: REST contract of alert routing (integrationIds, includeSystemAlerts) and of the webhook signing secret. */

const TOKEN = 'notification-routing-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const HOOK = 'https://hooks.example.com/ROUTING-HOOK-SECRET';
const SLACK_HOOK = 'https://hooks.slack.com/services/T/B/ROUTING-SLACK-SECRET';
/** Printable ASCII without characters JSON escapes, so a leak would appear in a response body as it is written here. */
const SECRET = 'whsec_Routing+Signing/Secret=0123456789';
const NEW_SECRET = 'whsec_Replaced+Signing/Secret=9876543210';
const SECRET_MESSAGE = 'Signing secret must be 16 to 256 printable ASCII characters without spaces';
const destination = { name: 'Ops', enabled: true, channel: 'GENERIC_WEBHOOK' as const, webhookUrl: HOOK, notifyOnFailure: true, notifyOnPermanentFailOnly: true };
/** What a dashboard loaded before the upgrade sends: no routing field and no signing secret. */
const oldDashboardBody = { ...destination, webhookUrl: '' };
const details = { title: 'Failure', message: 'Failed', error: 'Unavailable', permanent: true };
const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 as const }];
const tick = () => new Promise(resolve => setImmediate(resolve));

interface Call { url: string; body: unknown; headers?: Record<string, string> }

async function fixture(options: { encryptionKey?: string; file?: string } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(options.file ?? ':memory:', { encryptionKey: options.encryptionKey });
  const calls: Call[] = [];
  const alertService = new AlertService(db, {
    resolve: resolvePublic,
    post: async (url, body, config) => { calls.push({ url, body, headers: config?.headers as Record<string, string> | undefined }); return { status: 200 }; }
  });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, alertService, migrationEngine: {} as MigrationEngine, syncEngine: {} as SyncEngine });
  await app.ready();
  return {
    db, alertService, calls,
    request: (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: '/api' + url, headers: admin, payload }),
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

/** The keys of a response record that could carry the signing secret or a part of it. */
const secretKeys = (record: object) => Object.keys(record).filter(key => /^signingSecret/.test(key));

test('a routed, signed destination is created with trimmed unique rule ids and no response ever carries the signing secret', async () => {
  const f = await fixture();
  try {
    const created = await f.request('POST', '/notifications', { ...destination, integrationIds: [' rule-a ', 'rule-b', 'rule-a'], includeSystemAlerts: false, signingSecret: SECRET });
    assert.equal(created.statusCode, 201);
    const { id } = created.json();
    const responses = [
      created,
      await f.request('GET', '/notifications'),
      await f.request('GET', `/notifications/${id}`),
      await f.request('PUT', `/notifications/${id}`, { ...destination, name: 'Renamed', integrationIds: ['rule-b'], includeSystemAlerts: false, signingSecret: '' })
    ];
    for (const response of responses) {
      assert.ok(response.statusCode < 300, response.body);
      assert.ok(!response.body.includes(SECRET), 'the signing secret was returned');
      assert.ok(!response.body.includes('ROUTING-HOOK-SECRET'), 'the webhook URL was returned');
    }
    const records = [created.json(), responses[1].json().notifications[0], responses[2].json(), responses[3].json()];
    for (const record of records) {
      assert.deepEqual(secretKeys(record), ['signingSecretConfigured']);
      assert.equal(record.signingSecretConfigured, true);
      assert.equal(record.includeSystemAlerts, false);
    }
    for (const record of records.slice(0, 3)) assert.deepEqual(record.integrationIds, ['rule-a', 'rule-b']);
    assert.deepEqual(records[3].integrationIds, ['rule-b']);
    const [stored, ...rest] = f.db.getNotifications();
    assert.deepEqual(rest, []);
    assert.equal(stored.signingSecret, SECRET);
    assert.deepEqual(stored.integrationIds, ['rule-b']);
    assert.equal(stored.includeSystemAlerts, false);
  } finally { await f.close(); }
});

test('a destination created without routing or a secret answers the defaults and stores none of the three fields', async () => {
  const f = await fixture();
  try {
    const created = await f.request('POST', '/notifications', destination);
    assert.equal(created.statusCode, 201);
    const { id } = created.json();
    const records = [created.json(), (await f.request('GET', '/notifications')).json().notifications[0], (await f.request('GET', `/notifications/${id}`)).json()];
    for (const record of records) {
      assert.deepEqual(record.integrationIds, []);
      assert.equal(record.includeSystemAlerts, true);
      assert.equal(record.signingSecretConfigured, false);
      assert.deepEqual(secretKeys(record), ['signingSecretConfigured']);
    }
    const stored = f.db.getNotification(id)!;
    for (const key of ['integrationIds', 'includeSystemAlerts', 'signingSecret']) assert.ok(!(key in stored), `${key} is stored`);
  } finally { await f.close(); }
});

test('PUT keeps the stored routing when the body omits it, and replaces only the routing field it sends', async () => {
  const f = await fixture();
  try {
    const { id } = (await f.request('POST', '/notifications', { ...destination, integrationIds: ['rule-a'], includeSystemAlerts: false })).json();
    const routing = () => { const { integrationIds, includeSystemAlerts } = f.db.getNotification(id)!; return { integrationIds, includeSystemAlerts }; };

    const old = await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, name: 'Renamed by an old dashboard' });
    assert.equal(old.statusCode, 200);
    assert.equal(f.db.getNotification(id)!.name, 'Renamed by an old dashboard');
    assert.deepEqual(routing(), { integrationIds: ['rule-a'], includeSystemAlerts: false });
    assert.deepEqual(old.json().integrationIds, ['rule-a']);
    assert.equal(old.json().includeSystemAlerts, false);

    // An empty list is a value ("every rule"), not an omission.
    const cleared = await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, integrationIds: [] });
    assert.equal(cleared.statusCode, 200);
    assert.deepEqual(routing(), { integrationIds: [], includeSystemAlerts: false });
    assert.deepEqual(cleared.json().integrationIds, []);

    const included = await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, includeSystemAlerts: true });
    assert.equal(included.statusCode, 200);
    assert.deepEqual(routing(), { integrationIds: [], includeSystemAlerts: true });
    assert.equal(included.json().includeSystemAlerts, true);

    assert.equal((await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, integrationIds: ['rule-b'], includeSystemAlerts: false })).statusCode, 200);
    assert.deepEqual(routing(), { integrationIds: ['rule-b'], includeSystemAlerts: false });
  } finally { await f.close(); }
});

test('PUT keeps the signing secret on a blank one, replaces it with a new one, and a channel change drops it for good', async () => {
  const f = await fixture();
  try {
    const { id } = (await f.request('POST', '/notifications', { ...destination, signingSecret: SECRET })).json();
    const stored = () => f.db.getNotification(id)!;
    /** Sends the test alert of the destination and returns the request the service made. */
    const testAlert = async () => {
      assert.deepEqual((await f.request('POST', `/notifications/${id}/test`)).json(), { success: true });
      return f.calls.at(-1)!;
    };

    for (const body of [{ ...oldDashboardBody, signingSecret: '' }, oldDashboardBody]) {
      assert.equal((await f.request('PUT', `/notifications/${id}`, body)).statusCode, 200);
      assert.equal(stored().signingSecret, SECRET);
    }

    const replaced = await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, signingSecret: NEW_SECRET });
    assert.equal(replaced.statusCode, 200);
    assert.ok(!replaced.body.includes(NEW_SECRET) && !replaced.body.includes(SECRET));
    assert.equal(replaced.json().signingSecretConfigured, true);
    assert.equal(stored().signingSecret, NEW_SECRET);
    // The secret saved through the API is the key the delivery signs with.
    const signed = await testAlert();
    assert.equal(typeof signed.body, 'string');
    const timestamp = signed.headers!['X-SyncHub-Timestamp'];
    assert.match(timestamp, /^\d{10}$/);
    assert.equal(signed.headers!['X-SyncHub-Signature'], 'sha256=' + createHmac('sha256', NEW_SECRET).update(`${timestamp}.${signed.body}`).digest('hex'));

    // Another channel never stores it, even when the body carries one.
    const toSlack = await f.request('PUT', `/notifications/${id}`, { ...destination, channel: 'SLACK', webhookUrl: SLACK_HOOK, signingSecret: NEW_SECRET });
    assert.equal(toSlack.statusCode, 200);
    assert.equal(toSlack.json().signingSecretConfigured, false);
    assert.equal(stored().channel, 'SLACK');
    assert.ok(!('signingSecret' in stored()));

    const back = await f.request('PUT', `/notifications/${id}`, { ...destination, signingSecret: '' });
    assert.equal(back.statusCode, 200);
    assert.equal(back.json().signingSecretConfigured, false);
    assert.equal(stored().channel, 'GENERIC_WEBHOOK');
    assert.ok(!('signingSecret' in stored()));
    const unsigned = await testAlert();
    assert.equal(typeof unsigned.body, 'object');
    assert.equal(unsigned.headers, undefined);

    // A secret held by a record of another channel (stored outside the API) is not adopted by a blank one.
    const slack = f.db.createNotification({ ...destination, name: 'Chat', channel: 'SLACK', webhookUrl: SLACK_HOOK, signingSecret: SECRET });
    assert.equal((await f.request('PUT', `/notifications/${slack.id}`, { ...destination, signingSecret: '' })).statusCode, 200);
    assert.equal(f.db.getNotification(slack.id)!.channel, 'GENERIC_WEBHOOK');
    assert.ok(!('signingSecret' in f.db.getNotification(slack.id)!));

    // A generic webhook that becomes an Opsgenie destination does not carry the secret over either.
    assert.equal((await f.request('PUT', `/notifications/${id}`, { ...destination, signingSecret: SECRET })).statusCode, 200);
    assert.equal(stored().signingSecret, SECRET);
    assert.equal((await f.request('PUT', `/notifications/${id}`, { ...oldDashboardBody, channel: 'OPSGENIE', apiKey: 'abcd1234-ef56-7890', signingSecret: '' })).statusCode, 200);
    assert.ok(!('signingSecret' in stored()));
  } finally { await f.close(); }
});

test('only a generic webhook stores a signing secret on create', async () => {
  const f = await fixture();
  try {
    const bodies = [
      { ...destination, channel: 'SLACK', webhookUrl: SLACK_HOOK, signingSecret: SECRET },
      { ...destination, channel: 'OPSGENIE', webhookUrl: '', apiKey: 'abcd1234-ef56-7890', signingSecret: SECRET }
    ];
    for (const body of bodies) {
      const created = await f.request('POST', '/notifications', body);
      assert.equal(created.statusCode, 201, body.channel);
      assert.equal(created.json().signingSecretConfigured, false, body.channel);
      assert.ok(!('signingSecret' in f.db.getNotification(created.json().id)!), body.channel);
    }
    // The control: the same secret on a generic webhook is stored.
    const generic = await f.request('POST', '/notifications', { ...destination, signingSecret: SECRET });
    assert.equal(f.db.getNotification(generic.json().id)!.signingSecret, SECRET);
  } finally { await f.close(); }
});

test('an invalid signing secret answers 400 with a fixed message that never quotes it, on create and on update', async () => {
  const f = await fixture();
  try {
    const { id } = (await f.request('POST', '/notifications', { ...destination, signingSecret: SECRET })).json();
    const invalid = [
      'LEAKME-12345678',                    // 15 characters
      'LEAKME secret 0123456789',           // a space
      'LEAKME-sécret-0123456789',           // not ASCII
      ' LEAKME-0123456789abcdef',           // never trimmed: a leading space is a space
      'LEAKME-0123456789abcdef\n',
      'LEAKME-' + 'x'.repeat(250)           // 257 characters
    ];
    for (const signingSecret of invalid) {
      for (const response of [
        await f.request('POST', '/notifications', { ...destination, signingSecret }),
        await f.request('PUT', `/notifications/${id}`, { ...destination, signingSecret })
      ]) {
        assert.equal(response.statusCode, 400, JSON.stringify(signingSecret));
        assert.deepEqual(response.json().details.fields, { signingSecret: [SECRET_MESSAGE] });
        assert.ok(!response.body.includes(signingSecret) && !response.body.includes('LEAKME'), 'the rejected secret was echoed');
      }
    }
    assert.equal((await f.request('POST', '/notifications', { ...destination, signingSecret: 1234567890123456 })).statusCode, 400);
    // Nothing was created and the stored secret is the one saved before.
    assert.equal(f.db.getNotifications().length, 1);
    assert.equal(f.db.getNotification(id)!.signingSecret, SECRET);

    // The bounds themselves are accepted.
    for (const signingSecret of ['x'.repeat(16), '~!'.repeat(128)]) {
      const created = await f.request('POST', '/notifications', { ...destination, signingSecret });
      assert.equal(created.statusCode, 201, `${signingSecret.length} characters`);
      assert.equal(f.db.getNotification(created.json().id)!.signingSecret, signingSecret);
    }
  } finally { await f.close(); }
});

test('routing fields are validated by shape only: a rule id that does not exist is accepted', async () => {
  const f = await fixture();
  try {
    const invalid: unknown[] = ['rule-a', [''], ['   '], [5], [null], ['rule-a', ''], { 0: 'rule-a' }, ['x'.repeat(201)], Array.from({ length: 501 }, (_, index) => `rule-${index}`)];
    for (const integrationIds of invalid) {
      const response = await f.request('POST', '/notifications', { ...destination, integrationIds });
      assert.equal(response.statusCode, 400, JSON.stringify(integrationIds).slice(0, 60));
      assert.ok('integrationIds' in response.json().details.fieldErrors);
    }
    assert.equal((await f.request('POST', '/notifications', { ...destination, includeSystemAlerts: 'false' })).statusCode, 400);
    assert.deepEqual(f.db.getNotifications(), []);

    assert.deepEqual(f.db.getAllIntegrations(), []);
    const limits = ['x'.repeat(200), ...Array.from({ length: 499 }, (_, index) => `rule-${index}`)];
    for (const integrationIds of [['no-such-rule'], limits]) {
      const created = await f.request('POST', '/notifications', { ...destination, integrationIds });
      assert.equal(created.statusCode, 201);
      assert.deepEqual(created.json().integrationIds, integrationIds);
      assert.deepEqual(f.db.getNotification(created.json().id)!.integrationIds, integrationIds);
    }
  } finally { await f.close(); }
});

test('the legacy settings route keeps the routing of the first destination, drops its signing secret and never returns it', async () => {
  const f = await fixture();
  try {
    const { id } = (await f.request('POST', '/notifications', { ...destination, integrationIds: ['rule-a'], includeSystemAlerts: false, signingSecret: SECRET })).json();
    const other = (await f.request('POST', '/notifications', { ...destination, name: 'Other', webhookUrl: 'https://hooks.example.com/other', signingSecret: NEW_SECRET })).json();

    const before = await f.request('GET', '/settings/notifications');
    assert.equal(before.statusCode, 200);
    assert.ok(!before.body.includes(SECRET) && !before.body.includes('ROUTING-HOOK-SECRET'));
    assert.deepEqual(secretKeys(before.json()), ['signingSecretConfigured']);
    assert.equal(before.json().signingSecretConfigured, true);
    assert.deepEqual(before.json().integrationIds, ['rule-a']);
    assert.equal(before.json().includeSystemAlerts, false);

    const saved = await f.request('POST', '/settings/notifications', { enabled: false, channel: 'GENERIC_WEBHOOK', webhookUrl: '' });
    assert.equal(saved.statusCode, 200);
    assert.ok(!saved.body.includes(SECRET));
    const first = f.db.getNotification(id)!;
    assert.equal(first.enabled, false);
    assert.equal(first.webhookUrl, HOOK);
    assert.deepEqual(first.integrationIds, ['rule-a']);
    assert.equal(first.includeSystemAlerts, false);
    assert.ok(!('signingSecret' in first));
    // Only the first destination is rewritten.
    assert.equal(f.db.getNotification(other.id)!.signingSecret, NEW_SECRET);

    const after = (await f.request('GET', '/settings/notifications')).json();
    assert.equal(after.signingSecretConfigured, false);
    assert.deepEqual(after.integrationIds, ['rule-a']);
    assert.equal(after.includeSystemAlerts, false);

    // A caller that does pass routing replaces the stored one; the stored values only fill what it leaves out.
    const legacy = { enabled: true, channel: 'GENERIC_WEBHOOK' as const, webhookUrl: HOOK, notifyOnFailure: true, notifyOnPermanentFailOnly: true };
    f.db.setNotificationConfig({ ...legacy, integrationIds: ['rule-b'], includeSystemAlerts: true });
    assert.deepEqual(f.db.getNotification(id)!.integrationIds, ['rule-b']);
    assert.equal(f.db.getNotification(id)!.includeSystemAlerts, true);
    f.db.setNotificationConfig({ ...legacy, includeSystemAlerts: false });
    assert.deepEqual(f.db.getNotification(id)!.integrationIds, ['rule-b']);
    assert.equal(f.db.getNotification(id)!.includeSystemAlerts, false);
  } finally { await f.close(); }
});

test('with an encryption key the database file holds neither the signing secret nor the webhook URL', async () => {
  // Without a key the same bytes are in the file: the control that the search below can find them.
  for (const encryptionKey of [undefined, 'notification-routing-encryption-key']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-routing-'));
    const file = path.join(dir, 'sync.db');
    try {
      const f = await fixture({ file, encryptionKey });
      try {
        assert.equal((await f.request('POST', '/notifications', { ...destination, integrationIds: ['rule-a'], signingSecret: SECRET })).statusCode, 201);
        assert.equal((await f.request('PUT', `/notifications/${f.db.getNotifications()[0].id}`, { ...oldDashboardBody, signingSecret: NEW_SECRET })).statusCode, 200);
      } finally { await f.close(); }
      const bytes = Buffer.concat(fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name))));
      assert.equal(bytes.includes(Buffer.from(NEW_SECRET)), !encryptionKey, 'the current signing secret');
      assert.equal(bytes.includes(Buffer.from(HOOK)), !encryptionKey, 'the webhook URL');
      if (encryptionKey) assert.ok(!bytes.includes(Buffer.from(SECRET)), 'the replaced signing secret');
      const reopened = new AppDatabase(file, { encryptionKey });
      try {
        assert.equal(reopened.getNotifications()[0].signingSecret, NEW_SECRET);
        assert.deepEqual(reopened.getNotifications()[0].integrationIds, ['rule-a']);
      } finally { reopened.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('alerts reach only the destinations routed to them, and deleting a rule leaves its id in the destination', async () => {
  const f = await fixture();
  try {
    const scopedUrl = 'https://hooks.example.com/scoped';
    const unscopedUrl = 'https://hooks.example.com/unscoped';
    const rule = await f.request('POST', '/integrations', { id: 'rule-a', name: 'Rule A', jiraProjectKey: 'RTA', jiraIssueType: 'Task', ...addConnections(f.db) });
    assert.equal(rule.statusCode, 200);
    const scoped = (await f.request('POST', '/notifications', { ...destination, name: 'Team A', webhookUrl: scopedUrl, integrationIds: ['rule-a'], includeSystemAlerts: false })).json();
    assert.equal((await f.request('POST', '/notifications', { ...destination, name: 'Everything', webhookUrl: unscopedUrl })).statusCode, 201);
    /** The URLs one alert was posted to. Each alert has its own entity, so no destination deduplicates it. */
    let sent = 0;
    const deliveredTo = async (alert: { integrationId?: string }) => {
      const from = f.calls.length;
      await f.alertService.sendFailureAlert({ ...details, entityKey: `RTA-${++sent}`, ...alert });
      await tick();
      return f.calls.slice(from).map(call => call.url).sort();
    };

    assert.deepEqual(await deliveredTo({ integrationId: 'rule-a' }), [scopedUrl, unscopedUrl]);
    assert.deepEqual(await deliveredTo({ integrationId: 'rule-b' }), [unscopedUrl]);
    assert.deepEqual(await deliveredTo({}), [unscopedUrl]);

    const removed = await f.request('DELETE', '/integrations/rule-a');
    assert.equal(removed.statusCode, 200);
    assert.equal(f.db.integrationExists('rule-a'), false);
    assert.deepEqual(f.db.getNotification(scoped.id)!.integrationIds, ['rule-a']);
    assert.deepEqual((await f.request('GET', `/notifications/${scoped.id}`)).json().integrationIds, ['rule-a']);
    // An emptied list would mean "every rule": the destination still receives nothing of another rule.
    assert.deepEqual(await deliveredTo({ integrationId: 'rule-b' }), [unscopedUrl]);

    // A routing change saved through the API applies to the next alert.
    assert.equal((await f.request('PUT', `/notifications/${scoped.id}`, { ...oldDashboardBody, name: 'Team A', integrationIds: [], includeSystemAlerts: true })).statusCode, 200);
    assert.deepEqual(await deliveredTo({ integrationId: 'rule-b' }), [scopedUrl, unscopedUrl]);
    assert.deepEqual(await deliveredTo({}), [scopedUrl, unscopedUrl]);
  } finally { await f.close(); }
});
