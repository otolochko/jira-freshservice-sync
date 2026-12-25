import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The mapping diagram of the rule editor (JFSHD-183) in the dashboard: it follows the unsaved draft, is computed only
// while it is shown, sends and changes nothing, and leads to the rows of the table. What it draws and says is pinned
// against the engine in mappingDiagram.test.ts.

interface Node { id: string; side: string; label: string; detail: string; mapped: boolean; selected: boolean; dimmed: boolean; tabStop: boolean }
interface Edge { jiraId: string; freshId: string; toFresh: string; toJira: string }

function metadata(url: string, loaded: boolean): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } }] };
  }
  if (url.startsWith('/api/jira/project/') && loaded) {
    return {
      fields: [{ id: 'summary', name: 'Summary' }, { id: 'customfield_1', name: 'Site location' }],
      statuses: [{ name: 'Task', statuses: [{ id: '1', name: 'To Do' }, { id: '2', name: 'In Review' }] }],
      priorities: [{ id: '1', name: 'High' }, { id: '2', name: 'Trivial' }],
    };
  }
  if (url.startsWith('/api/jira/')) return { projects: [], issueTypes: [], statuses: [], priorities: [] };
  if (url.startsWith('/api/fresh/metadata')) {
    return loaded
      ? { fields: [{ name: 'cf_site', label: 'Office', custom: true }], departments: [], groups: [], statuses: [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 6, name: 'Waiting on vendor' }] }
      : { fields: [], departments: [], groups: [], statuses: [] };
  }
  if (url.startsWith('/api/integrations/templates')) return { templates: [] };
  return { success: true };
}

function dashboard(loaded = true) {
  const focused: string[] = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      hidden: false,
      documentElement: { classList: { contains: () => false } },
      getElementById: (id: string) => ({ closest: () => null, scrollIntoView: () => {}, focus: () => focused.push(id) }),
    },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (callback: () => void) => { setImmediate(callback); },
  });
  const app = loadSyncApp(context);
  const requests: string[] = [];
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push(`${init.method || 'GET'} ${url}`);
    if (init.method === 'POST' && url === '/api/integrations') {
      return { ok: false, status: 400, json: async () => ({ error: 'Invalid rule', details: { fields: { 'statusMappings.0.jiraStatus': ['Required'] } } }) };
    }
    return { ok: true, status: 200, json: async () => metadata(url, loaded) };
  };
  app.askConfirm = async () => false;
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = async (callback: () => void) => { await Promise.resolve(); callback(); };
  return { app, requests, focused };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const savedRule = (changes: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [
    { jiraStatus: 'Waiting for customer', freshStatus: 3 },
    { jiraStatus: 'On hold', freshStatus: 3 },
    { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true },
  ],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_site', direction: 'BIDIRECTIONAL', syncOnCreate: true, syncOnUpdate: false }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...changes,
});

/** The editor on a saved rule, its metadata loaded, on the diagram of `stage`. */
async function openDiagram(stage = 'statuses', changes: Record<string, unknown> = {}, loaded = true) {
  const d = dashboard(loaded);
  await d.app.fetchConnections();
  d.app.openWizardEdit(savedRule(changes));
  await flush();
  d.app.wizardTab = stage;
  d.app.wizardMappingView = 'diagram';
  return d;
}

const nodesOf = (app: any): Node[] => plain(app.wizardDiagram.nodes);
const edgeOf = (app: any, jiraId: string, freshId: string): Edge | undefined => (plain(app.wizardDiagram.edges) as Edge[]).find(edge => edge.jiraId === jiraId && edge.freshId === freshId);

test('nothing is computed while the diagram is hidden', async () => {
  const d = dashboard();
  assert.deepEqual(plain(d.app.wizardDiagram.nodes), []);
  d.app.openWizardEdit(savedRule());
  await flush();
  assert.equal(d.app.wizardMappingView, 'table');
  d.app.wizardTab = 'statuses';
  assert.equal(d.app.wizardMappingStage, 'statuses');
  assert.deepEqual([d.app.wizardDiagram.width, d.app.wizardDiagram.height, nodesOf(d.app).length, d.app.wizardDiagramNotes.length], [0, 0, 0, 0]);

  d.app.wizardMappingView = 'diagram';
  assert.ok(nodesOf(d.app).length > 0);
  for (const tab of ['general', 'features', 'filters']) {
    d.app.wizardTab = tab;
    assert.equal(d.app.wizardMappingStage, '');
    assert.deepEqual(nodesOf(d.app), []);
  }
  d.app.wizardTab = 'statuses';
  d.app.wizardOpen = false;
  assert.deepEqual(nodesOf(d.app), []);
});

