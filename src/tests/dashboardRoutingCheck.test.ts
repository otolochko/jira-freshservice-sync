import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The routing check dialog (JFSHD-168): POST /api/integrations/routing-check from Sync rules and, with the unsaved draft
// (exactly the save body), from the rule editor; its connection choices, headline, notes and the way into the editor.
// The route itself is covered by the server's tests.

type Answer = { ok?: boolean; status?: number; data: unknown };

const CONNECTIONS = [
  { id: 'j1', type: 'jira', name: 'Jira', config: {} },
  { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } },
  { id: 'j2', type: 'jira', name: 'Operations Jira', config: {} },
  { id: 'jx', type: 'jira', name: 'Broken Jira', unreadable: true },
];

/** Metadata the editor loads when it opens. */
function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) return { connections: CONNECTIONS };
  if (url.startsWith('/api/jira/project/')) return { fields: [], issueTypes: [{ id: '10', name: 'Task', subtask: false }] };
  if (url.startsWith('/api/jira/createmeta')) return { issueTypeId: '10', fields: [] };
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
  const held: Array<() => void> = [];
  const hold = { checks: false };
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    // The answer is taken when the request is sent, so held requests keep their own.
    const answer = Object.entries(answers).find(([p]) => url.startsWith(p))?.[1];
    if (hold.checks && url === '/api/integrations/routing-check') await new Promise<void>(resolve => held.push(resolve));
    const data = answer ? answer.data : metadata(url);
    return { ok: answer?.ok ?? true, status: answer?.status ?? 200, json: async () => data };
  };
  const notified: Array<[string, string]> = [];
  app.notify = (text: string, type = 'success') => { notified.push([text, type]); };
  const asked: any[] = [];
  const answer = { yes: false };
  app.askConfirm = async (request: unknown) => { asked.push(request); return answer.yes; };
  app.$refs = {};
  app.connections = CONNECTIONS;
  app.connectionsLoaded = true;
  const writes = () => requests.filter(r => r.method !== 'GET');
  return { app, requests, answers, held, hold, notified, asked, answer, writes };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A rule as GET /api/integrations returns it. */
const savedRule = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', ...extra,
});

const row = (name: string, outcome: string, extra: Record<string, unknown> = {}) => ({
  integrationId: name, name, draft: false, enabled: true, direction: 'BIDIRECTIONAL', connection: { id: 'j1', name: 'Jira' }, target: 'Fresh',
  outcome, steps: [] as any[], hold: null, blockers: [], ...extra,
});

const result = (rules: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  record: { system: 'jira', id: 'SD-5', requestedId: 'sd-5', title: 'Printer', connection: { id: 'j1', name: 'Jira' } },
  holders: [] as unknown[], overlap: false, maintenancePaused: false, rules, ...extra,
});

const ids = (app: any) => plain(app.routingConnections).map((c: { id: string }) => c.id);

// --- Requests and connection choices ------------------------------------------------

test('Check a record posts the connection and the key or ticket number, nothing else', async () => {
  const d = dashboard();
  d.answers['/api/integrations/routing-check'] = { data: result([row('A', 'MATCH')]) };
  d.app.openRoutingCheck();
  assert.equal(d.app.routingModalOpen, true);
  assert.equal(d.app.routingDraft, null);
  assert.deepEqual(ids(d.app), ['j1', 'f1', 'j2', 'jx'], 'every connection, the unreadable one too');
  assert.equal(d.app.connectionLabel(CONNECTIONS[3]), 'Broken Jira (cannot be read)');
  assert.equal(d.app.routingConnectionId, 'j1');
  assert.equal(d.app.routingIsJira, true);

  await d.app.runRoutingCheck();
  d.app.routingInput = '   ';
  await d.app.runRoutingCheck();
  assert.deepEqual(d.requests, [], 'an empty input sends nothing');

  d.app.routingInput = ' sd-5 ';
  await d.app.runRoutingCheck();
  assert.deepEqual(d.writes(), [{ method: 'POST', url: '/api/integrations/routing-check', body: { connectionId: 'j1', jiraKey: 'sd-5' } }]);
  assert.equal(d.app.routingResult.rules.length, 1);
  assert.equal(d.app.routingLoading, false);
  assert.equal(d.app.routingError, '');

  // Another connection starts over; a ticket number loses its leading #.
  d.app.routingConnectionId = 'f1';
  d.app.resetRoutingCheck();
  assert.equal(d.app.routingIsJira, false);
  assert.equal(d.app.routingResult, null);
  assert.equal(d.app.routingInput, '');
  d.app.routingInput = '#';
  await d.app.runRoutingCheck();
  assert.equal(d.writes().length, 1);
  d.app.routingInput = ' #105 ';
  await d.app.runRoutingCheck();
  assert.deepEqual(d.writes()[1].body, { connectionId: 'f1', freshTicketId: '105' });
});

