import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { redactError } from '../services/http/logSafety.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// Actionable error hints (JFSHD-122): the matcher of src/web/errorHints.ts reads the stored classifier text, the
// dashboard part opens the rule editor at a stage or the connection dialog, and the hint sits under the stored error on
// the Activity logs, the Link Inspector, the Inbox and the Queue page.

const { errorHint, RESOLVE_FIELDS_ID, TRANSITION_PATHS_ID, JIRA_API_GATEWAY_ID } = loadWebModule('src/web/errorHints.ts');

const JIRA_SCREEN = "HTTP 400 Field Validation Error: customfield_10191: Field 'customfield_10191' cannot be set. It is not on the appropriate screen, or unknown.";
const EDITMETA = 'Editmeta validation: dropped 2 field(s) not on Jira edit screen: customfield_2, customfield_3';
const FRESH_400 = 'HTTP 400 Field Validation Error: business_rules: Resolution Note is required; Validation failed';
const FRESH_422 = 'HTTP 422 Unprocessable Entity: custom_field_x: It should not be blank as this is a mandatory field; Validation failed';
const AUTH_401 = 'HTTP 401 Authentication/Permission Denied: Unauthorized';
const AUTH_403 = 'HTTP 403 Authentication/Permission Denied: Request failed with status code 403';
const RATE = 'HTTP 429 Rate Limit Exceeded: Too many requests. Retrying in 60s.';
// jiraTransitions.ts (JFSHD-107): the error of an unreachable status (a multi-step path adds where it stopped) and the
// FAILED log entry of an initial status left unchanged after a creation.
const NO_TRANSITION = 'No Jira transition to status Done for SD-1';
const NO_TRANSITION_STOPPED = 'No Jira transition to status Done for SD-1 (stopped at "In Progress" after 1 transition)';
const INITIAL_TRANSITION = 'Initial status transition to "Done" is not available in the Jira workflow for SD-1; status left unchanged';

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'i1', name: 'Rule', enabled: true, jiraProjectKey: 'SD', jiraConnectionId: 'cj', freshConnectionId: 'cf', direction: 'BIDIRECTIONAL',
  conflictResolution: 'LAST_WINS', freshBypassMandatoryOnResolve: false, ...over,
});
const jira = (cloudId?: string) => ({ id: 'cj', type: 'jira', name: 'Jira', createdAt: '', updatedAt: '', usedBy: [],
  config: { baseUrl: 'https://example.atlassian.net', email: 'sync@example.com', ...(cloudId ? { cloudId } : {}) } });
const fresh = (platform = 'freshservice') => ({ id: 'cf', type: 'fresh', name: 'Fresh', createdAt: '', updatedAt: '', usedBy: [],
  config: { platform, domain: 'example.freshservice.com' } });

const hint = (text: unknown, ctx?: unknown) => plain(errorHint(text, ctx));

// --- Matcher ---------------------------------------------------------------------

test('each classifier template gives its hint and action', () => {
  for (const text of [JIRA_SCREEN, EDITMETA]) {
    assert.deepEqual(hint(text).code, 'JIRA_FIELD_NOT_ON_SCREEN', text);
    assert.deepEqual(hint(text).action, { label: 'Edit field mappings', kind: 'rule', stage: 'fields' });
  }
  for (const text of [FRESH_400, FRESH_422]) {
    assert.equal(hint(text).code, 'FRESH_RESOLVE_REQUIRED', text);
    assert.deepEqual(hint(text).action, { label: 'Edit resolve fields', kind: 'rule', stage: 'statuses', focusId: RESOLVE_FIELDS_ID });
    assert.match(hint(text).text, /Status matrix → Fields on resolve \/ close/);
  }
  for (const text of [NO_TRANSITION, NO_TRANSITION_STOPPED, INITIAL_TRANSITION]) {
    assert.equal(hint(text).code, 'JIRA_TRANSITION_UNAVAILABLE', text);
    assert.deepEqual(hint(text).action, { label: 'Edit transition paths', kind: 'rule', stage: 'statuses', focusId: TRANSITION_PATHS_ID });
    assert.match(hint(text).text, /Status matrix → Jira transition paths/);
    assert.match(hint(text).text, /apply to the Jira issues of Freshworks tickets, not to sub-tasks\.$/);
  }
  for (const text of [AUTH_401, AUTH_403]) assert.equal(hint(text).code, 'AUTH_REJECTED', text);
  assert.equal(hint(RATE).code, 'RATE_LIMITED');
  assert.deepEqual(hint(RATE).action, { label: 'Edit polling interval', kind: 'rule', stage: 'general' });
  assert.match(hint(RATE).text, /at most 15 minutes, and then resume on their own without using retry attempts/);
  assert.equal(RESOLVE_FIELDS_ID, 'wizard-resolve-fields');
  assert.equal(TRANSITION_PATHS_ID, 'wizard-jira-transition-paths');
  assert.equal(JIRA_API_GATEWAY_ID, 'connection-jira-api-gateway');
});

