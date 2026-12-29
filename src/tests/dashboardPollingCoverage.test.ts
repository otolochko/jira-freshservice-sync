import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// Polling coverage on the dashboard (JFSHD-171): Settings -> Scheduled sync renders health.polling (the coverage
// badge, the last cycle and its scan result, the checkpoint, the two linked-pair check groups), the Sync rules row
// shows a 'catching up' marker and ruleStateOf says 'Catching up'.

const NOW = '2026-12-10T12:00:00Z';

function dashboard() {
  const requests: string[] = [];
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {}, scrollTo: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string) => {
    requests.push(url);
    const data = url === '/api/health/details' ? { status: 'ok', problems: [], polling: [], rateLimits: [] } : { success: true, runs: [], jobs: [], total: 0 };
    return { ok: true, status: 200, json: async () => data, text: async () => '{}', headers: { get: () => null } };
  };
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = (fn: () => void) => fn();
  app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  return { app, context, requests, watchers };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const sweep = (state: string, lastAt: string | null = null) => ({ state, lastAt });
const polled = (direction: string, over: Record<string, unknown> = {}) => ({
  integrationId: 'a', name: 'Support', direction, lastCompletedAt: NOW, lastError: null, nextRunAt: NOW, stale: false,
  cursor: '2026-12-10T11:58:00Z', lastScan: 'FULL', coverage: 'CURRENT', activeSweep: sweep('DONE', NOW), closedSweep: sweep('NEVER'), ...over,
});
const report = (polling: unknown[], extra: Record<string, unknown> = {}) => ({
  status: 'ok', checkedAt: NOW, polling, rateLimits: [], problems: [], maintenance: { paused: false, since: null, resumedAt: null }, ...extra,
});
const rule = { id: 'a', name: 'Support', enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'j', freshConnectionId: 'f' };

// --- Texts ---

test('the badge of every coverage has its label and tone', () => {
  const { app } = dashboard();
  const labels = {
    OFF: 'Not polled', PAUSED: 'Paused', OUTSIDE_SCHEDULE: 'Outside operating hours', FAILED: 'Failed', OVERDUE: 'Overdue',
    RATE_LIMITED: 'Rate limited', INITIAL: 'Waiting for first check', CATCHING_UP: 'Catching up', CURRENT: 'Up to date',
  };
  for (const [coverage, label] of Object.entries(labels)) assert.equal(app.pollingCoverageLabel(coverage), label, coverage);
  const rose = 'bg-rose-500/10 text-rose-400 border-rose-500/20';
  const amber = 'bg-amber-500/10 text-amber-400 border-amber-500/20';
  const emerald = 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
  const slate = 'bg-slate-800 text-slate-300 border-slate-700';
  const tones: Record<string, string> = {
    FAILED: rose, OVERDUE: amber, RATE_LIMITED: amber, CATCHING_UP: amber, CURRENT: emerald,
    OFF: slate, PAUSED: slate, OUTSIDE_SCHEDULE: slate, INITIAL: slate,
  };
  assert.deepEqual(Object.keys(tones).sort(), Object.keys(labels).sort());
  for (const [coverage, tone] of Object.entries(tones)) assert.equal(app.pollingCoverageTone(coverage), tone, coverage);
});

test('the row title names the rule and the direction, and falls back to the rule id', () => {
  const { app } = dashboard();
  assert.equal(app.pollingRowTitle(polled('JIRA_TO_FRESH')), 'Support · Jira → Freshworks');
  assert.equal(app.pollingRowTitle(polled('FRESH_TO_JIRA')), 'Support · Freshworks → Jira');
  assert.equal(app.pollingRowTitle(polled('FRESH_TO_JIRA', { name: '' })), 'a · Freshworks → Jira');
});

test('the last cycle line tells a full scan, a partial scan, an unrecorded scan and no cycle', () => {
  const { app } = dashboard();
  const date = app.formatDate(NOW);
  assert.equal(app.pollingScanText(polled('JIRA_TO_FRESH')), 'Last cycle completed ' + date + ' · full scan');
  assert.equal(app.pollingScanText(polled('FRESH_TO_JIRA', { lastScan: 'PARTIAL' })),
    'Last cycle completed ' + date + ' · partial scan: stopped at a Freshworks page, time or rate limit; the next cycle continues from the checkpoint');
  assert.equal(app.pollingScanText(polled('FRESH_TO_JIRA', { lastScan: null })), 'Last cycle completed ' + date + ' · scan result not recorded yet');
  assert.equal(app.pollingScanText(polled('FRESH_TO_JIRA', { lastCompletedAt: null, lastScan: null })), 'No completed cycle yet');
});

