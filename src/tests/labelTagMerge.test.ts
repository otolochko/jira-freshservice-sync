import test from 'node:test';
import assert from 'node:assert/strict';
import { filterLabelTags, isLabelTagMapping, labelTagAllowed, mergeLabelTags, sameLabelTagSet } from '../services/sync/labelTagMerge.js';
import { mappingSignatures } from '../services/sync/linkSnapshots.js';
import type { IntegrationRule, LabelTagFilter } from '../types/index.js';

const plain = { valueMapping: undefined };

test('isLabelTagMapping recognises labels <-> tags mappings only', () => {
  assert.equal(isLabelTagMapping({ jiraField: 'labels', freshField: 'tags' }), true);
  assert.equal(isLabelTagMapping({ jiraField: 'fields.labels', freshField: 'tags' }), true);
  assert.equal(isLabelTagMapping({ jiraField: 'labels', freshField: 'cf_labels' }), false);
  assert.equal(isLabelTagMapping({ jiraField: 'customfield_1', freshField: 'tags' }), false);
});

test('the filter matches whole items case-insensitively with * wildcards, under ALLOW and DENY', () => {
  const allow: LabelTagFilter = { mode: 'ALLOW', patterns: ['sync-*', 'Exact'] };
  const deny: LabelTagFilter = { mode: 'DENY', patterns: ['sync-*', 'Exact'] };
  for (const [item, matches] of [['sync-a', true], ['SYNC-', true], ['nosync-a', false], ['exact', true], ['exactly', false], ['ex.ct', false]] as const) {
    assert.equal(labelTagAllowed(item, allow), matches, `ALLOW ${item}`);
    assert.equal(labelTagAllowed(item, deny), !matches, `DENY ${item}`);
  }
  assert.equal(labelTagAllowed('a+b', { mode: 'ALLOW', patterns: ['a+b'] }), true);
  assert.equal(labelTagAllowed('aab', { mode: 'ALLOW', patterns: ['a+b'] }), false);
  assert.equal(labelTagAllowed('x-in-the-middle-y', { mode: 'ALLOW', patterns: ['x*-middle-*'] }), true);
  assert.equal(labelTagAllowed('anything', undefined), true);
  assert.deepEqual(filterLabelTags(['sync-a', 'other', 'Sync-B'], allow), ['sync-a', 'Sync-B']);
  assert.deepEqual(filterLabelTags(['sync-a', 'other'], undefined), ['sync-a', 'other']);
  assert.deepEqual(filterLabelTags(undefined, allow), []);
  assert.deepEqual(filterLabelTags('sync-x', allow), ['sync-x']);
});

test('without a base the merge is a union: nothing on the target is removed', () => {
  const result = mergeLabelTags({ mapping: plain, direction: 'JIRA_TO_FRESH', filter: undefined, source: ['a', 'b'], base: undefined, target: ['routing', 'a'] });
  assert.deepEqual(result, ['routing', 'a', 'b']);
});

test('with a base the merge applies additions and removals and keeps target-only items in order', () => {
  const result = mergeLabelTags({
    mapping: plain, direction: 'JIRA_TO_FRESH', filter: undefined,
    source: ['a', 'c', 'd'], base: ['a', 'b', 'c'], target: ['routing', 'b', 'a', 'agent-tag', 'c']
  });
  assert.deepEqual(result, ['routing', 'a', 'agent-tag', 'c', 'd']);
  // An item removed at the source that the target no longer has stays absent; duplicates collapse.
  assert.deepEqual(mergeLabelTags({ mapping: plain, direction: 'FRESH_TO_JIRA', filter: undefined, source: ['x', 'x'], base: ['y'], target: ['z', 'z'] }), ['z', 'x']);
  // An empty base is a base: the removal of everything at the source removes those items only.
  assert.deepEqual(mergeLabelTags({ mapping: plain, direction: 'FRESH_TO_JIRA', filter: undefined, source: [], base: ['a'], target: ['a', 'keep'] }), ['keep']);
});

test('items the filter excludes are never added or removed', () => {
  const filter: LabelTagFilter = { mode: 'DENY', patterns: ['routing-*'] };
  const result = mergeLabelTags({
    mapping: plain, direction: 'FRESH_TO_JIRA', filter,
    source: ['bug'], base: ['bug', 'routing-eu', 'old'], target: ['routing-eu', 'old', 'bug']
  });
  assert.deepEqual(result, ['routing-eu', 'bug']);
  const added = mergeLabelTags({ mapping: plain, direction: 'FRESH_TO_JIRA', filter, source: ['routing-us', 'new'], base: [], target: [] });
  assert.deepEqual(added, ['new']);
  const allow = mergeLabelTags({ mapping: plain, direction: 'JIRA_TO_FRESH', filter: { mode: 'ALLOW', patterns: ['SYNC-*'] }, source: ['sync-a', 'private'], base: undefined, target: [] });
  assert.deepEqual(allow, ['sync-a']);
});

test('source and base go through the same value mapping, after the filter', () => {
  const mapping = { valueMapping: [{ from: 'jira-bug', to: 'fresh-bug' }, { from: 'jira-ui', to: 'fresh-ui' }] };
  const toFresh = mergeLabelTags({ mapping, direction: 'JIRA_TO_FRESH', filter: undefined, source: ['jira-bug'], base: ['jira-bug', 'jira-ui'], target: ['fresh-bug', 'fresh-ui', 'other'] });
  assert.deepEqual(toFresh, ['fresh-bug', 'other']);
  const toJira = mergeLabelTags({ mapping, direction: 'FRESH_TO_JIRA', filter: { mode: 'ALLOW', patterns: ['fresh-*'] }, source: ['fresh-ui', 'misc'], base: [], target: [] });
  assert.deepEqual(toJira, ['jira-ui']);
});

test('sameLabelTagSet ignores order and repetitions', () => {
  assert.equal(sameLabelTagSet(['a', 'b'], ['b', 'a', 'a']), true);
  assert.equal(sameLabelTagSet(['a'], ['a', 'b']), false);
  assert.equal(sameLabelTagSet([], undefined), true);
  assert.equal(sameLabelTagSet(['A'], ['a']), false);
});

test('mappingSignatures carries @labelTagFilter only for a rule with a filter, in both directions', () => {
  const rule = { fieldMappings: [{ jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' }], statusMappings: [], priorityMappings: [], userSync: {} } as unknown as IntegrationRule;
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const without = mappingSignatures(rule, direction);
    assert.equal('@labelTagFilter' in without, false);
    const allow = mappingSignatures({ ...rule, labelTagFilter: { mode: 'ALLOW', patterns: ['sync-*'] } }, direction);
    const deny = mappingSignatures({ ...rule, labelTagFilter: { mode: 'DENY', patterns: ['sync-*'] } }, direction);
    assert.ok(allow['@labelTagFilter']);
    assert.notEqual(allow['@labelTagFilter'], deny['@labelTagFilter']);
    // Nothing else moves when the filter changes.
    const { '@labelTagFilter': _filter, ...rest } = allow;
    assert.deepEqual(rest, without);
  }
});
