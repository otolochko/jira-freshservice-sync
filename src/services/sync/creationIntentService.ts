import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY } from '../../db/database.js';
import { adfToText } from '../jira/adfHelper.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshTicket, IntegrationRule, JiraIssue } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../queue/rateLimitPause.js';
import { CreationScanIncompleteError, findFreshCreationMarker } from './creationRecovery.js';

type Resolution =
  | { direction: 'JIRA_TO_FRESH'; sourceId: string; freshTicketId: number }
  | { direction: 'FRESH_TO_JIRA'; sourceId: string; jiraKey: string };
type Rejection = { direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'; sourceId: string; marker: string; createdAt: string; noRecordContainsMarker: true; markerSearchedManually?: true };
type VerificationClients = { jiraClient: Pick<JiraClient, 'getIssue' | 'findCreationMarker'>; freshClient: Pick<FreshClient, 'getTicket' | 'getUpdatedTickets'>; jiraConnectionId: string; freshConnectionId: string };

export class CreationIntentResolutionError extends Error {
  /** `details` are extra response fields (found, searchIncomplete, pausedUntil); never provider text. */
  constructor(public readonly statusCode: 400 | 404 | 409, message: string, public readonly details: Record<string, unknown> = {}) { super(message); }
}

/** Optional collaborators of the reject action; tests inject the clock and the scan bounds. */
export interface CreationIntentServiceOptions {
  withRecordLocks?: <T>(keys: string[], work: () => Promise<T>) => Promise<{ acquired: boolean; value?: T }>;
  rateLimitPause?: RateLimitPause;
  now?: () => number;
  /** Freshworks listing pages an operator's marker search may read (default 10). */
  scanPages?: number;
  /** Time an operator's marker search may take, in ms (default 20 s). */
  scanBudgetMs?: number;
}

/** Allows an administrator to identify an uncertain creation without issuing another POST. */
export class CreationIntentService {
  constructor(private db: AppDatabase, private getClients: (integrationId: string) => VerificationClients | null,
    private options: CreationIntentServiceOptions = {}) {}

  list(integrationId: string) {
    if (!this.db.getIntegration(integrationId)) throw new CreationIntentResolutionError(404, 'Integration not found');
    return this.db.listCreationIntents(integrationId).filter(intent => intent.remoteResult === undefined && !intent.rejected)
      .map(({ direction, sourceId, marker, createdAt }) => ({ direction, sourceId, marker, createdAt }));
  }

  /** Verify the persisted marker and pair ownership before storing a target and queuing recovery. */
  async resolve(integrationId: string, resolution: Resolution): Promise<{ queued: boolean }> {
    const rule = this.db.getIntegration(integrationId);
    if (!rule) throw new CreationIntentResolutionError(404, 'Integration not found');
    const clients = this.getClients(integrationId);
    if (!clients) throw new CreationIntentResolutionError(400, 'Jira and Freshworks connections are required');
    const { jiraConnectionId, freshConnectionId } = clients;
    const sourceConnectionId = resolution.direction === 'JIRA_TO_FRESH' ? jiraConnectionId : freshConnectionId;
    const intent = this.db.getCreationIntent(resolution.direction, resolution.sourceId, sourceConnectionId);
    if (!intent || intent.integrationId !== integrationId) throw new CreationIntentResolutionError(404, 'Creation intent not found');

    let remote: FreshTicket | JiraIssue;
    if (resolution.direction === 'JIRA_TO_FRESH') {
      remote = await clients.freshClient.getTicket(resolution.freshTicketId);
      if (Number(remote?.id) !== resolution.freshTicketId ||
          !String(remote.description ?? remote.description_text ?? '').includes(intent.marker)) {
        throw new CreationIntentResolutionError(409, 'Freshworks ticket does not contain the creation marker');
      }
      const targetLink = this.db.getSyncLinkByFreshId(freshConnectionId, resolution.freshTicketId);
      const sourceLink = this.db.getSyncLinkByJiraKey(jiraConnectionId, resolution.sourceId);
      if ((targetLink && (targetLink.integrationId !== integrationId || targetLink.jiraIssueKey !== resolution.sourceId)) ||
          (sourceLink && (sourceLink.integrationId !== integrationId || sourceLink.freshTicketId !== resolution.freshTicketId))) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired with another record');
      }
      if (this.db.findSameSiteHolder('FRESH', freshConnectionId, String(resolution.freshTicketId))?.linkId ||
          this.db.findSameSiteHolder('JIRA', jiraConnectionId, resolution.sourceId)?.linkId) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired through another connection to the same site');
      }
      if (intent.remoteResult !== undefined && Number(intent.remoteResult.id) !== resolution.freshTicketId) {
        throw new CreationIntentResolutionError(409, 'Creation intent is already resolved to a different ticket');
      }
    } else {
      remote = await clients.jiraClient.getIssue(resolution.jiraKey);
      if (typeof remote?.id !== 'string' || typeof remote?.key !== 'string' ||
          remote.key.toUpperCase() !== resolution.jiraKey.toUpperCase() ||
          !adfToText(remote.fields?.description).includes(intent.marker)) {
        throw new CreationIntentResolutionError(409, 'Jira issue does not contain the creation marker');
      }
      if (remote.fields?.project?.key?.toUpperCase() !== rule.jiraProjectKey.toUpperCase()) {
        throw new CreationIntentResolutionError(409, 'Jira issue belongs to a different project');
      }
      if (remote.fields?.issuetype?.name !== rule.jiraIssueType) {
        throw new CreationIntentResolutionError(409, 'Jira issue has a different issue type');
      }
      const targetLink = this.db.getSyncLinkByJiraKey(jiraConnectionId, remote.key);
      const sourceLink = this.db.getSyncLinkByFreshId(freshConnectionId, Number(resolution.sourceId));
      if ((targetLink && (targetLink.integrationId !== integrationId || String(targetLink.freshTicketId) !== resolution.sourceId)) ||
          (sourceLink && (sourceLink.integrationId !== integrationId || sourceLink.jiraIssueKey !== remote.key))) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired with another record');
      }
      if (this.db.findSameSiteHolder('JIRA', jiraConnectionId, remote.key, remote.id)?.linkId ||
          this.db.findSameSiteHolder('FRESH', freshConnectionId, resolution.sourceId)?.linkId) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired through another connection to the same site');
      }
      if (intent.remoteResult !== undefined && intent.remoteResult.key !== remote.key) {
        throw new CreationIntentResolutionError(409, 'Creation intent is already resolved to a different issue');
      }
    }
    if (intent.remoteResult === undefined) this.db.setCreationIntentResult(resolution.direction, resolution.sourceId, remote, sourceConnectionId);
    const queued = rule.enabled && (rule.direction === 'BIDIRECTIONAL' || rule.direction === resolution.direction);
    if (queued) this.db.enqueuePollingEntities(integrationId, resolution.direction,
      [resolution.direction === 'JIRA_TO_FRESH' ? resolution.sourceId : Number(resolution.sourceId)], { priority: QUEUE_PRIORITY.MANUAL });
    return { queued };
  }

  /**
   * Reject an uncertain creation so the next sync creates the record again (JFSHD-116). Unless the operator searched
   * for the marker themselves, the target provider is searched first and any record with the marker refuses the
   * reject; a search that cannot be completed never authorizes it. The source record's lock is held from the checks
   * through the search to the transaction that rejects the intent, removes its FAILED jobs and queues the record, so
   * no creation attempt starts or ends in between.
   */
  async reject(integrationId: string, rejection: Rejection, audit: { actor?: string } = {}):
    Promise<{ queued: boolean; markerSearch: 'none-found' | 'skipped'; failedJobsRemoved: number }> {
    const { direction, sourceId, marker } = rejection;
    // Answered before the lock as well, so a stale or unknown intent never waits for it.
    const { sourceConnectionId } = this.rejectable(integrationId, rejection);
    const lockKey = direction === 'JIRA_TO_FRESH' ? `jira:${sourceConnectionId}:${sourceId}` : `fresh:${sourceConnectionId}:${sourceId}`;
    const withRecordLocks = this.options.withRecordLocks;
    if (!withRecordLocks) throw new Error('Record locks are not available');
    const markerSearch = rejection.markerSearchedManually ? 'skipped' as const : 'none-found' as const;
    const locked = await withRecordLocks([lockKey], async () => {
      // An attempt may have started or ended before the lock was taken.
      const checked = this.rejectable(integrationId, rejection);
      if (checked.sourceConnectionId !== sourceConnectionId) throw new CreationIntentResolutionError(409, 'The creation intent changed; reload the Inbox');
      if (markerSearch === 'none-found') await this.searchMarker(integrationId, direction, marker, checked.intent.createdAt, checked.freshWorkspaceId);
      // The rule may have been disabled or changed direction during the search.
      const current = this.readRule(integrationId);
      const queue = current.enabled && (current.direction === 'BIDIRECTIONAL' || current.direction === direction);
      const result = this.db.rejectCreationIntent(integrationId, direction, sourceId, sourceConnectionId, marker, checked.intent.createdAt,
        { queue, markerSearch, actor: audit.actor });
      if (result.status === 'processing') throw new CreationIntentResolutionError(409, 'A sync job of this record is running; retry shortly');
      if (result.status === 'changed') throw new CreationIntentResolutionError(409, 'The creation intent changed; reload the Inbox');
      return { queued: queue, markerSearch, failedJobsRemoved: result.failedJobsRemoved };
    });
    if (!locked.acquired || !locked.value) throw new CreationIntentResolutionError(409, 'The record is being synchronized; retry shortly');
    return locked.value;
  }

  /**
   * The source connection, intent and Freshservice workspace of a reject, or the 404/409 that refuses it: the intent must belong to the
   * rule, still be the attempt the operator saw (same marker and `createdAt`; a reopened attempt keeps its marker but
   * restarts `createdAt`) and be neither resolved nor rejected.
   */
  private rejectable(integrationId: string, rejection: Rejection) {
    const rule = this.readRule(integrationId);
    const sourceConnectionId = rejection.direction === 'JIRA_TO_FRESH' ? rule.jiraConnectionId : rule.freshConnectionId;
    if (!rule.jiraConnectionId || !rule.freshConnectionId || !sourceConnectionId) {
      throw new CreationIntentResolutionError(409, 'Jira and Freshworks connections are required');
    }
    const intent = this.db.getCreationIntent(rejection.direction, rejection.sourceId, sourceConnectionId);
    if (!intent || intent.integrationId !== integrationId) throw new CreationIntentResolutionError(404, 'Creation intent not found');
    if (intent.marker !== rejection.marker || intent.createdAt !== rejection.createdAt) {
      throw new CreationIntentResolutionError(409, 'The creation intent changed; reload the Inbox');
    }
    if (intent.remoteResult !== undefined) throw new CreationIntentResolutionError(409, 'Creation intent is already resolved');
    if (intent.rejected) throw new CreationIntentResolutionError(409, 'Creation intent is already rejected');
    return { sourceConnectionId, intent, freshWorkspaceId: rule.freshWorkspaceId };
  }

  /** The rule; a row whose configuration cannot be parsed answers a fixed message, never the stored text. */
  private readRule(integrationId: string): IntegrationRule {
    let rule: IntegrationRule | null;
    try { rule = this.db.getIntegration(integrationId); }
    catch { throw new CreationIntentResolutionError(409, 'The rule configuration cannot be read; fix or delete the rule first'); }
    if (!rule) throw new CreationIntentResolutionError(404, 'Integration not found');
    return rule;
  }

  /** Searches the target provider for the marker; throws 409 when a record has it or the search cannot be completed. */
  private async searchMarker(integrationId: string, direction: Rejection['direction'], marker: string, createdAt: string, freshWorkspaceId?: number): Promise<void> {
    let clients: VerificationClients | null;
    try { clients = this.getClients(integrationId); }
    catch (error) {
      if (error instanceof ConnectionUnreadableError) throw new CreationIntentResolutionError(409, error.message);
      throw error;
    }
    if (!clients) throw new CreationIntentResolutionError(409, 'Jira and Freshworks connections are required');
    const target = direction === 'JIRA_TO_FRESH' ? clients.freshConnectionId : clients.jiraConnectionId;
    const site = direction === 'JIRA_TO_FRESH' ? 'Freshworks' : 'Jira';
    const incomplete = (reason: string, extra: Record<string, unknown> = {}) =>
      new CreationIntentResolutionError(409, `The marker search could not be completed: ${reason}`, { searchIncomplete: true, ...extra });
    const limits = this.options.rateLimitPause;
    if (limits && limits.remainingMs(target) > 0) {
      throw incomplete(`the ${site} site is rate limited`, { pausedUntil: new Date(limits.until(target)).toISOString() });
    }
    const now = this.options.now ?? Date.now;
    let found: Array<{ freshTicketId: number } | { jiraKey: string }>;
    try {
      if (direction === 'JIRA_TO_FRESH') {
        const tickets = await findFreshCreationMarker(clients.freshClient, marker, createdAt,
          { maxPages: this.options.scanPages ?? 10, deadline: now() + (this.options.scanBudgetMs ?? 20_000), now },
          freshWorkspaceId);
        found = tickets.map(ticket => ({ freshTicketId: Number(ticket.id) }));
      } else {
        found = (await clients.jiraClient.findCreationMarker(marker)).map(issue => ({ jiraKey: issue.key }));
      }
    } catch (error) {
      if (error instanceof CreationScanIncompleteError) throw incomplete(error.message);
      const classified = classifySyncError(error);
      if (classified.category === 'RATE_LIMIT') {
        if (!limits) throw incomplete(`the ${site} site is rate limited`);
        const until = applyRateLimit(limits, this.db, rateLimitedConnections(error, [target]), classified.retryDelaySec ?? 60);
        throw incomplete(`the ${site} site is rate limited`, { pausedUntil: new Date(until).toISOString() });
      }
      const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
      throw incomplete(`the ${site} search failed${typeof status === 'number' ? ` (HTTP ${status})` : ''}`);
    }
    if (found.length) {
      throw new CreationIntentResolutionError(409, 'A record containing the creation marker exists; resolve the creation with it instead of rejecting', { found });
    }
    // A Freshservice listing covers one workspace (the rule's, else the primary one) and has no documented creation-time
    // order, so a ticket created in another workspace, or moved between pages, is never seen: only a match is evidence there.
    if (direction === 'JIRA_TO_FRESH' && this.db.getFreshConnectionConfig(clients.freshConnectionId)?.platform !== 'freshdesk') {
      throw incomplete('Sync Hub reads one Freshservice workspace at a time, so a scan without a match is not proof that no ticket has the marker');
    }
  }
}
