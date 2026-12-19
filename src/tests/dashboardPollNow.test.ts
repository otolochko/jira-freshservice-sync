import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// Poll Now on the rule rows, their linked count and last/next poll telemetry, and the rule filter of the Synced issues
// page (JFSHD-121). The requests themselves are pinned in dashboardWriteSafety.

function dashboard() {
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  const confirms: Array<{ title: string; message: string; details?: string[]; confirmLabel?: string }> = [];
  const answer = { value: true };
  app.askConfirm = async (request: { title: string; message: string }) => { confirms.push(request); return answer.value; };
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const respond = { value: (_url: string): unknown => ({ ok: true, status: 200, json: async () => ({ links: [], total: 0 }) }) };
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url, ...(init.body === undefined ? {} : { body: init.body }) });
    return respond.value(url);
  };
  return { app, context, timers, notices, requests, respond, confirms, answer };
}

const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const rule = { id: 'i1', name: 'Rule', enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'j', freshConnectionId: 'f' };
const row = (direction: string, over: Record<string, unknown> = {}) =>
  ({ integrationId: 'i1', name: 'Rule', direction, lastCompletedAt: null, lastError: null, nextRunAt: null, stale: false, ...over });
const report = (polling: unknown[], extra: Record<string, unknown> = {}) => ({
  status: 'ok', checkedAt: '', uptimeSeconds: 1, problems: [], database: { ok: true, sizeBytes: null, walBytes: null },
  queue: { pending: 0, processing: 0, failed: 0, oldestDueAgeSeconds: null }, rateLimits: [], polling,
  backups: { supported: true, enabled: false, lastBackupAt: null, lastError: null, overdue: false },
  maintenance: { paused: false, since: null, resumedAt: null }, ...extra
});

// --- Last and next poll ---

test('rulePolling: placeholders before the first health report, never and due before the first cycle', () => {
  const { app } = dashboard();
  assert.deepEqual(plain(app.rulePolling(rule)), { last: '—', lastTitle: '', next: '—', failed: false, error: '', catchingUp: false, catchingUpTitle: '' });
  app.health = report([]);
  assert.deepEqual(plain(app.rulePolling(rule)), { last: 'never', lastTitle: '', next: 'due', failed: false, error: '', catchingUp: false, catchingUpTitle: '' });
});

test('rulePolling: the latest completed cycle and the earliest next run of the directions the rule polls', () => {
  const { app } = dashboard();
  const lastIso = at(-60);
  app.health = report([
    row('JIRA_TO_FRESH', { lastCompletedAt: at(-300), nextRunAt: at(250) }),
    row('FRESH_TO_JIRA', { lastCompletedAt: lastIso, nextRunAt: at(90) }),
    row('JIRA_TO_FRESH', { integrationId: 'other', lastCompletedAt: at(-5), nextRunAt: at(10) }),
  ]);
  const both = app.rulePolling(rule);
  assert.deepEqual([both.last, both.lastTitle, both.next], ['1m ago', app.formatDate(lastIso), 'in 1m']);

  const jiraOnly = app.rulePolling({ ...rule, direction: 'JIRA_TO_FRESH' });
  assert.deepEqual([jiraOnly.last, jiraOnly.next], ['5m ago', 'in 4m'], 'a direction the rule does not poll is ignored');

  app.health = report([row('JIRA_TO_FRESH', { lastCompletedAt: at(-30), nextRunAt: at(-1) }), row('FRESH_TO_JIRA', { nextRunAt: at(3 * 3600 + 5) })]);
  assert.equal(app.rulePolling(rule).next, 'due', 'one direction is due');
  assert.equal(app.rulePolling({ ...rule, direction: 'FRESH_TO_JIRA' }).next, 'in 3h');
  app.health = report([row('JIRA_TO_FRESH', { nextRunAt: at(2 * 86400 + 60) })]);
  assert.equal(app.rulePolling({ ...rule, direction: 'JIRA_TO_FRESH' }).next, 'in 2d');
  assert.equal(app.rulePolling(rule).next, 'due', 'a direction not polled yet is due');
  app.health = report([row('JIRA_TO_FRESH', { nextRunAt: at(40) })]);
  assert.equal(app.rulePolling({ ...rule, direction: 'JIRA_TO_FRESH' }).next, 'in 40s');
});

