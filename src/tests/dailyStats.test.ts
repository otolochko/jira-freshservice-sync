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

/** Inserts a log row with an explicit created_at: noon (UTC) of `date` (`YYYY-MM-DD`). */
function insert(db: AppDatabase, date: string, over: Record<string, unknown> = {}): void {
  const row = { status: 'SUCCESS', run_id: `run-${++seq}`, attempt: 1, direction: null, jira_key: null, fresh_id: null, ...over };
  (db as any).db.prepare(`
    INSERT INTO sync_logs (id, trigger_source, action, status, message, created_at, run_id, attempt, direction, jira_key, fresh_id)
    VALUES (?, 'POLLING', 'UPDATE_TICKET', ?, 'm', ?, ?, ?, ?, ?, ?)
  `).run(`id-${++seq}`, row.status, `${date} 12:00:00`, row.run_id, row.attempt, row.direction, row.jira_key, row.fresh_id);
}

const today = () => new Date().toISOString().slice(0, 10);
/** The date `daysAgo` days before `date` (`YYYY-MM-DD`, UTC). */
const daysBefore = (date: string, daysAgo: number) => new Date(Date.parse(`${date}T00:00:00Z`) - daysAgo * 86_400_000).toISOString().slice(0, 10);
/**
 * The window ends with the day SQLite reads as today, which can differ from the day read in JavaScript when the test
 * crosses UTC midnight. The rows above have explicit dates, and each check finds its day by date, never by index.
 */
const day = (days: Array<{ date: string }>, date: string) => days.find(entry => entry.date === date);

test('zero-fills a contiguous window of N days, oldest first, ending today', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const before = today();
  const days = db.getDailyStats(5);
  const after = today();
  assert.equal(days.length, 5);
  assert.ok(days[4].date === before || days[4].date === after, `${days[4].date} is not today`);
  for (let i = 1; i < 5; i++) assert.equal(Date.parse(days[i].date) - Date.parse(days[i - 1].date), 86_400_000);
  assert.deepEqual(days[0], { date: days[0].date, runs: 0, failedRuns: 0, syncedItems: 0, syncs: 0, failedSyncs: 0, jiraToFresh: 0, freshToJira: 0 });
  assert.equal(db.getDailyStats(1).length, 1);
});

test('each metric follows its definition', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const now = today();
  const yesterday = daysBefore(now, 1);
  // Today: run A (two entries, one failed, Jira->Fresh), run B (success, Fresh->Jira), run C (skipped, no direction), run D (no entity)
  insert(db, now, { run_id: 'A', status: 'FAILED', direction: 'JIRA_TO_FRESH', jira_key: 'P-1' });
  insert(db, now, { run_id: 'A', status: 'SUCCESS', direction: 'JIRA_TO_FRESH', jira_key: 'P-1' });
  insert(db, now, { run_id: 'B', status: 'SUCCESS', direction: 'FRESH_TO_JIRA', fresh_id: 7 });
  insert(db, now, { run_id: 'C', status: 'SKIPPED', jira_key: 'P-2' });
  insert(db, now, { run_id: 'D', status: 'SUCCESS' });
  insert(db, now, { run_id: 'E', status: 'PENDING', jira_key: 'P-3', direction: 'JIRA_TO_FRESH' });
  // A different entity succeeding twice in one day counts once; failures do not count as synced
  insert(db, yesterday, { run_id: 'F', jira_key: 'P-9', direction: 'JIRA_TO_FRESH' });
  insert(db, yesterday, { run_id: 'G', jira_key: 'P-9', direction: 'JIRA_TO_FRESH' });
  insert(db, yesterday, { run_id: 'H', status: 'FAILED', jira_key: 'P-10' });

  // Three days, so yesterday stays in the window even if UTC midnight passes before the query.
  const days = db.getDailyStats(3);
  assert.deepEqual(day(days, now), {
    date: now, runs: 5, failedRuns: 1, syncedItems: 2, syncs: 4, failedSyncs: 1, jiraToFresh: 2, freshToJira: 1
  });
  assert.deepEqual(day(days, yesterday), {
    date: yesterday, runs: 3, failedRuns: 1, syncedItems: 1, syncs: 3, failedSyncs: 1, jiraToFresh: 2, freshToJira: 0
  });
});

test('JFSHD-210 a run is failed when its latest attempt is, once, as in the Failed list of Activity logs', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const now = today();
  const yesterday = daysBefore(now, 1);
  // R: failed yesterday, retried today with success. S: succeeded, then failed on a later attempt. T: one attempt with a
  // failed and a successful step. U: failed once, then only skipped steps on the retry. V: failed yesterday and again on
  // today's retry. W: one long attempt (a link reconcile) with a failed step five days ago, finished today.
  insert(db, yesterday, { run_id: 'R', status: 'FAILED', attempt: 1 });
  insert(db, now, { run_id: 'R', status: 'SUCCESS', attempt: 2 });
  insert(db, now, { run_id: 'S', status: 'SUCCESS', attempt: 1 });
  insert(db, now, { run_id: 'S', status: 'FAILED', attempt: 2 });
  insert(db, now, { run_id: 'T', status: 'FAILED', attempt: 1 });
  insert(db, now, { run_id: 'T', status: 'SUCCESS', attempt: 1 });
  insert(db, now, { run_id: 'U', status: 'FAILED', attempt: 1 });
  insert(db, now, { run_id: 'U', status: 'SKIPPED', attempt: 2 });
  insert(db, yesterday, { run_id: 'V', status: 'FAILED', attempt: 1 });
  insert(db, now, { run_id: 'V', status: 'FAILED', attempt: 2 });
  insert(db, daysBefore(now, 5), { run_id: 'W', status: 'FAILED', attempt: 1 });
  insert(db, now, { run_id: 'W', status: 'SUCCESS', attempt: 1 });

  const days = db.getDailyStats(3);
  const on = (date: string) => days.find(entry => entry.date === date);
  // A run counts as a run on every day it has an entry, but a failed run only on the day of its newest entry.
  assert.deepEqual([on(yesterday)?.runs, on(yesterday)?.failedRuns], [2, 0]);
  assert.deepEqual([on(now)?.runs, on(now)?.failedRuns], [6, 4]);
  // Entry counts are unchanged: every FAILED entry is still one failed sync.
  assert.equal(on(now)?.failedSyncs, 4);
  // The card's failed count equals the Failed list it opens for the same UTC days.
  const from = `${days[0].date} 00:00:00`;
  const to = `${daysBefore(days[days.length - 1].date, -1)} 00:00:00`;
  const listed = db.searchLogRuns({ limit: 50, filters: { status: 'FAILED', from, to } }).runs.map(run => run.runId).sort();
  assert.deepEqual(listed, ['S', 'T', 'V', 'W']);
  assert.equal(days.reduce((sum, entry) => sum + entry.failedRuns, 0), listed.length);
});

test('rows outside the window are excluded', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  // One run a day from four days ago to today; each window is checked against the dates it reports.
  const base = today();
  const dates = [4, 3, 2, 1, 0].map(daysAgo => daysBefore(base, daysAgo));
  dates.forEach((date, i) => insert(db, date, { jira_key: `P-${i}` }));
  for (const size of [3, 4]) {
    const days = db.getDailyStats(size);
    assert.equal(days[0].runs, 1, `the first day of a ${size}-day window is included`);
    assert.equal(days.reduce((sum, d) => sum + d.runs, 0), dates.filter(date => date >= days[0].date).length,
      `the days before a ${size}-day window are excluded`);
  }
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
