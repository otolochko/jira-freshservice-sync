import type { AppDatabase } from '../../db/database.js';
import type { BackupService } from '../../db/backup.js';
import type { RateLimitPause } from '../queue/rateLimitPause.js';
import type { QueueWorker } from '../queue/queueWorker.js';
import { isPollingExpected, pollsDirection, queueWaitOf, traceStoreStatusOf } from './healthReport.js';
import type { TraceStoreStatus } from '../../types/index.js';
import { maintenanceEnds, readMaintenance, windowState } from '../../db/maintenance.js';

/** Content-Type of the Prometheus text exposition format. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const escapeLabel = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

type Sample = { labels?: Record<string, string>; value: number };

/** Accumulates metric families and renders them in Prometheus text format 0.0.4. */
class Exposition {
  private lines: string[] = [];
  family(name: string, type: 'gauge' | 'counter', help: string, samples: Sample[]): void {
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const { labels, value } of samples) {
      const pairs = Object.entries(labels ?? {}).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',');
      this.lines.push(`${name}${pairs ? `{${pairs}}` : ''} ${value}`);
    }
  }
  toString(): string { return `${this.lines.join('\n')}\n`; }
}

/**
 * Renders the service metrics in Prometheus text format. Gauges are computed from SQLite at call time;
 * counters come from the in-memory queue worker and rate-limit pause (process lifetime, per connection).
 * Optional collaborators that are absent simply omit their metrics.
 */
