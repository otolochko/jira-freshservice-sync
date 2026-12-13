import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { SyncLogStatus } from '../types/index.js';
import { currentLogRun, withLogRun } from '../db/logRun.js';
import { AlertService } from '../services/notifications/alertService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';

/** Sync log entries are grouped by run: the processing of one record, with its retries. */

let seq = 0;
const entry = (over: any = {}): any => ({ id: `log-${++seq}`, triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'updated', ...over });

function memoryDb(t: { after: (fn: () => void) => void }) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

test('entries written inside a run share its id and direction; an entry outside a run is its own run', async t => {
  const db = memoryDb(t);
  await withLogRun({ runId: 'job-1', direction: 'JIRA_TO_FRESH' }, async () => {
    db.addLog(entry({ id: 'a' }));
    await Promise.resolve();
    db.addLog(entry({ id: 'b', action: 'SYNC_COMMENTS' }));
  });
  db.addLog(entry({ id: 'alone' }));
  const logs = db.getLogs().sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(logs.map(log => [log.id, log.runId, log.attempt, log.direction]),
    [['a', 'job-1', 1, 'JIRA_TO_FRESH'], ['alone', 'alone', 1, undefined], ['b', 'job-1', 1, 'JIRA_TO_FRESH']]);
});

test('a run without an id gets a generated one, and a nested run joins the outer one', async t => {
  const db = memoryDb(t);
  await withLogRun({}, async () => {
    const outer = currentLogRun()!.runId;
    assert.match(outer, /^[0-9a-f-]{36}$/);
    await withLogRun({ runId: 'inner', direction: 'FRESH_TO_JIRA' }, async () => { db.addLog(entry({ id: 'nested' })); });
    assert.equal(db.getLogs()[0].runId, outer);
  });
  assert.equal(currentLogRun(), undefined);
});

test('a retry with the same run id is the next attempt and decides the run status', async t => {
  const db = memoryDb(t);
  const execute = (logs: any[]) => withLogRun({ runId: 'job-1' }, async () => { for (const log of logs) db.addLog(log); });
  await execute([entry({ message: 'ticket updated' }), entry({ action: 'SYNC_COMMENTS', status: 'FAILED', message: 'comment failed', error: 'HTTP 500' })]);
  let [run] = db.getLogRuns();
  assert.deepEqual([run.status, run.attempts, run.entries.length, run.message, run.error], ['FAILED', 1, 2, 'comment failed', 'HTTP 500']);

  await execute([entry({ status: 'SKIPPED', message: 'unchanged' }), entry({ action: 'SYNC_COMMENTS', message: 'comment delivered' })]);
  [run] = db.getLogRuns();
  assert.deepEqual([run.status, run.attempts, run.entries.length], ['SUCCESS', 2, 4]);
  assert.deepEqual(run.entries.map(log => log.attempt), [1, 1, 2, 2]);
  assert.equal(run.message, 'unchanged'); // the record's own entry of the latest attempt
  assert.equal(run.error, undefined);
  assert.equal(db.getLogRuns().length, 1);
});

test('a run with only skipped entries is SKIPPED', async t => {
  const db = memoryDb(t);
  await withLogRun({ runId: 'job-1' }, async () => { db.addLog(entry({ status: 'SKIPPED', message: 'filtered out' })); });
  assert.equal(db.getLogRuns()[0].status, 'SKIPPED');
});

test('runs are listed by latest activity, filtered by run status and paginated', async t => {
  const db = memoryDb(t);
  const run = (runId: string, status: string) => withLogRun({ runId }, async () => { db.addLog(entry({ status })); });
  await run('first', 'SUCCESS');
  await run('second', 'FAILED');
  db.addLog(entry({ id: 'single', status: 'SKIPPED' }));
  await run('third', 'SUCCESS');
  await run('first', 'FAILED'); // a later attempt moves the run to the top and changes its status
  const ids = (...args: Parameters<AppDatabase['getLogRuns']>) => db.getLogRuns(...args).map(r => r.runId);
  assert.deepEqual(ids(), ['first', 'third', 'single', 'second']);
  assert.deepEqual(ids(50, 0, 'FAILED'), ['first', 'second']);
  assert.deepEqual(ids(50, 0, 'SUCCESS'), ['third']);
  assert.deepEqual(ids(50, 0, 'SKIPPED'), ['single']);
  assert.deepEqual(ids(2, 1), ['third', 'single']);
  assert.deepEqual(ids(50, 4), []);
});

