import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The Sync rules tab's filters, List / Map switch and topology map (src/web/parts/topology.ts), through the built
// dashboard. The pure layout is tested in dashboardTopologyLayout.test.ts.

/** A fake DOM element: records what the lines drawing and the focus code do to it. */
class FakeElement {
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  listeners: Record<string, Array<() => void>> = {};
  constructor(readonly name: string) {}
  setAttribute(key: string, value: string) { this.attrs[key] = String(value); }
  appendChild(child: FakeElement) { this.children.push(child); return child; }
  addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn); }
  replaceChildren(...children: FakeElement[]) { this.children = children; }
}

interface Harness {
  app: any;
  requests: string[];
  timers: string[];
  store: Record<string, string>;
  focused: string[];
  /** DOM ids `document.getElementById` knows; others give null. */
  known: Set<string>;
  /** The fake `document`: set `activeElement` to say where the focus is. */
  document: { activeElement: unknown; body: object };
  /** The JSON body a request to a URL answers with; `{}` for a URL that is not here. */
  responses: Record<string, unknown>;
}

function dashboard(store: Record<string, string> = {}): Harness {
  const requests: string[] = [];
  const timers: string[] = [];
  const focused: string[] = [];
  const known = new Set<string>();
  const responses: Record<string, unknown> = {};
  const document = {
    documentElement: { classList: { contains: () => false } },
    getElementById: (id: string) => (known.has(id) ? { focus: () => focused.push(id) } : null),
    createElementNS: (_ns: string, name: string) => new FakeElement(name),
    activeElement: null as unknown,
    body: {},
  };
  const context = vm.createContext({
    localStorage: { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v; } },
    document,
    window: { location: { origin: 'http://localhost' }, addEventListener: () => {} },
    console, clearTimeout, Headers, URL,
    setTimeout: () => { timers.push('setTimeout'); return 0; },
    setInterval: () => { timers.push('setInterval'); return 0; },
    apiRequest: (url: string) => { requests.push(url); return Promise.resolve({ ok: true, status: 200, json: async () => responses[url] ?? {} }); },
  });
  const app = loadSyncApp(context);
  app.$nextTick = (fn?: () => void) => { fn?.(); return Promise.resolve(); };
  app.$refs = {};
  return { app, requests, timers, store, focused, known, document, responses };
}

const jiraConn = (id: string, baseUrl: string, extra: Record<string, unknown> = {}) => ({ id, name: `Jira ${id}`, type: 'jira', createdAt: '', updatedAt: '', usedBy: [], config: { baseUrl }, ...extra });
const freshConn = (id: string, domain: string) => ({ id, name: `Fresh ${id}`, type: 'fresh', createdAt: '', updatedAt: '', usedBy: [], config: { domain, platform: 'freshservice' } });
const CONNECTIONS = [
  jiraConn('j1', 'https://one.atlassian.net'), jiraConn('j2', 'https://two.atlassian.net'),
  jiraConn('jbad', '', { unreadable: true, error: 'The stored connection cannot be read', config: undefined }),
  freshConn('f1', 'one.freshservice.com'), freshConn('f2', 'two.freshservice.com'),
];
const rule = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `Rule ${id}`, slug: `slug-${id}`, enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
  jiraConnectionId: 'j1', freshConnectionId: 'f1', freshGroupId: 12, ...over,
});
/** r1 healthy, r6 the same two endpoints, r2 disabled, r3 without a Jira connection, r4 unreadable connection, r5 failed jobs, r7 unrelated. */
const RULES = [
  rule('r1', { name: 'Alpha' }),
  rule('r2', { name: 'Beta', enabled: false, direction: 'JIRA_TO_FRESH', jiraProjectKey: 'OPS', jiraConnectionId: 'j2', freshConnectionId: 'f2', freshGroupId: 5 }),
  rule('r3', { name: 'Gamma', jiraProjectKey: 'NOC', jiraConnectionId: null, freshGroupId: 7 }),
  rule('r4', { name: 'Delta', jiraProjectKey: 'ERR', jiraConnectionId: 'jbad', freshGroupId: 8 }),
  rule('r5', { name: 'Epsilon', jiraProjectKey: 'FAIL', jiraConnectionId: 'j2', freshGroupId: 9 }),
  rule('r6', { name: 'Zeta', direction: 'JIRA_TO_FRESH' }),
  rule('r7', { name: 'Eta', direction: 'FRESH_TO_JIRA', jiraProjectKey: 'OPS', jiraConnectionId: 'j2', freshConnectionId: 'f2', freshGroupId: 5 }),
];

function loaded(store: Record<string, string> = {}, rules: any[] = RULES): Harness {
  const h = dashboard(store);
  const { app } = h;
  app.connections = plain(CONNECTIONS);
  app.integrations = plain(rules);
  app.integrationSummary = { r1: { links: 4, pendingJobs: 0, failedJobs: 0 }, r5: { links: 2, pendingJobs: 0, failedJobs: 1 }, r6: { links: 1, pendingJobs: 0, failedJobs: 0 } };
  const poll = (id: string, direction: string) => ({ integrationId: id, direction, lastCompletedAt: '2026-12-10T12:00:00Z' });
  app.health = {
    checkedAt: '2026-12-10T12:00:00Z', status: 'ok', rateLimits: [],
    polling: ['r1', 'r6', 'r5', 'r7'].flatMap(id => [poll(id, 'JIRA_TO_FRESH'), poll(id, 'FRESH_TO_JIRA')]),
  };
  return h;
}

const ids = (list: Array<{ id: string }>) => plain(list.map(r => r.id));
/** A details region stub: records `focus` and `scrollIntoView` in `log`; `contains` is true for the nodes in `inside`. */
const detailsStub = (log: string[], inside: unknown[] = []) => ({
  focus: () => log.push('focus'),
  scrollIntoView: (options: { block: string }) => log.push('scroll ' + options.block),
  contains: (node: unknown) => inside.includes(node),
});
const chipOf = (app: any, ruleId: string) => app.topologyLayout.rules.find((c: any) => c.rule.id === ruleId);

