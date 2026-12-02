/** Jira <-> Freshworks status and priority resolution helpers. */
import type { IntegrationRule } from '../../types/index.js';

export function resolveJiraStatusToFresh(jiraStatus: string, integration: IntegrationRule, isCreation: boolean): number {
  if (isCreation) {
    const creationDefault = integration.statusMappings?.find(m => m.isCreationDefault && m.direction !== 'FRESH_TO_JIRA');
    if (creationDefault) return Number(creationDefault.freshStatus);
  }

  if (integration.statusMappings && integration.statusMappings.length > 0) {
    const match = integration.statusMappings.find(
      m => m.jiraStatus.toLowerCase() === jiraStatus.toLowerCase() && m.direction !== 'FRESH_TO_JIRA'
    );
    if (match) return Number(match.freshStatus);
  }

  const lower = jiraStatus.toLowerCase();
  if (lower.includes('progress') || lower.includes('doing') || lower.includes('review')) return 3;
  if (lower.includes('done') || lower.includes('resolved') || lower.includes('closed')) return 4;
  return 2;
}

export function resolveFreshStatusToJira(freshStatus: number | undefined, integration: IntegrationRule): string | undefined {
  if (integration.statusMappings && integration.statusMappings.length > 0) {
    const match = integration.statusMappings.find(
      m => Number(m.freshStatus) === Number(freshStatus) && m.direction !== 'JIRA_TO_FRESH'
    );
    if (match) return match.jiraStatus;
  }

  switch (Number(freshStatus)) {
    case 2: return 'To Do';
    case 3: return 'In Progress';
    case 4:
    case 5: return 'Done';
    default: return undefined;
  }
}

export function resolveJiraPriorityToFresh(jiraPriority: string, integration: IntegrationRule): number {
  if (integration.priorityMappings && integration.priorityMappings.length > 0) {
    const match = integration.priorityMappings.find(
      m => m.jiraPriority.toLowerCase() === jiraPriority.toLowerCase() && m.direction !== 'FRESH_TO_JIRA'
    );
    if (match) return Number(match.freshPriority);
  }

  const lower = jiraPriority.toLowerCase();
  if (lower.includes('urgent') || lower.includes('highest') || lower.includes('blocker')) return 4;
  if (lower.includes('high') || lower.includes('critical')) return 3;
  if (lower.includes('low') || lower.includes('trivial')) return 1;
  return 2;
}

export function resolveFreshPriorityToJira(freshPriority: number | undefined, integration: IntegrationRule): string {
  if (integration.priorityMappings && integration.priorityMappings.length > 0) {
    const match = integration.priorityMappings.find(
      m => Number(m.freshPriority) === Number(freshPriority) && m.direction !== 'JIRA_TO_FRESH'
    );
    if (match) return match.jiraPriority;
  }

  switch (Number(freshPriority)) {
    case 1: return 'Low';
    case 3: return 'High';
    case 4: return 'Highest';
    default: return 'Medium';
  }
}
