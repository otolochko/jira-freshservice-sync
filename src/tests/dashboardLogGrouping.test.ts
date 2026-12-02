import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard(pages: Record<string, any[]> = {}, cursors: Record<string, number> = {}) {
  const requests: string[] = [];
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string) => {
    requests.push(url);
    return { ok: true, json: async () => ({ runs: pages[url] ?? [], nextCursor: cursors[url] ?? null }) };
  };

  return { app, requests, pages };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

let sequence = 0;
function run(overrides: Record<string, unknown> = {}) {
  const id = `run-${++sequence}`;
  const base = {
    runId: id, status: 'SUCCESS', attempts: 1, endedAt: `2026-11-26T10:00:${String(60 - (sequence % 60)).padStart(2, '0')}Z`,
    triggerSource: 'POLLING', action: 'UPDATE_TICKET', direction: 'JIRA_TO_FRESH', integrationId: 'rule',
    jiraKey: 'FS-1', freshId: 1, message: `Message ${id}`, ...overrides
  };
  return { ...base, entries: [{ id: `${id}-entry`, status: base.status, action: base.action, attempt: 1, message: base.message }] };
}

test('the by-ticket view is the default and the choice is stored', () => {
  const { app } = dashboard();
  assert.equal(app.logView, 'tickets');
  app.setLogView('timeline');
  assert.equal(app.logView, 'timeline');
});

test('runs are grouped by ticket pair in order of the most recent activity', () => {
  const { app } = dashboard();
  app.logRuns = [
    run({ jiraKey: 'FS-2', freshId: 2, status: 'FAILED', error: 'HTTP 400', message: 'Latest FS-2' }),
    run({ jiraKey: 'FS-1', freshId: 1 }),
    run({ jiraKey: 'FS-2', freshId: 2 }),
    run({ jiraKey: 'FS-1', freshId: 1, status: 'FAILED' }),
  ];
  const pairs = plain(app.groupedRuns);
  assert.deepEqual(pairs.map((pair: any) => [pair.jiraKey, pair.freshId, pair.total, pair.failed, pair.status]),
    [['FS-2', 2, 2, 1, 'FAILED'], ['FS-1', 1, 2, 1, 'SUCCESS']]);
  assert.equal(pairs[0].message, 'Latest FS-2');
  assert.equal(pairs[0].error, 'HTTP 400');
});

test('runs that know only one key, and sub-task runs, join the pair of their ticket', () => {
  const { app } = dashboard();
  app.logRuns = [
    run({ jiraKey: 'FS-9', freshId: 1, action: 'SYNC_SUBTASK', message: 'Sub-task FS-9' }),
    run({ jiraKey: 'FS-1', freshId: undefined, message: 'Jira key only' }),
    run({ jiraKey: undefined, freshId: 1, message: 'Ticket only' }),
    run({ jiraKey: 'FS-1', freshId: 1 }),
    run({ jiraKey: undefined, freshId: undefined, action: 'RECONCILE', message: 'Discovery failed' }),
    run({ jiraKey: 'FS-1', freshId: 1, integrationId: 'other-rule' }),
  ];
  const pairs = plain(app.groupedRuns);
  assert.deepEqual(pairs.map((pair: any) => [pair.jiraKey, pair.freshId, pair.total]),
    [['FS-1', 1, 4], ['', null, 1], ['FS-1', 1, 1]]);
});

test('runs repeating the previous outcome of their direction collapse, also when the directions alternate', () => {
  const { app } = dashboard();
  const failure = { status: 'FAILED', action: 'UPDATE_ISSUE', direction: 'FRESH_TO_JIRA', message: 'Error syncing', error: 'HTTP 400 priority' };
  const unchanged = { status: 'SKIPPED', action: 'UPDATE_TICKET', direction: 'JIRA_TO_FRESH', message: 'No field changes' };
  app.logRuns = [
    run({ ...unchanged, endedAt: '2026-11-26T13:52:00Z' }),
    run({ ...failure, endedAt: '2026-11-26T13:51:00Z' }),
    run({ ...unchanged, endedAt: '2026-11-26T13:36:00Z' }),
    run({ ...failure, endedAt: '2026-11-26T13:35:00Z' }),
    run({ ...unchanged, endedAt: '2026-11-26T13:20:00Z' }),
    run({ ...failure, endedAt: '2026-11-26T13:19:00Z' }),
    run({ ...failure, triggerSource: 'MANUAL' }),
    run({ ...failure }),
    run({ direction: 'FRESH_TO_JIRA', action: 'UPDATE_ISSUE', message: 'Updated (priority)' }),
    run({ ...failure }),
    run({ ...unchanged }),
  ];
  const [pair] = app.groupedRuns;
  assert.deepEqual(plain(pair.items.map((item: any) => [item.run.message, item.run.triggerSource, item.runs.length])), [
    ['No field changes', 'POLLING', 4],
    ['Error syncing', 'POLLING', 3],
    ['Error syncing', 'MANUAL', 1],
    ['Error syncing', 'POLLING', 1],
    ['Updated (priority)', 'POLLING', 1],
    ['Error syncing', 'POLLING', 1],
  ]);
  assert.equal(pair.total, 11);
  assert.equal(pair.failed, 6);
  assert.equal(app.itemMeta(pair.items[1]), '×3 · since ' + app.formatDate('2026-11-26T13:19:00Z'));
  assert.equal(app.itemMeta(pair.items[2]), '1 entry');
  assert.deepEqual(plain(app.itemEntries(pair.items[1]).map((entry: any) => entry.id)),
    [pair.items[1].runs[2], pair.items[1].runs[1], pair.items[1].runs[0]].map((item: any) => `${item.runId}-entry`));
});

test('grouping covers the loaded runs: the server applies the filters', () => {
  const { app } = dashboard();
  app.logRuns = [
    run({ jiraKey: 'FS-1', freshId: 1 }),
    run({ jiraKey: 'FS-2', freshId: 2, status: 'FAILED' }),
    run({ jiraKey: 'FS-2', freshId: 2 }),
  ];
  app.logFilter = 'FAILED';
  app.logSearch = 'fs-1';
  assert.deepEqual(plain(app.groupedRuns.map((pair: any) => [pair.jiraKey, pair.total])), [['FS-1', 1], ['FS-2', 2]]);
});

test('refreshing keeps older pages without duplicates, and restarts when the newest page no longer connects', async () => {
  const first = Array.from({ length: 200 }, () => run());
  const older = [first[199], run(), run()];
  const { app, requests, pages } = dashboard({
    '/api/logs/runs?limit=200': first,
    '/api/logs/runs?limit=200&cursor=500': older,
  }, { '/api/logs/runs?limit=200': 500 });
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 200);
  assert.equal(app.logsExhausted, false);

  await app.loadOlderLogs();
  assert.equal(requests[1], '/api/logs/runs?limit=200&cursor=500');
  assert.equal(app.logRuns.length, 202, 'a run already loaded is not added twice');
  assert.equal(app.logsExhausted, true);

  const retried = { ...older[1], attempts: 2 };
  pages['/api/logs/runs?limit=200'] = [run(), retried, ...first.slice(0, 198)];
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 203);
  assert.equal(app.logRuns[1].attempts, 2, 'the newest page replaces its own runs');
  assert.equal(new Set(app.logRuns.map((item: any) => item.runId)).size, 203);
  assert.equal(app.logsExhausted, true);

  pages['/api/logs/runs?limit=200'] = Array.from({ length: 200 }, () => run());
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 200, 'no overlap: older runs are dropped instead of leaving a gap');
  assert.equal(app.logsExhausted, false);
});
