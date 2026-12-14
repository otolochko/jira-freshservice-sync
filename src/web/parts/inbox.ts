import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { InboxDetails, InboxIntent, RejectIntentResponse } from '../dto.js';

/** The Resolve form of one uncertain creation, keyed by its marker. */
export interface InboxResolveEntry {
  target: string;
  busy: boolean;
  error: string;
  /** The request the row last sent (Resolve or Reject); its button shows the spinner while `busy`. */
  action?: 'resolve' | 'reject';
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
      void this.fetchIntegrations();
      void this.fetchInbox();
    },

    /** Leaving the Inbox drops a request in flight and stops push tracking; queued jobs keep running. */
    leaveInboxPage(): void {
      this.inboxSeq++;
      this.linkPushSeq++;
      this.inboxLoading = false;
    },

    /** Loads the Inbox; a failed load keeps the last result and sets inboxError. */
    async fetchInbox(): Promise<void> {
      const seq = ++this.inboxSeq;
      this.inboxLoading = true;
      try {
        const res = await api.request('/api/inbox');
        if (seq !== this.inboxSeq) return;
        if (res.status === 401) return;
        const data = res.ok ? await res.json() : null;
        if (seq !== this.inboxSeq) return;
        if (!data || !data.items) throw new Error('HTTP ' + res.status);
        this.inbox = data;
        this.inboxError = false;
      } catch (e) {
        if (seq !== this.inboxSeq) return;
        this.inboxError = true;
        console.error('Failed to load the inbox', e);
      } finally {
        if (seq === this.inboxSeq) this.inboxLoading = false;
      }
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
        this.notify(data.queued ? 'Resolved: the queued sync links the pair' : 'Resolved; nothing was queued because the rule is disabled or does not sync this direction', data.queued ? 'success' : 'info');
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
            this.notify(data.queued ? 'Rejected: the queued sync creates the record again' : 'Rejected; nothing was queued because the rule is disabled or does not sync this direction', data.queued ? 'success' : 'info');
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
