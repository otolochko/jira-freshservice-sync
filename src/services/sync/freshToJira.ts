import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { EntityFieldSnapshot, FieldMapping, IntegrationRule, FreshSyncEvent, FreshTicket, JiraIssue, SyncLink, TransferredDescriptionImage } from '../../types/index.js';
import { ScheduleDeferredError } from './scheduleHelper.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { acquireRecordLocks, assertWithinSchedule, cleanupCreationMarker, RecordBusyError, reportDiagnostic, ruleMappingsForTrace, skipSameSiteRecord, traceFreshSource, traceHandlerStart, traceLink, traceRunFailure, writeLinkArtifacts } from './handlerSteps.js';
import { freshRoutingMismatch, matchesFreshNewItem } from './freshRouting.js';
import { isLabelTagMapping, labelTagsSyncedBack, mergeLabelTags, sameLabelTagSet } from './labelTagMerge.js';
import { buildFreshToJiraCreateInput, freshToJiraUpdateSummary, resolveFreshToJiraValues, shapeFreshToJiraFields } from './ruleMapping.js';
import { describeSkippedJiraFields, type JiraFieldMetaMap } from './jiraFieldShaping.js';
import { createWithRecovery, needsCreationRecoveryReview, guardPendingCreationTarget, CREATION_RECOVERY_REVIEW_MESSAGE } from './creationRecovery.js';
import { extractJiraCustomFields, findPreferredFieldMapping, isJiraIssueKeyField, jiraMappedStatus, jiraTargetField, mapCustomFieldsFreshToJira } from './fieldMappers.js';
import { isActiveMapping, isJiraStatusField } from './fieldMapping.js';
import { jiraStatusLeftUnsynced } from './statusHold.js';
import { hasConditions, ruleForRecord, traceMappingConditions } from './mappingCondition.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters, traceTriggerFilters } from './triggerFilters.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { buildFreshBaseline, buildJiraBaseline, calculateChecksum, changedMappingSignatureKeys, comparedSignatures, completeJiraBaseline, firstFieldChange, jiraFieldMatches, jiraFieldRoot, jiraStatusCategory, jiraTargetSnapshot, keepValueMapping, mappingSignatures, recordJiraWrite, signaturesAfterRun, type SignatureRun, snapshotFieldChanges, startingSignatures, storedJiraDescription, valueMappingReplay, withValueMappings, type SnapshotFieldChange } from './linkSnapshots.js';
import { applyInitialJiraStatus, JiraTransitionUnavailableError, jiraTransitionHops, jiraTransitionOptions, transitionJiraIssue } from './jiraTransitions.js';
import { hasStatusRowsFor, resolveFreshStatusToJira } from './statusPriorityMapping.js';
import { inlineImageRegistry } from './attachmentSync.js';
import { jiraImagesHeldBy, registryTiedCopy } from './descriptionImageSync.js';
import { buildJiraDescriptionAdf, hasMediaSingle, tiedImagesAsPlaceholders } from './inlineMediaEmbedding.js';
import { transferredDescriptionImages, type InlineImageMedia } from './inlineImageService.js';
import { warnSwallowed, type SyncHandlerContext } from './handlerContext.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';
import { describeFieldTextDifference, describeTextDifference, isSecretFieldName, redactMappedSecretFields, traceFieldName, traceFieldValue, traceValue } from '../trace/traceValues.js';

/**
 * Writes decision lines to the run's debug trace, when there is one (Project Pitfalls §48): `write` runs only inside a
 * session, so nothing is built without one, and a failure to build a line never reaches the sync.
 */
function withTrace(write: (trace: TraceSession) => void): void {
  const trace = currentTrace();
  if (!trace) return;
  try { write(trace); } catch { /* A trace line is never worth failing or changing the run. */ }
}

/** Why the update writes a field (the change detection of an update with a Freshworks baseline). */
type FieldChangeReason = 'forced' | 'pending field' | 'mapping changed' | 'value changed' | 'Freshworks status changed since the path stopped';

/** Why an update does not move the Jira status. */
type JiraTransitionSkip = 'recovery' | 'unchanged' | 'unmapped' | 'attempted';

/**
 * Why an update does not move the Jira status, or undefined when it does: the update's status decision and the reason
 * its trace line names.
 */
function jiraTransitionSkip(skipRecoveryStatus: boolean, statusChanged: boolean, targetJiraStatus: string | undefined, attemptedStatus: string | undefined): JiraTransitionSkip | undefined {
  if (skipRecoveryStatus) return 'recovery';
  if (!statusChanged) return 'unchanged';
  // The post-create resume of this run already applied the creation's status (creation semantics, JFSHD-214).
  if (!targetJiraStatus) return attemptedStatus !== undefined ? 'attempted' : 'unmapped';
  if (targetJiraStatus === attemptedStatus) return 'attempted';
  return undefined;
}

/** Writes why an update does not move the Jira status to the debug trace. */
function traceNoJiraTransition(skip: JiraTransitionSkip, freshStatus: unknown, targetJiraStatus: string | undefined): void {
  withTrace(trace => {
    const reasons: Record<JiraTransitionSkip, string> = {
      recovery: 'creation recovery preserves the Jira status',
      unchanged: 'the Freshworks status did not change since the last sync',
      unmapped: `no Jira status is mapped for Freshworks status ${String(freshStatus)}`,
      attempted: 'already attempted in this run'
    };
    trace.info(`No Jira transition: ${reasons[skip]}`, { freshStatus, targetJiraStatus });
  });
}

/**
 * A field that differs from the baseline as a trace line shows it: compact values, a description by its difference.
 * The values of a field whose name, or the other side of a field mapping that names it, is a credential name show as
 * `[redacted]` (`traceFieldName`, `traceFieldValue`), a description filled from such a field too.
 */
function traceFieldChange(change: SnapshotFieldChange, mappings: readonly FieldMapping[]): Record<string, unknown> {
  const name = traceFieldName(change.field, mappings);
  if ((change.field === 'description' || change.field.endsWith('.description')) && !isSecretFieldName(name)) {
    return { field: change.field, ...describeTextDifference(String(change.previous ?? ''), String(change.current ?? '')) };
  }
  return { field: change.field, previous: traceFieldValue(name, change.previous), current: traceFieldValue(name, change.current) };
}

/** Reads the issue back after a write; a failure only means the written value stays the baseline. */
async function readBackJiraIssue(jiraClient: JiraClient, jiraKey: string): Promise<JiraIssue | undefined> {
  if (typeof jiraClient.getIssue !== 'function') return undefined;
  try { return await jiraClient.getIssue(jiraKey); } catch (error) { warnSwallowed('Reading back Jira issue after update', jiraKey, error); return undefined; }
}

/**
 * Records the status a Jira transition chain reached before it stopped as the Jira baseline (the readback gives
 * its category; without one the category is cleared), so the next Jira -> Freshworks poll does not copy an
 * intermediate status to Freshworks. The Freshworks snapshot is not advanced, so a retry continues from there.
 * `pendingTarget`, the status the chain was moving to, marks it for the next run to finish (update path; a creation
 * keeps pendingPostCreate). `final`: no run finishes the chain (no transition leads on, JFSHD-214), so the reached
 * status is recorded like a completed move, leaving the Jira -> Freshworks mirrors of the status their old baseline
 * (refreshMirrors, Project Pitfalls §31) so they get it once.
 */
async function recordReachedJiraStatus(ctx: SyncHandlerContext, jiraClient: JiraClient, integration: IntegrationRule, link: SyncLink, hops: string[], pendingTarget?: string, final = false): Promise<void> {
  const observed = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
  recordJiraWrite(link, integration, {}, undefined, hops[hops.length - 1], observed, final);
  if (pendingTarget) link.metadata = { ...link.metadata, pendingJiraTransition: pendingTarget };
  ctx.db.saveSyncLink(link);
}

/**
 * Jira screen metadata through `read`; undefined when the screen could not be read, null when the client reads no
 * metadata at all (test doubles), which leaves the values as mapped without a log entry.
 */
async function readJiraFieldMeta(jiraClient: JiraClient, read: (client: JiraClient) => Promise<JiraFieldMetaMap | undefined>): Promise<JiraFieldMetaMap | null | undefined> {
  if (typeof jiraClient.getEditMeta !== 'function' || typeof jiraClient.getCreateFieldMeta !== 'function') return null;
  const meta = await read(jiraClient);
  return meta && Object.keys(meta).length ? meta : undefined;
}

/**
 * Logs mapped fields left out because Jira cannot accept their value, and fields sent as mapped because no screen
 * metadata could be read (JFSHD-106). Neither stops the other fields.
 */
function logJiraFieldShaping(ctx: SyncHandlerContext, event: FreshSyncEvent, integrationId: string, jiraKey: string | undefined, ticketId: number,
  action: 'CREATE_ISSUE' | 'UPDATE_ISSUE', skipped: Array<{ field: string; reason: string }>, meta: JiraFieldMetaMap | null | undefined, sent: Record<string, any>): void {
  const log = (message: string) => ctx.db.addLog({ id: crypto.randomUUID(), integrationId, jiraKey, freshId: ticketId,
    triggerSource: event.triggerSource || 'POLLING', action, status: 'SKIPPED', message });
  if (skipped.length > 0) log(describeSkippedJiraFields(skipped));
  const unshaped = Object.keys(sent).filter(key => key.startsWith('customfield_'));
  if (meta === undefined && unshaped.length > 0) {
    log(`Jira ${action === 'CREATE_ISSUE' ? 'create' : 'edit'} screen metadata could not be read; sent ${unshaped.join(', ')} without shaping them by field type`);
  }
}

