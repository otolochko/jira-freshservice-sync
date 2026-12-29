import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError, connectionSiteKey } from '../../db/database.js';
import { withLogRun } from '../../db/logRun.js';
import { maintenanceRefusal } from '../../db/maintenance.js';
import { SyncEngine } from '../sync/syncEngine.js';
import type { IntegrationClients } from '../sync/handlerContext.js';
import { ManualLinkError, ManualLinkService } from '../sync/manualLinkService.js';
import { OVERLAP_MS } from '../polling/pollingService.js';
import { classifySyncError, type ErrorClassification } from '../queue/errorClassifier.js';
import { serializeErrorSafely } from '../http/logSafety.js';
import { RateLimitPause, applyRateLimit, rateLimitedConnections } from '../queue/rateLimitPause.js';
import { LinkReconciler } from './linkReconciler.js';
import { defaultFreshFilter, listFreshTicketIds, listJiraIssueKeys, ticketsInMigrationScope } from './migrationListing.js';
import type { IntegrationRule, MigrationItemDiagnostic, MigrationPauseReason, MigrationTask } from '../../types/index.js';

/** Same page cap as the Freshworks creation-marker scan. */
const MAX_DRY_RUN_PAGES = 100;
/** Longest single sleep while waiting out a rate limit or retry, so cancellation is noticed promptly. */
const PAUSE_SLICE_MS = 1000;
/** Rate limit courtesy pause between two pages of a listing. */
const PAGE_PAUSE_MS = 500;
/** Errors a task row keeps; the item list has the outcome of every record. */
const MAX_TASK_ERRORS = 50;
/** A run stops at this many records in a row that failed because a provider refused or did not answer. */
const MAX_PROVIDER_FAILURES = 3;

export type MigrationErrorStatus = 400 | 404 | 409 | 503;

export class MigrationError extends Error {
  readonly statusCode: MigrationErrorStatus;

  constructor(statusCode: MigrationErrorStatus, message: string) {
    super(message);
    this.name = 'MigrationError';
    this.statusCode = statusCode;
  }
}

export class MigrationCancelledError extends Error {
  constructor(message = 'Migration cancelled') {
    super(message);
    this.name = 'MigrationCancelledError';
  }
}

/** Ends a run with the records left still to sync; its message is the task's error as it is. */
class MigrationStoppedError extends Error {}

/** Whether a rule syncs a direction at all. */
const syncsDirection = (rule: IntegrationRule, direction: MigrationTask['direction']): boolean =>
  !rule.direction || rule.direction === 'BIDIRECTIONAL' || rule.direction === direction;

/** Errors of the provider or the connection, not of one record; a 403 can be either. */
const isProviderFailure = ({ category }: ErrorClassification): boolean => ['AUTH', 'UPSTREAM_OUTAGE', 'NETWORK_ERROR'].includes(category);

/** Whether a listing failed because of its query, by the provider's answer or the Freshworks client's own refusal. */
export function isKnownProviderValidationError(err: unknown): boolean {
  if (classifySyncError(err).category === 'VALIDATION') return true;
  const msg = (err as any)?.message;
  if (typeof msg !== 'string') return false;
  return /Freshdesk .*?(?:300 ticket limit|page limit)|Invalid company ID in migration filter/i.test(msg);
}

/** Options of the migration engine. */
export interface MigrationEngineOptions {
  /** Whether maintenance holds the rule: then no migration of it starts and a running one waits before its next call (default: never). */
  isPaused?: (integrationId: string) => boolean;
}

/** Refusal of a link reconcile or a resume whose rule's stored configuration cannot be parsed (never the parse text, Project Pitfalls §25). */
export const RECONCILE_RULE_UNREADABLE = "The rule's stored configuration cannot be read";

export class MigrationEngine {
  private db: AppDatabase;
  private syncEngine: SyncEngine;
  private runningTasks: Set<string> = new Set();
  private activeTasks: Map<string, Promise<void>> = new Map();
  private activeIntegrations: Set<string> = new Set();
  private stopping = false;
  /** Overridable so tests do not really wait between transient retries. */
  protected sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  /** Overridable clock (epoch ms) of the link reconcile window and the Freshdesk listing. */
  protected now = () => Date.now();
  /** Stateless; link reconcile links the pairs it proves through it. */
  private readonly manualLinks: ManualLinkService;

