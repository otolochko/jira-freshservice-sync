import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// Audit logs (JFSHD-119): server-side filters and paging, export, recent activity, record links and quick actions,
// and the URL state (tab and filters in location.hash). The network, location, history and timers are stubbed.

type Handler = (url: string, init?: { method?: string; body?: string }) => { runs?: unknown[]; nextCursor?: number | null; ok?: boolean; [key: string]: unknown } | Promise<any>;

function dashboard(options: { hash?: string; savedTab?: string; handler?: Handler; keep?: string[] } = {}) {
  const requests: string[] = [];
  const pushes: string[] = [];
  const replaces: string[] = [];
  const listeners: Record<string, () => void> = {};
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const timers = new Map<number, () => void>();
  const intervals: Array<() => void> = [];
  const downloads: Array<{ href: string; download: string; clicked: boolean }> = [];
  const location = { hash: options.hash ?? '' };
  const history = {
    pushState: (_s: unknown, _t: string, url: string) => { pushes.push(url); location.hash = url; },
    replaceState: (_s: unknown, _t: string, url: string) => { replaces.push(url); location.hash = url; },
  };
  let nextTimer = 1;
  const context = vm.createContext({
    localStorage: { getItem: (key: string) => (key === 'syncHub.activeTab' ? options.savedTab ?? null : null), setItem: () => {} },
    document: {
      hidden: false,
      documentElement: { classList: { contains: () => false } },
      body: { appendChild: () => {} },
      createElement: () => { const a = { href: '', download: '', clicked: false, click() { a.clicked = true; }, remove() {} }; downloads.push(a); return a; },
    },
    window: { addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } },
    location,
    history,
    URL: { createObjectURL: () => 'blob:logs', revokeObjectURL: () => {} },
    console: { ...console, error: () => {} },
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    setTimeout: (fn: () => void) => { timers.set(nextTimer, fn); return nextTimer++; },
    clearTimeout: (id: number) => { timers.delete(id); },
  });
  const app = loadSyncApp(context);
  const bodies: Array<{ url: string; body: unknown }> = [];
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    requests.push(url);
    if (init.body) bodies.push({ url, body: JSON.parse(init.body) });
    const answer: any = await Promise.resolve((options.handler ?? (() => ({})))(url, init));
    const { ok = true, status, ...data } = answer;
    return { ok, status: status ?? (ok ? 200 : 400), json: async () => (data.runs ? data : { runs: [], ...data }), blob: async () => ({ size: 1 }) };
  };
  app.notify = (text: string) => { app.notices.push(text); };
  app.notices = [];
  app.$refs = {};
  app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  // Only the loaders under test make requests.
  for (const name of Object.keys(app)) {
    if (/^fetch[A-Z]/.test(name) && typeof app[name] === 'function' && !['fetchLogs', 'fetchRecentRuns', 'fetchLinks'].includes(name)) app[name] = async () => undefined;
  }
  return { app, context, requests, bodies, pushes, replaces, listeners, watchers, timers, intervals, downloads, location };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

let counter = 0;
const run = (overrides: Record<string, unknown> = {}) => ({
  runId: `run-${++counter}`, status: 'SUCCESS', attempts: 1, endedAt: '2026-11-26T10:00:00Z', triggerSource: 'POLLING', action: 'UPDATE_TICKET',
  direction: 'JIRA_TO_FRESH', integrationId: 'r1', jiraKey: 'FS-1', freshId: 1, message: 'm', entries: [], ...overrides,
});

const urlState = loadWebModule('src/web/urlState.ts');
const none = { status: 'ALL', search: '', integrationId: '', triggerSource: '', direction: '', from: '', to: '' };

// --- URL state: pure functions -------------------------------------------------

