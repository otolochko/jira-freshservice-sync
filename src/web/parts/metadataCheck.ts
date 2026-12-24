import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { InboxMetadataItem, IntegrationRule, MetadataCatalogueState, MetadataCheck, MetadataCheckResponse, MetadataFinding } from '../dto.js';
import { plural } from './confirm.js';

/** The buttons of a finding, by the rule editor stage that holds its setting. */
const STAGE_BUTTONS: Record<MetadataFinding['stage'], string> = {
  general: 'Open general settings', features: 'Open features', filters: 'Open filters', statuses: 'Open status matrix',
  priorities: 'Open priority matrix', fields: 'Open field mappings'
};

const STATE_LABELS: Record<MetadataCatalogueState['status'], string> = { CHECKED: 'Checked', PARTIAL: 'Checked in part', NOT_CHECKED: 'Not checked' };

/** Findings of one rule shown in the Inbox before the rest goes into a disclosure. */
const INBOX_FINDINGS_SHOWN = 5;

/**
 * The "Check settings" dialog of a sync rule (`<dialog x-ref="metadataCheckDialog">`, opened with showModal(), no
 * watcher): the stored result of the last comparison of its settings with Jira and Freshworks
 * (GET /api/integrations/:id/metadata-check, no provider call) and **Check now** (POST, up to 2 minutes, reads only).
 */
