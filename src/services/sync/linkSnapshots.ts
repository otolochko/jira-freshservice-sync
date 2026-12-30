/** Checksums, mapping signatures and field-snapshot bookkeeping for sync links. */
import crypto from 'node:crypto';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { EntityFieldSnapshot, FieldMapping, FreshTicket, IntegrationRule, JiraIssue, LinkState, PendingWork, StatusMappingRecord, SyncLink, SyncLinkMetadata } from '../../types/index.js';
import { classifyFreshField, freshTargetField, isActiveMapping, isJiraStatusField, jiraTargetField, mappingCondition, type MappingDirection } from './fieldMapping.js';
import { extractFieldValue, extractFreshCustomFields, extractJiraCustomFields } from './fieldMappers.js';
import { sentFreshCodes } from './freshWriteAnswer.js';
import { isLabelTagMapping } from './labelTagMerge.js';
import { ruleForRecord } from './mappingCondition.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh } from './statusPriorityMapping.js';
import { explainFreshAgentToJiraUser, explainJiraAccountToFreshAgent } from './userMapping.js';
import { currentTrace } from '../trace/traceContext.js';
import { describeTextDifference, isSecretFieldName, traceFieldName, traceFieldValue } from '../trace/traceValues.js';

export function calculateChecksum(data: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(data || {})).digest('hex');
}

/** Key of a Jira status's category (`new`, `indeterminate`, `done`), or undefined when the payload carries none. */
export function jiraStatusCategory(status: unknown): string | undefined {
  const key = (status as { statusCategory?: { key?: unknown } } | null | undefined)?.statusCategory?.key;
  return typeof key === 'string' ? key : undefined;
}

/**
 * Unfinished steps kept in link metadata. The single list of flags that keep a link out of the closed group
 * and that the status panel shows. An empty `pendingJiraFields` is not work: ordinary Freshworks updates store it.
 */
export function pendingWork(metadata: SyncLinkMetadata | undefined): PendingWork[] {
  const work: PendingWork[] = [];
  if (!metadata) return work;
  if (metadata.pendingCreationRecovery) work.push({ kind: 'CREATION_RECOVERY', direction: metadata.pendingCreationRecovery });
  if (metadata.creationRecoveryNeedsReview) work.push({ kind: 'NEEDS_REVIEW' });
  if (metadata.pendingPostCreate) work.push({ kind: 'POST_CREATE' });
  if (metadata.pendingJiraTransition) work.push({ kind: 'JIRA_TRANSITION' });
  if (metadata.pendingJiraDescription) work.push({ kind: 'JIRA_DESCRIPTION' });
  if (metadata.pendingMarkerCleanup) work.push({ kind: 'MARKER_CLEANUP', target: metadata.pendingMarkerCleanup.target });
  if (metadata.pendingJiraFields?.length) work.push({ kind: 'JIRA_FIELDS', fields: [...metadata.pendingJiraFields] });
  return work;
}

/**
 * Whether the linked-record sweep treats the pair as closed: the Freshworks ticket was last seen Resolved (4),
 * Closed (5) or in one of the rule's `closedStatuses` (`freshClosedStatuses`), and the Jira issue in a Done status.
 * Decided from the link alone, without a remote call, and never from status labels.
 * Anything unknown counts as active, and so does a pair with unfinished work, which relies on the sweep to
 * be retried. `hasPendingEffect`: a comment, attachment or task delivery of the link is still reserved.
 */
export function isClosedLink(link: SyncLink, hasPendingEffect = false, closedStatuses: number[] = []): boolean {
  const metadata = link.metadata;
  if (!metadata || hasPendingEffect) return false;
  if (pendingWork(metadata).length) return false;
  const freshStatus = Number(metadata.freshSnapshot?.status);
  return (freshStatus === 4 || freshStatus === 5 || closedStatuses.includes(freshStatus)) && metadata.jiraSnapshot?.statusCategory === 'done';
}

/**
 * Single status of a link for the dashboard: review beats a missing remote, which beats pending work, which beats closed.
 * `closedStatuses`: the rule's custom closed Freshworks statuses, see {@link isClosedLink}.
 */
export function linkState(link: SyncLink, hasPendingEffect = false, closedStatuses?: number[]): LinkState {
  const metadata = link.metadata;
  if (metadata?.creationRecoveryNeedsReview) return 'NEEDS_REVIEW';
  if (metadata?.missingRemote) return 'MISSING_REMOTE';
  if (hasPendingEffect || pendingWork(metadata).length) return 'RECOVERY_PENDING';
  return isClosedLink(link, false, closedStatuses) ? 'CLOSED' : 'ACTIVE';
}

/**
 * The synced fields of a linked ticket as the LAST_WINS check of a Jira -> Freshworks run compares them with the link's
 * Freshworks baseline. Shared by the handler and the rule preview (Project Pitfalls §10).
 */
export function freshTargetSnapshot(target: FreshTicket, integration: IntegrationRule): EntityFieldSnapshot {
  return {
    summary: target.subject || '', description: target.description ?? target.description_text ?? '',
    status: target.status, priority: target.priority, assignee: target.responder_id,
    // Only fields this direction maps: a Freshworks -> Jira only mapping may keep an older baseline (JFSHD-144), and a
    // mapping whose condition the issue does not meet writes nothing an edit could conflict with (JFSHD-95).
    customFields: extractFreshCustomFields(target, integration.fieldMappings.filter(m => m.direction !== 'FRESH_TO_JIRA' && m.conditionUnmet !== 'JIRA_TO_FRESH'))
  };
}

/**
 * The synced fields of a linked issue as the LAST_WINS check of a Freshworks -> Jira run compares them with `previous`,
 * the link's Jira baseline, which may hold the priority by its id. Shared by the handler and the rule preview.
 */
