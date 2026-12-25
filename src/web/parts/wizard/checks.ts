import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import type { JiraCreateMetaFieldInfo, JiraCreateMetaResult, JqlTestResult } from '../../dto.js';
import { applicableWizardChecks, collectWizardWarnings, type WizardCheckId, type WizardStage, type WizardWarning } from '../../wizardWarnings.js';
import { projectStatusesKey, type FreshMetadataAnswer, type JiraProjectAnswer } from './metadata.js';
import { plural } from '../confirm.js';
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

/** The metadata requests the checks need: the Jira project details, the create screen and the Freshworks lists. */
interface WizardAnswers {
  project: JiraProjectAnswer;
  createMeta: Partial<JiraCreateMetaResult>;
  fresh: FreshMetadataAnswer;
}
export type WizardRequestId = keyof WizardAnswers;

/** What is known of one kind of request for the form parameters in `key`. */
export interface WizardRequest {
  key: string;
  /** Counts the requests sent: only the latest one ends `loading` or records a failure. */
  seq: number;
  loading: boolean;
  /** '' until the first answer. Lists that were loaded stay valid when a later request for them fails. */
  outcome: '' | 'done' | 'failed';
  /** Why the last request failed, safe to show. */
  reason: string;
  /** After a rate limit, the time (ms) before which Retry sends nothing; else 0. */
  retryAt: number;
}

/** Nothing is known for the form's parameters yet. */
export const IDLE_REQUEST: WizardRequest = { key: '', seq: 0, loading: false, outcome: '', reason: '', retryAt: 0 };

const CHECK_TITLES: Record<WizardCheckId, string> = {
  form: 'Rows and options', product: 'Fields of the Freshworks product', requiredFields: 'Required Jira fields', fieldTypes: 'Jira field types',
  jiraStatuses: 'Jira statuses without a row', freshStatuses: 'Freshworks statuses without a row', dates: 'Dates without a time zone'
};

/** What keeps a check from running. */
interface CheckBlocker {
  /** `partial`: the check ran on a list that was cut, so its warnings count. */
  state: 'waiting' | 'running' | 'unavailable' | 'partial';
  text: string;
  reason: string;
  /** The request to send again; null when that changes nothing. */
  request: WizardRequestId | null;
}

/** One check as the summary lists it: `text` is its state in words, `reason` says why it is unavailable or partial. */
export interface WizardCheck extends Omit<CheckBlocker, 'state'> {
  id: WizardCheckId;
  title: string;
  state: CheckBlocker['state'] | 'passed' | 'problems';
}

/** The unavailable or partial checks that share a reason, as the summary lists them. */
type SkippedChecks = { titles: string; retrying: boolean } & Pick<WizardCheck, 'text' | 'reason' | 'request'>;

const RUNNING: CheckBlocker = { state: 'running', text: 'Checking…', reason: '', request: null };
const needs = (...missing: string[]): CheckBlocker => ({ state: 'waiting', text: 'Needs ' + missing.join(', '), reason: '', request: null });
const unavailable = (reason: string, request: WizardRequestId | null): CheckBlocker => ({ state: 'unavailable', text: 'Not checked', reason, request });

