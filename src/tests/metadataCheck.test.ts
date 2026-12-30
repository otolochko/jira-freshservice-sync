import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppDatabase } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails } from '../services/health/inbox.js';
import { compareRuleMetadata, MAX_PAGES, MAX_REQUESTS, metadataItems, type MetadataCheckDeps, type MetadataComparison } from '../services/health/metadataCheck.js';
import { CHECK_INTERVAL_MS, MetadataCheckService, RETRY_INTERVAL_MS, type MetadataCheckServiceDeps } from '../services/health/metadataCheckService.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';
import { answerFrom, bareRule, CREATE_SCREEN, freshdeskWorld, freshserviceWorld, hang, httpError, jiraWorld, PROJECT, usedEverywhere, type World } from './helpers/metadataSites.js';
import type { FreshConfig, FreshConnection, IntegrationRule, JiraConfig, JiraConnection, MetadataCatalogue } from '../types/index.js';

/** The metadata check (JFSHD-161): the comparison and the service, with fake `diagnosticRead` clients. */

const START = Date.parse('2026-12-23T10:00:00Z'); // a Wednesday
const raw = (db: AppDatabase) => (db as any).db;

function fixture(t: TestContext, options: { platform?: FreshConfig['platform']; jira?: Partial<JiraConfig> } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  let clock = START;
  const now = () => clock;
  const rateLimitPause = new RateLimitPause(now, async () => {});
  const ids = {
    jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://jira.example.invalid', ...options.jira } }),
    freshConnectionId: addFreshConnection(db, { config: { platform: options.platform ?? 'freshservice', domain: 'fresh.example.invalid' } })
  };
  const jira = jiraWorld();
  const fresh = options.platform === 'freshdesk' ? freshdeskWorld() : freshserviceWorld();
  const sent: Array<{ site: 'jira' | 'fresh'; path: string; params: Record<string, any> }> = [];
  const client = (site: 'jira' | 'fresh', world: World) => ({
    diagnosticRead: (path: string, params: Record<string, any> = {}, signal?: AbortSignal) => {
      sent.push({ site, path, params });
      return answerFrom(world, path, params, signal);
    }
  });
  const syncEngine = { jiraClientFor: () => client('jira', jira), freshClientFor: () => client('fresh', fresh) } as unknown as MetadataCheckDeps['syncEngine'];
  const deps: MetadataCheckDeps = { db, syncEngine, rateLimitPause, now };
  const compare = (rule: Partial<IntegrationRule> = {}, over: Partial<MetadataCheckDeps> = {}) => compareRuleMetadata({ ...deps, ...over }, bareRule(rule),
    db.getConnection(ids.jiraConnectionId) as JiraConnection, db.getConnection(ids.freshConnectionId) as FreshConnection);
  const save = (rule: Partial<IntegrationRule> = {}) => db.saveIntegration(bareRule({ ...ids, ...rule }));
  const service = (over: Partial<MetadataCheckServiceDeps> = {}) => new MetadataCheckService({ ...deps, ...over });
  const paths = (site: 'jira' | 'fresh') => sent.filter(request => request.site === site).map(request => request.path);
  return { db, ids, jira, fresh, sent, paths, rateLimitPause, deps, compare, save, service, now, advance: (ms: number) => { clock += ms; } };
}

const states = (result: MetadataComparison) => Object.fromEntries(result.catalogues.map(state => [state.catalogue, state.status]));
const found = (result: MetadataComparison) => result.findings.map(finding => [finding.catalogue, finding.stage, finding.setting]);
const stateOf = (result: MetadataComparison, catalogue: MetadataCatalogue) => result.catalogues.find(state => state.catalogue === catalogue)!;

// --- A clean rule ---

test('a clean rule: every catalogue it uses is read and nothing is found', async t => {
  const f = fixture(t);
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(states(result), Object.fromEntries(['jiraProject', 'jiraStatuses', 'jiraFields', 'jiraOptions', 'jiraPriorities', 'jiraUsers',
    'freshFields', 'freshAgents', 'freshGroups', 'freshDepartments', 'freshWorkspaces'].map(catalogue => [catalogue, 'CHECKED'])));
  assert.equal(result.temporary, false);
  assert.equal(result.requests, f.sent.length);
  assert.ok(result.catalogues.every(state => state.reason === null && state.readAt === new Date(START).toISOString()));
  assert.deepEqual(f.sent.filter(request => ['/api/v2/ticket_form_fields', '/api/v2/groups'].includes(request.path)).map(request => request.params.workspace_id), [13, 13]);
});

test('a clean Freshdesk rule reads companies and the desk field list', async t => {
  const f = fixture(t, { platform: 'freshdesk' });
  const result = await f.compare({ freshCompanyId: 14, freshGroupId: 11, freshProductId: 100, freshTicketType: 'Problem', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }] });
  assert.deepEqual(result.findings, []);
  assert.deepEqual(states(result), { jiraProject: 'CHECKED', jiraStatuses: 'CHECKED', freshFields: 'CHECKED', freshGroups: 'CHECKED', freshCompanies: 'CHECKED' });
  assert.deepEqual(f.paths('fresh'), ['/api/v2/ticket_fields', '/api/v2/groups', '/api/v2/companies']);
});

test('a catalogue the rule does not use is neither requested nor listed', async t => {
  const f = fixture(t);
  const result = await f.compare({ freshTicketType: 'Service Request' });
  assert.deepEqual(states(result), { jiraProject: 'CHECKED' });
  assert.deepEqual(f.sent.map(request => request.path), ['/rest/api/3/myself', PROJECT]);
});

test('a site without the form field path is read from the other one', async t => {
  const f = fixture(t);
  f.fresh['/api/v2/ticket_fields'] = f.fresh['/api/v2/ticket_form_fields'];
  delete f.fresh['/api/v2/ticket_form_fields'];
  const result = await f.compare({ freshClosedStatuses: [5] });
  assert.deepEqual([states(result).freshFields, result.findings], ['CHECKED', []]);
  assert.deepEqual(f.paths('fresh'), ['/api/v2/ticket_form_fields', '/api/v2/ticket_fields']);
});

// --- One finding each ---

interface Case {
  name: string;
  platform?: FreshConfig['platform'];
  rule?: Partial<IntegrationRule>;
  change?: (jira: World, fresh: World) => void;
  expected: Array<[MetadataCatalogue, string, string]>;
}

const users = (...pairs: Array<[string, number]>) => ({ autoMapByEmail: false, userMappings: pairs.map(([jiraAccountId, freshUserId]) => ({ jiraAccountId, freshUserId })) });
const option = (from: string, to: string) => ({ from, to });

