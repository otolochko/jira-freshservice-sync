import test from 'node:test';
import assert from 'node:assert/strict';
import { choiceLabels, freshStatusChoices, normalizeName, suggestFieldMappings, suggestPriorityMappings, suggestStatusMappings } from '../services/setup/autoMapping.js';
import { matchesTriggerFilters } from '../services/sync/triggerFilters.js';
import { RULE_TEMPLATES } from '../services/setup/ruleTemplates.js';

const TEXT = 'com.atlassian.jira.plugin.system.customfieldtypes:textfield';
const jText = (id: string, name: string) => ({ fieldId: id, name, schema: { type: 'string', custom: TEXT } });
const jNumber = (id: string, name: string) => ({ fieldId: id, name, schema: { type: 'number' } });
const jSelect = (id: string, name: string, values: string[]) => ({ fieldId: id, name, schema: { type: 'option' }, allowedValues: values.map(value => ({ value })) });
const fField = (name: string, label: string, type: string, extra: Record<string, unknown> = {}) => ({ name, label, type, default: false, ...extra });

test('normalizeName strips case, diacritics, cf_ prefix and punctuation', () => {
  assert.equal(normalizeName('  Cf_Customer-Tier  '), 'customer tier');
  assert.equal(normalizeName('Café  Région'), 'cafe region');
  assert.equal(normalizeName('cf_cf_x'), 'cf x');
});

test('unique name matches pair; ambiguous names are skipped; non-custom fields are ignored', () => {
  const { mappings, skipped } = suggestFieldMappings(
    [jText('customfield_1', 'Customer'), jText('customfield_2', 'Region'), jText('customfield_3', 'Region 2'), jText('summary', 'Subject')],
    [fField('cf_customer_1', 'Customer', 'custom_text'), fField('cf_region_a', 'Region', 'custom_text'), fField('cf_region_b', 'cf_region', 'custom_text'),
      { name: 'subject', label: 'Subject', type: 'default_subject', default: true }],
    'BIDIRECTIONAL'
  );
  assert.deepEqual(mappings.map(m => [m.jiraField, m.freshField, m.direction]), [['customfield_1', 'cf_customer_1', 'BIDIRECTIONAL']]);
  assert.equal(mappings[0].syncOnCreate, true);
  assert.ok(mappings[0].reason);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /Ambiguous/);
});

test('Freshservice custom fields are recognised by default_field: false without a cf_ prefix', () => {
  const { mappings } = suggestFieldMappings(
    [jText('customfield_1', 'Asset tag'), jText('customfield_2', 'Subject')],
    [{ name: 'asset_tag', label: 'Asset tag', type: 'custom_text', default_field: false },
      { name: 'subject', label: 'Subject', type: 'custom_text', default_field: true }],
    'BIDIRECTIONAL'
  );
  assert.deepEqual(mappings.map(m => [m.jiraField, m.freshField]), [['customfield_1', 'asset_tag']]);
});

test('type table: text, number and decimal follow the rule direction; other types are skipped', () => {
  const jira = [jText('customfield_1', 'A'), jNumber('customfield_2', 'B'), jNumber('customfield_3', 'C'),
    { fieldId: 'customfield_4', name: 'D', schema: { type: 'string', custom: 'x:textarea' } },
    { fieldId: 'customfield_5', name: 'E', schema: { type: 'string', custom: TEXT } }];
  const fresh = [fField('cf_a', 'A', 'custom_text'), fField('cf_b', 'B', 'custom_number'), fField('cf_c', 'C', 'custom_decimal'),
    fField('cf_d', 'D', 'custom_paragraph'), fField('cf_e', 'E', 'custom_number')];
  const { mappings, skipped } = suggestFieldMappings(jira, fresh, 'FRESH_TO_JIRA');
  assert.deepEqual(mappings.map(m => [m.jiraField, m.direction]), [['customfield_1', 'FRESH_TO_JIRA'], ['customfield_2', 'FRESH_TO_JIRA'], ['customfield_3', 'FRESH_TO_JIRA']]);
  assert.deepEqual(skipped.map(s => s.field).sort(), ['customfield_4', 'customfield_5']);
  for (const s of skipped) assert.match(s.reason, /map manually/);
});

test('select to dropdown is JIRA_TO_FRESH only: downgraded under BIDIRECTIONAL, skipped under FRESH_TO_JIRA', () => {
  const jira = [jSelect('customfield_9', 'Tier', ['Gold'])];
  const fresh = [fField('cf_tier', 'Tier', 'custom_dropdown', { choices: ['Gold'] })];
  const both = suggestFieldMappings(jira, fresh, 'BIDIRECTIONAL');
  assert.equal(both.mappings[0].direction, 'JIRA_TO_FRESH');
  assert.match(both.mappings[0].reason, /downgraded/);
  assert.equal(suggestFieldMappings(jira, fresh, 'JIRA_TO_FRESH').mappings[0].direction, 'JIRA_TO_FRESH');
  const inbound = suggestFieldMappings(jira, fresh, 'FRESH_TO_JIRA');
  assert.equal(inbound.mappings.length, 0);
  assert.equal(inbound.skipped.length, 1);
});

