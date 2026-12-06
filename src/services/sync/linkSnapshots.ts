/** Checksums, mapping signatures and field-snapshot bookkeeping for sync links. */
import crypto from 'node:crypto';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { EntityFieldSnapshot, FieldMapping, FreshTicket, IntegrationRule, JiraIssue, LinkState, PendingWork, SyncLink, SyncLinkMetadata } from '../../types/index.js';
import { classifyFreshField } from './fieldMapping.js';
import { extractFieldValue, extractFreshCustomFields, extractJiraCustomFields } from './fieldMappers.js';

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
 * The field snapshot and the checksum the Jira -> Freshworks handler keeps for an issue as the link's Jira baseline.
 * The checksum covers the marker-free, normalized description; the assignee falls back to the e-mail address.
 */
export function buildJiraBaseline(issue: JiraIssue, integration: IntegrationRule): { snapshot: EntityFieldSnapshot; checksum: string } {
  const rawSummary = issue.fields?.summary || '';
  const rawDescHtml = stripCreationMarkersHtml(adfToHtml(issue.fields?.description));
  const rawStatus = issue.fields?.status?.name || '';
  const rawPriority = issue.fields?.priority?.name || '';
  const jiraCustomFields = extractJiraCustomFields(issue.fields, integration.fieldMappings, issue.key);
  const snapshot: EntityFieldSnapshot = {
    summary: rawSummary,
    description: rawDescHtml,
    status: rawStatus,
    statusCategory: jiraStatusCategory(issue.fields?.status),
    priority: rawPriority,
    assignee: issue.fields?.assignee?.accountId,
    customFields: jiraCustomFields,
    updatedAt: issue.fields?.updated
  };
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
 * The field snapshot and the checksum the Freshworks -> Jira handler keeps for a ticket as the link's Freshworks
 * baseline. The description keeps its HTML in the snapshot; the checksum covers its normalized, marker-free form.
 */
export function buildFreshBaseline(ticket: FreshTicket, integration: IntegrationRule): { snapshot: EntityFieldSnapshot; checksum: string } {
  const rawSubject = ticket.subject || '';
  const rawDescription = stripCreationMarkersHtml(ticket.description ?? ticket.description_text ?? '');
  const freshCustoms = extractFreshCustomFields(ticket, integration.fieldMappings);
  const snapshot: EntityFieldSnapshot = {
    summary: rawSubject,
    description: rawDescription,
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.responder_id,
    customFields: freshCustoms,
    updatedAt: ticket.updated_at
  };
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

export function mappingSignatures(integration: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): Record<string, string> {
  const groups: Record<string, FieldMapping[]> = {};
  for (const mapping of integration.fieldMappings) {
    if (mapping.syncOnUpdate === false || (direction === 'JIRA_TO_FRESH' ? mapping.direction === 'FRESH_TO_JIRA' : mapping.direction === 'JIRA_TO_FRESH')) continue;
    const key = direction === 'JIRA_TO_FRESH' ? mapping.freshField : mapping.jiraField;
    (groups[key] ||= []).push(mapping);
  }
  const signatures: Record<string, string> = {};
  for (const [key, mappings] of Object.entries(groups)) signatures[key] = calculateChecksum(mappings);
  signatures['@status'] = calculateChecksum(integration.statusMappings || []);
  signatures['@priority'] = calculateChecksum(integration.priorityMappings || []);
  signatures['@assignee'] = calculateChecksum(integration.userSync || {});
  // Only a rule with a filter has the key: links saved before it existed see no change for a rule without one.
  if (integration.labelTagFilter) signatures['@labelTagFilter'] = calculateChecksum(integration.labelTagFilter);
  return signatures;
}

/**
 * LAST_WINS only has a conflict when the target's own fields changed since we last saw them.
 * Its entity timestamp alone also moves on comments, attachments and our own writes.
 */
export function fieldsChangedSince(previous: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot): boolean {
  if (!previous) return true;
  if (previous.summary !== current.summary) return true;
  if (previous.status !== undefined && previous.status !== current.status) return true;
  if (previous.priority !== undefined && previous.priority !== current.priority) return true;
  if ((previous.assignee ?? undefined) !== (current.assignee ?? undefined)) return true;
  if (normalizeDescription(stripCreationMarkersHtml(previous.description ?? '')) !== normalizeDescription(stripCreationMarkersHtml(current.description ?? ''))) return true;
  return Object.entries(current.customFields || {}).some(([key, value]) =>
    !jiraFieldMatches(previous.customFields?.[key], value));
}

/** A Jira field's root for comparing mappings: without `fields.` and sub-path, and `summary` for its `title` alias. */
const jiraFieldRoot = (field: string): string => {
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
  const valueFor = (key: string) => returned && Object.hasOwn(returned, key) ? returned[key] : applied[key];
  if (Object.hasOwn(payload, 'subject')) snapshot.summary = valueFor('subject');
  if (Object.hasOwn(payload, 'description')) snapshot.description = valueFor('description') ?? '';
  if (Object.hasOwn(payload, 'status')) snapshot.status = valueFor('status');
  if (Object.hasOwn(payload, 'priority')) snapshot.priority = valueFor('priority');
  if (Object.hasOwn(payload, 'responderId') || Object.hasOwn(payload, 'responder_id')) snapshot.assignee = valueFor('responder_id');
  const mirrors = refreshMirrors ? mirrorsToRefresh(integration, 'FRESH') : undefined;
  for (const mapping of integration.fieldMappings) {
    const source = mapping.freshField;
    const field = classifyFreshField(source);
    const root = field.key.split('.')[0];
    const written = source === 'subject' || source === 'title' ? Object.hasOwn(payload, 'subject')
      : source === 'description' ? Object.hasOwn(payload, 'description')
      : field.kind === 'custom' ? Object.hasOwn(payload.customFields || {}, root)
      : Object.hasOwn(applied, field.key);
    if (!written || mirrors?.has(mapping)) continue;
    let value = extractFieldValue(returned, source);
    if (value === undefined) value = source === 'title' ? applied.subject : extractFieldValue(applied, source);
    if (value !== undefined) snapshot.customFields![source] = source === 'description' ? normalizeDescription(value ?? '') : value;
  }
  link.metadata = { ...link.metadata, freshSnapshot: snapshot };
  // The last inbound checksum predates this write. A user can revert to that
  // older state before the next poll, so it must not bypass the new baseline.
  link.freshChecksum = undefined;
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

/**
 * Returns true when an observed Jira field value still matches what we wrote (or a stored baseline still matches
 * the current value). Tolerates the ways Jira rewrites a value on save (JFSHD-106, Project Pitfalls §1): expanded
 * option, user and reference objects (extra keys, `self` and avatar links), list order, `null` for an emptied
 * list, the same instant in another offset, and ADF documents that render the same.
 */
export function jiraFieldMatches(expected: unknown, actual: unknown): boolean {
  // A missing baseline is the empty value: it matches nothing that holds a value (an option, a user, a document).
  if (expected === undefined || expected === null || expected === '' || (Array.isArray(expected) && expected.length === 0)) return isEmptyFieldValue(actual) || actual === '';
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    // Order-free: each expected item claims a different actual item.
    const unclaimed = [...actual];
    return expected.every(item => {
      const index = unclaimed.findIndex(candidate => jiraFieldMatches(item, candidate));
      if (index < 0) return false;
      unclaimed.splice(index, 1);
      return true;
    });
  }
  if (typeof expected === 'object' && expected !== null) {
    if (actual == null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    if (isAdfDoc(expected) && isAdfDoc(actual)) return normalizeDescription(adfToHtml(expected)) === normalizeDescription(adfToHtml(actual));
    const record = actual as Record<string, unknown>;
    if (typeof (expected as any).accountId === 'string') return (expected as any).accountId === record.accountId;
    return Object.entries(expected).every(([part, value]) => VOLATILE_KEYS.has(part) || jiraFieldMatches(value, record[part]));
  }
  if (typeof expected === 'string' && typeof actual === 'string' && DATETIME.test(expected) && DATETIME.test(actual)) {
    return instant(expected) === instant(actual);
  }
  if (actual === expected) return true;
  if (actual != null && typeof actual === 'object' && !Array.isArray(actual)) {
    const record = actual as Record<string, unknown>;
    return record.value === expected || record.name === expected;
  }
  return false;
}

/**
 * Record Jira field writes without treating other, independently edited fields as ours. The description may be
 * HTML/text or an ADF document. `refreshMirrors` (the Freshworks -> Jira handler's own field and status writes) keeps
 * the old baseline of the Jira -> Freshworks mirrors of the written fields (see {@link mirrorsToRefresh}).
 */
export function recordJiraWrite(link: SyncLink, integration: IntegrationRule, fields: Record<string, any>, description?: string | Record<string, any>, status?: string, observed?: JiraIssue, refreshMirrors = false): void {
  const applied: Record<string, any> = { ...fields };
  if (description !== undefined) applied.description = storedJiraDescription(typeof description === 'string' ? descriptionToAdf(description) : description, observed);
  if (status !== undefined) applied.status = { name: status };
  // Jira often expands objects with IDs or labels. Use the observed shape only
  // when it still matches the write, so a concurrent edit remains detectable.
  for (const [key, expected] of Object.entries(applied)) {
    if (key === 'description' || !observed?.fields || !Object.hasOwn(observed.fields, key)) continue;
    const actual = observed.fields[key];
    if (jiraFieldMatches(expected, actual)) applied[key] = actual;
  }
  const snapshot: EntityFieldSnapshot = { ...link.metadata?.jiraSnapshot, customFields: { ...link.metadata?.jiraSnapshot?.customFields } };
  if (Object.hasOwn(applied, 'summary')) snapshot.summary = applied.summary;
  if (Object.hasOwn(applied, 'description')) snapshot.description = adfToHtml(applied.description);
  if (Object.hasOwn(applied, 'status')) {
    snapshot.status = applied.status?.name;
    // Known only when the readback shows the written status; until the issue is read again the pair counts as active.
    snapshot.statusCategory = jiraStatusCategory(applied.status);
  }
  if (Object.hasOwn(applied, 'priority') && (applied.priority === null || applied.priority?.name !== undefined)) snapshot.priority = applied.priority === null ? '' : applied.priority.name;
  if (Object.hasOwn(applied, 'assignee')) snapshot.assignee = applied.assignee?.accountId;
  const mirrors = refreshMirrors ? mirrorsToRefresh(integration, 'JIRA') : undefined;
  for (const mapping of integration.fieldMappings) {
    const canonical = mapping.jiraField.replace(/^fields\./, '');
    const root = canonical.split('.')[0];
    if ((!Object.hasOwn(applied, root) && !Object.hasOwn(applied, canonical)) || mirrors?.has(mapping)) continue;
    const value = extractFieldValue(applied, canonical);
    if (value !== undefined) snapshot.customFields![mapping.jiraField] = canonical === 'description' ? normalizeDescription(adfToHtml(value)) : value;
  }
  link.metadata = { ...link.metadata, jiraSnapshot: snapshot };
  // Keep the checksum shortcut consistent with the newly accepted baseline.
  link.jiraChecksum = undefined;
}
