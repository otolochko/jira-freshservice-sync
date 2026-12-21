import crypto from 'node:crypto';
import type { AppDatabase, SameSiteHolder } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssue, SyncEvent, SyncLink } from '../../types/index.js';
import { adfToText, stripCreationMarkersAdf, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import { warnSwallowed, type RecordBusyDetail, type SyncHandlerContext } from './handlerContext.js';
import { InlineImageService } from './inlineImageService.js';
import { isWithinSchedule, ScheduleDeferredError } from './scheduleHelper.js';
import { classifyFreshField } from './fieldMapping.js';
import { recordFreshWrite, recordJiraWrite } from './linkSnapshots.js';
import { classifySyncError, type ErrorClassification } from '../queue/errorClassifier.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';
import { describeTextDifference, isSecretFieldName, traceFieldName, traceFieldValue } from '../trace/traceValues.js';

/** Steps that are identical in the Jira → Freshworks and Freshworks → Jira event handlers. */

/** Reports the outcome to a caller that asked for diagnostics (manual sync, migration). */
export function reportDiagnostic(event: SyncEvent, status: 'SKIPPED' | 'SYNCED' | 'FAILED', reason: string): void {
  if (typeof event.onDiagnostic === 'function') event.onDiagnostic({ status, reason });
  // The debug trace keeps the reason in every trigger mode, not only for the callers that ask (Project Pitfalls §48).
  const trace = currentTrace();
  if (trace) {
    if (status === 'FAILED') trace.error(`[decision] ${status}: ${reason}`);
    else trace.info(`[decision] ${status}: ${reason}`);
    if (status === 'SKIPPED') trace.hint('SKIPPED', reason);
  }
}

/** Top-level issue keys and field names the source dump of a Jira issue leaves out: bulky and derived, not source data. */
const TRACE_SKIPPED_ISSUE_KEYS: ReadonlySet<string> = new Set(['renderedFields', 'transitions', 'changelog']);

function isEmptyTraceValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value as object).length === 0;
}

/** Starts the trace of a handler run: the record, direction and trigger become the trace's identity (no-op without a trace). */
export function traceHandlerStart(event: SyncEvent, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', record: { jiraKey: string } | { freshId: number }): void {
  const trace = currentTrace();
  if (!trace) return;
  // The trigger of a running execution stays (a RESYNC_LINK job calls the handlers as MANUAL or RESYNC_CHECKS).
  trace.setMeta({ ...record, direction, triggerSource: trace.meta.triggerSource ? undefined : event.triggerSource, integrationId: event.integrationId });
  const label = 'jiraKey' in record ? `Jira issue ${record.jiraKey}` : `Freshworks ticket #${record.freshId}`;
  trace.info(`Handling ${label}`, { triggerSource: event.triggerSource, direction });
}

/** Read both rules lazily: even a skipped overlapping job keeps its source dump. */
export function ruleMappingsForTrace(ctx: Pick<SyncHandlerContext, 'db'>, ...ids: (string | undefined)[]): () => FieldMapping[] {
  return () => {
    const mappings: FieldMapping[] = [];
    for (const id of new Set(ids)) {
      if (!id) continue;
      try {
        for (const mapping of ctx.db.getIntegration(id)?.fieldMappings ?? []) mappings.push(mapping);
      } catch { /* an unreadable rule must not hide another rule's mappings */ }
    }
    return mappings;
  };
}

/** undefined, null, '' or a list of only those: an empty field, shown as it is even under a credential name. */
const isEmptySecretValue = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.every(item => item === undefined || item === null || item === ''));

/**
 * Registers with the trace the values of a record's fields whose name is a credential name, or that a field mapping of
 * the run's rule pairs with one (`traceFieldName` on the record's `side`: aliases, prefixes, paths and case aside), so
 * every later line redacts them wherever it repeats them (`TraceSession.addSecretValues`, Project Pitfalls §48).
 * `record` is a Jira issue's fields, a Freshworks ticket or a link snapshot of that side; its `custom_fields` /
 * `customFields` are walked too. With `maskCopy` (a source dump, already a private copy) each such field that holds a
 * value is also replaced as a whole, so a numeric PIN, a short string or an ADF document never depends on matching by
 * value; an empty one stays as it is. Snapshots only register their values and are never modified. Never throws.
 */
