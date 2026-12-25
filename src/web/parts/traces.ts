import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { SyncLogRun, TraceDetail, TraceLevel, TraceLine, TraceOutcome, TracePage, TraceSummary } from '../dto.js';
import type { LogItem } from './logs.js';
import { encodeQuery, NO_TRACE_FILTERS, traceFilterQuery, type TraceFilters } from '../urlState.js';

const TRACE_PAGE_SIZE = 100;
/** Lines of an open trace shown at a time; "Show more" adds this many. */
const TRACE_LINES_STEP = 500;
/** Traces whose lines are kept in memory: a trace can hold about a megabyte, so the oldest opened ones are let go. */
const TRACE_DETAILS_KEPT = 20;

/** The level filter of an open trace: every line, INFO and above, or WARN and above. */
export type TraceLevelFilter = 'ALL' | 'INFO' | 'WARN';
const LEVEL_FILTER_RANK: Record<TraceLevelFilter, number> = { ALL: 0, INFO: 1, WARN: 2 };
const LEVEL_RANK: Record<TraceLevel, number> = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

/** The lines of one trace as the viewer holds them: loaded once per trace id (`GET /api/traces/:id`). */
export interface TraceDetailState {
  loading: boolean;
  loaded: boolean;
  /** Why the trace could not be loaded ('' when it could). */
  error: string;
  lines: TraceLine[];
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Saves a response body as a file through a temporary link (the dashboard's download pattern). */
export async function saveAsFile(res: Response, filename: string): Promise<void> {
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The reason of a refused request: the server's message, else the HTTP status. */
async function refusalReason(res: Response): Promise<string> {
  let reason = 'HTTP ' + res.status;
  try { reason = (await res.json()).error || reason; } catch (_e) { /* not JSON */ }
  return reason;
}

/**
 * The Debug traces view of the Activity logs tab (`logView === 'traces'`): the traces of executions (queue job runs and
 * polling cycles, GET /api/traces) with filters applied from a form, cursor paging, an expandable line viewer and
 * downloads. It loads only when it is shown or explicitly refreshed, never on the 4-second poll: a trace store can be
 * large and its lists are bounded scans (Project Pitfalls §27).
 */
export function tracesPart(api: ApiClient) {
  return {
    traces: [] as TraceSummary[],
    /** Where "Load older" continues (`nextCursor` of the last page); null when nothing older matches. */
    tracesCursor: null as string | null,
    /** The last page came back short although older traces may match: a filtered search scans a bounded slice per request. */
    tracesShortPage: false,
    tracesLoading: false,
    tracesLoadingOlder: false,
    tracesExporting: false,
    /** Why the list could not be loaded ('' when it could). */
    tracesError: '',
    /** The filters the list is loaded with (applied); the form edits `traceForm` until it is applied. */
    traceFilters: { ...NO_TRACE_FILTERS } as TraceFilters,
    traceForm: { ...NO_TRACE_FILTERS } as TraceFilters,
    /** Query string of the filters the list was loaded for, and its generation: an answer for an older one is dropped. */
    tracesQuery: '',
    tracesSeq: 0,
    tracesFetchingQuery: null as string | null,
    /** Open traces by id, the lines of the traces opened so far, and how many lines of each are shown. */
    expandedTraces: {} as Record<string, boolean>,
    traceDetails: {} as Record<string, TraceDetailState>,
    traceShown: {} as Record<string, number>,
    /** Lines whose data is unfolded, by `traceId:seq`. */
    traceDataOpen: {} as Record<string, boolean>,
    traceLevel: 'ALL' as TraceLevelFilter,
    /** The trace being downloaded ('' when none). */
    tracesDownloading: '',

    /** From after To in the applied filters: the server would refuse the query (400), so it is not sent. */
    get tracesRangeInvalid(): boolean {
      const { from, to } = this.traceFilters;
      return Boolean(from && to && from > to);
    },

    get traceFiltersActive(): boolean {
      return Boolean(traceFilterQuery(this.traceFilters));
    },

    /** The list is narrowed to a rule that is not among the loaded rules (deleted, or its row cannot be read). */
    get traceIntegrationMissing(): boolean {
      return Boolean(this.traceForm.integrationId) && !(this.integrations || []).some(rule => rule.id === this.traceForm.integrationId);
    },

    /** "Load older", or "Search older traces" when a page came back short although older traces may match. */
    get tracesOlderLabel(): string {
      return this.tracesShortPage ? 'Search older traces' : 'Load older';
    },

    get tracesSummary(): string {
      if (this.tracesError) return this.tracesError;
      const count = this.traces.length === 1 ? '1 trace' : this.traces.length + ' traces';
      if (!this.traceFiltersActive) return 'Loaded the latest ' + count;
      return 'Found ' + count + (this.tracesCursor === null ? '' : ' so far') + ' matching the filters';
    },

    get tracesEmptyText(): string {
      if (this.tracesError) return this.tracesError;
      if (this.tracesCursor !== null) return 'No matches yet: the newest part of the traces was searched. Search older traces to keep looking.';
      return this.traceFiltersActive ? 'No matching traces.' : 'No debug traces recorded yet, or they were purged by the retention settings.';
    },

    /** The rule of a trace: its current name, else the rule list's, else its id. */
    traceRuleName(trace: TraceSummary): string {
      if (trace.integrationName) return trace.integrationName;
      const rule = trace.integrationId ? (this.integrations || []).find(item => item.id === trace.integrationId) : undefined;
      return rule ? rule.name : trace.integrationId || '-';
    },

    /** `RUN` / `POLL` as a word. */
    traceKindLabel(trace: TraceSummary): string {
      return trace.kind === 'POLL' ? 'Poll' : 'Run';
    },

    traceDirectionText(trace: TraceSummary): string {
      return trace.direction ? this.directionLabel(trace.direction) : '-';
    },

    /** The records an execution worked on: its Jira key and Freshworks ticket; '-' for a polling cycle that has none. */
    traceRecordText(trace: TraceSummary): string {
      const refs = [trace.jiraKey || '', trace.freshId ? '#' + trace.freshId : ''].filter(Boolean);
      return refs.length ? refs.join(' → ') : '-';
    },

    /** `NO_CHANGE` as `No change`. */
    traceOutcomeLabel(outcome: TraceOutcome): string {
      const text = String(outcome).replace(/_/g, ' ').toLowerCase();
      return text.charAt(0).toUpperCase() + text.slice(1);
    },

    /** The badge classes of an outcome: rose failed, amber a retry or partial result, emerald done, blue deferred, slate otherwise. */
    traceOutcomeClass(outcome: TraceOutcome): string {
      if (outcome === 'FAILED' || outcome === 'TIMEOUT' || outcome === 'INTERRUPTED') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (outcome === 'RETRY' || outcome === 'PARTIAL') return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
      if (outcome === 'SUCCESS' || outcome === 'FOUND') return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
      if (outcome === 'DEFERRED') return 'bg-blue-500/10 text-blue-400 border-blue-500/20';
      return 'bg-slate-800 text-slate-300 border-slate-700';
    },

    /** A failed trace whose outcome does not already say so (a deferral or success of a run that failed later). */
    traceShowsFailedMarker(trace: TraceSummary): boolean {
      return trace.failed && trace.outcome !== 'FAILED';
    },

    /** `×3` for identical consecutive deferrals stored once; '' for a single execution. */
    traceRepeatText(trace: TraceSummary): string {
      return trace.repeatCount > 1 ? '×' + trace.repeatCount : '';
    },

    traceRepeatTitle(trace: TraceSummary): string {
      return trace.repeatCount > 1 ? trace.repeatCount + ' identical executions, the last at ' + this.formatDate(trace.lastAt) : '';
    },

    /** `850 ms` or `1.42 s`; '-' when the execution never ended (an interrupted one). */
    traceDurationText(trace: TraceSummary): string {
      const ms = trace.durationMs;
      if (ms === null || ms === undefined) return '-';
      return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s';
    },

    traceSizeText(trace: TraceSummary): string {
      return this.formatBackupSize(trace.storedBytes);
    },

    /** The line under an open trace: its run, attempts, trigger, rule revision and the reason of its outcome. */
    traceMetaText(trace: TraceSummary): string {
      const parts: string[] = [];
      if (trace.reason) parts.push(trace.reason);
      if (trace.runId) parts.push('run ' + trace.runId);
      if (trace.jobAttempt) parts.push('queue attempt ' + trace.jobAttempt);
      if (trace.triggerSource) parts.push(trace.triggerSource.toLowerCase());
      if (trace.ruleVersion) parts.push('rule v' + trace.ruleVersion);
      return parts.join(' · ');
    },

    /** The note when lines were left out of the stored trace; '' when none were. */
    traceDroppedNote(trace: TraceSummary): string {
      if (!(trace.droppedLines > 0)) return '';
      const count = trace.droppedLines === 1 ? '1 line was' : trace.droppedLines + ' lines were';
      return count + ' left out of this trace: past its size budget, or DEBUG lines of an execution that changed nothing.';
    },

    traceRecordsNote(trace: TraceSummary): string {
      return trace.recordsTruncated ? 'This polling cycle saw more records than the record search indexes: searching by record finds only the first ones.' : '';
    },

    /** Browser time `HH:MM:SS.mmm` of a line (UTC when the dashboard shows UTC); '' for a time that is not a number. */
    traceTimeText(time: number): string {
      const date = new Date(time);
      if (Number.isNaN(date.getTime())) return '';
      const utc = this.timeZone === 'utc';
      return pad(utc ? date.getUTCHours() : date.getHours()) + ':' + pad(utc ? date.getUTCMinutes() : date.getMinutes()) + ':'
        + pad(utc ? date.getUTCSeconds() : date.getSeconds()) + '.' + pad(utc ? date.getUTCMilliseconds() : date.getMilliseconds(), 3);
    },

    /** The badge classes of a line's level. */
    traceLevelClass(level: TraceLevel): string {
      if (level === 'ERROR') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (level === 'WARN') return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
      if (level === 'INFO') return 'bg-slate-800 text-slate-300 border-slate-700';
      return 'bg-slate-900 text-slate-500 border-slate-800';
    },

    traceDetailLoading(id: string): boolean {
      const state = this.traceDetails[id];
      return Boolean(state && state.loading);
    },

    traceDetailError(id: string): string {
      const state = this.traceDetails[id];
      return state ? state.error : '';
    },

    /** The loaded lines of a trace that pass the level filter. */
    traceFilteredLines(id: string): TraceLine[] {
      const state = this.traceDetails[id];
      if (!state) return [];
      const rank = LEVEL_FILTER_RANK[this.traceLevel] ?? 0;
      return rank > 0 ? state.lines.filter(line => (LEVEL_RANK[line.level] ?? 0) >= rank) : state.lines;
    },

    /** The lines shown now: the filtered ones, the first 500 until "Show more" adds the next 500. */
    visibleTraceLines(id: string): TraceLine[] {
      return this.traceFilteredLines(id).slice(0, this.traceShown[id] ?? TRACE_LINES_STEP);
    },

    /** Lines that pass the level filter but are not shown yet. */
    traceHiddenLines(id: string): number {
      return Math.max(0, this.traceFilteredLines(id).length - (this.traceShown[id] ?? TRACE_LINES_STEP));
    },

    traceLinesSummary(id: string): string {
      const state = this.traceDetails[id];
      if (!state || !state.loaded) return '';
      const total = state.lines.length;
      const kept = this.traceFilteredLines(id).length;
      return (kept === total ? total + (total === 1 ? ' line' : ' lines') : kept + ' of ' + total + ' lines') + ' loaded';
    },

    showMoreTraceLines(id: string): void {
      this.traceShown[id] = (this.traceShown[id] ?? TRACE_LINES_STEP) + TRACE_LINES_STEP;
    },

    traceLineHasData(line: TraceLine): boolean {
      return line.data !== undefined && line.data !== null;
    },

    isTraceDataOpen(id: string, seq: number): boolean {
      return Boolean(this.traceDataOpen[id + ':' + seq]);
    },

    toggleTraceData(id: string, seq: number): void {
      const key = id + ':' + seq;
      this.traceDataOpen[key] = !this.traceDataOpen[key];
    },

    /** The data of a line as pretty JSON, for a `<pre>` (shown as text, never as markup). */
    traceDataText(line: TraceLine): string {
      try { return JSON.stringify(line.data, null, 2) ?? ''; } catch (_e) { return String(line.data); }
    },

    /** Opens or closes a trace; the lines are fetched the first time it opens (a failed load is tried again). */
    toggleTrace(id: string): void {
      this.expandedTraces[id] = !this.expandedTraces[id];
      if (this.expandedTraces[id]) void this.loadTraceDetail(id);
    },

    /** Loads the lines of one trace once: a loaded or loading trace is not requested again. */
    async loadTraceDetail(id: string): Promise<void> {
      const known = this.traceDetails[id];
      if (known && (known.loading || known.loaded)) return;
      this.traceDetails[id] = { loading: true, loaded: false, error: '', lines: [] };
      const failed = (error: string) => { this.traceDetails[id] = { loading: false, loaded: false, error, lines: [] }; };
      try {
        const res = await api.request('/api/traces/' + encodeURIComponent(id));
        if (res.status === 401) { delete this.traceDetails[id]; return; }
        if (res.status === 404) { failed('This trace is no longer kept: the retention settings purged it.'); return; }
        if (!res.ok) { failed('The trace could not be loaded: ' + await refusalReason(res) + '.'); return; }
        const data: TraceDetail = await res.json();
        this.traceDetails[id] = { loading: false, loaded: true, error: '', lines: data.lines || [] };
        this.forgetOldTraceDetails(id);
      } catch (e) {
        console.error('Failed to load trace', e);
        failed('The trace could not be loaded: ' + (e as Error).message + '.');
      }
    },

    /** Keeps at most `TRACE_DETAILS_KEPT` loaded traces: the oldest ones that are not open are let go. */
    forgetOldTraceDetails(keep: string): void {
      const ids = Object.keys(this.traceDetails);
      let excess = ids.length - TRACE_DETAILS_KEPT;
      for (const id of ids) {
        if (excess <= 0) return;
        if (id === keep || this.expandedTraces[id]) continue;
        delete this.traceDetails[id];
        delete this.traceShown[id];
        excess--;
      }
    },

    /** The URL of a page of traces for a filter query. */
    tracesUrl(query: string, page: Record<string, string>): string {
      return '/api/traces?' + encodeQuery(Object.entries(page)) + (query ? '&' + query : '');
    },

    /**
     * Loads the newest page for the applied filters and replaces the list with it. A changed filter query starts a new
     * list (an answer for the old one is dropped); a failed load says so and leaves the list as it was, never an empty one.
     */
    async fetchTraces(): Promise<void> {
      const query = traceFilterQuery(this.traceFilters);
      if (query !== this.tracesQuery) {
        this.tracesQuery = query;
        this.tracesSeq++;
        this.traces = [];
        this.tracesCursor = null;
        this.tracesShortPage = false;
        this.tracesLoadingOlder = false;
        this.tracesFetchingQuery = null;
        this.tracesError = '';
      } else if (this.tracesFetchingQuery === query) return;
      if (this.tracesRangeInvalid) {
        this.tracesError = 'The From date is after the To date: pick a range that ends on or after its first day.';
        this.tracesLoading = false;
        return;
      }
      const seq = this.tracesSeq;
      this.tracesFetchingQuery = query;
      this.tracesLoading = true;
      try {
        const res = await api.request(this.tracesUrl(query, { limit: String(TRACE_PAGE_SIZE) }));
        if (seq !== this.tracesSeq || res.status === 401) return;
        if (!res.ok) {
          this.tracesError = 'Debug traces could not be loaded: ' + await refusalReason(res) + '.';
          return;
        }
        const data: TracePage = await res.json();
        if (seq !== this.tracesSeq) return;
        this.tracesError = '';
        this.traces = data.traces || [];
        this.tracesCursor = data.nextCursor ?? null;
        this.tracesShortPage = this.tracesCursor !== null && this.traces.length < TRACE_PAGE_SIZE;
      } catch (e) {
        console.error('Failed to load debug traces', e);
        if (seq === this.tracesSeq) this.tracesError = 'Debug traces could not be loaded: ' + (e as Error).message + '.';
      } finally {
        if (seq === this.tracesSeq) {
          this.tracesLoading = false;
          this.tracesFetchingQuery = null;
        }
      }
    },

    /** Loads the traces below the cursor of the list, for the filters the list was loaded with. */
    async loadOlderTraces(): Promise<void> {
      if (this.tracesCursor === null || this.tracesLoadingOlder) return;
      const seq = this.tracesSeq;
      this.tracesLoadingOlder = true;
      try {
        const res = await api.request(this.tracesUrl(this.tracesQuery, { limit: String(TRACE_PAGE_SIZE), cursor: this.tracesCursor }));
        if (seq !== this.tracesSeq || res.status === 401) return;
        if (!res.ok) throw new Error(await refusalReason(res));
        const data: TracePage = await res.json();
        if (seq !== this.tracesSeq) return;
        const known = new Set(this.traces.map(trace => trace.id));
        const page = data.traces || [];
        this.traces = this.traces.concat(page.filter(trace => !known.has(trace.id)));
        this.tracesCursor = data.nextCursor ?? null;
        this.tracesShortPage = this.tracesCursor !== null && page.length < TRACE_PAGE_SIZE;
      } catch (e) {
        console.error('Failed to load older debug traces', e);
        if (seq === this.tracesSeq) this.notify('Older traces could not be loaded: ' + (e as Error).message, 'error');
      } finally {
        if (seq === this.tracesSeq) this.tracesLoadingOlder = false;
      }
    },

    /** Applies the filter form (text trimmed), writes the filters to the URL and loads the list for them. */
    applyTraceFilters(): void {
      const form = this.traceForm;
      this.traceFilters = { ...form, record: form.record.trim(), runId: form.runId.trim() };
      this.traceForm = { ...this.traceFilters };
      this.syncUrl('replace');
      if (this.tab === 'logs' && this.logView === 'traces') void this.fetchTraces();
    },

    clearTraceFilters(): void {
      this.traceForm = { ...NO_TRACE_FILTERS };
      this.applyTraceFilters();
    },

    /** Drops the run the list is narrowed to (it came from a deep link) and shows the traces of all runs. */
    clearTraceRun(): void {
      this.traceForm = { ...this.traceForm, runId: '' };
      this.applyTraceFilters();
    },

    /** Sets the applied filters and the form at once (the URL); loads nothing, the caller does. */
    setTraceFilters(filters: TraceFilters): void {
      this.traceFilters = { ...filters };
      this.traceForm = { ...filters };
    },

    /**
     * Opens the Debug traces view narrowed to one run: the "Debug trace (n)" button of a run row. It reads traces only;
     * it never submits or retries anything.
     */
    openRunTraces(runId: string): void {
      this.setTraceFilters({ ...NO_TRACE_FILTERS, runId });
      this.logView = 'traces';
      if (this.tab === 'logs') {
        this.syncUrl('push');
        void this.fetchTraces();
      } else this.tab = 'logs';
    },

    /** The text of a run row's trace button; '' when the run has no trace. */
    runTraceLabel(run: SyncLogRun): string {
      return run.traceCount && run.traceCount > 0 ? 'Debug trace (' + run.traceCount + ')' : '';
    },

    /** The runs of a ticket-view item that have traces (a collapsed streak holds several runs). */
    itemTraceRuns(item: LogItem): SyncLogRun[] {
      return item.runs.filter(run => Boolean(run.traceCount && run.traceCount > 0));
    },

    /** The button of one run of an item: the date is added when the item holds several runs. */
    itemTraceLabel(item: LogItem, run: SyncLogRun): string {
      return this.runTraceLabel(run) + (item.runs.length > 1 ? ' · ' + this.formatDate(run.endedAt) : '');
    },

    /** Downloads one trace as a text file through the API client. */
    async downloadTrace(id: string): Promise<void> {
      if (this.tracesDownloading) return;
      this.tracesDownloading = id;
      try {
        const res = await api.request('/api/traces/' + encodeURIComponent(id) + '/download');
        if (!res.ok) throw new Error(await refusalReason(res));
        await saveAsFile(res, 'debug-trace-' + id + '.txt');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.tracesDownloading = '';
      }
    },

    /** Downloads every trace that matches the applied filters as one text file (the server caps its size). */
    async exportTraces(): Promise<void> {
      if (this.tracesExporting) return;
      if (this.tracesRangeInvalid) {
        this.notify('The From date is after the To date.', 'error');
        return;
      }
      this.tracesExporting = true;
      try {
        const query = traceFilterQuery(this.traceFilters);
        const res = await api.request('/api/traces/export' + (query ? '?' + query : ''));
        if (!res.ok) throw new Error(await refusalReason(res));
        await saveAsFile(res, 'debug-traces.txt');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.tracesExporting = false;
      }
    },
  } satisfies ThisType<App>;
}
