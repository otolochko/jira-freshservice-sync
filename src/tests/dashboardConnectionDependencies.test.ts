import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// "Used by" of a connection row and the connection dialog (JFSHD-178): src/web/parts/connectionDependencies.ts.

const AT = '2026-12-01T10:00:00.000Z';
const connection = (over: Record<string, unknown> = {}): any => ({
  id: 'c-j', name: 'Jira A', type: 'jira', createdAt: AT, updatedAt: AT,
  usedBy: [{ id: 'r1', name: 'Service desk' }, { id: 'r2', name: 'HR' }],
  config: { baseUrl: 'https://jira.invalid' }, ...over,
});
const rule = (id: string, name: string, over: Record<string, unknown> = {}): any => ({
  id, name, enabled: true, direction: 'BIDIRECTIONAL', links: 0, jobs: { pending: 0, processing: 0, failed: 0 }, ...over,
});
const rules = () => [
  rule('r1', 'Service desk', { links: 14, jobs: { pending: 3, processing: 0, failed: 1 } }),
  rule('r2', 'HR', { enabled: false, links: 1 }),
];
const dependencies = (over: Record<string, unknown> = {}): any => ({ connectionId: 'c-j', generatedAt: AT, rules: rules(), sameSite: [], ...over });

const answer = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data });
const flush = () => new Promise(resolve => setImmediate(resolve));

function dashboard(connections: any[] = [connection()]) {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const app = loadSyncApp(context);
  app.connections = connections;
  app.notify = () => {};
  const requests: Array<{ url: string; method: string }> = [];
  /** Answers each request when the test says so, in the order sent. */
  const pending: Array<(reply: unknown) => void> = [];
  context.apiRequest = (url: string, options?: { method?: string }) => {
    requests.push({ url, method: options?.method || 'GET' });
    return new Promise(resolve => pending.push(resolve));
  };
  return { app, context, requests, pending };
}

/** Loads the dependencies of `id` and answers with `reply`. */
async function load(d: ReturnType<typeof dashboard>, reply: unknown, id = 'c-j') {
  const running = d.app.loadDependencies(id);
  d.pending.at(-1)!(reply);
  await running;
}

/** Answers every request at once from `replies` (by `METHOD url`; the dependencies of any connection by default). */
function serve(d: ReturnType<typeof dashboard>, replies: Record<string, unknown> = {}) {
  d.context.apiRequest = async (url: string, options?: { method?: string }) => {
    const method = options?.method || 'GET';
    d.requests.push({ url, method });
    const reply = replies[method + ' ' + url] ?? (url.endsWith('/dependencies') ? answer(dependencies()) : undefined);
    assert.ok(reply, 'unexpected request: ' + method + ' ' + url);
    return reply;
  };
}

test('opening a row sends one GET for its connection; closing sends nothing', async () => {
  const d = dashboard([connection({ id: 'c 1' })]);
  d.app.toggleDependencies('c 1');
  assert.equal(d.app.dependencyOpen['c 1'], true);
  d.pending[0](answer(dependencies({ connectionId: 'c 1' })));
  await flush();
  d.app.toggleDependencies('c 1');
  await flush();
  assert.equal(Boolean(d.app.dependencyOpen['c 1']), false);
  assert.deepEqual(d.requests, [{ url: '/api/connections/c%201/dependencies', method: 'GET' }]);
});

test('the summary counts rules, pairs and jobs; nothing is shown before an answer', async () => {
  const d = dashboard();
  const running = d.app.loadDependencies('c-j');
  assert.equal(d.app.dependenciesSummary('c-j'), '');
  assert.equal(d.app.dependenciesTimeText('c-j'), 'Loading…');
  d.pending[0](answer(dependencies()));
  await running;
  assert.equal(d.app.dependenciesSummary('c-j'), '2 rules, 15 synced pairs; queue: 3 pending, 0 processing, 1 failed');
  assert.equal(d.app.dependenciesTimeText('c-j'), 'As of ' + d.app.formatDate(AT));
  assert.deepEqual(plain(d.app.dependencyJobs(d.app.dependencyRules('c-j')[0]).map((j: any) => [j.status, j.text])),
    [['PENDING', '3 pending'], ['PROCESSING', '0 processing'], ['FAILED', '1 failed']]);
  assert.equal(d.app.dependencyWorkText(d.app.dependencyRules('c-j')[1]), '1 synced pair; queue: 0 pending, 0 processing, 0 failed');

  await load(d, answer(dependencies({ rules: [] })));
  assert.equal(d.app.dependenciesSummary('c-j'), 'No rule uses this connection');
  assert.equal(d.app.dependenciesSummary('other'), '');
  assert.equal(d.app.dependenciesSummary(null), '');
});