test('each filter keeps the matching rules, they combine, and nothing filtered keeps the list order', () => {
  const { app } = loaded();
  assert.deepEqual(ids(app.filteredIntegrations), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
  assert.equal(app.ruleFiltersActive, false);

  app.ruleSearch = ' ALPHA ';
  assert.deepEqual(ids(app.filteredIntegrations), ['r1'], 'name, case-insensitive and trimmed');
  app.ruleSearch = 'slug-r3';
  assert.deepEqual(ids(app.filteredIntegrations), ['r3'], 'slug');
  app.ruleSearch = 'ops';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r7'], 'project key');
  app.ruleSearch = 'fresh f2';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r7'], 'Freshworks connection name');
  app.ruleSearch = 'jira jbad';
  assert.deepEqual(ids(app.filteredIntegrations), ['r4'], 'Jira connection name');
  app.ruleSearch = 'group 9';
  assert.deepEqual(ids(app.filteredIntegrations), ['r5'], 'Freshworks target');
  app.ruleSearch = 'unknown connection';
  assert.deepEqual(ids(app.filteredIntegrations), [], 'a rule without a connection does not match a made-up name');
  app.clearRuleFilters();

  app.ruleStateFilter = 'enabled';
  assert.deepEqual(ids(app.filteredIntegrations), ['r1', 'r3', 'r4', 'r5', 'r6', 'r7']);
  app.ruleStateFilter = 'disabled';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2']);
  app.ruleStateFilter = 'attention';
  assert.deepEqual(ids(app.filteredIntegrations), ['r3', 'r4', 'r5'], 'no connection, unreadable connection and failed jobs');
  app.clearRuleFilters();

  app.ruleDirectionFilter = 'JIRA_TO_FRESH';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r6']);
  app.clearRuleFilters();

  app.ruleConnectionFilter = 'j2';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r5', 'r7'], 'a Jira connection');
  app.ruleConnectionFilter = 'f2';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r7'], 'a Freshworks connection');
  app.clearRuleFilters();

  app.ruleDirectionFilter = 'JIRA_TO_FRESH';
  app.ruleConnectionFilter = 'j2';
  app.ruleStateFilter = 'disabled';
  app.ruleSearch = 'beta';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2'], 'all four together');
  app.ruleSearch = 'alpha';
  assert.deepEqual(ids(app.filteredIntegrations), []);
  assert.equal(app.ruleFiltersActive, true);

  app.clearRuleFilters();
  assert.equal(app.ruleFiltersActive, false);
  assert.deepEqual([app.ruleSearch, app.ruleStateFilter, app.ruleDirectionFilter, app.ruleConnectionFilter], ['', 'all', '', '']);
  assert.equal(app.filteredIntegrations.length, 7);
});

test('showRulesList switches to the list and moves the focus to the List radio', () => {
  const { app } = loaded();
  const calls: string[] = [];
  app.$refs = { rulesViewList: { focus: () => calls.push('focus') } };
  app.setRulesView('map');
  app.showRulesList();
  assert.equal(app.rulesView, 'list');
  assert.deepEqual(calls, ['focus']);
});

test('the filters survive a switch to the map and back', () => {
  const { app } = loaded();
  app.ruleSearch = 'ops';
  app.ruleStateFilter = 'enabled';
  app.setRulesView('map');
  assert.deepEqual(ids(app.filteredIntegrations), ['r7']);
  assert.equal(app.topologyLayout.rules.length, 1, 'the map shows the filtered rules');
  app.setRulesView('list');
  assert.deepEqual([app.ruleSearch, app.ruleStateFilter], ['ops', 'enabled']);
  assert.deepEqual(ids(app.filteredIntegrations), ['r7']);
});

test('the view is stored, a stored map is restored, and anything else opens the list', () => {
  const first = dashboard();
  assert.equal(first.app.rulesView, 'list');
  first.app.setRulesView('map');
  assert.equal(first.store['syncHub.rulesView'], 'map');
  first.app.setRulesView('grid');
  assert.equal(first.app.rulesView, 'map', 'another value is ignored');
  assert.equal(first.store['syncHub.rulesView'], 'map');
  first.app.setRulesView('list');
  assert.equal(first.store['syncHub.rulesView'], 'list');

  assert.equal(dashboard({ 'syncHub.rulesView': 'map' }).app.rulesView, 'map');
  for (const stored of ['list', 'MAP', '', 'grid', '1']) assert.equal(dashboard({ 'syncHub.rulesView': stored }).app.rulesView, 'list', stored);
});

test('a view switch ends the map selection', () => {
  const { app } = loaded();
  app.selectTopology('rule:r1');
  app.setRulesView('list');
  assert.equal(app.topologySelectedId, '');
});

test('switching views, drawing, selecting, keys, details, filtering and zooming make no request and start no timer', async () => {
  const { app, requests, timers, known } = loaded();
  const svg = new FakeElement('svg');
  app.$refs = { topologyEdges: svg, topologyDetails: detailsStub([]) };
  app.setRulesView('map');
  app.drawTopology();
  const hit = svg.children.find(g => g.attrs['data-rule-id'] === 'r1')!.children.find(c => c.attrs.class === 'topology-edge-hit')!;
  hit.listeners.click[0]();
  assert.equal(app.topologySelectedId, 'rule:r1');
  assert.ok(app.topologyRuleDetails.rule.id === 'r1');
  const chip = chipOf(app, 'r1');
  known.add(app.topologyDomId(chip.jiraEndpointId));
  const key = (name: string, id: string) => app.onTopologyKey({ key: name, target: { id: app.topologyDomId(id) }, preventDefault() {} });
  key('ArrowLeft', chip.id);
  app.onTopologyFocus({ target: { id: app.topologyDomId(chip.id) } });
  app.selectTopology(chip.jiraEndpointId, { detail: 0 });
  assert.ok(app.topologyDependentRules.length > 0);
  assert.ok(app.topologyRows.length > 0);
  assert.ok(app.topologySelectionStatus.length > 0);
  app.topologyTableOpen = true;
  app.drawTopology();
  key('Escape', chip.id);
  app.selectTopology('rule:r7', { detail: 0 });
  app.ruleSearch = 'a';
  app.zoomTopology(0.25);
  app.zoomTopology(-0.5);
  app.resetTopologyZoom();
  app.clearTopologySelection();
  assert.ok(app.topologyLayout.rules.length > 0);
  assert.ok(app.topologySummary.length > 0);
  assert.equal(app.isTopologyDimmed('rule:r1'), false);
  app.setRulesView('list');
  await Promise.resolve();
  assert.deepEqual(requests, []);
  assert.deepEqual(timers, []);

  for (const file of ['src/web/parts/topology.ts', 'src/web/topology.ts']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /setInterval|setTimeout|requestAnimationFrame|ResizeObserver|\$watch|api\.request|fetch/, file);
  }
});

test('the pair count and the state of the map are the list\'s and the Overview\'s', () => {
  const { app } = loaded({}, RULES.slice(0, 6));
  const overview = new Map<string, any>(app.overviewRules.map((r: any) => [r.id, r]));
  assert.equal(overview.size, 6, 'the Overview shows six rules at most');
  const rows = new Map<string, any>(app.topologyRows.map((r: any) => [r.id, r]));
  const expected: Record<string, string> = {
    r1: 'Healthy', r2: 'Disabled', r3: 'Check connections', r4: 'Check connections', r5: 'Failed jobs', r6: 'Healthy',
  };
  for (const [id, label] of Object.entries(expected)) {
    const found = app.integrations.find((r: any) => r.id === id);
    assert.equal(app.ruleStateOf(found).label, label, id);
    assert.equal(rows.get(id).state, label, `${id} in the map`);
    assert.equal(overview.get(id).status, label, `${id} in the Overview`);
    assert.equal(rows.get(id).pairs, app.ruleSummaryOf(id).links, `${id} pairs`);
  }
  assert.equal(rows.get('r1').pairs, 4);
  assert.equal(rows.get('r2').pairs, 0, 'a rule without a summary has none');
  // The chip's visible count is topologyPairsText (its binding is pinned in the markup test).
  const byId = (id: string) => app.integrations.find((r: any) => r.id === id);
  assert.equal(app.topologyPairsText(byId('r1')), '4 pairs');
  assert.equal(app.topologyPairsText(byId('r6')), '1 pair');
  assert.equal(app.topologyPairsText(byId('r2')), '0 pairs');
  assert.deepEqual(plain(app.ruleStateOf(app.integrations[0])), { label: 'Healthy', priority: 3 });
  assert.equal(app.topologyChipLabel(chipOf(app, 'r1')), 'Rule Alpha: Bidirectional, 4 pairs, Healthy');
  assert.equal(app.topologyChipLabel(chipOf(app, 'r6')), 'Rule Zeta: Jira → Freshworks, 1 pair, Healthy');
});

test('the text alternative has one row per rule with both sides in words', () => {
  const { app } = loaded();
  const rows = plain(app.topologyRows);
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.map((r: any) => r.id).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
  assert.deepEqual(rows.map((r: any) => r.id), app.topologyLayout.rules.map((c: any) => c.rule.id), 'chip order');
  const r1 = rows.find((r: any) => r.id === 'r1');
  assert.deepEqual(r1, {
    id: 'r1', name: 'Alpha', direction: 'Bidirectional', jira: 'one.atlassian.net / Jira j1 / SD', fresh: 'one.freshservice.com / Fresh f1 / Group 12', pairs: 4, state: 'Healthy',
  });
  assert.equal(rows.find((r: any) => r.id === 'r3').jira, 'Not assigned / No Jira connection / NOC');
  assert.equal(rows.find((r: any) => r.id === 'r4').jira, 'Site unknown / Jira jbad / ERR');
});

