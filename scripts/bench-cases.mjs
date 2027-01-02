import assert from 'node:assert/strict';
import fs from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import { AppDatabase, QUEUE_PRIORITY, pollJobKey } from '../dist/db/database.js';
import { apiRoutes } from '../dist/routes/api.js';
import { AlertService } from '../dist/services/notifications/alertService.js';
import { PollingService } from '../dist/services/polling/pollingService.js';
import { QueueWorker } from '../dist/services/queue/queueWorker.js';
import { RateLimitPause } from '../dist/services/queue/rateLimitPause.js';
import { SyncEngine } from '../dist/services/sync/syncEngine.js';
import { BIG_RULE, CONNECTIONS, linkAt } from './bench-seed.mjs';

const TOKEN = 'bench-management-token';
const DIRECTIONS = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'];
const MB = 1024 * 1024;
const HOUR_MS = 3_600_000;
/** A sample this slow is not repeated. */
export const TOO_SLOW_MS = 20_000;

// A real timer and a real turn of the event loop, so the delay monitor and a stub provider call behave as with I/O.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function timed(work) {
  const start = performance.now();
  const result = work();
  return { ms: performance.now() - start, result };
}

/** The next `count` links of BIG_RULE after the ones already taken, wrapping around; none twice in one list. */
function takeBigRuleLinks(ctx, count) {
  const taken = [];
  for (let seen = 0; seen < ctx.links && taken.length < count; seen++) {
    const link = linkAt(ctx.at++ % ctx.links);
    if (link.integrationId === BIG_RULE) taken.push(link);
  }
  return taken;
}

async function buildApp(ctx) {
  const { db } = ctx;
  const alertService = new AlertService(db);
  const rateLimitPause = new RateLimitPause();
  const syncEngine = new SyncEngine(db, alertService, rateLimitPause);
  // Never started: the Queue page and the metrics only read it.
  const queueWorker = new QueueWorker(db, syncEngine, alertService, 2000, {}, rateLimitPause);
  ctx.app = Fastify();
  ctx.aheadMs = 0;
  await ctx.app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {}, alertService, syncEngine, rateLimitPause, queueWorker, now: () => Date.now() + ctx.aheadMs });
  await ctx.app.ready();
}

async function get(ctx, url) {
  if (!ctx.app) await buildApp(ctx);
  const response = await ctx.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(response.statusCode, 200, `GET ${url}: ${response.body.slice(0, 500)}`);
  return response;
}

async function post(ctx, url, payload) {
  const response = await ctx.app.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.ok(response.statusCode < 300, `POST ${url}: ${response.body.slice(0, 500)}`);
  return response;
}

/** A case that sends the same GET requests, one after the other; `urls` may depend on the number of links. */
function requests(name, group, urls, state = 'steady') {
  return {
    name, group, state,
    async setup(ctx) {
      ctx.urls = [urls].flat().map(url => typeof url === 'function' ? url(ctx.links) : url);
      await buildApp(ctx);
    },
    async run(ctx) {
      for (const url of ctx.urls) await ctx.get(url);
    },
  };
}

function claimAndComplete(name, state, extra) {
  return {
    name, group: 'Queue', state, writes: true, ...extra,
    run(ctx) {
      const job = claim(ctx);
      assert.ok(job, 'no job left to claim');
      ctx.db.completeJob(job.id);
    },
  };
}

/** One claim as QueueWorker.processNext makes it. */
function claim(ctx) {
  const job = ctx.db.claimNextJob({ running: [], lastClaimed: ctx.claimed, maxBackground: 2, held: [] });
  if (job) ctx.claimed.set(job.integrationId ?? '', ++ctx.sequence);
  return job;
}

/**
 * The real poller over stub providers, with every direction completed just now and not due for a year, so a pass does
 * only what a Poll Now request asks for. `ctx.tickets` (ascending by updated_at) is what Freshworks lists.
 */