test('hash format: #tab, and #logs with only the filters that are set', () => {
  assert.equal(urlState.serializeHash('dashboard', none), '#dashboard');
  assert.equal(urlState.serializeHash('queue', { ...none, status: 'FAILED' }), '#queue', 'filters belong to the Audit logs tab only');
  assert.equal(urlState.serializeHash('logs', none), '#logs');
  const all = { status: 'FAILED', search: 'FS-1 boom', integrationId: 'r-1', triggerSource: 'MANUAL', direction: 'FRESH_TO_JIRA', from: '2026-11-01', to: '2026-11-30' };
  assert.equal(urlState.serializeHash('logs', all), '#logs?q=FS-1+boom&status=FAILED&integration=r-1&source=MANUAL&direction=FRESH_TO_JIRA&from=2026-11-01&to=2026-11-30');
  assert.deepEqual(plain(urlState.parseHash(urlState.serializeHash('logs', all))), { tab: 'logs', filters: all, admin: null });
  const odd = { ...none, search: 'a&b=c #1 ü' };
  assert.deepEqual(plain(urlState.parseHash(urlState.serializeHash('logs', odd)).filters), odd);
});

test('invalid hashes and values are ignored', () => {
  assert.deepEqual(plain(urlState.parseHash('')), { tab: null, filters: none, admin: null });
  assert.equal(urlState.parseHash('#nope?status=FAILED').tab, null);
  assert.equal(urlState.parseHash('#__proto__').tab, null);
  const parsed = urlState.parseHash('#logs?status=BOGUS&source=x&direction=SIDEWAYS&from=2026-02-30&to=11/30/2026&integration=a b<script>&q=ok');
  assert.deepEqual(plain(parsed), { tab: 'logs', filters: { ...none, search: 'ok' }, admin: null });
  assert.equal(urlState.parseHash('#logs?q=' + 'x'.repeat(500)).filters.search.length, 200);
  assert.equal(urlState.parseHash('#logs?from=2026-02-28').filters.from, '2026-02-28');
  assert.deepEqual(plain(urlState.parseHash('#dashboard?status=FAILED')), { tab: 'dashboard', filters: none, admin: null });
  assert.equal(urlState.parseHash('#logs?q=%E0%A4%A').filters.search, '%E0%A4%A', 'a broken escape is kept as text, not thrown');
});

// --- query building, paging, races ---------------------------------------------

test('every filter reaches the query; the status only when it is not ALL; empty values are left out', async () => {
  const { app, requests } = dashboard();
  await app.fetchLogs();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=200');
  app.logFilter = 'FAILED';
  await app.fetchLogs();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=200&status=FAILED');
  app.setLogFilters({ status: 'SKIPPED', search: ' FS-1 & más ', integrationId: 'r1', triggerSource: 'RESYNC_CHECKS', direction: 'FRESH_TO_JIRA', from: '2026-11-01', to: '2026-11-30' });
  await app.fetchLogs();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=200&status=SKIPPED&q=FS-1+%26+m%C3%A1s&integrationId=r1&triggerSource=RESYNC_CHECKS&direction=FRESH_TO_JIRA&from=2026-11-01&to=2026-11-30');
  app.clearLogFilters();
  assert.equal(app.logFiltersActive, false);
  await app.fetchLogs();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=200');
});

test('the search is debounced; selects and dates apply at once', () => {
  const { app, timers } = dashboard();
  app.logSearch = 'F';
  app.scheduleLogSearch();
  app.logSearch = 'FS';
  app.scheduleLogSearch();
  assert.equal(timers.size, 1, 'typing again replaces the pending timer');
  assert.equal(app.logSearchApplied, '');
  assert.equal(app.logQuery, '');
  [...timers.values()][0]();
  assert.equal(app.logSearchApplied, 'FS');
  assert.equal(app.logQuery, 'q=FS');
  app.logTriggerSource = 'MANUAL';
  assert.equal(app.logQuery, 'q=FS&triggerSource=MANUAL', 'no timer for a select');
});

