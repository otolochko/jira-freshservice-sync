import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// Duplicate Rule and the unsaved-changes guard of the rule editor (JFSHD-121): every close of the wizard goes through
// requestCloseWizard, which compares the save payload with the one taken when the editor opened. The save request of a
// copy is pinned in dashboardWriteSafety.

/** Metadata the editor loads when it opens, so the loaders really run and fill their lists. */
function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } }] };
  }
  if (url.startsWith('/api/jira/projects')) return { projects: [{ id: '1', key: 'SD', name: 'Service desk' }] };
  if (url.startsWith('/api/jira/issuetypes')) return { issueTypes: [{ id: '1', name: 'Task', subtask: false }] };
  if (url.startsWith('/api/jira/statuses')) return { statuses: [{ id: 1, name: 'Done', statusCategory: { name: 'Done' } }] };
  if (url.startsWith('/api/jira/priorities')) return { priorities: [{ id: 1, name: 'High' }] };
  if (url.startsWith('/api/jira/project/')) return { fields: [{ id: 'summary', name: 'Summary' }], issueTypes: [{ id: '1', name: 'Task', subtask: false }] };
  if (url.startsWith('/api/fresh/metadata')) {
    return { fields: [{ name: 'ticket_type', label: 'Type', choices: ['Incident'] }], departments: [{ id: 5, name: 'IT' }], groups: [{ id: 7, name: 'Ops' }],
      statuses: [{ id: 2, name: 'Open' }, { id: 4, name: 'Resolved' }, { id: 6, name: 'Waiting on Customer' }],
      workspaces: [{ id: 2, name: 'IT', primary: true }, { id: 3, name: 'HR', primary: false }] };
  }
  if (url.startsWith('/api/integrations/templates')) return { templates: [{ id: 't1', name: 'Template' }] };
  return { success: true };
}

function dashboard(options: { answer?: boolean } = {}) {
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
  });
  const app = loadSyncApp(context);
  const requests: Array<{ method: string; url: string; body?: any }> = [];
  const save = { ok: true };
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    if (method === 'POST' && url === '/api/integrations' && !save.ok) {
      return { ok: false, status: 400, json: async () => ({ error: 'Invalid integration rule' }) };
    }
    return { ok: true, status: 200, json: async () => metadata(url) };
  };
  app.notify = () => {};
  const asked: any[] = [];
  const answer = { value: options.answer ?? true };
  app.askConfirm = async (request: unknown) => { asked.push(plain(request)); return answer.value; };
  app.$refs = {};
  return { app, context, requests, asked, answer, save };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A rule as GET /api/integrations returns it. */
const savedRule = () => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', freshDepartmentId: 5, freshGroupId: '7', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  syncComments: true, syncAttachments: true, syncInlineImages: true, syncInternalNotes: true,
  statusMappings: [{ jiraStatus: 'Done', freshStatus: 4, isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: false }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'support' }] },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
});

/** A stand-in for the wizard <dialog>: showModal() and close() toggle `open`, like the browser's. */
function fakeDialog() {
  const calls: string[] = [];
  return {
    open: true,
    calls,
    showModal() { this.open = true; calls.push('showModal'); },
    close() { this.open = false; calls.push('close'); },
  };
}

// --- The guard ---------------------------------------------------------------

test('an opened rule closes without a question while nothing changed: edit, new and duplicate', async () => {
  for (const open of [(app: any) => app.openWizardEdit(savedRule()), (app: any) => app.openWizardNew(), (app: any) => app.openWizardDuplicate(savedRule())]) {
    const d = dashboard();
    open(d.app);
    assert.equal(d.app.wizardOpen, true);
    assert.notEqual(d.app.wizardBaseline, '');
    await flush();
    assert.equal(d.app.isWizardDirty(), false);
    let after = 0;
    await d.app.requestCloseWizard(() => { after++; });
    assert.deepEqual(d.asked, []);
    assert.equal(d.app.wizardOpen, false);
    assert.equal(after, 1, 'a clean close runs the follow-up at once');
  }
});

test('what the editor writes by itself, or the save drops anyway, is not a change', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  await flush();
  // The metadata loaders ran and filled their lists; they never write the form.
  assert.ok(d.requests.some(r => r.url.startsWith('/api/fresh/metadata')));
  assert.equal(d.app.jiraProjects.length, 1);
  assert.equal(d.app.freshGroups.length, 1);
  assert.equal(d.app.freshStatuses.length, 3);
  assert.equal(d.app.isWizardDirty(), false);

  // The field settings dialog fills the row's defaults when it opens; Cancel or an unchanged Save is no change.
  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[0], 0);
  assert.deepEqual(plain(d.app.wizardForm.fieldMappings[0].valueMapping), []);
  d.app.fieldSettingsModalOpen = false;
  assert.equal(d.app.isWizardDirty(), false, 'field settings cancelled');
  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[0], 0);
  d.app.saveFieldSettings();
  assert.equal(d.app.isWizardDirty(), false, 'field settings saved unchanged');

  // Editor-only row flags, a select that turned a stored string into a number (or back), an empty resolve-field row
  // and spaces around a filter value.
  d.app.wizardForm.statusMappings[0].isCustom = true;
  d.app.wizardForm.priorityMappings[0]._auto = true;
  d.app.wizardForm.priorityMappings[0].reason = 'name match';
  d.app.wizardForm.statusMappings[0].freshStatus = '4';
  d.app.wizardForm.freshGroupId = 7;
  d.app.wizardForm.freshDepartmentId = '5';
  d.app.wizardForm.freshResolveFields.push({ field: '', value: ' ' });
  d.app.wizardForm.triggerFilters.jiraFilters.all[0].value = ' support ';
  d.app.wizardForm.issueLinking.freshCustomFieldForJiraLink = '';
  assert.equal(d.app.isWizardDirty(), false);
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked, []);
  assert.equal(d.app.wizardOpen, false);
});

