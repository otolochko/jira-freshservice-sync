import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';

const TOKEN = 'daily-stats-token';
let seq = 0;

/** Inserts a log row with an explicit created_at (days ago, UTC, at the given hour). */
function insert(db: AppDatabase, daysAgo: number, over: Record<string, unknown> = {}): void {
  const row = { status: 'SUCCESS', run_id: `run-${++seq}`, direction: null, jira_key: null, fresh_id: null, ...over };
  (db as any).db.prepare(`
    INSERT INTO sync_logs (id, trigger_source, action, status, message, created_at, run_id, attempt, direction, jira_key, fresh_id)
    VALUES (?, 'POLLING', 'UPDATE_TICKET', ?, 'm', datetime('now', ?, 'start of day', '+12 hours'), ?, 1, ?, ?, ?)
  `).run(`id-${++seq}`, row.status, `-${daysAgo} days`, row.run_id, row.direction, row.jira_key, row.fresh_id);
}

const today = () => new Date().toISOString().slice(0, 10);

test('zero-fills a contiguous window of N days, oldest first, ending today', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const days = db.getDailyStats(5);
  assert.equal(days.length, 5);
  assert.equal(days[4].date, today());
  for (let i = 1; i < 5; i++) assert.equal(Date.parse(days[i].date) - Date.parse(days[i - 1].date), 86_400_000);
  assert.deepEqual(days[0], { date: days[0].date, runs: 0, failedRuns: 0, syncedItems: 0, syncs: 0, failedSyncs: 0, jiraToFresh: 0, freshToJira: 0 });
  assert.equal(db.getDailyStats(1).length, 1);
});

test('each metric follows its definition', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  // Today: run A (two entries, one failed, Jira->Fresh), run B (success, Fresh->Jira), run C (skipped, no direction), run D (no entity)
  insert(db, 0, { run_id: 'A', status: 'FAILED', direction: 'JIRA_TO_FRESH', jira_key: 'P-1' });
  insert(db, 0, { run_id: 'A', status: 'SUCCESS', direction: 'JIRA_TO_FRESH', jira_key: 'P-1' });
  insert(db, 0, { run_id: 'B', status: 'SUCCESS', direction: 'FRESH_TO_JIRA', fresh_id: 7 });
  insert(db, 0, { run_id: 'C', status: 'SKIPPED', jira_key: 'P-2' });
  insert(db, 0, { run_id: 'D', status: 'SUCCESS' });
  insert(db, 0, { run_id: 'E', status: 'PENDING', jira_key: 'P-3', direction: 'JIRA_TO_FRESH' });
  // A different entity succeeding twice in one day counts once; failures do not count as synced
  insert(db, 1, { run_id: 'F', jira_key: 'P-9', direction: 'JIRA_TO_FRESH' });
  insert(db, 1, { run_id: 'G', jira_key: 'P-9', direction: 'JIRA_TO_FRESH' });
  insert(db, 1, { run_id: 'H', status: 'FAILED', jira_key: 'P-10' });

  const [yesterday, now] = db.getDailyStats(2);
  assert.deepEqual(now, {
    date: today(), runs: 5, failedRuns: 1, syncedItems: 2, syncs: 4, failedSyncs: 1, jiraToFresh: 2, freshToJira: 1
  });
  assert.deepEqual({ ...yesterday, date: undefined }, {
    date: undefined, runs: 3, failedRuns: 1, syncedItems: 1, syncs: 3, failedSyncs: 1, jiraToFresh: 2, freshToJira: 0
  });
});

test('rows outside the window are excluded', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  insert(db, 3, { jira_key: 'P-1' });
  insert(db, 2, { jira_key: 'P-2' });
  const days = db.getDailyStats(3);
  assert.equal(days.reduce((sum, d) => sum + d.runs, 0), 1);
  assert.equal(days[0].runs, 1);
  assert.equal(db.getDailyStats(4)[0].runs, 1);
});

test('GET /api/stats/daily validates days and defaults to 14', async t => {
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
  const get = (url: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => app.inject({ url, headers });

  assert.equal((await get('/api/stats/daily', {})).statusCode, 401);
  const def = await get('/api/stats/daily');
  assert.equal(def.statusCode, 200);
  assert.equal(def.json().days.length, 14);
  assert.equal((await get('/api/stats/daily?days=1')).json().days.length, 1);
  assert.equal((await get('/api/stats/daily?days=90')).json().days.length, 90);
  for (const bad of ['0', '91', '-1', '1.5', 'abc']) {
    const res = await get(`/api/stats/daily?days=${bad}`);
    assert.equal(res.statusCode, 400, bad);
    assert.deepEqual(res.json(), { error: 'Invalid stats query' });
  }
});
