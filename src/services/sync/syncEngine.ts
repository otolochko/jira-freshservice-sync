import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppDatabase, connectionSiteKey } from '../../db/database.js';
import { currentLogRun, withLogRun } from '../../db/logRun.js';
import { JiraClient } from '../jira/jiraClient.js';
import { FreshClient } from '../freshservice/freshClient.js';
import { AlertService } from '../notifications/alertService.js';
import type { RateLimitPause } from '../queue/rateLimitPause.js';
import { EntityFieldSnapshot, FreshConfig, FreshSyncEvent, FreshTicket, IntegrationRule, JiraConfig, JiraIssue, JiraSyncEvent, SyncLink, SyncLog } from '../../types/index.js';
import { InlineImageService } from './inlineImageService.js';
import { runSideEffects } from './sideEffectRecovery.js';
import { RecordBusyError } from './handlerSteps.js';
import { ScheduleDeferredError } from './scheduleHelper.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace, ensureTraced, type TraceErrorClassifier, type TraceMeta, type TraceSink } from '../trace/traceContext.js';
import { mappingSignatures, withValueMappings } from './linkSnapshots.js';
import { syncFreshAttachmentsToJira as transferFreshAttachmentsToJira, syncJiraAttachmentsToFresh as transferJiraAttachmentsToFresh } from './attachmentSync.js';
import { syncFreshConversationsToJira as deliverFreshConversationsToJira, syncJiraCommentsToFresh as deliverJiraCommentsToFresh } from './commentSync.js';
import { syncJiraDescriptionImagesToFresh as embedJiraDescriptionImagesInFresh } from './descriptionImageSync.js';
import { handleFreshEvent as processFreshEvent } from './freshToJira.js';
import { handleJiraEvent as processJiraEvent } from './jiraToFresh.js';
import type { IntegrationClients, JiraResourceSyncOptions, RecordBusyDetail, SyncHandlerContext } from './handlerContext.js';
import { applyDeletionPolicy as runDeletionPolicy } from './remoteDeletion.js';
import { syncFreshTasksToJira as mirrorFreshTasksToJira, syncJiraSubtasksToFresh as mirrorJiraSubtasksToFresh } from './subtaskSync.js';

/**
 * How long a released lock is remembered. A run compares it with the mark it took before reading its record, and no read
 * inside a queue job, a migration item or a resync lasts this long (requests time out after 30 s, pacing waits 10 s).
 */
const RELEASED_LOCK_MEMORY_MS = 10 * 60_000;

/**
 * How an error that escapes a handler ends its debug trace when the handler call is the root (a historical-migration
 * item): a schedule deferral, a busy record and a provider rate limit are deferrals, not failures (Project Pitfalls §46).
 */
export const classifyRunTraceError: TraceErrorClassifier = (error) => {
  if (error instanceof ScheduleDeferredError || error instanceof RecordBusyError) return { outcome: 'DEFERRED', reason: error.message };
  const classified = classifySyncError(error);
  if (classified.category === 'RATE_LIMIT') return { outcome: 'DEFERRED', reason: 'Provider rate limit' };
  return { outcome: 'FAILED', reason: classified.sanitizedMessage };
};

/** The run and debug trace that took a lock; both are optional (a lock taken outside a run or a trace has neither). */
interface LockHolder { runId?: string; traceId?: string }

export class SyncEngine {
  private db: AppDatabase;
  private alertService: AlertService;
  private activeLocks: Set<string> = new Set();
  /** Who holds each lock key now (the run and its debug trace, when it has them); read only to explain a busy wait. */
  private lockHolders = new Map<string, LockHolder>();
  /** When each lock key was last released, so a run can tell that the pair was written while it read the record. */
  private releasedLocks = new Map<string, { mark: number; at: number; holder?: LockHolder }>();
  private lockSequence = 0;
  private inlineImageService: InlineImageService = new InlineImageService();
  // One client per connection, reused while its settings are unchanged so the Jira editmeta cache outlives one event.
  private jiraClients = new Map<string, { fingerprint: string; client: JiraClient }>();
  private freshClients = new Map<string, { fingerprint: string; client: FreshClient }>();