test('Status matrix: an unset direction set to both directions, the custom toggles and empty rows are no change (JFSHD-107)', async () => {
  const d = dashboard({ answer: false });
  // Saved rows carry no direction (BIDIRECTIONAL), and a code the connection does not list.
  d.app.openWizardEdit({ ...savedRule(), statusMappings: [{ jiraStatus: 'Done', freshStatus: 9, isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: 2 }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress'] }], freshClosedStatuses: [9, 6] });
  await flush();
  assert.equal(d.app.isWizardDirty(), false, 'metadata with statuses loaded; nothing inferred into the rows');
  assert.deepEqual(plain(d.app.wizardForm.statusMappings[0]), { jiraStatus: 'Done', freshStatus: 9, isCreationDefault: true });

  d.app.wizardForm.statusMappings[0].direction = 'BIDIRECTIONAL';
  d.app.wizardForm.priorityMappings[0].direction = 'BIDIRECTIONAL';
  d.app.wizardForm.statusMappings[1].isFreshCustom = true;
  d.app.wizardForm.statusMappings[1].freshStatus = '2';
  d.app.addJiraTransitionFieldRow();
  d.app.addJiraTransitionPathRow();
  d.app.wizardForm.jiraTransitionPaths[0].via.push(' ');
  d.app.wizardForm.freshClosedStatuses = [6, 9, 6];
  assert.equal(d.app.isWizardDirty(), false);
  assert.equal('isFreshCustom' in plain(d.app.wizardForm.statusMappings[1]), true, 'the form keeps its editor flag');

  d.app.wizardForm.statusMappings[1].direction = 'FRESH_TO_JIRA';
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked.at(-1).details, ['Changed: Status matrix']);
  d.app.wizardForm.statusMappings[1].direction = undefined;
  d.app.wizardForm.priorityMappings[0].direction = 'JIRA_TO_FRESH';
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked.at(-1).details, ['Changed: Priority matrix']);
  d.app.wizardForm.priorityMappings[0].direction = '';
  assert.equal(d.app.isWizardDirty(), false);

  for (const change of [
    (f: any) => { f.jiraTransitionFields[0].field = 'resolution'; },
    (f: any) => { f.jiraTransitionPaths[0].via[1] = 'Review'; },
    (f: any) => { f.freshClosedStatuses.push(12); },
    (f: any) => { f.statusMappings[1].freshStatus = '6'; },
  ]) {
    const before = JSON.stringify(d.app.wizardForm);
    change(d.app.wizardForm);
    await d.app.requestCloseWizard();
    assert.deepEqual(d.asked.at(-1).details, ['Changed: Status matrix'], String(change));
    d.app.wizardForm = JSON.parse(before);
    assert.equal(d.app.isWizardDirty(), false);
  }
});

test('making the row that is already the creation default the default again is no change, also when the other rows carry no flag', async () => {
  const d = dashboard({ answer: false });
  // Rules from the API defaults, imports and older rules store the other status rows without isCreationDefault.
  d.app.openWizardEdit({ ...savedRule(), statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }] });
  d.app.setCreationDefault(0);
  assert.equal(d.app.wizardForm.statusMappings[1].isCreationDefault, false, 'the editor wrote false on the other row');
  assert.equal(d.app.isWizardDirty(), false);
  await d.app.requestCloseWizard();
  assert.deepEqual([d.asked, d.app.wizardOpen], [[], false]);
  assert.equal(plain(d.app.wizardPayload()).statusMappings[1].isCreationDefault, false, 'the save body is not normalised');

  d.app.openWizardEdit({ ...savedRule(), statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }] });
  d.app.setCreationDefault(1);
  assert.equal(d.app.isWizardDirty(), true, 'moving the default is a change');
});

test('a change asks before closing and names the changed stages in wizard order', async () => {
  const d = dashboard({ answer: false });
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Service desk EU';
  assert.equal(d.app.isWizardDirty(), true);
  await d.app.requestCloseWizard();
  assert.equal(d.asked.length, 1);
  assert.deepEqual(d.asked[0], {
    title: 'Discard unsaved changes?',
    message: 'Your changes to this rule are not saved. Closing the editor discards them.',
    details: ['Changed: General & direction'],
    confirmLabel: 'Discard changes',
    cancelLabel: 'Keep editing',
    tone: 'danger',
  });

  d.app.wizardForm.fieldMappings[0].syncOnUpdate = false;
  d.app.wizardForm.triggerFilters.freshFilters.newItems.push({ field: 'status', operator: 'CONTAINS', value: 'Open' });
  d.app.wizardForm.subtaskSync.enabled = true;
  d.app.wizardForm.freshBypassMandatoryOnResolve = true;
  d.app.wizardForm.priorityMappings[0].freshPriority = 4;
  d.app.wizardForm.filterJiraJql = 'project = SD';
  // Edited in the Advanced panel of Features (JFSHD-117); `enabled` is switched on the rule list, not in any stage.
  d.app.wizardForm.freshCustomFieldForIssueKey = 'cf_jira_key';
  d.app.wizardForm.enabled = !d.app.wizardForm.enabled;
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked[1].details, [
    'Changed: General & direction', 'Changed: Features & subtasks', 'Changed: Trigger filters', 'Changed: Status matrix',
    'Changed: Priority matrix', 'Changed: Field mappings', 'Changed: Other settings',
  ]);
});

