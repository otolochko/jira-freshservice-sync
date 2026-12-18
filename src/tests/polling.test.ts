import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { PollingService } from '../services/polling/pollingService.js';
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

function freshPaginationFixture(platform: FreshPlatform, fullPages: number, fullPageWindowMs: number) {
  const f = fixture();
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
  const polling = new PollingService(f.db, { getClients: () => ({ ...f.clients, ...connections }) } as any);
  return { db: f.db, rule, polling, now, cursor, since, requests, fullPageTicketCount, updatedAt };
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

  await f.polling.runOnce(f.now);

  assert.equal(f.requests.length, freshdeskPageLimit);
  assert.equal(f.requests.at(-1)?.page, freshdeskPageLimit);
  const state = f.db.getPollingStates()[0];
  assert.equal(state.cursor, f.cursor);
  assert.match(state.lastError ?? '', /Freshworks polling page limit reached; checkpoint retained/);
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