test('a failed first load shows the error and no numbers; a failed refresh keeps the earlier ones', async () => {
  const d = dashboard();
  for (const [reply, error] of [
    [answer({ error: 'Connection not found' }, 404), 'Connection not found'],
    [answer({}, 500), 'The rules and their work could not be loaded'],
    [answer({}), 'The rules and their work could not be loaded'],
  ] as const) {
    await load(d, reply);
    assert.equal(d.app.dependenciesOf('c-j').error, error);
    assert.equal(d.app.dependenciesSummary('c-j'), '');
    assert.equal(d.app.dependenciesTimeText('c-j'), '');
    assert.deepEqual(plain(d.app.dependencyRules('c-j')), []);
  }

  await load(d, answer(dependencies()));
  const refresh = d.app.loadDependencies('c-j');
  assert.equal(d.app.dependenciesTimeText('c-j'), 'As of ' + d.app.formatDate(AT) + ', updating…');
  d.pending.at(-1)!(answer({ error: 'Database is busy' }, 500));
  await refresh;
  assert.equal(d.app.dependenciesOf('c-j').error, 'Database is busy');
  assert.equal(d.app.dependenciesSummary('c-j'), '2 rules, 15 synced pairs; queue: 3 pending, 0 processing, 1 failed');
  assert.equal(d.app.dependenciesTimeText('c-j'), 'As of ' + d.app.formatDate(AT));
});

test('a late answer of an earlier load is dropped', async () => {
  for (const late of [answer(dependencies()), answer({ error: 'late failure' }, 500)]) {
    const d = dashboard();
    const first = d.app.loadDependencies('c-j');
    const second = d.app.loadDependencies('c-j');
    d.pending[1](answer(dependencies({ rules: [] })));
    await second;
    d.pending[0](late);
    await first;
    assert.equal(d.app.dependenciesSummary('c-j'), 'No rule uses this connection');
    assert.deepEqual([d.app.dependenciesOf('c-j').error, d.app.dependenciesOf('c-j').loading], ['', false]);
  }
});

test('the state of a rule: the loaded rule says it unless it is older than the answer', () => {
  const { app } = dashboard();
  app.ruleStateOf = (loaded: { id: string }) => ({ label: 'State of ' + loaded.id, priority: 0 });
  app.integrations = [{ id: 'r1', enabled: true }, { id: 'r2', enabled: true }];
  assert.deepEqual([
    app.dependencyRuleState(rule('r1', 'Loaded')),
    app.dependencyRuleState(rule('r1', 'Unreadable', { unreadable: true })),
    app.dependencyRuleState(rule('r2', 'Disabled since', { enabled: false })),
    app.dependencyRuleState(rule('r3', 'Not loaded')),
    app.dependencyRuleState(rule('r4', 'Not loaded', { enabled: false })),
  ], ['State of r1', 'Configuration cannot be read', 'Disabled', 'Enabled', 'Disabled']);
});

test('other connections to the same site: unknown, none, or listed with their rules', async () => {
  const d = dashboard();
  assert.equal(d.app.dependencySiteNote('c-j'), '');
  await load(d, answer(dependencies({ sameSite: null })));
  assert.equal(d.app.dependencySiteNote('c-j'), 'Not known: the configuration of this connection cannot be read');
  assert.deepEqual(plain(d.app.dependencySiblings('c-j')), []);
  await load(d, answer(dependencies()));
  assert.equal(d.app.dependencySiteNote('c-j'), 'None');

  const used = [{ id: 'r3', name: 'Ops' }, { id: 'r4', name: 'IT' }];
  await load(d, answer(dependencies({ sameSite: [
    { id: 'c-2', name: 'Jira B', siteUnknown: false, usedBy: used },
    { id: 'c-3', name: 'Jira C', siteUnknown: true, usedBy: [] },
  ] })));
  assert.equal(d.app.dependencySiteNote('c-j'), 'Their rules do not depend on this connection');
  assert.deepEqual(plain(d.app.dependencySiblings('c-j').map((s: unknown) => d.app.dependencySiblingText(s))), [
    'used by Ops, IT',
    'not used by any rule; its configuration cannot be read, so it counts as the same site',
  ]);
});

