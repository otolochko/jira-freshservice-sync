import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// JFSHD-175: the Queue page explains each Pending job (rule, priority, what holds it, last deferral, earliest claim time)
// and filters the list on the server. These tests pin the texts of the part methods, the requests the filters make and
// the markup bindings.

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => 'dashboard', setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console: { ...console, error: () => {} },
    setInterval: () => {},
    clearInterval: () => {},
  });
  const app = loadSyncApp(context);
  // The Local/UTC switch: UTC, so the texts do not depend on the machine's zone.
  app.timeZone = 'utc';
  return { app, context };
}

const jsonRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));

function job(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'j1', type: 'POLL_SYNC', status: 'PENDING', attempts: 0, maxAttempts: 5, lastError: null,
    scheduledAt: '2026-12-18T10:00:00.000Z', createdAt: '2026-12-18T09:00:00.000Z', updatedAt: '2026-12-18T09:00:00.000Z',
    entity: 'SD-1', integrationId: 'r1', rule: { name: 'Support', enabled: true, unreadable: false }, tier: 'DISCOVERY',
    lastDeferral: null, jiraUrl: null, freshUrl: null,
    wait: { holds: [], ready: true, notBefore: '2026-12-18T10:00:00.000Z', nextWindow: false },
    ...overrides,
  };
}

const hold = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, until: '2026-12-18T12:30:00.000Z', ...extra });
const at = (app: any, iso: string) => app.queueDate(iso);

test('labels, dots and texts of every hold kind', () => {
  const { app } = dashboard();
  const j = job({ attempts: 2, maxAttempts: 5 });
  const until = at(app, '2026-12-18T12:30:00.000Z');
  assert.ok(until.length > 0);
  const cases: Array<[any, string, string, string]> = [
    [hold('MAINTENANCE', { until: null, fix: 'SETTINGS' }), 'Maintenance pause', 'bg-amber-400', 'Waits until sync is resumed in Settings'],
    [hold('SCHEDULE', { detail: 'Outside working hours; opens Monday 09:00 (Europe/Kyiv)' }), 'Operating schedule', 'bg-amber-400', 'Outside working hours; opens Monday 09:00 (Europe/Kyiv)'],
    [hold('SCHEDULE'), 'Operating schedule', 'bg-amber-400', "Postponed by the rule's operating schedule until " + until],
    [hold('RATE_LIMIT', { detail: 'Acme Jira' }), 'Provider rate limit', 'bg-amber-400', 'Paused for Acme Jira until ' + until],
    [hold('RATE_LIMIT'), 'Provider rate limit', 'bg-amber-400', "Parked until its site's rate-limit pause ends at " + until],
    [hold('CONNECTION', { until: null, detail: 'Jira or Freshworks connection is unavailable', fix: 'CONNECTIONS' }), 'Connection unavailable', 'bg-rose-400', 'Jira or Freshworks connection is unavailable. Checked again every minute'],
    [hold('CONNECTION'), 'Connection unavailable', 'bg-rose-400', 'Checks its connections again at ' + until],
    [hold('RECORD_BUSY', { until: null }), 'Record busy', 'bg-amber-400', 'Another sync of the same record is running; waits until it ends'],
    [hold('RECORD_BUSY'), 'Record busy', 'bg-amber-400', 'Another sync held the record; checks again at ' + until],
    [hold('RETRY'), 'Retry after an error', 'bg-rose-400', 'Attempt 2 of 5 failed; next try at ' + until],
    [hold('DELAY'), 'Scheduled for later', 'bg-amber-400', 'Waits until ' + until],
  ];
  for (const [h, label, dot, text] of cases) {
    assert.equal(app.queueHoldLabel(h), label, h.kind);
    assert.equal(app.queueHoldDot(h), dot, h.kind);
    assert.equal(app.queueHoldText(h, j), text, h.kind + ' ' + (h.detail ?? ''));
  }
  // An outage or authentication error retries up to its budget (12), not the job's maxAttempts.
  const outage = job({ attempts: 6, maxAttempts: 5, retryBudget: 12 });
  assert.equal(app.queueAttemptLimit(outage), 12);
  assert.equal(app.queueHoldText(hold('RETRY'), outage), 'Attempt 6 of 12 failed; next try at ' + until);
  assert.equal(app.queueAttemptLimit(job({ maxAttempts: 3, retryBudget: null })), 3, 'before a first retry the limit is maxAttempts');
});

