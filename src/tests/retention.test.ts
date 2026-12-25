import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import type { MigrationTask } from '../types/index.js';

const OPTS = { completedJobsHours: 24, failedJobsDays: 30, logsDays: 30 };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().slice(0, 19).replace('T', ' ');
const H = 3600_000;
const D = 24 * H;

function raw(db: AppDatabase): any {
  return (db as any).db;
}
function addJob(db: AppDatabase, id: string, status: string, updatedAt: string): void {
  raw(db).prepare("INSERT INTO queue_jobs (id, type, payload, status, updated_at) VALUES (?, 'POLL_SYNC', '{}', ?, ?)").run(id, status, updatedAt);
}
function addLogAt(db: AppDatabase, id: string, createdAt: string): void {
  raw(db).prepare("INSERT INTO sync_logs (id, trigger_source, action, status, message, created_at) VALUES (?, 'TEST', 'TEST', 'SUCCESS', 'm', ?)").run(id, createdAt);
}
const ids = (db: AppDatabase, table: string) => (raw(db).prepare(`SELECT id FROM ${table} ORDER BY id`).all() as any[]).map(r => r.id);

test('completed jobs are purged after their window only', () => {
  const db = new AppDatabase(':memory:');
  addJob(db, 'old', 'COMPLETED', ago(25 * H));
  addJob(db, 'recent', 'COMPLETED', ago(2 * H));
  const res = db.purgeExpired(OPTS);
  assert.equal(res.completedJobs, 1);
  assert.deepEqual(ids(db, 'queue_jobs'), ['recent']);
  db.close();
});

test('failed jobs use their own longer window', () => {
  const db = new AppDatabase(':memory:');
  addJob(db, 'old', 'FAILED', ago(31 * D));
  addJob(db, 'mid', 'FAILED', ago(5 * D));
  const res = db.purgeExpired(OPTS);
  assert.equal(res.failedJobs, 1);
  assert.deepEqual(ids(db, 'queue_jobs'), ['mid']);
  db.close();
});

test('pending and processing jobs are never purged', () => {
  const db = new AppDatabase(':memory:');
  addJob(db, 'p', 'PENDING', ago(400 * D));
  addJob(db, 'q', 'PROCESSING', ago(400 * D));
  const res = db.purgeExpired(OPTS);
  assert.deepEqual(res, { completedJobs: 0, failedJobs: 0, logs: 0, creationIntents: 0, migrationItems: 0 });
  assert.deepEqual(ids(db, 'queue_jobs'), ['p', 'q']);
  db.close();
});

test('the cutoff is compared directly: rows on either side of the boundary', () => {
  const db = new AppDatabase(':memory:');
  const now = new Date('2026-06-15T12:00:00.000Z');
  addJob(db, 'before', 'COMPLETED', '2026-06-14 11:59:59');
  addJob(db, 'at', 'COMPLETED', '2026-06-14 12:00:00');
  addJob(db, 'after', 'COMPLETED', '2026-06-14 12:00:01');
  addLogAt(db, 'log-before', '2026-05-16 11:59:59');
  addLogAt(db, 'log-at', '2026-05-16 12:00:00');
  db.purgeExpired(OPTS, now);
  assert.deepEqual(ids(db, 'queue_jobs'), ['after', 'at']);
  assert.deepEqual(ids(db, 'sync_logs'), ['log-at']);
  db.close();
});

test('the purge selects use the created_at / (status, updated_at) indexes', () => {
  const db = new AppDatabase(':memory:');
  const plan = (sql: string) => (raw(db).prepare(`EXPLAIN QUERY PLAN ${sql}`).all('2026-01-01 00:00:00') as any[]).map(r => r.detail).join('\n');
  const logs = plan('SELECT rowid FROM sync_logs WHERE created_at < ? LIMIT 5000');
  const jobs = plan("SELECT rowid FROM queue_jobs WHERE status = 'COMPLETED' AND updated_at < ? LIMIT 5000");
  assert.match(logs, /USING (COVERING )?INDEX idx_logs_created_at/, logs);
  assert.match(jobs, /USING (COVERING )?INDEX idx_queue_status_updated/, jobs);
  db.close();
});

test('old logs are purged, recent kept', () => {
  const db = new AppDatabase(':memory:');
  addLogAt(db, 'old', ago(31 * D));
  addLogAt(db, 'recent', ago(1 * D));
  const res = db.purgeExpired(OPTS);
  assert.equal(res.logs, 1);
  assert.deepEqual(ids(db, 'sync_logs'), ['recent']);
  db.close();
});

test('batching deletes every expired row', () => {
  const db = new AppDatabase(':memory:');
  const conn = raw(db);
  const old = ago(40 * D);
  conn.transaction(() => {
    const ins = conn.prepare("INSERT INTO sync_logs (id, trigger_source, action, status, message, created_at) VALUES (?, 'TEST', 'TEST', 'SUCCESS', 'm', ?)");
    for (let i = 0; i < 12_001; i++) ins.run(`l${i}`, old);
  })();
  addLogAt(db, 'keep', ago(D));
  const res = db.purgeExpired(OPTS);
  assert.equal(res.logs, 12_001);
  assert.deepEqual(ids(db, 'sync_logs'), ['keep']);
  db.close();
});

