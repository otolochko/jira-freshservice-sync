import { assertFreshTicketTypeCanCreate, type FreshClient } from '../freshservice/freshClient.js';
import { normalizeFreshPayload } from '../freshservice/freshPayload.js';
import type { FieldMapping, FreshConfig, FreshTicket, IntegrationRule, JiraIssue } from '../../types/index.js';
import { classifyFreshField } from './fieldMapping.js';
import { findPreferredFieldMapping, jiraTargetField, jiraMappedAssignee, jiraMappedPriority, jiraMappedStatus, mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh, mappedJiraUsers } from './fieldMappers.js';
import { shapeJiraFields, type JiraFieldMetaMap } from './jiraFieldShaping.js';
import { isValidDateKey, startOfLocalDay } from './scheduleHelper.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh, resolveFreshPriorityToJira, resolveFreshStatusToJira, resolveJiraPriorityToFresh, resolveJiraStatusToFresh } from './statusPriorityMapping.js';
import { renderFreshSubjectOnCreate, renderJiraSummaryOnCreate, stripFreshSubject, stripJiraSummary } from './textTemplate.js';
import { currentTrace } from '../trace/traceContext.js';
import { isSecretFieldName, traceFieldName, traceFieldValue, traceValue } from '../trace/traceValues.js';
import { resolveFreshAgentToJiraUser, resolveFreshValueToJiraAccount, resolveJiraUserToFreshAgent, resolveJiraUserToFreshAgentStrict } from './userMapping.js';

/**
 * Mapping core shared by the sync handlers and the read-only rule preview, so the preview
 * cannot drift from what a real sync computes.
 */

export type JiraToFreshMapped = ReturnType<typeof mapCustomFieldsJiraToFresh>;
export type FreshToJiraMapped = ReturnType<typeof mapCustomFieldsFreshToJira>;

/**
 * A value of a text or system field (`subject`, `summary`, `description`, `status`) as a debug-trace line shows it:
 * `[redacted]` when a field mapping fills it from a field with a credential name (`cf_temporary_password → summary`,
 * Project Pitfalls §48), else compact. Call only inside a trace guard.
 */
const shownAs = (integration: IntegrationRule, field: string, value: unknown): unknown =>
  traceFieldValue(traceFieldName(field, integration.fieldMappings), value);

/** A resolved value as a debug-trace line names it: owned by a field mapping, or the value and how it was found. */
const resolvedForTrace = (owned: boolean, value: unknown, via: string): { value: unknown; via: string } =>
  owned ? { value: null, via: 'field mapping' } : { value: traceValue(value) ?? null, via };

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
  const ownsResponder = hasExplicitFreshStandardMapping('responder_id');
  const mappedResponderId = ownsResponder
    ? undefined
    : await resolveJiraUserToFreshAgent(issue.fields?.assignee, integration, freshClient);

  // Resolve status & priority unless explicit Fresh field mappings own them.
  const ownsStatus = hasExplicitFreshStandardMapping('status');
  const mappedStatus = ownsStatus
    ? undefined
    : resolveJiraStatusToFresh(rawStatus, integration, isCreate);
  const ownsPriority = hasExplicitFreshStandardMapping('priority');
  const mappedPriority = ownsPriority
    ? undefined
    : resolveJiraPriorityToFresh(rawPriority, integration);
  const trace = currentTrace();
  if (trace) {
    try {
      const owned = [ownsResponder && 'responder_id', ownsStatus && 'status', ownsPriority && 'priority'].filter(Boolean);
      trace.debug(`Freshworks responder, status and priority: ${owned.length ? `${owned.join(', ')} from a field mapping, ` : ''}the rest resolved from the Jira issue`, {
        ownedByFieldMapping: owned,
        responder: resolvedForTrace(ownsResponder, mappedResponderId, 'Jira assignee'),
        status: resolvedForTrace(ownsStatus, mappedStatus, ownsStatus ? '' : explainJiraStatusToFresh(rawStatus, integration, isCreate).via),
        priority: resolvedForTrace(ownsPriority, mappedPriority, ownsPriority ? '' : explainJiraPriorityToFresh(rawPriority, integration).via)
      });
    } catch { /* never throw from tracing */ }
  }

  // Custom fields mapping; a Jira user in a mapped field becomes its Freshworks agent (JFSHD-106).
  const freshAgents = new Map<string, number | undefined>();
  for (const [accountId, user] of mappedJiraUsers(integration, issue.fields)) {
    freshAgents.set(accountId, (await resolveJiraUserToFreshAgentStrict(user, integration, freshClient)) ?? undefined);
  }
  const mappedCustomFields = mapCustomFieldsJiraToFresh(integration, issue.fields, isCreate, issue.key, freshAgents);
  await clearFreshTextFieldsWithEmptyString(mappedCustomFields.custom, freshClient, integration.freshWorkspaceId);
  await startFreshDatesAtLocalMidnight(mappedCustomFields.custom, freshClient, integration.freshWorkspaceId);
  if (isCreate && integration.freshCustomFieldForIssueKey) {
    mappedCustomFields.custom[integration.freshCustomFieldForIssueKey] = jiraKey;
    currentTrace()?.debug(`Issue key ${jiraKey} → Freshworks field ${integration.freshCustomFieldForIssueKey} (the rule's issue key field)`);
  }
  return { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields, freshAgents };
}

