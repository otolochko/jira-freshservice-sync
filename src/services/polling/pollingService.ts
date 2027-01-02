import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY, type EnqueuedPollingEntity } from '../../db/database.js';
import { dueLinkedSweeps } from './sweepSchedule.js';
import { SyncEngine } from '../sync/syncEngine.js';
import type { IntegrationClients } from '../sync/handlerContext.js';
import { isWithinSchedule } from '../sync/scheduleHelper.js';
import { freshRoutingMismatch, matchesFreshNewItem } from '../sync/freshRouting.js';
import { isClosedLink } from '../sync/linkSnapshots.js';
import { hasDeletionPolicy } from '../sync/remoteDeletion.js';
import { classifySyncError, type ErrorClassification } from '../queue/errorClassifier.js';
import { MAX_RATE_LIMIT_PAUSE_SEC, RateLimitPause, applyRateLimit, rateLimitedConnections } from '../queue/rateLimitPause.js';
import type { FreshTicket, IntegrationRule, PollingState } from '../../types/index.js';
import { serializeErrorSafely } from '../http/logSafety.js';
import { runTraced, TraceSession, type TraceSink } from '../trace/traceContext.js';

/** Polling re-reads this much before its checkpoint; link reconcile keeps the same overlap. */
export const OVERLAP_MS = 5 * 60_000;
const PAGE_SIZE = 50;
/** Tickets per Freshworks listing page, the most both products allow: the listing has a per-minute request limit of its own. */
const FRESH_PAGE_SIZE = 100;
const DEFAULT_DIRECTION_BUDGET_MS = 120_000;
/**
 * Recorded when building a rule's clients fails with another error than ConnectionUnreadableError. The error text of a
 * connection read is never recorded: JSON.parse can quote stored credentials.
 */
const CONNECTION_UNREADABLE = 'Jira or Freshworks connection cannot be read';
/** The outcome reason of a cycle that ended without completing or failing (fixed text). */
const CYCLE_ABANDONED = 'Cycle abandoned: paused, stopping, or the rule or its connection changed';

type Direction = PollingState['direction'];
/** The connection a direction discovers records on: Jira for JIRA_TO_FRESH, Freshworks for FRESH_TO_JIRA. */
const sourceConnectionOf = (rule: IntegrationRule, direction: Direction) =>
  (direction === 'JIRA_TO_FRESH' ? rule.jiraConnectionId : rule.freshConnectionId) || null;
export interface PollingServiceOptions {
  directionBudgetMs?: number;
  onRepeatedFailure?: (integrationId: string, direction: Direction, message: string) => void | Promise<void>;
  /**
   * Whether maintenance holds the rule, or without an id every rule: then the rule is not polled (no pass starts), and a
   * running direction stops at its next page (default: never).
   */
  isPaused?: (integrationId?: string) => boolean;
  /** Where the debug trace of each polling cycle goes (Project Pitfalls §48); none: nothing is traced. */
  traceSink?: TraceSink;
}

/** Whether Freshservice refused `order_by`, which its reference does not name for tickets. */
function orderRefused(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { errors?: unknown } } } | null)?.response;
  return response?.status === 400 && Array.isArray(response.data?.errors) && response.data.errors.some(item => item?.field === 'order_by');
}

/** Writes what one enqueue call did to the cycle's trace: counts at INFO, the records at DEBUG. */
function traceEnqueued(trace: TraceSession, results: EnqueuedPollingEntity[]): void {
  if (!results.length) return;
  const counts = { inserted: 0, coalesced: 0, raised: 0 };
  for (const result of results) counts[result.action]++;
  trace.info(`Queued ${results.length}: ${counts.inserted} new, ${counts.coalesced} already waiting, ${counts.raised} raised to this tier`, counts);
  trace.debug('Queue jobs', results);
}

/** Discovers changed records and durably queues IDs before advancing each checkpoint. */
export class PollingService {
  private running = false;
  private stopping = false;
  private timer: NodeJS.Timeout | null = null;
  private activeRun: Promise<void> | null = null;
  /** Poll Now requests (`integrationId:direction`), in memory: each makes its direction due once, whatever its next run time. */
  private readonly requested = new Set<string>();
  /** The direction being polled right now (directions run one at a time). */
  private current: { integrationId: string; direction: Direction } | null = null;