test('other errors and messages give no hint', () => {
  for (const text of [
    null, undefined, '', 42,
    'HTTP 404 Entity Not Found (Deleted or moved): Issue does not exist',
    'HTTP 500 Internal Server Error: Validation failed; field is mandatory',
    'HTTP 409 Concurrent Modification Conflict: x. Retrying with lock jitter.',
    'HTTP 502 Upstream Service Outage / Gateway Timeout: Bad gateway',
    'Network Socket Error (ECONNRESET): socket hang up',
    // Jira's own required-field text carries no Freshworks "Validation failed".
    'HTTP 400 Field Validation Error: customfield_10001: Team is required.',
    'HTTP 400 Field Validation Error: Validation failed',
    'HTTP 401 Unauthorized',
    'Error syncing SD-1: HTTP 429 Rate Limit Exceeded: x. Retrying in 60s.',
    'Updated Freshworks ticket #105',
    'Editmeta validation: nothing dropped',
    'Error syncing SD-1: No Jira transition to status Done for SD-1',
    'Initial status transition to "Done" was applied',
  ]) {
    assert.equal(errorHint(text), null, String(text));
  }
});

test('a hint is fixed wording: it never repeats provider text', () => {
  const leak = ' LEAKME https://evil.example/x?token=abc customfield_99';
  for (const [base, ctx] of [[JIRA_SCREEN, {}], [EDITMETA, {}], [FRESH_400, { rule: rule(), fresh: fresh() }], [FRESH_422, {}],
    [AUTH_401, { side: 'jira', jira: jira() }], [AUTH_401, { side: 'fresh' }], [AUTH_403, {}], [RATE, {}],
    [NO_TRANSITION, {}], [INITIAL_TRANSITION, {}]] as const) {
    const plainHint = hint(base, ctx);
    const leaked = hint(base + leak, ctx);
    assert.deepEqual(leaked, plainHint, base);
    for (const word of ['LEAKME', 'evil', 'token=', 'customfield', 'Resolution Note', 'Unauthorized', 'Too many requests', 'SD-1', 'Done', 'In Progress']) {
      assert.ok(!JSON.stringify(leaked).includes(word), `${base}: ${word}`);
    }
  }
});

test('the resolve hint mentions the bypass only for a Freshservice rule whose bypass is off', () => {
  const mentions = (ctx: unknown) => /Bypass mandatory fields/.test(hint(FRESH_400, ctx).text);
  assert.equal(mentions({ rule: rule(), fresh: fresh('freshservice') }), true);
  assert.match(hint(FRESH_400, { rule: rule(), fresh: fresh() }).text, /admin API key/);
  assert.equal(mentions({ rule: rule({ freshBypassMandatoryOnResolve: true }), fresh: fresh('freshservice') }), false, 'already on');
  assert.equal(mentions({ rule: rule(), fresh: fresh('freshdesk') }), false, 'Freshdesk has no bypass');
  assert.equal(mentions({ rule: rule(), fresh: { ...fresh(), config: undefined, unreadable: true } }), false, 'unreadable connection');
  assert.equal(mentions({ rule: rule(), fresh: null }), false, 'connection not loaded');
  assert.equal(mentions({ fresh: fresh('freshservice') }), false, 'rule not loaded');
  assert.equal(mentions({}), false);
});