export function jiraTargetSnapshot(target: JiraIssue, integration: IntegrationRule, previous: EntityFieldSnapshot | undefined): EntityFieldSnapshot {
  const targetPriority = target.fields?.priority?.name || '';
  const prevPriority = previous?.priority;
  const normalizedTargetPriority = prevPriority !== undefined && String(target.fields?.priority?.id ?? '') === String(prevPriority)
    ? String(prevPriority)
    : targetPriority;
  return {
    summary: target.fields?.summary || '', description: adfToHtml(target.fields?.description),
    status: target.fields?.status?.name || '', priority: normalizedTargetPriority,
    assignee: target.fields?.assignee?.accountId,
    // Only fields this direction maps: a Jira -> Freshworks only mapping may keep an older baseline (JFSHD-144), and a
    // mapping whose condition the ticket does not meet writes nothing an edit could conflict with (JFSHD-95).
    customFields: extractJiraCustomFields(target.fields, integration.fieldMappings.filter(m => m.direction !== 'JIRA_TO_FRESH' && m.conditionUnmet !== 'FRESH_TO_JIRA'), target.key)
  };
}

/**
 * The field snapshot and the checksum the Jira -> Freshworks handler keeps for an issue as the link's Jira baseline.
 * The checksum covers the marker-free, normalized description; the assignee falls back to the e-mail address.
 */
export function buildJiraBaseline(issue: JiraIssue, integration: IntegrationRule): { snapshot: EntityFieldSnapshot; checksum: string } {
  const rawSummary = issue.fields?.summary || '';
  const rawDescHtml = stripCreationMarkersHtml(adfToHtml(issue.fields?.description));
  const rawStatus = issue.fields?.status?.name || '';
  const rawPriority = issue.fields?.priority?.name || '';
  const jiraCustomFields = extractJiraCustomFields(issue.fields, integration.fieldMappings, issue.key);
  const snapshot = withValueMappings('JIRA', {
    summary: rawSummary,
    description: rawDescHtml,
    status: rawStatus,
    statusCategory: jiraStatusCategory(issue.fields?.status),
    priority: rawPriority,
    assignee: issue.fields?.assignee?.accountId,
    customFields: jiraCustomFields,
    updatedAt: issue.fields?.updated
  }, integration);
  const checksum = calculateChecksum({
    summary: rawSummary,
    desc: normalizeDescription(rawDescHtml),
    status: rawStatus,
    priority: rawPriority,
    assignee: issue.fields?.assignee?.accountId || issue.fields?.assignee?.emailAddress,
    customFields: jiraCustomFields
  });
  return { snapshot, checksum };
}

/**
 * A Jira baseline without a status (the readback of its creation failed, or an earlier version saved the link) completed
 * with what the issue has now: its status, with the mapped fields that read it, and a priority or assignee the creation did
 * not write. A missing baseline is no Jira change (JFSHD-217, Project Pitfalls §30).
 */
export function completeJiraBaseline(stored: EntityFieldSnapshot, current: EntityFieldSnapshot): EntityFieldSnapshot {
  return {
    ...stored, status: current.status, statusCategory: current.statusCategory, statusMapping: current.statusMapping,
    priority: stored.priority ?? current.priority, assignee: stored.assignee ?? current.assignee,
    // The mapping goes with the value it was recorded for (JFSHD-216).
    priorityMapping: (stored.priority === undefined ? current : stored).priorityMapping,
    assigneeMapping: (stored.assignee ?? undefined) === undefined ? current.assigneeMapping : stored.assigneeMapping,
    customFields: { ...stored.customFields, ...Object.fromEntries(Object.entries(current.customFields ?? {}).filter(([key]) => isJiraStatusField(key))) }
  };
}

/**
 * The field snapshot and the checksum the Freshworks -> Jira handler keeps for a ticket as the link's Freshworks
 * baseline. The description keeps its HTML in the snapshot; the checksum covers its normalized, marker-free form.
 */
export function buildFreshBaseline(ticket: FreshTicket, integration: IntegrationRule): { snapshot: EntityFieldSnapshot; checksum: string } {
  const rawSubject = ticket.subject || '';
  const rawDescription = stripCreationMarkersHtml(ticket.description ?? ticket.description_text ?? '');
  const freshCustoms = extractFreshCustomFields(ticket, integration.fieldMappings);
  const snapshot = withValueMappings('FRESH', {
    summary: rawSubject,
    description: rawDescription,
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.responder_id,
    customFields: freshCustoms,
    updatedAt: ticket.updated_at
  }, integration);
  const checksum = calculateChecksum({
    subject: rawSubject,
    desc: normalizeDescription(rawDescription),
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.responder_id,
    customFields: freshCustoms
  });
  return { snapshot, checksum };
}

/** The key of a mapping's signature: the field it writes in `direction`, as the rule spells it. */
const signatureKey = (mapping: FieldMapping, direction: MappingDirection): string => direction === 'JIRA_TO_FRESH' ? mapping.freshField : mapping.jiraField;
/** The field a signature key names, the same string for every spelling of it. */
const fieldOfKey = (key: string, direction: MappingDirection): string => direction === 'JIRA_TO_FRESH' ? freshTargetField(key) : jiraTargetField(key);
const mappingTarget = (mapping: FieldMapping, direction: MappingDirection): string => fieldOfKey(signatureKey(mapping, direction), direction);
/** A mapping as its signature covers it. Its condition decides for which pairs it applies, not what it writes, so an edit of the condition alone sends nothing to a pair it applied to before and after. */
const signedMapping = ({ condition: _condition, conditionUnmet: _conditionUnmet, ...mapping }: FieldMapping): FieldMapping => mapping;
const groupSignature = (mappings: FieldMapping[]): string => calculateChecksum(mappings.map(signedMapping));

/**
 * One row in the signatures of a field that a row with a condition can write (JFSHD-95, Project Pitfalls §57). As the value
 * under the field's key it names the row that fills the field for the record. As a key of its own, with an empty value, it
 * says that the row is in step: the field has had the present value of the row's source, so the row sends nothing when it
 * starts to fill the field. Several rows can be in step at a time. The prefix tells it from a signature stored while no row
 * of the field had a condition.
 */
const rowSignature = (mapping: FieldMapping): string => `~${groupSignature([mapping])}`;

/** The update rows into every field that a row with a condition can write in `direction`: which of them fills it depends on the record. */
function conditionalRows(integration: IntegrationRule, direction: MappingDirection): FieldMapping[] {
  const rows = integration.fieldMappings.filter(m => isActiveMapping({ ...m, conditionUnmet: undefined }, direction, false));
  const targets = new Set(rows.filter(m => mappingCondition(m, direction).length).map(m => mappingTarget(m, direction)));
  return rows.filter(m => targets.has(mappingTarget(m, direction)));
}