const CASES: Case[] = [
  { name: 'the project answers 404', change: jira => { jira[PROJECT] = httpError(404); }, expected: [['jiraProject', 'general', 'Jira project']] },
  { name: 'the project key changed', change: jira => { jira[PROJECT] = { key: 'NEW', issueTypes: [{ id: '1', name: 'Task' }] }; },
    expected: [['jiraProject', 'general', 'Jira project']] },
  { name: 'the issue type is gone', rule: { jiraIssueType: 'Epic' }, expected: [['jiraProject', 'general', 'Issue type']] },
  { name: 'the sub-task type is gone', rule: { subtaskSync: { enabled: true, jiraSubtaskTypeName: 'Child' } }, expected: [['jiraProject', 'features', 'Sub-task type']] },
  { name: 'a status is not in the project', rule: { statusMappings: [{ jiraStatus: 'Gone', freshStatus: 2 }] },
    expected: [['jiraStatuses', 'statuses', 'Status row 1 (Gone ⟷ 2)']] },
  { name: 'only a row that moves an issue needs a status of the issue type workflow',
    rule: { statusMappings: [{ jiraStatus: 'Triage', freshStatus: 2 }, { jiraStatus: 'Triage', freshStatus: 2 }, { jiraStatus: 'Triage', freshStatus: 5, direction: 'JIRA_TO_FRESH' }] },
    expected: [['jiraStatuses', 'statuses', 'Status row 1 (Triage ⟷ 2)']] },
  { name: 'a Freshworks status code is gone', rule: { statusMappings: [{ jiraStatus: 'Open', freshStatus: 9 }] },
    expected: [['freshFields', 'statuses', 'Status row 1 (Open ⟷ 9)']] },
  { name: 'a closed status code is gone', rule: { freshClosedStatuses: [9] }, expected: [['freshFields', 'statuses', 'Closed statuses']] },
  { name: 'the statuses a deletion closes into are gone', rule: { onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Gone', freshStatus: 9 } },
    expected: [['jiraStatuses', 'features', 'Status after a deletion'], ['freshFields', 'features', 'Status after a deletion']] },
  { name: 'a deletion moves the issue, so its status must be in the workflow of the issue type',
    rule: { direction: 'FRESH_TO_JIRA', onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Triage', freshStatus: 9 } },
    expected: [['jiraStatuses', 'features', 'Status after a deletion']] },
  { name: 'a rule that only reads Jira closes only tickets', rule: { direction: 'JIRA_TO_FRESH', onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Gone', freshStatus: 9 } },
    expected: [['freshFields', 'features', 'Status after a deletion']] },
  { name: 'a Jira custom field is gone: mapping, ticket ID field, filter',
    rule: { fieldMappings: [{ jiraField: 'customfield_999', freshField: 'subject', direction: 'BIDIRECTIONAL' }], jiraCustomFieldForTicketId: 'customfield_998',
      triggerFilters: { jiraFilters: [{ field: 'fields.customfield_997', operator: 'EQUALS', value: 'x' }] } },
    expected: [['jiraFields', 'fields', 'Field row 1 (customfield_999 ⟷ subject)'], ['jiraFields', 'features', 'Jira field for the ticket ID'],
      ['jiraFields', 'filters', 'Jira filter on fields.customfield_997']] },
  { name: 'a Freshworks custom field is gone: mapping, issue key field, Jira link field, filter',
    rule: { fieldMappings: [{ jiraField: 'summary', freshField: 'custom_fields.cf_gone', direction: 'BIDIRECTIONAL' }], freshCustomFieldForIssueKey: 'cf_key',
      issueLinking: { syncRemoteLinks: false, freshCustomFieldForJiraLink: 'cf_link' }, triggerFilters: { freshFilters: [{ field: 'cf_filter', operator: 'EQUALS', value: 'x' }] } },
    expected: [['freshFields', 'fields', 'Field row 1 (summary ⟷ custom_fields.cf_gone)'], ['freshFields', 'features', 'Freshworks field for the issue key'],
      ['freshFields', 'features', 'Freshworks field for the Jira link'], ['freshFields', 'filters', 'Freshworks filter on cf_filter']] },
  { name: 'the conversations, which a ticket is read without (JFSHD-197): filter, path into them',
    rule: { fieldMappings: [{ jiraField: 'summary', freshField: 'conversations.0.body_text', direction: 'FRESH_TO_JIRA' }],
      triggerFilters: { freshFilters: [{ field: 'conversations', operator: 'IS_NOT_EMPTY', value: '' }] } },
    expected: [['freshFields', 'fields', 'Field row 1 (summary ⟷ conversations.0.body_text)'], ['freshFields', 'filters', 'Freshworks filter on conversations']] },
  { name: 'a Jira option is gone or disabled',
    rule: { fieldMappings: [{ jiraField: 'customfield_100', freshField: 'custom_fields.cf_severity', direction: 'BIDIRECTIONAL',
      valueMapping: [option('Gone', 'low'), option('Retired', 'urgent'), option('Low', 'low')] }] },
    expected: [['jiraOptions', 'fields', 'Field row 1 (customfield_100 ⟷ custom_fields.cf_severity), option "Gone" ⟷ "low"'],
      ['jiraOptions', 'fields', 'Field row 1 (customfield_100 ⟷ custom_fields.cf_severity), option "Retired" ⟷ "urgent"']] },
  { name: 'a Freshworks option is gone: dropdown, nested level, coded field',
    rule: { fieldMappings: [
      { jiraField: 'summary', freshField: 'custom_fields.cf_severity', direction: 'BIDIRECTIONAL', valueMapping: [option('a', 'high'), option('b', 'urgent')] },
      { jiraField: 'summary', freshField: 'custom_fields.cf_city', direction: 'BIDIRECTIONAL', valueMapping: [option('a', 'Odesa'), option('b', 'Kyiv')] },
      { jiraField: 'summary', freshField: 'urgency', direction: 'BIDIRECTIONAL', valueMapping: [option('a', 'High (ID: 3)'), option('b', 'Low (ID: 1)')] }
    ] },
    expected: [['freshFields', 'fields', 'Field row 1 (summary ⟷ custom_fields.cf_severity), option "a" ⟷ "high"'],
      ['freshFields', 'fields', 'Field row 2 (summary ⟷ custom_fields.cf_city), option "a" ⟷ "Odesa"'],
      ['freshFields', 'fields', 'Field row 3 (summary ⟷ urgency), option "a" ⟷ "High (ID: 3)"']] },
  { name: 'a priority is gone', rule: { priorityMappings: [{ jiraPriority: 'Blocker', freshPriority: 4 }] },
    expected: [['jiraPriorities', 'priorities', 'Priority row 1 (Blocker ⟷ 4)']] },
  { name: 'a written priority left the scheme of the project but not the site; an option only reads it',
    rule: { priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Trivial', freshPriority: 1 }],
      fieldMappings: [{ jiraField: 'priority', freshField: 'custom_fields.cf_severity', direction: 'JIRA_TO_FRESH', valueMapping: [option('Trivial', 'low')] }] },
    expected: [['jiraPriorities', 'priorities', 'Priority row 2 (Trivial ⟷ 1)']] },
  { name: 'a written priority option left the scheme of the project',
    rule: { fieldMappings: [{ jiraField: 'priority', freshField: 'custom_fields.cf_severity', direction: 'FRESH_TO_JIRA', valueMapping: [option('5', 'low'), option('3', 'urgent')] }] },
    expected: [['jiraPriorities', 'fields', 'Field row 1 (priority ⟷ custom_fields.cf_severity), option "5" ⟷ "low"']] },
  { name: 'a Jira user is deactivated or unknown', rule: { userSync: users(['u1', 7], ['u2', 8], ['u3', 9]), direction: 'FRESH_TO_JIRA' },
    change: jira => { jira['/rest/api/3/user/bulk'] = { values: [{ accountId: 'u1', active: true }, { accountId: 'u2', active: false }, null] }; },
    expected: [['jiraUsers', 'features', 'User mapping 2 (u2 ⟷ 8)'], ['jiraUsers', 'features', 'User mapping 3 (u3 ⟷ 9)']] },
  { name: 'the only mapped Jira user is unknown', rule: { userSync: users(['u3', 7]) },
    change: jira => { jira['/rest/api/3/user/bulk'] = { values: [null] }; }, expected: [['jiraUsers', 'features', 'User mapping 1 (u3 ⟷ 7)']] },
  { name: 'the fallback users are gone', rule: { userSync: { autoMapByEmail: false, userMappings: [], fallbackJiraAccountId: 'u3', fallbackFreshUserId: 99 } },
    expected: [['jiraUsers', 'features', 'Fallback Jira user'], ['freshAgents', 'features', 'Fallback Freshworks agent']] },
  { name: 'a transition field, a transition path and a resolve field are gone',
    rule: { jiraTransitionFields: [{ jiraStatus: 'Done', field: 'customfield_996', value: 'x' }], jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['Triage'] }],
      freshResolveFields: [{ field: 'cf_gone', value: 'x' }] },
    expected: [['jiraStatuses', 'statuses', 'Transition path to Done'], ['jiraFields', 'statuses', 'Transition field customfield_996 (Done)'],
      ['freshFields', 'statuses', 'Field on resolve / close cf_gone']] },
  { name: 'a Freshservice agent is not active', rule: { userSync: users(['u1', 7]) },
    change: (_jira, fresh) => { fresh['/api/v2/agents'] = { agents: [{ id: 7, active: false }] }; }, expected: [['freshAgents', 'features', 'User mapping 1 (u1 ⟷ 7)']] },
  { name: 'a Freshdesk agent is deactivated', platform: 'freshdesk', rule: { userSync: users(['u1', 7]) },
    change: (_jira, fresh) => { fresh['/api/v2/agents'] = [{ id: 7, deactivated: true }]; }, expected: [['freshAgents', 'features', 'User mapping 1 (u1 ⟷ 7)']] },
  { name: 'the group is gone', rule: { freshGroupId: 99 }, expected: [['freshGroups', 'general', 'Freshworks group']] },
  { name: 'the department is gone', rule: { freshDepartmentId: 99 }, expected: [['freshDepartments', 'general', 'Freshservice department']] },
  { name: 'the company is gone', platform: 'freshdesk', rule: { freshCompanyId: 99 }, expected: [['freshCompanies', 'general', 'Freshdesk company']] },
  { name: 'the workspace is gone', rule: { freshWorkspaceId: 99 }, expected: [['freshWorkspaces', 'general', 'Freshservice workspace']] },
  { name: 'the product is gone', platform: 'freshdesk', rule: { freshProductId: 999 }, expected: [['freshFields', 'general', 'Freshdesk product']] },
  { name: 'the ticket type is gone', rule: { freshTicketType: 'Problem' }, expected: [['freshFields', 'general', 'Ticket type']] }
];

for (const item of CASES) {
  test(`finding: ${item.name}`, async t => {
    const f = fixture(t, { platform: item.platform });
    item.change?.(f.jira, f.fresh);
    const result = await f.compare(item.rule);
    assert.deepEqual(found(result), item.expected);
    for (const finding of result.findings) {
      assert.equal(stateOf(result, finding.catalogue).status, 'CHECKED');
      assert.ok(finding.message && finding.action);
    }
  });
}

// --- No finding ---

test('rejected credentials: a 404 project and a field list without custom fields prove nothing, and Freshworks is still checked', async t => {
  const f = fixture(t);
  f.jira['/rest/api/3/myself'] = httpError(401);
  f.jira[PROJECT] = httpError(404);
  f.jira['/rest/api/3/field'] = [];
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(result.findings, []);
  for (const state of result.catalogues) assert.equal(state.status, state.catalogue.startsWith('jira') ? 'NOT_CHECKED' : 'CHECKED', state.catalogue);
  assert.equal(result.catalogues.filter(state => state.status === 'NOT_CHECKED').length, 6);
  assert.match(stateOf(result, 'jiraProject').reason!, /HTTP 401/);
  assert.deepEqual(f.paths('jira'), ['/rest/api/3/myself']);
  assert.equal(result.temporary, false);
});

test('API gateway: a 401 of /myself may be a missing scope, so the check goes on', async t => {
  const f = fixture(t, { jira: { cloudId: 'cloud-1' } });
  f.jira['/rest/api/3/myself'] = httpError(401);
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(result.findings, []);
  assert.ok(result.catalogues.every(state => state.status === 'CHECKED'));
});

test('API gateway: another failure of /myself stops the Jira reads', async t => {
  const f = fixture(t, { jira: { cloudId: 'cloud-1' } });
  f.jira['/rest/api/3/myself'] = httpError(403);
  const result = await f.compare(usedEverywhere);
  assert.equal(stateOf(result, 'jiraProject').status, 'NOT_CHECKED');
  assert.deepEqual(f.paths('jira'), ['/rest/api/3/myself']);
});

test('an empty list is not checked, never a finding', async t => {
  const f = fixture(t);
  f.jira[`${PROJECT}/statuses`] = [];
  f.jira['/rest/api/3/field'] = [];
  f.jira[CREATE_SCREEN] = { fields: [], total: 0 };
  f.jira['/rest/api/3/priority'] = [];
  f.jira['/rest/api/3/user/bulk'] = { values: [] };
  f.fresh['/api/v2/ticket_form_fields'] = { ticket_fields: [] };
  for (const name of ['agents', 'groups', 'departments', 'workspaces']) f.fresh[`/api/v2/${name}`] = { [name]: [] };
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(result.findings, []);
  for (const state of result.catalogues) assert.equal(state.status, state.catalogue === 'jiraProject' ? 'CHECKED' : 'NOT_CHECKED', state.catalogue);
  assert.equal(result.catalogues.length, 11);
});

test('a 403 is not checked', async t => {
  const f = fixture(t);
  f.jira['/rest/api/3/priority'] = httpError(403);
  f.fresh['/api/v2/agents'] = httpError(403);
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(result.findings, []);
  assert.deepEqual([stateOf(result, 'jiraPriorities').status, stateOf(result, 'freshAgents').status, stateOf(result, 'jiraUsers').status, stateOf(result, 'freshGroups').status],
    ['NOT_CHECKED', 'NOT_CHECKED', 'CHECKED', 'CHECKED']);
  assert.match(stateOf(result, 'freshAgents').reason!, /HTTP 403/);
  assert.equal(result.temporary, false);
});

test('a Freshdesk agent whose contact is not verified is fine', async t => {
  const f = fixture(t, { platform: 'freshdesk' });
  f.fresh['/api/v2/agents'] = [{ id: 7, deactivated: false, contact: { active: false } }];
  const result = await f.compare({ userSync: users(['u1', 7]) });
  assert.deepEqual([states(result).freshAgents, result.findings], ['CHECKED', []]);
});

test('built-in ticket attributes are not missing custom fields', async t => {
  const f = fixture(t);
  const result = await f.compare({
    fieldMappings: [{ jiraField: 'duedate', freshField: 'due_by', direction: 'BIDIRECTIONAL' }],
    triggerFilters: { freshFilters: [{ field: 'requester.email', operator: 'CONTAINS', value: '@' }, { field: 'is_escalated', operator: 'EQUALS', value: 'true' }] }
  });
  assert.deepEqual([states(result), result.findings], [{ jiraProject: 'CHECKED' }, []]);
});

test('a mapping switched off, or against the rule direction, is ignored', async t => {
  const f = fixture(t);
  const gone = { jiraField: 'customfield_999', freshField: 'custom_fields.cf_gone' };
  const result = await f.compare({ direction: 'JIRA_TO_FRESH', fieldMappings: [
    { ...gone, direction: 'BIDIRECTIONAL', syncOnCreate: false, syncOnUpdate: false },
    { ...gone, direction: 'FRESH_TO_JIRA' }
  ] });
  assert.deepEqual([states(result), result.findings], [{ jiraProject: 'CHECKED' }, []]);
});

test('conditions of field rows: their fields are checked, and a row behind one with a condition is used too', async t => {
  const f = fixture(t);
  const met = (field: string) => [{ field, operator: 'EQUALS' as const, value: 'x' }];
  const result = await f.compare({ fieldMappings: [
    { jiraField: 'summary', freshField: 'custom_fields.cf_note', direction: 'BIDIRECTIONAL', condition: { jiraFilters: met('customfield_990'), freshFilters: met('cf_gone') } },
    { jiraField: 'customfield_991', freshField: 'cf_note', direction: 'JIRA_TO_FRESH', condition: { jiraFilters: [{ match: 'ANY', conditions: met('customfield_992') }] } },
    { jiraField: 'customfield_993', freshField: 'cf_note', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_994', freshField: 'cf_note', direction: 'JIRA_TO_FRESH', condition: { jiraFilters: met('customfield_995') } }
  ] });
  const first = 'Field row 1 (summary ⟷ custom_fields.cf_note)', second = 'Field row 2 (customfield_991 ⟷ cf_note)';
  assert.deepEqual(found(result), [
    ['jiraFields', 'fields', `${first}, condition on customfield_990`], ['jiraFields', 'fields', second], ['jiraFields', 'fields', `${second}, condition on customfield_992`],
    ['jiraFields', 'fields', 'Field row 3 (customfield_993 ⟷ cf_note)'], ['freshFields', 'fields', `${first}, condition on cf_gone`]
  ]);
});

test('a missing sub-task type matters only when sub-tasks are created in Jira', async t => {
  const f = fixture(t);
  const subtaskSync = { enabled: true, jiraSubtaskTypeName: 'Child' };
  assert.deepEqual((await f.compare({ direction: 'JIRA_TO_FRESH', subtaskSync })).findings, []);
  assert.deepEqual((await f.compare({ subtaskSync: { ...subtaskSync, direction: 'JIRA_TO_FRESH' } })).findings, []);
});

test('status rows are ignored when a field mapping owns the status', async t => {
  const f = fixture(t);
  const result = await f.compare({ statusMappings: [{ jiraStatus: 'Gone', freshStatus: 99 }],
    fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL' }] });
  assert.deepEqual([states(result), result.findings], [{ jiraProject: 'CHECKED' }, []]);
});

// A finding makes an operator edit a rule, so what the engine only reads, or never uses, must not be one.
const retired = { valueMapping: [option('Low', 'low'), option('Retired', 'low')] };
const UNUSED_OR_READ: Array<{ name: string; rule: Partial<IntegrationRule>; platform?: 'freshdesk'; change?: Case['change'] }> = [
  { name: 'a user who left, mapped to an agent an earlier row gives to somebody else', rule: { userSync: users(['u1', 7], ['uOld', 7]) },
    change: jira => { jira['/rest/api/3/user/bulk'] = { values: [{ accountId: 'u1', active: true }, { accountId: 'uOld', active: false }] }; } },
  { name: 'a deactivated agent of a second row of one Jira user', rule: { userSync: users(['u1', 7], ['u1', 6]) },
    change: (_jira, fresh) => { fresh['/api/v2/agents'] = { agents: [{ id: 7, active: true }, { id: 6, active: false }] }; } },
  { name: 'a disabled option that is only read, one-way', rule: { fieldMappings: [{ jiraField: 'customfield_100', freshField: 'cf_severity', direction: 'JIRA_TO_FRESH', ...retired }] } },
  { name: 'a disabled option whose Freshworks value an earlier row writes back', rule: { fieldMappings: [{ jiraField: 'customfield_100', freshField: 'cf_severity', direction: 'BIDIRECTIONAL', ...retired }] } },
  { name: 'options of a property of the status', rule: { fieldMappings: [
    { jiraField: 'status.statusCategory.key', freshField: 'cf_severity', direction: 'JIRA_TO_FRESH', valueMapping: [option('indeterminate', 'low')] },
    { jiraField: 'fields.status.id', freshField: 'cf_note', direction: 'JIRA_TO_FRESH', valueMapping: [option('10001', 'x')] }] } },
  { name: 'a Freshworks filter of a rule that only reads Jira', rule: { direction: 'JIRA_TO_FRESH', triggerFilters: { freshFilters: [{ field: 'cf_gone', operator: 'EQUALS', value: 'x' }] } } },
  { name: 'a Jira filter of a rule that only reads Freshworks', rule: { direction: 'FRESH_TO_JIRA', triggerFilters: { jiraFilters: [{ field: 'customfield_999', operator: 'EQUALS', value: 'x' }] } } },
  { name: 'the company of a rule that takes no tickets', platform: 'freshdesk', rule: { direction: 'JIRA_TO_FRESH', freshCompanyId: 99 } },
  { name: 'the Jira status of a creation default that moves nothing', rule: { direction: 'JIRA_TO_FRESH', statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 5 }] } },
  { name: 'the fallback users when a mapping owns the assignee', rule: { userSync: { autoMapByEmail: false, userMappings: [], fallbackJiraAccountId: 'u3', fallbackFreshUserId: 99 },
    fieldMappings: [{ jiraField: 'assignee', freshField: 'responder_id', direction: 'BIDIRECTIONAL', syncOnCreate: false, syncOnUpdate: false }] } },
  { name: 'a field row behind another row into the same field', rule: { direction: 'JIRA_TO_FRESH', fieldMappings: [
    { jiraField: 'summary', freshField: 'cf_note', direction: 'JIRA_TO_FRESH' }, { jiraField: 'customfield_999', freshField: 'custom_fields.cf_note', direction: 'JIRA_TO_FRESH' }] } },
  { name: 'a status row behind another row for the same Jira status', rule: { direction: 'JIRA_TO_FRESH', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'open', freshStatus: 9 }] } },
  { name: 'a priority row behind another row for the same code', rule: { direction: 'FRESH_TO_JIRA', priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Gone', freshPriority: 3 }] } },
  { name: 'a priority outside the scheme of the project that is only read', rule: { direction: 'JIRA_TO_FRESH', priorityMappings: [{ jiraPriority: 'Trivial', freshPriority: 1 }] } },
  { name: 'an assignee option that is the e-mail of a mapped user', rule: { userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'u1', freshUserId: 7, freshEmail: 'a@example.invalid' }] },
    fieldMappings: [{ jiraField: 'assignee', freshField: 'cf_severity', direction: 'FRESH_TO_JIRA', valueMapping: [option('a@example.invalid', 'low')] }] } },
  { name: 'a built-in ticket attribute written with custom_fields.', rule: { triggerFilters: { freshFilters: [{ field: 'custom_fields.due_by', operator: 'IS_EMPTY', value: '' }] } } },
  { name: 'a group of another workspace when a mapping sets the workspace', rule: { freshWorkspaceId: 13, fieldMappings: [
    { jiraField: 'summary', freshField: 'workspace_id', direction: 'JIRA_TO_FRESH' }, { jiraField: 'summary', freshField: 'group_id', direction: 'JIRA_TO_FRESH', valueMapping: [option('a', 'Other (ID: 77)')] }] } }
];
for (const item of UNUSED_OR_READ) {
  test(`no finding: ${item.name}`, async t => {
    const f = fixture(t, { platform: item.platform });
    item.change?.(f.jira, f.fresh);
    assert.deepEqual(found(await f.compare(item.rule)), []);
  });
}