test('a filter change starts a new list, and a late answer for the old filters is dropped', async () => {
  const gates: Record<string, (value: any) => void> = {};
  const { app } = dashboard({ handler: url => new Promise(resolve => { gates[url] = resolve; }) });
  app.logRuns = [run({ runId: 'old' })];
  const first = app.fetchLogs();
  gates['/api/logs/runs?limit=200']({ runs: [run({ runId: 'unfiltered' })], nextCursor: 5 });
  await first;
  assert.deepEqual(plain(app.logRuns.map((r: any) => r.runId)), ['unfiltered']);

  app.logFilter = 'FAILED';
  const slow = app.fetchLogs();
  assert.deepEqual(plain(app.logRuns), [], 'the list restarts at once');
  assert.equal(app.logsCursor, null);
  app.logFilter = 'SKIPPED';
  const fast = app.fetchLogs();
  gates['/api/logs/runs?limit=200&status=SKIPPED']({ runs: [run({ runId: 'skipped' })], nextCursor: null });
  await fast;
  gates['/api/logs/runs?limit=200&status=FAILED']({ runs: [run({ runId: 'late' })], nextCursor: 9 });
  await slow;
  assert.deepEqual(plain(app.logRuns.map((r: any) => r.runId)), ['skipped']);
  assert.equal(app.logsExhausted, true);
  assert.equal(app.logsLoading, false);
});

test('the same query is not fetched twice at once', async () => {
  const { app, requests } = dashboard();
  await Promise.all([app.fetchLogs(), app.fetchLogs()]);
  assert.equal(requests.length, 1);
});

test('loadOlderLogs continues below the cursor with the filters of the list', async () => {
  const { app, requests } = dashboard({
    handler: url => (url.includes('cursor=') ? { runs: [run({ runId: 'b' })], nextCursor: null } : { runs: [run({ runId: 'a' })], nextCursor: 41 }),
  });
  app.logFilter = 'FAILED';
  await app.fetchLogs();
  assert.equal(app.logsCursor, 41);
  assert.equal(app.logsExhausted, false);
  app.logFilter = 'ALL'; // typed but not applied by a fetch: the list's own filters are used
  await app.loadOlderLogs();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=200&cursor=41&status=FAILED');
  assert.ok(!requests.at(-1)!.includes('offset'));
  assert.deepEqual(plain(app.logRuns.map((r: any) => r.runId)), ['a', 'b']);
  assert.equal(app.logsExhausted, true);
  await app.loadOlderLogs();
  assert.equal(requests.length, 2, 'nothing older: no request');
});

test('a short page with a cursor keeps "Load older" available and says the search goes on', async () => {
  const { app } = dashboard({ handler: () => ({ runs: [], nextCursor: 77 }) });
  app.logSearchApplied = 'needle';
  await app.fetchLogs();
  assert.equal(app.logsExhausted, false);
  assert.equal(app.logsOlderLabel, 'Search older logs');
  assert.match(app.logsEmptyText, /Search older logs/);
  assert.match(app.logsSummary, /so far/);
  const done = dashboard({ handler: () => ({ runs: [], nextCursor: null }) });
  done.app.logSearchApplied = 'needle';
  await done.app.fetchLogs();
  assert.equal(done.app.logsExhausted, true);
  assert.equal(done.app.logsEmptyText, 'No matching syncs.');
  const empty = dashboard();
  await empty.app.fetchLogs();
  assert.equal(empty.app.logsEmptyText, 'No synchronization events recorded yet.');
});

test('a periodic refresh keeps older runs; an empty slice of a search does not wipe the list', async () => {
  let page: unknown[] = [run({ runId: 'a' }), run({ runId: 'b' })];
  const { app } = dashboard({ handler: url => (url.includes('cursor=') ? { runs: [run({ runId: 'c' })], nextCursor: 3 } : { runs: page, nextCursor: 8 }) });
  await app.fetchLogs();
  await app.loadOlderLogs();
  assert.equal(app.logRuns.length, 3);
  page = [run({ runId: 'n' }), run({ runId: 'a' })];
  await app.fetchLogs();
  assert.deepEqual(plain(app.logRuns.map((r: any) => r.runId)), ['n', 'a', 'b', 'c']);
  assert.equal(app.logsCursor, 3);
  page = [];
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 4);
});

