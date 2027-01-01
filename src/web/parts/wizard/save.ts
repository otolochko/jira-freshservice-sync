import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import type { RemoteDeleteClose } from '../../../types/index.js';
import { normalizeRuleTags } from '../../../services/config/ruleOrganization.js';
import { conditionRefusal } from '../../../services/sync/fieldMapping.js';
import type { FieldMapping } from '../../../types/index.js';
import { cleanCondition, CONDITION_SIDES, filterNodesProblem } from './filters.js';
import { schedulePayload } from './schedule.js';
import type { FieldRow, WizardForm } from './types.js';

/** The wizard stages in order, with the top-level rule keys each one edits; the unsaved-changes question names them. */
const WIZARD_SECTIONS: Array<[label: string, keys: string[]]> = [
  ['General & direction', ['name', 'slug', 'jiraConnectionId', 'freshConnectionId', 'jiraProjectKey', 'jiraIssueType', 'freshTicketType',
    'freshDepartmentId', 'freshGroupId', 'freshCompanyId', 'freshProductId', 'freshWorkspaceId', 'direction', 'conflictResolution', 'pollingIntervalSeconds', 'resyncChecks', 'linkedSweep',
    'workingOnWeekends', 'workingHoursFrom', 'workingHoursTo', 'scheduleTimezone', 'workingDays', 'holidayDates', 'organization']],
  ['Features & subtasks', ['syncComments', 'syncInternalNotes', 'syncAttachments', 'syncInlineImages', 'syncOnlyPublicAttachments',
    'pairingCommentEnabled', 'technicalSignaturesEnabled', 'jiraUnflaggedCommentVisibility', 'jiraCustomFieldForTicketId',
    'freshCustomFieldForIssueKey', 'issueLinking', 'userSync', 'subtaskSync', 'titleTemplates', 'commentHeaderTemplates', 'labelTagFilter',
    'onRemoteDelete', 'remoteDeleteClose', 'onCommentDelete']],
  ['Trigger filters', ['triggerFilters', 'filterJiraJql']],
  ['Status matrix', ['statusMappings', 'freshResolveFields', 'freshBypassMandatoryOnResolve', 'jiraTransitionFields', 'jiraTransitionPaths',
    'freshClosedStatuses']],
  ['Priority matrix', ['priorityMappings']],
  ['Field mappings', ['fieldMappings']]
];

/** The server's format of a config slug (SLUG_PATTERN in src/routes/api/bodySchemas.ts); the server still checks it on save. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Values that compare equal to a missing key: an unset select, a cleared input, an empty list. */
const isEmptyValue = (v: unknown): boolean => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/**
 * Stable text of a value for the unsaved-changes comparison only (the save payload itself is not changed): object keys
 * sorted, empty values dropped, and numeric strings read as numbers, since a select bound with x-model.number turns
 * '5' into 5 when the same option is picked again.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'string' && v !== '' && String(Number(v)) === v) return Number(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).filter(([, x]) => !isEmptyValue(x)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  }) ?? '';
}

/**
 * The save payload without what the editor writes on its own: the `isCustom` and `isFreshCustom` flags of mapping rows
 * (picker modes), the `isCreationDefault: false` that setCreationDefault writes on the other status rows (read like a
 * missing flag), a status or priority direction set to BIDIRECTIONAL (what an unset one means) and the field-mapping
 * defaults that opening the field settings fills in (both flags true; an empty value mapping is already dropped by
 * `canonical`).
 */
function comparable(payload: Record<string, unknown>): Record<string, unknown> {
  const rows = (list: unknown): Array<Record<string, unknown>> =>
    (Array.isArray(list) ? list as Array<Record<string, unknown>> : []).map(({ isCustom: _isCustom, isFreshCustom: _isFreshCustom, ...row }) => row);
  const withDirection = (row: Record<string, unknown>) => ({ ...row, direction: row.direction || 'BIDIRECTIONAL' });
  return {
    ...payload,
    statusMappings: rows(payload.statusMappings).map(row => withDirection({ ...row, isCreationDefault: !!row.isCreationDefault })),
    priorityMappings: rows(payload.priorityMappings).map(withDirection),
    fieldMappings: rows(payload.fieldMappings).map(row => ({ ...row, syncOnCreate: row.syncOnCreate ?? true, syncOnUpdate: row.syncOnUpdate ?? true }))
  };
}

