/** Trigger filter resolution and evaluation helpers. */
import type { FreshTicket, IntegrationRule, JiraIssue, TriggerFilterCondition, TriggerFilterGroup, TriggerFilterNode, TriggerFiltersListOrScope } from '../../types/index.js';
import { adfToText } from '../jira/adfHelper.js';
import { extractFieldValue, isJiraIssueKeyField } from './fieldMappers.js';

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

/** Evaluates one condition against the entity data. */
export function matchesCondition(
  data: Partial<JiraIssue> | Partial<FreshTicket>,
  filter: TriggerFilterCondition,
  integration?: IntegrationRule
): boolean {
  // The Jira issue key lives in issue.key, whichever of its field ids (key, issuekey) the filter names.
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
