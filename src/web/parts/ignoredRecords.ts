import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IgnoredRecord } from '../dto.js';
import type { LinkPushOutcome } from './links.js';

/**
 * Whether an ignored record belongs to a search of the Ignored records view, like the pairs search of the Synced issues
 * list: the Jira key of the pair contains the text (any case), or, for digits after an optional `#`, the ticket id of
 * the pair starts with them. An empty search matches every record.
 */
export function ignoredRecordMatches(row: IgnoredRecord, query: string): boolean {
  const text = query.trim();
  if (!text) return true;
  const jira = row.provider === 'JIRA';
  const key = (jira ? row.recordId : row.counterpart) || '';
  const ticket = (jira ? row.counterpart : row.recordId) || '';
  if (key.toLowerCase().includes(text.toLowerCase())) return true;
  const digits = text.replace(/^#/, '');
  return /^\d+$/.test(digits) && ticket.startsWith(digits);
}

/**
 * The Ignored records view of the Synced issues page (JFSHD-173): the records one rule does not create a counterpart for
 * (GET /api/integrations/:id/ignored-records) and the one write of the view, removing a row (DELETE), which sends no sync.
 */
export function ignoredRecordsPart(api: ApiClient) {
  return {
    /** The rule whose ignored records the view lists ('' for none selected). */
    ignoredIntegrationId: '',
    ignoredRows: [] as IgnoredRecord[],
    ignoredLoading: false,
    ignoredError: '',
    /** Sequence of the list request; a late answer of a superseded request, a hidden view or a left page is dropped. */
    ignoredSeq: 0,
    ignoredQuery: '',
    ignoredSide: '' as '' | 'JIRA' | 'FRESH',
    /** Rows whose removal request is running, by row id. */
    ignoredBusy: {} as Record<string, boolean>,

    /** The rows after the search and the side filter; the server order (newest first) is kept. */
    get ignoredFiltered(): IgnoredRecord[] {
      return this.ignoredRows.filter(row => (!this.ignoredSide || row.provider === this.ignoredSide) && ignoredRecordMatches(row, this.ignoredQuery));
    },

    /** Drops everything the view holds, and a late answer with it (entering and leaving the Synced issues page). */
    resetIgnoredRecords(): void {
      this.ignoredSeq++;
      this.ignoredIntegrationId = '';
      this.ignoredRows = [];
      this.ignoredLoading = false;
      this.ignoredError = '';
      this.ignoredQuery = '';
      this.ignoredSide = '';
      this.ignoredBusy = {};
    },

    /** Entering the view: preselects the rule the pairs list is narrowed to, or the only rule, then loads its records. */
    openIgnoredRecords(): void {
      if (!this.ignoredIntegrationId) {
        this.ignoredIntegrationId = this.linksIntegrationId || (this.integrations.length === 1 ? this.integrations[0].id : '');
      }
      void this.fetchIgnoredRecords();
    },

    /** The rule select changed (x-model has set the id): loads that rule's records; the search and the side filter stay. */
    selectIgnoredRule(): void {
      this.ignoredRows = [];
      this.ignoredError = '';
      void this.fetchIgnoredRecords();
    },

    /** Narrows the list to one side's records ('' for both). */
    setIgnoredSide(side: '' | 'JIRA' | 'FRESH'): void {
      this.ignoredSide = side;
    },

    /** The record as the table shows it: a Jira key, or `#` and a ticket id. */
    ignoredRecordLabel(row: IgnoredRecord): string {
      return row.provider === 'JIRA' ? row.recordId : '#' + row.recordId;
    },

    /** The former pair of the record in the same form, '—' when none was recorded. */
    ignoredCounterpartLabel(row: IgnoredRecord): string {
      if (!row.counterpart) return '—';
      return row.provider === 'JIRA' ? '#' + row.counterpart : row.counterpart;
    },

    ignoredSideLabel(row: IgnoredRecord): 'Jira' | 'Freshworks' {
      return row.provider === 'JIRA' ? 'Jira' : 'Freshworks';
    },

    /** The connection the record belonged to ('Unknown connection' when it is gone). */
    ignoredConnectionText(row: IgnoredRecord): string {
      return this.connectionName(row.connectionId);
    },

    /** The stored reason with its first letter in upper case, '—' without one. */
    ignoredReasonText(row: IgnoredRecord): string {
      const reason = row.reason || '';
      return reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : '—';
    },

    /** The row of the former pair's other record when it is listed too (an unlink ignores both), else null. */
    ignoredCounterpartRow(row: IgnoredRecord): IgnoredRecord | null {
      return this.ignoredRows.find(other => other.provider !== row.provider && other.recordId === row.counterpart && other.counterpart === row.recordId) || null;
    },

    ignoredRowBusy(id: string): boolean {
      return !!this.ignoredBusy[id];
    },

    /** Count line of the header: '' without a rule or while the list failed to load. */
    ignoredCountText(): string {
      if (!this.ignoredIntegrationId || this.ignoredError) return '';
      const n = this.ignoredRows.length;
      return n.toLocaleString() + (n === 1 ? ' ignored record' : ' ignored records');
    },

    /** Text of the empty table: what is missing, or why the search and the side filter match nothing; '' while rows are shown. */
    ignoredEmptyText(): string {
      if (!this.ignoredIntegrationId) return 'Select a rule to list the records it does not re-create';
      if (!this.ignoredRows.length) return this.ignoredLoading ? 'Loading...' : 'Rule “' + this.getIntegrationName(this.ignoredIntegrationId) + '” ignores no records';
      if (this.ignoredFiltered.length) return '';
      const query = this.ignoredQuery.trim();
      if (query) {
        return 'No ignored record matches “' + query + '”' + (this.ignoredSide ? (this.ignoredSide === 'JIRA' ? ' on the Jira side' : ' on the Freshworks side') : '');
      }
      if (this.ignoredSide) return this.ignoredSide === 'JIRA' ? 'No ignored Jira issues in this rule' : 'No ignored Freshworks tickets in this rule';
      return '';
    },

    /** Whether the row offers "Link existing pair": its former pair is known and its rule has both connections. */
    ignoredLinkOffered(row: IgnoredRecord): boolean {
      return !!row.counterpart && this.linkFormRules.some(rule => rule.id === row.integrationId);
    },

    /**
     * Fills the Link existing pair form with the former pair of the row, shows it and moves the focus into it; sends
     * nothing. Refused while a link request runs: replacing the form then would lose that request's answer.
     */
    linkIgnoredPair(row: IgnoredRecord): void {
      if (this.linkForm.busy || !this.ignoredLinkOffered(row)) return;
      const jira = row.provider === 'JIRA';
      this.openLinkForm();
      this.linkForm.integrationId = row.integrationId;
      this.linkForm.jiraKey = (jira ? row.recordId : row.counterpart) || '';
      this.linkForm.freshTicketId = (jira ? row.counterpart : row.recordId) || '';
      if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        void this.$nextTick?.(() => {
          document.getElementById('link-form')?.scrollIntoView?.({ block: 'nearest' });
          document.getElementById('link-form-rule')?.focus?.();
        });
      }
    },

    /**
     * Loads the ignored records of the selected rule. Switching the rule, leaving the view or the page drops a late
     * answer; a 401 stays silent (the client is redirecting to the login page); a 404 means the rule is gone.
     */
    async fetchIgnoredRecords(): Promise<void> {
      const seq = ++this.ignoredSeq;
      const id = this.ignoredIntegrationId;
      if (!id) {
        this.ignoredRows = [];
        this.ignoredError = '';
        this.ignoredLoading = false;
        return;
      }
      this.ignoredLoading = true;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(id) + '/ignored-records');
        if (seq !== this.ignoredSeq || res.status === 401) return;
        if (res.status === 404) {
          this.ignoredRows = [];
          this.ignoredError = 'This rule no longer exists; select another rule';
          void this.fetchIntegrations();
          return;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data: { records?: IgnoredRecord[] } = await res.json();
        if (seq !== this.ignoredSeq) return;
        this.ignoredRows = data.records || [];
        this.ignoredError = '';
      } catch (e) {
        if (seq !== this.ignoredSeq) return;
        this.ignoredError = 'Ignored records could not be loaded';
        console.error('Failed to load ignored records', e);
      } finally {
        if (seq === this.ignoredSeq) this.ignoredLoading = false;
      }
    },

    /**
     * Lets the rule create a counterpart for a record again (removes its ignored row) after a confirmation. Nothing is
     * synced, restored or written to Jira or Freshworks. Declining, leaving the page, or switching the view or the rule
     * while the question is open sends nothing; a late answer after a rule switch is reported but never touches the
     * list of the other rule.
     */
    async removeIgnoredRecord(row: IgnoredRecord): Promise<void> {
      if (this.ignoredBusy[row.id]) return;
      const rule = this.integrations.find(i => i.id === row.integrationId);
      const ruleName = rule ? (rule.name || 'Unnamed integration') : this.getIntegrationName(row.integrationId);
      const jira = row.provider === 'JIRA';
      const record = this.ignoredRecordLabel(row);
      const recordText = (jira ? 'Jira issue ' : 'Freshworks ticket ') + record;
      const other = jira ? 'Freshworks ticket' : 'Jira issue';
      const pair = row.counterpart ? this.ignoredCounterpartLabel(row) : '';
      const creates = !rule || rule.direction === 'BIDIRECTIONAL' || rule.direction === (jira ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA');
      const message = 'Let rule “' + ruleName + '” create a ' + other + ' for ' + recordText + ' again?\n\n'
        + (creates
          ? 'From now on, a scheduled check that finds ' + record + ' changed, a manual sync or a migration under this rule can create a new ' + other + ' for it'
            + (pair ? ', a second copy next to its former pair ' + pair + ', which stays as it is.' : '.')
          : 'This rule syncs only ' + (jira ? 'Freshworks to Jira' : 'Jira to Freshworks') + ', so it creates no ' + other + ' for ' + record + ' unless its direction changes.')
        + (rule && !rule.enabled ? ' The rule is disabled; this applies once it is enabled.' : '')
        + '\n\nNothing is sent now: no sync runs, the old pair is not restored and no record is created in Jira or Freshworks.'
        + (pair && this.ignoredLinkOffered(row) ? '\n\nTo pair ' + record + ' with ' + pair + ' again instead, cancel and use Link existing pair on this row.' : '');
      const counterpartRow = this.ignoredCounterpartRow(row);
      const details = ['Connection: ' + this.ignoredConnectionText(row), ...(counterpartRow ? [this.ignoredRecordLabel(counterpartRow) + ' stays ignored by this rule'] : []), 'Ignored records of other rules stay as they are'];
      // Leaving the page bumps linkPushSeq; switching the view or the rule changes what the answer would apply to: then nothing is sent.
      const seq = this.linkPushSeq;
      const integrationId = row.integrationId;
      if (!await this.askConfirm({ title: 'Allow re-creation', message, details, confirmLabel: 'Allow re-creation', tone: 'danger' })
        || seq !== this.linkPushSeq || this.linksView !== 'ignored' || this.ignoredIntegrationId !== integrationId) return;

      this.ignoredBusy = { ...this.ignoredBusy, [row.id]: true };
      const label = record + ' in rule “' + ruleName + '”';
      let outcome: LinkPushOutcome;
      let reload = false;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(integrationId) + '/ignored-records/' + encodeURIComponent(row.id), { method: 'DELETE' });
        if (seq !== this.linkPushSeq || res.status === 401) return;
        const data: { error?: string } = await res.json().catch(() => ({}));
        if (seq !== this.linkPushSeq) return;
        if (res.ok) {
          outcome = { tone: 'success', text: 'No longer ignored; the rule may create a counterpart for it again' };
          reload = true;
        } else if (res.status === 404 && data.error === 'Ignored record not found') {
          outcome = { tone: 'skipped', text: 'Already removed: another tab or a link of the record lifted it meanwhile' };
          reload = true;
        } else {
          outcome = { tone: 'failed', text: data.error || 'Removing failed (HTTP ' + res.status + ')' };
          reload = res.status === 404;
        }
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        outcome = { tone: 'failed', text: (e as Error).message };
      } finally {
        const rest = { ...this.ignoredBusy };
        delete rest[row.id];
        this.ignoredBusy = rest;
      }
      this.linkLastPush = { label, ...outcome };
      this.notify(label + ': ' + outcome.text, ({ failed: 'error', success: 'success' } as Record<string, string>)[outcome.tone] || 'info');
      if (reload && this.linksView === 'ignored' && this.ignoredIntegrationId === integrationId) void this.fetchIgnoredRecords();
    },
  } satisfies ThisType<App>;
}
