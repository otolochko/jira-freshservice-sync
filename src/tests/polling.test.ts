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
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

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
    ? Array.from({ length: 30 }, (_, i) => ({ id: i + 1, group_id: i === 0 ? 42 : 99 }))
    : [{ id: 31, group_id: 42 }];
  try {
    await f.polling.runOnce();
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), [1, 31, 200]);
    assert.ok(f.db.getPollingStates()[0].lastReconciledAt);
    assert.equal(f.calls.length, 0, 'wrong direction is never searched');
  } finally { f.db.close(); }
});

const freshPageSize = 30;
const freshdeskPageLimit = 300;
const pollingOverlapMs = 5 * 60_000;
const freshDirection = 'FRESH_TO_JIRA' as const;

/** The Activity log entries of a partial discovery scan. */
const skippedLogs = (db: AppDatabase) => db.getLogs(100, 0, 'SKIPPED').filter(log => log.triggerSource === 'POLLING' && log.action === 'RECONCILE');
/** The first polling row of the health report. */
const healthRow = (db: AppDatabase, nowMs = Date.now()) => buildHealthReport(db, new BackupService(db), undefined, nowMs).polling[0]!;
/**
 * A Freshdesk listing relative to the requested `since`: `fullPages` full pages spread over `windowMs`, then a page of two tickets.
 * Unlike the fixture's own listing it follows the checkpoint, so consecutive cycles each make progress.
 */
const listingSince = (fullPages: number, windowMs: number) => async (since: string, page: number) => {
  const total = Math.max(1, fullPages * freshPageSize);
  return Array.from({ length: page <= fullPages ? freshPageSize : 2 }, (_, index) => {
    const id = (page - 1) * freshPageSize + index + 1;
    return { id, group_id: 42, updated_at: new Date(Date.parse(since) + Math.floor(id * windowMs / total)).toISOString().replace('Z', '+00:00') };
  });
};

function freshPaginationFixture(platform: FreshPlatform, fullPages: number, fullPageWindowMs: number,
  options: { dbPath?: string; polling?: PollingServiceOptions } = {}) {
  const f = fixture(options.dbPath);
  const now = new Date();
  const cursor = new Date(now.getTime() - 60 * 60_000).toISOString();
  const since = new Date(Date.parse(cursor) - pollingOverlapMs).toISOString();
  const groupId = 42;
  const rule = { ...f.rule, direction: freshDirection, freshGroupId: groupId, pollingIntervalSeconds: 120 };
  const connections = saveConnectedIntegration(f.db, rule, {
    jiraConnectionId: addJiraConnection(f.db),
    freshConnectionId: addFreshConnection(f.db, { config: { platform } })
  });
  f.db.getOrCreatePollingState(rule.id, freshDirection, cursor);
  const fullPageTicketCount = fullPages * freshPageSize;
  const updatedAt = (id: number) => new Date(Date.parse(since) + Math.floor(id * fullPageWindowMs / fullPageTicketCount)).toISOString();
  const requests: Array<{ since: string; page: number }> = [];
  f.clients.freshClient.getUpdatedTickets = async (requestedSince: string, page: number) => {
    requests.push({ since: requestedSince, page });
    const size = page <= fullPages ? freshPageSize : 1;
    return Array.from({ length: size }, (_, index) => {
      const id = (page - 1) * freshPageSize + index + 1;
      return { id, group_id: groupId, updated_at: updatedAt(id).replace('Z', '+00:00') };
    });
  };
  const polling = new PollingService(f.db, { getClients: () => ({ ...f.clients, ...connections }) } as any, options.polling);
  return { db: f.db, rule, polling, now, cursor, since, requests, fullPageTicketCount, updatedAt, clients: f.clients, connections };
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

test('Freshdesk checkpoints the last ticket at the page limit and resumes immediately without sweeping', async t => {
  const f = freshPaginationFixture('freshdesk', freshdeskPageLimit, 2 * pollingOverlapMs);
  t.after(() => f.db.close());
  const linkedTicketId = f.fullPageTicketCount + 2;
  f.db.saveSyncLink({
    id: 'sweep-link', integrationId: f.rule.id, jiraIssueId: '200', jiraIssueKey: 'P-200',
    freshTicketId: linkedTicketId, lastSyncedAt: f.cursor
  });
  f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, true);
  f.db.failPollingCycle(f.rule.id, freshDirection, 'previous discovery failure', f.cursor);

  await f.polling.runOnce(f.now);

  assert.deepEqual(f.requests, Array.from({ length: freshdeskPageLimit }, (_, i) => ({ since: f.since, page: i + 1 })));
  const state = f.db.getPollingStates()[0];
  assert.equal(state.cursor, f.updatedAt(f.fullPageTicketCount));
  const row = (f.db as any).db.prepare('SELECT last_error FROM polling_state WHERE integration_id = ? AND direction = ?')
    .get(f.rule.id, freshDirection);
  assert.equal(row.last_error, null);
  assert.ok(Date.parse(state.nextRunAt) <= Date.now() + 1000, `expected an immediately due poll, got ${state.nextRunAt}`);
  assert.equal(state.lastReconciledAt, f.cursor);
  // JFSHD-171: the cycle is recorded as partial, with exactly one Activity log entry for the catch-up.
  assert.equal(state.lastScan, 'PARTIAL');
  assert.equal(f.db.getLogs().length, 1);
  const [entry] = skippedLogs(f.db);
  assert.deepEqual([entry.triggerSource, entry.action, entry.status, entry.integrationId], ['POLLING', 'RECONCILE', 'SKIPPED', f.rule.id]);
  assert.match(entry.message, /^FRESH_TO_JIRA discovery stopped at the Freshdesk page limit; checkpoint advanced to /);
  assert.ok(entry.message.includes(state.cursor), 'the message names the new checkpoint');
  const jobs = queue(f.db);
  assert.ok(jobs.every(job => job.type === 'POLL_SYNC' && job.priority === QUEUE_PRIORITY.DISCOVERY), 'only discovery jobs are queued');
  const queuedIds = new Set(jobs.map(job => job.payload.freshTicketId));
  assert.equal(queuedIds.size, f.fullPageTicketCount);
  assert.ok(queuedIds.has(1), 'first page was queued');
  assert.ok(queuedIds.has(f.fullPageTicketCount), 'last page was queued');
  assert.ok(!queuedIds.has(linkedTicketId), 'linked record outside discovery was not swept');
});

