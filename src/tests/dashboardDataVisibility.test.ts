import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The data visibility report of the rule editor (JFSHD-184) in the dashboard: it follows the unsaved draft without a
// request, is computed only while it is shown, and its setting buttons and the rule row's button only show and focus.
// What the rows say is pinned against the engine in dataVisibility.test.ts.

interface Cell { key: string; direction: string; stateLabel: string; stateClass: string; detail: string; audience: string; settings: Array<{ id: string; label: string }> }
interface Group { group: string; rows: Array<{ id: string; label: string; cells: Cell[] }> }

function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } },
      { id: 'f2', type: 'fresh', name: 'Desk', config: { platform: 'freshdesk' } }] };
  }
  if (url.startsWith('/api/jira/projects')) {
    return { projects: [{ id: '1', key: 'SD', name: 'Service Desk', projectTypeKey: 'service_desk' }, { id: '2', key: 'DEV', name: 'Development', projectTypeKey: 'software' }] };
  }
  if (url.startsWith('/api/jira/')) return { projects: [], issueTypes: [], statuses: [], priorities: [] };
  if (url.startsWith('/api/fresh/metadata')) return { fields: [], departments: [], groups: [], statuses: [] };
  if (url.startsWith('/api/integrations/templates')) return { templates: [] };
  return { success: true };
}

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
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
    return { ok: true, status: 200, json: async () => metadata(url) };
  };
  const asked: unknown[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = async (callback: () => void) => { await Promise.resolve(); callback(); };
  return { app, context, requests, asked };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const savedRule = (changes: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', syncComments: true, syncInternalNotes: false,
  syncAttachments: true, syncInlineImages: true, syncOnlyPublicAttachments: false, pairingCommentEnabled: true,
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }], priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...changes,
});

/** The editor on a saved rule with the report open, its metadata loaded. */
async function openReport(changes: Record<string, unknown> = {}) {
  const d = dashboard();
  await d.app.fetchConnections();
  d.app.openWizardEdit(savedRule(changes));
  d.app.wizardVisibilityOpen = true;
  await flush();
  return d;
}

const cellOf = (app: any, id: string, side: 'jiraToFresh' | 'freshToJira'): Cell =>
  (plain(app.wizardVisibilityGroups) as Group[]).flatMap(group => group.rows).find(row => row.id === id)!.cells.find(cell => cell.key === side)!;

test('the report shows both directions by group, in words', async () => {
  const d = await openReport();
  const groups: Group[] = plain(d.app.wizardVisibilityGroups);
  assert.deepEqual(groups.map(group => group.group), ['Text', 'Files', 'Inline images', 'Sync Hub messages']);
  assert.equal(groups.flatMap(group => group.rows).length, 12);
  const cell = cellOf(d.app, 'publicComment', 'jiraToFresh');
  assert.deepEqual([cell.direction, cell.stateLabel, cell.stateClass], ['Jira → Freshservice', 'Copied', 'status-success']);
  assert.match(cell.audience, /requester/);
  assert.deepEqual(cell.settings, [{ id: 'syncComments', label: 'Sync comments & notes' }]);
  assert.equal(cellOf(d.app, 'publicComment', 'freshToJira').direction, 'Freshservice → Jira');
  assert.equal(cellOf(d.app, 'publicImage', 'freshToJira').stateLabel, 'Depends on the item');
  assert.equal(cellOf(d.app, 'pairing', 'jiraToFresh').stateLabel, 'Sync Hub message');
  assert.equal(cellOf(d.app, 'restrictedComment', 'freshToJira').stateLabel, 'Does not exist there');
});

