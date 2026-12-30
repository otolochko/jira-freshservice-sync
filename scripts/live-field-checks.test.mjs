import test from 'node:test';
import assert from 'node:assert/strict';
import { conditionCheck, conditionScenario, customFieldChecks, customFieldQuiet, customFieldScenarios, fieldScenario, pollCycleSince, runConditionScenario, runFieldScenario, UnsupportedFieldCheck } from './live-field-checks.mjs';

const rule = { direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], statusMappings: [
  { jiraStatus: 'Open', freshStatus: '2' }, { jiraStatus: 'Pending', freshStatus: '3' },
  { jiraStatus: 'Other', freshStatus: '3' }, { jiraStatus: 'Done', freshStatus: '4', direction: 'JIRA_TO_FRESH' }
] };

test('effective rows respect direction, first match, numeric Fresh values and ownership', () => {
  assert.deepEqual(fieldScenario(rule, 'status', 'FRESH_TO_JIRA'), [
    { source: 2, target: 'Open' }, { source: 3, target: 'Pending' }
  ]);
  assert.throws(() => fieldScenario({ ...rule, conflictResolution: 'JIRA_WINS' }, 'status', 'FRESH_TO_JIRA'), UnsupportedFieldCheck);
  assert.throws(() => fieldScenario({ ...rule, fieldMappings: [{ jiraField: 'fields.status', syncOnUpdate: false }] }, 'status', 'FRESH_TO_JIRA'), UnsupportedFieldCheck);
  for (const freshStatus of ['', null, 'bad', 0, 2.5]) {
    assert.throws(() => fieldScenario({ ...rule, statusMappings: [...rule.statusMappings, { jiraStatus: 'Invalid', freshStatus }] }, 'status', 'JIRA_TO_FRESH'), UnsupportedFieldCheck);
  }
});

