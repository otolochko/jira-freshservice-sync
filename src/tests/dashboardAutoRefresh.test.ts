import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml, loadSyncApp } from './helpers/dashboardHarness.js';

// Auto-refresh (JFSHD-122): one switch (localStorage syncHub.autoRefresh) gates the page refreshes of the 4-second
// poll and the Queue page's 10-second tick, while the engine state and the health report keep refreshing; showing the
// browser tab again refreshes at once; Bulk migration reloads only while a migration is queued or running.

type Task = { id: string; status: string };

function dashboard(options: { stored?: string | null; storage?: 'throws'; savedTab?: string; listeners?: boolean } = {}) {
  const requests: Array<{ method: string; url: string }> = [];
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const listeners: Array<{ name: string; fn: () => void }> = [];
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const stored: Array<[string, string]> = [];
  const server = { tasks: [] as Task[] };
  const document: Record<string, unknown> = { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null };
  if (options.listeners !== false) document.addEventListener = (name: string, fn: () => void) => { listeners.push({ name, fn }); };
  const localStorage = options.storage === 'throws'
    ? { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } }
    : {
      getItem: (key: string) => (key === 'syncHub.autoRefresh' ? options.stored ?? null : key === 'syncHub.activeTab' ? options.savedTab ?? null : null),
      setItem: (key: string, value: string) => { stored.push([key, value]); },
    };
  const context = vm.createContext({
    localStorage,
    document,
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {}, scrollTo: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  // Loading the bundle registers the Alpine components on alpine:init (src/web/dashboard.ts); the tests count what
  // init() adds after that.
  if (options.listeners !== false) assert.deepEqual(listeners.splice(0).map(l => l.name), ['alpine:init'], 'the bundle listens for alpine:init only');
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url });
    const data = url === '/api/health/details' ? { status: 'ok', problems: [] }
      : url === '/api/migration/tasks' ? { tasks: server.tasks.map(t => ({ ...t })) }
        : { success: true, runs: [], jobs: [], total: 0 };
    return { ok: true, status: 200, json: async () => data, text: async () => '{}', headers: { get: () => null } };
  };
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = (fn: () => void) => fn();
  app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  const poll = () => intervals.find(i => i.ms === 4000)!.fn();
  const queueTick = () => intervals.find(i => i.ms === 10000)!.fn();
  const urls = () => requests.map(r => r.url);
  const reset = () => { requests.length = 0; };
  return { app, context, document, requests, intervals, listeners, watchers, stored, server, poll, queueTick, urls, reset };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** The requests that reload a page, by the tab that shows it. */
const PAGE_REQUESTS: Record<string, (url: string) => boolean> = {
  dashboard: url => url === '/api/integrations' || url.startsWith('/api/stats/daily') || url === '/api/logs/runs?limit=5',
  logs: url => url.startsWith('/api/logs/runs?limit=200'),
  // Settings renders the health report and loads its maintenance windows beside the shared health refresh.
  settings: url => url === '/api/settings/maintenance/windows',
  migration: url => url === '/api/migration/tasks',
  inbox: url => url === '/api/inbox',
  queue: url => url.startsWith('/api/queue?') || url === '/api/stats/queue-hourly',
};
const pageRequests = (urls: string[]) => urls.filter(url => Object.values(PAGE_REQUESTS).some(match => match(url)));
const ALWAYS = ['/api/health/details', '/api/stats', '/api/stats', '/api/stats', '/api/stats'];

// --- The switch -------------------------------------------------------------------

test('auto-refresh is on by default; only a stored "0" turns it off, and unreadable storage keeps it on', () => {
  assert.equal(dashboard().app.autoRefresh, true);
  assert.equal(dashboard({ stored: '0' }).app.autoRefresh, false);
  for (const stored of ['1', '', 'false', 'off', '00', ' 0', 'null']) assert.equal(dashboard({ stored }).app.autoRefresh, true, JSON.stringify(stored));
  assert.equal(dashboard({ storage: 'throws' }).app.autoRefresh, true);
});

