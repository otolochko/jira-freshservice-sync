import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import {
  bulkConflictText, bulkCoverage, bulkCsv, bulkCsvFileName, bulkEstimate, bulkFieldChanges, bulkMissingMappings, bulkReasons, bulkRowsOf, bulkTiles,
  type BulkRun, type BulkTileId,
} from '../bulkPreviewSummary.js';
import type { BulkPreviewRecords, BulkPreviewRow } from '../dto.js';
import { plural } from './confirm.js';

/** Records one preview request asks for: the rows appear batch by batch, and Stop waits for one batch at most. */
const BATCH = 5;

const ACTIONS: Record<BulkPreviewRow['action'], { label: string; tone: string }> = {
  CREATE: { label: 'CREATE', tone: 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' },
  UPDATE: { label: 'UPDATE', tone: 'bg-blue-500/10 text-blue-400 border border-blue-500/20' },
  NO_CHANGE: { label: 'NO CHANGE', tone: 'bg-slate-800 text-slate-400 border border-slate-700' },
  SKIP: { label: 'SKIP', tone: 'bg-amber-500/10 text-amber-400 border border-amber-500/20' },
  ERROR: { label: 'ERROR', tone: 'bg-rose-500/10 text-rose-400 border border-rose-500/20' },
};

/**
 * The Many records mode of the rule preview dialog (JFSHD-157): the records are listed once
 * (POST /api/integrations/preview-bulk/records) and previewed a few at a time (POST /api/integrations/preview-bulk) by one
 * async loop, without a timer. The rule is the dialog's: `previewIntegration` or the unsaved `previewDraft`.
 */
export function bulkPreviewPart(api: ApiClient) {
  return {
    previewMode: 'one' as 'one' | 'many',
    bulkSource: 'LINKED' as BulkRun['source'],
    bulkQuery: '',
    bulkLimit: 50,
    bulkRunning: false,
    bulkStopping: false,
    // What the results below were asked with; null before a run.
    bulkRun: null as BulkRun | null,
    bulkList: null as BulkPreviewRecords | null,
    bulkRows: [] as BulkPreviewRow[],
    bulkStopped: '',
    bulkQueryError: '',
    bulkFilter: '' as BulkTileId | '',
    bulkOpenRows: {} as Record<string, boolean>,
    // Bumped by every open, run and mode switch, so a late answer is dropped (as previewSeq).
    bulkSeq: 0,

    /** A draft of a new rule has no synced pairs. */
    get bulkHasPairs(): boolean {
      return !this.previewDraft || !!this.previewDraft.id;
    },

    get bulkCanContinue(): boolean {
      return !this.bulkRunning && !!this.bulkList && this.bulkRows.length < this.bulkList.records.length;
    },

    get bulkProgress(): string {
      if (!this.bulkRunning) return '';
      return this.bulkList ? `Previewed ${this.bulkRows.length} of ${this.bulkList.records.length}` : 'Listing records...';
    },

    get bulkCoverageText(): string {
      return this.bulkRun && this.bulkList ? bulkCoverage(this.bulkList, this.bulkRows, this.bulkRun) : '';
    },

    get bulkEstimateLines(): string[] {
      return this.bulkList ? bulkEstimate(this.bulkList, this.bulkRows) : [];
    },

    get bulkTileList(): ReturnType<typeof bulkTiles> {
      return bulkTiles(this.bulkRows);
    },

    get bulkVisibleRows(): BulkPreviewRow[] {
      return bulkRowsOf(this.bulkRows, this.bulkFilter);
    },

    get bulkMissing(): ReturnType<typeof bulkMissingMappings> {
      return bulkMissingMappings(this.bulkRows);
    },

    get bulkChanges(): ReturnType<typeof bulkFieldChanges> {
      return bulkFieldChanges(this.bulkRows);
    },

    /** An empty Many records form on One record; openPreview and openDraftPreview call it once the rule is set. */
    resetBulkPreview(): void {
      this.bulkSeq++;
      this.previewMode = 'one';
      this.bulkSource = this.bulkHasPairs ? 'LINKED' : 'QUERY';
      this.bulkQuery = '';
      this.bulkLimit = 50;
      this.bulkRunning = false;
      this.bulkStopping = false;
      this.bulkRun = null;
      this.bulkList = null;
      this.bulkRows = [];
      this.bulkStopped = '';
      this.bulkQueryError = '';
      this.bulkFilter = '';
      this.bulkOpenRows = {};
    },

    /** Switches the mode. A request in flight is dropped; the rows so far stay, and Continue asks for the rest. */
    setPreviewMode(mode: 'one' | 'many'): void {
      if (mode === this.previewMode) return;
      this.previewMode = mode;
      this.previewSeq++;
      this.previewLoading = false;
      this.bulkSeq++;
      this.bulkRunning = false;
    },

    async runBulkPreview(): Promise<void> {
      const rule = this.previewDraft || this.previewIntegration;
      if (!rule) return;
      this.bulkRun = {
        direction: this.previewSource === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA',
        source: this.bulkSource,
        query: this.bulkSource === 'QUERY' ? this.bulkQuery.trim() : '',
        limit: this.bulkLimit,
        ruleName: String(rule.slug || rule.name || '')
      };
      this.bulkList = null;
      this.bulkRows = [];
      this.bulkFilter = '';
      this.bulkOpenRows = {};
      await this.continueBulkPreview();
    },

    /** Ends the loop after the request in flight; its rows stay. */
    stopBulkPreview(): void {
      this.bulkStopping = true;
    },

    /** Lists the records when the run has none yet, then previews those without a row, one request after another. */
    async continueBulkPreview(): Promise<void> {
      const run = this.bulkRun;
      const draft = this.previewDraft;
      if (!run) return;
      const seq = ++this.bulkSeq;
      const current = () => seq === this.bulkSeq && this.previewModalOpen && this.previewDraft === draft;
      const rule = draft ? { rule: draft } : { integrationId: this.previewIntegration!.id };
      const post = async (url: string, body: Record<string, unknown>) => {
        const res = await api.request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...rule, direction: run.direction, ...body })
        });
        return { res, data: await res.json().catch(() => ({})) };
      };
      // A refused draft names its fields, as a refused save does; any other failure is not about the editor.
      const refusal = (status: number, data: { error?: string }) =>
        draft && status === 400 ? this.wizardRequestError(data, 'Preview failed') : (data.error || 'Preview failed');
      // The server names the end of a rate limit in UTC; the dashboard shows it like its other times.
      const limited = (reason: string, until: string) => `Stopped: ${reason.replace(until, this.formatDate(until))}.`;
      this.bulkRunning = true;
      this.bulkStopping = false;
      this.bulkStopped = '';
      this.bulkQueryError = '';
      try {
        if (!this.bulkList) {
          const { res, data } = await post('/api/integrations/preview-bulk/records',
            { source: run.source, ...(run.query && { query: run.query }), limit: run.limit });
          if (!current()) return;
          // The site is rate limited: no records yet, so Run again is the way on.
          if (res.status === 429) {
            this.bulkStopped = limited(data.error, data.pausedUntil);
            return;
          }
          // The provider's answer to a bad query belongs to the query field.
          if (res.status === 400 && data.field === 'query') {
            this.bulkQueryError = data.error;
            return;
          }
          if (!res.ok) throw new Error(refusal(res.status, data));
          this.bulkList = data as BulkPreviewRecords;
        }
        const records = this.bulkList.records;
        while (!this.bulkStopping && this.bulkRows.length < records.length) {
          const ids = records.slice(this.bulkRows.length, this.bulkRows.length + BATCH).map(record => record.id);
          const { res, data } = await post('/api/integrations/preview-bulk', { records: ids });
          if (!current()) return;
          if (!res.ok) throw new Error(refusal(res.status, data));
          this.bulkRows = this.bulkRows.concat(data.rows);
          if (data.stopped) {
            this.bulkStopped = limited(data.stopped.reason, data.stopped.pausedUntil);
            break;
          }
        }
      } catch (e) {
        if (current()) this.bulkStopped = `Stopped: ${(e as Error).message}`;
      } finally {
        if (seq === this.bulkSeq) this.bulkRunning = false;
      }
    },

    toggleBulkFilter(tile: BulkTileId): void {
      this.bulkFilter = this.bulkFilter === tile ? '' : tile;
    },

    bulkIsOpen(id: string): boolean {
      return !!this.bulkOpenRows[id];
    },

    toggleBulkRow(id: string): void {
      this.bulkOpenRows = { ...this.bulkOpenRows, [id]: !this.bulkOpenRows[id] };
    },

    bulkActionLabel(action: BulkPreviewRow['action']): string {
      return ACTIONS[action].label;
    },

    bulkActionClass(action: BulkPreviewRow['action']): string {
      return ACTIONS[action].tone;
    },

    bulkChangedCount(row: BulkPreviewRow): string {
      return row.action === 'ERROR' ? '' : plural(row.changes.length, 'changed field');
    },

    bulkConflict(row: BulkPreviewRow): string {
      return this.bulkRun ? bulkConflictText(row.conflict, this.bulkRun.direction) : '';
    },

    bulkRowReasons(row: BulkPreviewRow): string[] {
      return bulkReasons(row);
    },

    /** Downloads the rows so far, built in the browser. */
    exportBulkCsv(): void {
      const run = this.bulkRun;
      if (!run || this.bulkRows.length === 0) return;
      const csv = bulkCsv(this.bulkRows, run.direction, this.bulkCoverageText);
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = bulkCsvFileName(run.ruleName);
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
  } satisfies ThisType<App>;
}
