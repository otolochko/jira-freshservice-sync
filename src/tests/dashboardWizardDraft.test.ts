import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The rule editor's read-only checks (JFSHD-120): the preview of the unsaved draft (POST /api/integrations/preview-draft
// with exactly the save body), the Test JQL button of the Jira JQL filter (POST /api/jira/jql/test), the create screen
// (GET /api/jira/createmeta) and the non-blocking pre-save warnings of src/web/wizardWarnings.ts. The request bodies of
// the two POSTs are also pinned in dashboardWriteSafety.

type Answer = { ok?: boolean; status?: number; data: unknown };

/** Metadata the editor loads when it opens; `answers` overrides a URL prefix. */
function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } }] };
  }
  if (url.startsWith('/api/jira/project/')) {
    return { fields: [{ id: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
      { id: 'customfield_1', name: 'Team', custom: true, schema: { type: 'option-with-child', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect' } }],
    issueTypes: [{ id: '10', name: 'Task', subtask: false }, { id: '11', name: 'Bug', subtask: false }] };
  }
  if (url.startsWith('/api/jira/createmeta')) {
    return { issueTypeId: '10', fields: [{ fieldId: 'customfield_9', name: 'Customer', required: true, hasDefaultValue: false, schema: { type: 'string' } }] };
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
  });
  const app = loadSyncApp(context);
  const requests: Array<{ method: string; url: string; body?: any }> = [];
  const answers: Record<string, Answer> = {};
  const held: Record<string, Array<() => void>> = {};
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    const prefix = Object.keys(held).find(p => url.startsWith(p));
    if (prefix) await new Promise<void>(resolve => held[prefix].push(resolve));
    const answer = Object.entries(answers).find(([p]) => url.startsWith(p))?.[1];
    const data = answer ? answer.data : metadata(url);
    return { ok: answer?.ok ?? true, status: answer?.status ?? 200, json: async () => data };
  };
  const notified: Array<[string, string]> = [];
  app.notify = (text: string, type = 'success') => { notified.push([text, type]); };
  const asked: unknown[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  app.$refs = {};
  return { app, context, requests, answers, held, notified, asked };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const posts = (requests: Array<{ method: string; url: string; body?: any }>) => requests.filter(r => r.method === 'POST');

/** A rule as GET /api/integrations returns it. */
const savedRule = () => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4, isCreationDefault: false }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
});

const previewResult = (integrationId: string | null) => ({ integrationId, direction: 'JIRA_TO_FRESH', source: { system: 'jira', id: 'SD-5', title: 'T' },
  action: 'UPDATE', reasons: [], fields: [], errors: [], notPreviewed: [] });

// --- Draft preview -------------------------------------------------------------------

test('Preview draft posts exactly the save body to preview-draft and leaves the editor clean', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  await flush();
  const before = JSON.stringify(d.app.wizardForm);
  d.answers['/api/integrations/preview-draft'] = { data: previewResult('r1') };

  d.app.openDraftPreview();
  assert.equal(d.app.previewModalOpen, true);
  assert.equal(d.app.previewIntegration, null);
  assert.deepEqual(plain(d.app.previewDraft), plain(d.app.wizardPayload()));
  assert.equal(d.app.previewSource, 'jira');
  d.app.previewInput = ' SD-5 ';
  await d.app.runPreview();

  const [request] = posts(d.requests);
  assert.equal(request.url, '/api/integrations/preview-draft');
  assert.deepEqual(request.body, { rule: plain(d.app.wizardPayload()), jiraKey: 'SD-5' });
  assert.equal(request.body.rule.id, 'r1', 'a saved rule keeps its id, so its own links apply');
  assert.deepEqual(plain(d.app.previewResult), previewResult('r1'));
  assert.equal(JSON.stringify(d.app.wizardForm), before, 'the form is not changed');
  assert.equal(d.app.isWizardDirty(), false);
  assert.equal(d.app.wizardOpen, true);
  assert.deepEqual(d.asked, []);

  // Closing the preview leaves the editor open.
  d.app.previewModalOpen = false;
  assert.equal(d.app.wizardOpen, true);

  // A Freshworks ticket of an edited, unsaved form: the edit is in the draft, and the form is still dirty only by the edit.
  d.app.wizardForm.name = 'Renamed';
  d.app.openDraftPreview();
  assert.equal(d.app.previewResult, null);
  d.app.previewSource = 'fresh';
  d.app.previewInput = '105';
  await d.app.runPreview();
  const second = posts(d.requests)[1];
  assert.deepEqual(second.body, { rule: plain(d.app.wizardPayload()), freshTicketId: '105' });
  assert.equal(second.body.rule.name, 'Renamed');
});

test('a new rule is previewed without an id; a Freshworks-only draft starts on the ticket source', async () => {
  const d = dashboard();
  d.app.openWizardNew();
  await flush();
  Object.assign(d.app.wizardForm, { jiraProjectKey: 'SD', jiraConnectionId: 'j1', freshConnectionId: 'f1', direction: 'FRESH_TO_JIRA' });
  d.app.openDraftPreview();
  assert.equal(d.app.previewSource, 'fresh');
  assert.equal('id' in d.app.previewDraft, false);
  d.app.previewInput = '7';
  await d.app.runPreview();
  const [request] = posts(d.requests);
  assert.equal(request.url, '/api/integrations/preview-draft');
  assert.equal('id' in request.body.rule, false);
  assert.equal(request.body.freshTicketId, '7');
});

test('Preview draft needs a project key, an issue type and both connections, and then opens nothing and sends nothing', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ jiraProjectKey: ' ' }, 'Please specify Jira Project Key'],
    [{ jiraIssueType: '' }, 'Please specify Jira Issue Type'],
    [{ jiraConnectionId: '' }, 'Select a Jira connection and a Freshworks connection to preview the rule.'],
    [{ freshConnectionId: '', enabled: false }, 'Select a Jira connection and a Freshworks connection to preview the rule.'],
  ];
  for (const [change, message] of cases) {
    const d = dashboard();
    d.app.openWizardEdit(savedRule());
    Object.assign(d.app.wizardForm, change);
    d.app.wizardTab = 'fields';
    d.app.openDraftPreview();
    assert.deepEqual(d.notified, [[message, 'error']]);
    assert.equal(d.app.wizardTab, 'general');
    assert.equal(d.app.previewModalOpen, false);
    assert.deepEqual(posts(d.requests), []);
  }
});

test('a rejected draft shows the field details like a rejected save and opens the stage they name', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  d.answers['/api/integrations/preview-draft'] = { ok: false, status: 400, data: {
    error: 'Invalid request body', details: { fields: { 'rule.statusMappings.0.freshStatus': ['Expected a positive integer'] } } } };
  d.app.openDraftPreview();
  d.app.previewInput = 'SD-5';
  await d.app.runPreview();
  assert.deepEqual(d.notified, [['Invalid request body (statusMappings.0.freshStatus: Expected a positive integer)', 'error']]);
  assert.equal(d.app.wizardTab, 'statuses');
  assert.equal(d.app.previewResult, null);
  assert.equal(d.app.previewLoading, false);

  // The same formatting still serves the save.
  d.answers['/api/integrations'] = { ok: false, status: 400, data: { error: 'Invalid request body', details: { fields: { priorityMappings: ['Required'] } } } };
  await d.app.saveWizardIntegration();
  assert.deepEqual(d.notified[1], ['Invalid request body (priorityMappings: Required)', 'error']);
  assert.equal(d.app.wizardTab, 'priorities');

  // Other errors are shown as the server words them.
  d.answers['/api/integrations/preview-draft'] = { ok: false, status: 404, data: { error: 'Jira issue SD-5 not found' } };
  await d.app.runPreview();
  assert.deepEqual(d.notified[2], ['Jira issue SD-5 not found', 'error']);
});

test('a saved rule is previewed as before, and a late answer of an earlier preview is dropped', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  d.app.openDraftPreview();
  d.app.previewModalOpen = false;

  // The Integrations list (and openPreviewForRecord) previews the saved rule, not the draft.
  d.app.integrations = [savedRule()];
  d.answers['/api/integrations/r1/preview'] = { data: previewResult('r1') };
  d.app.openPreviewForRecord('r1', 'SD-5');
  await flush();
  assert.equal(d.app.previewDraft, null);
  assert.deepEqual(posts(d.requests).map(r => [r.url, r.body]), [['/api/integrations/r1/preview', { jiraKey: 'SD-5' }]]);
  assert.deepEqual(plain(d.app.previewResult), previewResult('r1'));

  // A draft preview still running when the dialog is opened for another rule: its answer is not shown.
  d.held['/api/integrations/preview-draft'] = [];
  d.answers['/api/integrations/preview-draft'] = { ok: false, status: 500, data: { error: 'late' } };
  d.app.openDraftPreview();
  d.app.previewInput = 'SD-6';
  const late = d.app.runPreview();
  await flush();
  assert.equal(d.app.previewLoading, true);
  d.app.openPreview(savedRule());
  assert.equal(d.app.previewLoading, false);
  d.held['/api/integrations/preview-draft'].shift()!();
  await late;
  assert.deepEqual(d.notified, [], 'the late error is not shown');
  assert.equal(d.app.previewResult, null);
  assert.equal(d.app.previewLoading, false);

  // Nor once the dialog was closed: a late draft error neither moves the editor's stage nor shows a toast.
  d.answers['/api/integrations/preview-draft'] = { ok: false, status: 409, data: { error: 'Jira connection "J" (j1) cannot be read: start the service with its key' } };
  d.app.openDraftPreview();
  d.app.previewInput = 'SD-7';
  const closed = d.app.runPreview();
  await flush();
  d.app.previewModalOpen = false;
  d.app.wizardTab = 'fields';
  d.held['/api/integrations/preview-draft'].shift()!();
  await closed;
  assert.deepEqual(d.notified, []);
  assert.equal(d.app.wizardTab, 'fields');
});

// --- Test JQL --------------------------------------------------------------------

test('Test JQL sends the JQL with the connection, project and issue type and shows the answer', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  await flush();
  d.app.wizardForm.filterJiraJql = '  labels = support ORDER BY created  ';
  const result = { valid: true, jql: 'project = "SD" AND issuetype = "Task" AND (labels = support)', count: 12, sampleKeys: ['SD-1', 'SD-2'], error: null };
  d.answers['/api/jira/jql/test'] = { data: result };
  await d.app.testWizardJql();
  assert.deepEqual(posts(d.requests).map(r => [r.url, r.body]), [['/api/jira/jql/test',
    { connectionId: 'j1', jql: 'labels = support ORDER BY created', projectKey: 'SD', issueType: 'Task' }]]);
  assert.deepEqual(plain(d.app.wizardJqlTest), { key: plain(d.app.jqlTest.key), result, error: '' });
  assert.equal(d.app.jqlTestLoading, false);
  assert.equal(d.app.wizardJqlMatchText, '12 matching issues (approximate)');
  d.app.jqlTest.result.count = 1;
  assert.equal(d.app.wizardJqlMatchText, '1 matching issue (approximate)');
  d.app.jqlTest.result.count = 12;
  assert.equal(d.app.isWizardDirty(), true, 'the JQL itself is a change of the rule');

  // A change of the JQL, connection, project or issue type hides it; changing back shows it again.
  for (const [key, value] of [['filterJiraJql', 'labels = other'], ['jiraProjectKey', 'OPS'], ['jiraIssueType', 'Bug'], ['jiraConnectionId', 'j2']]) {
    const was = d.app.wizardForm[key];
    d.app.wizardForm[key] = value;
    assert.equal(d.app.wizardJqlTest, null, key);
    d.app.wizardForm[key] = was;
    assert.notEqual(d.app.wizardJqlTest, null, key);
  }

  // Opening another rule clears it.
  d.app.openWizardEdit({ ...savedRule(), filterJiraJql: 'labels = support ORDER BY created' });
  assert.equal(d.app.jqlTest, null);
  assert.equal(d.app.wizardJqlTest, null);
});

