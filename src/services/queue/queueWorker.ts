import crypto from 'node:crypto';
import { AppDatabase, QUEUE_PRIORITY, QUEUE_TIERS, RATE_LIMIT_DEFERRAL_REASON, type ClaimFairness, type RunningJob } from '../../db/database.js';
import type { IntegrationRule, QueueJob, SyncLink } from '../../types/index.js';
import { SyncEngine } from '../sync/syncEngine.js';
import { AlertService } from '../notifications/alertService.js';
import { classifySyncError, isAuthErrorMessage } from './errorClassifier.js';
import { ScheduleDeferredError } from '../sync/scheduleHelper.js';
import { RecordBusyError } from '../sync/handlerSteps.js';
import { hasDeletionPolicy, REMOTE_DELETION_DELAY_MS } from '../sync/remoteDeletion.js';
import { serializeErrorSafely } from '../http/logSafety.js';
import { MAX_RATE_LIMIT_PAUSE_SEC, RateLimitPause, applyRateLimit, parkPausedJobs, rateLimitedConnections } from './rateLimitPause.js';
import { connectionIdsOf, isSyncJob, rateLimitedConnectionIds, ruleConnectionProblem } from './queueGates.js';
import { runTraced, type TraceMeta, type TraceSession, type TraceSink } from '../trace/traceContext.js';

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
  /** Maintenance of every rule: while it returns true no job is claimed (default: never paused). */
  isPaused?: () => boolean;
  /** The rules a maintenance window holds: their jobs are not claimed, the others' are (default: none). */
  heldRules?: () => string[];
  /** Jobs run at once, each in its own slot (1–10; default 1, the server passes `QUEUE_CONCURRENCY`). */
  concurrency?: number;
  /** Where the debug trace of each job execution goes (Project Pitfalls §48); none: nothing is traced. */
  traceSink?: TraceSink;
}

const TRACE_TRIGGER: Record<QueueJob['type'], string> = { POLL_SYNC: 'POLLING', MANUAL_SYNC: 'MANUAL', RESYNC_LINK: 'RESYNC', REMOTE_DELETION: 'DELETION' };

/** The trace identity of one job execution, read from its payload (never throws on a malformed one). */
function jobTraceMeta(job: QueueJob): TraceMeta {
  const payload = job.payload && typeof job.payload === 'object' ? job.payload as Record<string, unknown> : {};
  const direction = payload.direction === 'JIRA_TO_FRESH' || payload.direction === 'FRESH_TO_JIRA' ? payload.direction : undefined;
  const freshId = Number(payload.freshTicketId);
  return {
    kind: 'RUN',
    runId: job.id,
    jobAttempt: job.attempts,
    integrationId: typeof payload.integrationId === 'string' ? payload.integrationId : undefined,
    direction,
    triggerSource: TRACE_TRIGGER[job.type] ?? job.type,
    jiraKey: typeof payload.jiraKey === 'string' && payload.jiraKey ? payload.jiraKey : undefined,
    freshId: Number.isSafeInteger(freshId) && freshId > 0 ? freshId : undefined
  };
}