  private rateLimitPause: RateLimitPause;
  private readonly isPaused: (integrationId: string) => boolean;

  /**
   * @param rateLimitPause Per-site 429 pause shared with the queue worker and polling.
   * @param options.isPaused The maintenance check shared with the queue worker and polling.
   */
  constructor(db: AppDatabase, syncEngine: SyncEngine, rateLimitPause: RateLimitPause = new RateLimitPause(), options: MigrationEngineOptions = {}) {
    this.db = db;
    this.syncEngine = syncEngine;
    this.rateLimitPause = rateLimitPause;
    this.isPaused = options.isPaused ?? (() => false);
    this.manualLinks = new ManualLinkService(db, syncEngine);
  }

  /** Refuses a start, resume or retry of a rule that maintenance holds. */
  private refuseWhilePaused(integrationId: string): void {
    if (this.isPaused(integrationId)) throw new MigrationError(409, maintenanceRefusal(this.db, integrationId, 'starting a migration'));
  }

  private validateMigrationRequest(params: {
    integrationId: string;
    direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  }, options: { requireEnabled?: boolean } = {}) {
    if (this.stopping) throw new MigrationError(503, 'Migration engine is shutting down');
    const integration = this.db.getIntegration(params.integrationId);
    if (!integration) throw new MigrationError(404, 'Integration rule not found');
    if (options.requireEnabled && integration.enabled === false) {
      throw new MigrationError(400, 'Integration rule is disabled');
    }
    const clients = this.syncEngine.getClients(params.integrationId);
    if (!clients) throw new MigrationError(400, 'Jira or Freshworks connection is missing');
    if (!syncsDirection(integration, params.direction)) {
      throw new MigrationError(400, `Integration direction (${integration.direction}) does not permit ${params.direction}`);
    }
    return { integration, clients };
  }

  async dryRun(params: {
    integrationId: string;
    direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
    query?: string;
  }): Promise<{ total: number; preview: any[]; totalCapped?: boolean }> {
    const { integration, clients } = this.validateMigrationRequest(params);

    try {
      if (params.direction === 'JIRA_TO_FRESH') {
        const jql = params.query || `project = ${JSON.stringify(integration.jiraProjectKey)} AND issuetype = ${JSON.stringify(integration.jiraIssueType)} ORDER BY created DESC`;
        const searchRes = await clients.jiraClient.searchIssues(jql, 0, 10, ['summary', 'status', 'priority', 'created']);
        return {
          total: searchRes.total,
          preview: searchRes.issues.map((i) => ({
            key: i.key,
            summary: i.fields?.summary,
            status: i.fields?.status?.name,
            priority: i.fields?.priority?.name,
            created: i.fields?.created,
            alreadySynced: Boolean(this.db.getSyncLinkByJiraKey(integration.jiraConnectionId ?? '', i.key))
          }))
        };
      } else {
        const filter = params.query || defaultFreshFilter(integration);
        let total = 0;
        const preview: any[] = [];
        let totalCapped = false;
        for (let page = 1; ; page++) {
          if (page > MAX_DRY_RUN_PAGES) {
            totalCapped = true; // no definitive total within the page cap
            break;
          }
          const searchRes = await clients.freshClient.filterTickets(filter, page, integration.freshWorkspaceId);
          const matchingTickets = ticketsInMigrationScope(filter, searchRes.tickets);
          total += matchingTickets.length;
          for (const ticket of matchingTickets) {
            if (preview.length >= 10) break;
            preview.push({ id: ticket.id, subject: ticket.subject, status: ticket.status,
              priority: ticket.priority, created: ticket.created_at,
              alreadySynced: Boolean(this.db.getSyncLinkByFreshId(integration.freshConnectionId ?? '', ticket.id)) });
          }
          if (searchRes.total !== undefined) {
            total = searchRes.total;
            break;
          }
          if (searchRes.tickets.length < (searchRes.pageSize ?? 30)) break;
        }
        return totalCapped ? { total, preview, totalCapped } : { total, preview };
      }
    } catch (err: any) {
      if (err instanceof MigrationError) throw err;
      if (isKnownProviderValidationError(err)) {
        throw new MigrationError(400, classifySyncError(err).sanitizedMessage);
      }
      throw err;
    }
  }

