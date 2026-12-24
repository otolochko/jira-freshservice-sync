import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { normalizeFreshPayload } from '../services/freshservice/freshPayload.js';
import { applyValueMapping, extractFieldValue, extractIdAndLabel, findValueMappingEntry, locateFieldValue, mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { resolveFreshToJiraValues, resolveJiraToFreshValues } from '../services/sync/ruleMapping.js';
import { resolveFreshPriorityToJira, resolveFreshStatusToJira, resolveJiraPriorityToFresh, resolveJiraStatusToFresh } from '../services/sync/statusPriorityMapping.js';
import { resolveFreshAgentToJiraUser, resolveFreshValueToJiraAccount, resolveJiraUserToFreshAgent, resolveJiraUserToFreshAgentStrict } from '../services/sync/userMapping.js';
import { currentTrace, runTraced, TRACE_HEAD_BUDGET, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { addConnections, addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { FieldMapping, IntegrationRule, TraceLine, ValueMapping } from '../types/index.js';

/** Debug-trace lines of field mapping, status, priority and user resolution, and payload normalization (JFSHD-212). */

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}

const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const find = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));
const dataOf = (line: TraceLine | undefined): any => line?.data;

/** Runs `fn` in a trace session and returns its result and the finished trace. */
async function traced<T>(fn: () => T | Promise<T>): Promise<{ result: T; trace: FinishedTrace }> {
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r1' }, async () => fn());
  assert.equal(traces.length, 1);
  return { result, trace: traces[0] };
}

const rule = (over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, createdAt: '', updatedAt: '', ...over
});

/* ---------- The decision helpers as they were before their trace siblings, kept here as the reference. ---------- */

function referenceValueMatches(valStr: string, targetStr: string): boolean {
  if (valStr === undefined || valStr === null || targetStr === undefined || targetStr === null) return false;
  const v = String(valStr).trim().toLowerCase();
  const t = String(targetStr).trim().toLowerCase();
  if (v === t) return true;
  const targetParsed = extractIdAndLabel(targetStr);
  if (targetParsed.id && targetParsed.id.toLowerCase() === v) return true;
  if (targetParsed.label && targetParsed.label.toLowerCase() === v) return true;
  const valParsed = extractIdAndLabel(valStr);
  if (valParsed.id && valParsed.id.toLowerCase() === t) return true;
  if (valParsed.label && valParsed.label.toLowerCase() === t) return true;
  return false;
}

function referenceApplyValueMapping(val: any, valueMappings: ValueMapping[], direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): any {
  if (val === undefined || val === null || val === '') return val;
  const valStr = String(val);
  for (const m of valueMappings) {
    const fromMatches = referenceValueMatches(valStr, m.from);
    const toMatches = referenceValueMatches(valStr, m.to);
    if (!fromMatches && !toMatches) continue;
    const fromHasId = Boolean(extractIdAndLabel(m.from).id);
    const toHasId = Boolean(extractIdAndLabel(m.to).id);
    if (direction === 'JIRA_TO_FRESH') {
      if (toHasId) return m.to;
      if (fromHasId) return m.from;
      if (fromMatches) return m.to;
    } else {
      if (toHasId) return m.from;
      if (fromHasId) return m.to;
      if (toMatches) return m.from;
    }
  }
  return val;
}

function referenceExtractFieldValue(data: any, fieldKey: string): any {
  if (!data || typeof data !== 'object') return undefined;
  const parts = fieldKey.split('.');
  if (parts.length > 1) {
    const read = (root: any) => parts.reduce((value: any, part: string) => value == null ? undefined : value[part], root);
    for (const root of [data, data.fields, data.custom_fields]) {
      const value = read(root);
      if (value !== undefined) return value;
    }
    if (parts[0] === 'fields' || parts[0] === 'custom_fields') {
      const value = parts.slice(1).reduce((item: any, part: string) => item == null ? undefined : item[part], data);
      if (value !== undefined) return value;
    }
  }
  if (data[fieldKey] !== undefined) return data[fieldKey];
  if (data.fields && typeof data.fields === 'object' && data.fields[fieldKey] !== undefined) return data.fields[fieldKey];
  if (data.custom_fields && typeof data.custom_fields === 'object' && data.custom_fields[fieldKey] !== undefined) return data.custom_fields[fieldKey];
  const lowerKey = fieldKey.toLowerCase();
  for (const [k, v] of Object.entries(data)) if (k.toLowerCase() === lowerKey) return v;
  if (data.fields && typeof data.fields === 'object') for (const [k, v] of Object.entries(data.fields)) if (k.toLowerCase() === lowerKey) return v;
  if (data.custom_fields && typeof data.custom_fields === 'object') for (const [k, v] of Object.entries(data.custom_fields)) if (k.toLowerCase() === lowerKey) return v;
  return undefined;
}

