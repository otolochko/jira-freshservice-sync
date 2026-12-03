import { assertFreshTicketTypeCanCreate, type FreshClient } from '../freshservice/freshClient.js';
import { normalizeFreshPayload } from '../freshservice/freshPayload.js';
import type { FreshConfig, FreshTicket, IntegrationRule, JiraIssue } from '../../types/index.js';
import { classifyFreshField } from './fieldMapping.js';
import { findPreferredFieldMapping, jiraMappedAssignee, jiraMappedPriority, jiraMappedStatus, mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from './fieldMappers.js';
import { resolveFreshPriorityToJira, resolveFreshStatusToJira, resolveJiraPriorityToFresh, resolveJiraStatusToFresh } from './statusPriorityMapping.js';
import { resolveFreshAgentToJiraUser, resolveJiraUserToFreshAgent } from './userMapping.js';

/**
 * Mapping core shared by the sync handlers and the read-only rule preview, so the preview
 * cannot drift from what a real sync computes.
 */

export type JiraToFreshMapped = ReturnType<typeof mapCustomFieldsJiraToFresh>;
export type FreshToJiraMapped = ReturnType<typeof mapCustomFieldsFreshToJira>;

/** Resolves the Freshworks responder, status, priority and custom/standard fields for a Jira issue. */
export async function resolveJiraToFreshValues(
  integration: IntegrationRule,
  issue: JiraIssue,
  freshClient: FreshClient,
  isCreate: boolean
) {
  if (!issue.fields) throw new Error(`Jira issue ${issue.key} has no fields`);
  const jiraKey = issue.key;
  const rawStatus = issue.fields?.status?.name || '';
  const rawPriority = issue.fields?.priority?.name || '';

  // Explicit Fresh field mappings take precedence over implicit Jira resolvers, even when their create/update
  // switch is off; a Freshworks -> Jira mapping does so only for its default pair (see findPreferredFieldMapping).
  const hasExplicitFreshStandardMapping = (field: string) => Boolean(findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', isCreate, mapping => {
    const classified = classifyFreshField(mapping.freshField);
    return classified.kind === 'standard' && classified.key === field;
  }));

  // Resolve user / assignee mapping unless an explicit responder mapping owns it.
  const mappedResponderId = hasExplicitFreshStandardMapping('responder_id')
    ? undefined
    : await resolveJiraUserToFreshAgent(issue.fields?.assignee, integration, freshClient);

  // Resolve status & priority unless explicit Fresh field mappings own them.
  const mappedStatus = hasExplicitFreshStandardMapping('status')
    ? undefined
    : resolveJiraStatusToFresh(rawStatus, integration, isCreate);
  const mappedPriority = hasExplicitFreshStandardMapping('priority')
    ? undefined
    : resolveJiraPriorityToFresh(rawPriority, integration);

  // Custom fields mapping
  const mappedCustomFields = mapCustomFieldsJiraToFresh(integration, issue.fields, isCreate, issue.key);
  if (isCreate && integration.freshCustomFieldForIssueKey) {
    mappedCustomFields.custom[integration.freshCustomFieldForIssueKey] = jiraKey;
  }
  return { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields };
}

/** Selects and validates the subject and description of a Freshworks ticket created from Jira. Throws like the real create. */
export function buildJiraToFreshCreateInput(
  integration: IntegrationRule,
  jiraKey: string,
  rawSummary: string,
  rawDescHtml: string,
  mappedCustomFields: JiraToFreshMapped,
  freshPlatform: FreshConfig['platform']
): { createSubject: string; description: string } {
  const subjectMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', true, m => m.freshField === 'subject' || m.freshField === 'title');
  const descriptionMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', true, m => m.freshField === 'description');
  const createSubject = subjectMapping ? mappedCustomFields.subject : rawSummary;
  if (typeof createSubject !== 'string' || !createSubject.trim()) {
    throw new Error('Freshworks ticket subject is required; enable a Jira-to-Freshworks subject mapping for creation and provide a non-empty value');
  }
  const mappedType = mappedCustomFields.standard.type;
  if (integration.freshTicketType && mappedType && String(integration.freshTicketType).trim().toLowerCase() !== String(mappedType).trim().toLowerCase()) {
    throw Object.assign(new Error('Mapped Freshworks type conflicts with the integration ticket type'), { status: 400 });
  }
  assertFreshTicketTypeCanCreate(freshPlatform, integration.freshTicketType ?? mappedType);
  const description = descriptionMapping
    ? (mappedCustomFields.description ?? '')
    : (rawDescHtml || `Created from Jira ${jiraKey}`);
  return { createSubject, description };
}