/** The rows that fill their fields on an update of the record: per field, the first active one. */
function fillingRows(mappings: FieldMapping[], direction: MappingDirection): FieldMapping[] {
  const filled = new Set<string>();
  return mappings.filter(m => {
    if (!isActiveMapping(m, direction, false) || filled.has(mappingTarget(m, direction))) return false;
    filled.add(mappingTarget(m, direction));
    return true;
  });
}

/**
 * The signatures of the mappings that write in `direction` on an update. On a rule narrowed to a record (`ruleForRecord`) a
 * field with conditional rows has the signature of the one row that fills it for that record, and none when no row applies,
 * so a condition that starts to hold, or another row that takes over, reads like an edited mapping and sends the value.
 */
export function mappingSignatures(integration: IntegrationRule, direction: MappingDirection): Record<string, string> {
  const groups: Record<string, FieldMapping[]> = {};
  const conditional = new Set(conditionalRows(integration, direction));
  for (const mapping of integration.fieldMappings) {
    if (isActiveMapping(mapping, direction, false) && !conditional.has(mapping)) (groups[signatureKey(mapping, direction)] ||= []).push(mapping);
  }
  const signatures: Record<string, string> = {};
  for (const [key, mappings] of Object.entries(groups)) signatures[key] = groupSignature(mappings);
  for (const mapping of fillingRows([...conditional], direction)) signatures[signatureKey(mapping, direction)] = rowSignature(mapping);
  signatures['@status'] = calculateChecksum(integration.statusMappings || []);
  signatures['@priority'] = calculateChecksum(integration.priorityMappings || []);
  signatures['@assignee'] = calculateChecksum(integration.userSync || {});
  // Only a rule with a filter has the key: links saved before it existed see no change for a rule without one.
  if (integration.labelTagFilter) signatures['@labelTagFilter'] = calculateChecksum(integration.labelTagFilter);
  return signatures;
}

/** Whether the stored signatures say that a row is in step (see {@link rowSignature}). */
function isInStep(stored: Record<string, string>, integration: IntegrationRule, direction: MappingDirection, mapping: FieldMapping): boolean {
  if (Object.hasOwn(stored, rowSignature(mapping))) return true;
  // Stored while no row of the field had a condition: then the first row filled it, alone or with the later rows of its spelling.
  const rows = conditionalRows(integration, direction).filter(m => mappingTarget(m, direction) === mappingTarget(mapping, direction));
  return mapping === rows.find(m => {
    const signature = stored[signatureKey(m, direction)];
    if (signature === undefined || signature.startsWith('~')) return false;
    return signature === groupSignature([m]) || signature === groupSignature(rows.filter(other => signatureKey(other, direction) === signatureKey(m, direction)));
  });
}

/** Whether a row that starts to fill its field has no value for it. The mappers use the fallback for an empty value, not for an empty list. */
function hasEmptySource(mapping: FieldMapping, direction: MappingDirection, source: EntityFieldSnapshot): boolean {
  const field = direction === 'JIRA_TO_FRESH' ? mapping.jiraField : mapping.freshField;
  const value = source.customFields?.[field] ?? (field === 'title' ? source.summary : undefined);
  if (Array.isArray(value)) return value.length === 0;
  return !mapping.emptyFallback && (isEmptyFieldValue(value) || value === '' || (isAdfDoc(value) && normalizeDescription(adfToHtml(value)) === normalizeDescription('')));
}

/**
 * The stored signatures as a run compares them with `current` (JFSHD-95). A row that filled its field before counts as no
 * change, also when the last condition of the field was removed. One that starts to fill it does when it is in step, and when its source is empty while no row filled the field before: a condition that starts to
 * hold must not clear what the target holds. `source` is the snapshot of the record the values come from.
 */
export function comparedSignatures(stored: Record<string, string> | undefined, current: Record<string, string>, integration: IntegrationRule, direction: MappingDirection,
  source: EntityFieldSnapshot): Record<string, string> | undefined {
  if (!stored) return stored;
  const conditional = conditionalRows(integration, direction);
  // The field of a row whose condition was removed still has the signatures of a conditional one.
  if (!conditional.length && !Object.entries(stored).some(entry => entry.some(text => text.startsWith('~')))) return stored;
  const filledBefore = new Set(Object.keys(stored).filter(key => !/^[@~]/.test(key)).map(key => fieldOfKey(key, direction)));
  const unchanged = fillingRows(integration.fieldMappings, direction).filter(m => stored[signatureKey(m, direction)] === rowSignature(m) || isInStep(stored, integration, direction, m) ||
    (conditional.includes(m) && !filledBefore.has(mappingTarget(m, direction)) && hasEmptySource(m, direction, source)));
  return { ...stored, ...Object.fromEntries(unchanged.map(m => [signatureKey(m, direction), current[signatureKey(m, direction)]])) };
}

/** What a run did with the mapped values of one direction, for {@link signaturesAfterRun}. Without `stored` (a creation) every row that fills a field sent its value. */
export interface SignatureRun {
  current: Record<string, string>;
  stored?: Record<string, string>;
  /** From {@link comparedSignatures}. */
  compared?: Record<string, string>;
  /** The run sent every value. */
  forced?: boolean;
  sourceChanged?: (mapping: FieldMapping) => boolean;
  /** The row's value could not be written, and no later run retries it. */
  undelivered?: (mapping: FieldMapping) => boolean;
}

/**
 * The signatures a run stores: `current`, and which rows are in step (JFSHD-95). A row gets there by filling its field, and
 * leaves when its source changes while it does not fill it or when another row writes the field; an edit made in the target
 * system does not count.
 */
