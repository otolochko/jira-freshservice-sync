import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { PollingService, type PollingServiceOptions } from '../services/polling/pollingService.js';
import { BackupService } from '../db/backup.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import type { FreshPlatform, IntegrationRule } from '../types/index.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/** What discovery asks of the Freshworks listing; a shorter page is the last one. */
const freshPageSize = 100;

function fixture(dbPath = ':memory:') {
  const db = new AppDatabase(dbPath);
  const rule: IntegrationRule = {
    id: 'rule', name: 'Polling', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  db.saveIntegration(rule);
  const calls: any[] = [];
  const clients = {
    jiraClient: { searchIssues: async (...args: any[]) => { calls.push(args); return { issues: [{ key: 'P-1' }], isLast: true }; } },
    freshClient: { getUpdatedTickets: async (...args: any[]) => { calls.push(args); return [{ id: 1 }]; } }
  };
  const engine = { getClients: () => clients };
  const polling = new PollingService(db, engine as any);
  return { db, rule, calls, clients, polling };
}
function queue(db: AppDatabase): any[] {
  return (db as any).db.prepare('SELECT * FROM queue_jobs ORDER BY rowid').all().map((row: any) => ({ ...row, payload: JSON.parse(row.payload) }));
}
function due(db: AppDatabase) {
  (db as any).db.prepare("UPDATE polling_state SET next_run_at = '2000-01-01T00:00:00Z'").run();
}

test('polling persists independent checkpoints and coalesces overlapping windows', async () => {
  const f = fixture();
  try {
    await f.polling.runOnce();
    assert.equal(queue(f.db).length, 2);
    assert.deepEqual(queue(f.db).map(row => row.payload.direction), ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
    assert.ok(f.db.getPollingStates().every(state => state.lastCompletedAt && !state.lastError));
    assert.match(f.calls[0][0], /project = "P" AND issuetype = "Task" AND updated >= "-\d+m"/);
    assert.equal(f.calls[0][5], false, 'polling does not request approximate counts');
    assert.ok(Date.parse(f.calls[1][0]) < Date.now() - 4 * 60_000);
    const count = f.calls.length;
    await f.polling.runOnce();
    assert.equal(f.calls.length, count, 'configured interval is honored');
    due(f.db);
    await f.polling.runOnce();
    assert.equal(queue(f.db).length, 2, 'pending identities coalesce across overlap windows');
  } finally { f.db.close(); }
});

test('a later-page failure retains cursor and queued work; retry safely replays discovery', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  let fail = true;
  f.clients.jiraClient.searchIssues = async (...args: any[]) => {
    if (!args[4]) return { issues: Array.from({ length: 50 }, (_, i) => ({ key: `P-${i}` })), isLast: false, nextPageToken: 'next' } as any;
    if (fail) throw { response: { status: 429, headers: { 'retry-after': '900' } } };
    return { issues: [{ key: 'P-99' }], isLast: true };
  };
  try {
    await f.polling.runOnce();
    let state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /429/);
    assert.ok(Date.parse(state.nextRunAt) >= Date.now() + 899_000);
    assert.equal(queue(f.db).length, 50);
    fail = false; due(f.db); await f.polling.runOnce();
    state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.equal(state.lastError, undefined);
    assert.equal(queue(f.db).length, 51);
  } finally { f.db.close(); }
});

test('Freshworks pagination, routing, and linked-record sweeps do not depend on discovery matches', async () => {
  const f = fixture();
  f.rule.direction = 'FRESH_TO_JIRA'; f.rule.freshGroupId = 42; f.db.saveIntegration(f.rule);
  f.db.saveSyncLink({ id: 'link', integrationId: f.rule.id, jiraIssueId: '200', jiraIssueKey: 'P-200', freshTicketId: 200, lastSyncedAt: new Date().toISOString() });
  f.clients.freshClient.getUpdatedTickets = async (_since: any, page: any) => page === 1
    ? Array.from({ length: freshPageSize }, (_, i) => ({ id: i + 1, group_id: i === 0 ? 42 : 99 }))
    : [{ id: 101, group_id: 42 }];
  try {
    await f.polling.runOnce();
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), [1, 101, 200]);
    assert.ok(f.db.getPollingStates()[0].lastReconciledAt);
    assert.equal(f.calls.length, 0, 'wrong direction is never searched');
  } finally { f.db.close(); }
});

const freshdeskPageLimit = 300;
const pollingOverlapMs = 5 * 60_000;
const freshDirection = 'FRESH_TO_JIRA' as const;
const freshPlatforms = ['freshservice', 'freshdesk'] as const;

/** The Activity log entries of a partial discovery scan. */
const skippedLogs = (db: AppDatabase) => db.getLogs(100, 0, 'SKIPPED').filter(log => log.triggerSource === 'POLLING' && log.action === 'RECONCILE');
/** The first polling row of the health report. */
const healthRow = (db: AppDatabase, nowMs = Date.now()) => buildHealthReport(db, new BackupService(db), undefined, nowMs).polling[0]!;
const queuedIds = (db: AppDatabase) => [...new Set(queue(db).map(job => job.payload.freshTicketId))].sort((a, b) => a - b);
const idsUpTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

/**
 * A rule that polls `count` Freshworks tickets (ids 1..count) updated evenly, on whole seconds, over `windowMs` from the
 * lower bound of the first cycle, an hour and the overlap ago. The listing answers like the provider: tickets updated at or
 * after `updated_since`, by `updated_at` when asked for it (Freshdesk always), otherwise by creation (id), cut into pages.
 * `server.allow` is how many requests it answers before HTTP 429; `server.onPage` runs after a page was cut.
 */
