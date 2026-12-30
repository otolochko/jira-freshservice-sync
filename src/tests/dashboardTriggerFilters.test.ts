import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, dashboardSource, loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => '', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const messages: Array<{ message: string; type?: string }> = [];
  const requests: Array<{ url: string; body: any }> = [];
  app.notify = (message: string, type?: string) => messages.push({ message, type });
  app.fetchIntegrations = async () => {};
  app.fetchConnections = async () => {};
  app.fetchStats = async () => {};
  context.apiRequest = async (url: string, init: { body: string }) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({}) };
  };
  return { app, messages, requests };
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const cond = (field: string, operator = 'CONTAINS', value = 'x') => ({ field, operator, value });

function readyApp() {
  const ctx = dashboard();
  ctx.app.wizardForm = {
    jiraProjectKey: 'ABC', jiraIssueType: 'Task', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f',
    statusMappings: [], priorityMappings: [], fieldMappings: [], freshResolveFields: [],
    triggerFilters: ctx.app.normalizeTriggerFilters(null),
  };
  return ctx;
}

test('filterRows flattens the tree with types, paths, depths and live node references', () => {
  const { app } = readyApp();
  const sub = { match: 'ALL', conditions: [cond('c')] };
  const group = { match: 'ANY', conditions: [cond('b'), sub] };
  const top = cond('a');
  app.wizardForm.triggerFilters.jiraFilters.all = [top, group];
  const rows = app.filterRows('jiraFilters', 'all');
  assert.deepEqual(
    plain(rows.map((r: any) => [r.type, r.path.join('.'), r.depth])),
    [['condition', '0', 0], ['group', '1', 0], ['condition', '1.0', 1], ['group', '1.1', 1],
      ['condition', '1.1.0', 2], ['groupEnd', '1.1', 1], ['groupEnd', '1', 0]],
  );
  assert.equal(rows[0].node, app.wizardForm.triggerFilters.jiraFilters.all[0]);
  rows[2].node.field = 'edited';
  assert.equal(app.wizardForm.triggerFilters.jiraFilters.all[1].conditions[0].field, 'edited');
  assert.equal(app.countFilterConditions('jiraFilters', 'all'), 3);
});

test('addFilterNode and removeFilterNode work by path, including subgroups', () => {
  const { app } = readyApp();
  const all = () => app.wizardForm.triggerFilters.freshFilters.all;
  app.addFilterNode('freshFilters', 'all', [], app.newFilterGroup());
  assert.deepEqual(JSON.parse(JSON.stringify(all())), [{ match: 'ANY', conditions: [cond('', 'CONTAINS', '')] }]);
  app.addFilterNode('freshFilters', 'all', [0], app.newFilterGroup());
  app.addFilterNode('freshFilters', 'all', [0, 1], app.newFilterCondition());
  assert.equal(all()[0].conditions[1].conditions.length, 2);
  app.addFilterNode('freshFilters', 'all', [0, 1], app.newFilterGroup());
  assert.equal(all()[0].conditions[1].conditions.length, 2, 'a subgroup may not contain groups');
  app.removeFilterNode('freshFilters', 'all', [0, 1, 0]);
  assert.equal(all()[0].conditions[1].conditions.length, 1);
  app.removeFilterNode('freshFilters', 'all', [0, 1]);
  assert.equal(all()[0].conditions.length, 1);
  app.removeFilterNode('freshFilters', 'all', [0, 0]);
  assert.equal(all()[0].conditions.length, 0, 'removing the last child keeps the empty group');
  app.removeFilterNode('freshFilters', 'all', [0]);
  assert.equal(all().length, 0);
});

test('addPresetFilter dedupes at top level and ignores groups', () => {
  const { app } = readyApp();
  app.wizardForm.triggerFilters.jiraFilters.all = [{ match: 'ANY', conditions: [cond('labels', 'CONTAINS', 'v')] }];
  app.addPresetFilter('jiraFilters', 'all', 'labels', 'CONTAINS', 'v');
  app.addPresetFilter('jiraFilters', 'all', 'LABELS', 'CONTAINS', 'V');
  assert.equal(app.wizardForm.triggerFilters.jiraFilters.all.length, 2);
});

test('normalizeTriggerFilters handles a legacy flat array and deep-copies nested groups', () => {
  const { app } = dashboard();
  const legacy = [cond('labels')];
  const fromLegacy = app.normalizeTriggerFilters({ jiraFilters: legacy });
  assert.equal(fromLegacy.jiraFilters.all.length, 1);
  assert.notEqual(fromLegacy.jiraFilters.all[0], legacy[0]);
  assert.deepEqual(plain(fromLegacy.freshFilters), { all: [], newItems: [], synced: [] });

  const source = { freshFilters: { all: [{ match: 'ALL', conditions: [cond('a'), { match: 'ANY', conditions: [cond('b')] }] }], newItems: [], synced: [] } };
  const copy = app.normalizeTriggerFilters(source);
  assert.deepEqual(JSON.parse(JSON.stringify(copy.freshFilters.all)), JSON.parse(JSON.stringify(source.freshFilters.all)));
  const srcGroup = source.freshFilters.all[0] as any;
  const copyGroup = copy.freshFilters.all[0];
  assert.notEqual(copyGroup, srcGroup);
  assert.notEqual(copyGroup.conditions, srcGroup.conditions);
  assert.notEqual(copyGroup.conditions[0], srcGroup.conditions[0]);
  assert.notEqual(copyGroup.conditions[1].conditions[0], srcGroup.conditions[1].conditions[0]);
});

