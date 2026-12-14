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

/** Inserts a queue job whose updated_at is the start of `hour` (an hour label, `YYYY-MM-DDTHH:00:00Z`). */
function insert(db: AppDatabase, status: string, hour: string): void {
  (db as any).db.prepare(`
    INSERT INTO queue_jobs (id, type, payload, status, updated_at)
    VALUES (?, 'POLL_SYNC', '{}', ?, ?)
  `).run(`job-${++seq}`, status, hour.replace('T', ' ').replace('Z', ''));
}

const currentHour = () => new Date().toISOString().slice(0, 13) + ':00:00Z';
/** The label of the hour `hoursAgo` hours before the hour label `hour`. */
const hoursBefore = (hour: string, hoursAgo: number) => new Date(Date.parse(hour) - hoursAgo * 3_600_000).toISOString().replace('.000Z', 'Z');
/**
 * The window ends with the hour SQLite reads as now, which can differ from an hour read in JavaScript when the test
 * crosses an hour boundary. The stamps above are explicit, and each check finds its bucket by label, never by index.
 */
const bucket = (hours: Array<{ hour: string }>, hour: string) => hours.find(entry => entry.hour === hour);

test('zero-fills a contiguous window of N hours, oldest first, ending with the current hour', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const before = currentHour();
  const hours = db.getQueueHourlyStats(24);
  const after = currentHour();
  assert.equal(hours.length, 24);
  assert.ok(hours[23].hour === before || hours[23].hour === after, `${hours[23].hour} is not the current hour`);
  for (let i = 1; i < 24; i++) assert.equal(Date.parse(hours[i].hour) - Date.parse(hours[i - 1].hour), 3_600_000);
  assert.deepEqual(hours[0], { hour: hours[0].hour, completed: 0, failed: 0 });
});

test('counts COMPLETED and FAILED jobs by the hour of updated_at; other statuses and older jobs are excluded', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const now = currentHour();
  insert(db, 'COMPLETED', now);
  insert(db, 'COMPLETED', now);
  insert(db, 'FAILED', now);
  insert(db, 'PENDING', now);
  insert(db, 'PROCESSING', now);
  insert(db, 'COMPLETED', hoursBefore(now, 5));
  insert(db, 'FAILED', hoursBefore(now, 5));
  insert(db, 'COMPLETED', hoursBefore(now, 30));
  const hours = db.getQueueHourlyStats(24);
  assert.deepEqual(bucket(hours, now), { hour: now, completed: 2, failed: 1 });
  assert.deepEqual(bucket(hours, hoursBefore(now, 5)), { hour: hoursBefore(now, 5), completed: 1, failed: 1 });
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
  const before = currentHour();
  insert(db, 'COMPLETED', before);

  assert.equal((await app.inject({ url: '/api/stats/queue-hourly' })).statusCode, 401);
  const res = await app.inject({ url: '/api/stats/queue-hourly', headers: { authorization: `Bearer ${TOKEN}` } });
  const after = currentHour();
  assert.equal(res.statusCode, 200);
  const { hours } = res.json();
  assert.equal(hours.length, 24);
  assert.ok(hours[23].hour === before || hours[23].hour === after, `${hours[23].hour} is not the current hour`);
  assert.deepEqual(bucket(hours, before), { hour: before, completed: 1, failed: 0 });
});
