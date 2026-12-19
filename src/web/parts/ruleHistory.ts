import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRevision, IntegrationRevisionsPage, IntegrationRule, RevisionKind, RuleChange } from '../dto.js';

const RULE_HISTORY_PAGE_SIZE = 20;

const KIND_LABELS: Record<RevisionKind, string> = {
  BASELINE: 'Baseline', CREATE: 'Create', UPDATE: 'Update', IMPORT: 'Import', APPLY: 'Apply', ROLLBACK: 'Restore', DELETE: 'Delete'
};

/**
 * The History dialog of a sync rule (`<dialog x-ref="ruleHistoryDialog">`, opened with showModal(), no watcher): its
 * revisions newest first (GET /api/integrations/:id/revisions) with the changes of each, older pages, and Restore of an
 * earlier revision (POST .../revisions/:version/rollback) after a confirmation. A restore is an ordinary save of the
 * rule: it keeps the current connections, config slug, folder, tags and on/off state and writes nothing to Jira or Freshworks.
 */
export function ruleHistoryPart(api: ApiClient) {
  return {
    /** The rule the dialog shows; null while it is closed. */
    ruleHistoryRule: null as IntegrationRule | null,
    ruleHistoryRevisions: [] as IntegrationRevision[],
    ruleHistoryCurrentVersion: null as number | null,
    /** Where "Load older" continues (`nextBefore` of the last page); null when there is nothing older. */
    ruleHistoryBefore: null as number | null,
    ruleHistoryLoading: false,
    ruleHistoryLoadingOlder: false,
    ruleHistoryError: '',
    /** Versions whose change table is shown. */
    ruleHistoryExpanded: {} as Record<number, boolean>,
    /** The optional change note sent with a restore; not part of any rule. */
    ruleHistoryNote: '',
    ruleHistoryRestoring: false,
    // Bumped by every open, close and reload, so a late answer for an earlier rule or list is dropped.
    ruleHistorySeq: 0,

    /** Opens the dialog for a rule and loads its newest revisions. */
    openRuleHistory(item: IntegrationRule): void {
      this.ruleHistoryRule = item;
      this.ruleHistoryNote = '';
      this.ruleHistoryExpanded = {};
      void this.fetchRuleHistory();
      const dialog = this.$refs?.ruleHistoryDialog;
      if (dialog && !dialog.open) dialog.showModal();
    },

    /** Closes the dialog (its close event resets it again, harmlessly). */
    closeRuleHistory(): void {
      const dialog = this.$refs?.ruleHistoryDialog;
      if (dialog?.open) dialog.close();
      this.onRuleHistoryClosed();
    },

    /** The dialog's close event (Esc, backdrop, closeRuleHistory): forgets the rule and drops an answer still on its way. */
    onRuleHistoryClosed(): void {
      if (this.$refs?.ruleHistoryDialog?.open) return;
      this.ruleHistorySeq++;
      this.ruleHistoryRule = null;
      this.ruleHistoryRevisions = [];
      this.ruleHistoryCurrentVersion = null;
      this.ruleHistoryBefore = null;
      this.ruleHistoryLoading = false;
      this.ruleHistoryLoadingOlder = false;
      this.ruleHistoryError = '';
      this.ruleHistoryNote = '';
    },

    /** Loads the newest page of the open rule's revisions, replacing the list. */
    async fetchRuleHistory(): Promise<void> {
      const rule = this.ruleHistoryRule;
      if (!rule) return;
      const seq = ++this.ruleHistorySeq;
      this.ruleHistoryLoading = true;
      this.ruleHistoryLoadingOlder = false;
      this.ruleHistoryError = '';
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/revisions?limit=' + RULE_HISTORY_PAGE_SIZE);
        if (seq !== this.ruleHistorySeq || res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.ruleHistorySeq) return;
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
        const page = data as IntegrationRevisionsPage;
        this.ruleHistoryRevisions = page.revisions || [];
        this.ruleHistoryCurrentVersion = page.currentVersion ?? null;
        this.ruleHistoryBefore = page.nextBefore ?? null;
      } catch (e) {
        if (seq === this.ruleHistorySeq) {
          this.ruleHistoryRevisions = [];
          this.ruleHistoryBefore = null;
          this.ruleHistoryError = 'The history could not be loaded: ' + (e as Error).message + '.';
        }
      } finally {
        if (seq === this.ruleHistorySeq) this.ruleHistoryLoading = false;
      }
    },

    /** Loads the revisions older than the last one shown. */
    async loadOlderRuleHistory(): Promise<void> {
      const rule = this.ruleHistoryRule;
      const before = this.ruleHistoryBefore;
      if (!rule || before === null || this.ruleHistoryLoadingOlder || this.ruleHistoryLoading) return;
      const seq = this.ruleHistorySeq;
      this.ruleHistoryLoadingOlder = true;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/revisions?limit=' + RULE_HISTORY_PAGE_SIZE + '&before=' + before);
        if (seq !== this.ruleHistorySeq || res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.ruleHistorySeq) return;
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
        const page = data as IntegrationRevisionsPage;
        const known = new Set(this.ruleHistoryRevisions.map(revision => revision.version));
        this.ruleHistoryRevisions = this.ruleHistoryRevisions.concat((page.revisions || []).filter(revision => !known.has(revision.version)));
        this.ruleHistoryBefore = page.nextBefore ?? null;
      } catch (e) {
        if (seq === this.ruleHistorySeq) this.notify('Older revisions could not be loaded: ' + (e as Error).message, 'error');
      } finally {
        if (seq === this.ruleHistorySeq) this.ruleHistoryLoadingOlder = false;
      }
    },

    toggleRevision(version: number): void {
      this.ruleHistoryExpanded[version] = !this.ruleHistoryExpanded[version];
    },

    revisionKindLabel(kind: RevisionKind): string {
      return KIND_LABELS[kind] || kind;
    },

    /** The muted line under a revision: who, when and, for a restore, which version it restored. */
    revisionMeta(revision: IntegrationRevision): string {
      return [revision.actor, this.formatDate(revision.createdAt), revision.restoredVersion ? 'restored v' + revision.restoredVersion : '']
        .filter(Boolean).join(' · ');
    },

    /** The counts of a changed list setting ("+2 added, 1 removed"); '' for any other setting. */
    ruleChangeCounts(change: RuleChange): string {
      return [change.added?.length ? '+' + change.added.length + ' added' : '', change.removed?.length ? change.removed.length + ' removed' : '']
        .filter(Boolean).join(', ');
    },

    /**
     * Restores an earlier revision after a confirmation that says what it keeps and that it does not undo writes already
     * made in Jira or Freshworks. Sends the change note when one is typed. Nothing is sent on a no, or when the dialog
     * was closed or reopened while the question was open.
     */
    async restoreRevision(revision: IntegrationRevision): Promise<void> {
      const rule = this.ruleHistoryRule;
      if (!rule || !revision.restorable || this.ruleHistoryRestoring) return;
      const seq = this.ruleHistorySeq;
      const current = this.ruleHistoryCurrentVersion;
      if (!await this.askConfirm({
        title: 'Restore revision',
        message: 'Restore version ' + revision.version + ' of ' + rule.name + '?',
        details: [
          'Restores the mappings, filters and options of v' + revision.version,
          'Keeps the current connections, config slug, folder and tags, and on/off state (' + (rule.enabled ? 'enabled' : 'disabled') + ')',
          'Writes nothing to Jira or Freshworks and does not undo changes already made there',
          'Synced pairs whose field, status, priority or user mappings differ are sent again when each is next synced; template and transition changes affect only later writes',
          'Saved as a new version' + (current !== null ? ' (v' + (current + 1) + ')' : '') + '; the history is kept'
        ],
        confirmLabel: 'Restore v' + revision.version
      })) return;
      if (seq !== this.ruleHistorySeq || this.ruleHistoryRestoring) return;
      const note = this.ruleHistoryNote.trim();
      // Restore stays disabled until the list is reloaded: a stale list would offer stale versions.
      this.ruleHistoryRestoring = true;
      try {
        try {
          const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/revisions/' + revision.version + '/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(note ? { changeNote: note } : {})
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Failed to restore the revision');
          if (seq === this.ruleHistorySeq) this.ruleHistoryNote = '';
          this.notify('Restored v' + revision.version + ' of ' + rule.name + (data.version ? ' as v' + data.version : ''));
        } catch (e) {
          this.notify((e as Error).message, 'error');
        }
        await this.fetchIntegrations();
        await this.fetchConnections();
        await this.fetchStats();
        if (seq !== this.ruleHistorySeq) return;
        // The dialog goes on with the rule as now stored (a later question names its on/off state).
        this.ruleHistoryRule = this.integrations.find(item => item.id === rule.id) || rule;
        await this.fetchRuleHistory();
      } finally {
        this.ruleHistoryRestoring = false;
      }
    },
  } satisfies ThisType<App>;
}