test('select value mapping handles string and object choices, omits case-only differences and reports unmatched options', () => {
  const jira = [jSelect('customfield_9', 'Tier', ['Gold', 'Silver', 'Bronze plan', 'Platinum'])];
  for (const choices of [
    ['gold', 'Silver', 'Bronze-plan'],
    [{ id: 1, value: 'gold' }, { id: 2, value: 'Silver' }, { id: 3, value: 'Bronze-plan' }],
    [{ value: 'gold', label: 'x' }, { value: 'Silver' }, { value: 'Bronze-plan' }],
    { gold: 1, Silver: 2, 'Bronze-plan': 3 }
  ]) {
    const { mappings, skipped } = suggestFieldMappings(jira, [fField('cf_tier', 'Tier', 'custom_dropdown', { choices })], 'JIRA_TO_FRESH');
    assert.deepEqual(mappings[0].valueMapping, [{ from: 'Bronze plan', to: 'Bronze-plan' }]);
    assert.deepEqual(skipped.map(s => [s.side, s.field, s.value]), [['jira', 'customfield_9', 'Platinum']]);
  }
  assert.deepEqual(choiceLabels([[12, 'Gold']]), ['Gold']);
});

test('statuses: keywords beat categories, preferred status first, one creation default', () => {
  const { mappings, skipped } = suggestStatusMappings([
    { name: 'Backlog', category: 'To Do' },
    { name: 'Reopened', category: 'To Do' },
    { name: 'To Do', category: 'To Do' },
    { name: 'Closed', category: 'Done' },
    { name: 'Done', category: 'Done' },
    { name: 'Resolved', category: 'Done' },
    { name: 'Waiting for customer', category: 'In Progress' },
    { name: 'Working', category: 'In Progress' },
    { name: 'Weird' }
  ]);
  assert.deepEqual(mappings.map(m => [m.jiraStatus, m.freshStatus]), [
    ['To Do', '2'], ['Backlog', '2'], ['Reopened', '2'],
    ['Waiting for customer', '3'], ['Working', '3'],
    ['Done', '4'], ['Resolved', '4'],
    ['Closed', '5']
  ]);
  assert.deepEqual(mappings.filter(m => m.isCreationDefault).map(m => m.jiraStatus), ['To Do']);
  assert.deepEqual(skipped.map(s => s.value), ['Weird']);
  assert.ok(mappings.every(m => m.reason));
  assert.equal(suggestStatusMappings([{ name: 'Custom', category: 'new' }]).mappings[0].freshStatus, '2');
});

// Shapes verified on the live sandboxes (2026-12-03).
const FRESHSERVICE_STATUS = { name: 'status', label: 'Status', choices: [
  { id: 3, value: 'Pending', requester_display_value: 'Awaiting your reply' },
  { id: 2, value: 'Open', requester_display_value: 'Being processed' },
  { id: 4, value: 'Resolved', requester_display_value: 'This request has been resolved' },
  { id: 5, value: 'Closed', requester_display_value: 'This request has been closed' }
] };
const FRESHDESK_STATUS = { name: 'status', label: 'Status', choices: {
  2: ['Open', 'Open'], 3: ['Pending', 'Awaiting your Reply'], 4: ['Resolved', 'This ticket has been Resolved'], 5: ['Closed', 'This ticket has been Closed'],
  6: ['Waiting on Customer', 'Awaiting your Reply'], 7: ['Waiting on Third Party', 'Being Processed'], 9000: ['Assigned to AI Agent', 'Being Processed']
} };

test('freshStatusChoices reads the Freshservice and Freshdesk status shapes, sorted by code', () => {
  const other = { name: 'priority', choices: [{ id: 1, value: 'Low' }] };
  assert.deepEqual(freshStatusChoices([other, FRESHSERVICE_STATUS]), [
    { id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 4, name: 'Resolved' }, { id: 5, name: 'Closed' }
  ]);
  // Freshdesk: id -> [agent label, customer label]; the agent label is the status name.
  assert.deepEqual(freshStatusChoices([FRESHDESK_STATUS, other]), [
    { id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 4, name: 'Resolved' }, { id: 5, name: 'Closed' },
    { id: 6, name: 'Waiting on Customer' }, { id: 7, name: 'Waiting on Third Party' }, { id: 9000, name: 'Assigned to AI Agent' }
  ]);
});

test('freshStatusChoices accepts [id, label] pairs, plain string values and label/name keys', () => {
  assert.deepEqual(freshStatusChoices([{ name: 'status', choices: [[6, 'On hold'], ['2', 'Open']] }]), [{ id: 2, name: 'Open' }, { id: 6, name: 'On hold' }]);
  assert.deepEqual(freshStatusChoices([{ name: 'status', choices: { 2: 'Open', 8: ' Escalated ' } }]), [{ id: 2, name: 'Open' }, { id: 8, name: 'Escalated' }]);
  assert.deepEqual(freshStatusChoices([{ name: 'status', choices: [{ id: '6', label: 'On hold' }, { id: 7, name: 'Parked' }] }]), [{ id: 6, name: 'On hold' }, { id: 7, name: 'Parked' }]);
});

