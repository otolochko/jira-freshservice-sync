import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { dailyStatsCache } from '../routes/api/dailyStatsCache.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import type { DailyStatsDay } from '../types/index.js';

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
const day = (days: DailyStatsDay[], date: string) => days.find(entry => entry.date === date);
/** The days with entries: the same for two counts, also when UTC midnight passes between them. */
const filled = (days: DailyStatsDay[]) => days.filter(entry => entry.runs);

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
  // A run and a record count on every day they have an entry, so a day has the same numbers in a longer window
  insert(db, yesterday, { run_id: 'A', jira_key: 'P-1', direction: 'JIRA_TO_FRESH' });
  insert(db, yesterday, { run_id: 'B', fresh_id: 7, direction: 'FRESH_TO_JIRA' });

  // Three days, so yesterday stays in the window even if UTC midnight passes before the query.
  const days = db.getDailyStats(3);
  assert.deepEqual(day(days, now), {
    date: now, runs: 5, failedRuns: 1, syncedItems: 2, syncs: 4, failedSyncs: 1, jiraToFresh: 2, freshToJira: 1
  });
  assert.deepEqual(day(days, yesterday), {
    date: yesterday, runs: 5, failedRuns: 1, syncedItems: 3, syncs: 5, failedSyncs: 1, jiraToFresh: 3, freshToJira: 1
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
  // A day has the same numbers in every window: dailyStatsCache.ts answers a shorter one from the count of a longer one.
  assert.deepEqual(filled(db.getDailyStats(30)).slice(-2), filled(days));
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

/** The management API over `db`, and GET with its token. `now` is the clock of the API. */
async function api(t: TestContext, db: AppDatabase, now?: () => number) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine, now
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
    }
  });
  return (url: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => app.inject({ url, headers });
}

