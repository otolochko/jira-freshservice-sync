import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The Admin changes view of the Activity logs tab (JFSHD-127, src/web/parts/adminAudit.ts): GET /api/audit/admin with
// exact filters and cursor paging, loaded only while shown and never together with the sync runs, and its URL state
// (`#logs?view=admin&...`). The network, location, history and timers are stubbed.

type Answer = { ok?: boolean; status?: number; [key: string]: unknown };
type Handler = (url: string) => Answer | Promise<Answer>;

function dashboard(options: { hash?: string; savedTab?: string; savedView?: string; handler?: Handler } = {}) {
  const requests: string[] = [];
  const pushes: string[] = [];
  const replaces: string[] = [];
  const stored: Record<string, string> = {};
  const listeners: Record<string, () => void> = {};
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const intervals: Array<() => void> = [];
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
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } },
    location,
    history,
    console: { ...console, error: () => {} },
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string) => {
    requests.push(url);
    const answer: Answer = await Promise.resolve((options.handler ?? (() => ({})))(url));
    const { ok = true, status, ...data } = answer;
    const body = url.startsWith('/api/logs/runs') ? { runs: [], nextCursor: null, ...data } : url.startsWith('/api/audit/admin') ? { entries: [], nextCursor: null, ...data } : data;
    return { ok, status: status ?? (ok ? 200 : 400), json: async () => body };
  };
  const notices: string[] = [];
  app.notify = (text: string) => { notices.push(text); };
  app.$refs = {};
  app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  // Only the loaders under test make requests.
  for (const name of Object.keys(app)) {
    if (/^fetch[A-Z]/.test(name) && typeof app[name] === 'function' && !['fetchLogs', 'fetchAdminAudit'].includes(name)) app[name] = async () => undefined;
  }
  return { app, context, requests, pushes, replaces, stored, listeners, watchers, intervals, location, notices };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

let counter = 0;
const entry = (overrides: Record<string, unknown> = {}) => ({
  id: `a-${++counter}`, actor: 'session:abcd1234', authMode: 'session', action: 'integration.save', resourceType: 'integration', resourceId: 'r1',
  summary: { revision: 3, changed: ['Field mappings'] }, outcome: 200, ipAddress: '127.0.0.1', createdAt: '2026-12-01 10:00:00', ...overrides,
});

const adminRequests = (requests: string[]) => requests.filter(url => url.startsWith('/api/audit/admin'));
const logRequests = (requests: string[]) => requests.filter(url => url.startsWith('/api/logs/runs'));

// --- URL state: pure functions -------------------------------------------------

const urlState = loadWebModule('src/web/urlState.ts');
const noLogs = { status: 'ALL', search: '', integrationId: '', triggerSource: '', direction: '', from: '', to: '' };
const noAdmin = { action: '', actor: '', resourceType: '', resourceId: '', from: '', to: '' };

test('hash format: #logs?view=admin carries only the Admin changes filters that are set, and reads back', () => {
  assert.equal(urlState.serializeHash('logs', noLogs, noAdmin), '#logs?view=admin');
  assert.equal(urlState.serializeHash('queue', noLogs, noAdmin), '#queue', 'the view belongs to the Activity logs tab only');
  const all = { action: 'integration.save', actor: 'session:abcd1234', resourceType: 'integration', resourceId: 'r 1', from: '2026-11-01', to: '2026-11-30' };
  const hash = urlState.serializeHash('logs', { ...noLogs, status: 'FAILED' }, all);
  assert.equal(hash, '#logs?view=admin&action=integration.save&actor=session%3Aabcd1234&type=integration&resource=r+1&from=2026-11-01&to=2026-11-30', 'the sync filters are left out');
  assert.deepEqual(plain(urlState.parseHash(hash)), { tab: 'logs', filters: noLogs, admin: all });
  assert.deepEqual(plain(urlState.parseHash('#logs?view=admin')), { tab: 'logs', filters: noLogs, admin: noAdmin });
  assert.equal(urlState.parseHash('#logs?view=other&status=FAILED').admin, null);
  assert.equal(urlState.parseHash('#logs?view=other&status=FAILED').filters.status, 'FAILED');
  assert.equal(urlState.parseHash('#queue?view=admin').admin, null);
  const odd = urlState.parseHash('#logs?view=admin&from=2026-02-30&to=11/30/2026&actor=' + 'x'.repeat(500) + '&action=%20a%20');
  assert.deepEqual([odd.admin.from, odd.admin.to, odd.admin.actor.length, odd.admin.action], ['', '', 200, 'a']);
  assert.equal(urlState.adminAuditFilterQuery(all), 'action=integration.save&actor=session%3Aabcd1234&resourceType=integration&resourceId=r+1&from=2026-11-01&to=2026-11-30');
  assert.equal(urlState.adminAuditFilterQuery(noAdmin), '');
});

