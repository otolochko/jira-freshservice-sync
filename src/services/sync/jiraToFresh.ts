import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { connectionSiteKey, type AppDatabase } from '../../db/database.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { adfToHtml, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraConfig, JiraSyncEvent, SyncLink } from '../../types/index.js';
import { ScheduleDeferredError } from './scheduleHelper.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { acquireRecordLocks, assertWithinSchedule, cleanupCreationMarker, RecordBusyError, reportDiagnostic, ruleMappingsForTrace, skipSameSiteRecord, traceDetail, traceFieldDifference, traceHandlerStart, traceJiraSource, traceLink, traceRunFailure, writeLinkArtifacts } from './handlerSteps.js';
import { buildJiraToFreshCreateInput, freshCreateWorkspace, freshUpdateWritesType, jiraToFreshUpdateSubject, preflightFreshCreatePayload, resolveJiraToFreshValues, startFreshDatesAtLocalMidnight } from './ruleMapping.js';
import { createWithRecovery, findFreshCreationMarker, needsCreationRecoveryReview, guardPendingCreationTarget, CREATION_RECOVERY_REVIEW_MESSAGE } from './creationRecovery.js';
import { classifyFreshField } from './fieldMapping.js';
import { holdsStatusMapping, jiraBaselineUnderHold, jiraStatusHold } from './statusHold.js';
import { addFreshResolveFields, leavesFreshTicketClosed } from './freshResolveFields.js';
import { clearedFreshFields, completeFreshAnswer, sentFreshCodes, unknownAfterCreation } from './freshWriteAnswer.js';
import { extractFreshCustomFields, findPreferredFieldMapping, freshTargetField } from './fieldMappers.js';
import { hasConditions, ruleForRecord, traceMappingConditions } from './mappingCondition.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters, traceTriggerFilters } from './triggerFilters.js';
import { buildJiraBaseline, changedMappingSignatureKeys, comparedSignatures, compareJiraField, firstFieldChange, freshTargetSnapshot, jiraFieldMatches, keepValueMapping, mappingSignatures, recordFreshWrite, signaturesAfterRun, type SignatureRun, snapshotFieldChanges, startingSignatures, valueMappingReplay, withValueMappings, type MappingReplayDecision } from './linkSnapshots.js';
import { jiraRoutingMismatch } from './jiraRouting.js';
import { handleJiraSubtask } from './subtaskSync.js';
import { freshDescriptionToWrite } from './descriptionImageSync.js';
import { warnSwallowed, type SyncHandlerContext } from './handlerContext.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';
import { redactMappedSecretFields, traceFieldName, traceFieldValue } from '../trace/traceValues.js';
import { isLabelTagMapping, labelTagsSyncedBack, mergeLabelTags, sameLabelTagSet } from './labelTagMerge.js';

/** The link of a Jira issue by its id within a connection, so a moved issue (new key) is still found. */
export function findExistingLinkByJiraId(db: AppDatabase, jiraConnectionId: string, jiraIssueId: string): SyncLink | null {
  const direct = (db as any).getSyncLinkByJiraId?.(jiraConnectionId, jiraIssueId);
  if (direct) return direct;
  const sqlite = (db as any).db;
  if (sqlite && typeof sqlite.prepare === 'function') {
    const row = sqlite.prepare(
      'SELECT id, integration_id, jira_connection_id, fresh_connection_id, jira_issue_id, jira_issue_key, fresh_ticket_id, jira_checksum, fresh_checksum, last_synced_at, metadata FROM sync_links WHERE jira_connection_id = ? AND jira_issue_id = ? LIMIT 1'
    ).get(jiraConnectionId, jiraIssueId) as any;
    if (row) {
      return (db as any).syncLinkFromRow ? (db as any).syncLinkFromRow(row) : {
        id: row.id,
        integrationId: row.integration_id,
        jiraConnectionId: row.jira_connection_id,
        freshConnectionId: row.fresh_connection_id,
        jiraIssueId: row.jira_issue_id,
        jiraIssueKey: row.jira_issue_key,
        freshTicketId: row.fresh_ticket_id,
        jiraChecksum: row.jira_checksum,
        freshChecksum: row.fresh_checksum,
        lastSyncedAt: row.last_synced_at,
        metadata: row.metadata ? JSON.parse(row.metadata) : undefined
      };
    }
  }
  return null;
}

/**
 * The lock of an unlinked Jira issue by its id on its site, held beside its `jira:` key. Moved to another project while
 * its creation is in flight, the issue is read under a new key that another rule on this connection, another connection
 * to the same site (§18) or a manual link could pair a second time. A configuration without a site address (the
 * connections API never stores one) keeps the lock to its connection.
 */
export function issueIdLockKey(config: JiraConfig | null | undefined, jiraConnectionId: string, issueId: string): string {
  return `jiraid:${config?.baseUrl ? connectionSiteKey('jira', config) : jiraConnectionId}:${issueId}`;
}

/** Names a read that returned another key than the one requested (Jira answers a moved issue's old key with its new one). */
function traceReturnedKey(requested: string | undefined, returned: string | undefined): void {
  const trace = currentTrace();
  if (trace && returned !== requested) trace.info(`Jira returned ${returned} for requested ${requested}`, { requested, returned });
}

