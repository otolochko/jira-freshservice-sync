import test from 'node:test';
import assert from 'node:assert/strict';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import {
  describeSkippedJiraFields,
  shapeJiraFields,
  shapeJiraFieldValue,
  type JiraFieldMeta
} from '../services/sync/jiraFieldShaping.js';
import { jiraFieldMatches } from '../services/sync/linkSnapshots.js';
import { resolveFreshValueToJiraAccount } from '../services/sync/userMapping.js';
import type { IntegrationRule } from '../types/index.js';

const UUID_ACCOUNT = '557058:12345678-1234-1234-1234-123456789abc';
const HEX_ACCOUNT = '5b10ac8d82e05b22cc7d4ef5';
const FALLBACK = '712020:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const integration = {
  userSync: {
    autoMapByEmail: false,
    fallbackJiraAccountId: FALLBACK,
    userMappings: [
      { jiraAccountId: 'acc-ann', jiraEmail: 'ann@jira.example', freshUserId: 42, freshEmail: 'ann@fresh.example' },
      { jiraAccountId: 'acc-bob', jiraEmail: 'Bob@Jira.Example', freshUserId: 43 },
      { jiraAccountId: '', freshUserId: 44, freshEmail: 'blank@fresh.example' }
    ]
  }
} as unknown as IntegrationRule;

const options = [
  { id: '10', value: 'Gold', self: 'https://jira.example/rest/api/3/customFieldOption/10' },
  { id: '11', value: 'Silver tier' },
  { id: '12', value: 'Bronze' }
];

const shape = (meta: JiraFieldMeta, value: unknown) => shapeJiraFieldValue(meta, value, integration);
const ok = (meta: JiraFieldMeta, value: unknown, expected: unknown, label?: string) =>
  assert.deepEqual(shape(meta, value), { value: expected }, label ?? `${JSON.stringify(value)} -> ${JSON.stringify(expected)}`);
const skips = (meta: JiraFieldMeta, value: unknown, reason: RegExp) => {
  const result = shape(meta, value);
  assert.ok('skip' in result, `${JSON.stringify(value)} should be skipped, got ${JSON.stringify(result)}`);
  assert.match(result.skip, reason);
};

