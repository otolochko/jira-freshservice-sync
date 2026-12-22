import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The check states of the rule editor and Retry (JFSHD-182): which checks apply to a rule (applicableWizardChecks of
// src/web/wizardWarnings.ts), their state while their metadata is missing, loading, failed, empty or cut
// (src/web/parts/wizard/checks.ts), the footer counter, Retry, late answers and the markup of the summary's Checks list.

// --- Which checks apply -------------------------------------------------------------------------------

const { applicableWizardChecks, collectWizardWarnings } = loadWebModule('src/web/wizardWarnings.ts');
const ALL = ['form', 'product', 'requiredFields', 'fieldTypes', 'jiraStatuses', 'freshStatuses', 'dates'];
const without = (...ids: string[]) => ALL.filter(id => !ids.includes(id));

const statusRows = [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: '4' }];
const customMapping = { jiraField: 'customfield_1', freshField: 'cf_team', direction: 'BIDIRECTIONAL' };
const applicable = (changes: Record<string, unknown> = {}, zoneless = true) =>
  plain(applicableWizardChecks({ direction: 'BIDIRECTIONAL', statusMappings: statusRows, fieldMappings: [customMapping], ...changes }, zoneless));

test('the checks that apply follow the rule direction, the mappings and the connection', () => {
  assert.deepEqual(applicable(), ALL);
  assert.deepEqual(applicable({ direction: 'JIRA_TO_FRESH' }), without('requiredFields', 'fieldTypes', 'freshStatuses'));
  assert.deepEqual(applicable({ direction: 'FRESH_TO_JIRA' }), without('jiraStatuses'));
  assert.deepEqual(applicable({}, false), without('dates'));

  // A mapping that owns a status takes the check of the statuses of the other side away.
  const owning = (mapping: object) => applicable({ fieldMappings: [customMapping, mapping] });
  assert.deepEqual(owning({ jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL' }), without('jiraStatuses', 'freshStatuses'));
  assert.deepEqual(owning({ jiraField: 'customfield_2', freshField: 'status', direction: 'JIRA_TO_FRESH' }), without('jiraStatuses'));
  assert.deepEqual(owning({ jiraField: 'status.name', freshField: 'cf_state', direction: 'FRESH_TO_JIRA' }), without('freshStatuses'));
  assert.deepEqual(owning({ jiraField: 'status', freshField: 'cf_state', direction: 'JIRA_TO_FRESH' }), ALL);

  // Without a status row usable Jira -> Freshworks a Jira status gets the keyword fallback: nothing to check.
  assert.deepEqual(applicable({ statusMappings: [] }), without('jiraStatuses'));
  assert.deepEqual(applicable({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', direction: 'FRESH_TO_JIRA' }] }), without('jiraStatuses'));
  // Field types need a mapping into a field the engine shapes by its type; dates need a mapping that runs.
  assert.deepEqual(applicable({ fieldMappings: [{ jiraField: 'summary', freshField: 'subject' }] }), without('fieldTypes'));
  assert.deepEqual(applicable({ fieldMappings: [] }), without('product', 'fieldTypes', 'dates'));
  assert.deepEqual(applicable({ fieldMappings: [{ ...customMapping, syncOnCreate: false, syncOnUpdate: false }] }), without('product', 'fieldTypes', 'dates'));
  // The product check needs a mapping that runs or a resolve field, which is sent only Jira -> Freshworks.
  const resolveOnly = (direction: string) => applicable({ direction, fieldMappings: [], freshResolveFields: [{ field: 'cf_done', value: 'x' }] }).includes('product');
  assert.deepEqual([resolveOnly('BIDIRECTIONAL'), resolveOnly('FRESH_TO_JIRA')], [true, false]);
});

test('the check a warning names is always one that applies to the rule', () => {
  const rule = {
    jiraIssueType: 'Task',
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2' }, { jiraStatus: 'To Do', freshStatus: '2' }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: '3' }, { jiraPriority: 'High', freshPriority: '3' }],
    labelTagFilter: { mode: 'DENY', patterns: ['x'] },
    freshResolveFields: [{ field: 'resolution_notes', value: 'x' }, { field: 'company_id', value: 'x' }],
    fieldMappings: [customMapping, { jiraField: 'duedate', freshField: 'due' }, { jiraField: 'customfield_2', freshField: 'urgency' },
      { jiraField: 'customfield_3', freshField: 'workspace_id' }, { jiraField: 'customfield_4', freshField: 'category' }],
  };
  const jiraFields = [{ id: 'customfield_1', name: 'Team', schema: { type: 'option-with-child' } }, { id: 'duedate', name: 'Due', schema: { type: 'date' } }];
  const createMeta = [{ fieldId: 'customfield_9', name: 'Customer', required: true, hasDefaultValue: false }];
  const statusOwner = { jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL' };
  const seen = new Set<string>();
  for (const direction of ['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']) {
    for (const platform of ['freshservice', 'freshdesk']) {
      for (const fieldMappings of [rule.fieldMappings, [...rule.fieldMappings, statusOwner]]) {
        const zoneless = platform === 'freshservice';
        const subject = { ...rule, direction, fieldMappings };
        const applies: string[] = plain(applicableWizardChecks(subject, zoneless));
        const warnings: Array<{ check: string; message: string }> = plain(collectWizardWarnings(subject, jiraFields, createMeta,
          [{ id: 2, name: 'Open' }, { id: 6, name: 'Waiting' }], zoneless ? ['due'] : [], platform, ['To Do', 'Blocked']));
        assert.ok(warnings.length > 0);
        for (const warning of warnings) {
          assert.ok(applies.includes(warning.check), `${direction} ${platform}: ${warning.check} does not apply, yet warns: ${warning.message}`);
          seen.add(warning.check);
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), [...ALL].sort(), 'every check was exercised');
});

// --- The dashboard ------------------------------------------------------------------------------------

type Answer = { status?: number; body?: unknown } | 'reject';
type Check = { id: string; title: string; state: string; text: string; reason: string; request: string | null };
type Skipped = { titles: string; text: string; reason: string; request: string | null; retrying: boolean };

const CONNECTIONS = [
  { id: 'j1', type: 'jira', name: 'Jira', usedBy: [], config: {} },
  { id: 'j2', type: 'jira', name: 'Other Jira', usedBy: [], config: {} },
  { id: 'f1', type: 'fresh', name: 'Fresh', usedBy: [], config: { platform: 'freshservice' } },
  { id: 'f2', type: 'fresh', name: 'Zoned', usedBy: [], config: { platform: 'freshservice', dateTimezone: 'Europe/Kyiv' } },
  { id: 'fd', type: 'fresh', name: 'Desk', usedBy: [], config: { platform: 'freshdesk' } },
];
const statusesOf = (...names: string[]) => names.map((name, i) => ({ id: String(i + 1), name }));

/** The project details of a project key, without anything to warn about; the field `marker_<KEY>` tells which project answered. */
function projectDetails(key: string, changes: Record<string, unknown> = {}) {
  return {
    fields: [{ id: 'summary', name: 'Summary', schema: { type: 'string' } }, { id: 'customfield_1', name: 'Team', schema: { type: 'option' } },
      { id: 'marker_' + key, name: 'Marker', schema: { type: 'string' } }],
    issueTypes: [{ id: '10', name: 'Task', subtask: false }, { id: '11', name: 'Bug', subtask: false }],
    statuses: ['Task', 'Bug'].map(name => ({ name, statuses: statusesOf('To Do', 'Done') })),
    ...changes,
  };
}
const createScreen = (...required: string[]) => ({ issueTypeId: '10', truncated: false, fields: [
  { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false },
  ...required.map(fieldId => ({ fieldId, name: 'Customer', required: true, hasDefaultValue: false })),
] });
const freshLists = (marker = 'f1', statusIds = [2, 4]) => ({
  fields: [{ name: 'subject', label: 'Subject' }, { name: 'cf_marker_' + marker, label: 'Marker', custom: true }],
  statuses: statusIds.map(id => ({ id, name: 'Status ' + id })),
});

const PROJECT_URL = (key = 'SD') => `/api/jira/project/${key}/details?connectionId=j1`;
const CREATE_META_URL = (key = 'SD', type = 'Task') => `/api/jira/createmeta?connectionId=j1&projectKey=${key}&issueType=${type}`;
const FRESH_URL = (connectionId = 'f1') => `/api/fresh/metadata?connectionId=${connectionId}`;

function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) return { connections: CONNECTIONS };
  const project = /^\/api\/jira\/project\/([^/]+)\/details/.exec(url)?.[1];
  if (project) return projectDetails(project);
  if (url.startsWith('/api/jira/createmeta')) return createScreen();
  if (url.startsWith('/api/jira/')) return { projects: [], issueTypes: [], statuses: [], priorities: [] };
  if (url.startsWith('/api/fresh/metadata')) return freshLists(new URL(url, 'http://x').searchParams.get('connectionId')!);
  if (url.startsWith('/api/integrations/templates')) return { templates: [] };
  return { success: true };
}

function dashboard() {
  const focused: string[] = [];
  const document = {
    hidden: false,
    documentElement: { classList: { contains: () => false } },
    body: {},
    activeElement: null as unknown,
    getElementById: (id: string) => ({ focus: () => focused.push(id), hidePopover: () => {} }),
  };
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document,
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  // `context.clockOffset` moves the dashboard's Date.now.
  vm.runInContext('{ const now = Date.now; Date.now = () => now() + (globalThis.clockOffset || 0); }', context);
  const app = loadSyncApp(context);
  const sent: string[] = [];
  /** Answers instead of `metadata`, for the URLs starting with the key. */
  const answers: Record<string, Answer> = {};
  /** The answers not given yet, by the exact URL held, in the order asked. */
  const held: Record<string, Array<(answer?: Answer) => void>> = {};
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    sent.push(`${init.method || 'GET'} ${url}`);
    const override = () => Object.entries(answers).find(([prefix]) => url.startsWith(prefix))?.[1];
    let answer: Answer | undefined;
    if (held[url]) answer = await new Promise<Answer | undefined>(resolve => held[url].push(resolve));
    answer ??= override() ?? { body: metadata(url) };
    if (answer === 'reject') throw new TypeError('fetch failed');
    const status = answer.status ?? 200;
    const data = answer;
    return { ok: status < 400, status, json: async () => {
      if (!('body' in data)) throw new SyntaxError('not JSON');
      return data.body;
    } };
  };
  const hold = (url: string) => { held[url] = []; };
  const notified: Array<[string, string]> = [];
  app.notify = (text: string, type = 'success') => { notified.push([text, type]); };
  const asked: unknown[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  app.$refs = {};
  app.$nextTick = async (callback: () => void) => { await Promise.resolve(); callback(); };
  app.connections = CONNECTIONS;
  return { app, context, document, focused, sent, answers, held, hold, notified, asked };
}
type Dashboard = ReturnType<typeof dashboard>;

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A two-way rule with every check applying and nothing to warn about, given the lists `metadata` answers. */
const savedRule = (changes: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4, isCreationDefault: false }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_team', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...changes,
});

async function open(d: Dashboard, changes: Record<string, unknown> = {}) {
  d.app.openWizardEdit(savedRule(changes));
  await flush();
}

const states = (d: Dashboard): Record<string, string> => Object.fromEntries((d.app.wizardChecks as Check[]).map(c => [c.id, c.state]));
/** The ids of the checks in a state, in the order listed. */
const inState = (d: Dashboard, state: string): string[] => plain((d.app.wizardChecks as Check[]).filter(c => c.state === state).map(c => c.id));
const check = (d: Dashboard, id: string): Check => plain((d.app.wizardChecks as Check[]).find(c => c.id === id));
const skipped = (d: Dashboard): Skipped[] => plain(d.app.wizardSkippedChecks);
const footer = (d: Dashboard) => [d.app.wizardSummaryText, d.app.wizardSummaryTone];
const warned = (d: Dashboard) => [...new Set((d.app.wizardWarnings as Array<{ check: string }>).map(w => w.check))].sort();
const metadataRequests = (sent: string[]) => sent.filter(r => / \/api\/(jira\/(project|createmeta)|fresh\/metadata)/.test(r));
const allPassed = Object.fromEntries(ALL.map(id => [id, 'passed']));

test('the dates check applies only to a Freshservice connection without a time zone of dates', async () => {
  for (const [freshConnectionId, applies] of [['f1', true], ['f2', false], ['fd', false]] as const) {
    const d = dashboard();
    await open(d, { freshConnectionId });
    assert.equal((d.app.wizardChecks as Check[]).some(c => c.id === 'dates'), applies, freshConnectionId);
  }
});

test('with every list loaded and nothing to warn about every check is passed', async () => {
  const d = dashboard();
  await open(d);
  assert.deepEqual(states(d), allPassed);
  assert.deepEqual(plain(d.app.wizardWarnings), []);
  assert.deepEqual(skipped(d), []);
  assert.deepEqual(footer(d), ['No warnings', 'passed']);
});

test('a new rule without connections waits for them, says what is missing and asks for nothing', async () => {
  const d = dashboard();
  d.app.connections = [];
  d.answers['/api/connections'] = { body: { connections: [] } };
  d.app.openWizardNew();
  await flush();
  assert.deepEqual(Object.fromEntries((d.app.wizardChecks as Check[]).map(c => [c.id, [c.state, c.text]])), {
    form: ['passed', 'Passed'],
    product: ['waiting', 'Needs a Freshworks connection'],
    requiredFields: ['waiting', 'Needs a Jira connection, a Jira project'],
    jiraStatuses: ['waiting', 'Needs a Jira connection, a Jira project'],
    freshStatuses: ['waiting', 'Needs a Freshworks connection'],
  });
  assert.deepEqual(footer(d), ['No warnings · 4 checks not run', 'incomplete']);
  assert.deepEqual(skipped(d), [], 'nothing to retry');
  assert.deepEqual(metadataRequests(d.sent), []);
});

const FAILURES: Array<{ name: string; answer: Answer; reason: (provider: string) => RegExp }> = [
  { name: 'HTTP 500 with a provider error', answer: { status: 500, body: { error: 'HTTP 403 Authentication/Permission Denied' } },
    reason: () => /^HTTP 403 Authentication\/Permission Denied$/ },
  { name: 'a rate limit', answer: { status: 500, body: { error: 'HTTP 429 Rate Limit Exceeded', retryAfterSec: 60 } },
    reason: provider => new RegExp(`^${provider} limits requests \\(HTTP 429\\)\\. Try again after .+\\.$`) },
  { name: 'no answer', answer: 'reject', reason: () => /^Sync Hub did not answer\.$/ },
  { name: 'an answer without JSON', answer: { status: 502 }, reason: () => /^HTTP 502$/ },
];
const SOURCES = [
  { request: 'project', prefix: '/api/jira/project/', provider: 'Jira', checks: ['requiredFields', 'fieldTypes', 'jiraStatuses', 'dates'],
    titles: 'Required Jira fields, Jira field types, Jira statuses without a row, Dates without a time zone' },
  { request: 'createMeta', prefix: '/api/jira/createmeta', provider: 'Jira', checks: ['requiredFields'], titles: 'Required Jira fields' },
  { request: 'fresh', prefix: '/api/fresh/metadata', provider: 'Freshworks', checks: ['freshStatuses', 'dates'],
    titles: 'Freshworks statuses without a row, Dates without a time zone' },
];

test('a failed request leaves its checks listed as not run, once, with the reason, and the rule is still saved', async () => {
  for (const source of SOURCES) {
    for (const failure of FAILURES) {
      const label = `${source.request}, ${failure.name}`;
      const d = dashboard();
      d.answers[source.prefix] = failure.answer;
      await open(d);
      assert.deepEqual(inState(d, 'unavailable'), source.checks, label);
      assert.deepEqual(inState(d, 'passed'), without(...source.checks), label);
      const [entry, ...rest] = skipped(d);
      assert.deepEqual(rest, [], `${label}: one entry, one Retry`);
      assert.deepEqual({ ...entry, reason: '' }, { titles: source.titles, text: 'Not checked', reason: '', request: source.request, retrying: false }, label);
      assert.match(entry.reason, failure.reason(source.provider), label);
      assert.deepEqual(footer(d), [`No warnings · ${source.checks.length === 1 ? '1 check' : source.checks.length + ' checks'} not run`, 'problems'], label);
      assert.deepEqual(d.notified, [], label);

      await d.app.saveWizardIntegration();
      assert.deepEqual(d.sent.filter(r => !r.startsWith('GET ')), ['POST /api/integrations'], `${label}: saved`);
      assert.equal(d.app.wizardOpen, false, label);
      assert.deepEqual(d.asked, [], label);
    }
  }
});

test('while a request runs its checks are running and the footer says it is checking', async () => {
  for (const [url, running] of [
    // The project is asked for after the Freshworks lists, so its checks run too while those load.
    [FRESH_URL(), ['requiredFields', 'fieldTypes', 'jiraStatuses', 'freshStatuses', 'dates']],
    [PROJECT_URL(), ['requiredFields', 'fieldTypes', 'jiraStatuses', 'dates']],
    [CREATE_META_URL(), ['requiredFields']],
  ] as const) {
    const d = dashboard();
    d.hold(url);
    await open(d);
    assert.deepEqual(inState(d, 'running'), running, url);
    assert.deepEqual(inState(d, 'passed'), without(...running), url);
    assert.deepEqual(footer(d), ['No warnings · checking…', 'incomplete'], url);
    assert.deepEqual(skipped(d), [], url);
    d.held[url][0]();
    await flush();
    assert.deepEqual(states(d), allPassed, url);
    assert.deepEqual(footer(d), ['No warnings', 'passed'], url);
  }
});

test('Retry sends only its own request, once, and then shows the warnings of the new lists without touching the form', async () => {
  const cases = [
    { request: 'project', prefix: '/api/jira/project/', url: PROJECT_URL(), then: [`GET ${CREATE_META_URL()}`],
      lists: projectDetails('SD', { fields: [{ id: 'customfield_1', name: 'Team', schema: { type: 'option-with-child' } }],
        statuses: [{ name: 'Task', statuses: statusesOf('To Do', 'Blocked', 'Done') }] }),
      found: ['fieldTypes', 'jiraStatuses'] },
    { request: 'createMeta', prefix: '/api/jira/createmeta', url: CREATE_META_URL(), then: [], lists: createScreen('customfield_9'), found: ['requiredFields'] },
    { request: 'fresh', prefix: '/api/fresh/metadata', url: FRESH_URL(), then: [], lists: freshLists('f1', [2, 4, 6]), found: ['freshStatuses'] },
  ];
  for (const { request, prefix, url, then, lists, found } of cases) {
    const d = dashboard();
    d.answers[prefix] = { status: 500, body: { error: 'HTTP 403 Permission Denied' } };
    await open(d);
    d.app.wizardTab = 'statuses';
    const form = plain(d.app.wizardForm);
    const [before] = skipped(d);
    const text = d.app.wizardSummaryText;
    const sent = d.sent.length;

    d.hold(url);
    const first = d.app.retryWizardRequest(request);
    const second = d.app.retryWizardRequest(request); // a double click
    await flush();
    assert.deepEqual(d.sent.slice(sent), [`GET ${url}`], `${request}: one request`);
    assert.deepEqual(skipped(d), [{ ...before, retrying: true }], `${request}: the entry stays while it is asked again`);
    assert.equal(d.app.wizardSummaryText, text, `${request}: the counter keeps its width`);
    assert.equal(d.app.wizardRetrying, true, request);

    d.held[url][0]({ body: lists });
    await first;
    await second;
    await flush();
    assert.deepEqual(d.sent.slice(sent), [`GET ${url}`, ...then], request);
    assert.deepEqual(skipped(d), [], request);
    assert.equal(d.app.wizardRetrying, false, request);
    assert.deepEqual(warned(d), found, request);
    assert.deepEqual(found.map(id => check(d, id).state), found.map(() => 'problems'), request);
    assert.equal(d.app.wizardSummaryTone, 'problems');
    assert.deepEqual(plain(d.app.wizardForm), form, `${request}: the form is unchanged`);
    assert.equal(d.app.wizardTab, 'statuses');
    assert.equal(d.app.isWizardDirty(), false);
    assert.deepEqual(d.asked, []);
  }
});

test('a Retry that fails again keeps the entry with the new reason; the focus stays in the summary when its button is gone', async () => {
  const d = dashboard();
  d.answers['/api/jira/createmeta'] = { status: 500, body: { error: 'HTTP 500 first' } };
  await open(d);
  d.document.activeElement = d.document.body;
  d.answers['/api/jira/createmeta'] = { status: 500, body: { error: 'HTTP 500 second' } };
  await d.app.retryWizardRequest('createMeta');
  await flush();
  assert.deepEqual(skipped(d).map(s => [s.reason, s.retrying]), [['HTTP 500 second', false]]);

  delete d.answers['/api/jira/createmeta'];
  d.focused.length = 0;
  await d.app.retryWizardRequest('createMeta');
  await flush();
  assert.deepEqual(skipped(d), []);
  assert.deepEqual(d.focused, ['wizard-warnings'], 'the focused button went away');

  // The focus that is elsewhere stays there.
  d.document.activeElement = {};
  d.focused.length = 0;
  await d.app.retryWizardRequest('fresh');
  await flush();
  assert.deepEqual(d.focused, []);
});

test('before the end of a rate limit Retry sends nothing and says when to try again', async () => {
  for (const [request, prefix, url, provider] of [['createMeta', '/api/jira/createmeta', CREATE_META_URL(), 'Jira'],
    ['fresh', '/api/fresh/metadata', FRESH_URL(), 'Freshworks']] as const) {
    const d = dashboard();
    d.answers[prefix] = { status: 500, body: { error: 'HTTP 429 Rate Limit Exceeded', retryAfterSec: 30 } };
    await open(d);
    delete d.answers[prefix];
    const [{ reason }] = skipped(d);
    assert.ok(reason.startsWith(`${provider} limits requests (HTTP 429). Try again after `), reason);
    const sent = d.sent.length;

    await d.app.retryWizardRequest(request);
    d.context.clockOffset = 29_000;
    await d.app.retryWizardRequest(request);
    assert.equal(d.sent.length, sent, `${request}: nothing is sent before the time`);
    assert.deepEqual(d.notified, [[reason, 'error'], [reason, 'error']]);

    d.context.clockOffset = 31_000;
    await d.app.retryWizardRequest(request);
    await flush();
    assert.deepEqual(d.sent.slice(sent), [`GET ${url}`], request);
    assert.deepEqual(states(d), allPassed, request);
    assert.equal(d.notified.length, 2);
  }
});

// --- Late answers ---------------------------------------------------------------------------------------

/** Everything a late answer could change. */
const shown = (d: Dashboard) => plain({ checks: d.app.wizardChecks, warnings: d.app.wizardWarnings, footer: footer(d),
  jiraFields: d.app.jiraFields.map((f: { id: string }) => f.id), jiraStatuses: d.app.wizardJiraIssueTypeStatuses,
  freshFields: d.app.freshFields.map((f: { id: string }) => f.id), freshStatuses: d.app.freshStatuses, createMeta: d.app.wizardCreateMeta,
  requests: Object.fromEntries(Object.entries(d.app.wizardRequests as Record<string, { key: string; outcome: string; reason: string }>)
    .map(([id, r]) => [id, [r.key, r.outcome, r.reason]])) });

const LATE_FAILURE: Answer = { status: 500, body: { error: 'HTTP 500 too late', retryAfterSec: 60 } };

test('an answer for what the form no longer asks for changes neither the lists nor the checks', async () => {
  /** Lists that would raise warnings, were they taken. */
  const cases: Array<{ name: string; url: string; lists: unknown; change: (d: Dashboard) => unknown }> = [
    { name: 'another project', url: PROJECT_URL(),
      lists: projectDetails('SD', { statuses: [{ name: 'Task', statuses: statusesOf('Late') }], fields: [{ id: 'customfield_1', name: 'Team', schema: { type: 'option-with-child' } }] }),
      change: d => d.app.selectJiraProject({ id: '2', key: 'OPS', name: 'Operations' }) },
    { name: 'another issue type', url: CREATE_META_URL(), lists: createScreen('customfield_9'),
      change: d => d.app.selectJiraIssueType({ id: '11', name: 'Bug', subtask: false }) },
    { name: 'another Freshworks connection', url: FRESH_URL(), lists: freshLists('late', [2, 6]),
      change: d => { d.app.wizardForm.freshConnectionId = 'f2'; d.app.onWizardFreshConnectionChange(); } },
    { name: 'another workspace', url: FRESH_URL(), lists: freshLists('late', [2, 6]),
      change: d => { d.app.wizardForm.freshWorkspaceId = '3'; d.app.onWizardFreshWorkspaceChange(); } },
    { name: 'another rule', url: PROJECT_URL(), lists: projectDetails('SD', { statuses: [{ name: 'Task', statuses: statusesOf('Late') }] }),
      change: async d => { await d.app.requestCloseWizard(); await open(d, { id: 'r2', jiraProjectKey: 'OPS' }); } },
  ];
  for (const { name, url, lists, change } of cases) {
    const answers: Answer[] = [{ body: lists }, LATE_FAILURE];
    for (const late of answers) {
      const label: string = `${name}, ${late === LATE_FAILURE ? 'failed' : 'answered'}`;
      const d = dashboard();
      d.hold(url);
      await open(d);
      void change(d);
      await flush();
      const before = shown(d);
      assert.deepEqual(Object.values(before.checks as Check[]).filter(c => c.state !== 'passed'), [], `${label}: the new choice is checked`);
      d.held[url][0](late);
      await flush();
      assert.deepEqual(shown(d), before, label);
    }
  }
});

test('back on the first choice its answer counts, whichever of the two requests brings it', async () => {
  const project = (key: string) => ({ id: key, key, name: key });
  for (const [firstFails, secondFails] of [[false, true], [true, false]]) {
    // A, B, A: two requests for A are on their way.
    const d = dashboard();
    d.hold(PROJECT_URL());
    await open(d);
    void d.app.selectJiraProject(project('OPS'));
    await flush();
    assert.deepEqual(states(d), allPassed);
    void d.app.selectJiraProject(project('SD'));
    await flush();
    assert.equal(check(d, 'jiraStatuses').state, 'running');
    const [first, second] = d.held[PROJECT_URL()];

    first(firstFails ? LATE_FAILURE : undefined);
    await flush();
    // A failure of the older request says nothing while the newer one runs.
    assert.equal(check(d, 'jiraStatuses').state, firstFails ? 'running' : 'passed');
    second(secondFails ? LATE_FAILURE : undefined);
    await flush();
    assert.deepEqual(states(d), allPassed);
    assert.ok((d.app.jiraFields as Array<{ id: string }>).some(f => f.id === 'marker_SD'));
  }
});

test('the same rule opened again while a request runs takes the answer for the same project', async () => {
  for (const [firstFails, secondFails] of [[false, true], [true, false]]) {
    const d = dashboard();
    d.hold(PROJECT_URL());
    await open(d);
    await d.app.requestCloseWizard();
    assert.equal(d.app.wizardOpen, false);
    await open(d);
    const [first, second] = d.held[PROJECT_URL()];
    first(firstFails ? LATE_FAILURE : undefined);
    await flush();
    assert.equal(check(d, 'jiraStatuses').state, firstFails ? 'running' : 'passed');
    second(secondFails ? LATE_FAILURE : undefined);
    await flush();
    assert.deepEqual(states(d), allPassed);
    assert.deepEqual(d.asked, []);
  }
});

// --- Empty, cut and failed lists --------------------------------------------------------------------------

test('a list that came back empty leaves its checks not run, never passed', async () => {
  const cases = [
    { name: 'no fields of the create screen', prefix: '/api/jira/createmeta', body: { ...createScreen(), fields: [] }, request: 'createMeta',
      titles: 'Required Jira fields', reason: /^Jira returned no fields of the create screen\./ },
    { name: 'no ticket fields', prefix: '/api/fresh/metadata', body: { fields: [], statuses: [] }, request: 'fresh',
      titles: 'Freshworks statuses without a row, Dates without a time zone', reason: /^Freshworks returned no ticket fields\./ },
    { name: 'no statuses of the issue type', prefix: '/api/jira/project/', request: 'project',
      body: projectDetails('SD', { statuses: [{ name: 'Task', statuses: [] }, { name: 'Bug', statuses: statusesOf('To Do') }] }),
      titles: 'Jira statuses without a row', reason: /^Jira returned no statuses for this issue type\.$/ },
    { name: 'no Jira fields', prefix: '/api/jira/project/', request: 'project', body: projectDetails('SD', { fields: [] }),
      titles: 'Jira field types, Dates without a time zone', reason: /^Jira returned no fields\.$/ },
  ];
  for (const { name, prefix, body, request, titles, reason } of cases) {
    const d = dashboard();
    d.answers[prefix] = { body };
    await open(d);
    const [entry, ...rest] = skipped(d);
    assert.deepEqual(rest, [], name);
    assert.deepEqual([entry.titles, entry.request, entry.text], [titles, request, 'Not checked'], name);
    assert.match(entry.reason, reason, name);
    assert.equal(d.app.wizardSummaryTone, 'problems', name);
    assert.notEqual(d.app.wizardSummaryText, 'No warnings', name);

    // Retry asks again although the request succeeded.
    delete d.answers[prefix];
    const sent = d.sent.length;
    await d.app.retryWizardRequest(request);
    await flush();
    assert.equal(metadataRequests(d.sent.slice(sent))[0]?.includes(prefix), true, name);
    assert.deepEqual(states(d), allPassed, name);
  }
});

test('a create screen cut at the page cap is checked in part: its warnings stay listed and there is no Retry', async () => {
  const d = dashboard();
  d.answers['/api/jira/createmeta'] = { body: { ...createScreen('customfield_9'), truncated: true } };
  await open(d);
  assert.deepEqual(warned(d), ['requiredFields']);
  assert.deepEqual(skipped(d), [{ titles: 'Required Jira fields', text: 'Checked in part', reason: 'The create screen has more fields than Sync Hub reads.', request: null, retrying: false }]);
  assert.equal(check(d, 'requiredFields').state, 'partial');
  assert.deepEqual(footer(d), ['1 warning · 1 check done in part', 'problems']);
});

test('an issue type the project does not have is named as missing and no create screen is asked for', async () => {
  const d = dashboard();
  await open(d, { jiraIssueType: 'Story' });
  for (const id of ['requiredFields', 'jiraStatuses']) {
    assert.deepEqual([check(d, id).state, check(d, id).text], ['waiting', 'Needs an issue type of the project'], id);
  }
  assert.deepEqual(d.sent.filter(r => r.includes('/api/jira/createmeta')), []);
  assert.deepEqual(footer(d), ['No warnings · 2 checks not run', 'incomplete']);
});

test('a create screen refused for a type the project turns out not to have asks for another type, without a Retry that does nothing', async () => {
  const d = dashboard();
  d.answers['/api/jira/project/'] = { status: 500, body: { error: 'HTTP 403 Permission Denied' } };
  d.answers['/api/jira/createmeta'] = { status: 400, body: { error: 'Issue type "Epic" is not available in project SD' } };
  await open(d);
  d.app.selectJiraIssueType({ id: '9', name: 'Epic', subtask: false });
  await flush();
  assert.equal(check(d, 'requiredFields').request, 'createMeta');

  delete d.answers['/api/jira/project/'];
  await d.app.retryWizardRequest('project');
  await flush();
  assert.deepEqual([check(d, 'requiredFields').state, check(d, 'requiredFields').text], ['waiting', 'Needs an issue type of the project']);
  assert.deepEqual(skipped(d), []);
});

test('the warnings of the project before are not shown while the checks of the new one run or failed', async () => {
  const cascading = { fields: [{ id: 'customfield_1', name: 'Team', schema: { type: 'option-with-child' } }] };
  const d = dashboard();
  d.answers[PROJECT_URL()] = { body: projectDetails('SD', cascading) };
  await open(d);
  assert.deepEqual(warned(d), ['fieldTypes']);

  d.hold(PROJECT_URL('OPS'));
  void d.app.selectJiraProject({ id: '2', key: 'OPS', name: 'Operations' });
  await flush();
  assert.equal(check(d, 'fieldTypes').state, 'running');
  assert.deepEqual(footer(d), ['No warnings · checking…', 'incomplete']);
  d.held[PROJECT_URL('OPS')][0]({ status: 500, body: { error: 'HTTP 403 Permission Denied' } });
  await flush();
  assert.equal(check(d, 'fieldTypes').state, 'unavailable');
  assert.deepEqual(warned(d), []);

  d.held[PROJECT_URL('OPS')].length = 0;
  void d.app.retryWizardRequest('project');
  await flush();
  d.held[PROJECT_URL('OPS')][0]({ body: projectDetails('OPS', cascading) });
  await flush();
  assert.deepEqual(warned(d), ['fieldTypes']);
});

test('the end of the loads of the rule before does not make the checks of the opened rule look failed', async () => {
  for (const freshConnectionId of ['f1', 'f2']) {
    const d = dashboard();
    d.hold(FRESH_URL('f1'));
    d.hold(FRESH_URL('f2'));
    await open(d);
    await d.app.requestCloseWizard();
    await open(d, { id: 'r2', jiraProjectKey: 'OPS', freshConnectionId });
    d.held[FRESH_URL('f1')][0](LATE_FAILURE);
    await flush();
    assert.deepEqual(skipped(d), [], freshConnectionId);
    assert.equal(d.app.wizardSummaryTone, 'incomplete');
    assert.match(d.app.wizardSummaryText, /^No warnings · checking…$/);
    d.held[FRESH_URL(freshConnectionId)].at(-1)!();
    await flush();
    assert.deepEqual(inState(d, 'passed'), freshConnectionId === 'f1' ? ALL : without('dates'));
  }
});

test('a failed read after a successful one keeps the lists and the checks passed', async () => {
  const d = dashboard();
  await open(d);
  for (const failure of FAILURES) {
    d.answers['/api/jira/project/'] = failure.answer;
    d.answers['/api/fresh/metadata'] = failure.answer;
    const sent = d.sent.length;
    await d.app.openWizardFieldsStage();
    await flush();
    assert.equal(metadataRequests(d.sent.slice(sent)).length, 2, failure.name);
    assert.deepEqual(states(d), allPassed, failure.name);
    assert.deepEqual(footer(d), ['No warnings', 'passed'], failure.name);
    assert.match(d.app.wizardRequests.project.reason, failure.reason('Jira'), failure.name);
  }
});

// --- Markup -----------------------------------------------------------------------------------------------

interface Tag { name: string; attrs: Record<string, string>; parents: Array<{ name: string; attrs: Record<string, string> }> }

function tags(): Tag[] {
  const found: Tag[] = [];
  const openTags: Tag['parents'] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, parents: [...openTags] });
      openTags.push({ name, attrs });
    },
    onclosetag() { openTags.pop(); },
  });
  parser.write(html);
  parser.end();
  return found;
}