test('the run label comes from the record entry, not from a sub-task entry', async t => {
  const db = memoryDb(t);
  await withLogRun({ runId: 'job-1', direction: 'JIRA_TO_FRESH' }, async () => {
    db.addLog(entry({ action: 'SYNC_SUBTASK', jiraKey: 'P-2', freshId: 7, message: 'sub-task' }));
    db.addLog(entry({ action: 'UPDATE_TICKET', integrationId: 'rule', jiraKey: 'P-1', freshId: 7, message: 'ticket updated' }));
  });
  const [run] = db.getLogRuns();
  assert.deepEqual([run.jiraKey, run.freshId, run.integrationId, run.direction, run.triggerSource, run.message],
    ['P-1', 7, 'rule', 'JIRA_TO_FRESH', 'POLLING', 'ticket updated']);
  assert.ok(run.startedAt && run.endedAt);
});

test('a link reconcile run is labelled with no record; its entries and other RECONCILE runs keep theirs', async t => {
  const db = memoryDb(t);
  const reconcile = { triggerSource: 'MANUAL', action: 'RECONCILE', status: 'SKIPPED', integrationId: 'rule', payload: { reconcileTaskId: 'task-1' } };
  await withLogRun({ runId: 'task-1' }, async () => {
    db.addLog(entry({ ...reconcile, status: 'SUCCESS', message: 'Link reconcile started' }));
    db.addLog(entry({ ...reconcile, jiraKey: 'SD-3', message: 'Reconcile: Jira SD-3 has no pairing evidence' }));
    db.addLog(entry({ ...reconcile, action: 'LINK', status: 'SUCCESS', jiraKey: 'SD-5', freshId: 20, message: 'Linked' }));
  });
  // A rejected creation is a RECONCILE entry of one record, a run of its own.
  db.addLog(entry({ id: 'reject', triggerSource: 'MANUAL', action: 'RECONCILE', jiraKey: 'SD-9', message: 'Rejected uncertain creation of Jira SD-9' }));
  const run = db.getLogRun('task-1')!;
  assert.deepEqual([run.jiraKey, run.freshId, run.integrationId, run.action], [undefined, undefined, 'rule', 'RECONCILE']);
  assert.deepEqual(run.entries.map(log => [log.jiraKey, log.freshId]), [[null, null], ['SD-3', null], ['SD-5', 20]]);
  assert.deepEqual(db.getLogRuns().map(listed => [listed.runId, listed.jiraKey ?? null, listed.freshId ?? null]),
    [['reject', 'SD-9', null], ['task-1', null, null]]);
});

test('log rows written before runs existed become single-entry runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-runs-'));
  try {
    const file = path.join(dir, 'sync.db');
    const initial = new AppDatabase(file);
    initial.addLog(entry({ id: 'old-1' }));
    initial.addLog(entry({ id: 'old-2', status: 'FAILED' }));
    initial.close();
    const raw = new Database(file);
    raw.exec('DROP INDEX idx_logs_run');
    for (const column of ['run_id', 'attempt', 'direction']) raw.exec(`ALTER TABLE sync_logs DROP COLUMN ${column}`);
    raw.close();
    const migrated = new AppDatabase(file);
    try {
      assert.deepEqual(migrated.getLogRuns().map(run => [run.runId, run.status, run.attempts, run.entries.length]),
        [['old-2', 'FAILED', 1, 1], ['old-1', 'SUCCESS', 1, 1]]);
    } finally { migrated.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the engine opens a run per event and the queue worker names it after the job', async t => {
  const db = memoryDb(t);
  const seen: any[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.handlerContext = () => { seen.push(currentLogRun()); throw new Error('stop'); };
  await assert.rejects(engine.handleJiraEvent({ runId: 'given', issue: { key: 'P-1' } }));
  await assert.rejects(engine.handleFreshEvent({ ticket: { id: 1 } }));
  assert.deepEqual([seen[0].runId, seen[0].direction, seen[1].direction], ['given', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
  assert.match(seen[1].runId, /^[0-9a-f-]{36}$/);

  const events: any[] = [];
  const worker = new QueueWorker(db, { handleJiraEvent: async (event: any) => { events.push(event); }, handleFreshEvent: async (event: any) => { events.push(event); } } as any,
    { sendFailureAlert: async () => {} } as any);
  db.pushQueueJob({ id: 'job-poll', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 3 });
  db.pushQueueJob({ id: 'job-manual', type: 'MANUAL_SYNC', payload: { freshTicketId: 5 }, maxAttempts: 3 });
  await (worker as any).processNext();
  await (worker as any).processNext();
  assert.deepEqual(events.map(event => event.runId).sort(), ['job-manual', 'job-poll']);
});

test('GET /api/logs/runs returns runs with their entries and validates its query', async t => {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  t.after(async () => {
    await app.close();
    db.close();
    if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN;
    else process.env.MANAGEMENT_API_TOKEN = prior;
  });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: new AlertService(db) });
  await withLogRun({ runId: 'job-1', direction: 'JIRA_TO_FRESH' }, async () => {
    db.addLog(entry({ id: 'x', jiraKey: 'P-1' }));
    db.addLog(entry({ id: 'y', action: 'SYNC_COMMENTS', status: 'FAILED', error: 'HTTP 500' }));
  });
  const admin = { authorization: 'Bearer test-management' };
  const get = (query = '') => app.inject({ url: `/api/logs/runs${query}`, headers: admin });
  const { runs } = (await get()).json();
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].runId, runs[0].status, runs[0].attempts, runs[0].jiraKey, runs[0].direction], ['job-1', 'FAILED', 1, 'P-1', 'JIRA_TO_FRESH']);
  assert.deepEqual(runs[0].entries.map((log: any) => log.id), ['x', 'y']);
  assert.equal((await get('?status=SUCCESS')).json().runs.length, 0);
  const single = (await get('?runId=job-1&limit=1&offset=5&status=SUCCESS')).json().runs;
  assert.deepEqual(single.map((run: any) => [run.runId, run.status, run.entries.length]), [['job-1', 'FAILED', 2]]);
  assert.deepEqual((await get('?runId=unknown')).json(), { runs: [], nextCursor: null });
  assert.equal((await get('?runId=')).statusCode, 400);
  assert.equal((await get(`?runId=${'x'.repeat(101)}`)).statusCode, 400);
  assert.equal((await get('?limit=0')).statusCode, 400);
  assert.equal((await get('?status=NOPE')).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/logs/runs' })).statusCode, 401);
});

