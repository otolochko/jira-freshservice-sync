import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase, NotificationsUnreadableError } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails, inboxSummary } from '../services/health/inbox.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';

/** JFSHD-142: saved alert destinations (setting `notification_config`) that cannot be read (Project Pitfalls §25). */

const TOKEN = 'unreadable-notifications-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const KEY_MISSING = new NotificationsUnreadableError('KEY_MISSING').message;
const DAMAGED = new NotificationsUnreadableError('DAMAGED').message;
/** Stored values that cannot be read; V8 quotes the text around a JSON.parse error position, so a leak would show SECRET. */
const ENCRYPTED = 'enc:v1:abc';
const BROKEN = '[{"id":"a","webhookUrl":SECRET-HOOK';
const NOW = Date.now();
const details = { title: 'Failure', message: 'Failed', error: 'Unavailable', entityKey: 'ABC-1', permanent: true };
const destination = { name: 'Ops', enabled: true, channel: 'GENERIC_WEBHOOK' as const, webhookUrl: 'https://hooks.example.com/new-destination',
  notifyOnFailure: true, notifyOnPermanentFailOnly: true };
const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 as const }];
const tick = () => new Promise(resolve => setImmediate(resolve));

const raw = (db: AppDatabase) => (db as any).db;
/** The raw stored `notification_config` value, undefined when there is no row. */
const stored = (db: AppDatabase): string | undefined =>
  (raw(db).prepare("SELECT value FROM settings WHERE key = 'notification_config'").get() as { value: string } | undefined)?.value;