/** Freshworks field types whose value is text: Freshdesk clears them with '' and rejects null (HTTP 400). */
const FRESH_TEXT_TYPES = new Set(['custom_text', 'custom_paragraph']);

/**
 * An empty Jira value is null; a Freshworks text or paragraph field is cleared with '' instead (JFSHD-106, checked on a
 * Freshdesk sandbox). The field types are read only when a mapped value is null; when they cannot be read the value
 * stays null, as before. A rate limit (429) is thrown (Project Pitfalls §20).
 */
async function clearFreshTextFieldsWithEmptyString(custom: Record<string, any>, freshClient: FreshClient, workspaceId?: number): Promise<void> {
  const cleared = Object.keys(custom).filter(key => custom[key] === null);
  if (!cleared.length || typeof freshClient.getTicketFieldTypes !== 'function') return;
  let types: Map<string, string>;
  try {
    types = await freshClient.getTicketFieldTypes(workspaceId);
  } catch (error: any) {
    if (error?.response?.status === 429) throw error;
    currentTrace()?.warn('Freshworks field types could not be read: empty mapped fields stay null (Freshdesk rejects null in a text field)',
      { keys: cleared, status: error?.response?.status ?? null });
    return;
  }
  const trace = currentTrace();
  const emptied: string[] | undefined = trace ? [] : undefined;
  for (const key of cleared) {
    if (FRESH_TEXT_TYPES.has(types.get(key) ?? '')) {
      custom[key] = '';
      emptied?.push(key);
    }
  }
  if (trace && emptied?.length) trace.debug(`Empty Freshworks text fields cleared with '' instead of null: ${emptied.join(', ')}`, { keys: emptied });
}

/**
 * A date without a time written to a Freshservice date field that holds one is stored as midnight UTC, the evening before
 * west of UTC. With a time zone on the connection it is written as the start of that day there, as the Freshservice UI
 * stores a picked day (JFSHD-206). The field catalogue is read only for such a value; a failed read is thrown, before
 * any write, because the value would be stored as another day.
 */
export async function startFreshDatesAtLocalMidnight(custom: Record<string, any>, freshClient: FreshClient, workspaceId?: number): Promise<void> {
  const zone = freshClient.dateTimezone;
  const dates = Object.keys(custom).filter(key => isValidDateKey(custom[key]));
  if (!zone || !dates.length) return;
  const timed = await freshClient.getTimedDateFields(workspaceId);
  const trace = currentTrace();
  const moved: Record<string, { from: unknown; to: unknown }> | undefined = trace ? {} : undefined;
  for (const key of dates) {
    if (timed.has(key)) {
      const before = custom[key];
      custom[key] = startOfLocalDay(custom[key], zone).toISOString().replace('.000Z', 'Z');
      if (moved) moved[key] = { from: traceFieldValue(key, before), to: traceFieldValue(key, custom[key]) };
    }
  }
  if (trace && moved && Object.keys(moved).length) {
    try {
      trace.debug(`Freshworks dates written as the start of the day in ${zone}: ${Object.entries(moved).map(([key, change]) => `${key}: ${String(change.from)} → ${String(change.to)}`).join(', ')}`,
        { zone, changed: moved });
    } catch { /* never throw from tracing */ }
  }
}