test('save rejects a condition without a field and an empty group without sending a request', async () => {
  const { app, messages, requests } = readyApp();
  app.wizardForm.triggerFilters.jiraFilters.newItems = [cond('  ')];
  await app.saveWizardIntegration();
  assert.equal(requests.length, 0);
  assert.equal(messages.at(-1)!.type, 'error');
  assert.match(messages.at(-1)!.message, /Jira NEW items filters has a condition without a field/);

  app.wizardForm.triggerFilters.jiraFilters.newItems = [];
  app.wizardForm.triggerFilters.freshFilters.synced = [{ match: 'ANY', conditions: [] }];
  await app.saveWizardIntegration();
  assert.equal(requests.length, 0);
  assert.match(messages.at(-1)!.message, /SYNCED items filters has an empty group/);
  assert.equal(app.wizardTab, 'filters');
});

test('save clears the value of IS_EMPTY / IS_NOT_EMPTY conditions, including inside groups', async () => {
  const { app, messages, requests } = readyApp();
  app.wizardForm.triggerFilters.jiraFilters.all = [
    cond('labels', 'IS_EMPTY', 'stale'),
    { match: 'ANY', conditions: [cond('status', 'IS_NOT_EMPTY', 'stale'), cond('priority', 'IN', ' a, b ')] },
  ];
  await app.saveWizardIntegration();
  assert.equal(messages.length, 1, 'only the success notification');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.triggerFilters.jiraFilters.all, [
    { field: 'labels', operator: 'IS_EMPTY', value: '' },
    { match: 'ANY', conditions: [
      { field: 'status', operator: 'IS_NOT_EMPTY', value: '' },
      { field: 'priority', operator: 'IN', value: 'a, b' },
    ] },
  ]);
});

test('markup renders the filter rows of the trigger filters and of a field condition with all eight operators', () => {
  // Alpine has no partial templates: the field settings hold a second copy of the row editor, with the same operators.
  assert.deepEqual([...html.matchAll(/x-for="row in filterRows\(([^)]*)\)/g)].map(m => m[1]), ["sc.side, sc.scope", "block.side, 'condition'"]);
  for (const op of ['CONTAINS', 'NOT_CONTAINS', 'EQUALS', 'NOT_EQUALS', 'STARTS_WITH', 'IN', 'IS_EMPTY', 'IS_NOT_EMPTY']) {
    assert.equal((html.match(new RegExp(`<option value="${op}">`, 'g')) || []).length, 2, op);
  }
  assert.doesNotMatch(dashboardSource, /newFilterInputs|addFilterFromInput/);
});

test('the tree editor serves the condition of the open field settings, and reading it writes nothing', () => {
  const { app } = readyApp();
  app.wizardForm.fieldMappings = [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_x', direction: 'BIDIRECTIONAL' }];
  assert.deepEqual(plain(app.filterRows('jiraFilters', 'condition')), [], 'no field settings are open');
  app.openFieldSettings(app.wizardForm.fieldMappings[0], 0);
  assert.equal(app.countFilterConditions('jiraFilters', 'condition'), 0);
  assert.equal(app.selectedFieldMapping.condition, undefined, 'reading creates nothing');
  app.addFilterNode('jiraFilters', 'condition', [], app.newFilterCondition());
  app.addFilterNode('jiraFilters', 'condition', [], app.newFilterGroup());
  app.addFilterNode('jiraFilters', 'condition', [1], app.newFilterGroup());
  app.addFilterNode('jiraFilters', 'condition', [1, 1], app.newFilterGroup());
  assert.deepEqual(plain(app.filterRows('jiraFilters', 'condition').map((r: any) => [r.type, r.path.join('.')])),
    [['condition', '0'], ['group', '1'], ['condition', '1.0'], ['group', '1.1'], ['condition', '1.1.0'], ['groupEnd', '1.1'], ['groupEnd', '1']]);
  app.removeFilterNode('jiraFilters', 'condition', [1]);
  assert.equal(app.selectedFieldMapping.condition.jiraFilters.length, 1);
  assert.equal(app.selectedFieldMapping.condition.freshFilters, undefined);
  assert.equal(app.wizardForm.fieldMappings[0].condition, undefined, 'the row is unchanged until the settings are saved');
  assert.equal(app.countFilterConditions('jiraFilters', 'all'), 0, 'the trigger filters are another list');
});