test('setAutoRefresh switches and stores "1" or "0"; a storage error still switches', () => {
  const d = dashboard();
  d.app.setAutoRefresh(false);
  assert.equal(d.app.autoRefresh, false);
  d.app.setAutoRefresh(true);
  assert.equal(d.app.autoRefresh, true);
  assert.deepEqual(d.stored, [['syncHub.autoRefresh', '0'], ['syncHub.autoRefresh', '1']]);

  const broken = dashboard({ storage: 'throws' });
  assert.doesNotThrow(() => broken.app.setAutoRefresh(false));
  assert.equal(broken.app.autoRefresh, false);
});

// --- The 4-second poll and the Queue tick -----------------------------------------

test('with auto-refresh off the poll still sends the stats every tick and health every fourth, and reloads no page', async () => {
  for (const tab of ['dashboard', 'inbox', 'links', 'queue', 'integrations', 'connections', 'migration', 'alerts', 'settings', 'logs']) {
    const d = dashboard({ stored: '0', savedTab: tab });
    await d.app.init();
    await flush();
    assert.deepEqual(d.intervals.map(i => i.ms), tab === 'queue' ? [10000, 4000] : [4000], tab);
    d.server.tasks = [{ id: 't1', status: 'RUNNING' }];
    d.app.migrationTasks = [{ id: 't1', status: 'RUNNING' }];
    d.reset();
    for (let tick = 0; tick < 4; tick++) d.poll();
    if (tab === 'queue') d.queueTick();
    await flush();
    assert.deepEqual(d.urls().sort(), ALWAYS, tab + ': stats and health only');
    assert.ok(d.requests.every(r => r.method === 'GET'));
  }
});

test('with auto-refresh on each page reloads on the poll as before, the Inbox only with health, the Queue page on its own tick', async () => {
  const expected: Record<string, string[]> = {
    dashboard: ['/api/integrations', '/api/stats/daily?days=14', '/api/logs/runs?limit=5'],
    logs: ['/api/logs/runs?limit=200'],
    inbox: ['/api/inbox'],
    settings: ['/api/settings/maintenance/windows'],
  };
  for (const tab of ['dashboard', 'inbox', 'links', 'queue', 'integrations', 'connections', 'alerts', 'settings', 'logs']) {
    const d = dashboard({ savedTab: tab });
    await d.app.init();
    await flush();
    d.reset();
    for (let tick = 0; tick < 3; tick++) d.poll();
    await flush();
    assert.ok(!d.urls().includes('/api/integrations'), tab + ': Overview rules wait for the health tick');
    assert.ok(!d.urls().includes('/api/inbox'), tab + ': the Inbox waits for the health tick');
    d.poll();
    await flush();
    const pages = [...new Set(pageRequests(d.urls()))].sort();
    assert.deepEqual(pages, [...(expected[tab] ?? [])].sort(), tab);
    assert.deepEqual(d.urls().filter(url => !PAGE_REQUESTS[tab]?.(url)).sort(), ALWAYS, tab + ': plus stats and health (Settings shows that health report)');
    if (tab === 'queue') {
      d.reset();
      d.queueTick();
      await flush();
      assert.deepEqual(d.urls().sort(), [
        '/api/queue?status=COMPLETED&limit=1', '/api/queue?status=FAILED&limit=1', '/api/queue?status=PENDING&limit=50&offset=0',
        '/api/queue?status=PROCESSING&limit=1', '/api/stats/queue-hourly',
      ]);
    }
  }
});

test('turning auto-refresh back on resumes the page reloads at the next tick', async () => {
  const d = dashboard({ stored: '0', savedTab: 'queue' });
  await d.app.init();
  await flush();
  d.reset();
  d.queueTick();
  d.poll();
  await flush();
  assert.deepEqual(d.urls(), ['/api/stats']);
  d.app.setAutoRefresh(true);
  d.reset();
  d.queueTick();
  await flush();
  assert.ok(d.urls().includes('/api/stats/queue-hourly'));
  assert.ok(d.urls().includes('/api/queue?status=PENDING&limit=50&offset=0'));
});