test('"Keep editing" keeps the editor open with the form as it was; "Discard changes" closes it; the follow-up runs only then', async () => {
  const d = dashboard({ answer: false });
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.fieldMappings.push({ jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' });
  const form = d.app.wizardForm;
  let after = 0;
  await d.app.requestCloseWizard(() => { after++; });
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm, form);
  assert.equal(d.app.wizardForm.fieldMappings.length, 2);
  assert.equal(after, 0);
  assert.equal(d.app.isWizardDirty(), true, 'still dirty, so the next close asks again');

  d.answer.value = true;
  await d.app.requestCloseWizard(() => { after++; });
  assert.equal(d.asked.length, 2);
  assert.equal(d.app.wizardOpen, false);
  assert.equal(after, 1);
  assert.deepEqual(d.requests.filter(r => r.method !== 'GET'), [], 'closing sends nothing');
});

test('a successful save closes without asking and clears the baseline; a failed save keeps the editor and the guard', async () => {
  const failed = dashboard();
  failed.save.ok = false;
  failed.app.openWizardEdit(savedRule());
  failed.app.wizardForm.name = 'Renamed';
  await failed.app.saveWizardIntegration();
  assert.equal(failed.app.wizardOpen, true);
  assert.equal(failed.app.isWizardDirty(), true);

  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Renamed';
  await d.app.saveWizardIntegration();
  assert.deepEqual(d.asked, []);
  assert.equal(d.app.wizardOpen, false);
  assert.equal(d.app.wizardBaseline, '');
  assert.equal(d.app.isWizardDirty(), false);
  const saved = d.requests.filter(r => r.method === 'POST');
  assert.deepEqual(saved.map(r => [r.url, r.body.id, r.body.name]), [['/api/integrations', 'r1', 'Renamed']]);
});

test('while a save runs the editor neither asks nor closes; a save that ends after another form was opened leaves that editor alone', async () => {
  const d = dashboard({ answer: true });
  const respond = d.context.apiRequest;
  const held: Array<() => void> = [];
  d.context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    if (init.method === 'POST' && url === '/api/integrations') await new Promise<void>(resolve => held.push(resolve));
    return respond(url, init);
  };

  // Cancel, X, the backdrop and Esc during the save: nothing is asked (no "Discard" for a save that cannot be stopped).
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Renamed';
  const saving = d.app.saveWizardIntegration();
  await flush();
  assert.equal(d.app.isSavingWizard, true);
  let after = 0;
  await d.app.requestCloseWizard(() => { after++; });
  assert.deepEqual([d.asked.length, d.app.wizardOpen, after], [0, true, 0]);
  held.shift()!();
  await saving;
  assert.deepEqual([d.app.wizardOpen, d.app.wizardBaseline], [false, ''], 'the save closes its own editor');

  // The answer arrives while another form is open: that editor stays open with its baseline and its changes.
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Renamed again';
  const late = d.app.saveWizardIntegration();
  await flush();
  d.app.openWizardEdit({ ...savedRule(), id: 'r2', name: 'Other rule' });
  d.app.wizardForm.name = 'Other rule, edited';
  held.shift()!();
  await late;
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm.name, 'Other rule, edited');
  assert.notEqual(d.app.wizardBaseline, '');
  assert.equal(d.app.isWizardDirty(), true);
  assert.deepEqual(d.requests.filter(r => r.method === 'POST').map(r => r.body.name), ['Renamed', 'Renamed again']);
});

test('wizardPayload is the save body: editor-only row fields stripped, filters trimmed, unset connections null', () => {
  const d = dashboard();
  d.app.openWizardEdit({ ...savedRule(), jiraConnectionId: '', freshConnectionId: null });
  d.app.wizardForm.statusMappings[0]._auto = true;
  d.app.wizardForm.triggerFilters.jiraFilters.all[0].value = ' support ';
  d.app.wizardForm.freshResolveFields.push({ field: ' ', value: '' });
  const payload = plain(d.app.wizardPayload());
  assert.equal('_auto' in payload.statusMappings[0], false);
  assert.equal(payload.triggerFilters.jiraFilters.all[0].value, 'support');
  assert.deepEqual([payload.jiraConnectionId, payload.freshConnectionId, payload.freshResolveFields], [null, null, []]);
  assert.equal(payload.statusMappings[0].freshStatus, 4, 'what is sent is not normalised for the comparison');
  assert.equal(d.app.wizardForm.statusMappings[0]._auto, true, 'the form keeps its editor fields');
});

// --- Config slug (JFSHD-165) ---------------------------------------------------

test('a rule with a Freshservice workspace opens clean once its lists load, and changing the workspace is a General change (JFSHD-190)', async () => {
  const d = dashboard({ answer: false });
  d.app.openWizardEdit({ ...savedRule(), freshWorkspaceId: 3 });
  await flush();
  assert.ok(d.requests.some(r => r.url === '/api/fresh/metadata?connectionId=f1&workspaceId=3'));
  assert.deepEqual(plain(d.app.freshWorkspaces.map((w: { id: number }) => w.id)), [2, 3]);
  assert.equal(d.app.wizardPayload().freshWorkspaceId, 3);
  assert.equal(d.app.isWizardDirty(), false);
  d.app.wizardForm.freshWorkspaceId = 2;
  assert.equal(d.app.isWizardDirty(), true);
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked.at(-1).details, ['Changed: General & direction']);
  assert.equal(d.app.wizardOpen, true, 'a no keeps the editor open');

  // A rule without one: choosing the primary workspace again is no change.
  const none = dashboard();
  none.app.openWizardEdit(savedRule());
  await flush();
  assert.equal(none.app.isWizardDirty(), false);
  none.app.wizardForm.freshWorkspaceId = 3;
  assert.equal(none.app.isWizardDirty(), true);
  none.app.wizardForm.freshWorkspaceId = '';
  assert.equal(none.app.isWizardDirty(), false);
});