test('single select with allowed values matches by value, id, name and "Label (ID: x)", case-insensitively', () => {
  const meta: JiraFieldMeta = { schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' }, allowedValues: options };
  ok(meta, 'Gold', { id: '10' });
  ok(meta, 'gOLD', { id: '10' });
  ok(meta, '  silver TIER ', { id: '11' });
  ok(meta, '12', { id: '12' });
  ok(meta, 12, { id: '12' });
  ok(meta, 'Whatever (ID: 11)', { id: '11' });
  ok(meta, 'Bronze (ID: 999)', { id: '12' }, 'an unknown id falls back to the label');
  skips(meta, 'Platinum (ID: 999)', /"Platinum \(ID: 999\)" is not an allowed value/);
  ok(meta, { id: '10' }, { id: '10' });
  ok(meta, { value: 'bronze' }, { id: '12' });
  ok({ schema: { type: 'option' }, allowedValues: [{ id: '1', name: 'Named' }] }, 'named', { id: '1' });
  ok({ schema: { type: 'option' }, allowedValues: [{ value: 'NoId' }] }, 'noid', { value: 'NoId' });
  skips(meta, 'Platinum', /"Platinum" is not an allowed value/);
  skips(meta, ['Gold'], /list cannot be written to a single select/);
});

test('single select without allowed values sends { value } or the id from "Label (ID: x)"', () => {
  for (const meta of [{ schema: { type: 'option' } }, { schema: { type: 'option' }, allowedValues: [] }] as JiraFieldMeta[]) {
    ok(meta, ' Gold ', { value: 'Gold' });
    ok(meta, 7, { value: '7' });
    ok(meta, 'Gold (ID: 10)', { id: '10' });
    ok(meta, { id: '5', value: 'Five' }, { id: '5', value: 'Five' });
  }
});

test('cascading select writes the parent option only', () => {
  const meta: JiraFieldMeta = {
    schema: { type: 'option-with-child', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect' },
    allowedValues: [{ id: '20', value: 'Hardware', children: [{ id: '21', value: 'Laptop' }] }, { id: '30', value: 'Software' }]
  };
  ok(meta, 'hardware', { id: '20' });
  ok(meta, 'Software (ID: 30)', { id: '30' });
  skips(meta, 'Laptop', /not an allowed value/);
  ok({ schema: { type: 'option-with-child' } }, 'Hardware', { value: 'Hardware' });
});

test('multi select shapes each item, accepts a single string, drops duplicates and skips the field for one bad item', () => {
  const meta: JiraFieldMeta = { schema: { type: 'array', items: 'option' }, allowedValues: options };
  ok(meta, ['Gold', 'bronze'], [{ id: '10' }, { id: '12' }]);
  ok(meta, 'Silver tier', [{ id: '11' }]);
  ok(meta, ['Gold', 'GOLD', '10', 'Gold (ID: 10)'], [{ id: '10' }]);
  ok(meta, ['Gold', '', null], [{ id: '10' }], 'empty items are dropped');
  skips(meta, ['Gold', 'Platinum'], /"Platinum" is not an allowed value/);
  ok({ schema: { type: 'array', items: 'option' } }, ['A', 'B', 'A'], [{ value: 'A' }, { value: 'B' }]);
});

test('user picker resolves agent ids, e-mails and raw account ids through the user mappings, never the fallback', () => {
  const meta: JiraFieldMeta = { schema: { type: 'user', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:userpicker' } };
  ok(meta, 42, { accountId: 'acc-ann' });
  ok(meta, '42', { accountId: 'acc-ann' });
  ok(meta, ' 43 ', { accountId: 'acc-bob' });
  ok(meta, 'ANN@fresh.example', { accountId: 'acc-ann' });
  ok(meta, 'ann@jira.example', { accountId: 'acc-ann' });
  ok(meta, 'bob@jira.example', { accountId: 'acc-bob' });
  ok(meta, UUID_ACCOUNT, { accountId: UUID_ACCOUNT });
  ok(meta, HEX_ACCOUNT, { accountId: HEX_ACCOUNT });
  ok(meta, { accountId: 'acc-x', displayName: 'X' }, { accountId: 'acc-x' });
  skips(meta, 99, /no Jira user is mapped to "99"/);
  skips(meta, 'nobody@example.com', /no Jira user is mapped/);
  skips(meta, 'Ann Smith', /no Jira user is mapped/);
  skips(meta, 44, /no Jira user is mapped/);
  skips(meta, ['acc-ann'], /list cannot be written to a single user field/);
  ok(meta, '', null);
  ok(meta, null, null);
  for (const value of [99, 'nobody@example.com', 'Ann Smith']) {
    assert.ok(!JSON.stringify(shape(meta, value)).includes(FALLBACK), `fallback must not be used for ${value}`);
  }
});

test('multi user picker shapes each user, drops duplicates and skips the field for an unmapped one', () => {
  const meta: JiraFieldMeta = { schema: { type: 'array', items: 'user' } };
  ok(meta, [42, 'bob@jira.example', '42', UUID_ACCOUNT], [{ accountId: 'acc-ann' }, { accountId: 'acc-bob' }, { accountId: UUID_ACCOUNT }]);
  ok(meta, 'ann@fresh.example', [{ accountId: 'acc-ann' }]);
  skips(meta, [42, 99], /no Jira user is mapped to "99"/);
  ok(meta, [], []);
});

test('components and versions resolve to { id } from allowed values or { name } without them', () => {
  const components: JiraFieldMeta = { schema: { type: 'array', items: 'component', system: 'components' }, allowedValues: [{ id: '100', name: 'Backend' }, { id: '101', name: 'Frontend' }] };
  ok(components, ['backend', 'Frontend'], [{ id: '100' }, { id: '101' }]);
  skips(components, ['Backend', 'Mobile'], /"Mobile" is not an allowed value/);
  ok({ schema: { type: 'array', items: 'component' } }, ['Backend', 'Ops (ID: 7)'], [{ name: 'Backend' }, { id: '7' }]);
  const versions: JiraFieldMeta = { schema: { type: 'array', items: 'version', system: 'fixVersions' }, allowedValues: [{ id: '200', name: '1.0' }] };
  ok(versions, '1.0', [{ id: '200' }]);
  const single: JiraFieldMeta = { schema: { type: 'version', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:version' }, allowedValues: [{ id: '200', name: '1.0' }] };
  ok(single, '1.0', { id: '200' });
  skips(single, '2.0', /not an allowed value/);
  skips(single, ['1.0'], /list cannot be written to a single version field/);
  ok({ schema: { type: 'component' } }, 'Backend', { name: 'Backend' });
  skips({ schema: { type: 'component' } }, ['Backend'], /single component field/);
});

test('number fields take numbers and numeric text only', () => {
  const meta: JiraFieldMeta = { schema: { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } };
  ok(meta, 5, 5);
  ok(meta, 2.5, 2.5);
  ok(meta, '5', 5);
  ok(meta, ' -1.25 ', -1.25);
  ok(meta, 0, 0);
  skips(meta, 'abc', /"abc" is not a number/);
  skips(meta, '5 apples', /not a number/);
  skips(meta, Number.NaN, /not a number/);
  skips(meta, [5], /list cannot be written to a number field/);
  ok(meta, '  ', null);
});

test('date fields take the calendar date of a date or a timestamp', () => {
  const meta: JiraFieldMeta = { schema: { type: 'date', system: 'duedate' } };
  ok(meta, '2026-12-04', '2026-12-04');
  ok(meta, ' 2026-12-04T23:30:00Z ', '2026-12-04');
  ok(meta, '2026-12-04T23:30:00-05:00', '2026-12-04', 'the written calendar date is kept, not converted to UTC');
  ok(meta, '2026-12-04 10:00:00', '2026-12-04');
  skips(meta, '04/12/2026', /is not a date \(YYYY-MM-DD\)/);
  skips(meta, 'tomorrow', /not a date/);
  skips(meta, '2026-12-4', /not a date/);
  skips(meta, '2026-02-30', /not a date/);
  skips(meta, '2026-13-01', /not a date/);
  ok(meta, '2028-02-29', '2028-02-29', 'a leap day exists');
  ok(meta, '', null);
});

test('datetime fields are sent as UTC in the Jira format', () => {
  const meta: JiraFieldMeta = { schema: { type: 'datetime', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datetime' } };
  ok(meta, '2026-12-04', '2026-12-04T00:00:00.000+0000');
  ok(meta, '2026-12-04T10:00:00Z', '2026-12-04T10:00:00.000+0000');
  ok(meta, '2026-12-04T10:00:00.123Z', '2026-12-04T10:00:00.123+0000');
  ok(meta, '2026-12-04T12:00:00+02:00', '2026-12-04T10:00:00.000+0000');
  ok(meta, '2026-12-04T01:00:00-05:00', '2026-12-04T06:00:00.000+0000');
  skips(meta, 'not a date', /"not a date" is not a date and time/);
  skips(meta, '12/04/2026 10:00', /not a date and time/);
  skips(meta, '2026-12-04Tgarbage', /not a date and time/);
  skips(meta, '2026-02-30T10:00:00Z', /not a date and time/); // no roll-over into March
  skips(meta, '2026-12-04T25:00:00Z', /not a date and time/);
  ok(meta, '2026-12-04T10:00:00', '2026-12-04T10:00:00.000+0000', 'no offset is UTC, not the server time zone');
  ok(meta, '2026-12-04 10:00', '2026-12-04T10:00:00.000+0000');
  ok(meta, '2026-12-04T12:00:00.123+0200', '2026-12-04T10:00:00.123+0000');
  ok(meta, null, null);
});

test('labels are a list without spaces; one label with a space skips the field', () => {
  const meta: JiraFieldMeta = { schema: { type: 'array', items: 'string', system: 'labels' } };
  ok(meta, ['alpha', 'beta'], ['alpha', 'beta']);
  ok(meta, ' alpha ', ['alpha']);
  ok(meta, ['alpha', 'alpha', 'beta'], ['alpha', 'beta']);
  ok(meta, [1, 'two'], ['1', 'two']);
  skips(meta, 'two words', /label "two words" contains a space/);
  skips(meta, ['ok', 'not ok'], /contains a space/);
  skips(meta, [{ name: 'x' }], /a label must be text/);
  ok(meta, '', []);
  ok(meta, null, []);
});

test('paragraph (textarea) and environment fields are sent as ADF built from text or HTML', () => {
  const textarea: JiraFieldMeta = { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } };
  const text = 'First line\nSecond line';
  const html = '<p><strong>Bold</strong> and <em>italic</em></p>';
  ok(textarea, text, descriptionToAdf(text));
  ok(textarea, html, descriptionToAdf(html));
  ok(textarea, 12, descriptionToAdf('12'));
  ok(textarea, ['a', 'b'], descriptionToAdf('a, b'));
  skips(textarea, { a: 1 }, /object cannot be written as text/);
  ok(textarea, '', null);
  const environment: JiraFieldMeta = { schema: { type: 'string', system: 'environment' } };
  ok(environment, text, descriptionToAdf(text));
});

test('single-line text fields get the value as text', () => {
  const meta: JiraFieldMeta = { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } };
  ok(meta, 'plain', 'plain');
  ok(meta, 'Line\nwith <b>html</b>', 'Line\nwith <b>html</b>', 'a single-line field is never turned into ADF');
  ok(meta, 5, '5');
  ok(meta, true, 'true');
  ok(meta, false, 'false');
  ok(meta, ['a', 2, '', 'c'], 'a, 2, c');
  skips(meta, [{ id: 1 }], /list of objects cannot be written as text/);
  skips(meta, { id: 1 }, /object cannot be written as text/);
  ok({ schema: { type: 'string', system: 'summary' } }, 'Summary', 'Summary');
});

test('unknown schema types and array items keep the value unchanged', () => {
  const value = { requestType: 'x', nested: [1, 2] };
  ok({ schema: { type: 'sd-customerrequesttype' } }, value, value);
  ok({ schema: { type: 'any' } }, 'raw', 'raw');
  ok({ schema: {} }, 'raw', 'raw');
  ok({ schema: { type: 'array', items: 'json' } }, ['x', { y: 1 }], ['x', { y: 1 }]);
  ok({ schema: { type: 'array', items: 'issuelinks' } }, 'x', 'x');
});

test('an empty value clears the field: [] for list fields, null for every other type', () => {
  const lists: JiraFieldMeta[] = [
    { schema: { type: 'array', items: 'option' }, allowedValues: options },
    { schema: { type: 'array', items: 'user' } },
    { schema: { type: 'array', items: 'string' } },
    { schema: { type: 'array', items: 'component' } },
    { schema: { type: 'array', items: 'json' } }
  ];
  const singles: JiraFieldMeta[] = [
    { schema: { type: 'option' }, allowedValues: options },
    { schema: { type: 'option-with-child' } },
    { schema: { type: 'user' } },
    { schema: { type: 'version' } },
    { schema: { type: 'number' } },
    { schema: { type: 'date' } },
    { schema: { type: 'datetime' } },
    { schema: { type: 'string', custom: 'x:textarea' } },
    { schema: { type: 'string' } },
    { schema: { type: 'unknown-type' } }
  ];
  for (const empty of [undefined, null, '', '   ', []]) {
    for (const meta of lists) ok(meta, empty, [], `${JSON.stringify(meta.schema)} with ${JSON.stringify(empty)}`);
    for (const meta of singles) ok(meta, empty, null, `${JSON.stringify(meta.schema)} with ${JSON.stringify(empty)}`);
  }
});

test('shapeJiraFields shapes fields with a schema and keeps the others as mapped', () => {
  const fields = { customfield_1: 'gold', customfield_2: 'Platinum', customfield_3: '5', customfield_4: 'raw', summary: 'S', customfield_5: 'two words' };
  const meta = {
    customfield_1: { schema: { type: 'option' }, allowedValues: options },
    customfield_2: { schema: { type: 'option' }, allowedValues: options },
    customfield_3: { schema: { type: 'number' } },
    customfield_4: { name: 'No schema' },
    customfield_5: { schema: { type: 'array', items: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:labels' } }
  };
  const result = shapeJiraFields(fields, meta, integration);
  assert.deepEqual(result.fields, { customfield_1: { id: '10' }, customfield_3: 5, customfield_4: 'raw', summary: 'S' });
  assert.deepEqual(result.skipped, [
    { field: 'customfield_2', reason: '"Platinum" is not an allowed value' },
    { field: 'customfield_5', reason: 'label "two words" contains a space' }
  ]);
  assert.equal(describeSkippedJiraFields(result.skipped),
    'Jira field value not written: customfield_2 ("Platinum" is not an allowed value); customfield_5 (label "two words" contains a space)');

  assert.deepEqual(shapeJiraFields(fields, undefined, integration), { fields, skipped: [] });
  assert.deepEqual(shapeJiraFields(fields, {}, integration), { fields, skipped: [] });
  assert.deepEqual(shapeJiraFields({}, meta, integration), { fields: {}, skipped: [] });
});

test('resolveFreshValueToJiraAccount maps agent ids and e-mails, accepts account ids and never uses the fallback', () => {
  const resolve = (value: unknown, rule: IntegrationRule = integration) => resolveFreshValueToJiraAccount(value, rule);
  for (const empty of [undefined, null, '', '   ']) assert.equal(resolve(empty), null);
  assert.equal(resolve(42), 'acc-ann');
  assert.equal(resolve('42'), 'acc-ann');
  assert.equal(resolve(43), 'acc-bob');
  assert.equal(resolve(99), undefined);
  assert.equal(resolve(44), undefined, 'a mapping without an account id is no match');
  assert.equal(resolve('blank@fresh.example'), undefined);
  assert.equal(resolve('Ann@Fresh.Example'), 'acc-ann');
  assert.equal(resolve('ann@jira.example'), 'acc-ann');
  assert.equal(resolve('BOB@jira.example'), 'acc-bob');
  assert.equal(resolve('nobody@example.com'), undefined);
  assert.equal(resolve(UUID_ACCOUNT), UUID_ACCOUNT);
  assert.equal(resolve(UUID_ACCOUNT.toUpperCase()), UUID_ACCOUNT.toUpperCase());
  assert.equal(resolve(FALLBACK), FALLBACK, 'a valid account id is taken as written');
  assert.equal(resolve(HEX_ACCOUNT), HEX_ACCOUNT);
  assert.equal(resolve('acc-ann'), 'acc-ann', 'an account id listed in the mappings is accepted');
  assert.equal(resolve('acc-unknown'), undefined);
  assert.equal(resolve('5b10ac8d82e05b22cc7d4ef'), undefined, '23 hex digits are not an account id');
  assert.equal(resolve('557058:not-a-uuid'), undefined);
  assert.equal(resolve('Ann Smith'), undefined);
  assert.equal(resolve({ accountId: 'acc-x' }), 'acc-x');
  assert.equal(resolve({ accountId: '' }), undefined);
  assert.equal(resolve({ emailAddress: 'ann@jira.example' }), undefined);

  const noMappings = { userSync: { autoMapByEmail: true, userMappings: [], fallbackJiraAccountId: FALLBACK } } as unknown as IntegrationRule;
  assert.equal(resolve(42, noMappings), undefined);
  assert.equal(resolve('ann@jira.example', noMappings), undefined);
  assert.equal(resolve(UUID_ACCOUNT, noMappings), UUID_ACCOUNT);
  assert.equal(resolve(42, {} as IntegrationRule), undefined, 'a rule without userSync resolves nothing');
});

test('jiraFieldMatches tolerates how Jira rewrites a saved value', () => {
  const avatars = (n: number) => ({ '48x48': `https://avatar.example/${n}/48` });
  // List order and expanded option objects with self links.
  assert.equal(jiraFieldMatches([{ id: '10' }, { id: '12' }], [
    { id: '12', value: 'Bronze', self: 'https://jira.example/12' },
    { id: '10', value: 'Gold', self: 'https://jira.example/10' }
  ]), true);
  assert.equal(jiraFieldMatches(['b', 'a', 'a'], ['a', 'b', 'a']), true);
  assert.equal(jiraFieldMatches({ id: '10', self: 'https://old.example/10' }, { id: '10', self: 'https://new.example/10' }), true);
  assert.equal(jiraFieldMatches({ id: '10', iconUrl: 'a', avatarUrls: avatars(1) }, { id: '10', iconUrl: 'b', avatarUrls: avatars(2) }), true);
  assert.equal(jiraFieldMatches('Gold', { id: '10', value: 'Gold' }), true);
  assert.equal(jiraFieldMatches('Backend', { id: '100', name: 'Backend' }), true);
  // Empty values: null, undefined, '' and [] are one value.
  for (const expected of [null, '', []]) {
    for (const actual of [null, undefined, '', []]) {
      assert.equal(jiraFieldMatches(expected, actual), true, `${JSON.stringify(expected)} vs ${JSON.stringify(actual)}`);
    }
  }
  // ADF documents that render the same (extra attrs, localId, version).
  const written = descriptionToAdf('Hello world');
  const observed = {
    type: 'doc', version: 1,
    content: [{ type: 'paragraph', attrs: { localId: 'a1b2c3' }, content: [{ type: 'text', text: 'Hello world' }] }]
  };
  assert.equal(jiraFieldMatches(written, observed), true);
  assert.equal(jiraFieldMatches({ ...written, version: 1 }, { ...observed, version: 2 }), true);
  // Users compare by account id only.
  assert.equal(jiraFieldMatches(
    { accountId: 'acc-ann', displayName: 'Ann', avatarUrls: avatars(1), active: true },
    { accountId: 'acc-ann', displayName: 'Ann Smith', avatarUrls: avatars(2), active: false, emailAddress: 'ann@jira.example' }
  ), true);
  assert.equal(jiraFieldMatches([{ accountId: 'a' }, { accountId: 'b' }], [{ accountId: 'b', displayName: 'B' }, { accountId: 'a' }]), true);
  // The same instant in another offset.
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00.000+0000', '2026-12-04T12:00:00.000+0200'), true);
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00.000+0000', '2026-12-04T10:00:00Z'), true);
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00Z', '2026-12-04T12:00:00+02:00'), true);
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00.000-0530', '2026-12-04T15:30:00.000+0000'), true);
});

test('jiraFieldMatches still reports real changes', () => {
  assert.equal(jiraFieldMatches({ id: '10' }, { id: '11', value: 'Silver tier' }), false);
  assert.equal(jiraFieldMatches('Gold', { id: '12', value: 'Bronze' }), false);
  assert.equal(jiraFieldMatches({ id: '10' }, null), false);
  assert.equal(jiraFieldMatches({ id: '10' }, [{ id: '10' }]), false);
  assert.equal(jiraFieldMatches([{ id: '10' }], [{ id: '10' }, { id: '12' }]), false);
  assert.equal(jiraFieldMatches([{ id: '10' }, { id: '12' }], [{ id: '10' }]), false);
  assert.equal(jiraFieldMatches([{ id: '10' }, { id: '10' }], [{ id: '10' }, { id: '12' }]), false, 'each expected item claims its own match');
  assert.equal(jiraFieldMatches(['a'], null), false);
  assert.equal(jiraFieldMatches(['a'], 'a'), false);
  assert.equal(jiraFieldMatches({ accountId: 'acc-ann', displayName: 'Ann' }, { accountId: 'acc-bob', displayName: 'Ann' }), false);
  assert.equal(jiraFieldMatches({ accountId: 'acc-ann' }, null), false);
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00.000+0000', '2026-12-04T10:00:01.000+0000'), false);
  assert.equal(jiraFieldMatches('2026-12-04T10:00:00.000+0000', '2026-12-04T10:00:00.000+0200'), false);
  assert.equal(jiraFieldMatches('2026-12-04', '2026-12-04T00:00:00.000+0000'), false, 'a date alone is not a datetime');
  assert.equal(jiraFieldMatches(descriptionToAdf('Hello world'), descriptionToAdf('Hello there')), false);
  assert.equal(jiraFieldMatches(descriptionToAdf('Hello'), descriptionToAdf('<p><strong>Hello</strong></p>')), false);
  assert.equal(jiraFieldMatches(descriptionToAdf('Hello'), null), false);
  assert.equal(jiraFieldMatches(null, 'x'), false);
  assert.equal(jiraFieldMatches('', [{ id: '1' }]), false);
  assert.equal(jiraFieldMatches([], { id: '1' }), false);
  assert.equal(jiraFieldMatches(5, '5'), false);
  assert.equal(jiraFieldMatches({ id: '10', self: 'a' }, { self: 'a' }), false, 'a volatile key alone never makes a match');
});

test('only Jira labels forbid spaces; another list of text keeps its items', () => {
  const appField: JiraFieldMeta = { schema: { type: 'array', items: 'string', custom: 'ari:cloud:ecosystem::extension/x' } };
  ok(appField, ['High priority', 'EMEA', 'EMEA'], ['High priority', 'EMEA']);
  ok(appField, 'High priority', ['High priority']);
  skips(appField, [{ a: 1 }], /a list item must be text/);
  skips({ schema: { type: 'array', items: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:labels' } }, ['two words'], /contains a space/);
});

test('a missing baseline is the empty value: it never matches a value that is set', () => {
  assert.equal(jiraFieldMatches(undefined, { self: 'x', id: '3', value: 'Medium' }), false);
  assert.equal(jiraFieldMatches(undefined, { accountId: 'a', displayName: 'A' }), false);
  assert.equal(jiraFieldMatches(undefined, { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }), false);
  assert.equal(jiraFieldMatches(undefined, 'text'), false);
  assert.equal(jiraFieldMatches(undefined, 0), false);
  for (const empty of [undefined, null, '', []]) assert.equal(jiraFieldMatches(undefined, empty), true);
});

test('a disabled option is never written: an enabled one with the same name wins, else the field is skipped', () => {
  const meta: JiraFieldMeta = { schema: { type: 'option' }, allowedValues: [
    { id: '1', value: 'Gold', disabled: true }, { id: '2', value: 'gold' }, { id: '3', value: 'Retired', disabled: true }] };
  ok(meta, 'Gold', { id: '2' });
  skips(meta, 'Retired', /"Retired" is a disabled option/);
  skips(meta, 'Retired (ID: 3)', /is a disabled option/);
  skips({ schema: { type: 'array', items: 'option' }, allowedValues: meta.allowedValues }, ['gold', 'Retired'], /"Retired" is a disabled option/);
});

test('with a time zone of dates an instant is the day it falls on there; a date alone keeps its day (JFSHD-206)', () => {
  const date: JiraFieldMeta = { schema: { type: 'date' } };
  const datetime: JiraFieldMeta = { schema: { type: 'datetime' } };
  const day = (value: string, zone?: string) => shapeJiraFieldValue(date, value, integration, zone);
  // What Freshservice returns for 17 December picked in its UI by an agent in each zone.
  assert.deepEqual(day('2026-12-16T23:00:00Z', 'Europe/Copenhagen'), { value: '2026-12-17' });
  assert.deepEqual(day('2026-12-16T22:00:00Z', 'Europe/Kyiv'), { value: '2026-12-17' });
  assert.deepEqual(day('2026-12-17T05:00:00Z', 'America/New_York'), { value: '2026-12-17' });
  assert.deepEqual(day('2026-06-30T22:00:00Z', 'Europe/Copenhagen'), { value: '2026-07-01' }, 'summer time');
  for (const same of ['2026-12-17T00:30:00+02:00', '2026-12-17T00:30:00.000+0200', '2026-12-17 00:30:00+0200']) {
    assert.deepEqual(day(same, 'Europe/Kyiv'), { value: '2026-12-17' }, same);
    assert.deepEqual(day(same, 'UTC'), { value: '2026-12-16' }, same);
  }
  assert.deepEqual(day('2026-12-16T23:00:00Z'), { value: '2026-12-16' }, 'without a zone the written day, as before');
  assert.deepEqual(day('2026-12-17', 'America/New_York'), { value: '2026-12-17' });
  assert.deepEqual(day('2026-12-17T01:00:00', 'America/New_York'), { value: '2026-12-17' }, 'no offset: not an instant');
  assert.ok('skip' in day('2026-02-30T10:00:00Z', 'Europe/Kyiv'));

  const when = (value: string, zone?: string) => shapeJiraFieldValue(datetime, value, integration, zone);
  assert.deepEqual(when('2026-12-17', 'Europe/Copenhagen'), { value: '2026-12-16T23:00:00.000+0000' });
  assert.deepEqual(when('2026-12-17'), { value: '2026-12-17T00:00:00.000+0000' });
  assert.deepEqual(when('2026-12-17T10:00:00Z', 'Europe/Copenhagen'), { value: '2026-12-17T10:00:00.000+0000' }, 'an instant stays the same instant');
});