test('invalid JQL and a failed test are shown as errors; nothing is sent without a connection or JQL', async () => {
  const d = dashboard();
  d.app.openWizardEdit({ ...savedRule(), filterJiraJql: 'labels = ' });
  d.answers['/api/jira/jql/test'] = { data: { valid: false, jql: 'project = "SD" AND issuetype = "Task" AND (labels =)', count: null, sampleKeys: [], error: 'Error in the JQL Query' } };
  await d.app.testWizardJql();
  assert.equal(d.app.wizardJqlTest.result.valid, false);
  assert.equal(d.app.wizardJqlTest.result.error, 'Error in the JQL Query');

  d.answers['/api/jira/jql/test'] = { ok: false, status: 500, data: { error: 'Request failed with status code 401' } };
  await d.app.testWizardJql();
  assert.deepEqual(plain(d.app.wizardJqlTest), { key: plain(d.app.jqlTest.key), result: null, error: 'Request failed with status code 401' });
  assert.deepEqual(d.notified, [], 'shown under the input, not as a toast');

  const sent = posts(d.requests).length;
  assert.equal(d.app.wizardJqlTestBlocked, false);
  d.app.wizardForm.filterJiraJql = '   ';
  assert.equal(d.app.wizardJqlTestBlocked, true, 'the button is disabled without JQL');
  await d.app.testWizardJql();
  d.app.wizardForm.filterJiraJql = 'labels = x';
  d.app.wizardForm.jiraConnectionId = '';
  assert.equal(d.app.wizardJqlTestBlocked, true, 'the button is disabled without a connection');
  await d.app.testWizardJql();
  assert.equal(posts(d.requests).length, sent);
  d.app.wizardForm.jiraConnectionId = 'j1';
  d.app.jqlTestLoading = true;
  assert.equal(d.app.wizardJqlTestBlocked, true, 'the button is disabled while a test runs');
});

test('a late Test JQL answer is dropped when a newer test or another rule took its place', async () => {
  const d = dashboard();
  d.app.openWizardEdit({ ...savedRule(), filterJiraJql: 'labels = a' });
  d.held['/api/jira/jql/test'] = [];
  d.answers['/api/jira/jql/test'] = { data: { valid: true, jql: 'x', count: 1, sampleKeys: [], error: null } };
  const first = d.app.testWizardJql();
  await flush();
  const second = d.app.testWizardJql();
  await flush();
  d.held['/api/jira/jql/test'][1]();
  await second;
  assert.equal(d.app.wizardJqlTest.result.count, 1);
  assert.equal(d.app.jqlTestLoading, false);
  d.answers['/api/jira/jql/test'] = { data: { valid: true, jql: 'x', count: 99, sampleKeys: [], error: null } };
  d.held['/api/jira/jql/test'][0]();
  await first;
  assert.equal(d.app.wizardJqlTest.result.count, 1, 'the older answer does not replace the newer one');

  const third = d.app.testWizardJql();
  await flush();
  assert.equal(d.app.jqlTestLoading, true);
  d.app.openWizardEdit({ ...savedRule(), filterJiraJql: 'labels = a' });
  assert.equal(d.app.jqlTestLoading, false);
  d.held['/api/jira/jql/test'][2]();
  await third;
  assert.equal(d.app.jqlTest, null, 'an answer for the rule opened before is not shown');
});

test('an empty JQL filter is no change and is saved as before', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  d.app.wizardForm.filterJiraJql = 'labels = support';
  d.app.wizardForm.filterJiraJql = '';
  assert.equal(d.app.isWizardDirty(), false);
  d.app.wizardForm.filterJiraJql = 'labels = support';
  await d.app.requestCloseWizard();
  assert.deepEqual(plain((d.asked[0] as { details: string[] }).details), ['Changed: Trigger filters']);
});

// --- Create screen and warnings in the editor -------------------------------------------------------

