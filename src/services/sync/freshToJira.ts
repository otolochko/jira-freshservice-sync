import crypto from 'node:crypto';
import { adfToHtml, descriptionToAdf, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { EntityFieldSnapshot, FieldMapping, IntegrationRule, FreshSyncEvent, FreshTicket, JiraIssue, SyncLink, TransferredDescriptionImage } from '../../types/index.js';
import { ScheduleDeferredError } from './scheduleHelper.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { acquireRecordLocks, assertWithinSchedule, cleanupCreationMarker, RecordBusyError, reportDiagnostic, skipSameSiteRecord, traceFreshSource, traceHandlerStart, traceLink, traceRunFailure, writeLinkArtifacts } from './handlerSteps.js';
import { freshRoutingMismatch, matchesFreshNewItem } from './freshRouting.js';
import { isLabelTagMapping, labelTagsSyncedBack, mergeLabelTags, sameLabelTagSet } from './labelTagMerge.js';
import { buildFreshToJiraCreateInput, freshToJiraUpdateSummary, resolveFreshToJiraValues, shapeFreshToJiraFields } from './ruleMapping.js';
import { describeSkippedJiraFields, type JiraFieldMetaMap } from './jiraFieldShaping.js';
import { createWithRecovery, needsCreationRecoveryReview, guardPendingCreationTarget, CREATION_RECOVERY_REVIEW_MESSAGE } from './creationRecovery.js';
import { extractJiraCustomFields, findPreferredFieldMapping, isJiraIssueKeyField, jiraMappedStatus, jiraTargetField, mapCustomFieldsFreshToJira } from './fieldMappers.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters } from './triggerFilters.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { buildFreshBaseline, calculateChecksum, fieldsChangedSince, jiraFieldMatches, jiraStatusCategory, mappingSignatures, recordJiraWrite, storedJiraDescription } from './linkSnapshots.js';
import { applyInitialJiraStatus, jiraTransitionHops, jiraTransitionOptions, transitionJiraIssue } from './jiraTransitions.js';
import { inlineImageRegistry } from './attachmentSync.js';
import { jiraHoldsTransferredImages, registryTiedCopy } from './descriptionImageSync.js';
import { buildJiraDescriptionAdf, hasMediaSingle, tiedImagesAsPlaceholders } from './inlineMediaEmbedding.js';
import { transferredDescriptionImages, type InlineImageMedia } from './inlineImageService.js';
import { warnSwallowed, type SyncHandlerContext } from './handlerContext.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';

const isStatusField = (key: string): boolean => /^(?:fields\.)?status(?:\.|$)/.test(key);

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
 * keeps pendingPostCreate).
 */