function freshPaginationFixture(platform: FreshPlatform, count: number, windowMs: number,
  options: { dbPath?: string; polling?: PollingServiceOptions; rateLimitPause?: RateLimitPause } = {}) {
  const f = fixture(options.dbPath);
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const cursor = new Date(now.getTime() - 60 * 60_000).toISOString();
  const since = new Date(Date.parse(cursor) - pollingOverlapMs).toISOString();
  const rule = { ...f.rule, direction: freshDirection, freshGroupId: 42, pollingIntervalSeconds: 120 };
  const connections = saveConnectedIntegration(f.db, rule, {
    jiraConnectionId: addJiraConnection(f.db),
    freshConnectionId: addFreshConnection(f.db, { config: { platform } })
  });
  f.db.getOrCreatePollingState(rule.id, freshDirection, cursor);
  const at = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
  const tickets = idsUpTo(count).map(id => ({ id, group_id: 42, updated_at: at(Date.parse(since) + id * windowMs / count) }));
  const requests: Array<{ since: string; page: number; orderBy?: string }> = [];
  const server = { allow: Infinity, onPage: (_page: typeof tickets, _request: number): void => {} };
  f.clients.freshClient.getUpdatedTickets = async (from: string, page: number, listing: any) => {
    assert.equal(listing.perPage, freshPageSize);
    if (server.allow-- <= 0) throw { response: { status: 429, headers: { 'retry-after': '30' } } };
    requests.push({ since: from, page, orderBy: listing.orderBy });
    const byUpdate = platform === 'freshdesk' || listing.orderBy === 'updated_at';
    const listed = tickets.filter(ticket => Date.parse(ticket.updated_at) >= Date.parse(from))
      .sort((a, b) => (byUpdate ? Date.parse(a.updated_at) - Date.parse(b.updated_at) : 0) || a.id - b.id)
      .slice((page - 1) * freshPageSize, page * freshPageSize).map(ticket => ({ ...ticket }));
    server.onPage(listed, requests.length);
    return listed;
  };
  const polling = new PollingService(f.db, { getClients: () => ({ ...f.clients, ...connections }) } as any, options.polling, options.rateLimitPause);
  /** The checkpoint of a scan that read up to ticket `id`: one second before its update. */
  const checkpointAt = (id: number) => at(Date.parse(tickets[id - 1].updated_at) - 1000);
  return { db: f.db, rule, polling, now, cursor, since, tickets, requests, server, checkpointAt, clients: f.clients, connections };
}

test('discovery queues the new Freshdesk tickets of the company and product of the rule, and linked ones of any (JFSHD-199)', async () => {
  const f = fixture();
  try {
    Object.assign(f.rule, { direction: 'FRESH_TO_JIRA', freshCompanyId: 5, freshProductId: 6 });
    const ids = saveConnectedIntegration(f.db, f.rule);
    Object.assign(f.clients, ids);
    f.db.saveSyncLink({ id: 'l', integrationId: f.rule.id, jiraIssueId: '9', jiraIssueKey: 'P-9', freshTicketId: 4, lastSyncedAt: new Date().toISOString(), ...ids } as any);
    f.clients.freshClient.getUpdatedTickets = async () => [{ id: 1, company_id: 5, product_id: 6 }, { id: 2, company_id: 7, product_id: 6 },
      { id: 3, company_id: null, product_id: 6 }, { id: 4, company_id: null, product_id: null }, { id: 5, company_id: 5, product_id: 8 }] as any;
    await f.polling.runOnce();
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), [1, 4]);
  } finally { f.db.close(); }
});

test('discovery lists the workspace of the rule, queues its new tickets, and a linked ticket whatever its workspace (JFSHD-190)', async () => {
  const f = fixture();
  try {
    Object.assign(f.rule, { direction: 'FRESH_TO_JIRA', freshWorkspaceId: 3 });
    const ids = saveConnectedIntegration(f.db, f.rule);
    Object.assign(f.clients, ids);
    f.db.saveSyncLink({ id: 'l', integrationId: f.rule.id, jiraIssueId: '9', jiraIssueKey: 'P-9', freshTicketId: 4, lastSyncedAt: new Date().toISOString(), ...ids } as any);
    f.clients.freshClient.getUpdatedTickets = async (...args: any[]) => {
      f.calls.push(args);
      return [{ id: 1, workspace_id: 3 }, { id: 2, workspace_id: 5 }, { id: 3 }, { id: 4, workspace_id: 5 }] as any;
    };
    await f.polling.runOnce();
    assert.ok(f.calls.length > 0);
    assert.ok(f.calls.every(call => call[2]?.workspaceId === 3), 'every page names the workspace of the rule');
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), [1, 4]);
  } finally { f.db.close(); }
});

test('discovery of a rule without a workspace asks for none (JFSHD-190)', async () => {
  const f = fixture();
  try {
    Object.assign(f.rule, { direction: 'FRESH_TO_JIRA' });
    const ids = saveConnectedIntegration(f.db, f.rule);
    Object.assign(f.clients, ids);
    f.clients.freshClient.getUpdatedTickets = async (...args: any[]) => { f.calls.push(args); return [{ id: 1, workspace_id: 5 }] as any; };
    await f.polling.runOnce();
    assert.ok(f.calls.length > 0);
    assert.ok(f.calls.every(call => call[2]?.workspaceId === undefined));
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), [1]);
  } finally { f.db.close(); }
});

test('a multi-page Freshworks scan asks again from the last ticket it read, on both products (JFSHD-195)', async () => {
  for (const platform of freshPlatforms) {
    const f = freshPaginationFixture(platform, 250, 50 * 60_000);
    try {
      await f.polling.runOnce(f.now);
      assert.deepEqual(f.requests.map(request => [request.page, request.orderBy]), Array(3).fill([1, 'updated_at']), platform);
      assert.deepEqual(f.requests.map(request => request.since), [f.since, f.checkpointAt(100), f.checkpointAt(199)], platform);
      assert.deepEqual(queuedIds(f.db), idsUpTo(250), platform);
      const state = f.db.getPollingStates()[0];
      assert.deepEqual([state.cursor, state.lastScan, state.lastError], [f.now.toISOString(), 'FULL', undefined], platform);
    } finally { f.db.close(); }
  }
});

test('tickets updated while a scan runs do not hide unread ones (JFSHD-195)', async () => {
  for (const platform of freshPlatforms) {
    const f = freshPaginationFixture(platform, 250, 50 * 60_000);
    // Five tickets of the first page are updated before the second request: they move to the end of the listing.
    f.server.onPage = (_page, request) => {
      if (request === 1) for (const ticket of f.tickets.slice(0, 5)) ticket.updated_at = f.now.toISOString();
    };
    try {
      await f.polling.runOnce(f.now);
      assert.deepEqual(queuedIds(f.db), idsUpTo(250), platform);
      assert.equal(f.db.getPollingStates()[0].cursor, f.now.toISOString(), platform);
    } finally { f.db.close(); }
  }
});