test('findValueMappingEntry and applyValueMapping decide exactly like the previous applyValueMapping', () => {
  const tables: ValueMapping[][] = [
    [],
    [{ from: 'Gold', to: 'Platinum' }],
    [{ from: 'Gold', to: 'Platinum' }, { from: 'Silver', to: 'Bronze' }],
    [{ from: 'Gold (ID: 10257)', to: 'Platinum' }, { from: 'Gold', to: 'Other' }],
    [{ from: 'Gold', to: 'Platinum (ID: 7)' }],
    // The first entry matches on the Fresh side only: Jira -> Freshworks returns nothing for it and goes on.
    [{ from: 'X', to: 'gold' }, { from: 'Gold', to: 'Second' }],
    [{ from: 'A (ID: 1)', to: 'B (ID: 2)' }, { from: 'a', to: 'c' }],
    [{ from: '', to: '' }, { from: '3', to: '4' }]
  ];
  const values: unknown[] = [undefined, null, '', 'Gold', ' gold ', 'GOLD', 'Platinum', '10257', '7', 'Gold (ID: 10257)', 'Silver', 'Bronze', 'X',
    'gold', 'A', '1', '2', 'B', 'c', 3, '3', 4, 0, true, 'nothing'];
  for (const table of tables) {
    for (const value of values) {
      for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
        const reference = referenceApplyValueMapping(value, table, direction);
        assert.deepEqual(applyValueMapping(value, table, direction), reference, `${JSON.stringify(value)} ${direction} ${JSON.stringify(table)}`);
        const found = findValueMappingEntry(value, table, direction);
        assert.deepEqual(found ? found.value : value, reference);
        if (found) {
          assert.equal(found.entry, table[found.index]);
          assert.equal(found.value, found.entry[found.returned]);
        }
      }
    }
  }
  const skipFirst = findValueMappingEntry('gold', [{ from: 'X', to: 'gold' }, { from: 'Gold', to: 'Second' }], 'JIRA_TO_FRESH');
  assert.deepEqual({ index: skipFirst?.index, returned: skipFirst?.returned, fromMatches: skipFirst?.fromMatches, toMatches: skipFirst?.toMatches },
    { index: 1, returned: 'to', fromMatches: true, toMatches: false });
  const back = findValueMappingEntry('gold', [{ from: 'X', to: 'gold' }], 'FRESH_TO_JIRA');
  assert.deepEqual({ index: back?.index, returned: back?.returned, value: back?.value }, { index: 0, returned: 'from', value: 'X' });
});

test('locateFieldValue and extractFieldValue find exactly what the previous extractFieldValue found, and name where', () => {
  const issue = { key: 'P-1', fields: { summary: 'S', customfield_100: 'HW', Customfield_200: 'upper', status: { name: 'Open' }, nul: null } };
  const ticket = { id: 5, subject: 'T', status: 2, custom_fields: { cf_x: 'X', CF_Upper: 'U', nested: { a: 1 } }, Mixed: 'm' };
  const fields = { summary: 'S', customfield_100: 'HW', status: { name: 'Open' }, priority: null };
  const keys = ['summary', 'key', 'customfield_100', 'CUSTOMFIELD_100', 'customfield_200', 'fields.customfield_100', 'fields.status.name', 'status.name',
    'custom_fields.cf_x', 'cf_x', 'CF_X', 'cf_upper', 'nested.a', 'custom_fields.nested.a', 'mixed', 'missing', 'fields.missing', 'priority', 'nul', 'priority.name'];
  for (const data of [issue, ticket, fields, null, undefined, 'text', 7]) {
    for (const key of keys) {
      const reference = referenceExtractFieldValue(data, key);
      assert.deepEqual(extractFieldValue(data, key), reference, `${JSON.stringify(data)} ${key}`);
      const located = locateFieldValue(data, key);
      assert.deepEqual(located.value, reference);
      assert.equal(located.path === undefined, reference === undefined, `${key}: a path exactly when a value was found`);
    }
  }
  assert.equal(locateFieldValue(issue, 'customfield_100').path, 'fields.customfield_100');
  assert.equal(locateFieldValue(issue, 'status.name').path, 'fields.status.name');
  assert.equal(locateFieldValue(issue, 'key').path, 'key');
  assert.equal(locateFieldValue(issue, 'CUSTOMFIELD_200').path, 'case-insensitive fields.Customfield_200');
  assert.equal(locateFieldValue(ticket, 'cf_x').path, 'custom_fields.cf_x');
  assert.equal(locateFieldValue(ticket, 'custom_fields.cf_x').path, 'custom_fields.cf_x');
  assert.equal(locateFieldValue(ticket, 'cf_upper').path, 'case-insensitive custom_fields.CF_Upper');
  assert.equal(locateFieldValue(ticket, 'mixed').path, 'case-insensitive Mixed');
  assert.equal(locateFieldValue(fields, 'fields.customfield_100').path, 'customfield_100');
  assert.equal(locateFieldValue(issue, 'nul').path, 'fields.nul', 'a field that holds null is found');
  assert.equal(locateFieldValue(issue, 'missing').path, undefined);
});