async function recordReachedJiraStatus(ctx: SyncHandlerContext, jiraClient: JiraClient, integration: IntegrationRule, link: SyncLink, hops: string[], pendingTarget?: string): Promise<void> {
  const observed = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
  recordJiraWrite(link, integration, {}, undefined, hops[hops.length - 1], observed);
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
  // The ticket is read before its lock is taken: see handleJiraEvent (Project Pitfalls §35).
  const readMark = ctx.lockMark();
  const eventLink = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  const eventLockKey = eventLink ? `link:${eventLink.id}` : `fresh:${freshConnectionId}:${ticketId}`;
  if (ctx.lockBusySince(eventLockKey, readMark)) throw new RecordBusyError(eventLockKey);
  let fetchedTicket = false;
  if (event.triggerSource === 'MANUAL' || event.triggerSource === 'MIGRATION' || ticket.subject === undefined ||
      ticket.status === undefined || ticket.priority === undefined ||
      (ticket.description === undefined && ticket.description_text === undefined) || ticket.responder_id === undefined) {
    ticket = await freshClient.getTicket(ticketId);
    fetchedTicket = true;
  }
  traceFreshSource(ticket, fetchedTicket);

  const existingLink = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
  const lockKey = existingLink ? `link:${existingLink.id}` : `fresh:${freshConnectionId}:${ticketId}`;
  acquireRecordLocks(ctx, [lockKey], readMark);

  let acquiredLinkLockKey: string | undefined;
  let failedIntegrationId: string | undefined = event.integrationId;
  let failedJiraKey: string | undefined;
  try {
    const link = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
    traceLink(link);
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
    if (!explicitRecoveryResume && link?.metadata?.pendingCreationRecovery === 'JIRA_TO_FRESH') throw new Error(`Link ${link.id} is awaiting Jira creation recovery`);

    // Operating schedule check (weekends & business hours)
    assertWithinSchedule(integration, event.triggerSource);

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
    if (integration.triggerFilters?.freshFilters) {
      const activeFilters = resolveActiveTriggerFilters(integration.triggerFilters.freshFilters, Boolean(link));
      if (activeFilters.length > 0 && !matchesTriggerFilters(ticket, activeFilters, integration, Boolean(link))) {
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
    if (previousFreshUpdate && currentFreshSnapshot.updatedAt &&
        Date.parse(currentFreshSnapshot.updatedAt) < Date.parse(previousFreshUpdate)) {
      suppressFieldSync = true;
      currentTrace()?.info('Field sync suppressed as a stale update: the ticket is older than the one last synced', { ticketUpdatedAt: currentFreshSnapshot.updatedAt, lastSyncedFreshUpdate: previousFreshUpdate });
    }

    const freshMappingSignatures = mappingSignatures(integration, 'FRESH_TO_JIRA');
    const previousFreshMappings: Record<string, string> | undefined = link?.metadata?.freshMappingSignatures;
    const freshMappingChanged = (key: string) => Boolean(previousFreshMappings && previousFreshMappings[key] !== freshMappingSignatures[key]);
    // A removed label/tag filter leaves no current key, so it is checked by name.
    const freshConfigChanged = Boolean(previousFreshMappings && [...Object.keys(freshMappingSignatures), '@labelTagFilter'].some(freshMappingChanged));
    const activeJiraTargets = new Set([
      'summary',
      'priority',
      'assignee',
      ...integration.fieldMappings.filter(m => m.direction !== 'JIRA_TO_FRESH' && m.syncOnUpdate !== false).map(m => m.jiraField.replace(/^fields\./, ''))
    ]);
    const pendingJiraFields: string[] = (link?.metadata?.pendingJiraFields || []).filter((key: string) => activeJiraTargets.has(key));

    if (link && link.freshChecksum === currentChecksum && !freshConfigChanged && !pendingJiraFields.length && !event.forceFieldSync && !link.metadata?.pendingPostCreate &&
        !link.metadata?.pendingJiraTransition) {
      const trace = currentTrace();
      if (trace) {
        trace.info('Checksum unchanged: no field sync needed', {
          storedChecksum: link.freshChecksum, currentChecksum, configChanged: freshConfigChanged, forceFieldSync: Boolean(event.forceFieldSync),
          pendingJiraFields, pendingPostCreate: link.metadata?.pendingPostCreate, pendingJiraTransition: link.metadata?.pendingJiraTransition
        });
        trace.hint('NO_CHANGE', 'Checksum unchanged');
      }
      if (!previousFreshMappings) {
        link.metadata = { ...link.metadata, freshMappingSignatures, pendingJiraFields };
        ctx.db.saveSyncLink(link);
      }
      reportDiagnostic(event, 'SYNCED', `Already in sync (linked to Jira ${link.jiraIssueKey}, checksum unchanged)`);
      await ctx.syncFreshResources(ticket, link.jiraIssueKey, link.id, jiraClient, freshClient, integration, event.triggerSource);
      return true;
    }

    // A Jira default status has no predictable name. Only complete changelog evidence
    // authorizes the deferred initial transition; a later status remains an inbound edit.
    let skipRecoveryStatus = false;
    if (link?.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA' && !explicitRecoveryResume) {
      let history: 'changed' | 'unchanged' | 'unknown' = 'unknown';
      if (typeof jiraClient.getCreationStatusHistory === 'function') {
        const before = await jiraClient.getIssue(link.jiraIssueKey);
        history = await jiraClient.getCreationStatusHistory(link.jiraIssueKey);
        if (history === 'unchanged') {
          const after = targetJiraIssue = await jiraClient.getIssue(link.jiraIssueKey);
          const beforeTime = Date.parse(before.fields?.updated || '');
          const afterTime = Date.parse(after.fields?.updated || '');
          const beforeStatus = before.fields?.status;
          const afterStatus = after.fields?.status;
          if (beforeStatus?.name && afterStatus?.name &&
              (beforeStatus.name !== afterStatus.name || beforeStatus.id !== afterStatus.id)) history = 'changed';
          else if (!Number.isFinite(beforeTime) || beforeTime !== afterTime || !afterStatus?.name) history = 'unknown';
        }
      }
      skipRecoveryStatus = history !== 'unchanged';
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
            if (isStatusField(key)) customFields[key] = value;
          }
          link.metadata = { ...link.metadata, jiraSnapshot: { ...snapshot, status: target.fields.status.name, statusCategory: jiraStatusCategory(target.fields.status), customFields } };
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
        const targetPriority = target.fields?.priority?.name || '';
        const prevPriority = link.metadata?.jiraSnapshot?.priority;
        const normalizedTargetPriority = prevPriority !== undefined && String(target.fields?.priority?.id ?? '') === String(prevPriority)
          ? String(prevPriority)
          : targetPriority;
        const previous = link.metadata?.jiraSnapshot;
        const targetSnapshot: EntityFieldSnapshot = {
          summary: target.fields?.summary || '', description: adfToHtml(target.fields?.description),
          status: target.fields?.status?.name || '', priority: normalizedTargetPriority,
          assignee: target.fields?.assignee?.accountId,
          // Only fields this direction maps: a Jira -> Freshworks only mapping may keep an older baseline (JFSHD-144).
          customFields: extractJiraCustomFields(target.fields, integration.fieldMappings.filter(m => m.direction !== 'JIRA_TO_FRESH'), target.key)
        };
        if (wasCreationRecovery && previous) {
          // Only status has independent creation-history evidence. Other changes,
          // including a new assignee or mapped custom field, retain conflict protection.
          targetSnapshot.status = previous.status;
          targetSnapshot.customFields = Object.fromEntries(Object.entries(targetSnapshot.customFields || {}).filter(([key]) =>
            !isStatusField(key)));
        }
        if (targetIsNewer && fieldsChangedSince(previous, targetSnapshot)) {
          suppressFieldSync = true;
          currentTrace()?.info('Field sync suppressed by LAST_WINS: the Jira issue changed after the last sync and is newer', { freshUpdatedAt: currentFreshSnapshot.updatedAt, jiraUpdatedAt: target.fields?.updated, wasCreationRecovery });
        }
      } else {
        suppressFieldSync = true;
        currentTrace()?.info('Field sync suppressed by LAST_WINS: the timestamps cannot be compared', { freshUpdatedAt: currentFreshSnapshot.updatedAt, jiraUpdatedAt: target.fields?.updated });
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: link.jiraIssueKey, freshId: ticketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED', message: 'LAST_WINS freshness could not be compared: a timestamp is missing or invalid' });
      }
    }

    const isCreate = !link;
    const resolved = await resolveFreshToJiraValues(integration, ticket, isCreate);
    const { mappedCustomFields, systemMapping, priorityMapping, assigneeMapping, statusMapping, mappedAssigneeAccountId, targetJiraPriority, targetJiraAssignee, targetJiraStatus } = resolved;

    if (!link) {
      // --- CREATE ISSUE IN JIRA ---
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
          ...(resolvedStatus !== undefined ? { status: { name: resolvedStatus } } : {}),
          ...(resolvedPriority !== undefined ? { priority: { name: resolvedPriority } } : {}),
          ...(resolvedAssignee !== undefined ? { assignee: { accountId: resolvedAssignee } } : targetJiraAssignee !== undefined ? { assignee: targetJiraAssignee } : {})
        };
        if (fields) {
          for (const [key, expected] of Object.entries(createFields)) {
            if (!Object.hasOwn(fields, key)) continue;
            if (jiraFieldMatches(expected, fields[key])) appliedCustom[key] = fields[key];
          }
        }
        return {
          summary: createSummary,
          description: stripCreationMarkersHtml(adfToHtml(resolvedDescription)),
          status: resolvedStatus,
          priority: resolvedPriority,
          assignee: resolvedAssignee,
          customFields: extractJiraCustomFields(appliedCustom, integration.fieldMappings, readBack?.key ?? issueKey)
        };
      };

      let recoveredJiraSnapshot: EntityFieldSnapshot | undefined;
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
          currentTrace()?.info('Creating Jira issue', createInput);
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
      }
      const newLinkId = crypto.randomUUID();

      const creationDescriptionMapping = systemMapping('description');
      const pendingDescription = !recoveredCreation && integration.syncInlineImages !== false && /<img\b/i.test(description) &&
        (!creationDescriptionMapping || (creationDescriptionMapping.direction !== 'JIRA_TO_FRESH' && creationDescriptionMapping.syncOnCreate !== false));

      const newLinkLock = `link:${newLinkId}`;
      if (!ctx.acquireLock(newLinkLock)) throw new Error(`Sync already in progress for ${newLinkLock}`);
      acquiredLinkLockKey = newLinkLock;

      // Persist the pair before any subsequent remote calls so retries cannot create another issue.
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
          freshMappingSignatures,
          jiraMappingSignatures: mappingSignatures(integration, 'JIRA_TO_FRESH'),
          jiraSnapshot: recoveredJiraSnapshot
        } : {
          pendingMarkerCleanup,
          freshMappingSignatures,
          jiraMappingSignatures: mappingSignatures(integration, 'JIRA_TO_FRESH'),
          freshSnapshot: currentFreshSnapshot,
          pendingPostCreate: targetJiraStatus ? true : undefined,
          jiraSnapshot: buildJiraSnapshot(undefined, undefined, jiraKey),
          pendingJiraDescription: pendingDescription ? { expectedHash: calculateChecksum(normalizeDescription(adfToHtml(descriptionToAdf(description)))) } : undefined
        }
      });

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
            freshMappingSignatures,
            jiraMappingSignatures: mappingSignatures(integration, 'JIRA_TO_FRESH'),
            freshSnapshot: currentFreshSnapshot,
            pendingPostCreate: targetJiraStatus ? true : undefined,
            jiraSnapshot: buildJiraSnapshot(undefined, descReadBack, jiraKey),
            pendingJiraDescription: undefined,
            omittedDescriptionImages,
            transferredDescriptionImages: transferredImages
          }
        });
      }

      // Last post-create step: everything above is idempotent or non-fatal, so a retry only redoes this.
      let snapshotStatus = targetJiraStatus;
      let finalReadBack: JiraIssue | undefined = descReadBack;
      if (!recoveredCreation && targetJiraStatus) {
        snapshotStatus = await applyInitialJiraStatus(ctx.db, jiraClient, integration, event, jiraKey, ticketId, targetJiraStatus, async hops => {
          // The saved link keeps pendingPostCreate, so the retry continues from the status reached.
          const saved = ctx.db.getSyncLinkByFreshId(freshConnectionId, ticketId);
          if (saved) await recordReachedJiraStatus(ctx, jiraClient, integration, saved, hops);
        });
        finalReadBack = await readBackJiraIssue(jiraClient, jiraKey);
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
          freshMappingSignatures,
          jiraMappingSignatures: mappingSignatures(integration, 'JIRA_TO_FRESH'),
          jiraSnapshot: recoveredCreation
            ? recoveredJiraSnapshot
            : buildJiraSnapshot(snapshotStatus, finalReadBack, jiraKey),
          freshSnapshot: recoveredCreation ? undefined : currentFreshSnapshot,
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
      const wasCreationRecovery = Boolean(link.metadata?.pendingCreationRecovery) || explicitRecoveryResume;
      let postCreateAttemptedStatus: string | undefined;
      if (link.metadata?.pendingPostCreate && !explicitRecoveryResume && !skipRecoveryStatus && !(wasCreationRecovery && suppressFieldSync)) {
        // Resume an interrupted creation: only the initial status transition remains. Conflict policies
        // do not apply to it, so it runs before (and independently of) the field update below.
        const createStatusMappingSpec = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', true, m => jiraTargetField(m.jiraField) === 'status');
        const createStatusMapping = createStatusMappingSpec ? jiraMappedStatus(mapCustomFieldsFreshToJira(integration, ticket, true).system.status) : targetJiraStatus;
        postCreateAttemptedStatus = createStatusMapping;
        const resumedStatus = createStatusMapping
          ? await applyInitialJiraStatus(ctx.db, jiraClient, integration, event, link.jiraIssueKey, ticketId, createStatusMapping,
            hops => recordReachedJiraStatus(ctx, jiraClient, integration, link, hops))
          : link.metadata.jiraSnapshot?.status;
        const observed = await readBackJiraIssue(jiraClient, link.jiraIssueKey);
        const observedStatus = observed?.fields?.status?.name;
        const statusMatches = resumedStatus !== undefined && observedStatus !== undefined && observedStatus.toLowerCase() === String(resumedStatus).toLowerCase();
        // The category is known only from a readback showing the status; a category of an earlier status would be wrong.
        const statusCategory = statusMatches ? jiraStatusCategory(observed?.fields?.status) : undefined;
        const jiraSnapshot = link.metadata.jiraSnapshot
          ? { ...link.metadata.jiraSnapshot, status: statusMatches ? observedStatus : resumedStatus, statusCategory }
          : (resumedStatus !== undefined ? { status: resumedStatus, statusCategory } : undefined);
        link.metadata = { ...link.metadata, pendingPostCreate: undefined, ...(jiraSnapshot ? { jiraSnapshot } : {}) };
        ctx.db.saveSyncLink(link);
      }
      const transitionSkipped = new Set<string>();
      const transitionUnmatched = new Set<string>();
      const transitionNotes = (): string =>
        (transitionSkipped.size ? `; transition fields not on the Jira transition screen: ${[...transitionSkipped].join(', ')}` : '') +
        (transitionUnmatched.size ? `; transition fields with a value the Jira transition screen does not allow: ${[...transitionUnmatched].join(', ')}` : '');
      /** Moves the issue into a mapped status with the rule's transition fields and paths; see recordReachedJiraStatus. */
      const moveJiraStatus = async (status: string): Promise<boolean> => {
        try {
          const result = await transitionJiraIssue(jiraClient, link.jiraIssueKey, status, jiraTransitionOptions(integration, ticketId));
          result.skippedFields.forEach(field => transitionSkipped.add(field));
          result.unmatchedFields.forEach(field => transitionUnmatched.add(field));
          return result.moved;
        } catch (error) {
          const hops = jiraTransitionHops(error);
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
        if (!skipRecoveryStatus && !movedInJira && targetJiraStatus && targetJiraStatus !== postCreateAttemptedStatus) {
          resumedTransition = await moveJiraStatus(targetJiraStatus);
          recordJiraWrite(link, integration, {}, undefined, targetJiraStatus, await readBackJiraIssue(jiraClient, link.jiraIssueKey), true);
          // The status block below must not transition a second time.
          postCreateAttemptedStatus = targetJiraStatus;
        } else if (movedInJira && targetJiraStatus) {
          if (link.metadata.pendingJiraTransition.toLowerCase() !== targetJiraStatus.toLowerCase()) {
            // The Freshworks status changed after the path stopped: a change of its own, for the conflict policy to weigh.
            freshStatusChangedSincePath = true;
          } else if (integration.conflictResolution === 'LAST_WINS' && event.triggerSource !== 'MANUAL') {
            // The ticket still maps to the status the path was writing, so the Jira move came later: under LAST_WINS
            // it wins, even when another, newer Freshworks edit lets this run update Jira. The status block below must
            // not move the issue back; the next Jira -> Freshworks run copies the Jira status. FRESH_WINS and a manual
            // push from Freshworks still write the Freshworks status.
            postCreateAttemptedStatus = targetJiraStatus;
          }
        }
        link.metadata = { ...link.metadata, pendingJiraTransition: undefined };
        ctx.db.saveSyncLink(link);
      }
      if (!suppressFieldSync) {
        const prevFreshSnapshot = link.metadata?.freshSnapshot;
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
          Object.assign(fieldsToUpdate, mappedCustomFields.custom || {});
          if (summary !== undefined) fieldsToUpdate.summary = summary;
          if (targetJiraPriority !== undefined) fieldsToUpdate.priority = targetJiraPriority;
          if (targetJiraAssignee !== undefined) fieldsToUpdate.assignee = targetJiraAssignee;
          descToUpdate = description;

          if (!skipRecoveryStatus && targetJiraStatus && targetJiraStatus !== postCreateAttemptedStatus) {
            statusUpdated = await moveJiraStatus(targetJiraStatus);
          }
        } else {
          // Property-by-property comparison (JiraArtifactsComparator pattern)
          const mappingSourceChanged = (mapping: FieldMapping) => {
            const key = mapping.freshField;
            const previous = Object.hasOwn(prevFreshSnapshot.customFields || {}, key) ? prevFreshSnapshot.customFields![key] : (key === 'subject' || key === 'title' ? prevFreshSnapshot.summary : key === 'description' ? normalizeDescription(prevFreshSnapshot.description) : undefined);
            return JSON.stringify(previous) !== JSON.stringify(currentFreshSnapshot.customFields?.[key]);
          };
          const subjectChanged = event.forceFieldSync || pendingJiraFields.includes('summary') || (summaryMapping ? mappingSourceChanged(summaryMapping) || freshMappingChanged(summaryMapping.jiraField) : prevFreshSnapshot.summary !== currentFreshSnapshot.summary);
          const descChanged = event.forceFieldSync || (descriptionMapping ? mappingSourceChanged(descriptionMapping) || freshMappingChanged(descriptionMapping.jiraField) : normalizeDescription(prevFreshSnapshot.description) !== descriptionState);
          const statusChanged = event.forceFieldSync || freshStatusChangedSincePath || (statusMapping ? mappingSourceChanged(statusMapping) || freshMappingChanged(statusMapping.jiraField) : freshMappingChanged('@status') || prevFreshSnapshot.status !== currentFreshSnapshot.status);
          const priorityChanged = event.forceFieldSync || pendingJiraFields.includes('priority') || (priorityMapping ? mappingSourceChanged(priorityMapping) || freshMappingChanged(priorityMapping.jiraField) : freshMappingChanged('@priority') || prevFreshSnapshot.priority !== currentFreshSnapshot.priority);
          const assigneeChanged = event.forceFieldSync || pendingJiraFields.includes('assignee') || (assigneeMapping ? mappingSourceChanged(assigneeMapping) || freshMappingChanged(assigneeMapping.jiraField) : freshMappingChanged('@assignee') || prevFreshSnapshot.assignee !== currentFreshSnapshot.assignee);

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
          if (!skipRecoveryStatus && statusChanged && targetJiraStatus && targetJiraStatus !== postCreateAttemptedStatus) {
            statusUpdated = await moveJiraStatus(targetJiraStatus);
          }

          // Custom fields diffing
          if (mappedCustomFields.custom && Object.keys(mappedCustomFields.custom).length > 0) {
            for (const [jiraKey, jiraVal] of Object.entries(mappedCustomFields.custom)) {
              const mapping = findPreferredFieldMapping(integration.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === jiraKey);
              const freshFieldKey = mapping?.freshField;
              if (
                event.forceFieldSync || pendingJiraFields.includes(jiraKey) || (mapping && freshMappingChanged(mapping.jiraField)) || !freshFieldKey ||
                (mapping && isLabelTagMapping(mapping) && freshMappingChanged('@labelTagFilter')) ||
                JSON.stringify(prevFreshSnapshot.customFields?.[freshFieldKey]) !==
                  JSON.stringify(currentFreshSnapshot.customFields?.[freshFieldKey])
              ) {
                fieldsToUpdate[jiraKey] = jiraVal;
              }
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
          logShaping = () => logJiraFieldShaping(ctx, event, integration.id, link!.jiraIssueKey, ticketId, 'UPDATE_ISSUE', shaped.skipped, editMeta, shaped.fields);
        }

        // Pre-flight edit screen validation against /editmeta (Part 11)
        const { validFields, droppedFields } = Object.keys(fieldsToUpdate).length > 0
          ? await jiraClient.validateFieldsAgainstEditMeta(link.jiraIssueKey, fieldsToUpdate)
          : { validFields: {}, droppedFields: [] as string[] };

        if (droppedFields.length > 0) {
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
        if (descToUpdate !== undefined) {
          const target = descReadTarget = targetJiraIssue ?? await jiraClient.getIssue(link.jiraIssueKey);
          const expected = adfToHtml(descriptionToAdf(descToUpdate));
          if (!(integration.syncInlineImages !== false && /<img\b/i.test(descToUpdate)) &&
              normalizeDescription(adfToHtml(target.fields?.description)) === normalizeDescription(expected)) {
            descToUpdate = undefined;
          } else if (typeof descToUpdate === 'string' && jiraHoldsTransferredImages(ctx.db, link, target, ticket, descToUpdate)) {
            // Jira already holds each image as its copy: images off would write each <img> as text over its media node
            // (JFSHD-105), images on a Jira image the transfer embedded in Freshworks as `[Image omitted]` (JFSHD-104).
            descToUpdate = undefined;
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
        let observed: JiraIssue | undefined;
        const previousJiraFields = link.metadata?.jiraSnapshot?.customFields;
        if (updatedFields.length > 0) {
          const updateTrace = currentTrace();
          if (updateTrace) updateTrace.info(`Updating Jira issue ${link.jiraIssueKey}`, { fields: validFields, description: descriptionAdf ?? descToUpdate });
          await jiraClient.updateIssue(link.jiraIssueKey, validFields, descriptionAdf ?? descToUpdate);
          if (updateTrace) updateTrace.info(`Updated Jira issue ${link.jiraIssueKey}`, { fields: updatedFields });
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
        logShaping();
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
            link.metadata = { ...link.metadata, jiraSnapshot: currentSnapshot };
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

        link.metadata = {
          ...(link.metadata || {}),
          pendingCreationRecovery: explicitRecoveryResume && droppedFields.length ? link.metadata?.pendingCreationRecovery : undefined,
          creationRecoveryNeedsReview: explicitRecoveryResume && droppedFields.length ? true : undefined,
          pendingPostCreate: undefined,
          pendingJiraTransition: undefined,
          pendingJiraDescription: explicitRecoveryResume && !droppedFields.length ? undefined : link.metadata?.pendingJiraDescription,
          omittedDescriptionImages,
          transferredDescriptionImages: transferredImages,
          freshMappingSignatures,
          pendingJiraFields: droppedFields.filter(key => activeJiraTargets.has(key)),
          freshSnapshot: currentFreshSnapshot
        };
        link.freshChecksum = currentChecksum;
        link.lastSyncedAt = new Date().toISOString();
        ctx.db.saveSyncLink(link);

        if (!hasFieldUpdates) currentTrace()?.hint('NO_CHANGE', `No field changes for Jira issue ${link.jiraIssueKey}`);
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
            freshMappingSignatures,
            freshSnapshot: currentFreshSnapshot
          };
          link.freshChecksum = currentChecksum;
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