// --- loading only while shown -----------------------------------------------------

test('a #logs?view=admin URL opens the Admin changes with its filters and loads them, not the sync runs', async () => {
  const d = dashboard({ hash: '#logs?view=admin&actor=management-token&from=2026-11-01', savedTab: 'queue', handler: () => ({ entries: [entry()] }) });
  await d.app.init();
  assert.equal(d.app.tab, 'logs');
  assert.equal(d.app.logView, 'admin');
  assert.deepEqual(plain(d.app.adminAuditFilters), { ...noAdmin, actor: 'management-token', from: '2026-11-01' });
  assert.deepEqual(plain(d.app.adminAuditForm), plain(d.app.adminAuditFilters));
  assert.deepEqual(adminRequests(d.requests), ['/api/audit/admin?limit=50&actor=management-token&from=2026-11-01']);
  assert.deepEqual(logRequests(d.requests), []);
  assert.equal(d.app.adminAuditEntries.length, 1);
  assert.deepEqual(d.pushes, []);
  assert.deepEqual(d.replaces, [], 'the URL already says the same');
  assert.equal(d.stored['syncHub.logView'], undefined, 'the Admin changes view is never stored');
});

test('while the Admin changes are shown, the poll, Refresh, the tab and the filter watchers never load the sync runs', async () => {
  const d = dashboard({ hash: '#logs?view=admin' });
  await d.app.init();
  d.requests.length = 0;
  d.app.autoRefresh = true;
  for (let tick = 0; tick < 4; tick++) d.intervals[0]();
  d.app.refreshPage(true);
  d.app.refreshCurrentPage();
  d.watchers.tab('logs', 'dashboard');
  d.app.logFilter = 'FAILED';
  d.watchers.logQuery(d.app.logQuery, '');
  await flush();
  assert.deepEqual(logRequests(d.requests), []);
  assert.ok(adminRequests(d.requests).length >= 1, 'the Admin changes refresh instead');

  // Back to a sync view: the sync runs load and the Admin changes stop.
  d.requests.length = 0;
  d.app.setLogView('timeline');
  await flush();
  assert.equal(d.stored['syncHub.logView'], 'timeline');
  assert.equal(d.replaces.at(-1), '#logs?status=FAILED');
  assert.equal(logRequests(d.requests).length, 1);
  d.requests.length = 0;
  for (let tick = 0; tick < 4; tick++) d.intervals[0]();
  d.app.refreshCurrentPage();
  await flush();
  assert.deepEqual(adminRequests(d.requests), []);
  assert.ok(logRequests(d.requests).length >= 1);
});

test('switching to Admin changes rewrites the URL and loads them; another tab loads neither', async () => {
  const d = dashboard({ hash: '#logs?status=FAILED' });
  await d.app.init();
  d.requests.length = 0;
  d.app.setLogView('admin');
  await flush();
  assert.equal(d.replaces.at(-1), '#logs?view=admin');
  assert.deepEqual(adminRequests(d.requests), ['/api/audit/admin?limit=50']);
  assert.deepEqual(logRequests(d.requests), []);
  assert.equal(d.app.logFilter, 'FAILED', 'the sync filters are kept for the way back');

  d.requests.length = 0;
  d.app.tab = 'queue';
  d.watchers.tab('queue', 'logs');
  for (let tick = 0; tick < 4; tick++) d.intervals[0]();
  await flush();
  assert.deepEqual(adminRequests(d.requests), []);
  assert.equal(d.pushes.at(-1), '#queue');
  d.app.tab = 'logs';
  d.watchers.tab('logs', 'queue');
  await flush();
  assert.equal(d.pushes.at(-1), '#logs?view=admin', 'the tab comes back in the view it was left in');
  assert.equal(adminRequests(d.requests).length, 1);
});