test('a ticket listed at its old place with a new update time does not move the scan forward (JFSHD-195)', async t => {
  const f = freshPaginationFixture('freshservice', 250, 50 * 60_000);
  t.after(() => f.db.close());
  // The last ticket of the first page is updated between the listing and the read of its fields.
  f.server.onPage = (page, request) => { if (request === 1) page[page.length - 1].updated_at = f.now.toISOString(); };
  await f.polling.runOnce(f.now);
  assert.deepEqual(queuedIds(f.db), idsUpTo(250));
});

test('tickets updated in the last five minutes are read by page number and again by the next cycle (JFSHD-195)', async t => {
  const f = freshPaginationFixture('freshservice', 250, 50 * 60_000);
  t.after(() => f.db.close());
  for (const ticket of f.tickets) ticket.updated_at = new Date(f.now.getTime() - 60_000).toISOString();
  await f.polling.runOnce(f.now);
  assert.deepEqual(f.requests.map(request => [request.since, request.page]), [1, 2, 3].map(page => [f.since, page]));
  assert.deepEqual(queuedIds(f.db), idsUpTo(250));
  due(f.db);
  await f.polling.runOnce(new Date(f.now.getTime() + 120_000));
  assert.equal(f.requests[3].since, new Date(f.now.getTime() - pollingOverlapMs).toISOString(), 'a full scan is followed by the overlap');
});

test('a window larger than the listing rate limit is finished over several cycles, also when it is shorter than the overlap (JFSHD-195)', async t => {
  for (const platform of freshPlatforms) {
    let clock = Math.ceil(Date.now() / 1000) * 1000;
    const dateNow = t.mock.method(Date, 'now', () => clock);
    const alerts: unknown[] = [];
    const rateLimitPause = new RateLimitPause(() => clock);
    // 650 tickets updated within two minutes, and a listing that answers two requests a minute.
    const f = freshPaginationFixture(platform, 650, 2 * 60_000, { rateLimitPause, polling: { onRepeatedFailure: (...args) => { alerts.push(args); } } });
    try {
      f.server.allow = 2;
      await f.polling.runOnce(new Date(clock));
      let state = f.db.getPollingStates()[0];
      const read = queuedIds(f.db).length;
      assert.ok(read > 100 && read <= 200, `${platform}: two pages were queued, got ${read}`);
      assert.deepEqual([state.cursor, state.lastScan, state.lastError], [f.checkpointAt(read), 'PARTIAL', undefined], platform);
      assert.equal(Date.parse(state.nextRunAt) - Date.parse(state.lastCompletedAt!), 30_000, `${platform}: due when Retry-After ends`);
      assert.equal(rateLimitPause.remainingMs(f.connections.freshConnectionId), 30_000, `${platform}: the site is paused`);
      assert.equal(state.lastReconciledAt, undefined, `${platform}: a partial cycle sweeps nothing`);
      assert.match(skippedLogs(f.db)[0].message, /^FRESH_TO_JIRA discovery stopped at the Freshworks rate limit; checkpoint set to /);

      await f.polling.runOnce(new Date(clock));
      assert.equal(f.requests.length, 2, `${platform}: nothing is requested during the pause`);

      let cycles = 1;
      for (; state.lastScan === 'PARTIAL' && cycles < 10; cycles++) {
        const before = state.cursor;
        clock += 60_000;
        f.server.allow = 2;
        await f.polling.runOnce(new Date(clock));
        state = f.db.getPollingStates()[0];
        assert.ok(Date.parse(state.cursor) > Date.parse(before), `${platform}: every cycle moves the checkpoint`);
        assert.ok(f.requests.some(request => request.since === before), `${platform}: the cycle continues at the checkpoint`);
      }
      assert.deepEqual([state.lastScan, state.cursor], ['FULL', new Date(clock).toISOString()], platform);
      assert.ok(cycles <= 5, `${platform}: ${cycles} cycles`);
      assert.deepEqual(queuedIds(f.db), idsUpTo(650), platform);
      assert.ok(state.lastReconciledAt, `${platform}: the sweep runs once discovery has caught up`);
      assert.deepEqual([f.db.getLogs(100, 0, 'FAILED').length, skippedLogs(f.db).length, alerts.length], [0, 1, 0], platform);
    } finally { f.db.close(); dateNow.mock.restore(); }
  }
});

test('a rate limit before the scan made progress fails the cycle and keeps the checkpoint (JFSHD-195)', async t => {
  for (const allow of [0, 1]) {
    const rateLimitPause = new RateLimitPause();
    const f = freshPaginationFixture('freshdesk', 250, 50 * 60_000, { rateLimitPause });
    t.after(() => f.db.close());
    // Every ticket was updated just now: a full page of them does not show how far the scan is.
    if (allow) for (const ticket of f.tickets) ticket.updated_at = f.now.toISOString();
    f.server.allow = allow;
    await f.polling.runOnce(f.now);
    const state = f.db.getPollingStates()[0];
    assert.deepEqual([state.cursor, state.lastScan, state.lastCompletedAt], [f.cursor, undefined, undefined]);
    assert.match(state.lastError ?? '', /429/);
    assert.ok(rateLimitPause.remainingMs(f.connections.freshConnectionId) > 0);
    assert.equal(queuedIds(f.db).length, allow * freshPageSize, 'the pages read so far stay queued');
    assert.deepEqual(skippedLogs(f.db), []);
  }
});