test('the auth hint names the provider when the side is known and words the Jira advice by cloudId', () => {
  const freshHint = hint(AUTH_401, { side: 'fresh', jira: jira(), fresh: fresh() });
  assert.match(freshHint.text, /^Freshworks rejected the API key/);
  assert.doesNotMatch(freshHint.text, /Jira/);
  assert.deepEqual(freshHint.action, { label: 'Edit Freshworks connection', kind: 'connection', side: 'fresh' });

  const siteToken = hint(AUTH_401, { side: 'jira', jira: jira() });
  assert.match(siteToken.text, /^Jira rejected the credentials/);
  assert.match(siteToken.text, /If the token is a scoped API token or belongs to a service account, turn on Scoped API token \/ service account; otherwise replace the token\.$/);
  assert.deepEqual(siteToken.action, { label: 'Edit Jira connection', kind: 'connection', side: 'jira', focusId: JIRA_API_GATEWAY_ID });

  const gateway = hint(AUTH_403, { side: 'jira', jira: jira('cloud-1') });
  assert.match(gateway.text, /has not expired and still has the scopes/);
  assert.doesNotMatch(gateway.text, /turn on Scoped/);
  assert.deepEqual(gateway.action, { label: 'Edit Jira connection', kind: 'connection', side: 'jira' });
  assert.ok(!JSON.stringify(gateway).includes('cloud-1'), 'the cloud ID is never shown');

  const unknown = hint(AUTH_401, { jira: jira(), fresh: fresh() });
  assert.match(unknown.text, /^Jira or Freshworks rejected the credentials/);
  assert.match(unknown.text, /If the Jira token is a scoped API token/);
  assert.match(unknown.text, /For Freshworks, replace the API key\.$/);
  assert.equal(unknown.action.side, 'jira');
  assert.match(hint(AUTH_401, { jira: jira('cloud-1') }).text, /Check that the Jira scoped API token has not expired/);
});

// --- Contract with the server classifier ------------------------------------------

test('CONTRACT: the stored classifier text of each case reaches its hint, also after the API redaction', () => {
  const cases: Array<[string, unknown, string | null]> = [
    ['Jira 400 field not on screen', { response: { status: 400, data: { errorMessages: [], errors: { customfield_10191: "Field 'customfield_10191' cannot be set. It is not on the appropriate screen, or unknown." } } } }, 'JIRA_FIELD_NOT_ON_SCREEN'],
    ['Freshworks 400 business rule', { response: { status: 400, data: { description: 'Validation failed', errors: [{ field: 'business_rules', message: 'Resolution Note is required', code: 'invalid_value' }] } } }, 'FRESH_RESOLVE_REQUIRED'],
    ['Freshworks 422 mandatory field', { response: { status: 422, data: { description: 'Validation failed', errors: [{ field: 'custom_field_x', message: 'It should not be blank as this is a mandatory field', code: 'missing_field' }] } } }, 'FRESH_RESOLVE_REQUIRED'],
    ['Freshworks 400 missing_field without a field name', { response: { status: 400, data: { description: 'Validation failed', errors: [{ code: 'missing_field', message: 'Field is missing' }] } } }, 'FRESH_RESOLVE_REQUIRED'],
    // Freshworks names the missing field and often says only its type; the stored text keeps the code.
    ['Freshworks 400 missing_field with a type message', { response: { status: 400, data: { description: 'Validation failed', errors: [{ field: 'cf_category', message: 'It should be a/an String', code: 'missing_field' }] } } }, 'FRESH_RESOLVE_REQUIRED'],
    ['Freshworks 422 missing_field with a choice message', { response: { status: 422, data: { description: 'Validation failed', errors: [{ field: 'category', message: "It should be one of these values: 'Hardware,Software'", code: 'missing_field' }] } } }, 'FRESH_RESOLVE_REQUIRED'],
    ['Freshworks 400 wrong type', { response: { status: 400, data: { description: 'Validation failed', errors: [{ field: 'cf_category', message: 'It should be a/an String', code: 'datatype_mismatch' }] } } }, null],
    ['401 with a body', { response: { status: 401, data: { message: 'Unauthorized; scope does not match' } } }, 'AUTH_REJECTED'],
    ['401 without a body', { message: 'Request failed with status code 401', response: { status: 401 } }, 'AUTH_REJECTED'],
    ['403', { response: { status: 403, data: { errorMessages: ['You do not have permission'] } } }, 'AUTH_REJECTED'],
    ['429 with Retry-After', { response: { status: 429, headers: { 'retry-after': '30' }, data: { message: 'Too many requests' } } }, 'RATE_LIMITED'],
    ['429 without a body', { response: { status: 429, headers: {} } }, 'RATE_LIMITED'],
    ['Jira 400 required field', { response: { status: 400, data: { errors: { customfield_10001: 'Team is required.' } } } }, null],
    ['404', { response: { status: 404, data: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } } }, null],
    ['500', { response: { status: 500, data: { message: 'Validation failed: mandatory' } } }, null],
    ['409', { response: { status: 409, data: { message: 'conflict' } } }, null],
    ['network', { code: 'ECONNRESET', message: 'socket hang up' }, null],
  ];
  for (const [name, error, code] of cases) {
    const stored = classifySyncError(error).sanitizedMessage;
    for (const text of [stored, redactError(stored)]) {
      assert.equal(errorHint(text)?.code ?? null, code, `${name}: ${text}`);
    }
  }
});