export function signaturesAfterRun(run: SignatureRun, integration: IntegrationRule, direction: MappingDirection): Record<string, string> {
  const { current, stored = {}, compared } = run;
  const rows = conditionalRows(integration, direction);
  const filling = fillingRows(rows, direction);
  // The label/tag filter decides which items a labels <-> tags row sends, so an edit of it counts like a new source.
  const changed = (m: FieldMapping): boolean => Boolean(run.sourceChanged?.(m)) || (isLabelTagMapping(m) && stored['@labelTagFilter'] !== current['@labelTagFilter']);
  const wrote = (m: FieldMapping): boolean => Boolean(run.forced) || changed(m) || compared?.[signatureKey(m, direction)] !== current[signatureKey(m, direction)];
  const inStep = rows.filter(m => {
    const filler = filling.find(other => mappingTarget(other, direction) === mappingTarget(m, direction));
    if (filler === m && wrote(m)) return !run.undelivered?.(m);
    // It started without a change: in step, or with an empty source, which this pair is not to be cleared with later either.
    if (filler === m && stored[signatureKey(m, direction)] !== current[signatureKey(m, direction)]) return true;
    return isInStep(stored, integration, direction, m) && !changed(m) && !(filler && wrote(filler));
  });
  return inStep.length ? { ...current, ...Object.fromEntries(inStep.map(m => [rowSignature(m), ''])) } : current;
}

/**
 * The signatures a new pair starts with in a direction that did not create it: the pair counts as in step as it is, whichever
 * rows apply, so nothing is sent until a value changes. `record` is the one the values of this direction come from; when it
 * could not be read, the first run in this direction records which rows fill their fields.
 */
export function startingSignatures(integration: IntegrationRule, direction: MappingDirection, record: JiraIssue | FreshTicket | undefined): Record<string, string> {
  const conditional = conditionalRows(integration, direction);
  const rule = record ? ruleForRecord(integration, direction, record) : { ...integration, fieldMappings: integration.fieldMappings.filter(m => !conditional.includes(m)) };
  return { ...mappingSignatures(rule, direction), ...Object.fromEntries(conditional.map(m => [rowSignature(m), ''])) };
}

/**
 * The signatures of the other direction after a write in `written`; `fields` holds the mappings whose field on the written
 * side the write carried, and whether it changed the value (JFSHD-95). A row that pairs the same two fields as the row that
 * wrote is in step now, so its own condition that starts to hold, often through this very write, does not send the value back.
 * Any other row that reads a changed field has a value its target has not had. Labels and tags stay as they were: their write is a merge, which also
 * carries items only the written side has, and a start of that row only adds items.
 */
function signaturesAfterWrite(stored: Record<string, string> | undefined, integration: IntegrationRule, written: MappingDirection, fields: Map<FieldMapping, boolean>): Record<string, string> | undefined {
  if (!stored) return stored;
  const back: MappingDirection = written === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  // By the roots: a row that reads `customfield_1.value` reads what a write of `customfield_1` stored.
  const sameJira = (a: FieldMapping, b: FieldMapping) => jiraFieldRoot(a.jiraField) === jiraFieldRoot(b.jiraField);
  const sameFresh = (a: FieldMapping, b: FieldMapping) => freshTargetField(a.freshField) === freshTargetField(b.freshField);
  const [sameWritten, sameSource] = written === 'JIRA_TO_FRESH' ? [sameFresh, sameJira] : [sameJira, sameFresh];
  const signatures = { ...stored };
  for (const row of conditionalRows(integration, back).filter(m => fields.has(m) && !isLabelTagMapping(m))) {
    // A row that is on only for creations writes the initial status, also when a later run finishes it.
    const writer = [false, true].map(isCreate => integration.fieldMappings.find(m => isActiveMapping(m, written, isCreate) && sameWritten(m, row))).find(Boolean);
    if (writer && sameSource(writer, row)) signatures[rowSignature(row)] = '';
    else if (fields.get(row)) delete signatures[rowSignature(row)];
  }
  return signatures;
}

/**
 * Keys of the mapping signatures that differ from the ones a link stored: the keys of `current` and `@labelTagFilter`
 * (a removed label/tag filter leaves no current key, so it is checked by name). Empty when the link stored none.
 * The handlers' "configuration changed" decision and its trace line both read it.
 */
export function changedMappingSignatureKeys(previous: Record<string, string> | undefined, current: Record<string, string>): string[] {
  if (!previous) return [];
  return [...new Set([...Object.keys(current), '@labelTagFilter'])].filter(key => previous[key] !== current[key]);
}

/**
 * How the rule maps a baseline value now and what it was last sent with, for {@link valueMappingReplay} and its trace lines.
 */
export interface MappingReplayDecision {
  replay: boolean;
  /** Why: no signature change, no row for the value now, no mapping recorded for it, or its row gives the same or another value. */
  reason: 'rows unchanged' | 'no row' | 'no recorded mapping' | 'same mapping' | 'mapping changed';
  recorded?: StatusMappingRecord;
  current?: StatusMappingRecord;
}

/** The fields whose baseline value records its mapping (JFSHD-215, JFSHD-216), and the snapshot key that holds it. */
type ValueMappedField = 'status' | 'priority' | 'assignee';
const VALUE_MAPPING_KEYS = { status: 'statusMapping', priority: 'priorityMapping', assignee: 'assigneeMapping' } as const;
const VALUE_MAPPED_FIELDS = Object.keys(VALUE_MAPPING_KEYS) as ValueMappedField[];

/**
 * What the rule maps a baseline value to on an update, in the direction that reads `side` (a Jira status to a Freshworks
 * code for `JIRA`, a code to a Jira status for `FRESH`), and whether a status row, a priority row or a user mapping decides
 * it (`byRow`), not a built-in guess, a fallback or nothing (`to` is null). Undefined for no value.
 */