test('the config slug: a rule without one opens and closes clean, the save trims it and sends null when blank, a change is General', async () => {
  // A rule without a slug: absent, '', spaces and null are all the same no-slug, sent as null (which keeps it removed).
  const d = dashboard({ answer: false });
  d.app.openWizardEdit(savedRule());
  await flush();
  assert.equal('slug' in d.app.wizardForm, false);
  assert.equal(d.app.wizardPayload().slug, null);
  for (const value of ['', '   ', null]) {
    d.app.wizardForm.slug = value;
    assert.equal(d.app.isWizardDirty(), false, JSON.stringify(value));
    assert.equal(d.app.wizardPayload().slug, null, JSON.stringify(value));
  }
  await d.app.requestCloseWizard();
  assert.equal(d.asked.length, 0);
  assert.equal(d.app.wizardOpen, false);
  d.app.openWizardNew();
  assert.equal(d.app.wizardPayload().slug, null);
  assert.equal(d.app.isWizardDirty(), false);

  // A rule with a slug: spaces around it are no change; clearing it is a change of the General stage and sends null.
  d.app.openWizardEdit({ ...savedRule(), slug: 'service-desk' });
  assert.equal(d.app.wizardPayload().slug, 'service-desk');
  d.app.wizardForm.slug = '  service-desk ';
  assert.equal(d.app.isWizardDirty(), false);
  assert.equal(d.app.wizardPayload().slug, 'service-desk');
  d.app.wizardForm.slug = ' ';
  assert.equal(d.app.isWizardDirty(), true);
  assert.equal(d.app.wizardPayload().slug, null);
  await d.app.requestCloseWizard();
  assert.deepEqual(d.asked[0].details, ['Changed: General & direction']);

  // The save sends the trimmed slug, and a blank one as null.
  for (const [typed, sent] of [[' it-desk  ', 'it-desk'], ['   ', null]]) {
    const s = dashboard();
    s.app.openWizardEdit({ ...savedRule(), slug: 'service-desk' });
    s.app.wizardForm.slug = typed;
    await s.app.saveWizardIntegration();
    const [post] = s.requests.filter(r => r.method === 'POST');
    assert.equal(post.url, '/api/integrations');
    assert.equal(post.body.slug, sent, JSON.stringify(typed));
    assert.equal(s.app.wizardForm.slug, typed, 'the form keeps what was typed');
  }
});

test('the config slug hint follows the server\'s format without blocking the input; a refused slug opens the General stage', () => {
  const { app } = dashboard();
  app.openWizardEdit(savedRule());
  for (const value of [undefined, null, '', '  ', 'a', '0', 'it-service-desk', ' it-desk ', 'a'.repeat(64), 'a--b']) {
    app.wizardForm.slug = value;
    assert.equal(app.wizardSlugError, '', JSON.stringify(value));
  }
  for (const value of ['IT-desk', '-desk', 'desk-', 'it desk', 'it_desk', 'a'.repeat(65)]) {
    app.wizardForm.slug = value;
    assert.match(app.wizardSlugError, /^Not a valid slug: use 1 to 64 lower-case letters, digits and hyphens/, value);
    assert.equal(app.wizardForm.slug, value, 'never changed by the check');
  }
  for (const err of [
    { error: 'The slug "it-desk" is already used by the integration rule "Other"' },
    { error: 'Invalid request body', details: { fields: { slug: ['slug takes 1 to 64 lowercase letters, digits and hyphens'] } } },
  ]) {
    app.wizardTab = 'fields';
    app.wizardRequestError(err, 'x');
    assert.equal(app.wizardTab, 'general', err.error);
  }
});

test('the browser closing a dirty editor by itself (a repeated Esc in Chrome) shows it again and asks', async () => {
  const d = dashboard({ answer: false });
  const dialog = fakeDialog();
  d.app.$refs = { wizardDialog: dialog };

  // Our own close sets wizardOpen first, so its close event does nothing.
  d.app.openWizardEdit(savedRule());
  d.app.wizardOpen = false;
  dialog.open = false;
  d.app.onWizardDialogClosed();
  assert.deepEqual([dialog.calls, d.asked.length, d.app.wizardOpen], [[], 0, false]);

  // Closed by the browser while clean: the state follows the dialog.
  d.app.openWizardEdit(savedRule());
  d.app.onWizardDialogClosed();
  assert.deepEqual([dialog.calls, d.asked.length, d.app.wizardOpen], [[], 0, false]);

  // Closed by the browser with unsaved changes: shown again, then asked; "Keep editing" leaves it open.
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Renamed';
  d.app.onWizardDialogClosed();
  await flush();
  assert.deepEqual(dialog.calls, ['showModal']);
  assert.equal(d.asked.length, 1);
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm.name, 'Renamed');

  // "Discard changes" then closes it.
  d.answer.value = true;
  dialog.open = false;
  d.app.onWizardDialogClosed();
  await flush();
  assert.deepEqual(dialog.calls, ['showModal', 'showModal']);
  assert.equal(d.app.wizardOpen, false);
});

// --- Duplicate -------------------------------------------------------------------