test('a deleted option that is only read is a finding: a renamed one no longer matches its row', async t => {
  const f = fixture(t);
  const result = await f.compare({ fieldMappings: [{ jiraField: 'customfield_100', freshField: 'cf_severity', direction: 'JIRA_TO_FRESH', valueMapping: [option('Gone', 'low')] }] });
  assert.deepEqual(found(result).map(([catalogue]) => catalogue), ['jiraOptions']);
});

test('the advice for a creation default that also moves issues is to keep its row', async t => {
  const f = fixture(t);
  const result = await f.compare({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }] });
  assert.deepEqual(found(result), [['jiraStatuses', 'statuses', 'Status row 1 (To Do ⟷ 2)']]);
  assert.match(result.findings[0].action, /keep the row/);
});

test('option rows of fields without choices are fine', async t => {
  const f = fixture(t);
  f.jira[CREATE_SCREEN] = { total: 1, fields: [{ fieldId: 'customfield_100', name: 'Note', schema: { type: 'string' } }] };
  const result = await f.compare({ fieldMappings: [{ jiraField: 'customfield_100', freshField: 'custom_fields.cf_note', direction: 'BIDIRECTIONAL',
    valueMapping: [option('anything', 'at all')] }] });
  assert.deepEqual(result.findings, []);
  assert.deepEqual([states(result).jiraOptions, states(result).freshFields], ['CHECKED', 'CHECKED']);
});

