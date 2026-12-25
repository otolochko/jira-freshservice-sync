import type { App } from '../app.js';
import { createAliases, diagnosticSummary, type DiagnosticItems } from '../diagnosticSummary.js';
import { connectionSite } from '../topology.js';

/**
 * "Copy diagnostic summary" on a failed run, a queue job and an Inbox item: one dialog (`<dialog x-ref="diagnosticDialog">`)
 * shows the text of src/web/diagnosticSummary.ts, and Copy puts exactly that text on the clipboard. It is built from the
 * loaded data; nothing is requested or sent.
 */
export function diagnosticSummaryPart() {
  // Per dashboard object, never stored: a reload starts new names.
  const alias = createAliases();

  return {
    /** The text shown and copied; '' while the dialog is closed. */
    diagnosticText: '',
    /** How the last Copy ended; '' before one. */
    diagnosticCopy: '' as '' | 'copied' | 'blocked',
    /** The last press began on the backdrop. One that began in the text selects it, also when it ends outside. */
    diagnosticBackdropPress: false,

    openDiagnostic<K extends keyof DiagnosticItems>(kind: K, item: DiagnosticItems[K]): void {
      this.diagnosticCopy = '';
      this.diagnosticText = diagnosticSummary(kind, item, {
        version: this.health?.version,
        build: this.health?.build,
        now: new Date(),
        inboxCheckedAt: this.inbox?.checkedAt,
        alias,
        recordScope: (integrationId, side) => {
          const rule = this.integrations.find(r => r.id === integrationId);
          const connectionId = side === 'jira' ? rule?.jiraConnectionId : rule?.freshConnectionId;
          const connection = this.connectionById(connectionId);
          return (connection && connectionSite(connection).key) || connectionId || integrationId || '';
        }
      });
      const dialog = this.$refs?.diagnosticDialog;
      if (dialog && !dialog.open) dialog.showModal();
    },

    /** Copies the shown text. When the browser refuses, or has no clipboard (plain HTTP), selects it for a manual copy. */
    async copyDiagnostic(): Promise<void> {
      const text = this.diagnosticText;
      let copied = false;
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (_e) { /* the dialog says so */ }
      // Closed, or opened for another item meanwhile.
      if (this.diagnosticText !== text) return;
      this.diagnosticCopy = copied ? 'copied' : 'blocked';
      if (copied) return;
      const preview = this.$refs?.diagnosticPreview;
      preview?.focus();
      preview?.select();
    },

    closeDiagnostic(): void {
      const dialog = this.$refs?.diagnosticDialog;
      if (dialog?.open) dialog.close();
    },

    /** The dialog's close event (Esc, backdrop, Close). */
    onDiagnosticClosed(): void {
      if (this.$refs?.diagnosticDialog?.open) return;
      this.diagnosticText = '';
      this.diagnosticCopy = '';
    },
  } satisfies ThisType<App>;
}