  async startMigration(params: {
    integrationId: string;
    direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
    query?: string;
  }): Promise<MigrationTask> {
    this.validateMigrationRequest(params, { requireEnabled: true });
    // A dry run stays allowed while paused: it only reads.
    this.refuseWhilePaused(params.integrationId);

    const hasRunningInDb = typeof this.db.hasRunningMigration === 'function' && this.db.hasRunningMigration(params.integrationId);
    if (this.activeIntegrations.has(params.integrationId) || hasRunningInDb) {
      throw new MigrationError(409, 'A migration is already running for this integration');
    }
    this.activeIntegrations.add(params.integrationId);

    try {
      const taskId = crypto.randomUUID();

      // Estimate total items
      let totalItems = 0;
      let countError: string | undefined;
      try {
        const dry = await this.dryRun(params);
        totalItems = dry.total;
      } catch (err: any) {
        if (err instanceof MigrationError) throw err;
        const sanitized = classifySyncError(err).sanitizedMessage;
        countError = sanitized;
        console.warn('Dry run count failed during startMigration:', sanitized);
      }

      // Again after the count: the rule may have been changed or deleted meanwhile, and nothing below awaits.
      const { integration } = this.validateMigrationRequest(params, { requireEnabled: true });
      this.refuseWhilePaused(params.integrationId);
      if (typeof this.db.hasRunningMigration === 'function' && this.db.hasRunningMigration(params.integrationId)) {
        throw new MigrationError(409, 'A migration is already running for this integration');
      }

      const task: MigrationTask = {
        id: taskId,
        integrationId: params.integrationId,
        direction: params.direction,
        query: params.query,
        totalItems,
        processedItems: 0,
        successItems: 0,
        failedItems: 0,
        status: 'RUNNING',
        errors: countError ? [`Item count unavailable: ${countError}`] : [],
        diagnostics: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      this.db.createMigrationTask(task, this.sourceSite(integration, params.direction));
      this.logTask(task, 'SUCCESS', `Historical migration started (${task.direction}) for rule "${integration.name}": ${countError ? 'item count unavailable' : `~${totalItems} items estimated`}`);
      this.launch(task);
      return task;
    } catch (err) {
      this.activeIntegrations.delete(params.integrationId);
      throw err;
    }
  }

  /**
   * Continues a stopped historical migration in the background, on the rule as it is stored now (JFSHD-164): a PAUSED or
   * FAILED one with the records it had not synced yet, or with `retryFailed` a COMPLETED one with the records that failed.
   * Records that already have an outcome are not touched. Every check and the change to RUNNING run with no await between
   * them, like a start's.
   * @throws MigrationError 503 shutting down; 404 task or rule missing; 400 rule disabled, connections missing or direction
   * not synced; 409 anything else that does not allow it now.
   */
  resumeMigration(taskId: string, options: { retryFailed?: boolean } = {}): MigrationTask {
    if (this.stopping) throw new MigrationError(503, 'Migration engine is shutting down');
    const retryFailed = options.retryFailed === true;
    const task = this.db.getMigrationTask(taskId);
    if (!task) throw new MigrationError(404, 'Migration task not found');
    if (task.kind === 'RECONCILE' || task.direction === 'BIDIRECTIONAL') throw new MigrationError(409, 'A link reconcile cannot be resumed; start it again');
    if (!(retryFailed ? task.retryableItems : task.resumable)) {
      throw new MigrationError(409, retryFailed ? 'This migration has no failed records to retry' : 'This migration cannot be resumed; start a new one');
    }
    try {
      this.db.getIntegration(task.integrationId);
    } catch {
      throw new MigrationError(409, RECONCILE_RULE_UNREADABLE);
    }
    let integration: IntegrationRule;
    try {
      ({ integration } = this.validateMigrationRequest({ integrationId: task.integrationId, direction: task.direction }, { requireEnabled: true }));
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) throw new MigrationError(409, error.message);
      throw error;
    }
    this.refuseWhilePaused(task.integrationId);
    if (this.activeIntegrations.has(task.integrationId) || this.db.hasRunningMigration(task.integrationId)) {
      throw new MigrationError(409, 'A migration is already running for this integration');
    }
    // The keys on the item list name other records on another site.
    if (this.sourceSite(integration, task.direction) !== this.db.getMigrationSourceSite(taskId)) {
      throw new MigrationError(409, `The rule reads ${task.direction === 'JIRA_TO_FRESH' ? 'Jira' : 'Freshworks'} from another site now; start a new migration`);
    }
    const left = this.db.reopenMigrationTask(taskId, retryFailed)!;
    this.activeIntegrations.add(task.integrationId);
    const items = `${left} item${left === 1 ? '' : 's'}`;
    this.logTask(task, 'SUCCESS', `Historical migration ${retryFailed ? `retries ${items} that failed` : `resumed${task.listed ? ` with ${items} left` : ''}`}` +
      ` (${task.direction}) for rule "${integration.name}"`);
    const reopened = this.db.getMigrationTask(taskId)!;
    this.launch(reopened);
    return reopened;
  }