test('the dialog keeps the last connection, else takes the list filter, else the first readable one', () => {
  const d = dashboard();
  d.app.ruleConnectionFilter = 'f1';
  d.app.openRoutingCheck();
  assert.equal(d.app.routingConnectionId, 'f1', 'the Sync rules filter');

  d.app.routingConnectionId = 'j2';
  d.app.routingInput = 'SD-1';
  d.app.routingError = 'x';
  d.app.routingResult = result();
  d.app.routingModalOpen = false;
  d.app.openRoutingCheck();
  assert.equal(d.app.routingConnectionId, 'j2', 'the previous connection');
  assert.deepEqual([d.app.routingInput, d.app.routingError, d.app.routingResult], ['', '', null]);

  // A previous connection that is gone, or one that cannot be read, is not kept or chosen.
  d.app.routingConnectionId = 'gone';
  d.app.ruleConnectionFilter = 'jx';
  d.app.openRoutingCheck();
  assert.equal(d.app.routingConnectionId, 'j1');

  d.app.connections = [CONNECTIONS[3]];
  d.app.openRoutingCheck();
  assert.equal(d.app.routingConnectionId, '');
});

test('Check overlaps posts exactly the save body with the record and leaves the editor clean', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule());
  await flush();
  const before = JSON.stringify(d.app.wizardForm);
  d.answers['/api/integrations/routing-check'] = { data: result([row('Service desk', 'MATCH', { integrationId: 'r1', draft: true })]) };

  d.app.openDraftRoutingCheck();
  assert.equal(d.app.routingModalOpen, true);
  assert.deepEqual(plain(d.app.routingDraft), plain(d.app.wizardPayload()));
  assert.deepEqual(ids(d.app), ['j1', 'f1']);
  d.app.routingInput = 'SD-5';
  await d.app.runRoutingCheck();

  const [request] = d.writes();
  assert.equal(request.url, '/api/integrations/routing-check');
  assert.deepEqual(request.body, { connectionId: 'j1', jiraKey: 'SD-5', rule: plain(d.app.wizardPayload()) });
  assert.equal(JSON.stringify(d.app.wizardForm), before);
  assert.equal(d.app.isWizardDirty(), false);
  assert.equal(d.app.wizardOpen, true);
  assert.deepEqual(d.asked, []);
  assert.equal(d.writes().length, 1);

  // From Sync rules the next check has no draft again.
  d.app.routingModalOpen = false;
  d.app.openRoutingCheck();
  assert.equal(d.app.routingDraft, null);
});

test('a draft offers only its own connections whose side it reads', async () => {
  const d = dashboard();
  d.app.openWizardEdit(savedRule({ jiraConnectionId: 'j2' }));
  await flush();
  const cases: Array<[string, string[]]> = [['BIDIRECTIONAL', ['f1', 'j2']], ['JIRA_TO_FRESH', ['j2']], ['FRESH_TO_JIRA', ['f1']]];
  for (const [direction, offered] of cases) {
    d.app.wizardForm.direction = direction;
    d.app.routingConnectionId = 'j1';
    d.app.routingModalOpen = false;
    d.app.openDraftRoutingCheck();
    assert.deepEqual(ids(d.app), offered, direction);
    assert.ok(offered.includes(d.app.routingConnectionId), direction);
  }
});

test('Check overlaps needs what the draft preview needs, and each names what it was for', () => {
  for (const [change, preview, check] of [
    [{ jiraProjectKey: ' ' }, 'Please specify Jira Project Key', 'Please specify Jira Project Key'],
    [{ jiraIssueType: '' }, 'Please specify Jira Issue Type', 'Please specify Jira Issue Type'],
    [{ freshConnectionId: '' }, 'Select a Jira connection and a Freshworks connection to preview the rule.',
      'Select a Jira connection and a Freshworks connection to check the rule.'],
  ] as Array<[Record<string, unknown>, string, string]>) {
    const d = dashboard();
    d.app.openWizardEdit(savedRule());
    Object.assign(d.app.wizardForm, change);
    d.app.wizardTab = 'fields';
    d.app.openDraftRoutingCheck();
    assert.equal(d.app.routingModalOpen, false);
    assert.equal(d.app.wizardTab, 'general');
    d.app.openDraftPreview();
    assert.deepEqual(d.notified, [[check, 'error'], [preview, 'error']]);
    assert.deepEqual(d.writes(), []);
  }
});