export function metadataCheckPart(api: ApiClient) {
  return {
    /** The rule the dialog shows; null while it is closed. */
    metadataCheckRule: null as IntegrationRule | null,
    metadataCheckView: null as MetadataCheckResponse | null,
    metadataCheckLoading: false,
    /** Why the stored result could not be loaded ('' when it could). */
    metadataCheckError: '',
    /** Why the last run of the shown rule failed. */
    metadataCheckRunError: '',
    /**
     * Rules with a run in flight, by id. A run goes on on the server after its dialog was closed, so this outlives the
     * dialog and refuses a second one meanwhile.
     */
    metadataCheckRuns: {} as Record<string, boolean>,
    // Bumped by every open, close and load, so a late answer for an earlier rule or result is dropped.
    metadataCheckSeq: 0,

    /** Opens the dialog for a rule and loads its stored result. Nothing is checked. */
    openMetadataCheck(rule: IntegrationRule): void {
      this.metadataCheckRule = rule;
      this.metadataCheckView = null;
      this.metadataCheckError = '';
      this.metadataCheckRunError = '';
      void this.fetchMetadataCheck();
      const dialog = this.$refs?.metadataCheckDialog;
      if (dialog && !dialog.open) dialog.showModal();
    },

    /** Closes the dialog (its close event resets it again, harmlessly). */
    closeMetadataCheck(): void {
      const dialog = this.$refs?.metadataCheckDialog;
      if (dialog?.open) dialog.close();
      this.onMetadataCheckClosed();
    },

    /** The dialog's close event (Esc, backdrop, closeMetadataCheck): forgets the rule and drops an answer still on its way. */
    onMetadataCheckClosed(): void {
      if (this.$refs?.metadataCheckDialog?.open) return;
      this.metadataCheckSeq++;
      this.metadataCheckRule = null;
      this.metadataCheckView = null;
      this.metadataCheckLoading = false;
      this.metadataCheckError = '';
      this.metadataCheckRunError = '';
    },

    async fetchMetadataCheck(): Promise<void> {
      const rule = this.metadataCheckRule;
      if (!rule) return;
      const seq = ++this.metadataCheckSeq;
      this.metadataCheckLoading = true;
      this.metadataCheckError = '';
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/metadata-check');
        if (seq !== this.metadataCheckSeq || res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (seq !== this.metadataCheckSeq) return;
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
        this.metadataCheckView = data as MetadataCheckResponse;
      } catch (e) {
        if (seq === this.metadataCheckSeq) this.metadataCheckError = 'The last check could not be loaded: ' + (e as Error).message + '.';
      } finally {
        if (seq === this.metadataCheckSeq) this.metadataCheckLoading = false;
      }
    },

    /** The stored check of the shown rule; null before it is loaded or when the rule was never checked. */
    get metadataCheckResult(): MetadataCheck | null {
      return this.metadataCheckView?.check ?? null;
    },

    /** A run of the shown rule is in flight: started here, or reported by the server. */
    get metadataCheckRunning(): boolean {
      const id = this.metadataCheckRule?.id;
      return Boolean(id && (this.metadataCheckRuns[id] || this.metadataCheckView?.running));
    },

    /** Why this rule cannot be checked at all ('' when it can). */
    get metadataCheckBlockedReason(): string {
      const rule = this.metadataCheckRule;
      return rule && (!rule.jiraConnectionId || !rule.freshConnectionId) ? 'The rule needs a Jira and a Freshworks connection' : '';
    },

    get metadataCheckRunBlocked(): boolean {
      return this.metadataCheckRunning || Boolean(this.metadataCheckBlockedReason);
    },

    /** The line beside **Check now**: what is running, or why it cannot run. */
    get metadataCheckStatusText(): string {
      const id = this.metadataCheckRule?.id;
      if (id && this.metadataCheckRuns[id]) return 'Checking… This can take up to 2 minutes; closing the dialog does not stop it.';
      if (this.metadataCheckView?.running) return 'A check of this rule is running. Open this dialog again to see its result.';
      return this.metadataCheckBlockedReason;
    },

    /**
     * Runs the check of the shown rule. The server stores the result, so health and an open Inbox reload after it, also
     * when the dialog was closed meanwhile; the answer is shown only while the dialog shows the same rule.
     */
    async runMetadataCheck(): Promise<void> {
      const rule = this.metadataCheckRule;
      if (!rule || this.metadataCheckRunBlocked) return;
      const shown = () => this.metadataCheckRule?.id === rule.id;
      this.metadataCheckRuns[rule.id] = true;
      this.metadataCheckRunError = '';
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(rule.id) + '/metadata-check', { method: 'POST' });
        if (res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
        if (shown()) {
          // A load still on its way would bring the state from before the run.
          this.metadataCheckSeq++;
          this.metadataCheckLoading = false;
          this.metadataCheckError = '';
          this.metadataCheckView = data as MetadataCheckResponse;
        }
      } catch (e) {
        if (shown()) {
          this.metadataCheckRunError = 'The check failed: ' + (e as Error).message + '.';
          void this.fetchMetadataCheck();
        }
      } finally {
        delete this.metadataCheckRuns[rule.id];
      }
      void this.fetchHealth();
      if (this.tab === 'inbox') void this.fetchInbox();
    },

    /** What the findings list says when it is empty. */
    metadataNoFindingsText(check: MetadataCheck): string {
      const open = check.catalogues.filter(state => state.status !== 'CHECKED').length;
      if (!open) return 'Every checked setting still exists in Jira and Freshworks';
      return 'Nothing missing was found, but ' + plural(open, 'list') + (open === 1 ? ' was' : ' were') + ' not checked completely';
    },

    metadataStateLabel(state: MetadataCatalogueState): string {
      return STATE_LABELS[state.status] || state.status;
    },

    /** The account may not read the list: the Connections page can say what it may read. */
    metadataAccessRefused(state: MetadataCatalogueState): boolean {
      return /HTTP 40[13]\b/.test(state.reason || '');
    },

    /** A list that was not read keeps the findings of its last read, so their age is said; '' for any other list. */
    metadataLastReadText(state: MetadataCatalogueState): string {
      return state.status === 'NOT_CHECKED' && state.readAt ? 'Last read ' + this.healthAgo(state.readAt) + '; its findings are from then' : '';
    },

    metadataStageButton(finding: MetadataFinding): string {
      return STAGE_BUTTONS[finding.stage] || 'Open rule editor';
    },

    /**
     * Opens the rule editor at the stage that holds a setting; the rules tab when the rule is not loaded. The editor is
     * opened on the rule as now loaded.
     */
    openMetadataStage(id: string, stage: MetadataFinding['stage'] | undefined): void {
      const rule = this.integrations.find(item => item.id === id);
      this.closeMetadataCheck();
      if (!rule) { this.tab = 'integrations'; return; }
      this.openWizardEdit(rule);
      // openWizardEdit starts at the first stage.
      if (stage === 'fields') void this.openWizardFieldsStage();
      else if (stage) this.wizardTab = stage;
    },

    // --- Inbox "Settings to review" -------------------------------------------------

    /** **Check settings** of an Inbox row; the rules tab when the rule is not loaded. */
    openInboxMetadataCheck(id: string): void {
      const rule = this.integrations.find(item => item.id === id);
      if (rule) this.openMetadataCheck(rule);
      else this.tab = 'integrations';
    },

    inboxMetadataFirst(item: InboxMetadataItem): MetadataFinding[] {
      return item.findings.slice(0, INBOX_FINDINGS_SHOWN);
    },

    inboxMetadataRest(item: InboxMetadataItem): MetadataFinding[] {
      return item.findings.slice(INBOX_FINDINGS_SHOWN);
    },

    /** One line naming the lists that were not checked completely; '' when all were. */
    inboxMetadataIncomplete(item: InboxMetadataItem): string {
      return item.incomplete.length ? 'Not checked completely: ' + item.incomplete.map(state => state.title).join(', ') : '';
    },
  } satisfies ThisType<App>;
}
