/** Jira <-> Freshworks status and priority resolution helpers. */
import type { IntegrationRule } from '../../types/index.js';
import { currentTrace } from '../trace/traceContext.js';

/**
 * A resolved status or priority and how it was found: `creation default (status mapping #i)`, `status mapping #i`,
 * `priority mapping #i`, `heuristic ("<keyword>")`, `fallback` (the built-in default or code table), `default switch`
 * (a code the built-in table does not know) or `no status row` (the rule has status rows for the direction, none for
 * this status: the status is left unchanged, JFSHD-214). Rows are numbered from 1, as the rule editor lists them.
 */
export interface ResolvedWithVia<T> {
  value: T;
  via: string;
}

/** The first of `keywords` that `text` contains. */
const keywordIn = (text: string, keywords: string[]): string | undefined => keywords.find(keyword => text.includes(keyword));

/**
 * Whether the rule has a status row usable in `direction` (any row whose direction is not the opposite one). With such
 * rows, an update leaves a status without its own row unchanged instead of guessing it (JFSHD-214, Project Pitfalls
 * §30); a direction without rows keeps the built-in keyword guess or code table.
 */
export function hasStatusRowsFor(integration: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): boolean {
  const opposite = direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  return (integration.statusMappings ?? []).some(m => m.direction !== opposite);
}

/**
 * {@link resolveJiraStatusToFresh} with how the status was found: the one copy of its decision. On an update, a rule with
 * Jira -> Freshworks status rows gives no status for a Jira status without its own row; a creation still gets the
 * creation default, the row or the keyword guess.
 */
export function explainJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): ResolvedWithVia<number | undefined> {
  if (isCreation) {
    const index = integration.statusMappings?.findIndex(m => m.isCreationDefault && m.direction !== 'FRESH_TO_JIRA') ?? -1;
    if (index >= 0) return { value: Number(integration.statusMappings[index].freshStatus), via: `creation default (status mapping #${index + 1})` };
  }

  if (integration.statusMappings && integration.statusMappings.length > 0) {
    const index = integration.statusMappings.findIndex(
      m => m.jiraStatus.toLowerCase() === jiraStatus.toLowerCase() && m.direction !== 'FRESH_TO_JIRA'
    );
    if (index >= 0) return { value: Number(integration.statusMappings[index].freshStatus), via: `status mapping #${index + 1}` };
  }
  if (!isCreation && hasStatusRowsFor(integration, 'JIRA_TO_FRESH')) return { value: undefined, via: 'no status row' };

  const lower = jiraStatus.toLowerCase();
  let keyword = keywordIn(lower, ['progress', 'doing', 'review']);
  if (keyword) return { value: 3, via: `heuristic (${JSON.stringify(keyword)})` };
  keyword = keywordIn(lower, ['done', 'resolved', 'closed']);
  if (keyword) return { value: 4, via: `heuristic (${JSON.stringify(keyword)})` };
  return { value: 2, via: 'fallback' };
}

export function resolveJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): number | undefined {
  const resolved = explainJiraStatusToFresh(jiraStatus, integration, isCreation);
  currentTrace()?.debug(resolved.value === undefined
    ? `Jira status ${JSON.stringify(jiraStatus)} → no Freshworks status: the rule's Jira → Freshworks status rows have none for it, so the Freshworks status is left unchanged`
    : `Jira status ${JSON.stringify(jiraStatus)} → Freshworks status ${resolved.value} via ${resolved.via}`, { jiraStatus, isCreation, ...resolved, value: resolved.value ?? null });
  return resolved.value;
}

/**
 * {@link resolveFreshStatusToJira} with how the status was found: the one copy of its decision. On an update, a rule with
 * Freshworks -> Jira status rows gives no status for a code without its own row; a creation (`isCreation`, also its
 * post-create resume) still falls back to To Do / In Progress / Done for 2-5.
 */
