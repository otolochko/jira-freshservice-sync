import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCondition, evaluateTriggerFilterNodes, isFilterGroup, matchesCondition, matchesTriggerFilters, resolveDisplayValues,
  traceTriggerFilters
} from '../services/sync/triggerFilters.js';
import { extractFieldValue, isJiraIssueKeyField } from '../services/sync/fieldMappers.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import type { FreshTicket, IntegrationRule, JiraIssue, TriggerFilterCondition, TriggerFilterNode, TraceLine } from '../types/index.js';

/** Trigger filter decision detail in debug traces (JFSHD-212, Project Pitfalls §48). */

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];

/** Runs `fn` in a trace session that ends NO_CHANGE-free (SUCCESS keeps every line) and returns its lines. */
async function traced(fn: () => void): Promise<TraceLine[]> {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'r1' }, async () => { fn(); });
  assert.equal(traces.length, 1);
  return linesOf(traces[0]);
}

const issue = (fields: Record<string, unknown>, key = 'P-1'): any => ({ key, fields });
const cond = (field: string, operator: string, value = ''): any => ({ field, operator, value });
const ALL = (...conditions: TriggerFilterNode[]): TriggerFilterNode => ({ match: 'ALL', conditions });
const ANY = (...conditions: TriggerFilterNode[]): TriggerFilterNode => ({ match: 'ANY', conditions });
const rule = { statusMappings: [{ jiraStatus: 'Done', freshStatus: 5 }] } as unknown as IntegrationRule;

/** The condition and node evaluation before JFSHD-212, copied verbatim: the decision must not change. */
function referenceMatchesCondition(data: Partial<JiraIssue> | Partial<FreshTicket>, filter: TriggerFilterCondition, integration?: IntegrationRule): boolean {
  const issueKey = (data as Partial<JiraIssue>).key;
  const actualVal = isJiraIssueKeyField(filter.field) && typeof issueKey === 'string'
    ? issueKey
    : extractFieldValue(data, filter.field);
  const candidates = resolveDisplayValues(actualVal, integration, filter.field).map(v => v.toLowerCase().trim());
  const targetVal = String(filter.value ?? '').toLowerCase().trim();
  const op = filter.operator ? filter.operator.toUpperCase() : 'CONTAINS';
  switch (op) {
    case 'IS_EMPTY':
      return candidates.every(c => c === '');
    case 'IS_NOT_EMPTY':
      return candidates.some(c => c !== '');
    case 'NOT_CONTAINS':
      return candidates.every(c => !c.includes(targetVal));
    case 'NOT_EQUALS':
      return candidates.every(c => c !== targetVal);
    case 'IN': {
      const items = targetVal.split(',').map(item => item.trim()).filter(Boolean);
      return candidates.some(c => items.includes(c));
    }
  }
  if (candidates.length === 0) return false;
  switch (op) {
    case 'EQUALS':
      return candidates.some(c => c === targetVal);
    case 'STARTS_WITH':
      return candidates.some(c => c.startsWith(targetVal));
    case 'CONTAINS':
    default:
      return candidates.some(c => c.includes(targetVal));
  }
}

function referenceMatchesNode(data: Partial<JiraIssue> | Partial<FreshTicket>, node: TriggerFilterNode, integration?: IntegrationRule): boolean {
  if (!isFilterGroup(node)) return referenceMatchesCondition(data, node, integration);
  if (node.conditions.length === 0) return true;
  return node.match === 'ANY'
    ? node.conditions.some(child => referenceMatchesNode(data, child, integration))
    : node.conditions.every(child => referenceMatchesNode(data, child, integration));
}

