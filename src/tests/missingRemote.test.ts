import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { PollingService } from '../services/polling/pollingService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { addConnections } from './helpers/connections.js';

/** A pair whose remote record is gone is alerted once and left out of periodic sweeps until a job completes while both records can be read again. */

function fixture() {
  const db = new AppDatabase(':memory:');
  const ids = addConnections(db);
  db.saveIntegration({ id: 'rule', name: 'Missing', enabled: true, direction: 'FRESH_TO_JIRA', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], ...ids } as any);
  db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7,
    lastSyncedAt: new Date().toISOString(), metadata: { pendingJiraFields: ['summary'] } });
  const alerts: any[] = [];
  let outcome: () => Promise<boolean> = async () => { throw { response: { status: 404 } }; };
  let probe: () => Promise<boolean> = async () => true;
  const engine = { getClients: () => ({}), handleJiraEvent: () => outcome(), handleFreshEvent: () => outcome(), linkRecordsReadable: () => probe(),
    withLinkLock: async <T>(_linkId: string, work: () => Promise<T>) => ({ acquired: true, value: await work() }) };
  const alertService = { sendFailureAlert: async (a: any) => { alerts.push(a); return true; } } as any;
  const worker: any = new QueueWorker(db, engine as any, alertService);
  const run = async (id: string) => {
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 7 }, maxAttempts: 5 });
    await worker.processNext();
    return (db as any).db.prepare('SELECT status FROM queue_jobs WHERE id = ?').get(id).status as string;
  };
  return { db, ids, alerts, run, succeed: () => { outcome = async () => true; }, setProbe: (next: () => Promise<boolean>) => { probe = next; }, engine, alertService };
}

test('a 404 marks the pair once, alerts once, and a completed job clears the mark only when both records are readable', async () => {
  const f = fixture();
  try {
    assert.equal(await f.run('first'), 'FAILED');
    const marked = f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 7)!;
    assert.match(marked.metadata!.missingRemote!.error, /404/);
    assert.deepEqual(marked.metadata!.pendingJiraFields, ['summary'], 'the rest of the link is untouched');
    assert.equal(f.alerts.length, 1);
    assert.equal(f.db.getLogs(20).filter(log => /was not found/.test(log.message)).length, 1);

    assert.equal(await f.run('second'), 'FAILED');
    assert.equal(f.alerts.length, 1, 'the same missing record is not alerted again');
    assert.equal(f.db.getLogs(20).filter(log => /was not found/.test(log.message)).length, 1);

    const logsBefore = f.db.getLogs(50).length;
    f.succeed();
    f.setProbe(async () => false);
    assert.equal(await f.run('third'), 'COMPLETED');
    assert.ok(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 7)!.metadata!.missingRemote, 'a completed job alone keeps the mark');
    assert.equal(f.alerts.length, 1);
    assert.equal(f.db.getLogs(50).length, logsBefore);

    f.setProbe(async () => true);
    assert.equal(await f.run('fourth'), 'COMPLETED');
    assert.equal(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 7)!.metadata!.missingRemote, undefined);
  } finally { f.db.close(); }
});

test('a probe that throws keeps the mark and does not fail the job', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture();
  try {
    f.db.setSyncLinkMissingRemote('link', { since: new Date().toISOString(), error: 'HTTP 404' });
    f.succeed();
    f.setProbe(async () => { throw { response: { status: 503 } }; });
    assert.equal(await f.run('probe'), 'COMPLETED');
    assert.ok(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 7)!.metadata!.missingRemote);
    const row = (f.db as any).db.prepare('SELECT attempts FROM queue_jobs WHERE id = ?').get('probe');
    assert.equal(row.attempts, 1, 'only the normal attempt is consumed');
    assert.equal(f.alerts.length, 0);
  } finally { f.db.close(); }
});

test('the job watchdog covers the probe: a probe that never answers terminates the worker without completing the job', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  try {
    f.db.setSyncLinkMissingRemote('link', { since: new Date().toISOString(), error: 'HTTP 404' });
    f.succeed();
    let release!: (readable: boolean) => void;
    f.setProbe(() => new Promise<boolean>(resolve => { release = resolve; }));
    let terminated = 0;
    const worker: any = new QueueWorker(f.db, f.engine as any, f.alertService, 1, { jobTimeoutMs: 25, terminate: () => { terminated++; } });
    f.db.pushQueueJob({ id: 'hang', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 7 }, maxAttempts: 5 });
    const processing = worker.processNext();
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(25);
    release(true);
    await processing;
    assert.equal(terminated, 1);
    const status = (f.db as any).db.prepare('SELECT status FROM queue_jobs WHERE id = ?').get('hang').status;
    assert.notEqual(status, 'COMPLETED');
    assert.ok(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 7)!.metadata!.missingRemote, 'a late answer does not clear the mark');
  } finally { f.db.close(); }
});

test('a 404 for an unlinked record still alerts', async () => {
  const f = fixture();
  try {
    f.db.retireSyncLink('rule', 'link', 'P-1', 7);
    assert.equal(await f.run('first'), 'FAILED');
    assert.equal(await f.run('second'), 'FAILED');
    assert.equal(f.alerts.length, 2);
  } finally { f.db.close(); }
});

test('the linked-record sweep skips a pair marked as missing', async () => {
  const f = fixture();
  try {
    f.db.saveSyncLink({ id: 'other', integrationId: 'rule', jiraIssueId: '2', jiraIssueKey: 'P-2', freshTicketId: 8, lastSyncedAt: new Date().toISOString() });
    f.db.setSyncLinkMissingRemote('link', { since: new Date().toISOString(), error: 'HTTP 404' });
    const clients = { jiraClient: {}, freshClient: { getUpdatedTickets: async () => [] }, ...f.ids };
    await new PollingService(f.db, { getClients: () => clients } as any).runOnce();
    const swept = (f.db as any).db.prepare('SELECT payload FROM queue_jobs').all().map((row: any) => JSON.parse(row.payload).freshTicketId);
    assert.deepEqual(swept, [8]);
  } finally { f.db.close(); }
});