test('two Jira statuses into Pending show both lines and the actual way back', async () => {
  const d = await openDiagram();
  const waiting = edgeOf(d.app, 'statuses:jira:waiting for customer', 'statuses:fresh:3')!;
  const hold = edgeOf(d.app, 'statuses:jira:on hold', 'statuses:fresh:3')!;
  assert.deepEqual([waiting.toFresh, waiting.toJira], ['used', 'used']);
  assert.deepEqual([hold.toFresh, hold.toJira], ['used', 'unused']);

  d.app.selectDiagramNode('statuses:fresh:3');
  const { details, status } = plain(d.app.wizardDiagram);
  assert.equal(details.title, 'Freshservice status Pending (3)');
  assert.deepEqual(details.sections[0].groups[0].items.map((item: { value: string }) => item.value), ['Waiting for customer']);
  assert.match(details.merge, /^On update, 2 Jira statuses become Pending \(3\)/);
  assert.match(status, /Waiting for customer/);
  d.app.selectDiagramNode('statuses:fresh:3');
  assert.equal(d.app.wizardDiagram.details.title, '', 'selecting it again clears it');
});

test('a change of a row in the form changes the diagram at once', async () => {
  const d = await openDiagram();
  assert.ok(edgeOf(d.app, 'statuses:jira:on hold', 'statuses:fresh:3'));
  d.app.wizardForm.statusMappings[1].freshStatus = '6';
  assert.equal(edgeOf(d.app, 'statuses:jira:on hold', 'statuses:fresh:3'), undefined);
  assert.equal(edgeOf(d.app, 'statuses:jira:on hold', 'statuses:fresh:6')!.toJira, 'used');
  d.app.wizardForm.statusMappings.splice(1, 1);
  assert.equal(edgeOf(d.app, 'statuses:jira:on hold', 'statuses:fresh:6'), undefined);
});

test('opening, selecting and switching send no request and leave the form as it was', async () => {
  const d = await openDiagram('fields');
  const sent = d.requests.length;
  const field = () => (plain(d.app.wizardDiagram.edges) as Edge[]).find(edge => edge.jiraId === 'fields:jira:customfield_1')!;
  assert.deepEqual([field().toFresh, field().toJira], ['unused', 'unused'], 'Sync on update is off');
  d.app.wizardDiagramEvent = 'create';
  assert.deepEqual([field().toFresh, field().toJira], ['used', 'used']);
  d.app.selectDiagramNode('fields:jira:customfield_1');
  d.app.wizardDiagramEvent = 'update';
  d.app.wizardTab = 'priorities';
  assert.equal(d.app.wizardDiagram.details.title, '', 'the selection of another stage counts as none');
  d.app.wizardMappingView = 'table';
  d.app.wizardMappingView = 'diagram';
  await flush();
  assert.equal(d.requests.length, sent, 'no request');
  assert.equal(d.app.isWizardDirty(), false);
});

test('each stage takes its own lists, and says when they are not loaded', async () => {
  const statuses = await openDiagram();
  const labels = (app: any, side: string) => nodesOf(app).filter(node => node.side === side).map(node => node.label);
  assert.ok(labels(statuses.app, 'jira').includes('In Review'), 'a status of the issue type without a row');
  assert.ok(labels(statuses.app, 'fresh').includes('Waiting on vendor'));
  assert.deepEqual(plain(statuses.app.wizardDiagramNotes), ['The diagram shows the mapping only. Whether Jira offers a transition depends on the current status of the issue and its workflow.']);

  statuses.app.wizardTab = 'priorities';
  assert.ok(labels(statuses.app, 'jira').includes('Trivial'));
  assert.deepEqual(labels(statuses.app, 'fresh').sort(), ['High', 'Low', 'Medium', 'Urgent']);
  assert.deepEqual(plain(statuses.app.wizardDiagramNotes), []);

  statuses.app.wizardTab = 'fields';
  assert.ok(labels(statuses.app, 'jira').includes('Site location'));
  assert.ok(labels(statuses.app, 'fresh').includes('Office'));
  assert.deepEqual(plain(statuses.app.wizardDiagramNotes), []);

  const none = await openDiagram('statuses', { priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: '', freshPriority: 1 }] }, false);
  assert.ok(labels(none.app, 'fresh').includes('Resolved'), 'the default Freshworks statuses');
  // The rows' statuses, and `Done`, which the built-in rule for a resolved ticket leads to.
  assert.deepEqual(labels(none.app, 'jira').sort(), ['Done', 'On hold', 'To Do', 'Waiting for customer']);
  assert.equal(plain(none.app.wizardDiagramNotes)[0], 'The statuses of the Jira issue type are not loaded, so only those of the rows and built-in rules are shown.');
  assert.match(plain(none.app.wizardDiagramNotes)[1], /^The \w+ statuses are not loaded, so the default ones and those of the rows are shown\.$/);
  assert.ok(nodesOf(none.app).every(node => !node.detail.includes('not in the loaded list')), 'no list, so nothing is missing from it');
  none.app.wizardTab = 'priorities';
  // The row's priority, and those the built-in rules lead to.
  assert.deepEqual(labels(none.app, 'jira').sort(), ['High', 'Highest', 'Low', 'Medium']);
  assert.deepEqual(plain(none.app.wizardDiagramNotes), ['Row 2 is not filled in yet and left out.', 'The Jira priorities are not loaded, so only those of the rows and built-in rules are shown.']);
});

