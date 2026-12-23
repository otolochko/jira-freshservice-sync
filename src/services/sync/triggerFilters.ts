/** Trigger filter resolution and evaluation helpers. */
import type { FreshTicket, IntegrationRule, JiraIssue, RoutingFilterLine, TriggerFilterCondition, TriggerFilterGroup, TriggerFilterNode, TriggerFiltersListOrScope } from '../../types/index.js';
import { adfToText } from '../jira/adfHelper.js';
import { extractFieldValue, isJiraIssueKeyField } from './fieldMappers.js';
import { currentTrace } from '../trace/traceContext.js';
import { traceFieldName, traceFieldValue, traceText } from '../trace/traceValues.js';

/** True when the node is a condition group (has `match` and a `conditions` array). */
export function isFilterGroup(node: unknown): node is TriggerFilterGroup {
  return typeof node === 'object' && node !== null
    && 'match' in node && Array.isArray((node as { conditions?: unknown }).conditions);
}

function flattenConditions(nodes: TriggerFilterNode[]): TriggerFilterCondition[] {
  return nodes.flatMap(node => isFilterGroup(node) ? flattenConditions(node.conditions) : [node]);
}

/** Returns every condition of all scopes, flattening nested groups (used to find the fields a rule reads). */
export function extractFilterConditions(filters?: TriggerFiltersListOrScope): TriggerFilterCondition[] {
  if (!filters) return [];
  if (Array.isArray(filters)) return flattenConditions(filters);
  return flattenConditions([
    ...(filters.all || []),
    ...(filters.newItems || []),
    ...(filters.synced || [])
  ]);
}

/** Renders filter nodes as text, e.g. `a CONTAINS "x" AND (b EQUALS "y" OR c IS_EMPTY)`. */
export function describeTriggerFilters(nodes: TriggerFilterNode[]): string {
  const describe = (node: TriggerFilterNode): string => {
    if (isFilterGroup(node)) {
      return `(${node.conditions.map(describe).join(node.match === 'ANY' ? ' OR ' : ' AND ')})`;
    }
    return node.operator === 'IS_EMPTY' || node.operator === 'IS_NOT_EMPTY'
      ? `${node.field} ${node.operator}`
      : `${node.field} ${node.operator} "${node.value}"`;
  };
  return nodes.map(describe).join(' AND ');
}

/** Returns the top-level nodes active for a record: `all` plus `synced` (linked) or `newItems` (unlinked). */
export function resolveActiveTriggerFilters(
  filters?: TriggerFiltersListOrScope,
  isLinked = false
): TriggerFilterNode[] {
  if (!filters) return [];
  if (Array.isArray(filters)) return filters;
  const all = filters.all || [];
  const scoped = isLinked ? (filters.synced || []) : (filters.newItems || []);
  return [...all, ...scoped];
}

export function resolveDisplayValues(val: any, integration?: IntegrationRule, field?: string): string[] {
  if (val === undefined || val === null) return [];
  if (Array.isArray(val)) {
    return val.flatMap(item => resolveDisplayValues(item, integration, field));
  }
  if (typeof val === 'object') {
    if (val.type === 'doc') return [adfToText(val)];
    const list: string[] = [];
    if (val.value !== undefined) list.push(String(val.value));
    if (val.name !== undefined) list.push(String(val.name));
    if (val.label !== undefined) list.push(String(val.label));
    if (val.id !== undefined) list.push(String(val.id));
    if (list.length > 0) return list;
    return [JSON.stringify(val)];
  }

  const strVal = String(val);
  const values = [strVal];

  // Cross-reference statusMappings only when evaluating a status field.
  if (field && /^((?:fields|custom_fields)\.)?status$/i.test(field) && integration?.statusMappings) {
    for (const sm of integration.statusMappings) {
      if (String(sm.freshStatus) === strVal) {
        values.push(sm.jiraStatus);
      }
      if (sm.jiraStatus.toLowerCase() === strVal.toLowerCase()) {
        values.push(String(sm.freshStatus));
      }
    }
  }

  return values;
}

/** One condition as it was evaluated: the result and what it compared (see {@link evaluateCondition}). */
export interface ConditionEvaluation {
  result: boolean;
  field: string;
  /** The operator applied, upper-cased; CONTAINS when the condition names none. */
  operator: string;
  /** The filter value as compared: lower-cased and trimmed. */
  target: string;
  /** The record's display values as compared: lower-cased and trimmed. */
  candidates: string[];
  /** The record's value of the field before it was turned into display values. */
  actual: unknown;
}

