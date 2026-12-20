import test from 'node:test';
import assert from 'node:assert/strict';
import { describeTextDifference, isSecretFieldName, redactMappedSecretFields, traceFieldName, traceFieldValue, traceHash, traceValue, TRACE_VALUE_TEXT_MAX } from '../services/trace/traceValues.js';
import type { FieldMapping } from '../types/index.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';

test('traceValue keeps short values and compacts documents, users, long text, lists and deep objects', () => {
  assert.equal(traceValue('Hardware'), 'Hardware');
  assert.equal(traceValue(4), 4);
  assert.equal(traceValue(null), null);
  assert.equal(traceValue(undefined), undefined);
  assert.deepEqual(traceValue(descriptionToAdf('<p>Hello</p>')), { adf: 'Hello' });
  assert.deepEqual(traceValue({ accountId: 'a1', displayName: 'Ann', emailAddress: 'ann@example.com', avatarUrls: { x: 'y' } }), { accountId: 'a1', displayName: 'Ann' });
  const long = 'x'.repeat(TRACE_VALUE_TEXT_MAX + 10);
  assert.equal(traceValue(long), `${'x'.repeat(TRACE_VALUE_TEXT_MAX)}… (${long.length} chars)`);
  const list = traceValue(Array.from({ length: 25 }, (_, i) => i)) as unknown[];
  assert.equal(list.length, 21);
  assert.equal(list[20], '… 5 more');
  assert.deepEqual(traceValue({ id: '1', value: 'Gold', self: 'https://x', child: { a: { b: 1 } } }), { id: '1', value: 'Gold', child: { a: '[object]' } });
});

test('describeTextDifference names hashes, the first differing offset and a window, never both bodies in full', () => {
  const same = describeTextDifference('abc', 'abc');
  assert.equal(same.equal, true);
  assert.equal(same.previous.hash, traceHash('abc'));
  assert.equal(same.previous.window, undefined);
  const a = `${'a'.repeat(1000)}X${'b'.repeat(1000)}`;
  const b = `${'a'.repeat(1000)}Y${'b'.repeat(1000)}`;
  const diff = describeTextDifference(a, b);
  assert.equal(diff.equal, false);
  assert.equal(diff.offset, 1000);
  assert.equal(diff.previous.window, `${'a'.repeat(200)}X${'b'.repeat(199)}`);
  assert.equal(diff.current.window, `${'a'.repeat(200)}Y${'b'.repeat(199)}`);
  assert.notEqual(diff.previous.hash, diff.current.hash);
  assert.equal(describeTextDifference('abc', 'abcd').offset, 3);
});

test('isSecretFieldName decides by the whole name or any dotted segment, as the key-based redaction decides a key', () => {
  for (const name of ['cf_temporary_password', 'custom_fields.cf_temporary_password', 'customFields.cf_api_token', 'password', 'clientSecret']) {
    assert.equal(isSecretFieldName(name), true, name);
  }
  // Only the last segment is a credential name: `token` is one, a name merely ending in `token` is not.
  assert.equal(isSecretFieldName('customFields.token'), true);
  assert.equal(isSecretFieldName('fieldstoken'), false);
  // A path through a credential-named field names it: `custom_fields.cf_temporary_password.value`, `hasPassword.count`.
  assert.equal(isSecretFieldName('custom_fields.cf_temporary_password.value'), true);
  assert.equal(isSecretFieldName('hasPassword.count'), true);
  for (const name of ['summary', 'customfield_10050', 'nextPageToken', 'customFields.nextPageToken', 'fields.customfield_200.value', '', undefined]) {
    assert.equal(isSecretFieldName(name), false, String(name));
  }
});

test('traceFieldValue redacts a non-empty value of a credential-named field and keeps every other value as traceValue does', () => {
  assert.equal(traceFieldValue('cf_temporary_password', 'Hunter2-SuperSecret!'), '[redacted]');
  assert.equal(traceFieldValue('custom_fields.cf_temporary_password', 42), '[redacted]');
  assert.equal(traceFieldValue('customFields.token', { id: 'x' }), '[redacted]');
  assert.equal(traceFieldValue('cf_temporary_password', ['a']), '[redacted]');
  for (const empty of [undefined, null, '']) assert.equal(traceFieldValue('cf_temporary_password', empty), empty);
  assert.deepEqual(traceFieldValue('cf_temporary_password', []), []);
  assert.deepEqual(traceFieldValue('cf_temporary_password', ['', null]), ['', null]);
  const long = 'x'.repeat(TRACE_VALUE_TEXT_MAX + 10);
  assert.equal(traceFieldValue('summary', long), traceValue(long));
  assert.equal(traceFieldValue(undefined, 'Hunter2'), 'Hunter2');
  assert.deepEqual(traceFieldValue('labels', Array.from({ length: 25 }, (_, i) => i)), traceValue(Array.from({ length: 25 }, (_, i) => i)));
});

test('traceFieldName and redactMappedSecretFields see a Jira field id mapped from a credential-named field', () => {
  const mappings: FieldMapping[] = [
    { jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'BIDIRECTIONAL' },
    { jiraField: 'fields.customfield_100', freshField: 'category', direction: 'BIDIRECTIONAL' }
  ];
  assert.equal(traceFieldName('customfield_200', mappings), 'cf_temporary_password');
  assert.equal(traceFieldName('customFields.customfield_200', mappings), 'cf_temporary_password');
  assert.equal(traceFieldName('customFields.cf_temporary_password', mappings), 'customFields.cf_temporary_password');
  assert.equal(traceFieldName('customfield_100', mappings), 'customfield_100');
  assert.equal(traceFieldName('customfield_200'), 'customfield_200');
  assert.deepEqual(redactMappedSecretFields({ customfield_200: 'Hunter2', customfield_100: { value: 'Gold' }, summary: 'S' }, mappings),
    { customfield_200: '[redacted]', customfield_100: { value: 'Gold' }, summary: 'S' });
  assert.deepEqual(redactMappedSecretFields({ customfield_200: '' }, mappings), { customfield_200: '' });
  assert.equal(redactMappedSecretFields(undefined, mappings), undefined);
});

test('describeTextDifference cuts its windows out of the sanitized texts: a change inside a long signature leaks none of it', () => {
  const before = `<p>See https://files.example.invalid/f.png?X-Amz-Signature=${'ab12'.repeat(150)}CD${'ef34'.repeat(150)} for the log</p>`;
  const after = before.replace('CD', 'XY');
  const diff = describeTextDifference(before, after);
  assert.equal(diff.equal, false);
  assert.equal(diff.note, 'the texts differ only inside redacted values');
  assert.equal(diff.previous.window, undefined);
  assert.notEqual(diff.previous.hash, diff.current.hash, 'the hashes still tell the texts apart');
  assert.doesNotMatch(JSON.stringify(diff), /ab12ab12|ef34ef34/);
  const edited = describeTextDifference(before, after.replace('for the log', 'for the new log'));
  assert.ok(edited.previous.window!.includes('X-Amz-Signature=[redacted]') || !edited.previous.window!.includes('ab12'));
  assert.doesNotMatch(JSON.stringify(edited), /ab12ab12|ef34ef34/);
});

test('traceValue sanitizes a long text before it cuts it', () => {
  const value = `${'x'.repeat(TRACE_VALUE_TEXT_MAX - 30)} Authorization: Basic dXNlcm5hbWU6c3VwZXItc2VjcmV0LXBhc3N3b3Jk and more`;
  assert.doesNotMatch(JSON.stringify(traceValue(value)), /dXNlcm5hbWU6/);
});
