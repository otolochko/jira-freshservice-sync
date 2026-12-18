import crypto from 'node:crypto';
import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY } from '../../db/database.js';
import { dueLinkedSweeps } from './sweepSchedule.js';
import { SyncEngine } from '../sync/syncEngine.js';
import type { IntegrationClients } from '../sync/handlerContext.js';
import { isWithinSchedule } from '../sync/scheduleHelper.js';
import { matchesFreshNewItem } from '../sync/freshRouting.js';
import { isClosedLink } from '../sync/linkSnapshots.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { MAX_RATE_LIMIT_PAUSE_SEC, RateLimitPause, applyRateLimit, rateLimitedConnections } from '../queue/rateLimitPause.js';
import type { IntegrationRule, PollingState } from '../../types/index.js';
import { serializeErrorSafely } from '../http/logSafety.js';

/** Polling re-reads this much before its checkpoint; link reconcile keeps the same overlap. */
export const OVERLAP_MS = 5 * 60_000;
const PAGE_SIZE = 50;
const DEFAULT_DIRECTION_BUDGET_MS = 120_000;
/**
 * Recorded when building a rule's clients fails with another error than ConnectionUnreadableError. The error text of a
 * connection read is never recorded: JSON.parse can quote stored credentials.
 */
const CONNECTION_UNREADABLE = 'Jira or Freshworks connection cannot be read';

type Direction = PollingState['direction'];
/** The connection a direction discovers records on: Jira for JIRA_TO_FRESH, Freshworks for FRESH_TO_JIRA. */
const sourceConnectionOf = (rule: IntegrationRule, direction: Direction) =>
  (direction === 'JIRA_TO_FRESH' ? rule.jiraConnectionId : rule.freshConnectionId) || null;