  /** The site a migration reads its records from, as `connectionSiteKey` names it (a configuration without an address: its connection). */
  private sourceSite(rule: IntegrationRule, direction: MigrationTask['direction']): string {
    if (direction === 'JIRA_TO_FRESH') {
      const id = rule.jiraConnectionId ?? '';
      const config = this.db.getJiraConnectionConfig(id);
      return config?.baseUrl ? connectionSiteKey('jira', config) : id;
    }
    const id = rule.freshConnectionId ?? '';
    const config = this.db.getFreshConnectionConfig(id);
    return config?.domain ? connectionSiteKey('fresh', config) : id;
  }

  private logTask(task: MigrationTask, status: 'SUCCESS' | 'SKIPPED' | 'FAILED', message: string, error?: string): void {
    this.db.addLog({ id: crypto.randomUUID(), integrationId: task.integrationId, triggerSource: 'MIGRATION', action: 'RECONCILE', status, message, ...(error ? { error } : {}) });
  }

  /** Runs a RUNNING task in the background. The caller has put its rule into `activeIntegrations`; the end of the run takes it out. */
  private launch(task: MigrationTask): void {
    this.runningTasks.add(task.id);
    const active = this.runBackgroundMigration(task).catch(err => {
      // Only a failing database gets here. The status is still written when it can be, or the rule stays busy until a restart.
      const reason = classifySyncError(err).sanitizedMessage;
      this.db.updateMigrationProgress(task.id, { status: 'FAILED', errors: [reason] });
      this.logTask(task, 'FAILED', `Historical migration failed: ${reason}`, reason);
    }).catch(err => {
      console.error('Migration could not record its failure', serializeErrorSafely(err));
    }).finally(() => {
      this.runningTasks.delete(task.id);
      this.activeTasks.delete(task.id);
      this.activeIntegrations.delete(task.integrationId);
    });
    this.activeTasks.set(task.id, active);
  }

  /**
   * Starts a link reconcile of one rule after a restore (JFSHD-134) as a RECONCILE task and returns its RUNNING row. Every
   * check runs synchronously, with no await before the row is created, so the rule cannot be enabled in between
   * (`saveRule` refuses that while the row is RUNNING). Allowed during the maintenance pause and outside the operating
   * schedule; it writes nothing to Jira or Freshworks.
   * @param options.since Window start (ISO 8601); without it the earliest polling checkpoint of the rule minus the polling overlap.
   * @param options.actor Recorded on the LINK log entries.
   * @throws MigrationError 503 shutting down; 409 rule unreadable, enabled, a connection unreadable, or a task of the rule running;
   * 404 rule missing; 400 connections missing, `since` invalid or in the future, or no `since` and no checkpoint.
   */
  startReconcile(integrationId: string, options: { since?: string; actor?: string } = {}): MigrationTask {
    if (this.stopping) throw new MigrationError(503, 'Migration engine is shutting down');
    let rule: IntegrationRule | null;
    try {
      rule = this.db.getIntegration(integrationId);
    } catch {
      throw new MigrationError(409, RECONCILE_RULE_UNREADABLE);
    }
    if (!rule) throw new MigrationError(404, 'Integration not found');
    if (rule.enabled) throw new MigrationError(409, 'Disable the rule before reconciling its links');
    if (!rule.jiraConnectionId || !rule.freshConnectionId) throw new MigrationError(400, 'Jira and Freshworks connections are required');
    let clients: ReturnType<SyncEngine['getClients']>;
    try {
      clients = this.syncEngine.getClients(integrationId);
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) throw new MigrationError(409, error.message);
      throw error;
    }
    if (!clients) throw new MigrationError(400, 'Jira and Freshworks connections are required');
    if (this.activeIntegrations.has(integrationId) || this.db.hasRunningMigration(integrationId)) {
      throw new MigrationError(409, 'A historical migration or link reconcile is already running for this rule');
    }

