import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError } from '../../db/database.js';
import type { IntegrationRule, SyncLink } from '../../types/index.js';
import { SyncEngine } from '../sync/syncEngine.js';
import { AlertService } from '../notifications/alertService.js';
import { classifySyncError, isAuthErrorMessage } from './errorClassifier.js';
import { ScheduleDeferredError } from '../sync/scheduleHelper.js';
import { serializeErrorSafely } from '../http/logSafety.js';
import { MAX_RATE_LIMIT_PAUSE_SEC, RateLimitPause, applyRateLimit, parkPausedJobs, rateLimitedConnections } from './rateLimitPause.js';

/**
 * Outage-class errors (gateway outages, network failures) are expected to last
 * minutes, so they get a larger retry budget than the job's own maxAttempts. With the 300s
 * backoff cap this spans roughly 45 minutes instead of exhausting retries in ~2 minutes.
 * AUTH (401/403) is included: a revoked or rotated token is a system-wide condition, and the
 * polling checkpoint has already moved past the queued record, so failing it at once would lose it.
 */
const OUTAGE_MAX_ATTEMPTS = 12;
const OUTAGE_CATEGORIES = new Set(['UPSTREAM_OUTAGE', 'NETWORK_ERROR', 'AUTH']);
/** Longest a job may run: the watchdog then terminates the process, so no running job holds a reservation longer. */
export const DEFAULT_JOB_TIMEOUT_MS = 15 * 60 * 1000;
const MISSING_CONNECTION_DELAY_MS = 60_000;

export type JobOutcome = 'completed' | 'failed' | 'retried' | 'deferred';

export interface QueueWorkerOptions {
  jobTimeoutMs?: number;
  terminate?: () => void;
  /** The maintenance pause: while it returns true no job is claimed (default: never paused). */
  isPaused?: () => boolean;
}

export class QueueWorker {
  private db: AppDatabase;
  private syncEngine: SyncEngine;
  private alertService: AlertService;
  private isRunning: boolean = false;
  private timer: NodeJS.Timeout | null = null;
  private pollIntervalMs: number;
  private activeJob: Promise<boolean> | null = null;
  private readonly rateLimitPause: RateLimitPause;
  private unhealthy = false;
  private readonly jobTimeoutMs: number;
  private readonly terminate: () => void;
  private readonly isPaused: () => boolean;
  private readonly outcomes = new Map<string, number>();
  private watchdogStopped: Promise<void>;
  private signalWatchdogStopped!: () => void;

  constructor(
    db: AppDatabase,
    syncEngine: SyncEngine,
    alertService: AlertService,
    pollIntervalMs: number = 2000,
    options: QueueWorkerOptions = {},
    rateLimitPause: RateLimitPause = new RateLimitPause()
  ) {
    this.rateLimitPause = rateLimitPause;
    this.db = db;
    this.syncEngine = syncEngine;
    this.alertService = alertService;
    this.pollIntervalMs = pollIntervalMs;
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    if (!Number.isFinite(this.jobTimeoutMs) || this.jobTimeoutMs <= 0) throw new RangeError('jobTimeoutMs must be positive and finite');
    this.terminate = options.terminate ?? (() => process.exit(1));
    this.isPaused = options.isPaused ?? (() => false);
    this.watchdogStopped = new Promise(resolve => { this.signalWatchdogStopped = resolve; });
  }

  /**
   * Job outcomes since the process started: `failed` moved a job to FAILED, `retried` rescheduled it
   * and consumed an attempt, `deferred` postponed it without consuming one.
   */
  getOutcomeCounts(): Array<{ type: string; outcome: JobOutcome; count: number }> {
    return [...this.outcomes].map(([key, count]) => {
      const [type, outcome] = key.split('|');
      return { type: type!, outcome: outcome as JobOutcome, count };
    });
  }

  private countOutcome(type: string, outcome: JobOutcome): void {
    const key = `${type}|${outcome}`;
    this.outcomes.set(key, (this.outcomes.get(key) ?? 0) + 1);
  }