export interface PollingServiceOptions {
  directionBudgetMs?: number;
  onRepeatedFailure?: (integrationId: string, direction: Direction, message: string) => void | Promise<void>;
  /** The maintenance pause: while it returns true no pass starts and a running direction stops at its next page (default: never paused). */
  isPaused?: () => boolean;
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
  private readonly isPaused: () => boolean;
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
   * next one within about a second), whatever their next run time. Operating hours, rate limits and the maintenance pause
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
    // While paused for maintenance nothing is polled and no polling state is written (checkpoints stay where they are).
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
      if (!rule?.enabled) continue;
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
          const state = this.db.getOrCreatePollingState(rule.id, direction, now.toISOString());
          // scan() runs about once a second: rewrite only when the reason changed or the backoff has elapsed.
          if (state.lastError === error && Date.parse(state.nextRunAt) > now.getTime()) continue;
          this.db.failPollingCycle(rule.id, direction, error, new Date(now.getTime() + 60_000).toISOString());
        }
        continue;
      }
      for (const direction of directions) {
        if (this.stopping || this.isPaused()) return;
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
        /** What stopped a partial Freshdesk scan, for its log entry. */
        let partialLimit: 'page limit' | 'time budget' = 'page limit';
        let taken = false;
        this.current = { integrationId: rule.id, direction };
        try {
        // A save during an earlier await of this pass (the second direction of a BIDIRECTIONAL rule reuses its clients)
        // may have moved the rule off this connection and deleted this direction's checkpoint: skip before the row is
        // created again (seeded at the pass start, it would outlive a later first assignment) and before any request.
        if (!this.isActive(rule, direction, connectionId)) continue;
        state = this.db.getOrCreatePollingState(rule.id, direction, now.toISOString());
        if (!isWithinSchedule(rule, now).allowed || (!this.requested.has(streakKey) && Date.parse(state.nextRunAt) > now.getTime())) continue;
        // Taken: a Poll Now request is used up here, after the schedule, rate-limit and pause checks and before any provider call.
        // A request made while this cycle runs is added again and makes exactly one more cycle follow, whatever next_run_at
        // completePollingCycle writes.
        taken = this.requested.delete(streakKey);
        const since = new Date(Date.parse(state.cursor) - OVERLAP_MS).toISOString();
        // Linked pairs are swept in two groups, each on its own interval; resyncChecks sweeps the active group every cycle.
        const { active: sweepActive, closed: sweepClosed } = dueLinkedSweeps(rule, state, now.getTime());
          if (direction === 'JIRA_TO_FRESH') {
            // Relative JQL avoids interpreting a UTC timestamp in the Jira bot's timezone.
            const minutes = Math.max(1, Math.ceil((Date.now() - Date.parse(since)) / 60_000) + 1);
            const quote = (value: string) => JSON.stringify(value);
            const types = `issuetype = ${quote(rule.jiraIssueType)}`;
            const scope = rule.subtaskSync?.enabled ? `(${types} OR issuetype in subTaskIssueTypes())` : types;
            const baseJql = `project = ${quote(rule.jiraProjectKey)} AND ${scope} AND updated >= "-${minutes}m"`;
            let lastKey: string | undefined;
            const seenKeys = new Set<string>();
            let token: string | undefined;
            const tokens = new Set<string>();
            for (let page = 0; ; page++) {
              checkBudget();
              if (page >= 10_000) throw new Error('Jira polling page limit reached; checkpoint retained');
              const jql = `${baseJql}${lastKey ? ` AND key > ${quote(lastKey)}` : ''} ORDER BY key ASC`;
              const batch = await clients.jiraClient.searchIssues(jql, 0, PAGE_SIZE, ['updated'], token, false);
              if (!this.isActive(rule, direction, connectionId)) break;
              const keys = batch.issues.map((issue) => {
                if (typeof issue.key !== 'string' || !issue.key) throw new Error('Jira polling record is missing its key');
                if (seenKeys.has(issue.key)) throw new Error('Jira polling returned a repeated key');
                seenKeys.add(issue.key);
                return issue.key;
              });
              this.db.enqueuePollingEntities(rule.id, direction, keys);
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
            let lastUpdatedAt: string | undefined;
            for (let page = 1; ; page++) {
              // Freshdesk caps listing at 300 pages. Never checkpoint a truncated scan past the last ticket seen.
              const isFreshdesk = this.db.getFreshConnectionConfig(clients.freshConnectionId)?.platform === 'freshdesk';
              const cap = isFreshdesk ? 300 : 10_000;
              const outOfTime = Date.now() >= deadline;
              if (page > cap || outOfTime) {
                // Freshdesk lists by updated_at ascending: later tickets are on later pages, every page read so far is
                // queued, and OVERLAP_MS re-reads tickets sharing the boundary timestamp. So a scan stopped by the page cap
                // or by the direction budget (JFSHD-171) checkpoints the last ticket it saw, and only after real progress
                // over this window. Freshservice documents no such order and fails as before.
                const lastMs = Date.parse(lastUpdatedAt ?? '');
                if (isFreshdesk && Number.isFinite(lastMs) && lastMs - OVERLAP_MS > Date.parse(since)) {
                  partialCursor = new Date(lastMs).toISOString();
                  partialLimit = outOfTime ? 'time budget' : 'page limit';
                  break;
                }
                checkBudget();
                throw new Error('Freshworks polling page limit reached; checkpoint retained');
              }
              const tickets = await clients.freshClient.getUpdatedTickets(since, page, { workspaceId: rule.freshWorkspaceId });
              if (!this.isActive(rule, direction, connectionId)) break;
              for (const ticket of tickets) {
                if (!Number.isSafeInteger(Number(ticket.id)) || Number(ticket.id) <= 0) throw new Error('Freshworks polling record is missing its ID');
              }
              const ids = tickets.filter((ticket) => {
                // Linked records remain eligible even after leaving the new-item routing scope; unlinked tickets
                // the operator excluded from re-creation are not queued.
                const link = this.db.getSyncLinkByFreshId(clients.freshConnectionId, Number(ticket.id));
                return link?.integrationId === rule.id ||
                  (!link && matchesFreshNewItem(rule, ticket) && !this.db.isRecordIgnored(rule.id, 'FRESH', String(ticket.id)));
              }).map((ticket) => Number(ticket.id));
              this.db.enqueuePollingEntities(rule.id, direction, ids);
              if (tickets.length) lastUpdatedAt = tickets[tickets.length - 1].updated_at;
              if (tickets.length < 30) break;
            }
          }
          if (!this.isActive(rule, direction, connectionId)) {
            // Abandoned without completing (paused, rule disabled, its direction or this side's connection changed): a
            // request this cycle took is put back, so it runs after the resume; the next scan drops it if the rule no
            // longer polls this direction.
            if (taken && !this.stopping) this.requested.add(streakKey);
            continue;
          }
          if ((sweepActive || sweepClosed) && !partialCursor) {
            const pendingEffects = this.db.getLinkIdsWithSideEffectIntents(rule.id);
            // A pair whose remote record was not found is left to discovery and manual sync.
            const links = this.db.getSyncLinksByIntegration(rule.id).filter(link => !link.metadata?.missingRemote &&
              (isClosedLink(link, pendingEffects.has(link.id), rule.freshClosedStatuses) ? sweepClosed : sweepActive));
            for (let offset = 0; offset < links.length; offset += 250) {
              this.db.enqueuePollingEntities(rule.id, direction, links.slice(offset, offset + 250)
                .map(link => direction === 'JIRA_TO_FRESH' ? link.jiraIssueKey : link.freshTicketId), { priority: QUEUE_PRIORITY.SWEEP });
            }
          }
          // A partial cursor is safe to commit whatever the time: every page up to it is queued.
          if (!partialCursor) checkBudget();
          const completedAt = new Date().toISOString();
          // A partial scan resumes immediately from its cursor and leaves the sweep for when it has caught up.
          this.db.completePollingCycle(rule.id, direction, partialCursor ?? now.toISOString(), completedAt,
            partialCursor ? completedAt : new Date(Date.now() + (rule.pollingIntervalSeconds ?? 120) * 1000).toISOString(),
            sweepActive && !partialCursor, sweepClosed && !partialCursor, partialCursor ? 'PARTIAL' : 'FULL');
          // Logged once per catch-up: when the previous completed cycle was not partial (a failure in between keeps it).
          if (partialCursor && state.lastScan !== 'PARTIAL') this.db.addLog({ id: crypto.randomUUID(), integrationId: rule.id,
            triggerSource: 'POLLING', action: 'RECONCILE', status: 'SKIPPED',
            message: `${direction} discovery stopped at the Freshdesk ${partialLimit}; checkpoint advanced to ${partialCursor}, ` +
              'the next cycle continues from there and linked-record checks wait until it has caught up' });
          this.failureStreaks.delete(streakKey);
        } catch (error) {
          const classified = classifySyncError(error);
          const fallbackDelay = classified.isFatal ? 300 : 30;
          const rawDelay = classified.retryDelaySec ?? fallbackDelay;
          const maxDelay = classified.category === 'RATE_LIMIT' ? MAX_RATE_LIMIT_PAUSE_SEC : 86_400;
          const delay = Number.isFinite(rawDelay) && rawDelay >= 0
            ? Math.min(maxDelay, rawDelay)
            : (classified.category === 'RATE_LIMIT' ? MAX_RATE_LIMIT_PAUSE_SEC : fallbackDelay);
          if (classified.category === 'RATE_LIMIT' && this.rateLimitPause) {
            applyRateLimit(this.rateLimitPause, this.db, rateLimitedConnections(error, [connectionId]), delay);
          }
          try {
            // A late failure of a deleted rule, or of a connection the rule no longer polls on this side, belongs to no
            // current cycle: the save reseeded the checkpoint, so nothing is recorded (no lastError, streak, alert or log).
            if (!this.pollsConnection(rule.id, direction, connectionId)) {
              if (taken && !this.stopping) this.requested.add(streakKey);
              continue;
            }
            this.db.failPollingCycle(rule.id, direction, classified.sanitizedMessage,
              new Date(Date.now() + delay * 1000).toISOString());
          } catch (stateError) {
            console.error(`Polling could not update failure state for integration ${rule.id}`, serializeErrorSafely(stateError));
          }
          const previous = this.failureStreaks.get(streakKey);
          const streak = (previous && previous.connectionId === connectionId ? previous.count : 0) + 1;
          this.failureStreaks.set(streakKey, { connectionId, count: streak });
          if (streak === 3 && this.options.onRepeatedFailure) {
            try { await this.options.onRepeatedFailure(rule.id, direction, classified.sanitizedMessage); }
            catch (alertError) { console.error('Polling repeated failure alert failed', serializeErrorSafely(alertError)); }
          }
          if (state?.lastError !== classified.sanitizedMessage) this.db.addLog({ id: crypto.randomUUID(), integrationId: rule.id, triggerSource: 'POLLING',
            action: 'RECONCILE', status: 'FAILED', message: `${direction} discovery failed; checkpoint retained`,
            error: classified.sanitizedMessage });
        } finally {
          this.current = null;
        }
      }
    }
  }

  /**
   * Whether a cycle may still queue what it read and write its checkpoint: not stopping or paused, and the rule is
   * enabled, polls `direction` and still reads that side from `connectionId`. Jobs carry only the rule and the record
   * key or id, and the worker resolves the rule's current connection, so a page read from a connection the rule left
   * would sync records with the same keys on the new one (JFSHD-147). The caller queues and completes synchronously
   * right after it, so a save (also synchronous) cannot come between.
   */
  private isActive(rule: IntegrationRule, direction: Direction, connectionId: string): boolean {
    const current = this.db.getIntegration(rule.id);
    return !this.stopping && !this.isPaused() && Boolean(current?.enabled) &&
      (current?.direction === 'BIDIRECTIONAL' || current?.direction === direction) &&
      sourceConnectionOf(current!, direction) === (connectionId || null);
  }

  /** Whether the rule still exists and reads the source side of `direction` from `connectionId`. */
  private pollsConnection(integrationId: string, direction: Direction, connectionId: string): boolean {
    const current = this.db.getIntegration(integrationId);
    return Boolean(current) && sourceConnectionOf(current!, direction) === (connectionId || null);
  }
}
