import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

const rule: IntegrationRule = {
  id: 'rule', name: 'Unassigned', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
};

function queueRow(db: AppDatabase, id: string): any {
  return (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
}

/** An engine with the real client resolution and recording handlers. */
function fixture(options: { withIntegration?: boolean; handlerError?: Error } = {}) {
  const db = new AppDatabase(':memory:');
  if (options.withIntegration !== false) db.saveIntegration(rule);
  const alertsSent: any[] = [];
  const alerts = { sendFailureAlert: async (a: any) => { alertsSent.push(a); return true; } };
  const engine = new SyncEngine(db, alerts as any);
  const handled: any[] = [];
  const record = async (event: any) => { handled.push(event); if (options.handlerError) throw options.handlerError; };
  engine.handleJiraEvent = record as any;
  engine.handleFreshEvent = record as any;
  const worker = new QueueWorker(db, engine, alerts as any);
  return { db, engine, worker, alertsSent, handled };
}

const run = (worker: QueueWorker) => (worker as any).processNext() as Promise<boolean>;

test('POLL_SYNC and MANUAL_SYNC jobs of an integration without connections are postponed by 60 s without an attempt', async () => {
  const f = fixture();
  try {
    f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
    f.db.pushQueueJob({ id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'rule', freshTicketId: 7 }, maxAttempts: 5 });
    assert.equal(await run(f.worker), true, 'a deferral goes straight on to other jobs');
    assert.equal(await run(f.worker), true);
    for (const id of ['poll', 'manual']) {
      const row = queueRow(f.db, id);
      assert.equal(row.status, 'PENDING');
      assert.equal(row.attempts, 0);
      assert.equal(row.deferral_reason, 'No Jira/Freshworks connection assigned');
      assert.equal(row.scheduled_by, 'CONNECTION');
      assert.ok(Number.isFinite(Date.parse(row.deferred_at)), 'the deferral is dated');
      assert.equal(row.last_error, null, 'a deferral is not an error');
      const delaySec = (Date.parse(row.scheduled_at) - Date.now()) / 1000;
      assert.ok(delaySec > 55 && delaySec <= 60, `expected ~60 s, got ${delaySec}`);
    }
    assert.equal(f.handled.length, 0);
    assert.equal(f.alertsSent.length, 0);
    assert.equal(await run(f.worker), false, 'postponed jobs are not claimable until due');
    assert.equal((f.db as any).db.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE status = 'FAILED'").get().n, 0);
  } finally { f.db.close(); }
});

test('a missing connection row is reported as unavailable', async () => {
  const f = fixture();
  try {
    f.db.saveIntegration({ ...rule, jiraConnectionId: 'gone-jira', freshConnectionId: 'gone-fresh' });
    f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
    await run(f.worker);
    const row = queueRow(f.db, 'poll');
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 0);
    assert.equal(row.deferral_reason, 'Jira or Freshworks connection is unavailable');
    assert.equal(row.scheduled_by, 'CONNECTION');
    assert.equal(row.last_error, null, 'a deferral is not an error');
    assert.equal(f.handled.length, 0);
    assert.equal(f.alertsSent.length, 0);
  } finally { f.db.close(); }
});

test('a postponed job runs normally once connections are assigned and it is due', async () => {
  const f = fixture();
  try {
    f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
    await run(f.worker);
    assert.equal(f.handled.length, 0);

    f.db.saveIntegration({ ...rule, ...addConnections(f.db) });
    (f.db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = 'poll'").run();
    assert.equal(await run(f.worker), true);
    assert.equal(f.handled.length, 1);
    assert.equal(f.handled[0].integrationId, 'rule');
    assert.equal(queueRow(f.db, 'poll').status, 'COMPLETED');
    assert.equal(f.alertsSent.length, 0);
  } finally { f.db.close(); }
});

test('a job of a deleted integration is not postponed: it consumes attempts and fails with an alert', async () => {
  const f = fixture({ withIntegration: false, handlerError: new Error('Jira or Freshworks connection is missing') });
  try {
    f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'deleted', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 1 });
    assert.equal(await run(f.worker), true);
    assert.equal(f.handled.length, 1);
    const row = queueRow(f.db, 'poll');
    assert.equal(row.status, 'FAILED');
    assert.equal(row.attempts, 1);
    assert.equal(f.alertsSent.length, 1);
  } finally { f.db.close(); }
});