test('getLogRuns matches the grouped-SQL reference on a randomized dataset', t => {
  const db = memoryDb(t);
  const conn = (db as any).db;
  const statuses = ['SUCCESS', 'FAILED', 'SKIPPED'];
  let seed = 12345;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const insert = conn.prepare("INSERT INTO sync_logs (id, trigger_source, action, status, message, run_id, attempt) VALUES (?, 'T', 'A', ?, 'm', ?, ?)");
  for (let i = 0; i < 1500; i++) insert.run(`r-${i}`, statuses[rnd(3)], `run-${rnd(120)}`, 1 + rnd(3));
  const reference = (limit: number, offset: number, wanted: number | null) => (conn.prepare(`
    SELECT run_id, MAX(rowid) AS last_row,
      MAX(attempt * 4 + CASE status WHEN 'FAILED' THEN 2 WHEN 'SUCCESS' THEN 1 ELSE 0 END) AS grade
    FROM sync_logs GROUP BY run_id
    HAVING @wanted IS NULL OR grade % 4 = @wanted
    ORDER BY last_row DESC LIMIT @limit OFFSET @offset`).all({ wanted, limit, offset }) as any[]).map(r => r.run_id);
  const grades: Array<[SyncLogStatus | undefined, number | null]> = [[undefined, null], ['FAILED', 2], ['SUCCESS', 1], ['SKIPPED', 0]];
  for (const [status, wanted] of grades) {
    for (const [limit, offset] of [[50, 0], [7, 0], [7, 5], [10, 33], [200, 0], [5, 500], [1, 0]]) {
      const actual = db.getLogRuns(limit, offset, status);
      assert.deepEqual(actual.map(run => run.runId), reference(limit, offset, wanted), `${status} ${limit}/${offset}`);
      for (const run of actual) {
        const rows = conn.prepare('SELECT status, attempt FROM sync_logs WHERE run_id = ?').all(run.runId) as any[];
        const latest = Math.max(...rows.map(r => r.attempt));
        const worst = Math.max(...rows.filter(r => r.attempt === latest).map(r => statuses.indexOf(r.status) === 1 ? 2 : statuses.indexOf(r.status) === 0 ? 1 : 0));
        assert.equal(run.attempts, latest);
        assert.equal(run.status, worst === 2 ? 'FAILED' : worst === 1 ? 'SUCCESS' : 'SKIPPED');
        assert.equal(run.entries.length, rows.length);
      }
    }
  }
});

test('getLogRun returns one run like getLogRuns does, or null', async t => {
  const db = memoryDb(t);
  const execute = (logs: any[]) => withLogRun({ runId: 'job-1' }, async () => { for (const log of logs) db.addLog(log); });
  await execute([entry({ id: 'a', status: 'FAILED' })]);
  await execute([entry({ id: 'b' })]);
  db.addLog(entry({ id: 'other' }));
  const run = db.getLogRun('job-1')!;
  assert.deepEqual([run.runId, run.status, run.attempts], ['job-1', 'SUCCESS', 2]);
  assert.deepEqual(run.entries.map(log => log.id), ['a', 'b']);
  assert.deepEqual(run, db.getLogRuns(10).find(r => r.runId === 'job-1'));
  assert.equal(db.getLogRun('missing'), null);
});