/** Writes the stored value as is, bypassing setSetting (which encrypts when the database has a key). */
const storeRaw = (db: AppDatabase, value: string) => raw(db).prepare(`INSERT INTO settings (key, value) VALUES ('notification_config', ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(value);

async function fixture(options: { encryptionKey?: string; file?: string } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(options.file ?? ':memory:', { encryptionKey: options.encryptionKey });
  const posts: string[] = [];
  const alertService = new AlertService(db, { resolve: resolvePublic, post: async (url: string) => { posts.push(url); return { status: 200 }; } });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, alertService, migrationEngine: {} as MigrationEngine, syncEngine: {} as SyncEngine });
  await app.ready();
  return {
    app, db, posts,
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

/** Every notification route except the list and the discard, with a body that passes validation. */
const GUARDED: Array<['GET' | 'POST' | 'PUT' | 'DELETE', string, object?]> = [
  ['GET', '/settings/notifications'],
  ['POST', '/settings/notifications', { enabled: false, channel: 'SLACK', webhookUrl: '' }],
  ['GET', '/notifications/a'],
  ['PUT', '/notifications/a', destination],
  ['DELETE', '/notifications/a'],
  ['POST', '/notifications', destination],
  ['POST', '/notifications/a/test'],
  ['POST', '/notifications/test']
];

/** Each guarded route answers 409 with the fixed reason; returns the response bodies. */
async function assertGuarded(f: Awaited<ReturnType<typeof fixture>>, message: string): Promise<string> {
  const bodies: string[] = [];
  for (const [method, url, payload] of GUARDED) {
    const response = await f.request(method, url, payload);
    assert.equal(response.statusCode, 409, `${method} ${url}`);
    assert.deepEqual(response.json(), { error: message }, `${method} ${url}`);
    bodies.push(response.body);
  }
  return bodies.join('\n');
}

test('while saved destinations cannot be read, the list says why and every other notification route answers 409 without writing', async () => {
  const f = await fixture();
  try {
    f.db.setSetting('notification_config', ENCRYPTED);
    assert.equal(stored(f.db), ENCRYPTED);
    const list = await f.request('GET', '/notifications');
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json(), { notifications: [], unreadable: true, error: KEY_MISSING });
    assert.match(KEY_MISSING, /^Alert destinations cannot be read, so no failure alert is sent: SETTINGS_ENCRYPTION_KEY is required/);
    await assertGuarded(f, KEY_MISSING);
    assert.equal(stored(f.db), ENCRYPTED);
    assert.deepEqual(f.posts, []);
  } finally { await f.close(); }
});

test('discard replaces unreadable destinations with none, new ones can then be added, and readable ones are not discarded', async () => {
  const f = await fixture();
  try {
    f.db.setSetting('notification_config', ENCRYPTED);
    const discarded = await f.request('POST', '/notifications/discard');
    assert.equal(discarded.statusCode, 200);
    assert.deepEqual(discarded.json(), { success: true });
    assert.equal(stored(f.db), '[]');
    assert.deepEqual((await f.request('GET', '/notifications')).json(), { notifications: [] });
    const created = await f.request('POST', '/notifications', destination);
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().name, 'Ops');
    assert.equal((await f.request('GET', '/notifications')).json().notifications.length, 1);
    const again = await f.request('POST', '/notifications/discard');
    assert.equal(again.statusCode, 409);
    assert.deepEqual(again.json(), { error: 'Alert destinations can be read; delete them one at a time' });
    assert.equal(f.db.getNotifications().length, 1);
    assert.equal(f.db.discardUnreadableNotifications(), false);
  } finally { await f.close(); }
});

test('destinations saved with a key are KEY_MISSING after a keyless restart and are read again with the key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unreadable-alerts-'));
  const file = path.join(dir, 'sync.db');
  let db = new AppDatabase(file, { encryptionKey: 'unreadable-alerts-key' });
  const saved = db.createNotification({ ...destination, webhookUrl: 'https://hooks.example.com/SECRET-HOOK-FILE' });
  db.close();
  try {
    const f = await fixture({ file });
    let before: string | undefined;
    try {
      before = stored(f.db);
      assert.match(before!, /^enc:v1:/);
      assert.equal(f.db.notificationsReadError()?.reason, 'KEY_MISSING');
      assert.throws(() => f.db.getNotifications(), (error: unknown) => error instanceof NotificationsUnreadableError && error.reason === 'KEY_MISSING');
      const list = await f.request('GET', '/notifications');
      assert.deepEqual(list.json(), { notifications: [], unreadable: true, error: KEY_MISSING });
      assert.doesNotMatch(list.body, /SECRET/);
      assert.equal(stored(f.db), before);
    } finally { await f.close(); }
    db = new AppDatabase(file, { encryptionKey: 'unreadable-alerts-key' });
    assert.deepEqual(db.getNotifications(), [saved]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a damaged plaintext value is reported as DAMAGED, never overwritten and never quoted', async () => {
  const f = await fixture();
  try {
    f.db.setSetting('notification_config', BROKEN);
    const list = await f.request('GET', '/notifications');
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json(), { notifications: [], unreadable: true, error: DAMAGED });
    assert.match(DAMAGED, /^Alert destinations cannot be read, so no failure alert is sent: their stored configuration is not valid/);
    const bodies = await assertGuarded(f, DAMAGED);
    assert.doesNotMatch(list.body + bodies, /SECRET/);
    assert.throws(() => f.db.getNotifications(), (error: unknown) =>
      error instanceof NotificationsUnreadableError && error.reason === 'DAMAGED' && !/SECRET/.test(String(error.message)));
    // Regression: the value used to be replaced by [] on the first read, losing the destinations for good.
    assert.equal(stored(f.db), BROKEN);
  } finally { await f.close(); }
});

test('with the key set, a value that does not decrypt or parse is DAMAGED, not KEY_MISSING', () => {
  const db = new AppDatabase(':memory:', { encryptionKey: 'unreadable-alerts-key' });
  try {
    for (const value of ['enc:v1:SECRET-TOKEN-123', '{"x":SECRET-FIELD']) {
      storeRaw(db, value);
      const error = db.notificationsReadError();
      assert.equal(error?.reason, 'DAMAGED', value);
      assert.equal(error?.message, DAMAGED);
      assert.equal(stored(db), value);
    }
  } finally { db.close(); }
});

test('stored values of another shape are DAMAGED and left as they are', async () => {
  const shapes = [
    '["SECRET-HOOK"]',
    '[null]',
    '[[]]',
    '{"webhookUrl":123}',
    '[{"webhookUrl":"https://hooks.example.com/SECRET-HOOK"}]',
    '[{"id":5,"webhookUrl":"https://hooks.example.com/SECRET-HOOK"}]',
    '[{"id":"a","webhookUrl":5}]',
    '[{"id":"a","webhookUrl":"https://hooks.example.com/SECRET-HOOK","signingSecret":5}]',
    '[{"id":"a","webhookUrl":"https://hooks.example.com/SECRET-HOOK","signingSecret":null}]',
    '[{"id":"a","webhookUrl":"https://hooks.example.com/SECRET-HOOK","integrationIds":"rule-a"}]',
    '[{"id":"a","webhookUrl":"https://hooks.example.com/SECRET-HOOK","integrationIds":["rule-a",5]}]',
    '[{"id":"a","webhookUrl":"https://hooks.example.com/SECRET-HOOK","integrationIds":{"0":"rule-a"}}]',
    '{"webhookUrl":"https://hooks.example.com/SECRET-HOOK","integrationIds":"rule-a"}',
    '"SECRET-TOKEN-123"',
    '5',
    'SECRET-TOKEN-123'
  ];
  const db = new AppDatabase(':memory:');
  try {
    for (const value of shapes) {
      db.setSetting('notification_config', value);
      assert.equal(db.notificationsReadError()?.reason, 'DAMAGED', value);
      assert.throws(() => db.getNotifications(), NotificationsUnreadableError, value);
      assert.equal(stored(db), value, value);
    }
    // The same fields in their own shape are read as they are stored.
    const routed = [{ id: 'a', webhookUrl: 'https://hooks.example.com/hook', signingSecret: 'signing-secret-0123456789', integrationIds: ['rule-a', 'rule-b'], includeSystemAlerts: false },
      { id: 'b', webhookUrl: 'https://hooks.example.com/hook', integrationIds: [] }];
    db.setSetting('notification_config', routed);
    assert.equal(db.notificationsReadError(), null);
    assert.deepEqual(db.getNotifications(), routed);
  } finally { db.close(); }

  // Regression: a string element was listed through safeNotification, which spread it into one property per character.
  const f = await fixture();
  try {
    f.db.setSetting('notification_config', '["SECRET-HOOK"]');
    const list = await f.request('GET', '/notifications');
    assert.deepEqual(list.json(), { notifications: [], unreadable: true, error: DAMAGED });
    assert.doesNotMatch(list.body, /SECRET|"0":/);
  } finally { await f.close(); }
});

test('a legacy singleton still upgrades; an empty legacy value, JSON null and a missing row read as none', () => {
  const db = new AppDatabase(':memory:');
  try {
    assert.equal(stored(db), undefined);
    assert.equal(db.notificationsReadError(), null);
    assert.equal(stored(db), undefined, 'the probe writes nothing');
    assert.deepEqual(db.getNotifications(), []);

    const legacy = { enabled: true, channel: 'SLACK', webhookUrl: 'https://hooks.slack.com/x', notifyOnFailure: true, notifyOnPermanentFailOnly: true };
    db.setSetting('notification_config', legacy);
    const text = stored(db);
    assert.equal(db.notificationsReadError(), null);
    assert.equal(stored(db), text, 'the probe does not upgrade');
    const [upgraded, ...rest] = db.getNotifications();
    assert.deepEqual(rest, []);
    assert.match(upgraded!.id, /^[a-f0-9-]{36}$/);
    assert.equal(upgraded!.name, 'Failure alert notification');
    assert.equal(upgraded!.webhookUrl, 'https://hooks.slack.com/x');
    assert.equal(upgraded!.channel, 'SLACK');
    assert.deepEqual(JSON.parse(stored(db)!), [upgraded]);
    assert.deepEqual(db.getNotifications(), [upgraded]);

    for (const value of [JSON.stringify({ ...legacy, webhookUrl: '' }), JSON.stringify({ enabled: false }), 'null', '[]']) {
      db.setSetting('notification_config', value);
      assert.equal(db.notificationsReadError(), null, value);
      assert.deepEqual(db.getNotifications(), [], value);
      assert.equal(stored(db), '[]', value);
    }
  } finally { db.close(); }
});

test('sendFailureAlert resolves false while destinations cannot be read and logs the fixed reason once until they load again', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); });
  const db = new AppDatabase(':memory:');
  const posts: string[] = [];
  const service = new AlertService(db, { resolve: resolvePublic, post: async (url: string) => { posts.push(url); return { status: 200 }; } });
  try {
    storeRaw(db, BROKEN);
    for (const entityKey of ['A-1', 'A-2', 'A-3']) assert.equal(await service.sendFailureAlert({ ...details, entityKey }), false);
    assert.deepEqual(logged, [DAMAGED]);
    // Another reason is another failure: logged once more.
    storeRaw(db, ENCRYPTED);
    assert.equal(await service.sendFailureAlert(details), false);
    assert.equal(await service.sendFailureAlert(details), false);
    assert.deepEqual(logged, [DAMAGED, KEY_MISSING]);
    assert.equal(stored(db), ENCRYPTED);

    assert.equal(db.discardUnreadableNotifications(), true);
    db.createNotification({ ...destination, webhookUrl: 'https://hooks.example.com/readable' });
    assert.equal(await service.sendFailureAlert(details), true);
    await tick();
    assert.deepEqual(posts, ['https://hooks.example.com/readable']);
    assert.equal(logged.length, 2);

    // After a successful load the same reason is logged again.
    storeRaw(db, ENCRYPTED);
    assert.equal(await service.sendFailureAlert({ ...details, entityKey: 'B-1' }), false);
    assert.equal(await service.sendFailureAlert({ ...details, entityKey: 'B-2' }), false);
    await tick();
    assert.deepEqual(logged, [DAMAGED, KEY_MISSING, KEY_MISSING]);
    assert.equal(posts.length, 1);
    assert.doesNotMatch(logged.join('\n'), /SECRET/);
  } finally { db.close(); }
});

test('sendFailureAlert also resolves false and logs once when loading the destinations fails unexpectedly', async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  const db = new AppDatabase(':memory:');
  const service = new AlertService(db, { resolve: resolvePublic, post: async () => ({ status: 200 }) });
  try {
    t.mock.method(db, 'getNotifications', () => { throw new Error('database is locked'); });
    assert.equal(await service.sendFailureAlert(details), false);
    assert.equal(await service.sendFailureAlert(details), false);
    assert.equal(logged.length, 1);
    assert.equal(logged[0]![0], 'Alert destinations could not be loaded');
  } finally { db.close(); }
});

test('health reports unreadable destinations as one alerts problem, also while paused, and the Inbox lists one system error', () => {
  const db = new AppDatabase(':memory:', { encryptionKey: 'unreadable-alerts-key' });
  const backups = new BackupService(db);
  const evaluate = () => {
    const report = buildHealthReport(db, backups, undefined, NOW);
    return { report, summary: inboxSummary(db, report, NOW), details: inboxDetails(db, report, NOW) };
  };
  try {
    db.createNotification(destination);
    let { report, summary, details: inbox } = evaluate();
    assert.equal(report.status, 'ok');
    assert.deepEqual(report.problems, []);
    assert.deepEqual(inbox.items.system, []);
    assert.equal(summary.total, 0);

    storeRaw(db, BROKEN);
    ({ report, summary, details: inbox } = evaluate());
    assert.equal(report.status, 'degraded');
    assert.deepEqual(report.problems, [{ area: 'alerts', message: DAMAGED }]);
    assert.deepEqual(inbox.items.system, [{ kind: 'ALERTS_UNREADABLE', severity: 'error', message: DAMAGED }]);
    assert.equal(summary.counts.system, 1);
    assert.equal(summary.total, 1);
    assert.equal(inbox.counts.system, 1);
    assert.doesNotMatch(JSON.stringify({ report, summary, inbox }), /SECRET/);
    assert.equal(stored(db), BROKEN);

    setMaintenancePaused(db, true);
    assert.deepEqual(evaluate().report.problems, [{ area: 'alerts', message: DAMAGED }]);
  } finally { db.close(); }

  const keyless = new AppDatabase(':memory:');
  try {
    storeRaw(keyless, ENCRYPTED);
    const report = buildHealthReport(keyless, new BackupService(keyless), undefined, NOW);
    assert.deepEqual(report.problems, [{ area: 'alerts', message: KEY_MISSING }]);
    assert.deepEqual(inboxDetails(keyless, report, NOW).items.system.map(item => [item.kind, item.severity]),
      [['ENCRYPTION_KEY_MISSING', 'warning'], ['ALERTS_UNREADABLE', 'error']]);
    assert.equal(stored(keyless), ENCRYPTED);
  } finally { keyless.close(); }
});

test('GET /api/health/details and GET /api/inbox report unreadable destinations without quoting them', async () => {
  const f = await fixture({ encryptionKey: 'unreadable-alerts-key' });
  try {
    storeRaw(f.db, BROKEN);
    const health = await f.request('GET', '/health/details');
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().status, 'degraded');
    assert.deepEqual(health.json().problems, [{ area: 'alerts', message: DAMAGED }]);
    assert.equal(health.json().inbox.counts.system, 1);
    const inbox = await f.request('GET', '/inbox');
    assert.equal(inbox.statusCode, 200);
    assert.deepEqual(inbox.json().items.system, [{ kind: 'ALERTS_UNREADABLE', severity: 'error', message: DAMAGED }]);
    assert.doesNotMatch(health.body + inbox.body, /SECRET/);
    assert.equal(stored(f.db), BROKEN);
  } finally { await f.close(); }
});

// The handler fixture of failedLogIntegration.test.ts, with a real AlertService over a database whose destinations cannot be read.
const OLD = '2025-01-01T00:00:00Z';
const NEW = '2025-02-01T00:00:00Z';
const freshState = { subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null };
const jiraFields = (summary: string, updated: string) => ({ project: { key: 'P' }, summary, description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' }, updated });

function handlerFixture(alertService: AlertService) {
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] };
  const link: any = { id: 'pair', integrationId: 'i', freshTicketId: 1, jiraIssueKey: 'P-1', metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} }
  } };
  const logs: any[] = [];
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getSyncLinkByFreshId: () => link,
    getIntegration: () => rule, saveSyncLink: () => {}, addLog: (log: any) => logs.push(log) };
  return { engine: new SyncEngine(db, alertService) as any, logs };
}

for (const [reason, value, message] of [['KEY_MISSING', ENCRYPTED, KEY_MISSING], ['DAMAGED', BROKEN, DAMAGED]] as const) {
  test(`a sync handler failure rethrows its own error when alert destinations cannot be read (${reason})`, async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    const alertsDb = new AppDatabase(':memory:');
    try {
      storeRaw(alertsDb, value);
      const f = handlerFixture(new AlertService(alertsDb));
      f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
        getTicket: async () => ({ id: 1, ...freshState, updated_at: OLD }),
        updateTicket: async () => { throw new Error('jira-to-fresh boom'); } } });
      await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: jiraFields('edited in Jira', NEW) } }), { message: 'jira-to-fresh boom' });
      f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
        getIssue: async () => ({ key: 'P-1', fields: jiraFields('subject', OLD) }),
        validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
        updateIssue: async () => { throw new Error('fresh-to-jira boom'); } } });
      await assert.rejects(f.engine.handleFreshEvent({ ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: NEW } }), { message: 'fresh-to-jira boom' });
      assert.deepEqual(f.logs.filter(log => log.status === 'FAILED').map(log => log.error), ['jira-to-fresh boom', 'fresh-to-jira boom']);
      assert.deepEqual(logged, [message]);
      assert.equal(stored(alertsDb), value);
    } finally { alertsDb.close(); }
  });
}
