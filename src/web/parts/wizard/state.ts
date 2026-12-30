import type { App } from '../../app.js';
import type { WizardForm } from './types.js';

/** The rule editor (wizard) dialog: its open state, current stage and the rule form being edited. */
export function wizardStatePart() {
  return {
    isSavingWizard: false,

    wizardOpen: false,
    wizardTab: 'general',
    // The rule being edited is a copy of another rule (no id yet): the title says so and the template picker is hidden.
    wizardDuplicate: false,
    // wizardSnapshot() of the form when the editor opened ('' before the first open and after a save); the unsaved-changes guard compares it.
    wizardBaseline: '',
    wizardLoadedJiraConnectionId: '' as string | null | undefined,
    wizardLoadedFreshConnectionId: '' as string | null | undefined,
    // Nested groups and the lists bound outside row templates exist before a rule is opened so wizard bindings never read undefined.
    wizardForm: { userSync: {}, issueLinking: {}, subtaskSync: {}, linkedSweep: {}, titleTemplates: {}, commentHeaderTemplates: {}, labelTagFilter: { mode: '', patterns: [] },
      jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [], remoteDeleteClose: {}, workingDays: [], holidayDates: [] } as unknown as WizardForm,
    // The code typed in the "add a closed status" input of the Status matrix; not part of the rule.
    freshClosedStatusInput: '' as number | string,
    // The optional change note of the next save, stored on the rule's revision only: never part of wizardForm, the
    // unsaved-changes comparison or a draft preview. Cleared when the editor opens and after a save.
    wizardChangeNote: '',
    // The folder id ('' is No folder) the editor saves the rule into; with the editor's tags (`ruleTagEditors.wizard`) it is
    // sent beside the rule as `organization`, never part of wizardForm (a toggle or a copy of the form must not carry it).
    wizardFolderId: '',
  } satisfies ThisType<App>;
}