test('Duplicate opens a disabled copy without id, timestamps or slug, named "(copy)", with the rest of the rule', async () => {
  const d = dashboard();
  const item = { ...savedRule(), slug: 'service-desk' };
  d.app.openWizardDuplicate(item);
  const form = d.app.wizardForm;
  // The slug is unique (JFSHD-165): a copy that kept it would be refused with 409.
  for (const key of ['id', 'createdAt', 'updatedAt', 'slug']) assert.equal(key in form, false, key + ' removed, not emptied');
  assert.equal(form.name, 'Service desk (copy)');
  assert.equal(form.enabled, false);
  assert.equal(d.app.wizardDuplicate, true);
  assert.equal(d.app.wizardOpen, true);
  assert.deepEqual([form.jiraConnectionId, form.freshConnectionId, form.jiraProjectKey, form.jiraIssueType, form.freshTicketType], ['j1', 'f1', 'SD', 'Task', 'Incident']);
  assert.deepEqual(plain(form.statusMappings), item.statusMappings);
  assert.deepEqual(plain(form.triggerFilters.jiraFilters.all), item.triggerFilters.jiraFilters);
  form.statusMappings[0].jiraStatus = 'Closed';
  assert.equal(item.statusMappings[0].jiraStatus, 'Done', 'a deep copy: the original rule is untouched');
  assert.equal(item.id, 'r1');
  assert.equal(item.name, 'Service desk');
  assert.equal(item.slug, 'service-desk');
  form.statusMappings[0].jiraStatus = 'Done';
  assert.equal(d.app.isWizardDirty(), false, 'the copy itself is the baseline');

  // The copy is saved as a new rule.
  await d.app.saveWizardIntegration();
  const [post] = d.requests.filter(r => r.method === 'POST');
  assert.equal(post.url, '/api/integrations');
  for (const key of ['id', 'createdAt', 'updatedAt']) assert.equal(key in post.body, false, key + ' not sent');
  assert.deepEqual([post.body.name, post.body.enabled, post.body.slug], ['Service desk (copy)', false, null]);
  assert.equal(d.app.wizardOpen, false);

  // Opening another rule or a new one is no copy.
  d.app.openWizardDuplicate(item);
  d.app.wizardOpen = false;
  d.app.openWizardEdit(item);
  assert.equal(d.app.wizardDuplicate, false);
  d.app.openWizardDuplicate(item);
  d.app.wizardOpen = false;
  d.app.openWizardNew();
  assert.equal(d.app.wizardDuplicate, false);
});

// --- Markup --------------------------------------------------------------------

