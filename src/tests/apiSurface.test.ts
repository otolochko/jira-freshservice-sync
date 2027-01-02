import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections, addFreshConnection, addJiraConnection } from './helpers/connections.js';

const TOKEN = 'surface-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture(options: { encryptionKey?: string; syncEngine?: Partial<SyncEngine> } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:', { encryptionKey: options.encryptionKey });
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db),
    syncEngine: (options.syncEngine ?? {}) as SyncEngine
  });
  await app.ready();
  return {
    app, db,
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

const SECRETS = {
  jiraToken: 'FAKE-JIRA-TOKEN-1234567890',
  freshKey: 'FAKE-FRESH-KEY-0987654321',
  webhook: 'https://hooks.example.com/services/FAKE-WEBHOOK-SECRET-ABCDEF',
  signingSecret: 'FAKE-SIGNING-SECRET-1234567890'
};

function storeSettings(db: AppDatabase): void {
  addJiraConnection(db, { config: { baseUrl: 'https://fake.atlassian.net', email: 'fake@example.com', apiToken: SECRETS.jiraToken, serviceAccountId: 'acc-1' } });
  addFreshConnection(db, { config: { platform: 'freshservice', domain: 'fake.freshservice.com', apiKey: SECRETS.freshKey, serviceAgentId: 5 } });
  db.setNotificationConfig({ enabled: true, channel: 'SLACK', webhookUrl: SECRETS.webhook, notifyOnFailure: true, notifyOnPermanentFailOnly: true, signingSecret: SECRETS.signingSecret });
}

for (const encrypted of [false, true]) {
  test(`settings endpoints never return stored secrets (${encrypted ? 'encrypted' : 'plaintext'} storage)`, async () => {
    const f = await fixture({ encryptionKey: encrypted ? 'surface-test-encryption-key' : undefined });
    try {
      storeSettings(f.db);
      const bodies: string[] = [];
      for (const url of ['/api/connections?type=jira', '/api/connections?type=fresh', '/api/settings/notifications', '/api/notifications']) {
        const response = await f.app.inject({ url, headers: admin });
        assert.equal(response.statusCode, 200);
        bodies.push(response.body);
      }
      const all = bodies.join('\n');
      for (const secret of [SECRETS.jiraToken, SECRETS.freshKey, SECRETS.webhook, 'FAKE-WEBHOOK-SECRET', SECRETS.signingSecret]) {
        assert.ok(!all.includes(secret), `leaked ${secret}`);
      }
      // Notification records carry an always-empty `apiKey` (Opsgenie); only a filled one would be a leak.
      // The signing secret has no key at all, only `signingSecretConfigured`.
      assert.ok(!/apiToken|"apiKey":"[^"]|"signingSecret"/.test(all));
      // Non-secret fields stay visible so the dashboard can show what is configured.
      assert.deepEqual(JSON.parse(bodies[0]).connections[0].config, { baseUrl: 'https://fake.atlassian.net', email: 'fake@example.com', serviceAccountId: 'acc-1' });
      assert.equal(JSON.parse(bodies[1]).connections[0].config.domain, 'fake.freshservice.com');
      const notifications = JSON.parse(bodies[2]);
      assert.equal(notifications.webhookUrl, '');
      assert.equal(notifications.webhookConfigured, true);
      assert.equal(notifications.channel, 'SLACK');
      // The secret is stored, so the sweep above did not pass on a record without one.
      assert.equal(notifications.signingSecretConfigured, true);
      assert.equal(JSON.parse(bodies[3]).notifications[0].signingSecretConfigured, true);
      assert.equal(f.db.getNotifications()[0].signingSecret, SECRETS.signingSecret);
    } finally { await f.close(); }
  });
}

test('saving notification settings keeps the stored webhook when the URL is omitted and never echoes it', async () => {
  const f = await fixture();
  try {
    storeSettings(f.db);
    const response = await f.app.inject({ method: 'POST', url: '/api/settings/notifications', headers: admin,
      payload: { enabled: true, channel: 'TEAMS', webhookUrl: '' } });
    assert.equal(response.statusCode, 200);
    assert.ok(!response.body.includes('FAKE-WEBHOOK-SECRET'));
    assert.equal(f.db.getNotificationConfig()!.webhookUrl, SECRETS.webhook);
    assert.equal(f.db.getNotificationConfig()!.channel, 'TEAMS');
  } finally { await f.close(); }
});