// --- Returning to the browser tab -------------------------------------------------

test('showing the browser tab again refreshes the stats, health and the page shown at once, without another timer', async () => {
  const expected: Record<string, string[]> = {
    dashboard: ['/api/integrations', '/api/logs/runs?limit=5', '/api/stats/daily?days=14'],
    logs: ['/api/logs/runs?limit=200'],
    inbox: ['/api/inbox'],
    // A connection changed in another tab: its row, and the access checks shown with it (JFSHD-187).
    connections: ['/api/connections'],
    // A window whose start or end passed meanwhile, or that another operator changed (JFSHD-186).
    settings: ['/api/settings/maintenance/windows'],
    // Returning loads the migration list once even when no migration runs.
    migration: ['/api/migration/tasks'],
    queue: [
      '/api/queue?status=COMPLETED&limit=1', '/api/queue?status=FAILED&limit=1', '/api/queue?status=PENDING&limit=50&offset=0',
      '/api/queue?status=PROCESSING&limit=1', '/api/stats/queue-hourly',
    ],
  };
  for (const tab of ['dashboard', 'inbox', 'links', 'queue', 'integrations', 'connections', 'migration', 'alerts', 'settings', 'logs']) {
    const d = dashboard({ savedTab: tab });
    await d.app.init();
    await flush();
    assert.deepEqual(d.listeners.map(l => l.name), ['visibilitychange'], tab + ': one listener');
    const intervals = d.intervals.length;
    const returned = d.listeners[0].fn;

    d.document.hidden = true;
    d.reset();
    returned();
    await flush();
    assert.deepEqual(d.urls(), [], tab + ': nothing while hidden');

    d.document.hidden = false;
    returned();
    await flush();
    assert.deepEqual(d.urls().filter(url => url !== '/api/stats' && url !== '/api/health/details').sort(), [...(expected[tab] ?? [])].sort(), tab);
    assert.equal(d.urls().filter(url => url === '/api/stats').length, 1, tab);
    assert.equal(d.urls().filter(url => url === '/api/health/details').length, 1, tab + ': one health request, also on Settings');
    assert.equal(d.intervals.length, intervals, tab + ': no new timer');
    assert.ok(d.requests.every(r => r.method === 'GET'));

    d.app.setAutoRefresh(false);
    d.reset();
    returned();
    await flush();
    assert.deepEqual(d.urls().sort(), ['/api/health/details', '/api/stats'], tab + ': only stats and health while off');

    d.app.loggingOut = true;
    d.reset();
    returned();
    await flush();
    assert.deepEqual(d.urls(), [], tab + ': nothing while logging out');
  }
});

test('neither the return refresh nor the poll sends anything while the dashboard is going to the login page', async () => {
  const d = dashboard({ savedTab: 'logs' });
  // A client that answered a 401 and is redirecting (createApiClient's `redirecting`).
  const app = d.context.syncApp({ request: (url: string, init?: unknown) => d.context.apiRequest(url, init), redirectToLogin: () => {}, redirecting: true });
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = (fn: () => void) => fn();
  app.$watch = () => {};
  await app.init();
  await flush();
  assert.deepEqual(d.listeners.map(l => l.name), ['visibilitychange']);
  d.reset();
  d.listeners[0].fn();
  app.pollTick();
  await flush();
  assert.deepEqual(d.urls(), []);
});

test('the return refresh leaves the Queue page alone while one of its loads runs', async () => {
  const d = dashboard({ savedTab: 'queue' });
  await d.app.init();
  await flush();
  d.app.queueInFlight = true;
  d.reset();
  d.listeners[0].fn();
  await flush();
  assert.deepEqual(d.urls().sort(), ['/api/health/details', '/api/stats']);
});