test('Freshdesk retains the checkpoint when the page limit is reached inside the overlap', async t => {
  const f = freshPaginationFixture('freshdesk', freshdeskPageLimit, pollingOverlapMs);
  t.after(() => f.db.close());
  // JFSHD-171: the previous completed cycle was partial, so a kept lastScan is not the default.
  f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, true, false, 'PARTIAL');

  await f.polling.runOnce(f.now);

  assert.equal(f.requests.length, freshdeskPageLimit);
  assert.equal(f.requests.at(-1)?.page, freshdeskPageLimit);
  const state = f.db.getPollingStates()[0];
  assert.equal(state.cursor, f.cursor);
  assert.match(state.lastError ?? '', /Freshworks polling page limit reached; checkpoint retained/);
  assert.equal(state.lastScan, 'PARTIAL', 'a failed cycle keeps the result of the last completed one');
  assert.deepEqual(skippedLogs(f.db), [], 'no catch-up is logged for a cycle that made no progress');
  const row = healthRow(f.db, f.now.getTime());
  assert.deepEqual([row.coverage, row.cursor, row.lastScan, row.lastError], ['FAILED', f.cursor, 'PARTIAL', state.lastError]);
  assert.deepEqual([row.activeSweep, row.closedSweep], [{ state: 'DEFERRED', lastAt: f.cursor }, { state: 'DEFERRED', lastAt: null }]);
});

test('Freshservice continues past 300 pages and completes after a short page', async t => {
  const fullPages = freshdeskPageLimit + 1;
  const f = freshPaginationFixture('freshservice', fullPages, 2 * pollingOverlapMs);
  t.after(() => f.db.close());

  await f.polling.runOnce(f.now);

  assert.deepEqual(f.requests.slice(-2).map(request => request.page), [fullPages, fullPages + 1]);
  assert.equal(f.requests.length, fullPages + 1);
  const state = f.db.getPollingStates()[0];
  assert.equal(state.cursor, f.now.toISOString());
  assert.equal(state.lastError, undefined);
  assert.ok(queue(f.db).some(job => job.type === 'POLL_SYNC' && job.payload.freshTicketId === f.fullPageTicketCount + 1));
});