const DATA: any[] = [
  issue({ summary: 'Printer Broken', labels: ['vpn', 'Freshservice-Integration'], status: { name: 'Done' }, priority: { name: 'High', id: '2' }, customfield_1: null }),
  issue({ summary: ' x ', labels: [], status: { name: 'Open' }, description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body text' }] }] } }, 'FS-401'),
  issue({}),
  { id: 7, subject: 'VPN down', status: 5, tags: ['a', 'b'], custom_fields: { cf_tier: 'Gold' } }
];
const CONDITIONS: any[] = [
  cond('summary', 'CONTAINS', 'PRINT'), cond('summary', 'EQUALS', 'x'), cond('summary', 'STARTS_WITH', 'print'),
  cond('summary', 'NOT_CONTAINS', 'vpn'), cond('summary', 'NOT_EQUALS', 'printer broken'), cond('summary', 'IS_EMPTY'),
  cond('summary', 'IS_NOT_EMPTY'), cond('labels', 'CONTAINS', 'freshservice-integration'), cond('labels', 'IN', 'a, vpn'),
  cond('labels', 'IS_EMPTY'), cond('status', 'EQUALS', '5'), cond('status', 'EQUALS', 'done'), cond('priority', 'EQUALS', '2'),
  cond('key', 'STARTS_WITH', 'fs-'), cond('description', 'CONTAINS', 'body'), cond('subject', 'CONTAINS', 'vpn'),
  cond('tags', 'IN', 'b'), cond('custom_fields.cf_tier', 'EQUALS', 'gold'), cond('customfield_1', 'IS_EMPTY'),
  { field: 'summary', value: 'rint' }, cond('summary', 'bogus', 'rint'), cond('summary', 'in', '')
];
const NODES: TriggerFilterNode[] = [
  ...CONDITIONS,
  ALL(), ANY(),
  ALL(CONDITIONS[0], CONDITIONS[7]), ALL(CONDITIONS[1], CONDITIONS[7]), ANY(CONDITIONS[1], CONDITIONS[15]),
  ANY(ALL(CONDITIONS[0], CONDITIONS[5]), ANY(CONDITIONS[16], CONDITIONS[13])), ALL(ANY(), ALL(CONDITIONS[6])),
  { match: 'BOGUS', conditions: [CONDITIONS[0], CONDITIONS[1]] } as any
];

test('matchesCondition and matchesTriggerFilters decide as before, and the full evaluation agrees with them', () => {
  for (const data of DATA) {
    for (const condition of CONDITIONS) {
      const label = `${JSON.stringify(condition)} on ${JSON.stringify(data).slice(0, 60)}`;
      const expected = referenceMatchesCondition(data, condition, rule);
      assert.equal(matchesCondition(data, condition, rule), expected, label);
      assert.equal(evaluateCondition(data, condition, rule).result, expected, label);
    }
    for (const node of NODES) {
      const label = `${JSON.stringify(node)} on ${JSON.stringify(data).slice(0, 60)}`;
      const expected = referenceMatchesNode(data, node, rule);
      assert.equal(matchesTriggerFilters(data, [node], rule), expected, label);
      assert.equal(evaluateTriggerFilterNodes(data, [node], rule)[0].result, expected, label);
    }
    for (let i = 0; i + 2 < NODES.length; i += 3) {
      const list = NODES.slice(i, i + 3);
      const expected = list.every(node => referenceMatchesNode(data, node, rule));
      assert.equal(matchesTriggerFilters(data, list, rule), expected);
      assert.equal(evaluateTriggerFilterNodes(data, list, rule).every(node => node.result), expected);
    }
  }
});

test('evaluateCondition names what it compared', () => {
  const data = issue({ labels: [' VPN ', 'Freshservice-Integration'] });
  assert.deepEqual(evaluateCondition(data, cond('labels', 'contains', ' Freshservice-INTEGRATION ')), {
    result: true, field: 'labels', operator: 'CONTAINS', target: 'freshservice-integration',
    candidates: ['vpn', 'freshservice-integration'], actual: [' VPN ', 'Freshservice-Integration']
  });
  const missing = evaluateCondition(data, { field: 'summary', value: 'x' } as any);
  assert.equal(missing.operator, 'CONTAINS');
  assert.deepEqual(missing.candidates, []);
  assert.equal(missing.result, false);
});

test('the trace evaluates every condition, also after one decided, with candidates in the message and the data', async () => {
  const data = issue({ summary: 'Printer', labels: ['a', 'b'] });
  const nodes: TriggerFilterNode[] = [
    cond('labels', 'CONTAINS', 'freshservice-integration'),
    ANY(cond('summary', 'EQUALS', 'scanner'), ALL(cond('summary', 'IS_NOT_EMPTY'), cond('labels', 'IN', 'b')), cond('labels', 'IS_EMPTY'))
  ];
  const matched = matchesTriggerFilters(data, nodes, rule);
  assert.equal(matched, false);
  const lines = await traced(() => traceTriggerFilters(data, nodes, rule, false, matched));
  const info = lines.filter(line => line.level === 'INFO' && !line.msg.startsWith('Summary'));
  assert.deepEqual(info.map(line => line.msg), [
    'Trigger filters (new records): not matched',
    'Condition labels CONTAINS "freshservice-integration": false (candidates: ["a","b"])',
    'Group #2 ANY of 4 conditions: true',
    'Condition summary EQUALS "scanner": false (candidates: ["printer"])',
    'Group #2.2 ALL of 2 conditions: true',
    'Condition summary IS_NOT_EMPTY: true (candidates: ["printer"])',
    'Condition labels IN "b": true (candidates: ["a","b"])',
    'Condition labels IS_EMPTY: false (candidates: ["a","b"])'
  ]);
  assert.deepEqual(info[0].data, { scope: 'new', sets: 'list', matched: false });
  assert.deepEqual(info[1].data, {
    path: '#1', field: 'labels', operator: 'CONTAINS', target: 'freshservice-integration', candidates: ['a', 'b'], actual: ['a', 'b'], result: false
  });
  assert.deepEqual(info[2].data, { path: '#2', match: 'ANY', result: true });
  assert.equal((info[5].data as any).path, '#2.2.1');
  assert.equal(lines.some(line => line.level === 'WARN'), false);
});

test('an ALL group whose first condition fails still traces the second', async () => {
  const data = issue({ summary: 'Printer', labels: ['vpn'] });
  const nodes = [ALL(cond('summary', 'EQUALS', 'scanner'), cond('labels', 'CONTAINS', 'vpn'))];
  const lines = await traced(() => traceTriggerFilters(data, nodes, rule, true, matchesTriggerFilters(data, nodes, rule, true)));
  const msgs = lines.map(line => line.msg);
  assert.ok(msgs.includes('Trigger filters (synced records): not matched'));
  assert.ok(msgs.includes('Group #1 ALL of 2 conditions: false'));
  assert.ok(msgs.includes('Condition summary EQUALS "scanner": false (candidates: ["printer"])'));
  assert.ok(msgs.includes('Condition labels CONTAINS "vpn": true (candidates: ["vpn"])'));
});

test('the scope form names its sets and evaluates the active ones only', async () => {
  const data = issue({ summary: 'Printer' });
  const filters = { all: [cond('summary', 'CONTAINS', 'print')], newItems: [cond('summary', 'EQUALS', 'x')], synced: [cond('summary', 'IS_EMPTY'), cond('summary', 'IS_NOT_EMPTY')] };
  const asNew = await traced(() => traceTriggerFilters(data, filters, rule, false, matchesTriggerFilters(data, filters, rule, false)));
  assert.deepEqual(asNew[0].data, { scope: 'new', sets: { all: 1, newItems: 1 }, matched: false });
  assert.deepEqual(asNew.filter(line => line.msg.startsWith('Condition')).map(line => (line.data as any).path), ['#1', '#2']);
  const asSynced = await traced(() => traceTriggerFilters(data, filters, rule, true, matchesTriggerFilters(data, filters, rule, true)));
  assert.equal(asSynced[0].msg, 'Trigger filters (synced records): not matched');
  assert.deepEqual(asSynced[0].data, { scope: 'synced', sets: { all: 1, synced: 2 }, matched: false });
  assert.equal(asSynced.filter(line => line.msg.startsWith('Condition')).length, 3);
});

test('the message shows at most ten candidates and the data at most twenty', async () => {
  const labels = Array.from({ length: 14 }, (_, i) => `l${i}`);
  const data = issue({ labels });
  const lines = await traced(() => traceTriggerFilters(data, [cond('labels', 'EQUALS', 'x')], rule, false, false));
  const line = lines.find(l => l.msg.startsWith('Condition'))!;
  assert.equal(line.msg, `Condition labels EQUALS "x": false (candidates: [${labels.slice(0, 10).map(l => `"${l}"`).join(',')}, … 4 more])`);
  assert.deepEqual((line.data as any).candidates, labels);

  const many = Array.from({ length: 300 }, (_, i) => `l${i}`);
  const capped = (await traced(() => traceTriggerFilters(issue({ labels: many }), [cond('labels', 'EQUALS', 'x')], rule, false, false)))
    .find(l => l.msg.startsWith('Condition'))!;
  assert.deepEqual((capped.data as any).candidates, [...many.slice(0, 20), '… 280 more'], 'never the uncapped list');
  assert.deepEqual((capped.data as any).actual, [...many.slice(0, 20), '… 280 more']);
});

test('a matched filter set keeps its header at INFO and writes its conditions and groups at DEBUG', async () => {
  const data = issue({ summary: 'Printer', labels: ['vpn'] });
  const nodes = [cond('summary', 'CONTAINS', 'print'), ANY(cond('labels', 'IN', 'vpn'), cond('summary', 'IS_EMPTY'))];
  const matched = matchesTriggerFilters(data, nodes, rule, true);
  assert.equal(matched, true);
  const lines = (await traced(() => traceTriggerFilters(data, nodes, rule, true, matched))).filter(line => !line.msg.startsWith('Summary'));
  assert.deepEqual(lines.map(line => [line.level, line.msg]), [
    ['INFO', 'Trigger filters (synced records): matched'],
    ['DEBUG', 'Condition summary CONTAINS "print": true (candidates: ["printer"])'],
    ['DEBUG', 'Group #2 ANY of 2 conditions: true'],
    ['DEBUG', 'Condition labels IN "vpn": true (candidates: ["vpn"])'],
    ['DEBUG', 'Condition summary IS_EMPTY: false (candidates: ["printer"])']
  ]);
});

test('a condition on a field with a credential name shows its values as [redacted], an empty one as it is', async () => {
  const ticket: any = { id: 7, subject: 'VPN', custom_fields: { cf_temporary_password: 'Hunter2-SuperSecret!', cf_api_token: null } };
  const nodes = [cond('custom_fields.cf_temporary_password', 'CONTAINS', 'hunter2'), cond('cf_api_token', 'IS_EMPTY')];
  const matched = matchesTriggerFilters(ticket, nodes, rule, false);
  assert.equal(matched, true, 'the decision still reads the value');
  const lines = await traced(() => traceTriggerFilters(ticket, nodes, rule, false, false));
  assert.doesNotMatch(JSON.stringify(lines), /hunter2/i);
  const secret = lines.find(line => line.msg.startsWith('Condition custom_fields.cf_temporary_password'))!;
  assert.equal(secret.msg, 'Condition custom_fields.cf_temporary_password CONTAINS "[redacted]": true (candidates: [redacted])');
  assert.deepEqual(secret.data, {
    path: '#1', field: 'custom_fields.cf_temporary_password', operator: 'CONTAINS', target: '[redacted]', candidates: '[redacted]', actual: '[redacted]', result: true
  });
  const empty = lines.find(line => line.msg.startsWith('Condition cf_api_token'))!;
  assert.equal(empty.msg, 'Condition cf_api_token IS_EMPTY: true (candidates: [])');
  assert.deepEqual([(empty.data as any).candidates, (empty.data as any).actual], [[], null]);
});

test('a decision that differs from the evaluation is a WARN, and nothing is written without a session', async () => {
  const data = issue({ summary: 'Printer' });
  const lines = await traced(() => traceTriggerFilters(data, [cond('summary', 'CONTAINS', 'print')], rule, false, false));
  assert.equal(lines.filter(line => line.level === 'WARN').length, 1);
  assert.match(lines.find(line => line.level === 'WARN')!.msg, /differs from the decision/);

  const { traces, sink } = collector();
  traceTriggerFilters(data, [cond('summary', 'CONTAINS', 'print')], rule, false, true);
  assert.equal(traces.length, 0);
  void sink;
});

test('a handler run of a Jira issue its trigger filters refuse traces every condition', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.rule.triggerFilters = { jiraFilters: { all: [cond('summary', 'CONTAINS', 'printer'), cond('labels', 'CONTAINS', 'freshservice-integration')] } };
    s.db.saveIntegration({ ...s.rule, ...s.ids });
    await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, triggerSource: 'POLLING' }));
    assert.equal(traces.length, 1);
    assert.equal(s.posts.length, 0, 'nothing was created');
    const msgs = linesOf(traces[0]).map(line => line.msg);
    assert.ok(msgs.includes('Trigger filters (new records): not matched'), msgs.join('\n'));
    assert.ok(msgs.includes('Condition summary CONTAINS "printer": false (candidates: ["jira subject"])'));
    assert.ok(msgs.includes('Condition labels CONTAINS "freshservice-integration": false (candidates: [])'));
  } finally { s.db.close(); }
});