  private readonly directionBudgetMs: number;
  private readonly isPaused: (integrationId?: string) => boolean;
  /** Consecutive failed cycles per `rule:direction`, counted for the connection that failed: a move starts a new streak. */
  private readonly failureStreaks = new Map<string, { connectionId: string; count: number }>();
  private readonly invalidIntegrations = new Set<string>();
  constructor(
    private db: AppDatabase,
    private syncEngine: SyncEngine,
    private options: PollingServiceOptions = {},
    private readonly rateLimitPause?: RateLimitPause
  ) {
    this.directionBudgetMs = options.directionBudgetMs ?? DEFAULT_DIRECTION_BUDGET_MS;
    this.isPaused = options.isPaused ?? (() => false);
    if (!Number.isFinite(this.directionBudgetMs) || this.directionBudgetMs <= 0) throw new RangeError('directionBudgetMs must be positive and finite');
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopping = true;
    this.requested.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.activeRun;
  }

  /** Whether Poll Now requests can be taken: the scheduler is started and not shutting down. */
  get accepting(): boolean {
    return this.running && !this.stopping;
  }

  /**
   * Poll Now: makes the given directions of the rule due on the scheduler's next look at them (the running pass, or the
   * next one within about a second), whatever their next run time. Operating hours, rate limits and maintenance
   * still hold a request until they allow the direction; it is consumed only when the direction is actually polled, and
   * put back when that cycle is abandoned without completing or failing. `running` is true when a cycle of the rule is
   * running right now (exactly one more follows it, however often this is called); `coalesced` is true then and also
   * when a request was already pending (it still runs once). Requests live in memory only.
   */
  requestPoll(integrationId: string, directions: Direction[]): { coalesced: boolean; running: boolean } {
    const keys = directions.map(direction => `${integrationId}:${direction}`);
    const running = this.current?.integrationId === integrationId;
    const coalesced = running || keys.some(key => this.requested.has(key));
    for (const key of keys) this.requested.add(key);
    return { coalesced, running };
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- timer callback; errors are caught inside
    this.timer = setTimeout(async () => {
      this.timer = null;
      try { await this.runOnce(); }
      catch (error) { console.error('Polling discovery failed', serializeErrorSafely(error)); }
      finally { this.schedule(1000); }
    }, delayMs);
  }