test('without document.addEventListener init still starts the one poll and registers nothing', async () => {
  const d = dashboard({ listeners: false, savedTab: 'logs' });
  await d.app.init();
  await flush();
  assert.deepEqual(d.intervals.map(i => i.ms), [4000]);
  assert.deepEqual(d.listeners, []);
  d.reset();
  d.poll();
  await flush();
  assert.ok(d.urls().includes('/api/stats'));
  assert.ok(d.urls().some(url => url.startsWith('/api/logs/runs?limit=200')));
});

// --- Bulk migration ---------------------------------------------------------------

test('Bulk migration reloads on the poll only while a migration is queued, running, pausing or cancelling, in the list or in the open details', async () => {
  const d = dashboard({ savedTab: 'migration' });
  await d.app.init();
  await flush();
  const migrationRequests = () => d.urls().filter(url => url === '/api/migration/tasks').length;

  d.app.migrationTasks = [{ id: 'a', status: 'COMPLETED' }, { id: 'b', status: 'FAILED' }, { id: 'c', status: 'CANCELLED' }, { id: 'd', status: 'PAUSED' }];
  assert.equal(d.app.migrationInProgress, false);
  d.reset();
  for (let tick = 0; tick < 4; tick++) d.poll();
  await flush();
  assert.equal(migrationRequests(), 0, 'finished tasks only: no reload');

  for (const status of ['RUNNING', 'PAUSING', 'QUEUED', 'CANCELLING']) {
    d.server.tasks = [{ id: 'r', status }];
    d.app.migrationTasks = [{ id: 'r', status }, { id: 'a', status: 'COMPLETED' }];
    assert.equal(d.app.migrationInProgress, true, status);
    d.reset();
    d.poll();
    await flush();
    assert.equal(migrationRequests(), 1, status + ': reloads');
  }

  // The answer says the migration finished: the following ticks stop.
  d.server.tasks = [{ id: 'r', status: 'COMPLETED' }];
  d.poll();
  await flush();
  assert.equal(d.app.migrationInProgress, false);
  d.reset();
  d.poll();
  d.poll();
  await flush();
  assert.equal(migrationRequests(), 0, 'stops once it finished');

  // The details dialog shows a running task the list does not hold.
  d.app.migrationTasks = [];
  d.app.selectedMigrationTask = { id: 'x', status: 'RUNNING' };
  d.app.migrationDetailsModalOpen = false;
  assert.equal(d.app.migrationInProgress, false);
  d.app.migrationDetailsModalOpen = true;
  assert.equal(d.app.migrationInProgress, true);
  d.reset();
  d.poll();
  await flush();
  assert.equal(migrationRequests(), 1, 'reloads for the open details');
  d.app.selectedMigrationTask = { id: 'x', status: 'CANCELLING' };
  assert.equal(d.app.migrationInProgress, true, 'a cancelling task in the open details');
  d.app.selectedMigrationTask = { id: 'x', status: 'COMPLETED' };
  assert.equal(d.app.migrationInProgress, false);

  // Another tab never reloads the list, even while a migration runs.
  d.app.migrationTasks = [{ id: 'r', status: 'RUNNING' }];
  d.app.tab = 'dashboard';
  d.reset();
  d.poll();
  await flush();
  assert.equal(migrationRequests(), 0, 'not on another tab');
});

test('with auto-refresh off, entering the Dashboard or Settings tab still loads it once', async () => {
  const d = dashboard({ stored: '0', savedTab: 'integrations' });
  await d.app.init();
  await flush();
  for (const tab of ['dashboard', 'settings']) {
    d.reset();
    d.app.tab = tab;
    d.watchers.tab(tab, 'integrations');
    await flush();
    const loaded = d.urls().filter(PAGE_REQUESTS[tab] ?? (() => false));
    if (tab === 'dashboard') {
      assert.ok(loaded.includes('/api/logs/runs?limit=5'), 'recent activity');
      assert.ok(loaded.some(url => url.startsWith('/api/stats/daily')), 'daily charts');
    } else assert.deepEqual(d.urls(), ['/api/health/details', '/api/settings/maintenance/windows'], 'Settings loads the health report and the windows it shows, once');
    d.reset();
    d.poll();
    await flush();
    assert.deepEqual(pageRequests(d.urls()), [], tab + ': the poll still reloads nothing while off');
  }
});