test('integration lifecycle: create, read, list, update keeps id and createdAt, delete, then 404', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const beforeCreate = Date.now();
    const created = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'cycle', name: 'First', jiraProjectKey: 'CYC', jiraIssueType: 'Task', ...connections } });
    const afterCreate = Date.now();
    assert.equal(created.statusCode, 200);
    const rule = created.json().integration;
    assert.equal(rule.id, 'cycle');
    // Automatic assignee matching is opt-in for new rules.
    assert.deepEqual(rule.userSync, { autoMapByEmail: false, userMappings: [] });

    const fetched = await f.app.inject({ url: '/api/integrations/cycle', headers: admin });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.json().id, 'cycle');
    assert.equal(fetched.json().name, 'First');
    // The create response carries the ISO timestamp taken in JavaScript; storage returns SQLite's CURRENT_TIMESTAMP,
    // taken a moment later and cut to whole seconds, so the two can name different seconds. Both are taken during the
    // request; the stored one can read up to a second earlier than its start.
    const createdAt = fetched.json().createdAt;
    const stored = Date.parse(createdAt.replace(' ', 'T') + 'Z');
    assert.ok(Math.floor(beforeCreate / 1000) * 1000 <= stored && stored <= afterCreate, `${createdAt} outside the request`);
    const responded = Date.parse(rule.createdAt);
    assert.ok(beforeCreate <= responded && responded <= afterCreate, `${rule.createdAt} outside the request`);

    const list = (await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations;
    assert.deepEqual(list.map((item: any) => item.id), ['cycle']);

    const updated = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'cycle', name: 'Second', jiraProjectKey: 'CYC', jiraIssueType: 'Bug' } });
    // Omitting the connections on update keeps the stored ones.
    assert.equal(updated.json().integration.jiraConnectionId, connections.jiraConnectionId);
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().integration.id, 'cycle');
    assert.equal(updated.json().integration.createdAt, createdAt);
    const after = (await f.app.inject({ url: '/api/integrations/cycle', headers: admin })).json();
    assert.equal(after.createdAt, createdAt);
    assert.equal(after.name, 'Second');
    assert.equal(after.jiraIssueType, 'Bug');
    assert.equal((await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations.length, 1);

    const removed = await f.app.inject({ method: 'DELETE', url: '/api/integrations/cycle', headers: admin });
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { success: true, jobsRemoved: 0 });
    assert.equal((await f.app.inject({ url: '/api/integrations/cycle', headers: admin })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/integrations/cycle', headers: admin })).statusCode, 404);
    assert.deepEqual((await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations, []);
  } finally { await f.close(); }
});

test('resync requires the token, turns enqueue errors into 400 and returns queue counts with 202', async () => {
  const calls: string[] = [];
  const f = await fixture({ syncEngine: {
    enqueueResync: async (id: string) => {
      calls.push(id);
      if (id === 'missing') throw new Error('Integration missing not found');
      return { total: 3, queued: 2, alreadyQueued: 1 };
    }
  } });
  try {
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations/known/resync' })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations/known/resync', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
    assert.deepEqual(calls, []);

    const unknown = await f.app.inject({ method: 'POST', url: '/api/integrations/missing/resync', headers: admin });
    assert.equal(unknown.statusCode, 400);
    assert.deepEqual(unknown.json(), { error: 'Integration missing not found' });

    const ok = await f.app.inject({ method: 'POST', url: '/api/integrations/known/resync', headers: admin });
    assert.equal(ok.statusCode, 202);
    assert.deepEqual(ok.json(), { success: true, total: 3, queued: 2, alreadyQueued: 1 });
    assert.deepEqual(calls, ['missing', 'known']);
  } finally { await f.close(); }
});