    const now = this.now();
    let windowStart: number;
    if (options.since !== undefined) {
      windowStart = Date.parse(options.since);
      if (!Number.isFinite(windowStart)) throw new MigrationError(400, 'since must be an ISO 8601 date and time');
      if (windowStart > now) throw new MigrationError(400, 'since must not be in the future');
    } else {
      // Every pairing artifact is written to both records after the pair was made, so both records of a pair lost in the
      // restore were updated after the snapshot, and every restored checkpoint is at or before the snapshot time. The
      // polling overlap is kept. Read without creating a checkpoint row.
      const cursors = this.db.getPollingStates().filter(state => state.integrationId === integrationId)
        .map(state => Date.parse(state.cursor)).filter(Number.isFinite);
      if (!cursors.length) {
        throw new MigrationError(400, 'since is required: this rule has no polling checkpoint in this database; use the time of the backup');
      }
      windowStart = Math.min(...cursors) - OVERLAP_MS;
    }

    const task: MigrationTask = {
      id: crypto.randomUUID(),
      integrationId,
      kind: 'RECONCILE',
      direction: rule.direction ?? 'BIDIRECTIONAL',
      query: new Date(windowStart).toISOString(),
      totalItems: 0,
      processedItems: 0,
      successItems: 0,
      failedItems: 0,
      status: 'RUNNING',
      errors: [],
      diagnostics: [],
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString()
    };
    this.db.createMigrationTask(task);
    this.runningTasks.add(task.id);
    this.activeIntegrations.add(integrationId);