test('the checkpoint line tells where discovery starts, how far it is queued, and that none is set', () => {
  const { app } = dashboard();
  const cursor = app.formatDate('2026-12-10T11:58:00Z');
  assert.equal(app.pollingCheckpointText(polled('JIRA_TO_FRESH')), 'Changes discovered and queued up to ' + cursor);
  assert.equal(app.pollingCheckpointText(polled('JIRA_TO_FRESH', { lastCompletedAt: null, lastScan: null })), 'Discovery starts from ' + cursor);
  assert.equal(app.pollingCheckpointText(polled('JIRA_TO_FRESH', { cursor: null, lastCompletedAt: null, lastScan: null })), 'Checkpoint: not set yet');
  assert.equal(app.pollingCheckpointText(polled('JIRA_TO_FRESH', { cursor: null })), 'Checkpoint: not set yet');
});

test('a linked-pair check group reads off, never queued, last queued, or deferred with or without a last time', () => {
  const { app } = dashboard();
  const date = app.formatDate(NOW);
  assert.equal(app.pollingSweepText(sweep('OFF')), 'checks off');
  assert.equal(app.pollingSweepText(sweep('NEVER')), 'not queued for a check yet');
  assert.equal(app.pollingSweepText(sweep('DONE', NOW)), 'last queued for a check ' + date);
  assert.equal(app.pollingSweepText(sweep('DEFERRED', NOW)), 'deferred until discovery completes a full scan (last queued ' + date + ')');
  assert.equal(app.pollingSweepText(sweep('DEFERRED')), 'deferred until discovery completes a full scan (never queued)');
  // A deferral shows no run time of its own: nothing but the last time the group was really queued.
  assert.ok(!app.pollingSweepText(sweep('DEFERRED')).includes(date));
});

// --- Markup ---

/** The markup of the Scheduled sync card. */
const card = html.slice(html.indexOf('<!-- Automatic polling status -->'), html.indexOf('<!-- Data retention -->'));

/** Evaluates one markup expression the way Alpine's `with` scopes do. */
function evaluate(app: any, context: vm.Context, expression: string, scope: Record<string, unknown> = {}): unknown {
  context.app = app;
  context.scope = scope;
  return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
}

test('markup: the card intro explains discovery, the queue write before the checkpoint, and delivery', () => {
  const intro = card.match(/<p class="text-xs text-slate-400">(Enabled rules check[^<]*)<\/p>/)![1];
  assert.ok(intro.includes('Discovery finds changed records and writes them to the queue, and only then moves the checkpoint'));
  assert.ok(intro.includes('delivery to the other side happens later, when the queue worker runs those jobs (see Queue)'));
  assert.ok(intro.includes('First activation checks the last five minutes; use Bulk migration for older unlinked tickets.'));
  assert.ok(intro.includes('A partial scan (a Freshworks page, time or rate limit) moves the checkpoint only to the last ticket it read and continues at once, or when the rate limit ends; linked-pair checks wait until it has caught up.'));
});

test('markup: the empty text shows only once a readable health report holds no polling row; an error report says the status cannot be read', () => {
  const { app, context } = dashboard();
  const show = card.match(/<p x-show="([^"]*)"[^>]*>Polling starts once/)![1].replace(/&amp;/g, '&');
  assert.equal(!!evaluate(app, context, show), false, 'before the first health report');
  app.health = report([]);
  assert.equal(!!evaluate(app, context, show), true);
  app.health = report([polled('JIRA_TO_FRESH')]);
  assert.equal(!!evaluate(app, context, show), false);
  // The 503 report of an unresponsive database has no polling rows: the card says it cannot read them instead.
  app.health = report([], { status: 'error' });
  assert.equal(!!evaluate(app, context, show), false, 'not on an error report');
  const unreadable = card.match(/<p x-show="([^"]*)"[^>]*>The polling status cannot be read/)![1].replace(/&amp;/g, '&');
  assert.equal(!!evaluate(app, context, unreadable), true);
  app.health = report([]);
  assert.equal(!!evaluate(app, context, unreadable), false);
});

