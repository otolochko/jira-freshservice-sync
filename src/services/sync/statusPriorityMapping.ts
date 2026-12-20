/** Jira <-> Freshworks status and priority resolution helpers. */
import type { IntegrationRule } from '../../types/index.js';
import { currentTrace } from '../trace/traceContext.js';

/**
 * A resolved status or priority and how it was found: `creation default (status mapping #i)`, `status mapping #i`,
 * `priority mapping #i`, `heuristic ("<keyword>")`, `fallback` (the built-in default or code table) or
 * `default switch` (a code the built-in table does not know). Rows are numbered from 1, as the rule editor lists them.
 */
export interface ResolvedWithVia<T> {
  value: T;
  via: string;
}

/** The first of `keywords` that `text` contains. */
const keywordIn = (text: string, keywords: string[]): string | undefined => keywords.find(keyword => text.includes(keyword));

/** {@link resolveJiraStatusToFresh} with how the status was found: the one copy of its decision. */
export function explainJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): ResolvedWithVia<number> {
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

  const lower = jiraStatus.toLowerCase();
  let keyword = keywordIn(lower, ['progress', 'doing', 'review']);
  if (keyword) return { value: 3, via: `heuristic (${JSON.stringify(keyword)})` };
  keyword = keywordIn(lower, ['done', 'resolved', 'closed']);
  if (keyword) return { value: 4, via: `heuristic (${JSON.stringify(keyword)})` };
  return { value: 2, via: 'fallback' };
}

export function resolveJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): number {
  const resolved = explainJiraStatusToFresh(jiraStatus, integration, isCreation);
  currentTrace()?.debug(`Jira status ${JSON.stringify(jiraStatus)} → Freshworks status ${resolved.value} via ${resolved.via}`, { jiraStatus, isCreation, ...resolved });
  return resolved.value;
}

/** {@link resolveFreshStatusToJira} with how the status was found: the one copy of its decision. */
export function explainFreshStatusToJira(freshStatus: number | undefined, integration: IntegrationRule): ResolvedWithVia<string | undefined> {
  if (integration.statusMappings && integration.statusMappings.length > 0) {
    const index = integration.statusMappings.findIndex(
      m => Number(m.freshStatus) === Number(freshStatus) && m.direction !== 'JIRA_TO_FRESH'
    );
    if (index >= 0) return { value: integration.statusMappings[index].jiraStatus, via: `status mapping #${index + 1}` };
  }

  switch (Number(freshStatus)) {
    case 2: return { value: 'To Do', via: 'fallback' };
    case 3: return { value: 'In Progress', via: 'fallback' };
    case 4:
    case 5: return { value: 'Done', via: 'fallback' };
    default: return { value: undefined, via: 'default switch' };
  }
}

export function resolveFreshStatusToJira(freshStatus: number | undefined, integration: IntegrationRule): string | undefined {
  const resolved = explainFreshStatusToJira(freshStatus, integration);
  currentTrace()?.debug(resolved.value === undefined
    ? `Freshworks status ${String(freshStatus)} → no Jira status (no status mapping, no default): no transition`
    : `Freshworks status ${String(freshStatus)} → Jira status ${JSON.stringify(resolved.value)} via ${resolved.via}`, { freshStatus: freshStatus ?? null, ...resolved });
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