export async function handleFreshEvent(ctx: SyncHandlerContext, event: FreshSyncEvent): Promise<boolean> {
  const clients = ctx.getClients(event.integrationId);
  if (!clients) throw new Error('Jira or Freshworks connection is missing');

  const { jiraClient, freshClient, jiraConnectionId, freshConnectionId } = clients;
  const jiraConfig = ctx.db.getJiraConnectionConfig(jiraConnectionId)!;

  if (!event.ticket) {
    currentTrace()?.warn('Nothing to sync: the event carries no Freshworks ticket', { triggerSource: event.triggerSource, integrationId: event.integrationId });
    return false;
  }
  let ticket: FreshTicket = event.ticket;
  const ticketId = ticket.id;
  if (!ticketId) {
    currentTrace()?.warn('Nothing to sync: the Freshworks ticket has no id', { triggerSource: event.triggerSource, integrationId: event.integrationId });
    return false;
  }
  traceHandlerStart(event, 'FRESH_TO_JIRA', { freshId: ticketId });
  currentTrace()?.phase('read');
  // The ticket is read before its lock is taken: see handleJiraEvent (Project Pitfalls §35).
  const readMark = ctx.lockMark();
  const eventLink = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  const eventLockKey = eventLink ? `link:${eventLink.id}` : `fresh:${freshConnectionId}:${ticketId}`;
  if (ctx.lockBusySince(eventLockKey, readMark)) throw new RecordBusyError(eventLockKey, ctx.lockBusyDetail?.(eventLockKey, readMark) ?? undefined);
  let fetchedTicket = false;
  if (event.triggerSource === 'MANUAL' || event.triggerSource === 'MIGRATION' || ticket.subject === undefined ||
      ticket.status === undefined || ticket.priority === undefined ||
      (ticket.description === undefined && ticket.description_text === undefined) || ticket.responder_id === undefined) {
    ticket = await freshClient.getTicket(ticketId);
    fetchedTicket = true;
  }
  const existingLink = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  // Freshworks still answers for a ticket in the trash. The pair has lost it like one that answers 404 (Project Pitfalls §14).
  if (existingLink && ticket.deleted === true) throw Object.assign(new Error(`Freshworks ticket #${ticketId} is in the trash`), { status: 404 });
  traceFreshSource(ticket, fetchedTicket, ruleMappingsForTrace(ctx, event.integrationId, existingLink?.integrationId));
  const lockKey = existingLink ? `link:${existingLink.id}` : `fresh:${freshConnectionId}:${ticketId}`;
  acquireRecordLocks(ctx, [lockKey], readMark);

  let acquiredLinkLockKey: string | undefined;
  let failedIntegrationId: string | undefined = event.integrationId;
  let failedJiraKey: string | undefined;
  try {
    currentTrace()?.phase('rule');
    const link = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
    traceLink(link, ruleMappingsForTrace(ctx, link?.integrationId ?? event.integrationId));
    let integration: IntegrationRule | null = null;

    if (link) {
      failedIntegrationId = link.integrationId;
      failedJiraKey = link.jiraIssueKey;
      if (event.integrationId && event.integrationId !== link.integrationId) {
        const reason = `Ticket #${ticketId} is already linked under another integration (${link.integrationId})`;
        if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: link.integrationId,
            freshId: ticketId,
            triggerSource: event.triggerSource,
            action: 'UPDATE_ISSUE',
            status: 'SKIPPED',
            message: `SKIPPED: Freshworks ticket #${ticketId}: ${reason}`
          });
        }
        reportDiagnostic(event, 'SKIPPED', reason);
        return false;
      }
      integration = ctx.db.getIntegration(link.integrationId);
    } else {
      const integrations = ctx.db.getAllIntegrations().filter(i => i.enabled && (!event.integrationId || i.id === event.integrationId));
      integration = integrations.find(i => matchesFreshNewItem(i, ticket)) || null;
    }
    // The revision the run uses, read with no await after the rule (a save cannot come between the two reads).
    if (integration) stampRunRuleVersion(ctx.db, integration.id);

    if (!integration || !integration.enabled || integration.direction === 'JIRA_TO_FRESH') {
      let reason = `No matching active integration rule found for Freshworks ticket #${ticketId}`;
      if (event.integrationId) {
        const rule = ctx.db.getIntegration(event.integrationId);
        if (rule) {
          const mismatch = freshRoutingMismatch(rule, ticket);
          if (mismatch) reason = mismatch;
          else if (!rule.enabled) reason = `Integration rule '${rule.name}' is disabled`;
        }
      }
      if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: event.integrationId,
          freshId: ticketId,
          triggerSource: event.triggerSource,
          action: 'UPDATE_ISSUE',
          status: 'SKIPPED',
          message: `SKIPPED: Freshworks ticket #${ticketId}: ${reason}`
        });
      }
      reportDiagnostic(event, 'SKIPPED', reason);
      return false;
    }

    // An unlinked record the operator excluded from re-creation (JFSHD-108).
    if (!link && ctx.db.isRecordIgnored(integration.id, 'FRESH', String(ticketId))) {
      const reason = `Freshworks ticket #${ticketId} was unlinked with re-creation suppressed for rule '${integration.name}'`;
      if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: integration.id,
          freshId: ticketId,
          triggerSource: event.triggerSource,
          action: 'UPDATE_ISSUE',
          status: 'SKIPPED',
          message: `SKIPPED: ${reason}`
        });
      }
      reportDiagnostic(event, 'SKIPPED', reason);
      return false;
    }

    const explicitRecoveryResume = event.triggerSource === 'MANUAL' && event.resumeCreationRecovery === true;
    const reviewRequired = link ? needsCreationRecoveryReview(ctx.db, link, freshConnectionId) : false;
    if (explicitRecoveryResume && (!link || !reviewRequired ||
        (event.resumeCreationRecoveryLinkId !== undefined && event.resumeCreationRecoveryLinkId !== link.id))) {
      reportDiagnostic(event, 'SKIPPED', 'Creation recovery resume no longer matches a link awaiting review');
      return false;
    }
    if (explicitRecoveryResume) event = { ...event, forceFieldSync: true };

    // Operating schedule check (weekends & business hours); before the recovery error, because the other direction's
    // recovery waits for the schedule too (JFSHD-207)
    assertWithinSchedule(integration, event.triggerSource);

    if (!explicitRecoveryResume && link?.metadata?.pendingCreationRecovery === 'JIRA_TO_FRESH') throw new Error(`Link ${link.id} is awaiting Jira creation recovery`);

    // Retry a creation-marker cleanup that failed earlier; before the checksum early return and the
    // conflict policies, which would otherwise skip it. Never fails the sync.
    if (link?.metadata?.pendingMarkerCleanup && !link.metadata.pendingJiraDescription && !link.metadata.pendingCreationRecovery && !reviewRequired) {
      await cleanupCreationMarker(ctx.db, link, jiraClient, freshClient);
    }

    // This run completes a Jira creation that was already sent and recovered (JFSHD-98): the ticket passed the
    // creation filters then, so the filters are not applied again, or the pending flag would never clear.
    // A pair in review is completed only by an explicit resume, so without one the filters still apply.
    const completesRecoveredCreation = link?.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA' && (!reviewRequired || explicitRecoveryResume);

    // Early trigger filter evaluation before sync
    currentTrace()?.phase('filters');
    if (integration.triggerFilters?.freshFilters) {
      const activeFilters = resolveActiveTriggerFilters(integration.triggerFilters.freshFilters, Boolean(link));
      const filtersMatched = activeFilters.length === 0 || matchesTriggerFilters(ticket, activeFilters, integration, Boolean(link));
      if (activeFilters.length > 0) traceTriggerFilters(ticket, integration.triggerFilters.freshFilters, integration, Boolean(link), filtersMatched, 'fresh');
      if (!filtersMatched) {
        const scope = link ? 'synced' : 'new';
        const filterSummary = describeTriggerFilters(activeFilters);
        if (completesRecoveredCreation) {
          ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey,
            freshId: ticketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED',
            message: `Trigger filters (${scope}) not applied: this run completes the recovered creation of Jira issue ${link.jiraIssueKey} from Freshworks ticket #${ticketId}, which no longer matches: ${filterSummary}` });
        } else {
          const reason = `Did not match trigger filter (${scope}): ${filterSummary}`;
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: integration.id,
            freshId: ticketId,
            triggerSource: event.triggerSource || 'POLLING',
            action: 'UPDATE_ISSUE',
            status: 'SKIPPED',
            message: `SKIPPED: Freshworks ticket #${ticketId} did not match trigger filters (${scope}): ${filterSummary}`
          });
          reportDiagnostic(event, 'SKIPPED', reason);
          return false;
        }
      }
    }

    // The same ticket linked, or being created, through another connection to the same Freshworks account (Project Pitfalls §18).
    if (!link && skipSameSiteRecord(ctx.db, event, integration.id, 'FRESH', freshConnectionId, String(ticketId))) return false;

    if (link && reviewRequired && !explicitRecoveryResume) {
      ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey,
        freshId: ticketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED',
        message: CREATION_RECOVERY_REVIEW_MESSAGE });
      reportDiagnostic(event, 'SKIPPED', CREATION_RECOVERY_REVIEW_MESSAGE);
      await ctx.syncFreshResources(ticket, link.jiraIssueKey, link.id, jiraClient, freshClient,
        { ...integration, subtaskSync: { ...integration.subtaskSync, enabled: false } }, event.triggerSource);
      return false;
    }

    // From here on the rule as it applies to this ticket: a field mapping whose condition it does not meet is off (JFSHD-95).
    integration = ruleForRecord(integration, 'FRESH_TO_JIRA', ticket);
    traceMappingConditions(integration, 'FRESH_TO_JIRA', ticket);

    currentTrace()?.phase('baseline');
    // Conflict policies govern field writes; comments and attachments still flow.
    let suppressFieldSync = Boolean(link && integration.conflictResolution === 'JIRA_WINS' && event.triggerSource !== 'MANUAL');
    if (suppressFieldSync) currentTrace()?.info('Field sync suppressed by the conflict policy JIRA_WINS: Jira is the source of truth for a linked pair', { conflictResolution: integration.conflictResolution, triggerSource: event.triggerSource });

    const rawSubject = ticket.subject || '';
    // Retain HTML in snapshots; compare/checksum its normalized supported structure.
    // Pending-creation detection needs the raw content; everything sent to Jira must be marker-free.
    const unstrippedDescription = ticket.description ?? ticket.description_text ?? '';
    const rawDescription = stripCreationMarkersHtml(unstrippedDescription);
    const descriptionState = normalizeDescription(rawDescription);
    const rawStatus = ticket.status;
    const { snapshot: currentFreshSnapshot, checksum: currentChecksum } = buildFreshBaseline(ticket, integration);

    // An unfinished creation whose readback failed: its Jira baseline is completed before anything below writes or compares
    // it, or the next Jira -> Freshworks run takes what Jira gave the issue for a change (JFSHD-217).
    const createdBaseline = link?.metadata?.jiraSnapshot;
    if (link && createdBaseline && createdBaseline.status === undefined && !explicitRecoveryResume && !link.metadata?.pendingCreationRecovery &&
        (link.metadata?.pendingPostCreate || link.metadata?.pendingJiraDescription)) {
      const issue = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
      if (issue) {
        link.metadata = { ...link.metadata, jiraSnapshot: completeJiraBaseline(createdBaseline, buildJiraBaseline(issue, integration).snapshot) };
        ctx.db.saveSyncLink(link);
      }
    }

    // Retry only the incomplete creation description. Do not let the timestamp
    // of our own Jira creation suppress the retry, or overwrite a later edit.
    if (link?.metadata?.pendingJiraDescription && !explicitRecoveryResume) {
      const pending = link.metadata.pendingJiraDescription;
      const descriptionMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === 'description');
      const permitted = integration.syncInlineImages !== false && (!descriptionMapping ||
        (descriptionMapping.direction !== 'JIRA_TO_FRESH' && descriptionMapping.syncOnUpdate !== false));
      let retryConflict = false;
      let repairedDescription = false;
      if (permitted) {
        const target = await jiraClient.getIssue(link.jiraIssueKey);
        const actualHash = calculateChecksum(normalizeDescription(adfToHtml(target.fields?.description)));
        if (actualHash !== pending.expectedHash) {
          retryConflict = true;
        } else {
          const mapped = mapCustomFieldsFreshToJira(integration, ticket, false);
          const value = descriptionMapping ? mapped.description : rawDescription;
          if (value === undefined) throw new Error(`Freshworks description source is unavailable for Jira ${link.jiraIssueKey}`);
          if (value !== undefined && value !== null && /<img\b/i.test(value)) {
            let result;
            let descriptionAdf;
            try {
              result = await ctx.inlineImageService.processFreshHtmlImagesForJira(value, link.jiraIssueKey, jiraClient, freshClient, inlineImageRegistry(ctx.db, link.id, integration.id, { freshId: ticketId, triggerSource: event.triggerSource || 'POLLING' }), ticket.attachments, { omitRejected: true });
              if (!result.downloadedCount && !result.omitted.length) throw new Error('No inline images transferred');
              const built = await buildJiraDescriptionAdf(result.transformedHtml, result.media, link.jiraIssueKey, jiraClient);
              if (hasMediaSingle(built)) descriptionAdf = built;
              await jiraClient.updateIssue(link.jiraIssueKey, {}, descriptionAdf ?? result.transformedHtml);
            } catch (cause) {
              // A rate limit stays recognisable, so the run is postponed, not failed (Project Pitfalls §20).
              if (classifySyncError(cause).category === 'RATE_LIMIT') throw cause;
              throw new Error(`Failed to transfer Freshworks description images for Jira ${link.jiraIssueKey}`, { cause });
            }
            // With media nodes the baseline is what Jira stored, which may differ from what was written.
            const stored = descriptionAdf
              ? storedJiraDescription(descriptionAdf, await readBackJiraIssue(jiraClient, link.jiraIssueKey))
              : descriptionToAdf(result.transformedHtml);
            link.metadata = { ...link.metadata, jiraSnapshot: { ...link.metadata.jiraSnapshot, description: adfToHtml(stored) },
              omittedDescriptionImages: result.omitted.length ? result.omitted : undefined,
              transferredDescriptionImages: transferredDescriptionImages(result.media) };
            repairedDescription = true;
          } else {
            // The source image was removed while recovery was pending.
            const cleared = value ?? '';
            await jiraClient.updateIssue(link.jiraIssueKey, {}, cleared);
            link.metadata = { ...link.metadata, jiraSnapshot: { ...link.metadata.jiraSnapshot, description: adfToHtml(descriptionToAdf(cleared)) } };
            repairedDescription = true;
          }
        }
      }
      if (repairedDescription && link.metadata?.freshSnapshot) {
        const snapshot = { ...link.metadata.freshSnapshot };
        if (descriptionMapping) snapshot.customFields = { ...snapshot.customFields, [descriptionMapping.freshField]: currentFreshSnapshot.customFields?.[descriptionMapping.freshField] };
        else snapshot.description = currentFreshSnapshot.description;
        link.metadata = { ...link.metadata, freshSnapshot: snapshot };
      }
      link.metadata = { ...link.metadata, pendingJiraDescription: undefined };
      ctx.db.saveSyncLink(link);
      if (retryConflict) {
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey, freshId: ticketId,
          triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED',
          message: 'Skipped description image recovery because the Jira description changed after creation' });
      }
      if (link.freshChecksum !== currentChecksum || link.metadata?.pendingPostCreate) ctx.db.enqueuePollingEntities(integration.id, 'FRESH_TO_JIRA', [ticketId]);
      return true;
    }

    const previousFreshUpdate = link?.metadata?.freshSnapshot?.updatedAt;
    let targetJiraIssue: JiraIssue | undefined;
    // A stale read (older than the baseline): its status is not the ticket's current one.
    const staleUpdate = Boolean(previousFreshUpdate && currentFreshSnapshot.updatedAt &&
      Date.parse(currentFreshSnapshot.updatedAt) < Date.parse(previousFreshUpdate));
    if (staleUpdate) {
      suppressFieldSync = true;
      currentTrace()?.info('Field sync suppressed as a stale update: the ticket is older than the one last synced', { ticketUpdatedAt: currentFreshSnapshot.updatedAt, lastSyncedFreshUpdate: previousFreshUpdate });
    }

    const freshMappingSignatures = mappingSignatures(integration, 'FRESH_TO_JIRA');
    const previousFreshMappings = comparedSignatures(link?.metadata?.freshMappingSignatures, freshMappingSignatures, integration, 'FRESH_TO_JIRA', currentFreshSnapshot);
    const freshMappingChanged = (key: string) => Boolean(previousFreshMappings && previousFreshMappings[key] !== freshMappingSignatures[key]);
    // A removed label/tag filter leaves no current key: changedMappingSignatureKeys checks it by name.
    const changedFreshMappingKeys = changedMappingSignatureKeys(previousFreshMappings, freshMappingSignatures);
    const freshConfigChanged = changedFreshMappingKeys.length > 0;
    if (freshConfigChanged) currentTrace()?.info(hasConditions(integration, 'FRESH_TO_JIRA') ? 'Mapping configuration, or the field rows whose condition is met, changed since the last sync' : 'Mapping configuration changed since the last sync', { keys: changedFreshMappingKeys });
    const activeJiraTargets = new Set([
      'summary',
      'priority',
      'assignee',
      ...integration.fieldMappings.filter(m => isActiveMapping(m, 'FRESH_TO_JIRA', false)).map(m => m.jiraField.replace(/^fields\./, ''))
    ]);
    const storedPendingJiraFields: string[] = link?.metadata?.pendingJiraFields || [];
    const storedFreshFields = link?.metadata?.freshSnapshot?.customFields;
    const initialStatusPending = Boolean(link?.metadata?.pendingPostCreate);
    const mappingRun: SignatureRun = {
      current: freshMappingSignatures, stored: link?.metadata?.freshMappingSignatures, compared: previousFreshMappings, forced: event.forceFieldSync,
      // A value or an initial status still pending from an earlier run never reached Jira.
      sourceChanged: mapping => storedPendingJiraFields.includes(jiraTargetField(mapping.jiraField)) || (initialStatusPending && jiraTargetField(mapping.jiraField) === 'status') ||
        JSON.stringify(storedFreshFields?.[mapping.freshField]) !== JSON.stringify(currentFreshSnapshot.customFields?.[mapping.freshField])
    };
    const pendingJiraFields: string[] = storedPendingJiraFields.filter((key: string) => activeJiraTargets.has(key));

    if (link && link.freshChecksum === currentChecksum && !freshConfigChanged && !pendingJiraFields.length && !event.forceFieldSync && !link.metadata?.pendingPostCreate &&
        !link.metadata?.pendingJiraTransition) {
      const trace = currentTrace();
      if (trace) {
        trace.info('Checksum unchanged: no field sync needed', {
          storedChecksum: link.freshChecksum, currentChecksum, configChanged: freshConfigChanged, forceFieldSync: Boolean(event.forceFieldSync),
          pendingJiraFields, pendingPostCreate: link.metadata?.pendingPostCreate, pendingJiraTransition: link.metadata?.pendingJiraTransition,
          comparedFields: [...new Set(['subject', 'description', 'status', 'priority', 'responder_id', ...Object.keys(currentFreshSnapshot.customFields || {})])],
          note: 'the checksum covers these fields only: an edit to any other field is not synced'
        });
        trace.hint('NO_CHANGE', 'Checksum unchanged');
      }
      // A link saved before the status, priority and assignee mappings were recorded gets them here (JFSHD-215, JFSHD-216): the
      // rows are the ones of the last sync here, so this records nothing a later edit of them should be compared with.
      const recordedSnapshot = link.metadata?.freshSnapshot;
      const mappedSnapshot = recordedSnapshot && withValueMappings('FRESH', recordedSnapshot, integration);
      // A condition that ended changes no mapped value, so it is recorded here (JFSHD-95), but never from an older read.
      const recordedSignatures = hasConditions(integration, 'FRESH_TO_JIRA') && !staleUpdate ? signaturesAfterRun(mappingRun, integration, 'FRESH_TO_JIRA')
        : link.metadata?.freshMappingSignatures ?? freshMappingSignatures;
      if (mappedSnapshot !== recordedSnapshot || !isDeepStrictEqual(recordedSignatures, link.metadata?.freshMappingSignatures)) {
        link.metadata = { ...link.metadata, freshMappingSignatures: recordedSignatures,
          ...(!previousFreshMappings ? { pendingJiraFields } : {}),
          ...(mappedSnapshot ? { freshSnapshot: mappedSnapshot } : {}) };
        ctx.db.saveSyncLink(link);
      }
      reportDiagnostic(event, 'SYNCED', `Already in sync (linked to Jira ${link.jiraIssueKey}, checksum unchanged)`);
      await ctx.syncFreshResources(ticket, link.jiraIssueKey, link.id, jiraClient, freshClient, integration, event.triggerSource);
      return true;
    }
    if (link) {
      withTrace(trace => {
        const previousSnapshot = link.metadata?.freshSnapshot;
        trace.info(link.freshChecksum !== currentChecksum ? 'Checksum changed' : 'Checksum unchanged: the fields are compared again', {
          storedChecksum: link.freshChecksum, currentChecksum,
          // Custom fields by JSON equality, as this handler's change detection compares them (a reordered list is a change).
          changedFields: previousSnapshot ? snapshotFieldChanges(previousSnapshot, currentFreshSnapshot, true, (a, b) => JSON.stringify(a) === JSON.stringify(b))
            .map(change => traceFieldChange(change, integration.fieldMappings)) : 'no Freshworks baseline on the link',
          configChanged: freshConfigChanged, forceFieldSync: Boolean(event.forceFieldSync), pendingJiraFields,
          pendingPostCreate: link.metadata?.pendingPostCreate, pendingJiraTransition: link.metadata?.pendingJiraTransition
        });
      });
    }

    // A Jira default status has no predictable name. Only complete changelog evidence
    // authorizes the deferred initial transition; a later status remains an inbound edit.
    let skipRecoveryStatus = false;
    if (link?.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA' && !explicitRecoveryResume) {
      let history: 'changed' | 'unchanged' | 'unknown' = 'unknown';
      // What the verdict rests on, for its trace line only.
      let historyEvidence: Record<string, unknown> | undefined;
      if (typeof jiraClient.getCreationStatusHistory === 'function') {
        const before = await jiraClient.getIssue(link.jiraIssueKey);
        history = await jiraClient.getCreationStatusHistory(link.jiraIssueKey);
        const changelogVerdict = history;
        let afterRead: JiraIssue | undefined;
        if (history === 'unchanged') {
          const after = afterRead = targetJiraIssue = await jiraClient.getIssue(link.jiraIssueKey);
          const beforeTime = Date.parse(before.fields?.updated || '');
          const afterTime = Date.parse(after.fields?.updated || '');
          const beforeStatus = before.fields?.status;
          const afterStatus = after.fields?.status;
          if (beforeStatus?.name && afterStatus?.name &&
              (beforeStatus.name !== afterStatus.name || beforeStatus.id !== afterStatus.id)) history = 'changed';
          else if (!Number.isFinite(beforeTime) || beforeTime !== afterTime || !afterStatus?.name) history = 'unknown';
        }
        withTrace(() => {
          const statusOf = (issue: JiraIssue | undefined) => issue && { status: issue.fields?.status?.name, statusId: issue.fields?.status?.id, updated: issue.fields?.updated };
          historyEvidence = { changelog: changelogVerdict, before: statusOf(before), after: statusOf(afterRead) ?? 'not read (the changelog decided)' };
        });
      }
      skipRecoveryStatus = history !== 'unchanged';
      withTrace(trace => trace.info(`Creation recovery status history: ${history}`, {
        hasStatusHistory: typeof jiraClient.getCreationStatusHistory === 'function',
        ...(historyEvidence ? { evidence: historyEvidence } : {}),
        meaning: history === 'unchanged' ? 'no status change after creation: the initial status is applied'
          : history === 'changed' ? 'the status changed after creation: the Jira status is preserved'
            : 'complete status history is unavailable: the status is skipped and the snapshot takes the Jira status'
      }));
      if (skipRecoveryStatus) {
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey,
          freshId: ticketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED',
          message: history === 'changed' ? 'Creation recovery preserved Jira status because a status change was detected after creation'
            : 'Creation recovery skipped Jira status because complete status history is unavailable' });
      }
      if (history === 'unknown') {
        // With no evidence of a status edit, keep it unchanged on both sides.
        // A later Jira transition will still differ from this pre-write baseline.
        const target = targetJiraIssue ??= await jiraClient.getIssue(link.jiraIssueKey);
        const snapshot = link.metadata.jiraSnapshot;
        if (snapshot && target.fields?.status?.name) {
          const customFields = { ...snapshot.customFields };
          const observed = extractJiraCustomFields(target.fields, integration.fieldMappings, target.key);
          for (const [key, value] of Object.entries(observed)) {
            if (isJiraStatusField(key)) customFields[key] = value;
          }
          link.metadata = { ...link.metadata, jiraSnapshot: withValueMappings('JIRA', { ...snapshot, status: target.fields.status.name,
            statusCategory: jiraStatusCategory(target.fields.status), customFields }, integration, ['status']) };
        }
      }
    }

    if (link && integration.conflictResolution === 'LAST_WINS' && event.triggerSource !== 'MANUAL') {
      const target = targetJiraIssue ??= await jiraClient.getIssue(link.jiraIssueKey);
      const sourceTime = Date.parse(currentFreshSnapshot.updatedAt || '');
      const targetTime = Date.parse(target.fields?.updated || '');
      if (Number.isFinite(sourceTime) && Number.isFinite(targetTime)) {
        const wasCreationRecovery = link.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA';
        const targetIsNewer = wasCreationRecovery ? targetTime >= sourceTime : targetTime > sourceTime;
        const previous = link.metadata?.jiraSnapshot;
        const targetSnapshot = jiraTargetSnapshot(target, integration, previous);
        if (wasCreationRecovery && previous) {
          // Only status has independent creation-history evidence. Other changes,
          // including a new assignee or mapped custom field, retain conflict protection.
          targetSnapshot.status = previous.status;
          targetSnapshot.customFields = Object.fromEntries(Object.entries(targetSnapshot.customFields || {}).filter(([key]) =>
            !isJiraStatusField(key)));
        }
        // The first synced field of the issue that changed since the last sync; read only when the issue is newer.
        const targetChange = targetIsNewer ? firstFieldChange(previous, targetSnapshot) : undefined;
        if (targetIsNewer && targetChange !== undefined) {
          suppressFieldSync = true;
          withTrace(trace => trace.info('Field sync suppressed by LAST_WINS: the Jira issue changed after the last sync and is newer', {
            freshUpdatedAt: currentFreshSnapshot.updatedAt, jiraUpdatedAt: target.fields?.updated, wasCreationRecovery,
            sourceTime: new Date(sourceTime).toISOString(), targetTime: new Date(targetTime).toISOString(), firstDifference: traceFieldChange(targetChange, integration.fieldMappings)
          }));
        } else {
          withTrace(trace => trace.info('LAST_WINS: no conflict', {
            reason: targetIsNewer ? 'the Jira issue is newer but its synced fields did not change since the last sync' : 'the Jira issue is not newer',
            sourceTime: new Date(sourceTime).toISOString(), targetTime: new Date(targetTime).toISOString(), wasCreationRecovery
          }));
        }
      } else {
        suppressFieldSync = true;
        currentTrace()?.info('Field sync suppressed by LAST_WINS: the timestamps cannot be compared', { freshUpdatedAt: currentFreshSnapshot.updatedAt, jiraUpdatedAt: target.fields?.updated });
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey, freshId: ticketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED', message: 'LAST_WINS freshness could not be compared: a timestamp is missing or invalid' });
      }
    }

    const isCreate = !link;
    currentTrace()?.phase('mapping');
    const resolved = await resolveFreshToJiraValues(integration, ticket, isCreate);
    const { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, statusMapping, mappedAssigneeAccountId, targetJiraPriority, targetJiraAssignee } = resolved;
    // An explicit creation-recovery resume of a creation whose initial status is still pending finishes that creation, so
    // its status keeps creation semantics, as the post-create resume does (JFSHD-214).
    const targetJiraStatus = link && explicitRecoveryResume && link.metadata?.pendingPostCreate && !statusMapping
      ? resolveFreshStatusToJira(rawStatus, integration, true) : resolved.targetJiraStatus;
    // The fields whose value Jira does not accept, and the status without a transition: left out, and not retried.
    const refusedJiraFields = new Set<string>();
    const undelivered = (mapping: FieldMapping) => refusedJiraFields.has(jiraTargetField(mapping.jiraField));

    if (!link) {
      // --- CREATE ISSUE IN JIRA ---
      currentTrace()?.phase('write');
      // The create screen shapes the mapped values (JFSHD-106). Read before the same-site check below: no await may
      // come between that check and the creation intent (Project Pitfalls §18).
      const createMeta = Object.keys(mappedCustomFields.custom).length > 0 || integration.jiraCustomFieldForTicketId
        ? await readJiraFieldMeta(jiraClient, client => client.getCreateFieldMeta(integration.jiraProjectKey, integration.jiraIssueType))
        : undefined;
      guardPendingCreationTarget(ctx.db, 'FRESH_TO_JIRA', unstrippedDescription);
      // Again with no await before createWithRecovery begins its intent: a concurrent creation through a same-site
      // connection (bulk migration, manual link) has begun its intent or saved its link by now (Project Pitfalls §18).
      if (skipSameSiteRecord(ctx.db, event, integration.id, 'FRESH', freshConnectionId, String(ticketId))) return false;
      let recoveredCreation = false;
      const built = buildFreshToJiraCreateInput(integration, ticketId, rawSubject, rawDescription, resolved, createMeta ?? undefined, freshClient.dateTimezone);
      const { createSummary, createFields } = built;
      built.skippedFields.forEach(({ field }) => refusedJiraFields.add(field));
      let description = built.description;

      // Set once the description images are written; the baseline is then what Jira stored.
      let storedDescription: any;
      const buildJiraSnapshot = (status: string | undefined, readBack?: JiraIssue, issueKey?: string): EntityFieldSnapshot => {
        const fields = readBack?.fields;
        const resolvedStatus = status !== undefined
          ? (fields?.status?.name && fields.status.name.toLowerCase() === status.toLowerCase() ? fields.status.name : status)
          : (!recoveredCreation ? fields?.status?.name : undefined);
        const writtenPriority = targetJiraPriority
          ? ('name' in targetJiraPriority ? targetJiraPriority.name : targetJiraPriority.id)
          : undefined;
        const priorityMatchesReadBack = Boolean(
          targetJiraPriority && fields?.priority && (
            'name' in targetJiraPriority
              ? fields.priority.name?.toLowerCase() === targetJiraPriority.name.toLowerCase()
              : String(fields.priority.id) === String(targetJiraPriority.id)
          )
        );
        const resolvedPriority = targetJiraPriority
          ? (priorityMatchesReadBack ? (fields!.priority!.name ?? writtenPriority) : writtenPriority)
          : (!recoveredCreation && fields && Object.hasOwn(fields, 'priority') ? (fields.priority?.name ?? '') : undefined);
        const resolvedAssignee = targetJiraAssignee !== undefined
          ? targetJiraAssignee?.accountId
          : (!recoveredCreation && fields && Object.hasOwn(fields, 'assignee') ? fields.assignee?.accountId : undefined);
        const resolvedDescription = storedDescription ?? (
          fields?.description !== undefined
            ? storedJiraDescription(descriptionToAdf(description), readBack)
            : descriptionToAdf(description)
        );
        const appliedCustom: Record<string, any> = {
          ...createFields,
          summary: createSummary,
          description: resolvedDescription,
          // The whole observed status, so a mapping that reads its id or category has a baseline too.
          ...(resolvedStatus !== undefined ? { status: fields?.status?.name === resolvedStatus ? fields.status : { name: resolvedStatus } } : {}),
          ...(resolvedPriority !== undefined ? { priority: { name: resolvedPriority } } : {}),
          ...(resolvedAssignee !== undefined ? { assignee: { accountId: resolvedAssignee } } : targetJiraAssignee !== undefined ? { assignee: targetJiraAssignee } : {})
        };
        if (fields) {
          for (const [key, expected] of Object.entries(createFields)) {
            if (!Object.hasOwn(fields, key)) continue;
            if (jiraFieldMatches(expected, fields[key])) appliedCustom[key] = fields[key];
          }
          // What Jira put into a field this creation left out because of a condition, such as a default, is no later edit (JFSHD-95).
          if (!recoveredCreation) for (const mapping of integration.fieldMappings.filter(m => m.conditionUnmet === 'FRESH_TO_JIRA')) {
            const key = jiraFieldRoot(mapping.jiraField);
            if (!Object.hasOwn(appliedCustom, key) && Object.hasOwn(fields, key)) appliedCustom[key] = fields[key];
          }
        }
        return withValueMappings('JIRA', {
          summary: createSummary,
          description: stripCreationMarkersHtml(adfToHtml(resolvedDescription)),
          status: resolvedStatus,
          priority: resolvedPriority,
          assignee: resolvedAssignee,
          customFields: extractJiraCustomFields(appliedCustom, integration.fieldMappings, readBack?.key ?? issueKey)
        }, integration);
      };

      let recoveredJiraSnapshot: EntityFieldSnapshot | undefined;
      // The number of fields the create sent, for the trace summary only.
      let sentCreateFields: number | undefined;
      const createdIssue = await createWithRecovery({
        db: ctx.db, direction: 'FRESH_TO_JIRA', sourceId: String(ticketId), sourceConnectionId: freshConnectionId, integrationId: integration.id,
        initialSnapshot: buildJiraSnapshot(undefined),
        onRecovered: (snapshot) => { recoveredCreation = true; recoveredJiraSnapshot = snapshot; },
        valid: (issue: JiraIssue) => Boolean(issue?.id && issue?.key),
        find: async marker => {
          const matches = await jiraClient.findCreationMarker(marker);
          for (const match of matches) {
            const candidate = await jiraClient.getIssue(match.key);
            if (candidate.fields?.project?.key !== integration.jiraProjectKey || candidate.fields?.issuetype?.name !== integration.jiraIssueType) {
              throw new Error(`Jira marker ${marker} is on an issue outside the configured project or issue type`);
            }
          }
          return matches;
        },
        create: marker => {
          description = `${description}<p>${marker}</p>`;
          const createInput: Parameters<JiraClient['createIssue']>[0] = {
        projectKey: integration.jiraProjectKey,
        issueType: integration.jiraIssueType,
        summary: createSummary,
        description,
        priorityName: !priorityMapping && targetJiraPriority && 'name' in targetJiraPriority ? targetJiraPriority.name : undefined,
        assigneeAccountId: mappedAssigneeAccountId,
        customFields: createFields
          };
          withTrace(trace => {
            trace.info('Creating Jira issue', { ...redactMappedSecretFields(createInput, integration.fieldMappings), customFields: redactMappedSecretFields(createInput.customFields, integration.fieldMappings) });
            sentCreateFields = Object.keys(createInput.customFields ?? {}).length +
              [createInput.summary, createInput.description, createInput.priorityName, createInput.assigneeAccountId].filter(value => value !== undefined).length;
          });
          return jiraClient.createIssue(createInput);
        }
      });

      // The marker remains in the target description until the link is durable.
      const creationMarker = ctx.db.getCreationIntent('FRESH_TO_JIRA', String(ticketId), freshConnectionId)!.marker;
      if (!description.includes(creationMarker)) description = `${description}<p>${creationMarker}</p>`;
      if (recoveredJiraSnapshot) {
        recoveredJiraSnapshot.customFields = { ...recoveredJiraSnapshot.customFields };
        for (const mapping of integration.fieldMappings) {
          if (isJiraIssueKeyField(mapping.jiraField)) recoveredJiraSnapshot.customFields[mapping.jiraField] = createdIssue.key;
        }
      }
      const pendingMarkerCleanup = { target: 'JIRA' as const, marker: creationMarker };

      const jiraKey = createdIssue.key;
      const createdTrace = currentTrace();
      if (createdTrace) {
        createdTrace.addRecord(jiraKey);
        createdTrace.setMeta({ jiraKey });
        createdTrace.info(recoveredCreation ? `Recovered Jira issue ${jiraKey}, created by an earlier attempt` : `Created Jira issue ${jiraKey}`, { key: jiraKey, id: createdIssue.id });
        if (!recoveredCreation && sentCreateFields !== undefined) createdTrace.count('fields.written', sentCreateFields);
      }
      const newLinkId = crypto.randomUUID();

      const creationDescriptionMapping = systemMapping('description');
      const pendingDescription = !recoveredCreation && integration.syncInlineImages !== false && /<img\b/i.test(description) &&
        (!creationDescriptionMapping || (creationDescriptionMapping.direction !== 'JIRA_TO_FRESH' && creationDescriptionMapping.syncOnCreate !== false));

      const newLinkLock = `link:${newLinkId}`;
      if (!ctx.acquireLock(newLinkLock)) throw new Error(`Sync already in progress for ${newLinkLock}`);
      acquiredLinkLockKey = newLinkLock;

      // Persist the pair before any subsequent remote calls so retries cannot create another issue.
      currentTrace()?.phase('link');
      ctx.db.saveSyncLink({
        id: newLinkId, integrationId: integration.id, jiraIssueId: createdIssue.id,
        jiraIssueKey: jiraKey, freshTicketId: ticketId, lastSyncedAt: new Date().toISOString(),
        jiraChecksum: undefined,
        freshChecksum: recoveredCreation ? undefined : currentChecksum,
        metadata: recoveredCreation ? {
          pendingCreationRecovery: 'FRESH_TO_JIRA',
          creationRecoveryNeedsReview: recoveredJiraSnapshot ? undefined : true,
          pendingPostCreate: targetJiraStatus ? true : undefined,
          pendingMarkerCleanup,
          freshMappingSignatures: signaturesAfterRun({ current: freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
          jiraMappingSignatures: startingSignatures(integration, 'JIRA_TO_FRESH', undefined),
          jiraSnapshot: recoveredJiraSnapshot
        } : {
          pendingMarkerCleanup,
          freshMappingSignatures: signaturesAfterRun({ current: freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
          jiraMappingSignatures: startingSignatures(integration, 'JIRA_TO_FRESH', undefined),
          freshSnapshot: currentFreshSnapshot,
          pendingPostCreate: targetJiraStatus ? true : undefined,
          jiraSnapshot: buildJiraSnapshot(undefined, undefined, jiraKey),
          pendingJiraDescription: pendingDescription ? { expectedHash: calculateChecksum(normalizeDescription(adfToHtml(descriptionToAdf(description)))) } : undefined
        }
      });

      // The issue as Jira created it (its default status, priority and assignee) is the Jira baseline until the steps below,
      // which can fail, are done: without it a Jira -> Freshworks run before the retry takes those values for a Jira change
      // and writes them over the ticket's (JFSHD-217, Project Pitfalls §30).
      let createdReadBack: JiraIssue | undefined;
      if (!recoveredCreation && (targetJiraStatus || pendingDescription)) {
        createdReadBack = await readBackJiraIssue(jiraClient, jiraKey);
        const saved = createdReadBack && ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
        if (saved) ctx.db.saveSyncLink({ ...saved, metadata: { ...saved.metadata, jiraMappingSignatures: startingSignatures(integration, 'JIRA_TO_FRESH', createdReadBack),
          jiraSnapshot: buildJiraSnapshot(undefined, createdReadBack, jiraKey) } });
      }

      // Linking steps: issue key field, remote link, Jira link field and pairing comment/note (JFSHD-108).
      await writeLinkArtifacts(ctx.db, jiraClient, freshClient, {
        integration, linkId: newLinkId, jiraKey, freshTicketId: ticketId, jiraBaseUrl: jiraConfig.baseUrl, remoteLinkStatus: rawStatus,
        issueKeyToFresh: true, jiraLinkToFresh: true, pairing: !recoveredCreation
      });

      // Process inline images in Fresh ticket description if present. This can fail and is resumed through
      // pendingJiraDescription, so it runs after the one-shot linking steps above, which are not resumed.
      let descReadBack: JiraIssue | undefined;
      let omittedDescriptionImages: string[] | undefined;
      let transferredImages: TransferredDescriptionImage[] | undefined;
      if (pendingDescription) {
        try {
          const imgResult = await ctx.inlineImageService.processFreshHtmlImagesForJira(
            description,
            jiraKey,
            jiraClient,
            freshClient,
            inlineImageRegistry(ctx.db, newLinkId, integration.id, { freshId: ticketId, triggerSource: event.triggerSource || 'POLLING' }),
            ticket.attachments,
            { omitRejected: true }
          );
          // An image that is neither transferred nor omitted (e.g. no src) keeps the creation pending.
          if (!imgResult.downloadedCount && !imgResult.omitted.length) throw new Error('No inline images transferred');
          if (imgResult.omitted.length) omittedDescriptionImages = imgResult.omitted;
          transferredImages = transferredDescriptionImages(imgResult.media);
          const built = await buildJiraDescriptionAdf(imgResult.transformedHtml, imgResult.media, jiraKey, jiraClient);
          if (hasMediaSingle(built)) storedDescription = built;
          await jiraClient.updateIssue(jiraKey, {}, storedDescription ?? imgResult.transformedHtml);
          description = imgResult.transformedHtml;
        } catch (cause) {
          // A rate limit stays recognisable, so the run is postponed, not failed (Project Pitfalls §20).
          if (classifySyncError(cause).category === 'RATE_LIMIT') throw cause;
          throw new Error(`Failed to transfer Freshworks description images for Jira ${jiraKey}`, { cause });
        }
        if (storedDescription) {
          descReadBack = await readBackJiraIssue(jiraClient, jiraKey);
          storedDescription = storedJiraDescription(storedDescription, descReadBack);
        }
        // Persist the updated description snapshot and clear pendingJiraDescription before
        // applyInitialJiraStatus so a transient transition failure does not trigger a false retry conflict.
        ctx.db.saveSyncLink({
          id: newLinkId,
          integrationId: integration.id,
          jiraIssueId: createdIssue.id,
          jiraIssueKey: jiraKey,
          freshTicketId: ticketId,
          jiraChecksum: undefined,
          freshChecksum: currentChecksum,
          lastSyncedAt: new Date().toISOString(),
          metadata: {
            pendingMarkerCleanup,
            freshMappingSignatures: signaturesAfterRun({ current: freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
            jiraMappingSignatures: startingSignatures(integration, 'JIRA_TO_FRESH', createdReadBack ?? descReadBack),
            freshSnapshot: currentFreshSnapshot,
            pendingPostCreate: targetJiraStatus ? true : undefined,
            jiraSnapshot: buildJiraSnapshot(undefined, createdReadBack ?? descReadBack, jiraKey),
            pendingJiraDescription: undefined,
            omittedDescriptionImages,
            transferredDescriptionImages: transferredImages
          }
        });
      }

      // Last post-create step: everything above is idempotent or non-fatal, so a retry only redoes this.
      let snapshotStatus = targetJiraStatus;
      let finalReadBack: JiraIssue | undefined = createdReadBack ?? descReadBack;
      if (!recoveredCreation && targetJiraStatus) {
        snapshotStatus = await applyInitialJiraStatus(ctx.db, jiraClient, integration, event, jiraKey, ticketId, targetJiraStatus, async hops => {
          // The saved link keeps pendingPostCreate, so the retry continues from the status reached.
          const saved = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
          if (saved) await recordReachedJiraStatus(ctx, jiraClient, integration, saved, hops);
        });
        if (String(snapshotStatus ?? '').toLowerCase() !== targetJiraStatus.toLowerCase()) refusedJiraFields.add('status');
        finalReadBack = await readBackJiraIssue(jiraClient, jiraKey) ?? createdReadBack;
      } else if (!recoveredCreation && !finalReadBack) {
        finalReadBack = await readBackJiraIssue(jiraClient, jiraKey);
      }

      ctx.db.saveSyncLink({
        id: newLinkId,
        integrationId: integration.id,
        jiraIssueId: createdIssue.id,
        jiraIssueKey: jiraKey,
        freshTicketId: ticketId,
        jiraChecksum: undefined,
        freshChecksum: recoveredCreation ? undefined : currentChecksum,
        lastSyncedAt: new Date().toISOString(),
        metadata: {
          pendingCreationRecovery: recoveredCreation ? 'FRESH_TO_JIRA' : undefined,
          creationRecoveryNeedsReview: recoveredCreation && !recoveredJiraSnapshot ? true : undefined,
          pendingPostCreate: recoveredCreation ? (targetJiraStatus ? true : undefined) : undefined,
          pendingMarkerCleanup,
          freshMappingSignatures: signaturesAfterRun({ current: freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
          jiraMappingSignatures: startingSignatures(integration, 'JIRA_TO_FRESH', finalReadBack),
          jiraSnapshot: recoveredCreation
            ? recoveredJiraSnapshot
            : buildJiraSnapshot(snapshotStatus, finalReadBack, jiraKey),
          freshSnapshot: recoveredCreation ? undefined : currentFreshSnapshot,
          // The workflow refused the initial status (SKIPPED, not retried): the ticket status stays unsynced on purpose,
          // so a forced write from Jira keeps it (JFSHD-214).
          // Also a code the rows leave alone with no 2-5 fallback (e.g. a custom status 6): the issue keeps its first status.
          unsyncedStatus: !recoveredCreation && !statusMapping && (targetJiraStatus !== undefined
            ? String(snapshotStatus ?? '').toLowerCase() !== targetJiraStatus.toLowerCase()
            : hasStatusRowsFor(integration, 'FRESH_TO_JIRA')) ? { side: 'FRESH', status: rawStatus as number } : undefined,
          omittedDescriptionImages,
          transferredDescriptionImages: transferredImages
        }
      });
      if (recoveredCreation) ctx.db.enqueuePollingEntities(integration.id, 'FRESH_TO_JIRA', [ticketId]);

      ctx.db.addLog({
        id: crypto.randomUUID(),
        integrationId: integration.id,
        jiraKey,
        freshId: ticketId,
        triggerSource: event.triggerSource || 'POLLING',
        action: 'CREATE_ISSUE',
        status: 'SUCCESS',
        message: `Created Jira issue ${jiraKey} from Freshworks ticket #${ticketId}`
      });
      // Once the issue exists, so a retried create does not name its skipped fields again.
      logJiraFieldShaping(ctx, event, integration.id, jiraKey, ticketId, 'CREATE_ISSUE', built.skippedFields, createMeta, createFields);
      reportDiagnostic(event, 'SYNCED', `Created Jira issue ${jiraKey} from Freshworks ticket #${ticketId}`);

      if (!recoveredCreation) await ctx.syncFreshResources(ticket, jiraKey, newLinkId, jiraClient, freshClient, integration, event.triggerSource);

      // Last, once the link is durable; a failure keeps pendingMarkerCleanup for the next run.
      // Recovered creation defers marker cleanup until after the follow-up LAST_WINS recovery check.
      if (!recoveredCreation) await cleanupCreationMarker(ctx.db, { jiraConnectionId, jiraKey }, jiraClient, freshClient);

    } else {
      // --- UPDATE ISSUE IN JIRA ---
      currentTrace()?.phase('write');
      const wasCreationRecovery = Boolean(link.metadata?.pendingCreationRecovery) || explicitRecoveryResume;
      let postCreateAttemptedStatus: string | undefined;
      if (link.metadata?.pendingPostCreate && !explicitRecoveryResume && !skipRecoveryStatus && !(wasCreationRecovery && suppressFieldSync)) {
        // Resume an interrupted creation: only the initial status transition remains. Conflict policies
        // do not apply to it, so it runs before (and independently of) the field update below.
        const createStatusMappingSpec = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', true, m => jiraTargetField(m.jiraField) === 'status');
        // The status the creation applies (creation semantics: no row still falls back for 2-5, JFSHD-214), not an update's.
        const createStatusMapping = createStatusMappingSpec ? jiraMappedStatus(mapCustomFieldsFreshToJira(integration, ticket, true).system.status)
          : statusMapping ? targetJiraStatus : resolveFreshStatusToJira(rawStatus, integration, true);
        postCreateAttemptedStatus = createStatusMapping;
        withTrace(trace => trace.info(createStatusMapping
          ? `Resuming the initial status after creation: "${createStatusMapping}"`
          : 'Resuming the initial status after creation: no initial status to apply', { mappedBy: createStatusMappingSpec ? 'field mapping' : 'status mappings' }));
        const resumedStatus = createStatusMapping
          ? await applyInitialJiraStatus(ctx.db, jiraClient, integration, event, link.jiraIssueKey, ticketId, createStatusMapping,
            hops => recordReachedJiraStatus(ctx, jiraClient, integration, link, hops))
          : link.metadata.jiraSnapshot?.status;
        const observed = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
        const observedStatus = observed?.fields?.status?.name;
        const statusMatches = resumedStatus !== undefined && observedStatus !== undefined && observedStatus.toLowerCase() === String(resumedStatus).toLowerCase();
        withTrace(trace => trace.info(`Initial status after creation: Jira shows "${observedStatus ?? 'unknown'}"`, {
          applied: resumedStatus, observedStatus, matched: statusMatches,
          snapshotStatus: statusMatches ? 'the status Jira shows' : 'the status applied (no readback confirmed it)'
        }));
        // Recorded like any status write, field mappings that read the Jira status included, so the next Jira -> Freshworks run
        // does not copy it back to the ticket (JFSHD-217).
        if (resumedStatus !== undefined) recordJiraWrite(link, integration, {}, undefined, statusMatches ? observedStatus : String(resumedStatus), observed, true);
        // As on a creation: an initial status the workflow refused leaves the ticket status unsynced on purpose (JFSHD-214).
        const refused = createStatusMapping !== undefined && String(resumedStatus ?? '').toLowerCase() !== createStatusMapping.toLowerCase();
        if (refused) refusedJiraFields.add('status');
        const initialRefused = !createStatusMappingSpec && refused;
        // The baseline takes the ticket status the marker names, so the Jira -> Freshworks hold engages also when a conflict
        // policy suppresses the rest of this run.
        const refusedFreshSnapshot = initialRefused && link.metadata.freshSnapshot
          ? withValueMappings('FRESH', { ...link.metadata.freshSnapshot, status: rawStatus }, integration, ['status']) : undefined;
        link.metadata = { ...link.metadata, pendingPostCreate: undefined,
          ...(initialRefused ? { unsyncedStatus: { side: 'FRESH' as const, status: rawStatus as number } } : {}),
          ...(refusedFreshSnapshot ? { freshSnapshot: refusedFreshSnapshot } : {}) };
        ctx.db.saveSyncLink(link);
      }
      const transitionSkipped = new Set<string>();
      const transitionUnmatched = new Set<string>();
      const transitionNotes = (): string =>
        (transitionSkipped.size ? `; transition fields not on the Jira transition screen: ${[...transitionSkipped].join(', ')}` : '') +
        (transitionUnmatched.size ? `; transition fields with a value the Jira transition screen does not allow: ${[...transitionUnmatched].join(', ')}` : '');
      // Why this run leaves the Jira status as it is although the ticket's status changed (JFSHD-214): no status row for the
      // Freshworks status, or no transition the workflow allows. Logged once, after the link is saved, so a retried run
      // does not repeat it.
      let statusLeftUnchanged: string | undefined;
      // Whether this run found the Jira status where the ticket maps it (moved there, or already there): the pair is in step.
      let statusInStep = false;
      // Whether the status decision under way comes from a real change of the ticket's status (also a resumed path or a full
      // sync), not from a forced run, a pending field or a status row edit: only such a skip records `unsyncedStatus`, so a
      // row edit's replay the other way is not held back by a skip the edit itself caused.
      let skipIsReal = true;
      let markUnsynced = false;
      // A Jira status a Jira -> Freshworks run deliberately left unsynced (JFSHD-214) is held while the issue still has it:
      // a forced run or a status row edit does not move it; a real change of the ticket's status still does.
      const unsynced = link.metadata?.unsyncedStatus;
      const jiraStatusKept = !explicitRecoveryResume && !statusMapping && jiraStatusLeftUnsynced(link, integration);
      // A marker of a side this rule no longer syncs from is dropped: nothing would clear it.
      const dropMarker = integration.direction === 'FRESH_TO_JIRA' && unsynced?.side === 'JIRA';
      if (jiraStatusKept) withTrace(trace => trace.info(`Jira status held: the issue keeps "${String(unsynced?.status)}", which a Jira → Freshworks run left unsynced; only a change of the ticket's status moves it`, { unsyncedStatus: unsynced }));
      const logStatusLeftUnchanged = () => {
        if (!statusLeftUnchanged) return;
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey, freshId: ticketId,
          triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED', message: statusLeftUnchanged });
      };
      // Only the status rows' decision is logged (a rule with Freshworks -> Jira rows, none for this code, JFSHD-214): a rule
      // without rows, or a field mapping that gives no Jira status, leaves the status alone silently, as before.
      const noStatusRow = () => !statusMapping && hasStatusRowsFor(integration, 'FRESH_TO_JIRA')
        ? `Jira status of ${link.jiraIssueKey} left unchanged: Freshworks status ${String(rawStatus)} of ticket #${ticketId} has no Freshworks → Jira row in the status matrix`
        : undefined;
      /**
       * Moves the issue into a mapped status with the rule's transition fields and paths; see recordReachedJiraStatus.
       * `skipped` when the workflow has no transition into it (JiraTransitionUnavailableError): retrying cannot help, so
       * the status is left where it is and the run goes on (JFSHD-214). A path that stopped part way records the status
       * it reached as the Jira baseline, without pendingJiraTransition; any other error after a hop marks the path for the
       * next run and is thrown.
       */
      const moveJiraStatus = async (status: string): Promise<'moved' | 'unchanged' | 'skipped'> => {
        try {
          const result = await transitionJiraIssue(jiraClient, link.jiraIssueKey, status, jiraTransitionOptions(integration, ticketId));
          result.skippedFields.forEach(field => transitionSkipped.add(field));
          result.unmatchedFields.forEach(field => transitionUnmatched.add(field));
          withTrace(trace => trace.info(`Jira transition to "${status}": ${result.moved ? 'moved' : 'already there'}`, {
            skippedFields: result.skippedFields, unmatchedFields: result.unmatchedFields
          }));
          return result.moved ? 'moved' : 'unchanged';
        } catch (error) {
          const hops = jiraTransitionHops(error);
          if (error instanceof JiraTransitionUnavailableError) {
            if (hops) await recordReachedJiraStatus(ctx, jiraClient, integration, link, hops, undefined, true);
            statusLeftUnchanged = `${error.message}; the Jira status stays "${error.currentStatus ?? 'unknown'}" (Freshworks ticket #${ticketId} status ${String(rawStatus)})`;
            markUnsynced = skipIsReal && !statusMapping;
            withTrace(trace => trace.info(`Jira status left at "${error.currentStatus ?? 'unknown'}": no transition into "${status}" is available, the other fields are still synced`,
              { target: status, current: error.currentStatus ?? null, hops: hops ?? [] }));
            refusedJiraFields.add('status');
            return 'skipped';
          }
          if (hops) await recordReachedJiraStatus(ctx, jiraClient, integration, link, hops, status);
          throw error;
        }
      };
      let resumedTransition = false;
      // The Freshworks snapshot still holds the status from before the path, so a status changed since is marked here.
      let freshStatusChangedSincePath = false;
      if (link.metadata?.pendingJiraTransition && !explicitRecoveryResume) {
        // Finish a transition chain that stopped part way, into the status the ticket maps to now (a ticket moved
        // meanwhile wins). Like the post-create resume, conflict policies do not apply to it. Without a mapped
        // status, when creation recovery preserves the Jira status, or when someone moved the issue away from the
        // status the chain reached (that change is Jira's to sync), the flag is only cleared.
        const reached = link.metadata.jiraSnapshot?.status;
        const currentStatus = reached ? (await readBackJiraIssue(jiraClient, link.jiraIssueKey))?.fields?.status?.name : undefined;
        const movedInJira = Boolean(reached && currentStatus && currentStatus.toLowerCase() !== String(reached).toLowerCase());
        const pendingTransition = link.metadata.pendingJiraTransition;
        const tracePath = (decision: 'finish' | 'freshChanged' | 'jiraWins' | 'policy' | 'cleared') => withTrace(trace => trace.info(`Unfinished Jira transition path to "${pendingTransition}"`, {
          reached, currentStatus, movedInJira, targetJiraStatus, skipRecoveryStatus, alreadyAttempted: postCreateAttemptedStatus,
          decision: {
            finish: `finish the path to "${targetJiraStatus}"`,
            freshChanged: 'Freshworks status changed since the path stopped: weighed by the conflict policy',
            jiraWins: 'LAST_WINS: the Jira move wins, no transition back',
            policy: `flag cleared only: ${event.triggerSource === 'MANUAL' ? 'a manual push' : integration.conflictResolution} may still write the Freshworks status`,
            cleared: 'flag cleared only'
          }[decision]
        }));
        if (!skipRecoveryStatus && !movedInJira && targetJiraStatus && targetJiraStatus !== postCreateAttemptedStatus) {
          tracePath('finish');
          const moved = await moveJiraStatus(targetJiraStatus);
          resumedTransition = moved === 'moved';
          statusInStep = moved !== 'skipped';
          if (moved !== 'skipped') recordJiraWrite(link, integration, {}, undefined, targetJiraStatus, await readBackJiraIssue(jiraClient, link.jiraIssueKey), true);
          // The status block below must not transition a second time.
          postCreateAttemptedStatus = targetJiraStatus;
        } else if (movedInJira && targetJiraStatus) {
          if (link.metadata.pendingJiraTransition.toLowerCase() !== targetJiraStatus.toLowerCase()) {
            // The Freshworks status changed after the path stopped: a change of its own, for the conflict policy to weigh.
            freshStatusChangedSincePath = true;
            tracePath('freshChanged');
          } else if (integration.conflictResolution === 'LAST_WINS' && event.triggerSource !== 'MANUAL') {
            // The ticket still maps to the status the path was writing, so the Jira move came later: under LAST_WINS
            // it wins, even when another, newer Freshworks edit lets this run update Jira. The status block below must
            // not move the issue back; the next Jira -> Freshworks run copies the Jira status. FRESH_WINS and a manual
            // push from Freshworks still write the Freshworks status.
            tracePath('jiraWins');
            postCreateAttemptedStatus = targetJiraStatus;
          } else {
            tracePath('policy');
          }
        } else {
          tracePath('cleared');
          // The ticket moved meanwhile to a code the rows leave alone: a real change left unsynced on purpose, recorded even
          // when a conflict policy suppresses the status block below (JFSHD-214).
          const noRow = !targetJiraStatus && !skipRecoveryStatus && String(link.metadata.freshSnapshot?.status) !== String(rawStatus) ? noStatusRow() : undefined;
          if (noRow) {
            statusLeftUnchanged = noRow;
            markUnsynced = true;
          }
        }
        link.metadata = { ...link.metadata, pendingJiraTransition: undefined };
        ctx.db.saveSyncLink(link);
      }
      if (!suppressFieldSync) {
        const prevFreshSnapshot = link.metadata?.freshSnapshot;
        // The fields of the decision line the write does not show, and why, collected only inside a trace session.
        const decision = currentTrace()
          ? { unchanged: [] as string[], excluded: [] as Array<{ field: string; reason: string }>, added: [] as Array<{ field: string; reason: string }> }
          : undefined;
        const traceExcluded = (field: string, reason: string, data?: Record<string, unknown>) => withTrace(trace => {
          trace.debug(`Excluded from the update: ${field}`, { reason, ...data });
          decision?.excluded.push({ field, reason });
        });
        withTrace(() => {
          for (const key of storedPendingJiraFields) {
            if (!pendingJiraFields.includes(key)) traceExcluded(key, 'pending from an earlier run, but no longer mapped from Freshworks on update');
          }
        });
        const fieldsToUpdate: Record<string, any> = {};
        let descToUpdate: string | undefined = undefined;
        let statusUpdated = false;
        const summaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => ['summary', 'title'].includes(m.jiraField.replace(/^fields\./, '')));
        const descriptionMapping = systemMapping('description');
        const summary = freshToJiraUpdateSummary(integration, summaryMapping, mappedCustomFields, rawSubject, link.jiraIssueKey);
        const mappedDescription = descriptionMapping ? mappedCustomFields.description : rawDescription;
        const description = mappedDescription === null ? '' : mappedDescription;

        if (!prevFreshSnapshot) {
          // Full sync baseline fallback
          currentTrace()?.info('No Freshworks baseline on the link: every mapped field is written');
          Object.assign(fieldsToUpdate, mappedCustomFields.custom || {});
          if (summary !== undefined) fieldsToUpdate.summary = summary;
          if (targetJiraPriority !== undefined) fieldsToUpdate.priority = targetJiraPriority;
          if (targetJiraAssignee !== undefined) fieldsToUpdate.assignee = targetJiraAssignee;
          descToUpdate = description;

          const transitionSkip = jiraTransitionSkip(skipRecoveryStatus, !jiraStatusKept, targetJiraStatus, postCreateAttemptedStatus);
          if (transitionSkip === undefined && targetJiraStatus) {
            const moved = await moveJiraStatus(targetJiraStatus);
            statusUpdated = moved === 'moved';
            statusInStep = moved !== 'skipped';
          } else if (transitionSkip !== undefined) {
            traceNoJiraTransition(transitionSkip, rawStatus, targetJiraStatus);
            if (transitionSkip === 'unmapped') {
              statusLeftUnchanged = noStatusRow();
              markUnsynced = skipIsReal && !statusMapping && Boolean(statusLeftUnchanged);
            }
          }
        } else {
          // Property-by-property comparison (JiraArtifactsComparator pattern)
          const mappingSourceChanged = (mapping: FieldMapping) => {
            const key = mapping.freshField;
            const previous = Object.hasOwn(prevFreshSnapshot.customFields || {}, key) ? prevFreshSnapshot.customFields![key] : (key === 'subject' || key === 'title' ? prevFreshSnapshot.summary : key === 'description' ? normalizeDescription(prevFreshSnapshot.description) : undefined);
            return JSON.stringify(previous) !== JSON.stringify(currentFreshSnapshot.customFields?.[key]);
          };
          /**
           * Why a system field is written, or undefined: forced, a status changed since an unfinished path, a pending
           * field, then a mapped field's source value and mapping signature, or an unmapped field's rows (only when they map
           * the recorded value differently, JFSHD-215 and JFSHD-216) and snapshot value, in this order.
           */
          const changeReason = (check: { pending?: string; sincePath?: boolean; mapping?: FieldMapping; replay?: boolean; valueChanged: () => boolean }): FieldChangeReason | undefined => {
            if (event.forceFieldSync) return 'forced';
            if (check.sincePath) return 'Freshworks status changed since the path stopped';
            if (check.pending !== undefined && pendingJiraFields.includes(check.pending)) return 'pending field';
            if (check.mapping) {
              if (mappingSourceChanged(check.mapping)) return 'value changed';
              return freshMappingChanged(check.mapping.jiraField) ? 'mapping changed' : undefined;
            }
            if (check.replay) return 'mapping changed';
            return check.valueChanged() ? 'value changed' : undefined;
          };
          const subjectWhy = changeReason({ pending: 'summary', mapping: summaryMapping, valueChanged: () => prevFreshSnapshot.summary !== currentFreshSnapshot.summary });
          const descWhy = changeReason({ mapping: descriptionMapping, valueChanged: () => normalizeDescription(prevFreshSnapshot.description) !== descriptionState });
          // An edit of the status rows, the priority rows or the user mappings re-sends a value only when a row now maps the
          // recorded Freshworks value to something else than it was last sent with (JFSHD-215, JFSHD-216).
          const statusReplay = valueMappingReplay('status', 'FRESH', prevFreshSnapshot, integration, freshMappingChanged('@status'));
          const statusWhy = jiraStatusKept
            // Held: only a real change of the ticket's status (not a forced run, a pending field or a row edit) moves it.
            ? (freshStatusChangedSincePath ? 'Freshworks status changed since the path stopped' : prevFreshSnapshot.status !== currentFreshSnapshot.status ? 'value changed' : undefined)
            : changeReason({ sincePath: freshStatusChangedSincePath, mapping: statusMapping, replay: statusReplay.replay, valueChanged: () => prevFreshSnapshot.status !== currentFreshSnapshot.status });
          const priorityReplay = valueMappingReplay('priority', 'FRESH', prevFreshSnapshot, integration, freshMappingChanged('@priority'));
          const assigneeReplay = valueMappingReplay('assignee', 'FRESH', prevFreshSnapshot, integration, freshMappingChanged('@assignee'));
          const priorityWhy = changeReason({ pending: 'priority', mapping: priorityMapping, replay: priorityReplay.replay, valueChanged: () => prevFreshSnapshot.priority !== currentFreshSnapshot.priority });
          const assigneeWhy = changeReason({ pending: 'assignee', mapping: assigneeMapping, replay: assigneeReplay.replay, valueChanged: () => prevFreshSnapshot.assignee !== currentFreshSnapshot.assignee });
          const subjectChanged = subjectWhy !== undefined;
          const descChanged = descWhy !== undefined;
          const statusChanged = statusWhy !== undefined;
          const priorityChanged = priorityWhy !== undefined;
          const assigneeChanged = assigneeWhy !== undefined;
          // A status without a row next to other rows is not sent, also in a forced run; a resume of this run may have sent one.
          if ((!statusChanged || targetJiraStatus === undefined) && postCreateAttemptedStatus === undefined) keepValueMapping('status', 'FRESH', prevFreshSnapshot, currentFreshSnapshot, integration);
          if (!priorityChanged) keepValueMapping('priority', 'FRESH', prevFreshSnapshot, currentFreshSnapshot, integration);
          if (!assigneeChanged) keepValueMapping('assignee', 'FRESH', prevFreshSnapshot, currentFreshSnapshot, integration);
          withTrace(trace => {
            const values = (mapping: FieldMapping | undefined, field: 'summary' | 'status' | 'priority' | 'assignee') => {
              if (!mapping) return { previous: traceValue(prevFreshSnapshot[field]), current: traceValue(currentFreshSnapshot[field]) };
              const name = traceFieldName(mapping.freshField, [mapping]);
              return { freshField: mapping.freshField, previous: traceFieldValue(name, prevFreshSnapshot.customFields?.[mapping.freshField]), current: traceFieldValue(name, currentFreshSnapshot.customFields?.[mapping.freshField]) };
            };
            const replayRows = (decision: typeof priorityReplay) => ({ rows: decision.reason, recordedMapping: decision.recorded ?? null, currentMapping: decision.current ?? null });
            const detected: Array<[string, FieldChangeReason | undefined, () => Record<string, unknown>]> = [
              ['summary', subjectWhy, () => values(summaryMapping, 'summary')],
              ['description', descWhy, () => descriptionMapping
                ? { freshField: descriptionMapping.freshField, ...describeFieldTextDifference(descriptionMapping.freshField, String(prevFreshSnapshot.customFields?.[descriptionMapping.freshField] ?? ''), String(currentFreshSnapshot.customFields?.[descriptionMapping.freshField] ?? ''), [descriptionMapping]) }
                : { ...describeTextDifference(normalizeDescription(prevFreshSnapshot.description), descriptionState) }],
              ['status', statusWhy, () => ({ ...values(statusMapping, 'status'),
                ...(statusWhy === 'mapping changed' && !statusMapping ? { statusRows: statusReplay.reason, recordedMapping: statusReplay.recorded ?? null, currentMapping: statusReplay.current ?? null } : {}) })],
              ['priority', priorityWhy, () => ({ ...values(priorityMapping, 'priority'), ...(priorityWhy === 'mapping changed' && !priorityMapping ? replayRows(priorityReplay) : {}) })],
              ['assignee', assigneeWhy, () => ({ ...values(assigneeMapping, 'assignee'), ...(assigneeWhy === 'mapping changed' && !assigneeMapping ? replayRows(assigneeReplay) : {}) })]
            ];
            for (const [field, why, data] of detected) if (why !== undefined) trace.debug(`Change detection: ${field} changed`, { ...data(), why });
            if (statusWhy === undefined && !statusMapping && (statusReplay.reason === 'same mapping' || statusReplay.reason === 'no row')) {
              trace.debug(`Status rows changed, but ${statusReplay.reason === 'no row' ? `none maps Freshworks status ${String(prevFreshSnapshot.status)} now`
                : `they still map Freshworks status ${String(prevFreshSnapshot.status)} to Jira status ${JSON.stringify(statusReplay.current?.to)}`}: the status is not sent again`,
                { recordedMapping: statusReplay.recorded, currentMapping: statusReplay.current });
            }
            for (const [field, why, mapping, decision] of [['priority', priorityWhy, priorityMapping, priorityReplay], ['assignee', assigneeWhy, assigneeMapping, assigneeReplay]] as const) {
              if (why === undefined && !mapping && decision.reason !== 'rows unchanged') {
                trace.debug(`The ${field} mappings changed, but no ${field === 'assignee' ? 'user mapping' : 'row'} maps the recorded Freshworks ${field} differently: the ${field} is not sent again`, replayRows(decision));
              }
            }
          });

          if (subjectChanged && summary !== undefined) {
            fieldsToUpdate.summary = summary;
          }
          if (descChanged && description !== undefined) {
            descToUpdate = description;
          }
          if (priorityChanged && targetJiraPriority !== undefined) {
            fieldsToUpdate.priority = targetJiraPriority;
          }
          if (assigneeChanged && targetJiraAssignee !== undefined) {
            fieldsToUpdate.assignee = targetJiraAssignee;
          }
          // By the values, as Jira -> Freshworks does: a forced run or a row edit that comes with a real change still records it.
          skipIsReal = freshStatusChangedSincePath || prevFreshSnapshot.status !== currentFreshSnapshot.status;
          const transitionSkip = jiraTransitionSkip(skipRecoveryStatus, statusChanged, targetJiraStatus, postCreateAttemptedStatus);
          if (transitionSkip === undefined && targetJiraStatus) {
            const moved = await moveJiraStatus(targetJiraStatus);
            statusUpdated = moved === 'moved';
            statusInStep = moved !== 'skipped';
          } else if (transitionSkip !== undefined) {
            traceNoJiraTransition(transitionSkip, rawStatus, targetJiraStatus);
            if (transitionSkip === 'unmapped') {
              statusLeftUnchanged = noStatusRow();
              markUnsynced = skipIsReal && !statusMapping && Boolean(statusLeftUnchanged);
            }
          }
          withTrace(() => {
            const outcomes: Array<[string, FieldChangeReason | undefined, boolean]> = [
              ['summary', subjectWhy, Object.hasOwn(fieldsToUpdate, 'summary')], ['description', descWhy, descToUpdate !== undefined],
              ['priority', priorityWhy, Object.hasOwn(fieldsToUpdate, 'priority')], ['assignee', assigneeWhy, Object.hasOwn(fieldsToUpdate, 'assignee')]
            ];
            for (const [field, why, written] of outcomes) {
              if (why === undefined) decision?.unchanged.push(field);
              else if (!written) traceExcluded(field, 'changed, but no value is mapped for it');
            }
          });

          // Custom fields diffing
          if (mappedCustomFields.custom && Object.keys(mappedCustomFields.custom).length > 0) {
            for (const [jiraKey, jiraVal] of Object.entries(mappedCustomFields.custom)) {
              const mapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === jiraKey);
              const freshFieldKey = mapping?.freshField;
              // Why the field is written, or undefined: the first of these that holds, in this order.
              const why: FieldChangeReason | 'no Freshworks source field' | undefined =
                event.forceFieldSync ? 'forced'
                  : pendingJiraFields.includes(jiraKey) ? 'pending field'
                    : (mapping && freshMappingChanged(mapping.jiraField)) ? 'mapping changed'
                      : !freshFieldKey ? 'no Freshworks source field'
                        : (mapping && isLabelTagMapping(mapping) && freshMappingChanged('@labelTagFilter')) ? 'mapping changed'
                          : JSON.stringify(prevFreshSnapshot.customFields?.[freshFieldKey]) !==
                            JSON.stringify(currentFreshSnapshot.customFields?.[freshFieldKey]) ? 'value changed'
                            : undefined;
              if (why !== undefined) {
                fieldsToUpdate[jiraKey] = jiraVal;
              }
              withTrace(trace => {
                if (why === undefined) decision?.unchanged.push(jiraKey);
                else {
                  const name = traceFieldName(freshFieldKey ?? jiraKey, mapping ? [mapping] : []);
                  trace.debug(`Change detection: ${jiraKey} changed`, {
                    freshField: freshFieldKey, previous: traceFieldValue(name, freshFieldKey ? prevFreshSnapshot.customFields?.[freshFieldKey] : undefined),
                    current: traceFieldValue(name, freshFieldKey ? currentFreshSnapshot.customFields?.[freshFieldKey] : undefined), why, rule: 'JSON equality'
                  });
                }
              });
            }
          }
        }

        // Tags -> labels: only the tags added or removed since the last sync change the issue's current labels, so labels
        // that never came from Freshworks stay; without a usable baseline (or after an unwritten change) nothing is
        // removed (JFSHD-110). Nothing in this run writes labels before this point, so an issue already read is current.
        const labelsMapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === 'labels');
        let labelsDelta: Omit<Parameters<typeof mergeLabelTags>[0], 'target'> | undefined;
        let labelsAlreadyMatched = false;
        if (fieldsToUpdate.labels !== undefined && labelsMapping && isLabelTagMapping(labelsMapping)) {
          const unionOnly = !prevFreshSnapshot || event.forceFieldSync || pendingJiraFields.includes('labels') ||
            freshMappingChanged(labelsMapping.jiraField) || freshMappingChanged('@labelTagFilter');
          const target = targetJiraIssue ??= await jiraClient.getIssue(link.jiraIssueKey);
          labelsDelta = {
            mapping: labelsMapping, direction: 'FRESH_TO_JIRA', filter: integration.labelTagFilter,
            source: currentFreshSnapshot.customFields?.[labelsMapping.freshField],
            base: unionOnly ? undefined : prevFreshSnapshot.customFields?.[labelsMapping.freshField]
          };
          const merged = mergeLabelTags({ ...labelsDelta, target: target.fields?.labels });
          labelsAlreadyMatched = sameLabelTagSet(merged, target.fields?.labels);
          if (labelsAlreadyMatched) delete fieldsToUpdate.labels;
          else fieldsToUpdate.labels = merged;
          if (labelsAlreadyMatched) withTrace(() => traceExcluded('labels', 'merging the tag changes into the Jira labels makes no difference', { labels: traceValue(target.fields?.labels) }));
        }

        if (statusUpdated) {
          let observed: JiraIssue | undefined;
          try { observed = await jiraClient.getIssue(link.jiraIssueKey); } catch (error) { warnSwallowed('Reading back Jira issue after update', link.jiraIssueKey, error); }
          recordJiraWrite(link, integration, {}, undefined, targetJiraStatus, observed, true);
          ctx.db.saveSyncLink(link);
        }

        if (integration.jiraCustomFieldForTicketId && !fieldsToUpdate[integration.jiraCustomFieldForTicketId]) {
          try {
            // Nothing in this run writes that field before this point, so an issue already read is current for it.
            const issueData = targetJiraIssue ??= await jiraClient.getIssue(link.jiraIssueKey);
            if (!issueData?.fields?.[integration.jiraCustomFieldForTicketId]) {
              fieldsToUpdate[integration.jiraCustomFieldForTicketId] = String(ticketId);
              const ticketIdField = integration.jiraCustomFieldForTicketId;
              withTrace(trace => {
                const reason = 'the Jira issue holds no Freshworks ticket id yet';
                trace.debug(`Added to the update: ${ticketIdField}`, { reason, value: traceFieldValue(ticketIdField, String(ticketId)) });
                decision?.added.push({ field: ticketIdField, reason });
              });
            }
          } catch (error) { warnSwallowed('Reading Jira issue to check the ticket-id custom field', link.jiraIssueKey, error); }
        }

        // Mapped values (and the ticket-id field) shaped by the issue's edit screen schema (JFSHD-106).
        const shapedKeys = [...Object.keys(mappedCustomFields.custom || {}), integration.jiraCustomFieldForTicketId]
          .filter((key): key is string => Boolean(key) && Object.hasOwn(fieldsToUpdate, key!));
        // Logged after the write and its baseline, so a retried run does not repeat the entry.
        let logShaping = () => {};
        if (shapedKeys.length > 0) {
          const editMeta = await readJiraFieldMeta(jiraClient, client => client.getEditMeta(link!.jiraIssueKey));
          const shaped = shapeFreshToJiraFields(integration, Object.fromEntries(shapedKeys.map(key => [key, fieldsToUpdate[key]])), editMeta ?? undefined, freshClient.dateTimezone);
          for (const key of shapedKeys) delete fieldsToUpdate[key];
          Object.assign(fieldsToUpdate, shaped.fields);
          shaped.skipped.forEach(({ field }) => refusedJiraFields.add(field));
          withTrace(() => {
            // A skip reason names the refused value: withheld for a field with a credential name (or mapped from one).
            for (const skipped of shaped.skipped) {
              traceExcluded(skipped.field, isSecretFieldName(traceFieldName(skipped.field, integration.fieldMappings))
                ? 'the Jira field does not accept the value ([redacted])' : skipped.reason);
            }
          });
          logShaping = () => logJiraFieldShaping(ctx, event, integration.id, link!.jiraIssueKey, ticketId, 'UPDATE_ISSUE', shaped.skipped, editMeta, shaped.fields);
        }

        // Pre-flight edit screen validation against /editmeta (Part 11)
        const { validFields, droppedFields } = Object.keys(fieldsToUpdate).length > 0
          ? await jiraClient.validateFieldsAgainstEditMeta(link.jiraIssueKey, fieldsToUpdate)
          : { validFields: {}, droppedFields: [] as string[] };

        if (droppedFields.length > 0) {
          withTrace(trace => {
            // A dropped field is stored as pending and sent again by every later run: only a newly dropped one is a WARN
            // (which keeps every DEBUG line of the run), one already pending at the start of the run is INFO.
            const kept = Object.keys(validFields);
            const newlyDropped = droppedFields.filter(field => !storedPendingJiraFields.includes(field));
            const stillDropped = droppedFields.filter(field => storedPendingJiraFields.includes(field));
            if (newlyDropped.length) trace.warn(`Jira edit screen validation dropped fields not on the screen: [${newlyDropped.join(', ')}]`, { dropped: newlyDropped, kept });
            if (stillDropped.length) trace.info(`Jira edit screen validation still drops fields pending from an earlier run: [${stillDropped.join(', ')}]`, { dropped: stillDropped, kept });
            decision?.excluded.push(...newlyDropped.map(field => ({ field, reason: 'not on the Jira edit screen' })),
              ...stillDropped.map(field => ({ field, reason: 'still not on the Jira edit screen (pending from an earlier run)' })));
          });
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: integration.id,
            jiraKey: link.jiraIssueKey,
            freshId: ticketId,
            triggerSource: event.triggerSource || 'POLLING',
            action: 'UPDATE_ISSUE',
            status: 'SKIPPED',
            message: `Editmeta validation: dropped ${droppedFields.length} field(s) not on Jira edit screen: ${droppedFields.join(', ')}`
          });
        }

        let descReadTarget: JiraIssue | undefined;
        // For the decision line: a description the change detection chose that this run then finds already in Jira.
        const descriptionChosen = descToUpdate !== undefined;
        let heldBy: string | null = null;
        if (descToUpdate !== undefined) {
          const target = descReadTarget = targetJiraIssue ?? await jiraClient.getIssue(link.jiraIssueKey);
          const expected = adfToHtml(descriptionToAdf(descToUpdate));
          if (!(integration.syncInlineImages !== false && /<img\b/i.test(descToUpdate)) &&
              normalizeDescription(adfToHtml(target.fields?.description)) === normalizeDescription(expected)) {
            descToUpdate = undefined;
            withTrace(trace => trace.debug('Description not written to Jira: Jira already holds the same description (equal after rendering)'));
          } else if (typeof descToUpdate === 'string' && (heldBy = jiraImagesHeldBy(ctx.db, link, target, ticket, descToUpdate)) !== null) {
            // Jira already holds each image as its copy: images off would write each <img> as text over its media node
            // (JFSHD-105), images on a Jira image the transfer embedded in Freshworks as `[Image omitted]` (JFSHD-104).
            descToUpdate = undefined;
            withTrace(trace => trace.debug(`Description not written to Jira (jiraHoldsTransferredImages): ${heldBy}`));
          }
        }
        // Media nodes instead of text placeholders; only for a description that is written anyway.
        let descriptionAdf: any;
        // Follows the description last sent to Jira; an update without one keeps the earlier list.
        let omittedDescriptionImages = descToUpdate === undefined ? link.metadata?.omittedDescriptionImages : undefined;
        let transferredImages = descToUpdate === undefined ? link.metadata?.transferredDescriptionImages : undefined;
        if (descToUpdate !== undefined && integration.syncInlineImages !== false) {
          let uploaded: InlineImageMedia[] = [];
          if (/<img\b/i.test(descToUpdate)) {
            const imgResult = await ctx.inlineImageService.processFreshHtmlImagesForJira(
              descToUpdate, link.jiraIssueKey, jiraClient, freshClient, inlineImageRegistry(ctx.db, link.id, integration.id, { freshId: ticketId, triggerSource: event.triggerSource || 'POLLING' }), ticket.attachments,
              { omitRejected: true, tied: descReadTarget ? registryTiedCopy(ctx.db, link, descReadTarget, ticket) : undefined }
            );
            if (imgResult.downloadedCount > 0 || imgResult.omitted.length || imgResult.tiedCount) { descToUpdate = imgResult.transformedHtml; uploaded = imgResult.media; }
            if (imgResult.omitted.length) omittedDescriptionImages = imgResult.omitted;
            transferredImages = transferredDescriptionImages(imgResult.media);
            // Nothing was transferred and Jira already holds this text: an omitted image whose URL differs on
            // every read must not cause a Jira write on every poll.
            if (!imgResult.downloadedCount && imgResult.omitted.length &&
                normalizeDescription(adfToHtml(descReadTarget?.fields?.description)) === normalizeDescription(adfToHtml(descriptionToAdf(descToUpdate)))) {
              descToUpdate = undefined;
            }
          }
          if (descToUpdate !== undefined && (uploaded.length || descToUpdate.includes('[Image: '))) {
            const built = await buildJiraDescriptionAdf(descToUpdate, uploaded, link.jiraIssueKey, jiraClient);
            if (hasMediaSingle(built)) descriptionAdf = built;
          }
        } else if (typeof descToUpdate === 'string' && descReadTarget && /<img\b/i.test(descToUpdate)) {
          // Images off transfers nothing, but an image the registry ties to a Jira copy (for a Jira-origin pair the
          // source image) stays that copy's media node while Jira shows it, instead of `[Image: <alt>]` text (JFSHD-146).
          const tied = tiedImagesAsPlaceholders(descToUpdate, registryTiedCopy(ctx.db, link, descReadTarget, ticket));
          if (tied !== descToUpdate) {
            descToUpdate = tied;
            const built = await buildJiraDescriptionAdf(descToUpdate, [], link.jiraIssueKey, jiraClient);
            if (hasMediaSingle(built)) descriptionAdf = built;
          }
        }
        const updatedFields = [...Object.keys(validFields), ...(descToUpdate !== undefined ? ['description'] : [])];
        withTrace(trace => {
          const unchanged = [...(decision?.unchanged ?? []), ...(descriptionChosen && descToUpdate === undefined ? ['description'] : [])];
          const excluded = decision?.excluded ?? [];
          const added = decision?.added ?? [];
          trace.info(`Field update decision: write [${updatedFields.join(', ')}], unchanged [${unchanged.join(', ')}], excluded [${excluded.map(entry => entry.field).join(', ')}]`,
            { baseline: Boolean(prevFreshSnapshot), write: updatedFields, unchanged, excluded, ...(added.length ? { added } : {}) });
          if (unchanged.length) trace.count('fields.unchanged', unchanged.length);
          if (excluded.length) trace.count('fields.skipped', excluded.length);
        });
        let observed: JiraIssue | undefined;
        const previousJiraFields = link.metadata?.jiraSnapshot?.customFields;
        if (updatedFields.length > 0) {
          const updateTrace = currentTrace();
          if (updateTrace) updateTrace.info(`Updating Jira issue ${link.jiraIssueKey}`, redactMappedSecretFields({ fields: redactMappedSecretFields(validFields, integration.fieldMappings), description: descriptionAdf ?? descToUpdate }, integration.fieldMappings));
          await jiraClient.updateIssue(link.jiraIssueKey, validFields, descriptionAdf ?? descToUpdate);
          if (updateTrace) {
            updateTrace.info(`Updated Jira issue ${link.jiraIssueKey}`, { fields: updatedFields });
            // Counted once the write resolved: a rejected write reports no written fields.
            updateTrace.count('fields.written', updatedFields.length);
          }
          observed = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
          recordJiraWrite(link, integration, validFields, descriptionAdf ?? descToUpdate, undefined, observed, true);
        }
        // The written labels also hold the issue's own label edits not yet copied to Freshworks; a labels baseline that
        // took them in would hide them from the Jira -> Freshworks run. That baseline only moves by this run's difference
        // (JFSHD-110), under every key a labels <-> tags mapping reads: after a write, or when the issue already held the
        // result; not when shaping (a tag with a space) or the edit screen left labels out. The checksum is cleared as by
        // recordJiraWrite, so the Jira -> Freshworks run compares against the moved baseline instead of returning early.
        const jiraSnapshot = link.metadata?.jiraSnapshot;
        if (labelsDelta && jiraSnapshot && (Object.hasOwn(validFields, 'labels') || labelsAlreadyMatched) &&
          labelTagsSyncedBack(integration, 'FRESH_TO_JIRA')) {
          const customFields = { ...jiraSnapshot.customFields };
          for (const mapping of integration.fieldMappings.filter(isLabelTagMapping)) {
            customFields[mapping.jiraField] = mergeLabelTags({ ...labelsDelta, target: previousJiraFields?.[mapping.jiraField] });
          }
          link.metadata = { ...link.metadata, jiraSnapshot: { ...jiraSnapshot, customFields } };
          link.jiraChecksum = undefined;
        }
        if (wasCreationRecovery) {
          const snapshotSource = observed ?? descReadTarget ?? targetJiraIssue ?? await readBackJiraIssue(jiraClient, link.jiraIssueKey);
          if (snapshotSource?.fields) {
            const fields = snapshotSource.fields;
            const currentSnapshot: EntityFieldSnapshot = { ...link.metadata?.jiraSnapshot, customFields: { ...link.metadata?.jiraSnapshot?.customFields } };
            if (currentSnapshot.summary === undefined && fields.summary !== undefined) currentSnapshot.summary = fields.summary;
            if (currentSnapshot.description === undefined && fields.description !== undefined) currentSnapshot.description = adfToHtml(fields.description);
            if (!skipRecoveryStatus && currentSnapshot.status === undefined && fields.status?.name !== undefined) currentSnapshot.status = fields.status.name;
            if (currentSnapshot.priority === undefined && Object.hasOwn(fields, 'priority')) currentSnapshot.priority = fields.priority?.name ?? '';
            if (currentSnapshot.assignee === undefined && Object.hasOwn(fields, 'assignee')) currentSnapshot.assignee = fields.assignee?.accountId;
            if (!skipRecoveryStatus && Object.keys(currentSnapshot.customFields || {}).length === 0) {
              currentSnapshot.customFields = extractJiraCustomFields(fields, integration.fieldMappings, snapshotSource?.key ?? link.jiraIssueKey);
            }
            // As on a creation: what Jira put into a field left out because of a condition is no later edit (JFSHD-95).
            const leftOut = integration.fieldMappings.filter(m => m.conditionUnmet === 'FRESH_TO_JIRA' && !(skipRecoveryStatus && isJiraStatusField(m.jiraField)));
            currentSnapshot.customFields = { ...extractJiraCustomFields(fields, leftOut, snapshotSource?.key ?? link.jiraIssueKey), ...currentSnapshot.customFields };
            link.metadata = { ...link.metadata, jiraSnapshot: withValueMappings('JIRA', currentSnapshot, integration) };
          }
        }
        if (statusUpdated || resumedTransition) updatedFields.push('status');
        const hasFieldUpdates = updatedFields.length > 0;

        // Write Jira key into Freshworks custom field if configured and not yet set
        if (integration.freshCustomFieldForIssueKey) {
          const currentVal = ticket.custom_fields?.[integration.freshCustomFieldForIssueKey];
          if (!currentVal) {
            try {
              await freshClient.updateTicket(ticketId, {
                customFields: {
                  [integration.freshCustomFieldForIssueKey]: link.jiraIssueKey
                }
              });
            } catch (error) { warnSwallowed('Writing Jira key to Freshworks custom field', `#${ticketId}`, error); }
          }
        }

        currentTrace()?.phase('link');
        link.metadata = {
          ...(link.metadata || {}),
          pendingCreationRecovery: explicitRecoveryResume && droppedFields.length ? link.metadata?.pendingCreationRecovery : undefined,
          creationRecoveryNeedsReview: explicitRecoveryResume && droppedFields.length ? true : undefined,
          pendingPostCreate: undefined,
          pendingJiraTransition: undefined,
          // The ticket status this run left unsynced is kept from forced writes the other way; a pair in step clears it.
          unsyncedStatus: statusLeftUnchanged && markUnsynced ? { side: 'FRESH', status: rawStatus as number }
            : statusInStep || dropMarker ? undefined : link.metadata?.unsyncedStatus,
          pendingJiraDescription: explicitRecoveryResume && !droppedFields.length ? undefined : link.metadata?.pendingJiraDescription,
          omittedDescriptionImages,
          transferredDescriptionImages: transferredImages,
          freshMappingSignatures: signaturesAfterRun({ ...mappingRun, stored: link.metadata?.freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
          pendingJiraFields: droppedFields.filter(key => activeJiraTargets.has(key)),
          freshSnapshot: currentFreshSnapshot
        };
        link.freshChecksum = currentChecksum;
        link.lastSyncedAt = new Date().toISOString();
        ctx.db.saveSyncLink(link);

        if (!hasFieldUpdates) currentTrace()?.hint('NO_CHANGE', `No field changes for Jira issue ${link.jiraIssueKey}`);
        // First, so it is the headline of the run in Activity logs, which carries the error hint (JFSHD-214); the shaping
        // entries follow it (still after the write and its baseline, so a retried run does not repeat them).
        logStatusLeftUnchanged();
        logShaping();
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: integration.id,
          jiraKey: link.jiraIssueKey,
          freshId: ticketId,
          triggerSource: event.triggerSource || 'POLLING',
          action: 'UPDATE_ISSUE',
          status: hasFieldUpdates ? 'SUCCESS' : 'SKIPPED',
          message: hasFieldUpdates
            ? `Updated Jira issue ${link.jiraIssueKey} from Freshworks ticket #${ticketId} (fields: ${updatedFields.join(', ')})` + transitionNotes()
            : `No field changes for Jira issue ${link.jiraIssueKey}; refreshed Freshworks #${ticketId} snapshot without an issue update`,
          payload: { remoteWrite: hasFieldUpdates, updatedFields }
        });
        reportDiagnostic(event, 'SYNCED', hasFieldUpdates
            ? `Updated Jira issue ${link.jiraIssueKey} from Freshworks ticket #${ticketId}`
            : `Already in sync with Jira issue ${link.jiraIssueKey}; no issue update needed`);
      } else if (suppressFieldSync) {
        if (link.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA') {
          link.metadata = {
            ...link.metadata,
            pendingCreationRecovery: undefined,
            pendingPostCreate: undefined,
            freshMappingSignatures: signaturesAfterRun({ current: freshMappingSignatures, undelivered }, integration, 'FRESH_TO_JIRA'),
            freshSnapshot: currentFreshSnapshot
          };
          link.freshChecksum = currentChecksum;
          ctx.db.saveSyncLink(link);
        }
        // The marker (JFSHD-214) in a run whose field sync is suppressed: the resume of a stopped path ran before the conflict
        // policy, so its skip records the marker and the ticket status as handled (the Jira -> Freshworks hold compares that
        // baseline, and the next run does not try again); a pair it brought in step clears it; a ticket that left the held
        // status, and a marker of a side the rule no longer syncs from, are dropped.
        const marker = link.metadata?.unsyncedStatus;
        const recordSkip = Boolean(statusLeftUnchanged && markUnsynced);
        const nextMarker = recordSkip ? { side: 'FRESH' as const, status: rawStatus as number }
          : statusInStep || dropMarker || (marker?.side === 'FRESH' && !staleUpdate && String(marker.status) !== String(rawStatus)) ? undefined : marker;
        if (nextMarker !== marker) {
          const freshSnapshot = link.metadata?.freshSnapshot;
          link.metadata = { ...link.metadata, unsyncedStatus: nextMarker,
            ...(recordSkip && freshSnapshot ? { freshSnapshot: withValueMappings('FRESH', { ...freshSnapshot, status: rawStatus }, integration, ['status']) } : {}) };
          ctx.db.saveSyncLink(link);
        }
        if (resumedTransition) {
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: integration.id,
            jiraKey: link.jiraIssueKey,
            freshId: ticketId,
            triggerSource: event.triggerSource || 'POLLING',
            action: 'UPDATE_ISSUE',
            status: 'SUCCESS',
            message: `Finished the Jira transition path of ${link.jiraIssueKey} from Freshworks ticket #${ticketId} (fields: status); ` +
              `other field updates skipped, Jira issue is more recent (${integration.conflictResolution})` + transitionNotes(),
            payload: { remoteWrite: true, updatedFields: ['status'] }
          });
        }
        logStatusLeftUnchanged();
        reportDiagnostic(event, resumedTransition ? 'SYNCED' : 'SKIPPED', resumedTransition
          ? `Finished the Jira transition path of ${link.jiraIssueKey}; skipped other field updates: Jira issue is more recent (${integration.conflictResolution})`
          : `Skipped field updates: Jira issue ${link.jiraIssueKey} is more recent (${integration.conflictResolution})`);
        if (!resumedTransition) currentTrace()?.hint('NO_CHANGE', `Field updates suppressed (${integration.conflictResolution})`);
      }

      await ctx.syncFreshResources(ticket, link.jiraIssueKey, link.id, jiraClient, freshClient, integration, event.triggerSource);
      if (link.metadata?.pendingMarkerCleanup && !link.metadata.pendingJiraDescription && !link.metadata.creationRecoveryNeedsReview) {
        await cleanupCreationMarker(ctx.db, link, jiraClient, freshClient);
      }
    }

    return !suppressFieldSync || Boolean(
      integration.syncComments || integration.syncInternalNotes || integration.syncAttachments ||
      (integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'JIRA_TO_FRESH')
    );
  } catch (err: any) {
    if (err instanceof ScheduleDeferredError) throw err;
    const classification = classifySyncError(err);
    // A rate limit is a deferral, not a failure: the queue worker and historical migration run the record again once
    // the site's pause ends, so it writes no FAILED entry and sends no alert (Project Pitfalls §20).
    if (classification.category === 'RATE_LIMIT') throw err;
    traceRunFailure(classification);
    // Provider text is shown in the dashboard log and in alerts, so it is sanitized first.
    const reason = classification.sanitizedMessage;
    reportDiagnostic(event, 'FAILED', reason);
    ctx.db.addLog({
      id: crypto.randomUUID(),
      integrationId: failedIntegrationId,
      jiraKey: failedJiraKey,
      freshId: ticketId,
      triggerSource: event.triggerSource || 'POLLING',
      action: 'UPDATE_ISSUE',
      status: 'FAILED',
      message: `Error syncing Freshworks ticket #${ticketId} to Jira`,
      error: reason
    });

    await ctx.alertService.sendFailureAlert({
      title: `Freshworks #${ticketId} Sync Failure`,
      message: `Failed to synchronize Freshworks ticket #${ticketId} to Jira.`,
      entityKey: `#${ticketId}`,
      integrationId: failedIntegrationId,
      triggerSource: event.triggerSource || 'POLLING',
      error: reason
    });
    throw err;
  } finally {
    if (acquiredLinkLockKey) ctx.releaseLock(acquiredLinkLockKey);
    ctx.releaseLock(lockKey);
  }
}
