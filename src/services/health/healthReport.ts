import type { AppDatabase } from '../../db/database.js';
import type { BackupService } from '../../db/backup.js';
import type { RateLimitPause } from '../queue/rateLimitPause.js';
import type { HealthProblem, HealthReport, IntegrationRule, LinkedSweepStatus, PollingCoverage, PollingState, TraceStoreStatus } from '../../types/index.js';

export type { HealthProblem, HealthReport };
import { DEFAULT_LINKED_SWEEP } from '../../db/database.js';
import { dueLinkedSweeps } from '../polling/sweepSchedule.js';
import { isWithinSchedule } from '../sync/scheduleHelper.js';
import { maintenanceEnds, maintenanceWindows, readMaintenance, type Maintenance } from '../../db/maintenance.js';
import { appVersion } from './appVersion.js';
import { metadataItems } from './metadataCheck.js';

/** Polling counts as stale after this many polling intervals without a completed cycle... */
export const POLLING_STALE_INTERVALS = 3;
/** ...but never sooner than this many seconds. */
export const POLLING_STALE_MIN_SECONDS = 600;
/** A due PENDING job older than this means the worker is stuck or overloaded (jobs of rate-limited sites are parked, not due). */
export const QUEUE_STALE_SECONDS = 900;
/** Without any backup, only report overdue once the process has been up this long. */
export const BACKUP_GRACE_SECONDS = 1800;
/** A backup is overdue after this many configured intervals. */
export const BACKUP_OVERDUE_INTERVALS = 2;
const DEFAULT_POLLING_INTERVAL_SECONDS = 120;

/**
 * Whether polling is expected to run for the rule right now: enabled, both connections assigned and inside
 * its operating schedule (polling skips cycles outside it, so an old last cycle is then not a problem).
 */
export function isPollingExpected(rule: IntegrationRule, nowMs: number): boolean {
  return rule.enabled && Boolean(rule.jiraConnectionId) && Boolean(rule.freshConnectionId) && isWithinSchedule(rule, new Date(nowMs)).allowed;
}

/** Whether the rule polls this direction; a direction dropped from the rule keeps its state row (and checkpoint). */
export function pollsDirection(rule: IntegrationRule, direction: string): boolean {
  return rule.direction === 'BIDIRECTIONAL' || rule.direction === direction;
}

/** Polling is expected for the rule and the rule still polls this direction (a dropped direction keeps its state row). */
export function isPollingMonitored(rule: IntegrationRule, direction: string, nowMs: number): boolean {
  return isPollingExpected(rule, nowMs) && pollsDirection(rule, direction);
}

const POLLING_DIRECTIONS = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const;
type PollingDirection = PollingState['direction'];

/**
 * Where discovery of one direction stands, in the order of `PollingCoverage`; `state` is null for a direction without a
 * checkpoint row. Health monitors polling exactly when this is neither OFF, PAUSED nor OUTSIDE_SCHEDULE, and `stale` is
 * computed only then. The dashboard and API clients read it from the health report and never derive it.
 */
export function pollingCoverageOf(rule: IntegrationRule, direction: PollingDirection, state: PollingState | null,
  context: { paused: boolean; stale: boolean; rateLimited: boolean; nowMs: number }): PollingCoverage {
  if (!rule.enabled || !rule.jiraConnectionId || !rule.freshConnectionId || !pollsDirection(rule, direction)) return 'OFF';
  if (context.paused) return 'PAUSED';
  if (!isWithinSchedule(rule, new Date(context.nowMs)).allowed) return 'OUTSIDE_SCHEDULE';
  if (state?.lastError) return 'FAILED';
  if (context.stale) return 'OVERDUE';
  if (context.rateLimited) return 'RATE_LIMITED';
  if (!state?.lastCompletedAt) return 'INITIAL';
  return state.lastScan === 'PARTIAL' ? 'CATCHING_UP' : 'CURRENT';
}

/**
 * The active and closed linked-pair sweeps of a direction. The poller sweeps only at the end of a full scan, so a group that
 * `dueLinkedSweeps` (the poller's own test) finds due while the last cycle was partial or failed is DEFERRED, and its
 * timestamp stays the last sweep that ran.
 */
export function linkedSweepStatusOf(rule: IntegrationRule, state: PollingState | null, coverage: PollingCoverage, nowMs: number):
  { activeSweep: LinkedSweepStatus; closedSweep: LinkedSweepStatus } {
  const sweep = { ...DEFAULT_LINKED_SWEEP, ...rule.linkedSweep };
  const due = dueLinkedSweeps(rule, state ?? {}, nowMs);
  const deferring = coverage !== 'OFF' && (state?.lastScan === 'PARTIAL' || Boolean(state?.lastError));
  const status = (enabled: boolean, isDue: boolean, last: string | undefined): LinkedSweepStatus => ({
    state: !enabled ? 'OFF' : deferring && isDue ? 'DEFERRED' : last ? 'DONE' : 'NEVER', lastAt: last ?? null
  });
  return {
    activeSweep: status(sweep.activeEnabled, due.active, state?.lastReconciledAt),
    closedSweep: status(sweep.closedEnabled, due.closed, state?.lastClosedReconciledAt)
  };
}