test('the editor loads the create screen once per connection, project and issue type, and keeps the Jira field schema', async () => {
  const d = dashboard();
  d.app.openWizardEdit({ ...savedRule(), fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_team', direction: 'BIDIRECTIONAL' }] });
  await flush();
  const createMeta = () => d.requests.filter(r => r.url.startsWith('/api/jira/createmeta')).map(r => r.url);
  assert.deepEqual(createMeta(), ['/api/jira/createmeta?connectionId=j1&projectKey=SD&issueType=Task']);
  assert.deepEqual(plain(d.app.jiraFields[1].schema), { type: 'option-with-child', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect' });
  assert.deepEqual(plain(d.app.wizardWarnings.map((w: { stage: string }) => w.stage)), ['fields', 'fields']);
  assert.match(d.app.wizardWarnings[0].message, /"Team" \(customfield_1\) is a Jira cascading select field/);
  assert.match(d.app.wizardWarnings[1].message, /Jira requires "Customer" \(customfield_9\) to create a Task/);

  // The Fields tab reloads the project details, not the same create screen again.
  await d.app.loadSchemaMetadata('SD');
  await flush();
  assert.equal(createMeta().length, 1);

  // Another issue type: the old screen no longer counts, the new one is loaded.
  d.answers['/api/jira/createmeta'] = { data: { issueTypeId: '11', fields: [] } };
  d.app.selectJiraIssueType({ id: '11', name: 'Bug', subtask: false });
  assert.equal(d.app.wizardWarnings.length, 1, 'only the field type warning while the Bug screen loads');
  await flush();
  assert.deepEqual(createMeta().at(-1), '/api/jira/createmeta?connectionId=j1&projectKey=SD&issueType=Bug');
  assert.equal(d.app.wizardWarnings.length, 1);

  // A late answer for the old issue type is dropped.
  d.held['/api/jira/createmeta'] = [];
  d.app.selectJiraIssueType({ id: '10', name: 'Task', subtask: false });
  d.app.selectJiraIssueType({ id: '11', name: 'Bug', subtask: false });
  await flush();
  d.answers['/api/jira/createmeta'] = { data: { issueTypeId: '11', fields: [{ fieldId: 'customfield_7', name: 'Area', required: true, hasDefaultValue: false }] } };
  d.held['/api/jira/createmeta'][1]();
  await flush();
  d.answers['/api/jira/createmeta'] = { data: { issueTypeId: '10', fields: [{ fieldId: 'customfield_8', name: 'Late', required: true, hasDefaultValue: false }] } };
  d.held['/api/jira/createmeta'][0]();
  await flush();
  assert.deepEqual(plain(d.app.jiraCreateMeta.map((f: { fieldId: string }) => f.fieldId)), ['customfield_7']);

  // A new Jira connection drops the screen.
  d.app.wizardForm.jiraConnectionId = 'j2';
  d.app.onWizardJiraConnectionChange();
  assert.equal(d.app.jiraCreateMeta, null);
  assert.equal(d.app.wizardRequests.createMeta.key, '');
  assert.equal(d.app.wizardRequests.createMeta.outcome, '');
});

test('choosing another project loads the create screen only for an issue type that project has', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  await flush();
  d.app.wizardForm.jiraIssueType = 'Story'; // not an issue type of the next project (Task, Bug)
  const before = d.requests.length;
  await d.app.selectJiraProject({ id: '2', key: 'OPS', name: 'Operations' });
  await flush();
  assert.equal(d.app.wizardForm.jiraIssueType, 'Task');
  assert.deepEqual(d.requests.slice(before).filter(r => r.url.startsWith('/api/jira/createmeta')).map(r => r.url),
    ['/api/jira/createmeta?connectionId=j1&projectKey=OPS&issueType=Task']);
});

test('a create screen that cannot be loaded lists its check as not run and is asked for again', async () => {
  const d = dashboard();
  d.answers['/api/jira/createmeta'] = { ok: false, status: 400, data: { error: 'Issue type "Task" is not available in project SD' } };
  d.app.openWizardEdit(savedRule());
  await flush();
  assert.equal(d.app.jiraCreateMeta, null);
  assert.equal(d.app.wizardRequests.createMeta.outcome, 'failed');
  assert.deepEqual(plain(d.app.wizardSkippedChecks.filter((s: { request: string }) => s.request === 'createMeta')),
    [{ titles: 'Required Jira fields', text: 'Not checked', reason: 'Issue type "Task" is not available in project SD', request: 'createMeta', retrying: false }]);
  assert.match(d.app.wizardSummaryText, /not run/);
  assert.deepEqual(plain(d.app.wizardWarnings.filter((w: { stage: string }) => w.stage === 'fields')), []);
  assert.deepEqual(d.notified, []);
  await d.app.loadSchemaMetadata('SD');
  await flush();
  assert.equal(d.requests.filter(r => r.url.startsWith('/api/jira/createmeta')).length, 2);
});

test('the initial dashboard has no warnings and no JQL result; warnings never block or confirm the save', async () => {
  const d = dashboard();
  assert.deepEqual(plain(d.app.wizardWarnings), []);
  assert.equal(d.app.wizardJqlTest, null);

  d.app.openWizardEdit({ ...savedRule(), statusMappings: [] });
  assert.ok(d.app.wizardWarnings.some((w: { message: string }) => w.message.startsWith('No status row is the default')));
  // Each stage lists only its own warnings, in the order of wizardWarnings.
  for (const stage of ['general', 'features', 'filters', 'statuses', 'priorities', 'fields']) {
    assert.deepEqual(plain(d.app.stageWarnings(stage)), plain(d.app.wizardWarnings.filter((w: { stage: string }) => w.stage === stage)), stage);
  }
  assert.ok(d.app.stageWarnings('statuses').length > 0);
  d.app.wizardForm.name = 'Renamed';
  await d.app.saveWizardIntegration();
  assert.deepEqual(d.asked, []);
  assert.deepEqual(posts(d.requests).map(r => r.url), ['/api/integrations']);
  assert.equal(d.app.wizardOpen, false);
});

// --- The warning rules (src/web/wizardWarnings.ts) -------------------------------------------------

const { collectWizardWarnings } = loadWebModule('src/web/wizardWarnings.ts');
/** A warning's stage and text; what the summary shows of it is covered in dashboardWarningSummary. */
const brief = (warnings: Array<{ stage: string; message: string }>) => plain(warnings.map(({ stage, message }) => ({ stage, message })));
const warn = (rule: Record<string, unknown>, jiraFields: unknown[] = [], createMeta: unknown[] | null = null): Array<{ stage: string; message: string }> =>
  brief(collectWizardWarnings({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }], ...rule }, jiraFields, createMeta));

test('field types: only cascading selects, and user pickers of a rule without user mappings, are warned about when Freshworks writes them', () => {
  const fields = [
    { id: 'customfield_1', name: 'Team', schema: { type: 'option' } },
    { id: 'customfield_2', name: 'Area', schema: { type: 'option-with-child' } },
    { id: 'customfield_3', name: 'Tags', schema: { type: 'array', items: 'option' } },
    { id: 'customfield_4', name: 'Owner', schema: { type: 'user' } },
    { id: 'customfield_5', name: 'Watchers', schema: { type: 'array', items: 'user' } },
    { id: 'customfield_6', name: 'Notes', schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
    { id: 'customfield_7', name: 'Code', schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
    { id: 'customfield_8', name: 'Count', schema: { type: 'number' } },
    { id: 'labels', name: 'Labels', schema: { type: 'array', items: 'string' } },
    { id: 'customfield_9', name: 'No schema' },
    { id: 'assignee', name: 'Assignee', schema: { type: 'user' } },
    { id: 'priority', name: 'Priority', schema: { type: 'priority' } },
    { id: 'customfield_10', name: 'Due', schema: { type: 'date' } },
    { id: 'customfield_11', name: 'Start', schema: { type: 'datetime' } },
  ];
  const mappings = fields.map((f, i) => ({ jiraField: (i % 2 ? 'fields.' : '') + f.id, freshField: 'cf_' + i, direction: 'BIDIRECTIONAL' }));
  const kinds = (userSync?: Record<string, unknown>) => warn({ direction: 'BIDIRECTIONAL', fieldMappings: mappings, ...(userSync ? { userSync } : {}) }, fields)
    .filter(w => w.stage === 'fields').map(w => w.message.match(/^"([^"]+)" \((\w+)\) is a Jira ([a-z ]+) field/)!.slice(1));
  // Single and multi selects and paragraphs are shaped by the engine (jiraFieldShaping.ts): no warning.
  assert.deepEqual(kinds(), [['Area', 'customfield_2', 'cascading select'], ['Owner', 'customfield_4', 'user picker'], ['Watchers', 'customfield_5', 'user picker']]);
  assert.deepEqual(kinds({ userMappings: [] }), kinds());
  // With user mappings the engine resolves agent ids and e-mails: only the cascading select is left.
  assert.deepEqual(kinds({ userMappings: [{ jiraAccountId: 'a1', freshUserId: 7 }] }), [['Area', 'customfield_2', 'cascading select']]);
  // The fallback account and e-mail matching are never used for a user field.
  assert.equal(kinds({ userMappings: [], fallbackJiraAccountId: 'a1', autoMapByEmail: true }).length, 3);

  const [cascading] = warn({ fieldMappings: [{ jiraField: 'customfield_2', freshField: 'cf_area', direction: 'FRESH_TO_JIRA' }] }, fields);
  assert.equal(cascading.message, '"Area" (customfield_2) is a Jira cascading select field. Freshworks → Jira writes only the parent option from cf_area; the child option is never set.');
  const [user] = warn({ fieldMappings: [{ jiraField: 'customfield_4', freshField: 'cf_owner', direction: 'FRESH_TO_JIRA' }] }, fields);
  assert.equal(user.message, '"Owner" (customfield_4) is a Jira user picker field. Freshworks → Jira resolves the value of cf_owner only through the rule\'s user mappings '
    + '(Freshworks agent id or e-mail) or as a Jira account id, and this rule has no user mappings, so any other value is not written (the field is skipped with a log entry).');

  // Not written from Freshworks: a Jira -> Freshworks mapping, a Jira -> Freshworks rule, or a mapping with both switches off.
  const area = { jiraField: 'customfield_2', freshField: 'cf_area' };
  assert.deepEqual(warn({ fieldMappings: [{ ...area, direction: 'JIRA_TO_FRESH' }] }, fields), []);
  assert.deepEqual(warn({ direction: 'JIRA_TO_FRESH', fieldMappings: [{ ...area, direction: 'BIDIRECTIONAL' }] }, fields), []);
  assert.deepEqual(warn({ fieldMappings: [{ ...area, direction: 'BIDIRECTIONAL', syncOnCreate: false, syncOnUpdate: false }] }, fields), []);
  assert.equal(warn({ fieldMappings: [{ ...area, direction: 'BIDIRECTIONAL', syncOnCreate: false }] }, fields).length, 1);
  // The schema of the create screen serves when the catalogue has none.
  assert.equal(warn({ fieldMappings: [{ ...area, direction: 'BIDIRECTIONAL' }] }, [], [{ fieldId: 'customfield_2', name: 'Area', required: false, hasDefaultValue: false, schema: { type: 'option-with-child' } }]).length, 1);
  assert.deepEqual(warn({ fieldMappings: [{ ...area, direction: 'BIDIRECTIONAL' }] }, [], [{ fieldId: 'customfield_2', name: 'Area', required: false, hasDefaultValue: false, schema: { type: 'option' } }]), []);
});

test('required create fields: warned only when a Freshworks -> Jira create leaves them empty', () => {
  const screen = [
    { fieldId: 'project', name: 'Project', required: true, hasDefaultValue: false },
    { fieldId: 'issuetype', name: 'Issue Type', required: true, hasDefaultValue: false },
    { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false },
    { fieldId: 'description', name: 'Description', required: true, hasDefaultValue: false },
    { fieldId: 'priority', name: 'Priority', required: true, hasDefaultValue: false },
    { fieldId: 'reporter', name: 'Reporter', required: true, hasDefaultValue: false },
    { fieldId: 'status', name: 'Status', required: true, hasDefaultValue: false },
    { fieldId: 'customfield_10', name: 'Ticket id', required: true, hasDefaultValue: false },
    { fieldId: 'customfield_11', name: 'Team', required: true, hasDefaultValue: false },
    { fieldId: 'customfield_12', name: 'Severity', required: true, hasDefaultValue: true },
    { fieldId: 'customfield_13', name: 'Optional', required: false, hasDefaultValue: false },
    { fieldId: 'customfield_14', name: 'Link field', required: true, hasDefaultValue: false },
    { fieldId: 'assignee', name: 'Assignee', required: true, hasDefaultValue: false },
  ];
  const named = (rule: Record<string, unknown>, createMeta: unknown[] | null = screen) =>
    warn({ jiraIssueType: 'Task', jiraCustomFieldForTicketId: 'customfield_10', issueLinking: { jiraCustomFieldForFreshLink: 'customfield_14' }, ...rule }, [], createMeta)
      .filter(w => w.stage === 'fields').map(w => w.message.match(/\(([\w]+)\)/)![1]);
  // The link field of issueLinking is not written on create; matching by e-mail does not assign Freshworks -> Jira.
  assert.deepEqual(named({ userSync: { autoMapByEmail: true, userMappings: [] } }), ['customfield_11', 'customfield_14', 'assignee']);
  assert.match(warn({ jiraIssueType: 'Task' }, [], [screen[8]])[0].message,
    /^Jira requires "Team" \(customfield_11\) to create a Task, but an issue created from Freshworks leaves it empty, so that create fails\. Map a Freshworks field to it \(Freshworks → Jira\); a default value on create can be set in the field settings\.$/);
  // Filled by a mapping that writes on create, and the assignee by the user mappings or the fallback account.
  assert.deepEqual(named({ fieldMappings: [{ jiraField: 'fields.customfield_11', freshField: 'cf_team', direction: 'FRESH_TO_JIRA' }],
    userSync: { userMappings: [{ jiraAccountId: 'a', freshUserId: 1 }] } }), ['customfield_14']);
  assert.deepEqual(named({ fieldMappings: [{ jiraField: 'customfield_11', freshField: 'cf_team', direction: 'BIDIRECTIONAL' }],
    userSync: { fallbackJiraAccountId: 'acc-1', userMappings: [] } }), ['customfield_14']);
  // Not filled: a Jira -> Freshworks mapping, or one that is off on create.
  assert.deepEqual(named({ fieldMappings: [{ jiraField: 'customfield_11', freshField: 'a', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_14', freshField: 'b', direction: 'FRESH_TO_JIRA', syncOnCreate: false }, { jiraField: 'assignee', freshField: 'responder_id', direction: 'FRESH_TO_JIRA' }] }),
  ['customfield_11', 'customfield_14']);
  // A mapping that owns the assignee keeps the user mappings from assigning: one off on create, or the default pair Jira -> Freshworks.
  const users = { userSync: { userMappings: [{ jiraAccountId: 'a', freshUserId: 1 }] } };
  assert.deepEqual(named({ ...users, fieldMappings: [{ jiraField: 'assignee', freshField: 'responder_id', direction: 'JIRA_TO_FRESH' }] }),
    ['customfield_11', 'customfield_14', 'assignee']);
  assert.deepEqual(named({ ...users, fieldMappings: [{ jiraField: 'assignee', freshField: 'cf_owner', direction: 'FRESH_TO_JIRA', syncOnCreate: false }] }),
    ['customfield_11', 'customfield_14', 'assignee']);
  assert.deepEqual(named({ ...users, fieldMappings: [{ jiraField: 'assignee', freshField: 'cf_owner', direction: 'JIRA_TO_FRESH' }] }),
    ['customfield_11', 'customfield_14'], 'a Jira -> Freshworks mapping into another field owns nothing');
  // A property path of the assignee is the assignee (jiraTargetField, Project Pitfalls §31).
  assert.deepEqual(named({ ...users, fieldMappings: [{ jiraField: 'assignee.accountId', freshField: 'responder_id', direction: 'JIRA_TO_FRESH' }] }),
    ['customfield_11', 'customfield_14', 'assignee']);
  assert.deepEqual(named({ fieldMappings: [{ jiraField: 'fields.assignee.accountId', freshField: 'cf_owner', direction: 'FRESH_TO_JIRA' }] }),
    ['customfield_11', 'customfield_14'], 'a Freshworks -> Jira mapping into the assignee fills it');
  // A required parent (a sub-task issue type) is never sent by the create.
  assert.deepEqual(warn({ direction: 'BIDIRECTIONAL', jiraIssueType: 'Sub-task' }, [], [{ fieldId: 'parent', name: 'Parent', required: true, hasDefaultValue: false }])
    .map(w => [w.stage, w.message]), [['fields', 'Jira requires a parent to create a Sub-task, a sub-task type, but an issue created from Freshworks never has one, '
    + 'so every Freshworks → Jira create fails. Choose an issue type that is not a sub-task.']]);
  // Nothing without the create screen or when the rule never creates in Jira.
  assert.deepEqual(named({}, null), []);
  assert.deepEqual(named({ direction: 'JIRA_TO_FRESH' }), []);
});

test('field rows: a later row into a Freshworks field that an earlier row fills on create or on update is warned about (JFSHD-220)', () => {
  const at = (jiraField: string, freshField: string, over: object = {}) => ({ jiraField, freshField, direction: 'JIRA_TO_FRESH', ...over });
  const of = (fieldMappings: object[], direction = 'BIDIRECTIONAL') =>
    warn({ direction, fieldMappings }).filter(w => w.message.startsWith('Field mapping row')).map(w => `${w.stage}: ${w.message}`);
  const first = at('description', 'description');
  const second = at('customfield_9', 'description');
  const resend = ' The next sync can then write the value of the row still in use to linked tickets again, also over an agent\'s edit.';
  const turnOff = (switches: string) => `If you do not need it, turn off its ${switches} rather than remove a row: without a row, Freshworks can start to write its Jira field.${resend}`;
  const adviceFor = (when: string) => turnOff(when === ' on updates' ? '"Sync on update"' : when ? '"Sync on create"' : '"Sync on create" and "Sync on update"');
  const message = (when: string, field = 'description', rows = 'row 1 (description ⟷ description) already fills', advice = adviceFor(when)) =>
    `fields: Field mapping row 2 (customfield_9 ⟷ ${field}) is not used Jira → Freshworks${when}: ${rows} ${field}, and the first row wins. ${advice}`;

  assert.deepEqual(of([first, second]), [message('')]);
  assert.deepEqual(of([first, { ...second, direction: 'BIDIRECTIONAL' }], 'JIRA_TO_FRESH'), [message('', undefined, undefined, `Remove one of the rows.${resend}`)]);
  assert.deepEqual(of([{ ...first, syncOnUpdate: false }, second]), [message(' when a ticket is created')]);
  assert.deepEqual(of([{ ...first, syncOnCreate: false }, second]), [message(' on updates')]);
  assert.deepEqual(of([first, { ...second, syncOnCreate: false }]), [message('', undefined, undefined, turnOff('"Sync on update"'))]);
  assert.deepEqual(of([first, { ...second, direction: 'BIDIRECTIONAL' }]),
    [message('', undefined, undefined, 'It still runs Freshworks → Jira, so it can stay as it is. Changing its direction makes the next sync send the values of linked pairs again, both ways, also over an agent\'s edit.')]);
  assert.deepEqual(of([first, { ...second, syncOnUpdate: false }]),
    [message('', undefined, undefined, 'If you do not need it, turn off its "Sync on create" rather than remove a row: without a row, Freshworks can start to write its Jira field.')], 'a create-only row re-sends nothing');
  assert.deepEqual(of([at('summary', 'subject'), at('customfield_9', 'title')]),
    [message('', 'title', 'row 1 (summary ⟷ subject) already fills')]);
  assert.deepEqual(of([at('customfield_1', 'cf_x'), at('customfield_9', 'custom_fields.cf_x')]),
    [message('', 'custom_fields.cf_x', 'row 1 (customfield_1 ⟷ cf_x) already fills')]);
  assert.match(of([{ ...first, syncOnUpdate: false }, at('customfield_1', 'description', { syncOnCreate: false }), second])[0],
    /^fields: Field mapping row 3 .*: row 1 \(description ⟷ description\) and row 2 \(customfield_1 ⟷ description\) already fills description/);

  for (const [name, rows] of [
    ['the first row is off', [{ ...first, syncOnCreate: false, syncOnUpdate: false }, second]],
    ['the second row is off', [first, { ...second, syncOnCreate: false, syncOnUpdate: false }]],
    ['each row has its own event', [{ ...first, syncOnUpdate: false }, { ...second, syncOnCreate: false }]],
    ['the first row is Freshworks -> Jira', [{ ...first, direction: 'FRESH_TO_JIRA' }, second]],
    ['both rows are Freshworks -> Jira', [{ ...first, direction: 'FRESH_TO_JIRA' }, { ...second, direction: 'FRESH_TO_JIRA' }]],
    ['blank rows', [at('', 'description'), second, at('customfield_1', ''), at('', '')]],
    ['different fields', [first, at('customfield_9', 'cf_note')]],
    ['a custom field named like a standard one', [at('priority', 'status'), at('customfield_9', 'custom_fields.status')]]
  ] as Array<[string, object[]]>) assert.deepEqual(of(rows), [], name);
  assert.deepEqual(of([{ ...first, direction: 'BIDIRECTIONAL' }, { ...second, direction: 'BIDIRECTIONAL' }], 'FRESH_TO_JIRA'), [], 'a Freshworks -> Jira rule');
});

test('status and priority rows: only rows shadowed in every direction they take part in are warned about', () => {
  const statuses = (rows: unknown[], direction = 'BIDIRECTIONAL') => warn({ direction, statusMappings: rows }).filter(w => w.stage === 'statuses').map(w => w.message);
  // Several Jira statuses for one Freshworks code (what auto-map emits) is intended.
  assert.deepEqual(statuses([
    { jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Backlog', freshStatus: '2' }, { jiraStatus: 'Open', freshStatus: 2 },
    { jiraStatus: 'In Progress', freshStatus: '3' }, { jiraStatus: 'Done', freshStatus: '4' }, { jiraStatus: 'Closed', freshStatus: '5' },
  ]), []);
  // The same Jira status for another code: still used Freshworks -> Jira for its code.
  assert.deepEqual(statuses([{ jiraStatus: 'Done', freshStatus: '4', isCreationDefault: true }, { jiraStatus: 'done', freshStatus: '5' }]), []);
  // The same pair twice is never used.
  assert.deepEqual(statuses([{ jiraStatus: 'Done', freshStatus: '4', isCreationDefault: true }, { jiraStatus: ' done ', freshStatus: 4 }]), [
    'Status row 2 (done ⟷ 4) is never used: an earlier row already maps Jira status "done" to Freshworks and an earlier row already maps Freshworks status 4 to Jira. The first matching row wins.',
  ]);
  // A one-way row is judged only in its own direction, and only in the directions the rule syncs.
  assert.equal(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Open', freshStatus: '2', direction: 'FRESH_TO_JIRA' }]).length, 1);
  assert.equal(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: '3', direction: 'JIRA_TO_FRESH' }]).length, 1);
  assert.equal(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: '3' }], 'JIRA_TO_FRESH').length, 1);
  assert.equal(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Open', freshStatus: '2' }], 'FRESH_TO_JIRA').length, 1);
  assert.deepEqual(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: '2', direction: 'JIRA_TO_FRESH' }], 'FRESH_TO_JIRA'), []);
  // An earlier row of the other direction shadows nothing.
  assert.deepEqual(statuses([{ jiraStatus: 'To Do', freshStatus: '2', direction: 'FRESH_TO_JIRA' }, { jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }]), []);
  // The creation default is used for every ticket created from Jira, even after a row of the same name.
  assert.deepEqual(statuses([{ jiraStatus: 'Open', freshStatus: '2' }, { jiraStatus: 'Open', freshStatus: '3', isCreationDefault: true, direction: 'JIRA_TO_FRESH' }]), []);
  // Incomplete rows are left to the save.
  assert.deepEqual(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: '', freshStatus: '2' }, { jiraStatus: '', freshStatus: '2' }]), []);
  // ...and never shadow a complete row below them (the save rejects them, so they never match at runtime).
  assert.deepEqual(statuses([{ jiraStatus: '', freshStatus: '2' }, { jiraStatus: 'Open', freshStatus: '2' }], 'FRESH_TO_JIRA'), []);
  assert.deepEqual(statuses([{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Open', freshStatus: '' }, { jiraStatus: 'Open', freshStatus: '3' }], 'JIRA_TO_FRESH'), []);

  const priorities = (rows: unknown[], direction = 'BIDIRECTIONAL') => warn({ direction, priorityMappings: rows }).filter(w => w.stage === 'priorities').map(w => w.message);
  assert.deepEqual(priorities([{ jiraPriority: 'Highest', freshPriority: 4 }, { jiraPriority: 'Blocker', freshPriority: 4 }, { jiraPriority: 'High', freshPriority: 3 }]), []);
  assert.deepEqual(priorities([{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'HIGH', freshPriority: '3' }]), [
    'Priority row 2 (HIGH ⟷ 3) is never used: an earlier row already maps Jira priority "HIGH" to Freshworks and an earlier row already maps Freshworks priority 3 to Jira. The first matching row wins.',
  ]);
  assert.deepEqual(priorities([{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Major', freshPriority: 3 }], 'FRESH_TO_JIRA').length, 1);
});

test('the status of new Freshworks tickets: a note without a default row, and only the first of several is used', () => {
  const notes = (rule: Record<string, unknown>) => warn(rule).filter(w => w.stage === 'statuses').map(w => w.message);
  const none = 'No status row is the default for new Freshworks tickets: a ticket created from Jira gets the status of the first Jira → Freshworks row '
    + 'for the issue\'s Jira status, otherwise one by keyword (progress, doing or review: 3; done, resolved or closed: 4; anything else: 2).';
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }] }), [none]);
  assert.deepEqual(notes({ statusMappings: [] }), [none]);
  assert.deepEqual(notes({ statusMappings: undefined }), [], 'without status rows the save stores the default matrix');
  // A default row that maps only Freshworks -> Jira is not used on create (the row's own hint stays).
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true, direction: 'FRESH_TO_JIRA' }] }), [none]);
  assert.deepEqual(notes({ direction: 'FRESH_TO_JIRA', statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }] }), []);
  assert.deepEqual(notes({ direction: 'JIRA_TO_FRESH', statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }] }), []);
  // A field mapping that owns the Freshworks status sets it on create; the status rows are not used for it.
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }],
    fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'FRESH_TO_JIRA' }] }), []);
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH' }] }), []);
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'status', direction: 'FRESH_TO_JIRA' }] }), [none]);
  assert.deepEqual(notes({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Open', freshStatus: '3', isCreationDefault: true }] }), [
    '2 status rows are marked as the default for new Freshworks tickets; only the first (row 1, To Do ⟷ 2) is used.',
  ]);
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

test('the labels <-> tags filter: warned only when it is on and no mapping between Jira labels and Freshworks tags exists', () => {
  const filter = { mode: 'DENY', patterns: ['jira-escalation'] };
  const features = (rule: Record<string, unknown>) => warn(rule).filter(w => w.stage === 'features');
  assert.deepEqual(features({ labelTagFilter: filter, fieldMappings: [{ jiraField: 'summary', freshField: 'subject' }] }), [{ stage: 'features',
    message: 'The labels ⟷ tags filter has no effect: the rule has no field mapping between Jira labels and Freshworks tags. Add one under Field mappings, or turn the filter off.' }]);
  // Labels to another Freshworks field, or tags from another Jira field, are not a labels <-> tags mapping.
  assert.equal(features({ labelTagFilter: { ...filter, mode: 'ALLOW' }, fieldMappings: [{ jiraField: 'labels', freshField: 'cf_labels' }, { jiraField: 'components', freshField: 'tags' }] }).length, 1);
  for (const jiraField of ['labels', 'fields.labels']) {
    for (const direction of ['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']) {
      assert.deepEqual(features({ labelTagFilter: filter, fieldMappings: [{ jiraField, freshField: 'tags', direction }] }), [], jiraField + ' ' + direction);
    }
  }
  // Off: the form's mode '' or the payload's null.
  assert.deepEqual(features({ labelTagFilter: { mode: '', patterns: ['x'] }, fieldMappings: [] }), []);
  assert.deepEqual(features({ labelTagFilter: null, fieldMappings: [] }), []);
  assert.deepEqual(features({ fieldMappings: [] }), []);
});

test('markup: Preview draft in the editor footer, the JQL input above the trigger filters, warnings per stage, the preview dialog on its own', () => {
  const all = tags();
  const preview = all.filter(t => t.attrs['@click'] === 'openDraftPreview()');
  assert.equal(preview.length, 1);
  assert.equal(preview[0].inDialog, 'wizard-dialog');
  assert.equal(preview[0].attrs[':disabled'], 'isSavingWizard');

  const jql = all.filter(t => t.attrs['x-model'] === 'wizardForm.filterJiraJql');
  assert.equal(jql.length, 1);
  assert.equal(jql[0].inDialog, 'wizard-dialog');
  const filtersStage = html.indexOf('x-show="wizardTab === \'filters\'"');
  const jqlAt = html.indexOf('x-model="wizardForm.filterJiraJql"');
  assert.ok(filtersStage < jqlAt && jqlAt < html.indexOf('x-for="sd in filterSides"'), 'in the Filters stage, above the trigger filter columns');
  const button = all.find(t => t.attrs['@click'] === 'testWizardJql()')!;
  assert.equal(button.attrs[':disabled'], 'wizardJqlTestBlocked');

  for (const stage of ['features', 'statuses', 'priorities', 'fields']) {
    const list = all.find(t => t.attrs['x-show'] === `stageWarnings('${stage}').length`)!;
    assert.equal(list.attrs.role, 'status', stage);
    const stageAt = html.indexOf(`x-show="wizardTab === '${stage}'"`);
    assert.ok(html.indexOf(`stageWarnings('${stage}').length`) - stageAt < 200, `${stage}: at the top of the stage`);
    assert.ok(all.some(t => t.name === 'template' && t.attrs['x-for'] === `(w, i) in stageWarnings('${stage}')`), `${stage}: lists its own warnings`);
  }
  const counter = all.filter(t => t.attrs.popovertarget === 'wizard-warnings');
  assert.equal(counter.length, 1);
  assert.equal(counter[0].name, 'button');
  assert.equal(counter[0].inDialog, 'wizard-dialog');
  assert.ok(all.some(t => t.attrs['x-text'] === 'wizardSummaryText' && t.inDialog === 'wizard-dialog'));

  // The preview is a top-level dialog after the editor's, so it opens above it and Esc closes only it.
  const previewDialog = all.find(t => t.name === 'dialog' && t.attrs.id === 'preview-dialog')!;
  assert.equal(previewDialog.inDialog, null);
  assert.ok(all.indexOf(previewDialog) > all.findIndex(t => t.attrs.id === 'wizard-dialog'));
  assert.equal(previewDialog.attrs['@close'], 'previewModalOpen = false');
  assert.equal(all.find(t => t.attrs.id === 'preview-modal-title')!.attrs['x-text'], "previewDraft ? 'Rule preview: unsaved draft' : 'Rule preview'");
  assert.equal(all.find(t => t.attrs.id === 'preview-source')!.name, 'select');
});

test('markup: the preview offers the source choice only for a two-way rule, saved or draft, and shows the target id or nothing', () => {
  const d = dashboard();
  const all: Array<Record<string, string>> = [];
  const stack: Array<Record<string, string>> = [];
  let source: Record<string, string> | undefined;
  const parser = new Parser({
    onopentag(_name, attrs) {
      all.push(attrs);
      if (attrs.id === 'preview-source') source = [...stack].reverse().find(parent => parent['x-show'] !== undefined);
      stack.push(attrs);
    },
    onclosetag() { stack.pop(); },
  });
  const start = html.indexOf('id="preview-dialog"');
  parser.write(html.slice(html.indexOf('>', start) + 1, html.indexOf('</dialog>', start)));
  parser.end();
  assert.ok(source, 'the source choice has a condition');
  const target = all.find(attrs => /\bpreviewResult\.target\b/.test(attrs['x-text'] || ''))!;
  const run = (expression: string) => {
    d.context.app = d.app;
    return vm.runInContext(`with (app) { (${expression}) }`, d.context);
  };
  assert.equal(Boolean(run(source!['x-show'])), false, 'nothing to preview');
  for (const [direction, shown] of [['BIDIRECTIONAL', true], ['JIRA_TO_FRESH', false], ['FRESH_TO_JIRA', false]] as const) {
    d.app.openPreview({ id: 'r1', name: 'Rule', direction });
    assert.equal(Boolean(run(source!['x-show'])), shown, direction);
  }
  d.app.previewIntegration = null;
  d.app.previewDraft = { direction: 'BIDIRECTIONAL' };
  assert.equal(Boolean(run(source!['x-show'])), true, 'the draft');
  d.app.previewDraft = { direction: 'JIRA_TO_FRESH' };
  assert.equal(Boolean(run(source!['x-show'])), false);

  d.app.previewResult = { action: 'CREATE', target: null };
  assert.equal(run(target['x-text']), '');
  d.app.previewResult = { action: 'UPDATE', target: { id: 'SD-7' } };
  assert.equal(run(target['x-text']), 'SD-7');
});

// --- Freshworks statuses without a Freshworks -> Jira row ------------------------------------------

test('statuses without a Freshworks -> Jira row are warned about, in catalogue order: all of them once a row exists, else only those outside 2-5', () => {
  const catalogue = (...ids: number[]) => ids.map(id => ({ id, name: ({ 5: 'Closed', 6: 'Waiting on Customer', 7: 'Waiting on Third Party' } as Record<number, string>)[id] || 'S' + id }));
  const run = (rule: Record<string, unknown>, statuses: unknown[]) =>
    brief(collectWizardWarnings({ statusMappings: [], ...rule }, [], null, statuses)).filter((w: { message: string }) => w.message.startsWith('Freshworks statuses without a row'));
  const rows = (...r: Array<[number, string | undefined]>) => r.map(([freshStatus, direction]) => ({ jiraStatus: 'J' + freshStatus, freshStatus: String(freshStatus), ...(direction ? { direction } : {}) }));
  const all = catalogue(2, 3, 4, 5, 6, 7);
  // With a Freshworks -> Jira row the engine has no fallback for the other statuses of an update: 2-5 are listed too, and the
  // message says it is an update (a linked ticket moving into them); a creation from a ticket in 2-5 still gets the fallback.
  const found = run({ direction: 'BIDIRECTIONAL', statusMappings: rows([2, undefined], [3, undefined], [4, undefined]) }, all);
  assert.deepEqual(found, [{ stage: 'statuses', message: 'Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: Closed (5), Waiting on Customer (6), Waiting on Third Party (7)'
    + ' (a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or Done)' }]);
  assert.match(run({ direction: 'FRESH_TO_JIRA', statusMappings: rows([2, 'FRESH_TO_JIRA'], [3, 'BIDIRECTIONAL']) }, all)[0].message, /: S4 \(4\), Closed \(5\), Waiting on Customer \(6\)/);
  // Without one (no rows, or only Jira -> Freshworks rows) only the codes outside 2-5 are listed.
  for (const statusMappings of [[], rows([2, 'JIRA_TO_FRESH'], [6, 'JIRA_TO_FRESH'])]) {
    assert.equal(run({ direction: 'FRESH_TO_JIRA', statusMappings }, all)[0].message, 'Freshworks statuses without a row leave the Jira status unchanged: Waiting on Customer (6), Waiting on Third Party (7)');
  }
  // A row still being filled in is no row.
  assert.match(run({ direction: 'BIDIRECTIONAL', statusMappings: [{ jiraStatus: '', freshStatus: '2' }, { jiraStatus: 'Done', freshStatus: '' }] }, all)[0].message, /: Waiting on Customer \(6\), Waiting on Third Party \(7\)$/);
  for (const direction of ['BIDIRECTIONAL', 'FRESH_TO_JIRA', undefined]) {
    assert.match(run({ direction: 'BIDIRECTIONAL', statusMappings: rows([6, direction]) }, all)[0].message,
      /^Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: S2 \(2\), S3 \(3\), S4 \(4\), Closed \(5\), Waiting on Third Party \(7\) \(a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or Done\)$/);
  }
  assert.deepEqual(run({ direction: 'JIRA_TO_FRESH' }, all), []);
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL' }, []), []);
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL' }, catalogue(2, 3, 4, 5)), []);
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL', statusMappings: rows([2, undefined]) }, catalogue(2, 3, 4, 5)).length, 1, 'with a row, 2-5 count');
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL', fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL' }] }, all), []);
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL', fieldMappings: [{ jiraField: 'status', freshField: 'cf_state', direction: 'JIRA_TO_FRESH' }] }, all).length, 1, 'a Jira -> Freshworks mapping does not own it');
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL', fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'JIRA_TO_FRESH' }] }, all), [], 'the status pair owns it in any direction');
  assert.deepEqual(run({ direction: 'BIDIRECTIONAL', fieldMappings: [{ jiraField: 'status.name', freshField: 'cf_state', direction: 'FRESH_TO_JIRA' }] }, all), [], 'a Freshworks -> Jira mapping into the status owns it');
  assert.deepEqual(plain(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: [] }, [], null)).filter((w: { message: string }) => w.message.startsWith('Freshworks statuses')), [], 'the argument is optional');
});