/** The open tags of public/index.html with their attributes and the id of the innermost enclosing <dialog>. */
function tags() {
  const found: Array<{ name: string; attrs: Record<string, string>; inDialog: string | null }> = [];
  const dialogs: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, inDialog: dialogs.at(-1) ?? null });
      if (name === 'dialog') dialogs.push(attrs.id);
    },
    onclosetag(name) {
      if (name === 'dialog') dialogs.pop();
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

test('markup: every close of the wizard goes through requestCloseWizard; Esc is cancelled; the browser close is handled', () => {
  assert.doesNotMatch(html, /wizardOpen\s*=(?!=)/, 'no markup sets wizardOpen directly');
  const all = tags();
  const wizard = all.find(t => t.attrs.id === 'wizard-dialog')!;
  assert.equal(wizard.attrs['@close'], 'onWizardDialogClosed()');
  assert.equal(wizard.attrs['@cancel.prevent'], '$event.cancelable && requestCloseWizard()');
  assert.equal(wizard.attrs['@click.self'], 'requestCloseWizard()', 'a click on the backdrop, never inside the panel, asks to close');
  assert.equal(wizard.attrs['@click'], undefined);
  const closes = all.filter(t => t.inDialog === 'wizard-dialog' && /requestCloseWizard|closeWizardToConnections/.test(t.attrs['@click'] || ''));
  assert.deepEqual(closes.map(t => [t.attrs['aria-label'] ?? null, t.attrs['@click']]), [
    ['Close wizard', 'requestCloseWizard()'],
    [null, 'closeWizardToConnections()'],
    [null, 'requestCloseWizard()'],
  ]);
  assert.equal(all.filter(t => t.attrs['@click'] === 'saveWizardIntegration()').length, 1);
});

test('markup: the title and template picker of a copy, and the Duplicate button next to Edit', () => {
  const all = tags();
  const inWizard = all.filter(t => t.inDialog === 'wizard-dialog');
  assert.ok(inWizard.some(t => t.attrs['x-text'] === "wizardForm.id ? 'Edit Integration Rule' : (wizardDuplicate ? 'Duplicate integration rule' : 'New integration Rule Setup')"));
  assert.ok(inWizard.some(t => t.attrs['x-show'] === '!wizardForm.id && !wizardDuplicate && wizardRuleTemplates.length > 0'));
  const actions = all.filter(t => t.name === 'button' && /^openWizard(Edit|Duplicate)\(item\)$|^deleteIntegration\(item\.id\)$/.test(t.attrs['@click'] || ''));
  assert.deepEqual(actions.map(t => t.attrs['@click']), ['openWizardEdit(item)', 'openWizardDuplicate(item)', 'deleteIntegration(item.id)']);
  assert.equal(actions[1].attrs[':aria-label'], "'Duplicate ' + (item.name || item.jiraProjectKey)");
  const rowStart = html.indexOf('@click="openWizardDuplicate(item)"');
  assert.match(html.slice(rowStart, html.indexOf('</button>', rowStart)), /<i class="icon-copy text-xs" aria-hidden="true"><\/i>\s*<span>Duplicate<\/span>/);
  assert.match(readFileSync('public/vendor/lucide/lucide.css', 'utf8'), /\.icon-copy:/);
});

test('markup: the optional config slug input sits right after the rule name in the General stage, labelled and described', () => {
  const all = tags();
  const name = all.findIndex(t => t.name === 'input' && t.attrs['x-model'] === 'wizardForm.name');
  const slug = all.findIndex(t => t.name === 'input' && t.attrs['x-model'] === 'wizardForm.slug');
  assert.ok(name > 0 && slug > name);
  assert.equal(all.filter(t => t.attrs['x-model'] === 'wizardForm.slug').length, 1);
  assert.deepEqual(all.slice(name + 1, slug).map(t => [t.name, t.attrs.for ?? null]), [['div', null], ['label', 'wizard-slug'], ['span', null]],
    'no other control between the name and the slug');
  const input = all[slug];
  assert.equal(input.inDialog, 'wizard-dialog');
  assert.deepEqual([input.attrs.id, input.attrs.type, input.attrs.maxlength, input.attrs.placeholder, input.attrs['aria-describedby']],
    ['wizard-slug', 'text', '64', 'e.g. it-service-desk', 'wizard-slug-help']);
  assert.match(input.attrs.class, /\bfont-mono\b/);
  assert.equal(input.attrs[':aria-invalid'], "wizardSlugError ? 'true' : 'false'");
  assert.equal('required' in input.attrs, false, 'optional');
  const help = all[slug + 1];
  assert.deepEqual([help.name, help.attrs.id], ['p', 'wizard-slug-help']);
  assert.match(help.attrs['x-text'], /^wizardSlugError \|\| '.*sync-hub config apply and POST \/api\/integrations\/apply find the rule by it/);
  assert.match(html, /<label for="wizard-slug"[^>]*>Config slug <span[^>]*>\(optional\)<\/span><\/label>/);
  // In the General stage: after its container opens and before the next stage's.
  const at = html.indexOf('x-model="wizardForm.slug"');
  assert.ok(html.indexOf(`x-show="wizardTab === 'general'"`) < html.indexOf('x-model="wizardForm.name"'));
  assert.ok(html.indexOf('x-model="wizardForm.name"') < at && at < html.indexOf(`x-show="wizardTab === 'features'"`));
});

test('the wizard close expressions: Esc asks only when it can be cancelled, a click inside the panel does nothing, "Open connections" switches tab only after a yes', async () => {
  const d = dashboard({ answer: false });
  const dialog = fakeDialog();
  d.app.$refs = { wizardDialog: dialog };
  const wizard = tags().find(t => t.attrs.id === 'wizard-dialog')!;
  const run = (expression: string, scope: Record<string, unknown>) => {
    d.context.app = d.app;
    d.context.scope = scope;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, d.context);
  };
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.name = 'Renamed';

  // A cancel the browser will not let us prevent is left to the close handler (which shows the editor again first).
  run(wizard.attrs['@cancel.prevent'], { $event: { cancelable: false } });
  await flush();
  assert.equal(d.asked.length, 0);
  run(wizard.attrs['@cancel.prevent'], { $event: { cancelable: true } });
  await flush();
  assert.equal(d.asked.length, 1);

  // `.self`: Alpine runs the handler only for a click whose target is the dialog itself (the backdrop).
  const backdrop = (event: { target: unknown }) => { if (event.target === dialog) run(wizard.attrs['@click.self'], { $el: dialog }); };
  backdrop({ target: {} });
  await flush();
  assert.equal(d.asked.length, 1, 'a click inside the panel asks nothing');
  backdrop({ target: dialog });
  await flush();
  assert.equal(d.asked.length, 2);

  const openConnections = 'closeWizardToConnections()';
  run(openConnections, {});
  await flush();
  assert.deepEqual([d.app.wizardOpen, d.app.tab], [true, 'dashboard']);
  d.answer.value = true;
  run(openConnections, {});
  await flush();
  assert.deepEqual([d.app.wizardOpen, d.app.tab], [false, 'connections']);
});

// --- Field mapping conditions (JFSHD-95) -----------------------------------------

const leaf = (field: string, value = 'x', operator = 'CONTAINS') => ({ field, operator, value });
const conditionRule = (condition: unknown, over: Record<string, unknown> = {}) => ({ ...savedRule(),
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' },
    { jiraField: 'customfield_1', freshField: 'custom_fields.cf_x', direction: 'BIDIRECTIONAL', ...(condition === undefined ? {} : { condition }) }],
  ...over });

test('a field condition: opening, cancelling and saving the settings unchanged is no change; a saved edit is one', async () => {
  const d = dashboard({ answer: false });
  d.app.openWizardEdit(conditionRule({ jiraFilters: [leaf('labels'), { match: 'ANY', conditions: [leaf('status', '', 'IS_EMPTY')] }] }));
  await flush();
  const [, row] = d.app.wizardForm.fieldMappings;
  const before = plain(row.condition);
  d.app.openFieldSettings(row, 1);
  d.app.saveFieldSettings();
  assert.deepEqual(plain(d.app.wizardForm.fieldMappings[1].condition), before);
  assert.equal(d.app.isWizardDirty(), false);

  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  d.app.addFilterNode('freshFilters', 'condition', [], d.app.newFilterCondition());
  d.app.fieldSettingsModalOpen = false;
  assert.equal(d.app.isWizardDirty(), false, 'Cancel discards the added condition');

  // A side looked at and left empty is no change either.
  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  d.app.addFilterNode('freshFilters', 'condition', [], d.app.newFilterCondition());
  d.app.removeFilterNode('freshFilters', 'condition', [0]);
  d.app.saveFieldSettings();
  assert.equal(d.app.isWizardDirty(), false);

  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  d.app.selectedFieldMapping.condition.jiraFilters[0].value = 'vip';
  d.app.saveFieldSettings();
  await d.app.requestCloseWizard();
  assert.deepEqual(plain((d.asked[0] as { details: string[] }).details), ['Changed: Field mappings']);
});

