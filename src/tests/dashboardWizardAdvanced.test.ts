import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { applyValueMapping } from '../services/sync/fieldMappers.js';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

const { freshIdOf } = loadWebModule('src/web/wizardWarnings.ts');

// JFSHD-117: the rule settings the editor used to hide — the User mappings panel (pairs and fallbacks from the
// project's assignable users and the connection's agents), the Advanced panel of the Features stage, the subtask
// direction, and the option value pickers of the field settings. The save body as a whole is pinned in
// dashboardWriteSafety and the unsaved-changes guard in dashboardWizardGuard.

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  app.notify = () => {};
  app.fetchConnections = async () => {};
  return { app, context };
}

const response = (data: unknown, ok = true) => ({ ok, json: async () => data });

/** A saved rule with every setting this ticket exposes, plus one the editor deliberately does not show. */
function savedRule() {
  return {
    id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j', freshConnectionId: 'f',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [], fieldMappings: [],
    syncComments: true, syncAttachments: true, syncInternalNotes: false, syncInlineImages: false, syncOnlyPublicAttachments: true,
    pairingCommentEnabled: false, technicalSignaturesEnabled: true, jiraUnflaggedCommentVisibility: 'INTERNAL',
    jiraCustomFieldForTicketId: 'customfield_10185', freshCustomFieldForIssueKey: 'cf_jira_key', filterJiraJql: 'labels = support',
    userSync: {
      autoMapByEmail: false,
      userMappings: [{ jiraAccountId: 'acc-1', jiraDisplayName: 'Ann', jiraEmail: 'ann@example.com', freshUserId: 11, freshName: 'Ann F', freshEmail: 'ann@example.com' }],
      fallbackJiraAccountId: 'acc-9', fallbackFreshUserId: 99
    },
    // Not shown by the editor (nothing in the engine reads it); a save must still keep it.
    issueLinking: { syncRemoteLinks: true, freshCustomFieldForJiraLink: 'cf_jira_link', jiraCustomFieldForFreshLink: 'customfield_10050' },
    subtaskSync: { enabled: true, jiraSubtaskTypeName: 'Sub-task', direction: 'FRESH_TO_JIRA' },
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z'
  };
}

test('opening a saved rule and saving it unchanged sends every exposed and hidden setting as saved', () => {
  const { app } = dashboard();
  const rule = savedRule();
  app.openWizardEdit(rule);
  assert.equal(app.isWizardDirty(), false);
  const body = plain(app.wizardPayload());
  for (const key of ['syncInternalNotes', 'syncInlineImages', 'syncOnlyPublicAttachments', 'pairingCommentEnabled',
    'jiraCustomFieldForTicketId', 'freshCustomFieldForIssueKey', 'filterJiraJql', 'issueLinking', 'subtaskSync', 'userSync'] as const) {
    assert.deepEqual(body[key], rule[key], key);
  }
});

test('a legacy rule without the newer flags opens with the defaults the engine already reads them as, and is unchanged', () => {
  const { app } = dashboard();
  const { pairingCommentEnabled: _p, syncOnlyPublicAttachments: _s, ...legacy } = savedRule();
  app.openWizardEdit({ ...legacy, subtaskSync: { enabled: false, jiraSubtaskTypeName: 'Sub-task' }, userSync: { autoMapByEmail: true } });
  assert.equal(app.wizardForm.pairingCommentEnabled, true, 'a missing pairing flag is on (handlerSteps: !== false)');
  assert.equal(app.wizardForm.syncOnlyPublicAttachments, false);
  assert.equal(app.wizardForm.subtaskSync.direction, 'BIDIRECTIONAL', 'unset subtask direction means both');
  assert.deepEqual(plain(app.wizardForm.userSync.userMappings), []);
  assert.equal(app.isWizardDirty(), false);

  app.openWizardNew();
  assert.equal(app.wizardForm.pairingCommentEnabled, true);
  assert.equal(app.wizardForm.syncOnlyPublicAttachments, false);
  assert.equal(app.wizardForm.subtaskSync.direction, 'BIDIRECTIONAL');
});

test('userSync as the save sends it: blank pairs dropped, half pairs kept, ids trimmed, agent ids as numbers, blank fallbacks left out', () => {
  const { app } = dashboard();
  app.wizardForm.userSync = {
    autoMapByEmail: true,
    userMappings: [
      { jiraAccountId: ' acc-1 ', freshUserId: ' 11 ', jiraDisplayName: 'Ann', jiraEmail: '', freshName: 'Ann F' },
      { jiraAccountId: ' ', freshUserId: '' },
      { jiraAccountId: 'acc-2', freshUserId: '' },
      { jiraAccountId: '', freshUserId: 'x7' },
    ],
    fallbackJiraAccountId: '  ',
    fallbackFreshUserId: '',
  };
  assert.deepEqual(plain(app.wizardPayload().userSync), {
    autoMapByEmail: true,
    userMappings: [
      { jiraAccountId: 'acc-1', freshUserId: 11, jiraDisplayName: 'Ann', freshName: 'Ann F' },
      // Sent as typed, so the server's 400 names what is missing or wrong.
      { jiraAccountId: 'acc-2', freshUserId: '' },
      { jiraAccountId: '', freshUserId: 'x7' },
    ],
  });
  app.wizardForm.userSync.fallbackJiraAccountId = ' acc-9 ';
  app.wizardForm.userSync.fallbackFreshUserId = '99';
  const sent = plain(app.wizardPayload().userSync);
  assert.equal(sent.fallbackJiraAccountId, 'acc-9');
  assert.equal(sent.fallbackFreshUserId, 99);
});

test('a blank user pair is no change for the unsaved-changes guard; a filled one changes Features & subtasks', async () => {
  const { app } = dashboard();
  const asked: any[] = [];
  app.askConfirm = async (q: unknown) => { asked.push(q); return false; };
  app.openWizardEdit(savedRule());
  app.addUserMappingRow();
  assert.equal(app.isWizardDirty(), false);
  const row = app.wizardForm.userSync.userMappings.at(-1);
  row.freshUserId = '12';
  row.jiraAccountId = 'acc-2';
  await app.requestCloseWizard();
  assert.deepEqual(plain(asked[0].details), ['Changed: Features & subtasks']);
  app.removeUserMappingRow(1);
  assert.equal(app.isWizardDirty(), false);
});