test('a refresh does not move a continued search with no matches yet back to the top', async () => {
  const { app, requests } = dashboard({ handler: url => (url.includes('cursor=') ? { runs: [], nextCursor: 40 } : { runs: [], nextCursor: 90 }) });
  app.logSearchApplied = 'needle';
  await app.fetchLogs();
  assert.equal(app.logsCursor, 90);
  await app.loadOlderLogs();
  assert.equal(app.logsCursor, 40);
  await app.fetchLogs(); // the 4-second refresh: still nothing in the newest slice
  assert.equal(app.logsCursor, 40);
  await app.loadOlderLogs();
  assert.match(requests.at(-1)!, /cursor=40/);
});

// --- export ----------------------------------------------------------------------

test('export downloads through the API client with the current filters', async () => {
  const { app, requests, downloads } = dashboard();
  app.setLogFilters({ ...none, status: 'FAILED', integrationId: 'r1' });
  await app.exportLogs('csv');
  assert.equal(requests.at(-1), '/api/logs/export?format=csv&status=FAILED&integrationId=r1');
  assert.equal(downloads.length, 1);
  assert.deepEqual(plain({ ...downloads[0] }), { href: 'blob:logs', download: 'sync-audit-logs.csv', clicked: true });
  await app.exportLogs('json');
  assert.equal(requests.at(-1), '/api/logs/export?format=json&status=FAILED&integrationId=r1');
  assert.equal(app.logsExporting, false);
});

test('a failed export says why and downloads nothing', async () => {
  const { app, downloads } = dashboard({ handler: () => ({ ok: false, error: 'Too many runs' }) });
  await app.exportLogs('csv');
  assert.equal(downloads.length, 0);
  assert.deepEqual(app.notices, ['Too many runs']);
  assert.equal(app.logsExporting, false);
});

// --- recent activity -------------------------------------------------------------

test('recent activity has its own unfiltered list, refreshed by the poll on the dashboard tab only', async () => {
  const { app, requests, intervals } = dashboard({
    handler: url => (url === '/api/logs/runs?limit=5' ? { runs: [run({ runId: 'recent' })] } : { runs: [run({ runId: 'filtered' })] }),
  });
  app.logFilter = 'FAILED';
  await app.fetchRecentRuns();
  assert.equal(requests.at(-1), '/api/logs/runs?limit=5');
  assert.deepEqual(plain(app.recentRuns.map((r: any) => r.runId)), ['recent']);
  assert.deepEqual(plain(app.logRuns), []);

  await app.init();
  requests.length = 0;
  app.tab = 'dashboard';
  intervals[0]();
  await flush();
  assert.ok(requests.includes('/api/logs/runs?limit=5'));
  assert.ok(!requests.some(url => url.includes('limit=200')), 'the filtered list is not loaded on the dashboard');
  requests.length = 0;
  app.tab = 'logs';
  intervals[0]();
  await flush();
  assert.ok(requests.some(url => url.startsWith('/api/logs/runs?limit=200')));
  assert.ok(!requests.includes('/api/logs/runs?limit=5'));
  assert.match(dashboardHtml, /x-for="run in recentRuns"/);
  assert.doesNotMatch(dashboardHtml, /logRuns\.slice/);
});

// --- URL state in the app --------------------------------------------------------

test('init lets a valid hash win over the saved tab and applies the filters; an invalid hash does not', async () => {
  const d = dashboard({ hash: '#logs?status=FAILED&q=boom&from=2026-11-01', savedTab: 'queue' });
  await d.app.init();
  assert.equal(d.app.tab, 'logs');
  assert.equal(d.app.logFilter, 'FAILED');
  assert.equal(d.app.logSearch, 'boom');
  assert.equal(d.app.logSearchApplied, 'boom', 'no debounce for the URL');
  assert.equal(d.app.logFrom, '2026-11-01');
  assert.ok(d.requests.includes('/api/logs/runs?limit=200&status=FAILED&q=boom&from=2026-11-01'));
  assert.deepEqual(d.pushes, []);
  const bad = dashboard({ hash: '#nonsense', savedTab: 'queue' });
  await bad.app.init();
  assert.equal(bad.app.tab, 'queue');
  assert.equal(bad.replaces.at(-1), '#queue', 'the URL is rewritten to the state that applies');
  const filtersOnOtherTab = dashboard({ hash: '#queue?status=FAILED' });
  await filtersOnOtherTab.app.init();
  assert.equal(filtersOnOtherTab.app.logFilter, 'ALL');
});