  private readonly traceSink: TraceSink | undefined;

  /**
   * @param rateLimits Per-site rate limits; when given, provider clients are paced and attribute their errors.
   * @param options.traceSink Where a handler call that is not part of a traced execution (a historical-migration item)
   *   writes its own debug trace (Project Pitfalls §48).
   */
  constructor(db: AppDatabase, alertService?: AlertService, private readonly rateLimits?: RateLimitPause, options: { traceSink?: TraceSink } = {}) {
    this.db = db;
    this.alertService = alertService || new AlertService(db);
    this.traceSink = options.traceSink;
  }

  /**
   * Runs a handler call in the debug trace of its execution (the queue job's), or as its own root when there is none.
   * The trigger of a running execution is kept: a RESYNC_LINK job calls the handlers as MANUAL or RESYNC_CHECKS.
   */
  private traced<T>(meta: TraceMeta, work: () => Promise<T>): Promise<T> {
    const running = currentTrace();
    return ensureTraced(this.traceSink, running?.meta.triggerSource ? { ...meta, triggerSource: undefined } : meta, work, classifyRunTraceError);
  }

  /**
   * The clients of the integration's Jira and Freshworks connections, with the connection ids that scope link
   * identity. Null when the integration is missing or has no (valid) connection of either type.
   */
  getClients(integrationId: string): IntegrationClients | null {
    const integration = integrationId ? this.db.getIntegration(integrationId) : null;
    if (!integration?.jiraConnectionId || !integration.freshConnectionId) return null;
    return this.clientsForConnections(integration.jiraConnectionId, integration.freshConnectionId);
  }

  /**
   * The cached, paced clients of a Jira and a Freshworks connection (also for a rule that is not saved yet). Null when
   * either connection is missing or of the wrong type; throws ConnectionUnreadableError when one cannot be read.
   */
  clientsForConnections(jiraConnectionId: string, freshConnectionId: string): IntegrationClients | null {
    const jiraConfig = this.db.getJiraConnectionConfig(jiraConnectionId);
    const freshConfig = this.db.getFreshConnectionConfig(freshConnectionId);
    if (!jiraConfig || !freshConfig) return null;
    return {
      jiraClient: this.jiraClientFor(jiraConnectionId, jiraConfig),
      freshClient: this.freshClientFor(freshConnectionId, freshConfig),
      jiraConnectionId,
      freshConnectionId
    };
  }

  /** The cached, paced client of one Jira connection, replaced when its configuration changes. */
  jiraClientFor(connectionId: string, config: JiraConfig): JiraClient {
    // Every call, so a connection moved to another site shares the pause of its new site from now on.
    this.rateLimits?.register(connectionId, `jira\n${connectionSiteKey('jira', config)}`);
    const fingerprint = JSON.stringify(config);
    let entry = this.jiraClients.get(connectionId);
    if (entry?.fingerprint !== fingerprint) {
      entry = { fingerprint, client: new JiraClient(config, this.clientRateLimit(connectionId)) };
      this.jiraClients.set(connectionId, entry);
    }
    return entry.client;
  }

  /** The cached, paced client of one Freshworks connection, replaced when its configuration changes. */
  freshClientFor(connectionId: string, config: FreshConfig): FreshClient {
    this.rateLimits?.register(connectionId, `fresh\n${connectionSiteKey('fresh', config)}`);
    const fingerprint = JSON.stringify(config);
    let entry = this.freshClients.get(connectionId);
    if (entry?.fingerprint !== fingerprint) {
      entry = { fingerprint, client: new FreshClient(config, this.clientRateLimit(connectionId)) };
      this.freshClients.set(connectionId, entry);
    }
    return entry.client;
  }

  private clientRateLimit(connectionId: string) {
    return this.rateLimits ? { connectionId, rateLimits: this.rateLimits } : undefined;
  }