/** Read-only checks of the rule editor: the Jira JQL filter test, the issue type's create screen and the pre-save warnings. */
export function wizardChecksPart(api: ApiClient) {
  return {
    // The create screen (GET /api/jira/createmeta) of the parameters `wizardRequests.createMeta` names, and whether it was cut at the page cap.
    jiraCreateMeta: null as JiraCreateMetaFieldInfo[] | null,
    jiraCreateMetaTruncated: false,
    wizardRequests: { project: IDLE_REQUEST, createMeta: IDLE_REQUEST, fresh: IDLE_REQUEST } as Record<WizardRequestId, WizardRequest>,
    wizardRequestSeq: 0,
    // The last Test JQL answer (result or error), for the jqlTestKey it was sent for.
    jqlTest: null as { key: string; result: JqlTestResult | null; error: string } | null,
    jqlTestLoading: false,
    jqlTestSeq: 0,

    /** The form parameters a metadata request is sent for; '' while one of them is missing. */
    wizardRequestKey(id: WizardRequestId): string {
      const form = this.wizardForm;
      if (id === 'project') return projectStatusesKey(form.jiraConnectionId, form.jiraProjectKey);
      if (id === 'createMeta') return createMetaKey(form);
      return form.freshConnectionId ? form.freshConnectionId + '\n' + (form.freshWorkspaceId || '') : '';
    },

    /**
     * Sends a metadata request for the form's parameters and records how it ended. Returns the answer, or null when it
     * failed or came too late (the form asks for something else by then).
     */
    async requestWizardMetadata<Id extends WizardRequestId>(id: Id, url: string): Promise<WizardAnswers[Id] | null> {
      const key = this.wizardRequestKey(id);
      const seq = ++this.wizardRequestSeq;
      const before = this.wizardRequests[id];
      this.wizardRequests[id] = { ...(before.key === key ? before : { ...IDLE_REQUEST, key }), seq, loading: true };
      let answer: WizardAnswers[Id] | null = null;
      let reason = 'Sync Hub did not answer.';
      let retryAt = 0;
      try {
        const res = await api.request(url);
        const data: (WizardAnswers[Id] & { error?: string; retryAfterSec?: number }) | null = await res.json().catch(() => null);
        if (res.ok && data) answer = data;
        else reason = data?.error || (res.ok ? 'The answer could not be read.' : 'HTTP ' + res.status);
        if (data?.retryAfterSec) {
          retryAt = Date.now() + data.retryAfterSec * 1000;
          reason = `${id === 'fresh' ? 'Freshworks' : 'Jira'} limits requests (HTTP 429). Try again after ${this.formatDate(new Date(retryAt).toISOString())}.`;
        }
      } catch (_e) { /* no answer: the fixed reason */ }
      const now = this.wizardRequests[id];
      const loading = now.loading && now.seq !== seq;
      const late = key !== this.wizardRequestKey(id);
      if (answer && !late) this.wizardRequests[id] = { ...IDLE_REQUEST, key, seq: now.seq, loading, outcome: 'done' };
      else if (now.seq === seq) this.wizardRequests[id] = { ...now, loading, ...(late ? {} : { outcome: now.outcome || 'failed', reason, retryAt }) };
      return late ? null : answer;
    },

    /**
     * Sends one metadata request again (Retry in the summary) for the form as it is. Nothing is sent while the same
     * request runs, so a double click sends one, or before the end of a rate limit.
     */
    async retryWizardRequest(id: WizardRequestId): Promise<void> {
      const last = this.wizardRequests[id];
      if (last.key === this.wizardRequestKey(id)) {
        if (last.loading) return;
        if (Date.now() < last.retryAt) { this.notify(last.reason, 'error'); return; }
      }
      if (id === 'fresh') await this.loadFreshMetadata();
      else if (id === 'project') await this.loadJiraProjectDetails(this.wizardForm.jiraProjectKey || '');
      else await this.loadJiraCreateMeta(true);
      // The button went away with its entry: the focus stays in the open summary.
      void this.$nextTick(() => { if (document.activeElement === document.body) document.getElementById('wizard-warnings')?.focus(); });
    },

    /**
     * Loads the create screen of the form's Jira issue type once per connection, project and issue type (not for a type
     * the loaded project does not have), or `again` for Retry. A failure leaves it unknown: its check is then listed as not run.
     */
    async loadJiraCreateMeta(again = false): Promise<void> {
      const form = this.wizardForm;
      const key = createMetaKey(form);
      const last = this.wizardRequests.createMeta;
      if (!key || (key === last.key && (last.loading || (last.outcome === 'done' && !again)))) return;
      if (this.wizardIssueTypeUnlisted) return;
      this.jiraCreateMeta = null;
      const data = await this.requestWizardMetadata('createMeta', '/api/jira/createmeta?connectionId=' + encodeURIComponent(form.jiraConnectionId || '')
        + '&projectKey=' + encodeURIComponent((form.jiraProjectKey || '').trim().toUpperCase())
        + '&issueType=' + encodeURIComponent((form.jiraIssueType || '').trim()));
      if (!data) return;
      this.jiraCreateMeta = Array.isArray(data.fields) ? data.fields : [];
      this.jiraCreateMetaTruncated = data.truncated === true;
    },

    /** True when the loaded issue types of the project lack the form's type (after a project change selectJiraProject is about to pick another one). */
    get wizardIssueTypeUnlisted(): boolean {
      const type = (this.wizardForm.jiraIssueType || '').trim().toLowerCase();
      return this.jiraIssueTypes.length > 0 && !this.jiraIssueTypes.some(t => t.name.toLowerCase() === type);
    },

    /** The loaded create screen while it belongs to the form's connection, project and issue type; otherwise null. */
    get wizardCreateMeta(): JiraCreateMetaFieldInfo[] | null {
      const { key, outcome } = this.wizardRequests.createMeta;
      return outcome === 'done' && key === createMetaKey(this.wizardForm) ? this.jiraCreateMeta : null;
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

    /**
     * The non-blocking warnings of the form, by stage; the create screen counts only while it belongs to the form. A check
     * that has not run for the form as it is has none: lists of the project before it can still be in memory.
     */
    get wizardWarnings(): WizardWarning[] {
      const createMeta = this.wizardCreateMeta;
      // User mappings as the save sends them: a blank row added in the editor is no mapping yet.
      const form = this.wizardForm.userSync ? { ...this.wizardForm, userSync: this.userSyncPayload() } : this.wizardForm;
      const timedFields = this.wizardConnectionZoneless ? this.freshFields.filter(f => f.timed).map(f => f.id) : [];
      return collectWizardWarnings(form, this.jiraFields, createMeta, this.freshStatuses, timedFields, this.wizardFreshPlatform, this.wizardJiraIssueTypeStatuses)
        .filter(w => (this.wizardCheckBlocker(w.check)?.state ?? 'partial') === 'partial');
    },

    /** True for a Freshworks connection without a time zone of dates. */
    get wizardConnectionZoneless(): boolean {
      const connection = this.connectionById(this.wizardForm.freshConnectionId);
      return !!connection?.config && !connection.config.dateTimezone;
    },

    /** What keeps the lists of a metadata request from the form's checks; null once they are loaded. */
    wizardRequestBlocker(id: WizardRequestId): CheckBlocker | null {
      const form = this.wizardForm;
      const missing = id === 'fresh' ? [...(form.freshConnectionId ? [] : ['a Freshworks connection'])] : [
        ...(form.jiraConnectionId ? [] : ['a Jira connection']),
        ...((form.jiraProjectKey || '').trim() ? [] : ['a Jira project']),
        ...(id === 'project' || (form.jiraIssueType || '').trim() ? [] : ['a Jira issue type'])
      ];
      if (missing.length) return needs(...missing);
      const { key, loading, outcome, reason } = this.wizardRequests[id];
      const current = key === this.wizardRequestKey(id);
      if (current && outcome === 'done') return null;
      // The create screen is asked for after the project details, and only for an issue type the project has.
      const project = id === 'createMeta' ? this.wizardRequestBlocker('project') : null;
      if (id === 'createMeta' && !project && this.wizardIssueTypeUnlisted) return needs('an issue type of the project');
      if (current && (outcome || loading)) return outcome ? unavailable(reason, id) : RUNNING;
      return project ?? (this.isLoadingSchema ? RUNNING : unavailable('Not loaded yet.', id));
    },

    /** What keeps one check from running: missing parameters, a request, or lists that came back empty or cut. Null when it ran. */
    wizardCheckBlocker(id: WizardCheckId): CheckBlocker | null {
      // A loaded list without entries: why Retry of it failed, else what an empty one means.
      const empty = (request: WizardRequestId, text: string) => unavailable(this.wizardRequests[request].reason || text, request);
      if (id === 'form') return null;
      if (id === 'product') {
        if (!this.wizardForm.freshConnectionId) return needs('a Freshworks connection');
        return this.wizardFreshPlatform ? null : unavailable('The product of the Freshworks connection is not known.', null);
      }
      if (id === 'requiredFields') {
        return this.wizardRequestBlocker('createMeta')
          ?? (!this.wizardCreateMeta?.length ? empty('createMeta', 'Jira returned no fields of the create screen. The Jira user may not be allowed to create issues in this project.')
            : this.jiraCreateMetaTruncated ? { state: 'partial', text: 'Checked in part', reason: 'The create screen has more fields than Sync Hub reads.', request: null } : null);
      }
      const fresh = id === 'freshStatuses' || id === 'dates' ? this.wizardRequestBlocker('fresh')
        ?? ((id === 'dates' ? this.freshFields : this.freshStatuses).length ? null
          : empty('fresh', 'Freshworks returned no ticket fields. The API key may not be allowed to read them.')) : null;
      if (fresh || id === 'freshStatuses') return fresh;
      const project = this.wizardRequestBlocker('project');
      if (project) return project;
      if (id !== 'jiraStatuses') return this.jiraFields.length ? null : empty('project', 'Jira returned no fields.');
      if (this.wizardJiraIssueTypeStatuses.length) return null;
      if (!(this.wizardForm.jiraIssueType || '').trim()) return needs('a Jira issue type');
      return this.wizardIssueTypeUnlisted ? needs('an issue type of the project') : empty('project', 'Jira returned no statuses for this issue type.');
    },

    /** The checks that apply to the rule, each with its state. */
    get wizardChecks(): WizardCheck[] {
      const warnings = this.wizardWarnings;
      return applicableWizardChecks(this.wizardForm, this.wizardFreshPlatform === 'freshservice' && this.wizardConnectionZoneless).map(id => {
        const found = warnings.filter(w => w.check === id).length;
        return {
          id, title: CHECK_TITLES[id],
          ...(this.wizardCheckBlocker(id) ?? { state: found ? 'problems' as const : 'passed' as const, text: found ? plural(found, 'warning') : 'Passed', reason: '', request: null })
        };
      });
    },

    /** The checks that could not run, or only in part, one entry per request and reason, so one failed request has one Retry. */
    get wizardSkippedChecks(): SkippedChecks[] {
      const skipped: SkippedChecks[] = [];
      for (const check of this.wizardChecks) {
        if (check.state !== 'unavailable' && check.state !== 'partial') continue;
        const same = skipped.find(s => s.request === check.request && s.reason === check.reason);
        if (same) same.titles += ', ' + check.title;
        else skipped.push({ titles: check.title, text: check.text, reason: check.reason, request: check.request, retrying: !!check.request && this.wizardRequests[check.request].loading });
      }
      return skipped;
    },

    /** The footer counter: the warnings found and, apart from them, the checks that did not run (`No warnings · 2 checks not run`). */
    get wizardSummaryText(): string {
      const checks = this.wizardChecks;
      const count = this.wizardWarnings.length;
      const skipped = checks.filter(c => c.state === 'waiting' || c.state === 'unavailable').length;
      const partial = checks.filter(c => c.state === 'partial').length;
      return [count ? plural(count, 'warning') : 'No warnings', ...(skipped ? [plural(skipped, 'check') + ' not run'] : []),
        ...(partial ? [plural(partial, 'check') + ' done in part'] : []),
        ...(checks.some(c => c.state === 'running') ? ['checking…'] : [])].join(' · ');
    },
    /** Not part of the counter's text: a longer text can wrap the footer and move the summary away from the pointer on Retry. */
    get wizardRetrying(): boolean {
      return this.wizardSkippedChecks.some(s => s.retrying);
    },

    /** How the summary stands: something to act on, checks not finished, or every check that applies ran without a warning. */
    get wizardSummaryTone(): 'problems' | 'incomplete' | 'passed' {
      const states = this.wizardChecks.map(c => c.state);
      return this.wizardWarnings.length > 0 || states.includes('unavailable') || states.includes('partial') ? 'problems' : states.every(s => s === 'passed') ? 'passed' : 'incomplete';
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

    /** Goes from the summary to where a warning can be fixed: closes the summary, then `focusWizardControl`. */
    openWizardWarning(warning: WizardWarning): void {
      // Closing returns the focus to the button first, so it must come before the element is focused.
      document.getElementById('wizard-warnings')?.hidePopover();
      this.focusWizardControl(warning.stage, warning.focusId);
    },

    /**
     * Shows a stage of the editor, opens the collapsed section around the element and focuses it, with a visible ring
     * also after a mouse click. A stage with a diagram is shown as its table, where the controls are. Changes only what is
     * shown: nothing is loaded, edited or saved.
     */
    focusWizardControl(stage: WizardStage, focusId: string): void {
      this.wizardTab = stage;
      if (this.wizardMappingStage) this.wizardMappingView = 'table';
      // x-show opens the stage in an animation frame, which can come after $nextTick; a hidden element takes no focus.
      void this.$nextTick(() => requestAnimationFrame(() => {
        const element = document.getElementById(focusId);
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
