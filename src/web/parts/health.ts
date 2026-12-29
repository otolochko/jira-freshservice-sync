import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { HealthReport } from '../dto.js';

/** Values of the sidebar mini-metrics. */
export interface HealthMetrics {
  db: string;
  dbWarn: boolean;
  dbTitle: string;
  lastPoll: string;
  pollWarn: boolean;
  pause: string;
  paused: boolean;
  pauseTitle: string;
  backup: string;
  backupWarn: boolean;
}

const RATE_LIMIT_HELP = 'Jira or Freshworks answered HTTP 429 (too many requests) or reported its per-minute budget used up: '
  + 'only the integrations using that site wait until the time they asked for, at most 15 minutes, and then resume on their own without using retry attempts';

/** "45s" or "4m 10s". */
function formatLeft(seconds: number): string {
  return seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's' : seconds + 's';
}

/** The health widget: GET /api/health/details, the status button, its popover and mini-metrics. */
export function healthPart(api: ApiClient) {
  return {
    engineOnline: true,
    health: null as HealthReport | null,
    healthTick: 0,

    async fetchHealth(): Promise<void> {
      try {
        const res = await api.request('/api/health/details');
        if (res.status !== 200 && res.status !== 503) return;
        const data = await res.json();
        if (data && Array.isArray(data.problems)) this.health = data;
      } catch (e) { console.error('Failed to load health details', e); }
    },

    get healthState(): 'offline' | 'checking' | HealthReport['status'] {
      if (!this.engineOnline) return 'offline';
      return this.health ? this.health.status : 'checking';
    },
    /** Whether sync is paused for maintenance (health.maintenance; a report without it counts as not paused). */
    get maintenancePaused(): boolean {
      return !!this.health?.maintenance?.paused;
    },
    /** When the current maintenance pause began (local date and time, then "(5m ago)"), '' when unknown or not paused. */
    get maintenanceSince(): string {
      const since = this.maintenancePaused ? this.health?.maintenance?.since : null;
      return since ? this.formatDate(since) + ' (' + this.healthAgo(since) + ')' : '';
    },
    get healthLabel(): string {
      const n = this.health ? this.health.problems.length : 0;
      return ({ offline: 'Engine unreachable', checking: 'Checking…', ok: this.syncHeld ? 'Paused for maintenance' : this.maintenanceActive
        ? 'Maintenance: ' + this.maintenanceHeldRuleCount + (this.maintenanceHeldRuleCount === 1 ? ' rule waits' : ' rules wait') : 'All systems normal',
        degraded: n === 1 ? '1 issue' : n + ' issues', error: 'Database not responding' } as Record<string, string>)[this.healthState] || 'Checking…';
    },
    get healthDotClass(): string {
      return ({ offline: 'bg-rose-400', checking: 'bg-slate-500', ok: this.maintenanceActive ? 'bg-amber-400' : 'bg-emerald-400',
        degraded: 'bg-amber-400', error: 'bg-rose-400' } as Record<string, string>)[this.healthState] || 'bg-slate-500';
    },
    /** The running build ("v2.0.0", "v2.0.0-14-g4dfea75"), '' until the first health answer. */
    get appBuild(): string {
      if (!this.health) return '';
      return this.health.build || 'v' + this.health.version + ' (unknown build)';
    },
    /** Compact relative time ("40s ago", "5m ago", "3h ago", "2d ago"). */
    healthAgo(iso: string | null | undefined): string {
      const t = iso ? Date.parse(iso) : NaN;
      if (Number.isNaN(t)) return '—';
      const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
      if (s < 60) return s + 's ago';
      if (s < 3600) return Math.floor(s / 60) + 'm ago';
      if (s < 86400) return Math.floor(s / 3600) + 'h ago';
      return Math.floor(s / 86400) + 'd ago';
    },
    /** Values for the sidebar mini-metrics (recomputed on each health refresh). */
    get healthMetrics(): HealthMetrics {
      const h = this.health;
      if (!h) return { db: '—', dbWarn: false, dbTitle: '', lastPoll: '—', pollWarn: false, pause: '—', paused: false, pauseTitle: RATE_LIMIT_HELP, backup: '—', backupWarn: false };
      const d = h.database;
      const dbTotal = d.ok && d.sizeBytes != null ? d.sizeBytes + (d.walBytes || 0) : null;
      const db = !d.ok ? 'Not responding' : dbTotal != null ? this.formatBackupSize(dbTotal) : '—';
      const dbTitle = dbTotal != null ? 'Database file ' + this.formatBackupSize(d.sizeBytes as number) + (d.walBytes != null ? ', write-ahead log ' + this.formatBackupSize(d.walBytes) : '') : '';
      const times = h.polling.map((p) => Date.parse(p.lastCompletedAt as string)).filter((t) => !Number.isNaN(t));
      const lastPoll = times.length ? this.healthAgo(new Date(Math.max(...times)).toISOString()) : '—';
      const limits = (h.rateLimits || []).map((r) => ({ ...r, left: Math.ceil((Date.parse(r.pausedUntil) - Date.now()) / 1000) })).filter((r) => r.left > 0);
      const longest = Math.max(0, ...limits.map((r) => r.left));
      const pause = !limits.length ? 'none' : (limits.length === 1 ? 'paused ' : limits.length + ' paused · ') + formatLeft(longest);
      const pauseTitle = [RATE_LIMIT_HELP, ...limits.map((r) => (r.provider === 'jira' ? 'Jira' : 'Freshworks') + ' "' + r.name + '": ' + formatLeft(r.left))].join('\n');
      const b = h.backups;
      const backup = !b.enabled ? 'off' : !b.supported ? 'n/a' : b.lastBackupAt ? this.healthAgo(b.lastBackupAt) : '—';
      return { db, dbWarn: !d.ok, dbTitle, lastPoll, pollWarn: h.problems.some((p) => p.area === 'polling'), pause, paused: limits.length > 0, pauseTitle,
        backup, backupWarn: !!(b.enabled && b.supported && (b.overdue || b.lastError)) };
    },
    healthAreaTab(area: string): string { return ({ queue: 'queue', polling: 'settings', backups: 'settings', rules: 'integrations', alerts: 'alerts', metadata: 'inbox' } as Record<string, string>)[area] || ''; },
    healthAreaLabel(area: string): string { return ({ queue: 'Queue', polling: 'Settings', backups: 'Settings', rules: 'Sync rules', alerts: 'Notifications', metadata: 'Inbox' } as Record<string, string>)[area] || ''; },
    openHealthArea(area: string): void {
      const target = this.healthAreaTab(area);
      // A queue problem is about failed jobs when there are any, otherwise about pending jobs waiting too long.
      if (area === 'queue') {
        const status = this.health && this.health.queue.failed > 0 ? 'FAILED' : 'PENDING';
        if (this.tab === 'queue') this.setQueueStatus(status);
        else this.queueStatus = status;
      }
      if (target) this.tab = target;
      document.getElementById('health-popover')?.hidePopover();
    },
  } satisfies ThisType<App>;
}
