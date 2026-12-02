import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeTriggerFilters, extractFilterConditions, isFilterGroup, matchesTriggerFilters, resolveActiveTriggerFilters
} from '../services/sync/triggerFilters.js';
import type { IntegrationRule, TriggerFilterNode } from '../types/index.js';

/** Trigger filter groups, the four added operators and parity of the four legacy operators. */

const issue = (fields: Record<string, unknown>): any => ({ fields });
const cond = (field: string, operator: string, value = ''): any => ({ field, operator, value });
const ALL = (...conditions: TriggerFilterNode[]): TriggerFilterNode => ({ match: 'ALL', conditions });
const ANY = (...conditions: TriggerFilterNode[]): TriggerFilterNode => ({ match: 'ANY', conditions });
const check = (data: any, node: any, integration?: IntegrationRule) => matchesTriggerFilters(data, [node], integration);

test('a Jira issue key filter matches under both field ids', () => {
  const data = { key: 'FS-401', fields: { summary: 'S' } };
  for (const field of ['key', 'issuekey', 'fields.key']) {
    assert.equal(check(data, cond(field, 'EQUALS', 'fs-401')), true, field);
    assert.equal(check(data, cond(field, 'STARTS_WITH', 'FS-')), true, field);
    assert.equal(check(data, cond(field, 'IS_EMPTY')), false, field);
    assert.equal(check(data, cond(field, 'NOT_EQUALS', 'FS-401')), false, field);
  }
});

test('legacy operators keep their semantics', () => {
  const statusIntegration = { statusMappings: [{ jiraStatus: 'Done', freshStatus: 5 }] } as IntegrationRule;
  const rows: Array<[string, any, any, IntegrationRule | undefined, boolean]> = [
    ['CONTAINS substring, case-insensitive', issue({ summary: 'Printer Broken' }), cond('summary', 'CONTAINS', 'PRINT'), undefined, true],
    ['CONTAINS miss', issue({ summary: 'Printer' }), cond('summary', 'CONTAINS', 'vpn'), undefined, false],
    ['missing operator is CONTAINS', issue({ summary: 'Printer' }), { field: 'summary', value: 'rint' }, undefined, true],
    ['unknown operator is CONTAINS', issue({ summary: 'Printer' }), cond('summary', 'BOGUS', 'rint'), undefined, true],
    ['lowercase operator accepted', issue({ summary: 'Printer' }), cond('summary', 'equals', 'printer'), undefined, true],
    ['EQUALS exact', issue({ summary: ' Printer ' }), cond('summary', 'EQUALS', 'printer'), undefined, true],
    ['EQUALS partial fails', issue({ summary: 'Printer x' }), cond('summary', 'EQUALS', 'printer'), undefined, false],
    ['STARTS_WITH', issue({ summary: 'Printer x' }), cond('summary', 'STARTS_WITH', 'print'), undefined, true],
    ['STARTS_WITH miss', issue({ summary: 'x Printer' }), cond('summary', 'STARTS_WITH', 'print'), undefined, false],
    ['NOT_EQUALS differing', issue({ summary: 'a' }), cond('summary', 'NOT_EQUALS', 'b'), undefined, true],
    ['NOT_EQUALS equal', issue({ summary: 'a' }), cond('summary', 'NOT_EQUALS', 'A'), undefined, false],
    ['missing field: CONTAINS fails', issue({}), cond('summary', 'CONTAINS', ''), undefined, false],
    ['missing field: EQUALS fails', issue({}), cond('summary', 'EQUALS', 'a'), undefined, false],
    ['missing field: STARTS_WITH fails', issue({}), cond('summary', 'STARTS_WITH', 'a'), undefined, false],
    ['missing field: NOT_EQUALS passes', issue({}), cond('summary', 'NOT_EQUALS', 'a'), undefined, true],
    ['empty array: NOT_EQUALS passes', issue({ labels: [] }), cond('labels', 'NOT_EQUALS', 'a'), undefined, true],
    ['array CONTAINS any item', issue({ labels: ['red', 'blue'] }), cond('labels', 'EQUALS', 'blue'), undefined, true],
    ['array NOT_EQUALS needs every item to differ', issue({ labels: ['red', 'blue'] }), cond('labels', 'NOT_EQUALS', 'blue'), undefined, false],
    ['object value uses name', issue({ status: { name: 'Open' } }), cond('status', 'EQUALS', 'open'), undefined, true],
    ['object value uses value', issue({ cf: { value: 'Gold' } }), cond('cf', 'EQUALS', 'gold'), undefined, true],
    ['array of objects', issue({ components: [{ name: 'API' }, { name: 'UI' }] }), cond('components', 'EQUALS', 'ui'), undefined, true],
    ['status cross-reference by Fresh id', { status: 5 }, cond('status', 'EQUALS', 'done'), statusIntegration, true],
    ['status cross-reference by Jira name', issue({ status: 'Done' }), cond('status', 'EQUALS', '5'), statusIntegration, true],
    ['no cross-reference for other fields', { priority: 5 }, cond('priority', 'EQUALS', 'done'), statusIntegration, false]
  ];
  for (const [name, data, condition, integration, expected] of rows) {
    assert.equal(check(data, condition, integration), expected, name);
  }
});