test('hold buttons: labels by kind and fix, navigation only, nothing is sent, nothing opens over a dialog', () => {
  const { app, context } = dashboard();
  const requests: string[] = [];
  context.apiRequest = async (url: string) => { requests.push(url); return jsonRes({}); };
  assert.equal(app.queueHoldButtonLabel(hold('MAINTENANCE', { until: null, fix: 'SETTINGS' })), 'Open Settings');
  assert.equal(app.queueHoldButtonLabel(hold('CONNECTION', { until: null, detail: 'No Jira/Freshworks connection assigned', fix: 'RULE' })), 'Edit rule');
  assert.equal(app.queueHoldButtonLabel(hold('CONNECTION', { until: null, detail: 'x', fix: 'CONNECTIONS' })), 'Open Connections');
  assert.equal(app.queueHoldButtonLabel(hold('CONNECTION')), '', 'a stored-only connection hold has no button');
  for (const kind of ['SCHEDULE', 'RATE_LIMIT', 'RECORD_BUSY', 'RETRY', 'DELAY']) assert.equal(app.queueHoldButtonLabel(hold(kind)), '', kind);

  const opened: unknown[] = [];
  app.openWizardEdit = (rule: unknown) => opened.push(rule);
  const rule = { id: 'r1', name: 'Support' };
  app.integrations = [rule];
  const j = job();
  app.tab = 'queue';
  app.openQueueHold(hold('MAINTENANCE', { until: null, fix: 'SETTINGS' }), j);
  assert.equal(app.tab, 'settings');
  app.tab = 'queue';
  app.openQueueHold(hold('CONNECTION', { until: null, detail: 'x', fix: 'CONNECTIONS' }), j);
  assert.equal(app.tab, 'connections');
  app.tab = 'queue';
  app.openQueueHold(hold('CONNECTION', { until: null, detail: 'x', fix: 'RULE' }), j);
  assert.deepEqual(opened, [rule]);
  assert.equal(app.tab, 'queue');
  app.openQueueHold(hold('CONNECTION', { until: null, detail: 'x', fix: 'RULE' }), job({ integrationId: 'gone' }));
  assert.equal(app.tab, 'integrations', 'a rule that is not loaded: the Sync rules tab');
  app.openQueueHold(hold('SCHEDULE'), j);
  assert.equal(app.tab, 'integrations', 'a hold without a button does nothing');

  for (const open of ['wizardOpen', 'connectionModalOpen', 'fieldSettingsModalOpen', 'importModalOpen', 'csvLinkOpen', 'previewModalOpen', 'routingModalOpen', 'migrationDetailsModalOpen']) {
    app.tab = 'queue';
    opened.length = 0;
    app[open] = true;
    app.openQueueHold(hold('MAINTENANCE', { until: null, fix: 'SETTINGS' }), j);
    app.openQueueHold(hold('CONNECTION', { until: null, detail: 'x', fix: 'RULE' }), j);
    assert.equal(app.tab, 'queue', open);
    assert.deepEqual(opened, [], open);
    app[open] = false;
  }
  for (const dialog of ['confirmDialog', 'diagnosticDialog']) {
    app.$refs = { [dialog]: { open: true } };
    app.openQueueHold(hold('MAINTENANCE', { until: null, fix: 'SETTINGS' }), j);
    assert.equal(app.tab, 'queue', dialog);
  }
  assert.deepEqual(requests, []);
});

