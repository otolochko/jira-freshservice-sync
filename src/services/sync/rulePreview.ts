import type { AppDatabase } from '../../db/database.js';
import type { EntityFieldSnapshot, FieldMapping, FreshTicket, IntegrationRule, JiraIssue, PreviewConflict, RulePreviewResult, SyncLink } from '../../types/index.js';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import { freshDescriptionToWrite, jiraHoldsTransferredImages } from './descriptionImageSync.js';
import type { IntegrationClients } from './handlerContext.js';
import { newestCommentHeader } from './commentSync.js';
import { matchesFreshNewItem } from './freshRouting.js';
import { jiraRoutingMismatch } from './jiraRouting.js';
import { classifyFreshField, freshTargetField } from './fieldMapping.js';
import { extractFieldValue, findPreferredFieldMapping, findUnmappedValues } from './fieldMappers.js';
import { isLabelTagMapping, mergeLabelTags, sameLabelTagSet } from './labelTagMerge.js';
import { buildJiraBaseline, firstFieldChange, freshTargetSnapshot, jiraFieldMatches, jiraStatusCategory, jiraTargetSnapshot } from './linkSnapshots.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh, hasStatusRowsFor } from './statusPriorityMapping.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { addFreshResolveFields, closesFreshTicket } from './freshResolveFields.js';
import { findExistingLinkByJiraId } from './jiraToFresh.js';
import { holdsStatusMapping, jiraBaselineUnderHold, jiraStatusHold, jiraStatusLeftUnsynced } from './statusHold.js';
import { explainFreshAgentToJiraUser, jiraUserMapping } from './userMapping.js';
import { freshCreateTicketType } from '../freshservice/freshClient.js';
import { normalizeFreshPayload } from '../freshservice/freshPayload.js';
import { buildFreshToJiraCreateInput, buildJiraToFreshCreateInput, freshToJiraUpdateSummary, freshUpdateWritesType, jiraToFreshUpdateSubject, preflightFreshCreatePayload, resolveFreshToJiraValues, resolveJiraToFreshValues, shapeFreshToJiraFields } from './ruleMapping.js';
import type { JiraFieldMetaMap } from './jiraFieldShaping.js';
import { ALWAYS_EDITABLE_FIELDS, type JiraClient } from '../jira/jiraClient.js';
import { ruleForRecord, unmetConditions } from './mappingCondition.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters } from './triggerFilters.js';
import { sameSiteSkipReason } from './handlerSteps.js';

const NOT_PREVIEWED = ['comments', 'attachments', 'inline images', 'subtasks'];
const FULL_SYNC_NOTE = 'Shows a full sync. A normal poll writes only the fields whose source changed since the last sync.';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const valueText = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value) ?? '';

/** The records a preview read, which the request estimate of a bulk preview needs (JFSHD-157). */
export interface PreviewRecords {
  /** The Jira issue: the source, or the target of a linked Freshworks ticket. */
  issue?: JiraIssue;
  /** The Freshworks ticket: the source, or the target of a linked Jira issue. */
  ticket?: FreshTicket;
  link?: SyncLink;
  /** The rule's JQL filter was evaluated on Jira. */
  jqlEvaluated?: boolean;
  /** The Jira fields the rule's Freshworks -> Jira mappings give a value, before screen shaping. */
  jiraFields?: string[];
  /** The custom Freshworks fields the rule's Jira -> Freshworks mappings give a value. */
  freshFields?: string[];
  /** The rule as its field mapping conditions apply to the previewed record; absent when the record is skipped. */
  rule?: IntegrationRule;
}

export interface PreviewOptions {
  /** Add the header the comment copies would get, which costs a comment listing per record; default true. */
  commentHeader?: boolean;
  /** Filled with what the preview read. */
  records?: PreviewRecords;
  /** Throw a rate limit that would otherwise be listed in `errors`, so that a batch can stop (Project Pitfalls §20). */
  throwRateLimits?: boolean;
}

