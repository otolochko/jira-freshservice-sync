import type { AppDatabase } from '../../db/database.js';
import type { FreshTicket, IntegrationRule, JiraIssue, RulePreviewResult } from '../../types/index.js';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import { freshDescriptionToWrite, jiraHoldsTransferredImages } from './descriptionImageSync.js';
import type { IntegrationClients } from './handlerContext.js';
import { newestCommentHeader } from './commentSync.js';
import { matchesFreshNewItem } from './freshRouting.js';
import { classifyFreshField } from './fieldMapping.js';
import { extractFieldValue, findPreferredFieldMapping } from './fieldMappers.js';
import { isLabelTagMapping, mergeLabelTags, sameLabelTagSet } from './labelTagMerge.js';
import { jiraFieldMatches } from './linkSnapshots.js';
import { freshCreateTicketType } from '../freshservice/freshClient.js';
import { buildFreshToJiraCreateInput, buildJiraToFreshCreateInput, freshToJiraUpdateSummary, freshUpdateWritesType, jiraToFreshUpdateSubject, preflightFreshCreatePayload, resolveFreshToJiraValues, resolveJiraToFreshValues, shapeFreshToJiraFields } from './ruleMapping.js';
import type { JiraFieldMetaMap } from './jiraFieldShaping.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters } from './triggerFilters.js';
import { sameSiteSkipReason } from './handlerSteps.js';

const NOT_PREVIEWED = ['comments', 'attachments', 'inline images', 'subtasks'];
const FULL_SYNC_NOTE = 'Shows a full sync. A normal poll writes only the fields whose source changed since the last sync.';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * The header the comment copies would get (JFSHD-110), shown for the record's newest comment the rule would copy; nothing
 * when the rule syncs no comments or there is no such comment. A failed comment read is reported as an error.
 */
async function pushCommentHeaderRow(
  result: RulePreviewResult, db: AppDatabase, clients: IntegrationClients, integration: IntegrationRule,
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', ids: { jiraKey?: string; freshTicketId?: number }
): Promise<void> {
  if (!integration.syncComments && !integration.syncInternalNotes) return;
  try {
    const header = await newestCommentHeader(db, integration, direction, ids, clients.jiraClient, clients.freshClient);
    if (header !== undefined) result.fields.push({ field: 'comment header', proposed: header ?? '(no header)', changes: true });
  } catch (error) {
    result.errors.push(messageOf(error));
  }
}

function describeFilters(integration: IntegrationRule, side: 'jiraFilters' | 'freshFilters', linked: boolean): string {
  return describeTriggerFilters(resolveActiveTriggerFilters(integration.triggerFilters?.[side], linked));
}

/** Jira screen metadata for shaping, as freshToJira.ts reads it; undefined when it cannot be read. */
async function readPreviewFieldMeta(jiraClient: JiraClient, read: (client: JiraClient) => Promise<JiraFieldMetaMap | undefined>): Promise<JiraFieldMetaMap | undefined> {
  if (typeof jiraClient.getEditMeta !== 'function' || typeof jiraClient.getCreateFieldMeta !== 'function') return undefined;
  const meta = await read(jiraClient);
  return meta && Object.keys(meta).length ? meta : undefined;
}

/** The fields a sync would leave out, and those it would send unshaped because no screen metadata could be read. */
function pushShapingNotes(result: RulePreviewResult, skipped: Array<{ field: string; reason: string }>, meta: JiraFieldMetaMap | undefined, sent: Record<string, any>): void {
  for (const entry of skipped) result.reasons.push(`Not written: ${entry.field} (${entry.reason})`);
  const unshaped = Object.keys(sent).filter(key => key.startsWith('customfield_'));
  if (!meta && unshaped.length > 0) result.reasons.push(`Jira screen metadata could not be read; ${unshaped.join(', ')} would be sent without shaping by field type`);
}

/** Priority of a Jira write is `{ name }` or `{ id }` (or null to clear it). */
function jiraPriorityLabel(value: { name: string } | { id: string } | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  return 'name' in value ? value.name : value.id;
}

/**
 * Computes what the rule would do to one record. Strictly read-only: no database write, no lock and no
 * remote write. It calls the same mapping functions as the sync handlers (ruleMapping.ts).
 */
