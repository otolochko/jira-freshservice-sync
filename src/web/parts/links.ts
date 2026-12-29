import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule, LinkDetails, LinkPendingItem, LinkRow, LinkRunSummary, LinkSideState, LinkState, QueueJob, SyncLogRun } from '../dto.js';
import { NO_LOG_FILTERS } from '../urlState.js';

/** A manual push a pair offers from one side. */
export interface LinkPushOption {
  label: string;
  resume: boolean;
  retry: boolean;
}

export interface LinkPushOptions {
  jira: LinkPushOption | null;
  fresh: LinkPushOption | null;
  notes: string[];
}

/** Tone (status dot) and text of a finished push, link or unlink. */
export interface LinkPushOutcome {
  tone: string;
  text: string;
}

/** The queue job of a push as far as its tracking reads it. */
export type TrackedJob = Pick<QueueJob, 'status' | 'attempts'> & { lastError?: string | null };

/** A field of the last synced state of one record of a pair. */
export type LinkSideField = 'status' | 'priority' | 'assignee' | 'updatedAt';

const FRESH_STATUSES: Record<number, string> = { 2: 'Open', 3: 'Pending', 4: 'Resolved', 5: 'Closed' };
const FRESH_PRIORITIES: Record<number, string> = { 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Urgent' };
const JIRA_STATUS_CATEGORIES: Record<string, string> = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

/**
 * The Synced issues tab: the paginated link list (GET /api/links), link state labels, manual pushes and their job tracking,
 * and the switch between its two views, the pairs and the ignored records (ignoredRecords.ts).
 */
export function linksPart(api: ApiClient) {
  return {
    linksPageSize: 50,
    linksQuery: '',
    linksSearched: '',
    linksRows: [] as LinkRow[],
    linksTotal: 0,
    linksOffset: 0,
    linksLoading: false,
    linksError: false,
    linksSeq: 0,
    linksAttention: false,
    /** Which view of the page is shown: the pairs or the ignored records of a rule; entering the page shows the pairs. */
    linksView: 'pairs' as 'pairs' | 'ignored',
    /** The rule the list is narrowed to ('' for all): set by openLinksForRule, kept by openLinksPage, cleared on leaving. */
    linksIntegrationId: '',
    /** A search for the next entry into the page (openLinksForRecord): openLinksPage resets the box, then takes it. */
    linksOpenQuery: '',
    expandedLinkId: null as string | null,
    /** A pair to expand on the next entry into the page or load (openLinksForPair); fetchLinks takes it. */
    linksOpenPairId: '',
    /** Details of the expanded pair (GET /api/links/:id/details); a request answers only while its sequence is current. */
    linkDetails: null as LinkDetails | null,
    linkDetailsLoading: false,
    linkDetailsError: '',
    linkDetailsSeq: 0,
    linkPushes: {} as Record<string, LinkPushOutcome & { busy: boolean }>,
    linkLastPush: null as (LinkPushOutcome & { label: string }) | null,
    linkPushSeq: 0,
    linksTimer: null as number | null,

    // Synced issues page: the list loads on entering the page, search, paging and after a push; only a push in progress polls its own queue job.
    get linksRangeLabel(): string {
      if (!this.linksTotal) return '';
      const from = this.linksOffset + 1;
      const to = Math.min(this.linksOffset + this.linksPageSize, this.linksTotal);
      return `${from.toLocaleString()}–${to.toLocaleString()} of ${this.linksTotal.toLocaleString()}`;
    },

    /** Switches between the pairs and the ignored records; the ignored view loads on entering, and the hidden one drops a late answer. */
    setLinksView(view: 'pairs' | 'ignored'): void {
      if (this.linksView === view) return;
      this.linksView = view;
      if (view === 'ignored') {
        this.openIgnoredRecords();
      } else {
        this.ignoredSeq++;
        this.ignoredLoading = false;
      }
    },

    /** Entering the Synced issues page starts it fresh and reloads the rules, which decide the push buttons. */
    openLinksPage(): void {
      this.linksQuery = this.linksOpenQuery;
      this.linksOpenQuery = '';
      this.linksSearched = '';
      this.linksOffset = 0;
      this.linksRows = [];
      this.linksTotal = 0;
      this.linksAttention = false;
      this.linksView = 'pairs';
      this.resetIgnoredRecords();
      this.expandedLinkId = null;
      this.resetLinkDetails();
      this.linkPushes = {};
      this.linkLastPush = null;
      this.linkFormOpen = false;
      this.unlinkSuppress = {};
      void this.fetchIntegrations();
      void this.fetchLinks();
    },

    /** Leaving the page stops a pending search, a list request and push tracking; queued jobs keep running. The rule filter ends here. */
    leaveLinksPage(): void {
      clearTimeout(this.linksTimer ?? undefined);
      this.linksTimer = null;
      this.linksSeq++;
      this.linkPushSeq++;
      this.linksLoading = false;
      this.linksIntegrationId = '';
      this.linksOpenPairId = '';
      this.resetLinkDetails();
      this.resetIgnoredRecords();
    },

    /** Opens the Synced issues page narrowed to one rule (the linked count of a rule row). */
    openLinksForRule(id: string): void {
      this.setLinksView('pairs');
      this.linksIntegrationId = id;
      if (this.tab !== 'links') {
        this.tab = 'links';
        return;
      }
      this.linksOffset = 0;
      void this.fetchLinks();
    },

    /** Opens the Synced issues page narrowed to one rule and searching one record (a Jira key or `#id`). */
    openLinksForRecord(integrationId: string, query: string): void {
      this.setLinksView('pairs');
      this.linksIntegrationId = integrationId;
      if (this.tab !== 'links') {
        // Entering the page resets the search box; openLinksPage takes this one instead.
        this.linksOpenQuery = query;
        this.tab = 'links';
        return;
      }
      this.linksQuery = query;
      this.linksOffset = 0;
      void this.fetchLinks();
    },

    /**
     * Opens the Synced issues page on one pair, expanded with its details (the command palette): narrowed to its rule
     * and searching its Jira key, with the attention filter off. The pair expands once a load lists it (fetchLinks).
     */
    openLinksForPair(pair: Pick<LinkRow, 'id' | 'integrationId' | 'jiraIssueKey' | 'freshTicketId'>): void {
      this.linksOpenPairId = pair.id;
      this.linksAttention = false;
      this.openLinksForRecord(pair.integrationId, pair.jiraIssueKey || '#' + pair.freshTicketId);
    },

    /** Removes the rule filter (its chip) and reloads from the first page. */
    clearLinksRule(): void {
      if (!this.linksIntegrationId) return;
      this.linksIntegrationId = '';
      this.linksOffset = 0;
      void this.fetchLinks();
    },

    /** Switches the "Needs attention" filter and reloads from the first page. */
    setLinksAttention(on: boolean): void {
      if (this.linksAttention === on) return;
      this.linksAttention = on;
      this.linksOffset = 0;
      void this.fetchLinks();
    },

    /** Expands one pair at a time and loads its details; a second click on it collapses it. */
    toggleLink(id: string): void {
      if (this.expandedLinkId === id) {
        this.expandedLinkId = null;
        this.resetLinkDetails();
        return;
      }
      this.expandedLinkId = id;
      void this.fetchLinkDetails(id);
    },

    /** Drops the details of the expanded pair; a request still running is ignored when it answers. */
    resetLinkDetails(): void {
      this.linkDetailsSeq++;
      this.linkDetails = null;
      this.linkDetailsLoading = false;
      this.linkDetailsError = '';
    },

    /** A pair that was unlinked or retired: its row collapses first, so the reload after it asks for no details (404). */
    forgetExpandedLink(id: string): void {
      if (this.expandedLinkId !== id) return;
      this.expandedLinkId = null;
      this.resetLinkDetails();
    },

    /**
     * Loads the details of one pair for its expanded row. Collapsing it, expanding another pair or leaving the page
     * drops a late answer; a 401 stays silent (the client is redirecting to the login page).
     */
    async fetchLinkDetails(id: string): Promise<void> {
      const seq = ++this.linkDetailsSeq;
      if (this.linkDetails?.link?.id !== id) this.linkDetails = null;
      this.linkDetailsLoading = true;
      this.linkDetailsError = '';
      try {
        const res = await api.request('/api/links/' + encodeURIComponent(id) + '/details');
        if (seq !== this.linkDetailsSeq || res.status === 401) return;
        if (res.status === 404) {
          this.linkDetails = null;
          this.linkDetailsError = 'This pair no longer exists';
          return;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data: LinkDetails = await res.json();
        if (seq !== this.linkDetailsSeq) return;
        this.linkDetails = data;
      } catch (e) {
        if (seq !== this.linkDetailsSeq) return;
        this.linkDetailsError = 'The details of this pair could not be loaded';
        console.error('Failed to load the details of a synced pair', e);
      } finally {
        if (seq === this.linkDetailsSeq) this.linkDetailsLoading = false;
      }
    },

    /**
     * Text of one field of the last synced state of a pair: Freshworks status and priority numbers by name, a Jira
     * status with its category, an assignee by the name in the rule's user mappings (else the raw id). '—' when the
     * side or the value was not recorded.
     */
    linkSideText(details: LinkDetails | null, side: 'jira' | 'fresh', field: LinkSideField): string {
      const state = details?.[side];
      const value = state?.[field];
      if (!state || value === undefined) return '—';
      if (field === 'assignee') {
        if (value === null) return 'Unassigned';
        const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === details!.link.integrationId);
        const mapped = (rule?.userSync?.userMappings || []).find(m => side === 'jira' ? m.jiraAccountId === String(value) : Number(m.freshUserId) === Number(value));
        return (side === 'jira' ? mapped?.jiraDisplayName : mapped?.freshName) || String(value);
      }
      if (value === null || value === '') return '—';
      if (field === 'updatedAt') return this.formatDate(String(value));
      const code = /^\d+$/.test(String(value)) ? Number(value) : null;
      if (side === 'fresh' && code !== null) {
        return field === 'status' ? FRESH_STATUSES[code] || 'Status ' + code : FRESH_PRIORITIES[code] || 'Priority ' + code;
      }
      if (field === 'status' && side === 'jira' && state.statusCategory) {
        return String(value) + ' (' + (JIRA_STATUS_CATEGORIES[state.statusCategory] || state.statusCategory) + ')';
      }
      return String(value);
    },

    /**
     * The record the rule preview of a pair runs on: its Jira key only while the key is in the rule's Jira project (the
     * server refuses a moved issue's key), else its Freshworks ticket; null when the rule is not loaded, or when the
     * only record left is one the rule direction does not preview.
     */
    linkPreviewRecord(link: LinkRow): { jiraKey?: string; freshId?: number } | null {
      if (!this.canPreviewLogRecord(link.integrationId, link.jiraIssueKey, link.freshTicketId)) return null;
      const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === link.integrationId)!;
      const project = String(link.jiraIssueKey || '').replace(/-\d+$/, '').toUpperCase();
      if (link.jiraIssueKey && project === String(rule.jiraProjectKey || '').toUpperCase()) return { jiraKey: link.jiraIssueKey, freshId: link.freshTicketId };
      return rule.direction === 'JIRA_TO_FRESH' ? null : { freshId: link.freshTicketId };
    },

    /** Opens the read-only rule preview for a pair (see linkPreviewRecord). */
    previewLink(link: LinkRow): void {
      const record = this.linkPreviewRecord(link);
      if (record) this.openPreviewForRecord(link.integrationId, record.jiraKey, record.freshId);
    },

    /** Opens the Audit logs filtered to a pair: its Freshworks ticket under its rule, as its details list the runs. */
    openLinkLogs(link: LinkRow): void {
      this.setLogFilters({ ...NO_LOG_FILTERS, search: '#' + link.freshTicketId, integrationId: link.integrationId });
      this.tab = 'logs';
    },

    /** Sentence-case label of a link state; empty for an unknown state. */
    linkStateLabel(state: string): string {
      return ({
        ACTIVE: 'Active',
        CLOSED: 'Closed',
        RECOVERY_PENDING: 'Recovery pending',
        NEEDS_REVIEW: 'Needs review',
        MISSING_REMOTE: 'Record missing'
      } as Record<string, string>)[state] || '';
    },

    linkStateClass(state: string): Record<string, boolean> {
      return {
        'status-success': state === 'ACTIVE',
        'status-failed': state === 'NEEDS_REVIEW' || state === 'MISSING_REMOTE',
        'status-skipped': state === 'CLOSED' || state === 'RECOVERY_PENDING'
      };
    },

    /** Status dot class of a push outcome tone (pending shares the gray dot). */
    linkToneClass(tone: string): Record<string, boolean> {
      return {
        'status-success': tone === 'success',
        'status-failed': tone === 'failed',
        'status-skipped': tone === 'skipped' || tone === 'pending'
      };
    },

    /** A push, resync, unlink or retire of the pair is running. */
    linkPushBusy(id: string): boolean {
      return !!this.linkPushes[id]?.busy;
    },

    /** Outcome text of the last push of the pair; empty before one finished. */
    linkPushText(id: string): string {
      return this.linkPushes[id]?.text || '';
    },

    /** Status dot class of the last push of the pair (see linkToneClass). */
    linkPushToneClass(id: string): Record<string, boolean> {
      return this.linkToneClass(this.linkPushes[id]?.tone || '');
    },

    /** Button label of the push a pair offers from one side; empty when that side offers none. */
    linkPushLabel(link: LinkRow, side: 'jira' | 'fresh'): string {
      return this.linkPushOptions(link)[side]?.label || '';
    },

    /** The loaded details belong to this pair. */
    linkDetailsShown(id: string): boolean {
      return this.linkDetails?.link?.id === id;
    },

    /** Last synced state of one record of the expanded pair; null when not recorded or not loaded. */
    linkDetailsSide(side: 'jira' | 'fresh'): LinkSideState | null {
      return this.linkDetails?.[side] || null;
    },

    /** Recent runs of the expanded pair, newest first; none while its details are not loaded. */
    linkDetailsRuns(): LinkRunSummary[] {
      return this.linkDetails?.runs || [];
    },

    /** The expanded pair has older runs than the ones listed. */
    linkDetailsMoreRuns(): boolean {
      return !!this.linkDetails?.moreRuns;
    },

    /** One-line summary of a run of a pair: action, trigger, direction and rule version, the ones recorded. */
    linkRunMeta(run: LinkRunSummary): string {
      return [run.action, run.triggerSource, run.direction ? this.directionLabel(run.direction) : '', run.ruleVersion ? 'rule v' + run.ruleVersion : ''].filter(Boolean).join(' · ');
    },

    /** One-line explanation of a pending item of a link. */
    linkPendingText(item: LinkPendingItem): string {
      switch (item.kind) {
        case 'NEEDS_REVIEW': return 'The creation was recovered without a baseline and waits for a manual resume';
        case 'CREATION_RECOVERY': return 'A creation is still being confirmed (' + (item.direction === 'FRESH_TO_JIRA' ? 'Freshworks to Jira' : 'Jira to Freshworks') + ')';
        case 'POST_CREATE': return 'The initial Jira status transition has not been applied yet';
        case 'JIRA_TRANSITION': return 'A Jira status transition path stopped part way and is finished on the next Freshworks check';
        case 'JIRA_DESCRIPTION': return 'The Jira description images have not been transferred yet';
        case 'MARKER_CLEANUP': return 'The creation marker is still in the ' + (item.target === 'FRESH' ? 'Freshworks' : 'Jira') + ' description';
        case 'JIRA_FIELDS': return 'Jira rejected these fields: ' + (item.fields || []).join(', ');
        case 'SIDE_EFFECT': {
          const words = (text: unknown) => String(text || '').toLowerCase().replace(/_/g, ' ');
          const kind = String(item.effect || '').match(/^(.*)_(JIRA_TO_FRESH|FRESH_TO_JIRA)$/);
          const delivery = kind ? words(kind[1]) + ', ' + (kind[2] === 'JIRA_TO_FRESH' ? 'Jira to Freshworks' : 'Freshworks to Jira') : words(item.effect);
          return 'A delivery was reserved but not finished: ' + delivery + (item.since ? ' (since ' + this.formatDate(item.since) + ')' : '');
        }
        default: return '';
      }
    },

    /**
     * Which manual pushes a pair offers, from its rule and pending state.
     * Pure: the rule is looked up in the already loaded integrations.
     */
    linkPushOptions(link: LinkRow): LinkPushOptions {
      const none = (note: string): LinkPushOptions => ({ jira: null, fresh: null, notes: [note] });
      const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === link.integrationId);
      if (!rule) return none('The integration rule of this pair was not found');
      if (!rule.enabled || !rule.jiraConnectionId || !rule.freshConnectionId) return none('A push needs an enabled rule with both connections');
      let jira = rule.direction !== 'FRESH_TO_JIRA';
      let fresh = rule.direction !== 'JIRA_TO_FRESH';
      const notes: string[] = [];
      if (link.state === 'NEEDS_REVIEW') {
        if (!fresh) return none('This pair needs review, but the rule direction does not allow a resume from Freshworks. Resuming from Jira is available through the API only and copies the status, priority, assignee and mapped fields of the new Jira issue (usually workflow defaults) to the ticket.');
        notes.push('Resuming writes the mapped fields, the description and the status of the Jira issue from the Freshworks ticket. Resuming from Jira is available through the API only and copies the status, priority, assignee and mapped fields of the new Jira issue (usually workflow defaults) to the ticket.');
        return { jira: null, fresh: { label: 'Resume from Freshworks', resume: true, retry: false }, notes };
      }
      if (rule.direction === 'BIDIRECTIONAL') {
        if (rule.conflictResolution === 'JIRA_WINS' && fresh) { fresh = false; notes.push('Jira wins in this rule, so a push from Freshworks is not offered'); }
        if (rule.conflictResolution === 'FRESH_WINS' && jira) { jira = false; notes.push('Freshworks wins in this rule, so a push from Jira is not offered'); }
      }
      const project = String(link.jiraIssueKey || '').replace(/-\d+$/, '').toUpperCase();
      if (jira && rule.jiraProjectKey && project !== rule.jiraProjectKey.toUpperCase()) {
        jira = false;
        notes.push('This issue is no longer in project ' + rule.jiraProjectKey + ', so a push from Jira is not accepted');
      }
      const pending = link.pending || [];
      if (pending.some(p => p.kind === 'CREATION_RECOVERY')) {
        return none('A creation is still being confirmed; it completes when its queued sync job succeeds (check the queue and the audit logs)');
      }
      let freshLabel = 'Push Freshworks to Jira';
      const creating = pending.some(p => p.kind === 'JIRA_DESCRIPTION' || p.kind === 'POST_CREATE');
      // A push from Jira would copy the intermediate status of an unfinished transition path to Freshworks.
      const unfinished = creating || pending.some(p => p.kind === 'JIRA_TRANSITION');
      if (unfinished) {
        if (jira) { jira = false; notes.push(creating ? 'A push from Jira waits until the Jira issue creation is finished' : 'A push from Jira waits until the Jira status transition path is finished'); }
        freshLabel = 'Retry from Freshworks';
        if (!fresh) notes.push(creating ? 'The next scheduled check retries the unfinished creation' : 'The next scheduled check finishes the transition path');
      }
      return {
        jira: jira ? { label: 'Push Jira to Freshworks', resume: false, retry: false } : null,
        fresh: fresh ? { label: freshLabel, resume: false, retry: unfinished } : null,
        notes
      };
    },

    /**
     * Outcome (tone and text) of a tracked push. The job decides first: a log run
     * may describe an earlier attempt of a job that was retried.
     */
    linkPushOutcome(job: TrackedJob, run: SyncLogRun | null, link: LinkRow | null): LinkPushOutcome {
      if (job.status === 'FAILED') return { tone: 'failed', text: 'Failed: ' + (job.lastError || 'see the queue') };
      if (job.status !== 'COMPLETED') return { tone: 'pending', text: job.lastError ? 'Still retrying: ' + job.lastError : 'Still queued: check the queue' };
      if (!run) {
        return { tone: 'skipped', text: link?.state === 'MISSING_REMOTE' ? 'Completed: no changes were logged; a record is still missing' : 'Completed: no changes were logged' };
      }
      if (run.status === 'FAILED' && run.attempts < job.attempts) {
        return { tone: 'success', text: 'Completed on a retry; an earlier attempt failed: ' + run.message };
      }
      const tone = ({ SUCCESS: 'success', FAILED: 'failed', SKIPPED: 'skipped' } as Record<string, string>)[run.status] || 'skipped';
      const word = this.statusLabel(run.status);
      const message = String(run.message || '');
      const text = message.toLowerCase().startsWith(word.toLowerCase()) ? message : word + ': ' + message;
      return { tone, text: text + (run.error ? ' (' + run.error + ')' : '') };
    },

    /** Wait between job polls; a method so tests can replace it. */
    linkPushDelay(ms: number): Promise<void> {
      return new Promise<void>(resolve => setTimeout(resolve, ms));
    },

    /**
     * Polls a queued sync job of a pair for about a minute and reads the log run of a completed job.
     * Resolves null when linkPushSeq moved on from `seq` (the user left the Synced issues page or the Inbox).
     */
    async trackLinkJob(jobId: string, seq: number): Promise<{ job: TrackedJob; run: SyncLogRun | null } | null> {
      let job: TrackedJob = { status: 'PENDING', lastError: null, attempts: 0 };
      for (let i = 0; i < 30; i++) {
        await this.linkPushDelay(2000);
        if (seq !== this.linkPushSeq) return null;
        try {
          const jr = await api.request('/api/queue/jobs/' + encodeURIComponent(jobId));
          if (seq !== this.linkPushSeq) return null;
          if (jr.ok) job = (await jr.json()).job || job;
        } catch (_e) {
          if (seq !== this.linkPushSeq) return null;
        }
        if (seq !== this.linkPushSeq) return null;
        if (job.status === 'COMPLETED' || job.status === 'FAILED') break;
      }
      let run: SyncLogRun | null = null;
      if (job.status === 'COMPLETED') {
        try {
          const rr = await api.request('/api/logs/runs?runId=' + encodeURIComponent(jobId));
          if (seq !== this.linkPushSeq) return null;
          if (rr.ok) run = ((await rr.json()).runs || [])[0] || null;
        } catch (_e) {
          if (seq !== this.linkPushSeq) return null;
        }
      }
      if (seq !== this.linkPushSeq) return null;
      return { job, run };
    },

    /**
     * Stores the outcome of a push, link, unlink or retire of a pair and shows it. Reloads the Inbox and the health
     * counts on the Inbox, otherwise the list unless the caller already did.
     */
    linkPushFinished(id: string, label: string, outcome: LinkPushOutcome, reloaded?: boolean): void {
      this.linkPushes = { ...this.linkPushes, [id]: { busy: false, ...outcome } };
      this.linkLastPush = { label, ...outcome };
      this.notify(outcome.text, ({ failed: 'error', success: 'success' } as Record<string, string>)[outcome.tone] || 'info');
      if (this.tab === 'inbox') {
        void this.fetchInbox();
        void this.fetchHealth();
      } else if (!reloaded) void this.fetchLinks();
      if (this.tab === 'links' && this.expandedLinkId === id) void this.fetchLinkDetails(id);
      void this.fetchStats();
    },

    /**
     * State of a pair after its push ended: the reloaded Synced issues row when the push ran there and the reloaded
     * page holds the pair, otherwise a read of this pair alone. `state` is null when the pair could not be read or is
     * gone; the result is null when tracking was stopped (the user left the page).
     */
    async pushedLinkState(link: LinkRow, seq: number): Promise<{ state: LinkState | null; reloaded: boolean } | null> {
      let reloaded = false;
      if (this.tab !== 'inbox') {
        // Only rows this reload applied count: a superseded or rejected reload leaves the rows from before the push.
        const loaded = await this.fetchLinks();
        if (seq !== this.linkPushSeq) return null;
        reloaded = true;
        const row = loaded ? this.linksRows.find(l => l.id === link.id) : undefined;
        if (row) return { state: row.state, reloaded };
      }
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(link.integrationId) + '/links?freshTicketId=' + encodeURIComponent(String(link.freshTicketId)));
        if (seq !== this.linkPushSeq) return null;
        const found = res.ok ? (await res.json()).link : null;
        if (seq !== this.linkPushSeq) return null;
        return { state: found && found.id === link.id ? found.state ?? null : null, reloaded };
      } catch (_e) {
        return seq !== this.linkPushSeq ? null : { state: null, reloaded };
      }
    },

    /**
     * Queues a manual sync of one pair and tracks its job until it ends.
     * Leaving the Synced issues page or the Inbox bumps linkPushSeq, which silences a running loop.
     */
    async pushLink(link: LinkRow, side: 'jira' | 'fresh'): Promise<void> {
      const option = this.linkPushOptions(link)[side];
      if (!option || this.linkPushes[link.id]?.busy) return;
      const policy: Record<string, string> = { LAST_WINS: 'last change wins', JIRA_WINS: 'Jira wins', FRESH_WINS: 'Freshworks wins' };
      const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === link.integrationId);
      const rulePolicy = policy[rule!.conflictResolution] || policy.LAST_WINS;
      const tail = ' Operating hours and the rule\'s conflict policy (' + rulePolicy + ') do not apply to a manual push.';
      const ticket = 'Freshworks ticket #' + link.freshTicketId;
      const question = option.resume
        ? 'Resume ' + link.jiraIssueKey + ' from ' + ticket + '?\n\nThe mapped fields, the description and the status of the Jira issue are written from the current Freshworks ticket, even where the issue was edited later. Operating hours and the rule\'s conflict policy (' + rulePolicy + ') do not apply. If Jira rejects a field, the pair stays in review.'
        : option.retry
          ? 'Retry the unfinished Jira creation steps of ' + link.jiraIssueKey + ' from ' + ticket + '?\n\nDescription images are completed first; the initial status and the ticket fields changed since the last sync follow in this push or in the next scheduled check.' + tail
          : side === 'jira'
          ? 'Push ' + link.jiraIssueKey + ' to ' + ticket + '?\n\nThe Jira fields changed since the last sync are written to the Freshworks ticket, even where the ticket was edited later.' + tail
          : 'Push ' + ticket + ' to ' + link.jiraIssueKey + '?\n\nThe ticket fields changed since the last sync are written to the Jira issue, even where the issue was edited later.' + tail;
      // Leaving the page while the dialog is open bumps linkPushSeq: then nothing is sent.
      const seq = this.linkPushSeq;
      if (!await this.askConfirm({
        title: option.label,
        message: question,
        details: (link.pending || []).map(item => this.linkPendingText(item)).filter(Boolean).map(text => 'Pending: ' + text),
        confirmLabel: option.resume ? 'Resume' : option.retry ? 'Retry' : 'Push',
        tone: 'default'
      }) || seq !== this.linkPushSeq) return;

      const id = link.id;
      this.linkPushes = { ...this.linkPushes, [id]: { busy: true, tone: '', text: '' } };
      const finish = (outcome: LinkPushOutcome, reloaded?: boolean) => this.linkPushFinished(id, link.jiraIssueKey + ' / #' + link.freshTicketId, outcome, reloaded);
      try {
        const res = await api.request('/api/sync/manual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(side === 'jira' ? { jiraKey: link.jiraIssueKey } : { freshTicketId: link.freshTicketId }),
            integrationId: link.integrationId,
            ...(option.resume ? { resumeCreationRecovery: true } : {})
          })
        });
        if (seq !== this.linkPushSeq) return;
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to enqueue manual sync');
        const { jobId, maintenance } = await res.json();
        if (seq !== this.linkPushSeq) return;
        // A job held for maintenance does not finish within the minute it would be tracked.
        if (maintenance) { finish({ tone: 'pending', text: 'Queued. ' + this.heldNote(maintenance) }); return; }
        const tracked = await this.trackLinkJob(jobId, seq);
        if (!tracked) return;
        const { job, run } = tracked;
        let outcome = this.linkPushOutcome(job, run, link);
        let reloaded = false;
        if (!option.resume && job.status === 'COMPLETED' && link?.state === 'MISSING_REMOTE') {
          // The worker clears the mark only when both records can be read, so the pair as it is now decides the text.
          const now = await this.pushedLinkState(link, seq);
          if (!now) return;
          reloaded = now.reloaded;
          outcome = this.linkPushOutcome(job, run, now.state ? { ...link, state: now.state } : null);
        } else if (option.resume && job.status === 'COMPLETED') {
          const now = await this.pushedLinkState(link, seq);
          if (!now) return;
          reloaded = now.reloaded;
          if (now.state === 'NEEDS_REVIEW') {
            outcome = { tone: 'failed', text: 'Resume not completed, the pair still needs review: ' + (run ? run.message : 'see the audit log') };
          }
        }
        finish(outcome, reloaded);
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        finish({ tone: 'failed', text: (e as Error).message });
      }
    },

    /**
     * Whether the forced resync of one pair (`POST /api/integrations/:id/links/:linkId/resync`, sent without a
     * direction) is offered: never in the states the route refuses (Project Pitfalls §13). Pure: the rule is looked
     * up in the already loaded integrations.
     */
    linkResyncOffered(link: LinkRow): boolean {
      const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === link.integrationId);
      if (!rule || !rule.enabled || !rule.jiraConnectionId || !rule.freshConnectionId) return false;
      if (link.state === 'NEEDS_REVIEW' || link.state === 'MISSING_REMOTE' || link.missingRemote) return false;
      const pending = (link.pending || []).map(p => p.kind);
      if (pending.includes('NEEDS_REVIEW') || pending.includes('CREATION_RECOVERY') || pending.includes('JIRA_DESCRIPTION')) return false;
      // Without a direction a pending Jira status diverts to an unforced Freshworks -> Jira run, except on a
      // JIRA_TO_FRESH rule, where the route refuses until the next ordinary Jira -> Freshworks run.
      return !(rule.direction === 'JIRA_TO_FRESH' && (pending.includes('POST_CREATE') || pending.includes('JIRA_TRANSITION')));
    },

    /**
     * Queues a forced resync of one pair (the rule decides the direction) and tracks its job like a push.
     * Leaving the Synced issues page or the Inbox bumps linkPushSeq, which silences a running loop.
     */
    async resyncPair(link: LinkRow): Promise<void> {
      if (!this.linkResyncOffered(link) || this.linkPushes[link.id]?.busy) return;
      const rule = (this.integrations || ([] as IntegrationRule[])).find((i: IntegrationRule) => i.id === link.integrationId)!;
      const ticket = 'Freshworks ticket #' + link.freshTicketId;
      const pendingStatus = (link.pending || []).some(p => p.kind === 'POST_CREATE' || p.kind === 'JIRA_TRANSITION');
      const side = rule.direction === 'JIRA_TO_FRESH' || (rule.direction === 'BIDIRECTIONAL' && rule.conflictResolution === 'JIRA_WINS')
        ? 'The rule copies Jira to Freshworks, so ' + link.jiraIssueKey + ' is written to the ticket.'
        : rule.direction === 'FRESH_TO_JIRA' || rule.conflictResolution === 'FRESH_WINS'
          ? 'The rule copies Freshworks to Jira, so the ticket is written to ' + link.jiraIssueKey + '.'
          : 'Last change wins in this rule, so the record updated last is written to the other one (Jira on a tie).';
      const question = pendingStatus
        ? 'Resync ' + link.jiraIssueKey + ' and ' + ticket + '?\n\nA Jira status of this pair is still being written, so the ticket is checked against '
          + link.jiraIssueKey + ' as in a scheduled check: only the pending status and the ticket fields changed since the last sync are written, under the rule\'s conflict policy.'
        : 'Resync ' + link.jiraIssueKey + ' and ' + ticket + '?\n\n' + side
          + ' Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.';
      // Leaving the page while the dialog is open bumps linkPushSeq: then nothing is sent.
      const seq = this.linkPushSeq;
      if (!await this.askConfirm({
        title: 'Resync this pair',
        message: question,
        details: (link.pending || []).map(item => this.linkPendingText(item)).filter(Boolean).map(text => 'Pending: ' + text),
        confirmLabel: 'Resync',
        tone: 'default'
      }) || seq !== this.linkPushSeq) return;

      const id = link.id;
      this.linkPushes = { ...this.linkPushes, [id]: { busy: true, tone: '', text: '' } };
      const finish = (outcome: LinkPushOutcome) => this.linkPushFinished(id, link.jiraIssueKey + ' / #' + link.freshTicketId, outcome);
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(link.integrationId) + '/links/' + encodeURIComponent(id) + '/resync', { method: 'POST' });
        if (seq !== this.linkPushSeq) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.linkPushSeq) return;
        if (!res.ok) throw new Error(data.error || 'Resync failed (HTTP ' + res.status + ')');
        if (data.maintenance) { finish({ tone: 'pending', text: 'Queued. ' + this.heldNote(data.maintenance) }); return; }
        const tracked = await this.trackLinkJob(data.jobId, seq);
        if (!tracked) return;
        finish(this.linkPushOutcome(tracked.job, tracked.run, link));
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        finish({ tone: 'failed', text: (e as Error).message });
      }
    },

    onLinksSearch(): void {
      clearTimeout(this.linksTimer ?? undefined);
      this.linksTimer = setTimeout(() => {
        this.linksTimer = null;
        this.linksOffset = 0;
        void this.fetchLinks();
      }, 300);
    },

    linksPage(direction: number): void {
      const next = this.linksOffset + direction * this.linksPageSize;
      if (next < 0 || next >= this.linksTotal) return;
      this.linksOffset = next;
      void this.fetchLinks();
    },

    async fetchLinks(retried = false): Promise<boolean | undefined> {
      const seq = ++this.linksSeq;
      const q = this.linksQuery.trim();
      const url = '/api/links?limit=' + this.linksPageSize + '&offset=' + this.linksOffset + (q ? '&q=' + encodeURIComponent(q) : '') + (this.linksAttention ? '&attention=1' : '')
        + (this.linksIntegrationId ? '&integrationId=' + encodeURIComponent(this.linksIntegrationId) : '');
      this.linksLoading = true;
      try {
        const res = await api.request(url);
        if (seq !== this.linksSeq) return;
        if (res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (seq !== this.linksSeq) return;
        this.linksRows = data.links || [];
        this.linksTotal = Number(data.total) || 0;
        if (!this.linksRows.length && this.linksTotal > 0 && this.linksOffset > 0 && !retried) {
          this.linksOffset = Math.floor((this.linksTotal - 1) / this.linksPageSize) * this.linksPageSize;
          return this.fetchLinks(true);
        }
        if (this.expandedLinkId && !this.linksRows.some(l => l.id === this.expandedLinkId)) {
          this.expandedLinkId = null;
          this.resetLinkDetails();
        }
        const pairId = this.linksOpenPairId;
        this.linksOpenPairId = '';
        if (pairId && this.linksRows.some(l => l.id === pairId)) {
          this.expandedLinkId = pairId;
          void this.fetchLinkDetails(pairId);
        }
        this.linksSearched = q;
        this.linksError = false;
        return true;
      } catch (e) {
        if (seq !== this.linksSeq) return;
        // A pair the palette asked for is used up, so a later load does not expand it unasked.
        this.linksOpenPairId = '';
        this.linksError = true;
        console.error('Failed to load synced issues', e);
      } finally {
        if (seq === this.linksSeq) this.linksLoading = false;
      }
    },
  } satisfies ThisType<App>;
}