test('saving the field settings cleans the condition and keeps the dialog open on an incomplete one', () => {
  const d = dashboard();
  d.app.openWizardEdit(conditionRule(undefined));
  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  d.app.addFilterNode('jiraFilters', 'condition', [], d.app.newFilterCondition());
  d.app.addFilterNode('freshFilters', 'condition', [], { match: 'ANY', conditions: [] });
  d.app.fieldSettingsModalOpen = true;
  d.app.saveFieldSettings();
  assert.equal(d.app.fieldSettingsModalOpen, true);
  assert.equal(d.app.fieldConditionError, 'The condition for Jira → Freshworks has a condition without a field. Fill it in or remove it.');
  assert.equal(d.app.wizardForm.fieldMappings[1].condition, undefined, 'nothing is written to the row');

  Object.assign(d.app.selectedFieldMapping.condition.jiraFilters[0], { field: ' labels ', value: ' vip ' });
  d.app.saveFieldSettings();
  assert.equal(d.app.fieldConditionError, 'The condition for Freshworks → Jira has an empty group. Fill it in or remove it.');
  d.app.removeFilterNode('freshFilters', 'condition', [0]);
  d.app.addFilterNode('jiraFilters', 'condition', [], leaf('status', 'stale', 'IS_NOT_EMPTY'));
  d.app.saveFieldSettings();
  assert.equal(d.app.fieldSettingsModalOpen, false);
  assert.deepEqual(plain(d.app.wizardForm.fieldMappings[1].condition), { jiraFilters: [leaf('labels', 'vip'), leaf('status', '', 'IS_NOT_EMPTY')] });

  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  assert.equal(d.app.fieldConditionError, '');
  d.app.removeFilterNode('jiraFilters', 'condition', [1]);
  d.app.removeFilterNode('jiraFilters', 'condition', [0]);
  d.app.saveFieldSettings();
  assert.equal('condition' in d.app.wizardForm.fieldMappings[1], false, 'no condition is left');
});

test('the condition section follows the directions of the row and the rule, and names a title or description row', () => {
  const d = dashboard();
  d.app.openWizardEdit(conditionRule(undefined));
  const titles = (row: Record<string, unknown>, direction = 'BIDIRECTIONAL') => {
    d.app.wizardForm.direction = direction;
    d.app.openFieldSettings({ ...row }, 0);
    return plain(d.app.fieldConditionBlocks.map((b: any) => [b.side, b.refused, b.title]));
  };
  const row = { jiraField: 'customfield_1', freshField: 'cf_x', direction: 'BIDIRECTIONAL' };
  assert.deepEqual(titles(row), [['jiraFilters', false, 'Jira → Freshworks: only when the Jira issue matches'],
    ['freshFilters', false, 'Freshworks → Jira: only when the ticket matches']]);
  assert.deepEqual(titles(row, 'JIRA_TO_FRESH').map((b: unknown[]) => b[0]), ['jiraFilters']);
  assert.deepEqual(titles({ ...row, direction: 'FRESH_TO_JIRA' }).map((b: unknown[]) => b[0]), ['freshFilters']);
  assert.deepEqual(titles({ ...row, direction: 'FRESH_TO_JIRA' }, 'JIRA_TO_FRESH'), []);
  const summary = { jiraField: 'summary', freshField: 'cf_x', direction: 'BIDIRECTIONAL' };
  assert.deepEqual(titles(summary).map((b: unknown[]) => [b[0], b[1]]), [['jiraFilters', false], ['freshFilters', true]]);
  assert.match(titles(summary)[1][2], /^Freshworks → Jira: this row writes the title or description, which takes no condition\.$/);
  // A held condition it cannot take is listed whatever the rule syncs, so that it can be removed.
  const held = { ...summary, condition: { freshFilters: [leaf('status')] } };
  assert.deepEqual(titles(held, 'JIRA_TO_FRESH').map((b: unknown[]) => [b[0], b[1]]), [['jiraFilters', false], ['freshFilters', true]]);
  d.app.removeFieldCondition('freshFilters');
  assert.equal(d.app.selectedFieldMapping.condition.freshFilters, undefined);
  // One it can take is still sent with the rule, so it stays in view after the rule's direction changed.
  const unused = { ...row, condition: { freshFilters: [leaf('')] } };
  assert.deepEqual(titles(unused, 'JIRA_TO_FRESH').map((b: unknown[]) => b[2]), ['Jira → Freshworks: only when the Jira issue matches',
    'Freshworks → Jira: only when the ticket matches (not used now: the rule does not sync this way)']);
  d.app.saveFieldSettings();
  assert.equal(d.app.fieldConditionError, 'The condition for Freshworks → Jira has a condition without a field. Fill it in or remove it.');
  d.app.removeFilterNode('freshFilters', 'condition', [0]);
  assert.deepEqual(plain(d.app.fieldConditionBlocks.map((b: any) => b.side)), ['jiraFilters']);
  assert.equal(d.app.fieldConditionText({ ...unused, condition: { freshFilters: [leaf('status')] } }), '', 'the badge shows only what applies');
});