function valueMappingOf(field: ValueMappedField, side: 'JIRA' | 'FRESH', value: string | number | null | undefined, integration: IntegrationRule): { record: StatusMappingRecord; byRow: boolean } | undefined {
  if (value === undefined || value === null) return undefined;
  const resolved = side === 'JIRA'
    ? (field === 'status' ? explainJiraStatusToFresh(String(value), integration, false)
      : field === 'priority' ? explainJiraPriorityToFresh(String(value), integration) : explainJiraAccountToFreshAgent(String(value), integration))
    : (field === 'status' ? explainFreshStatusToJira(Number(value), integration)
      : field === 'priority' ? explainFreshPriorityToJira(Number(value), integration) : explainFreshAgentToJiraUser(Number(value), integration));
  return { record: { of: value, to: resolved.value ?? null }, byRow: /^(?:status|priority|user) mapping #/.test(resolved.via) };
}

/**
 * The snapshot with the mappings of its status, priority and assignee recorded, the same object when nothing changes. Every
 * writer of a baseline value records them (Project Pitfalls §49). A mapping recorded earlier for the same value is kept, so
 * a later edit is still compared with what the value was last sent with.
 */
export function withValueMappings(side: 'JIRA' | 'FRESH', snapshot: EntityFieldSnapshot, integration: IntegrationRule,
  fields: readonly ValueMappedField[] = VALUE_MAPPED_FIELDS): EntityFieldSnapshot {
  let result = snapshot;
  for (const field of fields) {
    const recorded = snapshot[VALUE_MAPPING_KEYS[field]];
    const value = snapshot[field] ?? undefined;
    if (recorded ? String(recorded.of) === String(value) : value === undefined) continue;
    result = { ...result, [VALUE_MAPPING_KEYS[field]]: valueMappingOf(field, side, value, integration)?.record };
  }
  return result;
}

/**
 * For a value this run does not send and no row maps now: the new baseline `current` keeps the mapping recorded for it, so it
 * still says what the value was last sent with. With the mapping of now, a row removed and restored later (a rollback) would
 * look changed and overwrite values that differ on purpose, and a new row equal to the guess would never be sent. A value
 * that a row maps takes the row's mapping: an older one (recorded by a write of the other direction before the rows were
 * rolled back) would let a later edit of any other row send it.
 */
export function keepValueMapping(field: ValueMappedField, side: 'JIRA' | 'FRESH', previous: EntityFieldSnapshot, current: EntityFieldSnapshot, integration: IntegrationRule): void {
  const recorded = previous[VALUE_MAPPING_KEYS[field]];
  if (!recorded || String(recorded.of) !== String(current[field]) || valueMappingOf(field, side, current[field], integration)?.byRow) return;
  current[VALUE_MAPPING_KEYS[field]] = recorded;
}

/** Whether two mapping targets are the same: names without regard to case, as the rows and the Jira transitions read them. */
const sameTarget = (a: StatusMappingRecord['to'], b: StatusMappingRecord['to']): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Whether an edit of the status rows, the priority rows or the user mappings (`signatureChanged`) re-sends a pair's value in
 * the direction that reads `side` (JFSHD-215, JFSHD-216, Project Pitfalls §49): only when a row now maps the baseline's value
 * to something else than the value was last sent with. A value without a row is never re-sent: the built-in guess, an e-mail
 * match or a fallback would overwrite values nobody mapped. A row for a value without a recorded mapping (a link saved by an
 * earlier version) re-sends it, as any edit did before.
 */
export function valueMappingReplay(field: ValueMappedField, side: 'JIRA' | 'FRESH', baseline: EntityFieldSnapshot | undefined, integration: IntegrationRule, signatureChanged: boolean): MappingReplayDecision {
  if (!signatureChanged) return { replay: false, reason: 'rows unchanged' };
  const recorded = baseline?.[VALUE_MAPPING_KEYS[field]];
  const mapping = valueMappingOf(field, side, baseline?.[field], integration);
  const current = mapping?.record;
  if (!mapping?.byRow) return { replay: false, reason: 'no row', recorded, current };
  if (!recorded || String(recorded.of) !== String(mapping.record.of)) return { replay: true, reason: 'no recorded mapping', recorded, current };
  return sameTarget(recorded.to, mapping.record.to)
    ? { replay: false, reason: 'same mapping', recorded, current }
    : { replay: true, reason: 'mapping changed', recorded, current };
}

/** One field of a snapshot that differs from the baseline: `baseline` when there is none; a custom field as `customFields.<key>`. */
export interface SnapshotFieldChange {
  field: string;
  previous?: unknown;
  current?: unknown;
}

/**
 * The fields of `current` that differ from the baseline `previous`, in the order {@link fieldsChangedSince} compares
 * them (descriptions normalized and marker-free, as compared); with `all` false, at most the first. A missing baseline
 * is one change, `baseline`. Custom fields are compared with `sameCustomValue`: {@link jiraFieldMatches} (order-free
 * lists, expanded objects) as LAST_WINS and the Jira → Freshworks change detection compare them; a trace line of the
 * Freshworks → Jira handler passes the JSON equality its change detection uses, so it lists what that run writes.
 */
export function snapshotFieldChanges(previous: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot, all = true,
  sameCustomValue: (previous: unknown, current: unknown) => boolean = jiraFieldMatches): SnapshotFieldChange[] {
  if (!previous) return [{ field: 'baseline' }];
  const changes: SnapshotFieldChange[] = [];
  /** Records a change; true when the caller should stop (only the first is wanted). */
  const add = (change: SnapshotFieldChange): boolean => { changes.push(change); return !all; };
  if (previous.summary !== current.summary && add({ field: 'summary', previous: previous.summary, current: current.summary })) return changes;
  if (previous.status !== undefined && previous.status !== current.status && add({ field: 'status', previous: previous.status, current: current.status })) return changes;
  if (previous.priority !== undefined && previous.priority !== current.priority && add({ field: 'priority', previous: previous.priority, current: current.priority })) return changes;
  if ((previous.assignee ?? undefined) !== (current.assignee ?? undefined) && add({ field: 'assignee', previous: previous.assignee, current: current.assignee })) return changes;
  const previousDescription = normalizeDescription(stripCreationMarkersHtml(previous.description ?? ''));
  const currentDescription = normalizeDescription(stripCreationMarkersHtml(current.description ?? ''));
  if (previousDescription !== currentDescription && add({ field: 'description', previous: previousDescription, current: currentDescription })) return changes;
  for (const [key, value] of Object.entries(current.customFields || {})) {
    if (!sameCustomValue(previous.customFields?.[key], value) &&
      add({ field: `customFields.${key}`, previous: previous.customFields?.[key], current: value })) return changes;
  }
  return changes;
}

/** The first field {@link fieldsChangedSince} finds changed, or undefined: the LAST_WINS decision and its trace line. */
export function firstFieldChange(previous: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot): SnapshotFieldChange | undefined {
  return snapshotFieldChanges(previous, current, false)[0];
}

/**
 * LAST_WINS only has a conflict when the target's own fields changed since we last saw them.
 * Its entity timestamp alone also moves on comments, attachments and our own writes.
 */
export function fieldsChangedSince(previous: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot): boolean {
  return firstFieldChange(previous, current) !== undefined;
}

/** A Jira field's root for comparing mappings: without `fields.` and sub-path, and `summary` for its `title` alias. */
export const jiraFieldRoot = (field: string): string => {
  const root = field.replace(/^fields\./, '').split('.')[0];
  return root === 'title' ? 'summary' : root;
};

/** A Freshworks field's root for comparing mappings: its classified key without sub-path, and `subject` for its `title` alias. */
const freshFieldRoot = (field: string): string => field.trim() === 'title' ? 'subject' : classifyFreshField(field).key.split('.')[0];

/** Fields the handlers sync without a field mapping (the pairs of `isDefaultFieldPair` in `fieldMappers.ts`). */
const DEFAULT_JIRA_FIELDS = new Set(['summary', 'description', 'status', 'priority', 'assignee']);
const isDefaultFreshField = (field: string): boolean => {
  const classified = classifyFreshField(field);
  return classified.kind === 'standard' ? ['status', 'priority', 'responder_id'].includes(classified.key) : ['subject', 'title', 'description'].includes(field.trim());
};

/**
 * One-way mappings of the other direction whose baseline a handler's own write of their source field leaves behind,
 * so the next run in their direction copies the written value once (JFSHD-144, Project Pitfalls §31). Left out: a
 * mapping whose source field a mapping of the write's direction (or a bidirectional one) writes, since that one may
 * have written it (a one-way pair or cycle with value mappings that are not inverses would ping-pong); one into a
 * field the write's direction syncs by default, which the written value may have come from; and one reading the
 * Freshworks `title`, which no ticket field holds, so only its recorded value lets the next run copy the subject.
 */
function mirrorsToRefresh(integration: IntegrationRule, written: 'JIRA' | 'FRESH'): Set<FieldMapping> {
  const mirror = written === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
  const source = (m: FieldMapping) => written === 'JIRA' ? jiraFieldRoot(m.jiraField) : freshFieldRoot(m.freshField);
  const defaultTarget = (m: FieldMapping) => written === 'JIRA' ? isDefaultFreshField(m.freshField) : DEFAULT_JIRA_FIELDS.has(jiraFieldRoot(m.jiraField));
  const mapped = new Set(integration.fieldMappings.filter(m => m.direction !== mirror).map(source));
  return new Set(integration.fieldMappings.filter(m => m.direction === mirror && !mapped.has(source(m)) && !defaultTarget(m) &&
    !(written === 'FRESH' && m.freshField.trim() === 'title')));
}

/**
 * Advance only target fields actually accepted by Freshworks, preserving unrelated edits. `refreshMirrors` (the Jira ->
 * Freshworks handler's own field write) keeps the old baseline of the Freshworks -> Jira mirrors of the written fields
 * (see {@link mirrorsToRefresh}).
 */
export function recordFreshWrite(link: SyncLink, integration: IntegrationRule, payload: Record<string, any>, returned: FreshTicket | null | undefined, refreshMirrors = false): void {
  const applied: Record<string, any> = { ...payload, custom_fields: payload.customFields || {} };
  if (Object.hasOwn(payload, 'responderId')) applied.responder_id = payload.responderId;
  const snapshot: EntityFieldSnapshot = { ...link.metadata?.freshSnapshot, customFields: { ...link.metadata?.freshSnapshot?.customFields } };
  // Only the fields this write carries: another one may still wait for a replay. A value written as it already was keeps the
  // mapping recorded for it, so a no-op write does not cancel a replay of the other direction (JFSHD-215, JFSHD-216).
  const mapped: ValueMappedField[] = [];
  // Trace only (Project Pitfalls §48): each recorded value with its origin (a credential-named field's as `[redacted]`),
  // and the mirrors whose old baseline stayed.
  const trace = currentTrace();
  const traced = trace ? { fields: {} as Record<string, { value: unknown; from: 'readback' | 'written' }>, mirrorsKept: [] as string[] } : undefined;
  const note = traced ? (field: string, value: unknown, readback: boolean) => {
    traced.fields[field] = { value: traceFieldValue(traceFieldName(field, integration.fieldMappings), value), from: readback ? 'readback' : 'written' };
  } : undefined;
  const codes = sentFreshCodes(payload);
  const readbackHas = (key: string): boolean => Boolean(returned && Object.hasOwn(returned, key));
  const valueFor = (key: string) => readbackHas(key) ? returned?.[key] : applied[key];
  if (Object.hasOwn(payload, 'subject')) {
    snapshot.summary = valueFor('subject');
    note?.('summary', snapshot.summary, readbackHas('subject'));
  }
  if (Object.hasOwn(payload, 'description')) {
    snapshot.description = valueFor('description') ?? '';
    note?.('description', snapshot.description, readbackHas('description'));
  }
  if (Object.hasOwn(payload, 'status')) {
    snapshot.status = valueFor('status');
    mapped.push('status');
    note?.('status', snapshot.status, readbackHas('status'));
  }
  if (Object.hasOwn(payload, 'priority')) {
    snapshot.priority = valueFor('priority');
    mapped.push('priority');
    note?.('priority', snapshot.priority, readbackHas('priority'));
  }
  if (Object.hasOwn(payload, 'responderId') || Object.hasOwn(payload, 'responder_id')) {
    snapshot.assignee = valueFor('responder_id');
    mapped.push('assignee');
    note?.('assignee', snapshot.assignee, readbackHas('responder_id'));
  }
  const mirrors = refreshMirrors ? mirrorsToRefresh(integration, 'FRESH') : undefined;
  // The rows that read a written field, and whether its value changed. A mirror keeps its old baseline, so its next run sees the change.
  const writtenRows = new Map<FieldMapping, boolean>();
  for (const mapping of integration.fieldMappings) {
    const source = mapping.freshField;
    const field = classifyFreshField(source);
    const root = field.key.split('.')[0];
    const written = source === 'subject' || source === 'title' ? Object.hasOwn(payload, 'subject')
      : source === 'description' ? Object.hasOwn(payload, 'description')
      : field.kind === 'custom' ? Object.hasOwn(payload.customFields || {}, root)
      : Object.hasOwn(applied, field.key);
    if (!written) continue;
    if (mirrors?.has(mapping)) {
      traced?.mirrorsKept.push(`${mapping.jiraField} → ${mapping.freshField}`);
      continue;
    }
    // A code the answer leaves out, before a custom field of the same name is found in it (JFSHD-222).
    const sentCode = field.kind === 'standard' && !readbackHas(field.key) ? codes[field.key] : undefined;
    let value = sentCode ?? extractFieldValue(returned, source);
    const readback = sentCode === undefined && value !== undefined;
    if (value === undefined) value = source === 'title' ? applied.subject : extractFieldValue(applied, source);
    if (value !== undefined) {
      snapshot.customFields![source] = source === 'description' ? normalizeDescription(value ?? '') : value;
      writtenRows.set(mapping, JSON.stringify(link.metadata?.freshSnapshot?.customFields?.[source]) !== JSON.stringify(snapshot.customFields![source]));
      note?.(source, snapshot.customFields![source], readback);
    }
  }
  const freshMappingSignatures = signaturesAfterWrite(link.metadata?.freshMappingSignatures, integration, 'JIRA_TO_FRESH', writtenRows);
  link.metadata = { ...link.metadata, freshSnapshot: withValueMappings('FRESH', snapshot, integration, mapped), ...(freshMappingSignatures ? { freshMappingSignatures } : {}) };
  // The last inbound checksum predates this write. A user can revert to that
  // older state before the next poll, so it must not bypass the new baseline.
  link.freshChecksum = undefined;
  if (traced) trace?.debug('Baseline after the Freshworks write', { fields: traced.fields, mirrorsKept: traced.mirrorsKept, checksumCleared: true });
}

/** The document with every media node stripped of its attributes, so labels render the same. */
const withoutMediaAttrs = (node: any): any => {
  if (!node || typeof node !== 'object') return node;
  const { attrs, ...rest } = node;
  return {
    ...rest,
    ...(node.type !== 'media' && attrs ? { attrs } : {}),
    ...(Array.isArray(node.content) ? { content: node.content.map(withoutMediaAttrs) } : {})
  };
};

/**
 * The description ADF to take as a baseline after writing `written`. Jira may rewrite media nodes (drop the alt,
 * add a width), which would render as another label and look like an edit on the next poll. When the stored
 * description differs from the written one only in media attributes, the stored one is the baseline; a real
 * concurrent edit (or no readback) keeps the written value, so it stays detectable.
 */
export function storedJiraDescription(written: any, observed?: JiraIssue): any {
  const stored = observed?.fields?.description;
  if (!stored || typeof stored !== 'object') return written;
  const render = (doc: any) => normalizeDescription(adfToHtml(withoutMediaAttrs(doc)));
  return render(written) === render(stored) ? stored : written;
}

/** Provider links and pictures that change with the connection's address or the user's profile, never with the value. */
const VOLATILE_KEYS = new Set(['self', 'avatarUrls', 'iconUrl']);

const isEmptyFieldValue = (value: unknown): boolean => value === null || value === undefined || (Array.isArray(value) && value.length === 0);

const isAdfDoc = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && (value as any).type === 'doc' && Array.isArray((value as any).content);

/** Jira's datetime form (`2026-12-04T10:00:00.000+0000`, also `Z` or `+02:00`); a date alone is not one. */
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const instant = (text: string): number => Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));