test('rulePolling: a rate-limited site holds its direction until the limit ends', () => {
  const { app } = dashboard();
  const jira = { ...rule, direction: 'JIRA_TO_FRESH' };
  app.health = report([row('JIRA_TO_FRESH', { nextRunAt: at(-10) })], {
    rateLimits: [{ connectionId: 'j', name: 'Jira', provider: 'jira', pausedUntil: at(125) }]
  });
  assert.equal(app.rulePolling(jira).next, 'in 2m');
  assert.equal(app.rulePolling({ ...jira, jiraConnectionId: 'j2' }).next, 'due', 'another site');
});

test('rulePolling: paused under maintenance, a dash for disabled or unconnected rules, and failed directions marked', () => {
  const { app } = dashboard();
  const polled = [row('JIRA_TO_FRESH', { lastCompletedAt: at(-120), nextRunAt: at(60), lastError: 'HTTP 500' }), row('FRESH_TO_JIRA', { nextRunAt: at(60) })];
  app.health = report(polled);
  assert.deepEqual(plain(app.rulePolling(rule)), { last: '2m ago', lastTitle: app.formatDate(polled[0].lastCompletedAt), next: 'in 1m', failed: true, error: 'Jira → Freshworks: HTTP 500', catchingUp: false, catchingUpTitle: '' });

  const disabled = app.rulePolling({ ...rule, enabled: false });
  assert.deepEqual([disabled.last, disabled.next, disabled.failed, disabled.error], ['2m ago', '—', false, '']);
  assert.equal(app.rulePolling({ ...rule, freshConnectionId: null }).next, '—');

  app.health = report(polled, { maintenance: { paused: true, since: at(-600), resumedAt: null } });
  assert.equal(app.rulePolling(rule).next, 'paused');
  assert.equal(app.rulePolling({ ...rule, enabled: false }).next, '—');
});

// --- Poll now ---

test('pollNowBlocked names why the button is off: maintenance first, then a disabled rule, then missing connections', () => {
  const { app } = dashboard();
  assert.equal(app.pollNowBlocked(rule), '');
  assert.equal(app.pollNowBlocked({ ...rule, enabled: false }), 'The rule is disabled; enable it to poll');
  assert.equal(app.pollNowBlocked({ ...rule, jiraConnectionId: '' }), 'Assign a Jira connection and a Freshworks connection (Edit) to poll');
  app.health = report([], { maintenance: { paused: true, since: null, resumedAt: null } });
  assert.equal(app.pollNowBlocked({ ...rule, enabled: false }), 'Sync is paused for maintenance; resume it to poll');
});

test('pollIntegrationNow posts without a body, says whether a poll is running or already requested and reads health once more 5 s later', async () => {
  const d = dashboard();
  let healthReads = 0;
  d.app.fetchHealth = async () => { healthReads++; };
  d.respond.value = () => ({ ok: true, status: 202, json: async () => ({ success: true, coalesced: false, directions: ['JIRA_TO_FRESH'] }) });
  await d.app.pollIntegrationNow({ ...rule, id: 'a b' });
  assert.deepEqual(d.requests, [{ method: 'POST', url: '/api/integrations/a%20b/poll' }]);
  assert.deepEqual(d.notices, [{ text: 'Poll requested for Rule', type: 'success' }]);
  assert.deepEqual(d.timers.map(t => t.ms), [5000]);
  assert.equal(healthReads, 0);
  d.timers[0].fn();
  assert.equal(healthReads, 1);
  assert.equal(d.app.pollNowBusy['a b'], false);

  d.respond.value = () => ({ ok: true, status: 202, json: async () => ({ success: true, coalesced: true, running: true, directions: ['JIRA_TO_FRESH'] }) });
  await d.app.pollIntegrationNow(rule);
  assert.deepEqual(d.notices[1], { text: 'A poll of Rule is running; another one follows right after it', type: 'success' });

  // Pending but not running (held by a rate limit or the hours, or the pass is busy with other rules): it runs once.
  d.respond.value = () => ({ ok: true, status: 202, json: async () => ({ success: true, coalesced: true, running: false, directions: ['JIRA_TO_FRESH'] }) });
  await d.app.pollIntegrationNow(rule);
  assert.deepEqual(d.notices[2], { text: 'A poll of Rule is already requested; it runs as soon as polling reaches it', type: 'success' });
});

