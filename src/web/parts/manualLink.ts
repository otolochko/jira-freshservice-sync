import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule, LinkPendingItem, LinkRequest, LinkResponse, LinkRow } from '../dto.js';
import { plural } from './confirm.js';

/**
 * A pair as the Synced issues page lists it, or as the Inbox does with `failedJobs`: its FAILED poll and resync jobs
 * (by their dedup keys), not its manual pushes, which the Inbox lists among the failed jobs.
 */
type PairRow = LinkRow & { failedJobs?: number };

/**
 * Impact lines of unlinking or retiring a pair: the unfinished work and, on the Inbox, the failed jobs it lists. The
 * server deletes every PENDING and FAILED job of the pair (by Jira key, ticket id or link id), so that count is a lower bound.
 */
function discardedWork(link: PairRow, pendingText: (item: LinkPendingItem) => string): string[] {
  const lines = (link.pending || []).map(pendingText).filter(Boolean).map(text => 'Dropped: ' + text);
  if (link.failedJobs) lines.push('Deleted: the pending and failed queue jobs of this pair, including ' + plural(link.failedJobs, 'failed sync job') + ' listed in the Inbox');
  return lines;
}

/** A 409 of the link request that counted sub-tasks; the confirmation resends this request. */
export interface LinkFormSubtasks {
  subtasks: number;
  tasks: number;
  integrationId: string;
  request: LinkRequest;
}

export interface LinkForm {
  integrationId: string;
  jiraKey: string;
  freshTicketId: string;
  initialDirection: string;
  pairingArtifacts: boolean;
  busy: boolean;
  error: string;
  subtasks: LinkFormSubtasks | null;
}

