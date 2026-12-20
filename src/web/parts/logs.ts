import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { SyncLog, SyncLogRun, SyncLogStatus } from '../dto.js';
import { encodeQuery, logFilterQuery, NO_LOG_FILTERS, type LogFilters } from '../urlState.js';

/**
 * The views of the Activity logs tab: sync runs by ticket or as a timeline, the Admin changes (GET /api/audit/admin) or
 * the Debug traces (GET /api/traces).
 */
export type LogView = 'timeline' | 'tickets' | 'admin' | 'traces';

/**
 * The sync view kept in this browser (`syncHub.logView`, only 'timeline' counts). The Admin changes and Debug traces
 * views are never stored: their URLs (`#logs?view=admin`, `#logs?view=traces`) open them.
 */
export function savedLogView(): 'timeline' | 'tickets' {
  try { return localStorage.getItem('syncHub.logView') === 'timeline' ? 'timeline' : 'tickets'; } catch (_e) { return 'tickets'; }
}

/** One item of a ticket pair: a run, or consecutive runs of one direction with the same outcome. */
export interface LogItem {
  run: SyncLogRun;
  runs: SyncLogRun[];
}

/** The runs of one Jira issue / Freshworks ticket pair, most recent first. */
export interface LogPair {
  id: string;
  jiraKey: string;
  freshId: number | null;
  status: SyncLogStatus;
  endedAt: string;
  message: string;
  error?: string;
  total: number;
  failed: number;
  items: LogItem[];
  streaks: Record<string, LogItem>;
  /** The rule of the pair's runs and the browser URLs of its records, taken from the first run that has them. */
  integrationId: string;
  jiraUrl: string | null;
  freshUrl: string | null;
}

const LOG_PAGE_SIZE = 200;
const LOG_SEARCH_DELAY_MS = 300;

