import type { App } from '../app.js';
import type { Toast } from '../dto.js';

/** Toast notifications and copying to the clipboard. */
export function toastsPart() {
  return {
    notifications: [] as Toast[],

    notify(text: string, type = 'success', timeoutMs = 5000): void {
      const id = Date.now() + Math.random().toString(36).substring(2, 6);
      this.notifications.push({ id, text, type });
      setTimeout(() => this.removeNotification(id), timeoutMs);
    },

    removeNotification(id: string): void {
      this.notifications = this.notifications.filter(n => n.id !== id);
    },

    copy(text: string): void {
      void navigator.clipboard.writeText(text).then(
        () => this.notify('Copied to clipboard: ' + text),
        () => this.notify('Copy failed. Select the text and copy it manually.', 'error')
      );
    },

    copyToClipboard(text: unknown, message = 'Copied to clipboard!'): void {
      if (!text) return;
      navigator.clipboard.writeText(String(text)).then(() => {
        this.notify(message);
      }).catch(() => {
        this.notify('Failed to copy to clipboard', 'error');
      });
    },
  } satisfies ThisType<App>;
}