  private acquireLock(key: string): boolean {
    if (this.activeLocks.has(key)) return false;
    this.activeLocks.add(key);
    this.lockHolders.set(key, { runId: currentLogRun()?.runId, traceId: currentTrace()?.id });
    return true;
  }

  private releaseLock(key: string): void {
    this.activeLocks.delete(key);
    const holder = this.lockHolders.get(key);
    this.lockHolders.delete(key);
    // Re-inserted, so the map stays in release order and the oldest entries are pruned from the front.
    this.releasedLocks.delete(key);
    this.releasedLocks.set(key, { mark: ++this.lockSequence, at: Date.now(), holder });
    for (const [oldest, { at }] of this.releasedLocks) {
      if (Date.now() - at <= RELEASED_LOCK_MEMORY_MS) break;
      this.releasedLocks.delete(oldest);
    }
  }

  private lockMark(): number {
    return this.lockSequence;
  }

  /**
   * Why `key` blocks a run that took `mark` before reading its record: held now, or released after `mark` (with the run
   * and trace that held it, when known). Null when it does not block.
   */
  private lockBusyDetail(key: string, mark: number): RecordBusyDetail | null {
    if (this.activeLocks.has(key)) {
      const holder = this.lockHolders.get(key);
      return { reason: 'held', holderRunId: holder?.runId, holderTraceId: holder?.traceId };
    }
    const released = this.releasedLocks.get(key);
    if (released && released.mark > mark) return { reason: 'released', holderRunId: released.holder?.runId, holderTraceId: released.holder?.traceId };
    return null;
  }

  /** True while `key` is held, or when it was released after `mark`. */
  private lockBusySince(key: string, mark: number): boolean {
    return this.lockBusyDetail(key, mark) !== null;
  }

  /** The engine capabilities the event handlers use. Calls go through `this`, so instance overrides (tests) still apply. */
  private handlerContext(): SyncHandlerContext {
    return {
      db: this.db,
      alertService: this.alertService,
      inlineImageService: this.inlineImageService,
      getClients: integrationId => this.getClients(integrationId),
      acquireLock: key => this.acquireLock(key),
      releaseLock: key => this.releaseLock(key),
      lockMark: () => this.lockMark(),
      lockBusySince: (key, mark) => this.lockBusySince(key, mark),
      lockBusyDetail: (key, mark) => this.lockBusyDetail(key, mark),
      syncJiraResources: (...args) => this.syncJiraResources(...args),
      syncFreshResources: (...args) => this.syncFreshResources(...args)
    };
  }

  /** Serialize link maintenance with normal synchronization in this process. */
  async withLinkLock<T>(linkId: string, work: () => Promise<T>): Promise<{ acquired: boolean; value?: T }> {
    const key = `link:${linkId}`;
    if (!this.acquireLock(key)) return { acquired: false };
    try { return { acquired: true, value: await work() }; }
    finally { this.releaseLock(key); }
  }

  /**
   * Holds every lock key or none (for example `jira:CONN:KEY`, `fresh:CONN:ID` and `link:ID` while a pair is
   * linked manually), so the work cannot overlap a handler of either record. Released in all cases.
   */
  async withRecordLocks<T>(keys: string[], work: () => Promise<T>): Promise<{ acquired: boolean; value?: T }> {
    const held: string[] = [];
    try {
      for (const key of new Set(keys)) {
        if (!this.acquireLock(key)) return { acquired: false };
        held.push(key);
      }
      return { acquired: true, value: await work() };
    } finally {
      for (const key of held) this.releaseLock(key);
    }
  }

