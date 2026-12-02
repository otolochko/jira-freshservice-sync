import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../db/database.js';

test('restart fails exhausted crashed jobs and reclaims only remaining attempts', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'queue-crash-'));
  const file = path.join(dir, 'sync.db');
  let db = new AppDatabase(file);
  try {
    const sqlite = (db as any).db;
    const insert = sqlite.prepare(`INSERT INTO queue_jobs(id,type,payload,status,attempts,max_attempts,retry_budget)
      VALUES (?, 'MANUAL_SYNC', '{"jiraKey":"P-1"}', 'PROCESSING', ?, 5, ?)`);
    insert.run('exhausted', 5, null);
    insert.run('remaining', 4, null);
    insert.run('outage', 5, 12);
    insert.run('outage-exhausted', 12, 12);
    db.close();
    db = new AppDatabase(file);
    assert.equal(db.getQueueJob('exhausted')?.status, 'FAILED');
    assert.equal(db.getQueueJob('outage-exhausted')?.status, 'FAILED');
    assert.equal(db.getQueueJob('remaining')?.status, 'PENDING');
    assert.equal(db.getQueueJob('outage')?.status, 'PENDING');
    assert.equal(db.getQueueJob('remaining')?.attempts, 4);
    db.retryFailedJobs(['exhausted']);
    assert.equal(db.getQueueJob('exhausted')?.attempts, 0);
    assert.equal((db as any).db.prepare('SELECT retry_budget FROM queue_jobs WHERE id = ?').get('exhausted').retry_budget, null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('scheduled retries persist effective outage budget for restart recovery', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.pushQueueJob({ id: 'outage', type: 'MANUAL_SYNC', payload: { jiraKey: 'P-1' }, maxAttempts: 5, scheduledAt: new Date(0).toISOString() });
    db.claimNextJob();
    db.failJob('outage', 'upstream outage', 30, 12);
    assert.equal((db as any).db.prepare('SELECT retry_budget FROM queue_jobs WHERE id = ?').get('outage').retry_budget, 12);
  } finally { db.close(); }
});