test('ALL, ANY, nested and empty groups', () => {
  const data = issue({ summary: 'Printer', status: 'Open', priority: 'High', labels: ['a'] });
  const yes = cond('summary', 'CONTAINS', 'print');
  const no = cond('summary', 'CONTAINS', 'vpn');
  assert.equal(check(data, ANY(no, yes)), true);
  assert.equal(check(data, ANY(no, no)), false);
  assert.equal(check(data, ALL(yes, no)), false);
  assert.equal(check(data, ALL(yes, yes)), true);
  const a = cond('status', 'EQUALS', 'open'), b = cond('priority', 'EQUALS', 'low');
  const c = cond('labels', 'EQUALS', 'a'), d = cond('priority', 'EQUALS', 'high');
  assert.equal(check(data, ANY(ALL(a, b), ALL(c, d))), true);
  assert.equal(check(data, ANY(ALL(a, b), ALL(c, b))), false);
  assert.equal(check(data, ALL(yes, ANY(no, d))), true);
  assert.equal(check(data, ALL()), true);
  assert.equal(check(data, ANY()), true);
  assert.equal(matchesTriggerFilters(data, [yes, ANY(no, d)]), true);
  assert.equal(matchesTriggerFilters(data, [yes, ANY(no, b)]), false);
  assert.equal(matchesTriggerFilters(data, []), true);
  assert.equal(matchesTriggerFilters(undefined as any, [yes]), false);
});

test('isFilterGroup tells groups from conditions', () => {
  assert.equal(isFilterGroup(ALL()), true);
  assert.equal(isFilterGroup(cond('a', 'EQUALS', 'b')), false);
  assert.equal(isFilterGroup({ match: 'ALL' }), false);
  assert.equal(isFilterGroup(null), false);
});