test('Ready, Not before and the last deferral line', () => {
  const { app } = dashboard();
  const ready = job();
  assert.equal(app.queueWaitReady(ready), true);
  assert.equal(app.queueNotBeforeText(ready), 'Now');
  assert.equal(app.queueNotBeforeNote(ready), '');
  assert.equal(app.queueNotBeforeTitle(ready), '');
  assert.deepEqual(plain(app.queueHoldsOf(ready)), []);

  const unknown = job({ wait: { holds: [hold('MAINTENANCE', { until: null, fix: 'SETTINGS' })], ready: false, notBefore: null, nextWindow: false } });
  assert.equal(app.queueWaitReady(unknown), false);
  assert.equal(app.queueNotBeforeText(unknown), 'Not known');
  assert.equal(app.queueNotBeforeTitle(unknown), 'Ends when the condition under Waiting for is resolved');
  assert.equal(app.queueHoldsOf(unknown).length, 1);

  const known = job({ wait: { holds: [hold('DELAY')], ready: false, notBefore: '2026-12-18T12:30:00.000Z', nextWindow: false } });
  assert.equal(app.queueNotBeforeText(known), at(app, '2026-12-18T12:30:00.000Z'));
  assert.equal(app.queueNotBeforeNote(known), '');
  assert.equal(app.queueNotBeforeTitle(known), '');

  const window = job({ wait: { holds: [hold('SCHEDULE')], ready: false, notBefore: '2026-12-21T07:00:00.000Z', nextWindow: true } });
  assert.equal(app.queueNotBeforeText(window), at(app, '2026-12-21T07:00:00.000Z'));
  assert.equal(app.queueNotBeforeNote(window), 'Next working window');

  assert.equal(app.queueDeferralText(ready), '');
  const deferred = job({ lastDeferral: { reason: 'Waiting for another sync of the same record', at: '2026-12-18T09:30:00.000Z' } });
  assert.equal(app.queueDeferralText(deferred), 'Last deferred ' + at(app, '2026-12-18T09:30:00.000Z') + ': Waiting for another sync of the same record');

  const noWait = job({ status: 'COMPLETED', wait: undefined });
  assert.deepEqual(plain(app.queueHoldsOf(noWait)), []);
  assert.equal(app.queueWaitReady(noWait), false);
});

test('rule name, its muted line and the priority label', () => {
  const { app } = dashboard();
  assert.equal(app.queueRuleName(job()), 'Support');
  assert.equal(app.queueRuleNote(job()), '');
  assert.equal(app.queueRuleName(job({ rule: null })), '—');
  assert.equal(app.queueRuleNote(job({ rule: null })), '');
  assert.equal(app.queueRuleNote(job({ rule: { name: 'Support', enabled: false, unreadable: false } })), 'Off: the job ends without syncing when it runs');
  assert.equal(app.queueRuleNote(job({ status: 'FAILED', rule: { name: 'Support', enabled: false, unreadable: false } })), 'Off');
  assert.equal(app.queueRuleNote(job({ rule: { name: 'Broken', enabled: false, unreadable: true } })), 'Configuration cannot be read');
  for (const [tier, label] of [['MANUAL', 'Manual'], ['DISCOVERY', 'Discovery'], ['RESYNC', 'Resync'], ['SWEEP', 'Sweep'], [null, '—']]) {
    assert.equal(app.queueTierLabel(job({ tier })), label);
  }
});

test('the rule filter lists every rule, and keeps a selected id nobody has as Deleted rule', () => {
  const { app } = dashboard();
  app.integrations = [{ id: 'r1', name: 'Support' }, { id: 'r2', name: 'HR' }];
  app.invalidIntegrations = [{ id: 'r3', name: 'Broken' }];
  assert.deepEqual(plain(app.queueRuleOptions()), [{ id: 'r1', name: 'Support' }, { id: 'r2', name: 'HR' }, { id: 'r3', name: 'Broken' }]);
  app.queueRule = 'r3';
  assert.equal(app.queueRuleOptions().length, 3);
  app.queueRule = 'gone';
  assert.deepEqual(plain(app.queueRuleOptions()).at(-1), { id: 'gone', name: 'Deleted rule' });
  assert.equal(app.queueRuleOptions().length, 4);
});

test('the empty-row colspan follows the visible columns of each status', () => {
  const { app } = dashboard();
  const counts: Record<string, number> = {};
  for (const status of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) { app.queueStatus = status; counts[status] = app.queueColspan(); }
  assert.deepEqual({ ...counts }, { PENDING: 8, PROCESSING: 7, COMPLETED: 7, FAILED: 8 });
  // The same count as the header cells the markup shows for that status.
  const head = html.slice(html.indexOf('aria-label="Queue jobs"'), html.indexOf('<tbody class="divide-y divide-slate-800/60">', html.indexOf('aria-label="Queue jobs"')));
  const cells = [...head.matchAll(/<th ([^>]*)>/g)].map(m => m[1]);
  for (const status of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) {
    const shown = cells.filter(attrs => {
      const m = /x-show="queueStatus (===|!==) '(\w+)'"/.exec(attrs);
      if (!m) return true;
      return (status === m[2]) === (m[1] === '===');
    }).length;
    assert.equal(shown, counts[status], status);
  }
});