test('pollIntegrationNow asks first and sends nothing when the question is declined', async () => {
  const d = dashboard();
  d.answer.value = false;
  await d.app.pollIntegrationNow(rule);
  assert.deepEqual(plain(d.confirms), [{
    title: 'Poll now',
    message: 'Poll Rule now?',
    details: [
      'Looks for changes in Jira and Freshworks now instead of waiting for the polling interval',
      'Changes it finds are queued and written to the other side as usual'
    ],
    confirmLabel: 'Poll now'
  }]);
  assert.deepEqual(d.requests, []);
  assert.deepEqual(d.notices, []);
  assert.equal(d.app.pollNowBusy.i1, undefined, 'the button does not spin while the question is open or after a no');
});

test('resyncIntegration reloads the rules, counts the pairs it queues and sends nothing when declined', async () => {
  const d = dashboard();
  d.answer.value = false;
  d.respond.value = url => ({ ok: true, status: 200, json: async () => (url === '/api/integrations'
    ? { integrations: [rule], summary: { i1: { links: 534, pendingJobs: 0, failedJobs: 0 } } } : {}) });
  await d.app.resyncIntegration('i1');
  assert.deepEqual(d.requests, [{ method: 'GET', url: '/api/integrations' }]);
  assert.equal(d.confirms.length, 1);
  assert.equal(d.confirms[0].message, 'Resync every linked pair of Rule?');
  assert.equal(d.confirms[0].details?.[0], 'Queues one background resync job per synced pair: 534 pairs');
  assert.deepEqual(d.notices, []);

  // A failed reload gives the uncounted wording instead of older numbers.
  d.respond.value = () => ({ ok: false, status: 500, json: async () => ({}) });
  await d.app.resyncIntegration('i1');
  assert.equal(d.confirms[1].details?.[0], 'Queues one background resync job per synced pair');
});

test('pollIntegrationNow shows the server refusal and sends nothing more while a request runs', async () => {
  const d = dashboard();
  d.respond.value = () => ({ ok: false, status: 409, json: async () => ({ error: 'Outside the operating hours of this rule: Weekend execution disabled', nextAvailable: 'x' }) });
  await d.app.pollIntegrationNow(rule);
  assert.deepEqual(d.notices, [{ text: 'Outside the operating hours of this rule: Weekend execution disabled', type: 'error' }]);
  assert.deepEqual(d.timers, [], 'no health refresh after a refusal');

  d.respond.value = () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } });
  await d.app.pollIntegrationNow(rule);
  assert.deepEqual(d.notices[1], { text: 'Poll request failed', type: 'error' });

  let release!: () => void;
  d.respond.value = () => new Promise(resolve => { release = () => resolve({ ok: true, status: 202, json: async () => ({ success: true }) }); });
  const first = d.app.pollIntegrationNow(rule);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.app.pollNowBusy.i1, true);
  await d.app.pollIntegrationNow(rule);
  assert.equal(d.requests.length, 3, 'the second click sent nothing');
  release();
  await first;
  assert.equal(d.app.pollNowBusy.i1, false);
});

// --- Linked count, rule filter, delete details ---

test('fetchIntegrations keeps the per-rule summary beside the rules', async () => {
  const d = dashboard();
  const summary = { i1: { links: 3, pendingJobs: 1, failedJobs: 2 } };
  d.respond.value = () => ({ ok: true, status: 200, json: async () => ({ integrations: [rule], summary }) });
  await d.app.fetchIntegrations();
  assert.deepEqual(plain(d.app.integrationSummary), summary);
  assert.deepEqual(plain(d.app.integrations), [rule], 'the rule rows carry no counts');
  d.respond.value = () => ({ ok: true, status: 200, json: async () => ({ integrations: [rule] }) });
  await d.app.fetchIntegrations();
  assert.deepEqual(plain(d.app.integrationSummary), {});
});

test('fetchIntegrations keeps the rows whose configuration cannot be parsed apart, [] when the answer has none (JFSHD-140)', async () => {
  const d = dashboard();
  const invalid = [{ id: 'bad', name: 'Bad', enabled: true }];
  d.respond.value = () => ({ ok: true, status: 200, json: async () => ({ integrations: [rule], summary: {}, invalid }) });
  await d.app.fetchIntegrations();
  assert.deepEqual(plain(d.app.invalidIntegrations), invalid);
  assert.deepEqual(plain(d.app.integrations), [rule], 'an invalid row is never a rule row');
  d.respond.value = () => ({ ok: true, status: 200, json: async () => ({ integrations: [rule] }) });
  await d.app.fetchIntegrations();
  assert.deepEqual(plain(d.app.invalidIntegrations), []);
});