test('manual sync validates the body, resolves the integration and enqueues a MANUAL_SYNC job', async () => {
  const f = await fixture();
  try {
    const post = (payload: unknown) => f.app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload: payload as object });
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/sync/manual', payload: { jiraKey: 'A-1' } })).statusCode, 401);

    for (const invalid of [{}, { jiraKey: 'A-1', freshTicketId: 5 }, { freshTicketId: 'abc' }, { freshTicketId: 0 }, { jiraKey: '' }]) {
      assert.equal((await post(invalid)).statusCode, 400, JSON.stringify(invalid));
    }
    assert.equal(f.db.claimNextJob(), null);

    assert.equal((await post({ jiraKey: 'A-1', integrationId: 'nope' })).statusCode, 404);

    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'off', jiraProjectKey: 'A', jiraIssueType: 'Task', enabled: false } });
    const disabled = await post({ jiraKey: 'A-1', integrationId: 'off' });
    assert.equal(disabled.statusCode, 400);
    assert.match(disabled.json().error, /disabled/);

    const connections = addConnections(f.db);
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'one-way', jiraProjectKey: 'A', jiraIssueType: 'Task', direction: 'JIRA_TO_FRESH', ...connections } });
    assert.equal((await post({ freshTicketId: 7, integrationId: 'one-way' })).statusCode, 400);
    assert.equal(f.db.claimNextJob(), null);

    const ok = await post({ jiraKey: 'A-1', integrationId: 'one-way' });
    assert.equal(ok.statusCode, 200);
    const { success, jobId } = ok.json();
    assert.equal(success, true);
    const job = f.db.claimNextJob()!;
    assert.equal(job.id, jobId);
    assert.equal(job.type, 'MANUAL_SYNC');
    assert.deepEqual(job.payload, { jiraKey: 'A-1', integrationId: 'one-way' });
    assert.equal(job.maxAttempts, 3);

    // Without an integration id, a single candidate can be selected without an existing link.
    assert.equal((await post({ freshTicketId: 42 })).statusCode, 400);
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'both-ways', jiraProjectKey: 'B', jiraIssueType: 'Task', ...connections } });
    const bare = await post({ freshTicketId: 42 });
    assert.equal(bare.statusCode, 200);
    const bareJob = f.db.claimNextJob()!;
    assert.equal(bareJob.id, bare.json().jobId);
    assert.deepEqual(bareJob.payload, { freshTicketId: 42, integrationId: 'both-ways' });
  } finally { await f.close(); }
});

test('manual creation recovery confirms an existing paused link and forwards the selected source to its worker', async () => {
  const events: unknown[] = [];
  const syncEngine = {
    getClients: () => ({} as NonNullable<ReturnType<SyncEngine['getClients']>>),
    handleFreshEvent: async (event: unknown) => { events.push(event); return true; }
  };
  const f = await fixture();
  try {
    const created = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'recovery', jiraProjectKey: 'A', jiraIssueType: 'Task', ...addConnections(f.db) } });
    assert.equal(created.statusCode, 200);

    const request = { method: 'POST' as const, url: '/api/sync/manual', headers: admin,
      payload: { freshTicketId: 7, integrationId: 'recovery', resumeCreationRecovery: true } };
    assert.equal((await f.app.inject(request)).statusCode, 409);
    f.db.saveSyncLink({ id: 'recovered', integrationId: 'recovery', jiraIssueId: '1', jiraIssueKey: 'A-1',
      freshTicketId: 7, lastSyncedAt: '', metadata: { creationRecoveryNeedsReview: true } });

    const lookup = await f.app.inject({ url: '/api/integrations/recovery/links?freshTicketId=7', headers: admin });
    assert.equal(lookup.json().link.creationRecoveryNeedsReview, true);

    const accepted = await f.app.inject(request);
    assert.equal(accepted.statusCode, 200);
    const alerts = new AlertService(f.db);
    const worker = new QueueWorker(f.db, Object.assign(new SyncEngine(f.db, alerts), syncEngine), alerts);
    await (worker as any).processNext();
    assert.deepEqual(events, [{ triggerSource: 'MANUAL', integrationId: 'recovery', runId: accepted.json().jobId,
      ticket: { id: 7 }, resumeCreationRecovery: true, resumeCreationRecoveryLinkId: 'recovered' }]);
  } finally { await f.close(); }
});