/** Linking an existing Jira issue with an existing Freshworks ticket, unlinking a live pair (JFSHD-108) and retiring a pair whose records are gone. */
export function manualLinkPart(api: ApiClient) {
  return {
    linkFormOpen: false,
    linkForm: { integrationId: '', jiraKey: '', freshTicketId: '', initialDirection: 'NONE', pairingArtifacts: true, busy: false, error: '', subtasks: null } as LinkForm,
    unlinkSuppress: {} as Record<string, boolean>,

    /** Rules a pair can be linked under: both connections assigned (a disabled rule links without an initial sync). */
    get linkFormRules(): IntegrationRule[] {
      return (this.integrations || []).filter((i: IntegrationRule) => i.jiraConnectionId && i.freshConnectionId);
    },

    /** Initial sync directions the selected rule accepts: it must be enabled and sync in that direction. */
    linkFormDirections(): Array<{ value: string; label: string }> {
      const rule = this.linkFormRules.find(i => i.id === this.linkForm.integrationId);
      if (!rule || !rule.enabled) return [];
      return [
        { value: 'JIRA_TO_FRESH', label: 'Jira to Freshworks: write the mapped Jira fields to the ticket once' },
        { value: 'FRESH_TO_JIRA', label: 'Freshworks to Jira: write the mapped ticket fields to the issue once' }
      ].filter(o => rule.direction === 'BIDIRECTIONAL' || rule.direction === o.value);
    },

    openLinkForm(): void {
      const rules = this.linkFormRules;
      this.linkForm = { integrationId: rules.length === 1 ? rules[0].id : '', jiraKey: '', freshTicketId: '', initialDirection: 'NONE', pairingArtifacts: true, busy: false, error: '', subtasks: null };
      this.linkFormOpen = true;
    },

    closeLinkForm(): void {
      if (this.linkForm.busy) return;
      this.linkFormOpen = false;
    },

    /** A rule change drops a direction the new rule does not accept and a pending sub-task confirmation. */
    onLinkFormRuleChange(): void {
      if (!this.linkFormDirections().some(o => o.value === this.linkForm.initialDirection)) this.linkForm.initialDirection = 'NONE';
      this.linkForm.subtasks = null;
    },

    linkSubtaskText(): string {
      const s = this.linkForm.subtasks;
      if (!s) return '';
      const parts: string[] = [];
      if (s.subtasks) parts.push(s.subtasks + (s.subtasks === 1 ? ' Jira sub-task' : ' Jira sub-tasks'));
      if (s.tasks) parts.push(s.tasks + (s.tasks === 1 ? ' Freshworks task' : ' Freshworks tasks'));
      return s.request.jiraKey + ' / #' + s.request.freshTicketId + ' has ' + parts.join(' and ') + ' without a mirror. Sub-task sync of this rule copies them to the other side after linking.';
    },

    linkSubtaskButton(): string {
      const s = this.linkForm.subtasks;
      const n = s ? s.subtasks + s.tasks : 0;
      return 'Link and mirror ' + n + (n === 1 ? ' sub-task' : ' sub-tasks');
    },

    /**
     * Links an existing Jira issue with an existing Freshworks ticket. A 409 that reports sub-tasks
     * keeps the request, so the confirmation (`confirmSubtasks`) resends exactly the pair it counted,
     * with the initial direction and artifacts option the form shows now.
     * A queued initial sync is tracked like a push.
     */
    async submitLinkForm(confirmSubtasks = false): Promise<void> {
      const form = this.linkForm;
      if (form.busy) return;
      let integrationId: string;
      let request: LinkRequest;
      if (confirmSubtasks) {
        if (!form.subtasks) return;
        integrationId = form.subtasks.integrationId;
        request = { ...form.subtasks.request, initialDirection: form.initialDirection || 'NONE', pairingArtifacts: !!form.pairingArtifacts, allowSubtaskMirroring: true };
      } else {
        const jiraKey = String(form.jiraKey || '').trim().toUpperCase();
        const ticket = String(form.freshTicketId || '').trim().replace(/^#/, '');
        form.subtasks = null;
        if (!form.integrationId) { form.error = 'Select an integration rule'; return; }
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(jiraKey)) { form.error = 'Enter a Jira issue key such as SD-101'; return; }
        if (!/^[1-9]\d*$/.test(ticket)) { form.error = 'Enter a Freshworks ticket ID such as 105'; return; }
        integrationId = form.integrationId;
        request = { jiraKey, freshTicketId: Number(ticket), initialDirection: form.initialDirection || 'NONE', pairingArtifacts: !!form.pairingArtifacts };
      }
      const seq = this.linkPushSeq;
      form.busy = true;
      form.error = '';
      let data: LinkResponse;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(integrationId) + '/links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request)
        });
        if (seq !== this.linkPushSeq) return;
        data = await res.json().catch(() => ({}));
        if (seq !== this.linkPushSeq) return;
        form.busy = false;
        if (!res.ok) {
          if (res.status === 409 && typeof data.subtasks === 'number' && !request.allowSubtaskMirroring) {
            form.subtasks = { subtasks: data.subtasks, tasks: Number(data.tasks) || 0, integrationId, request };
          } else {
            form.subtasks = null;
            form.error = data.error || 'Linking failed (HTTP ' + res.status + ')';
          }
          return;
        }
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        form.busy = false;
        form.error = (e as Error).message;
        return;
      }
      form.subtasks = null;
      this.linkFormOpen = false;
      // The link removed the ignored rows of both records.
      if (this.linksView === 'ignored') void this.fetchIgnoredRecords();
      const id = data.link?.id as string;
      const label = (data.link?.jiraIssueKey || request.jiraKey) + ' / #' + (data.link?.freshTicketId || request.freshTicketId);
      const warnings = data.warnings || [];
      if (warnings.length) this.notify(label + ': linked with warnings: ' + warnings.join('; '), 'error', 10000);
      if (!data.jobId) {
        this.linkPushFinished(id, label, { tone: 'success', text: 'Linked; nothing was copied' });
        return;
      }
      if (data.maintenance) {
        this.linkPushFinished(id, label, { tone: 'pending', text: 'Queued. ' + this.heldNote(data.maintenance) });
        return;
      }
      this.linkPushes = { ...this.linkPushes, [id]: { busy: true, tone: '', text: '' } };
      this.linkLastPush = { label, tone: 'pending', text: 'Linked; the initial sync is queued' };
      void this.fetchLinks();
      const tracked = await this.trackLinkJob(data.jobId, seq);
      if (!tracked) return;
      this.linkPushFinished(id, label, this.linkPushOutcome(tracked.job, tracked.run, null));
    },

    setUnlinkSuppress(id: string, on: boolean): void {
      this.unlinkSuppress = { ...this.unlinkSuppress, [id]: on };
    },

    /**
     * Unlinks a pair after a confirmation; nothing is written to Jira or Freshworks. The request carries
     * the identifiers of the row, so a pair that changed since the list was loaded is refused.
     */
    async unlinkLink(link: PairRow): Promise<void> {
      if (this.linkPushes[link.id]?.busy) return;
      const suppress = this.unlinkSuppress[link.id] !== false;
      const question = 'Unlink ' + link.jiraIssueKey + ' from Freshworks ticket #' + link.freshTicketId + '?\n\n'
        + 'Both records stay in Jira and Freshworks as they are, and so do the pairing comment and note, the remote link and the ID fields. '
        + 'Queued and failed sync jobs and unfinished deliveries of this pair are discarded.'
        + ((link.pending || []).length ? ' This pair still has unfinished work; it is dropped and not completed.' : '')
        + (suppress
          ? '\n\nBoth records are added to the ignored records of this rule, so scheduled checks and migrations do not create a new copy of either.'
          : '\n\nAutomatic re-creation is not prevented: a record changed within the last check window, or changed later, can be created again on the other side as a new copy.');
      // Leaving the page while the dialog is open bumps linkPushSeq: then nothing is sent.
      const seq = this.linkPushSeq;
      if (!await this.askConfirm({
        title: 'Unlink pair',
        message: question,
        details: discardedWork(link, item => this.linkPendingText(item)),
        confirmLabel: 'Unlink',
        tone: 'danger'
      }) || seq !== this.linkPushSeq) return;

      const id = link.id;
      const label = link.jiraIssueKey + ' / #' + link.freshTicketId;
      this.linkPushes = { ...this.linkPushes, [id]: { busy: true, tone: '', text: '' } };
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(link.integrationId) + '/links/' + encodeURIComponent(id) + '/unlink', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId, suppressRediscovery: suppress })
        });
        if (seq !== this.linkPushSeq) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.linkPushSeq) return;
        if (!res.ok) throw new Error(data.error || 'Unlink failed (HTTP ' + res.status + ')');
        this.forgetExpandedLink(id);
        this.linkPushFinished(id, label, { tone: 'success', text: suppress ? 'Unlinked; this rule ignores both records from now on' : 'Unlinked' });
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        this.linkPushFinished(id, label, { tone: 'failed', text: (e as Error).message });
      }
    },

    /**
     * Retires a pair whose Jira issue and Freshworks ticket were both deleted, after a confirmation. The server reads
     * both records first and refuses while either still exists; nothing is written to Jira or Freshworks.
     */
    async retireLink(link: PairRow): Promise<void> {
      if (this.linkPushes[link.id]?.busy) return;
      const label = link.jiraIssueKey + ' / #' + link.freshTicketId;
      const question = 'Retire the pair ' + label + '?\n\n'
        + 'Use this when both the Jira issue and the Freshworks ticket were deleted. Both are read first; if either still exists nothing is removed (unlink the pair instead). '
        + 'Nothing is written to Jira or Freshworks. Queued and failed sync jobs and unfinished deliveries of this pair are discarded.';
      // Leaving the page while the dialog is open bumps linkPushSeq: then nothing is sent.
      const seq = this.linkPushSeq;
      if (!await this.askConfirm({
        title: 'Retire pair',
        message: question,
        details: discardedWork(link, item => this.linkPendingText(item)),
        confirmLabel: 'Retire pair',
        tone: 'danger'
      }) || seq !== this.linkPushSeq) return;

      const id = link.id;
      this.linkPushes = { ...this.linkPushes, [id]: { busy: true, tone: '', text: '' } };
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(link.integrationId) + '/links/' + encodeURIComponent(id), { method: 'DELETE' });
        if (seq !== this.linkPushSeq) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.linkPushSeq) return;
        if (!res.ok) throw new Error(data.error || 'Retire failed (HTTP ' + res.status + ')');
        this.forgetExpandedLink(id);
        this.linkPushFinished(id, label, { tone: 'success', text: 'Retired; both records were gone' });
      } catch (e) {
        if (seq !== this.linkPushSeq) return;
        this.linkPushFinished(id, label, { tone: 'failed', text: (e as Error).message });
      }
    },
  } satisfies ThisType<App>;
}