test('the statuses warning names the creation fallback only when a code 2-5 is listed (JFSHD-214)', () => {
  const SUFFIX = ' (a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or Done)';
  const catalogue = (...ids: number[]) => ids.map(id => ({ id, name: 'S' + id }));
  const run = (statusMappings: unknown[], statuses: unknown[], direction = 'BIDIRECTIONAL') =>
    plain(collectWizardWarnings({ direction, statusMappings }, [], null, statuses)).filter((w: { message: string }) => w.message.startsWith('Freshworks statuses without a row'));
  const row = (freshStatus: number, extra: Record<string, unknown> = {}) => ({ jiraStatus: 'J' + freshStatus, freshStatus: String(freshStatus), ...extra });

  // With Freshworks -> Jira rows: a listed 2-5 adds the suffix; only 6+ listed does not.
  assert.equal(run([row(2)], catalogue(2, 3, 6))[0].message, 'Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: S3 (3), S6 (6)' + SUFFIX);
  assert.equal(run([row(2)], catalogue(2, 3))[0].message, 'Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: S3 (3)' + SUFFIX);
  assert.equal(run([row(2), row(3), row(4), row(5)], catalogue(2, 3, 4, 5, 6, 7))[0].message,
    'Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: S6 (6), S7 (7)');
  assert.equal(run([row(2, { direction: 'FRESH_TO_JIRA' })], catalogue(2, 6))[0].message,
    'Freshworks statuses without a row leave the Jira status unchanged when a linked ticket moves into them: S6 (6)');
  // Without Freshworks -> Jira rows the fallback covers 2-5, so they are never listed and the message is the earlier one.
  for (const statusMappings of [[], [row(6, { direction: 'JIRA_TO_FRESH' })]]) {
    assert.equal(run(statusMappings, catalogue(2, 3, 4, 5, 6))[0].message, 'Freshworks statuses without a row leave the Jira status unchanged: S6 (6)');
  }
});