test('the summary uses singular and plural forms', () => {
  const { app } = loaded();
  assert.equal(app.topologySummary, '7 rules between 5 Jira projects and 5 Freshworks targets');
  app.ruleSearch = 'alpha';
  assert.equal(app.topologySummary, '1 rule between 1 Jira project and 1 Freshworks target');
});

test('two rules between the same nodes are two chips, and their shared endpoint dims neither but dims an unrelated rule', () => {
  const { app } = loaded();
  app.selectTopology('rule:r1');
  assert.equal(app.topologySelectedRule.rule.id, 'r1');
  app.selectTopology('rule:r6');
  assert.equal(app.topologySelectedRule.rule.id, 'r6');
  assert.equal(app.topologySelectedNode, null);

  const shared = chipOf(app, 'r1').jiraEndpointId;
  assert.equal(chipOf(app, 'r6').jiraEndpointId, shared, 'the two rules share the endpoint');
  app.selectTopology(shared);
  assert.equal(app.topologySelectedRule, null);
  assert.equal(app.topologySelectedNode.kind, 'endpoint');
  assert.equal(app.isTopologyDimmed('rule:r1'), false);
  assert.equal(app.isTopologyDimmed('rule:r6'), false);
  assert.equal(app.isTopologyDimmed('rule:r7'), true);
  assert.equal(app.isTopologyDimmed(shared), false, 'the selected node itself');
  assert.deepEqual(plain(app.topologyDependentRules.map((c: any) => c.rule.id)), ['r1', 'r6']);
  assert.equal(app.topologyNodeSummary, '2 rules depend on this project.');
  assert.equal(app.topologySelectedNodeTitle, 'Jira project SD in Jira j1 (one.atlassian.net)');
  const unrelated = chipOf(app, 'r7');
  assert.equal(app.isTopologyDimmed(unrelated.jiraEndpointId), true, 'a node that shares no rule');
  assert.equal(app.isTopologyDimmed(chipOf(app, 'r1').freshEndpointId), false, 'a node that shares a rule');
});

test('selecting a rule lights its chip, its two endpoints and their connections and sites only', () => {
  const { app } = loaded();
  assert.equal(app.isTopologyDimmed('rule:r1'), false, 'nothing selected dims nothing');
  app.selectTopology('rule:r1');
  const lit = new Set(['rule:r1']);
  const chip = chipOf(app, 'r1');
  for (const endpoint of app.topologyLayout.endpoints.filter((e: any) => [chip.jiraEndpointId, chip.freshEndpointId].includes(e.id))) {
    lit.add(endpoint.id); lit.add(endpoint.connectionNodeId); lit.add(endpoint.siteId);
  }
  assert.equal(lit.size, 7);
  const every = [...app.topologyLayout.sites, ...app.topologyLayout.connections, ...app.topologyLayout.endpoints, ...app.topologyLayout.rules];
  for (const element of every) assert.equal(app.isTopologyDimmed(element.id), !lit.has(element.id), element.id);
  assert.equal(app.isTopologyDimmed('rule:r6'), true, 'another rule on the same endpoints is dimmed');

  const details = plain(app.topologyRuleDetails);
  assert.equal(details.rule.id, 'r1');
  assert.deepEqual(details.jira, { site: 'one.atlassian.net', connection: 'Jira j1', target: 'SD', problem: '' });
  assert.deepEqual(details.fresh, { site: 'one.freshservice.com', connection: 'Fresh f1', target: 'Group 12', problem: '' });
  assert.deepEqual([details.state.label, details.direction, details.pairs, details.issueType], ['Healthy', 'Bidirectional', 4, 'Task']);
});

test('the details of a rule name what is wrong with a connection', () => {
  const { app } = loaded();
  app.selectTopology('rule:r4');
  assert.equal(app.topologyRuleDetails.jira.problem, 'Cannot be read: The stored connection cannot be read');
  app.selectTopology('rule:r3');
  assert.equal(app.topologyRuleDetails.jira.problem, 'Not assigned');
  app.integrations[3].jiraConnectionId = 'gone';
  app.selectTopology('rule:r4');
  assert.equal(app.topologyRuleDetails.jira.problem, 'Not found');
  assert.equal(app.topologyRuleDetails.jira.connection, 'Unknown connection');
});

test('selecting again clears, and a selection the filters remove counts as none', () => {
  const { app } = loaded();
  app.selectTopology('rule:r7');
  assert.equal(app.topologySelectedId, 'rule:r7');
  app.selectTopology('rule:r7');
  assert.equal(app.topologySelectedId, '');

  app.selectTopology('rule:r7');
  app.ruleSearch = 'alpha';
  assert.equal(app.topologySelectedRule, null);
  assert.equal(app.topologySelectedNode, null);
  assert.equal(app.topologyRuleDetails, null);
  assert.equal(app.isTopologyDimmed('rule:r1'), false, 'a stale selection dims nothing');
  app.ruleSearch = '';
  assert.equal(app.topologySelectedRule.rule.id, 'r7', 'it comes back with its rule');

  app.integrations = app.integrations.filter((r: any) => r.id !== 'r7');
  assert.equal(app.topologySelectedRule, null, 'a deleted rule');
});

test('a node selection lists its rules and names the connection and site of an endpoint', () => {
  const { app } = loaded();
  const site = chipOf(app, 'r1').jiraEndpointId;
  app.selectTopology(app.topologyLayout.endpoints.find((e: any) => e.id === site).siteId);
  assert.equal(app.topologySelectedNode.kind, 'site');
  assert.equal(app.topologySelectedNodeTitle, 'Jira site one.atlassian.net');
  assert.equal(app.topologyNodeSummary, '2 rules depend on this site.');
  app.selectTopology('rule:r1');
  app.selectTopology(chipOf(app, 'r7').freshEndpointId);
  assert.equal(app.topologyNodeSummary, '2 rules depend on this target.');
  assert.equal(app.topologySelectedNodeTitle, 'Freshworks target Group 5 in Fresh f2 (two.freshservice.com)');
  app.ruleSearch = 'alpha';
  app.selectTopology(chipOf(app, 'r1').freshEndpointId);
  assert.equal(app.topologyNodeSummary, '1 rule depends on this target.');
  assert.equal(app.topologyNodeLabel('connection', { side: 'fresh', label: 'Main', ruleIds: ['a'], issue: 'unreadable' }), 'Freshworks connection Main, Cannot be read, 1 rule');
  assert.equal(app.topologyNodeLabel('endpoint', { side: 'jira', label: 'SD', ruleIds: ['a', 'b'] }), 'Jira project SD, 2 rules');
  assert.equal(app.topologyNodeLabel('endpoint', { side: 'jira', label: 'SD', ruleIds: ['a'], connectionLabel: 'Jira Prod', siteLabel: 'acme.atlassian.net' }), 'Jira project SD in Jira Prod (acme.atlassian.net), 1 rule');
});