test('deleting a rule whose configuration cannot be parsed names it and counts its pairs and jobs, then sends the same DELETE (JFSHD-140)', async () => {
  const d = dashboard();
  const asked: Array<{ details: string[]; tone: string }> = [];
  d.app.askConfirm = async (request: { details: string[]; tone: string }) => { asked.push(request); return true; };
  d.app.fetchConnections = async () => {};
  d.app.fetchStats = async () => {};
  d.respond.value = () => ({ ok: true, status: 200, json: async () => ({
    integrations: [rule], summary: { i1: { links: 0, pendingJobs: 0, failedJobs: 0 }, bad: { links: 2, pendingJobs: 1, failedJobs: 3 } },
    invalid: [{ id: 'bad', name: 'Bad', enabled: true }]
  }) });
  await d.app.deleteIntegration('bad');
  assert.deepEqual(plain(asked[0].details), [
    'Rule: Bad (configuration cannot be read)',
    '2 synced pairs are removed (the Jira issues and Freshworks tickets stay), with their sub-task, comment and attachment records',
    '1 pending and 3 failed queue jobs are deleted',
    'Deleted: its creation intents, side-effect reservations and ignored records',
    'Deleted: its migration history and polling checkpoints',
    'Kept: the Jira issues and Freshworks tickets themselves, and the audit logs',
    'Kept: the rule\'s change history, with the deletion as its last revision',
  ]);
  assert.equal(asked[0].tone, 'danger');
  assert.deepEqual(d.requests, [
    { method: 'GET', url: '/api/integrations' },
    { method: 'DELETE', url: '/api/integrations/bad' },
    { method: 'GET', url: '/api/integrations' },
  ]);
  assert.deepEqual(d.notices, [{ text: 'Integration rule removed', type: 'success' }]);
});

test('openLinksForRule opens Synced issues for one rule; entering the page keeps the rule, the chip and leaving clear it', async () => {
  const d = dashboard();
  d.app.fetchIntegrations = async () => {};
  d.app.tab = 'integrations';
  d.app.openLinksForRule('i1');
  assert.equal(d.app.tab, 'links');
  assert.equal(d.app.linksIntegrationId, 'i1');
  assert.equal(d.requests.length, 0, 'the tab watcher loads the page');

  // What the tab watcher does on entering the page: the other filters start fresh, the rule stays.
  Object.assign(d.app, { linksQuery: 'old', linksAttention: true, linksOffset: 50 });
  d.app.openLinksPage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.app.linksIntegrationId, 'i1');
  assert.deepEqual(d.requests.map(r => r.url), ['/api/links?limit=50&offset=0&integrationId=i1']);

  d.app.linksQuery = 'SD';
  d.app.linksAttention = true;
  await d.app.fetchLinks();
  assert.equal(d.requests[1].url, '/api/links?limit=50&offset=0&q=SD&attention=1&integrationId=i1');

  // Already on the page: a new rule reloads from the first page.
  d.app.linksOffset = 100;
  d.app.openLinksForRule('i 2');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.requests[2].url, '/api/links?limit=50&offset=0&q=SD&attention=1&integrationId=i%202');

  d.app.linksOffset = 50;
  d.app.clearLinksRule();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.app.linksIntegrationId, '');
  assert.equal(d.requests[3].url, '/api/links?limit=50&offset=0&q=SD&attention=1');
  d.app.clearLinksRule();
  assert.equal(d.requests.length, 4, 'nothing to clear');

  d.app.linksIntegrationId = 'i1';
  d.app.leaveLinksPage();
  assert.equal(d.app.linksIntegrationId, '', 'the sidebar link opens the page unfiltered next time');
});