test('switching the Jira project drops the old project\'s users, also when the new details fail or the old ones answer late', async () => {
  const { app, context } = dashboard();
  app.wizardForm.jiraConnectionId = 'j';
  app.wizardForm.jiraProjectKey = 'AAA';
  app.loadJiraCreateMeta = async () => {};
  app.jiraAssignableUsers = [{ accountId: 'acc-a', displayName: 'Ann', email: '' }];
  app.jiraAssignableUsersTruncated = true;

  // Re-picking the same project keeps the list while it reloads.
  let release!: () => void;
  context.apiRequest = (url: string) => new Promise(resolve => {
    release = () => resolve(response({ fields: [], issueTypes: [], assignableUsers: [{ accountId: 'acc-a2', displayName: 'Late A' }] }));
    assert.match(url, /\/api\/jira\/project\/AAA\//);
  });
  const pendingA = app.selectJiraProject({ key: 'AAA', name: 'A' });
  assert.equal(app.jiraAssignableUsers.length, 1);
  assert.equal(app.jiraAssignableUsersTruncated, true);

  // Switching to B (its details fail) leaves no users of A, and A's late answer is dropped.
  context.apiRequest = async () => response({ error: 'boom' }, false);
  await app.selectJiraProject({ key: 'BBB', name: 'B' });
  assert.deepEqual(plain(app.jiraAssignableUsers), []);
  assert.equal(app.jiraAssignableUsersTruncated, false);
  release();
  await pendingA;
  assert.equal(app.wizardForm.jiraProjectKey, 'BBB');
  assert.deepEqual(plain(app.jiraAssignableUsers), []);
  assert.equal(app.jiraAssignableUsersTruncated, false);
});

test('assignable users and agents load with the project and the connection, normalised, and are dropped on a connection change', async () => {
  const { app, context } = dashboard();
  app.wizardForm.jiraConnectionId = 'j';
  app.wizardForm.freshConnectionId = 'f';
  app.wizardForm.jiraProjectKey = 'SD';
  app.loadJiraCreateMeta = async () => {};
  context.apiRequest = async (url: string) => {
    if (url.startsWith('/api/jira/project/')) {
      return response({ fields: [], issueTypes: [], assignableUsersTruncated: true, assignableUsers: [
        { accountId: 'acc-1', displayName: ' Ann ', emailAddress: 'ann@example.com' },
        { accountId: 'acc-2' }, { accountId: 'acc-1', displayName: 'Duplicate' }, { displayName: 'No id' }, null,
      ] });
    }
    return response({
      fields: [{ name: 'cf_tier', label: 'Tier', type: 'custom_dropdown', choices: ['Gold'] }, { name: 'subject', label: 'Subject' },
        { name: 'due', label: 'Due', type: 'custom_date', date_only: false, custom: true }, { name: 'day', label: 'Day', type: 'custom_date', date_only: true, custom: true }],
      fieldOptions: { cf_tier: ['Gold', 'Silver', 7] },
      agents: [
        { id: 11, first_name: 'Ann', last_name: 'F', email: 'ann@example.com' },
        { id: '12', contact: { name: 'Bob D', email: 'bob@example.com' } },
        { id: 13, email: 'only@example.com' }, { id: 14 }, { id: 11, first_name: 'Duplicate' }, { id: 0 }, { id: 'x' }, null,
      ],
      truncated: ['agents'],
    });
  };
  await app.loadSchemaMetadata('SD');
  assert.deepEqual(plain(app.jiraAssignableUsers), [
    { accountId: 'acc-1', displayName: 'Ann', email: 'ann@example.com' },
    { accountId: 'acc-2', displayName: 'acc-2', email: '' },
  ]);
  assert.equal(app.jiraAssignableUsersTruncated, true);
  assert.deepEqual(plain(app.freshAgents), [
    { id: 11, name: 'Ann F', email: 'ann@example.com' },
    { id: 12, name: 'Bob D', email: 'bob@example.com' },
    { id: 13, name: 'only@example.com', email: 'only@example.com' },
    { id: 14, name: 'Agent 14', email: '' },
  ]);
  assert.deepEqual(plain(app.freshListsTruncated), ['agents']);
  assert.deepEqual(plain(app.freshFields), [
    { id: 'cf_tier', name: 'Tier', type: 'custom_dropdown', options: ['Gold', 'Silver'], custom: false },
    { id: 'subject', name: 'Subject', type: 'text', custom: false },
    { id: 'due', name: 'Due', type: 'custom_date', custom: true, timed: true },
    { id: 'day', name: 'Day', type: 'custom_date', custom: true },
  ]);

  app.wizardForm.jiraConnectionId = 'j2';
  app.onWizardJiraConnectionChange();
  assert.deepEqual(plain(app.jiraAssignableUsers), []);
  assert.equal(app.jiraAssignableUsersTruncated, false);
  app.wizardForm.freshConnectionId = '';
  app.onWizardFreshConnectionChange();
  assert.deepEqual(plain(app.freshAgents), []);
});

test('picking a user or agent fills in its name and e-mail; an id outside the loaded list clears the old ones', () => {
  const { app } = dashboard();
  app.jiraAssignableUsers = [{ accountId: 'acc-1', displayName: 'Ann', email: 'ann@example.com' }, { accountId: 'acc-2', displayName: 'Ben', email: '' }];
  app.freshAgents = [{ id: 11, name: 'Ann F', email: 'ann@example.com' }];
  const row: any = { jiraAccountId: 'acc-1', freshUserId: '11' };
  app.onUserMappingJiraChange(row);
  app.onUserMappingFreshChange(row);
  assert.deepEqual(row, { jiraAccountId: 'acc-1', freshUserId: '11', jiraDisplayName: 'Ann', jiraEmail: 'ann@example.com', freshName: 'Ann F', freshEmail: 'ann@example.com' });

  // Ben's e-mail is hidden by Jira: Ann's must not stay behind, it would match Ann (userMapping.ts).
  row.jiraAccountId = 'acc-2';
  app.onUserMappingJiraChange(row);
  assert.equal(row.jiraDisplayName, 'Ben');
  assert.equal('jiraEmail' in row, false);

  row.jiraAccountId = 'acc-unknown';
  row.freshUserId = ' 77 ';
  app.onUserMappingJiraChange(row);
  app.onUserMappingFreshChange(row);
  assert.deepEqual(row, { jiraAccountId: 'acc-unknown', freshUserId: ' 77 ' });

  assert.equal(app.jiraUserLabel('acc-1'), 'Ann <ann@example.com>');
  assert.equal(app.jiraUserLabel('acc-x', 'Saved name'), 'Saved name', 'a saved name while the user is not loaded');
  assert.equal(app.jiraUserLabel(' '), '');
  assert.equal(app.freshAgentLabel(11), 'Ann F <ann@example.com>');
  assert.equal(app.freshAgentLabel('11'), 'Ann F <ann@example.com>');
  assert.equal(app.freshAgentLabel(5), '');
});

test('value mapping options: the Jira create screen of the form and the Freshworks choices of the selected field', () => {
  const { app } = dashboard();
  Object.assign(app.wizardForm, { jiraConnectionId: 'j', jiraProjectKey: 'SD', jiraIssueType: 'Task' });
  app.jiraCreateMeta = [{ fieldId: 'customfield_1', name: 'Tier', required: false, hasDefaultValue: false, options: ['Gold', 'Silver', 'Bronze'] }];
  app.freshFields = [{ id: 'cf_tier', name: 'Tier', options: ['gold', 'Platinum', 'Silver plus'] }];
  app.selectedFieldMapping = { jiraField: 'fields.customfield_1', freshField: 'custom_fields.cf_tier', direction: 'BIDIRECTIONAL', valueMapping: [] };

  assert.deepEqual(plain(app.valueMappingOptions('jira')), [], 'a create screen loaded for another form is not used');
  app.wizardRequests.createMeta = { ...app.wizardRequests.createMeta, key: 'j\nSD\nTask', outcome: 'done' };
  assert.deepEqual(plain(app.valueMappingOptions('jira')), ['Gold', 'Silver', 'Bronze']);
  assert.deepEqual(plain(app.valueMappingOptions('fresh')), ['gold', 'Platinum', 'Silver plus']);

  // Gold has a choice of the same name (case ignored, like applyValueMapping): not unmapped.
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), ['Silver', 'Bronze']);
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), ['Platinum', 'Silver plus']);
  app.addValueMappingRow('Silver', 'Silver plus');
  app.addValueMappingRow('', 'Platinum (ID: 4)');
  assert.deepEqual(plain(app.selectedFieldMapping.valueMapping), [{ from: 'Silver', to: 'Silver plus' }, { from: '', to: 'Platinum (ID: 4)' }]);
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), ['Bronze']);
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), [], 'a row with the `(ID: x)` form covers its option');

  // Only the side the mapping writes from is listed.
  app.selectedFieldMapping.direction = 'FRESH_TO_JIRA';
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), []);
  app.selectedFieldMapping.direction = 'JIRA_TO_FRESH';
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), ['Bronze']);
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), []);

  assert.equal(app.isUnknownValueOption('jira', 'silver'), false);
  assert.equal(app.isUnknownValueOption('jira', 'Silvr'), true);
  assert.equal(app.isUnknownValueOption('jira', ' '), false);
  assert.equal(app.isUnknownValueOption('fresh', 'Platinum (ID: 4)'), false);

  // Without options on one side nothing is unmapped and nothing is unknown: a text field passes values as they are.
  app.freshFields = [{ id: 'cf_tier', name: 'Tier' }];
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), []);
  assert.equal(app.isUnknownValueOption('fresh', 'Anything'), false);
  app.selectedFieldMapping = null;
  assert.deepEqual(plain(app.valueMappingOptions('jira')), []);
});