function preparePolling(ctx) {
  const now = new Date();
  for (const rule of ctx.db.getAllIntegrations()) {
    for (const direction of DIRECTIONS) completeCycle(ctx, rule.id, direction, now, now);
  }
  ctx.tickets = [];
  ctx.calls = 0;
  // Each call yields a turn, as a network call would: without it a whole pass would count as one stall.
  const jiraClient = { searchIssues: async () => { ctx.calls++; await nextTurn(); return { issues: [], isLast: true }; } };
  const freshClient = {
    getUpdatedTickets: async (since, page, { perPage }) => {
      ctx.calls++;
      await nextTurn();
      const first = ctx.tickets.findIndex(ticket => Date.parse(ticket.updated_at) >= Date.parse(since));
      const offset = first + (page - 1) * perPage;
      return first < 0 ? [] : ctx.tickets.slice(offset, offset + perPage);
    },
  };
  ctx.polling = new PollingService(ctx.db, {
    getClients: () => ({ jiraClient, freshClient, jiraConnectionId: CONNECTIONS.jira, freshConnectionId: CONNECTIONS.fresh }),
  });
}

function completeCycle(ctx, ruleId, direction, cursor, completedAt) {
  const nextRunAt = new Date(Date.now() + 365 * 24 * HOUR_MS).toISOString();
  ctx.db.getOrCreatePollingState(ruleId, direction, completedAt.toISOString());
  ctx.db.completePollingCycle(ruleId, direction, cursor.toISOString(), completedAt.toISOString(), nextRunAt, true, true);
}

/** Runs `work` and returns its duration. The longest time the event loop did not turn during it is kept in `ctx.stallMs`. */
async function withStall(ctx, work) {
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  await sleep(5);
  const start = performance.now();
  await work();
  const ms = performance.now() - start;
  // The monitor records a block on the first turn after it.
  await sleep(5);
  delay.disable();
  ctx.stallMs = Math.max(ctx.stallMs ?? 0, delay.max / 1e6);
  return ms;
}

/** One scheduler pass over the requested rules; returns its duration and throws when a cycle failed. */
async function pollingPass(ctx, ruleIds, directions, now = new Date()) {
  const ms = await withStall(ctx, () => {
    for (const id of ruleIds) ctx.polling.requestPoll(id, directions);
    return ctx.polling.runOnce(now);
  });
  const errors = ctx.db.getPollingStates().filter(state => state.lastError).map(state => `${state.integrationId} ${state.direction}: ${state.lastError}`);
  assert.deepEqual(errors, [], 'a polling cycle failed');
  return ms;
}

/** The linked sweep of BIG_RULE in both directions `aheadMs` after its last one, when `share` of the pairs is due. */
function linkedSweep(name, aheadMs, share) {
  return {
    name, group: 'Polling', state: 'steady', writes: true, once: true,
    setup(ctx) {
      preparePolling(ctx);
      const { total } = ctx.db.listSyncLinks({ integrationId: BIG_RULE, limit: 1, offset: 0 });
      ctx.due = total * share * DIRECTIONS.length;
      ctx.before = pendingOfBigRule(ctx.db);
    },
    async run(ctx) {
      // The clock is moved, not the stored times: the next regular run, a year ahead, stays in the future.
      const ms = await pollingPass(ctx, [BIG_RULE], DIRECTIONS, new Date(Date.now() + aheadMs));
      // A few pairs differ: one with a missing record is not swept, a closed one with unfinished work is swept as active.
      const grown = pendingOfBigRule(ctx.db) - ctx.before;
      assert.ok(grown <= ctx.due * 1.02 && grown >= ctx.due * 0.95 - ctx.before, `the sweep queued ${grown} jobs, expected about ${ctx.due}`);
      return ms;
    },
  };
}

const pendingOfBigRule = db => db.countWorkByIntegration().get(BIG_RULE)?.pendingJobs ?? 0;