function registerSecretValues(trace: TraceSession, record: Record<string, unknown> | undefined, side: 'jira' | 'fresh',
  mappings: (() => readonly FieldMapping[] | undefined) | undefined, maskCopy = false): void {
  try {
    if (!record || typeof record !== 'object') return;
    let fieldMappings: readonly FieldMapping[] | undefined;
    try { fieldMappings = mappings?.(); } catch { fieldMappings = undefined; }
    const visit = (entries: Record<string, unknown>, prefix: string) => {
      for (const [key, value] of Object.entries(entries)) {
        if ((key === 'custom_fields' || key === 'customFields') && value && typeof value === 'object' && !Array.isArray(value)) {
          const nested = (maskCopy ? { ...value } : value) as Record<string, unknown>;
          if (maskCopy) entries[key] = nested;
          visit(nested, `${key}.`);
          continue;
        }
        if (isSecretFieldName(traceFieldName(`${prefix}${key}`, fieldMappings, side))) {
          trace.addSecretValues(value);
          // An empty field shows nothing, and that it is empty helps reading the run (as traceFieldValue keeps it).
          if (maskCopy && !isEmptySecretValue(value)) entries[key] = '[redacted]';
        }
      }
    };
    visit(record, '');
  } catch { /* a trace helper never fails the run */ }
}

/**
 * Dumps the Jira issue a run works from, right after the read: every non-empty field with its Jira name (`names`, when
 * the read expanded it), not the rendered fields, transitions or changelog. `fetched` tells a read from the event's payload.
 */
export function traceJiraSource(issue: JiraIssue, fetched: boolean, mappings?: () => readonly FieldMapping[] | undefined): void {
  const trace = currentTrace();
  if (!trace) return;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(issue.fields ?? {})) {
    if (!TRACE_SKIPPED_ISSUE_KEYS.has(key) && !isEmptyTraceValue(value)) fields[key] = value;
  }
  registerSecretValues(trace, fields, 'jira', mappings, true);
  const allNames = issue.names;
  let names: Record<string, unknown> | undefined;
  if (allNames && typeof allNames === 'object') {
    names = {};
    for (const key of Object.keys(fields)) {
      if ((allNames as Record<string, unknown>)[key] !== undefined) names[key] = (allNames as Record<string, unknown>)[key];
    }
  }
  trace.debug('Source record as read', { key: issue.key, id: issue.id, fetched, fields, ...(names ? { names } : {}) });
}

/** Dumps the Freshworks ticket a run works from, right after the read; attachments keep their metadata only. */
export function traceFreshSource(ticket: FreshTicket, fetched: boolean, mappings?: () => readonly FieldMapping[] | undefined): void {
  const trace = currentTrace();
  if (!trace) return;
  const attachments = Array.isArray(ticket.attachments)
    ? ticket.attachments.map(a => ({ id: a?.id, name: a?.name ?? a?.file_name, size: a?.size, content_type: a?.content_type }))
    : ticket.attachments;
  const source = { ...ticket, ...(attachments !== undefined ? { attachments } : {}) };
  registerSecretValues(trace, source, 'fresh', mappings, true);
  trace.debug('Source record as read', { fetched, ticket: source });
}

/**
 * Names the link a run found, small: ids, checksums, the metadata keys present, the `pending*` flags and the snapshot
 * times, never snapshot bodies. A record without a link is a creation. Also records the counterpart in the trace identity.
 */