test('a row button shows the row in the table and focuses it, the draft kept', async () => {
  const d = await openDiagram();
  d.app.wizardForm.statusMappings[1].jiraStatus = 'Blocked';
  const form = plain(d.app.wizardForm);
  d.app.selectDiagramNode('statuses:jira:blocked');
  // On create the default for new tickets decides (row 3); on update the node's own row does.
  const row = d.app.wizardDiagram.details.sections[0].groups.find((group: { label: string }) => group.label === 'On update').items[0].row;
  assert.equal(d.app.diagramRowLabel(row), 'Go to status row 2 in the table');
  d.app.openDiagramRow(row);
  await flush();
  assert.equal(d.app.wizardMappingView, 'table');
  assert.equal(d.app.wizardTab, 'statuses');
  assert.deepEqual(d.focused, ['wizard-status-row-1']);
  assert.deepEqual(plain(d.app.wizardForm), form);
});

test('a warning, a refused save and opening another rule show the table again', async () => {
  const d = await openDiagram();
  // A stage without a diagram leaves the choice alone: the user comes back to the diagram.
  d.app.focusWizardControl('features', 'wizard-label-tag-filter-mode');
  assert.deepEqual([d.app.wizardTab, d.app.wizardMappingView], ['features', 'diagram']);
  d.app.focusWizardControl('priorities', 'wizard-priority-row-0');
  assert.equal(d.app.wizardMappingView, 'table');
  d.app.wizardTab = 'statuses';

  d.app.wizardMappingView = 'diagram';
  await d.app.saveWizardIntegration();
  assert.equal(d.app.wizardTab, 'statuses');
  assert.equal(d.app.wizardMappingView, 'table');

  // An answer that names no row (a draft preview of an unknown record) leaves the diagram where it is.
  d.app.wizardMappingView = 'diagram';
  d.app.wizardRequestError({ error: 'Jira issue SD-999 was not found' }, 'Preview failed');
  assert.deepEqual([d.app.wizardTab, d.app.wizardMappingView], ['statuses', 'diagram']);
  d.app.wizardRequestError({ error: 'Invalid request body', details: { fields: { 'rule.fieldMappings.0.jiraField': ['Required'] } } }, 'Preview failed');
  assert.deepEqual([d.app.wizardTab, d.app.wizardMappingView], ['fields', 'table']);
  d.app.wizardTab = 'statuses';

  d.app.wizardMappingView = 'diagram';
  d.app.wizardDiagramEvent = 'create';
  d.app.selectDiagramNode('statuses:fresh:3');
  d.app.wizardDiagramFocusId = 'statuses:fresh:3';
  for (const open of [() => d.app.openWizardEdit(savedRule({ id: 'r2' })), () => d.app.openWizardNew()]) {
    open();
    assert.deepEqual([d.app.wizardMappingView, d.app.wizardDiagramEvent, d.app.wizardDiagramSelectedId, d.app.wizardDiagramFocusId], ['table', 'update', '', '']);
    d.app.wizardMappingView = 'diagram';
    d.app.wizardDiagramSelectedId = 'statuses:fresh:3';
    d.app.wizardDiagramEvent = 'create';
    d.app.wizardDiagramFocusId = 'statuses:fresh:3';
  }
});