export const CASES = [
  claimAndComplete('claim and complete one job', 'steady', { maxSamples: 150 }),
  claimAndComplete('claim and complete one job (backlog)', 'backlog', {
    // The few manual and discovery jobs go first; every sample is then a job of the sweep.
    setup(ctx) {
      let job = claim(ctx);
      for (; job.priority !== QUEUE_PRIORITY.SWEEP; job = claim(ctx)) ctx.db.completeJob(job.id);
      ctx.db.completeJob(job.id);
    },
  }),
  {
    name: 'idle claim (nothing due)', group: 'Queue', state: 'steady', writes: true,
    setup(ctx) {
      for (let job = claim(ctx); job; job = claim(ctx)) ctx.db.completeJob(job.id);
    },
    run(ctx) {
      assert.equal(claim(ctx), null);
    },
  },
  {
    name: 'queue a discovery page of 100 new records', group: 'Queue', state: 'steady', writes: true,
    run(ctx, index) {
      const ids = Array.from({ length: 100 }, (_, i) => 5_000_000_000 + index * 100 + i);
      const { ms, result } = timed(() => ctx.db.enqueuePollingEntities(BIG_RULE, 'FRESH_TO_JIRA', ids));
      assert.ok(result.every(row => row.action === 'inserted'));
      return ms;
    },
  },
  {
    name: 'queue a sweep page of 250 waiting records', group: 'Queue', state: 'backlog', writes: true,
    run(ctx) {
      const keys = takeBigRuleLinks(ctx, 250).map(link => link.jiraKey);
      const { ms, result } = timed(() => ctx.db.enqueuePollingEntities(BIG_RULE, 'JIRA_TO_FRESH', keys, { priority: QUEUE_PRIORITY.SWEEP }));
      // Pairs with a missing record are not swept, so a few keys have no waiting job yet.
      assert.ok(result.filter(row => row.action === 'coalesced').length >= keys.length * 0.95, 'the sweep jobs are not waiting');
      return ms;
    },
  },
  {
    name: 'queue a discovery page of 100 waiting records', group: 'Queue', state: 'backlog', writes: true,
    run(ctx) {
      const keys = takeBigRuleLinks(ctx, 100).map(link => link.jiraKey);
      // All of them wait for the sweep again: an earlier sample raised some, and a few are queued for something more urgent.
      const lower = ctx.db.db.prepare("UPDATE queue_jobs SET priority = ? WHERE dedup_key = ? AND status = 'PENDING'");
      ctx.db.db.transaction(() => { for (const key of keys) lower.run(QUEUE_PRIORITY.SWEEP, pollJobKey(BIG_RULE, 'JIRA_TO_FRESH', key)); })();
      const { ms, result } = timed(() => ctx.db.enqueuePollingEntities(BIG_RULE, 'JIRA_TO_FRESH', keys));
      assert.ok(result.filter(row => row.action === 'raised').length >= keys.length * 0.95, 'the jobs were not raised');
      return ms;
    },
  },
  {
    name: 'rate limit parks the waiting jobs', group: 'Queue', state: 'backlog', writes: true, once: true,
    run(ctx) {
      const { ms, result } = timed(() => ctx.db.parkQueueJobsForConnections([CONNECTIONS.fresh], new Date(Date.now() + 60_000)));
      assert.ok(result > 0, 'no job was parked');
      return ms;
    },
  },
  // The list, the counts of the other tabs and the throughput chart (src/web/parts/queue.ts queueTick), every 10 seconds while the page is open.
  requests('Queue page refresh', 'Queue', ['/api/queue?status=PENDING&limit=50&offset=0',
    ...['PROCESSING', 'FAILED', 'COMPLETED'].map(status => `/api/queue?status=${status}&limit=1`), '/api/stats/queue-hourly'], 'backlog'),

  requests('GET /api/health/details', 'Inbox', '/api/health/details'),
  requests('GET /api/health/details (backlog)', 'Inbox', '/api/health/details', 'backlog'),
  requests('GET /api/inbox', 'Inbox', '/api/inbox'),
  requests('GET /api/inbox?view=groups', 'Inbox', '/api/inbox?view=groups&limit=50&offset=0'),

  requests('GET /api/stats', 'Dashboard', '/api/stats'),
  requests('GET /api/stats (backlog)', 'Dashboard', '/api/stats', 'backlog'),
  requests('GET /api/integrations', 'Dashboard', '/api/integrations'),
  requests('GET /api/integrations (backlog)', 'Dashboard', '/api/integrations', 'backlog'),
  {
    name: 'count the daily statistics, 14 days', group: 'Dashboard', state: 'steady',
    run(ctx) {
      assert.equal(ctx.db.getDailyStats(14).length, 14);
    },
  },
  // Answered from the last count while that is reused (src/routes/api/dailyStatsCache.ts).
  requests('GET /api/stats/daily?days=14', 'Dashboard', '/api/stats/daily?days=14'),
  requests('GET /api/stats/queue-hourly', 'Dashboard', '/api/stats/queue-hourly'),
  requests('GET /api/logs/runs?limit=5', 'Dashboard', '/api/logs/runs?limit=5'),
  requests('log search, text without a match', 'Dashboard', '/api/logs/runs?limit=50&q=no-such-text-anywhere'),
  requests('GET /api/metrics', 'Dashboard', '/api/metrics'),
  // Four 4-second ticks of an open Overview page (src/web/parts/shell.ts pollTick and refreshPage). The clock of the API
  // moves with them, so the daily statistics are counted as often as for a real page.
  {
    name: 'Overview open for 16 s', group: 'Dashboard', state: 'steady', setup: buildApp,
    async run(ctx) {
      for (const tick of [1, 2, 3, 4]) {
        ctx.aheadMs += 4000;
        for (const url of ['/api/stats', ...(tick === 4 ? ['/api/health/details', '/api/integrations'] : []), '/api/stats/daily?days=14', '/api/logs/runs?limit=5']) await ctx.get(url);
      }
    },
  },

  requests('GET /api/links first page', 'Links', '/api/links?limit=50&offset=0'),
  requests('GET /api/links deep page', 'Links', links => `/api/links?limit=50&offset=${Math.floor(links / 2)}`),
  requests('GET /api/links one rule', 'Links', `/api/links?limit=50&offset=0&integrationId=${BIG_RULE}`),
  requests('link search, exact key', 'Links', links => `/api/links?limit=50&offset=0&q=${linkAt(Math.floor(links / 2)).jiraKey}`),
  requests('link search, ticket number', 'Links', links => `/api/links?limit=50&offset=0&q=${linkAt(Math.floor(links / 2)).freshTicketId}`),
  requests('link search, no match', 'Links', '/api/links?limit=50&offset=0&q=ZZZ-999999999'),
  requests('GET /api/links needs attention', 'Links', '/api/links?limit=50&offset=0&attention=1'),
  {
    name: 'link lookup by key and by ticket', group: 'Links', state: 'steady',
    setup(ctx) {
      ctx.pairs = Array.from({ length: 100 }, (_, i) => linkAt(Math.floor(i * ctx.links / 100)));
    },
    run(ctx) {
      const { ms } = timed(() => {
        for (const { jiraKey, freshTicketId } of ctx.pairs) {
          assert.ok(ctx.db.getSyncLinkByJiraKey(CONNECTIONS.jira, jiraKey));
          assert.ok(ctx.db.getSyncLinkByFreshId(CONNECTIONS.fresh, freshTicketId));
        }
      });
      return ms / ctx.pairs.length;
    },
  },
  {
    name: 'save a link', group: 'Links', state: 'steady', writes: true,
    run(ctx, index) {
      // 7,919 is a prime, so the samples are links from all over the table.
      const { linkId, integrationId } = linkAt(index * 7919 % ctx.links);
      const link = ctx.db.getSyncLinkById(integrationId, linkId);
      return timed(() => ctx.db.saveSyncLink(link)).ms;
    },
  },

  {
    name: 'polling pass, no changes', group: 'Polling', state: 'steady', writes: true,
    setup: preparePolling,
    async run(ctx) {
      const before = ctx.calls;
      const rules = ctx.db.getAllIntegrations().map(rule => rule.id);
      const ms = await pollingPass(ctx, rules, DIRECTIONS);
      assert.equal(ctx.calls - before, rules.length * DIRECTIONS.length, 'not every direction was polled');
      return ms;
    },
  },
  {
    name: 'discovery of 1,000 changed tickets', group: 'Polling', state: 'steady', writes: true,
    setup(ctx) {
      preparePolling(ctx);
      ctx.lastRow = ctx.db.db.prepare('SELECT MAX(rowid) AS id FROM queue_jobs').get().id ?? 0;
    },
    async run(ctx, index) {
      // Finish what the previous sample queued, so every sample inserts its jobs even when the links wrap around.
      ctx.db.db.prepare("UPDATE queue_jobs SET status = 'COMPLETED' WHERE status = 'PENDING' AND rowid > ?").run(ctx.lastRow);
      const links = takeBigRuleLinks(ctx, 1000);
      const now = Date.now();
      ctx.tickets = links.map((link, i) => ({ id: link.freshTicketId, updated_at: new Date(now - HOUR_MS + i * 1000).toISOString() }));
      completeCycle(ctx, BIG_RULE, 'FRESH_TO_JIRA', new Date(now - 2 * HOUR_MS), new Date(now));
      const before = index === 0 ? pendingOfBigRule(ctx.db) : 0;
      const ms = await pollingPass(ctx, [BIG_RULE], ['FRESH_TO_JIRA']);
      // Some of the tickets already have a waiting job in the steady data.
      if (index === 0) assert.ok(pendingOfBigRule(ctx.db) - before >= links.length / 2, 'the changed tickets were not queued');
      return ms;
    },
  },
  // The sweep every 15 minutes, and the one a day that adds the closed pairs.
  linkedSweep('sweep of the largest rule, active pairs', 0.5 * HOUR_MS, 0.2),
  linkedSweep('sweep of the largest rule, all pairs', 72 * HOUR_MS, 1),
  {
    name: 'resync of the largest rule', group: 'Polling', state: 'steady', writes: true, once: true,
    setup: buildApp,
    async run(ctx) {
      let result;
      const ms = await withStall(ctx, async () => { result = (await post(ctx, `/api/integrations/${BIG_RULE}/resync`)).json(); });
      assert.ok(result.total > 0 && result.queued + result.alreadyQueued === result.total);
      return ms;
    },
  },
  {
    // A save that changes a mapping reads every pair of the rule for its mapping signatures before the new rule is stored.
    name: 'save of the largest rule, a status row changed', group: 'Polling', state: 'steady', writes: true,
    setup: buildApp,
    run(ctx, index) {
      const { statusMappings: [first, ...others], ...rule } = ctx.db.getIntegration(BIG_RULE);
      return withStall(ctx, () => post(ctx, '/api/integrations', { ...rule, statusMappings: [{ ...first, freshStatus: index % 2 ? 2 : 3 }, ...others] }));
    },
  },
];