test('two connections that share a project key give two endpoints with different names; an unassigned side adds no parentheses', () => {
  const { app } = loaded({}, [
    rule('a1', { name: 'One', jiraProjectKey: 'SD', jiraConnectionId: 'j1' }),
    rule('a2', { name: 'Two', jiraProjectKey: 'SD', jiraConnectionId: 'j2' }),
    rule('a3', { name: 'Three', jiraProjectKey: 'NOC', jiraConnectionId: null }),
  ]);
  const named = (ruleId: string) => {
    const endpoint = app.topologyLayout.endpoints.find((e: any) => e.id === chipOf(app, ruleId).jiraEndpointId);
    return [app.topologyNodeLabel('endpoint', endpoint), endpoint.id] as const;
  };
  assert.equal(named('a1')[0], 'Jira project SD in Jira j1 (one.atlassian.net), 1 rule');
  assert.equal(named('a2')[0], 'Jira project SD in Jira j2 (two.atlassian.net), 1 rule');
  assert.equal(named('a3')[0], 'Jira project NOC in No Jira connection, 1 rule');
  app.selectTopology(named('a2')[1]);
  assert.equal(app.topologySelectedNodeTitle, 'Jira project SD in Jira j2 (two.atlassian.net)');
  app.selectTopology(named('a3')[1]);
  assert.equal(app.topologySelectedNodeTitle, 'Jira project NOC in No Jira connection');
  const broken = loaded({}, [rule('b1', { jiraProjectKey: 'ERR', jiraConnectionId: 'jbad' })]).app;
  broken.selectTopology(chipOf(broken, 'b1').jiraEndpointId);
  assert.equal(broken.topologySelectedNodeTitle, 'Jira project ERR in Jira jbad (Site unknown)');
});

test('the status line says what is selected, for a screen reader', () => {
  const { app } = loaded();
  assert.equal(app.topologySelectionStatus, '');
  app.selectTopology('rule:r1');
  assert.equal(app.topologySelectionStatus, 'Rule Alpha selected');
  app.integrations[0].name = '';
  assert.equal(app.topologySelectionStatus, 'Rule Unnamed integration selected');
  app.selectTopology(chipOf(app, 'r1').jiraEndpointId);
  assert.equal(app.topologySelectionStatus, 'Jira project SD in Jira j1 (one.atlassian.net) selected');
  app.selectTopology('site:nope');
  assert.equal(app.topologySelectionStatus, '', 'a selection the layout does not hold');
  app.clearTopologySelection();
  assert.equal(app.topologySelectionStatus, '');
});

test('a keyboard activation focuses the details, a pointer or a line selection scrolls them into view', () => {
  const { app, focused } = loaded();
  const ran: string[] = [];
  app.$refs = { topologyDetails: detailsStub(ran) };
  app.selectTopology('rule:r1', { detail: 0 });
  assert.deepEqual(ran, ['focus'], 'a keyboard click (detail 0)');
  ran.length = 0;
  app.selectTopology('rule:r7', { detail: 1 });
  assert.deepEqual(ran, ['scroll nearest'], 'a pointer click');
  ran.length = 0;
  app.selectTopology('rule:r6');
  assert.deepEqual(ran, ['scroll nearest'], 'a click on a line passes no event');
  ran.length = 0;
  app.selectTopology('rule:r6', { detail: 0 });
  assert.deepEqual(ran, [], 'selecting the selected one again clears it and moves nothing');
  assert.equal(app.topologySelectedId, '');
  assert.deepEqual(focused, []);
});

test('Close returns the focus to the element only when it was in the details or lost', () => {
  const { app, focused, known, document } = loaded();
  const inside = { name: 'Close button' };
  const elsewhere = { name: 'another element' };
  app.$refs = { topologyDetails: detailsStub([], [inside]) };
  const select = () => { app.selectTopology('rule:r1'); known.add(app.topologyDomId('rule:r1')); };

  document.activeElement = inside;
  select(); app.clearTopologySelection();
  assert.deepEqual(focused, ['topo-rule%3Ar1'], 'focus inside the details');
  focused.length = 0;
  for (const lost of [null, document.body]) {
    document.activeElement = lost;
    select(); app.clearTopologySelection();
    assert.deepEqual(focused, ['topo-rule%3Ar1'], 'focus lost');
    focused.length = 0;
  }
  document.activeElement = elsewhere;
  select(); app.clearTopologySelection();
  assert.deepEqual(focused, [], 'focus stays where the user put it');
  assert.equal(app.topologySelectedId, '');

  document.activeElement = inside;
  app.selectTopology('rule:r7');
  app.clearTopologySelection();
  assert.deepEqual(focused, [], 'an element that is not drawn is skipped');
  app.clearTopologySelection();
  assert.deepEqual(focused, [], 'nothing selected, nothing to focus');
});

test('DOM ids hold no whitespace and read back to the layout id', () => {
  const { app } = loaded();
  const layout = app.topologyLayout;
  const all = [...layout.sites, ...layout.connections, ...layout.endpoints, ...layout.rules].map((e: any) => e.id);
  assert.ok(all.some((id: string) => /\s/.test(id)), 'a Freshworks site id holds a newline: that is why the ids are encoded');
  for (const id of all) {
    const domId = app.topologyDomId(id);
    assert.doesNotMatch(domId, /\s/, domId);
    assert.ok(domId.startsWith('topo-'));
    assert.equal(decodeURIComponent(domId.slice('topo-'.length)), id);
  }
  assert.equal(app.topologyDomId('rule:r1'), 'topo-rule%3Ar1');
  const seen: string[] = [];
  app.topologyFocusId = '';
  app.onTopologyFocus({ target: { id: app.topologyDomId(layout.sites.find((s: any) => s.side === 'fresh').id) } });
  seen.push(app.topologyFocusId);
  assert.ok(/\s/.test(seen[0]), 'the remembered id is the layout id, decoded');
  app.onTopologyFocus({ target: { id: 'topo-%E0%A4%A' } });
  assert.equal(app.topologyFocusId, seen[0], 'a malformed id is not a map element');
  app.onTopologyFocus({ target: { id: 'rules-search' } });
  app.onTopologyFocus({ target: null });
  assert.equal(app.topologyFocusId, seen[0], 'another element');
});

test('Escape clears the selection, an arrow key moves the focus to a neighbour, and a modified or other key is left alone', () => {
  const { app, focused, known } = loaded();
  const key = (keyName: string, id: string, modifiers: Record<string, boolean> = {}) => {
    const event = { key: keyName, target: { id }, prevented: false, preventDefault() { this.prevented = true; }, ...modifiers };
    app.onTopologyKey(event);
    return event;
  };
  app.selectTopology('rule:r1');
  assert.equal(key('Escape', app.topologyDomId('rule:r1')).prevented, false);
  assert.equal(app.topologySelectedId, '');

  const chip = chipOf(app, 'r1');
  known.add(app.topologyDomId(chip.jiraEndpointId));
  const left = key('ArrowLeft', app.topologyDomId(chip.id));
  assert.equal(left.prevented, true);
  assert.deepEqual(focused, [app.topologyDomId(chip.jiraEndpointId)]);

  const none = key('ArrowLeft', app.topologyDomId(chip.jiraEndpointId));
  assert.equal(none.prevented, false, 'nothing is left of a Jira element: the key is untouched');
  assert.equal(focused.length, 1);

  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
    assert.equal(key('ArrowLeft', app.topologyDomId(chip.id), { [modifier]: true }).prevented, false, modifier);
  }
  assert.equal(focused.length, 1, 'no focus move with a modifier');

  assert.equal(key('a', app.topologyDomId(chip.id)).prevented, false, 'other keys');
  assert.equal(key('ArrowDown', 'something-else').prevented, false, 'an element that is not on the map');
  assert.equal(key('ArrowLeft', 'topo-%E0%A4%A').prevented, false, 'a malformed id');
  assert.equal(focused.length, 1);
});

