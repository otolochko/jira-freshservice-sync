import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The Status and Priority matrix stages of the rule editor (JFSHD-107): Freshworks statuses from the connection with a
// numeric fallback, a direction per status and priority row, the custom statuses counted as closed by the linked
// sweep, and the Jira transition fields and paths. The save body is pinned in dashboardWriteSafety, the unsaved-changes
// guard in dashboardWizardGuard and the metadata load in dashboardFreshRouting.

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const messages: Array<{ message: string; type?: string }> = [];
  app.notify = (message: string, type?: string) => messages.push({ message, type });
  return { app, context, messages };
}

const DEFAULTS = [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 4, name: 'Resolved' }, { id: 5, name: 'Closed' }];
const LOADED = [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 4, name: 'Resolved' }, { id: 5, name: 'Closed' },
  { id: 6, name: 'Waiting on Customer' }, { id: 9000, name: 'Assigned to AI Agent' }];

test('Freshworks status options: the four defaults until the connection\'s statuses load, a saved unknown code kept', () => {
  const { app } = dashboard();
  for (const current of ['', undefined, null, '2', 4, 'abc', '1.5', '0', '-3']) {
    assert.deepEqual(plain(app.getAvailableFreshStatuses(current)), DEFAULTS, String(current));
  }
  // Not loaded yet: the saved code is offered as is, not called missing.
  assert.deepEqual(plain(app.getAvailableFreshStatuses('7')), [...DEFAULTS, { id: 7, name: 'Status 7' }]);

  app.freshStatuses = LOADED;
  assert.deepEqual(plain(app.getAvailableFreshStatuses('6')), LOADED);
  assert.deepEqual(plain(app.getAvailableFreshStatuses(9000)), LOADED);
  assert.deepEqual(plain(app.getAvailableFreshStatuses('7')), [...LOADED, { id: 7, name: 'Status 7 (not found)' }]);
  assert.equal(app.freshStatuses.length, LOADED.length, 'the loaded list is not changed');
});

test('closed status checkboxes: custom statuses of the connection and every saved code, sorted', () => {
  const { app } = dashboard();
  app.wizardForm.freshClosedStatuses = [];
  assert.deepEqual(plain(app.wizardFreshClosedStatusOptions), [], 'nothing loaded or saved');
  app.wizardForm.freshClosedStatuses = [12, 6];
  assert.deepEqual(plain(app.wizardFreshClosedStatusOptions), [{ id: 6, name: 'Status 6' }, { id: 12, name: 'Status 12' }]);

  app.freshStatuses = LOADED;
  assert.deepEqual(plain(app.wizardFreshClosedStatusOptions), [
    { id: 6, name: 'Waiting on Customer' }, { id: 12, name: 'Status 12 (not found)' }, { id: 9000, name: 'Assigned to AI Agent' },
  ], 'defaults 2-5 are never offered; a saved code the connection lacks can still be unticked');
  assert.deepEqual(plain(app.wizardForm.freshClosedStatuses), [12, 6], 'the options never write the form');
});

test('adding a closed status code: 6 or more, once, at most 50, and the input cleared', () => {
  const { app, messages } = dashboard();
  app.wizardForm.freshClosedStatuses = [7];
  for (const value of ['', 5, 2, 0, -6, 6.5, 'abc', 2147483648]) {
    app.freshClosedStatusInput = value;
    app.addFreshClosedStatus();
    assert.deepEqual(plain(app.wizardForm.freshClosedStatuses), [7], String(value));
    assert.equal(app.freshClosedStatusInput, value, 'kept for correction');
  }
  assert.equal(messages.length, 8);
  assert.ok(messages.every(m => m.type === 'error' && /6 or more/.test(m.message)));

  app.freshClosedStatusInput = 9000;
  app.addFreshClosedStatus();
  app.freshClosedStatusInput = '7';
  app.addFreshClosedStatus();
  assert.deepEqual(plain(app.wizardForm.freshClosedStatuses), [7, 9000], 'a code already there is kept once');
  assert.equal(app.freshClosedStatusInput, '');

  app.wizardForm.freshClosedStatuses = Array.from({ length: 50 }, (_, i) => i + 6);
  app.freshClosedStatusInput = 100;
  app.addFreshClosedStatus();
  assert.equal(app.wizardForm.freshClosedStatuses.length, 50, 'the API accepts at most 50');
});