test('a listing that refuses order_by, or ignores it, is read by page number as a whole or not at all (JFSHD-195)', async t => {
  for (const answer of ['refused', 'ignored'] as const) {
    const f = freshPaginationFixture('freshservice', 250, 50 * 60_000);
    t.after(() => f.db.close());
    // The creation order is not the update order.
    const times = f.tickets.map(ticket => ticket.updated_at).reverse();
    f.tickets.forEach((ticket, index) => { ticket.updated_at = times[index]; });
    const listing = f.clients.freshClient.getUpdatedTickets as any;
    f.clients.freshClient.getUpdatedTickets = async (from: string, page: number, options: any) => {
      if (options.orderBy && answer === 'refused') throw { response: { status: 400, data: { errors: [{ field: 'order_by', code: 'invalid_value' }] } } };
      return listing(from, page, { ...options, orderBy: undefined });
    };
    // A rate limit on the way: without the order there is no point to go on from.
    f.server.allow = 2;
    await f.polling.runOnce(f.now);
    let state = f.db.getPollingStates()[0];
    assert.deepEqual([state.cursor, state.lastScan], [f.cursor, undefined], answer);
    assert.match(state.lastError ?? '', /429/, answer);

    f.server.allow = Infinity;
    f.requests.length = 0;
    due(f.db);
    await f.polling.runOnce(f.now);
    state = f.db.getPollingStates()[0];
    assert.deepEqual([state.cursor, state.lastScan, state.lastError], [f.now.toISOString(), 'FULL', undefined], answer);
    assert.deepEqual(f.requests.slice(-3).map(request => [request.since, request.page]), [1, 2, 3].map(page => [f.since, page]), answer);
    assert.deepEqual(queuedIds(f.db), idsUpTo(250), answer);
  }
});

/** A listing of full pages of tickets that were all updated in the second `at`, `pages` of them, then a page of one ticket. */
const sameSecond = (requests: Array<{ since: string; page: number }>, at: string, pages: number) => async (since: string, page: number) => {
  requests.push({ since, page });
  return idsUpTo(page <= pages ? freshPageSize : 1).map(id => ({ id: page <= pages ? id : 101, group_id: 42, updated_at: at }));
};

test('Freshdesk stops at its page limit inside one second of updates: partial after progress, failed without (JFSHD-195)', async t => {
  const f = freshPaginationFixture('freshdesk', 1, pollingOverlapMs);
  t.after(() => f.db.close());
  const at = new Date(Date.parse(f.since) + 2 * pollingOverlapMs);
  at.setMilliseconds(0);
  const checkpoint = new Date(at.getTime() - 1000).toISOString();
  f.clients.freshClient.getUpdatedTickets = sameSecond(f.requests, at.toISOString(), Infinity) as any;
  f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, true);

  await f.polling.runOnce(f.now);
  assert.deepEqual(f.requests, [{ since: f.since, page: 1 }, ...idsUpTo(freshdeskPageLimit).map(page => ({ since: checkpoint, page }))]);
  let state = f.db.getPollingStates()[0];
  assert.deepEqual([state.cursor, state.lastScan, state.lastError, state.lastReconciledAt], [checkpoint, 'PARTIAL', undefined, f.cursor]);
  assert.equal(state.nextRunAt, state.lastCompletedAt, 'due at once');
  const [entry] = skippedLogs(f.db);
  assert.deepEqual([entry.triggerSource, entry.action, entry.status, entry.integrationId], ['POLLING', 'RECONCILE', 'SKIPPED', f.rule.id]);
  assert.match(entry.message, /^FRESH_TO_JIRA discovery stopped at the Freshworks page limit; checkpoint set to /);
  assert.ok(entry.message.includes(checkpoint), 'the message names the new checkpoint');

  f.requests.length = 0;
  due(f.db);
  await f.polling.runOnce(f.now);
  assert.deepEqual(f.requests, idsUpTo(freshdeskPageLimit).map(page => ({ since: checkpoint, page })));
  state = f.db.getPollingStates()[0];
  assert.deepEqual([state.cursor, state.lastScan], [checkpoint, 'PARTIAL'], 'a failed cycle keeps the checkpoint and the result of the last completed one');
  assert.match(state.lastError ?? '', /Freshworks polling page limit reached; checkpoint retained/);
  assert.equal(skippedLogs(f.db).length, 1, 'no catch-up is logged for a cycle that made no progress');
  const row = healthRow(f.db, f.now.getTime());
  assert.deepEqual([row.coverage, row.cursor, row.lastScan, row.lastError], ['FAILED', checkpoint, 'PARTIAL', state.lastError]);
  assert.deepEqual([row.activeSweep, row.closedSweep], [{ state: 'DEFERRED', lastAt: f.cursor }, { state: 'DEFERRED', lastAt: null }]);
});

test('Freshservice continues past 300 pages and completes after a short page', async t => {
  const f = freshPaginationFixture('freshservice', 1, pollingOverlapMs);
  t.after(() => f.db.close());
  const pages = freshdeskPageLimit + 1;
  f.clients.freshClient.getUpdatedTickets = sameSecond(f.requests, f.now.toISOString(), pages) as any;

  await f.polling.runOnce(f.now);

  assert.deepEqual(f.requests.map(request => request.page), idsUpTo(pages + 1));
  const state = f.db.getPollingStates()[0];
  assert.deepEqual([state.cursor, state.lastError], [f.now.toISOString(), undefined]);
  assert.deepEqual(queuedIds(f.db), idsUpTo(101));
});

test('after a partial scan the next cycle completes FULL and sweeps the linked pair (JFSHD-171)', async t => {
  const f = freshPaginationFixture('freshservice', 250, 50 * 60_000);
  t.after(() => f.db.close());
  f.db.saveSyncLink({ id: 'sweep-link', integrationId: f.rule.id, jiraIssueId: '200', jiraIssueKey: 'P-2000', freshTicketId: 2000, lastSyncedAt: f.cursor });
  assert.equal(f.db.getPollingStates()[0].lastScan, undefined, 'no cycle completed yet');

  f.server.allow = 1;
  await f.polling.runOnce(f.now);
  let state = f.db.getPollingStates()[0];
  assert.equal(state.lastScan, 'PARTIAL');
  assert.deepEqual([state.lastReconciledAt, state.lastClosedReconciledAt], [undefined, undefined], 'a partial cycle sweeps nothing');
  assert.equal(skippedLogs(f.db).length, 1);
  assert.deepEqual(queuedIds(f.db), idsUpTo(100), 'the linked record outside discovery was not swept');
  assert.equal(healthRow(f.db).coverage, 'CATCHING_UP');

  f.server.allow = Infinity;
  due(f.db);
  await f.polling.runOnce();
  state = f.db.getPollingStates()[0];
  assert.equal(state.lastScan, 'FULL');
  assert.equal(state.lastError, undefined);
  assert.ok(state.lastReconciledAt && state.lastClosedReconciledAt, 'both sweep groups ran');
  assert.ok(Date.parse(state.nextRunAt) > Date.now(), 'a full cycle waits for the polling interval');
  assert.equal(queue(f.db).find(job => job.payload.freshTicketId === 2000)?.priority, QUEUE_PRIORITY.SWEEP);
  assert.equal(skippedLogs(f.db).length, 1, 'finishing the catch-up logs nothing more');
  assert.equal(healthRow(f.db).coverage, 'CURRENT');
});

