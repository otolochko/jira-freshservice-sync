import type { App } from '../app.js';
import { errorHint, type ErrorHint } from '../errorHints.js';

/**
 * Actionable hints under stored errors (Audit logs, Link Inspector, Inbox, Queue): the matcher of src/web/errorHints.ts
 * with the rule and connections already loaded, and its button, which opens the rule editor at a stage or the
 * connection dialog. Nothing is sent or saved here; the fix is a whole-rule or whole-connection save by the operator.
 */
export function errorHintsPart() {
  return {
    /** The hint for a stored error (or editmeta message) of a rule; `side` when the provider is known. */
    errorHintFor(text: string | null | undefined, integrationId?: string | null, side?: 'jira' | 'fresh'): ErrorHint | null {
      if (!text) return null;
      const rule = integrationId ? this.integrations.find(r => r.id === integrationId) ?? null : null;
      return errorHint(text, { rule, jira: this.connectionById(rule?.jiraConnectionId), fresh: this.connectionById(rule?.freshConnectionId), side });
    },

    /** `errorHintFor` as a list of none or one hint, for `<template x-for="hint in errorHintsFor(...)">`. */
    errorHintsFor(text: string | null | undefined, integrationId?: string | null, side?: 'jira' | 'fresh'): ErrorHint[] {
      const hint = this.errorHintFor(text, integrationId, side);
      return hint ? [hint] : [];
    },

    /**
     * Opens what the hint's action names: the rule editor at its stage (Integrations tab when the rule is not loaded,
     * for example one whose configuration cannot be read) or the rule's connection (Connections tab when it is not
     * loaded), then scrolls to and focuses the named element. Does nothing while a dialog is open.
     */
    openErrorHint(hint: ErrorHint | null | undefined, integrationId?: string | null): void {
      const action = hint?.action;
      if (!action) return;
      if (this.wizardOpen || this.connectionModalOpen || this.fieldSettingsModalOpen || this.importModalOpen || this.csvLinkOpen
        || this.previewModalOpen || this.routingModalOpen || this.migrationDetailsModalOpen || this.$refs?.ruleHistoryDialog?.open || this.$refs?.metadataCheckDialog?.open || this.$refs?.diagnosticDialog?.open || this.$refs?.confirmDialog?.open) return;
      const rule = integrationId ? this.integrations.find(r => r.id === integrationId) : undefined;
      if (action.kind === 'rule') {
        if (!rule) { this.tab = 'integrations'; return; }
        this.openWizardEdit(rule);
        // openWizardEdit starts at the first stage.
        this.wizardTab = action.stage;
      } else {
        const connection = this.connectionById(action.side === 'jira' ? rule?.jiraConnectionId : rule?.freshConnectionId);
        if (!connection) { this.tab = 'connections'; return; }
        this.openConnectionModal(connection.type, connection);
      }
      const focusId = action.focusId;
      if (focusId) {
        void this.$nextTick(() => {
          const element = document.getElementById(focusId);
          element?.scrollIntoView({ block: 'center' });
          element?.focus({ preventScroll: true });
        });
      }
    },
  } satisfies ThisType<App>;
}