// --- Bounds ---

/** A list that gives 30 entries per page whatever was asked: ids from 1 upwards, `extra` overriding single ones. */
const pages = (name: string, extra: Record<number, object> = {}, last = Infinity) => (params: Record<string, any>) => {
  const page = Math.min(params.page, last);
  return { [name]: Array.from({ length: 30 }, (_, i) => (page - 1) * 30 + i + 1).map(id => ({ id, active: true, ...extra[id] })) };
};

test('short pages are read on until the wanted id is seen', async t => {
  const f = fixture(t);
  f.fresh['/api/v2/agents'] = pages('agents');
  const result = await f.compare({ userSync: users(['u1', 75]), direction: 'JIRA_TO_FRESH' });
  assert.deepEqual([states(result).freshAgents, result.findings], ['CHECKED', []]);
  assert.deepEqual(f.sent.filter(request => request.path === '/api/v2/agents').map(request => [request.params.page, request.params.per_page]), [[1, 100], [2, 100], [3, 100]]);
});

test('reading stops as soon as every wanted id was seen', async t => {
  const f = fixture(t);
  f.fresh['/api/v2/groups'] = pages('groups');
  await f.compare({ freshGroupId: 11 });
  assert.deepEqual(f.paths('fresh'), ['/api/v2/groups']);
});