  start(): void {
    if (this.isRunning || this.unhealthy) return;
    this.isRunning = true;
    this.scheduleNextTick();
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeJob) await Promise.race([this.activeJob, this.watchdogStopped]);
  }

  private scheduleNextTick(delayMs = this.pollIntervalMs): void {
    if (!this.isRunning) return;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- timer callback; the tick handles its own errors
    this.timer = setTimeout(async () => {
      this.timer = null;
      this.activeJob = this.processNext();
      let processed = false;
      try {
        processed = await this.activeJob;
      } catch (err) {
        // Database/notification failures must not terminate the polling loop.
        console.error('Queue worker processing failed', serializeErrorSafely(err));
      } finally {
        this.activeJob = null;
        this.scheduleNextTick(processed ? 0 : this.pollIntervalMs);
      }
    }, delayMs);
  }

  /** The link a job's record belongs to, if it is linked. */
  private linkOf(payload: { integrationId?: string; jiraKey?: string; freshTicketId?: number } | undefined): SyncLink | null {
    const rule = payload?.integrationId ? this.db.getIntegration(payload.integrationId) : null;
    if (payload?.jiraKey && rule?.jiraConnectionId) return this.db.getSyncLinkByJiraKey(rule.jiraConnectionId, payload.jiraKey);
    if (payload?.freshTicketId && rule?.freshConnectionId) return this.db.getSyncLinkByFreshId(rule.freshConnectionId, payload.freshTicketId);
    return null;
  }

  private static isSyncJob(job: { type: string }): boolean {
    return job.type === 'POLL_SYNC' || job.type === 'MANUAL_SYNC' || job.type === 'RESYNC_LINK';
  }

  /** The Jira and Freshworks connections of the job's integration, [] when it has none. */
  private static connectionIdsOf(rule: IntegrationRule | null): string[] {
    return rule ? [rule.jiraConnectionId, rule.freshConnectionId].filter((id): id is string => Boolean(id)) : [];
  }

  /**
   * Why a sync job cannot run yet: its existing integration has no usable (or no readable) Jira/Freshworks connections.
   * Null for other jobs, for integrations that do not exist (those fail as before) and when clients resolve.
   */
  private missingConnectionReason(job: { type: string }, rule: IntegrationRule | null): string | null {
    if (!QueueWorker.isSyncJob(job) || !rule) return null;
    try {
      if (this.syncEngine.getClients(rule.id)) return null;
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return error.message;
      throw error;
    }
    return rule.jiraConnectionId && rule.freshConnectionId
      ? 'Jira or Freshworks connection is unavailable' : 'No Jira/Freshworks connection assigned';
  }

  private async processNext(): Promise<boolean> {
    // The maintenance pause holds jobs before the claim: no attempt is used and no outcome counted; a running job finishes.
    if (this.isPaused()) return false;
    const job = this.db.claimNextJob();
    if (!job) return false;

    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      this.unhealthy = true;
      this.isRunning = false;
      console.error(`Queue job ${job.id} exceeded its watchdog timeout; terminating worker`);
      this.signalWatchdogStopped();
      try {
        this.terminate();
      } catch (err) {
        console.error('Queue worker termination callback failed', serializeErrorSafely(err));
      }
    }, this.jobTimeoutMs);

    let rule: IntegrationRule | null = null;
    try {
      rule = job.payload?.integrationId ? this.db.getIntegration(job.payload.integrationId) : null;
      // Fixed by the operator, not by retrying: wait without consuming an attempt, like a schedule deferral, and go
      // straight on to other jobs (this one is not due again for 60 s), so a broken rule's backlog cannot idle the worker.
      const missingConnection = this.missingConnectionReason(job, rule);
      if (missingConnection) {
        clearTimeout(watchdog);
        this.db.postponeJob(job.id, new Date(Date.now() + MISSING_CONNECTION_DELAY_MS), missingConnection);
        this.countOutcome(job.type, 'deferred');
        return true;
      }

      // A site under a provider rate limit: wait without consuming an attempt and go straight on to other jobs.
      // Parking again also moves jobs queued for that site since the pause began.
      const held = QueueWorker.isSyncJob(job) ? QueueWorker.connectionIdsOf(rule).filter(id => this.rateLimitPause.remainingMs(id) > 0) : [];
      if (held.length) {
        clearTimeout(watchdog);
        this.db.postponeJob(job.id, new Date(Math.max(...held.map(id => this.rateLimitPause.until(id)))), 'Waiting for the provider rate limit of its connection');
        parkPausedJobs(this.rateLimitPause, this.db, held);
        this.countOutcome(job.type, 'deferred');
        return true;
      }

      if (job.type === 'POLL_SYNC') {
        if (job.payload.direction === 'JIRA_TO_FRESH' && job.payload.jiraKey) {
          await this.syncEngine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: job.payload.integrationId, runId: job.id, issue: { key: job.payload.jiraKey } });
        } else if (job.payload.direction === 'FRESH_TO_JIRA' && job.payload.freshTicketId) {
          await this.syncEngine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: job.payload.integrationId, runId: job.id, ticket: { id: job.payload.freshTicketId } });
        } else {
          throw { status: 400, message: 'Invalid polling job' };
        }
      } else if (job.type === 'MANUAL_SYNC') {
        const recovery = job.payload.resumeCreationRecovery === true
          ? { resumeCreationRecovery: true as const, resumeCreationRecoveryLinkId: job.payload.linkId }
          : {};
        if (recovery.resumeCreationRecovery && !recovery.resumeCreationRecoveryLinkId) {
          throw { status: 400, message: 'Manual creation recovery requires a link ID' };
        }
        if (job.payload.jiraKey) {
          await this.syncEngine.handleJiraEvent({ triggerSource: 'MANUAL', integrationId: job.payload.integrationId, runId: job.id, issue: { key: job.payload.jiraKey }, ...recovery });
        } else if (job.payload.freshTicketId) {
          await this.syncEngine.handleFreshEvent({ triggerSource: 'MANUAL', integrationId: job.payload.integrationId, runId: job.id, ticket: { id: job.payload.freshTicketId }, ...recovery });
        } else {
          throw { status: 400, message: 'Invalid manual sync job' };
        }
      } else if (job.type === 'RESYNC_LINK') {
        const direction = job.payload.direction;
        if (!job.payload.linkId || (direction !== undefined && direction !== 'JIRA_TO_FRESH' && direction !== 'FRESH_TO_JIRA')) {
          throw { status: 400, message: 'Invalid resync job' };
        }
        if (direction) await this.syncEngine.resyncLink(job.payload.integrationId, job.payload.linkId, job.id, direction);
        else await this.syncEngine.resyncLink(job.payload.integrationId, job.payload.linkId, job.id);
      } else {
        throw { status: 400, message: `Unsupported job type: ${job.type}` };
      }

      if (timedOut) return false;
      // A job can complete without reaching the other record, so the mark is cleared only after both were read.
      const synced = this.linkOf(job.payload);
      if (synced?.metadata?.missingRemote) {
        let readable = false;
        try {
          readable = await this.syncEngine.linkRecordsReadable(synced);
        } catch (err) {
          console.warn(`Could not verify the records of link ${synced.id}; it stays marked as missing`, serializeErrorSafely(err));
        }
        if (timedOut) return false;
        if (readable) this.db.setSyncLinkMissingRemote(synced.id, null);
      }
      clearTimeout(watchdog);
      this.db.completeJob(job.id);
      this.countOutcome(job.type, 'completed');
    } catch (err: any) {
      if (timedOut) return false;
      clearTimeout(watchdog);
      if (err instanceof ScheduleDeferredError) {
        this.db.postponeJob(job.id, err.nextAvailable, err.message);
        this.countOutcome(job.type, 'deferred');
        return false;
      }

      const classification = classifySyncError(err);
      const errorMsg = classification.sanitizedMessage;

      if (classification.category === 'RATE_LIMIT') {
        // Pause the site the limit came from (both connections of the integration when the error is untagged) and
        // park its jobs instead of burning their attempts; jobs of other connections keep running. Not an attempt.
        const pauseSec = Math.min(MAX_RATE_LIMIT_PAUSE_SEC, classification.retryDelaySec ?? 60);
        const connectionIds = rateLimitedConnections(err, QueueWorker.connectionIdsOf(rule));
        const until = applyRateLimit(this.rateLimitPause, this.db, connectionIds, pauseSec);
        this.db.postponeJob(job.id, new Date(until), errorMsg);
        this.countOutcome(job.type, 'deferred');
        console.warn(`Queue job ${job.id} postponed ${pauseSec}s after a provider rate limit${connectionIds.length ? ` on connection ${connectionIds.join(', ')}` : ''}`);
        return true;
      }
      const maxAttempts = OUTAGE_CATEGORIES.has(classification.category)
        ? Math.max(job.maxAttempts, OUTAGE_MAX_ATTEMPTS)
        : job.maxAttempts;

      const entityKey = job.payload?.jiraKey || job.payload?.issue?.key || (job.payload?.freshTicketId || job.payload?.ticket?.id ? `#${job.payload.freshTicketId || job.payload.ticket.id}` : undefined);

      if (classification.isFatal && classification.category !== 'AUTH') {
        // Fatal errors (e.g. 400 Bad Request, 404 Not Found) will never succeed on retry.
        // Fail immediately without wasting attempts or clogging the queue.
        this.db.failJob(job.id, errorMsg);
        this.countOutcome(job.type, 'failed');

        // A deleted record keeps failing on every sweep: mark the pair once, then stay quiet.
        if (classification.category === 'NOT_FOUND') {
          const link = this.linkOf(job.payload);
          if (link?.metadata?.missingRemote) return true;
          if (link) {
            this.db.setSyncLinkMissingRemote(link.id, { since: new Date().toISOString(), error: errorMsg });
            this.db.addLog({
              id: crypto.randomUUID(),
              integrationId: link.integrationId,
              jiraKey: link.jiraIssueKey,
              freshId: link.freshTicketId,
              triggerSource: job.type === 'MANUAL_SYNC' || job.type === 'RESYNC_LINK' ? 'MANUAL' : 'POLLING',
              action: 'RECONCILE',
              status: 'SKIPPED',
              message: `Jira ${link.jiraIssueKey} <-> Freshworks #${link.freshTicketId}: a record was not found; periodic sweeps skip this pair until both records can be read again`
            });
          }
        }

        await this.alertService.sendFailureAlert({
          title: `Fatal Sync Job Error #${job.id} [${classification.category}]`,
          permanent: true,
          message: `Job type ${job.type} encountered a non-retryable error and was stopped.`,
          entityKey,
          triggerSource: job.type,
          error: errorMsg
        });
      } else if (job.attempts < maxAttempts) {
        // Transient error: exponential backoff with jitter; the classifier's delay is only a floor
        const jitter = Math.floor(Math.random() * 5);
        const backoffSec = Math.min(300, Math.floor(Math.pow(2.5, job.attempts) * 8) + jitter);
        const delaySec = Math.max(classification.retryDelaySec ?? 0, backoffSec);
        this.db.failJob(job.id, errorMsg, delaySec, maxAttempts);
        this.countOutcome(job.type, 'retried');

        // Credentials need operator action, so report the first auth rejection instead of waiting for exhaustion.
        if (classification.category === 'AUTH' && !isAuthErrorMessage(job.lastError)) {
          await this.alertService.sendFailureAlert({
            title: `Sync Job Authentication Error #${job.id}`,
            permanent: true,
            message: `Job type ${job.type} was rejected by the provider and will be retried up to ${maxAttempts} times.`,
            entityKey,
            triggerSource: job.type,
            error: errorMsg
          });
        }
      } else {
        // Exhausted attempts
        this.db.failJob(job.id, errorMsg);
        this.countOutcome(job.type, 'failed');

        // Alert on permanent failure
        await this.alertService.sendFailureAlert({
          title: `Critical Sync Job Failure #${job.id} [${classification.category}]`,
          permanent: true,
          message: `Job type ${job.type} has exhausted all ${maxAttempts} retry attempts.`,
          entityKey,
          triggerSource: job.type,
          error: errorMsg
        });
      }
    }
    return true;
  }
}