/** Audit logs: runs grouped by ticket pair, filters, search and older pages (GET /api/logs/runs). */
export function logsPart(api: ApiClient) {
  return {
    logRuns: [] as SyncLogRun[],
    /** The newest few runs of the dashboard's recent activity: never filtered. */
    recentRuns: [] as SyncLogRun[],
    /** The last load of the recent activity failed: its empty table must not read as an empty log. */
    recentRunsFailed: false,
    logsExhausted: false,
    /** Where "Load older" continues (`nextCursor` of the last page); null when nothing older matches. */
    logsCursor: null as number | null,
    /** The last page came back short although older logs may match: a search scans a bounded slice per request. */
    logsShortPage: false,
    logsLoading: false,
    logsLoadingOlder: false,
    logsExporting: false,
    /** Why the list could not be loaded ('' when it could): an invalid date range or a refused request. */
    logsError: '',
    /** Query string of the filters the list was loaded for, and its generation: an answer for an older one is dropped. */
    logsQuery: '',
    logsSeq: 0,
    logsFetchingQuery: null as string | null,
    logsSearchTimer: null as number | null,
    expandedRuns: {} as Record<string, boolean>,
    expandedPairs: {} as Record<string, boolean>,
    logView: savedLogView() as LogView,
    logFilter: 'ALL',
    /** What is typed in the search box; `logSearchApplied` follows it after a pause and is what the server is asked. */
    logSearch: '',
    logSearchApplied: '',
    logIntegrationId: '',
    logTriggerSource: '',
    logDirection: '',
    logFrom: '',
    logTo: '',

    /** The filters the list is loaded with. */
    get logFilters(): LogFilters {
      return { status: this.logFilter, search: this.logSearchApplied, integrationId: this.logIntegrationId, triggerSource: this.logTriggerSource, direction: this.logDirection, from: this.logFrom, to: this.logTo };
    },

    /** Query string of the filters (empty without any); the one watcher of the filters watches it. */
    get logQuery(): string {
      return logFilterQuery(this.logFilters);
    },

    /** The list is narrowed to a rule that is not among the loaded rules (deleted, or its row cannot be read). */
    get logIntegrationMissing(): boolean {
      return Boolean(this.logIntegrationId) && !(this.integrations || []).some(rule => rule.id === this.logIntegrationId);
    },

    /** From after To: the server would refuse the query (400), so it is not sent. */
    get logsRangeInvalid(): boolean {
      return Boolean(this.logFrom && this.logTo && this.logFrom > this.logTo);
    },

    /** A sync view (by ticket or timeline) is shown: the one that lists runs and has the sync filters, search and export. */
    get logShowsRuns(): boolean {
      return this.logView !== 'admin' && this.logView !== 'traces';
    },

    get logFiltersActive(): boolean {
      return Boolean(this.logQuery || this.logSearch.trim());
    },

    /** "Load older", or "Search older logs" when a page came back short although older logs may match. */
    get logsOlderLabel(): string {
      return this.logsShortPage ? 'Search older logs' : 'Load older';
    },

    get logsSummary(): string {
      if (this.logsError) return this.logsError;
      const count = this.logRuns.length === 1 ? '1 sync' : this.logRuns.length + ' syncs';
      if (!this.logFiltersActive) return 'Loaded the latest ' + count;
      return 'Found ' + count + (this.logsExhausted ? '' : ' so far') + ' matching the filters';
    },

    get logsEmptyText(): string {
      if (this.logsError) return this.logsError;
      if (this.logsCursor !== null) return 'No matches yet: the newest part of the log was searched. Search older logs to keep looking.';
      return this.logFiltersActive ? 'No matching syncs.' : 'No synchronization events recorded yet.';
    },

    // The filtered runs grouped by ticket pair, most recent pair first. Runs of a pair that repeat the
    // previous outcome of their direction collapse into one item: a sweep alternates between the two
    // directions, so the same failure and the same "no changes" would otherwise interleave forever.
    get groupedRuns(): LogPair[] {
      const runs = this.logRuns;
      // A sub-task run carries the sub-task's key with the parent's ticket, so only the ticket identifies its pair.
      const refs = (run: SyncLogRun) => {
        const scope = (run.integrationId || '') + '|';
        const jiraKey = run.action === 'SYNC_SUBTASK' && run.freshId ? '' : (run.jiraKey || '');
        return { scope, jiraKey, fresh: run.freshId ? scope + '#' + run.freshId : '', jira: jiraKey ? scope + jiraKey : '' };
      };
      // A run that knows only the Jira key joins the pair of a run that knows both.
      const ticketOfIssue = new Map<string, string>();
      for (const run of runs) {
        const ref = refs(run);
        if (ref.fresh && ref.jira) ticketOfIssue.set(ref.jira, ref.fresh);
      }
      const pairs = new Map<string, LogPair>();
      for (const run of runs) {
        const ref = refs(run);
        const id = ref.fresh || ticketOfIssue.get(ref.jira) || ref.jira || ref.scope;
        let pair: LogPair | undefined = pairs.get(id);
        if (!pair) {
          pair = { id, jiraKey: '', freshId: null, status: run.status, endedAt: run.endedAt, message: run.message, error: run.error, total: 0, failed: 0, items: [], streaks: {}, integrationId: run.integrationId || '', jiraUrl: null, freshUrl: null };
          pairs.set(id, pair);
        }
        pair.jiraKey = pair.jiraKey || ref.jiraKey;
        pair.freshId = pair.freshId || run.freshId || null;
        // A URL only from a run about the pair's own key and ticket: a sub-task run carries the sub-task's key and URL,
        // which must not end up behind the parent's key.
        if (!pair.jiraUrl && ref.jiraKey && ref.jiraKey === pair.jiraKey) pair.jiraUrl = run.jiraUrl || null;
        if (!pair.freshUrl && run.freshId && run.freshId === pair.freshId) pair.freshUrl = run.freshUrl || null;
        pair.total++;
        if (run.status === 'FAILED') pair.failed++;
        const streak = pair.streaks[run.direction || ''];
        const repeated = streak && (['status', 'action', 'triggerSource', 'message', 'error'] as const)
          .every(field => (streak.run[field] || '') === (run[field] || ''));
        if (repeated) streak.runs.push(run);
        else pair.items.push(pair.streaks[run.direction || ''] = { run, runs: [run] });
      }
      return [...pairs.values()];
    },

    /**
     * Switches the view of the Activity logs tab. A sync view is kept in this browser; the Admin changes and Debug traces
     * views only in the URL, which is rewritten. Switching between sync runs, Admin changes and Debug traces loads the
     * list now shown: none of the lists refreshes while another is shown.
     */
    setLogView(view: LogView): void {
      const previous = this.logView;
      this.logView = view;
      if (view === 'tickets' || view === 'timeline') {
        try { localStorage.setItem('syncHub.logView', view); } catch (_e) { /* storage unavailable */ }
      }
      const list = (name: LogView) => (name === 'admin' || name === 'traces' ? name : 'runs');
      if (list(previous) === list(view)) return;
      this.syncUrl('replace');
      if (this.tab === 'logs') void this.loadLogView();
    },

    /** Loads the list of the view shown: the sync runs, the Admin changes or the Debug traces. */
    loadLogView(): Promise<void> {
      if (this.logView === 'admin') return this.fetchAdminAudit();
      if (this.logView === 'traces') return this.fetchTraces();
      return this.fetchLogs();
    },

    togglePair(pairId: string): void {
      this.expandedPairs[pairId] = !this.expandedPairs[pairId];
    },

    toggleRun(runId: string): void {
      this.expandedRuns[runId] = !this.expandedRuns[runId];
    },

    /** Entries, attempts and, when it was recorded, the rule revision the run used (`rule v3`). */
    runMeta(run: SyncLogRun): string {
      const entries = run.entries.length === 1 ? '1 entry' : run.entries.length + ' entries';
      const meta = run.attempts > 1 ? entries + ' · ' + run.attempts + ' attempts' : entries;
      return run.ruleVersion ? meta + ' · rule v' + run.ruleVersion : meta;
    },

    // An item of a ticket pair: one run, or several consecutive runs with the same outcome.
    itemMeta(item: LogItem): string {
      if (item.runs.length === 1) return this.runMeta(item.run);
      return '×' + item.runs.length + ' · since ' + this.formatDate(item.runs[item.runs.length - 1].endedAt);
    },

    // Entries of every run of the item, oldest first.
    itemEntries(item: LogItem): SyncLog[] {
      return [...item.runs].reverse().flatMap(run => run.entries);
    },

    logStatusClass(status: string): Record<string, boolean> {
      return {
        'status-success': status === 'SUCCESS',
        'status-failed': status === 'FAILED',
        'status-skipped': status === 'SKIPPED'
      };
    },

    /** The URL of a page of runs for a filter query. */
    logsUrl(query: string, page: Record<string, string>): string {
      return '/api/logs/runs?' + encodeQuery(Object.entries(page)) + (query ? '&' + query : '');
    },

    /**
     * Loads the newest page for the current filters. A changed filter query starts a new list (an answer for the old one is
     * dropped); the periodic refresh of the same query keeps runs loaded with "Load older" while the new page connects to them.
     */
    async fetchLogs(): Promise<void> {
      const query = this.logQuery;
      if (query !== this.logsQuery) {
        this.logsQuery = query;
        this.logsSeq++;
        this.logRuns = [];
        this.logsCursor = null;
        this.logsExhausted = false;
        this.logsShortPage = false;
        this.logsLoadingOlder = false;
        this.logsFetchingQuery = null;
        this.logsError = '';
      } else if (this.logsFetchingQuery === query) return;
      if (this.logsRangeInvalid) {
        this.logsError = 'The From date is after the To date: pick a range that ends on or after its first day.';
        this.logsLoading = false;
        return;
      }
      const seq = this.logsSeq;
      this.logsFetchingQuery = query;
      this.logsLoading = true;
      try {
        const res = await api.request(this.logsUrl(query, { limit: String(LOG_PAGE_SIZE) }));
        if (seq !== this.logsSeq || res.status === 401) return;
        if (!res.ok) {
          // Shown in the list rather than as a notice: the 4-second refresh would repeat a notice.
          let reason = 'HTTP ' + res.status;
          try { reason = (await res.json()).error || reason; } catch (_e) { /* not JSON */ }
          if (seq === this.logsSeq) this.logsError = 'The logs could not be loaded: ' + reason + '.';
          return;
        }
        const data = await res.json();
        if (seq !== this.logsSeq) return;
        this.logsError = '';
        const runs: SyncLogRun[] = data.runs || [];
        const cursor: number | null = data.nextCursor ?? null;
        const latest = new Set(runs.map(run => run.runId));
        // Runs loaded with "Load older" stay while the newest page still connects to them; without an overlap there
        // would be a gap, so the list restarts from the newest page. An empty page (a search that found nothing in
        // its slice) is taken only as the first answer for the query: a refresh must not move the cursor of a search
        // continued with "Search older logs" back to the top.
        const overlaps = this.logRuns.some(run => latest.has(run.runId));
        const firstAnswer = !this.logRuns.length && this.logsCursor === null && !this.logsExhausted;
        if (overlaps) this.logRuns = runs.concat(this.logRuns.filter(run => !latest.has(run.runId)));
        else if (runs.length || firstAnswer) {
          this.logRuns = runs;
          this.logsCursor = cursor;
          this.logsExhausted = cursor === null;
          this.logsShortPage = cursor !== null && runs.length < LOG_PAGE_SIZE;
        }
      } catch (e) {
        console.error('Failed to load logs', e);
        if (seq === this.logsSeq) this.logsError = 'The logs could not be loaded: ' + (e as Error).message + '.';
      } finally {
        if (seq === this.logsSeq) {
          this.logsLoading = false;
          this.logsFetchingQuery = null;
        }
      }
    },

    /** Loads the runs below the cursor of the list, for the filters the list was loaded with. */
    async loadOlderLogs(): Promise<void> {
      if (this.logsCursor === null || this.logsLoadingOlder) return;
      const seq = this.logsSeq;
      this.logsLoadingOlder = true;
      try {
        const res = await api.request(this.logsUrl(this.logsQuery, { limit: String(LOG_PAGE_SIZE), cursor: String(this.logsCursor) }));
        if (seq !== this.logsSeq || res.status === 401) return;
        if (!res.ok) {
          let reason = 'HTTP ' + res.status;
          try { reason = (await res.json()).error || reason; } catch (_e) { /* not JSON */ }
          throw new Error(reason);
        }
        const data = await res.json();
        if (seq !== this.logsSeq) return;
        const runs: SyncLogRun[] = data.runs || [];
        const known = new Set(this.logRuns.map(run => run.runId));
        this.logRuns = this.logRuns.concat(runs.filter(run => !known.has(run.runId)));
        this.logsCursor = data.nextCursor ?? null;
        this.logsExhausted = this.logsCursor === null;
        this.logsShortPage = this.logsCursor !== null && runs.length < LOG_PAGE_SIZE;
      } catch (e) {
        console.error('Failed to load older logs', e);
        if (seq === this.logsSeq) this.notify('Older logs could not be loaded: ' + (e as Error).message, 'error');
      } finally {
        if (seq === this.logsSeq) this.logsLoadingOlder = false;
      }
    },

    /** The five newest runs for the dashboard's recent activity, whatever the Audit logs filters are. */
    async fetchRecentRuns(): Promise<void> {
      try {
        const res = await api.request('/api/logs/runs?limit=5');
        if (res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        this.recentRuns = (await res.json()).runs || [];
        this.recentRunsFailed = false;
      } catch (e) {
        console.error('Failed to load recent activity', e);
        this.recentRunsFailed = true;
      }
    },

    /** The search box follows typing after a pause; the other filters apply at once. */
    scheduleLogSearch(): void {
      clearTimeout(this.logsSearchTimer ?? undefined);
      this.logsSearchTimer = null;
      if (this.logSearch.trim() === this.logSearchApplied) return;
      this.logsSearchTimer = setTimeout(() => {
        this.logsSearchTimer = null;
        this.logSearchApplied = this.logSearch.trim();
      }, LOG_SEARCH_DELAY_MS) as unknown as number;
    },

    /** Sets every filter at once, the search without its pause, and shows the sync runs (leaves the Admin changes and Debug traces views). */
    setLogFilters(filters: LogFilters): void {
      if (!this.logShowsRuns) this.logView = savedLogView();
      clearTimeout(this.logsSearchTimer ?? undefined);
      this.logsSearchTimer = null;
      this.logFilter = filters.status;
      this.logSearch = this.logSearchApplied = filters.search;
      this.logIntegrationId = filters.integrationId;
      this.logTriggerSource = filters.triggerSource;
      this.logDirection = filters.direction;
      this.logFrom = filters.from;
      this.logTo = filters.to;
    },

    clearLogFilters(): void {
      this.setLogFilters(NO_LOG_FILTERS);
    },

    /** Downloads the runs that match the filters (at most 10,000) through the API client. */
    async exportLogs(format: 'csv' | 'json'): Promise<void> {
      if (this.logsExporting) return;
      if (this.logsRangeInvalid) {
        this.notify('The From date is after the To date.', 'error');
        return;
      }
      this.logsExporting = true;
      try {
        const query = this.logQuery;
        const res = await api.request('/api/logs/export?format=' + format + (query ? '&' + query : ''));
        if (!res.ok) {
          let msg = 'Export failed';
          try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
          throw new Error(msg);
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = 'sync-audit-logs.' + format;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.logsExporting = false;
      }
    },

    /** Opens the Synced issues page narrowed to the rule of a record and searching it. */
    showLogRecordInLinks(integrationId: string, jiraKey?: string, freshId?: number | null): void {
      const query = jiraKey || (freshId ? '#' + freshId : '');
      if (integrationId && query) this.openLinksForRecord(integrationId, query);
    },

    /** The Jira key that names a run's pair: a sub-task run (with its parent's ticket) carries the sub-task's key instead. */
    logRecordKey(run: SyncLogRun): string {
      return run.action === 'SYNC_SUBTASK' && run.freshId ? '' : (run.jiraKey || '');
    },

    /** Whether the rule of a record is loaded, so its preview can run. */
    canPreviewLogRecord(integrationId?: string, jiraKey?: string, freshId?: number | null): boolean {
      return Boolean(integrationId && (jiraKey || freshId) && (this.integrations || []).some(rule => rule.id === integrationId));
    },
  } satisfies ThisType<App>;
}
