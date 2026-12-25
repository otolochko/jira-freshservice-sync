/** Jira <-> Freshworks status and priority resolution helpers. */
import type { IntegrationRule } from '../../types/index.js';
import { currentTrace } from '../trace/traceContext.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh, hasStatusRowsFor, type ResolvedWithVia } from './statusPriorityRules.js';

/** Kept in statusPriorityRules.ts, which the browser bundle can include. */
export { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh, hasStatusRowsFor, type ResolvedWithVia };

export function resolveJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): number | undefined {
  const resolved = explainJiraStatusToFresh(jiraStatus, integration, isCreation);
  currentTrace()?.debug(resolved.value === undefined
    ? `Jira status ${JSON.stringify(jiraStatus)} → no Freshworks status: the rule's Jira → Freshworks status rows have none for it, so the Freshworks status is left unchanged`
    : `Jira status ${JSON.stringify(jiraStatus)} → Freshworks status ${resolved.value} via ${resolved.via}`, { jiraStatus, isCreation, ...resolved, value: resolved.value ?? null });
  return resolved.value;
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

export function resolveJiraPriorityToFresh(jiraPriority: string, integration: IntegrationRule): number {
  const resolved = explainJiraPriorityToFresh(jiraPriority, integration);
  currentTrace()?.debug(`Jira priority ${JSON.stringify(jiraPriority)} → Freshworks priority ${resolved.value} via ${resolved.via}`, { jiraPriority, ...resolved });
  return resolved.value;
}

export function resolveFreshPriorityToJira(freshPriority: number | undefined, integration: IntegrationRule): string {
  const resolved = explainFreshPriorityToJira(freshPriority, integration);
  currentTrace()?.debug(`Freshworks priority ${String(freshPriority)} → Jira priority ${JSON.stringify(resolved.value)} via ${resolved.via}`, { freshPriority: freshPriority ?? null, ...resolved });
  return resolved.value;
}
