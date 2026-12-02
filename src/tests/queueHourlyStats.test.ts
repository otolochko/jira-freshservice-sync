import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';

const TOKEN = 'queue-hourly-token';
let seq = 0;

/** Inserts a queue job whose updated_at is `hoursAgo` hours before now (SQLite UTC format). */
function insert(db: AppDatabase, status: string, hoursAgo: number): void {
  (db as any).db.prepare(`
    INSERT INTO queue_jobs (id, type, payload, status, updated_at)
    VALUES (?, 'POLL_SYNC', '{}', ?, datetime('now', ?))
  `).run(`job-${++seq}`, status, `-${hoursAgo * 60} minutes`);
}

const currentHour = () => new Date().toISOString().slice(0, 13) + ':00:00Z';

test('zero-fills a contiguous window of N hours, oldest first, ending with the current hour', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const hours = db.getQueueHourlyStats(24);
  assert.equal(hours.length, 24);
  assert.equal(hours[23].hour, currentHour());
  for (let i = 1; i < 24; i++) assert.equal(Date.parse(hours[i].hour) - Date.parse(hours[i - 1].hour), 3_600_000);
  assert.deepEqual(hours[0], { hour: hours[0].hour, completed: 0, failed: 0 });
});

test('counts COMPLETED and FAILED jobs by the hour of updated_at; other statuses and older jobs are excluded', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  insert(db, 'COMPLETED', 0);
  insert(db, 'COMPLETED', 0);
  insert(db, 'FAILED', 0);
  insert(db, 'PENDING', 0);
  insert(db, 'PROCESSING', 0);
  insert(db, 'COMPLETED', 5);
  insert(db, 'FAILED', 5);
  insert(db, 'COMPLETED', 30);
  const hours = db.getQueueHourlyStats(24);
  const now = hours[23];
  assert.equal(now.completed, 2);
  assert.equal(now.failed, 1);
  // A job five hours ago lands in hour index 18, unless the minute offset crosses into the next bucket.
  const earlier = hours.filter((_, i) => i < 23);
  assert.equal(earlier.reduce((sum, h) => sum + h.completed, 0), 1);
  assert.equal(earlier.reduce((sum, h) => sum + h.failed, 0), 1);
  assert.equal(hours.reduce((sum, h) => sum + h.completed + h.failed, 0), 5, 'the job 30 hours ago is outside the window');
});

test('GET /api/stats/queue-hourly requires the token and returns 24 hours', async t => {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
    }
  });
  insert(db, 'COMPLETED', 0);

  assert.equal((await app.inject({ url: '/api/stats/queue-hourly' })).statusCode, 401);
  const res = await app.inject({ url: '/api/stats/queue-hourly', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.statusCode, 200);
  const { hours } = res.json();
  assert.equal(hours.length, 24);
  assert.deepEqual(hours[23], { hour: currentHour(), completed: 1, failed: 0 });
});
