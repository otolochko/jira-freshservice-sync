import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { InboxDetails, InboxIntent } from '../dto.js';

/** The Resolve form of one uncertain creation, keyed by its marker. */
export interface InboxResolveEntry {
  target: string;
  busy: boolean;
  error: string;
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

    setInboxResolveTarget(marker: string, target: string): void {
      this.inboxResolve = { ...this.inboxResolve, [marker]: { target, busy: this.inboxResolve[marker]?.busy ?? false, error: '' } };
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
      update({ busy: true, error: '' });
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
  } satisfies ThisType<App>;
}