test('CONTRACT: a Freshworks body longer than the 1000-character cut lists the missing fields first, so the hint stays', () => {
  const values = Array.from({ length: 200 }, (_, i) => 'Category value ' + i).join(',');
  const choices = `It should be one of these values: '${values}'`;
  const cases: Array<[string, unknown, RegExp]> = [
    // One mandatory dropdown whose message lists every allowed value.
    ['one long choice message', { response: { status: 400, data: { description: 'Validation failed', errors: [
      { field: 'category', message: choices, code: 'missing_field' },
    ] } } }, /^HTTP 400 Field Validation Error: category \(missing_field\): It should be one of these values: /],
    // Several missing fields: the text runs past the cut before the end of the list.
    ['many missing fields', { response: { status: 422, data: { description: 'Validation failed', errors: Array.from({ length: 40 }, (_, i) => (
      { field: 'cf_required_field_' + i, message: 'It should be a/an String', code: 'missing_field' })) } } }, /^HTTP 422 Unprocessable Entity: cf_required_field_0 \(missing_field\): /],
    // A long wrong value listed first by Freshworks: the missing field moves ahead of it.
    ['a long invalid value before a missing field', { response: { status: 400, data: { description: 'Validation failed', errors: [
      { field: 'cf_subcategory', message: choices, code: 'invalid_value' },
      { field: 'cf_reason', message: 'It should be a/an String', code: 'missing_field' },
    ] } } }, /^HTTP 400 Field Validation Error: cf_reason \(missing_field\): It should be a\/an String; cf_subcategory \(invalid_value\): /],
    ['a long invalid value before a business rule', { response: { status: 400, data: { description: 'Validation failed', errors: [
      { field: 'cf_subcategory', message: choices, code: 'invalid_value' },
      { field: 'business_rules', message: 'Resolution Note is required', code: 'invalid_value' },
    ] } } }, /^HTTP 400 Field Validation Error: business_rules \(invalid_value\): Resolution Note is required; cf_subcategory /],
  ];
  for (const [name, error, start] of cases) {
    const stored = classifySyncError(error).sanitizedMessage;
    assert.ok(stored.length > 1000, `${name}: the provider detail is cut (${stored.length})`);
    assert.match(stored, start, name);
    assert.doesNotMatch(stored, /Validation failed/, `${name}: the trailing summary is cut, the hint does not need it`);
    for (const text of [stored, redactError(stored)]) {
      assert.equal(errorHint(text)?.code ?? null, 'FRESH_RESOLVE_REQUIRED', `${name}: ${text?.slice(0, 120)}`);
    }
  }
  // A long wrong value alone gets no hint.
  const wrong = classifySyncError({ response: { status: 400, data: { description: 'Validation failed', errors: [{ field: 'cf_subcategory', message: choices, code: 'invalid_value' }] } } }).sanitizedMessage;
  assert.equal(errorHint(wrong), null);
});

test('CONTRACT: the first 50 characters of a Freshworks validation error (the alert dedup key) still name the field', () => {
  const stored = (field: string, code: string) => classifySyncError({ response: { status: 400, data: { description: 'Validation failed', errors: [
    { field, message: 'It should be a/an String', code },
  ] } } }).sanitizedMessage;
  const keys = [stored('cf_category', 'missing_field'), stored('priority', 'invalid_value')].map(text => text.substring(0, 50));
  assert.notEqual(keys[0], keys[1]);
  assert.ok(keys[0].includes('cf_category') && keys[1].includes('priority'), keys.join(' | '));
});