/** The record on the other side of a pair is gone; the error names it, not the previewed record. */
export class PreviewTargetMissingError extends Error {}

async function readTarget<T>(name: string, read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status !== 404) throw error;
    throw new PreviewTargetMissingError(`Linked ${name} not found`);
  }
}

const isScalar = (value: unknown): boolean => ['string', 'number', 'boolean'].includes(typeof value);

/**
 * Whether the ticket already holds a value as the client would send it: `Support (ID: 123)` as the number, an empty text
 * as no value. Freshworks can return a number for a text and the other way round, and Freshservice stores a date as that
 * day's midnight UTC (Project Pitfalls §9).
 */
function freshFieldMatches(field: string, value: unknown, current: unknown): boolean {
  let sent = value;
  try {
    sent = normalizeFreshPayload({ [field]: value })[field];
  } catch { /* finishFreshUpdate lists the error */ }
  if (typeof sent === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(sent) && jiraFieldMatches(`${sent}T00:00:00Z`, current)) return true;
  return jiraFieldMatches(sent, current) || (isScalar(sent) && isScalar(current) && String(sent) === String(current));
}

function addError(result: RulePreviewResult, error: unknown, options: PreviewOptions): void {
  if (options.throwRateLimits && classifySyncError(error).category === 'RATE_LIMIT') throw error;
  result.errors.push(messageOf(error));
}

/**
 * Notes a status or priority value the rule's own rows do not cover: the rule has rows for the direction and none
 * matched, or neither a row nor the built-in table knows the value. Without rows the built-in table is what is meant.
 * `meansDefault`: the value is what the table's last branch stands for (Medium, a new issue), not one it does not know.
 */
function noteUncoveredRow(result: RulePreviewResult, field: 'status' | 'priority', source: unknown,
  explained: { value: unknown; via: string }, hasRows: boolean, meansDefault: boolean): void {
  if (source === undefined || source === null || source === '') return;
  const byRule = /^(status mapping|priority mapping|creation default)/.test(explained.via);
  const lastBranch = result.direction === 'JIRA_TO_FRESH' ? 'fallback' : 'default switch';
  if (!(hasRows && !byRule) && !(explained.via === lastBranch && !meansDefault)) return;
  result.missingMappings.push({ field, value: String(source),
    effect: explained.value === undefined ? 'left unchanged' : `written as ${String(explained.value)} by the built-in rules` });
}

function noteUnmatchedUser(result: RulePreviewResult, field: 'responder_id' | 'assignee', value: string, isCreate: boolean, fallback: string | number | undefined): void {
  result.missingMappings.push({ field, value,
    effect: `no matching user: ${fallback === undefined ? `left ${isCreate ? 'unset' : 'unchanged'}` : `written as the fallback user ${fallback}`}` });
}

const SENT_AS_IS = 'sent as it is';

/** A Jira value as a missing mapping names it: a user by name, a list item by item. */
function jiraSourceText(value: unknown): string {
  if (Array.isArray(value)) return value.map(jiraSourceText).join(', ');
  const user = value as { accountId?: string; displayName?: string } | null | undefined;
  return user?.accountId ? user.displayName ?? user.accountId : valueText(value);
}

/**
 * The conflict of a linked pair: a synced field of its target differs from the last synced value, while the preview still
 * changes something. Null without a stored baseline of the target. `keeps` follows the rule's conflict policy. A custom
 * field without a baseline (its mapping is new) counts only where the handlers count it, as an empty one: when LAST_WINS
 * keeps a newer target.
 */