/** The comparison {@link compareJiraField} applied to a value at its top level. */
export type JiraFieldMatchRule = 'empty baseline' | 'list (order-free)' | 'object' | 'ADF rendering' | 'account id'
  | 'object (volatile keys ignored)' | 'same instant' | 'equal' | 'option value or name';

/**
 * Whether an observed Jira field value still matches what we wrote (or a stored baseline still matches the current
 * value), and the comparison that decided it at the top level. Tolerates the ways Jira rewrites a value on save
 * (JFSHD-106, Project Pitfalls §1): expanded option, user and reference objects (extra keys, `self` and avatar links),
 * list order, `null` for an emptied list, the same instant in another offset, and ADF documents that render the same.
 */
export function compareJiraField(expected: unknown, actual: unknown): { match: boolean; rule: JiraFieldMatchRule } {
  // A missing baseline is the empty value: it matches nothing that holds a value (an option, a user, a document).
  if (expected === undefined || expected === null || expected === '' || (Array.isArray(expected) && expected.length === 0)) {
    return { match: isEmptyFieldValue(actual) || actual === '', rule: 'empty baseline' };
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return { match: false, rule: 'list (order-free)' };
    // Order-free: each expected item claims a different actual item.
    const unclaimed = [...actual];
    return {
      match: expected.every(item => {
        const index = unclaimed.findIndex(candidate => jiraFieldMatches(item, candidate));
        if (index < 0) return false;
        unclaimed.splice(index, 1);
        return true;
      }),
      rule: 'list (order-free)'
    };
  }
  if (typeof expected === 'object' && expected !== null) {
    if (actual == null || typeof actual !== 'object' || Array.isArray(actual)) return { match: false, rule: 'object' };
    if (isAdfDoc(expected) && isAdfDoc(actual)) return { match: normalizeDescription(adfToHtml(expected)) === normalizeDescription(adfToHtml(actual)), rule: 'ADF rendering' };
    const record = actual as Record<string, unknown>;
    if (typeof (expected as any).accountId === 'string') return { match: (expected as any).accountId === record.accountId, rule: 'account id' };
    return { match: Object.entries(expected).every(([part, value]) => VOLATILE_KEYS.has(part) || jiraFieldMatches(value, record[part])), rule: 'object (volatile keys ignored)' };
  }
  if (typeof expected === 'string' && typeof actual === 'string' && DATETIME.test(expected) && DATETIME.test(actual)) {
    return { match: instant(expected) === instant(actual), rule: 'same instant' };
  }
  if (actual === expected) return { match: true, rule: 'equal' };
  if (actual != null && typeof actual === 'object' && !Array.isArray(actual)) {
    const record = actual as Record<string, unknown>;
    return { match: record.value === expected || record.name === expected, rule: 'option value or name' };
  }
  return { match: false, rule: 'equal' };
}