export function explainFreshStatusToJira(freshStatus: number | undefined, integration: IntegrationRule, isCreation = false): ResolvedWithVia<string | undefined> {
  if (integration.statusMappings && integration.statusMappings.length > 0) {
    const index = integration.statusMappings.findIndex(
      m => Number(m.freshStatus) === Number(freshStatus) && m.direction !== 'JIRA_TO_FRESH'
    );
    if (index >= 0) return { value: integration.statusMappings[index].jiraStatus, via: `status mapping #${index + 1}` };
  }
  if (!isCreation && hasStatusRowsFor(integration, 'FRESH_TO_JIRA')) return { value: undefined, via: 'no status row' };

  switch (Number(freshStatus)) {
    case 2: return { value: 'To Do', via: 'fallback' };
    case 3: return { value: 'In Progress', via: 'fallback' };
    case 4:
    case 5: return { value: 'Done', via: 'fallback' };
    default: return { value: undefined, via: 'default switch' };
  }
}

export function resolveFreshStatusToJira(freshStatus: number | undefined, integration: IntegrationRule, isCreation = false): string | undefined {
  const resolved = explainFreshStatusToJira(freshStatus, integration, isCreation);
  currentTrace()?.debug(resolved.value === undefined
    ? (resolved.via === 'no status row'
      ? `Freshworks status ${String(freshStatus)} → no Jira status: the rule's Freshworks → Jira status rows have none for it, so the Jira status is left unchanged`
      : `Freshworks status ${String(freshStatus)} → no Jira status (no status mapping, no default): no transition`)
    : `Freshworks status ${String(freshStatus)} → Jira status ${JSON.stringify(resolved.value)} via ${resolved.via}`, { freshStatus: freshStatus ?? null, isCreation, ...resolved });
  return resolved.value;
}

/** {@link resolveJiraPriorityToFresh} with how the priority was found: the one copy of its decision. */
export function explainJiraPriorityToFresh(jiraPriority: string, integration: IntegrationRule): ResolvedWithVia<number> {
  if (integration.priorityMappings && integration.priorityMappings.length > 0) {
    const index = integration.priorityMappings.findIndex(
      m => m.jiraPriority.toLowerCase() === jiraPriority.toLowerCase() && m.direction !== 'FRESH_TO_JIRA'
    );
    if (index >= 0) return { value: Number(integration.priorityMappings[index].freshPriority), via: `priority mapping #${index + 1}` };
  }

  const lower = jiraPriority.toLowerCase();
  let keyword = keywordIn(lower, ['urgent', 'highest', 'blocker']);
  if (keyword) return { value: 4, via: `heuristic (${JSON.stringify(keyword)})` };
  keyword = keywordIn(lower, ['high', 'critical']);
  if (keyword) return { value: 3, via: `heuristic (${JSON.stringify(keyword)})` };
  keyword = keywordIn(lower, ['low', 'trivial']);
  if (keyword) return { value: 1, via: `heuristic (${JSON.stringify(keyword)})` };
  return { value: 2, via: 'fallback' };
}

export function resolveJiraPriorityToFresh(jiraPriority: string, integration: IntegrationRule): number {
  const resolved = explainJiraPriorityToFresh(jiraPriority, integration);
  currentTrace()?.debug(`Jira priority ${JSON.stringify(jiraPriority)} → Freshworks priority ${resolved.value} via ${resolved.via}`, { jiraPriority, ...resolved });
  return resolved.value;
}

/** {@link resolveFreshPriorityToJira} with how the priority was found: the one copy of its decision. */
export function explainFreshPriorityToJira(freshPriority: number | undefined, integration: IntegrationRule): ResolvedWithVia<string> {
  if (integration.priorityMappings && integration.priorityMappings.length > 0) {
    const index = integration.priorityMappings.findIndex(
      m => Number(m.freshPriority) === Number(freshPriority) && m.direction !== 'JIRA_TO_FRESH'
    );
    if (index >= 0) return { value: integration.priorityMappings[index].jiraPriority, via: `priority mapping #${index + 1}` };
  }

  switch (Number(freshPriority)) {
    case 1: return { value: 'Low', via: 'fallback' };
    case 3: return { value: 'High', via: 'fallback' };
    case 4: return { value: 'Highest', via: 'fallback' };
    default: return { value: 'Medium', via: 'default switch' };
  }
}

export function resolveFreshPriorityToJira(freshPriority: number | undefined, integration: IntegrationRule): string {
  const resolved = explainFreshPriorityToJira(freshPriority, integration);
  currentTrace()?.debug(`Freshworks priority ${String(freshPriority)} → Jira priority ${JSON.stringify(resolved.value)} via ${resolved.via}`, { freshPriority: freshPriority ?? null, ...resolved });
  return resolved.value;
}
