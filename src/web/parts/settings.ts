import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { BackupStatus, HealthPollingRow, LinkedSweepStatus, PollingCoverage, SettingSource, TraceRetentionConfig, TraceStoreStatus } from '../dto.js';
import { plural } from './confirm.js';

/** The trace retention fields: the limits the server accepts, the label of the field and the environment variable behind it. */
const TRACE_RETENTION_FIELDS = {
  traceHours: { min: 1, max: 168, label: 'Keep traces for (hours)', env: 'TRACE_RETENTION_HOURS' },
  failedTraceDays: { min: 1, max: 30, label: 'Keep traces of failed executions for (days)', env: 'TRACE_FAILED_RETENTION_DAYS' },
  maxMb: { min: 100, max: 102400, label: 'Trace storage limit (MB)', env: 'TRACE_MAX_MB' },
} as const;
type TraceRetentionKey = keyof typeof TRACE_RETENTION_FIELDS;

/** The Settings tab: maintenance pause (the windows are maintenanceWindows.ts), scheduled-sync status, log and debug trace retention and database backups. */
export function settingsPart(api: ApiClient) {
  return {
    retentionForm: { logsDays: 30, source: 'default' } as { logsDays: number; source: string },
    isSavingRetention: false,
    traceRetentionForm: { traceHours: 24, failedTraceDays: 7, maxMb: 1024, sources: { traceHours: 'default', failedTraceDays: 'default', maxMb: 'default' } } as TraceRetentionConfig,
    /** The trace store as the server reports it; null while unknown or when this process has no trace store. */
    traceStoreStatus: null as TraceStoreStatus | null,
    isSavingTraceRetention: false,
    backupState: { config: { enabled: true, intervalHours: 24, keep: 7 }, supported: true, downloadAllowed: false, directory: '', running: false, lastError: null, backups: [] } as BackupStatus,
    backupForm: { enabled: true, intervalHours: 24, keep: 7 },
    isSavingBackup: false,
    isCreatingBackup: false,
    maintenanceBusy: false,

    /** The heading of a polling row of the health report: the rule's name (its id when it has none) and the direction. */
    pollingRowTitle(row: HealthPollingRow): string {
      return (row.name || row.integrationId) + ' · ' + this.directionLabel(row.direction);
    },

    /** The badge text of a direction's coverage. */
    pollingCoverageLabel(coverage: PollingCoverage): string {
      return ({
        OFF: 'Not polled', PAUSED: 'Paused', OUTSIDE_SCHEDULE: 'Outside operating hours', FAILED: 'Failed', OVERDUE: 'Overdue',
        RATE_LIMITED: 'Rate limited', INITIAL: 'Waiting for first check', CATCHING_UP: 'Catching up', CURRENT: 'Up to date'
      } as Record<PollingCoverage, string>)[coverage] || coverage;
    },

    /** The badge classes of a direction's coverage: rose failed, amber behind or held, emerald current, slate otherwise. */
    pollingCoverageTone(coverage: PollingCoverage): string {
      if (coverage === 'FAILED') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (coverage === 'OVERDUE' || coverage === 'RATE_LIMITED' || coverage === 'CATCHING_UP') return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
      if (coverage === 'CURRENT') return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
      return 'bg-slate-800 text-slate-300 border-slate-700';
    },

    /** The "Last cycle" line: when the last completed cycle ended and whether it read its whole window. */
    pollingScanText(row: HealthPollingRow): string {
      if (!row.lastCompletedAt) return 'No completed cycle yet';
      const scan = row.lastScan === 'FULL' ? 'full scan'
        : row.lastScan === 'PARTIAL' ? 'partial scan: stopped at a Freshworks page, time or rate limit; the next cycle continues from the checkpoint'
          : 'scan result not recorded yet';
      return 'Last cycle completed ' + this.formatDate(row.lastCompletedAt) + ' · ' + scan;
    },

    /** The checkpoint line: where discovery starts (before the first completed cycle) or how far changes are queued. */
    pollingCheckpointText(row: HealthPollingRow): string {
      if (!row.cursor) return 'Checkpoint: not set yet';
      if (!row.lastCompletedAt) return 'Discovery starts from ' + this.formatDate(row.cursor);
      return 'Changes discovered and queued up to ' + this.formatDate(row.cursor);
    },

    /** One linked-pair check group of a direction: off, never queued, last queued, or deferred until a full scan. */
    pollingSweepText(sweep: LinkedSweepStatus): string {
      if (sweep.state === 'OFF') return 'checks off';
      if (sweep.state === 'NEVER') return 'not queued for a check yet';
      if (sweep.state === 'DONE') return 'last queued for a check ' + this.formatDate(sweep.lastAt);
      return 'deferred until discovery completes a full scan' + (sweep.lastAt ? ' (last queued ' + this.formatDate(sweep.lastAt) + ')' : ' (never queued)');
    },

    async fetchRetentionSettings(): Promise<void> {
      try {
        const res = await api.request('/api/settings/retention');
        const data = await res.json();
        if (res.ok) this.retentionForm = { logsDays: data.logsDays, source: data.source };
      } catch (e) {
        console.error('Failed to load retention settings', e);
      }
    },

    async saveRetentionSettings(): Promise<void> {
      this.isSavingRetention = true;
      try {
        const res = await api.request('/api/settings/retention', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logsDays: Number(this.retentionForm.logsDays) })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save log retention');
        this.retentionForm = { logsDays: data.logsDays, source: data.source };
        this.notify('Log retention saved');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isSavingRetention = false; }
    },

    /** Where a trace retention value comes from: the dashboard, its environment variable or the default. */
    traceRetentionSourceText(key: TraceRetentionKey): string {
      const source: SettingSource = this.traceRetentionForm.sources[key];
      if (source === 'settings') return 'Set in the dashboard';
      return source === 'environment' ? 'From the ' + TRACE_RETENTION_FIELDS[key].env + ' environment variable' : 'Default';
    },

    /** One line about the trace store: off, unknown, or its size, trace count and the last eviction for the size limit. */
    get traceStoreText(): string {
      const status = this.traceStoreStatus;
      if (!status) return 'The trace storage status is not available.';
      if (!status.enabled) return 'Debug traces are off: the trace file could not be opened. Synchronization is not affected.';
      const size = status.sizeBytes === null ? 'unknown size' : this.formatBackupSize(status.sizeBytes);
      const count = status.traceCount === null ? '' : ', ' + status.traceCount + (status.traceCount === 1 ? ' trace' : ' traces');
      const eviction = status.lastEvictionAt ? '. The oldest traces were last evicted ' + this.formatDate(status.lastEvictionAt) + ' to stay under the limit' : '';
      return 'Trace storage is on: ' + size + count + eviction + '.';
    },

    /**
     * Loads the trace retention values and the store status. With `statusOnly` (the status line's Refresh) only the status
     * refreshes and the form stays as it is, so an edit in progress is never overwritten.
     */
    async fetchTraceRetentionSettings(statusOnly = false): Promise<void> {
      try {
        const res = await api.request('/api/settings/trace-retention');
        if (res.status === 401) return;
        const data = await res.json();
        if (!res.ok) return;
        this.traceStoreStatus = data.status ?? null;
        if (!statusOnly) this.applyTraceRetention(data);
      } catch (e) {
        console.error('Failed to load trace retention settings', e);
      }
    },

    /** Takes the three values and their sources of a server answer into the form (a value that is not a number is ignored). */
    applyTraceRetention(data: Partial<TraceRetentionConfig>): void {
      const form = this.traceRetentionForm;
      const sources = { ...form.sources, ...(data.sources || {}) };
      const number = (value: unknown, current: number) => (typeof value === 'number' && Number.isFinite(value) ? value : current);
      this.traceRetentionForm = {
        traceHours: number(data.traceHours, form.traceHours), failedTraceDays: number(data.failedTraceDays, form.failedTraceDays), maxMb: number(data.maxMb, form.maxMb), sources
      };
    },

    /** The first value of the form outside the limits the server accepts, as a sentence; '' when all three are valid. */
    traceRetentionProblem(): string {
      for (const key of Object.keys(TRACE_RETENTION_FIELDS) as TraceRetentionKey[]) {
        const field = TRACE_RETENTION_FIELDS[key];
        const value = Number(this.traceRetentionForm[key]);
        if (!Number.isInteger(value) || value < field.min || value > field.max) return field.label + ' must be a whole number from ' + field.min + ' to ' + field.max + '.';
      }
      return '';
    },

    async saveTraceRetentionSettings(): Promise<void> {
      if (this.isSavingTraceRetention) return;
      const problem = this.traceRetentionProblem();
      if (problem) {
        this.notify(problem, 'error');
        return;
      }
      this.isSavingTraceRetention = true;
      try {
        const form = this.traceRetentionForm;
        const res = await api.request('/api/settings/trace-retention', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ traceHours: Number(form.traceHours), failedTraceDays: Number(form.failedTraceDays), maxMb: Number(form.maxMb) })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save trace retention');
        this.applyTraceRetention(data);
        this.notify('Trace retention saved');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isSavingTraceRetention = false; }
    },

    /** Pauses or resumes sync for maintenance (no confirmation: it is undone with one click), then reloads health for the banner. */
    async setMaintenancePaused(paused: boolean): Promise<void> {
      if (this.maintenanceBusy) return;
      this.maintenanceBusy = true;
      try {
        const res = await api.request('/api/settings/maintenance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paused })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || (paused ? 'Failed to pause sync' : 'Failed to resume sync'));
        await this.fetchHealth();
        // From the windows alone: a health report that could not be read again still shows the pause.
        if (!paused && this.maintenanceWindowsInEffect.some(item => item.connection === null)) this.notify('The pause is lifted; a maintenance window still holds sync', 'info');
        else if (!paused && this.maintenanceHeldRuleCount) this.notify('The pause is lifted; maintenance windows still hold ' + plural(this.maintenanceHeldRuleCount, 'rule'), 'info');
        else this.notify(paused ? 'Sync paused for maintenance' : 'Sync resumed');
        if (this.tab === 'inbox') void this.fetchInbox();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.maintenanceBusy = false; }
    },

    applyBackupState(data: BackupStatus): void {
      this.backupState = { ...data, backups: data.backups || [] };
      this.backupForm = { enabled: data.config.enabled, intervalHours: data.config.intervalHours, keep: data.config.keep };
    },

    formatBackupSize(bytes: number): string {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    },

    async fetchBackupSettings(): Promise<void> {
      try {
        const res = await api.request('/api/settings/backup');
        const data = await res.json();
        if (res.ok) this.applyBackupState(data);
      } catch (e) {
        console.error('Failed to load backup settings', e);
      }
    },

    async saveBackupSettings(): Promise<void> {
      this.isSavingBackup = true;
      try {
        const res = await api.request('/api/settings/backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: !!this.backupForm.enabled,
            intervalHours: Number(this.backupForm.intervalHours),
            keep: Number(this.backupForm.keep)
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save backup settings');
        this.applyBackupState(data);
        this.notify('Backup settings saved');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isSavingBackup = false; }
    },

    async createBackup(): Promise<void> {
      this.isCreatingBackup = true;
      try {
        const res = await api.request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to create backup');
        this.notify('Backup created');
        await this.fetchBackupSettings();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isCreatingBackup = false; }
      if (this.tab === 'inbox') { void this.fetchInbox(); void this.fetchHealth(); }
    },

    async downloadBackup(name: string): Promise<void> {
      try {
        const res = await api.request('/api/backups/' + encodeURIComponent(name) + '/download');
        if (!res.ok) {
          let msg = 'Download failed';
          try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
          throw new Error(msg);
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
    },
  } satisfies ThisType<App>;
}