/** The tier name of a claimed job's priority (`QUEUE_PRIORITY`). */
function tierName(priority: number | undefined): string {
  return QUEUE_TIERS.find(tier => QUEUE_PRIORITY[tier] === priority) ?? String(priority ?? 'unknown');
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
  private readonly heldRules: () => string[];
  private readonly outcomes = new Map<string, number>();
  private readonly traceSink: TraceSink | undefined;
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
    this.heldRules = options.heldRules ?? (() => []);
    this.traceSink = options.traceSink;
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
   * The worker's side of a fair claim: its running jobs, its round-robin history, the rules held for maintenance, and at
   * most N - 1 background jobs at once, so with two or more slots a manual or discovery job always finds a slot free of
   * sweeps and bulk resyncs.
   */
  private claimFairness(): ClaimFairness {
    return {
      running: [...this.running.values()],
      lastClaimed: this.lastClaimed,
      maxBackground: this.concurrency > 1 ? this.concurrency - 1 : undefined,
      held: this.heldRules()
    };
  }

  /** The link a job's record belongs to, if it is linked. */
  private linkOf(payload: { integrationId?: string; jiraKey?: string; freshTicketId?: number } | undefined): SyncLink | null {
    const rule = payload?.integrationId ? this.db.getIntegration(payload.integrationId) : null;
    if (payload?.jiraKey && rule?.jiraConnectionId) return this.db.getSyncLinkByJiraKey(rule.jiraConnectionId, payload.jiraKey);
    if (payload?.freshTicketId && rule?.freshConnectionId) return this.db.getSyncLinkByFreshId(rule.freshConnectionId, payload.freshTicketId);
    return null;
  }

  /** Whether the link's own rule acts on a deleted record; false for a rule that cannot be read. */
  private hasDeletionPolicy(link: SyncLink): boolean {
    try { return hasDeletionPolicy(this.db.getIntegration(link.integrationId)); } catch { return false; }
  }

  /** Dedup keys of the jobs running now: a waiting job with one of them is not claimed until that run ends (read-only). */
  runningDedupKeys(): string[] {
    return [...this.running.values()].map(job => job.dedupKey).filter((key): key is string => Boolean(key));
  }

  /**
   * Why a sync job cannot run yet: its existing integration has no usable (or no readable) Jira/Freshworks connections.
   * Null for other jobs, for integrations that do not exist (those fail as before) and when clients resolve.
   */
  private missingConnectionReason(job: { type: string }, rule: IntegrationRule | null): string | null {
    if (!isSyncJob(job) || !rule) return null;
    return ruleConnectionProblem(this.syncEngine, rule);
  }

  /** Claims one job and runs it; false when nothing was claimed (or the job was abandoned to the watchdog). */
  private async processNext(): Promise<boolean> {
    // Maintenance holds jobs before the claim (of some rules only: claimFairness): no attempt is used and no outcome counted; a running job finishes.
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

  /**
   * Runs a claimed job in its own debug trace (a root: never the session of the slot's async context). Entered here, so
   * the slot's timers (arm, runSlot) stay outside every session.
   */
  private runJob(job: QueueJob): Promise<boolean> {
    return runTraced(this.traceSink, jobTraceMeta(job), trace => this.executeJob(job, trace),
      error => ({ outcome: 'FAILED', reason: classifySyncError(error).sanitizedMessage }));
  }

  private async executeJob(job: QueueJob, trace: TraceSession | undefined): Promise<boolean> {
    if (trace) {
      trace.info(`Job ${job.id} claimed: ${job.type}, tier ${tierName(job.priority)}, attempt ${job.attempts} of ${job.maxAttempts}${job.scheduledBy ? `; scheduled by ${job.scheduledBy}${job.deferralReason ? `: ${job.deferralReason}` : ''}` : ''}`, {
        jobId: job.id, type: job.type, tier: tierName(job.priority), attempt: job.attempts, maxAttempts: job.maxAttempts,
        dedupKey: job.dedupKey ?? null, scheduledAt: job.scheduledAt ?? null, previousError: job.lastError ?? null,
        ...(job.scheduledBy ? { scheduledBy: job.scheduledBy, deferralReason: job.deferralReason ?? null } : {}), payload: job.payload
      });
    }
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      // Recorded before terminate(), which ends the process (its exit flush would call the job INTERRUPTED).
      if (trace) {
        trace.error(`Job watchdog timeout: the job ran longer than ${Math.round(this.jobTimeoutMs / 1000)} s; the worker is terminated`);
        trace.flush('TIMEOUT', 'Job watchdog timeout');
      }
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
      if (trace) {
        if (rule) trace.info(`Rule "${rule.name ?? rule.id}" (${rule.enabled ? 'enabled' : 'disabled'}, ${rule.direction})`);
        else trace.info('Rule not found');
      }
      // Fixed by the operator, not by retrying: wait without consuming an attempt, like a schedule deferral, and go
      // straight on to other jobs (this one is not due again for 60 s), so a broken rule's backlog cannot idle the worker.
      const missingConnection = this.missingConnectionReason(job, rule);
      if (missingConnection) {
        clearTimeout(watchdog);
        this.db.postponeJob(job.id, new Date(Date.now() + MISSING_CONNECTION_DELAY_MS), missingConnection, 'CONNECTION');
        this.countOutcome(job.type, 'deferred');
        if (trace) {
          trace.info(`Deferred without using an attempt: ${missingConnection}; the job waits ${MISSING_CONNECTION_DELAY_MS / 1000} s`);
          trace.end('DEFERRED', missingConnection);
        }
        return true;
      }

      // A site under a provider rate limit: wait without consuming an attempt and go straight on to other jobs.
      // Parking again also moves jobs queued for that site since the pause began.
      const held = isSyncJob(job) ? rateLimitedConnectionIds(this.rateLimitPause, rule) : [];
      if (held.length) {
        clearTimeout(watchdog);
        const until = new Date(Math.max(...held.map(id => this.rateLimitPause.until(id))));
        this.db.postponeJob(job.id, until, RATE_LIMIT_DEFERRAL_REASON, 'RATE_LIMIT');
        // Counted through the same database call, only when tracing.
        let parked = 0;
        parkPausedJobs(this.rateLimitPause, trace ? {
          parkQueueJobsForConnections: (ids: string[], runAt: Date) => {
            const count = this.db.parkQueueJobsForConnections(ids, runAt);
            parked += count;
            return count;
          }
        } : this.db, held);
        this.countOutcome(job.type, 'deferred');
        if (trace) {
          trace.info(`Deferred without using an attempt: the site is paused after a provider rate limit until ${until.toISOString()}`,
            { connectionIds: held, until: until.toISOString(), parkedJobs: parked });
          trace.end('DEFERRED', RATE_LIMIT_DEFERRAL_REASON);
        }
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
      } else if (job.type === 'REMOTE_DELETION') {
        if (!job.payload.linkId) throw { status: 400, message: 'Invalid remote deletion job' };
        await this.syncEngine.applyDeletionPolicy(job.payload.integrationId, job.payload.linkId, job.id);
      } else {
        throw { status: 400, message: `Unsupported job type: ${job.type}` };
      }

      if (timedOut) return false;
      // A job can complete without reaching the other record, so the mark is cleared only after both were read.
      // Not by a deletion policy job: it needs no record to change, so a lasting 404 of a file would be met, reported and
      // cleared again by every sweep.
      const synced = job.type === 'REMOTE_DELETION' ? null : this.linkOf(job.payload);
      if (synced?.metadata?.missingRemote) {
        let readable = false;
        const notFoundBefore = this.lastNotFound.get(synced.id);
        try {
          readable = await this.syncEngine.linkRecordsReadable(synced);
        } catch (err) {
          console.warn(`Could not verify the records of link ${synced.id}; it stays marked as missing`, serializeErrorSafely(err));
        }
        if (timedOut) return false;
        trace?.info(`Link ${synced.id} is marked as missing a record: ${readable ? 'both records are readable' : 'its records are not both readable'}`
          + (readable && this.lastNotFound.get(synced.id) !== notFoundBefore ? '; a newer not-found error keeps the mark' : ''));
        if (readable && this.lastNotFound.get(synced.id) === notFoundBefore) {
          this.db.setSyncLinkMissingRemote(synced.id, null);
          this.lastNotFound.delete(synced.id);
        }
      }
      clearTimeout(watchdog);
      this.db.completeJob(job.id);
      this.countOutcome(job.type, 'completed');
      // No end(): the handler's own view (no change, skipped) stands, else the trace ends SUCCESS.
      trace?.info('Job completed');
    } catch (err: any) {
      if (timedOut) return false;
      clearTimeout(watchdog);
      if (err instanceof ScheduleDeferredError) {
        this.db.postponeJob(job.id, err.nextAvailable, err.message, 'SCHEDULE');
        this.countOutcome(job.type, 'deferred');
        if (trace) {
          trace.info(`Deferred without using an attempt: ${err.message}; next available ${err.nextAvailable.toISOString()}`);
          trace.end('DEFERRED', err.message);
        }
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
          this.db.postponeJob(job.id, new Date(now + delayMs), 'Waiting for another sync of the same record', 'RECORD_BUSY');
          this.countOutcome(job.type, 'deferred');
          if (trace) {
            const holder = err.describeHolder();
            trace.info(`Deferred without using an attempt: ${err.message}${holder ? `; ${holder}` : ''}; consecutive wait ${wait.count}, waiting ${Math.round(delayMs / 1000)} s`,
              { lockKey: err.lockKey, busy: err.reason ?? null, holderRunId: err.holderRunId ?? null, holderTraceId: err.holderTraceId ?? null, consecutiveWaits: wait.count, delayMs, totalWaitMs: wait.waitedMs, nextRun: new Date(now + delayMs).toISOString() });
            trace.end('DEFERRED', 'Waiting for another sync of the same record');
          }
          return true;
        }
        trace?.warn(`The record stayed busy for ${Math.round(wait.waitedMs / 1000)} s in ${wait.count} waits, longer than any run lasts: the job takes the retry path`);
      }

      const classification = classifySyncError(err);
      const errorMsg = classification.sanitizedMessage;

      if (classification.category === 'RATE_LIMIT') {
        // Pause the site the limit came from (both connections of the integration when the error is untagged) and
        // park its jobs instead of burning their attempts; jobs of other connections keep running. Not an attempt.
        const pauseSec = Math.min(MAX_RATE_LIMIT_PAUSE_SEC, classification.retryDelaySec ?? 60);
        const connectionIds = rateLimitedConnections(err, connectionIdsOf(rule));
        const until = applyRateLimit(this.rateLimitPause, this.db, connectionIds, pauseSec);
        this.db.postponeJob(job.id, new Date(until), errorMsg, 'RATE_LIMIT');
        this.countOutcome(job.type, 'deferred');
        console.warn(`Queue job ${job.id} postponed ${pauseSec}s after a provider rate limit${connectionIds.length ? ` on connection ${connectionIds.join(', ')}` : ''}`);
        if (trace) {
          trace.info(`Deferred without using an attempt: provider rate limit, paused ${pauseSec} s${classification.retryDelaySource === 'default' ? ' (no usable retry header, default delay)' : classification.retryDelaySource ? ` (delay from the ${classification.retryDelaySource} header)` : ''}`,
            { connectionIds, pauseSec, classifierDelaySec: classification.retryDelaySec ?? null, delaySource: classification.retryDelaySource ?? null, until: new Date(until).toISOString(), error: errorMsg });
          trace.end('DEFERRED', 'Provider rate limit');
        }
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
        if (trace) {
          trace.error(`Job failed: ${classification.category}, no retry (fatal)`, { category: classification.category, error: errorMsg, attempt: job.attempts });
          trace.end('FAILED', errorMsg);
        }

        // A deleted record keeps failing on every sweep: mark the pair once, then stay quiet.
        if (classification.category === 'NOT_FOUND') {
          const link = this.linkOf(job.payload);
          if (link) this.lastNotFound.set(link.id, ++this.notFoundSeq);
          const marked = link?.metadata?.missingRemote;
          // Once per mark, after a second look (applyDeletionPolicy). Not for that job's own 404, which the next sweep repeats.
          const policyDue = Boolean(link) && marked?.policy !== 'DONE' && job.type !== 'REMOTE_DELETION' && this.hasDeletionPolicy(link!);
          if (link && !marked) this.db.setSyncLinkMissingRemote(link.id, { since: new Date().toISOString(), error: errorMsg });
          if (link && policyDue) this.db.startDeletionPolicy(link, new Date(Date.now() + REMOTE_DELETION_DELAY_MS));
          if (marked) return true;
          if (link) {
            this.db.addLog({
              id: crypto.randomUUID(),
              integrationId: link.integrationId,
              jiraKey: link.jiraIssueKey,
              freshId: link.freshTicketId,
              triggerSource: job.type === 'MANUAL_SYNC' || job.type === 'RESYNC_LINK' ? 'MANUAL' : 'POLLING',
              action: 'RECONCILE',
              status: 'SKIPPED',
              message: `Jira ${link.jiraIssueKey} <-> Freshworks #${link.freshTicketId}: a record was not found; periodic sweeps skip this pair until both records can be read again`
                + (policyDue ? `. The rule's deletion policy runs in ${REMOTE_DELETION_DELAY_MS / 60_000} minutes if the record is still missing then` : '')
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
        if (trace) {
          trace.warn(`Attempt ${job.attempts} of ${maxAttempts} failed (${classification.category}); retry in ${delaySec} s`, {
            category: classification.category, error: errorMsg, attempt: job.attempts, maxAttempts, jobMaxAttempts: job.maxAttempts,
            classifierDelaySec: classification.retryDelaySec ?? null, backoffSec, delaySec, nextRun: new Date(Date.now() + delaySec * 1000).toISOString()
          });
          trace.end('RETRY', errorMsg);
        }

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
        if (trace) {
          trace.error(`Job failed: ${classification.category}, all ${maxAttempts} attempts used`,
            { category: classification.category, error: errorMsg, attempt: job.attempts, maxAttempts, jobMaxAttempts: job.maxAttempts });
          trace.end('FAILED', errorMsg);
        }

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