test('Jira statuses without a Jira -> Freshworks row are warned about once the rule has such a row (JFSHD-214)', () => {
  const run = (rule: Record<string, unknown>, jiraStatuses: string[] = ['To Do', 'Blocked', 'In Review', 'Done']) =>
    brief(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: [], ...rule }, [], null, [], [], '', jiraStatuses)).filter((w: { message: string }) => w.message.startsWith('Jira statuses without a row'));
  const row = (jiraStatus: string, extra: Record<string, unknown> = {}) => ({ jiraStatus, freshStatus: '2', ...extra });
  const rows = [row('To Do', { isCreationDefault: true }), row('Done', { freshStatus: '4' })];
  assert.deepEqual(run({ statusMappings: rows }), [{ stage: 'statuses',
    message: 'Jira statuses without a row leave the Freshworks status unchanged when a linked issue moves into them: Blocked, In Review (new tickets still get the creation default or a status by keyword)' }]);
  assert.equal(run({ direction: 'JIRA_TO_FRESH', statusMappings: rows }).length, 1);
  assert.equal(run({ statusMappings: [row('To Do', { direction: 'JIRA_TO_FRESH' })] }).length, 1, 'a Jira -> Freshworks row counts');
  assert.match(run({ statusMappings: [row('To Do', { direction: 'BIDIRECTIONAL' })] })[0].message, /: Blocked, In Review, Done \(/);
  // Names compare case-insensitively and trimmed.
  assert.match(run({ statusMappings: [row('  to do '), row('DONE'), row('blocked')] })[0].message, /: In Review \(/);
  assert.deepEqual(run({ statusMappings: [row('To Do'), row('Blocked'), row('In Review'), row('Done')] }), [], 'all covered');
  // No warning without a usable row, for a Freshworks -> Jira rule, when a mapping owns the status or while the statuses are unknown.
  assert.deepEqual(run({ statusMappings: [] }), []);
  assert.deepEqual(run({ statusMappings: [row('To Do', { direction: 'FRESH_TO_JIRA' })] }), [], 'only a Freshworks -> Jira row');
  assert.deepEqual(run({ statusMappings: [{ jiraStatus: '', freshStatus: '2' }, { jiraStatus: 'Done', freshStatus: '' }] }), [], 'blank rows are ignored');
  assert.deepEqual(run({ direction: 'FRESH_TO_JIRA', statusMappings: rows }), []);
  assert.deepEqual(run({ statusMappings: rows }, []), []);
  assert.deepEqual(run({ statusMappings: rows, fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'FRESH_TO_JIRA' }] }), [], 'the status pair owns it in any direction');
  assert.deepEqual(run({ statusMappings: rows, fieldMappings: [{ jiraField: 'cf_x', freshField: 'status', direction: 'JIRA_TO_FRESH' }] }), [], 'a mapping into the Freshworks status owns it');
  assert.equal(run({ statusMappings: rows, fieldMappings: [{ jiraField: 'status', freshField: 'cf_state', direction: 'JIRA_TO_FRESH' }] }).length, 1, 'a custom field does not');
  assert.deepEqual(plain(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: rows }, [], null)).filter((w: { message: string }) => w.message.startsWith('Jira statuses')), [], 'the argument is optional');
});