test('transition field and path rows: add, remove and the API caps of 20', () => {
  const { app } = dashboard();
  app.openWizardNew();
  app.addJiraTransitionFieldRow();
  app.addJiraTransitionPathRow();
  assert.deepEqual(plain(app.wizardForm.jiraTransitionFields), [{ jiraStatus: '', field: '', value: '' }]);
  assert.deepEqual(plain(app.wizardForm.jiraTransitionPaths), [{ jiraStatus: '', via: ['', ''] }]);
  app.removeJiraTransitionFieldRow(0);
  app.removeJiraTransitionPathRow(0);
  assert.deepEqual([app.wizardForm.jiraTransitionFields.length, app.wizardForm.jiraTransitionPaths.length], [0, 0]);
  for (let i = 0; i < 25; i++) {
    app.addJiraTransitionFieldRow();
    app.addJiraTransitionPathRow();
  }
  assert.deepEqual([app.wizardForm.jiraTransitionFields.length, app.wizardForm.jiraTransitionPaths.length], [20, 20]);
});

test('a new rule starts with empty lists; an edit normalises missing lists and a path without intermediate statuses', () => {
  const { app } = dashboard();
  app.openWizardNew();
  assert.deepEqual(plain([app.wizardForm.jiraTransitionFields, app.wizardForm.jiraTransitionPaths, app.wizardForm.freshClosedStatuses]), [[], [], []]);

  app.openWizardEdit({ id: 'r1', name: 'Rule', jiraProjectKey: 'SD' });
  assert.deepEqual(plain([app.wizardForm.jiraTransitionFields, app.wizardForm.jiraTransitionPaths, app.wizardForm.freshClosedStatuses]), [[], [], []]);

  const saved = {
    id: 'r1', name: 'Rule', jiraProjectKey: 'SD',
    jiraTransitionFields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress'] }, { jiraStatus: 'Closed' }],
    freshClosedStatuses: [6, 9000],
  };
  app.openWizardEdit(saved);
  assert.deepEqual(plain(app.wizardForm.jiraTransitionFields), saved.jiraTransitionFields);
  assert.deepEqual(plain(app.wizardForm.jiraTransitionPaths), [{ jiraStatus: 'Done', via: ['In Progress'] }, { jiraStatus: 'Closed', via: [] }]);
  assert.deepEqual(plain(app.wizardForm.freshClosedStatuses), [6, 9000]);
  app.wizardForm.jiraTransitionPaths[0].via.push('Review');
  assert.deepEqual(saved.jiraTransitionPaths[0].via, ['In Progress'], 'a deep copy');
  assert.equal(app.freshClosedStatusInput, '');
});

test('a save rejected for a Status or Priority matrix list opens that stage', async () => {
  for (const [path, stage] of [
    ['jiraTransitionPaths.0.via', 'statuses'], ['jiraTransitionFields.1.field', 'statuses'], ['freshClosedStatuses.0', 'statuses'],
    ['statusMappings.2.freshStatus', 'statuses'], ['priorityMappings.0.freshPriority', 'priorities'], ['fieldMappings.0.jiraField', 'fields'],
  ] as const) {
    const { app, context, messages } = dashboard();
    context.apiRequest = async () => ({ ok: false, status: 400, json: async () => ({ error: 'Invalid request body', details: { fields: { [path]: ['Invalid'] } } }) });
    app.wizardForm = { name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, statusMappings: [], priorityMappings: [], fieldMappings: [], freshResolveFields: [] };
    app.wizardTab = 'fields';
    await app.saveWizardIntegration();
    assert.equal(app.wizardTab, stage, path);
    assert.match(messages.at(-1)!.message, new RegExp(path.replace(/\./g, '\\.')));
  }
});

// --- Markup --------------------------------------------------------------------

