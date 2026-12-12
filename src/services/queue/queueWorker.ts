import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY, type ClaimFairness, type RunningJob } from '../../db/database.js';
import type { IntegrationRule, QueueJob, SyncLink } from '../../types/index.js';
import { SyncEngine } from '../sync/syncEngine.js';
import { AlertService } from '../notifications/alertService.js';
import { classifySyncError, isAuthErrorMessage } from './errorClassifier.js';
import { ScheduleDeferredError } from '../sync/scheduleHelper.js';
import { RecordBusyError } from '../sync/handlerSteps.js';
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
/** A job whose record another run holds waits 5 s, doubling per consecutive wait up to a minute (plus up to 1 s jitter). */
const BUSY_BASE_DELAY_MS = 5_000;
const BUSY_MAX_DELAY_MS = 60_000;

export const DEFAULT_QUEUE_CONCURRENCY = 3;
export const MIN_QUEUE_CONCURRENCY = 1;
export const MAX_QUEUE_CONCURRENCY = 10;

/** Parses `QUEUE_CONCURRENCY` (jobs run at once, 1–10, default 3); a value that is not a positive number gives the default. */
export function queueConcurrency(rawValue: string | undefined = process.env.QUEUE_CONCURRENCY): number {
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_QUEUE_CONCURRENCY;
  return Math.min(MAX_QUEUE_CONCURRENCY, Math.max(MIN_QUEUE_CONCURRENCY, Math.floor(value)));
}

export type JobOutcome = 'completed' | 'failed' | 'retried' | 'deferred';

export interface QueueWorkerOptions {
  jobTimeoutMs?: number;
  terminate?: () => void;
  /** The maintenance pause: while it returns true no job is claimed (default: never paused). */
  isPaused?: () => boolean;
  /** Jobs run at once, each in its own slot (1–10; default 1, the server passes `QUEUE_CONCURRENCY`). */
  concurrency?: number;
}

/** One job at a time: the timer of its next claim, or the run in progress. */
interface Slot {
  timer: NodeJS.Timeout | null;
  running: Promise<void> | null;
}

export class QueueWorker {
  private db: AppDatabase;
  private syncEngine: SyncEngine;
  private alertService: AlertService;
  private isRunning: boolean = false;
  private pollIntervalMs: number;
  private readonly concurrency: number;
  private readonly slots: Slot[];
  /** Jobs in progress, by id, as the fair claim weighs them. */
  private readonly running = new Map<string, RunningJob>();
  /** Claim sequence number of the last job claimed per integration (`''`: none), for round-robin claiming. */
  private readonly lastClaimed = new Map<string, number>();
  private claimSequence = 0;
  /**
   * Jobs postponed because another run held their record: consecutive waits, the time they were told to wait in total
   * (time spent unclaimable for other reasons, such as a pause or a backlog, does not count), and the last update.
   */
  private readonly busyWaits = new Map<string, { count: number; waitedMs: number; touched: number }>();
  /** Jobs whose run in progress ended in a busy wait (deferred or expired), so their wait record stays. */
  private readonly busyRuns = new Set<string>();
  /**
   * Per link, the sequence number of the latest 404 of its jobs (`notFoundSeq` only grows). A readability probe clears the
   * "record missing" mark only when no 404 came in while it read, so its older 200s cannot undo a newer 404 of another slot.
   */
  private readonly lastNotFound = new Map<string, number>();
  private notFoundSeq = 0;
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
    this.concurrency = options.concurrency ?? 1;
    if (!Number.isInteger(this.concurrency) || this.concurrency < MIN_QUEUE_CONCURRENCY || this.concurrency > MAX_QUEUE_CONCURRENCY) {
      throw new RangeError(`concurrency must be an integer from ${MIN_QUEUE_CONCURRENCY} to ${MAX_QUEUE_CONCURRENCY}`);
    }
    this.slots = Array.from({ length: this.concurrency }, () => ({ timer: null, running: null }));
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

  /** Starts every slot that is idle; a slot still finishing a job from before a stop() goes on by itself. */
  start(): void {
    if (this.isRunning || this.unhealthy) return;
    this.isRunning = true;
    for (const slot of this.slots) if (!slot.timer && !slot.running) this.arm(slot, this.pollIntervalMs);
  }

