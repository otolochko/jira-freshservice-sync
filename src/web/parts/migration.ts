import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { MigrationItem, MigrationItemDiagnostic, MigrationItemsPage, MigrationTask, ReconcileResponse } from '../dto.js';
import { plural, type ConfirmRequest } from './confirm.js';
import type { TimeZoneMode } from './format.js';
import { saveAsFile } from './traces.js';

/** GET /api/migration/tasks lists only the newest 50 tasks and older unfinished ones (`getAllMigrationTasks`); a clear removes every finished one. */
const MIGRATION_TASK_LIST_LIMIT = 50;

/** Records of one page of a task's record list. */
const MIGRATION_ITEMS_PAGE = 100;

/** A tab of the record list in the details dialog. */
type MigrationItemsTab = 'ALL' | MigrationItem['status'];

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

/**
 * The question before the listed records of a migration with a typed query are synced later on: they are not checked
 * against that query again. Null when there is nothing to ask.
 */
function listedRecordsQuestion(task: MigrationTask | undefined, title: string, confirmLabel: string): ConfirmRequest | null {
  if (!task?.query || !task.listed) return null;
  return {
    title,
    message: 'Sync the records this migration listed earlier?',
    details: [
      'Query: ' + task.query,
      'A record that no longer matches the query is synced too; only the filters of the rule are checked again',
      'To migrate what the query matches now, start a new migration'
    ],
    confirmLabel
  };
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
    // The record list of a task with `itemsStored`, loaded page by page; its tab and search are the two fields above.
    migrationItems: [] as MigrationItem[],
    migrationItemsNextAfter: null as number | null,
    migrationItemsLoading: false,
    migrationItemsRefreshing: false,
    /** Whether "Load more" added pages: the poll then leaves the list alone. */
    migrationItemsExtended: false,
    migrationItemsError: '',
    // Bumped by every open, tab, search and request, so a late answer of an earlier one is dropped.
    migrationItemsSeq: 0,
    migrationItemsTimer: null as number | null,
    migrationExporting: false,
    /** The tasks whose pause, resume, retry or cancel request runs, by id. */
    migrationBusyTasks: {} as Record<string, boolean>,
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
     * Whether a migration is queued, running, pausing or cancelling, in the list or in the open details dialog; only then does the
     * 4-second poll reload the list (entering the tab, a return to the browser tab and the actions load it too).
     */
    get migrationInProgress(): boolean {
      const inProgress = (task: MigrationTask | null) => task?.status === 'QUEUED' || this.isMigrationTaskActive(task);
      return this.migrationTasks.some(task => inProgress(task)) || (this.migrationDetailsModalOpen && inProgress(this.selectedMigrationTask));
    },

    /**
     * Whether a task has not stopped yet: RUNNING, or PAUSING or CANCELLING while its current item finishes (JFSHD-152).
     * The server refuses to delete any of them (409), so Delete is hidden for all three.
     */
    isMigrationTaskActive(task: Partial<MigrationTask> | null): boolean {
      return task?.status === 'RUNNING' || task?.status === 'PAUSING' || task?.status === 'CANCELLING';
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

    /** The records of a task in scope, as `~N` while they are still being listed (until then the total is the source's estimate). */
    migrationTotal(task: Partial<MigrationTask>): string {
      return (task.itemsStored && !task.listed ? '~' : '') + (task.totalItems || 0);
    },

    /** Why a running migration makes no progress: it waits for maintenance; '' otherwise. */
    migrationWaitText(task: Partial<MigrationTask>): string {
      return task.status === 'RUNNING' && task.maintenance ? 'Waits for maintenance: ' + task.maintenance.detail : '';
    },

    /** Whether a run is still listing its records, so that there is no progress to draw yet. */
    migrationListing(task: MigrationTask): boolean {
      return Boolean(task.itemsStored) && !task.listed && task.status === 'RUNNING';
    },

    /** The records of a task that have no outcome yet. */
    migrationItemsLeft(task: Partial<MigrationTask>): number {
      return Math.max(0, (task.totalItems || 0) - (task.processedItems || 0));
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
        const previous = this.selectedMigrationTask;
        const updated = previous && this.migrationTasks.find(t => t.id === previous.id);
        if (updated) {
          this.selectedMigrationTask = updated;
          // While the run goes on, and once when it stops, the record list in the open dialog has news. The last one is
          // read in any case: nothing would replace an extended list, or an answer still on its way, later.
          if (this.migrationDetailsModalOpen && this.isMigrationTaskActive(updated)) void this.fetchMigrationItems('refresh');
          else if (this.migrationDetailsModalOpen && this.isMigrationTaskActive(previous)) void this.fetchMigrationItems('first');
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
      this.showMigrationItems(defaultTab);
    },

    /** Switches the record list to a tab; with `itemsStored` it loads that tab's first page from the server. */
    showMigrationItems(tab: string): void {
      this.migrationDiagnosticTab = tab;
      clearTimeout(this.migrationItemsTimer ?? undefined);
      this.migrationItemsSeq++;
      this.migrationItems = [];
      this.migrationItemsNextAfter = null;
      this.migrationItemsLoading = false;
      this.migrationItemsExtended = false;
      this.migrationItemsError = '';
      void this.fetchMigrationItems('first');
    },

    /** The search box of the record list: the server searches, once the typing pauses. A task without an item list filters in place. */
    searchMigrationItems(): void {
      if (!this.selectedMigrationTask?.itemsStored) return;
      clearTimeout(this.migrationItemsTimer ?? undefined);
      // The answer for the earlier text is dropped at once, and "Load more" waits for the new list.
      this.migrationItemsSeq++;
      this.migrationItemsNextAfter = null;
      this.migrationItemsExtended = false;
      this.migrationItemsLoading = true;
      this.migrationItemsTimer = setTimeout(() => {
        this.migrationItemsTimer = null;
        void this.fetchMigrationItems('first');
      }, 300);
    },

    /**
     * Loads the record list of the task in the details dialog for its tab and search: the `first` page, one `more`, or a
     * `refresh` of the first page by the poll, which keeps the shown list until the answer, reports no failure and does
     * nothing once more pages are loaded.
     */
    async fetchMigrationItems(mode: 'first' | 'more' | 'refresh'): Promise<void> {
      const task = this.selectedMigrationTask;
      if (!task?.itemsStored) return;
      if (mode === 'refresh' && (this.migrationItemsLoading || this.migrationItemsRefreshing || this.migrationItemsExtended)) return;
      if (mode === 'more' && (this.migrationItemsLoading || this.migrationItemsNextAfter === null)) return;
      const seq = ++this.migrationItemsSeq;
      const current = () => seq === this.migrationItemsSeq && this.migrationDetailsModalOpen && this.selectedMigrationTask?.id === task.id;
      if (mode === 'refresh') this.migrationItemsRefreshing = true;
      else {
        this.migrationItemsLoading = true;
        this.migrationItemsError = '';
      }
      const search = this.migrationDiagnosticSearch.trim();
      const url = '/api/migration/tasks/' + encodeURIComponent(task.id) + '/items?limit=' + MIGRATION_ITEMS_PAGE
        + (this.migrationDiagnosticTab === 'ALL' ? '' : '&status=' + this.migrationDiagnosticTab)
        + (search ? '&q=' + encodeURIComponent(search) : '')
        + (mode === 'more' ? '&after=' + this.migrationItemsNextAfter : '');
      try {
        const res = await api.request(url);
        const data: MigrationItemsPage & { error?: string } = await res.json().catch(() => ({}));
        if (!current()) return;
        if (!res.ok) throw new Error(data.error || 'Failed to load the records');
        this.migrationItems = mode === 'more' ? this.migrationItems.concat(data.items) : data.items;
        this.migrationItemsNextAfter = data.nextAfter;
        this.migrationItemsExtended = mode === 'more';
        this.migrationItemsError = '';
      } catch (e) {
        if (!current() || mode === 'refresh') return;
        if (mode === 'first') this.migrationItems = [];
        this.migrationItemsError = (e as Error).message;
      } finally {
        if (mode === 'refresh') this.migrationItemsRefreshing = false;
        else if (seq === this.migrationItemsSeq) this.migrationItemsLoading = false;
      }
    },

    /** The records the details dialog lists: the loaded pages of the item list, else the filtered diagnostics. */
    shownMigrationItems(): Array<MigrationItem | MigrationItemDiagnostic> {
      return this.migrationTask.itemsStored ? this.migrationItems : this.filteredMigrationDiagnostics();
    },

    /** The count on a tab of the record list: from the task's counters with an item list, else of the diagnostics. */
    migrationTabCount(tab: MigrationItemsTab): number | string {
      const task = this.migrationTask;
      if (!task.itemsStored) return tab === 'ALL' ? this.migrationTaskDiagnostics.length : this.migrationDiagnosticCount(tab as MigrationItemDiagnostic['status']);
      if (tab === 'ALL') return this.migrationTotal(task);
      if (tab === 'SYNCED') return task.successItems || 0;
      if (tab === 'SKIPPED') return this.migrationSkippedItems(task);
      if (tab === 'FAILED') return task.failedItems || 0;
      return (task.listed ? '' : '~') + this.migrationItemsLeft(task);
    },

    /** The badge text of a listed record; a reconcile task words its outcomes as links. */
    migrationItemLabel(status: MigrationItem['status']): string {
      if (status === 'PENDING') return 'NOT SYNCED YET';
      return this.migrationTask.kind === 'RECONCILE' ? { SYNCED: 'Linked', SKIPPED: 'Skipped', FAILED: 'Needs review' }[status] : status;
    },

    /** What the record list says instead of records, or under them after a failed "Load more"; '' otherwise. */
    get migrationItemsNotice(): string {
      const task = this.migrationTask;
      const none = 'No items match the current tab or search criteria.';
      if (!task.itemsStored) return this.filteredMigrationDiagnostics().length ? '' : none;
      if (this.migrationItemsError) return this.migrationItemsError;
      if (this.migrationItems.length) return '';
      if (this.migrationItemsLoading) return 'Loading records…';
      // Retention removes the records of a finished task only: an empty answer where the counters say there are some.
      const tab = this.migrationDiagnosticTab;
      const counted = tab === 'ALL' ? (task.listed ? task.totalItems : task.processedItems)
        : tab === 'PENDING' ? task.listed && this.migrationItemsLeft(task)
          : tab === 'SYNCED' ? task.successItems : tab === 'SKIPPED' ? this.migrationSkippedItems(task) : task.failedItems;
      const finished = task.status === 'COMPLETED' || task.status === 'FAILED' || task.status === 'CANCELLED';
      return finished && counted && !this.migrationDiagnosticSearch.trim() ? 'The record list was removed by log retention; the counters stay.' : none;
    },

    /** Downloads every record of the task in the details dialog, also those not synced yet, as CSV. */
    async exportMigrationItems(): Promise<void> {
      const id = this.selectedMigrationTask?.id;
      if (!id || this.migrationExporting) return;
      this.migrationExporting = true;
      try {
        const res = await api.request('/api/migration/tasks/' + encodeURIComponent(id) + '/export');
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Export failed');
        await saveAsFile(res, 'migration-' + id + '.csv');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.migrationExporting = false;
      }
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
              : (task.itemsStored && !task.listed ? '~' : '') + plural(task.totalItems, 'item') + ': ' + task.successItems + ' succeeded, ' + task.failedItems + ' failed'
          ] : []),
          reconcile ? 'Only the history entry is removed; the links it made and its Activity log entries stay'
            : 'Only the history entry is removed; the synced pairs and the records the migration created stay',
          ...(task?.resumable || task?.retryableItems ? ['It can no longer be resumed or retried'] : [])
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
      const removed = this.migrationTasks.filter(t => t.status === 'COMPLETED' || t.status === 'FAILED' || t.status === 'CANCELLED');
      const unfinished = removed.filter(t => t.resumable || t.retryableItems).length;
      // A full list can leave out older finished tasks, which the clear removes as well.
      const atLeast = this.migrationTasks.length >= MIGRATION_TASK_LIST_LIMIT ? 'at least ' : '';
      if (!await this.askConfirm({
        title: 'Clear migration history',
        message: 'Clear all finished, failed and cancelled migration tasks?',
        details: [
          'Removed: ' + atLeast + plural(removed.length, 'migration task') + ' (completed, failed or cancelled)',
          ...(unfinished ? [unfinished + ' of them can still be resumed or retried, but not after this'] : []),
          'Kept: queued, running, paused and cancelling tasks, the synced pairs and the records the migrations created'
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

    /**
     * One action of a task in the history: a refusal shows the server's text, and the list reloads either way. The task's
     * buttons are disabled until then.
     */
    async migrationTaskAction(id: string, action: 'pause' | 'resume' | 'retry-failed' | 'cancel', done: string, failed: string): Promise<void> {
      if (this.migrationBusyTasks[id]) return;
      this.migrationBusyTasks[id] = true;
      try {
        const res = await api.request('/api/migration/' + action + '/' + encodeURIComponent(id), { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || failed);
        this.notify(done);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchMigrationTasks();
      delete this.migrationBusyTasks[id];
    },

    async pauseMigration(id: string): Promise<void> {
      await this.migrationTaskAction(id, 'pause', 'Migration pause requested', 'Failed to pause the migration');
    },

    async resumeMigration(id: string): Promise<void> {
      const question = listedRecordsQuestion(this.migrationTasks.find(t => t.id === id), 'Resume migration', 'Resume');
      if (question && !await this.askConfirm(question)) return;
      await this.migrationTaskAction(id, 'resume', 'Migration resumed', 'Failed to resume the migration');
    },

    async retryFailedMigration(id: string): Promise<void> {
      const question = listedRecordsQuestion(this.migrationTasks.find(t => t.id === id), 'Retry failed records', 'Retry');
      if (question && !await this.askConfirm(question)) return;
      await this.migrationTaskAction(id, 'retry-failed', 'Retrying the failed records', 'Failed to retry the failed records');
    },

    async cancelMigration(id: string): Promise<void> {
      await this.migrationTaskAction(id, 'cancel', 'Migration job cancellation requested', 'Failed to cancel migration job');
    },
  } satisfies ThisType<App>;
}
