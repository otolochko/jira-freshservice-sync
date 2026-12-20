import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The Debug traces view of the Activity logs tab and the trace retention form of Settings (src/web/parts/traces.ts,
// settings.ts): GET /api/traces with cursor paging, an error state instead of an empty list, the line viewer, downloads,
// the "Debug trace (n)" buttons of run rows, and the URL state (`#logs?view=traces&...`). The network, location, history
// and timers are stubbed.

type Answer = { ok?: boolean; status?: number; body?: unknown; [key: string]: unknown };
type Handler = (url: string, init?: { method?: string; body?: string }) => Answer | Promise<Answer>;

const LOADERS = ['fetchLogs', 'fetchTraces', 'fetchAdminAudit', 'fetchTraceRetentionSettings'];

function dashboard(options: { hash?: string; savedTab?: string; savedView?: string; handler?: Handler; keep?: string[] } = {}) {
  const requests: string[] = [];
  const bodies: Array<{ url: string; body: unknown }> = [];
  const pushes: string[] = [];
  const replaces: string[] = [];
  const stored: Record<string, string> = {};
  const listeners: Record<string, () => void> = {};
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const intervals: Array<() => void> = [];
  const downloads: Array<{ href: string; download: string; clicked: boolean }> = [];
  const location = { hash: options.hash ?? '' };
  const history = {
    pushState: (_s: unknown, _t: string, url: string) => { pushes.push(url); location.hash = url; },
    replaceState: (_s: unknown, _t: string, url: string) => { replaces.push(url); location.hash = url; },
  };
  const context = vm.createContext({
    localStorage: {
      getItem: (key: string) => (key === 'syncHub.activeTab' ? options.savedTab ?? null : key === 'syncHub.logView' ? options.savedView ?? null : null),
      setItem: (key: string, value: string) => { stored[key] = value; },
    },
    document: {
      hidden: false,
      documentElement: { classList: { contains: () => false } },
      body: { appendChild: () => {} },
      createElement: () => { const a = { href: '', download: '', clicked: false, click() { a.clicked = true; }, remove() {} }; downloads.push(a); return a; },
    },
    window: { addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } },
    location,
    history,
    URL: { createObjectURL: () => 'blob:traces', revokeObjectURL: () => {} },
    console: { ...console, error: () => {} },
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    requests.push(url);
    if (init.body) bodies.push({ url, body: JSON.parse(init.body) });
    const answer: Answer = await Promise.resolve((options.handler ?? (() => ({})))(url, init));
    // `body` answers with exactly that JSON (a body of its own `status` key would read as the HTTP status).
    const { ok = true, status, body: exact, ...data } = answer;
    const body = exact ?? (url.startsWith('/api/traces?') ? { traces: [], nextCursor: null, ...data }
      : url.startsWith('/api/logs/runs') ? { runs: [], nextCursor: null, ...data } : data);
    return { ok, status: status ?? (ok ? 200 : 400), json: async () => body, blob: async () => ({ size: 1 }) };
  };
  app.notices = [] as string[];
  app.notify = (text: string) => { app.notices.push(text); };
  app.$refs = {};
  app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  // Only the loaders under test make requests.
  const keep = [...LOADERS, ...(options.keep ?? [])];
  for (const name of Object.keys(app)) {
    if (/^fetch[A-Z]/.test(name) && typeof app[name] === 'function' && !keep.includes(name)) app[name] = async () => undefined;
  }
  return { app, context, requests, bodies, pushes, replaces, stored, listeners, watchers, intervals, downloads, location };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const traceRequests = (requests: string[]) => requests.filter(url => url.startsWith('/api/traces?'));
const logRequests = (requests: string[]) => requests.filter(url => url.startsWith('/api/logs/runs'));

let counter = 0;
const trace = (overrides: Record<string, unknown> = {}) => ({
  id: `t-${++counter}`, kind: 'RUN', runId: `run-${counter}`, attempt: 1, jobAttempt: 1, integrationId: 'r1', integrationName: 'Service desk',
  direction: 'JIRA_TO_FRESH', triggerSource: 'POLLING', jiraKey: 'FS-1', freshId: 7, ruleVersion: 3, outcome: 'SUCCESS', reason: null,
  failed: false, repeatCount: 1, lastAt: null, startedAt: '2026-12-01T10:00:00.000Z', durationMs: 1420, lineCount: 12, droppedLines: 0,
  rawBytes: 4000, storedBytes: 1500, recordsTruncated: false, ...overrides,
});
const line = (seq: number, overrides: Record<string, unknown> = {}) => ({ seq, t: Date.UTC(2026, 11, 1, 10, 0, 0, 5 + seq), level: 'INFO', msg: `line ${seq}`, ...overrides });

// --- URL state: pure functions -------------------------------------------------

const urlState = loadWebModule('src/web/urlState.ts');
const noLogs = { status: 'ALL', search: '', integrationId: '', triggerSource: '', direction: '', from: '', to: '' };
const noTraces = { kind: '', integrationId: '', direction: '', failed: false, record: '', runId: '', from: '', to: '' };

test('hash format: #logs?view=traces carries only the Debug traces filters that are set, and reads back', () => {
  assert.equal(urlState.serializeHash('logs', noLogs, null, noTraces), '#logs?view=traces');
  assert.equal(urlState.serializeHash('queue', noLogs, null, noTraces), '#queue', 'the view belongs to the Activity logs tab only');
  const all = { kind: 'POLL', integrationId: 'r-1', direction: 'FRESH_TO_JIRA', failed: true, record: 'FS 1', runId: 'run-9', from: '2026-11-01', to: '2026-11-30' };
  const hash = urlState.serializeHash('logs', { ...noLogs, status: 'FAILED' }, null, all);
  assert.equal(hash, '#logs?view=traces&runId=run-9&record=FS+1&integration=r-1&kind=POLL&direction=FRESH_TO_JIRA&failed=1&from=2026-11-01&to=2026-11-30');
  assert.deepEqual(plain(urlState.parseTraceHash(hash)), all);
  assert.deepEqual(plain(urlState.parseTraceHash('#logs?view=traces')), noTraces);
  assert.equal(urlState.parseTraceHash('#logs?view=admin'), null);
  assert.equal(urlState.parseTraceHash('#logs?status=FAILED'), null);
  assert.equal(urlState.parseTraceHash('#queue?view=traces'), null);
  assert.equal(urlState.parseTraceHash(''), null);
  // The sync filters of the same parameter names (direction, from, to, integration) are not read as sync filters.
  assert.deepEqual(plain(urlState.parseHash(hash)), { tab: 'logs', filters: noLogs, admin: null });
  // Invalid values are dropped, text is trimmed and cut to what the server accepts.
  const odd = urlState.parseTraceHash('#logs?view=traces&kind=OTHER&direction=SIDEWAYS&integration=a b<script>&from=2026-02-30&to=11/30/2026&failed=maybe&runId=%20x%20&record=' + 'y'.repeat(500));
  assert.deepEqual(plain({ ...odd, record: odd.record.length }), { ...noTraces, runId: 'x', record: 200 });
  assert.equal(urlState.parseTraceHash('#logs?view=traces&failed=true').failed, true);
});

test('the filter query is what GET /api/traces takes, without unset filters', () => {
  assert.equal(urlState.traceFilterQuery(noTraces), '');
  assert.equal(urlState.traceFilterQuery({ ...noTraces, failed: true, runId: ' run-1 ', kind: 'RUN', from: '2026-11-01' }), 'runId=run-1&kind=RUN&failed=true&from=2026-11-01');
  assert.equal(urlState.traceFilterQuery({ ...noTraces, integrationId: 'r1', direction: 'JIRA_TO_FRESH', record: '#12', to: '2026-11-30' }), 'record=%2312&integrationId=r1&direction=JIRA_TO_FRESH&to=2026-11-30');
});

// --- the view ------------------------------------------------------------------

test('the view switch loads the traces, rewrites the URL and stores nothing; going back loads the runs', async () => {
  const d = dashboard({ hash: '#logs', handler: url => (url.startsWith('/api/traces?') ? { traces: [trace({ id: 'a' })] } : { runs: [] }) });
  await d.app.init();
  d.requests.length = 0;
  d.app.setLogView('traces');
  await flush();
  assert.deepEqual(d.requests, ['/api/traces?limit=100']);
  assert.equal(d.app.logView, 'traces');
  assert.deepEqual(d.replaces.at(-1), '#logs?view=traces');
  assert.equal(d.stored['syncHub.logView'], undefined, 'the view is kept in the URL only');
  assert.equal(d.app.logShowsRuns, false);
  assert.deepEqual(plain(d.app.traces.map((t: any) => t.id)), ['a']);

  d.requests.length = 0;
  d.app.setLogView('timeline');
  await flush();
  assert.equal(logRequests(d.requests).length, 1);
  assert.equal(d.stored['syncHub.logView'], 'timeline');
  assert.equal(d.replaces.at(-1), '#logs');

  // Between the two sync views nothing is loaded again.
  d.requests.length = 0;
  d.app.setLogView('tickets');
  await flush();
  assert.deepEqual(d.requests, []);
});

test('entering the Activity logs tab on the traces view loads the traces, not the runs', async () => {
  const d = dashboard();
  await d.app.init();
  d.app.logView = 'traces';
  d.requests.length = 0;
  d.watchers.tab('logs', 'dashboard');
  await flush();
  assert.equal(traceRequests(d.requests).length, 1);
  assert.equal(logRequests(d.requests).length, 0);
});

test('init applies a traces hash over the saved tab and loads the traces for its filters', async () => {
  const d = dashboard({ hash: '#logs?view=traces&runId=run-5&record=FS-1&failed=1', savedTab: 'queue' });
  await d.app.init();
  assert.equal(d.app.tab, 'logs');
  assert.equal(d.app.logView, 'traces');
  assert.deepEqual(plain(d.app.traceFilters), { ...noTraces, failed: true, record: 'FS-1', runId: 'run-5' });
  assert.deepEqual(plain(d.app.traceForm), plain(d.app.traceFilters));
  assert.deepEqual(traceRequests(d.requests), ['/api/traces?limit=100&runId=run-5&record=FS-1&failed=true']);
  assert.equal(logRequests(d.requests).length, 0);
  assert.deepEqual(d.pushes, [], 'applying a URL adds no history entry');
});

test('Back and Forward load the view the hash names, in both directions', async () => {
  const d = dashboard({ hash: '#logs?view=traces&runId=run-1' });
  await d.app.init();
  d.requests.length = 0;
  d.location.hash = '#logs?status=FAILED';
  d.listeners.popstate();
  await flush();
  assert.equal(d.app.logView, 'tickets');
  assert.equal(logRequests(d.requests).length, 1);
  assert.equal(traceRequests(d.requests).length, 0);
  d.requests.length = 0;
  d.location.hash = '#logs?view=traces&runId=run-2';
  d.listeners.popstate();
  await flush();
  assert.equal(d.app.logView, 'traces');
  assert.deepEqual(traceRequests(d.requests), ['/api/traces?limit=100&runId=run-2']);
  assert.equal(logRequests(d.requests).length, 0);
});

test('the 4-second poll and the filter watchers leave the traces alone; the explicit refresh reloads them', async () => {
  const d = dashboard();
  await d.app.init();
  d.app.tab = 'logs';
  d.app.logView = 'traces';
  d.requests.length = 0;
  d.intervals[0]();
  d.app.refreshPage(true);
  d.watchers.logQuery('', '');
  await flush();
  assert.deepEqual(d.requests.filter(url => url.startsWith('/api/traces') || url.startsWith('/api/logs/runs')), []);
  d.app.refreshCurrentPage();
  await flush();
  assert.equal(traceRequests(d.requests).length, 1);
  assert.equal(logRequests(d.requests).length, 0);
});

test('applying the filters sets the URL, loads for them, and the runId can be cleared', async () => {
  const d = dashboard({ hash: '#logs?view=traces&runId=run-1' });
  await d.app.init();
  d.requests.length = 0;
  d.app.traceForm.integrationId = 'r1';
  d.app.traceForm.kind = 'RUN';
  d.app.traceForm.record = '  FS-2 ';
  d.app.traceForm.failed = true;
  d.app.applyTraceFilters();
  await flush();
  assert.equal(d.replaces.at(-1), '#logs?view=traces&runId=run-1&record=FS-2&integration=r1&kind=RUN&failed=1');
  assert.deepEqual(d.requests, ['/api/traces?limit=100&runId=run-1&record=FS-2&integrationId=r1&kind=RUN&failed=true']);
  assert.equal(d.app.traceFiltersActive, true);

  d.requests.length = 0;
  d.app.clearTraceRun();
  await flush();
  assert.equal(d.app.traceFilters.runId, '');
  assert.deepEqual(d.requests, ['/api/traces?limit=100&record=FS-2&integrationId=r1&kind=RUN&failed=true']);

  d.requests.length = 0;
  d.app.clearTraceFilters();
  await flush();
  assert.equal(d.app.traceFiltersActive, false);
  assert.deepEqual(d.requests, ['/api/traces?limit=100']);
  assert.equal(d.replaces.at(-1), '#logs?view=traces');
});

test('a From date after the To date is not sent and is said', async () => {
  const d = dashboard({ hash: '#logs?view=traces&from=2026-11-30&to=2026-11-01' });
  await d.app.init();
  assert.deepEqual(traceRequests(d.requests), []);
  assert.match(d.app.tracesError, /From date is after the To date/);
  assert.match(d.app.tracesEmptyText, /From date is after the To date/);
  d.app.traceForm.to = '2026-11-30';
  d.app.applyTraceFilters();
  await flush();
  assert.equal(traceRequests(d.requests).length, 1);
  assert.equal(d.app.tracesError, '');
  await d.app.exportTraces();
  d.app.traceFilters.to = '2026-10-01';
  await d.app.exportTraces();
  assert.match(d.app.notices.at(-1), /From date is after the To date/);
});

// --- paging and failures -------------------------------------------------------

test('Load older keeps going while nextCursor is set, also over short pages, and skips duplicates', async () => {
  const pages: Record<string, Answer> = {
    '/api/traces?limit=100': { traces: [trace({ id: 'a' }), trace({ id: 'b' })], nextCursor: 'c1' },
    '/api/traces?limit=100&cursor=c1': { traces: [], nextCursor: 'c2' },
    '/api/traces?limit=100&cursor=c2': { traces: [trace({ id: 'b' }), trace({ id: 'c' })], nextCursor: null },
  };
  const d = dashboard({ handler: url => pages[url] ?? { ok: false, error: 'unexpected ' + url } });
  await d.app.fetchTraces();
  assert.deepEqual(plain(d.app.traces.map((t: any) => t.id)), ['a', 'b']);
  assert.equal(d.app.tracesCursor, 'c1');
  assert.equal(d.app.tracesShortPage, true, 'a short page with a cursor is not the end');
  assert.equal(d.app.tracesOlderLabel, 'Search older traces');
  await d.app.loadOlderTraces();
  assert.deepEqual(plain(d.app.traces.map((t: any) => t.id)), ['a', 'b']);
  assert.equal(d.app.tracesCursor, 'c2', 'an empty page moves the cursor on');
  assert.match(d.app.tracesSummary, /so far|Loaded the latest/);
  await d.app.loadOlderTraces();
  assert.deepEqual(plain(d.app.traces.map((t: any) => t.id)), ['a', 'b', 'c']);
  assert.equal(d.app.tracesCursor, null);
  assert.equal(d.app.tracesShortPage, false);
  assert.equal(d.app.tracesSummary, 'Loaded the latest 3 traces');
  await d.app.loadOlderTraces();
  assert.equal(d.requests.length, 3, 'nothing is requested without a cursor');
});

test('Load older carries the filters the list was loaded with, and a filter change drops an older answer', async () => {
  let release: (() => void) | undefined;
  const d = dashboard({
    handler: async url => {
      if (url.includes('cursor=c1')) await new Promise<void>(resolve => { release = resolve; });
      return url.includes('kind=POLL') ? { traces: [trace({ id: 'p' })] } : { traces: [trace({ id: 'a' })], nextCursor: 'c1' };
    },
  });
  d.app.traceForm.kind = 'RUN';
  d.app.traceFilters.kind = 'RUN';
  await d.app.fetchTraces();
  const pending = d.app.loadOlderTraces();
  await flush();
  assert.equal(d.requests.at(-1), '/api/traces?limit=100&cursor=c1&kind=RUN');
  d.app.traceForm.kind = 'POLL';
  d.app.logView = 'traces';
  d.app.tab = 'logs';
  d.app.applyTraceFilters();
  await flush();
  release!();
  await pending;
  assert.deepEqual(plain(d.app.traces.map((t: any) => t.id)), ['p'], 'the late answer for the old filters is dropped');
  assert.equal(d.app.tracesLoadingOlder, false);
});

test('a failed load says so and is never an empty list; a later success clears it; a 401 stays silent', async () => {
  let answer: Answer = { ok: false, status: 500, error: 'database busy' };
  const d = dashboard({ handler: () => answer });
  await d.app.fetchTraces();
  assert.equal(d.app.tracesError, 'Debug traces could not be loaded: database busy.');
  assert.equal(d.app.tracesEmptyText, d.app.tracesError);
  assert.equal(d.app.tracesSummary, d.app.tracesError);
  assert.equal(d.app.tracesLoading, false);

  answer = { ok: false, status: 503 };
  await d.app.fetchTraces();
  assert.equal(d.app.tracesError, 'Debug traces could not be loaded: HTTP 503.');

  answer = { traces: [trace({ id: 'a' })] };
  await d.app.fetchTraces();
  assert.equal(d.app.tracesError, '');
  assert.equal(d.app.traces.length, 1);

  // A failed reload keeps the list that was loaded and says so.
  answer = { ok: false, status: 500, error: 'boom' };
  await d.app.fetchTraces();
  assert.equal(d.app.traces.length, 1);
  assert.match(d.app.tracesError, /boom/);

  answer = { ok: false, status: 401, error: 'Management API authentication required' };
  d.app.tracesError = '';
  await d.app.fetchTraces();
  assert.equal(d.app.tracesError, '');
  d.app.tracesCursor = 'x';
  await d.app.loadOlderTraces();
  assert.deepEqual(d.app.notices, []);

  answer = { ok: false, status: 500, error: 'boom' };
  await d.app.loadOlderTraces();
  assert.deepEqual(plain(d.app.notices), ['Older traces could not be loaded: boom']);
  assert.equal(d.app.tracesLoadingOlder, false);
});

test('a request that throws is said in the list', async () => {
  const d = dashboard({ handler: () => { throw new Error('socket hang up'); } });
  await d.app.fetchTraces();
  assert.equal(d.app.tracesError, 'Debug traces could not be loaded: socket hang up.');
  assert.equal(d.app.tracesLoading, false);
});

// --- row text ------------------------------------------------------------------

test('row text: record, rule, outcome badge, repeats, duration, size and the failed marker', () => {
  const { app } = dashboard();
  app.integrations = [{ id: 'r1', name: 'Rule one' }];
  assert.equal(app.traceRecordText(trace()), 'FS-1 → #7');
  assert.equal(app.traceRecordText(trace({ jiraKey: null, freshId: 9 })), '#9');
  assert.equal(app.traceRecordText(trace({ jiraKey: null, freshId: null })), '-');
  assert.equal(app.traceRuleName(trace()), 'Service desk');
  assert.equal(app.traceRuleName(trace({ integrationName: null })), 'Rule one');
  assert.equal(app.traceRuleName(trace({ integrationName: null, integrationId: 'gone' })), 'gone');
  assert.equal(app.traceRuleName(trace({ integrationName: null, integrationId: null })), '-');
  assert.equal(app.traceKindLabel(trace()), 'Run');
  assert.equal(app.traceKindLabel(trace({ kind: 'POLL' })), 'Poll');
  assert.equal(app.traceDirectionText(trace({ direction: 'FRESH_TO_JIRA' })), 'Freshworks → Jira');
  assert.equal(app.traceDirectionText(trace({ direction: null })), '-');
  assert.equal(app.traceOutcomeLabel('NO_CHANGE'), 'No change');
  assert.match(app.traceOutcomeClass('FAILED'), /rose/);
  assert.match(app.traceOutcomeClass('TIMEOUT'), /rose/);
  assert.match(app.traceOutcomeClass('RETRY'), /amber/);
  assert.match(app.traceOutcomeClass('DEFERRED'), /blue/);
  assert.match(app.traceOutcomeClass('SUCCESS'), /emerald/);
  assert.match(app.traceOutcomeClass('EMPTY'), /slate/);
  assert.equal(app.traceRepeatText(trace({ repeatCount: 5 })), '×5');
  assert.equal(app.traceRepeatText(trace()), '');
  assert.equal(app.traceDurationText(trace({ durationMs: 850 })), '850 ms');
  assert.equal(app.traceDurationText(trace({ durationMs: 1420 })), '1.42 s');
  assert.equal(app.traceDurationText(trace({ durationMs: null })), '-');
  assert.equal(app.traceSizeText(trace({ storedBytes: 1536 })), '1.5 KB');
  assert.equal(app.traceShowsFailedMarker(trace({ failed: true, outcome: 'DEFERRED' })), true);
  assert.equal(app.traceShowsFailedMarker(trace({ failed: true, outcome: 'FAILED' })), false, 'the badge already says it');
  assert.equal(app.traceShowsFailedMarker(trace()), false);
  assert.equal(app.traceDroppedNote(trace()), '');
  assert.match(app.traceDroppedNote(trace({ droppedLines: 12 })), /^12 lines were left out/);
  assert.match(app.traceDroppedNote(trace({ droppedLines: 1 })), /^1 line was left out/);
  assert.match(app.traceMetaText(trace({ reason: 'HTTP 500', jobAttempt: 2 })), /HTTP 500 · run run-\d+ · queue attempt 2 · polling · rule v3/);
});

test('line time is HH:MM:SS.mmm in the chosen zone', () => {
  const { app } = dashboard();
  app.timeZone = 'utc';
  assert.equal(app.traceTimeText(Date.UTC(2026, 11, 1, 9, 5, 7, 42)), '09:05:07.042');
  assert.equal(app.traceTimeText(Number.NaN), '');
});

// --- the line viewer -----------------------------------------------------------

test('a trace opens once: its lines are fetched on the first opening and cached per id', async () => {
  const lines = [line(1), line(2, { level: 'WARN', data: { id: 7 } }), line(3, { level: 'ERROR' }), line(4, { level: 'DEBUG' })];
  const d = dashboard({ handler: url => (url === '/api/traces/t%2F1' ? { trace: trace({ id: 't/1' }), lines } : { ok: false, status: 404, error: 'gone' }) });
  d.app.traces = [trace({ id: 't/1' })];
  d.app.toggleTrace('t/1');
  assert.equal(d.app.expandedTraces['t/1'], true);
  assert.equal(d.app.traceDetailLoading('t/1'), true);
  await flush();
  assert.equal(d.app.traceDetailLoading('t/1'), false);
  assert.deepEqual(d.requests, ['/api/traces/t%2F1']);
  d.app.toggleTrace('t/1');
  d.app.toggleTrace('t/1');
  await flush();
  assert.equal(d.requests.length, 1, 'cached');

  assert.equal(d.app.visibleTraceLines('t/1').length, 4);
  assert.equal(d.app.traceLinesSummary('t/1'), '4 lines loaded');
  d.app.traceLevel = 'INFO';
  assert.deepEqual(plain(d.app.visibleTraceLines('t/1').map((l: any) => l.seq)), [1, 2, 3]);
  d.app.traceLevel = 'WARN';
  assert.deepEqual(plain(d.app.visibleTraceLines('t/1').map((l: any) => l.seq)), [2, 3]);
  assert.equal(d.app.traceLinesSummary('t/1'), '2 of 4 lines loaded');
  d.app.traceLevel = 'ALL';

  // Data is folded until its toggle is used; the text is pretty JSON.
  assert.equal(d.app.traceLineHasData(lines[0]), false);
  assert.equal(d.app.traceLineHasData(lines[1]), true);
  assert.equal(d.app.isTraceDataOpen('t/1', 2), false);
  d.app.toggleTraceData('t/1', 2);
  assert.equal(d.app.isTraceDataOpen('t/1', 2), true);
  assert.equal(d.app.traceDataText(lines[1]), '{\n  "id": 7\n}');
  d.app.toggleTraceData('t/1', 2);
  assert.equal(d.app.isTraceDataOpen('t/1', 2), false);
});

test('lines are shown 500 at a time with Show more', async () => {
  const lines = Array.from({ length: 1200 }, (_, i) => line(i + 1));
  const d = dashboard({ handler: () => ({ trace: trace({ id: 'big' }), lines }) });
  d.app.toggleTrace('big');
  await flush();
  assert.equal(d.app.visibleTraceLines('big').length, 500);
  assert.equal(d.app.traceHiddenLines('big'), 700);
  d.app.showMoreTraceLines('big');
  assert.equal(d.app.visibleTraceLines('big').length, 1000);
  d.app.showMoreTraceLines('big');
  assert.equal(d.app.visibleTraceLines('big').length, 1200);
  assert.equal(d.app.traceHiddenLines('big'), 0);
  // The level filter counts lines it keeps, not the loaded ones.
  d.app.traceLevel = 'WARN';
  assert.equal(d.app.traceHiddenLines('big'), 0);
  assert.equal(d.app.visibleTraceLines('big').length, 0);
});

test('a trace that cannot be loaded says why and is tried again on the next opening', async () => {
  let answer: Answer = { ok: false, status: 404, error: 'Trace not found' };
  const d = dashboard({ handler: () => answer });
  d.app.toggleTrace('x');
  await flush();
  assert.match(d.app.traceDetailError('x'), /no longer kept/);
  assert.equal(d.app.visibleTraceLines('x').length, 0);
  answer = { ok: false, status: 500, error: 'database busy' };
  await d.app.loadTraceDetail('x');
  assert.equal(d.app.traceDetailError('x'), 'The trace could not be loaded: database busy.');
  answer = { trace: trace({ id: 'x' }), lines: [line(1)] };
  await d.app.loadTraceDetail('x');
  assert.equal(d.app.traceDetailError('x'), '');
  assert.equal(d.app.visibleTraceLines('x').length, 1);
  assert.equal(d.requests.length, 3);
  answer = { ok: false, status: 401 };
  await d.app.loadTraceDetail('y');
  assert.equal(d.app.traceDetailError('y'), '');
  assert.equal(d.app.traceDetailLoading('y'), false);
});

test('only the last opened traces keep their lines in memory', async () => {
  const d = dashboard({ handler: () => ({ lines: [line(1)] }) });
  for (let i = 0; i < 25; i++) {
    d.app.toggleTrace('t' + i);
    await flush();
    d.app.toggleTrace('t' + i); // closed again
  }
  const kept = Object.keys(d.app.traceDetails);
  assert.equal(kept.length, 20);
  assert.ok(kept.includes('t24') && !kept.includes('t0'));
  d.app.toggleTrace('t0');
  await flush();
  assert.equal(d.requests.filter(url => url === '/api/traces/t0').length, 2, 'a trace that was let go is fetched again');
});

test('letting traces go drops the oldest closed ones in order and keeps the open ones', async () => {
  const d = dashboard({ handler: () => ({ lines: [line(1)] }) });
  for (let i = 0; i < 20; i++) {
    d.app.toggleTrace('t' + i);
    await flush();
    if (i < 2 || i > 5) d.app.toggleTrace('t' + i); // t2..t5 stay open
  }
  for (const id of ['n0', 'n1', 'n2']) {
    d.app.toggleTrace(id);
    await flush();
    d.app.toggleTrace(id);
  }
  const kept = Object.keys(d.app.traceDetails);
  assert.equal(kept.length, 20);
  for (const id of ['t0', 't1', 't6']) assert.ok(!kept.includes(id), `${id} is one of the three oldest closed traces`);
  for (const id of ['t2', 't3', 't4', 't5', 't7', 'n2']) assert.ok(kept.includes(id), `${id} is kept`);
});

// --- downloads -----------------------------------------------------------------

test('Download and Export filtered go through the API client with the current filters', async () => {
  const d = dashboard({ hash: '#logs?view=traces&integration=r1&failed=1' });
  await d.app.init();
  d.requests.length = 0;
  await d.app.downloadTrace('t-1');
  assert.equal(d.requests.at(-1), '/api/traces/t-1/download');
  assert.deepEqual(plain({ ...d.downloads[0] }), { href: 'blob:traces', download: 'debug-trace-t-1.txt', clicked: true });
  assert.equal(d.app.tracesDownloading, '');
  await d.app.exportTraces();
  assert.equal(d.requests.at(-1), '/api/traces/export?integrationId=r1&failed=true');
  assert.deepEqual(plain({ ...d.downloads[1] }), { href: 'blob:traces', download: 'debug-traces.txt', clicked: true });
  assert.equal(d.app.tracesExporting, false);
  d.app.clearTraceFilters();
  await flush();
  await d.app.exportTraces();
  assert.equal(d.requests.at(-1), '/api/traces/export');
});

test('a failed download or export says why and saves nothing', async () => {
  const d = dashboard({ handler: () => ({ ok: false, status: 404, error: 'Trace not found' }) });
  await d.app.downloadTrace('gone');
  await d.app.exportTraces();
  assert.equal(d.downloads.length, 0);
  assert.deepEqual(plain(d.app.notices), ['Trace not found', 'Trace not found']);
  assert.equal(d.app.tracesDownloading, '');
  assert.equal(d.app.tracesExporting, false);
});

// --- run rows ------------------------------------------------------------------

test('Debug trace (n) on a run row opens the traces of that run and submits nothing', async () => {
  const d = dashboard({ handler: url => (url.startsWith('/api/traces?') ? { traces: [trace({ id: 'a', runId: 'run-7' })] } : {}) });
  assert.equal(d.app.runTraceLabel({ runId: 'r', traceCount: 3 }), 'Debug trace (3)');
  assert.equal(d.app.runTraceLabel({ runId: 'r', traceCount: 0 }), '');
  assert.equal(d.app.runTraceLabel({ runId: 'r' }), '');
  const item = { run: { runId: 'new', traceCount: 1, endedAt: '2026-12-01T10:00:00Z' }, runs: [{ runId: 'new', traceCount: 1, endedAt: '2026-12-01T10:00:00Z' }, { runId: 'old', endedAt: '2026-11-30T10:00:00Z' }, { runId: 'older', traceCount: 2, endedAt: '2026-11-29T10:00:00Z' }] };
  assert.deepEqual(plain(d.app.itemTraceRuns(item).map((r: any) => r.runId)), ['new', 'older']);
  assert.match(d.app.itemTraceLabel(item, item.runs[2]), /^Debug trace \(2\) · /);
  assert.equal(d.app.itemTraceLabel({ run: item.run, runs: [item.run] }, item.run), 'Debug trace (1)');

  // From another tab: the tab watcher pushes the URL and loads the list the view names.
  await d.app.init();
  d.requests.length = 0;
  d.app.openRunTraces('run-7');
  assert.equal(d.app.tab, 'logs');
  assert.equal(d.app.logView, 'traces');
  assert.deepEqual(plain(d.app.traceFilters), { ...noTraces, runId: 'run-7' });
  d.watchers.tab('logs', 'dashboard');
  await flush();
  assert.equal(d.pushes.at(-1), '#logs?view=traces&runId=run-7');
  assert.deepEqual(d.requests, ['/api/traces?limit=100&runId=run-7']);

  // From the Activity logs tab itself: one history entry, one request.
  d.app.setLogView('timeline');
  d.pushes.length = 0;
  d.requests.length = 0;
  d.app.openRunTraces('run-8');
  await flush();
  assert.deepEqual(d.pushes, ['#logs?view=traces&runId=run-8']);
  assert.deepEqual(d.requests, ['/api/traces?limit=100&runId=run-8']);
  assert.ok(d.requests.every(url => !url.includes('/api/queue') && !url.includes('push') && !url.includes('resync')), 'it only reads');
  assert.deepEqual(d.bodies, [], 'it sends no request body');
});

test('Open in Activity logs and the Overview cards leave the traces view for the sync runs', () => {
  const { app } = dashboard();
  app.logView = 'traces';
  app.setLogFilters({ ...noLogs, search: 'FS-1' });
  assert.equal(app.logView, 'tickets');
  app.logView = 'traces';
  app.clearLogFilters();
  assert.equal(app.logView, 'tickets');
});

// --- Settings: trace retention -------------------------------------------------

test('Settings loads the trace retention values, their sources and the store status', async () => {
  const d = dashboard({
    handler: () => ({
      body: {
        traceHours: 48, failedTraceDays: 10, maxMb: 2048,
        sources: { traceHours: 'settings', failedTraceDays: 'environment', maxMb: 'default' },
        status: { enabled: true, sizeBytes: 5 * 1024 * 1024, walBytes: 0, traceCount: 321, lastEvictionAt: null },
      },
    }),
  });
  await d.app.fetchTraceRetentionSettings();
  assert.deepEqual(d.requests, ['/api/settings/trace-retention']);
  assert.deepEqual(plain({ h: d.app.traceRetentionForm.traceHours, d: d.app.traceRetentionForm.failedTraceDays, m: d.app.traceRetentionForm.maxMb }), { h: 48, d: 10, m: 2048 });
  assert.equal(d.app.traceRetentionSourceText('traceHours'), 'Set in the dashboard');
  assert.equal(d.app.traceRetentionSourceText('failedTraceDays'), 'From the TRACE_FAILED_RETENTION_DAYS environment variable');
  assert.equal(d.app.traceRetentionSourceText('maxMb'), 'Default');
  assert.equal(d.app.traceStoreText, 'Trace storage is on: 5.0 MB, 321 traces.');
  d.app.traceStoreStatus = { enabled: true, sizeBytes: 1024, walBytes: 0, traceCount: 1, lastEvictionAt: '2026-12-01T10:00:00Z' };
  assert.match(d.app.traceStoreText, /^Trace storage is on: 1\.0 KB, 1 trace\. The oldest traces were last evicted .+ to stay under the limit\.$/);
  d.app.traceStoreStatus = { enabled: false, sizeBytes: null, walBytes: null, traceCount: null, lastEvictionAt: null };
  assert.match(d.app.traceStoreText, /Debug traces are off.*not affected/);
  d.app.traceStoreStatus = null;
  assert.match(d.app.traceStoreText, /not available/);
});

test('the status refresh keeps an edit in progress; an answer without numbers keeps the defaults', async () => {
  let answer: Answer = { body: { traceHours: 12, failedTraceDays: 3, maxMb: 500, status: { enabled: true, sizeBytes: 1, walBytes: 0, traceCount: 0, lastEvictionAt: null } } };
  const d = dashboard({ handler: () => answer });
  d.app.traceRetentionForm.traceHours = 99;
  await d.app.fetchTraceRetentionSettings(true);
  assert.equal(d.app.traceRetentionForm.traceHours, 99);
  assert.equal(d.app.traceStoreStatus.traceCount, 0);
  answer = {};
  await d.app.fetchTraceRetentionSettings();
  assert.deepEqual(plain({ h: d.app.traceRetentionForm.traceHours, d: d.app.traceRetentionForm.failedTraceDays, m: d.app.traceRetentionForm.maxMb }), { h: 99, d: 7, m: 1024 });
  assert.equal(d.app.traceStoreStatus, null);
  answer = { ok: false, status: 500, error: 'x' };
  await d.app.fetchTraceRetentionSettings();
  assert.equal(d.app.traceStoreStatus, null, 'a failed load changes nothing');
});

test('saving posts the three numbers, shows the saved values and says a refusal', async () => {
  let answer: Answer = { success: true, traceHours: 36, failedTraceDays: 14, maxMb: 4096, sources: { traceHours: 'settings', failedTraceDays: 'settings', maxMb: 'settings' } };
  const d = dashboard({ handler: () => answer });
  d.app.traceRetentionForm.traceHours = '36'; // number inputs bind strings
  d.app.traceRetentionForm.failedTraceDays = '14';
  d.app.traceRetentionForm.maxMb = '4096';
  await d.app.saveTraceRetentionSettings();
  assert.deepEqual(plain(d.bodies), [{ url: '/api/settings/trace-retention', body: { traceHours: 36, failedTraceDays: 14, maxMb: 4096 } }]);
  assert.equal(d.requests[0], '/api/settings/trace-retention');
  assert.deepEqual(plain(d.app.notices), ['Trace retention saved']);
  assert.equal(d.app.traceRetentionSourceText('maxMb'), 'Set in the dashboard');
  assert.equal(d.app.isSavingTraceRetention, false);

  answer = { ok: false, status: 400, error: 'failedTraceDays must be between 1 and 30' };
  await d.app.saveTraceRetentionSettings();
  assert.equal(d.app.notices.at(-1), 'failedTraceDays must be between 1 and 30');
  assert.equal(d.app.isSavingTraceRetention, false);
  assert.equal(d.app.traceRetentionForm.traceHours, 36, 'the form keeps what was typed');
});

test('values outside the limits are not posted', async () => {
  const d = dashboard();
  const tries: Array<[Record<string, unknown>, RegExp]> = [
    [{ traceHours: 0 }, /Keep traces for \(hours\) must be a whole number from 1 to 168/],
    [{ traceHours: 169 }, /from 1 to 168/],
    [{ failedTraceDays: 31 }, /failed executions for \(days\) must be a whole number from 1 to 30/],
    [{ failedTraceDays: 1.5 }, /from 1 to 30/],
    [{ maxMb: 99 }, /storage limit \(MB\) must be a whole number from 100 to 102400/],
    [{ maxMb: '' }, /from 100 to 102400/],
    [{ maxMb: 'abc' }, /from 100 to 102400/],
  ];
  for (const [change, message] of tries) {
    d.app.traceRetentionForm = { ...d.app.traceRetentionForm, traceHours: 24, failedTraceDays: 7, maxMb: 1024, ...change };
    await d.app.saveTraceRetentionSettings();
    assert.match(d.app.notices.at(-1), message);
  }
  assert.deepEqual(d.requests, []);
  assert.equal(d.app.isSavingTraceRetention, false);
});

// --- markup --------------------------------------------------------------------

test('markup: the view button, the filters, the table, the viewer and the settings form', () => {
  assert.match(html, /@click="setLogView\('traces'\)"[\s\S]{0,500}Debug traces/);
  const view = html.slice(html.indexOf('<!-- Debug traces: what each run'), html.indexOf('<!-- Project links, on every tab -->'));
  assert.ok(view.length > 1000, 'the view is in the Activity logs tab');
  for (const id of ['trace-filter-integration', 'trace-filter-direction', 'trace-filter-kind', 'trace-filter-record', 'trace-filter-from', 'trace-filter-to', 'trace-filter-failed']) {
    assert.ok(view.includes(`for="${id}"`) && view.includes(`id="${id}"`), id);
  }
  assert.ok(view.includes('<template x-if="traceIntegrationMissing">'));
  assert.ok(view.includes(':max="traceForm.to || null"') && view.includes(':min="traceForm.from || null"'), 'the date inputs constrain each other');
  assert.ok(view.includes('x-show="tracesCursor !== null && !tracesError"'), 'Load older needs a cursor and no error');
  assert.ok(view.includes('(!tracesLoading || !!tracesError)'), 'the error row stays up during a retry');
  assert.ok(view.includes('x-text="tracesEmptyText"'));
  assert.ok(view.includes('@click="clearTraceRun()"'), 'the runId is clearable');
  assert.ok(view.includes('@click="exportTraces()"') && view.includes(':disabled="!!tracesExporting"'));
  assert.ok(view.includes('@click="downloadTrace(trace.id)"'));
  assert.ok(view.includes('@click="showMoreTraceLines(trace.id)"'));
  // Everything a trace holds is shown as text: no markup is ever built from it.
  assert.ok(view.includes('x-text="line.msg"') && view.includes('x-text="traceDataText(line)"'));
  assert.match(view, /<pre [^>]*x-text="traceDataText\(line\)"/);
  assert.doesNotMatch(view, /x-html|:style|style="|<script|innerHTML/);
  assert.doesNotMatch(view, /pushLink|confirm\(/);
  // The lines are rendered only while the trace is open and the data only while it is unfolded.
  assert.ok(view.includes('<template x-if="expandedTraces[trace.id]">') && view.includes('<template x-if="isTraceDataOpen(trace.id, line.seq)">'));
  // The run rows carry the button in the timeline, ticket and recent-activity lists.
  assert.equal((html.match(/openRunTraces\(/g) || []).length >= 4, true);
  assert.ok(html.includes('x-show="run.traceCount > 0" @click.stop="openRunTraces(run.runId)"'));
  assert.ok(html.includes('x-for="traced in itemTraceRuns(item)"'));

  const settings = html.slice(html.indexOf('<!-- Debug trace retention -->'), html.indexOf('<!-- Database backup -->'));
  assert.ok(settings.includes('@submit.prevent="saveTraceRetentionSettings()"'));
  for (const [id, model, min, max] of [['trace-retention-hours', 'traceHours', 1, 168], ['trace-retention-failed-days', 'failedTraceDays', 1, 30], ['trace-retention-max-mb', 'maxMb', 100, 102400]] as const) {
    assert.ok(settings.includes(`for="${id}"`) && settings.includes(`id="${id}"`), id);
    assert.ok(settings.includes(`x-model="traceRetentionForm.${model}"`) && settings.includes(`min="${min}" max="${max}"`), model);
    assert.ok(settings.includes(`traceRetentionSourceText('${model}')`), model);
  }
  assert.ok(settings.includes('x-text="traceStoreText"'));
  assert.ok(html.includes('@submit.prevent="saveRetentionSettings()"') && html.includes('x-model="retentionForm.logsDays"'), 'the log retention form stays');
});