test('Jira -> Freshworks: one DEBUG line per mapping with source, steps, value mapping, target and outcome, then one INFO summary', async () => {
  const fieldMappings: FieldMapping[] = [
    { jiraField: 'customfield_100', freshField: 'category', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Software', to: 'SW' }, { from: 'Hardware', to: 'HW' }] },
    { jiraField: 'CUSTOMFIELD_101', freshField: 'cf_site', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Lviv', to: 'LV' }] },
    { jiraField: 'customfield_102', freshField: 'cf_notes', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_103', freshField: 'cf_owner', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_104', freshField: 'cf_reviewer', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_missing', freshField: 'cf_default', direction: 'JIRA_TO_FRESH', defaultValueOnCreate: 'D' },
    { jiraField: 'customfield_105', freshField: 'cf_fallback', direction: 'JIRA_TO_FRESH', emptyFallback: 'E' },
    { jiraField: 'customfield_106', freshField: 'cf_back', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'customfield_107', freshField: 'cf_off', direction: 'JIRA_TO_FRESH', syncOnCreate: false },
    { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' },
    { jiraField: 'customfield_108', freshField: 'cf_select', direction: 'JIRA_TO_FRESH' }
  ];
  const integration = rule({ fieldMappings });
  const fields: any = {
    summary: 'Printer', customfield_100: 'Hardware', customfield_101: 'Kyiv', customfield_102: descriptionToAdf('<p>Long note</p>'),
    customfield_103: { accountId: 'u1', displayName: 'Ann' }, customfield_104: { accountId: 'u2', displayName: 'Bob' },
    customfield_105: null, customfield_107: 'x', customfield_108: { value: 'Opt', id: '1' }
  };
  const agents = new Map<string, number | undefined>([['u1', 7], ['u2', undefined]]);
  const outside = mapCustomFieldsJiraToFresh(integration, fields, true, 'P-1', agents);
  const { result, trace } = await traced(() => mapCustomFieldsJiraToFresh(integration, fields, true, 'P-1', agents));
  assert.deepEqual(result, outside, 'the trace changes nothing');

  const fieldLines = linesOf(trace).filter(line => line.msg.startsWith('Field '));
  assert.equal(fieldLines.length, fieldMappings.length);
  assert.ok(fieldLines.every(line => line.level === 'DEBUG'));
  assert.deepEqual(fieldLines.map(line => dataOf(line).index), fieldMappings.map((_m, i) => i + 1), 'in mapping order');

  const category = fieldLines[0];
  assert.equal(category.msg, 'Field customfield_100 → category: written "HW" (value mapping #2)');
  assert.equal(dataOf(category).source, 'customfield_100');
  assert.equal(dataOf(category).target, 'standard.category');
  assert.deepEqual(dataOf(category).steps, [{ step: 'value mapping', value: 'HW', index: 2, from: 'Hardware', to: 'HW', matched: 'from', returned: 'to' }]);

  const site = fieldLines[1];
  assert.equal(dataOf(site).source, 'case-insensitive customfield_101');
  assert.deepEqual(dataOf(site).steps, [{ step: 'value mapping', value: 'Kyiv', noEntryMatched: true }]);
  assert.equal(site.msg, 'Field CUSTOMFIELD_101 → cf_site: written "Kyiv"');

  assert.deepEqual(dataOf(fieldLines[2]).steps, [{ step: 'ADF → text', value: 'Long note' }]);
  assert.deepEqual(dataOf(fieldLines[2]).raw, { adf: 'Long note' });
  assert.equal(dataOf(fieldLines[2]).target, 'custom.cf_notes');

  assert.deepEqual(dataOf(fieldLines[3]).steps, [{ step: 'Jira user → agent', value: 7 }]);
  assert.deepEqual(dataOf(fieldLines[3]).raw, { accountId: 'u1', displayName: 'Ann' });
  assert.equal(fieldLines[4].msg, 'Field customfield_104 → cf_reviewer: skipped: no Freshworks agent is mapped to Jira user "Bob"');

  const missing = dataOf(fieldLines[5]);
  assert.equal(missing.source, null);
  assert.ok(missing.available.includes('customfield_100') && missing.available.includes('summary'), 'the field ids the record holds');
  assert.deepEqual(missing.steps, [{ step: 'default on create', value: 'D' }]);
  assert.equal(missing.outcome, 'written');

  assert.deepEqual(dataOf(fieldLines[6]).steps, [{ step: 'empty fallback', value: 'E' }]);
  assert.equal('available' in dataOf(fieldLines[6]), false, 'a field that holds null is present');
  assert.equal(fieldLines[7].msg, 'Field customfield_106 → cf_back: skipped: mapping of the other direction');
  assert.equal(fieldLines[8].msg, 'Field customfield_107 → cf_off: skipped: create switch off');
  assert.equal(dataOf(fieldLines[9]).target, 'subject');
  assert.equal(dataOf(fieldLines[9]).steps, undefined, 'a plain string is not unwrapped');
  assert.deepEqual(dataOf(fieldLines[10]).steps, [{ step: 'unwrap', value: 'Opt' }]);

  const summary = find(trace, /^Mapped fields Jira → Freshworks/);
  assert.equal(summary?.level, 'INFO');
  assert.equal(summary?.msg, 'Mapped fields Jira → Freshworks (create): 11 mappings, 8 with a value, 3 skipped (1 no Freshworks agent, 1 other direction, 1 create switch off)');
  assert.deepEqual(dataOf(summary), { mappings: 11, withValue: 8, skipped: { 'no Freshworks agent': 1, 'other direction': 1, 'create switch off': 1 }, valueMappingHits: 1, valueMappingMisses: 1 });
});

test('a mapping whose source or target field name is a credential name shows every value of its line as [redacted]', async () => {
  const fieldMappings: FieldMapping[] = [
    // Target secret: a Jira value with a value mapping (also a list) written into cf_temporary_password.
    { jiraField: 'customfield_300', freshField: 'cf_temporary_password', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Hunter2-SuperSecret!', to: 'Hunter2-Mapped' }] },
    { jiraField: 'customfield_301', freshField: 'cf_api_token', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Hunter2-a', to: 'Hunter2-b' }] },
    // Empty: stays visible.
    { jiraField: 'customfield_302', freshField: 'cf_client_secret', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_100', freshField: 'category', direction: 'JIRA_TO_FRESH' }
  ];
  const integration = rule({ fieldMappings });
  const fields: any = { customfield_300: 'Hunter2-SuperSecret!', customfield_301: ['Hunter2-a', 'Hunter2-c'], customfield_302: null, customfield_100: 'Hardware' };
  const outside = mapCustomFieldsJiraToFresh(integration, fields, true, 'P-1');
  const { result, trace } = await traced(() => mapCustomFieldsJiraToFresh(integration, fields, true, 'P-1'));
  assert.deepEqual(result, outside, 'the trace changes nothing');
  assert.equal(result.custom.cf_temporary_password, 'Hunter2-Mapped');
  assert.doesNotMatch(trace.body, /hunter2/i);
  const [password, token, empty, category] = linesOf(trace).filter(line => line.msg.startsWith('Field '));
  assert.equal(password.msg, 'Field customfield_300 → cf_temporary_password: written "[redacted]" (value mapping #1)');
  assert.deepEqual([dataOf(password).raw, dataOf(password).value], ['[redacted]', '[redacted]']);
  assert.deepEqual(dataOf(password).steps, [{ step: 'value mapping', value: '[redacted]', index: 1, from: '[redacted]', to: '[redacted]', matched: 'from', returned: 'to' }]);
  assert.deepEqual(dataOf(token).steps, [{ step: 'value mapping', value: '[redacted]', items: [
    { index: 1, from: '[redacted]', to: '[redacted]', matched: 'from', returned: 'to' }, { noEntryMatched: true }
  ] }]);
  assert.deepEqual([dataOf(empty).raw, dataOf(empty).value, dataOf(empty).outcome], [null, null, 'written']);
  assert.equal(category.msg, 'Field customfield_100 → category: written "Hardware"');

  // Source secret, Freshworks -> Jira.
  const back = rule({ fieldMappings: [{ jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }] });
  const ticket: any = { id: 1, subject: 'S', custom_fields: { cf_temporary_password: 'Hunter2-SuperSecret!' } };
  const fromFresh = await traced(() => mapCustomFieldsFreshToJira(back, ticket, true));
  assert.equal(fromFresh.result.custom.customfield_200, 'Hunter2-SuperSecret!');
  assert.doesNotMatch(fromFresh.trace.body, /hunter2/i);
  assert.equal(find(fromFresh.trace, /^Field cf_temporary_password/)!.msg, 'Field cf_temporary_password → customfield_200: written "[redacted]"');
});

test('Jira -> Freshworks: a later mapping into the same Freshworks field is skipped and named, in any spelling', async () => {
  const integration = rule({ fieldMappings: [
    { jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_1', freshField: 'title', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_2', freshField: 'cf_x', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_3', freshField: 'custom_fields.cf_x', direction: 'JIRA_TO_FRESH' }
  ] });
  const fields: any = { summary: 'S', customfield_1: 'T', customfield_2: 'A', customfield_3: 'B' };
  const outside = mapCustomFieldsJiraToFresh(integration, fields, false);
  const { result, trace } = await traced(() => mapCustomFieldsJiraToFresh(integration, fields, false));
  assert.deepEqual(result, outside);
  assert.deepEqual(linesOf(trace).filter(line => line.msg.startsWith('Field ')).map(line => line.msg), [
    'Field summary → subject: written "S"',
    'Field customfield_1 → title: skipped: an earlier mapping writes subject',
    'Field customfield_2 → cf_x: written "A"',
    'Field customfield_3 → custom_fields.cf_x: skipped: an earlier mapping writes custom.cf_x'
  ]);
  assert.deepEqual(dataOf(find(trace, /^Mapped fields Jira → Freshworks/)).skipped, { 'earlier mapping': 2 });
});

test('Freshworks -> Jira: a later mapping into the same Jira field, the issue key and the update switch are skipped and named', async () => {
  const fieldMappings: FieldMapping[] = [
    { jiraField: 'status', freshField: 'cf_state', direction: 'FRESH_TO_JIRA', valueMapping: [{ from: 'Done', to: 'closed' }] },
    { jiraField: 'status.name', freshField: 'cf_other', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'key', freshField: 'cf_key', direction: 'BIDIRECTIONAL' },
    { jiraField: 'customfield_1', freshField: 'cf_off', direction: 'FRESH_TO_JIRA', syncOnUpdate: false },
    { jiraField: 'customfield_2', freshField: 'custom_fields.cf_site', direction: 'BIDIRECTIONAL' },
    { jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_3', freshField: 'tags', direction: 'FRESH_TO_JIRA', valueMapping: [{ from: 'A', to: 'a' }] }
  ];
  const integration = rule({ fieldMappings });
  const ticket: any = { id: 5, subject: 'S', tags: ['a', 'b'], custom_fields: { cf_state: 'closed', cf_other: 'x', cf_site: 'Kyiv' } };
  const outside = mapCustomFieldsFreshToJira(integration, ticket, false);
  const { result, trace } = await traced(() => mapCustomFieldsFreshToJira(integration, ticket, false));
  assert.deepEqual(result, outside);
  const fieldLines = linesOf(trace).filter(line => line.msg.startsWith('Field '));
  assert.deepEqual(fieldLines.map(line => line.msg), [
    'Field cf_state → status: written "Done" (value mapping #1)',
    'Field cf_other → status.name: skipped: an earlier mapping writes status',
    'Field cf_key → key: skipped: the issue key is read-only',
    'Field cf_off → customfield_1: skipped: update switch off',
    'Field custom_fields.cf_site → customfield_2: written "Kyiv"',
    'Field subject → summary: skipped: mapping of the other direction',
    'Field tags → customfield_3: written ["A","b"]'
  ]);
  assert.equal(dataOf(fieldLines[0]).source, 'custom_fields.cf_state');
  assert.equal(dataOf(fieldLines[0]).target, 'system.status');
  assert.deepEqual(dataOf(fieldLines[0]).steps, [{ step: 'value mapping', value: 'Done', index: 1, from: 'Done', to: 'closed', matched: 'to', returned: 'from' }]);
  assert.equal(dataOf(fieldLines[4]).target, 'custom.customfield_2');
  assert.deepEqual(dataOf(fieldLines[6]).steps, [{ step: 'value mapping', value: ['A', 'b'], items: [{ index: 1, from: 'A', to: 'a', matched: 'both', returned: 'from' }, { noEntryMatched: true }] }]);
  const summary = find(trace, /^Mapped fields Freshworks → Jira/);
  assert.equal(summary?.msg, 'Mapped fields Freshworks → Jira (update): 7 mappings, 3 with a value, 4 skipped (1 earlier mapping, 1 issue key read-only, 1 update switch off, 1 other direction)');
  assert.deepEqual([dataOf(summary).valueMappingHits, dataOf(summary).valueMappingMisses], [2, 1]);
});

test('status and priority lines name how the value was found, including a Freshworks status with no Jira status', async () => {
  const integration = rule({
    statusMappings: [{ jiraStatus: 'Waiting', freshStatus: 3 }, { jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'New', freshStatus: 2, isCreationDefault: true }],
    priorityMappings: [{ jiraPriority: 'P1', freshPriority: 4 }]
  });
  const { result, trace } = await traced(() => [
    resolveJiraStatusToFresh('In Progress', integration, false),
    resolveJiraStatusToFresh('In Progress', integration, true),
    resolveJiraStatusToFresh('Under review', rule(), false),
    resolveJiraStatusToFresh('Backlog', rule(), false),
    resolveFreshStatusToJira(3, integration),
    resolveFreshStatusToJira(4, rule()),
    resolveFreshStatusToJira(7, rule()),
    resolveJiraPriorityToFresh('P1', integration),
    resolveJiraPriorityToFresh('Critical', rule()),
    resolveFreshPriorityToJira(9, rule())
  ]);
  assert.deepEqual(result, [3, 2, 3, 2, 'Waiting', 'Done', undefined, 4, 3, 'Medium']);
  const msgs = linesOf(trace).filter(line => line.level === 'DEBUG').map(line => line.msg);
  assert.deepEqual(msgs, [
    'Jira status "In Progress" → Freshworks status 3 via status mapping #2',
    'Jira status "In Progress" → Freshworks status 2 via creation default (status mapping #3)',
    'Jira status "Under review" → Freshworks status 3 via heuristic ("review")',
    'Jira status "Backlog" → Freshworks status 2 via fallback',
    'Freshworks status 3 → Jira status "Waiting" via status mapping #1',
    'Freshworks status 4 → Jira status "Done" via fallback',
    'Freshworks status 7 → no Jira status (no status mapping, no default): no transition',
    'Jira priority "P1" → Freshworks priority 4 via priority mapping #1',
    'Jira priority "Critical" → Freshworks priority 3 via heuristic ("critical")',
    'Freshworks priority 9 → Jira priority "Medium" via default switch'
  ]);
  assert.equal(dataOf(find(trace, /^Freshworks status 7/)).via, 'default switch');
});

test('user lines name the mapping, auto-mapping and fallback, and say at INFO that a hidden e-mail cannot be auto-mapped', async () => {
  const integration = rule({ userSync: { autoMapByEmail: true, fallbackFreshUserId: 9, fallbackJiraAccountId: 'acc-fallback',
    userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 11 }, { jiraAccountId: 'acc-2', jiraEmail: 'two@example.com', freshUserId: 22, freshEmail: 'agent22@example.com' }] } });
  const lookups: string[] = [];
  const freshClient: any = { findAgentByEmail: async (email: string) => { lookups.push(email); return email === 'three@example.com' ? { id: 33 } : null; } };
  const { result, trace } = await traced(async () => [
    await resolveJiraUserToFreshAgent({ accountId: 'acc-1', displayName: 'One' }, integration, freshClient),
    await resolveJiraUserToFreshAgent({ accountId: 'other', emailAddress: 'TWO@example.com', displayName: 'Two' }, integration, freshClient),
    await resolveJiraUserToFreshAgent({ accountId: 'acc-3', emailAddress: 'three@example.com', displayName: 'Three' }, integration, freshClient),
    await resolveJiraUserToFreshAgent({ accountId: 'acc-4', emailAddress: 'four@example.com', displayName: 'Four' }, integration, freshClient),
    await resolveJiraUserToFreshAgent({ accountId: 'acc-5', displayName: 'Hidden' }, integration, freshClient),
    await resolveJiraUserToFreshAgentStrict({ accountId: 'acc-6', displayName: 'Hidden too' }, integration, freshClient),
    await resolveFreshAgentToJiraUser(22, integration),
    await resolveFreshAgentToJiraUser(99, integration),
    resolveFreshValueToJiraAccount('agent22@example.com', integration),
    resolveFreshValueToJiraAccount('nobody', integration)
  ]);
  assert.deepEqual(result, [11, 22, 33, 9, 9, undefined, 'acc-2', 'acc-fallback', 'acc-2', undefined]);
  assert.deepEqual(lookups, ['three@example.com', 'four@example.com'], 'the same remote reads as without a trace');
  const msgs = linesOf(trace).map(line => `${line.level} ${line.msg}`);
  assert.deepEqual(msgs.filter(msg => !msg.startsWith('INFO Summary')), [
    'DEBUG Jira assignee "One" → Freshworks agent 11 via user mapping #1 by account id',
    'DEBUG Jira assignee "Two" → Freshworks agent 22 via user mapping #2 by e-mail',
    'DEBUG Jira assignee "Three" → Freshworks agent 33 via auto-map by e-mail: agent 33',
    'DEBUG Jira assignee "Four" → Freshworks agent 9 via auto-map by e-mail: no agent has that address; fallback agent 9',
    'INFO Jira user "Hidden" has no visible e-mail address (Jira Cloud hides it for privacy): auto-mapping by e-mail cannot match that user',
    'DEBUG Jira assignee "Hidden" → Freshworks agent 9 via fallback agent 9',
    'INFO Jira user "Hidden too" has no visible e-mail address (Jira Cloud hides it for privacy): auto-mapping by e-mail cannot match that user',
    'DEBUG Jira user in a mapped field "Hidden too" → no Freshworks agent via none',
    'DEBUG Freshworks responder agent 22 → Jira account acc-2 via user mapping #2',
    'DEBUG Freshworks responder agent 99 → Jira account acc-fallback via fallback account acc-fallback',
    'DEBUG Freshworks value "agent22@example.com" → Jira account acc-2 via user mapping #2 by e-mail',
    'DEBUG Freshworks value "nobody" → no Jira account via none'
  ]);
});

test('resolveJiraToFreshValues and resolveFreshToJiraValues say which standard fields a field mapping owns', async () => {
  const integration = rule({
    fieldMappings: [{ jiraField: 'customfield_9', freshField: 'priority', direction: 'JIRA_TO_FRESH' }, { jiraField: 'assignee', freshField: 'cf_agent', direction: 'FRESH_TO_JIRA' }],
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], freshCustomFieldForIssueKey: 'cf_jira_key'
  });
  const issue: any = { id: '1', key: 'P-1', fields: { summary: 'S', status: { name: 'Open' }, priority: { name: 'High' }, assignee: null, customfield_9: '3' } };
  const freshClient: any = { findAgentByEmail: async () => null };
  const { trace } = await traced(() => resolveJiraToFreshValues(integration, issue, freshClient, true));
  const line = find(trace, /^Freshworks responder, status and priority/);
  assert.equal(line?.msg, 'Freshworks responder, status and priority: priority from a field mapping, the rest resolved from the Jira issue');
  assert.deepEqual(dataOf(line), { ownedByFieldMapping: ['priority'], responder: { value: null, via: 'Jira assignee' },
    status: { value: 2, via: 'status mapping #1' }, priority: { value: null, via: 'field mapping' } });
  assert.ok(find(trace, 'Issue key P-1 → Freshworks field cf_jira_key (the rule\'s issue key field)'));

  const ticket: any = { id: 5, subject: 'S', status: 7, priority: 1, responder_id: null, custom_fields: { cf_agent: null } };
  const back = await traced(() => resolveFreshToJiraValues(integration, ticket, false));
  const fresh = find(back.trace, /^Jira status, priority and assignee/);
  assert.equal(fresh?.msg, 'Jira status, priority and assignee: assignee from a field mapping, the rest resolved from the Freshworks ticket');
  // The rule has Freshworks -> Jira status rows, none for 7: the Jira status is left alone (JFSHD-214).
  assert.deepEqual(dataOf(fresh).targetJiraStatus, { value: null, via: 'no status row' });
  assert.deepEqual(dataOf(fresh).priority, { value: { name: 'Low' }, via: 'fallback' });
});

test('normalizeFreshPayload writes one DEBUG line only when it changed a value or its type', async () => {
  const { result, trace } = await traced(() => [
    normalizeFreshPayload({ status: '3', group_id: 5, department_id: '', priority: 'High (ID: 4)', subject: 'x' }),
    normalizeFreshPayload({ status: 2, group_id: 5 })
  ]);
  assert.deepEqual(result[0], { status: 3, group_id: 5, department_id: null, priority: 4, subject: 'x' });
  const lines = linesOf(trace).filter(line => line.msg === 'Freshworks payload normalized');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'DEBUG');
  assert.deepEqual(dataOf(lines[0]), { changed: { department_id: { from: '', to: null }, status: { from: '3', to: 3 }, priority: { from: 'High (ID: 4)', to: 4 } } });
});

test('findAgentByEmail traces the agent found, no match, and a refused lookup treated as no agent', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    const answers: Array<() => Promise<unknown>> = [
      async () => ({ data: { agents: [{ id: 5, email: 'Other@example.com' }, { id: 6, email: 'me@example.com' }] } }),
      async () => ({ data: { agents: [{ id: 5, email: 'other@example.com' }] } }),
      async () => { throw Object.assign(new Error('forbidden'), { response: { status: 403 } }); }
    ];
    Object.assign(s.fresh, { client: { get: async () => answers.shift()!() } });
    const { result, trace } = await traced(async () => [
      await s.fresh.findAgentByEmail('me@example.com'), await s.fresh.findAgentByEmail('me@example.com'), await s.fresh.findAgentByEmail('me@example.com')
    ]);
    assert.deepEqual(result, [{ id: 6, email: 'me@example.com' }, null, null]);
    assert.deepEqual(linesOf(trace).filter(line => line.msg.startsWith('Freshworks agent lookup')).map(line => `${line.level} ${line.msg}`), [
      'DEBUG Freshworks agent lookup by e-mail: agent 6',
      'DEBUG Freshworks agent lookup by e-mail: no agent matches (1 returned)',
      'INFO Freshworks agent lookup by e-mail answered HTTP 403: treated as no agent'
    ]);
  } finally { s.db.close(); }
});

test('a Jira -> Freshworks create through the handler traces its field lines and summary', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, triggerSource: 'POLLING' }));
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    const field = find(trace, 'Field customfield_100 → category: written "Hardware"');
    assert.equal(field?.level, 'DEBUG');
    assert.equal(dataOf(field).target, 'standard.category');
    assert.ok(find(trace, /^Mapped fields Jira → Freshworks \(create\): 2 mappings, 2 with a value, 0 skipped$/));
    assert.ok(find(trace, 'Freshworks payload normalized'), 'the workspace id read as text is sent as a number');
  } finally { s.db.close(); }
});

