import crypto from 'node:crypto';
import { connectionSiteKey, type AppDatabase } from '../../db/database.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { adfToHtml, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraSyncEvent, SyncLink } from '../../types/index.js';
import { ScheduleDeferredError } from './scheduleHelper.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { acquireRecordLocks, assertWithinSchedule, cleanupCreationMarker, RecordBusyError, reportDiagnostic, skipSameSiteRecord, traceHandlerStart, traceJiraSource, traceLink, traceRunFailure, writeLinkArtifacts } from './handlerSteps.js';
import { buildJiraToFreshCreateInput, freshCreateWorkspace, freshUpdateWritesType, jiraToFreshUpdateSubject, preflightFreshCreatePayload, resolveJiraToFreshValues, startFreshDatesAtLocalMidnight } from './ruleMapping.js';
import { createWithRecovery, findFreshCreationMarker, needsCreationRecoveryReview, guardPendingCreationTarget, CREATION_RECOVERY_REVIEW_MESSAGE } from './creationRecovery.js';
import { classifyFreshField } from './fieldMapping.js';
import { addFreshResolveFields, closesFreshTicket } from './freshResolveFields.js';
import { extractFreshCustomFields, findPreferredFieldMapping } from './fieldMappers.js';
import { describeTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters } from './triggerFilters.js';
import { buildJiraBaseline, fieldsChangedSince, jiraFieldMatches, mappingSignatures, recordFreshWrite } from './linkSnapshots.js';
import { handleJiraSubtask } from './subtaskSync.js';
import { freshDescriptionToWrite } from './descriptionImageSync.js';
import { warnSwallowed, type SyncHandlerContext } from './handlerContext.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';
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
  if (typeof db.getAllIntegrations === 'function' && typeof db.getSyncLinksByIntegration === 'function') {
    for (const rule of db.getAllIntegrations()) {
      if (rule.jiraConnectionId !== jiraConnectionId) continue;
      const match = db.getSyncLinksByIntegration(rule.id).find(l => l.jiraIssueId === jiraIssueId);
      if (match) return match;
    }
  }
  return null;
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
  // The issue is read before its lock is taken: a run of the pair that holds the lock now is waited for without a read, and
  // one that releases it during the read makes this run start over (acquireRecordLocks), because the read may predate its
  // writes (Project Pitfalls §35).
  const readMark = ctx.lockMark();
  const eventLink = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, issue.key);
  const eventLockKey = eventLink ? `link:${eventLink.id}` : `jira:${jiraConnectionId}:${issue.key}`;
  if (ctx.lockBusySince(eventLockKey, readMark)) throw new RecordBusyError(eventLockKey);
  let fetchedIssue = false;
  if (event.triggerSource === 'MANUAL' || !issue.fields ||
      issue.fields.summary === undefined || issue.fields.status === undefined ||
      issue.fields.priority === undefined || issue.fields.project === undefined ||
      issue.fields.description === undefined || issue.fields.assignee === undefined) {
    issue = await jiraClient.getIssue(issue.key);
    fetchedIssue = true;
  }
  if (!issue.fields) throw new Error(`Jira issue ${issue.key} has no fields`);
  traceJiraSource(issue, fetchedIssue);

  // Check if this is a SUBTASK
  if (issue.fields?.issuetype?.subtask === true && issue.fields?.parent?.key) {
    const parentLink = ctx.db.getSyncLinkByJiraKey(jiraConnectionId, issue.fields.parent.key);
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
  }
  const lockKey = existingLink ? `link:${existingLink.id}` : `jira:${jiraConnectionId}:${jiraKey}`;
  // An unlinked issue is also locked by its id on its site: moved to another project while its creation is in flight, it
  // is polled under a new key that another rule on this connection, or on another connection to the same site (§18), could
  // create a second ticket for. A configuration without a site address (the connections API never stores one) keeps the
  // lock to its connection.
  const idSite = jiraConfig?.baseUrl ? connectionSiteKey('jira', jiraConfig) : jiraConnectionId;
  const idLockKey = !existingLink && issue.id ? `jiraid:${idSite}:${issue.id}` : undefined;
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
    traceLink(link);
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
      integration = integrations.find(i =>
        i.jiraProjectKey.toUpperCase() === projectKey?.toUpperCase() &&
        (!i.jiraIssueType || i.jiraIssueType.toLowerCase() === issueTypeName?.toLowerCase()) &&
        i.direction !== 'FRESH_TO_JIRA'
      ) || null;
    }
    // The revision the run uses, read with no await after the rule (a save cannot come between the two reads).
    if (integration) stampRunRuleVersion(ctx.db, integration.id);

    if (!integration || !integration.enabled || integration.direction === 'FRESH_TO_JIRA') {
      let reason = `No matching active integration rule found for project '${projectKey || 'unknown'}' and type '${issueTypeName || 'unknown'}'`;
      if (event.integrationId) {
        const rule = ctx.db.getIntegration(event.integrationId);
        if (rule) {
          if (rule.jiraProjectKey.toUpperCase() !== projectKey?.toUpperCase()) {
            reason = `Project '${projectKey}' does not match rule project '${rule.jiraProjectKey}'`;
          } else if (rule.jiraIssueType && rule.jiraIssueType.toLowerCase() !== issueTypeName?.toLowerCase()) {
            reason = `Issue type '${issueTypeName}' does not match rule configured type '${rule.jiraIssueType}'`;
          } else if (rule.direction === 'FRESH_TO_JIRA') {
            reason = `Rule direction is one-way Freshworks ⟶ Jira`;
          } else if (!rule.enabled) {
            reason = `Integration rule '${rule.name}' is disabled`;
          }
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
    if (!explicitRecoveryResume && !reviewRequired && link?.metadata?.pendingCreationRecovery === 'FRESH_TO_JIRA') throw new Error(`Link ${link.id} is awaiting Freshworks creation recovery`);
    if (!explicitRecoveryResume && !reviewRequired && link?.metadata?.pendingJiraDescription) throw new Error(`Link ${link.id} is awaiting Jira description image recovery`);

    // Operating schedule check (weekends & business hours)
    assertWithinSchedule(integration, event.triggerSource);

    // Retry a creation-marker cleanup that failed earlier; before the checksum early return and
    // the conflict policies, which would otherwise skip it. Never fails the sync.
    if (link?.metadata?.pendingMarkerCleanup && !reviewRequired) await cleanupCreationMarker(ctx.db, link, jiraClient, freshClient);

    // Historical migrations and partial payloads may omit subtasks when subtask sync is active.
    if (!fetchedIssue && integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'FRESH_TO_JIRA' && issue.fields.subtasks === undefined) {
      issue = await jiraClient.getIssue(issue.key);
      if (!issue.fields) throw new Error(`Jira issue ${jiraKey} has no fields`);
      traceJiraSource(issue, true);
    }

    // This run completes a Freshworks creation that was already sent and recovered (JFSHD-98): the issue passed the
    // creation filters then, so neither the trigger filters nor the JQL filter apply again, or the pending flag
    // would never clear. A pair in review is completed only by an explicit resume, so without one they still apply.
    const completesRecoveredCreation = link?.metadata?.pendingCreationRecovery === 'JIRA_TO_FRESH' && (!reviewRequired || explicitRecoveryResume);
    const logFilterBypass = (filter: string, condition: string) => ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey,
      freshId: link?.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED',
      message: `${filter} not applied: this run completes the recovered creation of Freshworks ticket #${link?.freshTicketId} from Jira issue ${jiraKey}, which no longer matches: ${condition}` });

    // Early trigger filter evaluation before sync
    if (integration.triggerFilters?.jiraFilters) {
      const activeFilters = resolveActiveTriggerFilters(integration.triggerFilters.jiraFilters, Boolean(link));
      if (activeFilters.length > 0 && !matchesTriggerFilters(issue, activeFilters, integration, Boolean(link))) {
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
    if (integration.filterJiraJql && !(await jiraClient.matchesIssueJql(jiraKey, integration.filterJiraJql))) {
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

    if (link && reviewRequired && !explicitRecoveryResume) {
      ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey,
        freshId: link.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED',
        message: CREATION_RECOVERY_REVIEW_MESSAGE });
      reportDiagnostic(event, 'SKIPPED', CREATION_RECOVERY_REVIEW_MESSAGE);
      await ctx.syncJiraResources(issue, jiraKey, link.freshTicketId, link.id, jiraClient, freshClient,
        { ...integration, subtaskSync: { ...integration.subtaskSync, enabled: false } }, event.triggerSource, { allowDescriptionImageSync: false });
      return false;
    }

    // Conflict policies govern field writes; comments and attachments still flow.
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
    // Pending-creation detection needs the raw content; everything sent to Freshworks must be marker-free.
    const unstrippedDescHtml = adfToHtml(issue.fields?.description);
    const rawDescHtml = stripCreationMarkersHtml(unstrippedDescHtml);
    const descriptionState = normalizeDescription(rawDescHtml);
    const { snapshot: currentJiraSnapshot, checksum: currentChecksum } = buildJiraBaseline(issue, integration);

    const previousJiraUpdate = link?.metadata?.jiraSnapshot?.updatedAt;
    let targetFreshTicket: FreshTicket | undefined;
    if (previousJiraUpdate && currentJiraSnapshot.updatedAt &&
        Date.parse(currentJiraSnapshot.updatedAt) < Date.parse(previousJiraUpdate)) {
      suppressFieldSync = true;
      currentTrace()?.info('Field sync suppressed as a stale update: the issue is older than the one last synced', { issueUpdatedAt: currentJiraSnapshot.updatedAt, lastSyncedJiraUpdate: previousJiraUpdate });
    }

    const jiraMappingSignatures = mappingSignatures(integration, 'JIRA_TO_FRESH');
    const previousJiraMappings: Record<string, string> | undefined = link?.metadata?.jiraMappingSignatures;
    const jiraMappingChanged = (key: string) => Boolean(previousJiraMappings && previousJiraMappings[key] !== jiraMappingSignatures[key]);
    // A removed label/tag filter leaves no current key, so it is checked by name.
    const jiraConfigChanged = Boolean(previousJiraMappings && [...Object.keys(jiraMappingSignatures), '@labelTagFilter'].some(jiraMappingChanged));

    if (link && link.jiraChecksum === currentChecksum && !jiraConfigChanged && !event.forceFieldSync && !(wasRekeyed && integration.freshCustomFieldForIssueKey)) {
      const trace = currentTrace();
      if (trace) {
        trace.info('Checksum unchanged: no field sync needed', { storedChecksum: link.jiraChecksum, currentChecksum, configChanged: jiraConfigChanged, forceFieldSync: Boolean(event.forceFieldSync) });
        trace.hint('NO_CHANGE', 'Checksum unchanged');
      }
      // The status category only places the pair in a sweep group; a link saved before it was recorded gets it here.
      const recordedSnapshot = link.metadata?.jiraSnapshot;
      const categoryOutdated = recordedSnapshot !== undefined && recordedSnapshot.statusCategory !== currentJiraSnapshot.statusCategory;
      if (!previousJiraMappings || categoryOutdated) {
        link.metadata = {
          ...link.metadata,
          jiraMappingSignatures: previousJiraMappings ?? jiraMappingSignatures,
          ...(categoryOutdated ? { jiraSnapshot: { ...recordedSnapshot, statusCategory: currentJiraSnapshot.statusCategory } } : {})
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

    if (link && integration.conflictResolution === 'LAST_WINS' && event.triggerSource !== 'MANUAL') {
      const target = targetFreshTicket = await freshClient.getTicket(link.freshTicketId);
      const sourceTime = Date.parse(currentJiraSnapshot.updatedAt || '');
      const targetTime = Date.parse(target.updated_at || '');
      if (Number.isFinite(sourceTime) && Number.isFinite(targetTime)) {
        if (targetTime > sourceTime && fieldsChangedSince(link.metadata?.freshSnapshot, {
          summary: target.subject || '', description: target.description ?? target.description_text ?? '',
          status: target.status, priority: target.priority, assignee: target.responder_id,
          // Only fields this direction maps: a Freshworks -> Jira only mapping may keep an older baseline (JFSHD-144).
          customFields: extractFreshCustomFields(target, integration.fieldMappings.filter(m => m.direction !== 'FRESH_TO_JIRA')) })) {
          suppressFieldSync = true;
          currentTrace()?.info('Field sync suppressed by LAST_WINS: the Freshworks ticket changed after the last sync and is newer', { jiraUpdatedAt: currentJiraSnapshot.updatedAt, freshUpdatedAt: target.updated_at });
        }
      } else {
        suppressFieldSync = true;
        currentTrace()?.info('Field sync suppressed by LAST_WINS: the timestamps cannot be compared', { jiraUpdatedAt: currentJiraSnapshot.updatedAt, freshUpdatedAt: target.updated_at });
        ctx.db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: link.freshTicketId, triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_TICKET', status: 'SKIPPED', message: 'LAST_WINS freshness could not be compared: a timestamp is missing or invalid' });
      }
    }

    const isCreate = !link;
    const { mappedResponderId, mappedStatus, mappedPriority, mappedCustomFields } =
      await resolveJiraToFreshValues(integration, issue, freshClient, isCreate);
    // A Jira user with no Freshworks agent leaves its field out (JFSHD-106). Named once per Jira change, only by a run
    // that syncs fields, after its write and baseline (a retried run does not repeat it), and on a create only once
    // the ticket exists.
    const previousJiraFields = link?.metadata?.jiraSnapshot?.customFields;
    const newlySkipped = mappedCustomFields.skipped.filter(entry => !previousJiraFields || event.forceFieldSync ||
      !jiraFieldMatches(previousJiraFields[entry.jiraField], currentJiraSnapshot.customFields?.[entry.jiraField]));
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
      let recoveredCreation = false;
      const createdTicket = await createWithRecovery({
        db: ctx.db, direction: 'JIRA_TO_FRESH', sourceId: jiraKey, sourceConnectionId: jiraConnectionId, integrationId: integration.id,
        onRecovered: () => { recoveredCreation = true; },
        valid: (ticket: FreshTicket) => Number.isSafeInteger(Number(ticket?.id)) && Number(ticket.id) > 0,
        find: marker => findFreshCreationMarker(freshClient, marker, ctx.db.getCreationIntent('JIRA_TO_FRESH', jiraKey, jiraConnectionId)!.createdAt, undefined,
          freshCreateWorkspace(integration, mappedCustomFields)),
        create: marker => {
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
          currentTrace()?.info('Creating Freshworks ticket', createInput);
          return freshClient.createTicket(createInput);
        }
      });

      const freshTicketId = createdTicket.id;
      const createdTrace = currentTrace();
      if (createdTrace) {
        createdTrace.addRecord(freshTicketId);
        createdTrace.setMeta({ freshId: freshTicketId });
        createdTrace.info(recoveredCreation ? `Recovered Freshworks ticket #${freshTicketId}, created by an earlier attempt` : `Created Freshworks ticket #${freshTicketId}`, { id: freshTicketId });
      }
      const newLinkId = crypto.randomUUID();
      const creationMarker = ctx.db.getCreationIntent('JIRA_TO_FRESH', jiraKey, jiraConnectionId)!.marker;

      const newLinkLock = `link:${newLinkId}`;
      if (!ctx.acquireLock(newLinkLock)) throw new Error(`Sync already in progress for ${newLinkLock}`);
      acquiredLinkLockKey = newLinkLock;

      reportDiagnostic(event, 'SYNCED', `Created Freshworks ticket #${freshTicketId} from Jira ${jiraKey}`);

      ctx.db.saveSyncLink({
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
          jiraMappingSignatures,
          freshMappingSignatures: mappingSignatures(integration, 'FRESH_TO_JIRA'),
          jiraSnapshot: recoveredCreation ? undefined : currentJiraSnapshot,
          freshSnapshot: {
            summary: createdTicket.subject,
            description: createdTicket.description ?? `${description}<p>${creationMarker}</p>`,
            status: createdTicket.status,
            priority: createdTicket.priority,
            assignee: createdTicket.responder_id,
            customFields: extractFreshCustomFields(createdTicket, integration.fieldMappings)
          }
        }
      });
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
        const prevJiraSnapshot = link.metadata?.jiraSnapshot;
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
        const jiraStatusHeld = !explicitRecoveryResume && integration.direction !== 'JIRA_TO_FRESH' && Boolean(link.metadata?.pendingJiraTransition || link.metadata?.pendingPostCreate);
        /** A field mapping that copies the Jira status (to the Freshworks status or a custom field) while it is held. */
        const heldStatusMapping = (mapping: FieldMapping | undefined): boolean =>
          jiraStatusHeld && Boolean(mapping && /^(?:fields\.)?status(?:\.|$)/.test(mapping.jiraField));

        if (!prevJiraSnapshot) {
          // No baseline snapshot: full sync
          if (syncSummary) updatePayload.subject = summaryValue;
          if (syncDescription) updatePayload.description = descriptionValue;
          if (!hasStandardMapping('status')) updatePayload.status = mappedStatus;
          if (!hasStandardMapping('priority')) updatePayload.priority = mappedPriority;
          if (!hasStandardMapping('responder_id')) updatePayload.responderId = mappedResponderId;
          if (mappedCustomFields.custom && Object.keys(mappedCustomFields.custom).length > 0) {
            updatePayload.customFields = mappedCustomFields.custom;
          }
          Object.assign(updatePayload, mappedCustomFields.standard);
        } else {
          // Property-by-property comparison (JiraArtifactsComparator pattern)
          const mappingSourceChanged = (mapping: FieldMapping) => {
            const key = mapping.jiraField;
            const canonical = key.replace(/^fields\./, '');
            const previous = Object.hasOwn(prevJiraSnapshot.customFields || {}, key) ? prevJiraSnapshot.customFields![key] : (canonical === 'summary' ? prevJiraSnapshot.summary : canonical === 'description' ? normalizeDescription(prevJiraSnapshot.description) : undefined);
            return !jiraFieldMatches(previous, currentJiraSnapshot.customFields?.[key]);
          };
          const summaryChanged = event.forceFieldSync || (summaryMapping ? mappingSourceChanged(summaryMapping) || jiraMappingChanged(summaryMapping.freshField) : prevJiraSnapshot.summary !== currentJiraSnapshot.summary);
          const descChanged = event.forceFieldSync || (descriptionMapping ? mappingSourceChanged(descriptionMapping) || jiraMappingChanged(descriptionMapping.freshField) : normalizeDescription(prevJiraSnapshot.description) !== descriptionState);
          const statusChanged = jiraStatusHeld
            ? prevJiraSnapshot.status !== currentJiraSnapshot.status
            : event.forceFieldSync || jiraMappingChanged('@status') || prevJiraSnapshot.status !== currentJiraSnapshot.status;
          const priorityChanged = event.forceFieldSync || jiraMappingChanged('@priority') || prevJiraSnapshot.priority !== currentJiraSnapshot.priority;
          const assigneeChanged = event.forceFieldSync || jiraMappingChanged('@assignee') || prevJiraSnapshot.assignee !== currentJiraSnapshot.assignee;

          if (summaryChanged && syncSummary && summaryValue !== undefined) {
            updatePayload.subject = summaryValue;
          }
          if (descChanged && syncDescription && descriptionValue !== undefined) {
            updatePayload.description = descriptionValue;
          }
          if (statusChanged && !hasStandardMapping('status') && mappedStatus !== undefined) {
            updatePayload.status = mappedStatus;
          }
          if (priorityChanged && !hasStandardMapping('priority') && mappedPriority !== undefined) {
            updatePayload.priority = mappedPriority;
          }
          if (assigneeChanged && !hasStandardMapping('responder_id') && mappedResponderId !== undefined) {
            updatePayload.responderId = mappedResponderId;
          }

          if (mappedCustomFields.custom && Object.keys(mappedCustomFields.custom).length > 0) {
            const changedCustoms: Record<string, any> = {};
            for (const [freshKey, freshVal] of Object.entries(mappedCustomFields.custom)) {
              const mapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', false, m => m.freshField === freshKey || m.freshField === `custom_fields.${freshKey}`);
              const jiraFieldKey = mapping?.jiraField;
              if (
                (!heldStatusMapping(mapping) && (event.forceFieldSync || (mapping && jiraMappingChanged(mapping.freshField)) || !jiraFieldKey)) ||
                !jiraFieldMatches(prevJiraSnapshot.customFields?.[jiraFieldKey!], currentJiraSnapshot.customFields?.[jiraFieldKey!])
              ) {
                changedCustoms[freshKey] = freshVal;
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
          if (sameLabelTagSet(merged, target.tags)) delete updatePayload.tags;
          else updatePayload.tags = merged;
        }

        for (const key of Object.keys(updatePayload)) {
          if (updatePayload[key] === undefined) delete updatePayload[key];
        }
        if (updatePayload.type !== undefined && !await freshUpdateWritesType(ctx.db.getFreshConnectionConfig(freshConnectionId)?.platform,
          updatePayload.type, async () => targetFreshTicket ??= await freshClient.getTicket(link.freshTicketId))) {
          delete updatePayload.type;
        }
        if (updatePayload.description !== undefined) {
          const target = targetFreshTicket ?? await freshClient.getTicket(link.freshTicketId);
          targetFreshTicket = target;
          const description = await freshDescriptionToWrite(ctx.db, issue, jiraKey, link, jiraClient, freshClient, integration, updatePayload.description, target);
          if (description === undefined) delete updatePayload.description;
          else updatePayload.description = description;
        }
        if (integration.freshCustomFieldForIssueKey && updatePayload.customFields?.[integration.freshCustomFieldForIssueKey] === undefined) {
          const keyField = integration.freshCustomFieldForIssueKey;
          const target = targetFreshTicket ?? await freshClient.getTicket(link.freshTicketId);
          targetFreshTicket = target;
          if (target.custom_fields?.[keyField] !== jiraKey) {
            updatePayload.customFields = { ...updatePayload.customFields, [keyField]: jiraKey };
          }
        }
        // A status that resolves or closes the ticket can require more fields on the Freshworks side.
        let bypassMandatory = false;
        if (closesFreshTicket(updatePayload)) {
          if (integration.freshResolveFields?.length) {
            const target = targetFreshTicket ?? await freshClient.getTicket(link.freshTicketId);
            targetFreshTicket = target;
            addFreshResolveFields(updatePayload, integration.freshResolveFields, target, jiraKey);
            await startFreshDatesAtLocalMidnight(updatePayload.customFields ?? {}, freshClient, integration.freshWorkspaceId);
          }
          bypassMandatory = integration.freshBypassMandatoryOnResolve === true;
        }
        const updatedFields = Object.keys(updatePayload);
        const hasFieldUpdates = updatedFields.length > 0;
        const previousTags = link.metadata?.freshSnapshot?.customFields?.tags;
        if (hasFieldUpdates) {
          currentTrace()?.info(`Updating Freshworks ticket #${link.freshTicketId}${bypassMandatory ? ' (bypassing mandatory fields)' : ''}`, updatePayload);
          const updatedTicket = bypassMandatory
            ? await freshClient.updateTicket(link.freshTicketId, updatePayload, { bypassMandatory: true })
            : await freshClient.updateTicket(link.freshTicketId, updatePayload);
          currentTrace()?.info(`Updated Freshworks ticket #${link.freshTicketId}`, { fields: updatedFields });
          recordFreshWrite(link, integration, updatePayload, updatedTicket, true);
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

        link.metadata = {
          ...(link.metadata || {}),
          pendingCreationRecovery: undefined,
          creationRecoveryNeedsReview: undefined,
          pendingPostCreate: explicitRecoveryResume ? undefined : link.metadata?.pendingPostCreate,
          pendingJiraDescription: explicitRecoveryResume ? undefined : link.metadata?.pendingJiraDescription,
          // Someone moved the issue away from the status an unfinished transition path reached: that change is Jira's
          // (copied above), so Freshworks -> Jira no longer finishes the path; a Jira -> Freshworks rule never would.
          pendingJiraTransition: integration.direction === 'JIRA_TO_FRESH' || (prevJiraSnapshot && prevJiraSnapshot.status !== currentJiraSnapshot.status)
            ? undefined : link.metadata?.pendingJiraTransition,
          jiraMappingSignatures,
          jiraSnapshot: currentJiraSnapshot
        };
        link.jiraChecksum = currentChecksum;
        link.lastSyncedAt = new Date().toISOString();
        ctx.db.saveSyncLink(link);

        if (!hasFieldUpdates) currentTrace()?.hint('NO_CHANGE', `No field changes for Freshworks ticket #${link.freshTicketId}`);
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