/** Title templates as the save sends them: trimmed, blank ones left out; null (removes them) when none is left. */
function titleTemplatesPayload(templates: WizardForm['titleTemplates']): WizardForm['titleTemplates'] | null {
  const freshSubject = String(templates.freshSubject ?? '').trim();
  const jiraSummary = String(templates.jiraSummary ?? '').trim();
  if (!freshSubject && !jiraSummary) return null;
  return { ...(freshSubject ? { freshSubject } : {}), ...(jiraSummary ? { jiraSummary } : {}) };
}

/**
 * Comment headers as the save sends them: Default left out, No header false, Custom trimmed (a blank one is sent, so
 * the server names it); null (the default headers) when both are Default.
 */
function commentHeadersPayload(headers: WizardForm['commentHeaderTemplates']): WizardForm['commentHeaderTemplates'] | null {
  const sent: WizardForm['commentHeaderTemplates'] = {};
  for (const side of ['freshNote', 'jiraComment'] as const) {
    const value = headers[side];
    if (value === false) sent[side] = false;
    else if (typeof value === 'string') sent[side] = value.trim();
  }
  return Object.keys(sent).length ? sent : null;
}

/**
 * The labels <-> tags filter as the save sends it: null (removes it) when Off; otherwise the patterns trimmed, blank
 * ones dropped and duplicates (case-insensitive, as they match) left out. A filter without patterns is sent, so the
 * server names it.
 */
function labelTagFilterPayload(filter: WizardForm['labelTagFilter']): { mode: 'ALLOW' | 'DENY'; patterns: string[] } | null {
  if (filter.mode !== 'ALLOW' && filter.mode !== 'DENY') return null;
  const seen = new Set<string>();
  const patterns = (filter.patterns || []).map(p => String(p ?? '').trim()).filter(p => {
    if (!p || seen.has(p.toLowerCase())) return false;
    seen.add(p.toLowerCase());
    return true;
  });
  return { mode: filter.mode, patterns };
}

/** The targets of CLOSE_COUNTERPART as the save sends them: only those of a side the direction can close, the code as a number. */
function remoteDeleteClosePayload(form: WizardForm): RemoteDeleteClose {
  const jiraStatus = String(form.remoteDeleteClose?.jiraStatus ?? '').trim();
  const freshStatus = String(form.remoteDeleteClose?.freshStatus ?? '');
  return {
    ...(jiraStatus && form.direction !== 'JIRA_TO_FRESH' ? { jiraStatus } : {}),
    ...(freshStatus && form.direction !== 'FRESH_TO_JIRA' ? { freshStatus: Number(freshStatus) } : {}),
    addNote: !!form.remoteDeleteClose?.addNote
  };
}

/**
 * A field row as the save sends it: its condition cleaned, and without a side the row no longer syncs (the form keeps it,
 * so switching the direction back brings it back). A side on the title or description is sent; the save refuses it first.
 */
function fieldRowPayload(row: FieldRow): Record<string, unknown> {
  const { condition, ...rest } = row;
  const sent = cleanCondition(Object.fromEntries(CONDITION_SIDES
    .filter(({ direction }) => conditionRefusal(row as unknown as FieldMapping, direction) !== 'DIRECTION')
    .map(({ side }) => [side, condition?.[side]])));
  return sent ? { ...rest, condition: sent } : rest;
}

/** The error body of a rejected save or draft preview (400 `Invalid request body` carries the details). */
interface WizardRequestError {
  error?: string;
  details?: { fields?: Record<string, unknown>; fieldErrors?: Record<string, unknown>; formErrors?: string | string[] };
}