export function renderMetrics(
  db: AppDatabase,
  backupService: BackupService,
  deps: { rateLimitPause?: RateLimitPause; queueWorker?: QueueWorker; traceStore?: { status(): TraceStoreStatus } } = {},
  nowMs: number = Date.now()
): string {
  const out = new Exposition();
  let up = 1;
  try { db.ping(); } catch { up = 0; }
  out.family('sync_hub_up', 'gauge', 'Whether the SQLite database answers queries (1) or not (0).', [{ value: up }]);

  if (up) {
    const maintenance = readMaintenance(db, nowMs);
    const { latest } = maintenanceEnds(db, nowMs);
    out.family('sync_hub_maintenance_paused', 'gauge', 'Whether all sync is held for maintenance (1), by the pause or a window of every rule: polling, the queue worker and historical migrations hold.',
      [{ value: maintenance.holdsAll ? 1 : 0 }]);
    out.family('sync_hub_maintenance_resumed_timestamp_seconds', 'gauge', 'Unix time the last maintenance pause or window ended, 0 before the first one.',
      [{ value: Number.isFinite(latest) ? latest / 1000 : 0 }]);
    out.family('sync_hub_maintenance_windows_awaiting_resume', 'gauge', 'Maintenance windows past their planned end that hold sync until an operator resumes it.',
      [{ value: maintenance.windows.filter(window => windowState(window, nowMs) === 'AWAITING_RESUME').length }]);
    const storage = db.getStorageInfo();
    out.family('sync_hub_database_size_bytes', 'gauge', 'Size of the SQLite main file and of its write-ahead log in bytes.', [
      { labels: { file: 'main' }, value: storage.sizeBytes },
      ...(storage.walBytes === null ? [] : [{ labels: { file: 'wal' }, value: storage.walBytes }])]);
    out.family('sync_hub_queue_jobs', 'gauge', 'Queue jobs by status and type.',
      db.getQueueJobGroups().map(g => ({ labels: { status: g.status, type: g.type }, value: g.count })));
    out.family('sync_hub_queue_oldest_due_job_age_seconds', 'gauge', 'Age of the oldest due PENDING queue job, 0 when none. While maintenance holds only some rules, their jobs do not count.',
      [{ value: queueWaitOf(db, maintenance, nowMs).oldestDueAgeSeconds ?? 0 }]);

    const integrations = db.getAllIntegrations();
    const enabled = integrations.filter(rule => rule.enabled).length;
    out.family('sync_hub_integrations', 'gauge', 'Configured integrations by enabled flag.', [
      { labels: { enabled: 'true' }, value: enabled }, { labels: { enabled: 'false' }, value: integrations.length - enabled }]);
    out.family('sync_hub_integration_info', 'gauge', 'Integration id to name mapping, always 1.',
      integrations.map(rule => ({ labels: { integration_id: rule.id, name: rule.name ?? rule.id }, value: 1 })));
    out.family('sync_hub_integration_active', 'gauge', 'Whether polling is expected to run now (1): enabled, both connections assigned, inside the operating schedule and not held for maintenance.',
      integrations.map(rule => ({ labels: { integration_id: rule.id }, value: !maintenance.holds(rule) && isPollingExpected(rule, nowMs) ? 1 : 0 })));
    out.family('sync_hub_sync_links', 'gauge', 'Linked Jira/Freshworks record pairs.', [{ value: db.getStats().syncLinksCount }]);
    if (deps.rateLimitPause) {
      const pause = deps.rateLimitPause;
      const connections = db.getConnectionSummaries();
      out.family('sync_hub_rate_limit_pause_remaining_seconds', 'gauge', 'Seconds until the connection\'s site may be called again after a provider rate limit, 0 when none.',
        connections.map(c => ({ labels: { connection_id: c.id }, value: Math.ceil(pause.remainingMs(c.id, nowMs) / 1000) })));
      out.family('sync_hub_rate_limit_pauses_total', 'counter', 'HTTP 429 pauses per connection since process start (an untagged 429 counts on each connection of the integration).',
        connections.map(c => ({ labels: { connection_id: c.id }, value: pause.pauseCounts().get(c.id) ?? 0 })));
    }

    // Only the directions a parsed rule polls, as in health. Not filtered by enabled, connections, schedule or a
    // maintenance pause, so the series stay stable; alert rules join sync_hub_integration_active for that.
    const rules = new Map(integrations.map(rule => [rule.id, rule]));
    const states = db.getPollingStates().filter(s => {
      const rule = rules.get(s.integrationId);
      return rule !== undefined && pollsDirection(rule, s.direction);
    });
    out.family('sync_hub_polling_last_success_timestamp_seconds', 'gauge', 'Unix time of the last completed polling cycle.',
      states.filter(s => s.lastCompletedAt && Number.isFinite(Date.parse(s.lastCompletedAt)))
        .map(s => ({ labels: { integration_id: s.integrationId, direction: s.direction }, value: Date.parse(s.lastCompletedAt!) / 1000 })));
    // A partial (catch-up) cycle sets a fresh last success while its checkpoint stays behind: time() minus this is the discovery lag.
    out.family('sync_hub_polling_checkpoint_timestamp_seconds', 'gauge', 'Unix time of the polling checkpoint: changes before it were discovered and queued.',
      states.filter(s => Number.isFinite(Date.parse(s.cursor)))
        .map(s => ({ labels: { integration_id: s.integrationId, direction: s.direction }, value: Date.parse(s.cursor) / 1000 })));
    out.family('sync_hub_polling_error', 'gauge', 'Whether the last polling cycle failed (1) or not (0).',
      states.map(s => ({ labels: { integration_id: s.integrationId, direction: s.direction }, value: s.lastError ? 1 : 0 })));
  }

  if (backupService.supported) {
    const newest = backupService.list()[0];
    if (newest) out.family('sync_hub_backup_last_success_timestamp_seconds', 'gauge', 'Unix time of the newest database backup.',
      [{ value: Date.parse(newest.createdAt) / 1000 }]);
  }

  // The debug trace file (Project Pitfalls §48), only while the store is open and can say.
  const traces = traceStoreStatusOf(deps.traceStore);
  if (traces?.enabled && traces.sizeBytes !== null) {
    out.family('sync_hub_trace_store_bytes', 'gauge', 'Size of the debug trace store file and of its write-ahead log in bytes.', [
      { labels: { file: 'main' }, value: traces.sizeBytes },
      ...(traces.walBytes === null ? [] : [{ labels: { file: 'wal' }, value: traces.walBytes }])]);
  }

  if (deps.queueWorker) {
    out.family('sync_hub_queue_job_outcomes_total', 'counter', 'Queue job outcomes since process start.',
      deps.queueWorker.getOutcomeCounts().map(c => ({ labels: { type: c.type, outcome: c.outcome }, value: c.count })));
  }
  return out.toString();
}