test('manual sync validates the Jira project of the selected integration case-insensitively', async () => {
  const f = await fixture();
  try {
    const rule = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id: 'aaa', jiraProjectKey: 'AAA', jiraIssueType: 'Task', ...addConnections(f.db) } });
    assert.equal(rule.statusCode, 200, rule.body);
    const post = (jiraKey: string) => f.app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin,
      payload: { jiraKey, integrationId: 'aaa' } });

    const mismatch = await post('BBB-1');
    assert.equal(mismatch.statusCode, 400);
    assert.equal(mismatch.json().error, 'Jira issue BBB-1 does not belong to project AAA of the selected integration');
    assert.equal(f.db.claimNextJob(), null);

    const match = await post('aaa-1');
    assert.equal(match.statusCode, 200, match.body);
    const job = f.db.claimNextJob();
    assert.ok(job);
    assert.equal(job.id, match.json().jobId);
    assert.equal(job.type, 'MANUAL_SYNC');
    assert.equal(job.payload.integrationId, 'aaa');
  } finally { await f.close(); }
});

test('manual sync selects the only linked integration among matching rules for either record type', async () => {
  const f = await fixture();
  try {
    for (const id of ['rule-a', 'rule-b']) {
      const rule = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
        payload: { id, enabled: true, direction: 'BIDIRECTIONAL', jiraProjectKey: 'AAA', jiraIssueType: 'Task', ...addConnections(f.db) } });
      assert.equal(rule.statusCode, 200, rule.body);
    }
    f.db.saveSyncLink({ id: 'link-a', integrationId: 'rule-a', jiraIssueId: '1', jiraIssueKey: 'AAA-1',
      freshTicketId: 7, lastSyncedAt: '' });
    f.db.saveSyncLink({ id: 'link-b', integrationId: 'rule-b', jiraIssueId: '2', jiraIssueKey: 'AAA-2',
      freshTicketId: 8, lastSyncedAt: '' });
    const post = (payload: { jiraKey: string } | { freshTicketId: number }) =>
      f.app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload });

    for (const payload of [{ jiraKey: 'AAA-3' }, { freshTicketId: 9 }]) {
      const ambiguous = await post(payload);
      assert.equal(ambiguous.statusCode, 400);
      assert.equal(ambiguous.json().error, 'integrationId is required: several integrations match this record');
      assert.equal(f.db.claimNextJob(), null);
    }

    for (const { payload, integrationId } of [
      { payload: { jiraKey: 'AAA-1' }, integrationId: 'rule-a' },
      { payload: { freshTicketId: 8 }, integrationId: 'rule-b' },
    ]) {
      const match = await post(payload);
      assert.equal(match.statusCode, 200, match.body);
      const job = f.db.claimNextJob();
      assert.ok(job);
      assert.equal(job.id, match.json().jobId);
      assert.equal(job.type, 'MANUAL_SYNC');
      assert.deepEqual(job.payload, { ...payload, integrationId });
    }
  } finally { await f.close(); }
});

test('one corrupt rule row: the rule list, export, manual sync and links still answer, and the row can be deleted (JFSHD-140)', async () => {
  const f = await fixture();
  try {
    for (const [id, name, key] of [['good', 'Good', 'P-1'], ['bad', 'Bad', 'P-2']] as const) {
      const rule = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
        payload: { id, name, jiraProjectKey: 'P', jiraIssueType: 'Task', ...addConnections(f.db) } });
      assert.equal(rule.statusCode, 200, rule.body);
      f.db.saveSyncLink({ id: `link-${id}`, integrationId: id, jiraIssueId: key, jiraIssueKey: key, freshTicketId: Number(key.slice(2)), lastSyncedAt: '' });
    }
    // V8 quotes the stored text in a JSON.parse error.
    (f.db as any).db.prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'bad');
    const get = (url: string) => f.app.inject({ url, headers: admin });
    const bodies: string[] = [];

    const list = await get('/api/integrations');
    bodies.push(list.body);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().integrations.map((rule: { id: string }) => rule.id), ['good']);
    assert.deepEqual(list.json().invalid, [{ id: 'bad', name: 'Bad', enabled: true }]);
    assert.equal(list.json().summary.bad.links, 1);

    const exported = await get('/api/integrations/export');
    bodies.push(exported.body);
    assert.equal(exported.statusCode, 200, exported.body);
    assert.deepEqual(exported.json().integrations.map((rule: { name: string }) => rule.name), ['Good']);

    const manual = await f.app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload: { jiraKey: 'P-1' } });
    bodies.push(manual.body);
    assert.equal(manual.statusCode, 200, manual.body);
    assert.ok(manual.json().jobId);

    const links = await get('/api/links');
    bodies.push(links.body);
    assert.equal(links.statusCode, 200, links.body);
    assert.equal(links.json().links.find((link: { id: string }) => link.id === 'link-bad').integrationName, null);
    assert.equal(links.json().links.find((link: { id: string }) => link.id === 'link-good').integrationName, 'Good');

    const removed = await f.app.inject({ method: 'DELETE', url: '/api/integrations/bad', headers: admin });
    bodies.push(removed.body);
    assert.equal(removed.statusCode, 200, removed.body);
    const after = await get('/api/integrations');
    assert.deepEqual(after.json().invalid, []);
    assert.deepEqual(after.json().integrations.map((rule: { id: string }) => rule.id), ['good']);
    for (const body of bodies) assert.doesNotMatch(body, /SECRET/);
  } finally { await f.close(); }
});