/** Saving the edited rule (POST /api/integrations) and the guard against closing the editor with unsaved changes. */
export function wizardSavePart(api: ApiClient) {
  return {
    /**
     * The body of POST /api/integrations for the form: editor-only row fields removed, an empty status or priority
     * direction left out, trigger filters trimmed, unset connections null, the config slug trimmed (null when blank,
     * which removes it), field conditions as `fieldRowPayload` sends them, empty resolve-field, transition-field and transition-path rows dropped (a partly filled row is
     * sent, so the server names what is missing), blank intermediate statuses removed, the closed status codes as
     * sorted, distinct numbers, `remoteDeleteClose` sent only with CLOSE_COUNTERPART, `userSync` cleaned up by `userSyncPayload`, the title templates, comment headers and
     * labels <-> tags filter normalised (null when unset, since an absent key keeps the stored value), and the operating
     * schedule as `schedulePayload` sends it (working days with `workingOnWeekends` derived from them). On a Freshdesk
     * connection, which has no ticket tasks, departments or workspaces, sub-task sync and the bypass of mandatory fields on resolve are sent off and the department and workspace unset; on
     * a Freshservice one, which has no ticket companies or products, those are unset (the form keeps what was entered). The unsaved-changes guard compares the same body.
     */
    wizardPayload(): Record<string, unknown> {
      const stripAuto = (rows: Array<Record<string, unknown>> | undefined) => (rows || []).map(({ _auto, reason: _reason, ...row }) => row);
      const dropEmptyDirection = (rows: Array<Record<string, unknown>>) => rows.map(({ direction, ...row }) => (direction ? { ...row, direction } : row));
      const filled = (value: unknown) => String(value ?? '').trim() !== '';
      const freshdesk = this.wizardFreshPlatform === 'freshdesk';
      return {
        ...this.wizardForm,
        ...(freshdesk ? { subtaskSync: { ...this.wizardForm.subtaskSync, enabled: false }, freshDepartmentId: '', freshWorkspaceId: '', freshBypassMandatoryOnResolve: false } : {}),
        ...(this.wizardFreshPlatform === 'freshservice' ? { freshCompanyId: '', freshProductId: '' } : {}),
        statusMappings: dropEmptyDirection(stripAuto(this.wizardForm.statusMappings)),
        priorityMappings: dropEmptyDirection(stripAuto(this.wizardForm.priorityMappings)),
        fieldMappings: (stripAuto(this.wizardForm.fieldMappings) as FieldRow[]).map(fieldRowPayload),
        triggerFilters: this.triggerFiltersPayload(),
        jiraConnectionId: this.wizardForm.jiraConnectionId || null,
        freshConnectionId: this.wizardForm.freshConnectionId || null,
        slug: String(this.wizardForm.slug ?? '').trim() || null,
        freshResolveFields: (this.wizardForm.freshResolveFields || []).filter(row => row.field.trim() || row.value.trim()),
        jiraTransitionFields: (this.wizardForm.jiraTransitionFields || []).filter(row => filled(row.jiraStatus) || filled(row.field) || filled(row.value)),
        jiraTransitionPaths: (this.wizardForm.jiraTransitionPaths || [])
          .filter(row => filled(row.jiraStatus) || (row.via || []).some(filled))
          .map(row => ({ ...row, via: (row.via || []).filter(filled) })),
        freshClosedStatuses: [...new Set((this.wizardForm.freshClosedStatuses || []).map(Number))].sort((a, b) => a - b),
        remoteDeleteClose: this.wizardForm.onRemoteDelete === 'CLOSE_COUNTERPART' ? remoteDeleteClosePayload(this.wizardForm) : undefined,
        ...(this.wizardForm.userSync ? { userSync: this.userSyncPayload() } : {}),
        ...(this.wizardForm.titleTemplates ? { titleTemplates: titleTemplatesPayload(this.wizardForm.titleTemplates) } : {}),
        ...(this.wizardForm.commentHeaderTemplates ? { commentHeaderTemplates: commentHeadersPayload(this.wizardForm.commentHeaderTemplates) } : {}),
        ...(this.wizardForm.labelTagFilter ? { labelTagFilter: labelTagFilterPayload(this.wizardForm.labelTagFilter) } : {}),
        ...schedulePayload(this.wizardForm)
      };
    },

    /**
     * Why a field mapping condition stops the save, naming its row; null when none does. A condition on the title or the
     * description is not dropped without a word: the field would then sync for every record.
     */
    validateFieldConditions(): string | null {
      for (const [index, row] of (this.wizardForm.fieldMappings || []).entries()) {
        for (const { direction, side } of CONDITION_SIDES) {
          const nodes = row.condition?.[side];
          const refusal = conditionRefusal(row as unknown as FieldMapping, direction);
          if (!nodes?.length || refusal === 'DIRECTION') continue;
          const way = this.conditionDirectionLabel(direction);
          if (refusal) return `Field mapping row ${index + 1}: it writes the title or description ${way}, which takes no condition. Open its settings to remove the condition, or map another field.`;
          const problem = filterNodesProblem(nodes);
          if (problem) return `Field mapping row ${index + 1}: the condition for ${way} ${problem}. Open its settings to fill it in or remove it.`;
        }
      }
      return null;
    },

    /** Why the typed config slug would be refused; '' when it is blank (no slug) or valid. Shown under the input only. */
    get wizardSlugError(): string {
      const slug = String(this.wizardForm.slug ?? '').trim();
      return !slug || SLUG_PATTERN.test(slug) ? '' : 'Not a valid slug: use 1 to 64 lower-case letters, digits and hyphens, starting and ending with a letter or digit';
    },

    /**
     * The form as the unsaved-changes guard compares it: the save payload and the rule's folder and tags, normalised for
     * comparison only. A tag still being typed counts as a tag, as Save would add it; typing one the rule has is no change.
     */
    wizardSnapshot(): string {
      const organization = this.wizardOrganization();
      const tags = normalizeRuleTags([...organization.tags, ...this.ruleTagEditors.wizard.input.split(',')]).filter(tag => tag !== '');
      return canonical({ ...comparable(this.wizardPayload()), organization: { ...organization, tags } });
    },

    /** True when the form differs from what it was when the editor opened (`wizardBaseline`); a method, so it runs only on close. */
    isWizardDirty(): boolean {
      return !!this.wizardBaseline && this.wizardSnapshot() !== this.wizardBaseline;
    },

    /**
     * The one way the editor closes (backdrop, Esc, X, Cancel, "Open connections"); only a successful save closes it
     * directly. Unsaved changes are discarded only after a yes, which names the changed stages; `after` runs only once
     * the editor is closed. While a save runs nothing is asked or closed: the request cannot be taken back.
     */
    async requestCloseWizard(after?: () => void): Promise<void> {
      if (this.isSavingWizard) return;
      if (this.isWizardDirty()) {
        const before: Record<string, unknown> = JSON.parse(this.wizardBaseline);
        const now: Record<string, unknown> = JSON.parse(this.wizardSnapshot());
        const changed = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => canonical(before[key]) !== canonical(now[key]));
        const sections = WIZARD_SECTIONS.filter(([, keys]) => keys.some(key => changed.includes(key))).map(([label]) => label);
        if (changed.some(key => !WIZARD_SECTIONS.some(([, keys]) => keys.includes(key)))) sections.push('Other settings');
        if (!await this.askConfirm({
          title: 'Discard unsaved changes?',
          message: 'Your changes to this rule are not saved. Closing the editor discards them.',
          details: sections.map(label => 'Changed: ' + label),
          confirmLabel: 'Discard changes',
          cancelLabel: 'Keep editing',
          tone: 'danger'
        })) return;
      }
      this.wizardOpen = false;
      after?.();
    },

    /** "Open connections" of the General stage: closes the editor like Cancel, then shows the Connections tab. */
    closeWizardToConnections(): Promise<void> {
      return this.requestCloseWizard(() => { this.tab = 'connections'; });
    },

    /**
     * `@close` of the wizard dialog. Each close of ours sets `wizardOpen` false first, so this acts only when the
     * browser closed the dialog itself (Chrome does not let a repeated Esc without user activation be cancelled): a form
     * with unsaved changes is shown again and the question asked; otherwise the state follows the dialog.
     */
    onWizardDialogClosed(): void {
      if (!this.wizardOpen) return;
      const dialog = this.$refs?.wizardDialog;
      if (dialog && this.isWizardDirty()) {
        if (!dialog.open) dialog.showModal();
        void this.requestCloseWizard();
        return;
      }
      this.wizardOpen = false;
    },

    /**
     * The message of a rejected save or draft preview: the server's error plus the details of a 400 by field (a draft
     * preview names them under `rule.`, which is left out). Opens the stage the message names, as its table: the message
     * names a row of it.
     */
    wizardRequestError(err: WizardRequestError, fallback: string): string {
      const details: string[] = [];
      if (err.details?.fields) {
        for (const [path, messages] of Object.entries(err.details.fields)) {
          const name = path.replace(/^rule\./, '');
          const text = ([] as string[]).concat(messages as string | string[]).filter(Boolean).join(' ');
          if (text) details.push((name === '_form' ? '' : name + ': ') + text);
        }
      } else if (err.details?.fieldErrors) {
        for (const [key, messages] of Object.entries(err.details.fieldErrors)) {
          const text = ([] as string[]).concat(messages as string | string[]).filter(Boolean).join(', ');
          if (text) details.push(key + ': ' + text);
        }
      }
      for (const msg of ([] as string[]).concat(err.details?.formErrors || [])) {
        if (msg && !details.includes(msg)) details.push(msg);
      }
      const baseMessage = err.error || fallback;
      const fullMessage = details.length ? `${baseMessage} (${details.join('; ')})` : baseMessage;
      if (/(status|priority|field)Mappings|freshResolveFields|jiraTransitionFields|jiraTransitionPaths|freshClosedStatuses/.test(fullMessage)) this.wizardMappingView = 'table';
      if (/connection|slug|jiraProjectKey|jiraIssueType|freshDepartmentId|freshGroupId|freshCompanyId|freshProductId|freshWorkspaceId|tickets have no company or product|scheduleTimezone|workingDays|holidayDates|workingHours|organization|folder/i.test(fullMessage)) this.wizardTab = 'general';
      else if (/statusMappings|freshResolveFields|jiraTransitionFields|jiraTransitionPaths|freshClosedStatuses/.test(fullMessage)) this.wizardTab = 'statuses';
      else if (/priorityMappings/.test(fullMessage)) this.wizardTab = 'priorities';
      else if (/fieldMappings/.test(fullMessage)) this.wizardTab = 'fields';
      else if (/userSync|issueLinking|subtaskSync|jiraCustomFieldForTicketId|freshCustomFieldForIssueKey|titleTemplates|commentHeaderTemplates|labelTagFilter|onRemoteDelete|remoteDeleteClose|onCommentDelete|Closing the other record needs/.test(fullMessage)) this.wizardTab = 'features';
      return fullMessage;
    },

    async saveWizardIntegration(): Promise<void> {
      if (!this.wizardForm.jiraProjectKey?.trim()) {
        this.notify('Please specify Jira Project Key', 'error');
        this.wizardTab = 'general';
        return;
      }
      if (!this.wizardForm.jiraIssueType?.trim()) {
        this.notify('Please specify Jira Issue Type', 'error');
        this.wizardTab = 'general';
        return;
      }
      if (this.wizardForm.enabled !== false && (!this.wizardForm.jiraConnectionId || !this.wizardForm.freshConnectionId)) {
        this.notify('Select a Jira connection and a Freshworks connection before saving an enabled integration rule.', 'error');
        this.wizardTab = 'general';
        return;
      }

      if (this.scheduleTimeZoneError) {
        this.notify(this.scheduleTimeZoneError, 'error');
        this.wizardTab = 'general';
        return;
      }

      const filterProblem = this.validateTriggerFilters();
      if (filterProblem) {
        this.notify(filterProblem, 'error');
        this.wizardTab = 'filters';
        return;
      }

      const conditionProblem = this.validateFieldConditions();
      if (conditionProblem) {
        this.notify(conditionProblem, 'error');
        this.wizardTab = 'fields';
        this.wizardMappingView = 'table';
        return;
      }

      if (this.wizardForm.onRemoteDelete === 'CLOSE_COUNTERPART') {
        const { direction, remoteDeleteClose: close } = this.wizardForm;
        const problem = direction !== 'FRESH_TO_JIRA' && !close?.freshStatus ? 'Choose the Freshworks status for the ticket of a deleted Jira issue'
          : direction !== 'JIRA_TO_FRESH' && !close?.jiraStatus?.trim() ? 'Choose the Jira status for the issue of a deleted ticket' : '';
        if (problem) {
          this.notify(problem, 'error');
          this.wizardTab = 'features';
          return;
        }
      }

      // The editor is closed below only if it still shows this form when the answer arrives.
      const form = this.wizardForm;
      // The change note goes beside the rule, never into it: the server stores it on the revision only. The folder and
      // tags go beside it as `organization`; a tag still being typed is added first.
      const changeNote = this.wizardChangeNote.trim();
      if (!this.commitRuleTagInput('wizard')) {
        this.notify(this.ruleTagEditors.wizard.error, 'error');
        this.wizardTab = 'general';
        return;
      }
      const body = { ...this.wizardPayload(), organization: this.wizardOrganization(), ...(changeNote ? { changeNote } : {}) };
      this.isSavingWizard = true;
      try {
        const res = await api.request('/api/integrations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!res.ok) throw new Error(this.wizardRequestError(await res.json().catch(() => ({})), 'Failed to save integration rule'));
        // Saved: close directly, without the unsaved-changes question.
        if (this.wizardForm === form) {
          this.wizardBaseline = '';
          this.wizardChangeNote = '';
          this.wizardOpen = false;
        }
        this.notify('Integration rule saved successfully!');
        await this.fetchIntegrations();
        await this.fetchConnections();
        await this.fetchStats();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.isSavingWizard = false;
      }
    },
  } satisfies ThisType<App>;
}