test('a 100-mapping rule with large value mappings gives one DEBUG line per mapping and one summary, well inside the budget', async t => {
  const fieldMappings: FieldMapping[] = [];
  const fields: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) {
    fieldMappings.push({ jiraField: `customfield_${10000 + i}`, freshField: `cf_field_${i}`, direction: 'BIDIRECTIONAL',
      valueMapping: Array.from({ length: 300 }, (_v, n) => ({ from: `Option ${n} of field ${i} (ID: ${n})`, to: `Freshworks option ${n} ${'x'.repeat(40)}` })) });
    fields[`customfield_${10000 + i}`] = i % 3 === 0 ? 'y'.repeat(5000) : i % 3 === 1 ? `Option ${i} of field ${i} (ID: ${i})`
      : Array.from({ length: 50 }, (_v, n) => ({ value: `Option ${n} of field ${i} (ID: ${n})` }));
  }
  const integration = rule({ fieldMappings });
  const { trace } = await traced(() => mapCustomFieldsJiraToFresh(integration, fields as any, false, 'P-1'));
  const lines = linesOf(trace);
  assert.equal(lines.filter(line => line.msg.startsWith('Field ') && line.level === 'DEBUG').length, 100);
  assert.equal(lines.filter(line => line.msg.startsWith('Mapped fields ') && line.level === 'INFO').length, 1);
  assert.equal(trace.droppedLines, 0);
  // Measured 296 819 bytes (2026-12-20): a third of the mappings hold 5000-character texts and a third 50-item lists.
  assert.ok(trace.rawBytes < TRACE_HEAD_BUDGET / 2, `rawBytes ${trace.rawBytes}`);
  t.diagnostic(`100-mapping trace: ${trace.rawBytes} bytes in ${trace.lineCount} lines`);
});

