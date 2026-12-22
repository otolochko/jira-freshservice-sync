import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError } from '../../db/database.js';
import { withLogRun } from '../../db/logRun.js';
import { SyncEngine } from '../sync/syncEngine.js';
import { ManualLinkError, ManualLinkService } from '../sync/manualLinkService.js';
import { extractFilterConditions } from '../sync/triggerFilters.js';
import { OVERLAP_MS } from '../polling/pollingService.js';
import { classifySyncError, sanitizeProviderDetail } from '../queue/errorClassifier.js';
import { RateLimitPause, applyRateLimit, rateLimitedConnections } from '../queue/rateLimitPause.js';
import { LinkReconciler } from './linkReconciler.js';
import { FreshTicket, IntegrationRule, MigrationTask, MigrationItemDiagnostic } from '../../types/index.js';

/** Same page cap as the Freshworks creation-marker scan. */
const MAX_DRY_RUN_PAGES = 100;
/** Same page cap as PollingService for Jira discovery. */
const MAX_JIRA_MIGRATION_PAGES = 10_000;
/** Longest single sleep while waiting out a rate limit or retry, so cancellation is noticed promptly. */
const PAUSE_SLICE_MS = 1000;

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

function isKnownProviderValidationError(err: unknown): boolean {
  if (classifySyncError(err).category === 'VALIDATION') return true;
  const msg = (err as any)?.message;
  if (typeof msg !== 'string') return false;
  return /Freshdesk .*?(?:300 ticket limit|page limit)|Invalid company ID in migration filter/i.test(msg);
}

/** The default Freshworks query of a rule: its department or company; the other routing fields have no listing parameter and are checked per ticket. */
function defaultFreshFilter(integration: IntegrationRule): string {
  if (integration.freshDepartmentId) return `department_id:${integration.freshDepartmentId}`;
  return integration.freshCompanyId ? `company_id:${integration.freshCompanyId}` : '';
}

/** Checks a department or company scope on each ticket too: Freshservice accepts `department_id` in a query but does not document it. */
function ticketsInMigrationScope(filter: string, tickets: FreshTicket[]): FreshTicket[] {
  const match = filter.trim().match(/^(department|company)_id:(\d+)$/);
  if (!match) return tickets;
  const key = `${match[1]}_id`;
  const scopeId = Number(match[2]);
  return tickets.filter(ticket => {
    if (!Object.hasOwn(ticket, key)) throw new Error(`Cannot verify migration ${match[1]} scope: ticket has no ${key}`);
    return Number(ticket[key]) === scopeId;
  });
}

/** Options of the migration engine. */
export interface MigrationEngineOptions {
  /** The maintenance pause: while it returns true no migration starts and running ones wait before their next call (default: never paused). */
  isPaused?: () => boolean;
}

/** Refusal of a start while sync is paused for maintenance. */
export const MAINTENANCE_START_ERROR = 'Sync is paused for maintenance; resume it before starting a migration';