export function traceLink(link: SyncLink | null | undefined, mappings?: () => readonly FieldMapping[] | undefined): void {
  const trace = currentTrace();
  if (!trace) return;
  if (!link) {
    trace.info('No link: the record was never synced');
    return;
  }
  // The baselines hold the earlier values of the same fields, which change detection and LAST_WINS lines repeat.
  registerSecretValues(trace, link.metadata?.jiraSnapshot as Record<string, unknown> | undefined, 'jira', mappings);
  registerSecretValues(trace, link.metadata?.freshSnapshot as Record<string, unknown> | undefined, 'fresh', mappings);
  trace.setMeta({ jiraKey: link.jiraIssueKey, freshId: link.freshTicketId });
  const metadata = (link.metadata ?? {}) as Record<string, unknown>;
  const present = Object.keys(metadata).filter(key => metadata[key] !== undefined);
  const pending: Record<string, unknown> = {};
  for (const key of present) if (key.startsWith('pending')) pending[key] = metadata[key];
  trace.debug('Link', {
    id: link.id, integrationId: link.integrationId, jiraIssueKey: link.jiraIssueKey, freshTicketId: link.freshTicketId,
    jiraChecksum: link.jiraChecksum, freshChecksum: link.freshChecksum, lastSyncedAt: link.lastSyncedAt,
    metadataKeys: present, pending,
    snapshotUpdatedAt: { jira: link.metadata?.jiraSnapshot?.updatedAt, fresh: link.metadata?.freshSnapshot?.updatedAt }
  });
}

/** The ERROR line of a failed run, from the classification the handler's catch block already computed. */
export function traceRunFailure(classification: ErrorClassification): void {
  currentTrace()?.error(`Run failed: ${classification.category}`, {
    category: classification.category, sanitizedMessage: classification.sanitizedMessage,
    isTransient: classification.isTransient, isFatal: classification.isFatal
  });
}

/**
 * Runs trace-only code when the execution has a trace session (Project Pitfalls §48): `build` writes decision lines and
 * may call pure helpers on stored or remote values (comparisons, renderings), and a throw from it is swallowed, so a
 * decision line never fails or changes a run. Nothing runs without a session.
 */
export function traceDetail(build: (trace: TraceSession) => void): void {
  const trace = currentTrace();
  if (!trace) return;
  try { build(trace); } catch { /* a trace line never fails the run */ }
}

/**
 * One field difference as a decision line shows it (LAST_WINS, change detection): compact values, and two texts of a
 * description by their hashes and first differing offset instead of both bodies. The values of a field whose name, or
 * the other side of a field mapping in `mappings` that names it, is a credential name show as `[redacted]`
 * (`traceFieldName`, `traceFieldValue`), a description or summary filled from such a field too. Call only inside a trace
 * guard.
 */
export function traceFieldDifference(field: string, previous: unknown, current: unknown, mappings?: readonly FieldMapping[]): Record<string, unknown> {
  const name = traceFieldName(field, mappings);
  if (/(?:^|\.)description$/.test(field) && typeof previous === 'string' && typeof current === 'string' && !isSecretFieldName(name)) {
    return { field, difference: describeTextDifference(previous, current) };
  }
  return { field, previous: traceFieldValue(name, previous), current: traceFieldValue(name, current) };
}