// Text that does not parse, and valid JSON without the required baseUrl (JFSHD-208).
for (const config of ['SECRET-TOKEN-123', '{"email":"a","apiToken":"SECRET-TOKEN-123"}']) {
  test(`a job of a rule whose connection cannot be read is postponed 60 s without an attempt (${config})`, async () => {
    const f = fixture();
    try {
      const ids = addConnections(f.db);
      f.db.saveIntegration({ ...rule, ...ids });
      (f.db as any).db.prepare('UPDATE connections SET config = ? WHERE id = ?').run(config, ids.jiraConnectionId);
      f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
      assert.equal(await run(f.worker), true);
      const row = queueRow(f.db, 'poll');
      assert.equal(row.status, 'PENDING');
      assert.equal(row.attempts, 0);
      assert.match(row.deferral_reason, /^Jira connection ".*" \(.*\) cannot be read/);
      assert.equal(row.scheduled_by, 'CONNECTION');
      assert.equal(row.last_error, null, 'a deferral is not an error');
      for (const text of [row.deferral_reason, row.last_error ?? '']) assert.doesNotMatch(text, /SECRET/);
      const delaySec = (Date.parse(row.scheduled_at) - Date.now()) / 1000;
      assert.ok(delaySec > 55 && delaySec <= 60, `expected ~60 s, got ${delaySec}`);
      assert.equal(f.handled.length, 0);
      assert.equal(f.alertsSent.length, 0);
      assert.equal((f.db as any).db.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE status = 'FAILED'").get().n, 0);
    } finally { f.db.close(); }
  });
}

test('after a connection deferral the worker goes straight on: a healthy rule\'s background job runs in the same burst', async () => {
  const f = fixture();
  try {
    const ids = addConnections(f.db);
    f.db.saveIntegration({ ...rule, ...ids });
    (f.db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(ids.jiraConnectionId);
    f.db.saveIntegration({ ...rule, id: 'healthy', name: 'Healthy', ...addConnections(f.db) });
    f.db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']);
    f.db.enqueuePollingEntities('healthy', 'JIRA_TO_FRESH', ['H-1'], { priority: QUEUE_PRIORITY.SWEEP });

    // The worker claims again at once after true and idles pollIntervalMs after false: one burst, no idle tick.
    const results: boolean[] = [];
    while (results.length < 10 && (results.length === 0 || results.at(-1))) results.push(await run(f.worker));
    assert.deepEqual(results, [true, true, true, true, true, true, false]);
    assert.deepEqual(f.handled.map(event => [event.integrationId, event.issue.key]), [['healthy', 'H-1']]);
    const rows = (f.db as any).db.prepare("SELECT status, attempts FROM queue_jobs WHERE json_extract(payload, '$.integrationId') = 'rule'").all();
    assert.deepEqual(rows, Array(5).fill({ status: 'PENDING', attempts: 0 }));
  } finally { f.db.close(); }
});

test('a getClients failure other than an unreadable connection takes the normal retry path', async () => {
  const f = fixture();
  try {
    const ids = addConnections(f.db);
    f.db.saveIntegration({ ...rule, ...ids });
    // An invalid cloudId: the client cannot be built, but the connection can be read.
    (f.db as any).db.prepare('UPDATE connections SET config = ? WHERE id = ?')
      .run('{"baseUrl":"https://test.atlassian.net","email":"a","apiToken":"SECRET-TOKEN-123","cloudId":"SECRET/CLOUD"}', ids.jiraConnectionId);
    f.db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
    assert.equal(await run(f.worker), true);
    const row = queueRow(f.db, 'poll');
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 1, 'the attempt is used');
    assert.doesNotMatch(row.last_error, /cannot be read|connection is unavailable|connection assigned/);
    assert.doesNotMatch(row.last_error, /SECRET/);
    assert.deepEqual(f.worker.getOutcomeCounts(), [{ type: 'POLL_SYNC', outcome: 'retried', count: 1 }]);
    assert.equal(f.handled.length, 0);
  } finally { f.db.close(); }
});