test('applied filters reach the query and the URL; the form alone changes nothing; Clear resets both', async () => {
  const d = dashboard({ hash: '#logs?view=admin' });
  await d.app.init();
  d.requests.length = 0;
  d.app.adminAuditForm.action = ' integration.rollback ';
  d.app.adminAuditForm.resourceId = 'r1';
  await flush();
  assert.deepEqual(d.requests, [], 'typing sends nothing');
  d.app.applyAdminAuditFilters();
  await flush();
  assert.deepEqual(adminRequests(d.requests), ['/api/audit/admin?limit=50&action=integration.rollback&resourceId=r1']);
  assert.equal(d.replaces.at(-1), '#logs?view=admin&action=integration.rollback&resource=r1');
  assert.equal(d.app.adminAuditForm.action, 'integration.rollback', 'the form shows the trimmed values');
  assert.equal(d.app.adminAuditFiltersActive, true);
  d.app.clearAdminAuditFilters();
  await flush();
  assert.equal(adminRequests(d.requests).at(-1), '/api/audit/admin?limit=50');
  assert.equal(d.replaces.at(-1), '#logs?view=admin');
  assert.equal(d.app.adminAuditFiltersActive, false);
});

test('"Load older" pages below the cursor with the filters of the list and stops at the end', async () => {
  const first = [entry(), entry()];
  const older = [entry(), entry()];
  const d = dashboard({
    hash: '#logs?view=admin&action=integration.save',
    handler: url => (url.includes('cursor=7') ? { entries: [first[1], ...older], nextCursor: null } : { entries: first, nextCursor: 7 }),
  });
  await d.app.init();
  assert.equal(d.app.adminAuditCursor, 7);
  assert.equal(d.app.adminAuditSummary, 'Found 2 changes so far matching the filters');
  await d.app.loadOlderAdminAudit();
  assert.equal(adminRequests(d.requests).at(-1), '/api/audit/admin?limit=50&cursor=7&action=integration.save');
  assert.deepEqual(d.app.adminAuditEntries.map((e: { id: string }) => e.id), [...first, ...older].map(e => e.id), 'no duplicates');
  assert.equal(d.app.adminAuditCursor, null);
  assert.equal(d.app.adminAuditSummary, 'Found 4 changes matching the filters');
  const count = d.requests.length;
  await d.app.loadOlderAdminAudit();
  assert.equal(d.requests.length, count, 'no cursor, no request');

  // A refresh of the same filters keeps the older entries while the newest page connects to them.
  const newest = entry();
  d.context.apiRequest = async () => ({ ok: true, status: 200, json: async () => ({ entries: [newest, first[0]], nextCursor: 9 }) });
  await d.app.fetchAdminAudit();
  assert.deepEqual(d.app.adminAuditEntries.map((e: { id: string }) => e.id), [newest, ...first, ...older].map(e => e.id));
  assert.equal(d.app.adminAuditCursor, null, 'the cursor of the list stays');
});

test('a short page with a cursor keeps "Load older" and says the search goes on; an empty list without one is final', async () => {
  const d = dashboard({ hash: '#logs?view=admin&actor=nobody', handler: () => ({ entries: [], nextCursor: 40 }) });
  await d.app.init();
  assert.equal(d.app.adminAuditCursor, 40);
  assert.equal(d.app.adminAuditEmptyText, 'No matches yet. Load older changes to keep looking.');
  const e = dashboard({ hash: '#logs?view=admin&actor=nobody' });
  await e.app.init();
  assert.equal(e.app.adminAuditEmptyText, 'No matching changes.');
  const f = dashboard({ hash: '#logs?view=admin' });
  await f.app.init();
  assert.equal(f.app.adminAuditEmptyText, 'No administrative changes recorded yet.');
});