test('a list that repeats its page ends, and the id it never showed is missing', async t => {
  const f = fixture(t);
  f.fresh['/api/v2/groups'] = pages('groups', {}, 1);
  const result = await f.compare({ freshGroupId: 999 });
  assert.deepEqual(found(result), [['freshGroups', 'general', 'Freshworks group']]);
  assert.equal(f.paths('fresh').length, 2);
});

test('the page limit leaves the unseen setting open and keeps what was seen', async t => {
  const f = fixture(t);
  f.fresh['/api/v2/agents'] = pages('agents', { 5: { active: false } });
  const result = await f.compare({ userSync: users(['u1', 5], ['u2', 999999]), direction: 'JIRA_TO_FRESH' });
  assert.equal(f.paths('fresh').length, MAX_PAGES);
  assert.equal(states(result).freshAgents, 'PARTIAL');
  assert.match(stateOf(result, 'freshAgents').reason!, /User mapping 2 \(u2 ⟷ 999999\)/);
  assert.doesNotMatch(stateOf(result, 'freshAgents').reason!, /User mapping 1/);
  assert.deepEqual(found(result), [['freshAgents', 'features', 'User mapping 1 (u1 ⟷ 5)']]);
});

test('the request limit leaves the rest not checked and is never exceeded', async t => {
  const f = fixture(t);
  const result = await f.compare(usedEverywhere, { maxRequests: 3 });
  assert.equal(f.sent.length, 3);
  assert.equal(result.requests, 3);
  assert.deepEqual([stateOf(result, 'jiraStatuses').status, stateOf(result, 'jiraFields').status, stateOf(result, 'freshGroups').status], ['CHECKED', 'NOT_CHECKED', 'NOT_CHECKED']);
  assert.match(stateOf(result, 'freshGroups').reason!, /limit of 3 requests/);
  assert.deepEqual(result.findings, []);
});

