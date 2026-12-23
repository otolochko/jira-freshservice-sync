import type { App } from '../../app.js';
import { buildDataVisibility, VISIBILITY_LIMITS, VISIBILITY_SETTINGS, type VisibilityRow, type VisibilityRule, type VisibilitySetting, type VisibilityState } from '../../dataVisibility.js';
import type { IntegrationRule } from '../../dto.js';

/** The state of a cell in words: the dot's colour is never the only sign. */
const STATE_LABELS: Record<VisibilityState, string> = {
  ALLOWED: 'Copied', DEPENDS: 'Depends on the item', OFF: 'Not copied', SERVICE: 'Sync Hub message', NONE: 'Does not exist there'
};

/** The data visibility report of the Features stage (JFSHD-184): a view of `buildDataVisibility` for the edited form. */
export function wizardVisibilityPart() {
  return {
    // The report's <details>: the matrix is computed only while it is open and the editor is open.
    wizardVisibilityOpen: false,
    wizardVisibilityLimits: [...VISIBILITY_LIMITS],

    /** The rows of the report for the unsaved draft, by group and with both directions as cells; [] while it is not shown. */
    get wizardVisibilityGroups() {
      if (!this.wizardOpen || !this.wizardVisibilityOpen) return [];
      const key = String(this.wizardForm.jiraProjectKey ?? '').trim().toUpperCase();
      const fresh = this.wizardFreshName;
      // The form holds the rule's options as its inputs do, with the same names and values.
      const rows = buildDataVisibility(this.wizardForm as unknown as VisibilityRule, {
        projectType: this.jiraProjects.find(p => p.key.toUpperCase() === key)?.projectTypeKey,
        platform: this.wizardFreshPlatform
      });
      const cellsOf = (row: VisibilityRow) => ([['jiraToFresh', `Jira → ${fresh}`], ['freshToJira', `${fresh} → Jira`]] as const).map(([side, direction]) => {
        const cell = row[side];
        return {
          key: side, direction, detail: cell.detail, audience: cell.audience, stateLabel: STATE_LABELS[cell.state],
          stateClass: cell.state === 'ALLOWED' ? 'status-success' : 'status-skipped',
          settings: cell.settings.map(id => ({ id, label: VISIBILITY_SETTINGS[id].label }))
        };
      });
      return [...new Set(rows.map(row => row.group))].map(group => ({
        group, rows: rows.filter(row => row.group === group).map(row => ({ id: row.id, label: row.label, cells: cellsOf(row) }))
      }));
    },

    /** Which rule the shown report describes; '' while it is not shown. */
    get wizardVisibilitySource(): string {
      if (!this.wizardOpen || !this.wizardVisibilityOpen) return '';
      if (this.isWizardDirty()) return 'Shows the unsaved draft.';
      return this.wizardForm.id ? 'Shows the rule as saved.' : 'Shows the new rule.';
    },

    /** A setting button of the report: shows the stage of the control that decides the cell and focuses it. */
    goToVisibilitySetting(id: VisibilitySetting): void {
      const { stage, focusId } = VISIBILITY_SETTINGS[id];
      this.focusWizardControl(stage, focusId);
    },

    /** "Data visibility" of a rule row: the rule in the editor, on the open report. Nothing is changed or saved. */
    openRuleVisibility(item: IntegrationRule): void {
      this.openWizardEdit(item);
      this.wizardVisibilityOpen = true;
      this.focusWizardControl('features', 'wizard-data-visibility-summary');
    },
  } satisfies ThisType<App>;
}