test('errors show in the dialog, a draft error like a rejected save, never as a toast', async () => {
  const d = dashboard();
  d.answers['/api/integrations/routing-check'] = { ok: false, status: 404, data: { error: 'Jira issue SD-5 not found' } };
  d.app.openRoutingCheck();
  d.app.routingInput = 'SD-5';
  await d.app.runRoutingCheck();
  assert.equal(d.app.routingError, 'Jira issue SD-5 not found');
  assert.equal(d.app.routingResult, null);
  assert.equal(d.app.routingLoading, false);

  d.app.openWizardEdit(savedRule());
  d.app.openDraftRoutingCheck();
  assert.equal(d.app.routingError, '');
  d.answers['/api/integrations/routing-check'] = { ok: false, status: 400, data: {
    error: 'Invalid request body', details: { fields: { 'rule.priorityMappings': ['Required'] } } } };
  d.app.routingInput = 'SD-5';
  await d.app.runRoutingCheck();
  assert.equal(d.app.routingError, 'Invalid request body (priorityMappings: Required)');
  assert.equal(d.app.wizardTab, 'priorities');
  assert.deepEqual(d.notified, []);
});

test('one check at a time, and a late answer is dropped once the dialog moved on', async () => {
  const d = dashboard();
  d.hold.checks = true;
  d.answers['/api/integrations/routing-check'] = { data: result([row('Old', 'MATCH')]) };
  d.app.openRoutingCheck();
  d.app.routingInput = 'SD-1';
  const first = d.app.runRoutingCheck();
  await d.app.runRoutingCheck();
  assert.equal(d.writes().length, 1, 'no second request while one runs');
  assert.equal(d.app.routingLoading, true);

  // Closed: nothing is shown.
  d.app.routingModalOpen = false;
  d.held.shift()!();
  await first;
  assert.equal(d.app.routingResult, null);

  // Reopened while the first is still in flight: only the new answer counts.
  d.app.openRoutingCheck();
  d.app.routingInput = 'SD-2';
  const stale = d.app.runRoutingCheck();
  d.app.openRoutingCheck();
  assert.equal(d.app.routingLoading, false);
  d.answers['/api/integrations/routing-check'] = { data: result([row('New', 'MATCH')]) };
  d.app.routingInput = 'SD-3';
  const next = d.app.runRoutingCheck();
  d.held.shift()!();
  await stale;
  assert.equal(d.app.routingResult, null);
  assert.equal(d.app.routingLoading, true, 'the newer check still runs');
  d.held.shift()!();
  await next;
  assert.equal(d.app.routingResult.rules[0].name, 'New');

  // A change of the connection drops the check in flight, its error too.
  d.answers['/api/integrations/routing-check'] = { ok: false, status: 500, data: { error: 'boom' } };
  d.app.routingInput = 'SD-4';
  const other = d.app.runRoutingCheck();
  d.app.routingConnectionId = 'f1';
  d.app.resetRoutingCheck();
  d.held.shift()!();
  await other;
  assert.deepEqual([d.app.routingResult, d.app.routingError, d.app.routingLoading], [null, '', false]);
});

// --- Headline, notes and rows -------------------------------------------------------