/**
 * Selects and validates the subject and description of a Freshworks ticket created from Jira; the subject is rendered
 * with the rule's `titleTemplates.freshSubject`. Throws like the real create.
 */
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
  const chosenSubject = subjectMapping ? mappedCustomFields.subject : rawSummary;
  if (typeof chosenSubject !== 'string' || !chosenSubject.trim()) {
    currentTrace()?.error('Freshworks create input rejected locally: the ticket subject is empty', { jiraKey, subject: chosenSubject, fromSubjectMapping: Boolean(subjectMapping), rawSummary });
    throw new Error('Freshworks ticket subject is required; enable a Jira-to-Freshworks subject mapping for creation and provide a non-empty value');
  }
  const createSubject = renderFreshSubjectOnCreate(integration, chosenSubject, jiraKey);
  const mappedType = mappedCustomFields.standard.type;
  if (integration.freshTicketType && mappedType && String(integration.freshTicketType).trim().toLowerCase() !== String(mappedType).trim().toLowerCase()) {
    currentTrace()?.error('Freshworks create input rejected locally: the mapped type conflicts with the rule ticket type', { ruleTicketType: integration.freshTicketType, mappedType });
    throw Object.assign(new Error('Mapped Freshworks type conflicts with the integration ticket type'), { status: 400 });
  }
  try {
    assertFreshTicketTypeCanCreate(freshPlatform, integration.freshTicketType ?? mappedType);
  } catch (error) {
    currentTrace()?.error('Freshworks create input rejected locally: the ticket type cannot be created', { platform: freshPlatform, ticketType: integration.freshTicketType ?? mappedType });
    throw error;
  }
  const description = descriptionMapping
    ? (mappedCustomFields.description ?? '')
    : (rawDescHtml || `Created from Jira ${jiraKey}`);
  const trace = currentTrace();
  if (trace) {
    try {
      if (isSecretFieldName(traceFieldName('subject', integration.fieldMappings, 'fresh'))) trace.addSecretTitle(createSubject);
      const subjectFrom = subjectMapping ? 'the subject mapping' : 'the Jira summary';
      const descriptionFrom = descriptionMapping ? 'the description mapping' : rawDescHtml ? 'the Jira description' : 'the fallback text';
      trace.debug(`Freshworks create input: subject from ${subjectFrom}${createSubject !== chosenSubject ? ' with the title template' : ''}, description from ${descriptionFrom}`, {
        subject: shownAs(integration, 'subject', chosenSubject),
        ...(createSubject !== chosenSubject ? { template: { before: shownAs(integration, 'subject', chosenSubject), after: shownAs(integration, 'subject', createSubject) } } : {}),
        descriptionFrom, description: shownAs(integration, 'description', description)
      });
    } catch { /* never throw from tracing */ }
  }
  return { createSubject, description };
}

/**
 * The Freshworks subject a Jira -> Freshworks update of a linked pair writes: the mapped (with `summaryMapping`) or raw
 * Jira summary without the affix `titleTemplates.jiraSummary` added when the issue was created from this pair's
 * ticket `freshTicketId`. Shared by the handler and the rule preview (Project Pitfalls §10).
 */
export function jiraToFreshUpdateSubject(integration: IntegrationRule, summaryMapping: FieldMapping | undefined, mappedCustomFields: JiraToFreshMapped,
  rawSummary: string, freshTicketId: number): string | undefined {
  const chosen = summaryMapping ? mappedCustomFields.subject : rawSummary;
  const subject = stripJiraSummary(integration, chosen, freshTicketId);
  if (subject !== chosen) currentTrace()?.debug('Freshworks subject: the Jira summary affix of this pair was stripped', { before: shownAs(integration, 'subject', chosen), after: shownAs(integration, 'subject', subject) });
  return subject;
}

/**
 * Whether a Jira -> Freshworks update of a linked pair writes the mapped ticket `type`. A field mapping never changes a
 * Freshservice ticket's type: a mapped type that differs from the ticket's (ignoring case) throws, which fails the whole
 * update, and an equal one is not written; only then is the ticket read, with `readTarget`. Freshdesk takes the type.
 * Shared by the handler and the rule preview (Project Pitfalls §10).
 */
export async function freshUpdateWritesType(platform: FreshConfig['platform'] | undefined, mappedType: unknown,
  readTarget: () => Promise<FreshTicket>): Promise<boolean> {
  if (platform !== 'freshservice') return true;
  const target = await readTarget();
  if (target.type == null || String(target.type).toLowerCase() !== String(mappedType ?? '').toLowerCase()) {
    throw new Error('Freshservice ticket type cannot be changed by a field mapping; verify the target record type');
  }
  return false;
}