test('deleting a rule reloads the rules first and counts its pairs and jobs from that answer, not from an older summary', async () => {
  for (const [counts, lines] of [
    [{ links: 3, pendingJobs: 2, failedJobs: 1 }, ['3 synced pairs are removed (the Jira issues and Freshworks tickets stay), with their sub-task, comment and attachment records', '2 pending and 1 failed queue jobs are deleted']],
    [{ links: 1, pendingJobs: 0, failedJobs: 0 }, ['1 synced pair is removed (the Jira issues and Freshworks tickets stay), with their sub-task, comment and attachment records', '0 pending and 0 failed queue jobs are deleted']],
  ] as const) {
    const d = dashboard();
    const asked: Array<{ details: string[] }> = [];
    d.app.askConfirm = async (request: { details: string[] }) => { asked.push(request); return false; };
    d.app.integrations = [rule];
    d.app.integrationSummary = { i1: { links: 0, pendingJobs: 0, failedJobs: 0 } }; // loaded hours ago
    d.respond.value = () => ({ ok: true, status: 200, json: async () => ({ integrations: [rule], summary: { i1: counts } }) });
    await d.app.deleteIntegration('i1');
    assert.deepEqual(d.requests, [{ method: 'GET', url: '/api/integrations' }]);
    assert.deepEqual(plain(asked[0].details), [
      'Rule: Rule (enabled)',
      ...lines,
      'Deleted: its creation intents, side-effect reservations and ignored records',
      'Deleted: its migration history and polling checkpoints',
      'Kept: the Jira issues and Freshworks tickets themselves, and the audit logs',
      'Kept: the rule\'s change history, with the deletion as its last revision',
    ]);
  }
});

test('when the reload before deleting a rule fails, the question has no counts rather than older ones', async () => {
  for (const failure of [() => ({ ok: false, status: 500, json: async () => ({}) }), () => { throw new Error('offline'); }]) {
    const d = dashboard();
    const asked: Array<{ details: string[] }> = [];
    d.app.askConfirm = async (request: { details: string[] }) => { asked.push(request); return false; };
    d.app.integrations = [rule];
    d.app.integrationSummary = { i1: { links: 3, pendingJobs: 2, failedJobs: 1 } };
    d.respond.value = failure;
    await d.app.deleteIntegration('i1');
    assert.deepEqual(plain(asked[0].details), [
      'Rule: Rule (enabled)',
      'Deleted: its synced pairs with their sub-task, comment and attachment records',
      'Deleted: its queued and failed sync jobs, creation intents, side-effect reservations and ignored records',
      'Deleted: its migration history and polling checkpoints',
      'Kept: the Jira issues and Freshworks tickets themselves, and the audit logs',
      'Kept: the rule\'s change history, with the deletion as its last revision',
    ]);
    assert.deepEqual(d.requests.filter(r => r.method !== 'GET'), []);
  }
});

// --- Markup ---

/** The markup of the rule rows (the x-for template of the Integrations tab). */
function ruleRows(): string {
  const start = html.indexOf('<template x-for="item in filteredIntegrations" :key="item.id">');
  assert.ok(start > 0);
  // The row holds nested templates (tag chips): it ends with the list.
  return html.slice(start, html.indexOf('</ul>', start));
}

test('markup: each rule row has Poll now, its linked count and last/next poll', () => {
  const rows = ruleRows();
  assert.ok(rows.includes('@click="pollIntegrationNow(item)"'));
  assert.ok(rows.includes(':disabled="!!pollNowBlocked(item) || !!pollNowBusy[item.id]"'), 'disabled is a real boolean');
  assert.ok(rows.includes(":title=\"pollNowBlocked(item) || 'Look for changes in Jira and Freshworks now instead of waiting for the polling interval'\""));
  assert.ok(rows.includes(":class=\"pollNowBusy[item.id] ? 'icon-loader-circle animate-spin' : 'icon-radar'\""));
  assert.ok(rows.includes('@click="openLinksForRule(item.id)"'));
  assert.ok(rows.includes('x-text="(ruleSummaryOf(item.id).links || 0) + \' linked\'"'));
  for (const part of ['rulePolling(item).last', 'rulePolling(item).lastTitle', 'rulePolling(item).next', 'x-show="rulePolling(item).failed"', ':title="rulePolling(item).error"']) {
    assert.ok(rows.includes(part), part);
  }
  const css = readFileSync('public/vendor/lucide/lucide.css', 'utf8');
  for (const icon of ['icon-radar', 'icon-loader-circle', 'icon-x', 'icon-triangle-alert']) assert.match(css, new RegExp(`\\.${icon}:`), icon);
});

test('markup: the linked count and the History title of a rule row read its summary, zero and no version without one', () => {
  const { app, context } = dashboard();
  const rows = ruleRows();
  const linked = rows.match(/x-text="(\(ruleSummaryOf\(item\.id\)[^"]*)"/)![1];
  const history = rows.match(/:title="('Earlier versions of this rule'[^"]*)"/)![1];
  const run = (expression: string) => {
    context.app = app;
    context.scope = { item: rule };
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };
  assert.equal(run(linked), '0 linked');
  assert.equal(run(history), 'Earlier versions of this rule; restore one');
  app.integrationSummary = { i1: { links: 3, pendingJobs: 0, failedJobs: 0, currentVersion: null } };
  assert.equal(run(linked), '3 linked');
  assert.equal(run(history), 'Earlier versions of this rule; restore one');
  app.integrationSummary = { i1: { links: 3, pendingJobs: 0, failedJobs: 0, currentVersion: 4 } };
  assert.equal(run(history), 'Earlier versions of this rule (now v4); restore one');
});