function previewConflict(integration: IntegrationRule, result: RulePreviewResult, baseline: EntityFieldSnapshot | undefined,
  target: EntityFieldSnapshot, sourceUpdatedAt: string | undefined, targetUpdatedAt: string | undefined): PreviewConflict | null {
  if (!baseline) return null;
  const policy = integration.conflictResolution;
  let keepsTarget = policy === (result.direction === 'JIRA_TO_FRESH' ? 'FRESH_WINS' : 'JIRA_WINS');
  if (policy === 'LAST_WINS') {
    const sourceTime = Date.parse(sourceUpdatedAt || '');
    const targetTime = Date.parse(targetUpdatedAt || '');
    // Times that cannot be compared keep the target, as the handlers do.
    keepsTarget = !Number.isFinite(sourceTime) || !Number.isFinite(targetTime) || targetTime > sourceTime;
  }
  // A run that keeps the target writes nothing at all, not even the link field of the source record.
  if (!result.fields.some(field => field.changes && (keepsTarget || !field.onSource))) return null;
  const known = Object.fromEntries(Object.entries(target.customFields ?? {}).filter(([key]) => Object.hasOwn(baseline.customFields ?? {}, key)));
  const change = firstFieldChange(baseline, policy === 'LAST_WINS' && keepsTarget ? target : { ...target, customFields: known });
  return change ? { field: change.field, policy, keeps: keepsTarget ? 'TARGET' : 'SOURCE' } : null;
}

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

/** The field mapping that owns a standard Freshworks field of a linked ticket, if any. */
export function freshStandardMapping(integration: IntegrationRule, field: string): FieldMapping | undefined {
  return findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => {
    const classified = classifyFreshField(m.freshField);
    return classified.kind === 'standard' && classified.key === field;
  });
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

/** The screen has the last word on a value without a value mapping entry. */
function dropSentAsIs(result: RulePreviewResult, field: string): void {
  result.missingMappings = result.missingMappings.filter(miss => !(miss.field === field && miss.effect === SENT_AS_IS));
}

/** The fields a sync would leave out, and those it would send unshaped because no screen metadata could be read. */
function pushShapingNotes(result: RulePreviewResult, skipped: Array<{ field: string; reason: string }>, meta: JiraFieldMetaMap | undefined, sent: Record<string, any>,
  source: Record<string, unknown>): void {
  for (const entry of skipped) {
    result.reasons.push(`Not written: ${entry.field} (${entry.reason})`);
    dropSentAsIs(result, entry.field);
    result.missingMappings.push({ field: entry.field, value: valueText(source[entry.field]), effect: `not written: ${entry.reason}` });
  }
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
  input: { jiraKey?: string; freshTicketId?: string | number },
  options: PreviewOptions = {}
): Promise<RulePreviewResult> {
  if (input.jiraKey) return previewJiraToFresh(db, clients, integration, input.jiraKey, options);
  if (input.freshTicketId !== undefined) return previewFreshToJira(db, clients, integration, Number(input.freshTicketId), options);
  throw new Error('Provide a Jira key or a Freshworks ticket id');
}

/**
 * The end of the handler's update: the resolve fields it adds when the ticket ends up Resolved or Closed
 * (freshResolveFields.ts), and the client's check of the numeric fields, which fails the run. An update that writes
 * nothing gets neither; `heldBack` names the fields the handler leaves out while they are unchanged.
 */
function finishFreshUpdate(result: RulePreviewResult, integration: IntegrationRule, target: FreshTicket, issueKey: string, heldBack: (field: string) => boolean): void {
  const update: Record<string, any> = { customFields: {} };
  const written = result.fields.filter(row => row.changes || !heldBack(row.field));
  for (const { field, proposed } of written) {
    if (field.startsWith('custom_fields.')) update.customFields[field.slice('custom_fields.'.length)] = proposed;
    else update[field] = proposed;
  }
  if (!written.length) return;
  try {
    normalizeFreshPayload(update);
    if (!closesFreshTicket(update.status === undefined ? target : update)) return;
    for (const name of addFreshResolveFields(update, integration.freshResolveFields, target, issueKey)) {
      const { kind, key } = classifyFreshField(name);
      const custom = kind === 'custom';
      result.fields.push({ field: custom ? `custom_fields.${key}` : key, current: custom ? target.custom_fields?.[key] : target[key],
        proposed: custom ? update.customFields[key] : update[key === 'responder_id' ? 'responderId' : key], changes: true });
    }
    // The client writes `responderId` as `responder_id` before its check.
    normalizeFreshPayload({ ...update, responder_id: update.responderId ?? update.responder_id });
  } catch (error) {
    result.errors.push(messageOf(error));
  }
}