test('a tab change pushes a history entry, a filter change replaces the current one', async () => {
  const d = dashboard({ hash: '#dashboard' });
  await d.app.init();
  d.pushes.length = 0;
  d.replaces.length = 0;
  d.app.tab = 'logs';
  d.watchers.tab('logs', 'dashboard');
  assert.deepEqual(d.pushes, ['#logs']);
  d.app.logFilter = 'FAILED';
  d.watchers.logQuery(d.app.logQuery, '');
  d.app.logSearchApplied = 'boom';
  d.watchers.logQuery(d.app.logQuery, '');
  assert.deepEqual(d.pushes, ['#logs']);
  assert.deepEqual(d.replaces, ['#logs?status=FAILED', '#logs?q=boom&status=FAILED']);
  // The same state written again changes nothing.
  d.watchers.logQuery(d.app.logQuery, '');
  d.watchers.tab('logs', 'logs');
  assert.equal(d.pushes.length, 1);
  assert.equal(d.replaces.length, 2);
  // A filter set while another tab is shown waits for the tab change (View failures).
  d.app.tab = 'dashboard';
  d.watchers.tab('dashboard', 'logs');
  assert.equal(d.pushes.at(-1), '#dashboard');
  d.app.clearLogFilters();
  d.app.logFilter = 'FAILED';
  d.app.tab = 'logs';
  d.watchers.logQuery(d.app.logQuery, '');
  assert.equal(d.replaces.length, 2, 'no replace while the hash still names the old tab');
  d.watchers.tab('logs', 'dashboard');
  assert.equal(d.pushes.at(-1), '#logs?status=FAILED');
});

test('popstate applies the hash to the state without writing a history entry or fetching twice', async () => {
  const d = dashboard({ hash: '#dashboard' });
  await d.app.init();
  d.pushes.length = 0;
  d.replaces.length = 0;
  d.requests.length = 0;
  d.location.hash = '#logs?status=FAILED&direction=FRESH_TO_JIRA';
  d.listeners.popstate();
  assert.equal(d.app.tab, 'logs');
  assert.equal(d.app.logFilter, 'FAILED');
  assert.equal(d.app.logDirection, 'FRESH_TO_JIRA');
  // What Alpine runs afterwards for the changed properties.
  d.watchers.tab('logs', 'dashboard');
  d.watchers.logQuery(d.app.logQuery, '');
  await flush();
  assert.deepEqual(d.pushes, []);
  assert.deepEqual(d.replaces, []);
  assert.equal(d.requests.filter(url => url.startsWith('/api/logs/runs?limit=200')).length, 1, 'tab and filter watchers share one request');
  // Back to a hash without filters clears them; an unknown hash changes nothing.
  d.location.hash = '#logs';
  d.listeners.popstate();
  assert.equal(d.app.logFilter, 'ALL');
  d.location.hash = '#unknown';
  d.listeners.popstate();
  assert.equal(d.app.tab, 'logs');
});

test('init registers the filter watchers and the popstate listener once', async () => {
  const names: string[] = [];
  const d = dashboard();
  d.app.$watch = (name: string) => { names.push(name); };
  await d.app.init();
  assert.equal(names.filter(name => name === 'logQuery').length, 1);
  assert.equal(names.filter(name => name === 'logSearch').length, 1);
  assert.equal(typeof d.listeners.popstate, 'function');
});

// --- record links and quick actions ----------------------------------------------