test('with no filter every request is the one made before filters existed', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: 0 }); };
  app.openQueuePage();
  await settle();
  assert.deepEqual([...urls].filter(u => u.startsWith('/api/queue?')).sort(), [
    '/api/queue?status=COMPLETED&limit=1', '/api/queue?status=FAILED&limit=1',
    '/api/queue?status=PENDING&limit=50&offset=0', '/api/queue?status=PROCESSING&limit=1',
  ]);
  app.leaveQueuePage();
});

test('filters go to the page request (the hold only on Pending) and to the count requests (rule and tier only)', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: 0 }); };
  const queueUrls = () => urls.filter(u => u.startsWith('/api/queue?')).sort();

  app.queueRule = 'rule 1/a';
  app.queueTier = 'SWEEP';
  app.queueHold = 'RATE_LIMIT';
  app.queueOffset = 100;
  app.onQueueFilterChange();
  assert.equal(app.queueOffset, 0, 'a filter change starts from the first page');
  await settle();
  const page = 'status=PENDING&limit=50&offset=0&integrationId=rule%201%2Fa&tier=SWEEP&hold=RATE_LIMIT';
  const counts = '&limit=1&integrationId=rule%201%2Fa&tier=SWEEP';
  assert.deepEqual(queueUrls(), [
    '/api/queue?status=COMPLETED' + counts, '/api/queue?status=FAILED' + counts, '/api/queue?status=PENDING' + counts, '/api/queue?' + page,
    '/api/queue?status=PROCESSING' + counts,
  ], 'while Waiting for narrows the list, the Pending count has its own request without it');

  urls.length = 0;
  app.setQueueStatus('FAILED');
  await settle();
  assert.equal(app.queueRule, 'rule 1/a', 'the status keeps the rule and tier');
  assert.equal(app.queueTier, 'SWEEP');
  assert.deepEqual(queueUrls(), [
    '/api/queue?status=COMPLETED' + counts, '/api/queue?status=FAILED&limit=50&offset=0&integrationId=rule%201%2Fa&tier=SWEEP',
    '/api/queue?status=PENDING' + counts, '/api/queue?status=PROCESSING' + counts,
  ], 'no hold on another status, none in the counts');
  assert.equal(app.queueFiltersActive, true);
  app.queueRule = '';
  app.queueTier = '';
  assert.equal(app.queueFiltersActive, false, 'the hold filter counts on Pending only');
  app.setQueueStatus('PENDING');
  assert.equal(app.queueFiltersActive, true);
  app.leaveQueuePage();
});

test('Clear filters resets the three filters and reloads; entering the page resets them too', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: 0 }); };
  app.queueRule = 'r1';
  app.queueTier = 'MANUAL';
  app.queueHold = 'READY';
  app.queueOffset = 50;
  app.clearQueueFilters();
  assert.deepEqual([app.queueRule, app.queueTier, app.queueHold, app.queueOffset], ['', '', '', 0]);
  await settle();
  assert.ok(urls.includes('/api/queue?status=PENDING&limit=50&offset=0'));

  app.queueRule = 'r1';
  app.queueTier = 'MANUAL';
  app.queueHold = 'READY';
  urls.length = 0;
  app.openQueuePage();
  await settle();
  assert.deepEqual([app.queueRule, app.queueTier, app.queueHold], ['', '', '']);
  assert.ok(urls.includes('/api/queue?status=PENDING&limit=50&offset=0'));
  app.leaveQueuePage();
});