/**
 * Takes the fields out of an update that the handler keeps although the sync is a full one: the Jira status, and the
 * mappings held with it, while an earlier run holds the pair's status and the Jira value has not changed since.
 */
function dropHeldStatus(result: RulePreviewResult, integration: IntegrationRule, link: SyncLink, issue: JiraIssue, payload: Map<string, unknown>): void {
  const hold = jiraStatusHold(link, integration);
  if (!hold.pendingHeld && !hold.freshStatusKept) return;
  const { snapshot } = buildJiraBaseline(issue, integration);
  const baseline = jiraBaselineUnderHold(hold, link.metadata?.jiraSnapshot, snapshot);
  for (const [field, value] of payload) {
    if (value === undefined) continue;
    const custom = field.startsWith('custom_fields.');
    const mapping = custom
      ? findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => freshTargetField(m.freshField) === `custom.${field.slice('custom_fields.'.length)}`)
      : freshStandardMapping(integration, field);
    const held = mapping ? holdsStatusMapping(hold, mapping) : field === 'status';
    const changed = baseline && (mapping ? !jiraFieldMatches(baseline.customFields?.[mapping.jiraField], snapshot.customFields?.[mapping.jiraField]) : baseline.status !== snapshot.status);
    if (!held || changed) continue;
    payload.delete(field);
    result.missingMappings = result.missingMappings.filter(miss => miss.field !== field);
    result.reasons.push(`Not written: ${field} (held: ${hold.freshStatusKept ? `an earlier sync left Freshworks status ${String(link.metadata?.unsyncedStatus?.status)} as it is`
      : 'an earlier status change in Jira is not finished'}; only a change of the Jira value is sent)`);
  }
}