test('the headline says what the rules together mean for the record and never names a winner', () => {
  const d = dashboard();
  const headline = (value: unknown) => {
    d.app.routingResult = value;
    return plain(d.app.routingHeadline);
  };
  const none = { tone: 'none', text: 'No enabled rule matches this record.' };
  assert.deepEqual(headline(result()), none);
  assert.deepEqual(headline(result([row('A', 'NO_MATCH'), row('B', 'MATCH', { enabled: false }), row('C', 'UNKNOWN', { enabled: false })])), none);
  assert.deepEqual(headline(result([row('A', 'NO_MATCH'), row('C', 'UNKNOWN')])),
    { tone: 'none', text: 'No match among the enabled rules that could be checked.' }, 'an unavailable check is not a rejection');
  assert.deepEqual(headline(result([row('A', 'MATCH'), row('B', 'MATCH', { enabled: false })])),
    { tone: 'ok', text: 'One enabled rule matches this record: A.' });

  const overlap = headline(result([row('A', 'MATCH'), row('B', 'MATCH'), row('C', 'MATCH', { enabled: false })], { overlap: true }));
  assert.equal(overlap.tone, 'warning');
  assert.equal(overlap.text, '2 enabled rules match this record: A, B. No rule takes precedence: the first job that runs creates the counterpart and links the record, and the other rules skip it. Narrow the conditions so that only one matches.');

  const holder = (kind: string, counterpart: string | null) => ({ kind, integrationId: 'r1', integrationName: 'A', connection: { id: 'j1', name: 'Jira' }, counterpart });
  assert.deepEqual(headline(result([row('A', 'LINKED'), row('B', 'HELD')], { holders: [holder('LINK', '#12')] })),
    { tone: 'info', text: 'This record is already linked to Freshworks ticket #12 by rule A through Jira.' });
  const other = { ...holder('LINK', '#77'), integrationName: 'B', connection: { id: 'j2', name: 'Jira 2' }, siteUnknown: true };
  assert.deepEqual(headline(result([row('A', 'LINKED'), row('B', 'LINKED')], { holders: [holder('LINK', '#12'), other] })), { tone: 'warning',
    text: 'This record is already linked to Freshworks ticket #12 by rule A through Jira. This record is already linked to Freshworks ticket #77 by rule B through Jira 2. That connection cannot be read, so this may be a record of another site.' }, 'every pair is named');
  const fresh = { record: { system: 'fresh', id: '12', requestedId: '12', title: 'T', connection: { id: 'f1', name: 'Fresh' } } };
  assert.equal(headline(result([], { ...fresh, holders: [holder('LINK', 'SD-7')] })).text, 'This record is already linked to Jira issue SD-7 by rule A through Jira.');
  assert.deepEqual(headline(result([row('A', 'CREATING')], { holders: [holder('CREATION', null)] })),
    { tone: 'info', text: 'A creation of the counterpart by rule A through Jira is unfinished; its outcome is unknown.' });
  assert.equal(headline(result([row('A', 'CREATING')], { holders: [holder('CREATION', '#55')] })).text,
    'The counterpart Freshworks ticket #55 was created by rule A through Jira and is not linked yet.');
  assert.deepEqual(headline(result([row('A', 'HELD'), row('B', 'EXCLUDED'), row('C', 'EXCLUDED', { enabled: false }), row('D', 'NO_MATCH')])),
    { tone: 'info', text: 'No enabled rule would create a counterpart. The conditions match, but the record is held or excluded, in: A, B.' });
});

test('the notes add what the headline leaves out', () => {
  const d = dashboard();
  const notes = (value: unknown) => {
    d.app.routingResult = value;
    return plain(d.app.routingNotes);
  };
  assert.deepEqual(notes(null), []);
  assert.deepEqual(notes(result([row('A', 'MATCH'), row('B', 'NO_MATCH', { enabled: false })])), [], 'a key typed in lower case is not a moved issue');
  assert.deepEqual(notes(result([row('A', 'MATCH'), row('B', 'MATCH', { enabled: false })])),
    ['1 disabled rule also matches and would add an overlap when enabled: B.']);
  assert.deepEqual(notes(result([row('A', 'MATCH'), row('B', 'MATCH', { enabled: false }), row('C', 'MATCH', { enabled: false })])),
    ['2 disabled rules also match and would add an overlap when enabled: B, C.']);
  assert.deepEqual(notes(result([row('B', 'MATCH', { enabled: false })])), ['1 disabled rule would match when enabled: B.']);
  assert.deepEqual(notes(result([row('C', 'UNKNOWN'), row('D', 'UNKNOWN', { enabled: false })])),
    ['1 enabled rule could not be checked, so the record may still match.']);
  assert.deepEqual(notes(result([row('A', 'MATCH'), row('C', 'UNKNOWN')])), ['1 enabled rule could not be checked, so there may be more matches.']);
  assert.deepEqual(notes(result([], { record: { system: 'jira', id: 'OPS-3', requestedId: 'SD-9', title: 'T', connection: { id: 'j1', name: 'Jira' } },
    maintenancePaused: true })), ['Jira returned SD-9 as OPS-3: the issue was moved.', 'Sync is paused for maintenance; no rule runs now.']);
});