/* ---------- Rule preview: no session there, and the trace code changes nothing. ---------- */

function readOnlyClient(reads: Record<string, (...args: any[]) => any>, seen: Array<unknown>): any {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in reads) return (...args: any[]) => { seen.push(currentTrace()); return reads[prop](...args); };
      return () => { throw new Error(`Preview attempted a write: ${String(prop)}`); };
    }
  });
}

function previewFixture(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, rule({
    fieldMappings: [
      { jiraField: 'customfield_1', freshField: 'custom_fields.cf_site', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Kyiv', to: 'KBP' }] },
      { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }
    ],
    statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }], priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
    titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}' }
  }), { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) });
  const integration = db.getIntegration('i')!;
  const seen: unknown[] = [];
  const issue = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Printer', description: null, assignee: null,
    status: { name: 'Done' }, priority: { name: 'High' }, customfield_1: 'Kyiv' } };
  const ticket = { id: 5, subject: 'VPN', description: '<p>x</p>', status: 3, priority: 3, responder_id: null, type: 'Incident', custom_fields: { cf_site: 'KBP' } };
  const jiraClient = readOnlyClient({ getIssue: async () => structuredClone(issue), matchesIssueJql: async () => true, getEditMeta: async () => ({}),
    getCreateFieldMeta: async () => undefined, getComments: async () => [] }, seen);
  const freshClient = readOnlyClient({ getTicket: async () => structuredClone(ticket), getConversations: async () => [] }, seen);
  return { db, integration, seen, clients: { jiraClient, freshClient, ...ids } };
}