test('openLinksForRecord survives the tab watcher that resets the Synced issues page', async () => {
  const d = dashboard({ hash: '#logs', handler: () => ({ links: [], total: 0 }) });
  await d.app.init();
  d.app.openLinksForRecord('r1', 'FS-7');
  assert.equal(d.app.tab, 'links');
  d.watchers.tab('links', 'logs'); // what Alpine runs for the changed tab
  await flush();
  assert.equal(d.app.linksQuery, 'FS-7');
  assert.equal(d.app.linksIntegrationId, 'r1');
  assert.equal(d.app.linksOpenQuery, '');
  assert.equal(d.requests.at(-1), '/api/links?limit=50&offset=0&q=FS-7&integrationId=r1');
  // Entering the page again later starts fresh.
  d.app.leaveLinksPage();
  d.app.openLinksPage();
  assert.equal(d.app.linksQuery, '');
  // Already on the page: narrows in place.
  d.app.tab = 'links';
  d.app.openLinksForRecord('r2', '#105');
  await flush();
  assert.equal(d.requests.at(-1), '/api/links?limit=50&offset=0&q=%23105&integrationId=r2');
});

test('showLogRecordInLinks searches the Jira key, else the ticket id, and needs a rule', () => {
  const d = dashboard();
  const calls: unknown[][] = [];
  d.app.openLinksForRecord = (...args: unknown[]) => { calls.push(args); };
  d.app.showLogRecordInLinks('r1', 'FS-1', 5);
  d.app.showLogRecordInLinks('r1', undefined, 5);
  d.app.showLogRecordInLinks('', 'FS-1', 5);
  d.app.showLogRecordInLinks('r1');
  assert.deepEqual(calls, [['r1', 'FS-1'], ['r1', '#5']]);
});

test('the preview quick action opens the rule for the record and runs it; unknown rules offer nothing', async () => {
  const d = dashboard({ handler: () => ({ result: true }) });
  d.app.integrations = [{ id: 'r1', direction: 'BIDIRECTIONAL' }, { id: 'r2', direction: 'FRESH_TO_JIRA' }];
  assert.equal(d.app.canPreviewLogRecord('r1', 'FS-1', 5), true);
  assert.equal(d.app.canPreviewLogRecord('gone', 'FS-1', 5), false);
  assert.equal(d.app.canPreviewLogRecord('r1'), false);
  d.app.openPreviewForRecord('r1', 'FS-1', 5);
  await flush();
  assert.equal(d.app.previewModalOpen, true);
  assert.equal(d.app.previewIntegration.id, 'r1');
  assert.deepEqual(plain(d.bodies), [{ url: '/api/integrations/r1/preview', body: { jiraKey: 'FS-1' } }]);
  d.app.openPreviewForRecord('r2', 'FS-1', 5);
  await flush();
  assert.deepEqual(plain(d.bodies.at(-1)), { url: '/api/integrations/r2/preview', body: { freshTicketId: '5' } });
  d.app.openPreviewForRecord('r1', undefined, 9);
  await flush();
  assert.deepEqual(plain(d.bodies.at(-1)!.body), { freshTicketId: '9' });
  const count = d.bodies.length;
  d.app.previewModalOpen = false;
  d.app.openPreviewForRecord('gone', 'FS-1', 5);
  await flush();
  assert.equal(d.bodies.length, count);
  assert.equal(d.app.previewModalOpen, false);
});

test('a pair takes its rule and record URLs from a run that has them', () => {
  const { app } = dashboard();
  app.logRuns = [
    run({ jiraKey: 'FS-1', freshId: 1 }),
    run({ jiraKey: 'FS-1', freshId: 1, jiraUrl: 'https://j.example/browse/FS-1', freshUrl: 'https://f.example/a/tickets/1' }),
  ];
  const [pair] = plain(app.groupedRuns);
  assert.equal(pair.integrationId, 'r1');
  assert.equal(pair.jiraUrl, 'https://j.example/browse/FS-1');
  assert.equal(pair.freshUrl, 'https://f.example/a/tickets/1');
});