test('a linked no-op sweep whose filters match keeps only the filter header', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.rule.triggerFilters = { jiraFilters: { all: [cond('summary', 'CONTAINS', 'jira'), cond('labels', 'IS_EMPTY')] } };
    s.db.saveIntegration({ ...s.rule, ...s.ids });
    const event = () => ({ integrationId: s.rule.id, issue: s.issue, triggerSource: 'POLLING' as const });
    await s.engine.handleJiraEvent(event());
    assert.equal(s.posts.length, 1, 'the first run created the ticket');
    await runTraced(sink, { kind: 'RUN', runId: 'r2' }, () => s.engine.handleJiraEvent(event()));
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, 'NO_CHANGE');
    const lines = linesOf(traces[0]);
    const header = lines.find(line => line.msg === 'Trigger filters (synced records): matched');
    assert.equal(header?.level, 'INFO');
    assert.equal(lines.some(line => line.msg.startsWith('Condition ') || line.msg.startsWith('Group ')), false, 'the DEBUG condition lines are dropped');
  } finally { s.db.close(); }
});

test('a condition on a Jira field id mapped from a field with a credential name shows its values as [redacted]', async () => {
  const mapped = { ...rule, fieldMappings: [{ jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'BIDIRECTIONAL' }] } as unknown as IntegrationRule;
  const data = issue({ customfield_200: 'Hunter2-SuperSecret!' });
  const nodes = [cond('fields.customfield_200', 'EQUALS', 'hunter2-supersecret!x')];
  const matched = matchesTriggerFilters(data, nodes, mapped, false);
  assert.equal(matched, false);
  const lines = await traced(() => traceTriggerFilters(data, nodes, mapped, false, matched));
  const condition = lines.find(line => line.msg.startsWith('Condition fields.customfield_200'));
  assert.equal(condition?.level, 'INFO', 'a set that did not match explains the skip at INFO');
  assert.equal(condition!.msg, 'Condition fields.customfield_200 EQUALS "[redacted]": false (candidates: [redacted])');
  assert.deepEqual([(condition!.data as any).actual, (condition!.data as any).candidates, (condition!.data as any).target], ['[redacted]', '[redacted]', '[redacted]']);
  assert.doesNotMatch(JSON.stringify(lines), /hunter2/i);
});