test('a refused or failed load says why; a From date after the To date is not sent', async () => {
  const d = dashboard({ hash: '#logs?view=admin', handler: () => ({ ok: false, status: 400, error: 'Invalid audit query' }) });
  await d.app.init();
  assert.equal(d.app.adminAuditError, 'Admin changes could not be loaded: Invalid audit query.');
  assert.equal(d.app.adminAuditEmptyText, d.app.adminAuditError);
  assert.equal(d.app.adminAuditSummary, d.app.adminAuditError);
  assert.equal(d.app.adminAuditLoading, false);

  const offline = dashboard({ hash: '#logs?view=admin', handler: () => { throw new Error('offline'); } });
  await offline.app.init();
  assert.equal(offline.app.adminAuditError, 'Admin changes could not be loaded: offline.');

  const range = dashboard({ hash: '#logs?view=admin' });
  await range.app.init();
  range.requests.length = 0;
  range.app.adminAuditForm.from = '2026-11-30';
  range.app.adminAuditForm.to = '2026-11-01';
  range.app.applyAdminAuditFilters();
  await flush();
  assert.deepEqual(adminRequests(range.requests), []);
  assert.match(range.app.adminAuditError, /From date is after the To date/);

  const older = dashboard({ hash: '#logs?view=admin', handler: url => (url.includes('cursor=') ? { ok: false, status: 500, error: 'boom' } : { entries: [entry()], nextCursor: 3 }) });
  await older.app.init();
  await older.app.loadOlderAdminAudit();
  assert.deepEqual(older.notices, ['Older admin changes could not be loaded: boom']);
  assert.equal(older.app.adminAuditLoadingOlder, false);
});

test('an answer for older filters is dropped', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const stale = entry();
  const d = dashboard({
    hash: '#logs?view=admin',
    handler: async url => {
      if (url.includes('actor=old')) { await held; return { entries: [stale] }; }
      return { entries: [] };
    },
  });
  await d.app.init();
  d.app.adminAuditForm.actor = 'old';
  d.app.applyAdminAuditFilters();
  await flush();
  d.app.adminAuditForm.actor = 'new';
  d.app.applyAdminAuditFilters();
  await flush();
  release();
  await flush();
  assert.deepEqual(plain(d.app.adminAuditEntries), []);
  assert.equal(d.app.adminAuditQuery, 'actor=new');
  assert.equal(d.app.adminAuditLoading, false);
});

test('an error answer for older filters is dropped, even when it arrives while its body is read', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const d = dashboard({ hash: '#logs?view=admin' });
  await d.app.init();
  // The error's body is still being read when the filters change.
  d.context.apiRequest = async (url: string) => url.includes('actor=old')
    ? { ok: false, status: 500, json: async () => { await held; return { error: 'stale failure' }; } }
    : { ok: true, status: 200, json: async () => ({ entries: [], nextCursor: null }) };
  d.app.adminAuditForm.actor = 'old';
  d.app.applyAdminAuditFilters();
  await flush();
  d.app.adminAuditForm.actor = 'new';
  d.app.applyAdminAuditFilters();
  await flush();
  release();
  await flush();
  assert.equal(d.app.adminAuditQuery, 'actor=new');
  assert.equal(d.app.adminAuditError, '');
});