/** Rejects invalid local mappings before a remote create is reserved. */
export function preflightFreshCreatePayload(
  integration: IntegrationRule,
  values: { mappedStatus: number | undefined; mappedPriority: number | undefined; mappedResponderId: number | undefined },
  mappedCustomFields: JiraToFreshMapped
): void {
  normalizeFreshPayload({ status: values.mappedStatus, priority: values.mappedPriority, responder_id: values.mappedResponderId,
    department_id: integration.freshDepartmentId, group_id: integration.freshGroupId,
    ...mappedCustomFields.standard });
}

/** Resolves the Jira custom fields, priority, assignee and status for a Freshworks ticket. */
export async function resolveFreshToJiraValues(
  integration: IntegrationRule,
  ticket: FreshTicket,
  isCreate: boolean
) {
  const rawStatus = ticket.status;
  const rawPriority = ticket.priority;
  const mappedCustomFields = mapCustomFieldsFreshToJira(integration, ticket, isCreate);
  const systemMapping = (field: string) => findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', isCreate, m => m.jiraField.replace(/^fields\./, '') === field);
  const priorityMapping = systemMapping('priority');
  const assigneeMapping = systemMapping('assignee');
  const statusMapping = systemMapping('status');
  const targetJiraPriority = priorityMapping ? jiraMappedPriority(mappedCustomFields.system.priority) : { name: resolveFreshPriorityToJira(rawPriority, integration) };
  const mappedAssigneeAccountId = assigneeMapping ? undefined : await resolveFreshAgentToJiraUser(ticket.responder_id, integration);
  const targetJiraAssignee = assigneeMapping ? jiraMappedAssignee(mappedCustomFields.system.assignee) : mappedAssigneeAccountId ? { accountId: mappedAssigneeAccountId } : undefined;
  const targetJiraStatus = statusMapping ? jiraMappedStatus(mappedCustomFields.system.status) : resolveFreshStatusToJira(rawStatus, integration);
  return { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, statusMapping, mappedAssigneeAccountId, targetJiraPriority, targetJiraAssignee, targetJiraStatus };
}

/** Selects and validates the summary, description and create fields of a Jira issue created from Freshworks. Throws like the real create. */
export function buildFreshToJiraCreateInput(
  integration: IntegrationRule,
  ticketId: number,
  rawSubject: string,
  rawDescription: string,
  resolved: Pick<Awaited<ReturnType<typeof resolveFreshToJiraValues>>,
    'mappedCustomFields' | 'systemMapping' | 'priorityMapping' | 'assigneeMapping' | 'targetJiraPriority' | 'targetJiraAssignee'>
) {
  const { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, targetJiraPriority, targetJiraAssignee } = resolved;
  if (integration.jiraCustomFieldForTicketId) {
    mappedCustomFields.custom[integration.jiraCustomFieldForTicketId] = String(ticketId);
  }

  const createSummaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', true, m => ['summary', 'title'].includes(m.jiraField.replace(/^fields\./, '')));
  const createDescriptionMapping = systemMapping('description');
  const createSummary = createSummaryMapping ? mappedCustomFields.summary : rawSubject;
  if (!createSummary) throw new Error('Jira issue summary is required; enable a creation mapping or provide a non-empty mapped value');
  const description = createDescriptionMapping ? (mappedCustomFields.description ?? '') : rawDescription;
  const createFields: Record<string, any> = { ...mappedCustomFields.custom };
  if (priorityMapping && targetJiraPriority !== undefined) createFields.priority = targetJiraPriority;
  if (assigneeMapping && targetJiraAssignee !== undefined) createFields.assignee = targetJiraAssignee;
  return { createSummary, description, createFields };
}