test('the editor uses the statuses of the rule issue type, for its own connection and project only (JFSHD-214)', async () => {
  const d = dashboard();
  d.answers['/api/jira/project/'] = { data: { fields: [], issueTypes: [{ id: '10', name: 'Task', subtask: false }, { id: '11', name: 'Bug', subtask: false }],
    statuses: [{ name: 'Task', statuses: [{ id: '1', name: 'To Do' }, { id: '2', name: 'Blocked' }, { id: '3', name: 'Done' }] },
      { name: 'Bug', statuses: [{ id: '1', name: 'To Do' }, { id: '4', name: 'Reopened' }, { id: '3', name: 'Done' }] }] } };
  d.app.openWizardEdit({ ...savedRule(), statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }] });
  await flush();
  const uncovered = () => plain(d.app.wizardWarnings.filter((w: { message: string }) => w.message.startsWith('Jira statuses without a row')).map((w: { message: string }) => w.message.replace(/ \(new tickets.*$/, '').replace(/^.*: /, '')));
  assert.deepEqual(uncovered(), ['Blocked']);
  // Another issue type of the project: its own statuses.
  d.app.wizardForm.jiraIssueType = 'bug';
  assert.deepEqual(uncovered(), ['Reopened']);
  d.app.wizardForm.jiraIssueType = 'Epic';
  assert.deepEqual(uncovered(), [], 'an issue type the project does not list is unknown');
  // Another project or connection: the statuses loaded for this one are not used.
  d.app.wizardForm.jiraIssueType = 'Task';
  d.app.wizardForm.jiraProjectKey = 'OPS';
  assert.deepEqual(uncovered(), []);
  d.app.wizardForm.jiraProjectKey = 'sd';
  assert.deepEqual(uncovered(), ['Blocked'], 'the project key compares like the load does');
  d.app.wizardForm.jiraConnectionId = 'j2';
  assert.deepEqual(uncovered(), []);
  d.app.wizardForm.jiraConnectionId = 'j1';
  assert.deepEqual(uncovered(), ['Blocked']);
  d.app.onWizardJiraConnectionChange();
  assert.deepEqual(plain(d.app.jiraIssueTypeStatuses), {});
  assert.equal(d.app.jiraIssueTypeStatusesKey, '');
  assert.deepEqual(uncovered(), []);

  // A late answer for the project the form moved away from is dropped.
  const e = dashboard();
  e.held['/api/jira/project/'] = [];
  e.answers['/api/jira/project/'] = { data: { fields: [], issueTypes: [], statuses: [{ name: 'Task', statuses: [{ id: '2', name: 'Late' }] }] } };
  e.app.openWizardEdit({ ...savedRule(), statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2 }] });
  await flush();
  e.app.wizardForm.jiraProjectKey = 'OPS';
  e.held['/api/jira/project/'].forEach(release => release());
  await flush();
  assert.deepEqual(plain(e.app.jiraIssueTypeStatuses), {});
  assert.deepEqual(plain(e.app.wizardJiraIssueTypeStatuses), []);
});

// --- Custom field suggestions and the fallback field list per platform ------------------------------

test('the custom field suggestions include fields the server marks custom, and cf_ fields without the flag', async () => {
  const { app, answers } = dashboard();
  answers['/api/fresh/metadata'] = { data: { fields: [
    { name: 'employee_id', label: 'Employee', type: 'text', custom: true },
    { name: 'priority', label: 'Priority', type: 'number', custom: false },
    { name: 'cf_old', label: 'Old', type: 'text' },
  ] } };
  app.connections = [{ id: 'c', config: { platform: 'freshservice' } }];
  app.wizardForm = { freshConnectionId: 'c' };
  await app.loadSchemaMetadata();
  assert.deepEqual(plain(app.freshCustomFieldOptions).map((f: { id: string }) => f.id), ['employee_id', 'cf_old']);
});

test('the fallback Fresh field list leaves out the Freshservice-only fields on a Freshdesk connection', () => {
  const only = ['department_id', 'category', 'sub_category', 'item_category', 'urgency', 'impact'];
  const ids = (platform: string) => {
    const { app } = dashboard();
    app.connections = platform ? [{ id: 'c', config: { platform } }] : [];
    app.wizardForm = { freshConnectionId: platform ? 'c' : '' };
    app.freshFields = [];
    return [app.filterFieldOptions('fresh', ''), app.filteredFreshFields('')].map(list => plain(list).map((f: { id: string }) => f.id));
  };
  // Both pickers that fall back to the built-in list: trigger filter conditions and field mappings.
  for (const picker of [0, 1]) {
    for (const platform of ['freshservice', '']) assert.ok(only.every(id => ids(platform)[picker].includes(id)), platform || 'no connection');
    assert.ok(only.every(id => !ids('freshdesk')[picker].includes(id)));
    assert.ok(ids('freshdesk')[picker].includes('subject'));
  }
});

test('warnings: a group or department written from Jira needs a numeric id in every option row', () => {
  const of = (mapping: object, direction = 'BIDIRECTIONAL') => plain(collectWizardWarnings({ direction, statusMappings: [],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'group_id', direction: 'BIDIRECTIONAL', ...mapping }] },
  [{ id: 'customfield_1', name: 'Team', schema: { type: 'option' } }, { id: 'customfield_2', name: 'Group no.', schema: { type: 'number' } }], null))
    .filter((w: { message: string }) => / takes a numeric Freshworks /.test(w.message)).map((w: { message: string }) => w.message);
  const named = { valueMapping: [{ from: 'A', to: 'Support Team A' }, { from: 'B', to: 'Support Team B (ID: 102)' }, { from: 'C', to: '' }, { from: '', to: '' }] };

  assert.equal(of(named).length, 1);
  assert.match(of(named)[0], /^group_id .* 1 option row has none \(Support Team A\)/);
  assert.match(of({ ...named, freshField: 'department_id' })[0], /^department_id takes a numeric Freshworks department id/);
  assert.match(of({ ...named, freshField: 'company_id' })[0], /^company_id takes a numeric Freshworks company id/);
  assert.match(of({})[0], /from Team has no option rows/);
  assert.deepEqual(of({ valueMapping: [{ from: 'A', to: 'Support Team A (ID: 101)' }, { from: 'B', to: '102' }, { from: 'Support Team C (ID: 103)', to: 'C' }] }), []);
  // As applyValueMapping and normalizeFreshPayload read them: a bare number in `from` is a Jira value, and 0 is no id.
  for (const row of [{ from: '101', to: 'Support Team A' }, { from: 'A', to: '0' }, { from: 'A', to: 'Support Team A (ID: 0)' },
    { from: 'A', to: '9007199254740992' }, { from: 'Support Team A (ID: x)', to: '101' }]) {
    assert.match(of({ valueMapping: [row] })[0] ?? '', /1 option row has none/, JSON.stringify(row));
  }
  assert.deepEqual(of({ valueMapping: [{ from: '101', to: '102' }] }), []);
  // A default or fallback value passes through the rows; the sync fails on a name none of them maps.
  const rows = { valueMapping: [{ from: 'A', to: 'Support Team A (ID: 101)' }] };
  assert.match(of({ ...rows, emptyFallback: 'Unassigned' })[0], /default or fallback value "Unassigned" has none and no option row maps it/);
  assert.equal(of({ ...rows, emptyFallback: 'Unassigned', defaultValueOnCreate: 'Unassigned' }).length, 1, 'the same value once');
  assert.equal(of({ jiraField: 'customfield_2', emptyFallback: 'Unassigned' }).length, 1, 'also for a Jira number without rows');
  for (const emptyFallback of ['a', 'support team a', '101', 'Any (ID: 5)', '', undefined]) assert.deepEqual(of({ ...rows, emptyFallback }), [], String(emptyFallback));
  assert.deepEqual(of({ ...rows, defaultValueOnCreate: 'Unassigned', syncOnCreate: false }), []);
  assert.deepEqual(of({ jiraField: 'customfield_2' }), [], 'a Jira number can hold the id itself');
  assert.deepEqual(of({ ...named, freshField: 'custom_fields.group_id' }), [], 'a custom field takes any value');
  assert.deepEqual(of({ ...named, direction: 'FRESH_TO_JIRA' }), []);
  assert.deepEqual(of(named, 'FRESH_TO_JIRA'), []);
  assert.deepEqual(of({ ...named, syncOnCreate: false, syncOnUpdate: false }), []);

  // An empty cell clears the field (normalizeFreshPayload sends null), so it is not reported as a failure.
  const cleared = plain(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: [],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'group_id', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'C', to: '' }] }] }, [], null))
    .map((w: { message: string }) => w.message).filter((message: string) => message.includes('group_id'));
  assert.deepEqual(cleared, ['1 option row of group_id (C) names no group, so that value clears the group of the ticket.']);
});