export async function previewRule(
  db: AppDatabase,
  clients: IntegrationClients,
  integration: IntegrationRule,
  input: { jiraKey?: string; freshTicketId?: string | number }
): Promise<RulePreviewResult> {
  if (input.jiraKey) return previewJiraToFresh(db, clients, integration, input.jiraKey);
  if (input.freshTicketId !== undefined) return previewFreshToJira(db, clients, integration, Number(input.freshTicketId));
  throw new Error('Provide a Jira key or a Freshworks ticket id');
}

async function previewJiraToFresh(db: AppDatabase, clients: IntegrationClients, integration: IntegrationRule, jiraKey: string): Promise<RulePreviewResult> {
  const { jiraClient, freshClient, jiraConnectionId, freshConnectionId } = clients;
  const issue: JiraIssue = await jiraClient.getIssue(jiraKey);
  const result: RulePreviewResult = {
    integrationId: integration.id, direction: 'JIRA_TO_FRESH',
    source: { system: 'jira', id: issue.key ?? jiraKey, title: issue.fields?.summary || '' },
    action: 'SKIP', reasons: [], fields: [], errors: [], notPreviewed: [...NOT_PREVIEWED]
  };
  const skip = (reason: string): RulePreviewResult => { result.action = 'SKIP'; result.reasons.push(reason); result.fields = []; return result; };
  if (!integration.enabled) result.reasons.push('Rule is disabled; automatic sync will not run');
  if (!issue.fields) return skip(`Jira issue ${jiraKey} has no fields`);
  if (integration.direction === 'FRESH_TO_JIRA') return skip('Rule direction is one-way Freshworks to Jira');
  if (issue.fields.issuetype?.subtask === true && issue.fields.parent?.key) {
    return skip('Sub-tasks are mirrored as Freshworks child tasks by subtask sync, which is not previewed');
  }

  const link = db.getSyncLinkByJiraKey(jiraConnectionId, issue.key ?? jiraKey);
  if (link && link.integrationId !== integration.id) {
    return skip(`Issue ${jiraKey} is already linked under another integration (${link.integrationId})`);
  }
  if (!link) {
    const projectKey = issue.fields.project?.key;
    const issueType = issue.fields.issuetype?.name;
    if (integration.jiraProjectKey.toUpperCase() !== projectKey?.toUpperCase()) {
      return skip(`Project '${projectKey ?? 'unknown'}' does not match rule project '${integration.jiraProjectKey}'`);
    }
    if (integration.jiraIssueType && integration.jiraIssueType.toLowerCase() !== issueType?.toLowerCase()) {
      return skip(`Issue type '${issueType ?? 'unknown'}' does not match rule configured type '${integration.jiraIssueType}'`);
    }
    // Same check as the handler: an unlinked record excluded from re-creation, a moved issue matched by its id.
    if (db.isRecordIgnored(integration.id, 'JIRA', issue.key ?? jiraKey, issue.id ? String(issue.id) : undefined)) {
      return skip(`Jira issue ${issue.key ?? jiraKey} was unlinked with re-creation suppressed for this rule`);
    }
  }

  if (integration.triggerFilters?.jiraFilters) {
    const active = resolveActiveTriggerFilters(integration.triggerFilters.jiraFilters, Boolean(link));
    if (active.length > 0 && !matchesTriggerFilters(issue, active, integration, Boolean(link))) {
      return skip(`Did not match trigger filter (${link ? 'synced' : 'new'}): ${describeFilters(integration, 'jiraFilters', Boolean(link))}`);
    }
  }
  if (!link) {
    const sameSite = sameSiteSkipReason(db, integration.id, 'JIRA', jiraConnectionId, issue.key ?? jiraKey, issue.id ? String(issue.id) : undefined);
    if (sameSite) return skip(sameSite);
  }
  if (integration.filterJiraJql && !(await jiraClient.matchesIssueJql(issue.key ?? jiraKey, integration.filterJiraJql))) {
    return skip(`Did not match integration JQL filter: ${integration.filterJiraJql}`);
  }

  const fields = issue.fields;
  const rawSummary = fields.summary || '';
  const rawDescHtml = stripCreationMarkersHtml(adfToHtml(fields.description));
  const isCreate = !link;
  let mapped: Awaited<ReturnType<typeof resolveJiraToFreshValues>>;
  try {
    mapped = await resolveJiraToFreshValues(integration, issue, freshClient, isCreate);
  } catch (error) {
    result.errors.push(messageOf(error));
    result.action = isCreate ? 'CREATE' : 'UPDATE';
    if (link) result.target = { id: String(link.freshTicketId) };
    return result;
  }
  for (const entry of mapped.mappedCustomFields.skipped) result.reasons.push(`Not written: ${entry.field} (${entry.reason})`);
  const { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields } = mapped;

  const freshPlatform = db.getFreshConnectionConfig(freshConnectionId)?.platform;
  if (!link) {
    result.action = 'CREATE';
    let subject: unknown = rawSummary;
    let description: unknown = rawDescHtml;
    try {
      const built = buildJiraToFreshCreateInput(integration, issue.key ?? jiraKey, rawSummary, rawDescHtml, mappedCustomFields,
        freshPlatform ?? 'freshservice');
      subject = built.createSubject;
      description = built.description;
      preflightFreshCreatePayload(integration, { mappedStatus, mappedPriority, mappedResponderId }, mappedCustomFields);
    } catch (error) {
      result.errors.push(messageOf(error));
    }
    const proposed = new Map<string, unknown>([
      ['subject', subject], ['description', description], ['status', mappedStatus], ['priority', mappedPriority],
      ['responder_id', mappedResponderId], ['department_id', integration.freshDepartmentId], ['group_id', integration.freshGroupId],
      ['product_id', integration.freshProductId], ['workspace_id', integration.freshWorkspaceId],
      ['type', freshCreateTicketType(freshPlatform, integration.freshTicketType, mappedCustomFields.standard.type)]
    ]);
    // The type is the one createTicket sends (none on Freshservice), not the mapped value as is.
    for (const [key, value] of Object.entries(mappedCustomFields.standard)) if (key !== 'type') proposed.set(key, value);
    for (const [key, value] of Object.entries(mappedCustomFields.custom)) proposed.set(`custom_fields.${key}`, value);
    for (const [field, value] of proposed) {
      if (value !== undefined) result.fields.push({ field, proposed: value, changes: true });
    }
    await pushCommentHeaderRow(result, db, clients, integration, 'JIRA_TO_FRESH', { jiraKey: issue.key ?? jiraKey });
    return result;
  }

  // Linked: the proposed values are those of a full sync (no stored baseline), compared with the ticket now.
  result.action = 'UPDATE';
  result.target = { id: String(link.freshTicketId) };
  result.reasons.push(FULL_SYNC_NOTE);
  if (integration.conflictResolution === 'FRESH_WINS') {
    result.reasons.push('Conflict policy FRESH_WINS: automatic (polling) field writes from Jira are blocked for linked records; a manual sync still writes them');
  }
  const target: FreshTicket = await freshClient.getTicket(link.freshTicketId);
  const summaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'subject' || m.freshField === 'title');
  const descriptionMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'description');
  const syncSummary = !summaryMapping || (summaryMapping.direction !== 'FRESH_TO_JIRA' && summaryMapping.syncOnUpdate !== false);
  const syncDescription = !descriptionMapping || (descriptionMapping.direction !== 'FRESH_TO_JIRA' && descriptionMapping.syncOnUpdate !== false);
  const hasStandardMapping = (field: string) => Boolean(findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => {
    const classified = classifyFreshField(m.freshField);
    return classified.kind === 'standard' && classified.key === field;
  }));

  const payload = new Map<string, unknown>();
  if (syncSummary) payload.set('subject', jiraToFreshUpdateSubject(integration, summaryMapping, mappedCustomFields, rawSummary, link.freshTicketId));
  if (syncDescription) payload.set('description', descriptionMapping ? mappedCustomFields.description : rawDescHtml);
  if (!hasStandardMapping('status')) payload.set('status', mappedStatus);
  // The status rows' decision (statusPriorityMapping.ts, JFSHD-214): a Jira status without its own row is left alone.
  if (!hasStandardMapping('status') && mappedStatus === undefined) {
    result.reasons.push(`Not written: status (Jira status ${JSON.stringify(fields.status?.name || '')} has no Jira → Freshworks row in the status matrix; the Freshworks status stays as it is)`);
  }
  if (!hasStandardMapping('priority')) payload.set('priority', mappedPriority);
  if (!hasStandardMapping('responder_id')) payload.set('responder_id', mappedResponderId);
  for (const [key, value] of Object.entries(mappedCustomFields.custom ?? {})) payload.set(`custom_fields.${key}`, value);
  for (const [key, value] of Object.entries(mappedCustomFields.standard ?? {})) payload.set(key, value);
  // Labels -> tags: the merge the handler writes, so tags that never came from Jira stay (JFSHD-110).
  const tagsMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => {
    const classified = classifyFreshField(m.freshField);
    return classified.kind === 'standard' && classified.key === 'tags';
  });
  const mergesTags = payload.get('tags') !== undefined && tagsMapping !== undefined && isLabelTagMapping(tagsMapping);
  if (mergesTags) {
    payload.set('tags', mergeLabelTags({ mapping: tagsMapping, direction: 'JIRA_TO_FRESH', filter: integration.labelTagFilter,
      source: extractFieldValue(fields, tagsMapping.jiraField), base: undefined, target: target.tags }));
  }

  for (const [field, value] of payload) {
    if (value === undefined) continue;
    let current: unknown;
    let changes: boolean;
    if (field === 'tags' && mergesTags) {
      current = target.tags;
      changes = !sameLabelTagSet(current, value);
    } else if (field === 'description') {
      current = target.description ?? target.description_text ?? '';
      // The same comparison as jiraToFresh.ts (omitted, embedded, transferred images; our own "[Image: ...]" text).
      changes = await freshDescriptionToWrite(db, issue, issue.key ?? jiraKey, link, jiraClient, freshClient, integration, value, target) !== undefined;
    } else if (field === 'type') {
      // The handler's check: on Freshservice a differing type fails the update and an equal one is not written.
      current = target.type;
      changes = !same(current, value);
      try {
        if (!await freshUpdateWritesType(freshPlatform, value, async () => target)) changes = false;
      } catch (error) {
        result.errors.push(messageOf(error));
      }
    } else {
      current = field.startsWith('custom_fields.') ? target.custom_fields?.[field.slice('custom_fields.'.length)] : target[field];
      changes = !same(current, value);
    }
    result.fields.push({ field, current, proposed: value, changes });
  }
  await pushCommentHeaderRow(result, db, clients, integration, 'JIRA_TO_FRESH', { jiraKey: issue.key ?? jiraKey, freshTicketId: link.freshTicketId });
  return result;
}