export async function handleJiraEvent(ctx: SyncHandlerContext, event: JiraSyncEvent): Promise<boolean> {
  const clients = ctx.getClients(event.integrationId);
  if (!clients) {
    ctx.db.addLog({
      id: crypto.randomUUID(),
      triggerSource: event.triggerSource || 'POLLING',
      action: 'UPDATE_TICKET',
      status: 'FAILED',
      message: 'Jira or Freshworks connection is missing'
    });
    throw new Error('Jira or Freshworks connection is missing');
  }

  const { jiraClient, freshClient, jiraConnectionId, freshConnectionId } = clients;
  const jiraConfig = ctx.db.getJiraConnectionConfig(jiraConnectionId)!;

  let issue = event.issue;
  if (!issue || !issue.key) {
    currentTrace()?.warn('Nothing to sync: the event carries no Jira issue or issue key', { triggerSource: event.triggerSource, integrationId: event.integrationId });
    return false;
  }
  traceHandlerStart(event, 'JIRA_TO_FRESH', { jiraKey: issue.key });
  currentTrace()?.phase('read');
  // The issue is read before its lock is taken: a run of the pair that holds the lock now is waited for without a read, and
  // one that releases it during the read makes this run start over (acquireRecordLocks), because the read may predate its
  // writes (Project Pitfalls §35).
  const readMark = ctx.lockMark();
  const eventLink = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, issue.key);
  const eventLockKey = eventLink ? `link:${eventLink.id}` : `jira:${jiraConnectionId}:${issue.key}`;
  if (ctx.lockBusySince(eventLockKey, readMark)) throw new RecordBusyError(eventLockKey, ctx.lockBusyDetail?.(eventLockKey, readMark) ?? undefined);
  let fetchedIssue = false;
  if (event.triggerSource === 'MANUAL' || !issue.fields ||
      issue.fields.summary === undefined || issue.fields.status === undefined ||
      issue.fields.priority === undefined || issue.fields.project === undefined ||
      issue.fields.description === undefined || issue.fields.assignee === undefined) {
    issue = await jiraClient.getIssue(issue.key);
    fetchedIssue = true;
    traceReturnedKey(event.issue?.key, issue.key);
  }
  if (!issue.fields) throw new Error(`Jira issue ${issue.key} has no fields`);

  // Check if this is a SUBTASK
  if (issue.fields?.issuetype?.subtask === true && issue.fields?.parent?.key) {
    const parentLink = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, issue.fields.parent.key);
    traceJiraSource(issue, fetchedIssue, ruleMappingsForTrace(ctx, event.integrationId, parentLink?.integrationId, eventLink?.integrationId));
    const subtaskLock = parentLink ? `link:${parentLink.id}` : `jira:${jiraConnectionId}:${issue.fields.parent.key}`;
    acquireRecordLocks(ctx, [subtaskLock], readMark);
    try {
      return await handleJiraSubtask(ctx.db, issue, jiraClient, freshClient, jiraConnectionId, event.integrationId, event.triggerSource);
    } finally {
      ctx.releaseLock(subtaskLock);
    }
  }

  const jiraKey = issue.key;
  let existingLink = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, jiraKey);
  if (!existingLink && issue.id) {
    existingLink = findExistingLinkByJiraId(ctx.db, jiraConnectionId, String(issue.id));
    if (existingLink) {
      const found = existingLink;
      currentTrace()?.info(`Link found by the Jira issue id ${issue.id}, not by key ${jiraKey}`, { linkId: found.id, storedKey: found.jiraIssueKey });
    }
  }
  traceJiraSource(issue, fetchedIssue, ruleMappingsForTrace(ctx, event.integrationId, existingLink?.integrationId));
  currentTrace()?.phase('rule');
  const lockKey = existingLink ? `link:${existingLink.id}` : `jira:${jiraConnectionId}:${jiraKey}`;
  const idLockKey = !existingLink && issue.id ? issueIdLockKey(jiraConfig, jiraConnectionId, String(issue.id)) : undefined;
  acquireRecordLocks(ctx, idLockKey ? [lockKey, idLockKey] : [lockKey], readMark);

  let acquiredLinkLockKey: string | undefined;
  let failedIntegrationId: string | undefined = event.integrationId;
  let failedFreshId: number | undefined;
  try {
    let wasRekeyed = false;
    // A moved issue keeps its id but gets a new key; follow it under the link lock instead of treating it as a new issue.
    if (issue.id && !ctx.db.getSyncLinkByJiraKey(jiraConnectionId, jiraKey)) {
      const previousKey = ctx.db.rekeyMovedJiraIssue(jiraConnectionId, String(issue.id), jiraKey);
      if (previousKey) {
        wasRekeyed = true;
        const moved = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, jiraKey)!;
        currentTrace()?.info(`Jira issue moved: ${previousKey} is now ${jiraKey} (id ${issue.id}); its link follows it`, { linkId: moved?.id, freshTicketId: moved?.freshTicketId });
        const movedLock = `link:${moved.id}`;
        if (movedLock !== lockKey) {
          if (!ctx.acquireLock(movedLock)) throw new Error(`Sync already in progress for ${movedLock}`);
          acquiredLinkLockKey = movedLock;
        }
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: moved.integrationId,
          jiraKey,
          freshId: moved.freshTicketId,
          triggerSource: event.triggerSource || 'POLLING',
          action: 'UPDATE_TICKET',
          status: 'SUCCESS',
          message: `Jira issue ${previousKey} is now ${jiraKey}; kept its link to Freshworks ticket #${moved.freshTicketId}`
        });
      }
    }
    const projectKey = issue.fields?.project?.key;
    const issueTypeName = issue.fields?.issuetype?.name;

    const link = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, jiraKey);
    traceLink(link, ruleMappingsForTrace(ctx, link?.integrationId ?? event.integrationId));
    let integration: IntegrationRule | null = null;

    if (link) {
      failedIntegrationId = link.integrationId;
      failedFreshId = link.freshTicketId;
      if (event.integrationId && event.integrationId !== link.integrationId) {
        const reason = `Issue ${jiraKey} is already linked under another integration (${link.integrationId})`;
        if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: link.integrationId,
            jiraKey,
            triggerSource: event.triggerSource,
            action: 'UPDATE_TICKET',
            status: 'SKIPPED',
            message: `SKIPPED: Jira issue ${jiraKey}: ${reason}`
          });
        }
        reportDiagnostic(event, 'SKIPPED', reason);
        return false;
      }
      integration = ctx.db.getIntegration(link.integrationId);
    } else {
      const integrations = ctx.db.getAllIntegrations().filter(i => i.enabled && (!event.integrationId || i.id === event.integrationId));
      const unlinked = issue;
      integration = integrations.find(i => jiraRoutingMismatch(i, unlinked) === null) || null;
    }
    // The revision the run uses, read with no await after the rule (a save cannot come between the two reads).
    if (integration) stampRunRuleVersion(ctx.db, integration.id);

    if (!integration || !integration.enabled || integration.direction === 'FRESH_TO_JIRA') {
      let reason = `No matching active integration rule found for project '${projectKey || 'unknown'}' and type '${issueTypeName || 'unknown'}'`;
      if (event.integrationId) {
        const rule = ctx.db.getIntegration(event.integrationId);
        if (rule) {
          const mismatch = jiraRoutingMismatch(rule, issue);
          if (mismatch) reason = mismatch;
          else if (!rule.enabled) reason = `Integration rule '${rule.name}' is disabled`;
        }
      }
      if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: event.integrationId,
          jiraKey,
          triggerSource: event.triggerSource,
          action: 'UPDATE_TICKET',
          status: 'SKIPPED',
          message: `SKIPPED: Jira issue ${jiraKey}: ${reason}`
        });
      }
      reportDiagnostic(event, 'SKIPPED', reason);
      return false;
    }

    // An unlinked record the operator excluded from re-creation (JFSHD-108); a moved issue matches by its id.
    if (!link && ctx.db.isRecordIgnored(integration.id, 'JIRA', jiraKey, issue.id ? String(issue.id) : undefined)) {
      const reason = `Jira issue ${jiraKey} was unlinked with re-creation suppressed for rule '${integration.name}'`;
      if (event.triggerSource === 'MIGRATION' || event.triggerSource === 'MANUAL') {
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: integration.id,
          jiraKey,
          triggerSource: event.triggerSource,
          action: 'UPDATE_TICKET',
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

    // Operating schedule check (weekends & business hours); before the recovery errors, because the other direction's
    // recovery waits for the schedule too (JFSHD-207)
    assertWithinSchedule(integration, event.triggerSource);

    if (!explicitRecoveryResume && !reviewRequired && link?.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA') throw new Error(`Link ${link.id} is awaiting Freshworks creation recovery`);
    if (!explicitRecoveryResume && !reviewRequired && link?.metadata?.pendingJiraDescription) throw new Error(`Link ${link.id} is awaiting Jira description image recovery`);

    // Retry a creation-marker cleanup that failed earlier; before the checksum early return and
    // the conflict policies, which would otherwise skip it. Never fails the sync.
    if (link?.metadata?.pendingMarkerCleanup && !reviewRequired) await cleanupCreationMarker(ctx.db, link, jiraClient, freshClient);

    // Historical migrations and partial payloads may omit subtasks when subtask sync is active.
    if (!fetchedIssue && integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'FRESH_TO_JIRA' && issue.fields.subtasks === undefined) {
      issue = await jiraClient.getIssue(issue.key);
      traceReturnedKey(jiraKey, issue.key);
      if (!issue.fields) throw new Error(`Jira issue ${jiraKey} has no fields`);
      traceJiraSource(issue, true, ruleMappingsForTrace(ctx, integration.id));
    }

    // This run completes a Freshworks creation that was already sent and recovered (JFSHD-98): the issue passed the
    // creation filters then, so neither the trigger filters nor the JQL filter apply again, or the pending flag
    // would never clear. A pair in review is completed only by an explicit resume, so without one they still apply.
    const completesRecoveredCreation = link?.metadata?.pendingCreationRecovery === 'JIRA_TO_FRESH' && (!reviewRequired || explicitRecoveryResume);
    const storedRule = integration;
    const logFilterBypass = (filter: string, condition: string) => ctx.db.addLog({ id: crypto.randomUUID(), integrationId: storedRule.id, jiraKey,
      freshId: link?.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED',
      message: `${filter} not applied: this run completes the recovered creation of Freshworks ticket #${link?.freshTicketId} from Jira issue ${jiraKey}, which no longer matches: ${condition}` });

    // Early trigger filter evaluation before sync
    currentTrace()?.phase('filters');
    if (integration.triggerFilters?.jiraFilters) {
      const activeFilters = resolveActiveTriggerFilters(integration.triggerFilters.jiraFilters, Boolean(link));
      const filtersMatched = activeFilters.length === 0 || matchesTriggerFilters(issue, activeFilters, integration, Boolean(link));
      if (activeFilters.length > 0) traceTriggerFilters(issue, integration.triggerFilters.jiraFilters, integration, Boolean(link), filtersMatched, 'jira');
      if (!filtersMatched) {
        const scope = link ? 'synced' : 'new';
        const filterSummary = describeTriggerFilters(activeFilters);
        if (completesRecoveredCreation) {
          logFilterBypass(`Trigger filters (${scope})`, filterSummary);
        } else {
          const reason = `Did not match trigger filter (${scope}): ${filterSummary}`;
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: integration.id,
            jiraKey,
            // A linked pair's skip carries its ticket, so the pair's history (link details, Audit logs) lists it.
            freshId: link?.freshTicketId,
            triggerSource: event.triggerSource || 'POLLING',
            action: 'UPDATE_TICKET',
            status: 'SKIPPED',
            message: `SKIPPED: Jira issue ${jiraKey} did not match trigger filters (${scope}): ${filterSummary}`
          });
          reportDiagnostic(event, 'SKIPPED', reason);
          return false;
        }
      }
    }

    // The same issue linked, or being created, through another connection to the same Jira site (Project Pitfalls §18).
    if (!link && skipSameSiteRecord(ctx.db, event, integration.id, 'JIRA', jiraConnectionId, jiraKey, issue.id ? String(issue.id) : undefined)) return false;

    // Evaluate the configured query in Jira, including its full JQL semantics.
    if (integration.filterJiraJql) {
      const jqlMatched = await jiraClient.matchesIssueJql(jiraKey, integration.filterJiraJql);
      currentTrace()?.info(jqlMatched ? 'JQL filter matched' : 'JQL filter not matched', { jql: integration.filterJiraJql });
      if (!jqlMatched) {
        if (completesRecoveredCreation) {
          logFilterBypass('JQL filter', integration.filterJiraJql);
        } else {
          const reason = `Did not match integration JQL filter: ${integration.filterJiraJql}`;
          ctx.db.addLog({
            id: crypto.randomUUID(),
            integrationId: integration.id,
            jiraKey,
            freshId: link?.freshTicketId,
            triggerSource: event.triggerSource || 'POLLING',
            action: 'UPDATE_TICKET',
            status: 'SKIPPED',
            message: `SKIPPED: Jira issue ${jiraKey} did not match JQL filter: ${integration.filterJiraJql}`
          });
          reportDiagnostic(event, 'SKIPPED', reason);
          return false;
        }
      }
    }

    if (link && reviewRequired && !explicitRecoveryResume) {
      ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey,
        freshId: link.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED',
        message: CREATION_RECOVERY_REVIEW_MESSAGE });
      reportDiagnostic(event, 'SKIPPED', CREATION_RECOVERY_REVIEW_MESSAGE);
      await ctx.syncJiraResources(issue, jiraKey, link.freshTicketId, link.id, jiraClient, freshClient,
        { ...integration, subtaskSync: { ...integration.subtaskSync, enabled: false } }, event.triggerSource, { allowDescriptionImageSync: false });
      return false;
    }

    // From here on the rule as it applies to this issue: a field mapping whose condition it does not meet is off (JFSHD-95).
    integration = ruleForRecord(storedRule, 'JIRA_TO_FRESH', issue);
    traceMappingConditions(integration, 'JIRA_TO_FRESH', issue);

    // Conflict policies govern field writes; comments and attachments still flow.
    currentTrace()?.phase('baseline');
    let suppressFieldSync = Boolean(link && integration.conflictResolution === 'FRESH_WINS' && event.triggerSource !== 'MANUAL');
    if (suppressFieldSync) currentTrace()?.info('Field sync suppressed by the conflict policy FRESH_WINS: Freshworks is the source of truth for a linked pair', { conflictResolution: integration.conflictResolution, triggerSource: event.triggerSource });
    const allowDescriptionImageSync = (isCreateEvent: boolean, suppressed: boolean): boolean => {
      if (suppressed) return false;
      const mapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', isCreateEvent, m => m.freshField === 'description');
      if (!mapping) return true;
      if (mapping.direction === 'FRESH_TO_JIRA') return false;
      return isCreateEvent ? mapping.syncOnCreate !== false : mapping.syncOnUpdate !== false;
    };

    const rawSummary = issue.fields?.summary || '';
    const rawStatusName = issue.fields?.status?.name || '';
    // Pending-creation detection needs the raw content; everything sent to Freshworks must be marker-free.
    const unstrippedDescHtml = adfToHtml(issue.fields?.description);
    const rawDescHtml = stripCreationMarkersHtml(unstrippedDescHtml);
    const descriptionState = normalizeDescription(rawDescHtml);
    const { snapshot: currentJiraSnapshot, checksum: currentChecksum } = buildJiraBaseline(issue, integration);

    const previousJiraUpdate = link?.metadata?.jiraSnapshot?.updatedAt;
    let targetFreshTicket: FreshTicket | undefined;
    // A stale read (older than the baseline, e.g. a migration page): its status is not the issue's current one.
    const staleUpdate = Boolean(previousJiraUpdate && currentJiraSnapshot.updatedAt &&
      Date.parse(currentJiraSnapshot.updatedAt) < Date.parse(previousJiraUpdate));
    if (staleUpdate) {
      suppressFieldSync = true;
      currentTrace()?.info('Field sync suppressed as a stale update: the issue is older than the one last synced', { issueUpdatedAt: currentJiraSnapshot.updatedAt, lastSyncedJiraUpdate: previousJiraUpdate });
    }

    const jiraMappingSignatures = mappingSignatures(integration, 'JIRA_TO_FRESH');
    const previousJiraMappings = comparedSignatures(link?.metadata?.jiraMappingSignatures, jiraMappingSignatures, integration, 'JIRA_TO_FRESH', currentJiraSnapshot);
    const previousJiraFields = link?.metadata?.jiraSnapshot?.customFields;
    const mappingRun: SignatureRun = {
      current: jiraMappingSignatures, stored: link?.metadata?.jiraMappingSignatures, compared: previousJiraMappings, forced: event.forceFieldSync,
      sourceChanged: mapping => !jiraFieldMatches(previousJiraFields?.[mapping.jiraField], currentJiraSnapshot.customFields?.[mapping.jiraField])
    };
    const jiraMappingChanged = (key: string) => Boolean(previousJiraMappings && previousJiraMappings[key] !== jiraMappingSignatures[key]);
    // A removed label/tag filter leaves no current key, so it is checked by name (changedMappingSignatureKeys).
    const changedJiraConfigKeys = changedMappingSignatureKeys(previousJiraMappings, jiraMappingSignatures);
    const jiraConfigChanged = changedJiraConfigKeys.length > 0;
    if (jiraConfigChanged) currentTrace()?.info(hasConditions(integration, 'JIRA_TO_FRESH') ? 'Mapping configuration, or the field rows whose condition is met, changed since the last sync' : 'Mapping configuration changed since the last sync', { keys: changedJiraConfigKeys });

    if (link && link.jiraChecksum === currentChecksum && !jiraConfigChanged && !event.forceFieldSync && !(wasRekeyed && integration.freshCustomFieldForIssueKey)) {
      const trace = currentTrace();
      if (trace) {
        trace.info('Checksum unchanged: no field sync needed', {
          storedChecksum: link.jiraChecksum, currentChecksum, configChanged: jiraConfigChanged, forceFieldSync: Boolean(event.forceFieldSync),
          comparedFields: [...new Set(['summary', 'description', 'status', 'priority', 'assignee', ...Object.keys(currentJiraSnapshot.customFields ?? {})])],
          note: 'an edit to any other field is not synced'
        });
        trace.hint('NO_CHANGE', 'Checksum unchanged');
      }
      // The status category only places the pair in a sweep group; a link saved before it was recorded gets it here. So do
      // the status, priority and assignee mappings (JFSHD-215, JFSHD-216): the rows are the ones of the last sync here, so
      // this records nothing a later edit of them should be compared with.
      const recordedSnapshot = link.metadata?.jiraSnapshot;
      const categoryOutdated = recordedSnapshot !== undefined && recordedSnapshot.statusCategory !== currentJiraSnapshot.statusCategory;
      const mappedSnapshot = recordedSnapshot && withValueMappings('JIRA', recordedSnapshot, integration);
      const snapshotOutdated = categoryOutdated || mappedSnapshot !== recordedSnapshot;
      // A condition that ended changes no mapped value, so it is recorded here (JFSHD-95), but never from an older read.
      const recordedSignatures = hasConditions(integration, 'JIRA_TO_FRESH') && !staleUpdate ? signaturesAfterRun(mappingRun, integration, 'JIRA_TO_FRESH')
        : link.metadata?.jiraMappingSignatures ?? jiraMappingSignatures;
      if (snapshotOutdated || !isDeepStrictEqual(recordedSignatures, link.metadata?.jiraMappingSignatures)) {
        link.metadata = {
          ...link.metadata,
          jiraMappingSignatures: recordedSignatures,
          ...(snapshotOutdated ? { jiraSnapshot: { ...mappedSnapshot, ...(categoryOutdated ? { statusCategory: currentJiraSnapshot.statusCategory } : {}) } } : {})
        };
        ctx.db.saveSyncLink(link);
      }
      await ctx.syncJiraResources(issue, jiraKey, link.freshTicketId, link.id, jiraClient, freshClient, integration, event.triggerSource, {
        allowDescriptionImageSync: allowDescriptionImageSync(false, suppressFieldSync),
        isCreate: false
      });
      reportDiagnostic(event, 'SYNCED', `Already in sync (linked to Freshworks #${link.freshTicketId}, checksum unchanged)`);
      return true;
    }
    if (link) {
      traceDetail(trace => {
        const storedSnapshot = link.metadata?.jiraSnapshot;
        const reasons = { forceFieldSync: Boolean(event.forceFieldSync), rekeyedWithIssueKeyField: Boolean(wasRekeyed && integration.freshCustomFieldForIssueKey) };
        if (link.jiraChecksum !== currentChecksum) {
          trace.info('Checksum changed', {
            storedChecksum: link.jiraChecksum, currentChecksum,
            ...(storedSnapshot ? { changedFields: snapshotFieldChanges(storedSnapshot, currentJiraSnapshot).map(change => change.field) } : {}),
            ...reasons
          });
        } else {
          trace.info('Checksum unchanged: the fields are compared again', { configChanged: jiraConfigChanged, ...reasons });
        }
      });
    }

    if (link && integration.conflictResolution === 'LAST_WINS' && event.triggerSource !== 'MANUAL') {
      const target = targetFreshTicket = await freshClient.getTicket(link.freshTicketId);
      const sourceTime = Date.parse(currentJiraSnapshot.updatedAt || '');
      const targetTime = Date.parse(target.updated_at || '');
      if (Number.isFinite(sourceTime) && Number.isFinite(targetTime)) {
        const targetChange = targetTime > sourceTime ? firstFieldChange(link.metadata?.freshSnapshot, freshTargetSnapshot(target, integration)) : undefined;
        if (targetChange !== undefined) {
          suppressFieldSync = true;
          traceDetail(trace => trace.info('Field sync suppressed by LAST_WINS: the Freshworks ticket changed after the last sync and is newer', {
            jiraUpdatedAt: currentJiraSnapshot.updatedAt, freshUpdatedAt: target.updated_at,
            sourceTime: new Date(sourceTime).toISOString(), targetTime: new Date(targetTime).toISOString(),
            firstDifference: traceFieldDifference(targetChange.field, targetChange.previous, targetChange.current, integration.fieldMappings)
          }));
        } else {
          traceDetail(trace => {
            const reason = targetTime > sourceTime ? 'the Freshworks ticket is newer but its synced fields did not change since the last sync' : 'the Freshworks ticket is not newer';
            trace.info(`LAST_WINS: no conflict: ${reason}`, { reason, sourceTime: new Date(sourceTime).toISOString(), targetTime: new Date(targetTime).toISOString() });
          });
        }
      } else {
        suppressFieldSync = true;
        currentTrace()?.info('Field sync suppressed by LAST_WINS: the timestamps cannot be compared', { jiraUpdatedAt: currentJiraSnapshot.updatedAt, freshUpdatedAt: target.updated_at });
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: link.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED', message: 'LAST_WINS freshness could not be compared: a timestamp is missing or invalid' });
      }
    }

    const isCreate = !link;
    currentTrace()?.phase('mapping');
    const { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields } =
      await resolveJiraToFreshValues(integration, issue, freshClient, isCreate);
    // A Jira user with no Freshworks agent leaves its field out (JFSHD-106). Named once per Jira change, only by a run
    // that syncs fields, after its write and baseline (a retried run does not repeat it), and on a create only once
    // the ticket exists.
    const newlySkipped = mappedCustomFields.skipped.filter(entry => !previousJiraFields || event.forceFieldSync || (hasConditions(integration, 'JIRA_TO_FRESH') && jiraMappingChanged(entry.field)) ||
      !jiraFieldMatches(previousJiraFields[entry.jiraField], currentJiraSnapshot.customFields?.[entry.jiraField]));
    const undelivered = (mapping: FieldMapping) => mappedCustomFields.skipped.some(entry => entry.field === mapping.freshField && entry.jiraField === mapping.jiraField);
    const logSkippedFreshFields = (freshId: number, action: 'CREATE_TICKET' | 'UPDATE_TICKET') => {
      if (newlySkipped.length === 0) return;
      ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId, triggerSource: event.triggerSource || 'POLLING',
        action, status: 'SKIPPED',
        message: `Freshworks field value not written: ${newlySkipped.map(entry => `${entry.field} (${entry.reason})`).join('; ')}` });
    };

    if (!link) {
      // --- CREATE TICKET IN FRESHSERVICE ---
      const { createSubject, description } = buildJiraToFreshCreateInput(integration, jiraKey, rawSummary, rawDescHtml, mappedCustomFields,
        ctx.db.getFreshConnectionConfig(freshConnectionId)?.platform ?? 'freshservice');
      // The link stores the Jira issue id, so it must be known before the ticket is created remotely.
      const jiraIssueId = issue.id ?? (await jiraClient.getIssue(jiraKey)).id;
      if (!jiraIssueId) throw new Error(`Jira issue ${jiraKey} has no id; the Freshworks ticket was not created`);
      // Reject invalid local mappings before reserving an uncertain remote create.
      preflightFreshCreatePayload(integration, { mappedStatus, mappedPriority, mappedResponderId }, mappedCustomFields);
      guardPendingCreationTarget(ctx.db, 'JIRA_TO_FRESH', unstrippedDescHtml);
      // Again with no await before createWithRecovery begins its intent: a concurrent creation through a same-site
      // connection (bulk migration, manual link) has begun its intent or saved its link by now (Project Pitfalls §18).
      if (skipSameSiteRecord(ctx.db, event, integration.id, 'JIRA', jiraConnectionId, jiraKey, String(jiraIssueId))) return false;
      currentTrace()?.phase('write');
      let recoveredCreation = false;
      // The number of fields the create sent, for the trace summary only: counted once the create returned.
      let sentCreateFields: number | undefined;
      const createdTicket = await createWithRecovery({
        db: ctx.db, direction: 'JIRA_TO_FRESH', sourceId: jiraKey, sourceConnectionId: jiraConnectionId, integrationId: integration.id,
        onRecovered: () => { recoveredCreation = true; },
        valid: (ticket: FreshTicket) => Number.isSafeInteger(Number(ticket?.id)) && Number(ticket.id) > 0,
        find: marker => findFreshCreationMarker(freshClient, marker, ctx.db.getCreationIntent('JIRA_TO_FRESH', jiraKey, jiraConnectionId)!.createdAt, undefined,
          freshCreateWorkspace(integration, mappedCustomFields)),
        create: async marker => {
          const createInput: Parameters<FreshClient['createTicket']>[0] = {
        subject: createSubject,
        description: `${description}<p>${marker}</p>`,
        status: mappedStatus,
        priority: mappedPriority,
        responderId: mappedResponderId,
        departmentId: integration.freshDepartmentId,
        groupId: integration.freshGroupId,
        productId: integration.freshProductId,
        workspaceId: integration.freshWorkspaceId,
        ticketType: integration.freshTicketType,
        standardFields: mappedCustomFields.standard,
        customFields: mappedCustomFields.custom
          };
          traceDetail(trace => {
            trace.info('Creating Freshworks ticket', { ...redactMappedSecretFields(createInput, integration.fieldMappings), customFields: redactMappedSecretFields(createInput.customFields, integration.fieldMappings) });
            const { standardFields, customFields, ...topLevel } = createInput;
            sentCreateFields = Object.values(topLevel).filter(value => value !== undefined).length +
              Object.keys(standardFields ?? {}).length + Object.keys(customFields ?? {}).length;
          });
          // With the codes that were sent, so that a run that finishes this creation later does not take today's Jira value for them.
          return { ...sentFreshCodes(mappedCustomFields.standard), ...await freshClient.createTicket(createInput) };
        }
      });

      const freshTicketId = createdTicket.id;
      const createdTrace = currentTrace();
      if (createdTrace) {
        createdTrace.addRecord(freshTicketId);
        createdTrace.setMeta({ freshId: freshTicketId });
        createdTrace.info(recoveredCreation ? `Recovered Freshworks ticket #${freshTicketId}, created by an earlier attempt` : `Created Freshworks ticket #${freshTicketId}`, { id: freshTicketId });
        if (!recoveredCreation && sentCreateFields !== undefined) createdTrace.count('fields.written', sentCreateFields);
      }
      currentTrace()?.phase('link');
      const newLinkId = crypto.randomUUID();
      const creationMarker = ctx.db.getCreationIntent('JIRA_TO_FRESH', jiraKey, jiraConnectionId)!.marker;

      const newLinkLock = `link:${newLinkId}`;
      if (!ctx.acquireLock(newLinkLock)) throw new Error(`Sync already in progress for ${newLinkLock}`);
      acquiredLinkLockKey = newLinkLock;

      reportDiagnostic(event, 'SYNCED', `Created Freshworks ticket #${freshTicketId} from Jira ${jiraKey}`);

      const newLink: SyncLink = {
        id: newLinkId,
        integrationId: integration.id,
        jiraIssueId,
        jiraIssueKey: jiraKey,
        freshTicketId,
        jiraChecksum: recoveredCreation ? undefined : currentChecksum,
        freshChecksum: undefined,
        lastSyncedAt: new Date().toISOString(),
        metadata: {
          pendingCreationRecovery: recoveredCreation ? 'JIRA_TO_FRESH' : undefined,
          pendingMarkerCleanup: { target: 'FRESH', marker: creationMarker },
          jiraMappingSignatures: signaturesAfterRun({ current: jiraMappingSignatures, undelivered }, integration, 'JIRA_TO_FRESH'),
          freshMappingSignatures: startingSignatures(integration, 'FRESH_TO_JIRA', createdTicket),
          jiraSnapshot: recoveredCreation ? undefined : currentJiraSnapshot,
          freshSnapshot: withValueMappings('FRESH', {
            summary: createdTicket.subject,
            description: createdTicket.description ?? `${description}<p>${creationMarker}</p>`,
            status: createdTicket.status,
            priority: createdTicket.priority,
            assignee: createdTicket.responder_id,
            customFields: extractFreshCustomFields(createdTicket, integration.fieldMappings)
          }, integration)
        }
      };
      ctx.db.saveSyncLink(newLink);
      // Only now, once the link is durable: what Freshservice put into fields its answer leaves out is no later edit (JFSHD-222).
      const { written, read } = unknownAfterCreation(integration, createdTicket);
      if (written.length || read.length) {
        const stored = await completeFreshAnswer(freshClient, freshTicketId, createdTicket, [...written, ...read]);
        const { freshSnapshot } = newLink.metadata!;
        const rows = integration.fieldMappings.filter(m => written.some(key => freshTargetField(m.freshField) === `standard.${key}`));
        newLink.metadata = { ...newLink.metadata, freshMappingSignatures: startingSignatures(integration, 'FRESH_TO_JIRA', stored),
          freshSnapshot: { ...freshSnapshot, customFields: { ...freshSnapshot?.customFields, ...extractFreshCustomFields(stored, rows) } } };
        ctx.db.saveSyncLink(newLink);
      }
      if (recoveredCreation) ctx.db.enqueuePollingEntities(integration.id, 'JIRA_TO_FRESH', [jiraKey]);

      // Linking steps: ticket id field, remote link, Jira link field and pairing comment/note (JFSHD-108).
      await writeLinkArtifacts(ctx.db, jiraClient, freshClient, {
        integration, linkId: newLinkId, jiraKey, freshTicketId, jiraBaseUrl: jiraConfig.baseUrl, remoteLinkStatus: createdTicket.status,
        ticketIdToJira: true, jiraLinkToFresh: !recoveredCreation, pairing: !recoveredCreation
      });

      ctx.db.addLog({
        id: crypto.randomUUID(),
        integrationId: integration.id,
        jiraKey,
        freshId: freshTicketId,
        triggerSource: event.triggerSource || 'POLLING',
        action: 'CREATE_TICKET',
        status: 'SUCCESS',
        message: `Created Freshworks ticket #${freshTicketId} from Jira ${jiraKey}`
      });
      logSkippedFreshFields(freshTicketId, 'CREATE_TICKET');

      if (!recoveredCreation) {
        await ctx.syncJiraResources(issue, jiraKey, freshTicketId, newLinkId, jiraClient, freshClient, integration, event.triggerSource, {
          allowDescriptionImageSync: allowDescriptionImageSync(true, false),
          isCreate: true
        });
      }

      // Last, once the link is durable; a failure keeps pendingMarkerCleanup for the next run.
      await cleanupCreationMarker(ctx.db, { jiraConnectionId, jiraKey }, jiraClient, freshClient);
    } else {
      // --- UPDATE TICKET IN FRESHSERVICE ---
      if (!suppressFieldSync) {
        const updatePayload: Parameters<FreshClient['updateTicket']>[1] = {};
        const summaryMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'subject' || m.freshField === 'title');
        const descriptionMapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === 'description');
        const syncSummary = !summaryMapping || (summaryMapping.direction !== 'FRESH_TO_JIRA' && summaryMapping.syncOnUpdate !== false);
        const syncDescription = !descriptionMapping || (descriptionMapping.direction !== 'FRESH_TO_JIRA' && descriptionMapping.syncOnUpdate !== false);
        const summaryValue = jiraToFreshUpdateSubject(integration, summaryMapping, mappedCustomFields, rawSummary, link.freshTicketId);
        const descriptionValue = descriptionMapping ? mappedCustomFields.description : rawDescHtml;
        const findStandardMapping = (field: string) => findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => {
          const classified = classifyFreshField(m.freshField);
          return classified.kind === 'standard' && classified.key === field;
        });
        const hasStandardMapping = (field: string) => Boolean(findStandardMapping(field));
        // While a Freshworks -> Jira status write is unfinished (a transition path stopped part way, or a creation's initial
        // status), the baseline holds a status the sync reached on the way: only a real Jira change since then is copied,
        // never that status itself (a forced run or a mapping change would revert the ticket). Not for a Jira -> Freshworks rule
        // or an explicit creation-recovery resume, which hands the pair to Jira.
        // A Freshworks status a Freshworks -> Jira run deliberately left unsynced (JFSHD-214) is held the same way while the
        // ticket still has it: a forced run or a status row edit does not write the Jira status over it.
        const unsynced = link.metadata?.unsyncedStatus;
        const statusHold = explicitRecoveryResume ? { pendingHeld: false, freshStatusKept: false } : jiraStatusHold(link, integration);
        const jiraStatusHeld = statusHold.pendingHeld || statusHold.freshStatusKept;
        const prevJiraSnapshot = jiraBaselineUnderHold(statusHold, link.metadata?.jiraSnapshot, currentJiraSnapshot);
        const heldStatusMapping = (mapping: FieldMapping | undefined): boolean => holdsStatusMapping(statusHold, mapping);
        // Trace only (Project Pitfalls §48): the fields this run leaves unchanged or out of the update, and why. Without a
        // session it stays undefined, and the optional calls below evaluate nothing.
        const fieldDecision = currentTrace() ? { unchanged: [] as string[], excluded: [] as Array<{ field: string; reason: string }>, added: [] as Array<{ field: string; reason: string }> } : undefined;
        /** Notes a field left out of the update: unchanged without a reason, excluded with one. */
        const noteLeftOut = fieldDecision ? (field: string, reason: string | undefined) => {
          if (reason) fieldDecision.excluded.push({ field, reason });
          else fieldDecision.unchanged.push(field);
        } : undefined;
        const notOnUpdate = (mapping: FieldMapping | undefined) => mapping?.direction === 'FRESH_TO_JIRA' ? 'its field mapping is Freshworks → Jira only' : 'its field mapping does not sync on update';
        const ownedByMapping = (field: string) => `an explicit standard field mapping owns ${field}`;
        const heldStatusReason = () => link.metadata?.pendingJiraTransition || link.metadata?.pendingPostCreate
          ? `the Jira status is held while a Freshworks → Jira status write is unfinished (${link.metadata?.pendingJiraTransition ? 'pendingJiraTransition: a transition path stopped part way' : 'pendingPostCreate: the initial status of a creation'})`
          : `the Jira status is held: the ticket keeps Freshworks status ${String(unsynced?.status)}, which a Freshworks → Jira run left unsynced (unsyncedStatus)`;
        // A Jira status the rule's status rows do not cover is left alone on the Freshworks side (JFSHD-214): set when this
        // run would have written the status, logged once after the link is saved so a retried run does not repeat it.
        let statusLeftUnchanged = false;
        const noStatusRow = `no Jira → Freshworks status row for Jira status ${JSON.stringify(rawStatusName)}`;

        if (!prevJiraSnapshot) {
          // No baseline snapshot: full sync
          if (syncSummary) updatePayload.subject = summaryValue;
          else noteLeftOut?.('subject', notOnUpdate(summaryMapping));
          if (syncDescription) updatePayload.description = descriptionValue;
          else noteLeftOut?.('description', notOnUpdate(descriptionMapping));
          // A held status (an unfinished Freshworks -> Jira status write, or a ticket status left unsynced, JFSHD-214) is not
          // written either: without a baseline no Jira change since the hold can be shown.
          if (!hasStandardMapping('status')) {
            if (jiraStatusHeld) noteLeftOut?.('status', heldStatusReason());
            else {
              updatePayload.status = mappedStatus;
              if (mappedStatus === undefined) statusLeftUnchanged = true;
            }
          } else noteLeftOut?.('status', ownedByMapping('status'));
          if (!hasStandardMapping('priority')) updatePayload.priority = mappedPriority;
          else noteLeftOut?.('priority', ownedByMapping('priority'));
          if (!hasStandardMapping('responder_id')) updatePayload.responderId = mappedResponderId;
          else noteLeftOut?.('responderId', ownedByMapping('responder_id'));
          const notHeld = (entries: Record<string, any>, mappingOf: (key: string) => FieldMapping | undefined) => Object.fromEntries(Object.entries(entries).filter(([key]) => {
            if (!heldStatusMapping(mappingOf(key))) return true;
            noteLeftOut?.(key, heldStatusReason());
            return false;
          }));
          const custom = notHeld(mappedCustomFields.custom ?? {}, key =>
            findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => freshTargetField(m.freshField) === `custom.${key}`));
          if (Object.keys(custom).length > 0) updatePayload.customFields = custom;
          Object.assign(updatePayload, notHeld(mappedCustomFields.standard ?? {}, findStandardMapping));
        } else {
          // Property-by-property comparison (JiraArtifactsComparator pattern)
          /** The baseline and current values of a mapping's Jira source field, as {@link mappingSourceChanged} compares them. */
          const mappingSourceValues = (mapping: FieldMapping) => {
            const key = mapping.jiraField;
            const canonical = key.replace(/^fields\./, '');
            const previous = Object.hasOwn(prevJiraSnapshot.customFields || {}, key) ? prevJiraSnapshot.customFields![key] : (canonical === 'summary' ? prevJiraSnapshot.summary : canonical === 'description' ? normalizeDescription(prevJiraSnapshot.description) : undefined);
            return { previous, current: currentJiraSnapshot.customFields?.[key] };
          };
          const mappingSourceChanged = (mapping: FieldMapping) => {
            const { previous, current } = mappingSourceValues(mapping);
            return !jiraFieldMatches(previous, current);
          };
          const summaryChanged = event.forceFieldSync || (summaryMapping ? mappingSourceChanged(summaryMapping) || jiraMappingChanged(summaryMapping.freshField) : prevJiraSnapshot.summary !== currentJiraSnapshot.summary);
          const descChanged = event.forceFieldSync || (descriptionMapping ? mappingSourceChanged(descriptionMapping) || jiraMappingChanged(descriptionMapping.freshField) : normalizeDescription(prevJiraSnapshot.description) !== descriptionState);
          // An edit of the status rows, the priority rows or the user mappings re-sends a value only when a row now maps the
          // recorded Jira value to something else than it was last sent with (JFSHD-215, JFSHD-216).
          const statusReplay = valueMappingReplay('status', 'JIRA', prevJiraSnapshot, integration, jiraMappingChanged('@status'));
          const statusChanged = jiraStatusHeld
            ? prevJiraSnapshot.status !== currentJiraSnapshot.status
            : event.forceFieldSync || statusReplay.replay || prevJiraSnapshot.status !== currentJiraSnapshot.status;
          const priorityReplay = valueMappingReplay('priority', 'JIRA', prevJiraSnapshot, integration, jiraMappingChanged('@priority'));
          const assigneeReplay = valueMappingReplay('assignee', 'JIRA', prevJiraSnapshot, integration, jiraMappingChanged('@assignee'));
          const priorityChanged = event.forceFieldSync || priorityReplay.replay || prevJiraSnapshot.priority !== currentJiraSnapshot.priority;
          const assigneeChanged = event.forceFieldSync || assigneeReplay.replay || prevJiraSnapshot.assignee !== currentJiraSnapshot.assignee;
          // A status without a row next to other rows is not sent, also in a forced run.
          if (!statusChanged || mappedStatus === undefined) keepValueMapping('status', 'JIRA', prevJiraSnapshot, currentJiraSnapshot, integration);
          if (!priorityChanged) keepValueMapping('priority', 'JIRA', prevJiraSnapshot, currentJiraSnapshot, integration);
          if (!assigneeChanged) keepValueMapping('assignee', 'JIRA', prevJiraSnapshot, currentJiraSnapshot, integration);
          // Why each field tested changed, read from the same flags and closures as the decision, in its order.
          traceDetail(trace => {
            const forced = Boolean(event.forceFieldSync);
            const sourceDifference = (field: string, mapping: FieldMapping) => {
              const { previous, current } = mappingSourceValues(mapping);
              return { jiraField: mapping.jiraField, ...traceFieldDifference(field, previous, current, [mapping]) };
            };
            const mappedWhy = (mapping: FieldMapping) => forced ? 'forced' : mappingSourceChanged(mapping) ? 'value changed' : 'mapping changed';
            /** The priority or assignee: why it changed, or that an edit of its rows does not send it again. */
            const traceValueField = (field: 'priority' | 'assignee', freshField: string, changed: boolean, decision: MappingReplayDecision) => {
              const mappings = { rows: decision.reason, recordedMapping: decision.recorded ?? null, currentMapping: decision.current ?? null };
              if (changed) {
                trace.debug(`Change detection: ${field} changed`, { ...traceFieldDifference(field, prevJiraSnapshot[field], currentJiraSnapshot[field]),
                  why: forced ? 'forced' : decision.replay ? 'mapping changed' : 'value changed', ...(!forced && decision.replay ? mappings : {}) });
              } else if (decision.reason !== 'rows unchanged' && !hasStandardMapping(freshField)) {
                trace.debug(`The ${field} mappings changed, but no ${field === 'assignee' ? 'user mapping by account id' : 'row'} maps the recorded Jira ${field} differently: the ${field} is not sent again`, mappings);
              }
            };
            if (summaryChanged) {
              trace.debug('Change detection: summary changed', summaryMapping
                ? { ...sourceDifference('summary', summaryMapping), why: mappedWhy(summaryMapping) }
                : { ...traceFieldDifference('summary', prevJiraSnapshot.summary, currentJiraSnapshot.summary), why: forced ? 'forced' : 'value changed' });
            }
            if (descChanged) {
              trace.debug('Change detection: description changed', descriptionMapping
                ? { ...sourceDifference('description', descriptionMapping), why: mappedWhy(descriptionMapping) }
                : { ...traceFieldDifference('description', normalizeDescription(prevJiraSnapshot.description), descriptionState), why: forced ? 'forced' : 'value changed' });
            }
            if (statusChanged) {
              trace.debug('Change detection: status changed', { ...traceFieldDifference('status', prevJiraSnapshot.status, currentJiraSnapshot.status),
                why: jiraStatusHeld ? 'held status' : forced ? 'forced' : statusReplay.replay ? 'mapping changed' : 'value changed',
                // The status rows' comparison only when it is the reason (not for a held status or a forced run).
                ...(!jiraStatusHeld && !forced && statusReplay.replay ? { statusRows: statusReplay.reason, recordedMapping: statusReplay.recorded ?? null, currentMapping: statusReplay.current ?? null } : {}) });
            } else if ((statusReplay.reason === 'same mapping' || statusReplay.reason === 'no row') && !hasStandardMapping('status')) {
              trace.debug(`Status rows changed, but ${statusReplay.reason === 'no row' ? `none maps Jira status ${JSON.stringify(prevJiraSnapshot.status)} now`
                : `they still map Jira status ${JSON.stringify(prevJiraSnapshot.status)} to Freshworks status ${String(statusReplay.current?.to)}`}: the status is not sent again`,
                { recordedMapping: statusReplay.recorded, currentMapping: statusReplay.current });
            }
            traceValueField('priority', 'priority', priorityChanged, priorityReplay);
            traceValueField('assignee', 'responder_id', assigneeChanged, assigneeReplay);
          });

          if (summaryChanged && syncSummary && summaryValue !== undefined) {
            updatePayload.subject = summaryValue;
          } else noteLeftOut?.('subject', !syncSummary ? notOnUpdate(summaryMapping) : summaryChanged ? 'no value to write' : undefined);
          if (descChanged && syncDescription && descriptionValue !== undefined) {
            updatePayload.description = descriptionValue;
          } else noteLeftOut?.('description', !syncDescription ? notOnUpdate(descriptionMapping) : descChanged ? 'no value to write' : undefined);
          if (statusChanged && !hasStandardMapping('status') && mappedStatus !== undefined) {
            updatePayload.status = mappedStatus;
          } else {
            if (statusChanged && !hasStandardMapping('status')) statusLeftUnchanged = true;
            noteLeftOut?.('status', hasStandardMapping('status') ? ownedByMapping('status') : statusChanged ? noStatusRow
              // Held back only when this run would otherwise have written it: forced, or the rows now map the status differently.
              : jiraStatusHeld && (event.forceFieldSync || statusReplay.replay) ? heldStatusReason() : undefined);
          }
          if (priorityChanged && !hasStandardMapping('priority') && mappedPriority !== undefined) {
            updatePayload.priority = mappedPriority;
          } else noteLeftOut?.('priority', hasStandardMapping('priority') ? ownedByMapping('priority') : priorityChanged ? 'no mapped value' : undefined);
          if (assigneeChanged && !hasStandardMapping('responder_id') && mappedResponderId !== undefined) {
            updatePayload.responderId = mappedResponderId;
          } else noteLeftOut?.('responderId', hasStandardMapping('responder_id') ? ownedByMapping('responder_id') : assigneeChanged ? 'no mapped value' : undefined);

          if (mappedCustomFields.custom && Object.keys(mappedCustomFields.custom).length > 0) {
            const changedCustoms: Record<string, any> = {};
            for (const [freshKey, freshVal] of Object.entries(mappedCustomFields.custom)) {
              const mapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => freshTargetField(m.freshField) === `custom.${freshKey}`);
              const jiraFieldKey = mapping?.jiraField;
              if (
                (!heldStatusMapping(mapping) && (event.forceFieldSync || (mapping && jiraMappingChanged(mapping.freshField)) || !jiraFieldKey)) ||
                !jiraFieldMatches(prevJiraSnapshot.customFields?.[jiraFieldKey!], currentJiraSnapshot.customFields?.[jiraFieldKey!])
              ) {
                changedCustoms[freshKey] = freshVal;
                traceDetail(trace => {
                  const previous = prevJiraSnapshot.customFields?.[jiraFieldKey!];
                  const current = currentJiraSnapshot.customFields?.[jiraFieldKey!];
                  const why = heldStatusMapping(mapping) ? 'held status' : event.forceFieldSync ? 'forced'
                    : mapping && jiraMappingChanged(mapping.freshField) ? 'mapping changed' : !jiraFieldKey ? 'no field mapping names its Jira field' : 'value changed';
                  const name = traceFieldName(freshKey, mapping ? [mapping] : []);
                  trace.debug(`Change detection: ${jiraFieldKey ?? freshKey} changed`, {
                    freshField: freshKey, jiraField: jiraFieldKey, previous: traceFieldValue(name, previous), current: traceFieldValue(name, current), why, rule: compareJiraField(previous, current).rule
                  });
                });
              } else {
                noteLeftOut?.(freshKey, heldStatusMapping(mapping) && (event.forceFieldSync || (mapping && jiraMappingChanged(mapping.freshField)) || !jiraFieldKey) ? heldStatusReason() : undefined);
              }
            }
            if (Object.keys(changedCustoms).length > 0) {
              updatePayload.customFields = changedCustoms;
            }
          }
          for (const [freshKey, value] of Object.entries(mappedCustomFields.standard || {})) {
            const mapping = findStandardMapping(freshKey);
            if (heldStatusMapping(mapping)
              ? mappingSourceChanged(mapping!)
              : event.forceFieldSync || (mapping && (jiraMappingChanged(mapping.freshField) || mappingSourceChanged(mapping) ||
                (isLabelTagMapping(mapping) && jiraMappingChanged('@labelTagFilter'))))) {
              updatePayload[freshKey] = value;
              traceDetail(trace => {
                const values = mapping ? mappingSourceValues(mapping) : undefined;
                const why = heldStatusMapping(mapping) ? 'held status' : event.forceFieldSync ? 'forced'
                  : mapping && jiraMappingChanged(mapping.freshField) ? 'mapping changed' : mapping && mappingSourceChanged(mapping) ? 'value changed' : 'label/tag filter changed';
                const name = traceFieldName(freshKey, mapping ? [mapping] : []);
                trace.debug(`Change detection: ${mapping?.jiraField ?? freshKey} changed`, {
                  freshField: freshKey, jiraField: mapping?.jiraField, previous: traceFieldValue(name, values?.previous), current: traceFieldValue(name, values?.current), why,
                  ...(values ? { rule: compareJiraField(values.previous, values.current).rule } : {})
                });
              });
            } else {
              noteLeftOut?.(freshKey, heldStatusMapping(mapping) && (event.forceFieldSync || jiraMappingChanged(mapping!.freshField) ||
                (isLabelTagMapping(mapping!) && jiraMappingChanged('@labelTagFilter'))) ? heldStatusReason() : undefined);
            }
          }
        }

        // Labels -> tags: only the labels added or removed since the last sync change the ticket's current tags, so tags
        // that never came from Jira stay; without a usable baseline nothing is removed (JFSHD-110). Read before any write.
        const tagsMapping = findStandardMapping('tags');
        let tagsDelta: Omit<Parameters<typeof mergeLabelTags>[0], 'target'> | undefined;
        if (updatePayload.tags !== undefined && tagsMapping && isLabelTagMapping(tagsMapping)) {
          const unionOnly = !prevJiraSnapshot || event.forceFieldSync || jiraMappingChanged(tagsMapping.freshField) || jiraMappingChanged('@labelTagFilter');
          const target = targetFreshTicket ??= await freshClient.getTicket(link.freshTicketId);
          tagsDelta = {
            mapping: tagsMapping, direction: 'JIRA_TO_FRESH', filter: integration.labelTagFilter,
            source: currentJiraSnapshot.customFields?.[tagsMapping.jiraField],
            base: unionOnly ? undefined : prevJiraSnapshot.customFields?.[tagsMapping.jiraField]
          };
          const merged = mergeLabelTags({ ...tagsDelta, target: target.tags });
          if (sameLabelTagSet(merged, target.tags)) {
            delete updatePayload.tags;
            noteLeftOut?.('tags', 'the label/tag merge leaves the ticket tags as they are');
          } else updatePayload.tags = merged;
        }

        for (const key of Object.keys(updatePayload)) {
          if (updatePayload[key] === undefined) {
            delete updatePayload[key];
            noteLeftOut?.(key, 'no value to write');
          }
        }
        if (updatePayload.type !== undefined && !await freshUpdateWritesType(ctx.db.getFreshConnectionConfig(freshConnectionId)?.platform,
          updatePayload.type, async () => targetFreshTicket ??= await freshClient.getTicket(link.freshTicketId))) {
          delete updatePayload.type;
          noteLeftOut?.('type', 'equal to the Freshservice ticket type, which a field mapping never changes');
        }
        if (updatePayload.description !== undefined) {
          const target = targetFreshTicket ?? await freshClient.getTicket(link.freshTicketId);
          targetFreshTicket = target;
          const description = await freshDescriptionToWrite(ctx.db, issue, jiraKey, link, jiraClient, freshClient, integration, updatePayload.description, target);
          if (description === undefined) {
            delete updatePayload.description;
            noteLeftOut?.('description', 'held back by the description image step');
          } else updatePayload.description = description;
        }
        if (integration.freshCustomFieldForIssueKey && updatePayload.customFields?.[integration.freshCustomFieldForIssueKey] === undefined) {
          const keyField = integration.freshCustomFieldForIssueKey;
          const target = targetFreshTicket ?? await freshClient.getTicket(link.freshTicketId);
          targetFreshTicket = target;
          if (target.custom_fields?.[keyField] !== jiraKey) {
            updatePayload.customFields = { ...updatePayload.customFields, [keyField]: jiraKey };
            fieldDecision?.added.push({ field: keyField, reason: `the Freshworks field for the Jira issue key does not hold ${jiraKey}` });
          }
        }
        // A ticket that is Resolved or Closed after the update can require more fields on the Freshworks side, whatever the
        // update writes (JFSHD-218). An update with nothing to write stays empty.
        let bypassMandatory = false;
        const hasResolveSettings = Boolean(integration.freshResolveFields?.length) || integration.freshBypassMandatoryOnResolve === true;
        if (hasResolveSettings && Object.keys(updatePayload).length > 0 &&
          await leavesFreshTicketClosed(updatePayload, async () => targetFreshTicket ??= await freshClient.getTicket(link.freshTicketId))) {
          if (integration.freshResolveFields?.length) {
            const target = targetFreshTicket ??= await freshClient.getTicket(link.freshTicketId);
            const reason = `a resolve field: ${updatePayload.status === undefined ? 'the ticket is Resolved or Closed' : 'the update closes the ticket'}`;
            const resolveFieldsAdded = addFreshResolveFields(updatePayload, integration.freshResolveFields, target, jiraKey);
            fieldDecision?.added.push(...resolveFieldsAdded.map(field => ({ field, reason })));
            await startFreshDatesAtLocalMidnight(updatePayload.customFields ?? {}, freshClient, integration.freshWorkspaceId);
          }
          bypassMandatory = integration.freshBypassMandatoryOnResolve === true;
        }
        const updatedFields = Object.keys(updatePayload);
        const hasFieldUpdates = updatedFields.length > 0;
        const previousTags = link.metadata?.freshSnapshot?.customFields?.tags;
        // The number of fields the update writes, for the trace summary only: counted once the write resolved.
        let writtenFieldCount: number | undefined;
        if (fieldDecision) {
          traceDetail(trace => {
            const write = [...updatedFields.filter(key => key !== 'customFields'), ...Object.keys(updatePayload.customFields ?? {})];
            const { unchanged, excluded, added } = fieldDecision;
            for (const { field, reason } of excluded) trace.debug(`Excluded from the update: ${field}`, { reason });
            for (const { field, reason } of added) trace.debug(`Added to the update: ${field}`, { reason });
            trace.info(`Field update decision: write [${write.join(', ')}], unchanged [${unchanged.join(', ')}], excluded [${excluded.map(entry => entry.field).join(', ')}]`,
              { baseline: Boolean(prevJiraSnapshot), write, unchanged, excluded, ...(added.length ? { added } : {}) });
            writtenFieldCount = write.length;
            trace.count('fields.unchanged', unchanged.length);
            trace.count('fields.skipped', mappedCustomFields.skipped.length + excluded.length);
          });
        }
        currentTrace()?.phase('write');
        if (hasFieldUpdates) {
          currentTrace()?.info(`Updating Freshworks ticket #${link.freshTicketId}${bypassMandatory ? ' (bypassing mandatory fields)' : ''}`,
            { ...redactMappedSecretFields(updatePayload, integration.fieldMappings), ...(updatePayload.customFields ? { customFields: redactMappedSecretFields(updatePayload.customFields, integration.fieldMappings) } : {}) });
          const updatedTicket = bypassMandatory
            ? await freshClient.updateTicket(link.freshTicketId, updatePayload, { bypassMandatory: true })
            : await freshClient.updateTicket(link.freshTicketId, updatePayload);
          currentTrace()?.info(`Updated Freshworks ticket #${link.freshTicketId}`, { fields: updatedFields });
          if (writtenFieldCount !== undefined) currentTrace()?.count('fields.written', writtenFieldCount);
          recordFreshWrite(link, integration, updatePayload, await completeFreshAnswer(freshClient, link.freshTicketId, updatedTicket, clearedFreshFields(updatePayload)), true);
        }
        // The written tags also hold the ticket's own tag edits not yet copied to Jira; a tags baseline that took them in
        // would hide them from the Freshworks -> Jira run. That baseline only moves by this run's difference, also when
        // the ticket already held the result and nothing was written (JFSHD-110). The checksum is cleared as by
        // recordFreshWrite, so the Freshworks -> Jira run compares against the moved baseline instead of returning early.
        const freshSnapshot = link.metadata?.freshSnapshot;
        if (tagsDelta && freshSnapshot && labelTagsSyncedBack(integration, 'JIRA_TO_FRESH')) {
          link.metadata = { ...link.metadata, freshSnapshot: { ...freshSnapshot, customFields: { ...freshSnapshot.customFields, tags: mergeLabelTags({ ...tagsDelta, target: previousTags }) } } };
          link.freshChecksum = undefined;
        }

        // Write Fresh ticket ID into Jira custom field if configured and not yet set
        if (integration.jiraCustomFieldForTicketId) {
          const currentVal = issue.fields?.[integration.jiraCustomFieldForTicketId];
          if (!currentVal) {
            try {
              await jiraClient.updateIssue(jiraKey, {
                [integration.jiraCustomFieldForTicketId]: String(link.freshTicketId)
              });
            } catch (error) { warnSwallowed('Writing Freshworks ticket id to Jira custom field', jiraKey, error); }
          }
        }

        currentTrace()?.phase('link');
        const jiraStatusMoved = prevJiraSnapshot !== undefined && prevJiraSnapshot.status !== currentJiraSnapshot.status;
        link.metadata = {
          ...(link.metadata || {}),
          pendingCreationRecovery: undefined,
          creationRecoveryNeedsReview: undefined,
          // A Jira move copied to the ticket settles the pair's status: a resume would send it back as an echo (JFSHD-217). One
          // that was not copied (no status row) leaves the creation's initial status to the resume.
          pendingPostCreate: explicitRecoveryResume || (jiraStatusMoved && updatedFields.includes('status')) ? undefined : link.metadata?.pendingPostCreate,
          pendingJiraDescription: explicitRecoveryResume ? undefined : link.metadata?.pendingJiraDescription,
          // Someone moved the issue away from the status an unfinished transition path reached: that change is Jira's
          // (copied above), so Freshworks -> Jira no longer finishes the path; a Jira -> Freshworks rule never would.
          pendingJiraTransition: integration.direction === 'JIRA_TO_FRESH' || jiraStatusMoved ? undefined : link.metadata?.pendingJiraTransition,
          // The Jira status this run left unsynced is kept from forced writes the other way; a status written clears it. Only a
          // skip of a real Jira status change (or a full sync) records it: a skip that a forced run or a row edit caused does not.
          unsyncedStatus: statusLeftUnchanged && (!prevJiraSnapshot || prevJiraSnapshot.status !== currentJiraSnapshot.status) ? { side: 'JIRA', status: rawStatusName }
            // A marker of the Freshworks side is dropped on a rule that no longer syncs Freshworks -> Jira: nothing would clear it.
            : updatedFields.includes('status') || (integration.direction === 'JIRA_TO_FRESH' && unsynced?.side === 'FRESH') ? undefined : link.metadata?.unsyncedStatus,
          jiraMappingSignatures: signaturesAfterRun({ ...mappingRun, stored: link.metadata?.jiraMappingSignatures, undelivered }, integration, 'JIRA_TO_FRESH'),
          jiraSnapshot: currentJiraSnapshot
        };
        link.jiraChecksum = currentChecksum;
        link.lastSyncedAt = new Date().toISOString();
        ctx.db.saveSyncLink(link);

        if (!hasFieldUpdates) currentTrace()?.hint('NO_CHANGE', `No field changes for Freshworks ticket #${link.freshTicketId}`);
        // First, so it is the headline of the run in Activity logs (JFSHD-214).
        if (statusLeftUnchanged) {
          currentTrace()?.info(`Freshworks status left unchanged: ${noStatusRow}`, { jiraStatus: rawStatusName });
          ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: link.freshTicketId,
            triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED',
            message: `Freshworks status of #${link.freshTicketId} left unchanged: Jira status ${JSON.stringify(rawStatusName)} of ${jiraKey} has no Jira → Freshworks row in the status matrix` });
        }
        ctx.db.addLog({
          id: crypto.randomUUID(),
          integrationId: integration.id,
          jiraKey,
          freshId: link.freshTicketId,
          triggerSource: event.triggerSource || 'POLLING',
          action: 'UPDATE_TICKET',
          status: hasFieldUpdates ? 'SUCCESS' : 'SKIPPED',
          message: hasFieldUpdates
            ? `Updated Freshworks ticket #${link.freshTicketId} from Jira ${jiraKey} (fields: ${updatedFields.join(', ')})`
            : `No field changes for Freshworks ticket #${link.freshTicketId}; refreshed Jira ${jiraKey} snapshot without a ticket update`,
          payload: { remoteWrite: hasFieldUpdates, updatedFields }
        });
        logSkippedFreshFields(link.freshTicketId, 'UPDATE_TICKET');
        if (explicitRecoveryResume && link.metadata?.pendingMarkerCleanup) {
          await cleanupCreationMarker(ctx.db, link, jiraClient, freshClient);
        }
        reportDiagnostic(event, 'SYNCED', hasFieldUpdates
            ? `Updated Freshworks ticket #${link.freshTicketId} from Jira ${jiraKey}`
            : `Already in sync with Freshworks ticket #${link.freshTicketId}; no ticket update needed`);
      } else if (suppressFieldSync) {
        if (link.metadata?.pendingCreationRecovery === 'JIRA_TO_FRESH') {
          link.metadata = { ...link.metadata, pendingCreationRecovery: undefined };
          ctx.db.saveSyncLink(link);
        }
        // A Jira status left unsynced (JFSHD-214) that the issue no longer has, or a Freshworks-side marker on a rule that no
        // longer syncs Freshworks -> Jira, is dropped: a suppressed run does not move the baseline the hold compares.
        const marker = link.metadata?.unsyncedStatus;
        if ((marker?.side === 'JIRA' && !staleUpdate && String(marker.status) !== rawStatusName) || (marker?.side === 'FRESH' && integration.direction === 'JIRA_TO_FRESH')) {
          link.metadata = { ...link.metadata, unsyncedStatus: undefined };
          ctx.db.saveSyncLink(link);
        }
        reportDiagnostic(event, 'SKIPPED', `Skipped field updates: Freshworks ticket #${link.freshTicketId} is more recent (${integration.conflictResolution})`);
        currentTrace()?.hint('NO_CHANGE', `Field updates suppressed (${integration.conflictResolution})`);
      }

      await ctx.syncJiraResources(issue, jiraKey, link.freshTicketId, link.id, jiraClient, freshClient, integration, event.triggerSource, {
        allowDescriptionImageSync: allowDescriptionImageSync(false, suppressFieldSync),
        isCreate: false
      });
    }

    return !suppressFieldSync || Boolean(
      integration.syncComments || integration.syncInternalNotes || integration.syncAttachments ||
      (integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'FRESH_TO_JIRA')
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
      jiraKey,
      freshId: failedFreshId,
      triggerSource: event.triggerSource || 'POLLING',
      action: 'UPDATE_TICKET',
      status: 'FAILED',
      message: `Error syncing Jira ${jiraKey} to Freshworks`,
      error: reason
    });

    await ctx.alertService.sendFailureAlert({
      title: `Jira ${jiraKey} Sync Failure`,
      message: `Failed to synchronize Jira issue ${jiraKey} to Freshworks.`,
      entityKey: jiraKey,
      integrationId: failedIntegrationId,
      triggerSource: event.triggerSource || 'POLLING',
      error: reason
    });
    throw err;
  } finally {
    if (acquiredLinkLockKey) ctx.releaseLock(acquiredLinkLockKey);
    if (idLockKey) ctx.releaseLock(idLockKey);
    ctx.releaseLock(lockKey);
  }
}
