import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { ErrorCategory, InboxDetails, InboxIntent, InboxJob, InboxJobGroup, InboxJobGroupPage, RejectIntentResponse } from '../dto.js';
import { NO_LOG_FILTERS } from '../urlState.js';
import { plural } from './confirm.js';

/** The Resolve form of one uncertain creation, keyed by its marker. */
export interface InboxResolveEntry {
  target: string;
  busy: boolean;
  error: string;
  /** The request the row last sent (Resolve or Reject); its button shows the spinner while `busy`. */
  action?: 'resolve' | 'reject';
}

/** The two views of the Failed jobs section: the newest jobs as a flat list, or the jobs grouped by rule and cause. */
export type InboxJobsView = 'list' | 'groups';

/** The failure categories of a job group, in the order of the Category filter, with their labels. */
const INBOX_CATEGORIES: ReadonlyArray<{ id: ErrorCategory; label: string }> = [
  { id: 'VALIDATION', label: 'Validation' },
  { id: 'AUTH', label: 'Authentication' },
  { id: 'NOT_FOUND', label: 'Not found' },
  { id: 'RATE_LIMIT', label: 'Rate limit' },
  { id: 'UPSTREAM_OUTAGE', label: 'Provider outage' },
  { id: 'NETWORK_ERROR', label: 'Network' },
  { id: 'CONFLICT', label: 'Conflict' },
  { id: 'UNKNOWN', label: 'Other' },
];

/** What `GET /api/inbox/job-groups/:id?record=` accepts: a Jira key, or a Freshworks ticket id with an optional `#`. */
const INBOX_RECORD_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_]{0,49}-\d{1,15}|#?[1-9]\d{0,14})$/;

/** First row of the last page of `total` rows, for a page that moved past the end. */
function lastPageOffset(total: number, size: number): number {
  return Math.floor((total - 1) / size) * size;
}

/**
 * The Inbox page: everything failing or blocked across all integrations (GET /api/inbox) and the sidebar badge, which
 * reads the counts the health report carries. The page loads only while it is shown: on entering it, with the
 * 16-second health refresh and after its own actions.
 */