test('markup: one row per health.polling entry, in report order, with the texts of the part methods', () => {
  const { app, context } = dashboard();
  const list = card.match(/<template x-for="row in \(([^"]*)\)"/)![1];
  assert.equal(JSON.stringify(evaluate(app, context, list)), '[]', 'no rows before the first health report');
  const rows = [polled('FRESH_TO_JIRA', { coverage: 'CATCHING_UP', lastScan: 'PARTIAL' }), polled('JIRA_TO_FRESH', { integrationId: 'b', name: 'Other' })];
  app.health = report(rows);
  assert.deepEqual(plain(evaluate(app, context, list)).map((r: any) => r.integrationId + ':' + r.direction), ['a:FRESH_TO_JIRA', 'b:JIRA_TO_FRESH']);

  const row = rows[0];
  const text = (label: string) => {
    const expression = card.match(new RegExp('x-text="(' + label + '[^"]*)"'))![1];
    return evaluate(app, context, expression, { row });
  };
  assert.equal(text('pollingScanText'), app.pollingScanText(row));
  assert.equal(text('pollingCheckpointText'), app.pollingCheckpointText(row));
  assert.equal(text("'Active pairs: '"), 'Active pairs: last queued for a check ' + app.formatDate(NOW));
  assert.equal(text("'Closed pairs: '"), 'Closed pairs: not queued for a check yet');
  assert.equal(text('pollingCoverageLabel'), 'Catching up');
  assert.ok(card.includes(':class="pollingCoverageTone(row.coverage)"'));
  // The error stays visible for every coverage, also OFF and PAUSED.
  assert.match(card, /<p class="text-rose-400 break-words" x-show="row.lastError" x-text="row.lastError"><\/p>/);
});

test('markup: the Sync rules row has an amber catching up marker bound to catchingUp and catchingUpTitle', () => {
  const marker = html.match(/<span x-show="rulePolling\(item\)\.catchingUp"[^>]*>/)![0];
  assert.ok(marker.includes('text-amber-400'));
  assert.ok(marker.includes(':title="rulePolling(item).catchingUpTitle"'));
  assert.ok(html.includes('</i> catching up\n'));
  assert.ok(html.includes('<span x-show="rulePolling(item).failed"'), 'the failed marker stays');
});

// --- The Sync rules row ---

test('rulePolling: catching up only for an enabled, connected rule with a polled direction whose coverage is CATCHING_UP', () => {
  const { app } = dashboard();
  const earlier = '2026-12-10T11:00:00Z';
  const later = '2026-12-10T11:30:00Z';
  app.health = report([
    polled('JIRA_TO_FRESH', { coverage: 'CATCHING_UP', cursor: later }),
    polled('FRESH_TO_JIRA', { coverage: 'CATCHING_UP', cursor: earlier }),
  ]);
  const behind = app.rulePolling(rule);
  assert.equal(behind.catchingUp, true);
  assert.equal(behind.catchingUpTitle, 'Discovery is catching up: changes are discovered up to ' + app.formatDate(earlier) + '; the next cycle continues from there',
    'names the earliest checkpoint of the rows catching up');

  app.health = report([polled('JIRA_TO_FRESH'), polled('FRESH_TO_JIRA')]);
  assert.deepEqual([app.rulePolling(rule).catchingUp, app.rulePolling(rule).catchingUpTitle], [false, '']);
  app.health = report([polled('JIRA_TO_FRESH', { coverage: 'FAILED' }), polled('FRESH_TO_JIRA', { coverage: 'OFF', lastScan: 'PARTIAL' })]);
  assert.equal(app.rulePolling(rule).catchingUp, false, 'only the CATCHING_UP coverage counts');

  app.health = report([polled('JIRA_TO_FRESH', { coverage: 'CATCHING_UP' })]);
  assert.equal(app.rulePolling({ ...rule, enabled: false }).catchingUp, false, 'a disabled rule');
  assert.equal(app.rulePolling({ ...rule, jiraConnectionId: null }).catchingUp, false, 'no Jira connection');
  assert.equal(app.rulePolling({ ...rule, freshConnectionId: '' }).catchingUp, false, 'no Freshworks connection');
  assert.equal(app.rulePolling({ ...rule, id: 'other' }).catchingUp, false, 'the rows of another rule');
  assert.equal(app.rulePolling(rule).catchingUp, true);
});