test('arrow keys move between nodes and the focused one is the tab stop; other keys are left alone', async () => {
  const d = await openDiagram();
  const [first, second] = nodesOf(d.app).filter(node => node.side === 'jira');
  assert.deepEqual(nodesOf(d.app).filter(node => node.tabStop).map(node => node.id), [first.id]);
  let prevented = 0;
  const press = (key: string, id: string, modifiers: Record<string, boolean> = {}) =>
    d.app.onDiagramKey({ key, target: { id: d.app.diagramDomId(id) }, preventDefault: () => prevented++, ...modifiers });

  press('ArrowDown', first.id);
  assert.deepEqual([d.focused, prevented], [[d.app.diagramDomId(second.id)], 1]);
  press('ArrowRight', first.id);
  assert.deepEqual([d.focused.at(-1), prevented], [d.app.diagramDomId('statuses:fresh:3'), 2]);

  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) press('ArrowDown', first.id, { [modifier]: true });
  press('ArrowUp', first.id);
  press('Escape', first.id);
  press('Enter', first.id);
  d.app.onDiagramKey({ key: 'ArrowDown', target: { id: 'elsewhere' }, preventDefault: () => prevented++ });
  assert.deepEqual([d.focused.length, prevented], [2, 2]);
  assert.equal(d.app.wizardOpen, true);

  d.app.onDiagramFocus({ target: { id: d.app.diagramDomId(second.id) } });
  assert.deepEqual(nodesOf(d.app).filter(node => node.tabStop).map(node => node.id), [second.id]);
});

test('a node without a row is dashed, and a selection is bordered and dims without opacity', async () => {
  const d = await openDiagram();
  d.app.selectDiagramNode('statuses:fresh:3');
  const classes = (id: string): string => d.app.diagramNodeClass(d.app.wizardDiagram.nodes.find((node: Node) => node.id === id));
  assert.equal(classes('statuses:fresh:3'), 'border-fg ring-1 ring-fg');
  assert.equal(classes('statuses:jira:to do'), 'border-slate-800 hover:border-slate-500');
  assert.equal(classes('statuses:jira:on hold'), 'border-slate-700 hover:border-slate-500');
  assert.match(classes('statuses:jira:in review'), /border-dashed/);
});

test('the markup has one view switch and one diagram block without a form binding', () => {
  const count = (text: string) => dashboardHtml.split(text).length - 1;
  assert.equal(count('aria-label="Mapping view"'), 1);
  assert.equal(count('x-ref="mappingDiagramEdges"'), 1);
  assert.equal(count(`x-show="wizardMappingStage && wizardMappingView === 'table'"`), 1);
  assert.equal(count(`x-show="wizardMappingStage && wizardMappingView === 'diagram'"`), 1);
  const start = dashboardHtml.indexOf('<!-- The diagram view of steps 4-6');
  const block = dashboardHtml.slice(start, dashboardHtml.indexOf('<!-- Wizard Modal Footer -->', start));
  assert.ok(start > 0 && block.includes('x-ref="mappingDiagramEdges"'));
  assert.doesNotMatch(block, /x-model|<input|<select|<textarea/);
});

test('the diagram of the statuses names the settings of the stage it hides', () => {
  const stage = dashboardHtml.slice(dashboardHtml.indexOf(`<div x-show="wizardTab === 'statuses'"`), dashboardHtml.indexOf(`<div x-show="wizardTab === 'priorities'"`));
  const headings = [...stage.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map(match => match[1].replace(/ \(.*\)$/, '').trim());
  assert.equal(headings.shift(), 'Status mapping matrix', 'the part the diagram shows');
  assert.ok(headings.length >= 4, headings.join(', '));
  const hint = /<p id="wizard-diagram-hidden-settings" x-show="wizardMappingStage === 'statuses'"[^>]*>([^<]+)<\/p>/.exec(dashboardHtml)?.[1] ?? '';
  for (const heading of headings) assert.ok(hint.includes(heading), `"${heading}" is named in: ${hint}`);
  // The only settings of the other two stages are the rows, which the diagram shows.
  const later = dashboardHtml.slice(dashboardHtml.indexOf(`<div x-show="wizardTab === 'priorities'"`), dashboardHtml.indexOf('<!-- End of the table view of steps 4-6 -->'));
  assert.equal(later.match(/<h3/g)?.length, 2);
});