test('a change of a draft option changes the affected cells at once, without a request', async () => {
  const d = await openReport();
  const sent = d.requests.length;
  assert.equal(cellOf(d.app, 'privateNote', 'jiraToFresh').stateLabel, 'Not copied');

  d.app.wizardForm.syncInternalNotes = true;
  assert.equal(cellOf(d.app, 'privateNote', 'jiraToFresh').stateLabel, 'Copied');
  assert.equal(cellOf(d.app, 'privateNote', 'jiraToFresh').stateClass, 'status-success');

  d.app.wizardForm.direction = 'JIRA_TO_FRESH';
  assert.equal(cellOf(d.app, 'publicComment', 'freshToJira').stateLabel, 'Not copied');
  assert.equal(cellOf(d.app, 'publicComment', 'jiraToFresh').stateLabel, 'Copied');
  d.app.wizardForm.direction = 'BIDIRECTIONAL';

  // The project type comes from the loaded project list, matched without regard to case.
  assert.doesNotMatch(cellOf(d.app, 'publicComment', 'freshToJira').audience, /not known/);
  assert.match(cellOf(d.app, 'publicComment', 'freshToJira').audience, /portal/);
  d.app.wizardForm.jiraProjectKey = ' dev ';
  assert.match(cellOf(d.app, 'publicComment', 'freshToJira').audience, /everyone who can view the issue/);
  d.app.wizardForm.jiraProjectKey = 'NOPE';
  assert.match(cellOf(d.app, 'publicComment', 'freshToJira').audience, /^The project type is not known/);

  d.app.wizardForm.freshConnectionId = 'f2';
  assert.equal(cellOf(d.app, 'publicComment', 'freshToJira').direction, 'Freshdesk → Jira');

  // Blank rows of a mapping being added do not break the report.
  d.app.wizardForm.fieldMappings.push({ jiraField: '', freshField: '', direction: 'BIDIRECTIONAL' });
  assert.equal(cellOf(d.app, 'description', 'jiraToFresh').stateLabel, 'Copied');
  assert.equal(d.requests.length, sent, 'no request');
});

test('the line above the report says which rule it shows', async () => {
  const saved = await openReport();
  assert.equal(saved.app.wizardVisibilitySource, 'Shows the rule as saved.');
  saved.app.wizardForm.syncComments = false;
  assert.equal(saved.app.wizardVisibilitySource, 'Shows the unsaved draft.');
  saved.app.wizardForm.syncComments = true;
  assert.equal(saved.app.wizardVisibilitySource, 'Shows the rule as saved.');

  const fresh = dashboard();
  fresh.app.openWizardNew();
  fresh.app.wizardVisibilityOpen = true;
  await flush();
  assert.equal(fresh.app.wizardVisibilitySource, 'Shows the new rule.');
  assert.ok(fresh.app.wizardVisibilityGroups.length > 0);
  fresh.app.wizardForm.name = 'Draft';
  assert.equal(fresh.app.wizardVisibilitySource, 'Shows the unsaved draft.');

  const copy = dashboard();
  copy.app.openWizardDuplicate(savedRule());
  copy.app.wizardVisibilityOpen = true;
  assert.equal(copy.app.wizardVisibilitySource, 'Shows the new rule.');
});

test('nothing is computed while the report is collapsed or the editor is closed, and it opens collapsed', async () => {
  const d = dashboard();
  let compared = 0;
  const snapshot = d.app.wizardSnapshot;
  d.app.wizardSnapshot = function (this: unknown) { compared++; return snapshot.call(this); };
  assert.deepEqual(plain(d.app.wizardVisibilityGroups), []);
  assert.equal(d.app.wizardVisibilitySource, '');

  d.app.openWizardEdit(savedRule());
  await flush();
  assert.equal(d.app.wizardVisibilityOpen, false);
  const before = compared;
  assert.deepEqual(plain(d.app.wizardVisibilityGroups), []);
  assert.equal(d.app.wizardVisibilitySource, '');
  assert.equal(compared, before, 'the form is not compared');

  d.app.wizardVisibilityOpen = true;
  assert.ok(d.app.wizardVisibilityGroups.length > 0);
  d.app.wizardOpen = false;
  assert.deepEqual(plain(d.app.wizardVisibilityGroups), []);
  assert.equal(d.app.wizardVisibilitySource, '');

  // Opened again, for the same or a new rule, it is collapsed.
  d.app.openWizardEdit(savedRule());
  assert.equal(d.app.wizardVisibilityOpen, false);
  d.app.wizardVisibilityOpen = true;
  d.app.openWizardNew();
  assert.equal(d.app.wizardVisibilityOpen, false);
});