test('rulePolling: a row of a direction the rule no longer polls does not mark it as catching up', () => {
  const { app } = dashboard();
  app.health = report([polled('JIRA_TO_FRESH'), polled('FRESH_TO_JIRA', { coverage: 'CATCHING_UP' })]);
  assert.equal(app.rulePolling({ ...rule, direction: 'JIRA_TO_FRESH' }).catchingUp, false, 'the dropped direction keeps its old row');
  assert.equal(app.rulePolling({ ...rule, direction: 'FRESH_TO_JIRA' }).catchingUp, true);
  assert.equal(app.rulePolling(rule).catchingUp, true);
});

test('rulePolling: before the first health report nothing is catching up', () => {
  const { app } = dashboard();
  assert.deepEqual([app.rulePolling(rule).catchingUp, app.rulePolling(rule).catchingUpTitle], [false, '']);
});

// --- ruleStateOf ---

test('ruleStateOf: Catching up has priority 2, so the map attention filter (priority 1 or lower) leaves it out', () => {
  const { app } = dashboard();
  app.integrations = [rule];
  app.health = report([polled('JIRA_TO_FRESH'), polled('FRESH_TO_JIRA', { coverage: 'CATCHING_UP', lastScan: 'PARTIAL' })]);
  assert.deepEqual(plain(app.ruleStateOf(rule)), { label: 'Catching up', priority: 2 });
  app.ruleStateFilter = 'attention';
  assert.deepEqual(plain(app.filteredIntegrations).map((r: any) => r.id), []);
  app.ruleStateFilter = 'all';
  assert.deepEqual(plain(app.filteredIntegrations).map((r: any) => r.id), ['a']);
});

test('ruleStateOf: Poll failed, Poll overdue and Rate limited win over Catching up; Catching up wins over Awaiting poll and Healthy', () => {
  const { app } = dashboard();
  app.integrations = [rule];
  const catching = polled('FRESH_TO_JIRA', { coverage: 'CATCHING_UP', lastScan: 'PARTIAL' });
  const label = () => app.ruleStateOf(rule).label;

  app.health = report([polled('JIRA_TO_FRESH'), catching]);
  assert.equal(label(), 'Catching up');
  app.health = report([polled('JIRA_TO_FRESH', { lastCompletedAt: null, coverage: 'INITIAL' }), catching]);
  assert.equal(label(), 'Catching up', 'ahead of Awaiting poll');

  app.health = report([polled('JIRA_TO_FRESH'), catching], { rateLimits: [{ connectionId: 'f', pausedUntil: '2026-12-10T12:05:00Z' }] });
  assert.equal(label(), 'Rate limited');
  app.health = report([polled('JIRA_TO_FRESH', { lastError: 'HTTP 500' }), catching]);
  assert.equal(label(), 'Poll failed');
  app.health = report([polled('JIRA_TO_FRESH', { stale: true }), catching]);
  assert.equal(label(), 'Poll overdue');

  app.health = report([polled('JIRA_TO_FRESH'), catching], { maintenance: { paused: true, since: NOW, resumedAt: null } });
  assert.equal(label(), 'Maintenance', 'a pause is not reported as catching up');
  assert.equal(app.ruleStateOf({ ...rule, enabled: false }).label, 'Disabled');
});

// --- Requests ---

test('Settings loads the health report it shows: entering the tab and Refresh request /api/health/details', async () => {
  const d = dashboard();
  d.app.tab = 'dashboard';
  await d.app.init();
  await flush();
  d.requests.length = 0;
  d.app.tab = 'settings';
  d.watchers.tab('settings', 'dashboard');
  await flush();
  assert.deepEqual(d.requests, ['/api/health/details', '/api/settings/maintenance/windows']);

  d.requests.length = 0;
  d.app.refreshCurrentPage();
  await flush();
  assert.deepEqual(d.requests, ['/api/health/details', '/api/settings/maintenance/windows']);
  assert.ok(!d.requests.includes('/api/polling/status'), 'the polling status route is left to API clients');
});

test('Settings no longer keeps its own polling list, and init loads health once', async () => {
  const d = dashboard();
  for (const removed of ['pollingStates', 'fetchPollingStatus', 'pollingStateTitle']) assert.ok(!(removed in d.app), removed);
  await d.app.init();
  await flush();
  assert.equal(d.requests.filter(url => url === '/api/health/details').length, 1);
  assert.ok(!d.requests.includes('/api/polling/status'));
});