test('a sub-task run ahead of the parent run does not give the parent key the sub-task URL', () => {
  const { app } = dashboard();
  app.logRuns = [
    run({ action: 'SYNC_SUBTASK', jiraKey: 'FS-2', freshId: 1, jiraUrl: 'https://j.example/browse/FS-2', freshUrl: 'https://f.example/a/tickets/1' }),
    run({ jiraKey: 'FS-1', freshId: 1, jiraUrl: 'https://j.example/browse/FS-1', freshUrl: 'https://f.example/a/tickets/1' }),
  ];
  const pairs = plain(app.groupedRuns);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].jiraKey, 'FS-1');
  assert.equal(pairs[0].jiraUrl, 'https://j.example/browse/FS-1');
  assert.equal(pairs[0].freshUrl, 'https://f.example/a/tickets/1');
  // Only the sub-task run loaded: the pair has no Jira key, so no Jira link either.
  app.logRuns = [run({ action: 'SYNC_SUBTASK', jiraKey: 'FS-2', freshId: 1, jiraUrl: 'https://j.example/browse/FS-2' })];
  const [only] = plain(app.groupedRuns);
  assert.equal(only.jiraKey, '');
  assert.equal(only.jiraUrl, null);
});

test('a refused or failed load says why, and "Load older" stays hidden without a cursor', async () => {
  let answer: any = { ok: false, error: 'Invalid log query' };
  const { app, requests } = dashboard({ handler: () => answer });
  app.logFilter = 'FAILED';
  await app.fetchLogs();
  assert.match(app.logsError, /could not be loaded: Invalid log query/);
  assert.equal(app.logsEmptyText, app.logsError);
  assert.equal(app.logsSummary, app.logsError);
  assert.equal(app.logsCursor, null, 'no cursor: the Load older button (x-show="logsCursor !== null && !logsError") is hidden');
  answer = { runs: [run({ runId: 'a' })], nextCursor: 5 };
  await app.fetchLogs();
  assert.equal(app.logsError, '', 'a later successful load clears the error');
  assert.equal(app.logsCursor, 5);
  // A failed refresh keeps the loaded list and says so; a network error too.
  answer = { ok: false };
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 1);
  assert.match(app.logsError, /HTTP 400/);
  answer = Promise.reject(new Error('offline'));
  await app.fetchLogs();
  assert.match(app.logsError, /offline/);
  // A failed "Load older" is reported once and keeps the cursor for another try.
  answer = { runs: [run({ runId: 'a' })], nextCursor: 5 };
  await app.fetchLogs();
  answer = { ok: false, error: 'boom' };
  const before = requests.length;
  await app.loadOlderLogs();
  assert.equal(requests.length, before + 1);
  assert.match(app.notices.at(-1), /Older logs could not be loaded: boom/);
  assert.equal(app.logsCursor, 5);
});

test('a From date after the To date is not sent: the list says so, the poll stays quiet, export refuses', async () => {
  const { app, requests } = dashboard({ handler: () => ({ runs: [run()], nextCursor: null }) });
  await app.fetchLogs();
  assert.equal(app.logRuns.length, 1);
  const sent = requests.length;
  app.logFrom = '2026-11-30';
  app.logTo = '2026-11-01';
  assert.equal(app.logsRangeInvalid, true);
  await app.fetchLogs();
  await app.fetchLogs(); // the 4-second refresh
  assert.equal(requests.length, sent, 'no request for an invalid range');
  assert.equal(app.logRuns.length, 0, 'the old list is not shown as if it matched');
  assert.match(app.logsEmptyText, /From date is after the To date/);
  assert.equal(app.logsCursor, null);
  await app.exportLogs('csv');
  assert.equal(requests.length, sent, 'no export request either');
  assert.match(app.notices.at(-1), /From date is after the To date/);
  app.logTo = '2026-11-30'; // the same day is a valid range
  await app.fetchLogs();
  assert.equal(requests.length, sent + 1);
  assert.equal(app.logsError, '');
});