/** The open tags of public/index.html between two markers, with their attributes. */
function tagsBetween(from: string, to: string) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  assert.ok(start > 0 && end > start, from);
  const found: Array<{ name: string; attrs: Record<string, string> }> = [];
  const parser = new Parser({ onopentag(name, attrs) { found.push({ name, attrs }); } });
  parser.write(html.slice(start, end));
  parser.end();
  return found;
}

const STATUSES = ['<!-- STEP 4: Status Matrix -->', '<!-- STEP 5: Priority Matrix -->'] as const;
const PRIORITIES = ['<!-- STEP 5: Priority Matrix -->', '<!-- STEP 6: Field Mappings'] as const;

test('markup: status and priority rows have the three direction buttons; an unset direction reads as both directions', () => {
  const { app, context } = dashboard();
  for (const [kind, range] of [['Status', STATUSES], ['Priority', PRIORITIES]] as const) {
    const tags = tagsBetween(range[0], range[1]);
    const group = tags.findIndex(t => t.attrs['aria-label'] === kind + ' mapping direction');
    assert.ok(group > 0, kind);
    assert.equal(tags[group].attrs.role, 'group');
    const buttons = tags.slice(group + 1).filter(t => t.name === 'button').slice(0, 3);
    assert.deepEqual(buttons.map(b => b.attrs['@click']), ["row.direction = 'FRESH_TO_JIRA'", "row.direction = 'BIDIRECTIONAL'", "row.direction = 'JIRA_TO_FRESH'"], kind);
    assert.ok(!tags.some(t => t.name === 'i' && t.attrs.class === 'icon-arrow-right-left text-xs'), `${kind}: the decorative arrow is gone`);

    context.app = app;
    app.connections = [{ id: 'f', type: 'fresh', name: 'F', config: { platform: 'freshdesk' } }];
    app.wizardForm.freshConnectionId = 'f';
    const evaluate = (expression: string, row: Record<string, unknown>) => {
      context.scope = { row };
      return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
    };
    for (const [row, pressed] of [[{}, 1], [{ direction: '' }, 1], [{ direction: 'BIDIRECTIONAL' }, 1], [{ direction: 'FRESH_TO_JIRA' }, 0], [{ direction: 'JIRA_TO_FRESH' }, 2]] as const) {
      assert.deepEqual(buttons.map(b => evaluate(b.attrs[':aria-pressed'], row)), [0, 1, 2].map(i => (i === pressed ? 'true' : 'false')), `${kind} ${JSON.stringify(row)}`);
    }
    assert.deepEqual(buttons.map(b => evaluate(b.attrs[':title'], {})), ['Freshdesk ⟶ Jira only', 'Both directions (Jira ⟷ Freshdesk)', 'Jira ⟶ Freshdesk only']);
  }
});

test('markup: the Freshworks status of a row is picked from the loaded statuses or typed as a number', () => {
  const tags = tagsBetween(...STATUSES);
  const options = tags.find(t => t.name === 'template' && t.attrs['x-for'] === 'st in getAvailableFreshStatuses(row.freshStatus)');
  assert.ok(options);
  const option = tags.find(t => t.name === 'option' && t.attrs['x-text'] === "st.id + ' - ' + st.name")!;
  assert.equal(option.attrs[':value'], "st.id + ''");
  assert.equal(option.attrs[':selected'], 'optionMatchesText(st.id, row.freshStatus)');
  // The option's value is the code as text, and it is selected for the stored code as a number or as text.
  const { app, context } = dashboard();
  context.app = app;
  const evaluate = (expression: string, st: unknown, row: unknown) => {
    context.scope = { st, row };
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };
  assert.equal(evaluate(option.attrs[':value'], { id: 6 }, {}), '6');
  assert.deepEqual([2, '2', '3', '', undefined].map(stored => evaluate(option.attrs[':selected'], { id: 2 }, { freshStatus: stored })), [true, true, false, false, false]);
  assert.ok(!tags.some(t => t.name === 'option' && t.attrs.value === '5'), 'no fixed list of codes');
  const toggle = tags.find(t => t.attrs['@click'] === 'row.isFreshCustom = !row.isFreshCustom');
  assert.ok(toggle);
  const input = tags.find(t => t.name === 'input' && t.attrs['x-model'] === 'row.freshStatus')!;
  assert.deepEqual([input.attrs.type, input.attrs.min, input.attrs.step], ['number', '1', '1']);
  assert.ok(tags.some(t => t.attrs['x-show'] === 'row.isFreshCustom') && tags.some(t => t.attrs['x-show'] === '!row.isFreshCustom'));
});