test('stats expose the documented counters as numbers and reflect stored data', async () => {
  const f = await fixture();
  try {
    const keys = ['syncLinksCount', 'syncedTasksCount', 'queuePendingCount', 'queueFailedCount', 'successLogsCount', 'errorLogsCount', 'activeIntegrationsCount'];
    const empty = (await f.app.inject({ url: '/api/stats', headers: admin })).json();
    assert.deepEqual(Object.keys(empty).sort(), [...keys].sort());
    for (const key of keys) assert.equal(empty[key], 0, key);

    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: 's1', jiraProjectKey: 'S', jiraIssueType: 'Task', ...addConnections(f.db) } });
    await f.app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload: { jiraKey: 'S-1' } });
    f.db.addLog({ id: 'l1', triggerSource: 'MANUAL', action: 'CREATE_TICKET', status: 'SUCCESS', message: 'ok' });
    f.db.addLog({ id: 'l2', triggerSource: 'MANUAL', action: 'CREATE_TICKET', status: 'FAILED', message: 'bad' });
    const stats = (await f.app.inject({ url: '/api/stats', headers: admin })).json();
    for (const key of keys) assert.equal(typeof stats[key], 'number', key);
    assert.equal(stats.activeIntegrationsCount, 1);
    assert.equal(stats.queuePendingCount, 1);
    assert.equal(stats.successLogsCount, 1);
    assert.equal(stats.errorLogsCount, 1);
  } finally { await f.close(); }
});

test('log paging rejects invalid parameters and returns the requested slice', async () => {
  const f = await fixture();
  try {
    const raw = (f.db as any).db;
    for (let i = 1; i <= 5; i++) {
      f.db.addLog({ id: `log-${i}`, triggerSource: 'MANUAL', action: 'UPDATE_ISSUE', status: i % 2 ? 'SUCCESS' : 'FAILED', message: `m${i}` });
      // Distinct, ordered timestamps (newest first = log-5) make the paging order deterministic.
      raw.prepare('UPDATE sync_logs SET created_at = ? WHERE id = ?').run(`2026-01-01 00:00:0${i}`, `log-${i}`);
    }
    const ids = async (query: string) => (await f.app.inject({ url: `/api/logs${query}`, headers: admin })).json().logs.map((log: any) => log.id);

    for (const query of ['?limit=0', '?limit=501', '?limit=abc', '?limit=1.5', '?offset=-1', '?offset=x', '?status=BOGUS', '?status=success']) {
      const response = await f.app.inject({ url: `/api/logs${query}`, headers: admin });
      assert.equal(response.statusCode, 400, query);
      assert.deepEqual(response.json(), { error: 'Invalid log query' });
    }
    assert.equal((await f.app.inject({ url: '/api/logs' })).statusCode, 401);

    assert.deepEqual(await ids(''), ['log-5', 'log-4', 'log-3', 'log-2', 'log-1']);
    assert.deepEqual(await ids('?limit=2'), ['log-5', 'log-4']);
    assert.deepEqual(await ids('?limit=2&offset=2'), ['log-3', 'log-2']);
    assert.deepEqual(await ids('?limit=2&offset=4'), ['log-1']);
    assert.deepEqual(await ids('?offset=10'), []);
    assert.deepEqual(await ids('?status=FAILED'), ['log-4', 'log-2']);
    assert.deepEqual(await ids('?status=SUCCESS&limit=1&offset=1'), ['log-3']);
    assert.deepEqual(await ids('?status=SKIPPED'), []);
    assert.deepEqual(await ids('?limit=500'), ['log-5', 'log-4', 'log-3', 'log-2', 'log-1']);
  } finally { await f.close(); }
});
