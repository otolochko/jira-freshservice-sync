import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule, RulePreviewResult } from '../dto.js';

/** The rule preview dialog: a read-only dry run of one rule for one Jira issue or Freshworks ticket. */
export function rulePreviewPart(api: ApiClient) {
  return {
    previewModalOpen: false,
    previewIntegration: null as IntegrationRule | null,
    previewSource: 'jira',
    previewInput: '',
    previewLoading: false,
    previewResult: null as RulePreviewResult | null,

    openPreview(item: IntegrationRule): void {
      this.previewIntegration = item;
      this.previewSource = item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira';
      this.previewInput = '';
      this.previewResult = null;
      this.previewModalOpen = true;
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
      if (!value || !this.previewIntegration) return;
      this.previewLoading = true;
      this.previewResult = null;
      try {
        const body = this.previewSource === 'jira' ? { jiraKey: value } : { freshTicketId: value };
        const res = await api.request('/api/integrations/' + this.previewIntegration.id + '/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Preview failed');
        this.previewResult = data;
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.previewLoading = false;
      }
    },
  } satisfies ThisType<App>;
}