test('a partial scan is logged once per catch-up, not while it stays partial or after a failed cycle in between (JFSHD-171)', async t => {
  const f = freshPaginationFixture('freshdesk', 550, 50 * 60_000);
  t.after(() => f.db.close());
  const listing = f.clients.freshClient.getUpdatedTickets as any;
  let failing = false;
  f.clients.freshClient.getUpdatedTickets = async (...args: any[]) => { if (failing) throw { response: { status: 503 } }; return listing(...args); };
  const cycle = async (mode: 'partial' | 'full' | 'failing') => {
    failing = mode === 'failing';
    f.server.allow = mode === 'full' ? Infinity : 1;
    due(f.db);
    await f.polling.runOnce(f.now);
    return f.db.getPollingStates()[0];
  };

  const first = await cycle('partial');
  assert.equal(first.lastScan, 'PARTIAL');
  assert.equal(skippedLogs(f.db).length, 1);
  const second = await cycle('partial');
  assert.equal(second.lastScan, 'PARTIAL');
  assert.ok(Date.parse(second.cursor) > Date.parse(first.cursor), 'the second partial cycle continued from the checkpoint');
  assert.equal(skippedLogs(f.db).length, 1, 'two partial cycles in a row log once');

  const failed = await cycle('failing');
  assert.match(failed.lastError ?? '', /503/);
  assert.deepEqual([failed.cursor, failed.lastScan], [second.cursor, 'PARTIAL'], 'a failure keeps the checkpoint and the scan result');
  const resumed = await cycle('partial');
  assert.equal(resumed.lastError, undefined);
  assert.equal(skippedLogs(f.db).length, 1, 'partial, failed, partial logs once');

  assert.equal((await cycle('full')).lastScan, 'FULL');
  assert.equal(skippedLogs(f.db).length, 1);
  // A new backlog behind the checkpoint of the full scan.
  (f.db as any).db.prepare('UPDATE polling_state SET cursor = ?').run(f.cursor);
  assert.equal((await cycle('partial')).lastScan, 'PARTIAL');
  assert.equal(skippedLogs(f.db).length, 2, 'a new catch-up after a full cycle is logged again');
});

/**
 * 1000 tickets whose every page "takes" 400 ms of a mocked clock against a direction budget of 1 s: the scan runs out of time
 * before its fourth page. Returns the fixture and `restore`, which ends the mocked clock (health and the log read the real one).
 */
function budgetFixture(t: any, platform: FreshPlatform) {
  const f = freshPaginationFixture(platform, 1000, 50 * 60_000, { polling: { directionBudgetMs: 1000 } });
  let clock = Date.now();
  f.server.onPage = () => { clock += 400; };
  const dateNow = t.mock.method(Date, 'now', () => clock);
  return { ...f, restore: () => dateNow.mock.restore() };
}

test('a Freshworks scan stopped by the direction time budget after progress is partial and due at once (JFSHD-171, JFSHD-195)', async t => {
  for (const platform of freshPlatforms) {
    const f = budgetFixture(t, platform);
    t.after(() => f.db.close());

    await f.polling.runOnce(f.now);
    f.restore();

    assert.equal(f.requests.length, 3, `${platform}: the budget ran out before the fourth page`);
    const read = queuedIds(f.db);
    assert.deepEqual(read, idsUpTo(read.length), `${platform}: every ticket read was queued`);
    assert.ok(read.length > 200, platform);
    const state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, f.checkpointAt(read.length), `${platform}: the checkpoint is the last ticket read`);
    assert.deepEqual([state.lastScan, state.lastError, state.lastReconciledAt], ['PARTIAL', undefined, undefined], platform);
    assert.ok(state.lastCompletedAt);
    assert.equal(state.nextRunAt, state.lastCompletedAt, `${platform}: due at once`);
    const [entry] = skippedLogs(f.db);
    assert.equal(skippedLogs(f.db).length, 1);
    assert.match(entry.message, /^FRESH_TO_JIRA discovery stopped at the Freshworks time budget; checkpoint set to /);
    assert.ok(entry.message.includes(state.cursor));
    assert.equal(healthRow(f.db).coverage, 'CATCHING_UP');
  }
});

test('a Freshworks scan that runs out of the direction time budget without progress fails and keeps its checkpoint and scan result (JFSHD-171)', async t => {
  for (const platform of freshPlatforms) {
    const f = budgetFixture(t, platform);
    t.after(() => f.db.close());
    // Every ticket was updated just now, so no page shows how far the scan is.
    for (const ticket of f.tickets) ticket.updated_at = f.now.toISOString();
    f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, false, false, 'FULL');

    await f.polling.runOnce(f.now);
    f.restore();

    assert.deepEqual(f.requests.map(request => request.page), [1, 2, 3], platform);
    const state = f.db.getPollingStates()[0];
    assert.match(state.lastError ?? '', /Polling direction time budget exceeded; checkpoint retained/);
    assert.deepEqual([state.cursor, state.lastScan, state.lastCompletedAt], [f.cursor, 'FULL', f.cursor], platform);
    assert.deepEqual(skippedLogs(f.db), []);
    assert.equal(healthRow(f.db, f.now.getTime()).coverage, 'FAILED');
  }
});