test('markup: rows whose configuration cannot be parsed come before the rules with Delete only, and the empty state counts them (JFSHD-140)', () => {
  const start = html.indexOf('<template x-for="row in invalidIntegrations" :key="row.id">');
  assert.ok(start > 0);
  assert.ok(start < html.indexOf('<template x-for="item in filteredIntegrations" :key="item.id">'));
  const list = html.slice(html.lastIndexOf('<ul', start), start);
  assert.match(list, /<ul x-show="invalidIntegrations\.length > 0"[^>]*aria-label="Rules with invalid configuration">/);
  const rows = html.slice(start, html.indexOf('</template>', start));
  assert.equal(rows.includes('x-html'), false);
  assert.deepEqual([...rows.matchAll(/@click="([^"]*)"/g)].map(m => m[1]), ['deleteIntegration(row.id)'], 'Delete is the only action');
  assert.ok(rows.includes('x-text="row.name || \'Unnamed integration\'"'));
  assert.ok(rows.includes('x-text="\'ID: \' + row.id"'));
  assert.ok(rows.includes('<span class="status-label status-failed">Configuration cannot be read</span>'));
  assert.ok(rows.includes('Polling and sync skip this rule. Restore the database from a backup to keep its synced pairs, or delete it.'));
  const empty = html.slice(html.indexOf('<!-- Empty state when no integrations exist -->'));
  assert.match(empty, /^<!-- Empty state when no integrations exist -->\s*<div x-show="integrations\.length === 0 && invalidIntegrations\.length === 0"/);
});

test('markup: the Synced issues page shows a removable rule chip and names the rule in its empty state', () => {
  const page = html.slice(html.indexOf('id="links-page"'));
  const chip = page.slice(page.indexOf('x-show="linksIntegrationId"'), page.indexOf('</span>', page.indexOf('@click="clearLinksRule()"')));
  assert.ok(chip.includes('x-text="getIntegrationName(linksIntegrationId)"'));
  assert.ok(chip.includes('@click="clearLinksRule()"') && chip.includes('aria-label="Remove the rule filter"'));

  const marker = 'x-text="(linksSearched ?';
  const start = page.indexOf(marker) + 'x-text="'.length;
  const expression = page.slice(start, page.indexOf('"></td>', start));
  const { app } = dashboard();
  app.integrations = [rule];
  const empty = (state: Record<string, unknown>) => vm.runInNewContext(`with (app) { ${expression} }`, { app: Object.assign(app, state) });
  assert.equal(empty({ linksSearched: '', linksAttention: false, linksIntegrationId: '' }), 'No synced issues');
  assert.equal(empty({ linksIntegrationId: 'i1' }), 'No synced issues in rule “Rule”');
  assert.equal(empty({ linksAttention: true }), 'No pairs need attention in rule “Rule”');
  assert.equal(empty({ linksSearched: 'SD-1' }), 'No pairs needing attention match “SD-1” in rule “Rule”');
});

test('markup: a Scheduled sync row of Settings names its rule, or shows the rule id when it has no name, with the direction', () => {
  const { app, context } = dashboard();
  const start = html.indexOf('<template x-for="row in (health ? health.polling : [])"');
  assert.ok(start > 0);
  const heading = html.slice(start, html.indexOf('</template>', start)).match(/<span class="font-semibold[^"]*" x-text="([^"]*)"/)![1];
  const run = (polling: Record<string, unknown>) => {
    context.app = app;
    context.scope = { row: polling };
    return vm.runInContext(`with (app) { with (scope) { (${heading}) } }`, context);
  };
  assert.equal(run(row('JIRA_TO_FRESH')), 'Rule · Jira → Freshworks');
  assert.equal(run(row('FRESH_TO_JIRA', { name: 'Other' })), 'Other · Freshworks → Jira');
  assert.equal(run(row('JIRA_TO_FRESH', { name: '' })), 'i1 · Jira → Freshworks', 'a rule without a name shows its id');
});