test('GET /api/stats/daily validates days and defaults to 14', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const get = await api(t, db);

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

// --- One count for all dashboards (JFSHD-226) -------------------------------------

/** A cache over a count that takes `clock.ms` of the test's clock; `counted` lists the ranges that were counted. */
function cacheOver(ms: number, start = Date.UTC(2027, 0, 2, 12)) {
  const clock = { now: start, ms };
  const counted: number[] = [];
  const ask = dailyStatsCache(days => {
    counted.push(days);
    clock.now += clock.ms;
    const last = new Date(clock.now).toISOString().slice(0, 10);
    return Array.from({ length: days }, (_, i) => ({ date: daysBefore(last, days - 1 - i), runs: counted.length }) as DailyStatsDay);
  }, () => clock.now);
  return { ask, clock, counted };
}

test('a count is reused for 50 times as long as it took, for a minute at most', () => {
  const { ask, clock, counted } = cacheOver(0);
  // One cache, from the slowest count to the fastest: the latest count decides.
  for (const [ms, reuse] of [[17_000, 60_000], [3_300, 60_000], [1_200, 60_000], [264, 13_200], [20, 1_000]]) {
    clock.now += 60_000;
    clock.ms = ms;
    counted.length = 0;
    const first = ask(14);
    clock.now += reuse - 1;
    assert.deepEqual(ask(14), first, `${ms} ms: reused`);
    assert.equal(counted.length, 1);
    clock.now += 1;
    ask(14);
    assert.equal(counted.length, 2, `${ms} ms: counted again after ${reuse} ms`);
  }
});

test('a count too fast for the clock is not reused', () => {
  const { ask, counted } = cacheOver(0);
  ask(14);
  ask(14);
  assert.equal(counted.length, 2);
});

test('a shorter period gets the last days of a longer count, a longer one a new count', () => {
  const { ask, counted } = cacheOver(1_000);
  const answers = [14, 7, 90, 30, 14, 90].map(range => ask(range));
  assert.deepEqual(counted, [14, 90]);
  assert.deepEqual(answers.map(days => [days.length, days[0].date, days.at(-1)!.date, days[0].runs]), [
    [14, '2026-12-20', '2027-01-02', 1], [7, '2026-12-27', '2027-01-02', 1], [90, '2026-10-05', '2027-01-02', 2],
    [30, '2026-12-04', '2027-01-02', 2], [14, '2026-12-20', '2027-01-02', 2], [90, '2026-10-05', '2027-01-02', 2]
  ]);
});

test('a count is not reused on the next UTC day, nor at all when it ran over midnight', () => {
  const midnight = Date.UTC(2027, 0, 3);
  const { ask, clock, counted } = cacheOver(1_000, midnight - 11_000);
  ask(14);
  clock.now = midnight - 1;
  assert.equal(ask(14).at(-1)!.date, '2027-01-02');
  assert.equal(counted.length, 1, 'reused until the last millisecond of the day');
  clock.now = midnight;
  assert.equal(ask(14).at(-1)!.date, '2027-01-03');
  assert.equal(counted.length, 2);

  const over = cacheOver(1_000, midnight - 500);
  over.ask(14);
  over.ask(14);
  assert.equal(over.counted.length, 2);
});

test('a count is not reused when the clock was set back before it', () => {
  const { ask, clock, counted } = cacheOver(1_200);
  ask(14);
  clock.now -= 3_600_000;
  ask(7);
  ask(7);
  assert.deepEqual(counted, [14, 7]);
});

test('GET /api/stats/daily: dashboards share one count, and the next one equals an uncached count, also after a purge and on a new day', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const now = today();
  const clock = { now: Date.parse(`${now}T23:59:45Z`) };
  const count = db.getDailyStats.bind(db);
  const counted: number[] = [];
  // A count of this small database takes no measurable time, so the test's clock moves 200 ms with each: 10 s of reuse.
  db.getDailyStats = days => { counted.push(days); clock.now += 200; return count(days); };
  const get = await api(t, db, () => clock.now);
  const days = async (range = 30): Promise<DailyStatsDay[]> => {
    const res = await get(`/api/stats/daily?days=${range}`);
    assert.equal(res.statusCode, 200);
    return res.json().days;
  };
  insert(db, now, { run_id: 'A', jira_key: 'P-1', direction: 'JIRA_TO_FRESH' });
  insert(db, daysBefore(now, 3), { run_id: 'D', jira_key: 'P-4' });
  insert(db, daysBefore(now, 20), { run_id: 'B', status: 'FAILED', jira_key: 'P-2' });

  const first = await days();
  assert.deepEqual(filled(first), filled(count(30)));
  assert.deepEqual([day(first, now)?.runs, day(first, daysBefore(now, 20))?.failedRuns], [1, 1]);
  for (let i = 0; i < 5; i++) assert.deepEqual(await days(), first);
  assert.deepEqual(filled(await days(7)), filled(count(7)), 'a shorter period');
  assert.deepEqual(counted, [30], 'seven requests, one count');

  // The retry of run B moves its failure to today, and the purge removes what is older than ten days.
  insert(db, now, { run_id: 'B', status: 'FAILED', attempt: 2, jira_key: 'P-2' });
  assert.equal(db.purgeExpired({ completedJobsHours: 24, failedJobsDays: 30, logsDays: 10 }).logs, 1);
  assert.deepEqual(await days(), first, 'still the shared count');
  clock.now += 10_000;
  const second = await days();
  assert.deepEqual(filled(second), filled(count(30)));
  assert.deepEqual([day(second, now)?.failedRuns, day(second, daysBefore(now, 20))?.runs], [1, 0]);
  assert.deepEqual(counted, [30, 30]);

  // Five seconds later the next day begins, before the 10 s of reuse are over.
  insert(db, now, { run_id: 'C', jira_key: 'P-3' });
  clock.now = Date.parse(`${daysBefore(now, -1)}T00:00:00Z`);
  assert.deepEqual(filled(await days()), filled(count(30)), 'a new day is counted at once');
  assert.equal(counted.length, 3);
});