test('after a restart a partial scan still shows as catching up and the next cycle continues from the saved checkpoint (JFSHD-171)', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'polling-partial-restart-'));
  const dbPath = path.join(directory, 'sync.db');
  const f = freshPaginationFixture('freshdesk', 250, 50 * 60_000, { dbPath });
  let db: AppDatabase | undefined = f.db;
  try {
    f.server.allow = 1;
    await f.polling.runOnce(f.now);
    const saved = f.db.getPollingStates()[0];
    assert.equal(saved.lastScan, 'PARTIAL');
    f.db.close();
    db = new AppDatabase(dbPath);

    const [row] = buildHealthReport(db, new BackupService(db), undefined).polling;
    assert.deepEqual([row.coverage, row.cursor, row.lastScan, row.lastCompletedAt], ['CATCHING_UP', saved.cursor, 'PARTIAL', saved.lastCompletedAt]);

    f.server.allow = Infinity;
    f.requests.length = 0;
    due(db);
    await new PollingService(db, { getClients: () => ({ ...f.clients, ...f.connections }) } as any).runOnce();
    assert.equal(f.requests[0].since, saved.cursor, 'the first request starts exactly at the saved checkpoint');
    assert.deepEqual(queuedIds(db), idsUpTo(250));
    assert.equal(db.getPollingStates()[0].lastScan, 'FULL');
    assert.equal(buildHealthReport(db, new BackupService(db), undefined).polling[0]!.coverage, 'CURRENT');
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a new rule goes from no checkpoint to a full scan with both sweeps done after its first cycle (JFSHD-171)', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  Object.assign(f.clients, saveConnectedIntegration(f.db, f.rule));
  const rows = () => buildHealthReport(f.db, new BackupService(f.db), undefined).polling
    .map(row => [row.direction, row.coverage, row.lastScan, row.activeSweep, row.closedSweep, row.cursor === null]);
  const never = { state: 'NEVER', lastAt: null };

  // Before any cycle: no checkpoint row, so both directions are listed without a cursor.
  assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'INITIAL', null, never, never, true], ['FRESH_TO_JIRA', 'INITIAL', null, never, never, true]]);
  // A seeded checkpoint is where discovery will start, and the direction is still waiting for its first check.
  const seeded = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, 'JIRA_TO_FRESH', seeded);
  const [jira] = buildHealthReport(f.db, new BackupService(f.db), undefined).polling;
  assert.deepEqual([jira.direction, jira.coverage, jira.cursor, jira.lastCompletedAt], ['JIRA_TO_FRESH', 'INITIAL', seeded, null]);

  await f.polling.runOnce();
  const after = buildHealthReport(f.db, new BackupService(f.db), undefined).polling;
  assert.deepEqual(after.map(row => [row.direction, row.coverage, row.lastScan]), [['JIRA_TO_FRESH', 'CURRENT', 'FULL'], ['FRESH_TO_JIRA', 'CURRENT', 'FULL']]);
  for (const row of after) {
    assert.deepEqual([row.activeSweep, row.closedSweep], [{ state: 'DONE', lastAt: row.lastCompletedAt }, { state: 'DONE', lastAt: row.lastCompletedAt }]);
    assert.ok(row.cursor);
  }
});

test('disabled rules, missing credentials, and UTC schedule do not advance checkpoints', async () => {
  const f = fixture();
  try {
    f.rule.enabled = false; f.db.saveIntegration(f.rule);
    await f.polling.runOnce(); assert.equal(f.db.getPollingStates().length, 0);
    f.rule.enabled = true; f.rule.workingOnWeekends = false; f.db.saveIntegration(f.rule);
    await f.polling.runOnce(new Date('2026-11-14T12:00:00Z'));
    assert.equal(f.calls.length, 0);
    assert.ok(f.db.getPollingStates().every(state => !state.lastCompletedAt));
    const missing = new PollingService(f.db, { getClients: () => null } as any);
    await missing.runOnce(); assert.equal(f.calls.length, 0);
  } finally { f.db.close(); }
});

test('polling follows a time-zone schedule with working days and holidays (JFSHD-112)', async () => {
  const f = fixture();
  try {
    // New York 09:00-17:00, Monday to Friday, Tuesday 2026-03-10 a holiday. Every instant below is inside a UTC 09:00-17:00 window.
    f.rule.scheduleTimezone = 'America/New_York'; f.rule.workingHoursFrom = '09:00'; f.rule.workingHoursTo = '17:00';
    f.rule.workingDays = [1, 2, 3, 4, 5]; f.rule.holidayDates = ['2026-03-10'];
    f.db.saveIntegration(f.rule);
    await f.polling.runOnce(new Date('2026-03-09T12:30:00Z')); // Monday 08:30 EDT: before the window
    await f.polling.runOnce(new Date('2026-03-10T15:00:00Z')); // Tuesday 11:00 EDT: holiday
    await f.polling.runOnce(new Date('2026-03-14T15:00:00Z')); // Saturday 11:00 EDT: not a working day
    await f.polling.runOnce(new Date('2026-03-09T21:00:00Z')); // Monday 17:00 EDT: after the window
    assert.equal(f.calls.length, 0);
    assert.ok(f.db.getPollingStates().every(state => !state.lastCompletedAt));
    await f.polling.runOnce(new Date('2026-03-09T13:00:00Z')); // Monday 09:00 EDT: inside
    assert.equal(f.calls.length, 2);
    assert.equal(f.db.getPollingStates().filter(state => state.lastCompletedAt).length, 2);
  } finally { f.db.close(); }
});

test('one failing direction does not prevent the other direction from polling', async () => {
  const f = fixture();
  f.clients.jiraClient.searchIssues = async () => { throw { status: 403 }; };
  try {
    await f.polling.runOnce();
    const states = f.db.getPollingStates();
    assert.match(states.find(s => s.direction === 'JIRA_TO_FRESH')!.lastError!, /403/);
    assert.ok(states.find(s => s.direction === 'FRESH_TO_JIRA')!.lastCompletedAt);
    assert.equal(queue(f.db).length, 1);
  } finally { f.db.close(); }
});

