import test from 'node:test';
import assert from 'node:assert/strict';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../services/jira/adfHelper.js';
import { changedMappingSignatureKeys, compareJiraField, fieldsChangedSince, firstFieldChange, jiraFieldMatches, snapshotFieldChanges } from '../services/sync/linkSnapshots.js';
import type { EntityFieldSnapshot } from '../types/index.js';

/** The decision helpers as they were before the trace siblings (7a977c8), kept here as the reference. */
const VOLATILE = new Set(['self', 'avatarUrls', 'iconUrl']);
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const instant = (text: string): number => Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
const isAdf = (v: unknown): boolean => v !== null && typeof v === 'object' && (v as any).type === 'doc' && Array.isArray((v as any).content);
function referenceMatches(expected: unknown, actual: unknown): boolean {
  if (expected === undefined || expected === null || expected === '' || (Array.isArray(expected) && expected.length === 0)) return actual === null || actual === undefined || (Array.isArray(actual) && actual.length === 0) || actual === '';
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const unclaimed = [...actual];
    return expected.every(item => { const i = unclaimed.findIndex(c => referenceMatches(item, c)); if (i < 0) return false; unclaimed.splice(i, 1); return true; });
  }
  if (typeof expected === 'object' && expected !== null) {
    if (actual == null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    if (isAdf(expected) && isAdf(actual)) return normalizeDescription(adfToHtml(expected)) === normalizeDescription(adfToHtml(actual));
    const record = actual as Record<string, unknown>;
    if (typeof (expected as any).accountId === 'string') return (expected as any).accountId === record.accountId;
    return Object.entries(expected).every(([part, value]) => VOLATILE.has(part) || referenceMatches(value, record[part]));
  }
  if (typeof expected === 'string' && typeof actual === 'string' && DATETIME.test(expected) && DATETIME.test(actual)) return instant(expected) === instant(actual);
  if (actual === expected) return true;
  if (actual != null && typeof actual === 'object' && !Array.isArray(actual)) { const r = actual as Record<string, unknown>; return r.value === expected || r.name === expected; }
  return false;
}
function referenceChanged(previous: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot): boolean {
  if (!previous) return true;
  if (previous.summary !== current.summary) return true;
  if (previous.status !== undefined && previous.status !== current.status) return true;
  if (previous.priority !== undefined && previous.priority !== current.priority) return true;
  if ((previous.assignee ?? undefined) !== (current.assignee ?? undefined)) return true;
  if (normalizeDescription(stripCreationMarkersHtml(previous.description ?? '')) !== normalizeDescription(stripCreationMarkersHtml(current.description ?? ''))) return true;
  return Object.entries(current.customFields || {}).some(([key, value]) => !referenceMatches(previous.customFields?.[key], value));
}

const VALUES: unknown[] = [undefined, null, '', 'Gold', 'gold', 0, 7, '7', [], ['a', 'b'], ['b', 'a'], ['a'], [{ id: '1' }], [{ id: '1', self: 'x' }],
  { id: '1' }, { id: '1', value: 'Gold', self: 'https://x' }, { value: 'Gold' }, { name: 'Gold' }, { accountId: 'u1' }, { accountId: 'u1', displayName: 'A' },
  { accountId: 'u2' }, descriptionToAdf('<p>a</p>'), descriptionToAdf('<p>b</p>'), '2026-12-04T10:00:00.000+0000', '2026-12-04T11:00:00.000+0100',
  '2026-12-04T10:00:00Z', '2026-12-04', [null]];