/** Peak resident memory of this process. Linux maxRSS starts at the parent's size, so VmHWM is read where it exists. */
function peakRssMb() {
  try {
    return Number(/VmHWM:\s+(\d+) kB/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1]) / 1024;
  } catch {
    return process.resourceUsage().maxRSS / 1024;
  }
}

/** Runs one case against a database file and returns its timings (ms) and memory (MB). */
export async function runCase(testCase, { file, links, maxSamples = 300, budgetMs = 3000 }) {
  const saved = ['MANAGEMENT_API_TOKEN', 'ALLOW_INSECURE_LOCAL'].map(name => [name, process.env[name]]);
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  let db;
  let ctx;
  try {
    const opened = timed(() => new AppDatabase(file));
    db = opened.result;
    const baseRssMb = process.memoryUsage.rss() / MB;
    ctx = { db, links, claimed: new Map(), sequence: 0, at: 0 };
    ctx.get = url => get(ctx, url);
    await testCase.setup?.(ctx);

    let calls = 0;
    const sample = async () => {
      const start = performance.now();
      let ms = testCase.run(ctx, calls++);
      if (ms instanceof Promise) ms = await ms;
      ms ??= performance.now() - start;
      // Turn the event loop, as between two requests: native statements are only freed then, and they would pile up
      // over hundreds of samples into a peak RSS that no server has.
      await nextTurn();
      return ms;
    };

    const samples = [];
    const limit = testCase.once ? 1 : Math.min(maxSamples, testCase.maxSamples ?? maxSamples);
    // The first run warms the caches and is not counted. A `once` case changes what it measures: the runner repeats it.
    if (!testCase.once) await sample();
    delete ctx.stallMs;
    const until = performance.now() + budgetMs;
    do samples.push(await sample());
    while (samples.length < limit && samples.at(-1) < TOO_SLOW_MS && (samples.length < 3 || performance.now() < until));

    const sorted = [...samples].sort((a, b) => a - b);
    const half = sorted.length / 2;
    return {
      name: testCase.name, group: testCase.group, state: testCase.state, links, samples: sorted.length,
      medianMs: (sorted[Math.ceil(half) - 1] + sorted[Math.floor(half)]) / 2,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
      maxMs: sorted.at(-1),
      openMs: opened.ms, baseRssMb, peakRssMb: peakRssMb(),
      ...(ctx.stallMs === undefined ? {} : { stallMs: ctx.stallMs }),
    };
  } finally {
    await ctx?.app?.close();
    db?.close();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