test('after a partial Freshdesk scan the next cycle reads a short window, completes FULL and sweeps the linked pair (JFSHD-171)', async t => {
  const f = freshPaginationFixture('freshdesk', freshdeskPageLimit, 2 * pollingOverlapMs);
  t.after(() => f.db.close());
  const linkedTicketId = f.fullPageTicketCount + 2;
  f.db.saveSyncLink({ id: 'sweep-link', integrationId: f.rule.id, jiraIssueId: '200', jiraIssueKey: 'P-200', freshTicketId: linkedTicketId, lastSyncedAt: f.cursor });
  assert.equal(f.db.getPollingStates()[0].lastScan, undefined, 'no cycle completed yet');

  await f.polling.runOnce(f.now);
  let state = f.db.getPollingStates()[0];
  assert.equal(state.lastScan, 'PARTIAL');
  assert.deepEqual([state.lastReconciledAt, state.lastClosedReconciledAt], [undefined, undefined], 'a partial cycle sweeps nothing');
  assert.equal(skippedLogs(f.db).length, 1);

  // The next cycle is due at once and reads a window that fits on one short page.
  f.clients.freshClient.getUpdatedTickets = async (since: string, page: number) => listingSince(0, pollingOverlapMs)(since, page);
  await f.polling.runOnce();
  state = f.db.getPollingStates()[0];
  assert.equal(state.lastScan, 'FULL');
  assert.equal(state.lastError, undefined);
  assert.ok(state.lastReconciledAt && state.lastClosedReconciledAt, 'both sweep groups ran');
  assert.ok(Date.parse(state.nextRunAt) > Date.now(), 'a full cycle waits for the polling interval');
  assert.equal(queue(f.db).find(job => job.payload.freshTicketId === linkedTicketId)?.priority, QUEUE_PRIORITY.SWEEP);
  assert.equal(skippedLogs(f.db).length, 1, 'finishing the catch-up logs nothing more');
  assert.equal(healthRow(f.db).coverage, 'CURRENT');
});

test('a partial scan is logged once per catch-up, not while it stays partial or after a failed cycle in between (JFSHD-171)', async t => {
  const f = freshPaginationFixture('freshdesk', freshdeskPageLimit, 2 * pollingOverlapMs);
  t.after(() => f.db.close());
  let mode: 'partial' | 'short' | 'failing' = 'partial';
  const partial = listingSince(freshdeskPageLimit, 2 * pollingOverlapMs);
  const short = listingSince(0, pollingOverlapMs);
  f.clients.freshClient.getUpdatedTickets = async (since: string, page: number) => {
    if (mode === 'failing') throw { response: { status: 503 } };
    return (mode === 'partial' ? partial : short)(since, page);
  };
  const cycle = async (next: typeof mode) => { mode = next; due(f.db); await f.polling.runOnce(); return f.db.getPollingStates()[0]; };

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

  assert.equal((await cycle('short')).lastScan, 'FULL');
  assert.equal(skippedLogs(f.db).length, 1);
  assert.equal((await cycle('partial')).lastScan, 'PARTIAL');
  assert.equal(skippedLogs(f.db).length, 2, 'a new catch-up after a full cycle is logged again');
});

/**
 * A Freshdesk or Freshservice listing of 10 pages (300 tickets) over `windowMs` whose every page "takes" 400 ms of a mocked
 * clock against a direction budget of 1 s: the scan runs out of time before its fourth page, after 90 tickets. Returns the
 * fixture and `restore`, which ends the mocked clock (health and the log read the real one).
 */
function budgetFixture(t: any, platform: FreshPlatform, windowMs: number) {
  const f = freshPaginationFixture(platform, 10, windowMs, { polling: { directionBudgetMs: 1000 } });
  let clock = Date.now();
  const listing = f.clients.freshClient.getUpdatedTickets;
  f.clients.freshClient.getUpdatedTickets = async (...args: any[]) => { clock += 400; return (listing as any)(...args); };
  const dateNow = t.mock.method(Date, 'now', () => clock);
  return { ...f, restore: () => dateNow.mock.restore() };
}

test('a Freshdesk scan stopped by the direction time budget after real progress is partial and due at once (JFSHD-171)', async t => {
  const f = budgetFixture(t, 'freshdesk', 4 * pollingOverlapMs);
  t.after(() => f.db.close());

  await f.polling.runOnce(f.now);
  f.restore();

  assert.deepEqual(f.requests.map(request => request.page), [1, 2, 3], 'the budget ran out before the fourth page');
  const state = f.db.getPollingStates()[0];
  assert.equal(state.cursor, f.updatedAt(90), 'the checkpoint is the last ticket read');
  assert.equal(state.lastScan, 'PARTIAL');
  assert.equal(state.lastError, undefined);
  assert.ok(state.lastCompletedAt);
  assert.equal(state.nextRunAt, state.lastCompletedAt, 'due at once');
  assert.equal(state.lastReconciledAt, undefined);
  assert.deepEqual(queue(f.db).map(job => job.payload.freshTicketId), Array.from({ length: 90 }, (_, i) => i + 1), 'every ticket read was queued');
  const [entry] = skippedLogs(f.db);
  assert.equal(skippedLogs(f.db).length, 1);
  assert.match(entry.message, /^FRESH_TO_JIRA discovery stopped at the Freshdesk time budget; checkpoint advanced to /);
  assert.ok(entry.message.includes(state.cursor));
  assert.equal(healthRow(f.db).coverage, 'CATCHING_UP');
});