test('a filter change drops the answer of the request it replaces', async () => {
  const { app, context } = dashboard();
  const pending: Array<(value: unknown) => void> = [];
  context.apiRequest = (url: string) => url.includes('offset=') ? new Promise(resolve => pending.push(resolve)) : Promise.resolve(jsonRes({ jobs: [], total: 0 }));
  void app.fetchQueue();
  app.queueTier = 'SWEEP';
  app.onQueueFilterChange();
  assert.equal(pending.length, 2);
  pending[1](jsonRes({ jobs: [job({ id: 'new' })], total: 1 }));
  await settle();
  pending[0](jsonRes({ jobs: [job({ id: 'old' })], total: 9 }));
  await settle();
  assert.deepEqual(app.queueJobs.map((j: any) => j.id), ['new']);
  assert.equal(app.queueTotal, 1);
});

test('an empty page past the matches moves to the last page and loads it once', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    if (url.includes('offset=150')) return jsonRes({ jobs: [], total: 120 });
    if (url.includes('offset=100')) return jsonRes({ jobs: [job({ id: 'last' })], total: 120 });
    return jsonRes({ jobs: [], total: 0 });
  };
  app.queueOffset = 150;
  await app.fetchQueue();
  assert.equal(app.queueOffset, 100);
  assert.deepEqual(app.queueJobs.map((j: any) => j.id), ['last']);
  assert.deepEqual(urls.filter(u => u.includes('offset=')), ['/api/queue?status=PENDING&limit=50&offset=150', '/api/queue?status=PENDING&limit=50&offset=100']);
  assert.equal(app.queueLoading, false);
  assert.equal(app.queueInFlight, false);
});

test('the clamp runs once: a page that stays empty does not loop', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: url.includes('offset=') ? 120 : 0 }); };
  app.queueOffset = 150;
  await app.fetchQueue();
  assert.equal(urls.filter(u => u.includes('offset=')).length, 2);
  assert.equal(app.queueInFlight, false);
});

// --- Markup ---------------------------------------------------------------------------

const page = html.slice(html.indexOf('id="queue-page"'), html.indexOf('<!-- TAB 2: INTEGRATIONS MANAGER'));

test('the filter row has named selects with the documented values, and Waiting for only on Pending', () => {
  const selects = [...page.matchAll(/<select ([^>]*)>([^]*?)<\/select>/g)].map(m => ({ attrs: m[1], options: [...m[2].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)</g)].map(o => [o[1], o[2]]) }));
  assert.deepEqual(selects.map(s => /aria-label="([^"]*)"/.exec(s.attrs)![1]), ['Rule', 'Priority', 'Waiting for']);
  assert.deepEqual(selects.map(s => /x-model="([^"]*)"/.exec(s.attrs)![1]), ['queueRule', 'queueTier', 'queueHold']);
  for (const s of selects) assert.ok(s.attrs.includes('@change="onQueueFilterChange()"'));
  assert.ok(selects[2].attrs.includes(`x-show="queueStatus === 'PENDING'"`));
  assert.deepEqual(selects[1].options, [['', 'All priorities'], ['MANUAL', 'Manual'], ['DISCOVERY', 'Discovery'], ['RESYNC', 'Resync'], ['SWEEP', 'Sweep']]);
  assert.deepEqual(selects[2].options, [
    ['', 'Any reason'], ['READY', 'Ready for a worker'], ['MAINTENANCE', 'Maintenance pause'], ['SCHEDULE', 'Operating schedule'], ['RATE_LIMIT', 'Provider rate limit'],
    ['CONNECTION', 'Connection'], ['RECORD_BUSY', 'Record busy'], ['RETRY', 'Retry after an error'], ['DELAY', 'Scheduled for later'],
  ]);
  assert.ok(page.includes('x-show="queueFiltersActive"') && page.includes('@click="clearQueueFilters()"') && page.includes('>Clear filters<'));
});