/** GET /api/fresh/metadata of a Freshservice connection: form field names, which differ from the ticket keys. */
const freshMetadata = {
  fields: [
    { id: 1, name: 'group', label: 'Assignment group', type: 'default_group', custom: false, choices: [] },
    { id: 2, name: 'department', label: 'Department', type: 'default_department', custom: false },
    { id: 3, name: 'ticket_type', label: 'Type', type: 'default_ticket_type', custom: false, choices: ['Incident'] },
    { id: 4, name: 'product', label: 'Product', type: 'custom_dropdown', custom: true },
    { id: 5, name: 'category', label: 'Category', type: 'default_category', custom: false },
  ],
  fieldOptions: { group: ['Support Team A'], ticket_type: ['Incident'], product: ['Laptop'] },
  groups: [{ id: 101, name: 'Support Team A' }, { id: 102, name: 'Support Team B' }, { id: 103, name: 'Shared' }, { id: 104, name: 'Shared' }],
  departments: [{ id: 201, name: 'Finance' }], agents: [], statuses: [], truncated: [],
};

test('the field picker offers the ticket key of a form field, and a custom field keeps its name', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => response(freshMetadata);
  app.wizardForm.freshConnectionId = 'f';
  await app.loadSchemaMetadata();
  assert.deepEqual(plain(app.filteredFreshFields('')).map((f: any) => f.id), ['group_id', 'department_id', 'type', 'product', 'category']);
  assert.deepEqual(plain(app.filterFieldOptions('fresh', '')).map((f: any) => f.id), ['group_id', 'department_id', 'type', 'product', 'category', 'tags']);
  assert.equal(app.getFreshFieldLabel('group_id'), 'Assignment group');
  app.selectedFieldMapping = { jiraField: 'customfield_1', freshField: 'type', direction: 'BIDIRECTIONAL', valueMapping: [] };
  assert.deepEqual(plain(app.valueMappingOptions('fresh')), ['Incident'], 'choices are still found by the form field name');
});

test('a rule saved with form field names gets the ticket keys when the fields load, as an unsaved change', async () => {
  const { app, context } = dashboard();
  const notes: string[] = [];
  app.notify = (text: string) => { notes.push(text); };
  context.apiRequest = async (url: string) => response(url.startsWith('/api/fresh/metadata') ? freshMetadata : {});
  app.openWizardEdit({ ...savedRule(), fieldMappings: [
    { jiraField: 'customfield_1', freshField: 'group', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Support Team A', to: 'Support Team A' }] },
    { jiraField: 'customfield_2', freshField: 'product', direction: 'BIDIRECTIONAL' },
  ] });
  app.openFieldSettings(app.wizardForm.fieldMappings[0], 0);
  await app.loadSchemaMetadata();
  assert.deepEqual(plain(app.wizardForm.fieldMappings).map((r: any) => r.freshField), ['group_id', 'product']);
  assert.equal(app.selectedFieldMapping.freshField, 'group_id', 'field settings already open do not bring the old key back');
  assert.deepEqual(plain(app.selectedFieldMapping.valueMapping), [{ from: 'Support Team A', to: 'Support Team A (ID: 101)' }], 'and get the ids');
  assert.equal(app.isWizardDirty(), true);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /group → group_id/);

  app.saveFieldSettings();
  assert.deepEqual(plain(app.wizardForm.fieldMappings[0].valueMapping), [{ from: 'Support Team A', to: 'Support Team A (ID: 101)' }]);
  await app.loadSchemaMetadata();
  assert.equal(notes.length, 1, 'a corrected rule is not reported again');
});