test('markup: the counter shows the summary text and tone, and each failed request has one named Retry that keeps the focus', () => {
  const all = tags();
  const evaluate = (expression: string, scope: Record<string, unknown>) => vm.runInNewContext(`(${expression})`, scope);
  const counter = all.find(t => t.attrs.popovertarget === 'wizard-warnings')!;
  const icon = all[all.indexOf(counter) + 1];
  assert.equal(all[all.indexOf(counter) + 2].attrs['x-text'], 'wizardSummaryText');
  for (const [wizardSummaryTone, colour, glyph] of [['problems', 'text-amber-300', 'icon-triangle-alert'], ['incomplete', 'text-slate-400', 'icon-circle-dashed'],
    ['passed', 'text-slate-400', 'icon-check']]) {
    assert.equal(evaluate(counter.attrs[':class'], { wizardSummaryTone }), colour, wizardSummaryTone);
    assert.equal(evaluate(icon.attrs[':class'], { wizardSummaryTone, wizardRetrying: false }), glyph, wizardSummaryTone);
    assert.equal(evaluate(icon.attrs[':class'], { wizardSummaryTone, wizardRetrying: true }), 'icon-loader-circle animate-spin', wizardSummaryTone);
  }

  const inSummary = all.filter(t => t.parents.some(p => p.attrs.id === 'wizard-warnings'));
  const entries = inSummary.filter(t => t.attrs['x-for'] === 's in wizardSkippedChecks');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].attrs[':key'], 's.titles');
  const buttons = inSummary.filter(t => t.name === 'button' && t.parents.some(p => p.attrs['x-for'] === 's in wizardSkippedChecks'));
  assert.equal(buttons.length, 1, 'one Retry per entry');
  const [retry] = buttons;
  assert.equal(retry.attrs['@click'], 'retryWizardRequest(s.request)');
  assert.equal(retry.attrs['x-show'], 's.request');
  assert.equal(evaluate(retry.attrs[':aria-label'], { s: { titles: 'Required Jira fields' } }), 'Retry: Required Jira fields');
  assert.equal(retry.attrs[':aria-disabled'], 's.retrying');
  assert.equal(retry.attrs[':disabled'], undefined, 'a disabled button would lose the focus');
  assert.equal(retry.attrs.type, 'button');

  const status = inSummary.filter(t => t.attrs.role === 'status');
  assert.equal(status.length, 1);
  const announced = (wizardRetrying: boolean) => evaluate(status[0].attrs['x-text'], { wizardSummaryText: 'No warnings', wizardRetrying });
  assert.deepEqual([announced(false), announced(true)], ['No warnings', 'Checking again…']);
  assert.equal(inSummary.filter(t => t.attrs['x-for'] === 'c in wizardChecks').length, 1);
  assert.equal(all.find(t => t.attrs.id === 'wizard-warnings')!.attrs.tabindex, '-1', 'it can take the focus after a Retry');
});