test('a candidate is sanitized before it is cut for the message, so a signed parameter never loses its name', async () => {
  const signature = 'a1b2c3d4'.repeat(40);
  const data = issue({ summary: `${'x'.repeat(80)} https://files.example.invalid/f.png?X-Amz-Signature=${signature}` });
  const nodes = [cond('summary', 'CONTAINS', 'nothing-like-this')];
  const lines = await traced(() => traceTriggerFilters(data, nodes, rule, false, false));
  assert.doesNotMatch(JSON.stringify(lines), /a1b2c3d4a1b2/);
});

for (const field of ['CUSTOMFIELD_200', 'fields.customfield_200.value', 'customfield_200.value']) {
  test(`a condition on ${field}, mapped from a credential-named field, redacts its values whatever path and case it uses`, async () => {
    const mapped = { ...rule, fieldMappings: [{ jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'BIDIRECTIONAL' }] } as unknown as IntegrationRule;
    const data = issue({ customfield_200: { value: 'HiddenExample1', id: '10001' } });
    const nodes = [cond(field, 'EQUALS', 'hiddenexample-other')];
    const matched = matchesTriggerFilters(data, nodes, mapped, false);
    const lines = await traced(() => traceTriggerFilters(data, nodes, mapped, false, matched));
    assert.ok(lines.some(line => line.msg.startsWith(`Condition ${field}`)));
    assert.doesNotMatch(JSON.stringify(lines), /hiddenexample/i);
  });
}