function compareCandidates(op: string, candidates: string[], targetVal: string): boolean {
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

/**
 * Evaluates one condition against the entity data and returns the result with what it compared. The single
 * implementation of a condition: {@link matchesCondition} returns its `result`, the debug trace shows the rest.
 */
export function evaluateCondition(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  filter: TriggerFilterCondition,
  integration?: IntegrationRule
): ConditionEvaluation {
  // The Jira issue key lives in issue.key, whichever of its field ids (key, issuekey) the filter names.
  const issueKey = (data as Partial<JiraIssue>).key;
  const actualVal = isJiraIssueKeyField(filter.field) && typeof issueKey === 'string'
    ? issueKey
    : extractFieldValue(data, filter.field);
  const candidates = resolveDisplayValues(actualVal, integration, filter.field).map(v => v.toLowerCase().trim());
  const targetVal = String(filter.value ?? '').toLowerCase().trim();

  const op = filter.operator ? filter.operator.toUpperCase() : 'CONTAINS';

  return { result: compareCandidates(op, candidates, targetVal), field: filter.field, operator: op, target: targetVal, candidates, actual: actualVal };
}

/** Evaluates one condition against the entity data. */
export function matchesCondition(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  filter: TriggerFilterCondition,
  integration?: IntegrationRule
): boolean {
  return evaluateCondition(data, filter, integration).result;
}

function matchesNode(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  node: TriggerFilterNode,
  integration?: IntegrationRule
): boolean {
  if (!isFilterGroup(node)) return matchesCondition(data, node, integration);
  if (node.conditions.length === 0) return true;
  return node.match === 'ANY'
    ? node.conditions.some(child => matchesNode(data, child, integration))
    : node.conditions.every(child => matchesNode(data, child, integration));
}

/**
 * Evaluates if given entity data matches every top-level trigger filter node
 * (conditions, or groups of conditions combined with ALL/ANY).
 */
export function matchesTriggerFilters(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  filters?: TriggerFilterNode[] | TriggerFiltersListOrScope,
  integration?: IntegrationRule,
  isLinked = false
): boolean {
  const list = Array.isArray(filters) ? filters : resolveActiveTriggerFilters(filters, isLinked);
  if (!list || list.length === 0) return true;
  if (!data) return false;

  return list.every(node => matchesNode(data, node, integration));
}

/** A trigger filter node as evaluated in full by {@link evaluateTriggerFilterNodes}. */
export type TriggerFilterNodeEvaluation =
  | ({ kind: 'condition' } & ConditionEvaluation)
  | { kind: 'group'; match: 'ALL' | 'ANY'; result: boolean; children: TriggerFilterNodeEvaluation[] };

/**
 * Evaluates every node of `nodes`, every condition and group, without stopping at the first that decides, for the
 * debug trace. Each result is the one `matchesTriggerFilters` decides on: conditions through
 * {@link evaluateCondition}, and a group as `matchesNode` combines it (an empty group matches; ANY = some, ALL = every).
 */
export function evaluateTriggerFilterNodes(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  nodes: TriggerFilterNode[],
  integration?: IntegrationRule
): TriggerFilterNodeEvaluation[] {
  return nodes.map((node): TriggerFilterNodeEvaluation => {
    if (!isFilterGroup(node)) return { kind: 'condition', ...evaluateCondition(data, node, integration) };
    const children = evaluateTriggerFilterNodes(data, node.conditions, integration);
    const match = node.match === 'ANY' ? 'ANY' : 'ALL';
    const result = children.length === 0
      ? true
      : match === 'ANY' ? children.some(child => child.result) : children.every(child => child.result);
    return { kind: 'group', match, result, children };
  });
}

const CANDIDATES_IN_MESSAGE = 10;
const CANDIDATE_TEXT_IN_MESSAGE = 100;

function candidatesText(candidates: string[]): string {
  const shown = candidates.slice(0, CANDIDATES_IN_MESSAGE)
    .map(c => traceText(c, CANDIDATE_TEXT_IN_MESSAGE));
  const more = candidates.length > CANDIDATES_IN_MESSAGE ? `, … ${candidates.length - CANDIDATES_IN_MESSAGE} more` : '';
  return `[${shown.map(c => JSON.stringify(c)).join(',')}${more}]`;
}

/**
 * The filter tree as lines with each condition's and group's result, for the routing check: the evaluation is
 * {@link evaluateTriggerFilterNodes}, the texts are the rule's own. The record's values of a field with a credential
 * name, or mapped to one, show as `[redacted]`, as in the debug trace.
 */
export function explainTriggerFilters(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  nodes: TriggerFilterNode[],
  integration: IntegrationRule,
  side: 'jira' | 'fresh'
): RoutingFilterLine[] {
  const lines: RoutingFilterLine[] = [];
  const walk = (list: TriggerFilterNode[], evaluated: TriggerFilterNodeEvaluation[], depth: number): void => list.forEach((node, index) => {
    const evaluation = evaluated[index];
    if (isFilterGroup(node) && evaluation.kind === 'group') {
      lines.push({ kind: 'GROUP', depth, text: evaluation.match === 'ANY' ? 'Any of' : 'All of', result: evaluation.result });
      walk(node.conditions, evaluation.children, depth + 1);
    } else if (evaluation.kind === 'condition') {
      const shown = traceFieldValue(traceFieldName(evaluation.field, integration.fieldMappings, side), evaluation.candidates);
      lines.push({ kind: 'CONDITION', depth, text: describeTriggerFilters([node]), result: evaluation.result,
        values: shown === '[redacted]' ? shown : candidatesText(evaluation.candidates) });
    }
  });
  walk(nodes, evaluateTriggerFilterNodes(data, nodes, integration), 0);
  return lines;
}

/** Counts the conditions of a group, nested ones included. */
function conditionCount(nodes: TriggerFilterNodeEvaluation[]): number {
  return nodes.reduce((sum, node) => sum + (node.kind === 'group' ? conditionCount(node.children) : 1), 0);
}

/**
 * Writes the evaluation of a record's trigger filters to the debug trace (Project Pitfalls §48): which filter set
 * applied (INFO), every condition (all of them, not only up to the first that decided) and every group, and `matched`,
 * the result the handler decided on. The condition and group lines are INFO when the set did not match (they explain the
 * skip) and DEBUG when it matched (kept by a run that writes, dropped by a quiet no-op sweep). The record's values of a
 * field with a credential name show as `[redacted]` (`traceFieldValue`). Does nothing outside a trace session (rule
 * preview, API routes). Never throws.
 */
export function traceTriggerFilters(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  filters: TriggerFilterNode[] | TriggerFiltersListOrScope,
  integration: IntegrationRule,
  isLinked: boolean,
  matched: boolean,
  side?: 'jira' | 'fresh'
): void {
  const trace = currentTrace();
  if (!trace) return;
  try {
    const scope = isLinked ? 'synced' : 'new';
    const list = Array.isArray(filters) ? filters : resolveActiveTriggerFilters(filters, isLinked);
    const sets = Array.isArray(filters)
      ? 'list'
      : isLinked
        ? { all: filters?.all?.length ?? 0, synced: filters?.synced?.length ?? 0 }
        : { all: filters?.all?.length ?? 0, newItems: filters?.newItems?.length ?? 0 };
    trace.info(`Trigger filters (${scope} records): ${matched ? 'matched' : 'not matched'}`, { scope, sets, matched });
    if (!data || list.length === 0) return;
    const evaluated = evaluateTriggerFilterNodes(data, list, integration);
    // INFO explains a skip; on a match the lines are detail a no-op sweep drops.
    const level = matched ? 'debug' : 'info';
    const write = (nodes: TriggerFilterNodeEvaluation[], prefix: string): void => {
      nodes.forEach((node, index) => {
        const path = `${prefix}${index + 1}`;
        if (node.kind === 'group') {
          trace[level](`Group ${path} ${node.match} of ${conditionCount(node.children)} conditions: ${node.result}`, { path, match: node.match, result: node.result });
          write(node.children, `${path}.`);
          return;
        }
        const unary = node.operator === 'IS_EMPTY' || node.operator === 'IS_NOT_EMPTY';
        // A Jira field id mapped from a field with a credential name (cf_temporary_password ↔ customfield_200) is one too.
        const name = traceFieldName(node.field, integration.fieldMappings, side);
        const target = traceFieldValue(name, node.target);
        const candidates = traceFieldValue(name, node.candidates);
        trace[level](`Condition ${node.field} ${node.operator}${unary ? '' : ` ${JSON.stringify(target)}`}: ${node.result} (candidates: ${candidates === '[redacted]' ? candidates : candidatesText(node.candidates)})`, {
          path, field: node.field, operator: node.operator, target,
          candidates, actual: traceFieldValue(name, node.actual), result: node.result
        });
      });
    };
    write(evaluated, '#');
    const overall = evaluated.every(node => node.result);
    if (overall !== matched) {
      trace.warn(`Trigger filter trace evaluation differs from the decision: evaluated ${overall ? 'matched' : 'not matched'}, decided ${matched ? 'matched' : 'not matched'}`, { evaluated: overall, matched });
    }
  } catch (error) {
    try { trace.debug('Trigger filter trace could not be written', { error: error instanceof Error ? error.message : String(error) }); } catch { /* never throw from tracing */ }
  }
}