test('wizardPayload leaves out a side the row does not sync; the form keeps it', () => {
  const d = dashboard();
  const condition = { jiraFilters: [leaf('labels', ' vip ')], freshFilters: [leaf('status', 'stale', 'IS_EMPTY')] };
  d.app.openWizardEdit(conditionRule(condition));
  const sent = () => plain(d.app.wizardPayload().fieldMappings[1]);
  assert.deepEqual(sent().condition, { jiraFilters: [leaf('labels', 'vip')], freshFilters: [leaf('status', '', 'IS_EMPTY')] });
  d.app.wizardForm.fieldMappings[1].direction = 'JIRA_TO_FRESH';
  assert.deepEqual(sent().condition, { jiraFilters: [leaf('labels', 'vip')] });
  d.app.wizardForm.fieldMappings[1].direction = 'FRESH_TO_JIRA';
  assert.deepEqual(sent().condition, { freshFilters: [leaf('status', '', 'IS_EMPTY')] });
  d.app.wizardForm.fieldMappings[1].condition = { jiraFilters: [leaf('labels')], freshFilters: [] };
  assert.equal('condition' in sent(), false);
  d.app.wizardForm.fieldMappings[1].direction = 'BIDIRECTIONAL';
  assert.deepEqual(sent().condition, { jiraFilters: [leaf('labels')] }, 'switching the direction back brings it back');
  assert.equal(d.app.validateFieldConditions(), null);
});

test('a condition on the title or description, or an incomplete one, stops the save and names the row', async () => {
  const d = dashboard();
  const saves = () => d.requests.filter(r => r.method === 'POST' && r.url === '/api/integrations');
  const messages: string[] = [];
  d.app.notify = (message: string) => messages.push(message);
  d.app.openWizardEdit(conditionRule({ jiraFilters: [leaf('labels')] }));
  d.app.wizardForm.fieldMappings[1].freshField = 'description';
  d.app.wizardMappingView = 'diagram';
  await d.app.saveWizardIntegration();
  assert.deepEqual(saves(), []);
  assert.deepEqual([d.app.wizardTab, d.app.wizardMappingView, d.app.wizardOpen], ['fields', 'table', true]);
  assert.match(messages.at(-1)!, /^Field mapping row 2: it writes the title or description Jira → Freshworks, which takes no condition\./);

  d.app.wizardForm.fieldMappings[1].freshField = 'cf_x';
  d.app.wizardForm.fieldMappings[1].condition = { freshFilters: [{ match: 'ALL', conditions: [leaf('')] }] };
  await d.app.saveWizardIntegration();
  assert.deepEqual(saves(), []);
  assert.match(messages.at(-1)!, /^Field mapping row 2: the condition for Freshworks → Jira has a condition without a field\./);

  // A side the row does not sync is not sent, so it does not stop the save.
  d.app.wizardForm.fieldMappings[1].direction = 'JIRA_TO_FRESH';
  await d.app.saveWizardIntegration();
  assert.equal(saves().length, 1);
  assert.equal('condition' in saves()[0].body.fieldMappings[1], false);
});

test('moving a field row keeps all of its settings, and the badge text names each direction', async () => {
  const d = dashboard({ answer: false });
  d.app.openWizardEdit(conditionRule({ jiraFilters: [leaf('labels', 'vip')], freshFilters: [{ match: 'ANY', conditions: [leaf('status', '2', 'EQUALS'), leaf('priority', '', 'IS_EMPTY')] }] }));
  await flush();
  const rows = plain(d.app.wizardForm.fieldMappings);
  assert.equal(d.app.fieldConditionText(d.app.wizardForm.fieldMappings[0]), '');
  assert.equal(d.app.fieldConditionText(d.app.wizardForm.fieldMappings[1]),
    'Jira → Freshservice: only when labels CONTAINS "vip"; Freshservice → Jira: only when (status EQUALS "2" OR priority IS_EMPTY)');

  d.app.openFieldSettings(d.app.wizardForm.fieldMappings[1], 1);
  d.app.moveFieldMappingRow(1, -1);
  assert.equal(d.app.selectedFieldIndex, 0, 'the open settings stay with their row');
  d.app.saveFieldSettings();
  assert.deepEqual(plain(d.app.wizardForm.fieldMappings.map((r: any) => r.jiraField)), ['customfield_1', 'summary']);
  assert.deepEqual(plain(d.app.wizardForm.fieldMappings[0].condition), rows[1].condition);
  assert.equal(d.app.isWizardDirty(), true, 'the order is part of the rule');

  d.app.moveFieldMappingRow(0, -1);
  d.app.moveFieldMappingRow(1, 1);
  assert.equal(d.app.wizardForm.fieldMappings.length, 2, 'nothing moves past an end');
  d.app.moveFieldMappingRow(0, 1);
  assert.equal(d.app.isWizardDirty(), false);
});

test('markup: each field row has its number, move buttons and the condition badge; the dialog shows why it stays open', () => {
  assert.match(html, /:aria-label="'Move field mapping row ' \+ \(idx \+ 1\) \+ ' up'"/);
  assert.match(html, /:aria-label="'Move field mapping row ' \+ \(idx \+ 1\) \+ ' down'"/);
  assert.match(html, /:disabled="idx === wizardForm\.fieldMappings\.length - 1"/);
  assert.match(html, /:aria-label="'Conditional: ' \+ fieldConditionText\(row\)"/);
  assert.match(html, /<p x-show="fieldConditionError" x-cloak role="alert"[^>]*x-text="fieldConditionError">/);
});