test('an earlier group row does not take the Jira value of a later row: it gets the bare id', () => {
  const { app } = dashboard();
  app.freshGroups = [{ id: 12, name: 'Infrastructure' }, { id: 13, name: 'Platform' }, { id: 103, name: 'Shared' }, { id: 104, name: 'Shared' }];
  const row = { jiraField: 'customfield_1', freshField: 'group_id', direction: 'BIDIRECTIONAL', valueMapping: [
    { from: 'Network', to: 'Infrastructure' }, { from: 'Infrastructure', to: 'Platform' },
    { from: 'Shared EU', to: 'Shared (ID: 103)' }, { from: 'Shared', to: 'Shared (ID: 104)' }, { from: 'Network 2', to: 'Infrastructure' }] };
  app.wizardForm.fieldMappings = [row];
  app.openFieldSettings(row, 0);
  app.saveFieldSettings();
  const saved = plain(app.wizardForm.fieldMappings[0].valueMapping);
  assert.deepEqual(saved.map((vm: any) => vm.to), ['12', 'Platform (ID: 13)', '103', 'Shared (ID: 104)', 'Infrastructure (ID: 12)']);
  const sent = (value: string) => freshIdOf(applyValueMapping(value, saved, 'JIRA_TO_FRESH'));
  assert.deepEqual(['Network', 'Infrastructure', 'Shared EU', 'Shared', 'Network 2'].map(sent), ['12', '13', '103', '104', '12']);
  assert.deepEqual([12, 13, 103, 104].map(id => applyValueMapping(id, saved, 'FRESH_TO_JIRA')), ['Network', 'Infrastructure', 'Shared EU', 'Shared']);
});

test('a rule editor closed before the fields load reports no correction', async () => {
  const { app, context } = dashboard();
  const notes: string[] = [];
  app.notify = (text: string) => { notes.push(text); };
  context.apiRequest = async (url: string) => response(url.startsWith('/api/fresh/metadata') ? freshMetadata : {});
  app.openWizardEdit({ ...savedRule(), fieldMappings: [{ jiraField: 'customfield_1', freshField: 'group', direction: 'BIDIRECTIONAL' }] });
  app.wizardOpen = false;
  await app.loadSchemaMetadata();
  assert.deepEqual(notes, []);
});

test('field settings closed before the fields load are left alone: another rule is not reported as corrected', async () => {
  const { app, context } = dashboard();
  const notes: string[] = [];
  app.notify = (text: string) => { notes.push(text); };
  context.apiRequest = async (url: string) => response(url.startsWith('/api/fresh/metadata') ? freshMetadata : {});
  const old = { jiraField: 'customfield_1', freshField: 'group', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Support Team A', to: 'Support Team A' }] };
  app.openWizardEdit({ ...savedRule(), fieldMappings: [old] });
  app.openFieldSettings(app.wizardForm.fieldMappings[0], 0);
  app.fieldSettingsModalOpen = false; // Cancel, the close button and Esc only hide the dialog
  app.openWizardEdit({ ...savedRule(), id: 'r2', fieldMappings: [] });
  await app.loadSchemaMetadata();
  assert.deepEqual(notes, []);
  assert.equal(app.selectedFieldMapping.freshField, 'group');
  assert.equal(app.isWizardDirty(), false);
});

test('group option rows: names get the id of the one group they name, and every value needs a row', () => {
  const { app } = dashboard();
  Object.assign(app.wizardForm, { jiraConnectionId: 'j', jiraProjectKey: 'SD', jiraIssueType: 'Task' });
  app.wizardRequests.createMeta = { ...app.wizardRequests.createMeta, key: 'j\nSD\nTask', outcome: 'done' };
  app.jiraCreateMeta = [{ fieldId: 'customfield_1', name: 'Team', required: false, hasDefaultValue: false, options: ['support team a', 'Support Team B', 'Shared'] }];
  app.freshGroups = freshMetadata.groups;
  const row = { jiraField: 'customfield_1', freshField: 'group_id', direction: 'BIDIRECTIONAL', valueMapping: [
    { from: 'support team a', to: 'support team a' }, { from: 'Shared', to: 'Shared' }, { from: 'Old', to: 'Gone' }, { from: 'Kept', to: 'Renamed (ID: 102)' },
    { from: '7', to: 'Support Team B' }, { from: 'Support Team B (ID: 102)', to: 'support team b' }] };
  app.wizardForm.fieldMappings = [row];
  app.openFieldSettings(row, 0);
  assert.deepEqual(plain(app.selectedFieldMapping.valueMapping).map((vm: any) => vm.to),
    ['Support Team A (ID: 101)', 'Shared', 'Gone', 'Renamed (ID: 102)', 'Support Team B (ID: 102)', 'support team b'],
    'an ambiguous or unknown name stays as typed, a bare Jira number is no id, and an id on the Jira side completes the row');
  assert.equal(row.valueMapping[0].to, 'support team a', 'the rule changes only when the settings are saved');
  assert.equal(app.isUnknownValueOption('fresh', 'Shared'), true, 'a name without an id is marked');
  assert.equal(app.isUnknownValueOption('fresh', 'Shared (ID: 104)'), false);
  assert.equal(app.isUnknownValueOption('fresh', 'Renamed (ID: 102)'), false, 'the id decides, not the name');
  assert.equal(app.isUnknownValueOption('fresh', '999'), true);
  assert.equal(app.isUnknownValueOption('fresh', '0'), true);
  assert.equal(app.isUnknownValueOption('fresh', ''), false);

  // The id on the Jira side of a row covers its group and leaves the other cell unmarked.
  assert.equal(app.isUnknownValueOption('fresh', 'support team b', 'Support Team B (ID: 102)'), false);
  app.selectedFieldMapping.valueMapping = [{ from: 'Support Team B (ID: 102)', to: 'support team b' }];
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), ['Support Team A (ID: 101)', 'Shared (ID: 103)', 'Shared (ID: 104)']);
  // The name in front of an id maps the Jira option of that name as well.
  app.selectedFieldMapping.valueMapping = [{ from: '7', to: 'Support Team A (ID: 101)' }];
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), ['Support Team B', 'Shared']);

  app.selectedFieldMapping.valueMapping = [];
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), ['support team a', 'Support Team B', 'Shared'], 'a group of the same name is not enough');
  app.addValueMappingRow('support team a', '');
  app.addValueMappingRow('', 'Support Team B (ID: 102)');
  app.addValueMappingRow('Shared', '');
  assert.deepEqual(plain(app.selectedFieldMapping.valueMapping), [{ from: 'support team a', to: 'Support Team A (ID: 101)' },
    { from: 'Support Team B', to: 'Support Team B (ID: 102)' }, { from: 'Shared', to: '' }]);
  assert.deepEqual(plain(app.unmappedValueOptions('jira')), []);
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), ['Shared (ID: 103)', 'Shared (ID: 104)']);

  // Without permission to list groups the choices of the form field are offered, as before.
  app.freshGroups = [];
  app.freshFields = [{ id: 'group_id', name: 'Group', options: ['Support Team A'] }];
  assert.deepEqual(plain(app.valueMappingOptions('fresh')), ['Support Team A']);
  app.freshFields = [{ id: 'group_id', name: 'Group', options: ['Support Team A', 'Support Team B', 'Support Team C'] }];
  app.selectedFieldMapping.valueMapping = [{ from: 'support team a', to: 'Support Team A' }, { from: 'Shared', to: '' }, { from: 'x', to: 'Support Team B (ID: 102)' }];
  assert.deepEqual(plain(app.unmappedValueOptions('fresh')), ['Support Team C'], 'choices without ids are covered by name');
  app.freshDepartments = freshMetadata.departments;
  app.selectedFieldMapping = { jiraField: 'customfield_1', freshField: 'department_id', direction: 'BIDIRECTIONAL' };
  assert.deepEqual(plain(app.valueMappingOptions('fresh')), ['Finance (ID: 201)']);
  app.freshCompanies = [{ id: 301, name: 'Acme Inc' }];
  app.selectedFieldMapping = { jiraField: 'customfield_1', freshField: 'company_id', direction: 'BIDIRECTIONAL' };
  assert.deepEqual(plain(app.valueMappingOptions('fresh')), ['Acme Inc (ID: 301)']);
  app.addValueMappingRow('acme inc', '');
  assert.deepEqual(plain(app.selectedFieldMapping.valueMapping), [{ from: 'acme inc', to: 'Acme Inc (ID: 301)' }]);
});

