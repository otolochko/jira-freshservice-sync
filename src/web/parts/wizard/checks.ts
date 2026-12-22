import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import type { JiraCreateMetaFieldInfo, JiraCreateMetaResult, JqlTestResult } from '../../dto.js';
import { collectWizardWarnings, type WizardStage, type WizardWarning } from '../../wizardWarnings.js';
import { projectStatusesKey } from './metadata.js';
import type { WizardForm } from './types.js';

/** The Jira create screen a form needs: connection, project and issue type ('' while one of them is missing). */
function createMetaKey(form: WizardForm): string {
  const connectionId = form.jiraConnectionId || '';
  const projectKey = (form.jiraProjectKey || '').trim().toUpperCase();
  const issueType = (form.jiraIssueType || '').trim();
  return connectionId && projectKey && issueType ? [connectionId, projectKey, issueType].join('\n') : '';
}

/** What a JQL test result belongs to: a change of any of these hides the result. */
function jqlTestKey(form: WizardForm): string {
  return [form.jiraConnectionId || '', (form.jiraProjectKey || '').trim(), (form.jiraIssueType || '').trim(), String(form.filterJiraJql ?? '').trim()].join('\n');
}

/** The editor stages in order, titled as their tabs. */
const STAGE_TITLES: Record<WizardStage, string> = {
  general: '1. General & direction', features: '2. Features & subtasks', filters: '3. Trigger filters',
  statuses: '4. Status matrix', priorities: '5. Priority matrix', fields: '6. Field mappings'
};

/** The warnings of one stage in the summary of the editor's footer. */
export interface WizardWarningGroup {
  stage: WizardStage;
  title: string;
  warnings: WizardWarning[];
}