test('restart retains cursor and pending work; an in-flight identity accepts a follow-up', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'polling-restart-'));
  const dbPath = path.join(directory, 'sync.db');
  let db = new AppDatabase(dbPath);
  try {
    const f = fixture(); db.saveIntegration(f.rule); f.db.close();
    const cursor = '2026-11-01T00:00:00Z';
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', cursor);
    db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-1', 'P-1']);
    assert.equal(queue(db).length, 1);
    db.claimNextJob();
    db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-1']);
    assert.equal(queue(db).length, 2, 'do not swallow changes arriving during processing');
    db.close(); db = new AppDatabase(dbPath);
    assert.equal(db.getPollingStates()[0].cursor, cursor);
    assert.equal(queue(db).filter(row => row.status === 'PENDING').length, 2);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('shutdown drains discovery without checkpointing an interrupted pass or overlapping scans', async () => {
  const f = fixture();
  let release!: (value: any) => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.clients.jiraClient.searchIssues = async () => { started(); return new Promise(resolve => { release = resolve; }); };
  try {
    const first = f.polling.runOnce(); await entered;
    assert.equal(f.polling.runOnce(), first);
    let stopped = false;
    const stopping = f.polling.stop().then(() => { stopped = true; });
    await Promise.resolve(); assert.equal(stopped, false);
    release({ issues: [{ key: 'P-1' }], isLast: true });
    await stopping;
    assert.equal(queue(f.db).length, 0);
    assert.ok(f.db.getPollingStates().every(state => !state.lastCompletedAt));
  } finally { f.db.close(); }
});

test('poll jobs carry selected integration and use normal polling conflict/schedule policies', async () => {
  const f = fixture();
  const events: any[] = [];
  try {
    f.db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-1']);
    f.db.enqueuePollingEntities('rule', 'FRESH_TO_JIRA', [1]);
    const worker = new QueueWorker(f.db, {
      getClients: () => f.clients,
      handleJiraEvent: async (event: any) => { events.push(event); },
      handleFreshEvent: async (event: any) => { events.push(event); }
    } as any, { sendFailureAlert: async () => false } as any);
    await (worker as any).processNext(); await (worker as any).processNext();
    // Each event also carries the queue job id, which groups its log entries into one run.
    for (const event of events) { assert.match(event.runId, /^[0-9a-f-]{36}$/); delete event.runId; }
    assert.deepEqual(events, [
      { triggerSource: 'POLLING', integrationId: 'rule', issue: { key: 'P-1' } },
      { triggerSource: 'POLLING', integrationId: 'rule', ticket: { id: 1 } }
    ]);
  } finally { f.db.close(); }
});

test('incremental Freshworks listing uses updated_since, handles both response shapes, and fails closed', async () => {
  for (const platform of ['freshservice', 'freshdesk'] as const) {
    const fresh = new FreshClient({ platform, domain: 'example.invalid', apiKey: 'test' });
    (fresh as any).client = { get: async (url: string, options: any) => {
      assert.equal(url, '/api/v2/tickets'); assert.equal(options.params.updated_since, '2026-11-01T00:00:00Z');
      assert.equal(options.params.page, 2); assert.equal(options.params.per_page, 30);
      return { data: platform === 'freshdesk' ? [{ id: 1 }] : { tickets: [{ id: 1 }] } };
    } };
    assert.deepEqual(await fresh.getUpdatedTickets('2026-11-01T00:00:00Z', 2), [{ id: 1 }]);
    (fresh as any).client.get = async () => { throw { status: 400 }; };
    await assert.rejects(fresh.getUpdatedTickets('2026-11-01T00:00:00Z'));
    (fresh as any).client.get = async () => ({ data: {} });
    await assert.rejects(fresh.getUpdatedTickets('2026-11-01T00:00:00Z'), /Invalid Freshworks/);
  }
});

test('Jira discovery rejects malformed search responses instead of advancing a checkpoint', async () => {
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' });
  (jira as any).client = { post: async () => ({ data: {} }) };
  await assert.rejects(jira.searchIssues('project=P', 0, 50, ['updated'], undefined, false), /missing issues/);
});

test('keyset discovery traverses all pages and includes subtasks when enabled', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.rule.subtaskSync.enabled = true; f.db.saveIntegration(f.rule);
  const offsets: number[] = [];
  f.clients.jiraClient.searchIssues = async (jql: any, offset: any) => {
    offsets.push(offset);
    assert.match(jql, /subTaskIssueTypes\(\)/);
    const next = offsets.length > 1;
    if (next) assert.match(jql, /key > "P-49"/);
    return { issues: Array.from({ length: next ? 1 : 50 }, (_, i) => ({ key: `P-${next ? 50 : i}` })), isLast: next };
  };
  try {
    await f.polling.runOnce();
    assert.deepEqual(offsets, [0, 0]);
    assert.equal(queue(f.db).length, 51);
    assert.ok(f.db.getPollingStates()[0].lastCompletedAt);
  } finally { f.db.close(); }
});

/**
 * A JiraClient on the offset search fallback (the server has no `/search/jql`) whose server returns at most `perPage`
 * issues whatever `maxResults` asks for. `total` is what it reports for the issues matching a request.
 */
function offsetJira(keys: string[], perPage: number, total = (matching: string[]) => matching.length) {
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' });
  const requests: Array<{ jql: string; startAt: number; maxResults: number }> = [];
  (jira as any).client = { post: async (url: string, body: any) => {
    if (url !== '/rest/api/3/search') throw { response: { status: 404 } };
    requests.push({ jql: body.jql, startAt: body.startAt, maxResults: body.maxResults });
    const after = body.jql.match(/key > "P-(\d+)"/);
    const matching = keys.filter(key => !after || Number(key.slice(2)) > Number(after[1]));
    return { data: { total: total(matching), issues: matching.slice(body.startAt, body.startAt + perPage).map(key => ({ key })) } };
  } };
  return { jira, requests };
}

test('a short offset-fallback page that Jira reports as not the last continues by key (JFSHD-148)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  // One issue per page and two in total: the first page is short, has no token and is not the last.
  const { jira, requests } = offsetJira(['P-1', 'P-2'], 1);
  f.clients.jiraClient = jira as any;
  try {
    await f.polling.runOnce();
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), ['P-1', 'P-2']);
    assert.deepEqual(requests.map(request => [request.startAt, request.maxResults, /key > "P-1" ORDER BY key ASC$/.test(request.jql)]),
      [[0, 50, false], [0, 50, true]]);
    const state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.ok(state.lastCompletedAt);
    assert.equal(state.lastError, undefined);
  } finally { f.db.close(); }
});