/** A control inside `depth` collapsed sections; records what was done with it. */
function control(events: unknown[], depth: number) {
  const sections: Array<{ open: boolean; parentElement: { closest: () => unknown } }> = [];
  for (let i = 0; i < depth; i++) {
    const outer = sections[0] ?? null;
    sections.unshift({ open: false, parentElement: { closest: () => outer } });
  }
  return {
    sections,
    element: {
      closest: () => sections[0] ?? null,
      scrollIntoView: () => events.push('scroll'),
      focus: (options: unknown) => events.push(['focus', plain(options), sections.every(section => section.open)]),
    },
  };
}

test('a setting button shows the stage of its control, opens the section around it and focuses it', async () => {
  const d = await openReport();
  d.app.wizardTab = 'features';
  const form = plain(d.app.wizardForm);
  const sent = d.requests.length;
  for (const [setting, stage, id] of [['syncInternalNotes', 'features', 'wizard-sync-internal-notes'], ['direction', 'general', 'wizard-direction'],
    ['fieldMappings', 'fields', 'wizard-field-mappings'], ['jiraUnflaggedCommentVisibility', 'features', 'jira-unflagged-visibility']] as const) {
    const events: unknown[] = [];
    const found = control(events, 1);
    d.context.document.getElementById = (wanted: string) => wanted === id ? found.element : null;
    d.app.goToVisibilitySetting(setting);
    await flush();
    assert.equal(d.app.wizardTab, stage, setting);
    assert.deepEqual(events, ['scroll', ['focus', { preventScroll: true, focusVisible: true }, true]], setting);
  }
  assert.equal(d.requests.length, sent, 'no request');
  assert.deepEqual(plain(d.app.wizardForm), form);
  assert.equal(d.app.isWizardDirty(), false);
});

test('"Data visibility" of a rule row opens the editor on the open report and changes nothing', async () => {
  const d = dashboard();
  const events: unknown[] = [];
  const found = control(events, 1);
  d.context.document.getElementById = (id: string) => id === 'wizard-data-visibility-summary' ? found.element : null;
  const rule = savedRule();
  d.app.openRuleVisibility(rule);
  await flush();
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm.id, 'r1');
  assert.equal(d.app.wizardTab, 'features');
  assert.equal(d.app.wizardVisibilityOpen, true);
  assert.equal(found.sections[0].open, true);
  assert.equal(events.length, 2, 'scrolled to and focused');
  assert.equal(d.app.isWizardDirty(), false);
  assert.equal(d.app.wizardVisibilitySource, 'Shows the rule as saved.');
  assert.deepEqual(rule, savedRule(), 'the listed rule is untouched');
  assert.deepEqual(d.requests.filter(request => !request.startsWith('GET ')), [], 'reads only');
  assert.deepEqual(d.asked, []);
});

test('the markup binds the report to the open state and offers it on the rule row', () => {
  assert.match(dashboardHtml, /<details id="wizard-data-visibility" :open="wizardVisibilityOpen" @toggle="wizardVisibilityOpen = \$event\.target\.open"/);
  assert.match(dashboardHtml, /@click="openRuleVisibility\(item\)"/);
  assert.match(dashboardHtml, /:aria-label="'Data visibility of ' \+ \(item\.name \|\| item\.jiraProjectKey\)"/);
  assert.match(dashboardHtml, /:aria-label="'Go to the setting ' \+ setting\.label"/);
});

test('a description row behind a row with a condition can still copy the description (JFSHD-95)', async () => {
  const d = await openReport({ fieldMappings: [
    { jiraField: 'customfield_1', freshField: 'cf_note', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'description', freshField: 'cf_note', direction: 'JIRA_TO_FRESH' },
  ] });
  assert.doesNotMatch(cellOf(d.app, 'description', 'jiraToFresh').detail, /cf_note/);
  d.app.wizardForm.fieldMappings[0].condition = { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'vip' }] };
  assert.match(cellOf(d.app, 'description', 'jiraToFresh').detail, /copies the Jira description into cf_note\./);
});