function addIntent(db: AppDatabase, direction: string, sourceId: string, over: { result?: boolean; rejected?: number; createdAt?: string; sourceConnectionId?: string } = {}): void {
  const connectionId = over.sourceConnectionId ?? '';
  raw(db).prepare('INSERT INTO creation_intents (direction, source_connection_id, source_id, integration_id, marker, remote_result, rejected, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(direction, connectionId, sourceId, 'i1', `marker-${direction}-${connectionId}-${sourceId}`, over.result === false ? null : '{"id":1}', over.rejected ?? 0, over.createdAt ?? ago(40 * D));
}

test('only resolved, linked, old creation intents are purged', () => {
  const db = new AppDatabase(':memory:');
  const conn = raw(db);
  conn.pragma('foreign_keys = OFF');
  const link = conn.prepare("INSERT INTO sync_links (id, integration_id, jira_issue_id, jira_issue_key, fresh_ticket_id) VALUES (?, 'i1', ?, ?, ?)");
  link.run('l1', '1', 'ENG-1', 101);
  link.run('l2', '2', 'ENG-2', 102);
  link.run('l3', '3', 'ENG-3', 103);
  link.run('l4', '4', 'ENG-4', 104);
  addIntent(db, 'JIRA_TO_FRESH', 'ENG-1');                                       // purged
  addIntent(db, 'FRESH_TO_JIRA', '102');                                         // purged
  addIntent(db, 'JIRA_TO_FRESH', 'ENG-2', { createdAt: ago(5 * D) });            // recent
  addIntent(db, 'JIRA_TO_FRESH', 'ENG-3', { result: false });                    // unresolved
  addIntent(db, 'FRESH_TO_JIRA', '104', { result: false, rejected: 1 });         // rejected
  addIntent(db, 'JIRA_TO_FRESH', 'ENG-9');                                       // resolved, no link
  addIntent(db, 'FRESH_TO_JIRA', '999');                                         // resolved, no link
  addIntent(db, 'FRESH_TO_JIRA', '1');                                           // fresh id 1 is not jira key / other ids
  const res = db.purgeExpired(OPTS);
  assert.equal(res.creationIntents, 2);
  const left = (conn.prepare('SELECT direction, source_id FROM creation_intents ORDER BY direction, source_id').all() as any[]).map(r => `${r.direction}:${r.source_id}`);
  assert.deepEqual(left, ['FRESH_TO_JIRA:1', 'FRESH_TO_JIRA:104', 'FRESH_TO_JIRA:999', 'JIRA_TO_FRESH:ENG-2', 'JIRA_TO_FRESH:ENG-3', 'JIRA_TO_FRESH:ENG-9']);
  db.close();
});

test('creation intent retention requires a link on the source connection in both directions', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const conn = raw(db);
  conn.pragma('foreign_keys = OFF');
  conn.prepare(`INSERT INTO sync_links (id, integration_id, jira_connection_id, fresh_connection_id, jira_issue_id, jira_issue_key, fresh_ticket_id)
    VALUES ('l5', 'i1', 'jB', 'fB', '5', 'ENG-5', 105)`).run();

  addIntent(db, 'JIRA_TO_FRESH', 'ENG-5', { sourceConnectionId: 'jA' });
  addIntent(db, 'JIRA_TO_FRESH', 'ENG-5', { sourceConnectionId: 'jB' });
  addIntent(db, 'FRESH_TO_JIRA', '105', { sourceConnectionId: 'fA' });
  addIntent(db, 'FRESH_TO_JIRA', '105', { sourceConnectionId: 'fB' });

  assert.equal(db.purgeExpired(OPTS).creationIntents, 2);
  assert.deepEqual(conn.prepare(`SELECT direction, source_connection_id, source_id FROM creation_intents ORDER BY direction`).all(), [
    { direction: 'FRESH_TO_JIRA', source_connection_id: 'fA', source_id: '105' },
    { direction: 'JIRA_TO_FRESH', source_connection_id: 'jA', source_id: 'ENG-5' },
  ]);
});

test('the items of an old finished migration are purged; a paused or recent one keeps them and every task row stays', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  raw(db).prepare("INSERT INTO integrations (id,name,jira_project_key,jira_issue_type,direction,field_mappings) VALUES ('rule','rule','TEST','Task','BIDIRECTIONAL','[]')").run();
  const tasks: Array<[string, string, string]> = [
    ['completed', 'COMPLETED', ago(31 * D)], ['failed', 'FAILED', ago(31 * D)], ['cancelled', 'CANCELLED', ago(31 * D)],
    ['paused', 'PAUSED', ago(400 * D)], ['running', 'RUNNING', ago(400 * D)], ['recent', 'COMPLETED', ago(29 * D)]
  ];
  for (const [id, status, updatedAt] of tasks) {
    db.createMigrationTask({ id, integrationId: 'rule', direction: 'JIRA_TO_FRESH', totalItems: 2, processedItems: 0, successItems: 0, failedItems: 0,
      status: 'RUNNING', createdAt: '', updatedAt: '' }, 'site');
    db.addMigrationItems(id, ['TEST-1', 'TEST-2']);
    db.finishMigrationItem(id, 'TEST-1', { status: 'FAILED', reason: 'boom' });
    db.updateMigrationProgress(id, { status: status as MigrationTask['status'] });
    raw(db).prepare('UPDATE migration_tasks SET updated_at = ? WHERE id = ?').run(updatedAt, id);
  }
  const rows = () => raw(db).prepare('SELECT * FROM migration_tasks ORDER BY id').all();
  const before = rows();
  assert.deepEqual(db.purgeExpired(OPTS), { completedJobs: 0, failedJobs: 0, logs: 0, creationIntents: 0, migrationItems: 6 });
  assert.deepEqual(raw(db).prepare('SELECT task_id, COUNT(*) AS n FROM migration_items GROUP BY task_id ORDER BY task_id').all(),
    [{ task_id: 'paused', n: 2 }, { task_id: 'recent', n: 2 }, { task_id: 'running', n: 2 }]);
  assert.deepEqual(rows(), before);
  const completed = db.getMigrationTask('completed')!;
  assert.deepEqual([completed.processedItems, completed.failedItems, completed.retryableItems], [1, 1, 0]);
});