/** True when an observed Jira field value still matches what we wrote; see {@link compareJiraField}. */
export function jiraFieldMatches(expected: unknown, actual: unknown): boolean {
  return compareJiraField(expected, actual).match;
}

/**
 * Record Jira field writes without treating other, independently edited fields as ours. The description may be
 * HTML/text or an ADF document. `refreshMirrors` (the Freshworks -> Jira handler's own field and status writes) keeps
 * the old baseline of the Jira -> Freshworks mirrors of the written fields (see {@link mirrorsToRefresh}).
 */
export function recordJiraWrite(link: SyncLink, integration: IntegrationRule, fields: Record<string, any>, description?: string | Record<string, any>, status?: string, observed?: JiraIssue, refreshMirrors = false): void {
  const applied: Record<string, any> = { ...fields };
  const writtenDescription = description === undefined ? undefined : typeof description === 'string' ? descriptionToAdf(description) : description;
  if (description !== undefined) applied.description = storedJiraDescription(writtenDescription, observed);
  if (status !== undefined) applied.status = { name: status };
  // Trace only (Project Pitfalls §48): the applied keys that took the observed shape, each recorded value with its
  // origin (a credential-named field's, or one mapped from it, as `[redacted]`), and the mirrors whose old baseline stayed.
  const trace = currentTrace();
  const traced = trace ? { readback: new Set<string>(), fields: {} as Record<string, Record<string, unknown>>, mirrorsKept: [] as string[] } : undefined;
  // Jira often expands objects with IDs or labels. Use the observed shape only
  // when it still matches the write, so a concurrent edit remains detectable.
  for (const [key, expected] of Object.entries(applied)) {
    if (key === 'description' || !observed?.fields || !Object.hasOwn(observed.fields, key)) continue;
    const actual = observed.fields[key];
    if (jiraFieldMatches(expected, actual)) {
      applied[key] = actual;
      traced?.readback.add(key);
    }
  }
  // storedJiraDescription returns the written document itself unless it took the stored one.
  if (traced && description !== undefined && applied.description !== writtenDescription) traced.readback.add('description');
  const note = traced ? (field: string, value: unknown, key: string, extra?: Record<string, unknown>) => {
    traced.fields[field] = { value: traceFieldValue(traceFieldName(field, integration.fieldMappings), value), from: traced.readback.has(key) ? 'readback' : 'written', ...extra };
  } : undefined;
  const snapshot: EntityFieldSnapshot = { ...link.metadata?.jiraSnapshot, customFields: { ...link.metadata?.jiraSnapshot?.customFields } };
  // As in recordFreshWrite: only the fields this write carries.
  const mapped: ValueMappedField[] = [];
  if (Object.hasOwn(applied, 'summary')) {
    snapshot.summary = applied.summary;
    note?.('summary', snapshot.summary, 'summary');
  }
  if (Object.hasOwn(applied, 'description')) {
    snapshot.description = adfToHtml(applied.description);
    note?.('description', snapshot.description, 'description', { writtenVsStored: describeStoredDescription(writtenDescription, observed, integration.fieldMappings) });
  }
  if (Object.hasOwn(applied, 'status')) {
    snapshot.status = applied.status?.name;
    mapped.push('status');
    // Known only when the readback shows the written status; until the issue is read again the pair counts as active.
    snapshot.statusCategory = jiraStatusCategory(applied.status);
    note?.('status', snapshot.status, 'status', { written: status, statusCategory: snapshot.statusCategory ?? 'cleared: known at the next read of the issue' });
  }
  if (Object.hasOwn(applied, 'priority') && (applied.priority === null || applied.priority?.name !== undefined)) {
    snapshot.priority = applied.priority === null ? '' : applied.priority.name;
    mapped.push('priority');
    note?.('priority', snapshot.priority, 'priority');
  }
  if (Object.hasOwn(applied, 'assignee')) {
    snapshot.assignee = applied.assignee?.accountId;
    mapped.push('assignee');
    note?.('assignee', snapshot.assignee, 'assignee');
  }
  const mirrors = refreshMirrors ? mirrorsToRefresh(integration, 'JIRA') : undefined;
  // The rows that read a written field, and whether its value changed. A mirror keeps its old baseline, so its next run sees the change.
  const writtenRows = new Map<FieldMapping, boolean>();
  for (const mapping of integration.fieldMappings) {
    const canonical = mapping.jiraField.replace(/^fields\./, '');
    const root = canonical.split('.')[0];
    if (!Object.hasOwn(applied, root) && !Object.hasOwn(applied, canonical)) continue;
    if (mirrors?.has(mapping)) {
      traced?.mirrorsKept.push(`${mapping.jiraField} → ${mapping.freshField}`);
      continue;
    }
    const value = extractFieldValue(applied, canonical);
    if (value !== undefined) {
      snapshot.customFields![mapping.jiraField] = canonical === 'description' ? normalizeDescription(adfToHtml(value)) : value;
      writtenRows.set(mapping, !jiraFieldMatches(link.metadata?.jiraSnapshot?.customFields?.[mapping.jiraField], snapshot.customFields![mapping.jiraField]));
      note?.(mapping.jiraField, snapshot.customFields![mapping.jiraField], traced?.readback.has(canonical) ? canonical : root);
    }
  }
  const jiraMappingSignatures = signaturesAfterWrite(link.metadata?.jiraMappingSignatures, integration, 'FRESH_TO_JIRA', writtenRows);
  link.metadata = { ...link.metadata, jiraSnapshot: withValueMappings('JIRA', snapshot, integration, mapped), ...(jiraMappingSignatures ? { jiraMappingSignatures } : {}) };
  // Keep the checksum shortcut consistent with the newly accepted baseline.
  link.jiraChecksum = undefined;
  if (traced) trace?.debug('Baseline after the Jira write', { fields: traced.fields, mirrorsKept: traced.mirrorsKept, checksumCleared: true });
}

/**
 * Trace only: how the description Jira stored after a write compares with the written one, by hashes and the first
 * differing offset of their renderings. Never throws.
 */
function describeStoredDescription(written: unknown, observed: JiraIssue | undefined, mappings: readonly FieldMapping[]): unknown {
  try {
    // A description a field mapping fills from a field with a credential name is shown as no text (Project Pitfalls §48).
    if (isSecretFieldName(traceFieldName('description', mappings))) return '[redacted]';
    const stored = observed?.fields?.description;
    if (!stored || typeof stored !== 'object') return 'no readback';
    const writtenHtml = adfToHtml(written);
    const storedHtml = adfToHtml(stored);
    return writtenHtml === storedHtml ? 'stored equals written' : describeTextDifference(writtenHtml, storedHtml);
  } catch {
    return '[unreadable]';
  }
}