async function previewJiraToFresh(db: AppDatabase, clients: IntegrationClients, integration: IntegrationRule, jiraKey: string,
  options: PreviewOptions): Promise<RulePreviewResult> {
  const { jiraClient, freshClient, jiraConnectionId, freshConnectionId } = clients;
  const records = options.records ?? {};
  const issue: JiraIssue = records.issue = await jiraClient.getIssue(jiraKey);
  const result: RulePreviewResult = {
    integrationId: integration.id, direction: 'JIRA_TO_FRESH',
    source: { system: 'jira', id: issue.key ?? jiraKey, title: issue.fields?.summary || '' },
    action: 'SKIP', reasons: [], fields: [], errors: [], notPreviewed: [...NOT_PREVIEWED], missingMappings: [], conflict: null
  };
  const skip = (reason: string): RulePreviewResult => { result.action = 'SKIP'; result.reasons.push(reason); result.fields = []; return result; };
  if (!integration.enabled) result.reasons.push('Rule is disabled; automatic sync will not run');
  if (!issue.fields) return skip(`Jira issue ${jiraKey} has no fields`);
  if (integration.direction === 'FRESH_TO_JIRA') return skip('Rule direction is one-way Freshworks to Jira');
  if (issue.fields.issuetype?.subtask === true && issue.fields.parent?.key) {
    return skip('Sub-tasks are mirrored as Freshworks child tasks by subtask sync, which is not previewed');
  }

  // As the handler finds it: a moved issue has a new key and keeps its id.
  const link = db.getSyncLinkByJiraKey(jiraConnectionId, issue.key ?? jiraKey)
    ?? (issue.id ? findExistingLinkByJiraId(db, jiraConnectionId, String(issue.id)) : null);
  records.link = link ?? undefined;
  if (link && link.integrationId !== integration.id) {
    return skip(`Issue ${jiraKey} is already linked under another integration (${link.integrationId})`);
  }
  if (!link) {
    const mismatch = jiraRoutingMismatch(integration, issue);
    if (mismatch) return skip(mismatch);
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
  if (integration.filterJiraJql) {
    records.jqlEvaluated = true;
    if (!await jiraClient.matchesIssueJql(issue.key ?? jiraKey, integration.filterJiraJql)) {
      return skip(`Did not match integration JQL filter: ${integration.filterJiraJql}`);
    }
  }

  integration = records.rule = ruleForRecord(integration, 'JIRA_TO_FRESH', issue);
  const fields = issue.fields;
  const rawSummary = fields.summary || '';
  const rawDescHtml = stripCreationMarkersHtml(adfToHtml(fields.description));
  const isCreate = !link;
  result.reasons.push(...unmetConditions(integration, 'JIRA_TO_FRESH', isCreate).map(row => `Field row not used: ${row}`));
  let mapped: Awaited<ReturnType<typeof resolveJiraToFreshValues>>;
  try {
    mapped = await resolveJiraToFreshValues(integration, issue, freshClient, isCreate);
  } catch (error) {
    addError(result, error, options);
    result.action = isCreate ? 'CREATE' : 'UPDATE';
    if (link) result.target = { id: String(link.freshTicketId) };
    return result;
  }
  const { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields } = mapped;
  for (const entry of mappedCustomFields.skipped) {
    result.reasons.push(`Not written: ${entry.field} (${entry.reason})`);
    result.missingMappings.push({ field: entry.field, value: jiraSourceText(extractFieldValue(fields, entry.jiraField)), effect: `not written: ${entry.reason}` });
  }
  const hasStandardMapping = (field: string) => Boolean(freshStandardMapping(integration, field));
  if (!hasStandardMapping('status')) {
    noteUncoveredRow(result, 'status', fields.status?.name, explainJiraStatusToFresh(fields.status?.name || '', integration, isCreate),
      hasStatusRowsFor(integration, 'JIRA_TO_FRESH'), (jiraStatusCategory(fields.status) ?? 'new') === 'new');
  }
  if (!hasStandardMapping('priority')) {
    noteUncoveredRow(result, 'priority', fields.priority?.name, explainJiraPriorityToFresh(fields.priority?.name || '', integration),
      (integration.priorityMappings ?? []).some(row => row.direction !== 'FRESH_TO_JIRA'), /^(medium|normal)$/i.test(fields.priority?.name ?? ''));
  }
  // The fallback agent looks like a match, except that no user mapping names the assignee.
  if (!hasStandardMapping('responder_id') && fields.assignee && !jiraUserMapping(fields.assignee, integration)
    && (mappedResponderId === undefined || mappedResponderId === integration.userSync?.fallbackFreshUserId)) {
    noteUnmatchedUser(result, 'responder_id', fields.assignee.displayName || fields.assignee.emailAddress || fields.assignee.accountId || '', isCreate, mappedResponderId);
  }
  const freshPlatform = db.getFreshConnectionConfig(freshConnectionId)?.platform;
  for (const miss of findUnmappedValues(integration, fields, 'JIRA_TO_FRESH', isCreate, issue.key, mapped.freshAgents)) {
    // A field mapping never sends the ticket type to Freshservice.
    if (miss.field === 'type' && freshPlatform === 'freshservice') continue;
    result.missingMappings.push({ field: miss.field, value: valueText(miss.value), effect: SENT_AS_IS });
  }
  records.freshFields = Object.keys(mappedCustomFields.custom ?? {}).filter(key => mappedCustomFields.custom[key] !== undefined);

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
    // A stored rule holds null for a department or group it does not set; createTicket sends neither.
    const proposed = new Map<string, unknown>([
      ['subject', subject], ['description', description], ['status', mappedStatus], ['priority', mappedPriority],
      ['responder_id', mappedResponderId], ['department_id', integration.freshDepartmentId ?? undefined], ['group_id', integration.freshGroupId ?? undefined],
      ['product_id', integration.freshProductId], ['workspace_id', integration.freshWorkspaceId],
      ['type', freshCreateTicketType(freshPlatform, integration.freshTicketType, mappedCustomFields.standard.type)]
    ]);
    // The type is the one createTicket sends (none on Freshservice), not the mapped value as is.
    for (const [key, value] of Object.entries(mappedCustomFields.standard)) if (key !== 'type') proposed.set(key, value);
    for (const [key, value] of Object.entries(mappedCustomFields.custom)) proposed.set(`custom_fields.${key}`, value);
    for (const [field, value] of proposed) {
      if (value !== undefined) result.fields.push({ field, proposed: value, changes: true });
    }
    if (options.commentHeader !== false) await pushCommentHeaderRow(result, db, clients, integration, 'JIRA_TO_FRESH', { jiraKey: issue.key ?? jiraKey });
    return result;
  }

  // Linked: the proposed values are those of a full sync (no stored baseline), compared with the ticket now.
  result.action = 'UPDATE';
  result.target = { id: String(link.freshTicketId) };
  result.reasons.push(FULL_SYNC_NOTE);
  if (integration.conflictResolution === 'FRESH_WINS') {
    result.reasons.push('Conflict policy FRESH_WINS: automatic (polling) field writes from Jira are blocked for linked records; a manual sync still writes them');
  }
  const target: FreshTicket = records.ticket = await readTarget(`Freshworks ticket ${link.freshTicketId}`, freshClient.getTicket(link.freshTicketId));
  const summaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'subject' || m.freshField === 'title');
  const descriptionMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'description');
  const syncSummary = !summaryMapping || (summaryMapping.direction !== 'FRESH_TO_JIRA' && summaryMapping.syncOnUpdate !== false);
  const syncDescription = !descriptionMapping || (descriptionMapping.direction !== 'FRESH_TO_JIRA' && descriptionMapping.syncOnUpdate !== false);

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
  dropHeldStatus(result, integration, link, issue, payload);
  // Labels -> tags: the merge the handler writes, so tags that never came from Jira stay (JFSHD-110).
  const tagsMapping = freshStandardMapping(integration, 'tags');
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
      changes = !freshFieldMatches(field, value, current);
      try {
        if (!await freshUpdateWritesType(freshPlatform, value, async () => target)) changes = false;
      } catch (error) {
        result.errors.push(messageOf(error));
      }
    } else {
      current = field.startsWith('custom_fields.') ? target.custom_fields?.[field.slice('custom_fields.'.length)] : target[field];
      changes = !freshFieldMatches(field, value, current);
    }
    result.fields.push({ field, current, proposed: value, changes });
  }
  // What jiraToFresh.ts adds to the mapped fields: the issue key, and the resolve fields of a ticket that ends up closed.
  const keyField = integration.freshCustomFieldForIssueKey;
  if (keyField && !records.freshFields.includes(keyField) && target.custom_fields?.[keyField] !== (issue.key ?? jiraKey)) {
    result.fields.push({ field: `custom_fields.${keyField}`, current: target.custom_fields?.[keyField], proposed: issue.key ?? jiraKey, changes: true });
  }
  finishFreshUpdate(result, integration, target, issue.key ?? jiraKey, field => field === 'description' || (field === 'tags' && mergesTags) ||
    (field === 'type' && freshPlatform === 'freshservice'));
  const idField = integration.jiraCustomFieldForTicketId;
  if (idField && !fields[idField]) {
    result.fields.push({ field: `Jira ${idField}`, proposed: String(link.freshTicketId), changes: true, onSource: true });
  }
  result.conflict = previewConflict(integration, result, link.metadata?.freshSnapshot, freshTargetSnapshot(target, integration),
    fields.updated, target.updated_at);
  if (options.commentHeader !== false) {
    await pushCommentHeaderRow(result, db, clients, integration, 'JIRA_TO_FRESH', { jiraKey: issue.key ?? jiraKey, freshTicketId: link.freshTicketId });
  }
  return result;
}