test('endless lists stop at the default request limit', async t => {
  const f = fixture(t);
  for (const name of ['agents', 'groups', 'departments', 'workspaces']) f.fresh[`/api/v2/${name}`] = pages(name);
  const result = await f.compare({ userSync: users(['u1', 999999]), freshGroupId: 999999, freshDepartmentId: 999999, freshWorkspaceId: 999999 });
  assert.equal(f.sent.length, MAX_REQUESTS);
  assert.equal(result.requests, MAX_REQUESTS);
});

test('the time limit ends the request in flight and sends no other', async t => {
  const f = fixture(t);
  f.jira[PROJECT] = hang;
  const result = await f.compare(usedEverywhere, { deadlineMs: 5 });
  assert.ok(result.catalogues.every(state => state.status === 'NOT_CHECKED'));
  assert.deepEqual([result.findings, result.temporary], [[], true]);
  assert.equal(f.sent.length, 2);
});

test('a site that is already paused is not asked', async t => {
  const f = fixture(t);
  f.rateLimitPause.pause(f.ids.freshConnectionId, 60);
  const result = await f.compare(usedEverywhere);
  assert.deepEqual(f.paths('fresh'), []);
  for (const state of result.catalogues) assert.equal(state.status, state.catalogue.startsWith('fresh') ? 'NOT_CHECKED' : 'CHECKED', state.catalogue);
  assert.deepEqual([result.findings, result.temporary], [[], true]);
});

test('a 429 pauses its site and ends its reads, while the other site is checked', async t => {
  const f = fixture(t);
  f.jira['/rest/api/3/field'] = httpError(429, { 'retry-after': '30' });
  const result = await f.compare(usedEverywhere);
  assert.equal(f.rateLimitPause.remainingMs(f.ids.jiraConnectionId), 30_000);
  assert.equal(f.rateLimitPause.remainingMs(f.ids.freshConnectionId), 0);
  assert.equal(f.paths('jira').at(-1), '/rest/api/3/field');
  for (const state of result.catalogues) {
    assert.equal(state.status, ['jiraFields', 'jiraOptions', 'jiraPriorities', 'jiraUsers'].includes(state.catalogue) ? 'NOT_CHECKED' : 'CHECKED', state.catalogue);
  }
  assert.equal(result.temporary, true);
});

test('an outage ends the reads of its site only, without pausing it', async t => {
  const f = fixture(t);
  f.jira['/rest/api/3/field'] = httpError(503);
  const result = await f.compare(usedEverywhere);
  assert.equal(f.paths('jira').at(-1), '/rest/api/3/field');
  assert.equal(f.rateLimitPause.remainingMs(f.ids.jiraConnectionId), 0);
  assert.deepEqual([states(result).jiraPriorities, states(result).jiraUsers, states(result).freshAgents, result.temporary], ['NOT_CHECKED', 'NOT_CHECKED', 'CHECKED', true]);
});

test('an answer over the size limit skips only its own list, and is not tried again within the hour', async t => {
  const f = fixture(t);
  const server = http.createServer((request, response) => {
    const path = request.url!.split('?')[0]!;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(path === '/rest/api/3/field' ? [{ id: 'x'.repeat(6 * 1024 * 1024) }] : f.jira[path]));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // The real client: the limit and the text of its error are those of axios.
  const jira = new JiraClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, email: 'e', apiToken: 't' });
  const result = await f.compare(usedEverywhere, { syncEngine: { ...f.deps.syncEngine, jiraClientFor: () => jira } });
  assert.deepEqual(result.catalogues.filter(state => state.status !== 'CHECKED').map(state => [state.catalogue, state.reason]),
    [['jiraFields', 'The answer is too large for a check, so this list was not read.']]);
  assert.deepEqual([result.findings, result.temporary], [[], false]);
});

test('a failure without an HTTP status: only a missing answer ends the reads of the site and is temporary', async t => {
  for (const [code, temporary] of [['ECONNRESET', true], ['ECONNABORTED', true], ['EHOSTUNREACH', true], ['CERT_HAS_EXPIRED', false], [undefined, false]] as const) {
    const f = fixture(t);
    f.jira['/rest/api/3/field'] = Object.assign(new Error('SECRET-PROVIDER-TEXT'), { code });
    const result = await f.compare(usedEverywhere);
    assert.deepEqual([states(result).jiraFields, states(result).jiraUsers, result.temporary], ['NOT_CHECKED', temporary ? 'NOT_CHECKED' : 'CHECKED', temporary], code);
    assert.match(stateOf(result, 'jiraFields').reason!, temporary ? /did not answer in time/ : /unexpected error/, code);
  }
});