test('a Freshservice scan that runs out of the direction time budget still fails and keeps its checkpoint and scan result (JFSHD-171)', async t => {
  const f = budgetFixture(t, 'freshservice', 4 * pollingOverlapMs);
  t.after(() => f.db.close());
  f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, false, false, 'PARTIAL');

  await f.polling.runOnce(f.now);
  f.restore();

  assert.equal(f.requests.length, 3);
  const state = f.db.getPollingStates()[0];
  assert.match(state.lastError ?? '', /Polling direction time budget exceeded; checkpoint retained/);
  assert.deepEqual([state.cursor, state.lastScan, state.lastCompletedAt], [f.cursor, 'PARTIAL', f.cursor]);
  assert.deepEqual(skippedLogs(f.db), []);
});

test('a Freshdesk scan that runs out of the direction time budget inside the overlap fails and keeps its checkpoint (JFSHD-171)', async t => {
  // 90 tickets over a window of one overlap: the last one read is not past the old checkpoint.
  const f = budgetFixture(t, 'freshdesk', pollingOverlapMs);
  t.after(() => f.db.close());
  f.db.completePollingCycle(f.rule.id, freshDirection, f.cursor, f.cursor, f.cursor, false, false, 'FULL');

  await f.polling.runOnce(f.now);
  f.restore();

  assert.equal(f.requests.length, 3);
  const state = f.db.getPollingStates()[0];
  assert.match(state.lastError ?? '', /Polling direction time budget exceeded; checkpoint retained/);
  assert.deepEqual([state.cursor, state.lastScan], [f.cursor, 'FULL']);
  assert.deepEqual(skippedLogs(f.db), []);
  assert.equal(healthRow(f.db, f.now.getTime()).coverage, 'FAILED');
});

test('after a restart a partial scan still shows as catching up and the next cycle continues from the saved checkpoint (JFSHD-171)', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'polling-partial-restart-'));
  const dbPath = path.join(directory, 'sync.db');
  const f = freshPaginationFixture('freshdesk', freshdeskPageLimit, 2 * pollingOverlapMs, { dbPath });
  let db: AppDatabase | undefined = f.db;
  try {
    await f.polling.runOnce(f.now);
    const saved = f.db.getPollingStates()[0];
    assert.equal(saved.lastScan, 'PARTIAL');
    f.db.close();
    db = new AppDatabase(dbPath);

    const [row] = buildHealthReport(db, new BackupService(db), undefined).polling;
    assert.deepEqual([row.coverage, row.cursor, row.lastScan, row.lastCompletedAt], ['CATCHING_UP', saved.cursor, 'PARTIAL', saved.lastCompletedAt]);

    const requests: string[] = [];
    const listing = listingSince(0, pollingOverlapMs);
    const clients = { ...f.clients, ...f.connections, freshClient: { getUpdatedTickets: async (since: string, page: number) => { requests.push(since); return listing(since, page); } } };
    await new PollingService(db, { getClients: () => clients } as any).runOnce();
    assert.equal(requests[0], new Date(Date.parse(saved.cursor) - pollingOverlapMs).toISOString(), 'the first request starts at the saved checkpoint less the overlap');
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
    if (page === 1) return Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
    if (fail) throw { response: { status: 503 } };
    return [{ id: 31 }];
  };
  try {
    await f.polling.runOnce();
    let state = f.db.getPollingStates()[0];
    assert.equal(state.cursor, before);
    assert.equal(state.lastCompletedAt, undefined);
    assert.match(state.lastError!, /503/);
    assert.equal(queue(f.db).length, 30);
    fail = false; due(f.db); await f.polling.runOnce();
    state = f.db.getPollingStates()[0];
    assert.ok(Date.parse(state.cursor) > Date.parse(before));
    assert.equal(state.lastError, undefined);
    assert.deepEqual(queue(f.db).map(row => row.payload.freshTicketId), Array.from({ length: 31 }, (_, i) => i + 1));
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