async function previewFreshToJira(db: AppDatabase, clients: IntegrationClients, integration: IntegrationRule, ticketId: number,
  options: PreviewOptions): Promise<RulePreviewResult> {
  const { jiraClient, freshClient, freshConnectionId } = clients;
  const records = options.records ?? {};
  const ticket: FreshTicket = records.ticket = await freshClient.getTicket(ticketId);
  const result: RulePreviewResult = {
    integrationId: integration.id, direction: 'FRESH_TO_JIRA',
    source: { system: 'fresh', id: String(ticket.id ?? ticketId), title: ticket.subject || '' },
    action: 'SKIP', reasons: [], fields: [], errors: [], notPreviewed: [...NOT_PREVIEWED], missingMappings: [], conflict: null
  };
  const skip = (reason: string): RulePreviewResult => { result.action = 'SKIP'; result.reasons.push(reason); result.fields = []; return result; };
  if (!integration.enabled) result.reasons.push('Rule is disabled; automatic sync will not run');
  if (integration.direction === 'JIRA_TO_FRESH') return skip('Rule direction is one-way Jira to Freshworks');

  const link = db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  records.link = link ?? undefined;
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
  integration = records.rule = ruleForRecord(integration, 'FRESH_TO_JIRA', ticket);
  result.reasons.push(...unmetConditions(integration, 'FRESH_TO_JIRA', isCreate).map(row => `Field row not used: ${row}`));
  const rawSubject = ticket.subject || '';
  const rawDescription = stripCreationMarkersHtml(ticket.description ?? ticket.description_text ?? '');
  let resolved: Awaited<ReturnType<typeof resolveFreshToJiraValues>>;
  try {
    resolved = await resolveFreshToJiraValues(integration, ticket, isCreate);
  } catch (error) {
    addError(result, error, options);
    result.action = isCreate ? 'CREATE' : 'UPDATE';
    if (link) result.target = { id: link.jiraIssueKey };
    return result;
  }
  const { mappedCustomFields, targetJiraPriority, targetJiraAssignee, targetJiraStatus } = resolved;
  records.jiraFields = Object.keys(mappedCustomFields.custom);
  if (!resolved.statusMapping) {
    noteUncoveredRow(result, 'status', ticket.status, explainFreshStatusToJira(ticket.status, integration, isCreate),
      hasStatusRowsFor(integration, 'FRESH_TO_JIRA'), false);
  }
  if (!resolved.priorityMapping) {
    noteUncoveredRow(result, 'priority', ticket.priority, explainFreshPriorityToJira(ticket.priority, integration),
      (integration.priorityMappings ?? []).some(row => row.direction !== 'JIRA_TO_FRESH'), Number(ticket.priority) === 2);
  }
  if (!resolved.assigneeMapping && ticket.responder_id && !explainFreshAgentToJiraUser(ticket.responder_id, integration).via.startsWith('user mapping')) {
    noteUnmatchedUser(result, 'assignee', String(ticket.responder_id), isCreate, targetJiraAssignee?.accountId);
  }
  for (const miss of findUnmappedValues(integration, ticket, 'FRESH_TO_JIRA', isCreate)) {
    result.missingMappings.push({ field: miss.field, value: valueText(miss.value), effect: SENT_AS_IS });
  }
  // A mapped assignee: an agent id or e-mail that no user mapping names goes to Jira as if it were an account id.
  const sentAssignee = resolved.assigneeMapping ? targetJiraAssignee?.accountId : undefined;
  if (sentAssignee && /^\d+$|@/.test(sentAssignee) && !result.missingMappings.some(miss => miss.field === 'assignee')) {
    result.missingMappings.push({ field: 'assignee', value: sentAssignee, effect: `no matching user: ${SENT_AS_IS}` });
  }

  if (!link) {
    result.action = 'CREATE';
    let summary: unknown = rawSubject;
    let description: unknown = rawDescription;
    let createFields: Record<string, any> = { ...mappedCustomFields.custom };
    let createMeta: JiraFieldMetaMap | undefined;
    try {
      createMeta = await readPreviewFieldMeta(jiraClient, client => client.getCreateFieldMeta(integration.jiraProjectKey, integration.jiraIssueType));
    } catch (error) {
      addError(result, error, options);
    }
    try {
      const built = buildFreshToJiraCreateInput(integration, ticketId, rawSubject, rawDescription, resolved, createMeta, freshClient.dateTimezone);
      summary = built.createSummary;
      description = built.description;
      createFields = built.createFields;
      pushShapingNotes(result, built.skippedFields, createMeta, createFields,
        { ...(integration.jiraCustomFieldForTicketId ? { [integration.jiraCustomFieldForTicketId]: String(ticketId) } : {}), ...mappedCustomFields.custom });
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
    if (options.commentHeader !== false) await pushCommentHeaderRow(result, db, clients, integration, 'FRESH_TO_JIRA', { freshTicketId: ticketId });
    return result;
  }

  result.action = 'UPDATE';
  result.target = { id: link.jiraIssueKey };
  result.reasons.push(FULL_SYNC_NOTE);
  if (integration.conflictResolution === 'JIRA_WINS') {
    result.reasons.push('Conflict policy JIRA_WINS: automatic (polling) field writes from Freshworks are blocked for linked records; a manual sync still writes them');
  }
  const target: JiraIssue = records.issue = await readTarget(`Jira issue ${link.jiraIssueKey}`, jiraClient.getIssue(link.jiraIssueKey));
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
  const freshBaseline = link.metadata?.freshSnapshot;
  // The unfinished initial status of a creation is written before the handler asks about the hold.
  const held = !resolved.statusMapping && !link.metadata?.pendingPostCreate && jiraStatusLeftUnsynced(link, integration)
    && (!freshBaseline || freshBaseline.status === ticket.status);
  if (targetJiraStatus && held) {
    result.reasons.push(`Not written: status (held: an earlier sync left Jira status ${JSON.stringify(link.metadata?.unsyncedStatus?.status)} as it is; only a change of the ticket's status moves the issue)`);
  } else if (targetJiraStatus) {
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
      // A rate limit (429) on the edit screen is reported like the create screen's, not thrown (a bulk preview asks to throw).
      addError(result, error, options);
    }
    const shaped = shapeFreshToJiraFields(integration, unshaped, editMeta, freshClient.dateTimezone);
    for (const [key, value] of Object.entries(shaped.fields)) {
      if (editMeta && !editMeta[key] && !ALWAYS_EDITABLE_FIELDS.includes(key)) {
        // validateFieldsAgainstEditMeta drops it from the write; a value Jira already holds is not a missing one.
        const reason = 'not on the Jira edit screen';
        if (jiraFieldMatches(value, tf[key])) {
          dropSentAsIs(result, key);
          result.reasons.push(`Not written: ${key} (${reason})`);
        } else shaped.skipped.push({ field: key, reason });
        continue;
      }
      const changes = key === idField && !Object.hasOwn(mappedCustomFields.custom ?? {}, key) ? true
        : key === 'labels' && mergesLabels ? !sameLabelTagSet(value, tf.labels) : !jiraFieldMatches(value, tf[key]);
      result.fields.push({ field: key, current: tf[key], proposed: value, changes });
    }
    pushShapingNotes(result, shaped.skipped, editMeta, shaped.fields, unshaped);
  }
  const keyField = integration.freshCustomFieldForIssueKey;
  if (keyField && !ticket.custom_fields?.[keyField]) {
    result.fields.push({ field: `Freshworks custom_fields.${keyField}`, proposed: link.jiraIssueKey, changes: true, onSource: true });
  }
  result.conflict = previewConflict(integration, result, link.metadata?.jiraSnapshot, jiraTargetSnapshot(target, integration, link.metadata?.jiraSnapshot),
    ticket.updated_at, tf.updated);
  if (options.commentHeader !== false) {
    await pushCommentHeaderRow(result, db, clients, integration, 'FRESH_TO_JIRA', { jiraKey: link.jiraIssueKey, freshTicketId: ticketId });
  }
  return result;
}