test('a failed sync cannot be counted as a passed mapping and preserves completed steps', async () => {
  let source = 'Open', target = 2;
  const mappings = [{ source: 'Pending', target: 3 }, { source: 'Done', target: 4 }];
  const steps = [];
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { source = value; },
    sync: async () => { if (source === 'Done') throw Object.assign(new Error('Queue job failed'), { code: 'JOB_FAILED' }); target = 3; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.equal(failures.length, 1);
  assert.equal(steps[0].status, 'passed');
  assert.equal(steps[1].status, 'failed');
  assert.equal(steps[1].reason, 'JOB_FAILED');
});

test('cycles away from matching source or target and verifies source and target on each sync', async () => {
  let source = 2, target = 'Open'; const writes = [], observations = [], steps = [];
  const mappings = fieldScenario(rule, 'status', 'FRESH_TO_JIRA');
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { writes.push(value); source = value; },
    sync: async () => { target = mappings.find(m => m.source === source).target; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { observations.push([await readSource(), await readTarget()]); assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.deepEqual(failures, []); assert.deepEqual(writes, [3, 2, 3]);
  assert.deepEqual(observations, [[3, 'Pending'], [2, 'Open'], [3, 'Pending']]);
  assert.deepEqual(steps.map(s => [s.phase, s.status]), [['setup', 'passed'], ['mapping', 'passed'], ['mapping', 'passed']]);
});

test('unreachable workflow records unsupported and still attempts other mappings', async () => {
  let source = 'Open', target = 2; const steps = [];
  const mappings = [{ source: 'Pending', target: 3 }, { source: 'Resolved', target: 4 }, { source: 'Open', target: 2 }];
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { if (value === 'Resolved') throw new UnsupportedFieldCheck('Jira status is unreachable'); source = value; },
    sync: async () => { target = mappings.find(m => m.source === source).target; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.equal(failures.length, 1); assert.equal(failures[0].status, 'unsupported');
  assert.match(failures[0].reason, /unreachable/); assert.equal(steps.at(-1).status, 'passed');
});

test('cancellation stops mapping iteration before further provider writes', async () => {
  let cancelled = false;
  const writes = [];
  await assert.rejects(runFieldScenario({ mappings: [{ source: 'High', target: 3 }, { source: 'Low', target: 1 }],
    readSource: async () => 'Medium', readTarget: async () => 2,
    writeSource: async value => { writes.push(value); cancelled = true; },
    sync: async () => {}, waitSource: async () => { throw new Error('Interrupted'); }, waitMapped: async () => {}, record: () => {},
    checkAbort: () => { if (cancelled) throw new Error('Interrupted'); },
  }), /Interrupted/);
  assert.deepEqual(writes, ['High']);
});

// Typed custom fields (JFSHD-106).
const classifyFreshField = field => /^custom_fields\./.test(field) ? { kind: 'custom', key: field.slice(14) }
  : field === 'tags' ? { kind: 'standard', key: 'tags' } : field === 'responder_id' ? { kind: 'standard', key: 'responder_id' } : { kind: 'custom', key: field };
const editmeta = {
  customfield_1: { schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    allowedValues: [{ id: '10', value: 'Red' }, { id: '11', value: 'Old', disabled: true }, { id: '12', value: 'Blue' }] },
  customfield_2: { schema: { type: 'array', items: 'option' }, allowedValues: [{ id: '20', value: 'Mac' }, { id: '21', value: 'Linux' }] },
  customfield_3: { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
  customfield_4: { schema: { type: 'number' } },
  customfield_5: { schema: { type: 'date' } },
  customfield_6: { schema: { type: 'datetime' } },
  customfield_7: { schema: { type: 'user' } },
  labels: { schema: { type: 'array', items: 'string', system: 'labels' } },
  customfield_8: { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
  customfield_9: { schema: { type: 'option-with-child' }, allowedValues: [{ id: '90', value: 'Parent' }] }
};
const typedRule = {
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', jiraCustomFieldForTicketId: 'customfield_99',
  userSync: { userMappings: [{ jiraAccountId: '557058:aaaa', freshUserId: 501 }, { jiraAccountId: '557058:bbbb', freshUserId: '502' }, { jiraAccountId: '557058:cccc' }] },
  fieldMappings: [
    { jiraField: 'customfield_1', freshField: 'cf_colour', direction: 'BIDIRECTIONAL' },
    { jiraField: 'fields.customfield_2', freshField: 'custom_fields.cf_os', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'customfield_3', freshField: 'cf_notes' },
    { jiraField: 'customfield_4', freshField: 'cf_count' },
    { jiraField: 'customfield_5', freshField: 'cf_due' },
    { jiraField: 'customfield_6', freshField: 'cf_due_at' },
    { jiraField: 'customfield_7', freshField: 'cf_agent' },
    { jiraField: 'labels', freshField: 'tags' },
    { jiraField: 'customfield_8', freshField: 'cf_text' },
    { jiraField: 'customfield_9', freshField: 'cf_cascade' },
    { jiraField: 'customfield_10', freshField: 'cf_missing' },
    { jiraField: 'customfield_99', freshField: 'cf_ticket' },
    { jiraField: 'summary', freshField: 'subject' },
    { jiraField: 'customfield_4', freshField: 'cf_jira_only', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_5', freshField: 'cf_create_only', syncOnUpdate: false }
  ]
};
const now = new Date('2026-12-04T15:30:00Z');
const prefix = 'live-test-1-ab';
const scenarios = customFieldScenarios(typedRule, editmeta, { prefix, now, classifyFreshField });
const byField = field => scenarios.find(entry => entry.jiraField === field);

test('custom field scenarios select F->J update mappings to custom fields and labels and classify them by schema', () => {
  assert.deepEqual(scenarios.map(entry => [entry.jiraField, entry.type ?? null, entry.reason ?? null]), [
    ['customfield_1', 'option', null], ['customfield_2', 'multiselect', null], ['customfield_3', 'textarea', null],
    ['customfield_4', 'number', null], ['customfield_5', 'date', null], ['customfield_6', 'datetime', null],
    ['customfield_7', 'user', null], ['labels', 'labels', null],
    ['customfield_8', null, 'Jira field type string is not covered'], ['customfield_9', null, 'Jira field type option-with-child is not covered'],
    ['customfield_10', null, 'Jira field is not on the edit screen of the test issue']
  ]);
  assert.equal(byField('customfield_1').check, 'fresh_custom_option_to_jira');
  assert.deepEqual(customFieldChecks, ['option', 'multiselect', 'textarea', 'number', 'date', 'datetime', 'user', 'labels'].map(type => `fresh_custom_${type}_to_jira`));
});

test('custom field scenarios pick Freshworks values and the normalized Jira values they must produce', () => {
  const values = field => byField(field).mappings;
  assert.deepEqual(values('customfield_1'), [{ source: 'Red', target: 'Red' }, { source: 'Blue', target: 'Blue' }]);
  assert.deepEqual(values('customfield_2'), [{ source: ['Mac'], target: 'Mac' }, { source: ['Linux'], target: 'Linux' }], 'a Freshworks multi select holds a list');
  assert.deepEqual(values('customfield_3'), [{ source: `${prefix} first\nSecond line`, target: `${prefix} first\nSecond line` },
    { source: `${prefix} second\nSecond line`, target: `${prefix} second\nSecond line` }]);
  assert.deepEqual(values('customfield_4'), [{ source: 17, target: 17 }, { source: 42, target: 42 }]);
  assert.deepEqual(values('customfield_5'), [{ source: '2026-12-04', target: '2026-12-04' }, { source: '2026-12-03', target: '2026-12-03' }]);
  assert.deepEqual(values('customfield_6'), [{ source: '2026-12-04', target: '2026-12-04T00:00:00.000Z' }, { source: '2026-12-03', target: '2026-12-03T00:00:00.000Z' }]);
  assert.deepEqual(values('customfield_7'), [{ source: 501, target: '557058:aaaa' }, { source: 502, target: '557058:bbbb' }]);
  const short = `lt-${prefix.slice(-8)}`;
  assert.deepEqual(values('labels'), [{ source: [`${short}-a`, `${short}-b`], target: `${short}-a,${short}-b` }, { source: [`${short}-c`], target: `${short}-c` }]);
  // A real run prefix is 32 characters; Freshdesk rejects tags longer than that.
  const realPrefix = 'live-test-1700000000000-abcdef12';
  const real = customFieldScenarios(typedRule, editmeta, { prefix: realPrefix, now, classifyFreshField }).find(entry => entry.jiraField === 'labels');
  for (const { source } of real.mappings) for (const tag of source) assert.ok(tag.length <= 32, tag);
  for (const [field, label] of [['labels', 'tags'], ['customfield_1', 'cf_colour'], ['customfield_2', 'cf_os']]) {
    assert.equal(byField(field).freshField.endsWith(label), true);
  }
  assert.deepEqual(byField('labels').freshUpdate(['x']), { tags: ['x'] });
  assert.deepEqual(byField('customfield_2').freshUpdate('Mac'), { customFields: { cf_os: 'Mac' } });
  assert.deepEqual(byField('customfield_1').echoFields, { jira: ['customfield_1'], fresh: ['customFields'] });
  assert.deepEqual(byField('customfield_2').echoFields, { jira: ['customfield_2'], fresh: [] });
  assert.deepEqual(byField('labels').echoFields, { jira: ['labels'], fresh: ['tags'] });
});

test('custom field normalizers compare the Freshworks value and the Jira value as Jira returns them', () => {
  const read = (field, ticket, fields) => [byField(field).readFresh(ticket), byField(field).readJira(fields)];
  assert.deepEqual(read('customfield_1', { custom_fields: { cf_colour: 'Red' } }, { customfield_1: { self: 'x', id: '10', value: 'Red' } }), ['Red', 'Red']);
  assert.deepEqual(read('customfield_1', { custom_fields: {} }, { customfield_1: null }), ['', '']);
  assert.deepEqual(read('customfield_2', { custom_fields: { cf_os: 'Mac' } }, { customfield_2: [{ value: 'Mac' }, { value: 'Linux' }] }), ['Mac', 'Linux,Mac']);
  const adf = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One ' }, { type: 'hardBreak' }, { type: 'text', text: 'two' }] },
    { type: 'paragraph', content: [] }, { type: 'paragraph', content: [{ type: 'text', text: 'three' }] }] };
  assert.deepEqual(read('customfield_3', { custom_fields: { cf_notes: 'One\r\ntwo\n\nthree\n' } }, { customfield_3: adf }), ['One\ntwo\nthree', 'One\ntwo\nthree']);
  assert.deepEqual(read('customfield_4', { custom_fields: { cf_count: '17' } }, { customfield_4: 17.0 }), [17, 17]);
  assert.deepEqual(read('customfield_4', { custom_fields: { cf_count: null } }, {}), [null, null]);
  assert.deepEqual(read('customfield_5', { custom_fields: { cf_due: '2026-12-04T00:00:00Z' } }, { customfield_5: '2026-12-04' }), ['2026-12-04', '2026-12-04']);
  assert.deepEqual(read('customfield_6', { custom_fields: { cf_due_at: '2026-12-04' } }, { customfield_6: '2026-12-04T02:00:00.000+0200' }), ['2026-12-04', '2026-12-04T00:00:00.000Z']);
  assert.equal(byField('customfield_6').readJira({ customfield_6: '2026-12-04T00:00:00.000+0000' }), '2026-12-04T00:00:00.000Z');
  assert.deepEqual(read('customfield_7', { custom_fields: { cf_agent: '501' } }, { customfield_7: { accountId: '557058:aaaa', avatarUrls: {} } }), [501, '557058:aaaa']);
  assert.deepEqual(read('customfield_7', { custom_fields: { cf_agent: null } }, { customfield_7: null }), [null, '']);
  // Only the labels of the run are compared: the new-item label the tags -> labels merge keeps (JFSHD-110) is ignored.
  const own = `lt-${prefix.slice(-8)}`;
  assert.deepEqual(read('labels', { tags: [`${own}-b`, `${own}-a`] }, { labels: [`${own}-b`, 'freshservice-integration', `${own}-a`] }), [`${own}-a,${own}-b`, `${own}-a,${own}-b`]);
  assert.deepEqual(read('labels', { tags: [] }, { labels: ['freshservice-integration'] }), ['', '']);
});

test('custom field scenarios clear a single mapped user in between and name what cannot be checked', () => {
  const one = customFieldScenarios({ ...typedRule, userSync: { userMappings: [{ jiraAccountId: '557058:aaaa', freshUserId: 501 }] } }, editmeta, { prefix, now, classifyFreshField });
  assert.deepEqual(one.find(entry => entry.jiraField === 'customfield_7').mappings, [{ source: 501, target: '557058:aaaa' }, { source: null, target: '' }]);
  const none = customFieldScenarios({ ...typedRule, userSync: undefined }, editmeta, { prefix, now, classifyFreshField });
  assert.match(none.find(entry => entry.jiraField === 'customfield_7').reason, /No user mapping/);
  const noOptions = customFieldScenarios(typedRule, { ...editmeta, customfield_1: { ...editmeta.customfield_1, allowedValues: [] } }, { prefix, now, classifyFreshField });
  assert.match(noOptions.find(entry => entry.jiraField === 'customfield_1').reason, /no allowed option/);
  const label = customFieldScenarios({ ...typedRule, fieldMappings: [{ jiraField: 'labels', freshField: 'cf_label' }] }, editmeta, { prefix, now, classifyFreshField });
  assert.deepEqual(label[0].mappings, [{ source: `${prefix}-a`, target: `${prefix}-a` }, { source: `${prefix}-b`, target: `${prefix}-b` }]);
  const reasons = rule => customFieldScenarios(rule, editmeta, { prefix, now, classifyFreshField }).map(entry => entry.reason);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_a' }, { jiraField: 'customfield_1', freshField: 'cf_b' }] }),
    ['More than one mapping writes this Jira field', 'More than one mapping writes this Jira field']);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_a', valueMapping: [{ from: 'Red', to: 'Rot' }] }] }), ['Value mappings and empty fallbacks are not covered']);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_a', emptyFallback: 'Red' }] }), ['Value mappings and empty fallbacks are not covered']);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_7', freshField: 'responder_id' }] }), ['Freshworks standard field responder_id is not covered']);
  assert.deepEqual(customFieldScenarios({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_2', freshField: 'tags' }] }, editmeta, { prefix, now, classifyFreshField })
    .map(entry => [entry.type, entry.reason ?? null]), [['multiselect', null]], 'tags can feed a Jira multi select');
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'labels', freshField: 'tags' }],
    triggerFilters: { jiraFilters: { newItems: [{ field: 'labels', operator: 'CONTAINS', value: 'x' }], synced: [{ match: 'ALL', conditions: [{ field: 'fields.labels', operator: 'CONTAINS', value: 'x' }] }] } } }),
  ['A trigger filter for synced items names this field']);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'labels', freshField: 'tags' }],
    triggerFilters: { jiraFilters: { newItems: [{ field: 'labels', operator: 'CONTAINS', value: 'x' }] }, freshFilters: [{ field: 'status', operator: 'EQUALS', value: '2' }] } }), [undefined]);
  assert.deepEqual(reasons({ ...typedRule, fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_a' }], triggerFilters: { freshFilters: [{ field: 'custom_fields.cf_a', operator: 'IS_NOT_EMPTY', value: '' }] } }),
    ['A trigger filter for synced items names this field']);
  assert.deepEqual(reasons({ ...typedRule, conflictResolution: 'JIRA_WINS' }), ['Rule direction or conflict authority prevents Freshworks -> Jira updates']);
  assert.deepEqual(reasons({ ...typedRule, direction: 'JIRA_TO_FRESH' }), ['Rule direction or conflict authority prevents Freshworks -> Jira updates']);
  assert.deepEqual(customFieldScenarios(typedRule, {}, { prefix, now, classifyFreshField }), [{ reason: 'Jira edit screen metadata of the test issue could not be read' }]);
  const oneWay = customFieldScenarios({ ...typedRule, direction: 'FRESH_TO_JIRA' }, editmeta, { prefix, now, classifyFreshField });
  assert.deepEqual(oneWay.find(entry => entry.jiraField === 'labels').echoFields, { jira: ['labels'], fresh: [] });
});