  /**
   * Capture legacy link mapping baselines before changing a rule. Also records the mapping of a baseline status (JFSHD-215),
   * priority and assignee (JFSHD-216) that has none, when the link's signature of that field and direction is the stored
   * rule's: the mapping depends only on the value and the stored rows, so it is what the next run with unchanged rows would
   * record, and an edit saved right after an upgrade re-sends only the pairs whose own mapping it changes. A link whose
   * signature differs (a replay already pending) keeps the earlier rule (Project Pitfalls §49). When `next`, the rule about
   * to be stored, keeps every mapping, no link is read: a later save that changes one still records the same.
   */
  public initializeMappingSignatures(integrationId: string, next?: IntegrationRule): void {
    const integration = this.db.getIntegration(integrationId);
    if (!integration) return;
    const signatures = (rule: IntegrationRule) => ({ jira: mappingSignatures(rule, 'JIRA_TO_FRESH'), fresh: mappingSignatures(rule, 'FRESH_TO_JIRA') });
    const stored = signatures(integration);
    if (next && isDeepStrictEqual(signatures(next), stored)) return;
    // In pages for the memory only: the caller stores the new rule next, so nothing may come in between.
    for (const links of this.db.syncLinkPages(integrationId, { strict: true })) for (const link of links) {
      const metadata = link.metadata ?? {};
      const jiraMappingSignatures = metadata.jiraMappingSignatures ?? stored.jira;
      const freshMappingSignatures = metadata.freshMappingSignatures ?? stored.fresh;
      const recorded = (side: 'JIRA' | 'FRESH', snapshot: EntityFieldSnapshot | undefined, linked: Record<string, string>, current: Record<string, string>) => {
        if (!snapshot) return snapshot;
        return withValueMappings(side, snapshot, integration, (['status', 'priority', 'assignee'] as const).filter(field => linked[`@${field}`] === current[`@${field}`]));
      };
      const jiraSnapshot = recorded('JIRA', metadata.jiraSnapshot, jiraMappingSignatures, stored.jira);
      const freshSnapshot = recorded('FRESH', metadata.freshSnapshot, freshMappingSignatures, stored.fresh);
      if (metadata.jiraMappingSignatures && metadata.freshMappingSignatures && jiraSnapshot === metadata.jiraSnapshot && freshSnapshot === metadata.freshSnapshot) continue;
      link.metadata = { ...metadata, jiraMappingSignatures, freshMappingSignatures,
        ...(jiraSnapshot ? { jiraSnapshot } : {}), ...(freshSnapshot ? { freshSnapshot } : {}) };
      this.db.saveSyncLink(link);
    }
  }

  // =========================================================================
  // JIRA -> FRESHSERVICE
  // =========================================================================

  async handleJiraEvent(event: JiraSyncEvent): Promise<boolean> {
    return this.traced({ kind: 'RUN', runId: event.runId, integrationId: event.integrationId, direction: 'JIRA_TO_FRESH', triggerSource: event.triggerSource,
      jiraKey: event.issue?.key || undefined },
    () => withLogRun({ runId: event.runId, direction: 'JIRA_TO_FRESH' }, () => processJiraEvent(this.handlerContext(), event)));
  }

  // =========================================================================
  // SUBTASKS: JIRA SUBTASK ⟷ FRESH TICKET TASK
  // =========================================================================

  private async syncJiraSubtasksToFresh(
    parentIssue: JiraIssue,
    freshTicketId: number,
    syncLinkId: string,
    freshClient: FreshClient,
    integration: IntegrationRule,
    jiraClient: JiraClient
  ): Promise<void> {
    return mirrorJiraSubtasksToFresh(this.db, parentIssue, freshTicketId, syncLinkId, freshClient, integration, jiraClient);
  }

  // =========================================================================
  // FRESHSERVICE -> JIRA
  // =========================================================================

  async handleFreshEvent(event: FreshSyncEvent): Promise<boolean> {
    const freshId = Number(event.ticket?.id);
    return this.traced({ kind: 'RUN', runId: event.runId, integrationId: event.integrationId, direction: 'FRESH_TO_JIRA', triggerSource: event.triggerSource,
      freshId: Number.isSafeInteger(freshId) && freshId > 0 ? freshId : undefined },
    () => withLogRun({ runId: event.runId, direction: 'FRESH_TO_JIRA' }, () => processFreshEvent(this.handlerContext(), event)));
  }