  /** One non-overlapping scheduler pass; independent directions keep independent progress. */
  runOnce(now = new Date()): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.activeRun) return this.activeRun;
    this.activeRun = this.scan(now).finally(() => { this.activeRun = null; });
    return this.activeRun;
  }

  private async scan(now: Date): Promise<void> {
    // Held for maintenance, nothing is polled and no polling state is written (checkpoints stay where they are).
    if (this.isPaused()) return;
    const rules = this.db.getAllIntegrations((id) => {
      if (!this.invalidIntegrations.has(id)) {
        this.invalidIntegrations.add(id);
        console.error(`Polling skipped invalid integration ${id}`);
      }
    });
    const directionsOf = (rule: IntegrationRule): Direction[] => rule.direction === 'BIDIRECTIONAL'
      ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [rule.direction];
    // A Poll Now request lasts only while its rule exists, is enabled and still polls that direction.
    const polled = new Set(rules.filter(rule => rule.enabled).flatMap(rule => directionsOf(rule).map(direction => `${rule.id}:${direction}`)));
    for (const key of this.requested) if (!polled.has(key)) this.requested.delete(key);
    for (const listed of rules) {
      this.invalidIntegrations.delete(listed.id);
      if (this.isPaused()) return;
      if (!listed.enabled || this.stopping) continue;
      // The list was read when the pass started; an earlier rule's awaits may have disabled, moved or deleted this one
      // since, and a stale copy would write polling state for it (JFSHD-147). A row that cannot be read now is reported
      // by the next pass.
      let rule: IntegrationRule | null;
      try { rule = this.db.getIntegration(listed.id); } catch { continue; }
      if (!rule?.enabled || this.isPaused(rule.id)) continue;
      const directions = directionsOf(rule);
      let clients: IntegrationClients | null = null;
      let unreadable: string | null = null;
      try {
        clients = this.syncEngine.getClients(rule.id);
      } catch (error) {
        unreadable = error instanceof ConnectionUnreadableError ? error.message : CONNECTION_UNREADABLE;
      }
      if (!clients) {
        // Unassigned (or unusable, or unreadable) connections are fixed by the operator, so the state just carries the reason.
        const error = unreadable ?? (rule.jiraConnectionId && rule.freshConnectionId
          ? 'Jira or Freshworks connection is unavailable' : 'No Jira/Freshworks connection assigned');
        for (const direction of directions) {
          let created = false;
          const state = this.db.getOrCreatePollingState(rule.id, direction, now.toISOString(), () => { created = true; });
          // scan() runs about once a second: rewrite only when the reason changed or the backoff has elapsed.
          if (state.lastError === error && Date.parse(state.nextRunAt) > now.getTime()) continue;
          // A short trace of the write, synchronous like the write itself; the reason is fixed text (Project Pitfalls §25).
          const trace = this.options.traceSink
            ? new TraceSession(this.options.traceSink, { kind: 'POLL', integrationId: rule.id, direction, triggerSource: 'SCHEDULED' })
            : undefined;
          try {
            trace?.end('FAILED', error);
            trace?.error(`Polling cannot run: ${error}; the next attempt is in 60 s`);
            // The state starts here, so its checkpoint (now) is the lower bound of the first cycle that can run.
            if (created) trace?.info(`First cycle: polling state created with checkpoint ${state.cursor}; records updated before it are not discovered; use Bulk Migration`);
            this.db.failPollingCycle(rule.id, direction, error, new Date(now.getTime() + 60_000).toISOString());
          } finally {
            trace?.flush();
          }
        }
        continue;
      }
      for (const direction of directions) {
        if (this.stopping || this.isPaused(rule.id)) break;
        // Discovery calls one provider per direction; while its site is rate limited the direction is skipped
        // without touching its state or checkpoint, and other directions and integrations carry on.
        const connectionId = direction === 'JIRA_TO_FRESH' ? clients.jiraConnectionId : clients.freshConnectionId;
        if (this.rateLimitPause && this.rateLimitPause.remainingMs(connectionId) > 0) continue;
        const streakKey = `${rule.id}:${direction}`;
        let state: PollingState | undefined;
        const deadline = Date.now() + this.directionBudgetMs;
        const checkBudget = () => {
          if (Date.now() >= deadline) throw new Error('Polling direction time budget exceeded; checkpoint retained');
        };
        let partialCursor: string | undefined;
        /** A page was dropped: the cycle stays abandoned, also when what held it (a maintenance window) has just ended. */
        let dropped = false;
        /** What stopped a partial Freshworks scan, for its log entry. */
        let partialLimit: 'page limit' | 'time budget' | 'rate limit' = 'page limit';
        /** Seconds a partial scan waits before it goes on: the rate limit that stopped it. */
        let resumeDelaySec = 0;
        let taken = false;
        /** The seconds to wait after a failed provider call; a rate limit also pauses its site. */
        const holdAfter = (error: unknown, classified: ErrorClassification): number => {
          const fallbackDelay = classified.isFatal ? 300 : 30;
          const rawDelay = classified.retryDelaySec ?? fallbackDelay;
          const maxDelay = classified.category === 'RATE_LIMIT' ? MAX_RATE_LIMIT_PAUSE_SEC : 86_400;
          const delay = Number.isFinite(rawDelay) && rawDelay >= 0
            ? Math.min(maxDelay, rawDelay)
            : (classified.category === 'RATE_LIMIT' ? MAX_RATE_LIMIT_PAUSE_SEC : fallbackDelay);
          if (classified.category === 'RATE_LIMIT' && this.rateLimitPause) {
            applyRateLimit(this.rateLimitPause, this.db, rateLimitedConnections(error, [connectionId]), delay);
          }
          return delay;
        };
        /** Records a failed cycle; `trace` is its debug trace (none when it failed before the due check). */
        const fail = async (error: unknown, trace: TraceSession | undefined): Promise<void> => {
          const classified = classifySyncError(error);
          const delay = holdAfter(error, classified);
          try {
            // A late failure of a deleted rule, or of a connection the rule no longer polls on this side, belongs to no
            // current cycle: the save reseeded the checkpoint, so nothing is recorded (no lastError, streak, alert or log).
            if (!this.pollsConnection(rule.id, direction, connectionId)) {
              if (taken && !this.stopping) this.requested.add(streakKey);
              if (trace) {
                trace.info(`Cycle abandoned after a failure: the rule was deleted or no longer reads this side from connection ${connectionId}; nothing is recorded`,
                  { category: classified.category, error: classified.sanitizedMessage });
                trace.end('ABANDONED', CYCLE_ABANDONED);
              }
              return;
            }
            this.db.failPollingCycle(rule.id, direction, classified.sanitizedMessage,
              new Date(Date.now() + delay * 1000).toISOString());
          } catch (stateError) {
            console.error(`Polling could not update failure state for integration ${rule.id}`, serializeErrorSafely(stateError));
          }
          const previous = this.failureStreaks.get(streakKey);
          const streak = (previous && previous.connectionId === connectionId ? previous.count : 0) + 1;
          this.failureStreaks.set(streakKey, { connectionId, count: streak });
          if (trace) {
            trace.error(`Polling cycle failed (${classified.category}); checkpoint retained, next attempt in ${delay} s; ${streak} consecutive failure${streak === 1 ? '' : 's'}`,
              { category: classified.category, error: classified.sanitizedMessage, delaySec: delay, streak, rateLimitPaused: classified.category === 'RATE_LIMIT' && Boolean(this.rateLimitPause) });
            trace.end('FAILED', classified.sanitizedMessage);
          }
          if (streak === 3 && this.options.onRepeatedFailure) {
            try { await this.options.onRepeatedFailure(rule.id, direction, classified.sanitizedMessage); }
            catch (alertError) { console.error('Polling repeated failure alert failed', serializeErrorSafely(alertError)); }
          }
          if (state?.lastError !== classified.sanitizedMessage) this.db.addLog({ id: crypto.randomUUID(), integrationId: rule.id, triggerSource: 'POLLING',
            action: 'RECONCILE', status: 'FAILED', message: `${direction} discovery failed; checkpoint retained`,
            error: classified.sanitizedMessage });
        };
        this.current = { integrationId: rule.id, direction };
        try {
          try {
            // A save during an earlier await of this pass (the second direction of a BIDIRECTIONAL rule reuses its clients)
            // may have moved the rule off this connection and deleted this direction's checkpoint: skip before the row is
            // created again (seeded at the pass start, it would outlive a later first assignment) and before any request.
            if (!this.isActive(rule, direction, connectionId)) continue;
            state = this.db.getOrCreatePollingState(rule.id, direction, now.toISOString());
            if (!isWithinSchedule(rule, now).allowed || (!this.requested.has(streakKey) && Date.parse(state.nextRunAt) > now.getTime())) continue;
          } catch (error) {
            await fail(error, undefined);
            continue;
          }
          const cycleState: PollingState = state;
          // Taken: a Poll Now request is used up here, after the schedule, rate-limit and pause checks and before any provider call.
          // A request made while this cycle runs is added again and makes exactly one more cycle follow, whatever next_run_at
          // completePollingCycle writes.
          taken = this.requested.delete(streakKey);
          // A cycle that passed the due check is one debug trace (Project Pitfalls §48). Trace calls are synchronous: no
          // await comes between an isActive check and the enqueue or checkpoint write that follows it (JFSHD-147).
          await runTraced(this.options.traceSink, { kind: 'POLL', integrationId: rule.id, direction, triggerSource: taken ? 'POLL_NOW' : 'SCHEDULED' }, async trace => {
            try {
              // A partial scan leaves the exact point it had read up to, already older than the overlap.
              const overlapMs = cycleState.lastScan === 'PARTIAL' ? 0 : OVERLAP_MS;
              const since = new Date(Date.parse(cycleState.cursor) - overlapMs).toISOString();
              // Linked pairs are swept in two groups, each on its own interval; resyncChecks sweeps the active group every cycle.
              const { active: sweepActive, closed: sweepClosed } = dueLinkedSweeps(rule, cycleState, now.getTime());
              /** Records queued by discovery in this cycle (not by the linked sweep). */
              let discovered = 0;
              if (trace) {
                trace.info(`Polling cycle of rule "${rule.name ?? rule.id}" ${direction}, ${taken ? 'Poll Now' : 'scheduled'}, interval ${rule.pollingIntervalSeconds ?? 120} s`);
                // The first cycle that runs: none completed, scanned or failed before (a state created while the schedule
                // was closed waits for this one; one created without a usable connection said it in that write's trace).
                if (!cycleState.lastCompletedAt && !cycleState.lastScan && !cycleState.lastError) trace.info(`First cycle: records updated before ${since} are not discovered; use Bulk Migration`);
                trace.debug(`Window from ${since}: checkpoint ${cycleState.cursor} minus the ${overlapMs / 60_000} min overlap`, {
                  cursor: cycleState.cursor, since, overlapMs, lastCompletedAt: cycleState.lastCompletedAt ?? null,
                  lastScan: cycleState.lastScan ?? null, nextRunAt: cycleState.nextRunAt, lastError: cycleState.lastError ?? null,
                  sweepActiveDue: sweepActive, sweepClosedDue: sweepClosed
                });
              }
              if (direction === 'JIRA_TO_FRESH') {
                // Relative JQL avoids interpreting a UTC timestamp in the Jira bot's timezone.
                const minutes = Math.max(1, Math.ceil((Date.now() - Date.parse(since)) / 60_000) + 1);
                const quote = (value: string) => JSON.stringify(value);
                const types = `issuetype = ${quote(rule.jiraIssueType)}`;
                const scope = rule.subtaskSync?.enabled ? `(${types} OR issuetype in subTaskIssueTypes())` : types;
                const baseJql = `project = ${quote(rule.jiraProjectKey)} AND ${scope} AND updated >= "-${minutes}m"`;
                trace?.info(`JQL: ${baseJql}`, { minutes, subtasks: Boolean(rule.subtaskSync?.enabled), pageSize: PAGE_SIZE });
                let lastKey: string | undefined;
                const seenKeys = new Set<string>();
                let token: string | undefined;
                const tokens = new Set<string>();
                for (let page = 0; ; page++) {
                  checkBudget();
                  if (page >= 10_000) throw new Error('Jira polling page limit reached; checkpoint retained');
                  const jql = `${baseJql}${lastKey ? ` AND key > ${quote(lastKey)}` : ''} ORDER BY key ASC`;
                  const batch = await clients.jiraClient.searchIssues(jql, 0, PAGE_SIZE, ['updated'], token, false);
                  if (!this.isActive(rule, direction, connectionId)) {
                    dropped = true;
                    break;
                  }
                  const keys = batch.issues.map((issue) => {
                    if (typeof issue.key !== 'string' || !issue.key) throw new Error('Jira polling record is missing its key');
                    if (seenKeys.has(issue.key)) throw new Error('Jira polling returned a repeated key');
                    seenKeys.add(issue.key);
                    return issue.key;
                  });
                  if (trace) {
                    trace.debug(`Page ${page + 1}: ${keys.length} issues`, { jql, pageToken: token ?? null, isLast: batch.isLast ?? null, keys });
                    for (const key of keys) trace.addRecord(key);
                  }
                  const queued = this.db.enqueuePollingEntities(rule.id, direction, keys);
                  discovered += keys.length;
                  if (trace) traceEnqueued(trace, queued);
                  // A short page ends the scan only when Jira does not say that more follow (JFSHD-148): the offset fallback
                  // derives isLast from the total, and its server may return fewer issues than maxResults asks for.
                  if (batch.isLast ?? (!batch.nextPageToken && keys.length < PAGE_SIZE)) break;
                  if (!keys.length) throw new Error('Jira polling returned an empty non-final page');
                  if (batch.nextPageToken) {
                    if (tokens.has(batch.nextPageToken)) throw new Error('Jira polling cursor did not advance');
                    token = batch.nextPageToken;
                    tokens.add(token);
                  } else {
                    lastKey = keys[keys.length - 1];
                  }
                }
              } else {
                // The scan goes by `updated_at`, not by page number: after a full page it asks again from the last ticket it
                // read, so a ticket updated meanwhile (it moves to the end) cannot shift an unread one onto a page already
                // read. Every change before `from` is queued, which is where a scan that has to stop leaves the checkpoint.
                let from = since;
                let offsetPage = 1;
                let byUpdate = true;
                // `from` stays older than the window of the next cycle, which reads the latest changes again.
                const settledBefore = now.getTime() - OVERLAP_MS;
                const isFreshdesk = this.db.getFreshConnectionConfig(clients.freshConnectionId)?.platform === 'freshdesk';
                const cap = isFreshdesk ? 300 : 10_000;
                const listFromStart = (reason: string) => {
                  trace?.info(`${reason}: the window is read again by page number`);
                  byUpdate = false;
                  from = since;
                  offsetPage = 1;
                };
                /** Ends the scan as partial at `from`; false when it made no progress, so there is nothing to keep. */
                const stopAt = (limit: typeof partialLimit, pagesRead: number): boolean => {
                  if (from === since) return false;
                  partialCursor = from;
                  partialLimit = limit;
                  trace?.info(`Partial scan: stopped at the Freshworks ${limit} after ${pagesRead} pages; every change before ${from} is queued`);
                  return true;
                };
                trace?.info(`Freshworks listing: updated_since=${since}, ${rule.freshWorkspaceId ? `workspace ${rule.freshWorkspaceId}` : 'primary workspace'}`,
                  { updatedSince: since, workspaceId: rule.freshWorkspaceId ?? null, perPage: FRESH_PAGE_SIZE });
                for (let page = 1; ; page++) {
                  const outOfTime = Date.now() >= deadline;
                  if (offsetPage > cap || outOfTime) {
                    if (stopAt(outOfTime ? 'time budget' : 'page limit', page - 1)) break;
                    checkBudget();
                    throw new Error('Freshworks polling page limit reached; checkpoint retained');
                  }
                  let tickets: FreshTicket[];
                  try {
                    tickets = await clients.freshClient.getUpdatedTickets(from, offsetPage,
                      { orderBy: byUpdate ? 'updated_at' : undefined, perPage: FRESH_PAGE_SIZE, workspaceId: rule.freshWorkspaceId });
                  } catch (error) {
                    if (byUpdate && orderRefused(error)) {
                      listFromStart('Freshworks refused order_by=updated_at');
                      continue;
                    }
                    const classified = classifySyncError(error);
                    if (classified.category !== 'RATE_LIMIT' || !stopAt('rate limit', page - 1)) throw error;
                    resumeDelaySec = holdAfter(error, classified);
                    break;
                  }
                  if (!this.isActive(rule, direction, connectionId)) {
                    dropped = true;
                    break;
                  }
                  for (const ticket of tickets) {
                    if (!Number.isSafeInteger(Number(ticket.id)) || Number(ticket.id) <= 0) throw new Error('Freshworks polling record is missing its ID');
                  }
                  /** Why tickets of this page are not queued; filled only when tracing. */
                  const drops: Array<Record<string, unknown>> = [];
                  const ids = tickets.filter((ticket) => {
                    // Linked records remain eligible even after leaving the new-item routing scope; unlinked tickets
                    // the operator excluded from re-creation are not queued.
                    const link = this.db.getSyncLinkByFreshId(clients.freshConnectionId, Number(ticket.id));
                    const kept = link?.integrationId === rule.id ||
                      (!link && matchesFreshNewItem(rule, ticket) && !this.db.isRecordIgnored(rule.id, 'FRESH', String(ticket.id)));
                    if (!kept && trace) {
                      drops.push({
                        id: Number(ticket.id),
                        reason: link ? `linked to another rule (${link.integrationId})`
                          : (freshRoutingMismatch(rule, ticket) ?? 'ignored record'),
                        type: ticket.type ?? null, department_id: ticket.department_id ?? null, group_id: ticket.group_id ?? null,
                        company_id: ticket.company_id ?? null, product_id: ticket.product_id ?? null, workspace_id: ticket.workspace_id ?? null
                      });
                    }
                    return kept;
                  }).map((ticket) => Number(ticket.id));
                  if (trace) {
                    trace.debug(`Page ${page}: ${tickets.length} tickets`, { updatedSince: from, offsetPage, ids: tickets.map(ticket => Number(ticket.id)) });
                    for (const ticket of tickets) trace.addRecord(Number(ticket.id));
                    if (drops.length) trace.info(`Page ${page}: ${drops.length} of ${tickets.length} tickets not queued`, drops);
                  }
                  const queued = this.db.enqueuePollingEntities(rule.id, direction, ids);
                  discovered += ids.length;
                  if (trace) traceEnqueued(trace, queued);
                  if (tickets.length < FRESH_PAGE_SIZE) break;
                  // A ticket updated just now may be listed at its old place, so only settled ones show how far the scan is.
                  const settled = tickets.map(ticket => Date.parse(ticket.updated_at ?? '')).filter(at => at < settledBefore);
                  if (byUpdate && settled.some((at, index) => index > 0 && at < settled[index - 1])) {
                    listFromStart('Freshworks did not list by updated_at');
                    continue;
                  }
                  // One second back: tickets updated in the same second may be on the next page.
                  const next = byUpdate && settled.length ? settled[settled.length - 1] - 1000 : NaN;
                  if (next > Date.parse(from)) {
                    from = new Date(next).toISOString();
                    offsetPage = 1;
                  } else {
                    offsetPage++;
                  }
                }
              }
              /** Ends the cycle without completing it: sync was paused, or the rule, its direction or this side's connection changed. */
              const abandon = () => {
                // A request this cycle took is put back, so it runs after the resume; the next scan drops it if the rule no
                // longer polls this direction.
                if (taken && !this.stopping) this.requested.add(streakKey);
                if (trace) {
                  trace.info('Cycle abandoned: sync was paused or is stopping, or the rule, its direction or this side\'s connection changed; the checkpoint stays');
                  trace.end('ABANDONED', CYCLE_ABANDONED);
                }
              };
              if (dropped || !this.isActive(rule, direction, connectionId)) return abandon();
              // A partial cursor is safe to commit whatever the time: every page up to it is queued. The budget is for the
              // provider: a sweep that fails the cycle by its own length would be repeated by every cycle.
              if (!partialCursor) checkBudget();
              if ((sweepActive || sweepClosed) && !partialCursor) {
                const swept = { inserted: 0, coalesced: 0, raised: 0, sample: [] as Array<string | number> };
                let active = true;
                for (const links of this.db.syncLinkPages(rule.id)) {
                  const pendingEffects = this.db.getLinkIdsWithSideEffectIntents(rule.id);
                  // A pair whose remote record was not found is left to discovery and manual sync.
                  const due = links.filter(link => !link.metadata?.missingRemote &&
                    (isClosedLink(link, pendingEffects.has(link.id), rule.freshClosedStatuses) ? sweepClosed : sweepActive))
                    .map(link => direction === 'JIRA_TO_FRESH' ? link.jiraIssueKey : link.freshTicketId);
                  // Only its deletion policy is: one that did not finish (the rule was off, the job failed), and one that found both
                  // records, since no other job of the sweep would notice a later deletion.
                  if (hasDeletionPolicy(rule)) {
                    for (const link of links) if (['PENDING', 'FOUND'].includes(link.metadata?.missingRemote?.policy ?? '')) this.db.enqueueRemoteDeletion(link, now);
                  }
                  const queued = this.db.enqueuePollingEntities(rule.id, direction, due, { priority: QUEUE_PRIORITY.SWEEP });
                  if (trace) {
                    for (const result of queued) swept[result.action]++;
                    swept.sample.push(...due.slice(0, 20 - swept.sample.length));
                  }
                  // A page is read, decided and queued in one step, so a pair unlinked meanwhile gets no job. Then the rest of
                  // the server has its turn, and the cycle goes on only if it may still queue and complete.
                  await new Promise<void>(resolve => setImmediate(resolve));
                  active = this.isActive(rule, direction, connectionId);
                  if (!active) break;
                }
                trace?.info(`Linked sweep (${[sweepActive ? 'active' : '', sweepClosed ? 'closed' : ''].filter(Boolean).join(' and ')} pairs): ${swept.inserted + swept.coalesced + swept.raised} records queued at SWEEP tier`, swept);
                if (!active) return abandon();
              } else if ((sweepActive || sweepClosed) && trace) {
                trace.info('Linked sweep due but deferred: it runs once the partial scan has caught up');
              }
              const completedAt = new Date().toISOString();
              // A partial scan goes on from its cursor at once, or when the rate limit that stopped it ends, and leaves the
              // sweep for when it has caught up.
              const cursor = partialCursor ?? now.toISOString();
              const delaySec = partialCursor ? resumeDelaySec : rule.pollingIntervalSeconds ?? 120;
              const nextRunAt = new Date(Date.parse(completedAt) + delaySec * 1000).toISOString();
              this.db.completePollingCycle(rule.id, direction, cursor, completedAt, nextRunAt,
                sweepActive && !partialCursor, sweepClosed && !partialCursor, partialCursor ? 'PARTIAL' : 'FULL');
              if (trace) {
                trace.info(`Checkpoint set to ${cursor} (${partialCursor ? 'PARTIAL' : 'FULL'} scan); next run ${nextRunAt}`);
                trace.end(partialCursor ? 'PARTIAL' : discovered > 0 ? 'FOUND' : 'EMPTY');
              }
              // Logged once per catch-up: when the previous completed cycle was not partial (a failure in between keeps it).
              if (partialCursor && cycleState.lastScan !== 'PARTIAL') this.db.addLog({ id: crypto.randomUUID(), integrationId: rule.id,
                triggerSource: 'POLLING', action: 'RECONCILE', status: 'SKIPPED',
                message: `${direction} discovery stopped at the Freshworks ${partialLimit}; checkpoint set to ${partialCursor}, ` +
                  'the next cycle continues from there and linked-record checks wait until it has caught up' });
              this.failureStreaks.delete(streakKey);
            } catch (error) {
              await fail(error, trace);
            }
          });
        } finally {
          this.current = null;
        }
      }
    }
  }

  /**
   * Whether a cycle may still queue what it read and write its checkpoint: not stopping or held for maintenance, and the rule is
   * enabled, polls `direction` and still reads that side from `connectionId`. Jobs carry only the rule and the record
   * key or id, and the worker resolves the rule's current connection, so a page read from a connection the rule left
   * would sync records with the same keys on the new one (JFSHD-147). The caller queues and completes synchronously
   * right after it, so a save (also synchronous) cannot come between.
   */
  private isActive(rule: IntegrationRule, direction: Direction, connectionId: string): boolean {
    const current = this.db.getIntegration(rule.id);
    return !this.stopping && !this.isPaused(rule.id) && Boolean(current?.enabled) &&
      (current?.direction === 'BIDIRECTIONAL' || current?.direction === direction) &&
      sourceConnectionOf(current!, direction) === (connectionId || null);
  }

  /** Whether the rule still exists and reads the source side of `direction` from `connectionId`. */
  private pollsConnection(integrationId: string, direction: Direction, connectionId: string): boolean {
    const current = this.db.getIntegration(integrationId);
    return Boolean(current) && sourceConnectionOf(current!, direction) === (connectionId || null);
  }
}