test('sweep follow-ups: sub-task record key, 401 silence, unknown rule, recent activity failure', async () => {
  let status = 200;
  const { app, requests } = dashboard({ handler: () => (status === 200 ? { runs: [run()], nextCursor: 9 } : { ok: false, status, error: 'Management API authentication required' }) });
  // A sub-task run's quick actions name its pair (the parent's ticket), not the sub-task.
  assert.equal(app.logRecordKey(run({ action: 'SYNC_SUBTASK', jiraKey: 'FS-2', freshId: 1 })), '');
  assert.equal(app.logRecordKey(run({ action: 'SYNC_SUBTASK', jiraKey: 'FS-2', freshId: undefined })), 'FS-2');
  assert.equal(app.logRecordKey(run({ jiraKey: 'FS-1' })), 'FS-1');
  // A 401 means the client is on its way to the login page: no error text, no notice.
  status = 401;
  app.notices = [];
  await app.fetchLogs();
  assert.equal(app.logsError, '');
  status = 200;
  await app.fetchLogs();
  status = 401;
  await app.loadOlderLogs();
  assert.deepEqual(plain(app.notices), []);
  // A rule that is not loaded is flagged, so the select names it instead of showing "All integrations".
  app.integrations = [{ id: 'r1', name: 'Rule 1' }];
  app.logIntegrationId = 'r1';
  assert.equal(app.logIntegrationMissing, false);
  app.logIntegrationId = 'gone';
  assert.equal(app.logIntegrationMissing, true);
  app.logIntegrationId = '';
  assert.equal(app.logIntegrationMissing, false);
  // Recent activity: a failed load is flagged, a later success clears it; a 401 changes nothing.
  status = 500;
  await app.fetchRecentRuns();
  assert.equal(app.recentRunsFailed, true);
  status = 200;
  await app.fetchRecentRuns();
  assert.equal(app.recentRunsFailed, false);
  assert.equal(app.recentRuns.length, 1);
  status = 401;
  await app.fetchRecentRuns();
  assert.equal(app.recentRunsFailed, false);
  assert.ok(requests.length > 0);
});

test('markup: record keys link out safely, quick actions are not pushes, export and clear controls exist', () => {
  const logs = dashboardHtml.slice(dashboardHtml.indexOf('TAB 6: AUDIT LOGS'));
  assert.ok(logs.includes(':max="logTo || null"') && logs.includes(':min="logFrom || null"'), 'the date inputs constrain each other');
  assert.ok(logs.includes('x-show="logsCursor !== null && !logsError"'), 'Load older needs a cursor');
  assert.ok(logs.includes('logRecordKey(run)'), 'timeline quick actions use the pair record');
  assert.equal((logs.match(/\(!logsLoading \|\| !!logsError\)/g) || []).length, 2, 'error rows stay up during a retry');
  assert.ok(logs.includes('<template x-if="logIntegrationMissing">'));
  assert.ok(dashboardHtml.includes('x-show="recentRunsFailed"'));
  for (const field of ['pair.jiraUrl', 'pair.freshUrl', 'run.jiraUrl', 'run.freshUrl']) {
    assert.ok(logs.includes(`:href="${field}" target="_blank" rel="noopener noreferrer"`), field);
  }
  assert.match(dashboardHtml, /:href="job\.jiraUrl" target="_blank" rel="noopener noreferrer"/);
  assert.match(dashboardHtml, /:href="job\.freshUrl" target="_blank" rel="noopener noreferrer"/);
  assert.match(logs, /exportLogs\('csv'\)/);
  assert.match(logs, /exportLogs\('json'\)/);
  assert.match(logs, /x-show="logFiltersActive"[^>]*@click="clearLogFilters\(\)"/);
  assert.match(logs, /:disabled="!!logsExporting"/);
  assert.match(logs, /UTC/);
  assert.doesNotMatch(logs.slice(0, logs.indexOf('</main>')), /pushLink|x-html/);
});