test('CONTRACT: the transition messages of jiraTransitions.ts reach the transition hint, stored through the classifier', async () => {
  const source = readFileSync('src/services/sync/jiraTransitions.ts', 'utf8');
  assert.ok(source.includes('`No Jira transition to status ${'), 'the error the hint matches starts with this text');
  assert.ok(source.includes('(stopped at "${'), 'the stopped suffix of the sample above');
  assert.ok(source.includes('message: `Initial status transition to "${status}" is not available in the Jira workflow for ${issueKey}; ` +'),
    'the log entry the hint matches starts with this text');
  const { JiraTransitionUnavailableError } = await import('../services/sync/jiraTransitions.js');
  for (const message of [NO_TRANSITION, NO_TRANSITION_STOPPED]) {
    const stored = classifySyncError(new JiraTransitionUnavailableError(message, 'In Progress')).sanitizedMessage;
    for (const text of [stored, redactError(stored)]) assert.equal(errorHint(text)?.code, 'JIRA_TRANSITION_UNAVAILABLE', String(text));
  }
  assert.equal(errorHint(INITIAL_TRANSITION).code, 'JIRA_TRANSITION_UNAVAILABLE');
  assert.equal(errorHint(INITIAL_TRANSITION.replace('status left unchanged', 'status stopped at "In Progress"')).code, 'JIRA_TRANSITION_UNAVAILABLE');
});

test('CONTRACT: the editmeta skip message of the Freshworks → Jira handler reaches the field hint', () => {
  const source = readFileSync('src/services/sync/freshToJira.ts', 'utf8');
  assert.ok(source.includes("status: 'SKIPPED',\n            message: `Editmeta validation: dropped ${droppedFields.length} field(s) not on Jira edit screen: ${droppedFields.join(', ')}`"),
    'the template the hint matches is unchanged');
  const droppedFields = ['customfield_2'];
  assert.equal(errorHint(`Editmeta validation: dropped ${droppedFields.length} field(s) not on Jira edit screen: ${droppedFields.join(', ')}`).code, 'JIRA_FIELD_NOT_ON_SCREEN');
});

// --- Dashboard part ----------------------------------------------------------------