/** Read-only checks of the rule editor: the Jira JQL filter test, the issue type's create screen and the pre-save warnings. */
export function wizardChecksPart(api: ApiClient) {
  return {
    // The create screen of the form's issue type (GET /api/jira/createmeta), for the createMetaKey it was requested for.
    jiraCreateMeta: null as JiraCreateMetaFieldInfo[] | null,
    jiraCreateMetaKey: '',
    jiraCreateMetaSeq: 0,
    // The last Test JQL answer (result or error), for the jqlTestKey it was sent for.
    jqlTest: null as { key: string; result: JqlTestResult | null; error: string } | null,
    jqlTestLoading: false,
    jqlTestSeq: 0,

    /**
     * Loads the create screen of the form's Jira issue type once per connection, project and issue type (not for a type
     * the loaded project does not have); a later request or a change of the form drops a late answer. A failure leaves it unknown, which only skips its warnings.
     */
    async loadJiraCreateMeta(): Promise<void> {
      const form = this.wizardForm;
      const key = createMetaKey(form);
      if (!key || key === this.jiraCreateMetaKey) return;
      // The project's issue types are loaded and lack the form's type (selectJiraProject is about to pick another one).
      const type = (form.jiraIssueType || '').trim().toLowerCase();
      if (this.jiraIssueTypes.length > 0 && !this.jiraIssueTypes.some(t => t.name.toLowerCase() === type)) return;
      const seq = ++this.jiraCreateMetaSeq;
      this.jiraCreateMetaKey = key;
      this.jiraCreateMeta = null;
      try {
        const res = await api.request('/api/jira/createmeta?connectionId=' + encodeURIComponent(form.jiraConnectionId || '')
          + '&projectKey=' + encodeURIComponent((form.jiraProjectKey || '').trim().toUpperCase())
          + '&issueType=' + encodeURIComponent((form.jiraIssueType || '').trim()));
        const data: Partial<JiraCreateMetaResult> & { error?: string } = await res.json().catch(() => ({}));
        if (seq !== this.jiraCreateMetaSeq) return;
        if (!res.ok || !Array.isArray(data.fields)) throw new Error(data.error || 'HTTP ' + res.status);
        this.jiraCreateMeta = data.fields;
      } catch (e) {
        if (seq === this.jiraCreateMetaSeq) this.jiraCreateMetaKey = '';
        console.warn('Could not load the Jira create screen', e);
      }
    },

    /** The loaded create screen while it belongs to the form's connection, project and issue type; otherwise null. */
    get wizardCreateMeta(): JiraCreateMetaFieldInfo[] | null {
      const key = createMetaKey(this.wizardForm);
      return key && key === this.jiraCreateMetaKey ? this.jiraCreateMeta : null;
    },

    /**
     * The status names of the form's Jira issue type (case-insensitive) while the project details belong to its connection and
     * project; otherwise [] (unknown).
     */
    get wizardJiraIssueTypeStatuses(): string[] {
      const key = projectStatusesKey(this.wizardForm.jiraConnectionId, this.wizardForm.jiraProjectKey);
      if (!key || key !== this.jiraIssueTypeStatusesKey) return [];
      return this.jiraIssueTypeStatuses[(this.wizardForm.jiraIssueType || '').trim().toLowerCase()] ?? [];
    },

    /** The non-blocking warnings of the form, by stage; the create screen counts only while it belongs to the form. */
    get wizardWarnings(): WizardWarning[] {
      const createMeta = this.wizardCreateMeta;
      // User mappings as the save sends them: a blank row added in the editor is no mapping yet.
      const form = this.wizardForm.userSync ? { ...this.wizardForm, userSync: this.userSyncPayload() } : this.wizardForm;
      const connection = this.connectionById(form.freshConnectionId);
      const timedFields = connection?.config && !connection.config.dateTimezone ? this.freshFields.filter(f => f.timed).map(f => f.id) : [];
      return collectWizardWarnings(form, this.jiraFields, createMeta, this.freshStatuses, timedFields, this.wizardFreshPlatform, this.wizardJiraIssueTypeStatuses);
    },

    /** The warnings of one editor stage, in the order `wizardWarnings` lists them. */
    stageWarnings(stage: WizardStage): WizardWarning[] {
      return this.wizardWarnings.filter(w => w.stage === stage);
    },

    /** The warnings grouped by stage, in the order of the stages, for the summary in the footer; a stage without any is left out. */
    get wizardWarningGroups(): WizardWarningGroup[] {
      const warnings = this.wizardWarnings;
      return (Object.keys(STAGE_TITLES) as WizardStage[])
        .map(stage => ({ stage, title: STAGE_TITLES[stage], warnings: warnings.filter(w => w.stage === stage) }))
        .filter(group => group.warnings.length > 0);
    },

    /**
     * Goes from the summary to where a warning can be fixed: closes the summary, shows the stage, opens the collapsed
     * section around the element and focuses it, with a visible ring also after a mouse click. Changes only the shown
     * stage: nothing is loaded, edited or saved.
     */
    openWizardWarning(warning: WizardWarning): void {
      // Closing returns the focus to the button first, so it must come before the element is focused.
      document.getElementById('wizard-warnings')?.hidePopover();
      this.wizardTab = warning.stage;
      // x-show opens the stage in an animation frame, which can come after $nextTick; a hidden element takes no focus.
      void this.$nextTick(() => requestAnimationFrame(() => {
        const element = document.getElementById(warning.focusId);
        for (let details = element?.closest('details'); details; details = details.parentElement?.closest('details')) details.open = true;
        element?.scrollIntoView({ block: 'center' });
        const options: FocusOptions & { focusVisible: boolean } = { preventScroll: true, focusVisible: true };
        element?.focus(options);
      }));
    },

    /** The Test JQL answer while the connection, project, issue type and JQL are those it was sent for; otherwise null. */
    get wizardJqlTest(): { result: JqlTestResult | null; error: string } | null {
      return this.jqlTest && this.jqlTest.key === jqlTestKey(this.wizardForm) ? this.jqlTest : null;
    },

    /** The match count line of the Test JQL answer: `1 matching issue (approximate)`, `12 matching issues (approximate)`. */
    get wizardJqlMatchText(): string {
      const count = this.wizardJqlTest?.result?.count;
      return (count === 1 ? '1 matching issue' : String(count) + ' matching issues') + ' (approximate)';
    },

    /** True while Test JQL cannot run: a test is running, or the form has no Jira connection or no JQL. */
    get wizardJqlTestBlocked(): boolean {
      return this.jqlTestLoading || !this.wizardForm.jiraConnectionId || !String(this.wizardForm.filterJiraJql || '').trim();
    },

    /**
     * Counts what the rule's JQL filter matches (POST /api/jira/jql/test, read-only), scoped to the project and issue
     * type like polling. Only the latest request's answer is shown, and only while the form still matches it.
     */
    async testWizardJql(): Promise<void> {
      const form = this.wizardForm;
      const jql = String(form.filterJiraJql ?? '').trim();
      if (!form.jiraConnectionId || !jql) return;
      const key = jqlTestKey(form);
      const seq = ++this.jqlTestSeq;
      this.jqlTest = null;
      this.jqlTestLoading = true;
      try {
        const res = await api.request('/api/jira/jql/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectionId: form.jiraConnectionId, jql, projectKey: (form.jiraProjectKey || '').trim(), issueType: (form.jiraIssueType || '').trim() })
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== this.jqlTestSeq) return;
        this.jqlTest = res.ok ? { key, result: data as JqlTestResult, error: '' } : { key, result: null, error: data.error || 'JQL test failed' };
      } catch (e) {
        if (seq === this.jqlTestSeq) this.jqlTest = { key, result: null, error: (e as Error).message };
      } finally {
        if (seq === this.jqlTestSeq) this.jqlTestLoading = false;
      }
    },
  } satisfies ThisType<App>;
}