test('the map is one tab stop: the remembered element, else the selected one, else the first chip', () => {
  const { app } = loaded();
  const layout = app.topologyLayout;
  const everyId: string[] = [...layout.sites, ...layout.connections, ...layout.endpoints, ...layout.rules].map((e: any) => e.id);
  const stops = () => everyId.filter(id => app.topologyTabIndex(id) === 0);
  const others = () => everyId.every(id => [0, -1].includes(app.topologyTabIndex(id)));
  const focus = (id: string) => app.onTopologyFocus({ target: { id: app.topologyDomId(id) } });

  assert.deepEqual(stops(), [layout.rules[0].id], 'nothing remembered or selected: the first chip');
  app.selectTopology('rule:r7');
  assert.deepEqual(stops(), ['rule:r7'], 'the selected element');
  const endpoint = chipOf(app, 'r2').jiraEndpointId;
  focus(endpoint);
  assert.deepEqual(stops(), [endpoint], 'the remembered element wins over the selection');
  assert.ok(others());

  app.ruleSearch = 'alpha';
  assert.deepEqual(stops(), [app.topologyLayout.rules[0].id], 'a filter removed both: the first chip');
  app.ruleSearch = '';
  app.topologyFocusId = 'rule:gone';
  assert.deepEqual(stops(), ['rule:r7'], 'a remembered element that is no longer drawn: the selected one');
  app.ruleSearch = 'alpha';
  assert.equal(stops().length, 1, 'exactly one with a stale selection too');
  app.clearTopologySelection();
  focus('rule:r1');
  assert.deepEqual(stops(), ['rule:r1']);
  assert.equal(app.topologyTabIndex('nope'), -1);
});

test('dimming keeps text readable: no opacity, quieter borders and slate-400 text for unrelated boxes', () => {
  const { app } = loaded();
  const chip = chipOf(app, 'r1');
  const siteOf = (endpointId: string) => app.topologyLayout.endpoints.find((e: any) => e.id === endpointId).siteId;
  assert.equal(app.topologyTextClass(chip.id, 'strong'), 'text-fg');
  assert.equal(app.topologyTextClass(chip.jiraEndpointId, 'normal'), 'text-slate-200');
  assert.equal(app.topologyFrameClass(siteOf(chip.jiraEndpointId)), 'border-slate-700');
  assert.equal(app.topologyBoxClass(chip.id), 'border-slate-700 hover:border-slate-500');

  app.selectTopology('rule:r1');
  const unrelated = chipOf(app, 'r7');
  assert.equal(app.topologyTextClass(unrelated.id, 'strong'), 'text-slate-400');
  assert.equal(app.topologyTextClass(unrelated.jiraEndpointId, 'normal'), 'text-slate-400');
  assert.equal(app.topologyBoxClass(unrelated.id), 'border-slate-800 hover:border-slate-500');
  assert.equal(app.topologyFrameClass(siteOf(unrelated.jiraEndpointId)), 'border-slate-800');
  assert.equal(app.topologyTextClass('rule:r1', 'strong'), 'text-fg');
  assert.equal(app.topologyBoxClass('rule:r1'), 'border-fg ring-1 ring-fg', 'the selected one');
  assert.equal(app.topologyBoxClass(chip.jiraEndpointId), 'border-slate-500', 'a related one');
  assert.equal(app.topologyFrameClass(siteOf(chip.jiraEndpointId)), 'border-slate-500');
  assert.equal(app.topologyTextClass(chip.jiraEndpointId, 'normal'), 'text-slate-200');
});

test('the zoom steps by a quarter within 50% and 150%, and the style objects follow it', () => {
  const { app } = loaded();
  app.ruleSearch = 'alpha';
  const { width, height } = app.topologyLayout;
  assert.equal(app.topologyZoomLabel, '100%');
  assert.deepEqual(plain(app.topologyCanvasStyle), { width: `${width}px`, height: `${height}px`, transform: 'scale(1)' });
  for (let i = 0; i < 5; i++) app.zoomTopology(0.25);
  assert.equal(app.topologyZoom, 1.5);
  assert.equal(app.topologyZoomLabel, '150%');
  assert.equal(app.topologyCanZoomIn, false);
  assert.deepEqual(plain(app.topologySizerStyle), { width: `${width * 1.5}px`, height: `${height * 1.5}px` });
  assert.deepEqual(plain(app.topologyCanvasStyle), { width: `${width}px`, height: `${height}px`, transform: 'scale(1.5)' });
  for (let i = 0; i < 6; i++) app.zoomTopology(-0.25);
  assert.equal(app.topologyZoom, 0.5);
  assert.equal(app.topologyZoomLabel, '50%');
  assert.equal(app.topologyCanZoomOut, false);
  assert.equal(app.topologyCanZoomIn, true);
  app.zoomTopology(0.25);
  assert.equal(app.topologyZoomLabel, '75%');
  app.resetTopologyZoom();
  assert.equal(app.topologyZoom, 1);
  assert.deepEqual(plain(app.topologyBoxStyle({ x: 16, y: 20, width: 272, height: 56 })), { left: '16px', top: '20px', width: '272px', height: '56px' });
  for (const style of [app.topologySizerStyle, app.topologyCanvasStyle, app.topologyBoxStyle({ x: 1, y: 2, width: 3, height: 4 })]) {
    assert.ok(Object.values(plain(style)).every(v => typeof v === 'string'), 'an object of strings, never a style string');
  }
});

test('the layout is built once for the bindings of one render and again when its inputs change', () => {
  const { app } = loaded();
  const first = app.topologyLayout;
  assert.equal(app.topologyLayout, first, 'the same object while nothing changed');
  app.integrations[0].name = 'Renamed';
  assert.notEqual(app.topologyLayout, first, 'a rule changed in place');
  assert.equal(app.topologyLayout.rules.find((c: any) => c.rule.id === 'r1').rule.name, 'Renamed');
  const second = app.topologyLayout;
  app.connections[0].name = 'Renamed connection';
  assert.notEqual(app.topologyLayout, second, 'a connection changed in place');
  const third = app.topologyLayout;
  app.integrations = plain(app.integrations);
  assert.notEqual(app.topologyLayout, third, 'the rule objects were replaced');
});

test('drawTopology draws nothing without the svg, and the look flags reach the drawn groups', () => {
  const { app } = loaded();
  app.drawTopology();

  const svg = new FakeElement('svg');
  app.$refs = { topologyEdges: svg };
  app.selectTopology('rule:r1');
  app.drawTopology();
  const groups = new Map(svg.children.map(g => [g.attrs['data-rule-id'], g]));
  assert.equal(groups.size, 7);
  const classes = (id: string) => (groups.get(id)!.attrs.class).split(' ');
  assert.ok(classes('r1').includes('is-selected'));
  assert.ok(!classes('r1').includes('is-dimmed'));
  assert.ok(classes('r7').includes('is-dimmed'));
  assert.ok(classes('r6').includes('is-dimmed'));
  assert.ok(classes('r2').includes('is-disabled'));
  assert.ok(!classes('r1').includes('is-disabled'));
  for (const id of ['r3', 'r4', 'r5']) assert.ok(classes(id).includes('is-failing'), `${id} failing`);
  for (const id of ['r1', 'r2', 'r6', 'r7']) assert.ok(!classes(id).includes('is-failing'), `${id} not failing`);
  assert.equal(svg.children.at(-1), groups.get('r1'), 'the selected rule is drawn last, on top');

  app.clearTopologySelection();
  app.drawTopology();
  assert.ok(svg.children.every(g => !g.attrs.class.includes('is-dimmed') && !g.attrs.class.includes('is-selected')));

  const hit = groups.get('r7')!;
  app.drawTopology();
  const fresh = svg.children.find(g => g.attrs['data-rule-id'] === 'r7')!;
  assert.notEqual(fresh, hit, 'a redraw replaces the groups');
  const line = fresh.children.find(c => c.attrs.class === 'topology-edge-hit')!;
  line.listeners.click[0]();
  assert.equal(app.topologySelectedId, 'rule:r7');
  assert.equal(app.topologySelectedRule.rule.id, 'r7');
});