/**
 * The wait of the due queue jobs. `oldestDueAgeSeconds` leaves out the jobs of rules that maintenance holds, unless it holds
 * every rule: a window of one connection must not hide, or look like, a stuck queue of the others. `overdueSeconds` is the
 * longest wait of a job that nothing holds and that has waited too long, null when none has. What is too long counts from the
 * end of its rule's last maintenance, so a backlog has the usual time to drain.
 */
export function queueWaitOf(db: AppDatabase, maintenance: Maintenance, nowMs: number): { oldestDueAgeSeconds: number | null; overdueSeconds: number | null } {
  const due = db.getOldestDueJobAges(nowMs);
  if (!due.length) return { oldestDueAgeSeconds: null, overdueSeconds: null };
  const rules = new Map(db.listRuleConnections().map(rule => [rule.id, rule]));
  const ends = maintenanceEnds(db, nowMs);
  const ages = due.map(({ integrationId, ageSeconds }) => ({ ageSeconds, rule: (integrationId && rules.get(integrationId)) || null }))
    .filter(({ rule }) => maintenance.holdsAll || !maintenance.holds(rule));
  const overdue = maintenance.holdsAll ? [] : ages
    .filter(({ ageSeconds, rule }) => Math.min(ageSeconds, (nowMs - ends.of(rule)) / 1000) > QUEUE_STALE_SECONDS);
  return {
    oldestDueAgeSeconds: ages.length ? Math.max(...ages.map(({ ageSeconds }) => ageSeconds)) : null,
    overdueSeconds: overdue.length ? Math.max(...overdue.map(({ ageSeconds }) => ageSeconds)) : null
  };
}

/** The debug trace store's status, or undefined when there is no store or it cannot say (never throws). */
export function traceStoreStatusOf(traceStore: { status(): TraceStoreStatus } | undefined): TraceStoreStatus | undefined {
  if (!traceStore) return undefined;
  try {
    return traceStore.status();
  } catch {
    return undefined;
  }
}

/**
 * Evaluates the operational health of the service from SQLite, the backup service and the per-site rate limits.
 * Read-only. `error` means the database is unusable (the other sections are then empty); `degraded` means
 * at least one problem was detected. The debug trace store is reported as information only: a disabled store
 * never degrades the status.
 */
