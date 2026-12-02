import type { App } from '../app.js';

/** A question for the confirmation dialog: `message` is plain text (blank lines are kept), `details` lists what it changes. */
export interface ConfirmRequest {
  title: string;
  message: string;
  details?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
}

/** What the confirmation dialog shows; always set, so its bindings never read undefined. */
export interface ConfirmDialogState {
  title: string;
  message: string;
  details: string[];
  confirmLabel: string;
  cancelLabel: string;
  tone: 'danger' | 'default';
}

/** `count noun` with the plural noun unless the count is 1, for impact lines such as "3 failed jobs". */
export function plural(count: number, noun: string, nouns = noun + 's'): string {
  return count + ' ' + (count === 1 ? noun : nouns);
}

/**
 * The one confirmation dialog of the dashboard (`<dialog x-ref="confirmDialog">` in public/index.html), used instead
 * of the browser's own prompt. Every question goes through `askConfirm`; tests replace that method.
 */
export function confirmPart() {
  // The answer of the open question; per dashboard object, never a state member.
  let pending: ((answer: boolean) => void) | null = null;
  const settle = (answer: boolean): void => {
    const resolve = pending;
    pending = null;
    resolve?.(answer);
  };

  return {
    confirmDialog: { title: '', message: '', details: [], confirmLabel: 'Confirm', cancelLabel: 'Cancel', tone: 'default' } as ConfirmDialogState,

    /**
     * Shows the dialog and resolves true only when the user confirms. A question still open is answered no first.
     * Without the dialog element it resolves false, so nothing that needs a yes happens.
     */
    askConfirm(request: ConfirmRequest): Promise<boolean> {
      settle(false);
      const dialog = this.$refs?.confirmDialog;
      if (!dialog) return Promise.resolve(false);
      this.confirmDialog = {
        title: request.title,
        message: request.message,
        details: request.details || [],
        confirmLabel: request.confirmLabel || 'Confirm',
        cancelLabel: request.cancelLabel || 'Cancel',
        tone: request.tone || 'default'
      };
      return new Promise<boolean>(resolve => {
        pending = resolve;
        if (!dialog.open) dialog.showModal();
      });
    },

    /** Answers the open question once (later calls do nothing) and closes the dialog. */
    answerConfirm(answer: boolean): void {
      settle(answer);
      const dialog = this.$refs?.confirmDialog;
      if (dialog?.open) dialog.close();
    },
  } satisfies ThisType<App>;
}