function dashboard() {
  const focused: Array<[string, string]> = [];
  const requests: Array<{ url: string; method: string }> = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      hidden: false,
      documentElement: { classList: { contains: () => false } },
      getElementById: (id: string) => ({ scrollIntoView: () => focused.push(['scroll', id]), focus: () => focused.push(['focus', id]) }),
    },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  context.apiRequest = async (url: string, options?: { method?: string }) => {
    requests.push({ url, method: options?.method || 'GET' });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const app = loadSyncApp(context);
  app.notify = () => {};
  app.$nextTick = (fn: () => void) => { fn(); return Promise.resolve(); };
  return { app, context, focused, requests };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('errorHintFor reads the rule and its connections the dashboard has loaded', () => {
  const { app } = dashboard();
  assert.equal(app.errorHintFor(null, 'i1'), null);
  assert.equal(app.errorHintFor('', 'i1'), null);
  assert.doesNotMatch(app.errorHintFor(FRESH_400, 'i1').text, /Bypass/, 'nothing loaded yet');
  app.integrations = [rule()];
  app.connections = [jira('cloud-1'), fresh('freshservice')];
  assert.match(app.errorHintFor(FRESH_400, 'i1').text, /Bypass mandatory fields/);
  assert.doesNotMatch(app.errorHintFor(FRESH_400, 'other').text, /Bypass/, 'another rule');
  assert.doesNotMatch(app.errorHintFor(FRESH_400, null).text, /Bypass/, 'no rule');
  assert.match(app.errorHintFor(AUTH_401, 'i1', 'jira').text, /has not expired/, 'the rule\'s Jira connection has a cloud ID');
  assert.match(app.errorHintFor(AUTH_401, 'i1', 'fresh').text, /^Freshworks rejected/);
  assert.match(app.errorHintFor(AUTH_401, 'i1').text, /^Jira or Freshworks rejected/);
});

test('a rule hint opens the wizard, then its stage, and focuses the resolve block; only the editor\'s own reads are sent', async () => {
  const { app, focused, requests } = dashboard();
  const r = rule();
  app.integrations = [r];
  app.connections = [jira(), fresh()];
  app.tab = 'logs';
  app.openErrorHint(app.errorHintFor(FRESH_400, 'i1'), 'i1');
  assert.equal(app.wizardOpen, true);
  assert.equal(app.wizardForm.id, 'i1');
  assert.equal(app.wizardTab, 'statuses', 'set after openWizardEdit, which starts at general');
  assert.equal(app.tab, 'logs');
  assert.deepEqual(focused, [['scroll', 'wizard-resolve-fields'], ['focus', 'wizard-resolve-fields']]);
  await settle();
  assert.ok(requests.every(request => request.method === 'GET'), JSON.stringify(requests));

  const t = dashboard();
  t.app.integrations = [rule()];
  t.app.openErrorHint(t.app.errorHintFor(NO_TRANSITION, 'i1'), 'i1');
  assert.deepEqual([t.app.wizardOpen, t.app.wizardTab], [true, 'statuses']);
  assert.deepEqual(t.focused, [['scroll', TRANSITION_PATHS_ID], ['focus', TRANSITION_PATHS_ID]]);
  await settle();
  assert.ok(t.requests.every(request => request.method === 'GET'), JSON.stringify(t.requests));

  for (const [text, stage] of [[JIRA_SCREEN, 'fields'], [RATE, 'general']] as const) {
    const d = dashboard();
    d.app.integrations = [rule()];
    d.app.openErrorHint(d.app.errorHintFor(text, 'i1'), 'i1');
    assert.equal(d.app.wizardOpen, true, text);
    assert.equal(d.app.wizardTab, stage, text);
    assert.deepEqual(d.focused, [], 'nothing named to focus');
  }
});

test('a connection hint opens the rule\'s connection, focusing the scoped-token option for a Jira site token', () => {
  const { app, focused, requests } = dashboard();
  app.integrations = [rule()];
  app.connections = [jira(), fresh()];
  app.openErrorHint(app.errorHintFor(AUTH_401, 'i1', 'jira'), 'i1');
  assert.equal(app.connectionModalOpen, true);
  assert.equal(app.connectionForm.id, 'cj');
  assert.equal(app.connectionForm.type, 'jira');
  assert.equal(app.connectionForm.apiGateway, false, 'the option is shown, not switched on');
  assert.deepEqual(focused, [['scroll', JIRA_API_GATEWAY_ID], ['focus', JIRA_API_GATEWAY_ID]]);
  assert.deepEqual(requests, [], 'the dialog opens without a request');

  const d = dashboard();
  d.app.integrations = [rule()];
  d.app.connections = [jira(), fresh()];
  d.app.openErrorHint(d.app.errorHintFor(AUTH_401, 'i1', 'fresh'), 'i1');
  assert.equal(d.app.connectionForm.id, 'cf');
  assert.equal(d.app.connectionForm.type, 'fresh');
  assert.deepEqual(d.focused, []);
  assert.deepEqual(d.requests, []);
});

test('without the rule or the connection a hint opens their tab; without an action it does nothing', () => {
  const { app, requests } = dashboard();
  const opened: unknown[] = [];
  app.openWizardEdit = (r: unknown) => opened.push(['wizard', r]);
  app.openConnectionModal = (type: string, c: unknown) => opened.push(['connection', type, c]);
  app.tab = 'queue';
  app.openErrorHint(app.errorHintFor(FRESH_400, 'gone'), 'gone');
  assert.equal(app.tab, 'integrations', 'rule not loaded');
  app.tab = 'queue';
  app.invalidIntegrations = [{ id: 'bad', name: 'Bad', enabled: true }];
  app.openErrorHint(app.errorHintFor(RATE, 'bad'), 'bad');
  assert.equal(app.tab, 'integrations', 'a rule whose configuration cannot be read');
  app.tab = 'queue';
  app.openErrorHint(app.errorHintFor(RATE, null), null);
  assert.equal(app.tab, 'integrations', 'a job without a rule');
  app.tab = 'queue';
  app.integrations = [rule()];
  app.openErrorHint(app.errorHintFor(AUTH_401, 'i1', 'jira'), 'i1');
  assert.equal(app.tab, 'connections', 'connection not loaded');
  app.tab = 'queue';
  app.openErrorHint(null, 'i1');
  app.openErrorHint({ code: 'RATE_LIMITED', text: 'x' }, 'i1');
  assert.equal(app.tab, 'queue');
  assert.deepEqual(opened, []);
  assert.deepEqual(requests, []);
});

test('a hint does nothing while the wizard or another dialog is open', () => {
  for (const open of ['wizardOpen', 'connectionModalOpen', 'fieldSettingsModalOpen', 'importModalOpen', 'csvLinkOpen', 'previewModalOpen', 'routingModalOpen', 'migrationDetailsModalOpen', 'ruleHistory', 'diagnostic', 'confirm']) {
    const { app, focused, requests } = dashboard();
    const opened: unknown[] = [];
    app.openWizardEdit = (r: unknown) => opened.push(r);
    app.openConnectionModal = (type: string) => opened.push(type);
    app.integrations = [rule()];
    app.connections = [jira(), fresh()];
    if (open === 'confirm') app.$refs = { confirmDialog: { open: true } };
    else if (open === 'ruleHistory') app.$refs = { ruleHistoryDialog: { open: true } };
    else if (open === 'diagnostic') app.$refs = { diagnosticDialog: { open: true } };
    else app[open] = true;
    app.tab = 'inbox';
    app.wizardTab = 'features';
    for (const [text, side] of [[FRESH_400], [AUTH_401, 'jira'], [RATE]] as const) app.openErrorHint(app.errorHintFor(text, 'i1', side), 'i1');
    app.openErrorHint(app.errorHintFor(RATE, 'gone'), 'gone');
    assert.deepEqual(opened, [], open);
    assert.equal(app.tab, 'inbox', open);
    assert.equal(app.wizardTab, 'features', open);
    assert.deepEqual(focused, [], open);
    assert.deepEqual(requests, [], open);
  }
});

// --- Markup --------------------------------------------------------------------------

const HINT_TEMPLATE = /<template x-for="hint in errorHintsFor\(([^"]*)\)" :key="hint\.code">\s*(<p [^]*?<\/p>)\s*<\/template>/g;