/** The health-driven rules: h0 Poll failed (priority 0), h1 Poll overdue (1), h2 Awaiting poll (2), h3 Catching up (2). */
function withHealthRules() {
  const rules = [...RULES,
    rule('h0', { name: 'Theta', jiraProjectKey: 'H0', direction: 'JIRA_TO_FRESH' }),
    rule('h1', { name: 'Iota', jiraProjectKey: 'H1', direction: 'JIRA_TO_FRESH' }),
    rule('h2', { name: 'Kappa', jiraProjectKey: 'H2', direction: 'JIRA_TO_FRESH' }),
    rule('h3', { name: 'Lambda', jiraProjectKey: 'H3', direction: 'JIRA_TO_FRESH' }),
  ];
  const harness = loaded({}, rules);
  const poll = (id: string, over: Record<string, unknown>) => ({ integrationId: id, direction: 'JIRA_TO_FRESH', lastCompletedAt: '2026-12-10T12:00:00Z', ...over });
  harness.app.health.polling.push(poll('h0', { lastError: 'boom' }), poll('h1', { stale: true }), poll('h3', { coverage: 'CATCHING_UP' }));
  return harness;
}

test('the health report sets the states Poll failed, Poll overdue, Awaiting poll and Catching up, and the attention filter keeps priorities 0 and 1 only', () => {
  const { app } = withHealthRules();
  const state = (id: string) => plain(app.ruleStateOf(app.integrations.find((r: any) => r.id === id)));
  assert.deepEqual(state('h0'), { label: 'Poll failed', priority: 0 });
  assert.deepEqual(state('h1'), { label: 'Poll overdue', priority: 1 });
  assert.deepEqual(state('h2'), { label: 'Awaiting poll', priority: 2 });
  assert.deepEqual(state('h3'), { label: 'Catching up', priority: 2 });
  app.ruleStateFilter = 'attention';
  assert.deepEqual(ids(app.filteredIntegrations), ['r3', 'r4', 'r5', 'h0', 'h1'], 'failing and overdue, not waiting or catching up');
  app.ruleStateFilter = 'all';

  const svg = new FakeElement('svg');
  app.$refs = { topologyEdges: svg };
  app.drawTopology();
  const failing = svg.children.filter(g => g.attrs.class.includes('is-failing')).map(g => g.attrs['data-rule-id']).sort();
  assert.deepEqual(failing, ['h0', 'r3', 'r4', 'r5'], 'only priority 0 is drawn in the critical colour');
});