test('a rule link opens Sync rules filtered to the connection and the rule; an unreadable rule leaves the filters empty', () => {
  const { app } = dashboard();
  for (const [unreadable, filters] of [[false, ['c-j', 'Service desk']], [true, ['', '']]] as const) {
    Object.assign(app, { tab: 'connections', ruleSearch: 'old', ruleStateFilter: 'enabled', ruleDirectionFilter: 'BIDIRECTIONAL',
      ruleConnectionFilter: 'old', ruleFolderFilter: 'none', ruleTagFilter: 'eu' });
    app.openDependencyRule('c-j', rule('r1', 'Service desk', unreadable ? { unreadable: true } : {}));
    assert.deepEqual([app.tab, app.ruleConnectionFilter, app.ruleSearch], ['integrations', ...filters]);
    assert.deepEqual([app.ruleStateFilter, app.ruleDirectionFilter, app.ruleFolderFilter, app.ruleTagFilter], ['all', '', '', '']);
  }
});

test('a queue link opens the Queue page on the rule and status; the next visit has no rule filter', () => {
  const d = dashboard();
  d.app.openQueueForRule('rule 1', 'FAILED');
  assert.equal(d.app.tab, 'queue');
  assert.equal(d.requests.length, 0, 'the page loads when the tab opens');
  const listRequest = () => {
    d.requests.length = 0;
    d.app.queueInFlight = false;
    d.app.openQueuePage();
    const url = d.requests.map(r => new URL(r.url, 'http://x')).find(u => u.pathname === '/api/queue' && u.searchParams.get('limit') !== '1')!;
    return [url.searchParams.get('status'), url.searchParams.get('integrationId')];
  };
  assert.deepEqual(listRequest(), ['FAILED', 'rule 1']);
  assert.equal(d.app.queueRule, 'rule 1');
  assert.deepEqual(listRequest(), ['FAILED', null]);
  assert.equal(d.app.queueRule, '');
});

test('an answer updates the Used by line and the counts behind the rule state; a late one does not', async () => {
  const d = dashboard();
  d.app.integrations = [{ id: 'r1', name: 'Service desk', enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'c-j', freshConnectionId: 'c-f' }];
  d.app.integrationSummary = { r1: { links: 1, pendingJobs: 0, failedJobs: 1, currentVersion: 4 } };
  const now = [rule('r1', 'Service desk', { links: 2 }), rule('r7', 'Created meanwhile')];
  const late = d.app.loadDependencies('c-j');
  await load(d, answer(dependencies({ rules: now })));
  d.pending[0](answer(dependencies()));
  await late;
  assert.deepEqual(plain(d.app.connections[0].usedBy), [{ id: 'r1', name: 'Service desk' }, { id: 'r7', name: 'Created meanwhile' }]);
  assert.deepEqual(plain(d.app.integrationSummary), { r1: { links: 2, pendingJobs: 0, failedJobs: 0, currentVersion: 4 } });
  assert.notEqual(d.app.dependencyRuleState(now[0]), 'Failed jobs');
  await load(d, answer(dependencies()));
  assert.equal(d.app.dependencyRuleState(rules()[0]), 'Failed jobs', 'the state agrees with the count beside it');
});

test('a queue link of a rule created after the page was loaded names it in the rule filter', async () => {
  const d = dashboard();
  const created = { id: 'r7', name: 'Created meanwhile', enabled: true, direction: 'BIDIRECTIONAL' };
  d.context.apiRequest = async (url: string) => {
    d.requests.push({ url, method: 'GET' });
    return answer(url === '/api/integrations' ? { integrations: [created], summary: {}, invalid: [] } : { jobs: [], total: 0, hours: [] });
  };
  const label = () => d.app.queueRuleOptions().find((option: { id: string }) => option.id === 'r7')?.name;
  d.app.openQueueForRule('r7', 'PENDING');
  d.app.openQueuePage();
  await flush();
  assert.equal(label(), 'Created meanwhile', 'not "Deleted rule"');
  d.requests.length = 0;
  d.app.openQueuePage();
  await flush();
  assert.equal(d.requests.some(r => r.url === '/api/integrations'), false, 'a plain visit needs no rule list');
});

test('a re-read connection list reloads what is open and closes the rows of deleted connections', async () => {
  const d = dashboard([connection(), connection({ id: 'c-2' }), connection({ id: 'c-3' })]);
  d.app.tab = 'connections';
  serve(d, { 'GET /api/connections': answer({ connections: [connection(), connection({ id: 'c-3' })] }) });
  d.app.toggleDependencies('c-j');
  d.app.toggleDependencies('c-2');
  d.app.openConnectionModal('jira', d.app.connections[2]);
  d.app.toggleFormDependencies();
  await flush();
  d.requests.length = 0;
  await d.app.fetchConnections();
  await flush();
  assert.deepEqual(Object.keys(d.app.dependencyOpen), ['c-j']);
  assert.deepEqual(d.requests.map(r => r.url), ['/api/connections', '/api/connections/c-j/dependencies', '/api/connections/c-3/dependencies']);

  // Elsewhere only the dialog, which other tabs open too, is on the screen.
  d.app.tab = 'inbox';
  d.requests.length = 0;
  await d.app.fetchConnections();
  await flush();
  assert.deepEqual(d.requests.map(r => r.url), ['/api/connections', '/api/connections/c-3/dependencies']);
});