test('rule preview opens no trace session, and run inside one it returns exactly the same result', async t => {
  const f = previewFixture(t);
  const { traces, sink } = collector();
  for (const input of [{ jiraKey: 'P-1' }, { freshTicketId: 5 }]) {
    f.seen.length = 0;
    const before = traces.length;
    const outside = await previewRule(f.db, f.clients as any, f.integration, input);
    assert.ok(f.seen.length > 0);
    assert.ok(f.seen.every(session => session === undefined), 'no trace session during the preview');
    assert.equal(traces.length, before, 'the preview writes no trace');
    const inside = await runTraced(sink, { kind: 'RUN', runId: 'preview' }, () => previewRule(f.db, f.clients as any, f.integration, input));
    assert.deepEqual(inside, outside, 'the trace code changes nothing');
  }
  assert.equal(traces.length, 2);
  assert.ok(find(traces[0], /^Field customfield_1 → custom_fields\.cf_site: written "KBP" \(value mapping #1\)$/));
  assert.ok(find(traces[0], /^Freshworks create input: subject from the subject mapping with the title template/));
  assert.ok(find(traces[1], /^Field custom_fields\.cf_site → customfield_1: written "Kyiv" \(value mapping #1\)$/));
});

test('POST /api/integrations/preview-draft runs outside any trace session and writes no trace', async t => {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'trace-mapping-token';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const { traces, sink } = collector();
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService, undefined, { traceSink: sink });
  const migrationEngine = new MigrationEngine(db, syncEngine, new RateLimitPause());
  const app = Fastify();
  try {
    await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine });
    await app.ready();
    const ids = addConnections(db);
    const seen: unknown[] = [];
    const issue = { id: '1', key: 'TEST-1', fields: { project: { key: 'TEST' }, issuetype: { name: 'Task' }, summary: 'Printer', description: null,
      assignee: null, status: { name: 'Open' }, priority: { name: 'High' } } };
    t.mock.method(syncEngine, 'clientsForConnections', (jiraConnectionId: string, freshConnectionId: string) => ({
      jiraClient: readOnlyClient({ getIssue: async () => issue, matchesIssueJql: async () => true, getEditMeta: async () => ({}), getCreateFieldMeta: async () => undefined }, seen),
      freshClient: readOnlyClient({ getTicket: async () => ({ id: 42, subject: 'VPN', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, type: 'Incident' }) }, seen),
      jiraConnectionId, freshConnectionId }));
    const draft = { ...rule({ jiraProjectKey: 'TEST', fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }], ...ids }), id: undefined };
    const response = await app.inject({ method: 'POST', url: '/api/integrations/preview-draft', headers: { authorization: 'Bearer trace-mapping-token' },
      payload: { rule: draft, jiraKey: 'TEST-1' } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().action, 'CREATE');
    assert.ok(seen.length > 0);
    assert.ok(seen.every(session => session === undefined), 'no trace session during the draft preview');
    assert.equal(traces.length, 0);
  } finally {
    await migrationEngine.stop();
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