  private async syncFreshTasksToJira(
    freshTicketId: number,
    jiraParentKey: string,
    syncLinkId: string,
    integration: IntegrationRule,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    triggerSource: SyncLog['triggerSource'] = 'POLLING'
  ): Promise<void> {
    return mirrorFreshTasksToJira(this.db, freshTicketId, jiraParentKey, syncLinkId, integration, jiraClient, freshClient, triggerSource);
  }

  // =========================================================================
  // COMMENTS & ATTACHMENTS SYNCHRONIZATION
  // =========================================================================

  private async syncJiraResources(issue: JiraIssue, jiraKey: string, freshId: number, linkId: string, jira: JiraClient, fresh: FreshClient, integration: IntegrationRule, triggerSource: SyncLog['triggerSource'] = 'POLLING', options?: JiraResourceSyncOptions): Promise<void> {
    // Each step starts its trace phase (Project Pitfalls §48); the phase call is synchronous and adds no await.
    await runSideEffects([
      ...(integration.syncComments || integration.syncInternalNotes ? [() => {
        currentTrace()?.phase('comments');
        return this.syncJiraCommentsToFresh(jiraKey, freshId, linkId, jira, fresh, integration, triggerSource);
      }] : []),
      ...(integration.syncAttachments ? [() => {
        currentTrace()?.phase('attachments');
        return this.syncJiraAttachmentsToFresh(jiraKey, freshId, linkId, jira, fresh, integration, triggerSource);
      }] : []),
      // Sequential after the attachment transfer (runSideEffects awaits each operation), so recorded attachment ids are used.
      ...(options?.allowDescriptionImageSync !== false && integration.syncInlineImages !== false
        ? [() => {
          currentTrace()?.phase('images');
          return embedJiraDescriptionImagesInFresh(this.db, issue, jiraKey, freshId, linkId, jira, fresh, integration, triggerSource, options?.isCreate ?? false);
        }]
        : []),
      ...(integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'FRESH_TO_JIRA'
        ? [() => {
          currentTrace()?.phase('subtasks');
          return this.syncJiraSubtasksToFresh(issue, freshId, linkId, fresh, integration, jira);
        }]
        : [])
    ]);
  }

  private async syncFreshResources(ticket: FreshTicket, jiraKey: string, linkId: string, jira: JiraClient, fresh: FreshClient, integration: IntegrationRule, triggerSource: SyncLog['triggerSource'] = 'POLLING'): Promise<void> {
    let conversations: ReturnType<FreshClient['getConversations']> | undefined;
    const listConversations = () => conversations ??= fresh.getConversations(ticket.id);
    // Each step starts its trace phase (Project Pitfalls §48); the phase call is synchronous and adds no await.
    await runSideEffects([
      ...(integration.syncComments || integration.syncInternalNotes ? [() => {
        currentTrace()?.phase('comments');
        return this.syncFreshConversationsToJira(ticket.id, jiraKey, linkId, jira, fresh, integration, triggerSource, listConversations);
      }] : []),
      ...(integration.syncAttachments ? [() => {
        currentTrace()?.phase('attachments');
        return this.syncFreshAttachmentsToJira(ticket, jiraKey, linkId, jira, fresh, integration, triggerSource, listConversations);
      }] : []),
      ...(integration.subtaskSync?.enabled && integration.subtaskSync.direction !== 'JIRA_TO_FRESH'
        ? [() => {
          currentTrace()?.phase('subtasks');
          return this.syncFreshTasksToJira(ticket.id, jiraKey, linkId, integration, jira, fresh, triggerSource);
        }]
        : [])
    ]);
  }

  private async syncJiraCommentsToFresh(
    jiraKey: string,
    freshTicketId: number,
    syncLinkId: string,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    integration: IntegrationRule,
    triggerSource: SyncLog['triggerSource'] = 'POLLING'
  ): Promise<void> {
    return deliverJiraCommentsToFresh(this.db, jiraKey, freshTicketId, syncLinkId, jiraClient, freshClient, integration, triggerSource);
  }