test('markup: "Set Default" is disabled on a Freshworks → Jira only row, and such a default row shows a warning', () => {
  const tags = tagsBetween(...STATUSES);
  const button = tags.find(t => t.attrs['@click'] === 'setCreationDefault(idx)')!;
  assert.equal(button.attrs[':disabled'], "row.direction === 'FRESH_TO_JIRA'");
  assert.match(button.attrs[':title'], /^row\.direction === 'FRESH_TO_JIRA' \? 'A ' \+ wizardFreshName \+ ' ⟶ Jira only row cannot be the default on ticket create'/);
  const warning = tags.find(t => t.attrs['x-show'] === "row.isCreationDefault && row.direction === 'FRESH_TO_JIRA'")!;
  assert.match(warning.attrs['x-text'], /not used as the default on ticket create/);
  assert.match(warning.attrs.class, /text-amber-300/);
});

test('markup: closed statuses, transition fields and transition paths follow the API limits', () => {
  const tags = tagsBetween(...STATUSES);
  const box = tags.find(t => t.name === 'input' && t.attrs.type === 'checkbox' && t.attrs['x-model.number'] === 'wizardForm.freshClosedStatuses')!;
  assert.equal(box.attrs[':value'], 'st.id');
  assert.ok(tags.some(t => t.name === 'template' && t.attrs['x-for'] === 'st in wizardFreshClosedStatusOptions'));
  const add = tags.find(t => t.name === 'input' && t.attrs['x-model.number'] === 'freshClosedStatusInput')!;
  assert.deepEqual([add.attrs.type, add.attrs.min, add.attrs.step, add.attrs['@keydown.enter.prevent']], ['number', '6', '1', 'addFreshClosedStatus()']);
  assert.ok(tags.some(t => t.attrs['x-show'] === 'wizardForm.freshClosedStatuses.length < 50'));
  assert.ok(tags.some(t => t.name === 'button' && t.attrs['@click'] === 'addJiraTransitionFieldRow()' && t.attrs['x-show'] === 'wizardForm.jiraTransitionFields.length < 20'));
  assert.ok(tags.some(t => t.name === 'button' && t.attrs['@click'] === 'addJiraTransitionPathRow()' && t.attrs['x-show'] === 'wizardForm.jiraTransitionPaths.length < 20'));

  const transitions = tagsBetween('id="wizard-jira-transition-fields"', STATUSES[1]);
  const inputs = (model: string) => transitions.filter(t => t.name === 'input' && t.attrs['x-model'] === model);
  assert.deepEqual(['row.jiraStatus', 'row.field', 'row.value', 'row.via[0]', 'row.via[1]'].map(model => inputs(model).map(t => [t.attrs.maxlength, t.attrs.list ?? null])), [
    [['255', 'wizard-jira-status-names'], ['255', 'wizard-jira-status-names']], [['255', null]], [['2000', null]],
    [['255', 'wizard-jira-status-names']], [['255', 'wizard-jira-status-names']],
  ]);
  assert.ok(!tags.some(t => t.attrs['x-model'] === 'row.via[2]'), 'at most two intermediate statuses');
  assert.ok(transitions.some(t => t.name === 'datalist' && t.attrs.id === 'wizard-jira-status-names'));
  for (const id of ['wizard-jira-transition-fields', 'wizard-jira-transition-paths']) {
    assert.equal(tags.find(t => t.attrs.id === id)?.attrs.tabindex, '-1', id);
  }
  assert.ok(html.indexOf('id="wizard-jira-transition-paths"') > html.indexOf('id="wizard-resolve-fields"'));
});

test('markup: the closed sweep names the custom closed statuses', () => {
  assert.ok(html.includes(`x-text="wizardFreshName + ' ticket Resolved, Closed or in a custom closed status (Status matrix) and Jira issue in a Done status'"`));
  assert.ok(!html.includes("' ticket Resolved or Closed and Jira issue in a Done status'"));
});