test('entering the Bulk migration tab loads the list once; start, cancel, delete and clear still reload it', async () => {
  const d = dashboard({ savedTab: 'dashboard' });
  await d.app.init();
  await flush();
  d.reset();
  d.app.tab = 'migration';
  d.watchers.tab('migration', 'dashboard');
  await flush();
  assert.deepEqual(d.urls().filter(url => url.startsWith('/api/migration')), ['/api/migration/tasks']);
  d.reset();
  d.watchers.tab('logs', 'migration');
  await flush();
  assert.ok(!d.urls().includes('/api/migration/tasks'), 'leaving does not load it');

  d.app.tab = 'migration';
  d.app.askConfirm = async () => true;
  d.app.migrationForm = { integrationId: 'i1', direction: 'JIRA_TO_FRESH', query: '' };
  d.server.tasks = [{ id: 'm1', status: 'RUNNING' }];
  d.reset();
  await d.app.startMigration();
  assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), ['POST /api/migration/start', 'GET /api/migration/tasks']);
  assert.equal(d.app.migrationInProgress, true, 'the started migration keeps the list refreshing');
  for (const [action, call] of [
    ['POST /api/migration/cancel/m1', () => d.app.cancelMigration('m1')],
    ['DELETE /api/migration/tasks/m1', () => d.app.deleteMigrationTask('m1')],
    ['POST /api/migration/clear', () => d.app.clearMigrationHistory()],
  ] as const) {
    d.reset();
    await call();
    assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), [action, 'GET /api/migration/tasks']);
  }
});

// --- Markup -----------------------------------------------------------------------

test('one shared switch controls live pages and explicit refresh loads the current page even while off', () => {
  const { app } = dashboard({ stored: '0' });
  const targets: Record<string, string[]> = {
    dashboard: ['fetchStats', 'fetchHealth', 'fetchIntegrations', 'fetchConnections', 'fetchDailyStats', 'fetchRecentRuns'],
    inbox: ['fetchInbox'],
    queue: ['fetchQueue', 'fetchQueueHours'],
    migration: ['fetchMigrationTasks'],
    logs: ['fetchLogs'],
    settings: ['fetchHealth', 'fetchMaintenanceWindows'],
  };
  const shared = dashboardHtml.slice(dashboardHtml.indexOf('<!-- Shared page heading'), dashboardHtml.indexOf('<!-- TAB 1:'));
  assert.equal([...dashboardHtml.matchAll(/setAutoRefresh\(/g)].length, 1);
  assert.match(shared, /:checked="autoRefresh" @change="setAutoRefresh\(\$event.target.checked\)"/);
  assert.match(shared, /@click="refreshCurrentPage\(\)"/);
  assert.match(shared, /The Inbox badge, health and the maintenance banner refresh either way\./);
  const tabs = shared.match(/x-show="\[([^\]]+)\]\.includes\(tab\)"/);
  assert.ok(tabs);
  const shown = tabs[1].split(',').map(t => t.trim().slice(1, -1));
  assert.deepEqual(shown, Object.keys(targets));
  const calls: string[] = [];
  for (const name of Object.values(targets).flat()) app[name] = () => calls.push(name);
  for (const { id } of app.navItems) {
    app.tab = id;
    app.refreshCurrentPage();
    assert.deepEqual(calls.splice(0), targets[id] ?? [], id);
  }
  assert.equal(app.autoRefresh, false);
});