test('warnings: status, priority, urgency, impact, source and product values need their numeric code, in both directions', () => {
  const of = (mapping: object, direction = 'BIDIRECTIONAL') => plain(collectWizardWarnings({ direction, statusMappings: [],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'urgency', direction: 'BIDIRECTIONAL', ...mapping }] },
  [{ id: 'customfield_1', name: 'Severity', schema: { type: 'option' } }, { id: 'customfield_2', name: 'Level', schema: { type: 'number' } }], null))
    .filter((w: { stage: string }) => w.stage === 'fields').map((w: { message: string }) => w.message);
  const named = { valueMapping: [{ from: 'P1', to: 'High' }, { from: 'P2', to: 'Medium (ID: 2)' }] };

  for (const [freshField, noun] of [['status', 'status'], ['Priority', 'priority'], ['urgency', 'urgency'], ['Impact', 'impact'], ['source', 'source'], ['product_id', 'product']]) {
    assert.equal(of({ ...named, freshField }).length, 1, freshField);
    assert.match(of({ ...named, freshField })[0], new RegExp(`takes a numeric Freshworks ${noun} id, but 1 option row has none \\(High\\), so those values fail the sync`));
    assert.match(of({ freshField })[0], /has no option rows, so a Jira value that is a name fails the sync/);
    assert.match(of({ valueMapping: [{ from: 'P2', to: 'X (ID: 2)' }], freshField, emptyFallback: 'High' })[0], /default or fallback value "High" has none/);
    assert.deepEqual(of({ valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }, { from: 'P2', to: '2' }], freshField, emptyFallback: 'P1', defaultValueOnCreate: '3' }), []);
    assert.deepEqual(of({ ...named, freshField: 'custom_fields.' + freshField }), []);
  }
  assert.deepEqual(of({ ...named, freshField: 'product' }), [], 'a Freshservice custom field of that name takes its label');

  // An empty cell clears only an `_id` field; normalizeFreshPayload rejects it for a code.
  const empty = { valueMapping: [{ from: 'P3', to: '' }] };
  assert.deepEqual(of(empty), ['1 option row of urgency (P3) names no urgency, so that value fails the sync.']);
  assert.deepEqual(of({ ...empty, freshField: 'product_id' }), ['1 option row of product_id (P3) names no product, so that value clears the product of the ticket.']);
  // Only '' becomes null: spaces fail the write of an `_id` field too.
  assert.deepEqual(of({ freshField: 'product_id', valueMapping: [{ from: 'P3', to: '' }, { from: 'P4', to: ' ' }] }), [
    '1 option row of product_id (P3) names no product, so that value clears the product of the ticket.',
    '1 option row of product_id (P4) names no product, so that value fails the sync.']);

  // Freshworks -> Jira only: nothing fails, but the code never matches a name, so Jira gets the number.
  for (const oneWay of [(mapping: object) => of({ ...mapping, direction: 'FRESH_TO_JIRA' }), (mapping: object) => of(mapping, 'FRESH_TO_JIRA')]) {
    assert.deepEqual(oneWay(named), ['Freshworks returns urgency as a numeric id, but 1 option row has none (High), so those rows never match: Jira gets the number, or nothing when it is a select without such an option. Open the field settings and pick each urgency from the list, as "Name (ID: 12)".']);
    assert.match(oneWay({})[0], /its mapping to Severity has no option row with a Freshworks value: Jira gets the number, or nothing/);
    assert.deepEqual(oneWay({ jiraField: 'customfield_2' }), [], 'a Jira number can hold the code');
    assert.deepEqual(oneWay({ valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }, { from: 'P3', to: '' }], emptyFallback: 'None' }), [], 'a fallback is a Jira value there');
  }
  // A row without a Jira value clears the Jira field, which only a Freshworks -> Jira write does.
  const noJira = { valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }, { from: '', to: 'Medium (ID: 2)' }] };
  const clears = ['1 option row of urgency (Medium (ID: 2)) has no Jira value, so that value clears Severity in Jira.'];
  assert.deepEqual(of(noJira), clears);
  assert.deepEqual(of(noJira, 'FRESH_TO_JIRA'), clears);
  assert.deepEqual(of(noJira, 'JIRA_TO_FRESH'), []);

  // Jira status and priority do other things with an empty value or a number (jiraMappedStatus, jiraMappedPriority).
  for (const jiraField of ['status', 'status.name']) assert.deepEqual(of({ ...noJira, jiraField, freshField: 'status' }), [], 'an empty Jira status makes no transition');
  assert.match(of({ ...noJira, jiraField: 'priority', freshField: 'priority' })[0], /clears priority in Jira/);
  for (const rows of [{}, named]) {
    assert.match(of({ ...rows, jiraField: 'status.name', freshField: 'status' }, 'FRESH_TO_JIRA')[0], /: Jira has no status with that number, so the status change fails\./);
    assert.match(of({ ...rows, jiraField: 'priority', freshField: 'priority' }, 'FRESH_TO_JIRA')[0], /: Jira reads the number as the id of one of its own priorities, which can be a different one\./);
  }
  assert.match(of({ valueMapping: [{ from: 'P1', to: '' }] }, 'FRESH_TO_JIRA')[0] ?? '', /no option row with a Freshworks value/, 'rows that name no Freshworks value are like none');

  // A default or fallback passes through the rows: its code matches a Jira option that is a number.
  const numbers = { valueMapping: [{ from: '1', to: '3' }, { from: '2', to: 'Medium (ID: 2)' }, { from: '3', to: 'Low (ID: 1)' }] };
  assert.deepEqual(of({ ...numbers, emptyFallback: 'High (ID: 3)' }), ['The default or fallback value "High (ID: 3)" of urgency is read as the Jira value of the option row "3", so "Low (ID: 1)" is sent instead. Use the Jira value of the row for that urgency.']);
  for (const emptyFallback of ['1', '3', 'Medium (ID: 2)']) assert.deepEqual(of({ ...numbers, emptyFallback }), [], emptyFallback);
  assert.deepEqual(of({ valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }, { from: '3', to: '1' }], emptyFallback: 'High (ID: 3)' }), [], 'an earlier row with the same value takes it first');
  // '' is sent as it is: rejected for a code, null for an `_id` field. A fallback the engine never reads is not checked.
  const good = { valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }] };
  for (const value of [{ emptyFallback: '' }, { defaultValueOnCreate: '' }]) {
    assert.match(of({ ...good, ...value })[0] ?? '', /^urgency has an empty default or fallback value, which Freshworks rejects/);
    assert.deepEqual(of({ ...good, ...value, freshField: 'product_id' }), []);
    assert.deepEqual(of({ ...good, ...value }, 'FRESH_TO_JIRA'), []);
  }
  assert.deepEqual(of({ ...good, syncOnUpdate: false, defaultValueOnCreate: '3', emptyFallback: 'Low' }), []);
  assert.equal(of({ ...good, syncOnUpdate: false, emptyFallback: 'Low' }).length, 1);

  assert.deepEqual(of({ ...named, direction: 'FRESH_TO_JIRA' }, 'JIRA_TO_FRESH'), [], 'a mapping against the rule direction never runs');
  assert.deepEqual(of({ ...named, direction: 'JIRA_TO_FRESH' }, 'FRESH_TO_JIRA'), []);
});

// --- Dates of a Freshservice field that holds a time, on a connection without a time zone ------------