/** GET /api/fresh/metadata `fields` and `fieldOptions` of the fields whose choices have a numeric code (JFSHD-198). */
const codedMetadata = {
  fields: [{ name: 'status', label: 'Status' }, { name: 'priority', label: 'Priority' }, { name: 'urgency', label: 'Urgency' }, { name: 'impact', label: 'Impact' }, { name: 'source', label: 'Source' }, { name: 'product', label: 'Product' }],
  fieldOptions: { status: ['Open (ID: 2)', 'Closed (ID: 5)'], priority: ['Low (ID: 1)', 'Urgent (ID: 4)'], urgency: ['Low (ID: 1)', 'Medium (ID: 2)', 'High (ID: 3)'], impact: ['Low (ID: 1)', 'High (ID: 3)'], source: ['Email (ID: 1)', 'Phone (ID: 3)'], product: ['Example (ID: 10000021184)'] },
  groups: [{ id: 101, name: 'Support Team A' }], departments: [{ id: 201, name: 'Finance' }], agents: [], statuses: [], truncated: ['departments'],
};

test('status, priority, urgency, impact, source and product options carry their code, and rows that hold only the name get it', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => response(codedMetadata);
  app.wizardForm.freshConnectionId = 'f';
  await app.loadSchemaMetadata();
  for (const [freshField, name, coded] of [['status', 'Closed', 'Closed (ID: 5)'], ['priority', 'urgent', 'Urgent (ID: 4)'], ['urgency', 'high', 'High (ID: 3)'], ['impact', 'High', 'High (ID: 3)'], ['source', 'Phone', 'Phone (ID: 3)'], ['product_id', 'Example', 'Example (ID: 10000021184)']]) {
    const row = { jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'P1', to: name }] };
    app.wizardForm.fieldMappings = [row];
    app.openFieldSettings(row, 0);
    assert.equal(app.valueMappingOptions('fresh').includes(coded), true, freshField);
    assert.equal(app.isUnknownValueOption('fresh', name), true, 'a name without a code is marked');
    assert.equal(app.isUnknownValueOption('fresh', coded), false);
    app.addValueMappingRow(name, '');
    app.saveFieldSettings();
    assert.deepEqual(plain(app.wizardForm.fieldMappings[0].valueMapping), [{ from: 'P1', to: coded }, { from: name, to: coded }], freshField);
  }
});

test('Jira options that are numbers do not collide with Freshworks codes: the row holds the bare code', () => {
  const { app } = dashboard();
  app.freshFields = [{ id: 'urgency', name: 'Urgency', options: codedMetadata.fieldOptions.urgency }];
  const saved = (valueMapping: Array<{ from: string; to: string }>) => {
    const row = { jiraField: 'customfield_1', freshField: 'urgency', direction: 'BIDIRECTIONAL', valueMapping };
    app.wizardForm.fieldMappings = [row];
    app.openFieldSettings(row, 0);
    app.saveFieldSettings();
    return plain(app.wizardForm.fieldMappings[0].valueMapping);
  };
  // Every assignment of the codes 1-3 to the Jira options 1-3 (severity 1 is the highest), in every row order.
  const names = ['Low', 'Medium', 'High'];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const codes of orders) for (const order of orders) for (const labelled of [true, false]) {
    const rows = saved(order.map(i => ({ from: String(i + 1), to: labelled ? `${names[codes[i]]} (ID: ${codes[i] + 1})` : names[codes[i]] })));
    for (const i of order) {
      assert.equal(freshIdOf(applyValueMapping(String(i + 1), rows, 'JIRA_TO_FRESH')), String(codes[i] + 1), JSON.stringify(rows));
      assert.equal(applyValueMapping(codes[i] + 1, rows, 'FRESH_TO_JIRA'), String(i + 1), JSON.stringify(rows));
    }
  }
  assert.deepEqual(saved([{ from: '', to: 'High' }, { from: 'Old', to: 'Gone' }]), [{ from: '', to: 'High (ID: 3)' }, { from: 'Old', to: 'Gone' }]);
});