test('the Queue row evaluates against the dashboard for a Pending job', () => {
  const { app, context } = dashboard();
  app.queueStatus = 'PENDING';
  app.integrations = [{ id: 'r1', name: 'Support' }];
  context.app = app;
  const rowStart = page.indexOf('<template x-for="job in queueJobs"');
  const row = page.slice(rowStart, page.indexOf('<tr x-show="!queueLoading', rowStart));
  const expressions = [...row.matchAll(/(?:x-text|x-show|:title|:class|x-for)="([^"]*)"/g)].map(m => m[1].replace(/&amp;/g, '&'))
    .filter(e => !e.startsWith('job in ') && !e.startsWith('hint in '));
  assert.ok(expressions.length > 10);
  context.scope = {
    job: job({
      lastDeferral: { reason: 'Waiting for another sync of the same record', at: '2026-12-18T09:30:00.000Z' },
      wait: { holds: [hold('RETRY')], ready: false, notBefore: '2026-12-18T12:30:00.000Z', nextWindow: true },
    }),
    hold: hold('RETRY'),
    hint: { code: 'x', text: 't', action: null },
  };
  for (const expression of expressions) {
    assert.doesNotThrow(() => vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context), expression);
  }
  const text = (expression: string) => vm.runInContext(`with (app) { with (scope) { ${expression} } }`, context);
  assert.equal(text('queueHoldText(hold, job)'), 'Attempt 0 of 5 failed; next try at ' + at(app, '2026-12-18T12:30:00.000Z'));
  assert.equal(text('queueNotBeforeNote(job)'), 'Next working window');
});

test('the Waiting for and Not before cells use the fixed wording of the feature', () => {
  for (const text of ['Waits for a free worker slot and its turn', 'Earliest time the worker may pick the job up; not a promised start', 'x-for="hold in queueHoldsOf(job)"', 'queueDeferralText(job)']) {
    assert.ok(page.includes(text), text);
  }
  assert.ok(!page.includes('>Scheduled<'), 'the old Scheduled column is gone');
});

test('the Pending count follows the rule and priority filters only, also while Waiting for narrows the list', async () => {
  const { app, context } = dashboard();
  // 40 pending jobs of the rule, 3 of them waiting for a retry.
  context.apiRequest = async (url: string) => jsonRes({ jobs: [], total: url.includes('hold=RETRY') ? 3 : url.startsWith('/api/queue?status=PENDING') ? 40 : 1 });
  app.queueRule = 'r1';
  app.queueHold = 'RETRY';
  app.onQueueFilterChange();
  await settle();
  assert.equal(app.queueTotal, 3, 'the list and its paging follow every filter');
  assert.equal(app.queueCounts.PENDING, 40, 'the status badge does not jump when another status is selected');
  app.setQueueStatus('FAILED');
  await settle();
  assert.equal(app.queueCounts.PENDING, 40);

  // Back on Pending with Waiting for set, the count request fails: the badge keeps 40, never the narrowed total.
  context.apiRequest = async (url: string) => url.startsWith('/api/queue?status=PENDING&limit=1')
    ? { ok: false, status: 500, json: async () => ({}) }
    : jsonRes({ jobs: [], total: url.includes('hold=RETRY') ? 3 : 1 });
  app.setQueueStatus('PENDING');
  await settle();
  assert.equal(app.queueTotal, 3);
  assert.equal(app.queueCounts.PENDING, 40, 'the count shown before stays');
  app.leaveQueuePage();

  // With no count shown yet, a failed count request leaves none rather than the narrowed total.
  const fresh = dashboard();
  fresh.context.apiRequest = context.apiRequest;
  fresh.app.queueHold = 'RETRY';
  fresh.app.onQueueFilterChange();
  await settle();
  assert.equal(fresh.app.queueTotal, 3);
  assert.equal(fresh.app.queueCounts.PENDING, undefined);
  fresh.app.leaveQueuePage();
});

test('the bulk actions on failed jobs act on every rule, so they hide while a filter is set; the empty row says why it is empty', () => {
  const page = html.slice(html.indexOf('id="queue-page"'), html.indexOf('<!-- TAB 2: INTEGRATIONS MANAGER'));
  const bulk = page.slice(page.lastIndexOf('<div', page.indexOf('Retry all failed')), page.indexOf('Retry all failed'));
  assert.match(bulk, /x-show="queueStatus === 'FAILED' &amp;&amp; queueTotal > 0 &amp;&amp; !queueFiltersActive"/);
  assert.match(page, /x-text="queueFiltersActive \? 'No jobs match the filters' : 'Queue is empty'"/);
  assert.match(page, /x-text="job\.attempts \+ '\/' \+ queueAttemptLimit\(job\)"/);
});