/** Who holds a record through another connection to the same site, and what to do about it (Project Pitfalls §18). */
export function describeSameSiteHolder(provider: 'JIRA' | 'FRESH', recordId: string, h: SameSiteHolder): string {
  const record = provider === 'JIRA' ? `Jira issue ${recordId}` : `Freshworks ticket #${recordId}`;
  const owner = `integration '${h.integrationName ?? h.integrationId}' (${h.integrationId}) through connection '${h.connectionName}' (${h.connectionId}), ${h.siteUnknown ? 'whose configuration cannot be read, so it counts as' : 'which points at'} the same ${provider === 'JIRA' ? 'Jira site' : 'Freshworks account'}`;
  // Nothing can be moved, linked or resolved through a connection that cannot be read: it has to be readable first.
  const next = (step: string) => h.siteUnknown
    ? `; make connection '${h.connectionName}' readable again first (start the service with the SETTINGS_ENCRYPTION_KEY it was saved with, replace its configuration on the Connections tab, or restore the database from a backup)`
    : `; ${step}`;
  if (h.linkId) return `${record} is already linked to ${provider === 'JIRA' ? `Freshworks ticket #${h.freshTicketId}` : `Jira issue ${h.jiraIssueKey}`} by ${owner}${next('to move the pair, unlink it there and link it manually in this integration')}`;
  // An intent of the opposite direction created this record (findSameSiteHolder); its source is the counterpart.
  if (h.intent && h.intent.direction !== (provider === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA')) {
    return `${record} was created from ${provider === 'JIRA' ? `Freshworks ticket #${h.intent.sourceId}` : `Jira issue ${h.intent.sourceId}`} by ${owner} and never linked (intent ${h.intent.marker})${next('link that pair manually')}`;
  }
  if (h.intent?.result) return `${record} already has a counterpart (${provider === 'JIRA' ? `Freshworks ticket #${h.intent.result}` : `Jira issue ${h.intent.result}`}) created by ${owner} that was never linked (intent ${h.intent.marker})${next('link that pair manually')}`;
  return `${record} has a creation of unknown outcome (intent ${h.intent!.marker}) by ${owner}${next('resolve or reject that intent first')}`;
}

/**
 * Why no counterpart may be created for a record another connection to the same site links or is creating; null when
 * none does, or when this rule's own creation of the record (an intent of this integration) awaits recovery
 * (createWithRecovery never POSTs then).
 * Duck-typed like findExistingLinkByJiraId, so handler test stubs without the lookup are unaffected.
 */
export function sameSiteSkipReason(db: AppDatabase, integrationId: string, provider: 'JIRA' | 'FRESH', connectionId: string, recordId: string, jiraIssueId?: string): string | null {
  if (typeof (db as any).findSameSiteHolder !== 'function') return null;
  const holder = db.findSameSiteHolder(provider, connectionId, recordId, jiraIssueId);
  if (!holder) return null;
  const own = db.getCreationIntent(provider === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA', recordId, connectionId);
  // Only this rule's intent: another rule's intent on the same connection makes createWithRecovery throw, not recover.
  if (own && !own.rejected && own.integrationId === integrationId) return null;
  return `Not creating a duplicate: ${describeSameSiteHolder(provider, recordId, holder)}`;
}

/** Skips such a record: one SKIPPED log for every trigger source (POLLING included), the reason to diagnostics callers, no remote write. */
export function skipSameSiteRecord(db: AppDatabase, event: SyncEvent, integrationId: string, provider: 'JIRA' | 'FRESH',
  connectionId: string, recordId: string, jiraIssueId?: string): boolean {
  const reason = sameSiteSkipReason(db, integrationId, provider, connectionId, recordId, jiraIssueId);
  if (!reason) return false;
  db.addLog({ id: crypto.randomUUID(), integrationId, ...(provider === 'JIRA' ? { jiraKey: recordId } : { freshId: Number(recordId) }),
    triggerSource: event.triggerSource || 'POLLING', action: provider === 'JIRA' ? 'UPDATE_TICKET' : 'UPDATE_ISSUE',
    status: 'SKIPPED', message: `SKIPPED: ${reason}` });
  reportDiagnostic(event, 'SKIPPED', reason);
  return true;
}

/**
 * Another run holds the record's lock, or released it after this run read the record from the provider (so the copy may
 * predate that run's writes). Thrown only before a handler has written anything; the queue worker postpones the job
 * without consuming an attempt. The message keeps the prefix historical migration retries on; the holder detail is for
 * debug traces only.
 */
export class RecordBusyError extends Error {
  readonly reason?: RecordBusyDetail['reason'];
  readonly holderRunId?: string;
  readonly holderTraceId?: string;

  constructor(readonly lockKey: string, detail?: RecordBusyDetail) {
    super(`Sync already in progress for ${lockKey}`);
    this.name = 'RecordBusyError';
    this.reason = detail?.reason;
    this.holderRunId = detail?.holderRunId;
    this.holderTraceId = detail?.holderTraceId;
  }

  /** The holder text of a debug trace line, or '' when the engine gave no detail. */
  describeHolder(): string {
    const who = this.holderRunId ? `run ${this.holderRunId}${this.holderTraceId ? ` (trace ${this.holderTraceId})` : ''}` : this.holderTraceId ? `trace ${this.holderTraceId}` : '';
    if (this.reason === 'held') return who ? `held by ${who}` : 'held by another run';
    if (this.reason === 'released') return `released by ${who || 'another run'} after this run read the record`;
    return '';
  }
}

/**
 * Takes the lock keys a handler needs before it writes, all or none. `readMark` is the engine's lock mark taken before
 * the source record was read: a key released since then means another run wrote the pair meanwhile, and a key held now
 * means one is writing it. Either throws RecordBusyError, so the job is re-run with a fresh read.
 */
export function acquireRecordLocks(ctx: Pick<SyncHandlerContext, 'acquireLock' | 'lockBusySince' | 'lockBusyDetail'>, keys: string[], readMark: number): void {
  const busy = keys.find(key => ctx.lockBusySince(key, readMark));
  if (busy) throw new RecordBusyError(busy, ctx.lockBusyDetail?.(busy, readMark) ?? undefined);
  // No await since the check, so every key is free.
  for (const key of keys) ctx.acquireLock(key);
}

/** Defers automatic work outside the rule's operating schedule; manual sync and migration bypass it. */
export function assertWithinSchedule(integration: IntegrationRule, triggerSource: unknown): void {
  if (triggerSource !== 'MANUAL' && triggerSource !== 'MIGRATION') {
    const sched = isWithinSchedule(integration);
    if (!sched.allowed && sched.nextAvailable) {
      throw new ScheduleDeferredError(sched.reason || 'Outside schedule', sched.nextAvailable);
    }
  }
}

/**
 * Posts the pairing comment in Jira and the pairing note in Freshworks; both are recorded so they are never echoed back.
 * A failure is logged and does not stop the other one; the returned warnings describe the failures.
 */
export async function postPairingArtifacts(db: AppDatabase, jiraClient: JiraClient, freshClient: FreshClient, jiraBaseUrl: string,
  integrationId: string, linkId: string, jiraKey: string, freshTicketId: number): Promise<string[]> {
  const warnings: string[] = [];
  const jiraUrl = `${jiraBaseUrl}/browse/${jiraKey}`;
  const freshUrl = freshClient.getTicketUrl(freshTicketId);

  const jiraPairingComment = InlineImageService.createPairingComment('FRESH', `#${freshTicketId}`, freshUrl, integrationId, linkId);
  try {
    const createdJiraComment = await jiraClient.addComment(jiraKey, jiraPairingComment, true);
    if (createdJiraComment?.id) {
      const contentHash = crypto.createHash('md5').update(jiraPairingComment).digest('hex');
      db.recordSyncedComment(linkId, createdJiraComment.id, null, contentHash);
    }
  } catch (err: any) {
    console.warn(`[SyncEngine] Failed to post pairing comment to Jira ${jiraKey}:`, err.message);
    currentTrace()?.warn(`[SyncEngine] Failed to post pairing comment to Jira ${jiraKey}: ${err.message}`);
    warnings.push(`Posting the pairing comment to Jira ${jiraKey} failed: ${classifySyncError(err).sanitizedMessage}`);
  }

  const freshPairingNote = InlineImageService.createPairingComment('JIRA', jiraKey, jiraUrl, integrationId, linkId);
  try {
    const createdFreshNote = await freshClient.addNote(freshTicketId, freshPairingNote.replace(/\n/g, '<br/>'), true);
    if (createdFreshNote?.id) {
      const contentHash = crypto.createHash('md5').update(freshPairingNote).digest('hex');
      db.recordSyncedComment(linkId, null, createdFreshNote.id, contentHash);
    }
  } catch (err: any) {
    console.warn(`[SyncEngine] Failed to post pairing note to Freshworks #${freshTicketId}:`, err.message);
    currentTrace()?.warn(`[SyncEngine] Failed to post pairing note to Freshworks #${freshTicketId}: ${err.message}`);
    warnings.push(`Posting the pairing note to Freshworks #${freshTicketId} failed: ${classifySyncError(err).sanitizedMessage}`);
  }
  return warnings;
}

/** Which linking steps to run for a pair; each also needs its setting on the rule. */
export interface LinkArtifactOptions {
  integration: IntegrationRule;
  linkId: string;
  jiraKey: string;
  freshTicketId: number;
  jiraBaseUrl: string;
  /** Freshworks status shown in the summary of the Jira remote link. */
  remoteLinkStatus: unknown;
  /** Write the Freshworks ticket id into `jiraCustomFieldForTicketId`. */
  ticketIdToJira?: boolean;
  /** Write the Jira key into `freshCustomFieldForIssueKey`. */
  issueKeyToFresh?: boolean;
  /** Write the Jira issue URL into `issueLinking.freshCustomFieldForJiraLink`. */
  jiraLinkToFresh?: boolean;
  /** Post the pairing comment and note, unless the rule disables them. */
  pairing?: boolean;
  /**
   * Manual link: the saved link whose baselines already hold both records. A written field that a field mapping
   * reads is advanced in that baseline and the link is saved, so the next poll does not take the write for an edit;
   * a write to an unmapped field leaves the checksums alone. The create branches omit it.
   */
  baselineLink?: SyncLink;
  /** The records as read before linking; a field that already holds the value is not written again. */
  current?: { issue?: JiraIssue; ticket?: FreshTicket };
}

const jiraFieldIsMapped = (integration: IntegrationRule, field: string): boolean =>
  integration.fieldMappings.some(m => m.jiraField?.replace(/^fields\./, '').split('.')[0] === field);

const freshFieldIsMapped = (integration: IntegrationRule, field: string): boolean => {
  const key = classifyFreshField(field).key;
  return integration.fieldMappings.some(m => {
    if (!m.freshField) return false;
    const mapped = classifyFreshField(m.freshField);
    return mapped.kind === 'custom' && mapped.key.split('.')[0] === key;
  });
};

/**
 * The linking steps after a pair becomes durable, shared by both create branches and manual linking: the ID fields
 * (always overwritten, so a re-linked record does not keep a stale counterpart id), the Jira remote link (idempotent
 * by its global id), the Jira link field in Freshworks and the pairing comment/note. Every step is best effort: a
 * failure is logged, returned as a warning and never undoes the link.
 */
export async function writeLinkArtifacts(db: AppDatabase, jiraClient: JiraClient, freshClient: FreshClient,
  options: LinkArtifactOptions): Promise<{ warnings: string[] }> {
  const { integration, linkId, jiraKey, freshTicketId, baselineLink, current } = options;
  const warnings: string[] = [];
  const failed = (action: string, target: string, error: unknown) => {
    warnSwallowed(action, target, error);
    warnings.push(`${action} failed for ${target}: ${classifySyncError(error).sanitizedMessage}`);
  };
  let baselineChanged = false;
  const writeFreshField = async (field: string, value: string, action: string) => {
    if (current?.ticket && current.ticket.custom_fields?.[classifyFreshField(field).key] === value) return;
    const payload = { customFields: { [field]: value } };
    try {
      const returned = await freshClient.updateTicket(freshTicketId, payload);
      if (baselineLink && freshFieldIsMapped(integration, field)) {
        recordFreshWrite(baselineLink, integration, payload, returned);
        baselineChanged = true;
      }
    } catch (error) { failed(action, `#${freshTicketId}`, error); }
  };

  const ticketIdField = integration.jiraCustomFieldForTicketId;
  if (options.ticketIdToJira && ticketIdField && !(current?.issue && current.issue.fields?.[ticketIdField] === String(freshTicketId))) {
    const fields = { [ticketIdField]: String(freshTicketId) };
    try {
      await jiraClient.updateIssue(jiraKey, fields);
      if (baselineLink && jiraFieldIsMapped(integration, ticketIdField)) {
        recordJiraWrite(baselineLink, integration, fields);
        baselineChanged = true;
      }
    } catch (error) { failed('Writing Freshworks ticket id to Jira custom field', jiraKey, error); }
  }

  if (options.issueKeyToFresh && integration.freshCustomFieldForIssueKey) {
    await writeFreshField(integration.freshCustomFieldForIssueKey, jiraKey, 'Writing Jira key to Freshworks custom field');
  }

  if (integration.issueLinking?.syncRemoteLinks) {
    try {
      await jiraClient.createRemoteLink(jiraKey, freshClient.getTicketUrl(freshTicketId), `Freshworks Ticket #${freshTicketId}`, `Status: ${options.remoteLinkStatus}`, freshClient.getRemoteLinkBranding());
    } catch (err: any) {
      console.warn(`[SyncEngine] Failed to create remote link on Jira ${jiraKey}:`, err.message);
      currentTrace()?.warn(`[SyncEngine] Failed to create remote link on Jira ${jiraKey}: ${err.message}`);
      warnings.push(`Creating the remote link on Jira ${jiraKey} failed: ${classifySyncError(err).sanitizedMessage}`);
    }
  }

  const jiraLinkField = integration.issueLinking?.freshCustomFieldForJiraLink;
  if (options.jiraLinkToFresh && jiraLinkField) {
    await writeFreshField(jiraLinkField, `${options.jiraBaseUrl}/browse/${jiraKey}`, 'Writing Jira link to Freshworks custom field');
  }

  if (baselineChanged && baselineLink) db.saveSyncLink(baselineLink);

  if (options.pairing && integration.pairingCommentEnabled !== false) {
    warnings.push(...await postPairingArtifacts(db, jiraClient, freshClient, options.jiraBaseUrl, integration.id, linkId, jiraKey, freshTicketId));
  }
  return { warnings };
}

/**
 * Removes the creation marker from the target description once the link is durable. Never fails the
 * sync: on error the `pendingMarkerCleanup` flag stays and the next run of either handler retries.
 * Snapshots and checksums are deliberately not touched: description normalization ignores markers,
 * so this write is neutral for change detection, LAST_WINS and the next poll of the target.
 */
export async function cleanupCreationMarker(db: AppDatabase, linkOrJiraKey: SyncLink | { jiraConnectionId: string; jiraKey: string }, jiraClient: JiraClient, freshClient: FreshClient): Promise<void> {
  const byKey = 'jiraKey' in linkOrJiraKey ? linkOrJiraKey : null;
  let link: SyncLink | null = byKey ? null : linkOrJiraKey as SyncLink;
  let pending = link?.metadata?.pendingMarkerCleanup;
  try {
    // A key means the link was just created: read it back, since the caller holds no copy.
    if (byKey) {
      link = db.getSyncLinkByJiraKey(byKey.jiraConnectionId, byKey.jiraKey);
      pending = link?.metadata?.pendingMarkerCleanup;
    }
    if (!link || !pending) return;
    if (pending.target === 'FRESH') {
      const ticket = await freshClient.getTicket(link.freshTicketId);
      const description = ticket.description;
      if (typeof description === 'string' && description.includes(pending.marker)) {
        await freshClient.updateTicket(link.freshTicketId, { description: stripCreationMarkersHtml(description) });
      }
    } else {
      const issue = await jiraClient.getIssue(link.jiraIssueKey);
      const description = issue.fields?.description;
      if (description && adfToText(description).includes(pending.marker)) {
        await jiraClient.updateIssue(link.jiraIssueKey, { description: stripCreationMarkersAdf(description) });
      }
    }
    clearPendingMarkerCleanup(db, link);
  } catch (error: any) {
    warnSwallowed('Removing the creation marker', link ? `${link.jiraIssueKey}/#${link.freshTicketId}` : String(byKey?.jiraKey), error);
    // A definitive rejection will not change on retry; give up instead of repeating it on every run.
    if (link && [400, 404, 422].includes(error?.response?.status)) {
      try { clearPendingMarkerCleanup(db, link); } catch (saveError) { warnSwallowed('Clearing the creation marker cleanup', link.jiraIssueKey, saveError); }
    }
  }
}

function clearPendingMarkerCleanup(db: AppDatabase, link: SyncLink): void {
  // Re-read so metadata written meanwhile (for example by the create branch) is not overwritten.
  const latest = db.getSyncLinkByJiraKey(link.jiraConnectionId ?? '', link.jiraIssueKey) ?? link;
  latest.metadata = { ...latest.metadata, pendingMarkerCleanup: undefined };
  db.saveSyncLink(latest);
  link.metadata = { ...link.metadata, pendingMarkerCleanup: undefined };
}