export function inboxPart(api: ApiClient) {
  return {
    inbox: null as InboxDetails | null,
    inboxLoading: false,
    inboxError: false,
    inboxSeq: 0,
    inboxResolve: {} as Record<string, InboxResolveEntry>,

    /** Failed jobs view, kept in this browser (`syncHub.inboxJobsView`; only the exact value `groups` selects the groups). */
    inboxJobsView: (() => { try { return localStorage.getItem('syncHub.inboxJobsView') === 'groups' ? 'groups' : 'list'; } catch (_e) { return 'list'; } })() as InboxJobsView,
    /** Filters of the group list, sent to the server: a rule id, a direction and a category; '' is no filter. */
    inboxGroupRule: '',
    inboxGroupDirection: '',
    inboxGroupCategory: '',
    inboxGroupsOffset: 0,
    inboxGroupsPageSize: 50,
    /** The open group (drill-down), its page of jobs, and the record search over them. */
    inboxGroupId: null as string | null,
    inboxGroupPage: null as InboxJobGroupPage | null,
    inboxGroupJobsOffset: 0,
    inboxGroupJobsPageSize: 50,
    /** Text of the record search input, and the value last sent. */
    inboxGroupRecord: '',
    inboxGroupRecordApplied: '',
    /** Why the record search sent nothing; empty when the last search was valid. */
    inboxGroupRecordError: '',
    inboxGroupLoading: false,
    inboxGroupError: false,
    inboxGroupSeq: 0,

    /** Items of the sidebar badge; 0 while the health report or its Inbox counts are unknown. */
    get inboxCount(): number {
      return this.health?.inbox?.total ?? 0;
    },

    /** Entering the Inbox starts it fresh and reloads the rules, which decide the push buttons and the rule jumps. */
    openInboxPage(): void {
      this.inbox = null;
      this.inboxResolve = {};
      this.linkPushes = {};
      this.linkLastPush = null;
      this.unlinkSuppress = {};
      this.closeInboxGroup();
      this.inboxGroupRule = '';
      this.inboxGroupDirection = '';
      this.inboxGroupCategory = '';
      this.inboxGroupsOffset = 0;
      void this.fetchIntegrations();
      void this.fetchInbox();
    },

    /** Leaving the Inbox drops a request in flight and stops push tracking; queued jobs keep running. */
    leaveInboxPage(): void {
      this.inboxSeq++;
      this.inboxGroupSeq++;
      this.linkPushSeq++;
      this.inboxLoading = false;
      this.inboxGroupLoading = false;
    },

    /**
     * Loads the Inbox; a failed load keeps the last result and sets inboxError. In the By cause view it asks for one page
     * of the job groups with the filters set; a page that moved past the end is clamped to the last one and loaded once
     * more. A successful load also refreshes the open group, so the 16-second refresh and every action reach it.
     */
    async fetchInbox(clamped = false): Promise<void> {
      const seq = ++this.inboxSeq;
      const grouped = this.inboxJobsView === 'groups';
      let clampTo: number | null = null;
      this.inboxLoading = true;
      try {
        const res = await api.request(grouped ? '/api/inbox?view=groups&limit=' + this.inboxGroupsPageSize + '&offset=' + this.inboxGroupsOffset + this.inboxGroupFilterQuery() : '/api/inbox');
        if (seq !== this.inboxSeq) return;
        if (res.status === 401) return;
        const data = res.ok ? await res.json() : null;
        if (seq !== this.inboxSeq) return;
        if (!data || !data.items) throw new Error('HTTP ' + res.status);
        this.inbox = data;
        this.inboxError = false;
        const groups = grouped ? data.jobGroups : null;
        if (groups && !groups.items.length && groups.total > 0 && this.inboxGroupsOffset > 0) clampTo = lastPageOffset(groups.total, this.inboxGroupsPageSize);
        // The open group is hidden while the jobs group cannot be checked; it reloads once it can.
        else if (grouped && this.inboxGroupId && this.inboxJobsChecked) void this.fetchInboxGroup();
      } catch (e) {
        if (seq !== this.inboxSeq) return;
        this.inboxError = true;
        // The rows of the last answer stay, so the offset stays with them.
        if (grouped && this.inbox?.jobGroups) this.inboxGroupsOffset = this.inbox.jobGroups.offset;
        console.error('Failed to load the inbox', e);
      } finally {
        if (seq === this.inboxSeq) this.inboxLoading = false;
      }
      if (clampTo !== null && !clamped && seq === this.inboxSeq) {
        this.inboxGroupsOffset = clampTo;
        await this.fetchInbox(true);
      }
    },

    // --- Failed jobs by cause -------------------------------------------------------

    /** The group filters as a query string tail; only the set ones are sent. */
    inboxGroupFilterQuery(): string {
      let query = '';
      if (this.inboxGroupRule) query += '&integrationId=' + encodeURIComponent(this.inboxGroupRule);
      if (this.inboxGroupDirection) query += '&direction=' + encodeURIComponent(this.inboxGroupDirection);
      if (this.inboxGroupCategory) query += '&category=' + encodeURIComponent(this.inboxGroupCategory);
      return query;
    },

    /** Switches the Failed jobs view; the choice is kept in this browser. Closes the open group and reloads. */
    setInboxJobsView(view: InboxJobsView): void {
      if (view === this.inboxJobsView) return;
      this.inboxJobsView = view;
      try { localStorage.setItem('syncHub.inboxJobsView', view); } catch (_e) { /* storage unavailable */ }
      this.inboxGroupsOffset = 0;
      this.closeInboxGroup();
      void this.fetchInbox();
    },

    /** A group filter select changed (its value is already in the state): first page, no open group, load. */
    onInboxGroupFilterChange(): void {
      this.inboxGroupsOffset = 0;
      this.closeInboxGroup();
      void this.fetchInbox();
    },

    clearInboxGroupFilters(): void {
      this.inboxGroupRule = '';
      this.inboxGroupDirection = '';
      this.inboxGroupCategory = '';
      this.onInboxGroupFilterChange();
    },

    get inboxGroupFiltersActive(): boolean {
      return Boolean(this.inboxGroupRule || this.inboxGroupDirection || this.inboxGroupCategory);
    },

    /** The rule filter's options: every rule by name; a selected id that no rule has any more stays as "Deleted rule". */
    inboxGroupRuleOptions(): Array<{ id: string; name: string }> {
      const options = [...this.integrations, ...this.invalidIntegrations].map(rule => ({ id: rule.id, name: rule.name || 'Unnamed rule' }));
      if (this.inboxGroupRule && !options.some(option => option.id === this.inboxGroupRule)) options.push({ id: this.inboxGroupRule, name: 'Deleted rule' });
      return options;
    },

    /** The categories of the Category filter, with their labels. */
    inboxCategoryOptions(): Array<{ id: string; label: string }> {
      return INBOX_CATEGORIES.map(category => ({ ...category }));
    },

    /** Sentence-case label of a failure category; the raw value for one this version does not know. */
    inboxCategoryLabel(category: string): string {
      return INBOX_CATEGORIES.find(c => c.id === category)?.label ?? category;
    },

    /** The jobs group could be evaluated: while it cannot ("Could not be checked"), the card shows nothing else. */
    get inboxJobsChecked(): boolean {
      return !this.inbox?.unavailable.includes('jobs');
    },

    /**
     * The group list of the By cause view: 'loading' until the answer has it, 'failed' when that load failed and nothing
     * is in flight, 'unavailable' when the server could not group.
     */
    get inboxGroupsState(): 'loading' | 'failed' | 'unavailable' | 'ready' {
      const groups = this.inbox?.jobGroups;
      if (groups === null) return 'unavailable';
      if (groups) return 'ready';
      return this.inboxError && !this.inboxLoading ? 'failed' : 'loading';
    },

    /** The groups on the shown page. */
    get inboxGroups(): InboxJobGroup[] {
      return this.inbox?.jobGroups?.items ?? [];
    },

    /** The group rows: the open group alone, otherwise the groups of the page. */
    get inboxGroupRows(): InboxJobGroup[] {
      if (!this.inboxGroupId) return this.inboxGroups;
      const group = this.inboxOpenGroup;
      return group ? [group] : [];
    },

    /** '344 failed jobs in 2 groups' for the groups matching the filters; empty before the groups are known. */
    get inboxGroupsSummary(): string {
      const groups = this.inbox?.jobGroups;
      if (!groups) return '';
      return plural(groups.jobs, 'failed job') + ' in ' + plural(groups.total, 'group');
    },

    /** '342 jobs · 341 records' of one group. */
    inboxGroupCounts(group: InboxJobGroup): string {
      return plural(group.jobs, 'job') + ' · ' + plural(group.records, 'record');
    },

    /** The rule a group belongs to: its name, 'Rule no longer exists' when it has an id but no name, 'No rule' otherwise. */
    inboxGroupRuleLabel(group: InboxJobGroup): string {
      return group.integrationName || (group.integrationId ? 'Rule no longer exists' : 'No rule');
    },

    /** The hint of a group's cause has a button (jump to the setting): then it replaces "Edit rule". */
    inboxGroupHasHintAction(group: InboxJobGroup): boolean {
      return !!this.errorHintFor(group.cause, group.integrationId)?.action;
    },

    /** '1–50 of 342' groups; empty when there are none. */
    get inboxGroupsRangeLabel(): string {
      const total = this.inbox?.jobGroups?.total ?? 0;
      // The total can shrink below the shown offset until the clamped load arrives.
      if (this.inboxGroupsOffset >= total) return '';
      const from = this.inboxGroupsOffset + 1;
      const to = Math.min(this.inboxGroupsOffset + this.inboxGroupsPageSize, total);
      return `${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()}`;
    },

    /** The shown page is the last one of the groups. */
    get inboxGroupsAtEnd(): boolean {
      return this.inboxGroupsOffset + this.inboxGroupsPageSize >= (this.inbox?.jobGroups?.total ?? 0);
    },

    inboxGroupsPage(direction: number): void {
      const next = this.inboxGroupsOffset + direction * this.inboxGroupsPageSize;
      if (next < 0 || next >= (this.inbox?.jobGroups?.total ?? 0)) return;
      this.inboxGroupsOffset = next;
      void this.fetchInbox();
    },

    /** The open group: from its loaded page, otherwise from the group list; null when neither has it. */
    get inboxOpenGroup(): InboxJobGroup | null {
      if (!this.inboxGroupId) return null;
      if (this.inboxGroupPage) return this.inboxGroupPage.group;
      return this.inboxGroups.find(group => group.id === this.inboxGroupId) ?? null;
    },

    /** The job rows of the Failed jobs section: the newest jobs in the list view, the open group's page in By cause. */
    get inboxJobRows(): InboxJob[] {
      if (this.inboxJobsView === 'groups') return this.inboxGroupPage?.jobs ?? [];
      return this.inbox?.items.jobs ?? [];
    },

    /** Opens a group: its jobs, newest first, from the first page and without a record search. */
    openInboxGroup(id: string): void {
      this.inboxGroupId = id;
      this.inboxGroupPage = null;
      this.inboxGroupJobsOffset = 0;
      this.inboxGroupRecord = '';
      this.inboxGroupRecordApplied = '';
      this.inboxGroupRecordError = '';
      this.inboxGroupError = false;
      void this.fetchInboxGroup();
      void this.$nextTick(() => document.getElementById('inbox-groups-back')?.focus());
    },

    /** Back to the group list; drops a request in flight. */
    closeInboxGroup(): void {
      this.inboxGroupSeq++;
      this.inboxGroupLoading = false;
      this.inboxGroupId = null;
      this.inboxGroupPage = null;
      this.inboxGroupJobsOffset = 0;
      this.inboxGroupRecord = '';
      this.inboxGroupRecordApplied = '';
      this.inboxGroupRecordError = '';
      this.inboxGroupError = false;
    },

    /**
     * The All groups button: back to the list, and the focus to the Show jobs button of the group that was open (the
     * button hid itself), or to the first group control when that group is gone. The filters, view switches and page
     * entry also close the group but leave the focus where it is.
     */
    backToInboxGroups(): void {
      const id = this.inboxGroupId;
      this.closeInboxGroup();
      void this.$nextTick(() => {
        const button = id ? document.getElementById('inbox-group-show-' + id) : null;
        (button ?? document.querySelector<HTMLElement>('[id^="inbox-group-show-"]') ?? document.getElementById('inbox-group-rule'))?.focus();
      });
    },

    /**
     * Loads the open group's page of jobs; a failed load keeps the last page and sets inboxGroupError. A page that moved
     * past the end is clamped to the last one and loaded once more.
     */
    async fetchInboxGroup(clamped = false): Promise<void> {
      const id = this.inboxGroupId;
      if (!id) return;
      const seq = ++this.inboxGroupSeq;
      let clampTo: number | null = null;
      this.inboxGroupLoading = true;
      try {
        const record = this.inboxGroupRecordApplied;
        const res = await api.request('/api/inbox/job-groups/' + encodeURIComponent(id) + '?limit=' + this.inboxGroupJobsPageSize + '&offset=' + this.inboxGroupJobsOffset + (record ? '&record=' + encodeURIComponent(record) : ''));
        if (seq !== this.inboxGroupSeq) return;
        if (res.status === 401) return;
        const data: InboxJobGroupPage | null = res.ok ? await res.json() : null;
        if (seq !== this.inboxGroupSeq) return;
        if (!data || !Array.isArray(data.jobs)) throw new Error('HTTP ' + res.status);
        this.inboxGroupPage = data;
        this.inboxGroupError = false;
        if (!data.jobs.length && data.total > 0 && this.inboxGroupJobsOffset > 0) clampTo = lastPageOffset(data.total, this.inboxGroupJobsPageSize);
      } catch (e) {
        if (seq !== this.inboxGroupSeq) return;
        this.inboxGroupError = true;
        if (this.inboxGroupPage) this.inboxGroupJobsOffset = this.inboxGroupPage.offset;
        console.error('Failed to load the failed jobs of a group', e);
      } finally {
        if (seq === this.inboxGroupSeq) this.inboxGroupLoading = false;
      }
      if (clampTo !== null && !clamped && seq === this.inboxGroupSeq) {
        this.inboxGroupJobsOffset = clampTo;
        await this.fetchInboxGroup(true);
      }
    },

    /** '1–50 of 342' jobs of the open group (the ones matching the record search); empty when there are none. */
    get inboxGroupJobsRangeLabel(): string {
      const total = this.inboxGroupPage?.total ?? 0;
      if (this.inboxGroupJobsOffset >= total) return '';
      const from = this.inboxGroupJobsOffset + 1;
      const to = Math.min(this.inboxGroupJobsOffset + this.inboxGroupJobsPageSize, total);
      return `${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()}`;
    },

    /** The shown page is the last one of the open group's jobs. */
    get inboxGroupJobsAtEnd(): boolean {
      return this.inboxGroupJobsOffset + this.inboxGroupJobsPageSize >= (this.inboxGroupPage?.total ?? 0);
    },

    inboxGroupJobsPage(direction: number): void {
      const next = this.inboxGroupJobsOffset + direction * this.inboxGroupJobsPageSize;
      if (next < 0 || next >= (this.inboxGroupPage?.total ?? 0)) return;
      this.inboxGroupJobsOffset = next;
      void this.fetchInboxGroup();
    },

    /** Searches the open group's jobs for a record (a Jira key or a Freshworks ticket id), from the first page. */
    applyInboxGroupRecord(): void {
      const record = this.inboxGroupRecord.trim();
      if (record && !INBOX_RECORD_PATTERN.test(record)) {
        // The route answers 400 for it: send nothing and keep the rows and the search that are on screen.
        this.inboxGroupRecordError = 'Enter a Jira key such as SD-1 or a Freshworks ticket id such as 105';
        return;
      }
      this.inboxGroupRecordError = '';
      this.inboxGroupRecord = record;
      this.inboxGroupRecordApplied = record;
      this.inboxGroupJobsOffset = 0;
      void this.fetchInboxGroup();
    },

    clearInboxGroupRecord(): void {
      this.inboxGroupRecord = '';
      this.applyInboxGroupRecord();
    },

    /** The record a failed job names: its Jira key, else its Freshworks ticket, else the job id. */
    inboxJobLabel(job: InboxJob): string {
      return job.jiraKey || (job.freshTicketId ? '#' + job.freshTicketId : job.id);
    },

    /** The browser URL of the record `inboxJobLabel` shows; empty when the server could not build one (only http(s) is linked). */
    inboxJobUrl(job: InboxJob): string {
      const url = job.jiraKey ? job.jiraUrl : job.freshTicketId ? job.freshUrl : null;
      return url && /^https?:\/\//i.test(url) ? url : '';
    },

    /** Opens Activity logs for the record a failed job names, under its rule. */
    openInboxJobLogs(job: InboxJob): void {
      this.setLogFilters({ ...NO_LOG_FILTERS, search: job.jiraKey || '#' + job.freshTicketId, integrationId: job.integrationId || '' });
      this.tab = 'logs';
    },

    /** Opens the rule in the wizard (saved there as a whole rule), or the Integrations tab when it is not loaded. */
    openInboxRule(id: string): void {
      const rule = this.integrations.find(r => r.id === id);
      if (rule) this.openWizardEdit(rule);
      else this.tab = 'integrations';
    },

    /** Opens the connection dialog, or the Connections tab when the connection is not loaded. */
    openInboxConnection(id: string): void {
      const connection = this.connectionById(id);
      if (connection) this.openConnectionModal(connection.type, connection);
      else this.tab = 'connections';
    },

    /** Switches to another tab, on the Queue page with the given status selected. */
    openInboxTab(tab: string, queueStatus?: string): void {
      if (queueStatus) this.queueStatus = queueStatus;
      this.tab = tab;
    },

    /** Text of the Resolve input of an uncertain creation; empty before anything was typed. */
    inboxResolveTarget(marker: string): string {
      return this.inboxResolve[marker]?.target || '';
    },

    /** A Resolve or Reject of the uncertain creation is running. */
    inboxResolveBusy(marker: string): boolean {
      return !!this.inboxResolve[marker]?.busy;
    },

    /** The button of this request shows the spinner: the row is busy and sent it. */
    inboxResolveSending(marker: string, action: 'resolve' | 'reject'): boolean {
      return this.inboxResolveBusy(marker) && this.inboxResolve[marker]?.action === action;
    },

    /** Error of the last Resolve or Reject of the uncertain creation; empty when none. */
    inboxResolveError(marker: string): string {
      return this.inboxResolve[marker]?.error || '';
    },

    setInboxResolveTarget(marker: string, target: string): void {
      this.inboxResolve = { ...this.inboxResolve, [marker]: { ...this.inboxResolve[marker], target, busy: this.inboxResolve[marker]?.busy ?? false, error: '' } };
    },

    /**
     * Records the target an uncertain creation produced (the record that contains its marker). The server reads
     * the target and checks the marker, so there is no confirmation; nothing is created.
     */
    async resolveInboxIntent(intent: InboxIntent): Promise<void> {
      const marker = intent.marker;
      if (this.inboxResolve[marker]?.busy) return;
      const update = (next: Partial<InboxResolveEntry>) => {
        this.inboxResolve = { ...this.inboxResolve, [marker]: { ...(this.inboxResolve[marker] ?? { target: '', busy: false, error: '' }), ...next } };
      };
      const raw = String(this.inboxResolve[marker]?.target || '').trim();
      let body: Record<string, unknown>;
      if (intent.direction === 'JIRA_TO_FRESH') {
        const id = raw.replace(/^#/, '');
        if (!/^[1-9]\d*$/.test(id)) { update({ error: 'Enter the Freshworks ticket ID that contains the marker, such as 105' }); return; }
        body = { direction: intent.direction, sourceId: intent.sourceId, freshTicketId: Number(id) };
      } else {
        const key = raw.toUpperCase();
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) { update({ error: 'Enter the Jira issue key that contains the marker, such as SD-101' }); return; }
        body = { direction: intent.direction, sourceId: intent.sourceId, jiraKey: key };
      }
      update({ busy: true, action: 'resolve', error: '' });
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(intent.integrationId) + '/creation-intents/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { update({ busy: false, error: data.error || 'Resolve failed (HTTP ' + res.status + ')' }); return; }
        const held = data.queued && data.maintenance ? '. ' + this.heldNote(data.maintenance) : '';
        this.notify(data.queued ? 'Resolved: the queued sync links the pair' + held : 'Resolved; nothing was queued because the rule is disabled or does not sync this direction',
          data.queued && !held ? 'success' : 'info');
        const { [marker]: _resolved, ...rest } = this.inboxResolve;
        this.inboxResolve = rest;
        await this.fetchInbox();
        void this.fetchHealth();
      } catch (e) {
        update({ busy: false, error: (e as Error).message });
      }
    },

    /**
     * Rejects an uncertain creation so the next sync creates the record again with the same marker. The server first
     * searches the target for the marker and refuses when a record has it (that one is resolved instead); when the
     * search cannot be completed, a second question asks whether the operator searched for the marker.
     */
    async rejectInboxIntent(intent: InboxIntent): Promise<void> {
      const marker = intent.marker;
      if (this.inboxResolve[marker]?.busy) return;
      const update = (next: Partial<InboxResolveEntry>) => {
        this.inboxResolve = { ...this.inboxResolve, [marker]: { ...(this.inboxResolve[marker] ?? { target: '', busy: false, error: '' }), ...next } };
      };
      const toFresh = intent.direction === 'JIRA_TO_FRESH';
      const source = toFresh ? 'Jira ' + intent.sourceId : 'Freshworks ticket #' + intent.sourceId;
      const queues = intent.ruleEnabled && (intent.ruleDirection === 'BIDIRECTIONAL' || intent.ruleDirection === intent.direction);
      const details = [
        'Marker: ' + marker,
        'Source: ' + source,
        'Rule: ' + (intent.integrationName || intent.integrationId),
        queues ? 'The next sync creates the record again with the same marker' : 'Nothing is queued: the rule is disabled or does not sync this direction',
        // The server deletes every FAILED job of the source record in this rule, also ones listed elsewhere in the Inbox.
        'Deleted: the failed sync jobs of this record' + (intent.failedJobs > 0 ? ' (' + intent.failedJobs + ' listed under it)' : ''),
      ];
      // Leaving the page while a dialog is open bumps linkPushSeq: then nothing is sent.
      const seq = this.linkPushSeq;
      if (!await this.askConfirm({
        title: 'Reject uncertain creation',
        message: 'Reject the uncertain creation of ' + source + '?\n\n'
          + 'The server first searches the ' + (toFresh ? 'Freshworks tickets' : 'Jira issues') + ' for the marker and refuses if one has it. '
          + 'A record that lost its marker or is not yet indexed is not found, and would be duplicated.',
        details,
        confirmLabel: 'Reject and allow retry',
        tone: 'danger'
      }) || seq !== this.linkPushSeq) return;

      const url = '/api/integrations/' + encodeURIComponent(intent.integrationId) + '/creation-intents/reject';
      // createdAt names the attempt: a reopened one keeps the marker but restarts it, so an old row cannot reject it.
      const body: Record<string, unknown> = { direction: intent.direction, sourceId: intent.sourceId, marker, createdAt: intent.createdAt, noRecordContainsMarker: true };
      try {
        for (;;) {
          update({ busy: true, action: 'reject', error: '' });
          const res = await api.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const data: RejectIntentResponse = await res.json().catch(() => ({}));
          if (res.ok) {
            const held = data.queued && data.maintenance ? '. ' + this.heldNote(data.maintenance) : '';
            this.notify(data.queued ? 'Rejected: the queued sync creates the record again' + held : 'Rejected; nothing was queued because the rule is disabled or does not sync this direction',
              data.queued && !held ? 'success' : 'info');
            const { [marker]: _rejected, ...rest } = this.inboxResolve;
            this.inboxResolve = rest;
            await this.fetchInbox();
            void this.fetchHealth();
            return;
          }
          const found = res.status === 409 && Array.isArray(data.found) ? data.found.map(r => (r.jiraKey ? r.jiraKey : '#' + r.freshTicketId)) : [];
          if (found.length) {
            update({ target: found[0].replace(/^#/, ''), busy: false, error: 'A record containing the marker exists: ' + found.join(', ') + '; resolve the creation with it instead' });
            return;
          }
          const error = data.error || 'Reject failed (HTTP ' + res.status + ')';
          update({ busy: false, error });
          if (res.status !== 409 || !data.searchIncomplete || body.markerSearchedManually || seq !== this.linkPushSeq) return;
          if (!await this.askConfirm({
            title: 'Marker search incomplete',
            message: error + '\n\nReject anyway only if you searched for the marker yourself and no record contains it; otherwise a duplicate is created.',
            details,
            confirmLabel: 'I searched; reject anyway',
            tone: 'danger'
          }) || seq !== this.linkPushSeq) return;
          body.markerSearchedManually = true;
        }
      } catch (e) {
        update({ busy: false, error: (e as Error).message });
      }
    },
  } satisfies ThisType<App>;
}