/** The hint templates of the page with their position, arguments and row markup. */
const templates = [...html.matchAll(HINT_TEMPLATE)].map(m => ({ index: m.index!, args: m[1], row: m[2] }));

test('every surface shows the hint under its stored error, with the rule it belongs to', () => {
  const at = (marker: string) => { const i = html.indexOf(marker); assert.ok(i > 0, marker); return i; };
  const surfaces: Array<[string, string, string, string]> = [
    ['Inbox polling', 'id="inbox-polling-heading"', 'id="inbox-intents-heading"', "item.lastError, item.integrationId, item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira'"],
    ['Inbox uncertain creations', 'id="inbox-intents-heading"', 'id="inbox-links-heading"', 'job.lastError, job.integrationId'],
    ['Inbox pairs', 'id="inbox-links-heading"', 'id="inbox-jobs-heading"', 'job.lastError, job.integrationId'],
    ['Inbox failed job groups', 'id="inbox-jobs-heading"', '<!-- Failed job rows', 'group.cause, group.integrationId'],
    ['Inbox failed jobs', '<!-- Failed job rows', '<!-- TAB: SYNCED ISSUES', 'job.lastError, job.integrationId'],
    ['Link Inspector', '<h3 class="font-semibold text-fg">Recent syncs</h3>', 'Older syncs are in the Activity logs', 'run.error || run.message, link.integrationId'],
    ['Queue', 'aria-label="Queue jobs"', '<!-- TAB 2: INTEGRATIONS MANAGER', 'job.lastError, job.integrationId'],
    ['Activity logs by ticket', 'aria-label="Activity logs grouped by ticket"', 'aria-label="Detailed activity logs"', 'pair.error || pair.message, pair.integrationId'],
    ['Activity logs timeline', 'aria-label="Detailed activity logs"', '<!-- STEP 5: Priority Matrix -->', 'run.error || run.message, run.integrationId'],
  ];
  assert.equal(templates.length, surfaces.length);
  for (const [name, from, to, args] of surfaces) {
    const start = at(from);
    const end = html.indexOf(to, start) > 0 ? html.indexOf(to, start) : html.length;
    const found = templates.filter(t => t.index > start && t.index < end);
    assert.equal(found.length, 1, name);
    assert.equal(found[0].args, args, name);
    const integration = args.split(', ')[1];
    // Rows that toggle on click keep the row closed when the hint's button is used.
    const click = name.startsWith('Activity logs') ? '@click.stop' : '@click';
    assert.ok(found[0].row.includes(`<button type="button" x-show="hint.action" ${click}="openErrorHint(hint, ${integration})"`), name);
    assert.ok(found[0].row.includes('<span x-text="hint.text"></span>') && found[0].row.includes(`x-text="hint.action ? hint.action.label : ''"`), name);
    assert.ok(!/x-html|lastError|\.error\b|\.message\b/.test(found[0].row), `${name}: the row shows only the hint`);
  }
});