test('written priorities need the create screen: without the field only the site is compared, unread nothing is', async t => {
  const f = fixture(t);
  const rule: Partial<IntegrationRule> = { priorityMappings: [{ jiraPriority: 'Trivial', freshPriority: 1 }, { jiraPriority: 'Gone', freshPriority: 2 }] };
  f.jira[CREATE_SCREEN] = { total: 1, fields: [{ fieldId: 'summary', schema: { type: 'string' } }] };
  const open = await f.compare(rule);
  assert.deepEqual(found(open), [['jiraPriorities', 'priorities', 'Priority row 2 (Gone ⟷ 2)']]);
  assert.equal(stateOf(open, 'jiraPriorities').status, 'PARTIAL');
  assert.match(stateOf(open, 'jiraPriorities').reason!, /create screen of Task/);
  f.jira[CREATE_SCREEN] = httpError(403);
  const unread = await f.compare(rule);
  assert.deepEqual([unread.findings, stateOf(unread, 'jiraPriorities').status], [[], 'NOT_CHECKED']);
});

test('options and priorities share one read of the create screen', async t => {
  const f = fixture(t);
  await f.compare(usedEverywhere);
  assert.equal(f.paths('jira').filter(path => path === CREATE_SCREEN).length, 1);
});

test('reasons never carry the provider text', async t => {
  for (const failure of [401, 403, 404, 418, 429, 500, null]) {
    const f = fixture(t);
    const error = failure === null ? new Error('SECRET-PROVIDER-TEXT') : httpError(failure);
    f.jira['/rest/api/3/priority'] = error;
    for (const path of ['/api/v2/ticket_form_fields', '/api/v2/ticket_fields']) f.fresh[path] = error;
    const result = await f.compare(usedEverywhere);
    assert.deepEqual([states(result).jiraPriorities, states(result).freshFields], ['NOT_CHECKED', 'NOT_CHECKED'], String(failure));
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  }
});

// --- Service ---

/** A saved rule whose one finding is a priority Jira does not have. */
const drifted: Partial<IntegrationRule> = { priorityMappings: [{ jiraPriority: 'Blocker', freshPriority: 4 }] };

const stored = (f: ReturnType<typeof fixture>, id = 'rule-1') => f.db.listMetadataChecks().get(id);
const inbox = (f: ReturnType<typeof fixture>) => {
  const report = buildHealthReport(f.db, new BackupService(f.db), undefined, f.now());
  return { problems: report.problems.filter(problem => problem.area === 'metadata'), items: inboxDetails(f.db, report, f.now()).items.metadata };
};
/** A later save of a connection: SQLite's updated_at keeps whole seconds. */
const touch = (f: ReturnType<typeof fixture>, id: string) => raw(f.db).prepare("UPDATE connections SET updated_at = datetime(updated_at, '+1 second') WHERE id = ?").run(id);

test('a result is stored and read back; health, the Inbox and metadataItems show it', async t => {
  const f = fixture(t);
  f.save(drifted);
  const service = f.service();
  assert.deepEqual(service.view('rule-1'), { check: null, current: false, running: false });
  const response = await service.check('rule-1');
  assert.deepEqual([response.current, response.running, response.check!.checkedAt, response.check!.requests], [true, false, new Date(START).toISOString(), 3]);
  assert.deepEqual(response.check!.findings.map(finding => finding.setting), ['Priority row 1 (Blocker ⟷ 4)']);
  assert.deepEqual(stored(f)!.check, response.check);
  const { problems, items } = inbox(f);
  assert.deepEqual(problems.map(problem => problem.message), ['Rule "Rule one": 1 setting names something Jira or Freshworks no longer has']);
  assert.deepEqual(items.map(item => [item.integrationId, item.integrationName, item.findings.length, item.incomplete.length]), [['rule-1', 'Rule one', 1, 0]]);
  assert.deepEqual(metadataItems(f.db, f.db.listIntegrations().rules), items);
});

test('a failed read keeps the earlier findings and their time; a complete read without the problem drops them', async t => {
  const f = fixture(t);
  f.save(drifted);
  const service = f.service();
  const first = new Date(START).toISOString();
  await service.check('rule-1');
  f.jira['/rest/api/3/priority'] = httpError(403);
  for (let round = 0; round < 2; round++) {
    f.advance(1000);
    const { check } = await service.check('rule-1');
    const priorities = check!.catalogues.find(state => state.catalogue === 'jiraPriorities')!;
    assert.deepEqual([priorities.status, priorities.readAt, check!.findings.length], ['NOT_CHECKED', first, 1]);
    assert.notEqual(check!.checkedAt, first);
  }
  assert.equal(inbox(f).items[0]!.incomplete[0]!.catalogue, 'jiraPriorities');
  f.jira['/rest/api/3/priority'] = [{ id: '4', name: 'Blocker' }];
  f.jira[CREATE_SCREEN] = { total: 1, fields: [{ fieldId: 'priority', allowedValues: [{ id: '4', name: 'Blocker' }] }] };
  f.advance(1000);
  const { check } = await service.check('rule-1');
  assert.deepEqual(check!.findings, []);
  assert.deepEqual(inbox(f), { problems: [], items: [] });
});

for (const [name, change] of [
  ['a rule save', (f: ReturnType<typeof fixture>) => f.save({ ...drifted, name: 'Renamed' })],
  ['a Jira connection save', (f: ReturnType<typeof fixture>) => touch(f, f.ids.jiraConnectionId)],
  ['a Freshworks connection save', (f: ReturnType<typeof fixture>) => touch(f, f.ids.freshConnectionId)]
] as const) {
  test(`${name} makes the result not current and the rule due at once`, async t => {
    const f = fixture(t);
    f.save(drifted);
    const service = f.service();
    await service.check('rule-1');
    assert.equal(await service.runDue(), null);
    change(f);
    assert.equal(service.view('rule-1').current, false);
    assert.deepEqual(inbox(f), { problems: [], items: [] });
    assert.equal(await service.runDue(), 'rule-1');
    assert.equal(service.view('rule-1').current, true);
  });
}

test('findings of before a change are not carried over', async t => {
  const f = fixture(t);
  f.save(drifted);
  const service = f.service();
  await service.check('rule-1');
  f.save({ ...drifted, name: 'Renamed' });
  f.jira['/rest/api/3/priority'] = httpError(403);
  const { check } = await service.check('rule-1');
  assert.deepEqual(check!.findings, []);
  assert.equal(check!.catalogues.find(state => state.catalogue === 'jiraPriorities')!.readAt, null);
});

test('a change during the check stores nothing and leaves the rule due', async t => {
  const f = fixture(t);
  f.save(drifted);
  let version = 0;
  f.jira['/rest/api/3/priority'] = () => { f.save({ ...drifted, name: `Renamed ${++version}` }); return []; };
  const service = f.service();
  await assert.rejects(service.check('rule-1'), { statusCode: 409, message: /changed during the check/ });
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(stored(f), undefined);
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(version, 3);
});

