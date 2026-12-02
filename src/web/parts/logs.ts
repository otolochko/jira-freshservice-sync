import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { SyncLog, SyncLogRun, SyncLogStatus } from '../dto.js';

export type LogView = 'timeline' | 'tickets';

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
}

/** Audit logs: runs grouped by ticket pair, filters, search and older pages (GET /api/logs/runs). */
export function logsPart(api: ApiClient) {
  return {
    logRuns: [] as SyncLogRun[],
    logsExhausted: false,
    expandedRuns: {} as Record<string, boolean>,
    expandedPairs: {} as Record<string, boolean>,
    logView: (() => { try { return localStorage.getItem('syncHub.logView') === 'timeline' ? 'timeline' : 'tickets'; } catch (_e) { return 'tickets'; } })() as LogView,
    logFilter: 'ALL',
    logSearch: '',

    // A run is one processed record; the search also looks inside its entries.
    get filteredRuns(): SyncLogRun[] {
      const q = this.logSearch.trim().toLowerCase();
      const matches = (item: SyncLogRun | SyncLog) => (item.jiraKey || '').toLowerCase().includes(q) || String(item.freshId || '').includes(q)
        || (item.message || '').toLowerCase().includes(q) || (item.error || '').toLowerCase().includes(q);
      return this.logRuns.filter(run => {
        if (this.logFilter !== 'ALL' && run.status !== this.logFilter) return false;
        return !q || matches(run) || run.entries.some(matches);
      });
    },

    // The filtered runs grouped by ticket pair, most recent pair first. Runs of a pair that repeat the
    // previous outcome of their direction collapse into one item: a sweep alternates between the two
    // directions, so the same failure and the same "no changes" would otherwise interleave forever.
    get groupedRuns(): LogPair[] {
      const runs = this.filteredRuns;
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
          pair = { id, jiraKey: '', freshId: null, status: run.status, endedAt: run.endedAt, message: run.message, error: run.error, total: 0, failed: 0, items: [], streaks: {} };
          pairs.set(id, pair);
        }
        pair.jiraKey = pair.jiraKey || ref.jiraKey;
        pair.freshId = pair.freshId || run.freshId || null;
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

    setLogView(view: LogView): void {
      this.logView = view;
      try { localStorage.setItem('syncHub.logView', view); } catch (_e) { /* storage unavailable */ }
    },

    togglePair(pairId: string): void {
      this.expandedPairs[pairId] = !this.expandedPairs[pairId];
    },

    toggleRun(runId: string): void {
      this.expandedRuns[runId] = !this.expandedRuns[runId];
    },

    runMeta(run: SyncLogRun): string {
      const entries = run.entries.length === 1 ? '1 entry' : run.entries.length + ' entries';
      return run.attempts > 1 ? entries + ' · ' + run.attempts + ' attempts' : entries;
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

    async fetchLogs(): Promise<void> {
      try {
        const res = await api.request('/api/logs/runs?limit=200');
        if (!res.ok) return;
        const runs: SyncLogRun[] = (await res.json()).runs || [];
        const latest = new Set(runs.map(run => run.runId));
        // Runs loaded with "Load older" stay while the newest page still connects to them;
        // without an overlap there would be a gap, so the list restarts from the newest page.
        const overlaps = this.logRuns.some(run => latest.has(run.runId));
        this.logRuns = overlaps ? runs.concat(this.logRuns.filter(run => !latest.has(run.runId))) : runs;
        if (!overlaps) this.logsExhausted = runs.length < 200;
      } catch (e) {
        console.error('Failed to load logs', e);
      }
    },

    async loadOlderLogs(): Promise<void> {
      try {
        const res = await api.request('/api/logs/runs?limit=200&offset=' + this.logRuns.length);
        if (!res.ok) return;
        const runs: SyncLogRun[] = (await res.json()).runs || [];
        const known = new Set(this.logRuns.map(run => run.runId));
        this.logRuns = this.logRuns.concat(runs.filter(run => !known.has(run.runId)));
        this.logsExhausted = runs.length < 200;
      } catch (e) {
        console.error('Failed to load older logs', e);
      }
    },
  } satisfies ThisType<App>;
}