test('the hint templates evaluate against the dashboard and call its methods', () => {
  const { app, context } = dashboard();
  app.integrations = [rule()];
  app.connections = [jira(), fresh()];
  const calls: unknown[][] = [];
  app.openErrorHint = (...args: unknown[]) => calls.push(args);
  const scope = {
    item: { lastError: AUTH_401, integrationId: 'i1', direction: 'FRESH_TO_JIRA' },
    job: { lastError: FRESH_400, integrationId: 'i1' },
    group: { cause: FRESH_400, integrationId: 'i1' },
    run: { error: undefined, message: EDITMETA, integrationId: 'i1' },
    pair: { error: RATE, message: 'Error syncing', integrationId: 'i1' },
    link: { integrationId: 'i1' },
  };
  context.app = app;
  context.scope = scope;
  const expected: Record<string, string> = {
    "item.lastError, item.integrationId, item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira'": 'AUTH_REJECTED',
    'job.lastError, job.integrationId': 'FRESH_RESOLVE_REQUIRED',
    'group.cause, group.integrationId': 'FRESH_RESOLVE_REQUIRED',
    'run.error || run.message, link.integrationId': 'JIRA_FIELD_NOT_ON_SCREEN',
    'run.error || run.message, run.integrationId': 'JIRA_FIELD_NOT_ON_SCREEN',
    'pair.error || pair.message, pair.integrationId': 'RATE_LIMITED',
  };
  assert.equal(templates.length, 9, 'every hint template is checked');
  for (const t of templates) {
    const hints = plain(vm.runInContext(`with (app) { with (scope) { errorHintsFor(${t.args}) } }`, context));
    assert.equal(hints.length, 1, t.args);
    assert.equal(hints[0].code, expected[t.args], t.args);
    const click = /@click(?:\.stop)?="([^"]*)"/.exec(t.row)![1];
    context.hint = hints[0];
    vm.runInContext(`with (app) { with (scope) { with ({ hint }) { ${click} } } }`, context);
    assert.equal(calls.at(-1)![1], 'i1', t.args);
  }
  assert.match(plain(vm.runInContext("with (app) { with (scope) { [errorHintFor(item.lastError, item.integrationId, item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira')] } }", context))[0].text,
    /^Freshworks rejected/, 'the polled side of a Freshworks → Jira direction is Freshworks');
  context.scope = { job: { lastError: 'HTTP 404 Entity Not Found (Deleted or moved): gone', integrationId: 'i1' } };
  assert.deepEqual(plain(vm.runInContext('with (app) { with (scope) { errorHintsFor(job.lastError, job.integrationId) } }', context)), []);
});

test('the elements the hints focus exist: the resolve and transition-path blocks of the wizard and the Jira scoped-token option', () => {
  const ids: Record<string, Record<string, string>> = {};
  const parser = new Parser({ onopentag(_name, attrs) { if (attrs.id) ids[attrs.id] = attrs; } });
  parser.write(html);
  parser.end();
  assert.equal(ids[RESOLVE_FIELDS_ID].tabindex, '-1', 'a block focused by script only');
  const block = html.slice(html.indexOf(`id="${RESOLVE_FIELDS_ID}"`), html.indexOf('<!-- STEP 5: Priority Matrix -->'));
  assert.ok(block.includes('Fields on resolve / close') && block.includes('x-model="wizardForm.freshBypassMandatoryOnResolve"'));
  assert.ok(html.indexOf(`id="${RESOLVE_FIELDS_ID}"`) > html.indexOf('<div x-show="wizardTab === \'statuses\'"'));
  assert.equal(ids[TRANSITION_PATHS_ID].tabindex, '-1');
  const paths = html.slice(html.indexOf(`id="${TRANSITION_PATHS_ID}"`), html.indexOf('<!-- STEP 5: Priority Matrix -->'));
  assert.ok(paths.includes('Jira transition paths') && paths.includes('x-model="row.via[0]"'));
  assert.ok(html.indexOf(`id="${TRANSITION_PATHS_ID}"`) > html.indexOf('<div x-show="wizardTab === \'statuses\'"'));
  assert.equal(ids[JIRA_API_GATEWAY_ID]['x-model'], 'connectionForm.apiGateway');
  assert.equal(ids[JIRA_API_GATEWAY_ID].type, 'checkbox');
});
