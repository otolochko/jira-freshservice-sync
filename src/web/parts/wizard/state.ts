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
    // Nested groups exist before a rule is opened so wizard bindings never read undefined.
    wizardForm: { userSync: {}, issueLinking: {}, subtaskSync: {}, linkedSweep: {} } as unknown as WizardForm,
  } satisfies ThisType<App>;
}