/** Rejects invalid local mappings before a remote create is reserved. */
export function preflightFreshCreatePayload(
  integration: IntegrationRule,
  values: { mappedStatus: number | undefined; mappedPriority: number | undefined; mappedResponderId: number | undefined },
  mappedCustomFields: JiraToFreshMapped
): void {
  normalizeFreshPayload({ status: values.mappedStatus, priority: values.mappedPriority, responder_id: values.mappedResponderId,
    department_id: integration.freshDepartmentId, group_id: integration.freshGroupId, product_id: integration.freshProductId,
    workspace_id: integration.freshWorkspaceId,
    ...mappedCustomFields.standard });
}

/** The Freshservice workspace a ticket created from Jira goes to: a field mapping into `workspace_id` wins over the rule's, as in `createTicket`; undefined means the primary one. */
export function freshCreateWorkspace(integration: IntegrationRule, mappedCustomFields: JiraToFreshMapped): number | undefined {
  return normalizeFreshPayload({ workspace_id: integration.freshWorkspaceId, ...mappedCustomFields.standard }).workspace_id ?? undefined;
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
  const systemMapping = (field: string) => findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', isCreate, m => jiraTargetField(m.jiraField) === field);
  const priorityMapping = systemMapping('priority');
  const assigneeMapping = systemMapping('assignee');
  const statusMapping = systemMapping('status');
  const targetJiraPriority = priorityMapping ? jiraMappedPriority(mappedCustomFields.system.priority) : { name: resolveFreshPriorityToJira(rawPriority, integration) };
  const mappedAssigneeAccountId = assigneeMapping ? undefined : await resolveFreshAgentToJiraUser(ticket.responder_id, integration);
  const targetJiraAssignee = assigneeMapping ? mappedAssignee(mappedCustomFields.system.assignee, integration) : mappedAssigneeAccountId ? { accountId: mappedAssigneeAccountId } : undefined;
  const targetJiraStatus = statusMapping ? jiraMappedStatus(mappedCustomFields.system.status) : resolveFreshStatusToJira(rawStatus, integration, isCreate);
  const trace = currentTrace();
  if (trace) {
    try {
      const owned = [statusMapping && 'status', priorityMapping && 'priority', assigneeMapping && 'assignee'].filter(Boolean);
      trace.debug(`Jira status, priority and assignee: ${owned.length ? `${owned.join(', ')} from a field mapping, ` : ''}the rest resolved from the Freshworks ticket`, {
        ownedByFieldMapping: owned,
        targetJiraStatus: { value: shownAs(integration, 'status', targetJiraStatus) ?? null, via: statusMapping ? 'field mapping' : explainFreshStatusToJira(rawStatus, integration, isCreate).via },
        priority: { value: shownAs(integration, 'priority', targetJiraPriority) ?? null, via: priorityMapping ? 'field mapping' : explainFreshPriorityToJira(rawPriority, integration).via },
        assignee: { value: shownAs(integration, 'assignee', targetJiraAssignee) ?? null, via: assigneeMapping ? 'field mapping' : 'Freshworks responder' }
      });
    } catch { /* never throw from tracing */ }
  }
  return { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, statusMapping, mappedAssigneeAccountId, targetJiraPriority, targetJiraAssignee, targetJiraStatus };
}

/**
 * The Jira assignee of an explicit mapping into it: an agent id or e-mail found in the user mappings becomes its
 * account (JFSHD-106); anything else keeps the earlier reading (an account id, or `Name (ID: accountId)`).
 */
function mappedAssignee(value: any, integration: IntegrationRule): { accountId: string } | null | undefined {
  const account = value !== undefined && (value === null || typeof value !== 'object') ? resolveFreshValueToJiraAccount(value, integration) : undefined;
  if (account === null) return null;
  return account ? { accountId: account } : jiraMappedAssignee(value);
}

/**
 * Freshworks -> Jira field values shaped by the Jira screen metadata (JFSHD-106): `meta` is the issue's editmeta on
 * an update and the create screen on a create; undefined when it could not be read, which keeps the values as
 * mapped. Fields that cannot be written are left out and returned in `skipped`. `dateTimezone` is the Freshworks
 * connection's time zone of dates (`FreshClient.dateTimezone`, JFSHD-206). Shared by the handler and the rule preview
 * (Project Pitfalls §10).
 */
export function shapeFreshToJiraFields(integration: IntegrationRule, fields: Record<string, any>, meta: JiraFieldMetaMap | undefined, dateTimezone: string | undefined) {
  return shapeJiraFields(fields, meta && Object.keys(meta).length ? meta : undefined, integration, dateTimezone);
}