  /** Stops claiming in every slot at once, then waits for the running jobs (or a watchdog trip). */
  async stop(): Promise<void> {
    this.isRunning = false;
    for (const slot of this.slots) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
    }
    const running = this.slots.map(slot => slot.running).filter((run): run is Promise<void> => run !== null);
    if (running.length) await Promise.race([Promise.all(running), this.watchdogStopped]);
  }

  /**
   * Arms a slot's next claim. Called only from start() and from the slot's own continuation, never from code that runs
   * inside a job: a timer carries the async context it was created in, and withLogRun joins an active run, so every later
   * job of the slot would log under that job's run.
   */
  private arm(slot: Slot, delayMs: number): void {
    if (!this.isRunning) return;
    slot.timer = setTimeout(() => {
      slot.timer = null;
      if (this.isRunning) slot.running = this.runSlot(slot);
    }, delayMs);
  }

  /** One claim and its job; never rejects. Goes straight on after a job, or waits the poll interval when idle. */
  private async runSlot(slot: Slot): Promise<void> {
    let processed = false;
    try {
      processed = await this.processNext();
    } catch (err) {
      // Database/notification failures must not terminate the polling loop.
      console.error('Queue worker processing failed', serializeErrorSafely(err));
    } finally {
      slot.running = null;
      this.arm(slot, processed ? 0 : this.pollIntervalMs);
    }
  }

  /**
   * The worker's side of a fair claim: its running jobs, its round-robin history, and at most N - 1 background jobs at
   * once, so with two or more slots a manual or discovery job always finds a slot free of sweeps and bulk resyncs.
   */
  private claimFairness(): ClaimFairness {
    return {
      running: [...this.running.values()],
      lastClaimed: this.lastClaimed,
      maxBackground: this.concurrency > 1 ? this.concurrency - 1 : undefined
    };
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

  /** Claims one job and runs it; false when nothing was claimed (or the job was abandoned to the watchdog). */
  private async processNext(): Promise<boolean> {
    // The maintenance pause holds jobs before the claim: no attempt is used and no outcome counted; a running job finishes.
    if (this.isPaused()) return false;
    const job = this.db.claimNextJob(this.claimFairness());
    if (!job) return false;
    this.lastClaimed.set(job.integrationId ?? '', ++this.claimSequence);
    this.running.set(job.id, { integrationId: job.integrationId ?? null, dedupKey: job.dedupKey ?? null, priority: job.priority ?? QUEUE_PRIORITY.DISCOVERY });
    try {
      return await this.runJob(job);
    } finally {
      this.running.delete(job.id);
      // Any outcome other than another busy wait ends the job's wait.
      if (!this.busyRuns.delete(job.id)) this.busyWaits.delete(job.id);
    }
  }

  private async runJob(job: QueueJob): Promise<boolean> {
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      // Each slot has its own watchdog; the first trip stops the worker and the process.
      if (this.unhealthy) return;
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
        const notFoundBefore = this.lastNotFound.get(synced.id);
        try {
          readable = await this.syncEngine.linkRecordsReadable(synced);
        } catch (err) {
          console.warn(`Could not verify the records of link ${synced.id}; it stays marked as missing`, serializeErrorSafely(err));
        }
        if (timedOut) return false;
        if (readable && this.lastNotFound.get(synced.id) === notFoundBefore) {
          this.db.setSyncLinkMissingRemote(synced.id, null);
          this.lastNotFound.delete(synced.id);
        }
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
      // Another run holds the record, or wrote it while this run read it: wait for it without consuming an attempt (only
      // reads happened), longer after each consecutive wait. Once the job was told to wait longer in total than any run
      // lasts (twice the watchdog), a lock nobody releases is the likelier cause, so it takes the normal retry path and ends
      // FAILED with an alert.
      if (err instanceof RecordBusyError) {
        const now = Date.now();
        // Records of jobs deleted while they waited (unlink, rule delete) are dropped once nothing touched them for long.
        for (const [id, old] of this.busyWaits) if (now - old.touched > 6 * this.jobTimeoutMs) this.busyWaits.delete(id);
        const wait = this.busyWaits.get(job.id) ?? { count: 0, waitedMs: 0, touched: now };
        wait.touched = now;
        this.busyWaits.set(job.id, wait);
        this.busyRuns.add(job.id);
        if (wait.waitedMs < 2 * this.jobTimeoutMs) {
          wait.count++;
          const delayMs = Math.min(BUSY_MAX_DELAY_MS, BUSY_BASE_DELAY_MS * 2 ** (wait.count - 1)) + Math.floor(Math.random() * 1000);
          wait.waitedMs += delayMs;
          this.db.postponeJob(job.id, new Date(now + delayMs), 'Waiting for another sync of the same record');
          this.countOutcome(job.type, 'deferred');
          return true;
        }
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

      // The rule the worker ran the job for: its alerts are routed like the handler's own alert for the same failure.
      const integrationId: string | undefined = typeof job.payload?.integrationId === 'string' ? job.payload.integrationId : undefined;
      const entityKey = job.payload?.jiraKey || job.payload?.issue?.key || (job.payload?.freshTicketId || job.payload?.ticket?.id ? `#${job.payload.freshTicketId || job.payload.ticket.id}` : undefined);

      if (classification.isFatal && classification.category !== 'AUTH') {
        // Fatal errors (e.g. 400 Bad Request, 404 Not Found) will never succeed on retry.
        // Fail immediately without wasting attempts or clogging the queue.
        this.db.failJob(job.id, errorMsg);
        this.countOutcome(job.type, 'failed');

        // A deleted record keeps failing on every sweep: mark the pair once, then stay quiet.
        if (classification.category === 'NOT_FOUND') {
          const link = this.linkOf(job.payload);
          if (link) this.lastNotFound.set(link.id, ++this.notFoundSeq);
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
          integrationId,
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
            integrationId,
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
          integrationId,
          triggerSource: job.type,
          error: errorMsg
        });
      }
    }
    return true;
  }
}