test('a connection that is not in the list, or is of the other product, is Check connections once the list is held', () => {
  const rules = [
    rule('r1', { name: 'Alpha' }),
    rule('gone', { name: 'Gone', jiraProjectKey: 'GONE', jiraConnectionId: 'deleted' }),
    rule('swap', { name: 'Swap', jiraProjectKey: 'SWAP', freshConnectionId: 'j2' }),
  ];
  const { app } = loaded({}, rules);
  app.health.polling.push(...['gone', 'swap'].flatMap(id => ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'].map(direction => ({ integrationId: id, direction, lastCompletedAt: '2026-12-10T12:00:00Z' }))));
  const state = (id: string) => plain(app.ruleStateOf(app.integrations.find((r: any) => r.id === id)));
  const issues = (id: string) => {
    const { jiraConnectionId, freshConnectionId } = chipOf(app, id).rule;
    return [`conn:jira:${jiraConnectionId}`, `conn:fresh:${freshConnectionId}`].map(node => app.topologyLayout.connections.find((c: any) => c.id === node).issue);
  };
  const failingLines = () => {
    const svg = new FakeElement('svg');
    app.$refs = { topologyEdges: svg };
    app.drawTopology();
    return svg.children.filter(g => g.attrs.class.includes('is-failing')).map(g => g.attrs['data-rule-id']).sort();
  };

  // Before the first load a missing connection says nothing yet; a connection of the other product is known already.
  assert.deepEqual(state('gone'), { label: 'Healthy', priority: 3 });
  assert.deepEqual(state('swap'), { label: 'Check connections', priority: 0 });

  app.connectionsLoaded = true;
  assert.deepEqual(issues('gone'), ['missing', ''], 'the map marks the same connection Not found');
  assert.deepEqual(issues('swap'), ['', 'missing']);
  assert.deepEqual(state('gone'), { label: 'Check connections', priority: 0 });
  assert.deepEqual(state('r1'), { label: 'Healthy', priority: 3 });
  assert.equal(app.topologyRows.find((r: any) => r.id === 'gone').state, 'Check connections');
  assert.equal(app.overviewRules.find((r: any) => r.id === 'gone').status, 'Check connections');
  assert.deepEqual(failingLines(), ['gone', 'swap'], 'the lines of both rules are drawn as failing');
  app.ruleStateFilter = 'attention';
  assert.deepEqual(ids(app.filteredIntegrations), ['gone', 'swap']);
  app.clearRuleFilters();

  // A failed refresh that left no list (the map is not drawn then) is not proof that a connection is gone.
  app.connections = [];
  app.connectionsError = true;
  assert.deepEqual(state('r1'), { label: 'Healthy', priority: 3 });
  assert.deepEqual(state('gone'), { label: 'Healthy', priority: 3 });
});

test('a refresh of the connections drops a Connection filter on a connection that is gone, and keeps one that is still listed', async () => {
  const { app, responses } = loaded();
  app.ruleConnectionFilter = 'f2';
  responses['/api/connections'] = { connections: plain(CONNECTIONS) };
  await app.fetchConnections();
  assert.equal(app.ruleConnectionFilter, 'f2');

  responses['/api/connections'] = { connections: plain(CONNECTIONS.filter(c => c.id !== 'f2')) };
  await app.fetchConnections();
  assert.equal(app.ruleConnectionFilter, '', 'the select has no option for it, so it would show All connections over a filter still applied');
  assert.equal(app.ruleFiltersActive, false);
  assert.equal(app.filteredIntegrations.length, 7);

  // A refresh that fails keeps the list, and with it the filter.
  app.ruleConnectionFilter = 'j2';
  responses['/api/connections'] = { error: 'boom' };
  const error = console.error;
  console.error = () => {};
  try { await app.fetchConnections(); } finally { console.error = error; }
  assert.equal(app.connectionsError, true);
  assert.equal(app.ruleConnectionFilter, 'j2');
});

test('the lines are redrawn from what the part reads: the health report changes a rule\'s failing flag', () => {
  const { app } = loaded();
  const svg = new FakeElement('svg');
  app.$refs = { topologyEdges: svg };
  const failing = () => svg.children.filter(g => g.attrs.class.includes('is-failing')).map(g => g.attrs['data-rule-id']).sort();
  app.drawTopology();
  assert.deepEqual(failing(), ['r3', 'r4', 'r5']);
  const poll = app.health.polling.find((p: any) => p.integrationId === 'r1' && p.direction === 'FRESH_TO_JIRA');
  poll.lastError = 'The poll failed';
  app.drawTopology();
  assert.deepEqual(failing(), ['r1', 'r3', 'r4', 'r5']);
  delete poll.lastError;
  app.drawTopology();
  assert.deepEqual(failing(), ['r3', 'r4', 'r5']);
});

test('50 rules: the layout, the rows and a full draw complete and every rule appears once', () => {
  const rules = Array.from({ length: 50 }, (_, i) => rule(`m${i}`, {
    name: `Many ${i}`, jiraProjectKey: `P${i % 7}`, jiraConnectionId: i % 3 ? 'j1' : 'j2', freshConnectionId: i % 4 ? 'f1' : 'f2', freshGroupId: 100 + (i % 5),
    direction: ['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA'][i % 3], enabled: i % 6 !== 0,
  }));
  const { app } = loaded({}, rules);
  const svg = new FakeElement('svg');
  app.$refs = { topologyEdges: svg };
  app.selectTopology(app.topologyLayout.rules[10].jiraEndpointId);
  app.drawTopology();
  assert.equal(svg.children.length, 50);
  assert.equal(app.topologyLayout.rules.length, 50);
  const rows = plain(app.topologyRows);
  assert.equal(new Set(rows.map((r: any) => r.id)).size, 50);
  assert.deepEqual(rows.map((r: any) => r.id).sort(), rules.map(r => r.id).sort());
  const dimmed = app.topologyLayout.rules.filter((c: any) => app.isTopologyDimmed(c.id)).length;
  assert.ok(dimmed > 0 && dimmed < 50, 'a node dims the rules that do not depend on it');
});

/** A parsed element of the markup. */
interface MarkupNode {
  name: string;
  attrs: Record<string, string>;
  parent: MarkupNode | null;
  children: MarkupNode[];
  /** The text directly inside the element. */
  text: string;
}

/** The elements of a slice of markup as a tree (attribute values decoded). */
function parseMarkup(markup: string): MarkupNode {
  const root: MarkupNode = { name: '#root', attrs: {}, parent: null, children: [], text: '' };
  let current = root;
  const parser = new Parser({
    onopentag(name, attrs) {
      const node: MarkupNode = { name, attrs, parent: current, children: [], text: '' };
      current.children.push(node);
      current = node;
    },
    ontext(text) { current.text += text; },
    onclosetag() { current = current.parent ?? root; },
  });
  parser.write(markup);
  parser.end();
  return root;
}

function descendants(node: MarkupNode): MarkupNode[] {
  return node.children.flatMap(child => [child, ...descendants(child)]);
}

const ancestors = (node: MarkupNode): MarkupNode[] => (node.parent ? [node.parent, ...ancestors(node.parent)] : []);
const isAlpineAttribute = (name: string) => /^(@|:|x-)/.test(name);

/** Every call `name(` in an Alpine expression, string literals left out. */
function calledNames(expression: string): string[] {
  return [...expression.replace(/'[^']*'/g, "''").matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)].map(m => m[1]);
}

/** Evaluates one markup expression against the dashboard object, the way Alpine scopes it. */
function evaluate(app: any, expression: string): unknown {
  return vm.runInContext(`with (app) { (${expression}) }`, vm.createContext({ app }));
}

const between = (from: string, to: string) => {
  const start = dashboardHtml.indexOf(from);
  const end = dashboardHtml.indexOf(to, start);
  assert.ok(start > 0 && end > start, `${from} ... ${to}`);
  return dashboardHtml.slice(start, end);
};

const MAP_TEMPLATE = '<template x-if="tab === \'integrations\' &amp;&amp; rulesView === \'map\' &amp;&amp; filteredIntegrations.length > 0 &amp;&amp; connectionsLoaded &amp;&amp; (!connectionsError || connections.length > 0)">';
const mapMarkup = () => between(MAP_TEMPLATE, '<!-- Empty state when no integrations exist -->');
const TOOLBAR_START = '<!-- Filters and the List / Map switch -->';

test('the markup has the view switch, the filtered list and the map inside its x-if template', () => {
  const toolbar = between(TOOLBAR_START, '<!-- Rule rows whose stored configuration');
  assert.match(toolbar, /role="radiogroup" aria-label="Sync rules view"/);
  assert.match(toolbar, /@click="setRulesView\('list'\)"[\s\S]*?List\s*<\/button>/);
  assert.match(toolbar, /@click="setRulesView\('map'\)"[\s\S]*?Map\s*<\/button>/);
  assert.equal([...toolbar.matchAll(/role="radio"/g)].length, 2);
  assert.match(toolbar, /<label for="rules-search"[^>]*>Search<\/label>\s*<input id="rules-search" type="search" x-model="ruleSearch"/);
  for (const id of ['rules-state', 'rules-direction', 'rules-connection']) assert.match(toolbar, new RegExp(`<label for="${id}"`));
  assert.match(toolbar, /role="status"[^>]*'Showing ' \+ filteredIntegrations\.length \+ ' of ' \+ integrations\.length \+ ' rules'/);
  const radios = descendants(parseMarkup(toolbar)).filter(n => n.attrs.role === 'radio');
  assert.deepEqual(radios.map(n => n.attrs[':aria-checked']), ["rulesView === 'list' ? 'true' : 'false'", "rulesView === 'map' ? 'true' : 'false'"]);

  const list = between('<!-- Integration rules list -->', '<!-- No rule passes the filters');
  assert.match(list, /<template x-for="item in filteredIntegrations" :key="item\.id">/);
  assert.doesNotMatch(list, /x-for="item in integrations"/);
  assert.match(list, /ruleStateOf\(item\)\.label/);
  assert.match(list, /x-show="rulesView === 'list' &amp;&amp; integrations\.length > 0"/);

  // The map exists only inside its x-if template, once the connection list has loaded.
  const map = mapMarkup();
  assert.ok(map.includes('x-ref="topologyEdges"') && map.includes('x-ref="topologyDetails"') && map.includes('x-effect="drawTopology()"'));
  assert.ok(map.includes(`:view-box.camel="'0 0 ' + topologyLayout.width + ' ' + topologyLayout.height"`), 'the svg binds viewBox through .camel');
  assert.equal(dashboardHtml.split('x-ref="topologyEdges"').length, 2, 'the svg exists once, inside the template');
  assert.equal(dashboardHtml.split('x-ref="topologyDetails"').length, 2);
  assert.ok(dashboardHtml.indexOf('x-ref="topologyEdges"') > dashboardHtml.indexOf(MAP_TEMPLATE));
  assert.match(map, /role="region" aria-label="Selection details"/);
  assert.doesNotMatch(map, /aria-live/, 'the focusable details region is not a live region');
  assert.match(map, /<p class="sr-only" role="status" x-text="topologySelectionStatus"><\/p>/);
  assert.match(map, /aria-controls="topology-table"/);
  assert.match(map, /x-for="row in \(topologyTableOpen \? topologyRows : \[\]\)"/);
  assert.match(map, /aria-label="Map zoom"/);
  assert.match(map, /Rules that share a node are not in conflict because of that alone: each rule has its own filters\./);
  for (const header of ['Rule', 'Direction', 'Jira', 'Freshworks', 'Pairs', 'State']) assert.match(map, new RegExp(`<th scope="col"[^>]*>${header}</th>`));
});

test('the four kinds of map buttons carry the id, click, pressed state and tab stop; the viewport holds the key and focus handlers', () => {
  const root = parseMarkup(mapMarkup());
  const all = descendants(root);
  const kinds: Array<[string, string]> = [['site', 'sites'], ['connection', 'connections'], ['endpoint', 'endpoints'], ['chip', 'rules']];
  const viewport = all.filter(n => n.attrs['@keydown'] === 'onTopologyKey($event)');
  assert.equal(viewport.length, 1);
  assert.equal(viewport[0].attrs['@focusin'], 'onTopologyFocus($event)', 'the same element sees the focus');
  const details = all.find(n => n.attrs['x-ref'] === 'topologyDetails')!;
  assert.ok(!ancestors(details).includes(viewport[0]), 'the details region is not inside the viewport');
  for (const [variable, collection] of kinds) {
    const templates = all.filter(n => n.name === 'template' && n.attrs['x-for'] === `${variable} in topologyLayout.${collection}`);
    assert.equal(templates.length, 1, collection);
    const buttons = descendants(templates[0]).filter(n => n.name === 'button');
    assert.equal(buttons.length, 1, `${collection}: one button`);
    const button = buttons[0];
    assert.equal(button.attrs.type, 'button');
    assert.equal(button.attrs[':id'], `topologyDomId(${variable}.id)`);
    assert.equal(button.attrs['@click'], `selectTopology(${variable}.id, $event)`);
    assert.equal(button.attrs[':tabindex'], `topologyTabIndex(${variable}.id)`);
    assert.equal(button.attrs[':aria-pressed'], `topologySelectedId === ${variable}.id ? 'true' : 'false'`);
    assert.ok(ancestors(button).includes(viewport[0]), `${collection}: inside the viewport`);
    assert.ok(!ancestors(button).some(n => n.name === 'template' && n.attrs['x-for'] && !n.attrs['x-for'].startsWith(`${variable} in`)), 'one x-for only');
  }
});

test('the chip shows the pair count and the state of the list and the Overview', () => {
  const chipTemplate = descendants(parseMarkup(mapMarkup())).find(n => n.name === 'template' && n.attrs['x-for'] === 'chip in topologyLayout.rules')!;
  const bindings = descendants(chipTemplate).map(n => n.attrs['x-text']).filter(Boolean);
  assert.ok(bindings.includes('topologyPairsText(chip.rule)'), 'the pair count');
  assert.ok(bindings.includes('ruleStateOf(chip.rule).label'), 'the state');
});

test('every selectTopology call in the page passes $event, so a keyboard activation keeps its focus', () => {
  const calls = [...dashboardHtml.matchAll(/selectTopology\(([^)]*)\)/g)].map(m => m[1]);
  assert.equal(calls.length, 5, 'four map buttons and the dependent rules');
  for (const args of calls) assert.match(args, /^[\w.]+, \$event$/, args);
});

test('the conflict sentence is inside the node details and shows for two or more rules only', () => {
  const sentence = descendants(parseMarkup(mapMarkup())).find(n => n.name === 'p' && n.text.includes('Rules that share a node are not in conflict'))!;
  assert.ok(sentence, 'the sentence');
  const template = ancestors(sentence).find(n => n.name === 'template')!;
  assert.equal(template.attrs['x-if'], 'topologySelectedNode');
  const { app } = loaded();
  app.selectTopology(chipOf(app, 'r1').jiraEndpointId);
  assert.equal(app.topologySelectedNode.ruleIds.length, 2);
  assert.equal(evaluate(app, sentence.attrs['x-show']), true, 'two rules share the endpoint');
  app.ruleSearch = 'alpha';
  assert.equal(app.topologySelectedNode.ruleIds.length, 1, 'the same endpoint, now with one rule');
  assert.equal(evaluate(app, sentence.attrs['x-show']), false, 'one rule');
});

test('only the two buttons of the rule details call a member that makes a request; every other binding is on an explicit list of request-free members', () => {
  const root = parseMarkup(between(TOOLBAR_START, '<!-- Rule rows whose stored configuration') + between('<!-- No rule passes the filters', '<!-- Empty state when no integrations exist -->'));
  const requestFree = new Set([
    'clearRuleFilters', 'clearTopologySelection', 'connectionLabel', 'drawTopology', 'onTopologyFocus', 'onTopologyKey', 'resetTopologyZoom', 'ruleStateOf', 'selectTopology', 'setRulesView', 'showRulesList',
    'topologyBoxClass', 'topologyBoxStyle', 'topologyChipLabel', 'topologyDomId', 'topologyFrameClass', 'topologyIssueText', 'topologyNodeLabel', 'topologyPairsText', 'topologyRuleCount',
    'topologyTabIndex', 'topologyTextClass', 'zoomTopology',
  ]);
  const requesting: Array<{ name: string; element: string; attribute: string }> = [];
  for (const element of descendants(root)) {
    for (const [attribute, value] of Object.entries(element.attrs)) {
      if (!isAlpineAttribute(attribute)) continue;
      for (const name of calledNames(attribute === 'x-for' ? value.replace(/^[\w\s,()]+?\s+in\s+/, '') : value)) {
        if (requestFree.has(name)) continue;
        requesting.push({ name, element: element.name, attribute });
      }
    }
  }
  assert.deepEqual(requesting.map(r => r.name).sort(), ['openLinksForRule', 'openWizardEdit']);
  assert.deepEqual(requesting.map(r => `${r.element} ${r.attribute}`), ['button @click', 'button @click'], 'each is the click of a button');
  const buttons = descendants(root).filter(n => n.name === 'button' && /^open(LinksForRule|WizardEdit)\(/.test(n.attrs['@click'] ?? ''));
  assert.deepEqual(buttons.map(n => n.attrs['@click']), ['openLinksForRule(topologyRuleDetails.rule.id)', 'openWizardEdit(topologyRuleDetails.rule)']);
  for (const button of buttons) assert.equal(ancestors(button).find(n => n.name === 'template')!.attrs['x-if'], 'topologyRuleDetails');
});

test('an unreadable rule row stays listed, and some block of the tab is always shown', () => {
  const region = parseMarkup(between(TOOLBAR_START, '<!-- Empty state when no integrations exist -->') + '<!-- -->');
  const nodes = descendants(region);
  const one = (predicate: (n: MarkupNode) => boolean, what: string) => {
    const found = nodes.filter(predicate);
    assert.equal(found.length, 1, what);
    return found[0];
  };
  const empty = descendants(parseMarkup(dashboardHtml)).filter(n => n.attrs['x-show'] === 'integrations.length === 0 && invalidIntegrations.length === 0');
  assert.equal(empty.length, 1, 'the empty state');
  const blocks: Record<string, string> = {
    toolbar: one(n => n.attrs['x-show'] === 'integrations.length > 0', 'toolbar').attrs['x-show'],
    invalid: one(n => n.attrs['aria-label'] === 'Rules with invalid configuration', 'invalid rows').attrs['x-show'],
    list: one(n => n.attrs['aria-label'] === 'Integration rules', 'rule list').attrs['x-show'],
    noMatch: one(n => (n.attrs['x-show'] ?? '').includes('filteredIntegrations.length === 0'), 'no-match card').attrs['x-show'],
    connectionsAlert: one(n => n.attrs.role === 'alert' && (n.attrs['x-show'] ?? '').includes('connectionsError'), 'connections alert').attrs['x-show'],
    map: one(n => n.name === 'template' && (n.attrs['x-if'] ?? '').includes("rulesView === 'map'"), 'map').attrs['x-if'],
    empty: empty[0].attrs['x-show'],
  };
  const alert = one(n => n.attrs.role === 'alert' && (n.attrs['x-show'] ?? '').includes('connectionsError'), 'connections alert');
  assert.match(descendants(alert).map(n => n.text).join(' ') + alert.text, /connection list could not be loaded, so the map cannot be drawn\. Reload the page to try again\./);
  assert.ok(descendants(alert).some(n => n.name === 'button' && n.attrs['@click'] === 'showRulesList()'), 'a button to the list');

  for (const rules of [0, 3]) for (const invalid of [0, 1]) for (const view of ['list', 'map']) for (const connections of ['loaded', 'error', 'stale', 'loading']) {
    const { app } = loaded({}, RULES.slice(0, rules));
    app.invalidIntegrations = invalid ? [{ id: 'bad', name: 'Unreadable' }] : [];
    app.rulesView = view;
    app.tab = 'integrations';
    app.connectionsLoaded = connections !== 'loading';
    app.connectionsError = connections === 'error' || connections === 'stale';
    // 'error': the first load failed and no list is held; 'stale': a later refresh failed but the list is still held.
    if (connections === 'error') app.connections = [];
    const shown = Object.keys(blocks).filter(name => evaluate(app, blocks[name]));
    const state = `${rules} rules, ${invalid} invalid, ${view}, connections ${connections}`;
    if (invalid) assert.ok(shown.includes('invalid'), `${state}: the unreadable row is shown (${shown})`);
    assert.ok(shown.length > 0, `${state}: something is shown`);
    assert.equal(shown.includes('map'), rules > 0 && view === 'map' && connections !== 'loading' && connections !== 'error', `${state}: map (${shown})`);
    assert.equal(shown.includes('connectionsAlert'), rules > 0 && view === 'map' && connections === 'error', `${state}: alert (${shown})`);
    assert.equal(shown.includes('list'), rules > 0 && view === 'list', `${state}: list`);
    if (!rules && !invalid) assert.deepEqual(shown, ['empty'], state);
  }
});