test('one check of a rule at a time, and no automatic one beside it', async t => {
  const f = fixture(t);
  f.save(drifted);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.jira['/rest/api/3/myself'] = async () => { await gate; return {}; };
  const service = f.service();
  const first = service.check('rule-1');
  assert.equal(service.view('rule-1').running, true);
  await assert.rejects(service.check('rule-1'), { statusCode: 409, message: /already running/ });
  assert.equal(await service.runDue(), null);
  release();
  assert.equal((await first).current, true);
  assert.equal(service.view('rule-1').running, false);
});

test('checks of two rules never read one connection at the same time', async t => {
  const f = fixture(t);
  f.save(drifted);
  f.save({ ...drifted, id: 'rule-2', name: 'Rule two' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.jira['/rest/api/3/myself'] = async () => { await gate; return {}; };
  const service = f.service();
  const first = service.check('rule-1');
  await assert.rejects(service.check('rule-2'), { statusCode: 409, message: /same connection/ });
  assert.equal(service.view('rule-1').running, true);
  release();
  await first;
  assert.equal((await service.check('rule-2')).current, true);
});

test('a rule that does not exist or has no connection cannot be checked', async t => {
  const f = fixture(t);
  f.save({ jiraConnectionId: null });
  const service = f.service();
  await assert.rejects(service.check('nothing'), { statusCode: 404 });
  await assert.rejects(service.check('rule-1'), { statusCode: 409, message: /needs a Jira and a Freshworks connection/ });
  assert.equal(await service.runDue(), null);
  assert.deepEqual(f.sent, []);
});

test('the next check is a day later, or an hour after a temporary failure', async t => {
  const f = fixture(t);
  f.save(drifted);
  const service = f.service();
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(stored(f)!.nextCheckAt, new Date(START + CHECK_INTERVAL_MS).toISOString());
  f.advance(CHECK_INTERVAL_MS - 1);
  assert.equal(await service.runDue(), null);
  f.advance(1);
  f.jira['/rest/api/3/priority'] = httpError(503);
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(stored(f)!.nextCheckAt, new Date(f.now() + RETRY_INTERVAL_MS).toISOString());
  f.advance(RETRY_INTERVAL_MS - 1);
  assert.equal(await service.runDue(), null);
  f.advance(1);
  assert.equal(await service.runDue(), 'rule-1');
});

test('one rule per call: a never checked one first, then the longest due', async t => {
  const f = fixture(t);
  f.save();
  const service = f.service();
  await service.check('rule-1');
  f.save({ id: 'rule-2' });
  assert.equal(await service.runDue(), 'rule-2');
  assert.equal(await service.runDue(), null);
  f.advance(1000);
  await service.check('rule-1');
  f.advance(CHECK_INTERVAL_MS);
  assert.equal(await service.runDue(), 'rule-2');
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(await service.runDue(), null);
});

test('no automatic check of a disabled rule, outside the schedule, of a paused site or during maintenance', async t => {
  const f = fixture(t);
  let paused = false;
  const service = f.service({ isPaused: () => paused });
  f.save({ enabled: false });
  assert.equal(await service.runDue(), null);
  f.save({ workingDays: [0] });
  assert.equal(await service.runDue(), null);
  f.save();
  paused = true;
  assert.equal(await service.runDue(), null);
  paused = false;
  for (const id of [f.ids.jiraConnectionId, f.ids.freshConnectionId]) {
    f.rateLimitPause.pause(id, 60);
    assert.equal(await service.runDue(), null);
    f.advance(61_000);
  }
  assert.deepEqual(f.sent, []);
  assert.equal(await service.runDue(), 'rule-1');
});

test('an unreadable connection is tried again after an hour, or at once after the connection changed', async t => {
  const f = fixture(t);
  f.save();
  raw(f.db).prepare("UPDATE connections SET config = 'SECRET-CONFIG' WHERE id = ?").run(f.ids.jiraConnectionId);
  const service = f.service();
  await assert.rejects(service.check('rule-1'), (error: any) => error.statusCode === 409 && /cannot be read/.test(error.message) && !/SECRET/.test(error.message));
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(await service.runDue(), null);
  f.advance(RETRY_INTERVAL_MS);
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(await service.runDue(), null);
  touch(f, f.ids.jiraConnectionId);
  assert.equal(await service.runDue(), 'rule-1');
  assert.deepEqual([stored(f), f.sent], [undefined, []]);
});

test('an unexpected error of an automatic check is thrown once and the rule left alone for an hour', async t => {
  const f = fixture(t);
  f.save();
  let calls = 0;
  const service = f.service({ syncEngine: { jiraClientFor: () => { calls++; throw new Error('boom'); } } as any });
  await assert.rejects(service.runDue(), /boom/);
  assert.equal(await service.runDue(), null);
  assert.equal(service.view('rule-1').running, false);
  f.advance(RETRY_INTERVAL_MS);
  await assert.rejects(service.runDue(), /boom/);
  assert.equal(calls, 2);
});

test('stop() ends a hanging request, waits for the check and stores nothing', async t => {
  const f = fixture(t);
  f.save(drifted);
  f.jira['/rest/api/3/myself'] = hang;
  const service = f.service();
  const running = service.runDue();
  await service.stop();
  assert.equal(service.view('rule-1').running, false);
  assert.equal(await running, 'rule-1');
  assert.equal(stored(f), undefined);
  assert.equal(f.sent.length, 1);
  assert.equal(await service.runDue(), null);
});

test('deleting a rule removes its stored check', async t => {
  const f = fixture(t);
  f.save(drifted);
  await f.service().check('rule-1');
  const rows = () => raw(f.db).prepare('SELECT COUNT(*) AS n FROM rule_metadata_checks').get().n;
  assert.equal(rows(), 1);
  f.db.deleteIntegration('rule-1');
  assert.equal(rows(), 0);
});

test('a stored result that cannot be parsed counts as none', async t => {
  const f = fixture(t);
  f.save(drifted);
  const service = f.service();
  await service.check('rule-1');
  raw(f.db).prepare("UPDATE rule_metadata_checks SET result = '{'").run();
  assert.deepEqual(service.view('rule-1'), { check: null, current: false, running: false });
  assert.deepEqual(inbox(f), { problems: [], items: [] });
  assert.equal(await service.runDue(), 'rule-1');
  assert.equal(service.view('rule-1').check!.findings.length, 1);
});