test('a scan Jira never reports as complete retains its checkpoint and the work queued so far (JFSHD-148)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  // The total counts one issue the listing never returns: the short first page is not the last, and the page after it is empty.
  const { jira, requests } = offsetJira(['P-1'], 1, matching => matching.length + 1);
  f.clients.jiraClient = jira as any;
  try {
    await f.polling.runOnce();
    assert.equal(requests.length, 2);
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), ['P-1']);
    const state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /empty non-final page/);
  } finally { f.db.close(); }
});

/** A JiraClient on the Cloud search (`/search/jql`) that serves `pages` in order, each response as given. */
function cloudJira(pages: Array<{ keys: string[]; nextPageToken?: string; isLast?: boolean }>) {
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' });
  const tokens: Array<string | undefined> = [];
  (jira as any).client = { post: async (url: string, body: any) => {
    assert.equal(url, '/rest/api/3/search/jql');
    const page = pages[tokens.length];
    tokens.push(body.nextPageToken);
    if (!page) throw new Error('Jira was asked for a page it did not offer');
    const { keys, ...rest } = page;
    return { data: { issues: keys.map(key => ({ key })), ...rest } };
  } };
  return { jira, tokens };
}

test('a short Cloud page with a token is read on, and the scan ends on the page Jira marks as the last (JFSHD-153)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  const { jira, tokens } = cloudJira([
    { keys: Array.from({ length: 50 }, (_, i) => `P-${i + 1}`), nextPageToken: 'second', isLast: false },
    { keys: ['P-51'], nextPageToken: 'third', isLast: false },
    { keys: ['P-52'], isLast: true }
  ]);
  f.clients.jiraClient = jira as any;
  try {
    await f.polling.runOnce();
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), Array.from({ length: 52 }, (_, i) => `P-${i + 1}`));
    assert.deepEqual(tokens, [undefined, 'second', 'third']);
    const state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.equal(state.lastError, undefined);
  } finally { f.db.close(); }
});

test('an empty Cloud page that Jira does not mark as the last keeps the checkpoint and the pages queued before it (JFSHD-153)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  const { jira, tokens } = cloudJira([
    { keys: ['P-1'], nextPageToken: 'second', isLast: false },
    { keys: [], nextPageToken: 'third', isLast: false }
  ]);
  f.clients.jiraClient = jira as any;
  try {
    await f.polling.runOnce();
    assert.deepEqual(tokens, [undefined, 'second'], 'the scan stops at the empty page');
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), ['P-1']);
    const state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /empty non-final page/);
  } finally { f.db.close(); }
});

test('an empty Cloud page with a token and no isLast keeps the checkpoint (JFSHD-188)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  const { jira, tokens } = cloudJira([
    { keys: ['P-1'], nextPageToken: 'second' },
    { keys: [], nextPageToken: 'third' },
    { keys: ['P-2'] }
  ]);
  f.clients.jiraClient = jira as any;
  try {
    await f.polling.runOnce();
    assert.deepEqual(tokens, [undefined, 'second'], 'the scan stops at the empty page');
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), ['P-1']);
    const state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /empty non-final page/);
  } finally { f.db.close(); }
});

test('a Freshworks listing that fails on a later page keeps the checkpoint and the first page; the retry adds only what is missing (JFSHD-153)', async () => {
  const f = fixture();
  f.rule.direction = 'FRESH_TO_JIRA'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  let fail = true;
  const pages: number[] = [];
  f.clients.freshClient.getUpdatedTickets = async (_since: any, page: any) => {
    pages.push(page);
    if (page === 1) return Array.from({ length: freshPageSize }, (_, i) => ({ id: i + 1 }));
    if (fail) throw { response: { status: 503 } };
    return [{ id: 101 }];
  };
  try {
    await f.polling.runOnce();
    let state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /503/);
    assert.equal(queue(f.db).length, freshPageSize);
    fail = false; due(f.db); await f.polling.runOnce();
    state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.equal(state.lastError, undefined);
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), Array.from({ length: 101 }, (_, i) => i + 1));
    assert.deepEqual(pages, [1, 2, 1, 2]);
  } finally { f.db.close(); }
});

test('a queue write that fails on a later page keeps the checkpoint; the retry queues the lost page without duplicating the first (JFSHD-153)', async () => {
  const f = fixture();
  f.rule.direction = 'JIRA_TO_FRESH'; f.db.saveIntegration(f.rule);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  f.db.getOrCreatePollingState(f.rule.id, f.rule.direction, before);
  f.clients.jiraClient.searchIssues = async (...args: any[]) => args[4]
    ? { issues: [{ key: 'P-51' }], isLast: true }
    : { issues: Array.from({ length: 50 }, (_, i) => ({ key: `P-${i + 1}` })), isLast: false, nextPageToken: 'next' } as any;
  // SQLite refuses the second page of the first cycle, after the first page was committed.
  const enqueue = f.db.enqueuePollingEntities.bind(f.db);
  let writes = 0;
  f.db.enqueuePollingEntities = (...args: Parameters<typeof enqueue>) => {
    if (++writes === 2) throw new Error('disk I/O error');
    return enqueue(...args);
  };
  try {
    await f.polling.runOnce();
    let state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /disk I\/O error/);
    assert.equal(queue(f.db).length, 50);
    due(f.db); await f.polling.runOnce();
    state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.equal(state.lastError, undefined);
    assert.deepEqual(queue(f.db).map(row => row.payload.jiraKey), Array.from({ length: 51 }, (_, i) => `P-${i + 1}`));
  } finally { f.db.close(); }
});

test('repeated Jira cursors and malformed Freshworks records retain progress', async () => {
  const f = fixture();
  f.clients.jiraClient.searchIssues = async () => ({ issues: [{ key: 'P-1' }], nextPageToken: 'repeat', isLast: false } as any);
  f.clients.freshClient.getUpdatedTickets = async () => ([{}] as any);
  try {
    await f.polling.runOnce();
    assert.ok(f.db.getPollingStates().every(state => !state.lastCompletedAt && state.lastError));
    assert.match(f.db.getPollingStates().find(s => s.direction === 'JIRA_TO_FRESH')!.lastError!, /repeated key|did not advance/);
  } finally { f.db.close(); }
});