test('a row shows its outcome, its rule state from ruleStateOf, and the stage of its first failed check', () => {
  const d = dashboard();
  d.app.integrations = [savedRule(), savedRule({ id: 'r2', enabled: false })];
  assert.deepEqual(['LINKED', 'CREATING', 'MATCH', 'HELD', 'EXCLUDED', 'UNKNOWN', 'NO_MATCH'].map(o => d.app.routingOutcomeLabel(o)),
    ['Owns the pair', 'Creating', 'Matches', 'Matches, held', 'Excluded after unlink', 'Not checked', 'Does not match']);

  d.app.ruleStateOf = (rule: { id: string }) => ({ label: 'State of ' + rule.id, priority: 3 });
  assert.equal(d.app.routingRuleState(row('r1', 'MATCH')), 'State of r1');
  assert.equal(d.app.routingRuleState(row('gone', 'MATCH')), 'Enabled');
  assert.equal(d.app.routingRuleState(row('gone', 'MATCH', { enabled: false })), 'Disabled');
  assert.equal(d.app.routingRuleState(row('r1', 'MATCH', { draft: true })), 'Enabled when saved');
  assert.equal(d.app.routingRuleState(row('r1', 'MATCH', { draft: true, enabled: false })), 'Disabled');

  const steps = (...list: Array<[string, string]>) => row('r1', 'NO_MATCH', { steps: list.map(([check, outcome]) => ({ check, result: outcome, text: '' })) });
  assert.equal(d.app.routingStageOf(steps(['ROUTING', 'FAILED'], ['FILTERS', 'FAILED'])), 'general');
  assert.equal(d.app.routingStageOf(steps(['ROUTING', 'PASSED'], ['DISCOVERY', 'FAILED'])), 'general');
  assert.equal(d.app.routingStageOf(steps(['ROUTING', 'PASSED'], ['FILTERS', 'FAILED'])), 'filters');
  assert.equal(d.app.routingStageOf(steps(['ROUTING', 'PASSED'], ['JQL', 'UNKNOWN'])), 'filters');
  assert.equal(d.app.routingStageOf(steps(['READ', 'UNKNOWN'])), 'general', 'the connection is chosen there');
  assert.equal(d.app.routingStageOf(steps()), 'filters');

  assert.equal(d.app.routingCanOpen(row('r1', 'MATCH')), true);
  assert.equal(d.app.routingCanOpen(row('gone', 'UNKNOWN')), false, 'a rule that is not loaded has no editor to open');
  assert.equal(d.app.routingCanOpen(row('gone', 'MATCH', { draft: true, integrationId: null })), true);
  assert.equal(d.app.routingOpenLabel(steps(['ROUTING', 'FAILED'])), 'Open general settings');
  assert.equal(d.app.routingOpenLabel(steps()), 'Open filters');
  assert.deepEqual([0, 1, 3, 7].map(depth => d.app.routingIndent(depth)), ['pl-0', 'pl-4', 'pl-12', 'pl-12']);
});

// --- Opening a rule ------------------------------------------------------------------

const failedRouting = { steps: [{ check: 'ROUTING', result: 'FAILED', text: 'x' }] };

test('the draft row goes back to the editor; a saved row opens its rule at the stage; neither saves', async () => {
  // The draft row: the editor keeps its form.
  const draft = dashboard();
  draft.app.openWizardEdit(savedRule());
  draft.app.wizardForm.name = 'Edited';
  draft.app.openDraftRoutingCheck();
  await draft.app.openRoutingRule(row('r1', 'NO_MATCH', { draft: true, ...failedRouting }));
  assert.equal(draft.app.routingModalOpen, false);
  assert.equal(draft.app.wizardOpen, true);
  assert.equal(draft.app.wizardTab, 'general');
  assert.equal(draft.app.wizardForm.name, 'Edited');
  assert.deepEqual(draft.asked, []);

  // From Sync rules: the editor opens with that rule.
  const list = dashboard();
  list.app.integrations = [savedRule()];
  list.app.openRoutingCheck();
  await list.app.openRoutingRule(row('gone', 'MATCH'));
  assert.equal(list.app.routingModalOpen, true, 'a rule that is not loaded does nothing');
  await list.app.openRoutingRule(row('r1', 'MATCH'));
  assert.equal(list.app.routingModalOpen, false);
  assert.equal(list.app.wizardOpen, true);
  assert.equal(list.app.wizardForm.id, 'r1');
  assert.equal(list.app.wizardTab, 'filters');
  assert.equal(list.app.isWizardDirty(), false);
  assert.deepEqual([...draft.writes(), ...list.writes()], []);
});