  private async syncFreshConversationsToJira(
    freshTicketId: number,
    jiraKey: string,
    syncLinkId: string,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    integration: IntegrationRule,
    triggerSource: SyncLog['triggerSource'] = 'POLLING',
    listConversations?: () => ReturnType<FreshClient['getConversations']>
  ): Promise<void> {
    return deliverFreshConversationsToJira(this.db, this.inlineImageService, freshTicketId, jiraKey, syncLinkId, jiraClient, freshClient, integration, triggerSource, listConversations);
  }

  public async syncFreshAttachmentsToJira(
    freshTicket: FreshTicket,
    jiraKey: string,
    syncLinkId: string,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    integration: IntegrationRule,
    triggerSource: SyncLog['triggerSource'] = 'POLLING',
    listConversations?: () => ReturnType<FreshClient['getConversations']>
  ): Promise<void> {
    return transferFreshAttachmentsToJira(this.db, freshTicket, jiraKey, syncLinkId, jiraClient, freshClient, integration, triggerSource, listConversations);
  }

  private async syncJiraAttachmentsToFresh(
    jiraKey: string,
    freshTicketId: number,
    syncLinkId: string,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    integration: IntegrationRule,
    triggerSource: SyncLog['triggerSource'] = 'POLLING'
  ): Promise<void> {
    return transferJiraAttachmentsToFresh(this.db, jiraKey, freshTicketId, syncLinkId, jiraClient, freshClient, integration, triggerSource);
  }