test('an option cell of spaces is saved as empty for a group, and kept for a field without codes', () => {
  const { app } = dashboard();
  const saved = (freshField: string) => {
    const row = { jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'None', to: ' ' }] };
    app.wizardForm.fieldMappings = [row];
    app.openFieldSettings(row, 0);
    app.selectedFieldMapping.valueMapping[0].to = ' ';
    app.saveFieldSettings();
    return app.wizardForm.fieldMappings[0].valueMapping[0].to;
  };
  assert.deepEqual(['group_id', 'product_id', 'urgency', 'cf_notes'].map(saved), ['', '', '', ' ']);
});

test('an emptied default or fallback of a field with codes is saved as not set', () => {
  const { app } = dashboard();
  const saved = (freshField: string) => {
    const row = { jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL', defaultValueOnCreate: '', emptyFallback: ' ' };
    app.wizardForm.fieldMappings = [row];
    app.openFieldSettings(row, 0);
    app.saveFieldSettings();
    return Object.keys(app.wizardForm.fieldMappings[0]).filter(key => key === 'defaultValueOnCreate' || key === 'emptyFallback');
  };
  assert.deepEqual(saved('urgency'), []);
  assert.deepEqual(saved('group_id'), []);
  assert.deepEqual(saved('cf_notes'), ['defaultValueOnCreate', 'emptyFallback']);
});

test('the note about a truncated list is shown only for the list of the open field', () => {
  const expression = /x-show="([^"]*freshListsTruncated\.includes\('groups'\)[^"]*selectedFreshIdField[^"]*)"/.exec(html)?.[1];
  assert.ok(expression);
  const shown = (selectedFreshIdField: string | null) => Boolean(vm.runInNewContext(expression, { selectedFreshIdField, freshListsTruncated: ['departments', 'companies'] }));
  assert.deepEqual(['group_id', 'department_id', 'company_id', 'urgency', 'product_id', null].map(shown), [false, true, true, false, false, false]);
});

test('a rejected save naming a user mapping or cross-reference field opens the Features stage', () => {
  const { app } = dashboard();
  app.wizardTab = 'fields';
  app.wizardRequestError({ error: 'Invalid request body', details: { fields: { 'userSync.userMappings.0.freshUserId': ['Expected number'] } } }, 'x');
  assert.equal(app.wizardTab, 'features');
  app.wizardTab = 'fields';
  app.wizardRequestError({ error: 'Invalid request body', details: { fields: { 'subtaskSync.direction': ['Invalid'] } } }, 'x');
  assert.equal(app.wizardTab, 'features');
});

test('a rejected save naming a Freshworks routing field opens the General stage', () => {
  const { app } = dashboard();
  const invalid = (path: string) => ({ error: 'Invalid request body', details: { fields: { [path]: ['Expected number'] } } });
  const refused = { error: 'Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule' };
  for (const err of [...['freshDepartmentId', 'freshGroupId', 'freshCompanyId', 'freshProductId'].map(invalid), refused]) {
    app.wizardTab = 'fields';
    app.wizardRequestError(err, 'x');
    assert.equal(app.wizardTab, 'general', JSON.stringify(err));
  }
});

