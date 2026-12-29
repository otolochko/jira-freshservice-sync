import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import {
  CSV_LINK_MAX_BYTES, CSV_LINK_TEMPLATE, CSV_LINK_TOO_LARGE, csvLinkLabel, csvLinkReport, csvLinkTiles, markMovedKeys, readPairFile,
  type CsvLinkOutcome, type CsvLinkRow,
} from '../csvLinkFile.js';
import type { IntegrationRule, PairLinkResponse, PairLinkRow } from '../dto.js';
import { plural } from './confirm.js';

/** Pairs one request takes at most (the server's limit). */
const BATCH = 10;
/** Rows the table adds at a time. */
const PAGE = 100;

export interface CsvLinkState {
  integrationId: string;
  fileName: string;
  /** Why the file cannot be used. */
  fileError: string;
  rows: CsvLinkRow[];
  /** `basis` of the last check. */
  basis: string;
  running: '' | 'check' | 'link';
  stopping: boolean;
  /** Why the run ended before its last row. */
  message: string;
  /** End of the rate limit the run waits for (ISO), '' when it does not wait. */
  waitingUntil: string;
  filter: CsvLinkOutcome | '';
  /** Rows the table shows; "Show more" raises it. */
  shown: number;
}

const emptyState = (integrationId = ''): CsvLinkState => ({
  integrationId, fileName: '', fileError: '', rows: [], basis: '', running: '', stopping: false, message: '', waitingUntil: '', filter: '', shown: PAGE,
});

const count = (rows: CsvLinkRow[], outcome: CsvLinkOutcome): number => rows.filter(row => row.outcome === outcome).length;

/** The server answered for the row, so closing would lose it. */
const answered = (row: CsvLinkRow): boolean => !row.fileProblem && row.outcome !== 'UNCHECKED';

/** A server answer that another check can change for the better. */
const recheckable = (row: CsvLinkRow): boolean => answered(row) && !['READY', 'LINKED', 'ALREADY_LINKED'].includes(row.outcome);

/** Forgets what the server said about a row. */
function uncheck(row: CsvLinkRow): void {
  Object.assign(row, { outcome: 'UNCHECKED', reason: '', jiraIssueId: '', jiraUrl: null, freshUrl: null });
}

/** The rows of the chosen tile; all of them when no row has that outcome any more, as its tile is gone. */
function filtered({ rows, filter }: CsvLinkState): CsvLinkRow[] {
  const chosen = filter ? rows.filter(row => row.outcome === filter) : [];
  return chosen.length ? chosen : rows;
}

function applyAnswers(batch: CsvLinkRow[], answers: PairLinkRow[]): void {
  for (const answer of answers) {
    const row = batch.find(r => r.jiraKey === answer.jiraKey && r.freshTicketId === String(answer.freshTicketId));
    if (!row) continue;
    Object.assign(row, { outcome: answer.status, reason: answer.reason, jiraIssueId: answer.jiraIssueId ?? '', jiraUrl: answer.jiraUrl, freshUrl: answer.freshUrl });
  }
}