test('another rule replaces an edited draft only after the discard question', async () => {
  const d = dashboard();
  d.app.integrations = [savedRule(), savedRule({ id: 'r2', name: 'Other' })];
  d.app.openWizardEdit(savedRule());
  await flush();
  d.app.wizardForm.name = 'Edited';
  d.app.openDraftRoutingCheck();

  await d.app.openRoutingRule(row('r2', 'MATCH', failedRouting));
  assert.equal(d.asked.length, 1);
  assert.equal(d.asked[0].title, 'Discard unsaved changes?');
  assert.equal(d.app.routingModalOpen, true, 'declined: the check stays');
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm.name, 'Edited');

  d.answer.yes = true;
  await d.app.openRoutingRule(row('r2', 'MATCH', failedRouting));
  assert.equal(d.app.routingModalOpen, false);
  assert.equal(d.app.wizardOpen, true);
  assert.equal(d.app.wizardForm.id, 'r2');
  assert.equal(d.app.wizardTab, 'general');
  assert.deepEqual(d.writes(), []);
});

// --- Markup --------------------------------------------------------------------------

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

test('markup: two entry points and one top-level dialog with labelled controls and announced results', () => {
  const all = tags();
  const only = (attribute: string, value: string) => {
    const found = all.filter(t => t.attrs[attribute] === value);
    assert.equal(found.length, 1, value);
    return found[0];
  };
  const list = only('@click', 'openRoutingCheck()');
  assert.equal(list.inDialog, null);
  assert.equal(list.attrs[':disabled'], 'connections.length === 0');
  assert.ok(html.indexOf('openRoutingCheck()') < html.indexOf('@click="exportIntegrations()"'), 'before Export all');
  const editor = only('@click', 'openDraftRoutingCheck()');
  assert.equal(editor.inDialog, 'wizard-dialog');
  assert.equal(editor.attrs[':disabled'], 'isSavingWizard');
  const preview = only('@click', 'openDraftPreview()');
  assert.equal(editor.attrs.class, preview.attrs.class);
  assert.ok(all.indexOf(editor) > all.indexOf(preview));

  const dialog = only('id', 'routing-dialog');
  assert.equal(dialog.inDialog, null);
  assert.equal(dialog.attrs['x-ref'], 'routingDialog');
  assert.equal(dialog.attrs['@close'], 'routingModalOpen = false');
  assert.equal(dialog.attrs['@click.self'], 'routingModalOpen = false');
  assert.equal(dialog.attrs['aria-labelledby'], 'routing-modal-title');
  assert.ok(all.indexOf(dialog) > all.findIndex(t => t.attrs.id === 'wizard-dialog'), 'after the editor, so it opens above it');
  assert.ok(all.indexOf(dialog) < all.findIndex(t => t.attrs.id === 'confirm-dialog'));

  const inside = all.filter(t => t.inDialog === 'routing-dialog');
  for (const id of ['routing-connection', 'routing-id']) {
    assert.ok(inside.some(t => t.name === 'label' && t.attrs.for === id), id);
    assert.ok(inside.some(t => t.attrs.id === id), id);
  }
  assert.equal(inside.find(t => t.attrs.id === 'routing-connection')!.attrs['@change'], 'resetRoutingCheck()');
  assert.ok(inside.some(t => t.attrs[':disabled'] === '!!c.unreadable'));
  assert.equal(inside.find(t => t.attrs['x-show'] === 'routingError')!.attrs.role, 'alert');
  assert.equal(inside.filter(t => t.attrs['aria-live'] === 'polite').length, 1);
  assert.ok(inside.some(t => t.attrs['x-for'] === 'row in routingResult.rules'), 'every rule, in the order of the server');
  assert.equal(inside.find(t => t.attrs['@click'] === 'openRoutingRule(row)')!.attrs[':aria-label'], "routingOpenLabel(row) + ' of rule ' + routingName(row)");
});