test('freshStatusChoices keeps positive integer codes with a label, each once, and is empty without a status field', () => {
  assert.deepEqual(freshStatusChoices([{ name: 'status', choices: [
    { id: 2, value: 'Open' }, { id: 2, value: 'Duplicate' }, { id: 0, value: 'Zero' }, { id: -6, value: 'Negative' }, { id: 6.5, value: 'Fraction' },
    { id: 'x', value: 'Letters' }, { id: 7, value: '  ' }, { id: 8 }, { value: 'No id' }, { id: Number.MAX_SAFE_INTEGER + 1, value: 'Huge' }, null, 'Open'
  ] }]), [{ id: 2, name: 'Open' }]);
  for (const fields of [[], [{ name: 'priority', choices: [{ id: 2, value: 'Open' }] }], [{ name: 'status' }], [{ name: 'status', choices: 'Open' }], undefined, null, {}]) {
    assert.deepEqual(freshStatusChoices(fields), [], JSON.stringify(fields));
  }
});

test('statuses: a Freshworks status with the same name wins, custom codes included; keywords stay the fallback', () => {
  const { mappings, skipped } = suggestStatusMappings([
    { name: 'To Do', category: 'To Do' },
    { name: 'Waiting on customer', category: 'In Progress' },
    { name: 'Assigned to AI agent', category: 'In Progress' },
    { name: 'Working', category: 'In Progress' },
    { name: 'Done', category: 'Done' },
    { name: 'Closed', category: 'Done' },
    { name: 'Weird' }
  ], freshStatusChoices([FRESHDESK_STATUS]));
  assert.deepEqual(mappings.map(m => [m.jiraStatus, m.freshStatus]), [
    ['To Do', '2'], ['Working', '3'], ['Done', '4'], ['Closed', '5'], ['Waiting on customer', '6'], ['Assigned to AI agent', '9000']
  ]);
  assert.equal(mappings.find(m => m.jiraStatus === 'Waiting on customer')!.reason, 'Status name "Waiting on customer" matches Freshworks status "Waiting on Customer"');
  assert.equal(mappings.find(m => m.jiraStatus === 'Closed')!.reason, 'Status name "Closed" matches Freshworks status "Closed"');
  assert.match(mappings.find(m => m.jiraStatus === 'Working')!.reason, /category/);
  assert.deepEqual(mappings.filter(m => m.isCreationDefault).map(m => m.jiraStatus), ['To Do']);
  assert.deepEqual(skipped.map(s => s.value), ['Weird']);
});

test('statuses: a name match is preferred for its code and the creation default stays the first code-2 row', () => {
  const fresh = [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }];
  const { mappings } = suggestStatusMappings([
    { name: 'Backlog', category: 'To Do' }, { name: 'In review', category: 'In Progress' }, { name: 'Open', category: 'To Do' }, { name: 'Pending', category: 'In Progress' }
  ], fresh);
  assert.deepEqual(mappings.map(m => [m.jiraStatus, m.freshStatus, Boolean(m.isCreationDefault)]), [
    ['Open', '2', true], ['Backlog', '2', false], ['Pending', '3', false], ['In review', '3', false]
  ]);
  // Without Freshworks statuses the result is unchanged from the keyword rules.
  assert.deepEqual(suggestStatusMappings([{ name: 'Waiting on customer', category: 'In Progress' }]).mappings.map(m => m.freshStatus), ['3']);
  assert.deepEqual(suggestStatusMappings([{ name: 'Waiting on customer', category: 'In Progress' }], []).mappings.map(m => m.freshStatus), ['3']);
});

test('priorities reuse the engine name rules and dedupe by name', () => {
  const result = suggestPriorityMappings([{ name: 'Highest' }, { name: 'High' }, { name: 'Medium' }, { name: 'Low' }, { name: 'low' }, { name: 'Blocker' }]);
  assert.deepEqual(result.map(p => [p.jiraPriority, p.freshPriority]), [['Highest', 4], ['High', 3], ['Medium', 2], ['Low', 1], ['Blocker', 4]]);
  assert.ok(result.every(p => p.reason));
});

test('bug escalation filters match Freshworks tags and Jira labels arrays', () => {
  const t = RULE_TEMPLATES.find(item => item.id === 'bug-escalation')!;
  assert.equal(matchesTriggerFilters({ tags: ['x', 'jira-escalation'] } as any, t.rule.triggerFilters!.freshFilters, undefined, false), true);
  assert.equal(matchesTriggerFilters({ tags: ['x'] } as any, t.rule.triggerFilters!.freshFilters, undefined, false), false);
  assert.equal(matchesTriggerFilters({ fields: { labels: ['freshworks-escalation'] } } as any, t.rule.triggerFilters!.jiraFilters, undefined, false), true);
  assert.equal(matchesTriggerFilters({ fields: { labels: [] } } as any, t.rule.triggerFilters!.jiraFilters, undefined, false), false);
});
