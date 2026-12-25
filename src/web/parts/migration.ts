import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { MigrationItemDiagnostic, MigrationTask, ReconcileResponse } from '../dto.js';
import { plural } from './confirm.js';
import type { TimeZoneMode } from './format.js';

/** GET /api/migration/tasks lists only the newest 50 tasks (`getAllMigrationTasks`); a clear removes every finished one. */
const MIGRATION_TASK_LIST_LIMIT = 50;

/**
 * The ISO instant of a `datetime-local` value (`YYYY-MM-DDTHH:MM[:SS]`), read in the zone the dashboard shows dates in
 * (the Local/UTC switch), so a backup time read off the dashboard means the same instant; null when it is not one.
 */
function sinceInstant(value: string, zone: TimeZoneMode): string | null {
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?$/.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(part => Number(part || 0));
  const time = zone === 'utc' ? Date.UTC(year, month - 1, day, hour, minute, second) : new Date(year, month - 1, day, hour, minute, second).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** The Bulk migration tab: dry runs, migration jobs, link reconciles after a restore, their details and history. */
export function migrationPart(api: ApiClient) {
  return {
    migrationTasks: [] as MigrationTask[],
    migrationDetailsModalOpen: false,
    selectedMigrationTask: null as MigrationTask | null,
    migrationErrorSearch: '',
    migrationDiagnosticTab: 'ALL',
    migrationDiagnosticSearch: '',
    dryRunResult: null as ({ total: number } & Record<string, unknown>) | null,
    isDryRunning: false,
    isMigrating: false,
    isReconciling: false,

    migrationForm: {
      integrationId: '',
      direction: 'JIRA_TO_FRESH',
      query: ''
    } as { integrationId: string; direction: string; query: string },

    /** Whether the form reads tickets from Freshdesk, whose listing and search stop at a cap (docs/migration.md): the form then names the caps. */
    get migrationReadsFreshdesk(): boolean {
      const rule = this.integrations.find(i => i.id === this.migrationForm.integrationId);
      return this.migrationForm.direction === 'FRESH_TO_JIRA' && this.connectionById(rule?.freshConnectionId)?.config?.platform === 'freshdesk';
    },

    /** The "Reconcile links after a restore" card: no rule is chosen until the operator picks one; `since` is optional. */
    reconcileForm: {
      integrationId: '',
      since: ''
    } as { integrationId: string; since: string },

    /** Why the chosen rule cannot be reconciled, '' when it can: a reconcile runs only on a disabled rule (JFSHD-134). */
    get reconcileBlocked(): string {
      const rule = this.integrations.find(i => i.id === this.reconcileForm.integrationId);
      if (!rule) return 'Select a rule';
      return rule.enabled ? 'Disable the rule first' : '';
    },

    /**
     * Whether a migration is queued, running or cancelling, in the list or in the open details dialog; only then does the
     * 4-second poll reload the list (entering the tab, a return to the browser tab and the actions load it too).
     */
    get migrationInProgress(): boolean {
      const inProgress = (task: MigrationTask | null) => task?.status === 'QUEUED' || this.isMigrationTaskActive(task);
      return this.migrationTasks.some(task => inProgress(task)) || (this.migrationDetailsModalOpen && inProgress(this.selectedMigrationTask));
    },

    /**
     * Whether a task has not stopped yet: RUNNING, or CANCELLING while its current item finishes (JFSHD-152). The server
     * refuses to delete either (409), so Delete is hidden for both; Cancel stays RUNNING-only.
     */
    isMigrationTaskActive(task: Partial<MigrationTask> | null): boolean {
      return task?.status === 'RUNNING' || task?.status === 'CANCELLING';
    },

    /** The task of the details dialog, or an empty object before one is chosen, so the markup reads its members plainly. */
    get migrationTask(): Partial<MigrationTask> {
      return this.selectedMigrationTask || {};
    },

    /** The errors of the task in the details dialog, empty when it has none or no task is chosen. */
    get migrationTaskErrors(): string[] {
      return this.selectedMigrationTask?.errors || [];
    },

    /** The per-item diagnostics of the task in the details dialog, empty when it has none or no task is chosen. */
    get migrationTaskDiagnostics(): MigrationItemDiagnostic[] {
      return this.selectedMigrationTask?.diagnostics || [];
    },

    /** Whether the history lists a task that `POST /api/migration/clear` removes: completed, failed or cancelled (the Clear Finished button). */
    get hasFinishedMigrationTasks(): boolean {
      return this.migrationTasks.some(t => t.status === 'COMPLETED' || t.status === 'FAILED' || t.status === 'CANCELLED');
    },

    /** The items of a task neither succeeded nor failed, never below 0; a missing count reads as 0. */
    migrationSkippedItems(task: Partial<MigrationTask>): number {
      return Math.max(0, (task.processedItems || 0) - (task.successItems || 0) - (task.failedItems || 0));
    },

    /** The progress bar width of a task in percent: processed of total, capped at 100; with no total, 100 once any item ran. */
    migrationProgress(task: MigrationTask): number {
      if (task.totalItems > 0) return Math.min(100, task.processedItems / task.totalItems * 100);
      return task.processedItems > 0 ? 100 : 0;
    },

    async runMigrationDryRun(): Promise<void> {
      if (!this.migrationForm.integrationId) {
        this.notify('Please select an integration rule first', 'error');
        return;
      }
      this.isDryRunning = true;
      try {
        const res = await api.request('/api/migration/dry-run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.migrationForm)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Dry run inspection failed');
        this.dryRunResult = data;
        this.notify(`Dry run found ${data.total} records ready for migration`);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.isDryRunning = false;
      }
    },

    async startMigration(): Promise<void> {
      if (!this.migrationForm.integrationId) {
        this.notify('Please select an integration rule first', 'error');
        return;
      }
      this.isMigrating = true;
      try {
        const res = await api.request('/api/migration/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.migrationForm)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to start migration');
        this.notify('Migration job scheduled and running!');
        await this.fetchMigrationTasks();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.isMigrating = false;
      }
    },

    /**
     * Reconcile links after a restore (JFSHD-134): asks first, then starts a background task that links the pairs of the
     * chosen disabled rule proven on both records, writing nothing to Jira or Freshworks. `since` is read in the zone the
     * dashboard shows dates in; left empty, the server starts at the rule's oldest polling checkpoint. A refusal shows
     * the server's text; a start reloads the task list, which the poll then follows while the task runs.
     */
    async startReconcile(): Promise<void> {
      if (this.isReconciling) return;
      const rule = this.integrations.find(i => i.id === this.reconcileForm.integrationId);
      if (!rule || rule.enabled) {
        this.notify(this.reconcileBlocked, 'error');
        return;
      }
      const sinceText = this.reconcileForm.since.trim();
      const since = sinceText ? sinceInstant(sinceText, this.timeZone) : null;
      if (sinceText && !since) {
        this.notify('Since must be a date and time', 'error');
        return;
      }
      if (!await this.askConfirm({
        title: 'Reconcile links',
        message: 'Reconcile the links of ' + rule.name + '?',
        details: [
          'Links only the pairs proven on both records, by the pairing comments or by the cross-reference fields',
          'Writes nothing to Jira or Freshworks: what both records hold now is recorded as synced, nothing is copied',
          // The exact instant sent, to compare with a backup file name or a failed task's since= (both UTC).
          since ? 'Checks the records updated since ' + this.formatDate(since) + ' (' + since + ')'
            : 'Checks the records updated since 5 minutes before the rule\'s oldest polling checkpoint',
          'Results per record go to Activity logs; the rule cannot be enabled until the task ends'
        ],
        confirmLabel: 'Reconcile links'
      })) return;
      this.isReconciling = true;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/reconcile-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(since ? { since } : {})
        });
        const data: ReconcileResponse = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to start the link reconcile');
        this.notify('Link reconcile started for ' + rule.name + '; results go to Activity logs');
        await this.fetchMigrationTasks();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.isReconciling = false;
      }
    },

    async fetchMigrationTasks(): Promise<void> {
      try {
        const res = await api.request('/api/migration/tasks');
        if (!res.ok) return;
        const data = await res.json();
        this.migrationTasks = data.tasks || [];
        if (this.selectedMigrationTask) {
          const updated = this.migrationTasks.find(t => t.id === this.selectedMigrationTask!.id);
          if (updated) this.selectedMigrationTask = updated;
        }
      } catch (e) {
        console.error('Failed to load migration tasks', e);
      }
    },

    openMigrationDetails(task: MigrationTask, defaultTab = 'ALL'): void {
      this.selectedMigrationTask = task;
      this.migrationDiagnosticTab = defaultTab;
      this.migrationDiagnosticSearch = '';
      this.migrationErrorSearch = '';
      this.migrationDetailsModalOpen = true;
    },

    filteredMigrationDiagnostics(): MigrationItemDiagnostic[] {
      if (!this.selectedMigrationTask || !this.selectedMigrationTask.diagnostics) return [];
      const tab = this.migrationDiagnosticTab;
      const search = (this.migrationDiagnosticSearch || '').trim().toLowerCase();
      return this.selectedMigrationTask.diagnostics.filter(d => {
        if (tab !== 'ALL' && d.status !== tab) return false;
        if (search) {
          const matchesKey = d.itemKey && d.itemKey.toLowerCase().includes(search);
          const matchesReason = d.reason && d.reason.toLowerCase().includes(search);
          if (!matchesKey && !matchesReason) return false;
        }
        return true;
      });
    },

    /** How many diagnostics of the task in the details dialog have the given status. */
    migrationDiagnosticCount(status: MigrationItemDiagnostic['status']): number {
      return this.migrationTaskDiagnostics.filter(d => d.status === status).length;
    },

    /** The errors of the task in the details dialog that contain the error filter text, case-insensitively; all without one. */
    filteredMigrationErrors(): string[] {
      const search = this.migrationErrorSearch;
      return this.migrationTaskErrors.filter(e => !search || e.toLowerCase().includes(search.toLowerCase()));
    },

    /** Copies the per-item diagnostics of the task in the details dialog as indented JSON. */
    copyMigrationDiagnostics(): void {
      void this.copyToClipboard(JSON.stringify(this.migrationTaskDiagnostics, null, 2), 'Item diagnostics copied!');
    },

    async deleteMigrationTask(id: string): Promise<void> {
      if (!id) return;
      const task = this.migrationTasks.find(t => t.id === id) || (this.selectedMigrationTask?.id === id ? this.selectedMigrationTask : null);
      // A link reconcile creates no records: it only links pairs, and those links stay.
      const reconcile = task?.kind === 'RECONCILE';
      if (!await this.askConfirm({
        title: reconcile ? 'Delete reconcile task' : 'Delete migration task',
        message: reconcile ? 'Are you sure you want to delete this link reconcile task from history?' : 'Are you sure you want to delete this migration task from history?',
        details: [
          ...(task ? [
            this.getIntegrationName(task.integrationId) + ' · ' + this.directionLabel(task.direction) + ' · ' + this.statusLabel(task.status),
            reconcile ? plural(task.totalItems, 'record') + ' examined: ' + task.successItems + ' linked, ' + task.failedItems + ' need review'
              : plural(task.totalItems, 'item') + ': ' + task.successItems + ' succeeded, ' + task.failedItems + ' failed'
          ] : []),
          reconcile ? 'Only the history entry is removed; the links it made and its Activity log entries stay'
            : 'Only the history entry is removed; the synced pairs and the records the migration created stay'
        ],
        confirmLabel: 'Delete task',
        tone: 'danger'
      })) return;
      try {
        const res = await api.request('/api/migration/tasks/' + id, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete migration task');
        this.notify(reconcile ? 'Reconcile task removed from history' : 'Migration task removed from history');
        if (this.selectedMigrationTask?.id === id) {
          this.migrationDetailsModalOpen = false;
        }
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchMigrationTasks();
    },

    async clearMigrationHistory(): Promise<void> {
      const finished = this.migrationTasks.filter(t => t.status === 'COMPLETED' || t.status === 'FAILED' || t.status === 'CANCELLED').length;
      // A full list can leave out older finished tasks, which the clear removes as well.
      const atLeast = this.migrationTasks.length >= MIGRATION_TASK_LIST_LIMIT ? 'at least ' : '';
      if (!await this.askConfirm({
        title: 'Clear migration history',
        message: 'Clear all finished, failed and cancelled migration tasks?',
        details: [
          'Removed: ' + atLeast + plural(finished, 'migration task') + ' (completed, failed or cancelled)',
          'Kept: queued, running and cancelling tasks, the synced pairs and the records the migrations created'
        ],
        confirmLabel: 'Clear history',
        tone: 'danger'
      })) return;
      try {
        const res = await api.request('/api/migration/clear', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to clear migration history');
        this.notify(`Cleared ${data.cleared || 0} migration tasks`);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchMigrationTasks();
    },

    loadMigrationTaskIntoForm(task: MigrationTask | null): void {
      // A reconcile task has no migration settings: its direction is the rule's and its query a window start.
      if (!task || task.kind === 'RECONCILE') return;
      this.migrationForm.integrationId = task.integrationId;
      this.migrationForm.direction = task.direction;
      this.migrationForm.query = task.query || '';
      this.migrationDetailsModalOpen = false;
      this.notify('Loaded migration task settings into launcher', 'info');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },

    async cancelMigration(id: string): Promise<void> {
      try {
        const res = await api.request('/api/migration/cancel/' + id, { method: 'POST' });
        if (!res.ok) throw new Error('Failed to cancel migration job');
        this.notify('Migration job cancellation requested');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchMigrationTasks();
    },
  } satisfies ThisType<App>;
}