test('back and forward switch between the views and load the list the URL shows', async () => {
  const d = dashboard({ hash: '#logs' });
  await d.app.init();
  d.requests.length = 0;
  d.location.hash = '#logs?view=admin&type=connection';
  d.listeners.popstate();
  await flush();
  assert.equal(d.app.logView, 'admin');
  assert.equal(d.app.adminAuditFilters.resourceType, 'connection');
  assert.deepEqual(adminRequests(d.requests), ['/api/audit/admin?limit=50&resourceType=connection']);
  assert.deepEqual(logRequests(d.requests), []);
  d.requests.length = 0;
  d.location.hash = '#logs?status=FAILED';
  d.listeners.popstate();
  await flush();
  assert.equal(d.app.logView, 'tickets', 'the stored sync view');
  assert.equal(d.app.logFilter, 'FAILED');
  assert.ok(logRequests(d.requests).length >= 1);
  assert.deepEqual(adminRequests(d.requests), []);
  assert.deepEqual(d.pushes, []);
});

test('opening the sync logs of a pair or of the Overview leaves the Admin changes view', async () => {
  const d = dashboard({ hash: '#logs?view=admin', savedView: 'timeline' });
  await d.app.init();
  d.app.tab = 'links';
  d.app.openLinkLogs({ id: 'l1', integrationId: 'r1', jiraIssueKey: 'SD-1', freshTicketId: 105 });
  assert.equal(d.app.logView, 'timeline');
  assert.equal(d.app.logSearch, '#105');
});

test('summaries, resources and filter suggestions come from the loaded entries', async () => {
  const d = dashboard({ hash: '#logs?view=admin' });
  await d.app.init();
  d.app.integrations = [{ id: 'r1', name: 'Service desk' }];
  const saved = entry({ summary: { revision: 3, changed: ['Field mappings', 'Status matrix'], name: 'Service desk' } });
  assert.equal(d.app.adminAuditSummaryText(saved), 'revision: 3 · changed: ["Field mappings","Status matrix"] · name: Service desk');
  assert.equal(d.app.adminAuditSummaryText(entry({ summary: null })), '');
  assert.equal(d.app.adminAuditResource(saved), 'integration · Service desk');
  assert.equal(d.app.adminAuditResource(entry({ resourceType: 'connection', resourceId: 'c1' })), 'connection · c1');
  assert.equal(d.app.adminAuditResource(entry({ resourceType: null, resourceId: null })), '-');
  d.app.adminAuditEntries = [entry({ actor: 'b' }), entry({ actor: 'a', action: 'connection.update' }), entry({ actor: 'b' })];
  assert.deepEqual(plain(d.app.adminAuditValues('actor')), ['a', 'b']);
  assert.deepEqual(plain(d.app.adminAuditValues('action')), ['connection.update', 'integration.save']);
});

test('markup: a third log view, the sync filters hidden while it is shown (and in the Debug traces view), its own table, filters and paging', () => {
  assert.match(html, /@click="setLogView\('admin'\)"[\s\S]{0,400}Admin changes/);
  for (const marker of ['aria-label="Log status filter"', '<search class="relative w-full sm:w-64">', '<!-- Server-side filters and export -->']) {
    const at = html.indexOf(marker);
    assert.ok(at > 0, marker);
    assert.match(html.slice(Math.max(0, at - 200), at + 200), /x-show="logShowsRuns"/, marker);
  }
  assert.match(html, /<div x-show="logShowsRuns" class="flex items-center justify-between gap-3 text-xs text-slate-400">\s*<span :class="logsError/);
  assert.match(html, /<form x-show="logView === 'admin'" @submit.prevent="applyAdminAuditFilters\(\)"/);
  for (const id of ['admin-audit-action', 'admin-audit-actor', 'admin-audit-resource-type', 'admin-audit-resource-id', 'admin-audit-from', 'admin-audit-to']) {
    assert.ok(html.includes(`for="${id}"`) && html.includes(`id="${id}"`), id);
  }
  assert.ok(html.includes('>From (UTC)</label>') && html.includes('<label for="admin-audit-from"'));
  assert.ok(html.includes('x-text="formatDate(entry.createdAt)"'), 'dates through formatDate');
  assert.ok(html.includes('x-show="adminAuditCursor !== null && !adminAuditError"'));
  assert.ok(html.includes('@click="loadOlderAdminAudit()"'));
  assert.ok(html.includes('x-text="adminAuditEmptyText"'));
});