    // One reconcile is one log run: its entries (and the LINK entries of the pairs it links) form one row in the Overview.
    const active = withLogRun({ runId: task.id }, async () => {
      try {
        await new LinkReconciler({
          db: this.db, rule, clients, task, manualLinks: this.manualLinks, actor: options.actor, now: () => this.now(),
          isRunning: () => this.runningTasks.has(task.id),
          retry: (connectionIds, run) => this.withTransientRetry(task, connectionIds, run, { ignoreMaintenancePause: true })
        }).run();
      } catch (err) {
        if (err instanceof MigrationCancelledError || !this.runningTasks.has(task.id)) {
          this.db.updateMigrationProgress(task.id, { status: 'CANCELLED' });
          return;
        }
        const reason = classifySyncError(err).sanitizedMessage;
        // Appended: the errors the reconciler already saved (an unknown bot id, failed reads) stay.
        const errors = [...(this.db.getMigrationTask(task.id)?.errors ?? []), reason].slice(-50);
        this.db.updateMigrationProgress(task.id, { status: 'FAILED', errors });
        this.db.addLog({ id: crypto.randomUUID(), integrationId, triggerSource: 'MANUAL', action: 'RECONCILE', status: 'FAILED',
          message: `Link reconcile failed: ${reason}`, error: reason, payload: { reconcileTaskId: task.id } });
      }
    }).finally(() => {
      this.runningTasks.delete(task.id);
      this.activeTasks.delete(task.id);
      this.activeIntegrations.delete(integrationId);
    });
    this.activeTasks.set(task.id, active);
    return task;
  }

  /**
   * Sleeps in short slices so cancellation is noticed promptly.
   * Returns false if the task was cancelled while sleeping.
   */
  private async sleepForTask(taskId: string, ms: number): Promise<boolean> {
    for (let remaining = ms; remaining > 0; remaining -= PAUSE_SLICE_MS) {
      if (!this.runningTasks.has(taskId)) return false;
      await this.sleep(Math.min(remaining, PAUSE_SLICE_MS));
    }
    return this.runningTasks.has(taskId);
  }

  /**
   * Waits out the rate-limit pause of the given connections, and the maintenance of the task's rule unless
   * `ignoreMaintenancePause`, in short slices so cancellation is noticed promptly. The task stays RUNNING while it waits.
   * Returns false if the task was cancelled while waiting.
   */
  private async waitForRateLimit({ id: taskId, integrationId }: MigrationTask, connectionIds: string[], ignoreMaintenancePause = false): Promise<boolean> {
    const remainingMs = () => !ignoreMaintenancePause && this.isPaused(integrationId)
      ? PAUSE_SLICE_MS : Math.max(0, ...connectionIds.map(id => this.rateLimitPause.remainingMs(id)));
    for (let remaining = remainingMs(); remaining > 0; remaining = remainingMs()) {
      if (!this.runningTasks.has(taskId)) return false;
      await this.sleep(Math.min(remaining, PAUSE_SLICE_MS));
    }
    return this.runningTasks.has(taskId);
  }

  /**
   * Runs a remote call, retrying up to twice on transient failures unless the task is cancelled. Before each call it waits
   * while the site is rate limited or, unless `ignoreMaintenancePause` (link reconcile), maintenance holds the rule.
   * A rate limit (429) pauses the site of the connection it came from (all of `connectionIds` when the error is
   * untagged), parks that site's queue jobs, and retries without using an attempt. Lock contention (a record being
   * synchronized, also a manual link refused as `busy`) is retried after 5 seconds.
   * @param connectionIds The connections `run` calls.
   */
  private async withTransientRetry<T>(task: MigrationTask, connectionIds: string[], run: () => Promise<T>,
    options: { ignoreMaintenancePause?: boolean } = {}): Promise<T> {
    const taskId = task.id;
    for (let attempt = 0; ;) {
      if (!await this.waitForRateLimit(task, connectionIds, options.ignoreMaintenancePause)) throw new MigrationCancelledError();
      try {
        return await run();
      } catch (err: any) {
        if (err instanceof MigrationCancelledError || !this.runningTasks.has(taskId)) {
          throw new MigrationCancelledError();
        }
        const classification = classifySyncError(err);
        if (classification.category === 'RATE_LIMIT') {
          applyRateLimit(this.rateLimitPause, this.db, rateLimitedConnections(err, connectionIds), classification.retryDelaySec ?? 60);
          continue;
        }
        const lockContention = (typeof err?.message === 'string' && err.message.startsWith('Sync already in progress')) ||
          (err instanceof ManualLinkError && err.details?.busy === true);
        const transient = lockContention || ['UPSTREAM_OUTAGE', 'NETWORK_ERROR'].includes(classification.category);
        if (!transient || attempt >= 2) throw err;
        const delaySec = lockContention ? 5 : Math.min(60, classification.retryDelaySec ?? 5);
        if (!await this.sleepForTask(taskId, delaySec * 1000)) {
          throw new MigrationCancelledError();
        }
        attempt++;
      }
    }
  }

  /**
   * One run of a historical migration: lists its records unless an earlier run finished that, then syncs those without an
   * outcome, and writes the task's next status. Every record is listed before the first one is synced, because a sync
   * updates its records and so moves them between the pages of a listing that is still being read.
   */
  private async runBackgroundMigration(task: MigrationTask): Promise<void> {
    const errors = [...(task.errors ?? [])];
    let fatalError: string | undefined;
    let ruleName = '';
    try {
      const integration = this.db.getIntegration(task.integrationId)!;
      const clients = this.syncEngine.getClients(task.integrationId)!;
      ruleName = integration.name;
      if (!task.listed) await this.listItems(task, integration, clients);
      await this.syncItems(task, clients, errors);
    } catch (err: any) {
      if (!(err instanceof MigrationCancelledError) && this.runningTasks.has(task.id)) {
        fatalError = err instanceof MigrationStoppedError ? err.message : classifySyncError(err).sanitizedMessage;
        errors.push(fatalError);
      }
    }

    this.runningTasks.delete(task.id);
    const stored = this.db.getMigrationTask(task.id);
    // A pause that came with the last record has nothing left to resume.
    const unfinished = !stored?.listed || this.db.nextMigrationItem(task.id) !== null;
    const status = fatalError ? 'FAILED' : stored?.status === 'CANCELLING' ? 'CANCELLED' : stored?.status === 'PAUSING' && unfinished ? 'PAUSED' : 'COMPLETED';
    this.db.updateMigrationProgress(task.id, { status, errors: errors.slice(-MAX_TASK_ERRORS) });

    if (fatalError) {
      this.logTask(task, 'FAILED', `Historical migration failed: ${fatalError}`, fatalError);
      return;
    }
    const { processedItems = 0, successItems = 0, failedItems = 0 } = stored ?? {};
    this.logTask(task, status !== 'COMPLETED' ? 'SKIPPED' : failedItems > 0 && successItems === 0 ? 'FAILED' : 'SUCCESS',
      `Historical migration ${status.toLowerCase()} for rule "${ruleName}": ${processedItems} processed, ${successItems} synced, ${failedItems} failed (${task.direction})`);
  }

  /** Puts every record the migration's query matches on its item list. An unfinished listing throws and is read again by a resume. */
  private async listItems(task: MigrationTask, integration: IntegrationRule, clients: IntegrationClients): Promise<void> {
    const fromJira = task.direction === 'JIRA_TO_FRESH';
    let calls = 0;
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
      if (calls++ > 0 && !await this.sleepForTask(task.id, PAGE_PAUSE_MS)) throw new MigrationCancelledError();
      return this.withTransientRetry(task, [fromJira ? clients.jiraConnectionId : clients.freshConnectionId], run);
    };
    const pages = fromJira
      ? listJiraIssueKeys(clients.jiraClient, task.query ||
        `project = ${JSON.stringify(integration.jiraProjectKey)} AND issuetype = ${JSON.stringify(integration.jiraIssueType)} ORDER BY created ASC`, call)
      : listFreshTicketIds(clients.freshClient, task.query || defaultFreshFilter(integration), {
        isFreshdesk: this.db.getFreshConnectionConfig(clients.freshConnectionId)?.platform === 'freshdesk',
        workspaceId: integration.freshWorkspaceId, now: () => this.now()
      }, call);
    for await (const keys of pages) this.db.addMigrationItems(task.id, keys);
    if (!this.runningTasks.has(task.id)) throw new MigrationCancelledError();
    this.db.completeMigrationListing(task.id);
  }

  /**
   * Syncs the records without an outcome one after another, until none is left or the task is asked to stop. What would
   * fail or skip every record left stops the run instead, and the record at hand keeps no outcome, so a resume starts
   * with it: a rule that was disabled or no longer syncs this direction pauses the task; rejected credentials (401), or a
   * refusal or outage of a provider for several records in a row, throw. The records that failed before in that row stay
   * FAILED, so a resume always gets further.
   */
  private async syncItems(task: MigrationTask, clients: IntegrationClients, errors: string[]): Promise<void> {
    let providerFailures = 0;
    while (this.runningTasks.has(task.id)) {
      const key = this.db.nextMigrationItem(task.id);
      if (key === null) return;
      const { label, failure, ...outcome } = await this.syncItem(task, clients, key);
      const rule = outcome.status !== 'SYNCED' && this.db.getIntegration(task.integrationId);
      if (rule && (!rule.enabled || !syncsDirection(rule, task.direction))) {
        this.stopTask(task.id, 'PAUSING', 'RULE_CHANGED');
        return;
      }
      if (failure && isProviderFailure(failure)) {
        providerFailures++;
        // Freshservice answers a rejected key with 403, which can also mean one record.
        if (failure.statusCode === 401 || providerFailures >= MAX_PROVIDER_FAILURES) throw new MigrationStoppedError(`Stopped at ${label}, which is not synced yet: ${failure.sanitizedMessage}`);
      } else if (outcome.status !== 'SKIPPED') {
        providerFailures = 0; // a skip may not have asked the failing side
      }
      this.db.finishMigrationItem(task.id, key, outcome);
      if (outcome.status === 'FAILED') {
        errors.push(`${label}: ${outcome.reason}`);
        this.db.updateMigrationProgress(task.id, { errors: errors.slice(-MAX_TASK_ERRORS) });
      }
    }
  }

  /**
   * Syncs one record and returns its outcome. `failure` classifies the error of a FAILED one, or a provider failure of an
   * earlier attempt: after a create without an answer, the next attempt only says that the outcome is unknown. The
   * handler reads the record itself, like a queue job, and checks the rule's filters, not the migration's query. Throws
   * MigrationCancelledError when the task was asked to stop before the sync got through: the record keeps no outcome. A
   * record synced just before a crash has none either; syncing it again finds its link, or its creation intent and marker
   * (Project Pitfalls §5, §7), and creates nothing twice.
   */
  private async syncItem(task: MigrationTask, clients: IntegrationClients, key: string):
    Promise<{ label: string; status: MigrationItemDiagnostic['status']; reason: string; failure?: ErrorClassification }> {
    const fromJira = task.direction === 'JIRA_TO_FRESH';
    const label = fromJira ? key : `#${key}`;
    const runId = crypto.randomUUID(); // retries of this item share one log run
    let reported: { status: MigrationItemDiagnostic['status']; reason: string } | undefined;
    let providerFailure: ErrorClassification | undefined;
    const event = { triggerSource: 'MIGRATION' as const, integrationId: task.integrationId, runId,
      onDiagnostic: (diagnostic: { status: MigrationItemDiagnostic['status']; reason: string }) => { reported = diagnostic; } };
    try {
      const synced = await this.withTransientRetry(task, [clients.jiraConnectionId, clients.freshConnectionId], async () => {
        reported = undefined; // a retry must not inherit the previous attempt's diagnostic
        try {
          return await (fromJira ? this.syncEngine.handleJiraEvent({ ...event, issue: { key } }) : this.syncEngine.handleFreshEvent({ ...event, ticket: { id: Number(key) } }));
        } catch (err) {
          const failure = classifySyncError(err);
          if (isProviderFailure(failure)) providerFailure = failure;
          throw err;
        }
      });
      const fallback = synced !== false ? 'Synchronized successfully' : 'Skipped by filter or rule conditions';
      return { label, status: synced !== false ? 'SYNCED' : 'SKIPPED', reason: reported?.reason ?? fallback };
    } catch (err: any) {
      if (err instanceof MigrationCancelledError || !this.runningTasks.has(task.id)) throw new MigrationCancelledError();
      const failure = classifySyncError(err);
      return { label, status: 'FAILED', reason: failure.sanitizedMessage, failure: providerFailure ?? failure };
    }
  }

  /**
   * Stop accepting migrations and drain current API operations. A historical migration pauses, so an operator can resume it
   * after the restart; a link reconcile is cancelled.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const taskId of [...this.runningTasks]) {
      if (this.db.getMigrationTask(taskId)?.kind === 'RECONCILE') this.cancelMigration(taskId);
      else this.stopTask(taskId, 'PAUSING', 'RESTART');
    }
    await Promise.all(this.activeTasks.values());
  }

  /**
   * Cancels a task this process runs: no further provider call is made, and the row turns CANCELLING (over RUNNING or
   * PAUSING, never over a final status). The provider operation in flight still completes, so the rule stays busy until
   * the run itself writes the final status (CANCELLED) when it ends. Returns false when the task is not running here (also
   * when it is already CANCELLING).
   */
  cancelMigration(taskId: string): boolean {
    return this.stopTask(taskId, 'CANCELLING');
  }

  /**
   * Pauses a historical migration this process runs, like a cancel, but the run ends it as PAUSED, which
   * {@link resumeMigration} goes on from. Returns false when it is not running here, or is a link reconcile.
   */
  pauseMigration(taskId: string): boolean {
    return this.db.getMigrationTask(taskId)?.kind !== 'RECONCILE' && this.stopTask(taskId, 'PAUSING', 'OPERATOR');
  }

  private stopTask(taskId: string, status: 'PAUSING' | 'CANCELLING', pauseReason?: MigrationPauseReason): boolean {
    if (!this.activeTasks.has(taskId) || !this.db.markMigrationStopping(taskId, status, pauseReason)) return false;
    this.runningTasks.delete(taskId);
    return true;
  }
}