test('NOT_CONTAINS, IN, IS_EMPTY and IS_NOT_EMPTY', () => {
  const rows: Array<[string, unknown, any, boolean]> = [
    ['NOT_CONTAINS absent', 'Printer', cond('f', 'NOT_CONTAINS', 'vpn'), true],
    ['NOT_CONTAINS present', 'Printer', cond('f', 'NOT_CONTAINS', 'rint'), false],
    ['NOT_CONTAINS any array item present', ['a', 'vpn'], cond('f', 'NOT_CONTAINS', 'vpn'), false],
    ['NOT_CONTAINS array all absent', ['a', 'b'], cond('f', 'NOT_CONTAINS', 'vpn'), true],
    ['NOT_CONTAINS no candidates passes', undefined, cond('f', 'NOT_CONTAINS', 'vpn'), true],
    ['NOT_CONTAINS empty array passes', [], cond('f', 'NOT_CONTAINS', 'vpn'), true],
    ['IN with spaces and case', 'CLOSED', cond('f', 'IN', 'Open , closed'), true],
    ['IN miss', 'pending', cond('f', 'IN', 'Open , closed'), false],
    ['IN is exact, not substring', 'opened', cond('f', 'IN', 'open,closed'), false],
    ['IN any array item', ['x', 'Open'], cond('f', 'IN', 'open'), true],
    ['IN blanks dropped', 'x', cond('f', 'IN', ', ,'), false],
    ['IN no candidates fails', undefined, cond('f', 'IN', 'a'), false],
    ['IS_EMPTY empty string', '', cond('f', 'IS_EMPTY', 'ignored'), true],
    ['IS_EMPTY null', null, cond('f', 'IS_EMPTY'), true],
    ['IS_EMPTY undefined', undefined, cond('f', 'IS_EMPTY'), true],
    ['IS_EMPTY empty array', [], cond('f', 'IS_EMPTY'), true],
    ['IS_EMPTY whitespace', '   ', cond('f', 'IS_EMPTY'), true],
    ['IS_EMPTY array of blanks', ['', ' '], cond('f', 'IS_EMPTY'), true],
    ['IS_EMPTY filled', 'x', cond('f', 'IS_EMPTY'), false],
    ['IS_EMPTY array with a value', ['', 'x'], cond('f', 'IS_EMPTY'), false],
    ['IS_NOT_EMPTY filled', 'x', cond('f', 'IS_NOT_EMPTY'), true],
    ['IS_NOT_EMPTY array with a value', ['', 'x'], cond('f', 'IS_NOT_EMPTY'), true],
    ['IS_NOT_EMPTY empty string', '', cond('f', 'IS_NOT_EMPTY'), false],
    ['IS_NOT_EMPTY null', null, cond('f', 'IS_NOT_EMPTY'), false],
    ['IS_NOT_EMPTY undefined', undefined, cond('f', 'IS_NOT_EMPTY'), false],
    ['IS_NOT_EMPTY empty array', [], cond('f', 'IS_NOT_EMPTY'), false],
    ['IS_NOT_EMPTY whitespace', '  ', cond('f', 'IS_NOT_EMPTY'), false]
  ];
  for (const [name, value, condition, expected] of rows) {
    assert.equal(check(issue({ f: value }), condition), expected, name);
  }
});

test('scoped filters with groups resolve per link state', () => {
  const scope = {
    all: [cond('summary', 'CONTAINS', 'print')],
    newItems: [ANY(cond('labels', 'EQUALS', 'new'), cond('labels', 'EQUALS', 'fresh'))],
    synced: [ALL(cond('labels', 'EQUALS', 'sync'), cond('status', 'IS_NOT_EMPTY'))]
  };
  assert.equal(resolveActiveTriggerFilters(scope, false).length, 2);
  const data = issue({ summary: 'Printer', labels: ['fresh'], status: 'Open' });
  assert.equal(matchesTriggerFilters(data, scope, undefined, false), true);
  assert.equal(matchesTriggerFilters(data, scope, undefined, true), false);
  assert.equal(matchesTriggerFilters(issue({ summary: 'Printer', labels: ['sync'], status: 'Open' }), scope, undefined, true), true);
  assert.equal(matchesTriggerFilters(issue({ summary: 'VPN', labels: ['fresh'] }), scope, undefined, false), false);
});

test('extractFilterConditions flattens nested groups across scopes', () => {
  const a = cond('a', 'EQUALS', '1'), b = cond('b', 'IS_EMPTY'), c = cond('c', 'IN', 'x,y'), d = cond('d', 'CONTAINS', 'z');
  assert.deepEqual(extractFilterConditions([a, ANY(b, ALL(c))]), [a, b, c]);
  assert.deepEqual(extractFilterConditions({ all: [a], newItems: [ANY(b)], synced: [ALL(c, ANY(d))] }), [a, b, c, d]);
  assert.deepEqual(extractFilterConditions(undefined), []);
});

test('describeTriggerFilters keeps the flat format and renders groups', () => {
  assert.equal(describeTriggerFilters([]), '');
  assert.equal(describeTriggerFilters([cond('labels', 'CONTAINS', 'x'), cond('a', 'EQUALS', 'b')]), 'labels CONTAINS "x" AND a EQUALS "b"');
  assert.equal(
    describeTriggerFilters([cond('labels', 'CONTAINS', 'x'), ANY(cond('status', 'EQUALS', 'Open'), cond('priority', 'IS_EMPTY'))]),
    'labels CONTAINS "x" AND (status EQUALS "Open" OR priority IS_EMPTY)'
  );
  assert.equal(
    describeTriggerFilters([ANY(ALL(cond('a', 'EQUALS', '1'), cond('b', 'IS_NOT_EMPTY', 'v')), cond('c', 'IN', 'x,y'))]),
    '((a EQUALS "1" AND b IS_NOT_EMPTY) OR c IN "x,y")'
  );
});