test('a refused delete shows the rules that use the connection now', async () => {
  const error = 'Connection is used by integrations';
  for (const [usedBy, notice] of [
    [[{ id: 'r1', name: 'Service desk' }, { id: 'r5', name: 'New' }], error + '. These rules changed after this page was loaded; the list is updated'],
    [connection().usedBy, error],
  ] as const) {
    const d = dashboard();
    d.app.askConfirm = async () => true;
    serve(d, {
      'DELETE /api/connections/c-j': answer({ error, usedBy }, 409),
      'GET /api/connections/c-j/dependencies': answer({ error: 'Database is busy' }, 500),
    });
    await d.app.deleteConnection(d.app.connections[0]);
    await flush();
    assert.equal(d.app.dependencyOpen['c-j'], true);
    assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), ['DELETE /api/connections/c-j', 'GET /api/connections/c-j/dependencies']);
    assert.deepEqual(plain(d.app.connections[0].usedBy), plain(usedBy), 'the row has the rules of the refusal, also when the details cannot be loaded');
    assert.equal(d.app.dependenciesOf('c-j').error, 'Database is busy');
    assert.deepEqual(plain(d.app.connectionNotice('c-j')), { kind: 'error', text: notice });
    assert.equal(d.app.connectionBusyId, null);
  }
});

test('the site-change question names the rules of the answer and says when they differ from the row', async () => {
  const site = 'Synced pairs of this connection then resolve the same Jira issue keys on the new site';
  for (const [usedBy, details] of [
    [[{ id: 'r9', name: 'Facilities' }], ['Rules using this connection: Facilities', 'These rules changed after this page was loaded', site]],
    [connection().usedBy, ['Rules using this connection: Service desk, HR', site]],
    [[], ['These rules changed after this page was loaded', site]],
  ] as const) {
    const d = dashboard();
    const asked: any[] = [];
    d.app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
    serve(d, { 'PUT /api/connections/c-j': answer({ error: 'The site changes', requiresConfirmation: true, usedBy }, 409) });
    d.app.openConnectionModal('jira', d.app.connections[0]);
    await d.app.saveConnection();
    assert.deepEqual(plain(asked.map(r => r.details)), [details]);
    assert.deepEqual(plain(d.app.connections[0].usedBy), plain(usedBy));
  }
});

test('the dialog loads only when its disclosure opens, and a reopened dialog has it closed', async () => {
  const d = dashboard();
  serve(d);
  d.app.openConnectionModal('jira', d.app.connections[0]);
  assert.equal(d.requests.length, 0);
  d.app.toggleFormDependencies();
  await flush();
  assert.equal(d.app.connectionFormDependenciesOpen, true);
  assert.equal(d.app.dependenciesSummary('c-j'), '2 rules, 15 synced pairs; queue: 3 pending, 0 processing, 1 failed');
  d.app.toggleFormDependencies();
  await flush();
  assert.equal(d.requests.length, 1, 'closing sends nothing');
  d.app.toggleFormDependencies();
  d.app.openConnectionModal('jira', d.app.connections[0]);
  assert.equal(d.app.connectionFormDependenciesOpen, false);
  d.app.openConnectionModal('jira');
  d.app.toggleFormDependencies();
  await flush();
  assert.equal(d.requests.length, 2, 'a new connection has nothing to load');
});

test('the rule filter chip of Synced issues names a rule that cannot be read', () => {
  const { app } = dashboard();
  app.invalidIntegrations = [{ id: 'rule-with-a-long-id', name: 'HR', enabled: true }];
  assert.equal(app.getIntegrationName('rule-with-a-long-id'), 'HR');
  assert.equal(app.getIntegrationName('another-long-id'), 'another-');
});

test('markup: the row panel is behind the button, and the dialog has no links that would drop its form', () => {
  assert.match(html, /@click="toggleDependencies\(c\.id\)"[^>]*:aria-controls="'connection-dependencies-' \+ c\.id"/);
  assert.match(html, /<div :id="'connection-dependencies-' \+ c\.id"[^>]*>\s*<template x-if="dependencyOpen\[c\.id\]">/);
  const start = html.indexOf('id="connection-dialog"');
  const dialog = html.slice(start, html.indexOf('</dialog>', start));
  assert.ok(start > 0 && dialog.includes('@click="toggleFormDependencies()"'));
  assert.doesNotMatch(dialog, /openDependencyRule|openLinksForRule|openQueueForRule/);
});