test('a Jira date mapped to a Freshservice date with a time is warned about only without a time zone of dates (JFSHD-206)', () => {
  const jira = [{ id: 'duedate', name: 'Due date', schema: { type: 'date' } }, { id: 'customfield_2', name: 'When', schema: { type: 'datetime' } }];
  const run = (mapping: object, zoneless: string[] = ['due'], direction = 'BIDIRECTIONAL') => plain(collectWizardWarnings({ direction, statusMappings: [],
    fieldMappings: [{ jiraField: 'duedate', freshField: 'due', direction: 'BIDIRECTIONAL', ...mapping }] }, jira, null, [], zoneless))
    .filter((w: { message: string }) => w.message.includes('time zone of dates'));
  assert.equal(run({}).length, 1);
  assert.match(run({})[0].message, /^due: .*can shift by one.*Set "Time zone of dates" on the connection\.$/);
  assert.equal(run({})[0].stage, 'fields');
  assert.equal(run({ freshField: 'custom_fields.due' }).length, 1);
  assert.deepEqual(run({}, []), []);
  assert.deepEqual(run({ jiraField: 'customfield_2' }), [], 'a Jira date-time gets the instant');
  assert.deepEqual(run({ freshField: 'other' }), []);
  for (const [rule, mapping] of [['FRESH_TO_JIRA', 'JIRA_TO_FRESH'], ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']]) {
    assert.deepEqual(run({ direction: mapping }, ['due'], rule), [], 'a mapping against the rule direction never runs');
    assert.equal(run({ direction: rule }, ['due'], rule).length, 1, rule);
  }
  assert.deepEqual(run({ syncOnCreate: false, syncOnUpdate: false }), []);

  const { app } = dashboard();
  app.connections = [{ id: 'f1', type: 'fresh', name: 'Fresh', usedBy: [], config: { platform: 'freshservice', domain: 'a.freshservice.com' } }];
  app.jiraFields = jira;
  app.freshFields = [{ id: 'due', name: 'Due', type: 'custom_date', timed: true }];
  Object.assign(app.wizardForm, { jiraConnectionId: 'j1', jiraProjectKey: 'SD', freshConnectionId: 'f1' });
  for (const id of ['project', 'fresh']) app.wizardRequests[id] = { ...app.wizardRequests[id], key: app.wizardRequestKey(id), outcome: 'done' };
  app.wizardForm.fieldMappings = [{ jiraField: 'duedate', freshField: 'due', direction: 'BIDIRECTIONAL' }];
  const shown = () => app.wizardWarnings.filter((w: { message: string }) => w.message.includes('time zone of dates')).length;
  assert.equal(shown(), 1);
  app.connections[0].config.dateTimezone = 'Europe/Kyiv';
  assert.equal(shown(), 0);
});

test('a standard ticket field only the other Freshworks product has is warned about in a mapping (JFSHD-201)', () => {
  const run = (platform: string | undefined, freshField: string, extra: Record<string, unknown> = {}, rule: Record<string, unknown> = {}) =>
    brief(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: [],
      fieldMappings: [{ jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL', ...extra }], ...rule }, [], null, [], [], platform))
      .filter((w: { message: string }) => / is not a Fresh(desk|service) ticket field/.test(w.message));
  const writes = 'Freshdesk refuses every create or update that sends it (HTTP 400), so the whole write fails. Map a custom field (custom_fields.<name>) instead, or remove the mapping.';

  // Freshdesk
  assert.deepEqual(run('freshdesk', 'category'), [{ stage: 'fields', message: `category is not a Freshdesk ticket field (only Freshservice has it). ${writes}` }]);
  assert.equal(run('freshdesk', ' Category ')[0].message.startsWith('Category is not a Freshdesk ticket field'), true, 'the name as typed, trimmed');
  assert.equal(run('freshdesk', 'subcategory').length, 1, 'an alias of sub_category');
  for (const field of ['sub_category', 'item_category', 'urgency', 'impact', 'workspace_id', 'department_id', 'departmentid', 'resolution_notes']) {
    assert.equal(run('freshdesk', field).length, 1, field);
  }
  for (const field of ['custom_fields.category', 'cf_category', 'company_id', 'subject', 'tags', 'status', 'group_id']) {
    assert.deepEqual(run('freshdesk', field), [], field);
  }
  assert.deepEqual(run('freshdesk', 'category', { syncOnCreate: false, syncOnUpdate: false }), []);
  assert.equal(run('freshdesk', 'category', { syncOnCreate: false }).length, 1);
  assert.deepEqual(run('freshdesk', 'category', { direction: 'FRESH_TO_JIRA' }),
    [{ stage: 'fields', message: 'category is not a Freshdesk ticket field (only Freshservice has it), so this Freshdesk → Jira mapping never reads a value.' }]);
  assert.equal(run('freshdesk', 'category', {}, { direction: 'FRESH_TO_JIRA' })[0].message.endsWith('never reads a value.'), true);
  assert.deepEqual(run('freshdesk', 'category', { direction: 'JIRA_TO_FRESH' }, { direction: 'FRESH_TO_JIRA' }), [], 'against the rule direction it never runs');
  assert.deepEqual(run('freshdesk', 'category', { direction: 'FRESH_TO_JIRA' }, { direction: 'JIRA_TO_FRESH' }), []);
  assert.equal(run('freshdesk', 'category', { direction: 'JIRA_TO_FRESH' }, { direction: 'JIRA_TO_FRESH' }).length, 1);
  // Without a known product nothing is reported
  assert.deepEqual(run('', 'category'), []);
  assert.deepEqual(run(undefined, 'category'), []);
  assert.deepEqual(run('other', 'company_id'), []);

  // Freshservice
  assert.deepEqual(run('freshservice', 'company_id'), [{ stage: 'fields', message: 'company_id is not a Freshservice ticket field (only Freshdesk has it). '
    + writes.replace('Freshdesk refuses', 'Freshservice refuses') }]);
  assert.equal(run('freshservice', 'product_id').length, 1);
  for (const field of ['category', 'urgency', 'department_id', 'resolution_notes', 'cf_category']) assert.deepEqual(run('freshservice', field), [], field);

  // A numeric-id field the product lacks gets no option-row warning beside it
  const all = (platform: string, freshField: string) => plain(collectWizardWarnings({ direction: 'BIDIRECTIONAL', statusMappings: [],
    fieldMappings: [{ jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL' }] }, [], null, [], [], platform))
    .filter((w: { stage: string }) => w.stage === 'fields').length;
  for (const field of ['urgency', 'impact', 'department_id']) assert.equal(all('freshdesk', field), 1, field);
  assert.equal(all('freshservice', 'product_id'), 1);
  assert.equal(all('freshservice', 'urgency'), 1, 'the option-row warning stays where the product has the field');
});

test('workspace_id is warned about on a Freshservice mapping that writes on update (JFSHD-201)', () => {
  const run = (freshField: string, extra: Record<string, unknown> = {}, direction = 'BIDIRECTIONAL', platform = 'freshservice') =>
    brief(collectWizardWarnings({ direction, statusMappings: [], fieldMappings: [{ jiraField: 'customfield_1', freshField, direction: 'JIRA_TO_FRESH', ...extra }] }, [], null, [], [], platform))
      .filter((w: { message: string }) => w.message.startsWith('workspace_id is set only'));
  assert.deepEqual(run('workspace_id'), [{ stage: 'fields', message: 'workspace_id is set only when a ticket is created: Freshservice refuses an update that changes the workspace '
    + '(HTTP 400; a ticket changes workspace only by a move), so the whole update fails whenever the mapped value differs from the ticket\'s workspace. Turn off "Sync on update" for this mapping.' }]);
  assert.equal(run('workspace_id', { direction: 'BIDIRECTIONAL' }).length, 1);
  assert.equal(run('workspace_id', { syncOnUpdate: true, syncOnCreate: false }).length, 1);
  assert.deepEqual(run('workspace_id', { syncOnUpdate: false }), [], 'a create-only mapping is fine');
  assert.deepEqual(run('workspace_id', { direction: 'FRESH_TO_JIRA' }), []);
  assert.deepEqual(run('workspace_id', {}, 'FRESH_TO_JIRA'), []);
  assert.deepEqual(run('custom_fields.workspace_id'), []);
  assert.deepEqual(run('cf_workspace_id'), []);
  assert.deepEqual(run('workspace_id', {}, 'BIDIRECTIONAL', 'freshdesk'), [], 'Freshdesk has the other warning');
  assert.deepEqual(run('workspace_id', {}, 'BIDIRECTIONAL', ''), []);
});

test('a resolve / close field the product lacks is warned about under the status matrix (JFSHD-201)', () => {
  const run = (platform: string, field: string, direction = 'BIDIRECTIONAL') =>
    brief(collectWizardWarnings({ direction, statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }], freshResolveFields: [{ field, value: 'Done' }] }, [], null, [], [], platform))
      .filter((w: { message: string }) => w.message.startsWith('Fields on resolve'));
  assert.deepEqual(run('freshdesk', 'resolution_notes'), [{ stage: 'statuses', message: 'Fields on resolve / close: resolution_notes is not a Freshdesk ticket field (only Freshservice has it), '
    + 'so Freshdesk refuses the update that resolves or closes the ticket and later updates of it (HTTP 400). Use a custom field such as cf_resolution.' }]);
  assert.equal(run('freshdesk', 'category').length, 1);
  assert.deepEqual(run('freshdesk', 'cf_resolution'), []);
  assert.deepEqual(run('freshdesk', 'custom_fields.resolution_notes'), []);
  assert.deepEqual(run('freshdesk', 'resolution_notes', 'FRESH_TO_JIRA'), [], 'resolve fields are sent only Jira → Freshworks');
  assert.equal(run('freshdesk', 'resolution_notes', 'JIRA_TO_FRESH').length, 1);
  assert.deepEqual(run('freshservice', 'resolution_notes'), []);
  assert.deepEqual(run('', 'resolution_notes'), []);
  assert.equal(run('freshservice', 'company_id')[0].message,
    'Fields on resolve / close: company_id is not a Freshservice ticket field (only Freshdesk has it), so Freshservice refuses the update that resolves or closes the ticket and later updates of it (HTTP 400). Use a custom field.');
});

test('the dashboard passes the platform of the selected Freshworks connection to the field warnings (JFSHD-201)', () => {
  const { app } = dashboard();
  app.connections = [{ id: 'fd', type: 'fresh', name: 'Desk', usedBy: [], config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } },
    { id: 'fs', type: 'fresh', name: 'Service', usedBy: [], config: { platform: 'freshservice', domain: 'a.freshservice.com' } }];
  app.wizardForm.fieldMappings = [{ jiraField: 'customfield_1', freshField: 'category', direction: 'BIDIRECTIONAL' }];
  app.wizardForm.freshResolveFields = [{ field: 'resolution_notes', value: 'Done' }];
  const lacking = () => app.wizardWarnings.filter((w: { message: string }) => /is not a Fresh(desk|service) ticket field/.test(w.message)).map((w: { stage: string }) => w.stage);
  app.wizardForm.freshConnectionId = 'fd';
  assert.deepEqual(plain(lacking()), ['fields', 'statuses']);
  app.wizardForm.freshConnectionId = 'fs';
  assert.deepEqual(plain(lacking()), []);
  app.wizardForm.freshConnectionId = '';
  assert.deepEqual(plain(lacking()), []);
});

// --- Field rows with a condition (JFSHD-95) --------------------------------------------------------

const onLabels = { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'vip' }] };
const onStatus = { freshFilters: [{ field: 'status', operator: 'EQUALS', value: '2' }] };

test('field rows with a condition: only a row behind one without a condition is not used', () => {
  const at = (jiraField: string, over: object = {}) => ({ jiraField, freshField: 'cf_x', direction: 'JIRA_TO_FRESH', ...over });
  const of = (fieldMappings: object[]) => warn({ fieldMappings }).filter(w => w.message.includes('is not used')).map(w => w.message);
  assert.deepEqual(of([at('customfield_1', { condition: onLabels }), at('customfield_2')]), []);
  assert.deepEqual(of([at('customfield_1', { condition: onLabels }), at('customfield_2', { condition: onLabels })]), []);
  const [third, ...others] = of([at('customfield_1', { condition: onLabels }), at('customfield_2'), at('customfield_3')]);
  assert.deepEqual(others, []);
  assert.match(third, /^Field mapping row 3 .* is not used Jira → Freshworks: row 2 \(customfield_2 ⟷ cf_x\) already fills cf_x, and no row behind one without a condition is used\./);
  // The condition of the other direction does not count; on an event the first row is off, the second is used.
  assert.equal(of([at('customfield_1', { condition: onStatus }), at('customfield_2')]).length, 1);
  assert.match(of([at('customfield_1', { syncOnCreate: false }), at('customfield_2', { condition: onLabels }), at('customfield_3')])[0], /^Field mapping row 2 .* on updates: row 1 /);
});

test('required create fields: a field that only conditional rows fill on create is reported with those rows', () => {
  const screen = [{ fieldId: 'customfield_11', name: 'Team', required: true, hasDefaultValue: false }];
  const at = (over: object = {}) => ({ jiraField: 'customfield_11', freshField: 'cf_team', direction: 'FRESH_TO_JIRA', ...over });
  const of = (fieldMappings: object[]) => warn({ jiraIssueType: 'Task', fieldMappings }, [], screen).filter(w => w.message.startsWith('Jira requires')).map(w => w.message);
  assert.deepEqual(of([at({ condition: onStatus })]), ['Jira requires "Team" (customfield_11) to create a Task, but it stays empty for a ticket that does not meet the condition of row 1, '
    + 'so that create fails. Add a row without a condition after it for this field, or remove the condition.']);
  assert.match(of([at({ condition: onStatus }), at({ condition: onStatus })])[0], /condition of rows 1 and 2, so .* after them /);
  assert.deepEqual(of([at({ condition: onStatus }), at()]), []);
  assert.deepEqual(of([at({ condition: onLabels })]), [], 'a condition on the Jira issue is not checked Freshworks → Jira');
  assert.match(of([at({ condition: onStatus }), at({ syncOnCreate: false })])[0], /condition of row 1,/);
  assert.match(of([at({ condition: onStatus, syncOnCreate: false })])[0], /leaves it empty/);
});

test('a conditional row that owns a status, priority or assignee field: nothing is written when the condition is not met', () => {
  const at = (jiraField: string, freshField: string, condition: object, over: object = {}) => ({ jiraField, freshField, direction: 'BIDIRECTIONAL', condition, ...over });
  const of = (fieldMappings: object[], direction = 'BIDIRECTIONAL') => warn({ direction, fieldMappings }).filter(w => /own(s)? the (Freshworks|Jira) /.test(w.message)).map(w => w.message);
  const both = { ...onLabels, ...onStatus };
  assert.deepEqual(of([at('status', 'status', both)]), [
    'Field mapping row 1 has a condition and owns the Freshworks status: when the condition is not met, the status is not written, and the Status matrix is not used for it.',
    'Field mapping row 1 has a condition and owns the Jira status: when the condition is not met, the status is not written, and the Status matrix is not used for it.']);
  assert.deepEqual(of([at('customfield_1', 'priority', onLabels), at('fields.priority.name', 'cf_p', onStatus, { direction: 'FRESH_TO_JIRA' })]).map(m => m.split(': ')[0]), [
    'Field mapping row 1 has a condition and owns the Freshworks priority', 'Field mapping row 2 has a condition and owns the Jira priority']);
  assert.match(of([at('customfield_1', 'responder_id', onLabels), at('customfield_2', 'responderid', onLabels)], 'JIRA_TO_FRESH')[0],
    /^Field mapping rows 1 and 2 have conditions and own the Freshworks responder: when none of the conditions is met, the responder is not written, and the user mappings and e-mail matching are not used for it\.$/);
  assert.match(of([at('assignee', 'cf_owner', onStatus)], 'FRESH_TO_JIRA')[0], /owns the Jira assignee: .*the user mappings are not used for it\.$/);
  assert.match(of([at('customfield_1', 'priority', onLabels, { syncOnCreate: false })])[0], /the Freshworks priority on updates:/);
  // A row without a condition behind it for the field, a rule that does not sync the direction, or another field: nothing.
  assert.deepEqual(of([at('status', 'status', both), at('customfield_1', 'status', {}), at('status', 'cf_s', {}, { direction: 'FRESH_TO_JIRA' })]), []);
  assert.deepEqual(of([at('status', 'status', onStatus)], 'JIRA_TO_FRESH'), []);
  assert.deepEqual(of([at('customfield_1', 'cf_x', both)]), []);
  assert.deepEqual(of([at('status', 'status', both, { syncOnCreate: false, syncOnUpdate: false })]), []);
});
