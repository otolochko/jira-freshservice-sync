import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { PollingService } from '../services/polling/pollingService.js';
import type { IntegrationRule } from '../types/index.js';

function rows(db: AppDatabase): any[] {
  return (db as any).db.prepare('SELECT * FROM queue_jobs ORDER BY rowid').all();
}
function rowFor(db: AppDatabase, key: string): any[] {
  return rows(db).filter(row => row.status === 'PENDING' && JSON.parse(row.payload).jiraKey === key);
}
/** Make every job due in insertion order, regardless of the wall clock. */
function stagger(db: AppDatabase): void {
  (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2000-01-01', '+' || rowid || ' seconds')").run();
}

test('a due background job is claimed after a normal job enqueued later', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['BG-1'], { priority: QUEUE_PRIORITY.SWEEP });
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['N-1']);
    stagger(db);
    assert.equal(db.claimNextJob()!.payload.jiraKey, 'N-1');
    assert.equal(db.claimNextJob()!.payload.jiraKey, 'BG-1');
  } finally { db.close(); }
});

test('background jobs are claimed in scheduled order when no normal job is due', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['BG-1', 'BG-2'], { priority: QUEUE_PRIORITY.SWEEP });
    stagger(db);
    assert.equal(db.claimNextJob()!.payload.jiraKey, 'BG-1');
    assert.equal(db.claimNextJob()!.payload.jiraKey, 'BG-2');
    assert.equal(db.claimNextJob(), null);
  } finally { db.close(); }
});

test('a normal enqueue raises a waiting background job without adding a second one', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['X-1'], { priority: QUEUE_PRIORITY.SWEEP });
    assert.equal(rowFor(db, 'X-1')[0].priority, QUEUE_PRIORITY.SWEEP);
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['X-1']);
    const pending = rowFor(db, 'X-1');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].priority, QUEUE_PRIORITY.DISCOVERY);
  } finally { db.close(); }
});

test('a background enqueue never lowers a waiting normal job', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['X-1']);
    db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['X-1'], { priority: QUEUE_PRIORITY.SWEEP });
    const pending = rowFor(db, 'X-1');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].priority, QUEUE_PRIORITY.DISCOVERY);
  } finally { db.close(); }
});

test('polling queues discovered records as normal and sweep-only links as background', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: IntegrationRule = {
      id: 'rule', name: 'Polling', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
      jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
      issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
      syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    db.saveIntegration(rule);
    for (const [i, key] of ['P-1', 'P-2'].entries()) {
      db.saveSyncLink({ id: `link-${i}`, integrationId: 'rule', jiraIssueId: String(200 + i), jiraIssueKey: key, freshTicketId: 100 + i } as any);
    }
    const clients = { jiraClient: { searchIssues: async () => ({ issues: [{ key: 'P-1' }], isLast: true }) }, freshClient: {} };
    await new PollingService(db, { getClients: () => clients } as any).runOnce();
    const byKey = new Map(rows(db).map(row => [JSON.parse(row.payload).jiraKey, row]));
    assert.equal(byKey.size, 2);
    assert.equal(byKey.get('P-1').priority, QUEUE_PRIORITY.DISCOVERY);
    assert.equal(byKey.get('P-2').priority, QUEUE_PRIORITY.SWEEP);
  } finally { db.close(); }
});

test('a database created before the priority column gains it on open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-priority-'));
  const file = path.join(dir, 'sync.db');
  try {
    new AppDatabase(file).close();
    const raw = new Database(file);
    raw.exec('DROP INDEX idx_queue_claim; DROP INDEX idx_queue_fair; ALTER TABLE queue_jobs DROP COLUMN priority');
    raw.close();
    const upgraded = new AppDatabase(file);
    try {
      const h: Database.Database = (upgraded as any).db;
      const cols = (h.prepare('PRAGMA table_info(queue_jobs)').all() as Array<{ name: string }>).map(c => c.name);
      assert.ok(cols.includes('priority'));
      upgraded.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['X-1']);
      assert.equal(rows(upgraded)[0].priority, QUEUE_PRIORITY.DISCOVERY);
    } finally { upgraded.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