/** Closes the dialog; a request or a question still open finds another `csvLinkSeq` and does nothing. */
function discard(app: App): void {
  app.csvLinkSeq++;
  app.csvLinkOpen = false;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * The "Link pairs from CSV" dialog of Synced issues (JFSHD-185). The browser reads the file (csvLinkFile.ts) and sends
 * only pairs, ten per request: POST …/links/bulk/check reads them, POST …/links/bulk links the ready ones. One async
 * loop does both; the server keeps no run state.
 */
export function csvLinkPart(api: ApiClient) {
  return {
    csvLink: emptyState(),
    csvLinkOpen: false,
    // Bumped by open, close, a new file and another rule, so a late answer is dropped.
    csvLinkSeq: 0,

    get csvLinkRule(): IntegrationRule | null {
      return this.linkFormRules.find(rule => rule.id === this.csvLink.integrationId) ?? null;
    },

    get csvLinkUnchecked(): number {
      return count(this.csvLink.rows, 'UNCHECKED');
    },

    get csvLinkReady(): number {
      return count(this.csvLink.rows, 'READY');
    },

    /** Rows "check again" resets. */
    get csvLinkRetry(): number {
      return this.csvLink.rows.filter(recheckable).length;
    },

    get csvLinkTileList(): ReturnType<typeof csvLinkTiles> {
      return csvLinkTiles(this.csvLink.rows);
    },

    get csvLinkVisibleRows(): CsvLinkRow[] {
      return filtered(this.csvLink).slice(0, this.csvLink.shown);
    },

    get csvLinkHidden(): number {
      return Math.max(0, filtered(this.csvLink).length - this.csvLink.shown);
    },

    get csvLinkStatus(): string {
      const { rows, running, waitingUntil } = this.csvLink;
      const unchecked = count(rows, 'UNCHECKED');
      const ready = count(rows, 'READY');
      const linked = count(rows, 'LINKED');
      if (running) {
        const sendable = rows.filter(row => !row.fileProblem).length;
        const progress = running === 'check'
          ? `Checked ${sendable - unchecked} of ${plural(sendable, 'row')}`
          : `Linked ${linked} of ${plural(linked + ready, 'pair')}`;
        return waitingUntil ? `Rate limit reached, going on at ${this.formatDate(waitingUntil)}. ${progress}` : progress;
      }
      if (!rows.length) return '';
      if (unchecked) return unchecked === 1 ? '1 row is not checked yet' : `${unchecked} rows are not checked yet`;
      if (ready) return ready === 1 ? '1 pair is ready to link' : `${ready} pairs are ready to link`;
      return linked ? `${plural(linked, 'pair')} linked` : 'No pair to link';
    },

    openCsvLink(): void {
      const rules = this.linkFormRules;
      this.csvLinkSeq++;
      this.csvLink = emptyState(rules.length === 1 ? rules[0].id : '');
      this.csvLinkOpen = true;
    },

    /** Closing by the X button, Esc or the backdrop: asks first while a run is active or there are results. */
    async requestCloseCsvLink(): Promise<void> {
      if (!this.csvLinkOpen) return;
      const { running, rows } = this.csvLink;
      if (running || rows.some(answered)) {
        const seq = this.csvLinkSeq;
        const question = running ? {
          title: running === 'link' ? 'Stop linking?' : 'Stop checking?',
          message: 'Closing stops the run and discards the results.' + (running === 'link' ? ' Pairs already linked stay linked.' : ''),
          confirmLabel: 'Stop and close',
        } : {
          title: 'Close and discard the results?',
          message: 'Download the report first to keep them. Pairs already linked stay linked.',
          confirmLabel: 'Discard and close',
        };
        if (!await this.askConfirm({ ...question, cancelLabel: 'Keep open', tone: 'danger' }) || seq !== this.csvLinkSeq) return;
      }
      discard(this);
    },

    /**
     * `@close` of the dialog. Our own closes set `csvLinkOpen` false first, so this acts only when the browser closed it
     * itself (a repeated Esc cannot be cancelled): with something to lose it is shown again and the question asked.
     */
    onCsvLinkClosed(): void {
      if (!this.csvLinkOpen) return;
      const dialog = this.$refs?.csvLinkDialog;
      if (dialog && (this.csvLink.running || this.csvLink.rows.some(answered))) {
        if (!dialog.open) dialog.showModal();
        void this.requestCloseCsvLink();
        return;
      }
      discard(this);
    },

    /** Answers of one rule say nothing about another. */
    selectCsvLinkRule(): void {
      if (this.csvLink.running) return;
      this.csvLinkSeq++;
      this.csvLink.rows.filter(row => !row.fileProblem).forEach(uncheck);
      this.csvLink.basis = '';
      this.csvLink.message = '';
    },

    async loadCsvLinkFile(event: Event): Promise<void> {
      const input = event.target as HTMLInputElement;
      const file = input.files?.[0];
      // So the same file can be chosen again after a correction.
      input.value = '';
      if (!file || this.csvLink.running) return;
      const seq = ++this.csvLinkSeq;
      let read: ReturnType<typeof readPairFile>;
      if (file.size > CSV_LINK_MAX_BYTES) {
        read = { rows: [], error: CSV_LINK_TOO_LARGE };
      } else {
        try {
          read = readPairFile(new Uint8Array(await file.arrayBuffer()));
        } catch (_e) {
          read = { rows: [], error: 'The file could not be read. Choose it again.' };
        }
      }
      if (seq !== this.csvLinkSeq || this.csvLink.running) return;
      this.csvLink = { ...emptyState(this.csvLink.integrationId), fileName: file.name, fileError: read.error, rows: read.rows };
    },

    /**
     * Checks the UNCHECKED rows or links the READY ones, ten per request, one request after another. A rate limit is
     * waited out; any other stop or failed request ends the run with its reason.
     */
    async runCsvLink(step: 'check' | 'link'): Promise<void> {
      const state = this.csvLink;
      if (state.running || !this.csvLinkRule) return;
      const url = '/api/integrations/' + encodeURIComponent(state.integrationId) + '/links/bulk' + (step === 'check' ? '/check' : '');
      const wanted: CsvLinkOutcome = step === 'check' ? 'UNCHECKED' : 'READY';
      const seq = this.csvLinkSeq;
      const current = () => seq === this.csvLinkSeq;
      state.running = step;
      state.stopping = false;
      state.message = '';
      try {
        while (!state.stopping) {
          const batch = state.rows.filter(row => row.outcome === wanted).slice(0, BATCH);
          if (!batch.length) break;
          let data: PairLinkResponse;
          try {
            const res = await api.request(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(step === 'link' && { basis: state.basis }),
                pairs: batch.map(row => ({ jiraKey: row.jiraKey, freshTicketId: Number(row.freshTicketId) })),
              })
            });
            const body = await res.json().catch(() => ({}));
            if (!current()) return;
            if (res.status === 409 && body.changed && step === 'link') {
              state.rows.filter(row => !row.fileProblem && row.outcome !== 'LINKED').forEach(uncheck);
              state.basis = '';
              state.message = body.error;
              break;
            }
            if (!res.ok || !body.rows) throw new Error(body.error || 'Request failed (HTTP ' + res.status + ')');
            data = body;
          } catch (e) {
            if (!current()) return;
            state.message = (e as Error).message;
            // The server may have linked them; the next check tells.
            if (step === 'link') batch.forEach(uncheck);
            break;
          }
          if (step === 'check') {
            // Other connections or sites than before: the earlier answers were read elsewhere.
            if (state.basis && data.basis !== state.basis) state.rows.filter(row => answered(row) && row.outcome !== 'LINKED').forEach(uncheck);
            state.basis = data.basis;
          }
          applyAnswers(batch, data.rows);
          markMovedKeys(state.rows);
          if (!data.stopped) continue;
          if (!data.stopped.pausedUntil) {
            state.message = data.stopped.reason;
            break;
          }
          state.waitingUntil = data.stopped.pausedUntil;
          const end = Date.parse(data.stopped.pausedUntil);
          // Whole steps even when this clock is ahead of the server's, so requests never follow each other at once.
          do {
            await this.linkPushDelay(1000);
          } while (current() && !state.stopping && Date.now() < end);
          state.waitingUntil = '';
          if (!current()) return;
        }
      } finally {
        if (current()) state.running = '';
        // Also after a close or a failed request: the server may have linked pairs by then.
        if (step === 'link') void this.fetchLinks();
      }
    },

    stopCsvLink(): void {
      if (this.csvLink.running) this.csvLink.stopping = true;
    },

    /** Checks again what did not end well; rows a stopped run left unchecked follow. */
    async recheckCsvLink(): Promise<void> {
      if (this.csvLink.running || !this.csvLinkRule) return;
      this.csvLink.rows.filter(recheckable).forEach(uncheck);
      await this.runCsvLink('check');
    },

    /** Asks, then links the ready rows; offered only once every row is checked. */
    async confirmCsvLink(): Promise<void> {
      const rule = this.csvLinkRule;
      const ready = this.csvLinkReady;
      if (!rule || this.csvLink.running || this.csvLinkUnchecked || !ready) return;
      const others = this.csvLink.rows.length - ready;
      const connection = (id: string | null | undefined) => {
        const found = this.connectionById(id);
        return found ? this.connectionLabel(found) : 'Unknown connection';
      };
      const what = ready === 1 ? '1 Jira issue with its Freshworks ticket' : `${ready} Jira issues with their Freshworks tickets`;
      const seq = this.csvLinkSeq;
      if (!await this.askConfirm({
        title: 'Link ' + plural(ready, 'pair'),
        message: `Sync Hub links ${what} under the rule "${rule.name || 'Unnamed integration'}". Nothing is written to Jira or Freshworks.`,
        details: [
          'Jira: ' + connection(rule.jiraConnectionId),
          'Freshworks: ' + connection(rule.freshConnectionId),
          'Existing comments, notes and attachments count as already synced and are not copied',
          'Differences between the two records stay as they are; later changes sync by the rule',
          'Sync Hub checked that the records exist, not that they belong together. There is no bulk undo: pairs are unlinked one by one',
          "The rule's JQL and trigger filters were not checked: later changes of a record that does not match them can be skipped",
          ...(others ? [others === 1 ? '1 other row is left out' : `${others} other rows are left out`] : []),
          ...(rule.enabled ? ['This rule is on: a record that changes before its row is linked can get a new copy on the other side'] : []),
        ],
        confirmLabel: 'Link ' + plural(ready, 'pair'),
      }) || seq !== this.csvLinkSeq) return;
      await this.runCsvLink('link');
    },

    toggleCsvLinkFilter(outcome: CsvLinkOutcome): void {
      this.csvLink.filter = this.csvLink.filter === outcome ? '' : outcome;
      this.csvLink.shown = PAGE;
    },

    showMoreCsvLinkRows(): void {
      this.csvLink.shown += PAGE;
    },

    csvLinkOutcomeLabel(outcome: CsvLinkOutcome): string {
      return csvLinkLabel(outcome);
    },

    /** Status dot of a row: green for a pair that can be or was linked, red for a failure, gray for the rest. */
    csvLinkOutcomeClass(outcome: CsvLinkOutcome): string {
      if (outcome === 'READY' || outcome === 'LINKED') return 'status-success';
      return ['CONFLICT', 'INVALID', 'NOT_FOUND', 'NO_ACCESS', 'FAILED'].includes(outcome) ? 'status-failed' : 'status-skipped';
    },

    downloadCsvLinkTemplate(): void {
      download('link-pairs-template.csv', CSV_LINK_TEMPLATE);
    },

    downloadCsvLinkReport(): void {
      if (this.csvLink.rows.length) download('link-pairs-report.csv', csvLinkReport(this.csvLink.rows));
    },
  } satisfies ThisType<App>;
}