test('the warnings count user pairs as the save sends them: a blank row is no mapping yet', () => {
  const { app } = dashboard();
  app.openWizardEdit({ ...savedRule(), userSync: { autoMapByEmail: false, userMappings: [] } });
  app.jiraFields = [{ id: 'customfield_9', name: 'Approver', schema: { type: 'user', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:userpicker' } }];
  app.wizardRequests.project = { ...app.wizardRequests.project, key: app.wizardRequestKey('project'), outcome: 'done' };
  app.wizardForm.fieldMappings = [{ jiraField: 'customfield_9', freshField: 'cf_approver', direction: 'FRESH_TO_JIRA' }];
  const userWarnings = () => app.wizardWarnings.filter((w: { message: string }) => /user/i.test(w.message)).length;
  const before = userWarnings();
  assert.ok(before > 0, 'a user picker without user mappings is warned');
  app.addUserMappingRow();
  assert.equal(userWarnings(), before);
  Object.assign(app.wizardForm.userSync.userMappings[0], { jiraAccountId: 'acc-1', freshUserId: '11' });
  assert.equal(userWarnings(), 0);
});

// ---------------------------------------------------------------------------------------------
// Formatting (JFSHD-110): title templates on create, comment headers, labels <-> tags filter
// ---------------------------------------------------------------------------------------------

const formatting = () => ({
  titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' },
  commentHeaderTemplates: { freshNote: false, jiraComment: '[{{freshId}} | {{author}}]:' },
  labelTagFilter: { mode: 'DENY', patterns: ['jira-escalation', 'sync-*'] },
});

test('formatting settings open as saved, are no change, and an unchanged save sends them as saved', () => {
  const { app } = dashboard();
  const rule = { ...savedRule(), ...formatting() };
  app.openWizardEdit(rule);
  assert.equal(app.isWizardDirty(), false);
  assert.equal(app.commentHeaderMode('freshNote'), 'NONE');
  assert.equal(app.commentHeaderMode('jiraComment'), 'CUSTOM');
  const body = plain(app.wizardPayload());
  for (const key of ['titleTemplates', 'commentHeaderTemplates', 'labelTagFilter'] as const) assert.deepEqual(body[key], rule[key], key);
});

test('a rule without formatting settings opens unchanged with none set, and the save removes none by sending null', () => {
  const { app } = dashboard();
  app.openWizardEdit(savedRule());
  assert.deepEqual(plain([app.wizardForm.titleTemplates, app.wizardForm.commentHeaderTemplates, app.wizardForm.labelTagFilter]), [{}, {}, { mode: '', patterns: [] }]);
  assert.deepEqual([app.commentHeaderMode('freshNote'), app.commentHeaderMode('jiraComment')], ['DEFAULT', 'DEFAULT']);
  assert.equal(app.isWizardDirty(), false);
  const body = plain(app.wizardPayload());
  assert.deepEqual([body.titleTemplates, body.commentHeaderTemplates, body.labelTagFilter], [null, null, null]);

  app.openWizardNew();
  assert.deepEqual(plain([app.wizardForm.titleTemplates, app.wizardForm.commentHeaderTemplates, app.wizardForm.labelTagFilter]), [{}, {}, { mode: '', patterns: [] }]);
  assert.equal(app.wizardWarnings.some((w: { stage: string }) => w.stage === 'features'), false);
});

test('formatting as the save sends it: trimmed, blank titles and Default headers left out, No header false, filter Off null, patterns cleaned', () => {
  const { app } = dashboard();
  app.openWizardEdit(savedRule());
  const f = app.wizardForm;
  f.titleTemplates = { freshSubject: '  [{{jiraKey}}] {{summary}} ', jiraSummary: '   ' };
  f.commentHeaderTemplates = { freshNote: ' [Jira | {{author}}]: ' };
  f.labelTagFilter = { mode: 'ALLOW', patterns: [' sync-* ', '', 'SYNC-*', '  ', 'team-a'] };
  let body = plain(app.wizardPayload());
  assert.deepEqual(body.titleTemplates, { freshSubject: '[{{jiraKey}}] {{summary}}' });
  assert.deepEqual(body.commentHeaderTemplates, { freshNote: '[Jira | {{author}}]:' });
  assert.deepEqual(body.labelTagFilter, { mode: 'ALLOW', patterns: ['sync-*', 'team-a'] });

  // Both titles blank: removed. A blank Custom header and a filter without patterns are sent, so the server names them.
  f.titleTemplates = { freshSubject: '', jiraSummary: ' ' };
  f.commentHeaderTemplates = { freshNote: '  ', jiraComment: false };
  f.labelTagFilter = { mode: 'DENY', patterns: [' '] };
  body = plain(app.wizardPayload());
  assert.equal(body.titleTemplates, null);
  assert.deepEqual(body.commentHeaderTemplates, { freshNote: '', jiraComment: false });
  assert.deepEqual(body.labelTagFilter, { mode: 'DENY', patterns: [] });

  // Off keeps the typed patterns in the form but sends null; Default on both sides sends null.
  f.labelTagFilter = { mode: '', patterns: ['sync-*'] };
  f.commentHeaderTemplates = {};
  body = plain(app.wizardPayload());
  assert.deepEqual([body.commentHeaderTemplates, body.labelTagFilter], [null, null]);
  assert.deepEqual(plain(app.wizardForm.labelTagFilter.patterns), ['sync-*']);
});

test('the comment header choice: No header is a change of Features & subtasks, Custom starts from the default header, Default removes it', async () => {
  const { app } = dashboard();
  const asked: any[] = [];
  app.askConfirm = async (q: unknown) => { asked.push(q); return false; };
  app.openWizardEdit(savedRule());
  app.setCommentHeaderMode('jiraComment', 'NONE');
  assert.equal(app.wizardForm.commentHeaderTemplates.jiraComment, false);
  assert.equal(app.isWizardDirty(), true, 'false is not an empty value for the comparison');
  await app.requestCloseWizard();
  assert.deepEqual(plain(asked[0].details), ['Changed: Features & subtasks']);

  app.setCommentHeaderMode('jiraComment', 'CUSTOM');
  assert.equal(app.wizardForm.commentHeaderTemplates.jiraComment, '[Freshworks | {{author}}]:');
  app.setCommentHeaderMode('freshNote', 'CUSTOM');
  assert.equal(app.wizardForm.commentHeaderTemplates.freshNote, '[Jira | {{author}}]:');
  app.wizardForm.commentHeaderTemplates.freshNote = '[{{jiraKey}}]:';
  app.setCommentHeaderMode('freshNote', 'CUSTOM');
  assert.equal(app.wizardForm.commentHeaderTemplates.freshNote, '[{{jiraKey}}]:', 'choosing Custom again keeps the typed header');
  app.setCommentHeaderMode('freshNote', 'DEFAULT');
  app.setCommentHeaderMode('jiraComment', 'DEFAULT');
  assert.deepEqual(plain(app.wizardForm.commentHeaderTemplates), {});
  assert.equal(app.isWizardDirty(), false);

  // A title template or a filter is a change of the same stage; switching the filter back Off is none.
  app.wizardForm.labelTagFilter.mode = 'ALLOW';
  app.wizardForm.labelTagFilter.patterns.push('sync-*');
  assert.equal(app.isWizardDirty(), true);
  app.wizardForm.labelTagFilter.mode = '';
  assert.equal(app.isWizardDirty(), false);
  app.wizardForm.titleTemplates.jiraSummary = '[#{{freshId}}] {{subject}}';
  await app.requestCloseWizard();
  assert.deepEqual(plain(asked[1].details), ['Changed: Features & subtasks']);
});

test('a rejected save naming a title template, comment header or the labels <-> tags filter opens the Features stage', () => {
  const { app } = dashboard();
  for (const path of ['titleTemplates.freshSubject', 'commentHeaderTemplates.jiraComment', 'labelTagFilter.patterns']) {
    app.wizardTab = 'fields';
    app.wizardRequestError({ error: 'Invalid request body', details: { fields: { [path]: ['Invalid'] } } }, 'x');
    assert.equal(app.wizardTab, 'features', path);
  }
});

// ---------------------------------------------------------------------------------------------
// Deleted records and comments (JFSHD-114)
// ---------------------------------------------------------------------------------------------

test('a new rule and a rule without the deletion settings open with the defaults and are unchanged', () => {
  const { app } = dashboard();
  for (const open of [() => app.openWizardNew(), () => app.openWizardEdit(savedRule())]) {
    open();
    assert.equal(app.wizardForm.onRemoteDelete, 'MARK_MISSING');
    assert.equal(app.wizardForm.onCommentDelete, 'IGNORE');
    assert.deepEqual(plain(app.wizardForm.remoteDeleteClose), { jiraStatus: '', freshStatus: '', addNote: false });
    const body = plain(app.wizardPayload());
    assert.equal(body.onRemoteDelete, 'MARK_MISSING');
    assert.equal(body.onCommentDelete, 'IGNORE');
    assert.equal('remoteDeleteClose' in body, false);
    assert.equal(app.isWizardDirty(), false);
  }
  app.wizardForm.onRemoteDelete = 'CLOSE_COUNTERPART';
  app.wizardForm.onCommentDelete = 'MARK_DELETED';
  app.wizardForm.remoteDeleteClose.jiraStatus = 'Done';
  assert.equal(app.isWizardDirty(), true);
  app.wizardForm.onRemoteDelete = 'MARK_MISSING';
  app.wizardForm.onCommentDelete = 'IGNORE';
  app.wizardForm.remoteDeleteClose.jiraStatus = '';
  assert.equal(app.isWizardDirty(), false);
});

test('the close targets are loaded as saved and sent only with Close, for the sides the direction can close', () => {
  const { app } = dashboard();
  app.openWizardEdit({ ...savedRule(), onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Done', freshStatus: 5, addNote: true }, onCommentDelete: 'MARK_DELETED' });
  assert.deepEqual(plain(app.wizardForm.remoteDeleteClose), { jiraStatus: 'Done', freshStatus: '5', addNote: true });
  assert.equal(app.isWizardDirty(), false);
  const sent = () => plain(app.wizardPayload().remoteDeleteClose);
  assert.deepEqual(sent(), { jiraStatus: 'Done', freshStatus: 5, addNote: true });
  app.wizardForm.direction = 'JIRA_TO_FRESH';
  assert.deepEqual(sent(), { freshStatus: 5, addNote: true });
  app.wizardForm.direction = 'FRESH_TO_JIRA';
  assert.deepEqual(sent(), { jiraStatus: 'Done', addNote: true });
  app.wizardForm.direction = 'BIDIRECTIONAL';
  app.wizardForm.remoteDeleteClose = { jiraStatus: '  ', freshStatus: '', addNote: false };
  assert.deepEqual(sent(), { addNote: false });
  app.wizardForm.onRemoteDelete = 'ADD_INTERNAL_NOTE';
  assert.equal(app.wizardPayload().remoteDeleteClose, undefined);
});

test('a save without a close status is held back, and a rejected one naming a deletion setting opens the Features stage', async () => {
  const { app } = dashboard();
  const notes: string[] = [];
  app.notify = (message: string) => { notes.push(message); };
  app.openWizardEdit({ ...savedRule(), onRemoteDelete: 'CLOSE_COUNTERPART' });
  await app.saveWizardIntegration();
  app.wizardForm.remoteDeleteClose.freshStatus = '5';
  app.wizardTab = 'general';
  await app.saveWizardIntegration();
  assert.deepEqual(notes, ['Choose the Freshworks status for the ticket of a deleted Jira issue', 'Choose the Jira status for the issue of a deleted ticket']);
  assert.equal(app.wizardTab, 'features');
  const invalid = (path: string) => ({ error: 'Invalid request body', details: { fields: { [path]: ['Invalid'] } } });
  for (const err of [...['onRemoteDelete', 'remoteDeleteClose.freshStatus', 'onCommentDelete'].map(invalid),
    { error: 'Closing the other record needs a status' }]) {
    app.wizardTab = 'fields';
    app.wizardRequestError(err, 'x');
    assert.equal(app.wizardTab, 'features', JSON.stringify(err));
  }
});

// ---------------------------------------------------------------------------------------------
// Markup
// ---------------------------------------------------------------------------------------------

/** The keys of an interface in src/types/index.ts, read from its source. */
function interfaceKeys(name: string): string[] {
  const source = readFileSync('src/types/index.ts', 'utf8');
  const body = source.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`))?.[1];
  assert.ok(body, name);
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map(m => m[1]);
}

test('every configurable setting of IntegrationRule is bound in the rule editor', () => {
  // Not edited in the editor, each for a reason: identity and timestamps; `enabled` is switched on the rule list.
  const notEdited = new Set(['id', 'createdAt', 'updatedAt', 'enabled']);
  // Nothing in the engine reads it (Project Pitfalls §32), so the editor does not offer it; a save keeps it.
  const unused = new Set(['issueLinking.jiraCustomFieldForFreshLink']);
  const nested: Record<string, string> = { userSync: 'UserSyncConfig', issueLinking: 'IssueLinkingConfig', subtaskSync: 'SubtaskSyncConfig',
    titleTemplates: 'TitleTemplates', commentHeaderTemplates: 'CommentHeaderTemplates', labelTagFilter: 'LabelTagFilter' };
  const paths: string[] = [];
  for (const key of interfaceKeys('IntegrationRule')) {
    if (notEdited.has(key)) continue;
    if (nested[key]) paths.push(...interfaceKeys(nested[key]).map(sub => key + '.' + sub));
    else paths.push(key);
  }
  // Edited through a helper of the editor rather than bound directly.
  // workingOnWeekends is derived from the weekday toggles on save (JFSHD-112).
  const viaHelper: Record<string, string> = { triggerFilters: 'filterRows(', resyncChecks: 'activeSweepChoice', workingOnWeekends: 'toggleWorkingDay(' };
  const missing = paths.filter(path => !unused.has(path) && !html.includes(viaHelper[path] ?? 'wizardForm.' + path));
  assert.deepEqual(missing, []);
  assert.equal(html.includes('jiraCustomFieldForFreshLink'), false);
});

test('the new pickers are native datalists that exist, with labelled inputs that accept any value', () => {
  for (const id of ['wizard-jira-users', 'wizard-fresh-agents', 'wizard-jira-custom-fields', 'wizard-fresh-custom-fields',
    'value-mapping-jira-options', 'value-mapping-fresh-options']) {
    assert.equal(html.split(`<datalist id="${id}">`).length, 2, id);
    assert.ok(html.includes(`list="${id}"`), id);
  }
  for (const id of ['wizard-fallback-fresh-agent', 'wizard-fallback-jira-user', 'wizard-jira-ticket-id-field', 'wizard-fresh-issue-key-field',
    'wizard-fresh-jira-link-field', 'wizard-subtask-direction', 'wizard-title-fresh-subject', 'wizard-title-jira-summary', 'wizard-header-fresh-note',
    'wizard-header-jira-comment', 'wizard-label-tag-filter-mode',
    'wizard-on-remote-delete', 'wizard-remote-delete-jira-status', 'wizard-remote-delete-fresh-status', 'wizard-remote-delete-note', 'wizard-on-comment-delete']) {
    assert.ok(html.includes(`for="${id}"`) && html.includes(`id="${id}"`), id);
  }
  assert.match(html, /x-model="wizardForm\.syncInternalNotes"/);
  assert.ok(html.includes('aria-describedby="wizard-jira-jql-help"') && html.includes('id="wizard-jira-jql-help"'));
});