async function previewFreshToJira(db: AppDatabase, clients: IntegrationClients, integration: IntegrationRule, ticketId: number): Promise<RulePreviewResult> {
  const { jiraClient, freshClient, freshConnectionId } = clients;
  const ticket: FreshTicket = await freshClient.getTicket(ticketId);
  const result: RulePreviewResult = {
    integrationId: integration.id, direction: 'FRESH_TO_JIRA',
    source: { system: 'fresh', id: String(ticket.id ?? ticketId), title: ticket.subject || '' },
    action: 'SKIP', reasons: [], fields: [], errors: [], notPreviewed: [...NOT_PREVIEWED]
  };
  const skip = (reason: string): RulePreviewResult => { result.action = 'SKIP'; result.reasons.push(reason); result.fields = []; return result; };
  if (!integration.enabled) result.reasons.push('Rule is disabled; automatic sync will not run');
  if (integration.direction === 'JIRA_TO_FRESH') return skip('Rule direction is one-way Jira to Freshworks');

  const link = db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  if (link && link.integrationId !== integration.id) {
    return skip(`Ticket #${ticketId} is already linked under another integration (${link.integrationId})`);
  }
  if (!link && !matchesFreshNewItem(integration, ticket)) {
    return skip(`Ticket #${ticketId} is outside the rule scope (ticket type, department, group, company, product or workspace does not match)`);
  }
  if (!link && db.isRecordIgnored(integration.id, 'FRESH', String(ticketId))) {
    return skip(`Freshworks ticket #${ticketId} was unlinked with re-creation suppressed for this rule`);
  }
  if (integration.triggerFilters?.freshFilters) {
    const active = resolveActiveTriggerFilters(integration.triggerFilters.freshFilters, Boolean(link));
    if (active.length > 0 && !matchesTriggerFilters(ticket, active, integration, Boolean(link))) {
      return skip(`Did not match trigger filter (${link ? 'synced' : 'new'}): ${describeFilters(integration, 'freshFilters', Boolean(link))}`);
    }
  }
  if (!link) {
    const sameSite = sameSiteSkipReason(db, integration.id, 'FRESH', freshConnectionId, String(ticketId));
    if (sameSite) return skip(sameSite);
  }

  const isCreate = !link;
  const rawSubject = ticket.subject || '';
  const rawDescription = stripCreationMarkersHtml(ticket.description ?? ticket.description_text ?? '');
  let resolved: Awaited<ReturnType<typeof resolveFreshToJiraValues>>;
  try {
    resolved = await resolveFreshToJiraValues(integration, ticket, isCreate);
  } catch (error) {
    result.errors.push(messageOf(error));
    result.action = isCreate ? 'CREATE' : 'UPDATE';
    if (link) result.target = { id: link.jiraIssueKey };
    return result;
  }
  const { mappedCustomFields, targetJiraPriority, targetJiraAssignee, targetJiraStatus } = resolved;

  if (!link) {
    result.action = 'CREATE';
    let summary: unknown = rawSubject;
    let description: unknown = rawDescription;
    let createFields: Record<string, any> = { ...mappedCustomFields.custom };
    let createMeta: JiraFieldMetaMap | undefined;
    try {
      createMeta = await readPreviewFieldMeta(jiraClient, client => client.getCreateFieldMeta(integration.jiraProjectKey, integration.jiraIssueType));
    } catch (error) {
      result.errors.push(messageOf(error));
    }
    try {
      const built = buildFreshToJiraCreateInput(integration, ticketId, rawSubject, rawDescription, resolved, createMeta, freshClient.dateTimezone);
      summary = built.createSummary;
      description = built.description;
      createFields = built.createFields;
      pushShapingNotes(result, built.skippedFields, createMeta, createFields);
    } catch (error) {
      result.errors.push(messageOf(error));
    }
    const proposed = new Map<string, unknown>([
      ['summary', summary], ['description', description], ['status', targetJiraStatus],
      ['priority', jiraPriorityLabel(targetJiraPriority)], ['assignee', targetJiraAssignee === null ? null : targetJiraAssignee?.accountId]
    ]);
    for (const [key, value] of Object.entries(createFields)) {
      if (key !== 'priority' && key !== 'assignee') proposed.set(key, value);
    }
    for (const [field, value] of proposed) {
      if (value !== undefined) result.fields.push({ field, proposed: value, changes: true });
    }
    await pushCommentHeaderRow(result, db, clients, integration, 'FRESH_TO_JIRA', { freshTicketId: ticketId });
    return result;
  }

  result.action = 'UPDATE';
  result.target = { id: link.jiraIssueKey };
  result.reasons.push(FULL_SYNC_NOTE);
  if (integration.conflictResolution === 'JIRA_WINS') {
    result.reasons.push('Conflict policy JIRA_WINS: automatic (polling) field writes from Freshworks are blocked for linked records; a manual sync still writes them');
  }
  const target: JiraIssue = await jiraClient.getIssue(link.jiraIssueKey);
  const tf = target.fields ?? {};
  const summaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => ['summary', 'title'].includes(m.jiraField.replace(/^fields\./, '')));
  const descriptionMapping = resolved.systemMapping('description');
  const summary = freshToJiraUpdateSummary(integration, summaryMapping, mappedCustomFields, rawSubject, link.jiraIssueKey);
  const mappedDescription = descriptionMapping ? mappedCustomFields.description : rawDescription;
  const description = mappedDescription === null ? '' : mappedDescription;

  if (summary !== undefined) {
    result.fields.push({ field: 'summary', current: tf.summary, proposed: summary, changes: tf.summary !== summary });
  }
  if (description !== undefined) {
    const currentHtml = stripCreationMarkersHtml(adfToHtml(tf.description));
    const expected = adfToHtml(descriptionToAdf(description));
    // The same skip as freshToJira.ts: Jira already holding each image as its copy is no change (JFSHD-105, JFSHD-104).
    result.fields.push({ field: 'description', current: currentHtml, proposed: description,
      changes: normalizeDescription(currentHtml) !== normalizeDescription(expected) &&
        !(typeof description === 'string' && jiraHoldsTransferredImages(db, link, target, ticket, description)) });
  }
  if (targetJiraStatus) {
    const current = tf.status?.name;
    result.fields.push({ field: 'status', current, proposed: targetJiraStatus,
      changes: String(current ?? '').toLowerCase() !== targetJiraStatus.toLowerCase() });
  } else if (!resolved.statusMapping) {
    // The status rows' decision (statusPriorityMapping.ts, JFSHD-214): a code without its own row leaves Jira alone.
    result.reasons.push(`Not written: status (Freshworks status ${String(ticket.status)} has no Freshworks → Jira row in the status matrix; the Jira status stays as it is)`);
  }
  if (targetJiraPriority !== undefined) {
    const proposed = jiraPriorityLabel(targetJiraPriority);
    const actual = tf.priority;
    const changes = targetJiraPriority === null ? Boolean(actual)
      : 'name' in targetJiraPriority ? String(actual?.name ?? '').toLowerCase() !== targetJiraPriority.name.toLowerCase()
        : String(actual?.id ?? '') !== targetJiraPriority.id;
    result.fields.push({ field: 'priority', current: actual?.name, proposed, changes });
  }
  if (targetJiraAssignee !== undefined) {
    const current = tf.assignee?.accountId ?? null;
    const proposed = targetJiraAssignee === null ? null : targetJiraAssignee.accountId;
    result.fields.push({ field: 'assignee', current, proposed, changes: current !== proposed });
  }
  // The same shaping by the edit screen as freshToJira.ts (JFSHD-106); the id field is shaped with the mapped ones.
  const idField = integration.jiraCustomFieldForTicketId;
  const unshaped: Record<string, any> = { ...mappedCustomFields.custom };
  // Tags -> labels: the merge the handler writes, so labels that never came from Freshworks stay (JFSHD-110).
  const labelsMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === 'labels');
  const mergesLabels = unshaped.labels !== undefined && labelsMapping !== undefined && isLabelTagMapping(labelsMapping);
  if (mergesLabels) {
    unshaped.labels = mergeLabelTags({ mapping: labelsMapping, direction: 'FRESH_TO_JIRA', filter: integration.labelTagFilter,
      source: extractFieldValue(ticket, labelsMapping.freshField), base: undefined, target: tf.labels });
  }
  if (idField && !mappedCustomFields.custom?.[idField] && !tf[idField]) unshaped[idField] = String(ticketId);
  if (Object.keys(unshaped).length > 0) {
    let editMeta: JiraFieldMetaMap | undefined;
    try {
      editMeta = await readPreviewFieldMeta(jiraClient, client => client.getEditMeta(link.jiraIssueKey));
    } catch (error) {
      // A rate limit (429) on the edit screen is reported like the create screen's, not thrown.
      result.errors.push(messageOf(error));
    }
    const shaped = shapeFreshToJiraFields(integration, unshaped, editMeta, freshClient.dateTimezone);
    for (const [key, value] of Object.entries(shaped.fields)) {
      const changes = key === idField && !Object.hasOwn(mappedCustomFields.custom ?? {}, key) ? true
        : key === 'labels' && mergesLabels ? !sameLabelTagSet(value, tf.labels) : !jiraFieldMatches(value, tf[key]);
      result.fields.push({ field: key, current: tf[key], proposed: value, changes });
    }
    pushShapingNotes(result, shaped.skipped, editMeta, shaped.fields);
  }
  await pushCommentHeaderRow(result, db, clients, integration, 'FRESH_TO_JIRA', { jiraKey: link.jiraIssueKey, freshTicketId: ticketId });
  return result;
}