/**
 * The Jira summary a Freshworks -> Jira update of a linked pair writes: the mapped (with `summaryMapping`) or raw
 * Freshworks subject without the affix `titleTemplates.freshSubject` added when the ticket was created from this
 * pair's issue `jiraIssueKey`. Shared by the handler and the rule preview (Project Pitfalls §10).
 */
export function freshToJiraUpdateSummary(integration: IntegrationRule, summaryMapping: FieldMapping | undefined, mappedCustomFields: FreshToJiraMapped,
  rawSubject: string, jiraIssueKey: string): string | undefined {
  const chosen = summaryMapping ? mappedCustomFields.summary : rawSubject;
  const summary = stripFreshSubject(integration, chosen, jiraIssueKey);
  if (summary !== chosen) currentTrace()?.debug('Jira summary: the Freshworks subject affix of this pair was stripped', { before: shownAs(integration, 'summary', chosen), after: shownAs(integration, 'summary', summary) });
  return summary;
}

/**
 * Selects and validates the summary, description and create fields of a Jira issue created from Freshworks; the
 * summary is rendered with the rule's `titleTemplates.jiraSummary` and the fields are shaped by the create screen
 * `createMeta`. Throws like the real create.
 */
export function buildFreshToJiraCreateInput(
  integration: IntegrationRule,
  ticketId: number,
  rawSubject: string,
  rawDescription: string,
  resolved: Pick<Awaited<ReturnType<typeof resolveFreshToJiraValues>>,
    'mappedCustomFields' | 'systemMapping' | 'priorityMapping' | 'assigneeMapping' | 'targetJiraPriority' | 'targetJiraAssignee'>,
  createMeta?: JiraFieldMetaMap,
  dateTimezone?: string
) {
  const { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, targetJiraPriority, targetJiraAssignee } = resolved;
  if (integration.jiraCustomFieldForTicketId) {
    mappedCustomFields.custom[integration.jiraCustomFieldForTicketId] = String(ticketId);
    currentTrace()?.debug(`Ticket id ${ticketId} → Jira field ${integration.jiraCustomFieldForTicketId} (the rule's ticket id field)`);
  }

  const createSummaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', true, m => ['summary', 'title'].includes(m.jiraField.replace(/^fields\./, '')));
  const createDescriptionMapping = systemMapping('description');
  const chosenSummary = createSummaryMapping ? mappedCustomFields.summary : rawSubject;
  if (!chosenSummary) {
    currentTrace()?.error('Jira create input rejected locally: the issue summary is empty', { ticketId, summary: chosenSummary, fromSummaryMapping: Boolean(createSummaryMapping), rawSubject });
    throw new Error('Jira issue summary is required; enable a creation mapping or provide a non-empty mapped value');
  }
  const createSummary = renderJiraSummaryOnCreate(integration, chosenSummary, ticketId);
  const description = createDescriptionMapping ? (mappedCustomFields.description ?? '') : rawDescription;
  const trace = currentTrace();
  if (trace) {
    try {
      if (isSecretFieldName(traceFieldName('summary', integration.fieldMappings, 'jira'))) trace.addSecretTitle(createSummary);
      const summaryFrom = createSummaryMapping ? 'the summary mapping' : 'the Freshworks subject';
      const descriptionFrom = createDescriptionMapping ? 'the description mapping' : 'the Freshworks description';
      trace.debug(`Jira create input: summary from ${summaryFrom}${createSummary !== chosenSummary ? ' with the title template' : ''}, description from ${descriptionFrom}`, {
        summary: shownAs(integration, 'summary', chosenSummary),
        ...(createSummary !== chosenSummary ? { template: { before: shownAs(integration, 'summary', chosenSummary), after: shownAs(integration, 'summary', createSummary) } } : {}),
        descriptionFrom, description: shownAs(integration, 'description', description)
      });
    } catch { /* never throw from tracing */ }
  }
  const { fields: createFields, skipped: skippedFields } = shapeFreshToJiraFields(integration, mappedCustomFields.custom, createMeta, dateTimezone);
  if (priorityMapping && targetJiraPriority !== undefined) createFields.priority = targetJiraPriority;
  if (assigneeMapping && targetJiraAssignee !== undefined) createFields.assignee = targetJiraAssignee;
  return { createSummary, description, createFields, skippedFields };
}