  /**
   * Queue an explicit resync: one background-priority RESYNC_LINK job per linked record, processed by the QueueWorker
   * with its retry, backoff and rate-limit pause. Resolves when all are queued; links with a missing-remote flag are included.
   */
  public async enqueueResync(integrationId: string): Promise<{ total: number; queued: number; alreadyQueued: number }> {
    const integration = this.db.getIntegration(integrationId);
    if (!integration) throw new Error(`Integration ${integrationId} not found`);
    if (!this.getClients(integrationId)) throw new Error('Jira and Freshworks connections are required for resync');

    const result = { total: 0, queued: 0, alreadyQueued: 0 };
    for (const links of this.db.syncLinkPages(integrationId)) {
      // A page is read and queued in one step, so a pair unlinked or a rule deleted meanwhile gets no job.
      const { queued, alreadyQueued } = this.db.enqueueResyncLinks(integrationId, links);
      result.total += links.length;
      result.queued += queued;
      result.alreadyQueued += alreadyQueued;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    this.db.addLog({
      id: crypto.randomUUID(),
      integrationId: integration.id,
      triggerSource: 'RESYNC_CHECKS',
      action: 'RECONCILE',
      status: 'SUCCESS',
      message: `Resync queued for ${result.queued} linked records (${result.alreadyQueued} already queued)`
    });
    return result;
  }

  /** Applies the rule's `onRemoteDelete` to a pair marked as missing a record (a REMOTE_DELETION job). */
  public async applyDeletionPolicy(integrationId: string, linkId: string, runId?: string): Promise<void> {
    return this.traced({ kind: 'RUN', runId, integrationId, triggerSource: 'DELETION' },
      () => withLogRun({ runId }, () => runDeletionPolicy(this.handlerContext(), integrationId, linkId)));
  }

  /** True only when both records of the link can be read with the link's own rule: the check before a "record missing" mark is cleared. */
  public async linkRecordsReadable(link: SyncLink): Promise<boolean> {
    const clients = this.getClients(link.integrationId);
    if (!clients) return false;
    const [issue, ticket] = await Promise.allSettled([
      clients.jiraClient.getIssue(link.jiraIssueKey),
      clients.freshClient.getTicket(link.freshTicketId)
    ]);
    return issue.status === 'fulfilled' && Boolean(issue.value?.key) &&
      ticket.status === 'fulfilled' && Number(ticket.value?.id) === link.freshTicketId && ticket.value?.deleted !== true;
  }

  /**
   * Reconcile one linked record (a RESYNC_LINK job). Provider errors propagate so the queue worker classifies them.
   * Returns false when the link is gone, a record is missing or no direction can be chosen. A given `direction`
   * (the initial sync of a manual link) replaces the policy's choice; false when the rule does not sync that way.
   */
  public async resyncLink(integrationId: string, linkId: string, runId?: string, direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): Promise<boolean> {
    return this.traced({ kind: 'RUN', runId, integrationId, direction, triggerSource: 'RESYNC' },
      () => this.resyncLinkTraced(integrationId, linkId, runId, direction));
  }

  private async resyncLinkTraced(integrationId: string, linkId: string, runId?: string, direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): Promise<boolean> {
    const integration = this.db.getIntegration(integrationId);
    if (!integration) throw { status: 404, message: `Integration ${integrationId} not found` };
    const link = this.db.getSyncLinkById(integrationId, linkId);
    if (!link) {
      currentTrace()?.warn(`Link ${linkId} not found: nothing to resync`);
      return false;
    }
    currentTrace()?.setMeta({ jiraKey: link.jiraIssueKey, freshId: link.freshTicketId });

    const clients = this.getClients(integrationId);
    if (!clients) throw new Error('Jira and Freshworks connections are required for resync');
    const { jiraClient, freshClient } = clients;

    // The ticket read here goes to the handler unread again (RESYNC_CHECKS), and the direction is chosen from both reads:
    // neither may predate a write of the pair by another run (Project Pitfalls §35).
    const lockKey = `link:${link.id}`;
    const readMark = this.lockMark();
    if (this.lockBusySince(lockKey, readMark)) throw new RecordBusyError(lockKey, this.lockBusyDetail(lockKey, readMark) ?? undefined);
    const [issue, ticket] = await Promise.all([
      jiraClient.getIssue(link.jiraIssueKey),
      freshClient.getTicket(link.freshTicketId)
    ]);
    if (!issue || !ticket) return false;
    if (this.lockBusySince(lockKey, readMark)) throw new RecordBusyError(lockKey, this.lockBusyDetail(lockKey, readMark) ?? undefined);

    const jiraUpdated = Date.parse(issue.fields?.updated || '');
    const freshUpdated = Date.parse(ticket.updated_at || '');
    const jiraEvent = { triggerSource: 'MANUAL' as const, integrationId: integration.id, runId, issue, forceFieldSync: true };
    const freshEvent = { triggerSource: 'MANUAL' as const, integrationId: integration.id, runId, ticket, forceFieldSync: true };

    if (direction) {
      if (integration.direction !== 'BIDIRECTIONAL' && integration.direction !== direction) return false;
      return direction === 'JIRA_TO_FRESH' ? this.handleJiraEvent(jiraEvent) : this.handleFreshEvent(freshEvent);
    }
    // While Jira holds a status the sync has not finished writing (a transition path stopped part way, or a creation's
    // initial status), choosing Jira would copy that status to Freshworks. Freshworks -> Jira runs instead, like a
    // scheduled check: nothing is forced and the conflict policy applies, so only the pending status is finished.
    if ((link.metadata?.pendingJiraTransition || link.metadata?.pendingPostCreate) && integration.direction !== 'JIRA_TO_FRESH') {
      return this.handleFreshEvent({ triggerSource: 'RESYNC_CHECKS', integrationId: integration.id, runId, ticket });
    }
    if (integration.direction === 'JIRA_TO_FRESH' || (integration.direction !== 'FRESH_TO_JIRA' && integration.conflictResolution === 'JIRA_WINS')) {
      return this.handleJiraEvent(jiraEvent);
    }
    if (integration.direction === 'FRESH_TO_JIRA' || integration.conflictResolution === 'FRESH_WINS') {
      return this.handleFreshEvent(freshEvent);
    }
    // LAST_WINS
    if (Number.isFinite(jiraUpdated) && Number.isFinite(freshUpdated)) {
      // Explicit resync uses Jira as the deterministic tie-breaker.
      return jiraUpdated >= freshUpdated ? this.handleJiraEvent(jiraEvent) : this.handleFreshEvent(freshEvent);
    }
    return false;
  }
}