/** Refusal of a link reconcile whose rule's stored configuration cannot be parsed (never the parse text, Project Pitfalls §25). */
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
  /** Overridable clock (epoch ms) of the link reconcile window. */
  protected now = () => Date.now();
  /** Stateless; link reconcile links the pairs it proves through it. */
  private readonly manualLinks: ManualLinkService;

  private rateLimitPause: RateLimitPause;
  private readonly isPaused: () => boolean;

  /**
   * @param rateLimitPause Per-site 429 pause shared with the queue worker and polling.
   * @param options.isPaused The maintenance pause shared with the queue worker and polling.
   */
  constructor(db: AppDatabase, syncEngine: SyncEngine, rateLimitPause: RateLimitPause = new RateLimitPause(), options: MigrationEngineOptions = {}) {
    this.db = db;
    this.syncEngine = syncEngine;
    this.rateLimitPause = rateLimitPause;
    this.isPaused = options.isPaused ?? (() => false);
    this.manualLinks = new ManualLinkService(db, syncEngine);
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
    if (integration.direction && integration.direction !== 'BIDIRECTIONAL' && integration.direction !== params.direction) {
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
    const { integration } = this.validateMigrationRequest(params, { requireEnabled: true });
    // A dry run stays allowed while paused: it only reads.
    if (this.isPaused()) throw new MigrationError(409, MAINTENANCE_START_ERROR);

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

      if (this.stopping) throw new MigrationError(503, 'Migration engine is shutting down');
      if (this.isPaused()) throw new MigrationError(409, MAINTENANCE_START_ERROR);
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

      this.db.createMigrationTask(task);
      this.runningTasks.add(taskId);

      if (typeof this.db.addLog === 'function') {
        this.db.addLog({
          id: crypto.randomUUID(),
          integrationId: task.integrationId,
          triggerSource: 'MIGRATION',
          action: 'RECONCILE',
          status: 'SUCCESS',
          message: `Historical migration started (${task.direction}) for rule "${integration.name}": ${countError ? 'item count unavailable' : `~${totalItems} items estimated`}`
        });
      }

      // Run migration in the background
      const active = this.runBackgroundMigration(task).catch(err => {
        if (err instanceof MigrationCancelledError || !this.runningTasks.has(taskId)) {
          this.db.updateMigrationProgress(taskId, { status: 'CANCELLED' });
          return;
        }
        const sanitized = classifySyncError(err).sanitizedMessage;
        this.db.updateMigrationProgress(taskId, {
          status: 'FAILED',
          errors: [sanitized]
        });
        if (typeof this.db.addLog === 'function') {
          this.db.addLog({
            id: crypto.randomUUID(),
            integrationId: task.integrationId,
            triggerSource: 'MIGRATION',
            action: 'RECONCILE',
            status: 'FAILED',
            message: `Historical migration failed: ${sanitized}`,
            error: sanitized
          });
        }
      }).finally(() => {
        this.runningTasks.delete(taskId);
        this.activeTasks.delete(taskId);
        this.activeIntegrations.delete(task.integrationId);
      });
      this.activeTasks.set(taskId, active);

      return task;
    } catch (err) {
      this.activeIntegrations.delete(params.integrationId);
      throw err;
    }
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
          retry: (connectionIds, run) => this.withTransientRetry(task.id, connectionIds, run, { ignoreMaintenancePause: true })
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
   * Waits out the rate-limit pause of the given connections, and the maintenance pause unless `ignoreMaintenancePause`,
   * in short slices so cancellation is noticed promptly. The task stays RUNNING while it waits. Returns false if the task
   * was cancelled while waiting.
   */
  private async waitForRateLimit(taskId: string, connectionIds: string[], ignoreMaintenancePause = false): Promise<boolean> {
    const remainingMs = () => !ignoreMaintenancePause && this.isPaused()
      ? PAUSE_SLICE_MS : Math.max(0, ...connectionIds.map(id => this.rateLimitPause.remainingMs(id)));
    for (let remaining = remainingMs(); remaining > 0; remaining = remainingMs()) {
      if (!this.runningTasks.has(taskId)) return false;
      await this.sleep(Math.min(remaining, PAUSE_SLICE_MS));
    }
    return this.runningTasks.has(taskId);
  }

  /**
   * Runs a remote call, retrying up to twice on transient failures unless the task is cancelled. Before each call it waits
   * while the site is rate limited or, unless `ignoreMaintenancePause` (link reconcile), sync is paused for maintenance.
   * A rate limit (429) pauses the site of the connection it came from (all of `connectionIds` when the error is
   * untagged), parks that site's queue jobs, and retries without using an attempt. Lock contention (a record being
   * synchronized, also a manual link refused as `busy`) is retried after 5 seconds.
   * @param connectionIds The connections `run` calls.
   */
  private async withTransientRetry<T>(taskId: string, connectionIds: string[], run: () => Promise<T>,
    options: { ignoreMaintenancePause?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ;) {
      if (!await this.waitForRateLimit(taskId, connectionIds, options.ignoreMaintenancePause)) throw new MigrationCancelledError();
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

  private async runBackgroundMigration(task: MigrationTask): Promise<void> {
    const clients = this.syncEngine.getClients(task.integrationId)!;
    const bothConnections = [clients.jiraConnectionId, clients.freshConnectionId]; // an item sync calls both
    const integration = this.db.getIntegration(task.integrationId)!;

    let processed = 0;
    let fetched = 0; // tickets returned by the API, before local scope filtering
    let success = 0;
    let failed = 0;
    const errors: string[] = [...(task.errors ?? [])];
    const diagnostics: MigrationItemDiagnostic[] = [];
    let fatalError: string | undefined;

    try {
      if (task.direction === 'JIRA_TO_FRESH') {
        const jql = task.query || `project = ${JSON.stringify(integration.jiraProjectKey)} AND issuetype = ${JSON.stringify(integration.jiraIssueType)} ORDER BY created ASC`;
        let startAt = 0;
        const pageSize = 25;
        const fields = [...new Set([
          'summary', 'description', 'status', 'priority', 'assignee', 'labels',
          'attachment', 'project', 'issuetype', 'updated',
          ...(integration.subtaskSync?.enabled ? ['subtasks'] : []),
          ...(integration.fieldMappings || []).map(mapping => mapping.jiraField.replace(/^fields\./, '').split('.')[0]),
          ...extractFilterConditions(integration.triggerFilters?.jiraFilters).map(filter => filter.field.replace(/^fields\./, '').split('.')[0])
        ])];

        let nextPageToken: string | undefined = undefined;
        const seenTokens = new Set<string>();
        let expectedTotal: number | undefined = undefined;
        let completedWithIsLast = false;

        for (let page = 0; this.runningTasks.has(task.id); page++) {
          if (page >= MAX_JIRA_MIGRATION_PAGES) {
            throw new Error('Jira migration page limit reached');
          }
          const usedNextPageToken = Boolean(nextPageToken);
          const batch = await this.withTransientRetry(task.id, [clients.jiraConnectionId], () => clients.jiraClient.searchIssues(jql, startAt, pageSize, fields, nextPageToken, false));
          if (!usedNextPageToken && typeof batch.total === 'number' && Number.isFinite(batch.total)) {
            expectedTotal = batch.total;
          } else if (expectedTotal === undefined && typeof batch.total === 'number' && Number.isFinite(batch.total)) {
            expectedTotal = batch.total;
          }

          if (!batch.issues || batch.issues.length === 0) {
            if (batch.isLast === false || Boolean(batch.nextPageToken)) {
              throw new Error('Jira search returned an empty non-final page');
            }
            if (batch.isLast === true) {
              completedWithIsLast = true;
              break;
            }
            if (this.runningTasks.has(task.id) && expectedTotal !== undefined && processed < expectedTotal) {
              throw new Error(`Jira search returned an incomplete result set (${processed} of ${expectedTotal})`);
            }
            break;
          }

          for (const issue of batch.issues) {
            if (!this.runningTasks.has(task.id)) break;
            processed++;

            let itemDiag: MigrationItemDiagnostic | null = null;
            const runId = crypto.randomUUID(); // retries of this item share one log run
            try {
              const synced = await this.withTransientRetry(task.id, bothConnections, () => {
                itemDiag = null; // a retry must not inherit the previous attempt's diagnostic
                return this.syncEngine.handleJiraEvent({
                  triggerSource: 'MIGRATION',
                  integrationId: task.integrationId,
                  runId,
                  issue,
                  onDiagnostic: (diag: { itemKey?: string; status: 'SYNCED' | 'SKIPPED' | 'FAILED'; reason: string; timestamp?: string }) => {
                    itemDiag = {
                      itemKey: diag.itemKey || issue.key,
                      status: diag.status,
                      reason: diag.status === 'FAILED' ? sanitizeProviderDetail(diag.reason) : diag.reason,
                      timestamp: diag.timestamp || new Date().toISOString()
                    };
                  }
                });
              });
              if (synced !== false) {
                success++;
                if (!itemDiag) {
                  itemDiag = {
                    itemKey: issue.key,
                    status: 'SYNCED',
                    reason: 'Synchronized successfully',
                    timestamp: new Date().toISOString()
                  };
                }
              } else if (!itemDiag) {
                itemDiag = {
                  itemKey: issue.key,
                  status: 'SKIPPED',
                  reason: 'Skipped by filter or rule conditions',
                  timestamp: new Date().toISOString()
                };
              }
            } catch (err: any) {
              if (err instanceof MigrationCancelledError || !this.runningTasks.has(task.id)) {
                processed--;
                break;
              }
              const sanitized = classifySyncError(err).sanitizedMessage;
              failed++;
              errors.push(`${issue.key}: ${sanitized}`);
              if (errors.length > 50) errors.shift();
              if (!itemDiag) {
                itemDiag = {
                  itemKey: issue.key,
                  status: 'FAILED',
                  reason: sanitized,
                  timestamp: new Date().toISOString()
                };
              }
            }

            if (itemDiag) {
              diagnostics.push(itemDiag);
              if (diagnostics.length > 100) diagnostics.shift();
            }

            this.db.updateMigrationProgress(task.id, {
              processedItems: processed,
              successItems: success,
              failedItems: failed,
              totalItems: Math.max(task.totalItems, processed),
              errors: errors.slice(-50),
              diagnostics: diagnostics.slice(-100)
            });
          }

          if (!this.runningTasks.has(task.id)) break;

          if (batch.nextPageToken) {
            if (!batch.isLast) {
              if (seenTokens.has(batch.nextPageToken)) {
                throw new Error('Jira migration pagination cursor did not advance');
              }
              seenTokens.add(batch.nextPageToken);
              nextPageToken = batch.nextPageToken;
            } else {
              completedWithIsLast = true;
              break;
            }
          } else {
            startAt += batch.issues.length;
            if (batch.isLast) {
              completedWithIsLast = true;
              break;
            }
            if (batch.isLast === false && (batch.total === undefined || startAt >= batch.total)) {
              throw new Error('Jira search returned an incomplete result set (non-final page without nextPageToken)');
            }
            if (batch.total !== undefined && startAt >= batch.total) break;
            if (batch.total === undefined && batch.isLast !== false && batch.issues.length < pageSize) break;
          }

          // Rate limit courtesy pause
          if (!await this.sleepForTask(task.id, 500)) break;
        }

        if (this.runningTasks.has(task.id) && !completedWithIsLast && expectedTotal !== undefined && processed < expectedTotal) {
          throw new Error(`Jira search returned an incomplete result set (${processed} of ${expectedTotal})`);
        }
      } else {
        let page = 1;
        const filter = task.query || defaultFreshFilter(integration);

        while (this.runningTasks.has(task.id)) {
          const res = await this.withTransientRetry(task.id, [clients.freshConnectionId], () => clients.freshClient.filterTickets(filter, page, integration.freshWorkspaceId));
          if (!res.tickets || res.tickets.length === 0) {
            if (res.total !== undefined && fetched < res.total) {
              throw new Error(`Freshworks filter returned an incomplete result set (${fetched} of ${res.total})`);
            }
            break;
          }

          fetched += res.tickets.length;
          for (const ticket of ticketsInMigrationScope(filter, res.tickets)) {
            if (!this.runningTasks.has(task.id)) break;
            processed++;

            let itemDiag: MigrationItemDiagnostic | null = null;
            const runId = crypto.randomUUID(); // retries of this item share one log run
            try {
              const synced = await this.withTransientRetry(task.id, bothConnections, () => {
                itemDiag = null; // a retry must not inherit the previous attempt's diagnostic
                return this.syncEngine.handleFreshEvent({
                  triggerSource: 'MIGRATION',
                  integrationId: task.integrationId,
                  runId,
                  ticket,
                  onDiagnostic: (diag: { itemKey?: string; status: 'SYNCED' | 'SKIPPED' | 'FAILED'; reason: string; timestamp?: string }) => {
                    itemDiag = {
                      itemKey: diag.itemKey || `#${ticket.id}`,
                      status: diag.status,
                      reason: diag.status === 'FAILED' ? sanitizeProviderDetail(diag.reason) : diag.reason,
                      timestamp: diag.timestamp || new Date().toISOString()
                    };
                  }
                });
              });
              if (synced !== false) {
                success++;
                if (!itemDiag) {
                  itemDiag = {
                    itemKey: `#${ticket.id}`,
                    status: 'SYNCED',
                    reason: 'Synchronized successfully',
                    timestamp: new Date().toISOString()
                  };
                }
              } else if (!itemDiag) {
                itemDiag = {
                  itemKey: `#${ticket.id}`,
                  status: 'SKIPPED',
                  reason: 'Skipped by filter or rule conditions',
                  timestamp: new Date().toISOString()
                };
              }
            } catch (err: any) {
              if (err instanceof MigrationCancelledError || !this.runningTasks.has(task.id)) {
                processed--;
                break;
              }
              const sanitized = classifySyncError(err).sanitizedMessage;
              failed++;
              errors.push(`#${ticket.id}: ${sanitized}`);
              if (errors.length > 50) errors.shift();
              if (!itemDiag) {
                itemDiag = {
                  itemKey: `#${ticket.id}`,
                  status: 'FAILED',
                  reason: sanitized,
                  timestamp: new Date().toISOString()
                };
              }
            }

            if (itemDiag) {
              diagnostics.push(itemDiag);
              if (diagnostics.length > 100) diagnostics.shift();
            }

            this.db.updateMigrationProgress(task.id, {
              processedItems: processed,
              successItems: success,
              failedItems: failed,
              totalItems: Math.max(task.totalItems, processed),
              errors: errors.slice(-50),
              diagnostics: diagnostics.slice(-100)
            });
          }

          if (!this.runningTasks.has(task.id)) break;

          page++;
          if (res.total !== undefined && fetched >= res.total) break;
          if (res.tickets.length < (res.pageSize ?? 30)) {
            if (res.total !== undefined && fetched < res.total) {
              throw new Error(`Freshworks filter returned an incomplete result set (${fetched} of ${res.total})`);
            }
            break;
          }
          if (!await this.sleepForTask(task.id, 500)) break;
        }
      }
    } catch (err: any) {
      if (!(err instanceof MigrationCancelledError) && this.runningTasks.has(task.id)) {
        fatalError = classifySyncError(err).sanitizedMessage;
      }
    }

    const status = fatalError
      ? 'FAILED'
      : (this.runningTasks.has(task.id) ? 'COMPLETED' : 'CANCELLED');
    this.runningTasks.delete(task.id);

    let finalErrors = errors.slice(-50);
    if (fatalError) {
      if (processed === 0 && errors.length === (task.errors?.length ?? 0)) {
        finalErrors = [fatalError];
      } else {
        finalErrors = [...errors, fatalError].slice(-50);
      }
    }

    this.db.updateMigrationProgress(task.id, {
      status,
      processedItems: processed,
      successItems: success,
      failedItems: failed,
      errors: finalErrors,
      diagnostics: diagnostics.slice(-100)
    });

    if (typeof this.db.addLog === 'function') {
      if (fatalError) {
        this.db.addLog({
          id: crypto.randomUUID(),
          integrationId: task.integrationId,
          triggerSource: 'MIGRATION',
          action: 'RECONCILE',
          status: 'FAILED',
          message: `Historical migration failed: ${fatalError}`,
          error: fatalError
        });
      } else {
        this.db.addLog({
          id: crypto.randomUUID(),
          integrationId: task.integrationId,
          triggerSource: 'MIGRATION',
          action: 'RECONCILE',
          status: status === 'CANCELLED' ? 'SKIPPED' : (failed > 0 ? (success > 0 ? 'SUCCESS' : 'FAILED') : 'SUCCESS'),
          message: `Historical migration ${status.toLowerCase()} for rule "${integration.name}": ${processed} processed, ${success} synced, ${failed} failed (${task.direction})`
        });
      }
    }
  }

  /** Stop accepting migrations, cancel further items, and drain current API operations. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const taskId of [...this.runningTasks]) this.cancelMigration(taskId);
    await Promise.all(this.activeTasks.values());
  }

  /**
   * Cancels a task this process runs: no further provider call is made, and the row turns CANCELLING (only over RUNNING,
   * never over a final status). The provider operation in flight still completes, so the rule stays busy until the run
   * itself writes the final status (CANCELLED) when it ends. Returns false when the task is not running here (also when
   * it is already CANCELLING).
   */
  cancelMigration(taskId: string): boolean {
    if (!this.runningTasks.has(taskId)) return false;
    this.runningTasks.delete(taskId);
    this.db.markMigrationCancelling(taskId);
    return true;
  }
}