test('compareJiraField decides exactly like the previous jiraFieldMatches for every pair of sample values', () => {
  for (const expected of VALUES) {
    for (const actual of VALUES) {
      const reference = referenceMatches(expected, actual);
      assert.equal(jiraFieldMatches(expected, actual), reference, `${JSON.stringify(expected)} vs ${JSON.stringify(actual)}`);
      assert.equal(compareJiraField(expected, actual).match, reference);
    }
  }
  assert.equal(compareJiraField(undefined, null).rule, 'empty baseline');
  assert.equal(compareJiraField(['a', 'b'], ['b', 'a']).rule, 'list (order-free)');
  assert.equal(compareJiraField({ accountId: 'u1' }, { accountId: 'u1', displayName: 'A' }).rule, 'account id');
  assert.equal(compareJiraField('2026-12-04T10:00:00.000+0000', '2026-12-04T11:00:00.000+0100').rule, 'same instant');
  assert.equal(compareJiraField('Gold', { value: 'Gold' }).rule, 'option value or name');
});

test('fieldsChangedSince and its siblings decide exactly like before, and name the first change in the same order', () => {
  const base: EntityFieldSnapshot = { summary: 'S', description: '<p>D</p>', status: 'Open', priority: 'High', assignee: 'u1', customFields: { cf1: 'Gold', cf2: ['a', 'b'] } };
  const variants: Array<[string, Partial<EntityFieldSnapshot>]> = [
    ['none', {}], ['summary', { summary: 'S2' }], ['status', { status: 'Done' }], ['priority', { priority: 'Low' }], ['assignee', { assignee: undefined }],
    ['description', { description: '<p>D2</p>' }], ['marker only', { description: '<p>D</p><p>syncintent0123456789abcdef0123456789abcdef</p>' }],
    ['customFields.cf1', { customFields: { cf1: 'Silver', cf2: ['a', 'b'] } }], ['order', { customFields: { cf1: 'Gold', cf2: ['b', 'a'] } }],
    ['summary+status', { summary: 'S2', status: 'Done' }], ['new custom', { customFields: { cf1: 'Gold', cf2: ['a', 'b'], cf3: 'x' } }]
  ];
  for (const [, patch] of variants) {
    const current = { ...base, ...patch };
    assert.equal(fieldsChangedSince(base, current), referenceChanged(base, current));
    assert.equal(fieldsChangedSince({ ...base, status: undefined, priority: undefined }, current), referenceChanged({ ...base, status: undefined, priority: undefined }, current));
  }
  assert.equal(fieldsChangedSince(undefined, base), true);
  assert.deepEqual(firstFieldChange(undefined, base), { field: 'baseline' });
  assert.equal(firstFieldChange(base, { ...base }), undefined);
  assert.deepEqual(firstFieldChange(base, { ...base, summary: 'S2', status: 'Done' }), { field: 'summary', previous: 'S', current: 'S2' });
  assert.deepEqual(snapshotFieldChanges(base, { ...base, summary: 'S2', status: 'Done' }).map(c => c.field), ['summary', 'status']);
  assert.deepEqual(firstFieldChange(base, { ...base, customFields: { cf1: 'Silver', cf2: ['a', 'b'] } }), { field: 'customFields.cf1', previous: 'Gold', current: 'Silver' });
  assert.equal(firstFieldChange(base, { ...base, description: '<p>D</p><p>syncintent0123456789abcdef0123456789abcdef</p>' }), undefined);
});

test('changedMappingSignatureKeys lists the keys whose signature moved, including a removed label/tag filter', () => {
  assert.deepEqual(changedMappingSignatureKeys(undefined, { a: '1' }), []);
  assert.deepEqual(changedMappingSignatureKeys({ a: '1', '@status': 's' }, { a: '1', '@status': 's' }), []);
  assert.deepEqual(changedMappingSignatureKeys({ a: '1', '@status': 's' }, { a: '2', '@status': 's', b: '3' }), ['a', 'b']);
  assert.deepEqual(changedMappingSignatureKeys({ a: '1', '@labelTagFilter': 'f' }, { a: '1' }), ['@labelTagFilter']);
  assert.deepEqual(changedMappingSignatureKeys({ a: '1', '@labelTagFilter': 'f' }, { a: '1', '@labelTagFilter': 'g' }), ['@labelTagFilter']);
});