export function buildHealthReport(
  db: AppDatabase,
  backupService: BackupService,
  rateLimitPause: RateLimitPause | undefined,
  nowMs: number = Date.now(),
  traceStore?: { status(): TraceStoreStatus }
): HealthReport {
  const report: HealthReport = {
    status: 'ok', checkedAt: new Date(nowMs).toISOString(), ...appVersion(), uptimeSeconds: process.uptime(), problems: [],
    database: { ok: true, sizeBytes: null, walBytes: null },
    queue: { pending: 0, processing: 0, failed: 0, oldestDueAgeSeconds: null, overdueSeconds: null },
    rateLimits: [],
    polling: [],
    backups: { supported: backupService.supported, enabled: false, lastBackupAt: null, lastError: null, overdue: false },
    maintenance: { paused: false, since: null, resumedAt: null },
    maintenanceWindows: []
  };
  try {
    db.ping();
  } catch {
    report.status = 'error';
    report.database.ok = false;
    report.problems.push({ area: 'database', message: 'Database is not responding' });
    return report;
  }
  report.database = { ok: true, ...db.getStorageInfo() };
  const traceStatus = traceStoreStatusOf(traceStore);
  if (traceStatus) report.traceStore = traceStatus;
  // Held for maintenance, polling and the queue wait on purpose: staleness is not a problem then, and counts from its end after it.
  const maintenance = readMaintenance(db, nowMs);
  const ends = maintenanceEnds(db, nowMs);
  report.maintenance = maintenance.pause;
  report.maintenanceWindows = maintenanceWindows(db, nowMs, true);

  const groups = db.getQueueJobGroups();
  const countOf = (status: string) => groups.filter(g => g.status === status).reduce((sum, g) => sum + g.count, 0);
  report.queue = {
    pending: countOf('PENDING'), processing: countOf('PROCESSING'), failed: countOf('FAILED'),
    ...queueWaitOf(db, maintenance, nowMs)
  };
  const paused = new Set(rateLimitPause?.pausedConnectionIds(nowMs) ?? []);
  if (rateLimitPause && paused.size) {
    report.rateLimits = db.getConnectionSummaries().filter(c => paused.has(c.id)).map(c => ({
      connectionId: c.id, name: c.name, provider: c.type, pausedUntil: new Date(rateLimitPause.until(c.id)).toISOString()
    }));
  }
  if (report.queue.failed > 0) {
    report.problems.push({ area: 'queue', message: `${report.queue.failed} failed queue ${report.queue.failed === 1 ? 'job needs' : 'jobs need'} attention` });
  }
  if (report.queue.overdueSeconds !== null) {
    report.problems.push({ area: 'queue', message: `The oldest due queue job has been waiting ${report.queue.overdueSeconds}s` });
  }

  const { rules, invalid } = db.listIntegrations();
  const integrations = new Map(rules.map(rule => [rule.id, rule]));
  // Enabled or not and also while paused: polling and sync skip such a row until it is restored or deleted.
  for (const row of invalid) {
    report.problems.push({ area: 'rules', message: `Rule "${row.name}" (${row.id}) has invalid configuration; polling and sync skip it. ` +
      'Restore the database from a backup to keep its synced pairs, or delete the rule on the Sync rules tab (its pairs are forgotten)' });
  }
  // Also while paused: a removed field or a deactivated agent stays so until the rule is changed.
  for (const { integrationName, findings } of metadataItems(db, rules)) {
    report.problems.push({ area: 'metadata', message: `Rule "${integrationName}": ${findings.length} ${findings.length === 1 ? 'setting names' : 'settings name'} something Jira or Freshworks no longer has` });
  }
  // The checkpoint rows of parsed rules, then every direction an enabled rule with both connections polls that has no row yet
  // (the poller has not reached it: paused, rate limited, or its row was deleted by a connection move), so a direction
  // without history is listed. A rule without both connections is not polled, so it gets no such row: the card's empty
  // text names that case, and the poller's own "No Jira/Freshworks connection assigned" row lists it once written.
  const states = db.getPollingStates();
  const directions: Array<{ rule: IntegrationRule; direction: PollingDirection; state: PollingState | null }> = states
    .flatMap(state => { const rule = integrations.get(state.integrationId); return rule ? [{ rule, direction: state.direction, state }] : []; });
  for (const rule of rules) {
    if (!rule.enabled || !rule.jiraConnectionId || !rule.freshConnectionId) continue;
    for (const direction of POLLING_DIRECTIONS) {
      if (pollsDirection(rule, direction) && !states.some(s => s.integrationId === rule.id && s.direction === direction)) {
        directions.push({ rule, direction, state: null });
      }
    }
  }
  for (const { rule, direction, state } of directions) {
    const held = maintenance.holds(rule);
    const monitored = !held && isPollingMonitored(rule, direction, nowMs);
    const staleAfterSec = Math.max(POLLING_STALE_INTERVALS * (rule.pollingIntervalSeconds ?? DEFAULT_POLLING_INTERVAL_SECONDS), POLLING_STALE_MIN_SECONDS);
    const completedMs = state?.lastCompletedAt ? Date.parse(state.lastCompletedAt) : NaN;
    const stale = monitored && Number.isFinite(completedMs) && nowMs - Math.max(completedMs, ends.of(rule)) > staleAfterSec * 1000;
    const source = direction === 'JIRA_TO_FRESH' ? rule.jiraConnectionId : rule.freshConnectionId;
    const coverage = pollingCoverageOf(rule, direction, state, { paused: held, stale,
      rateLimited: Boolean(source && paused.has(source)), nowMs });
    report.polling.push({ integrationId: rule.id, name: rule.name ?? rule.id, direction,
      lastCompletedAt: state?.lastCompletedAt ?? null, lastError: state?.lastError ?? null, nextRunAt: state?.nextRunAt ?? null, stale,
      cursor: state?.cursor ?? null, lastScan: state?.lastScan ?? null, coverage, ...linkedSweepStatusOf(rule, state, coverage, nowMs) });
    if (!monitored || !state) continue;
    const label = `Polling ${direction} of "${rule.name ?? rule.id}"`;
    if (state.lastError) report.problems.push({ area: 'polling', message: `${label} failed: ${state.lastError}` });
    if (stale) report.problems.push({ area: 'polling', message: `${label} has not completed since ${state.lastCompletedAt}` });
  }

  const config = backupService.getConfig();
  const newest = backupService.supported ? backupService.list()[0] : undefined;
  report.backups = { supported: backupService.supported, enabled: config.enabled, lastBackupAt: newest?.createdAt ?? null, lastError: backupService.lastError, overdue: false };
  if (backupService.supported && config.enabled) {
    if (backupService.lastError) report.problems.push({ area: 'backups', message: `Database backup failed: ${backupService.lastError}` });
    report.backups.overdue = newest
      ? nowMs - Date.parse(newest.createdAt) > BACKUP_OVERDUE_INTERVALS * config.intervalHours * 3600_000
      : report.uptimeSeconds > BACKUP_GRACE_SECONDS;
    if (report.backups.overdue) report.problems.push({ area: 'backups', message: 'Database backups are overdue' });
  }

  // Also while paused: no failure alert is sent until the saved destinations can be read again or are discarded.
  const alerts = db.notificationsReadError();
  if (alerts) report.problems.push({ area: 'alerts', message: alerts.message });

  if (report.problems.length > 0) report.status = 'degraded';
  return report;
}
