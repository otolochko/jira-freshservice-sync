import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, SyncLink } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

const timestamp = '2000-01-01T00:00:00.000Z';
const rule: IntegrationRule = {
  id: 'rule', name: 'Resync', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
  createdAt: timestamp, updatedAt: timestamp
};
const link: SyncLink = {
  id: 'link', integrationId: rule.id, jiraIssueId: '101', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: timestamp
};
const secondLink: SyncLink = { ...link, id: 'link-2', jiraIssueId: '102', jiraIssueKey: 'P-2', freshTicketId: 8 };

function openDb(t: TestContext): AppDatabase {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function rows(db: AppDatabase): any[] {
  return (db as any).db.prepare('SELECT * FROM queue_jobs ORDER BY rowid').all();
}

test('enqueueResyncLinks creates one background job per link with the resync payload and dedup key', (t) => {
  const db = openDb(t);
  const links = [link, secondLink];
  assert.deepEqual(db.enqueueResyncLinks(rule.id, links), { queued: 2, alreadyQueued: 0 });
  assert.deepEqual(rows(db).map(row => ({
    type: row.type, status: row.status, payload: JSON.parse(row.payload),
    priority: row.priority, maxAttempts: row.max_attempts, dedupKey: row.dedup_key
  })), links.map(item => ({
    type: 'RESYNC_LINK', status: 'PENDING',
    payload: { integrationId: rule.id, linkId: item.id, jiraKey: item.jiraIssueKey, freshTicketId: item.freshTicketId },
    priority: QUEUE_PRIORITY.RESYNC, maxAttempts: 5, dedupKey: JSON.stringify(['RESYNC_LINK', rule.id, item.id])
  })));
});

test('enqueueLinkSync gives a waiting background resync job of the link its direction and the MANUAL tier', (t) => {
  const db = openDb(t);
  db.saveIntegration({ ...rule, ...addConnections(db) });
  // A bulk resync queued while the manual link was writing its artifacts.
  db.enqueueResyncLinks(rule.id, [link]);
  const [waiting] = rows(db);
  assert.equal(waiting.priority, QUEUE_PRIORITY.RESYNC);

  assert.deepEqual(db.enqueueLinkSync(rule.id, link, 'JIRA_TO_FRESH'), { jobId: waiting.id, queued: false });
  const [job, ...rest] = rows(db);
  assert.equal(rest.length, 0);
  assert.equal(job.priority, QUEUE_PRIORITY.MANUAL);
  assert.deepEqual(JSON.parse(job.payload), { integrationId: rule.id, linkId: link.id, jiraKey: 'P-1', freshTicketId: 7, direction: 'JIRA_TO_FRESH' });
});

test('enqueueResyncLinks deduplicates pending jobs and queues a new job after claim', (t) => {
  const db = openDb(t);
  assert.deepEqual(db.enqueueResyncLinks(rule.id, [link]), { queued: 1, alreadyQueued: 0 });
  const [original] = rows(db);
  assert.deepEqual(db.enqueueResyncLinks(rule.id, [link]), { queued: 0, alreadyQueued: 1 });
  assert.deepEqual(rows(db).map(row => row.id), [original.id]);

  assert.equal(db.claimNextJob()?.id, original.id);
  assert.deepEqual(db.enqueueResyncLinks(rule.id, [link]), { queued: 1, alreadyQueued: 0 });
  const [claimed, pending] = rows(db);
  assert.equal(rows(db).length, 2);
  assert.equal(claimed.status, 'PROCESSING');
  assert.equal(pending.status, 'PENDING');
  assert.notEqual(pending.id, claimed.id);
  assert.equal(pending.dedup_key, claimed.dedup_key);
});

test('a due normal poll job is claimed before an earlier resync job', (t) => {
  const db = openDb(t);
  db.enqueueResyncLinks(rule.id, [link]);
  db.enqueuePollingEntities(rule.id, 'JIRA_TO_FRESH', [link.jiraIssueKey]);
  (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2000-01-01', '+' || rowid || ' seconds')").run();

  assert.equal(db.claimNextJob()?.type, 'POLL_SYNC');
  assert.equal(db.claimNextJob()?.type, 'RESYNC_LINK');
});

test('deleting an integration removes only its pending resync jobs', (t) => {
  const db = openDb(t);
  db.saveIntegration(rule);
  db.saveIntegration({ ...rule, id: 'other' });
  db.enqueueResyncLinks(rule.id, [link, secondLink]);
  db.enqueueResyncLinks('other', [{ ...link, integrationId: 'other' }]);

  assert.deepEqual(db.deleteIntegration(rule.id), { status: 'removed', jobsRemoved: 2 });
  assert.deepEqual(rows(db).map(row => ({
    type: row.type, status: row.status, integrationId: JSON.parse(row.payload).integrationId
  })), [{ type: 'RESYNC_LINK', status: 'PENDING', integrationId: 'other' }]);
});

function workerFixture(t: TestContext, withConnections = true) {
  const db = openDb(t);
  db.saveIntegration(withConnections ? { ...rule, ...addConnections(db) } : rule);
  const alerts = { sendFailureAlert: t.mock.fn(async () => true) };
  const engine = new SyncEngine(db, alerts as any);
  const resyncLink = t.mock.method(engine, 'resyncLink', async () => true);
  const worker = new QueueWorker(db, engine, alerts as any);
  const run = () => (worker as any).processNext() as Promise<boolean>;
  return { db, alerts, resyncLink, run };
}

test('the worker passes the integration, link and queue job ID to resyncLink and completes the job', async (t) => {
  const f = workerFixture(t);
  f.db.enqueueResyncLinks(rule.id, [link]);
  const [job] = rows(f.db);

  assert.equal(await f.run(), true);
  assert.deepEqual(f.resyncLink.mock.calls.map(call => call.arguments), [[rule.id, link.id, job.id]]);
  assert.equal(rows(f.db)[0].status, 'COMPLETED');
});

test('a resync job without a link ID fails on its first attempt', async (t) => {
  const f = workerFixture(t);
  f.db.pushQueueJob({
    id: 'invalid', type: 'RESYNC_LINK',
    payload: { integrationId: rule.id, jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId }, maxAttempts: 5
  });

  await f.run();
  const [job] = rows(f.db);
  assert.equal(job.status, 'FAILED');
  assert.equal(job.attempts, 1);
  assert.match(job.last_error, /Invalid resync job/);
  assert.equal(f.resyncLink.mock.callCount(), 0);
});

test('a resync job without usable connections is postponed without consuming an attempt', async (t) => {
  const f = workerFixture(t, false);
  f.db.enqueueResyncLinks(rule.id, [link]);

  const before = Date.now();
  assert.equal(await f.run(), true);
  const [job] = rows(f.db);
  assert.equal(job.status, 'PENDING');
  assert.equal(job.attempts, 0);
  assert.equal(job.deferral_reason, 'No Jira/Freshworks connection assigned');
  assert.equal(job.scheduled_by, 'CONNECTION');
  assert.equal(job.last_error, null, 'a deferral is not an error');
  assert.ok(Date.parse(job.scheduled_at) >= before + 60_000);
  assert.equal(f.resyncLink.mock.callCount(), 0);
  assert.equal(f.alerts.sendFailureAlert.mock.callCount(), 0);
});

test('a resync rate limit postpones the job without consuming an attempt and holds back the integration', async (t) => {
  const f = workerFixture(t);
  f.resyncLink.mock.mockImplementation(async () => {
    throw { response: { status: 429, headers: { 'retry-after': '120' } } };
  });
  f.db.enqueueResyncLinks(rule.id, [link]);

  const before = Date.now();
  assert.equal(await f.run(), true);
  const [job] = rows(f.db);
  assert.equal(job.status, 'PENDING');
  assert.equal(job.attempts, 0);
  assert.ok(Date.parse(job.scheduled_at) >= before + 120_000);

  // A job queued during the pause is postponed when claimed, without calling the provider or using an attempt.
  f.db.enqueueResyncLinks(rule.id, [secondLink]);
  assert.equal(await f.run(), true);
  assert.equal(f.resyncLink.mock.callCount(), 1);
  assert.equal(rows(f.db)[1].attempts, 0);
  assert.ok(Date.parse(rows(f.db)[1].scheduled_at) >= before + 120_000);
  assert.equal(await f.run(), false);
});