test('custom field scenarios run through runFieldScenario against a simulated pair', async () => {
  const scenario = byField('customfield_1');
  const ticket = { custom_fields: { cf_colour: 'Red' } }, fields = { customfield_1: { value: 'Red' } };
  const writes = [];
  const failures = await runFieldScenario({ mappings: scenario.mappings,
    readSource: async () => scenario.readFresh(ticket), readTarget: async () => scenario.readJira(fields),
    writeSource: async value => { writes.push(scenario.freshUpdate(value)); ticket.custom_fields.cf_colour = value; },
    sync: async () => { fields.customfield_1 = { id: '1', value: ticket.custom_fields.cf_colour }; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, target, readSource, readTarget) => { assert.equal(await readSource(), value); assert.equal(await readTarget(), target); },
    record: () => {} });
  assert.deepEqual(failures, []);
  assert.deepEqual(writes, [{ customFields: { cf_colour: 'Blue' } }, { customFields: { cf_colour: 'Red' } }, { customFields: { cf_colour: 'Blue' } }]);
});

test('pollCycleSince needs a cycle of each polled direction that started after the write', () => {
  const since = Date.parse('2026-12-04T10:00:00Z');
  const state = (direction, cursor, lastCompletedAt) => ({ integrationId: 'r1', direction, cursor, lastCompletedAt });
  const after = '2026-12-04T10:00:05Z', before = '2026-12-04T09:59:55Z';
  assert.equal(pollCycleSince([state('FRESH_TO_JIRA', after, after)], 'r1', ['FRESH_TO_JIRA'], since), true);
  assert.equal(pollCycleSince([state('FRESH_TO_JIRA', after, after)], 'r1', ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'], since), false);
  assert.equal(pollCycleSince([state('FRESH_TO_JIRA', before, after)], 'r1', ['FRESH_TO_JIRA'], since), false);
  assert.equal(pollCycleSince([{ ...state('FRESH_TO_JIRA', after, after), integrationId: 'r2' }], 'r1', ['FRESH_TO_JIRA'], since), false);
});

test('customFieldQuiet waits for two cycles and an idle pair, then names the runs that wrote the field again', async () => {
  const since = Date.parse('2026-12-04T09:59:00.300Z');
  const settledAt = Date.parse('2026-12-04T10:00:00.400Z');
  const pair = { jiraKey: 'FS-1', freshId: 7, integrationId: 'r1' };
  let polls = 0;
  const jobs = {
    PENDING: [], PROCESSING: [],
    COMPLETED: [
      { id: 'late-jira', entity: '#7 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 10:00:35' },
      { id: 'echo', entity: 'FS-1 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 10:00:30' },
      { id: 'quiet', entity: '#7 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 10:00:20' },
      { id: 'other', entity: 'FS-2 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 10:00:10' },
      { id: 'manual', entity: '#7 r1', type: 'MANUAL_SYNC', updatedAt: '2026-12-04 10:00:00' },
      { id: 'early-echo', entity: 'FS-1 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 09:59:40' },
      { id: 'early-pickup', entity: '#7 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 09:59:30' },
      { id: 'old', entity: 'FS-1 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 09:58:59' }
    ],
    FAILED: [{ id: 'failed', entity: 'FS-1 r1', type: 'POLL_SYNC', updatedAt: '2026-12-04 10:00:40' }]
  };
  const run = (direction, updatedFields) => [{ direction, entries: [{ payload: { updatedFields } }] }];
  const runs = { 'late-jira': run('FRESH_TO_JIRA', ['customfield_1']), echo: run('JIRA_TO_FRESH', ['customFields']), quiet: run('FRESH_TO_JIRA', []),
    'early-echo': run('JIRA_TO_FRESH', ['customFields']), 'early-pickup': run('FRESH_TO_JIRA', ['customfield_1']), failed: [{ direction: 'JIRA_TO_FRESH', entries: [] }] };
  const api = async (_method, endpoint) => {
    const url = new URL(endpoint, 'http://hub');
    if (url.pathname === '/polling/status') {
      polls++;
      const at = polls < 2 ? '2026-12-04T09:59:50Z' : polls < 4 ? new Date(settledAt + 1000).toISOString() : new Date(Date.now() + 60000).toISOString();
      return { states: ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'].map(direction => ({ integrationId: 'r1', direction, cursor: at, lastCompletedAt: at })) };
    }
    if (url.pathname === '/queue') {
      const rows = jobs[url.searchParams.get('status')];
      return { jobs: rows, total: rows.length };
    }
    if (url.pathname === '/logs/runs') return { runs: runs[url.searchParams.get('runId')] || [] };
    throw new Error(`Unexpected ${endpoint}`);
  };
  const { pairJobs } = await import('./live-media-checks.mjs');
  const result = await customFieldQuiet({ api, integrationId: 'r1', pair, directions: ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'], since, settledAt,
    exclude: new Set(['manual']), echoFields: { jira: ['customfield_1'], fresh: ['customFields'] }, pause: async () => {}, checkAbort: () => {}, pairJobs });
  assert.ok(polls >= 4, 'two cycles after the last manual sync');
  assert.deepEqual(result.failedJobs, ['failed']);
  assert.deepEqual(result.runs.map(entry => entry.jobId), ['late-jira', 'echo', 'quiet', 'early-echo', 'early-pickup', 'failed']);
  // A Jira -> Freshworks write counts from the first test write; a Freshworks -> Jira write only after the last manual sync.
  assert.deepEqual(result.echoes, ['late-jira', 'echo', 'early-echo']);
  assert.deepEqual(result.runs[1], { jobId: 'echo', type: 'POLL_SYNC', direction: 'JIRA_TO_FRESH', finishedAt: '2026-12-04 10:00:30', updatedFields: ['customFields'] });
});

// Field mapping row with a condition (JFSHD-95).
const textMeta = { customfield_20: { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
  customfield_3: editmeta.customfield_3, customfield_4: editmeta.customfield_4 };
const classifyStandard = field => ['urgency', 'impact', 'resolution_notes'].includes(field) ? { kind: 'standard', key: field } : classifyFreshField(field);
const switchNode = { field: 'custom_fields.cf_switch', operator: 'EQUALS', value: 'yes' };
const switchRow = { jiraField: 'fields.customfield_20', freshField: 'cf_source', direction: 'BIDIRECTIONAL', condition: { freshFilters: [switchNode] } };
const urgencyNode = { field: 'urgency', operator: 'EQUALS', value: '3' };
const notesRow = { jiraField: 'customfield_20', freshField: 'resolution_notes', direction: 'FRESH_TO_JIRA', condition: { freshFilters: [urgencyNode] } };
const switchRule = (row = {}, rest = {}) => ({ direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [{ ...switchRow, ...row }], ...rest });
const switchScenario = (rule, meta = textMeta) => conditionScenario(rule, meta, { prefix, classifyFreshField: classifyStandard });

test('the condition scenario takes a runnable row and builds its values, writes and reads', () => {
  const scenario = switchScenario(switchRule());
  assert.equal(scenario.reason, undefined);
  assert.equal(scenario.check, conditionCheck);
  assert.equal(scenario.check, 'fresh_condition_switch_to_jira');
  assert.deepEqual(scenario.values, { met: 'yes', unmet: `${prefix}-other` });
  assert.deepEqual(scenario.sources, [`${prefix} condition first`, `${prefix} condition second`]);
  assert.deepEqual(scenario.freshUpdate({ condition: 'yes', source: 'a' }), { customFields: { cf_switch: 'yes', cf_source: 'a' } });
  assert.deepEqual(scenario.freshUpdate({ condition: 'yes' }), { customFields: { cf_switch: 'yes' } });
  assert.equal(scenario.readCondition({ custom_fields: { cf_switch: 'yes' } }), 'yes');
  assert.equal(scenario.readFresh({ custom_fields: { cf_source: 'a ' } }), 'a');
  assert.equal(scenario.readJira({ customfield_20: 'a' }), 'a');
  assert.deepEqual(scenario.echoFields, { jira: ['customfield_20'], fresh: ['customFields'] });
  assert.deepEqual(switchScenario(switchRule({ direction: 'FRESH_TO_JIRA' })).echoFields.fresh, []);
  assert.deepEqual(switchScenario(switchRule({ condition: { freshFilters: [{ ...switchNode, operator: 'NOT_EQUALS', value: 'no' }] } })).values,
    { met: `${prefix}-other`, unmet: 'no' });
  const paragraph = switchScenario(switchRule({ jiraField: 'customfield_3' }));
  assert.equal(paragraph.readJira({ customfield_3: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] } }), 'a');
  // The first runnable row wins over an earlier one that cannot run.
  const second = switchScenario({ ...switchRule(), fieldMappings: [{ ...switchRow, jiraField: 'customfield_4' }, switchRow] });
  assert.equal(second.jiraField, 'customfield_20');
});

test('the condition scenario writes urgency and impact as numbers and reads resolution notes without tags', () => {
  const scenario = switchScenario(switchRule(notesRow));
  assert.equal(scenario.reason, undefined);
  assert.deepEqual(scenario.values, { met: 3, unmet: 1 });
  assert.deepEqual(scenario.freshUpdate({ condition: 1, source: 'a' }), { urgency: 1, resolution_notes: 'a' });
  assert.deepEqual(scenario.freshUpdate({ condition: 3 }), { urgency: 3 });
  assert.equal(scenario.readCondition({ urgency: 3 }), '3');
  assert.equal(scenario.readFresh({ resolution_notes: '<div>one&nbsp;two</div><p><b>three</b><br>four</p>' }), 'one two\nthree\nfour');
  assert.equal(scenario.readFresh({ resolution_notes: 'plain' }), 'plain');
  assert.equal(scenario.readFresh({ resolution_notes: null }), '');
  assert.deepEqual(scenario.echoFields, { jira: ['customfield_20'], fresh: [] });
  assert.deepEqual(switchScenario(switchRule({ ...notesRow, direction: 'BIDIRECTIONAL' })).echoFields.fresh, ['resolution_notes']);
  const values = node => switchScenario(switchRule({ ...notesRow, condition: { freshFilters: [{ ...urgencyNode, ...node }] } })).values;
  assert.deepEqual(values({ field: 'impact', value: '1' }), { met: 1, unmet: 2 });
  assert.deepEqual(values({ operator: 'NOT_EQUALS', value: '2' }), { met: 1, unmet: 2 });
  // The two kinds of field also mix in one update.
  assert.deepEqual(switchScenario(switchRule({ condition: { freshFilters: [urgencyNode] } })).freshUpdate({ condition: 3, source: 'a' }),
    { urgency: 3, customFields: { cf_source: 'a' } });
});

test('the condition scenario names why a row cannot run', () => {
  const reason = (row, rest, meta) => switchScenario(switchRule(row, rest), meta).reason;
  const node = change => ({ condition: { freshFilters: [{ ...switchNode, ...change }] } });
  assert.match(reason({}, { direction: 'JIRA_TO_FRESH' }), /direction or conflict/);
  assert.match(reason({}, { conflictResolution: 'JIRA_WINS' }), /direction or conflict/);
  assert.match(reason({}, {}, {}), /metadata/);
  assert.match(reason({ condition: undefined }), /No Freshworks -> Jira mapping row with a condition/);
  assert.match(reason({ condition: { jiraFilters: [switchNode] } }), /No Freshworks -> Jira mapping row/);
  assert.match(reason({ direction: 'JIRA_TO_FRESH' }), /No Freshworks -> Jira mapping row/);
  assert.match(reason({ syncOnUpdate: false }), /customfield_20: The row does not sync on update/);
  for (const change of [{ condition: { freshFilters: [switchNode, switchNode] } }, { condition: { freshFilters: [{ match: 'ALL', conditions: [switchNode] }] } },
    node({ operator: 'CONTAINS' }), node({ operator: undefined }), node({ value: ' ' })]) {
    assert.match(reason(change), /not a single EQUALS or NOT_EQUALS/);
  }
  for (const freshField of ['tags', 'subject', 'description', 'urgency']) assert.match(reason({ freshField }), /source is not a custom field/);
  for (const field of ['tags', 'subject', 'resolution_notes', 'cf_source']) assert.match(reason(node({ field })), /another custom field, urgency or impact/);
  for (const value of ['0', '4', 'High']) assert.match(reason(node({ field: 'urgency', value })), /not 1, 2 or 3/);
  for (const jiraField of ['summary', 'customfield_4', 'customfield_21']) assert.match(reason({ jiraField }), /not a text custom field/);
  assert.match(reason({}, { jiraCustomFieldForTicketId: 'customfield_20' }), /not a text custom field/);
  assert.match(reason({ valueMapping: [{ from: 'a', to: 'b' }] }), /Value mappings/);
  assert.match(reason({ emptyFallback: 'x' }), /empty fallbacks/);
  assert.match(reason({}, { fieldMappings: [switchRow, { jiraField: 'customfield_20', freshField: 'cf_b' }] }), /More than one mapping/);
  assert.equal(reason({}, { fieldMappings: [switchRow, { jiraField: 'customfield_20', freshField: 'cf_b', direction: 'JIRA_TO_FRESH' }] }), undefined);
  for (const triggerFilters of [{ freshFilters: { synced: [{ field: 'cf_switch', operator: 'EQUALS', value: 'x' }] } },
    { freshFilters: [{ field: 'custom_fields.cf_source', operator: 'IS_NOT_EMPTY', value: '' }] },
    { jiraFilters: { all: [{ field: 'customfield_20', operator: 'IS_NOT_EMPTY', value: '' }] } }]) {
    assert.match(reason({}, { triggerFilters }), /trigger filter/);
  }
  assert.match(reason(notesRow, { triggerFilters: { freshFilters: [{ field: 'urgency', operator: 'EQUALS', value: '3' }] } }), /trigger filter/);
});

test('typed custom field scenarios leave a row with a Freshworks condition to the condition check', () => {
  const typed = rule => customFieldScenarios(rule, textMeta, { prefix, now, classifyFreshField: classifyStandard });
  const [paragraph] = typed(switchRule({ ...notesRow, jiraField: 'customfield_3' }));
  assert.equal(paragraph.type, 'textarea');
  assert.match(paragraph.reason, /fresh_condition_switch_to_jira/);
  const [jiraOnly] = typed(switchRule({ jiraField: 'customfield_3', condition: { jiraFilters: [switchNode], freshFilters: [] } }));
  assert.equal(jiraOnly.reason, undefined);
  const several = typed({ ...switchRule(), fieldMappings: [{ ...switchRow, jiraField: 'customfield_3' }, { jiraField: 'customfield_3', freshField: 'cf_b' }] });
  assert.deepEqual(several.map(entry => entry.reason), ['More than one mapping writes this Jira field', 'More than one mapping writes this Jira field']);
});

/** A pair synced by a fake Hub; `fault` breaks one part of the condition behaviour. */
async function runSwitch({ row = {}, fault, write: beforeWrite = () => {}, checkAbort } = {}) {
  const scenario = switchScenario(switchRule(row));
  const { freshField, condition: { freshFilters: [node] } } = { ...switchRow, ...row };
  const ticket = { custom_fields: {} }, fields = { customfield_20: null };
  const stored = name => name.startsWith('cf_') || name.startsWith('custom_fields.') ? ticket.custom_fields[name.replace('custom_fields.', '')] : ticket[name];
  const writes = [], steps = [];
  let seenSource;
  const failures = await runConditionScenario({ scenario, checkAbort,
    readCondition: async () => scenario.readCondition(ticket), readSource: async () => scenario.readFresh(ticket), readTarget: async () => scenario.readJira(fields),
    write: async changes => {
      beforeWrite(changes); writes.push(changes);
      const { customFields, ...top } = scenario.freshUpdate(changes);
      Object.assign(ticket, top); Object.assign(ticket.custom_fields, customFields);
    },
    sync: async () => {
      const source = stored(freshField);
      const met = fault === 'ignoresCondition' || String(stored(node.field)) === node.value;
      if (met && !(fault === 'sendsOnlySourceChanges' && source === seenSource)) fields.customfield_20 = source;
      if (!met && fault === 'clearsWhenUnmet') fields.customfield_20 = null;
      seenSource = source;
    },
    waitSource: async (value, read) => assert.equal(String(await read()), String(value)),
    waitMapped: async (value, target, readSource, readTarget) => {
      assert.equal(await readSource(), value);
      if (await readTarget() !== target) throw Object.assign(new Error('not observed'), { code: 'MAPPING_VALUE_NOT_OBSERVED' });
    },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  return { failures, steps, writes, fields, ticket };
}

test('the condition switch passes against a pair that behaves and changes only the condition at a switch', async () => {
  for (const [row, met, unmet] of [[{}, 'yes', `${prefix}-other`], [notesRow, 3, 1]]) {
    const { failures, steps, writes, fields } = await runSwitch({ row });
    assert.deepEqual(failures, []);
    assert.deepEqual(steps.map(step => [step.phase, step.status]),
      [['unmet', 'passed'], ['switch_on', 'passed'], ['unmet_again', 'passed'], ['switch_on_again', 'passed']]);
    assert.deepEqual(writes, [{ condition: unmet, source: `${prefix} condition first` }, { condition: met },
      { condition: unmet, source: `${prefix} condition second` }, { condition: met }]);
    assert.equal(fields.customfield_20, `${prefix} condition second`);
  }
  assert.equal((await runSwitch({ row: notesRow })).ticket.urgency, 3);
});

test('the condition switch fails on each way of getting the condition wrong and stops there', async () => {
  for (const [fault, phase, reason, count] of [
    ['ignoresCondition', 'unmet', 'JIRA_CHANGED_WHILE_UNMET', 1],
    ['sendsOnlySourceChanges', 'switch_on', 'MAPPING_VALUE_NOT_OBSERVED', 2],
    ['clearsWhenUnmet', 'unmet_again', 'JIRA_CHANGED_WHILE_UNMET', 3]
  ]) {
    const { failures, steps } = await runSwitch({ fault });
    assert.deepEqual(failures.map(step => [step.phase, step.status, step.reason]), [[phase, 'failed', reason]], fault);
    assert.equal(steps.length, count, fault);
  }
});

test('the condition switch reports an unsupported write and stops before a write after cancellation', async () => {
  const unsupported = await runSwitch({ write: () => { throw new UnsupportedFieldCheck('No such field'); } });
  assert.deepEqual(unsupported.failures.map(step => [step.status, step.reason]), [['unsupported', 'No such field']]);
  let cancelled = false, attempts = 0;
  await assert.rejects(runSwitch({ write: () => { attempts++; cancelled = true; }, checkAbort: () => { if (cancelled) throw new Error('Interrupted'); } }), /Interrupted/);
  assert.equal(attempts, 1);
});
