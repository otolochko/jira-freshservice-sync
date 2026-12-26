import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule, RulePreviewResult } from '../dto.js';

/**
 * The rule preview dialog: a read-only dry run of one rule for one Jira issue or Freshworks ticket, either a saved rule
 * or the rule editor's unsaved draft (the save body, POST /api/integrations/preview-draft). Its Many records mode is
 * bulkPreview.ts.
 */
export function rulePreviewPart(api: ApiClient) {
  return {
    previewModalOpen: false,
    previewIntegration: null as IntegrationRule | null,
    previewSource: 'jira',
    previewInput: '',
    previewLoading: false,
    previewResult: null as RulePreviewResult | null,
    // The save body of the rule editor when the dialog previews the unsaved draft (taken when it opened); null for a saved rule.
    previewDraft: null as Record<string, unknown> | null,
    // Bumped by every open and run, so a late answer of an earlier preview is dropped.
    previewSeq: 0,

    /** The previewed rule (the draft or the saved rule) syncs both ways, so either side can be the source. */
    get previewBidirectional(): boolean {
      const rule = this.previewDraft || this.previewIntegration;
      return !!rule && rule.direction === 'BIDIRECTIONAL';
    },

    openPreview(item: IntegrationRule): void {
      this.previewIntegration = item;
      this.previewDraft = null;
      this.previewSeq++;
      this.previewLoading = false;
      this.previewSource = item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira';
      this.previewInput = '';
      this.previewResult = null;
      this.resetBulkPreview();
      this.previewModalOpen = true;
    },

    /**
     * Whether the rule editor's form can be checked as a draft: like the save, it needs the project key, the issue type
     * and a valid schedule time zone, and it also needs both connections. Otherwise a toast, ending with `action` when
     * a connection is missing, and the General stage.
     */
    wizardDraftReady(action: string): boolean {
      const form = this.wizardForm;
      const problem = !form.jiraProjectKey?.trim() ? 'Please specify Jira Project Key'
        : !form.jiraIssueType?.trim() ? 'Please specify Jira Issue Type'
          : !form.jiraConnectionId || !form.freshConnectionId ? 'Select a Jira connection and a Freshworks connection to ' + action + '.'
            : this.scheduleTimeZoneError;
      if (problem) {
        this.notify(problem, 'error');
        this.wizardTab = 'general';
      }
      return !problem;
    },

    /** Opens the preview above the rule editor for the form as Save would send it (`wizardPayload()`), without changing the form. */
    openDraftPreview(): void {
      if (!this.wizardDraftReady('preview the rule')) return;
      const draft = this.wizardPayload();
      this.previewIntegration = null;
      this.previewDraft = draft;
      this.previewSource = draft.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira';
      this.previewInput = '';
      this.previewResult = null;
      this.previewSeq++;
      this.previewLoading = false;
      this.resetBulkPreview();
      this.previewModalOpen = true;
    },

    /** Opens the preview of a rule for one record of a log run or pair and runs it; nothing when the rule is not loaded. */
    openPreviewForRecord(integrationId: string, jiraKey?: string, freshId?: number | null): void {
      const rule = (this.integrations || []).find(item => item.id === integrationId);
      if (!rule || !(jiraKey || freshId)) return;
      this.openPreview(rule);
      const fresh = Boolean(freshId) && (this.previewSource === 'fresh' || !jiraKey);
      this.previewSource = fresh ? 'fresh' : 'jira';
      this.previewInput = fresh ? String(freshId) : String(jiraKey);
      void this.runPreview();
    },

    previewValue(v: unknown): string {
      if (v === undefined || v === null) return '-';
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      return text.length > 300 ? text.slice(0, 300) + '...' : text;
    },

    previewFull(v: unknown): string {
      if (v === undefined || v === null) return '';
      return typeof v === 'string' ? v : JSON.stringify(v);
    },

    async runPreview(): Promise<void> {
      const value = this.previewInput.trim();
      const draft = this.previewDraft;
      if (!value || !(draft || this.previewIntegration)) return;
      const seq = ++this.previewSeq;
      // A late answer is dropped once a newer preview ran or opened, or the dialog was closed (the editor may show
      // another rule or stage by then, and a draft error would move its stage).
      const current = () => seq === this.previewSeq && this.previewModalOpen && this.previewDraft === draft;
      this.previewLoading = true;
      this.previewResult = null;
      try {
        const target = this.previewSource === 'jira' ? { jiraKey: value } : { freshTicketId: value };
        const res = await api.request(draft ? '/api/integrations/preview-draft' : '/api/integrations/' + this.previewIntegration!.id + '/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draft ? { rule: draft, ...target } : target)
        });
        const data = await res.json().catch(() => ({}));
        if (!current()) return;
        if (!res.ok) throw new Error(draft ? this.wizardRequestError(data, 'Preview failed') : (data.error || 'Preview failed'));
        this.previewResult = data;
      } catch (e) {
        if (current()) this.notify((e as Error).message, 'error');
      } finally {
        if (seq === this.previewSeq) this.previewLoading = false;
      }
    },
  } satisfies ThisType<App>;
}
