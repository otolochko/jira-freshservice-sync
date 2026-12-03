import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { MigrationItemDiagnostic, MigrationTask } from '../dto.js';
import { plural } from './confirm.js';

/** GET /api/migration/tasks lists only the newest 50 tasks (`getAllMigrationTasks`); a clear removes every finished one. */
const MIGRATION_TASK_LIST_LIMIT = 50;

/** The Bulk migration tab: dry runs, migration jobs, their details and history. */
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

    migrationForm: {
      integrationId: '',
      direction: 'JIRA_TO_FRESH',
      query: ''
    } as { integrationId: string; direction: string; query: string },

    /**
     * Whether a migration is queued or running, in the list or in the open details dialog; only then does the
     * 4-second poll reload the list (entering the tab, a return to the browser tab and the actions load it too).
     */
    get migrationInProgress(): boolean {
      const inProgress = (task: MigrationTask | null) => task?.status === 'QUEUED' || task?.status === 'RUNNING';
      return this.migrationTasks.some(task => inProgress(task)) || (this.migrationDetailsModalOpen && inProgress(this.selectedMigrationTask));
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

    async deleteMigrationTask(id: string): Promise<void> {
      if (!id) return;
      const task = this.migrationTasks.find(t => t.id === id) || (this.selectedMigrationTask?.id === id ? this.selectedMigrationTask : null);
      if (!await this.askConfirm({
        title: 'Delete migration task',
        message: 'Are you sure you want to delete this migration task from history?',
        details: [
          ...(task ? [
            this.getIntegrationName(task.integrationId) + ' · ' + this.directionLabel(task.direction) + ' · ' + this.statusLabel(task.status),
            plural(task.totalItems, 'item') + ': ' + task.successItems + ' succeeded, ' + task.failedItems + ' failed'
          ] : []),
          'Only the history entry is removed; the synced pairs and the records the migration created stay'
        ],
        confirmLabel: 'Delete task',
        tone: 'danger'
      })) return;
      try {
        const res = await api.request('/api/migration/tasks/' + id, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete migration task');
        this.notify('Migration task removed from history');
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
          'Kept: queued and running tasks, the synced pairs and the records the migrations created'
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
      if (!task) return;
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
