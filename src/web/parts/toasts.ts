import type { App } from '../app.js';
import { writeClipboard } from '../clipboard.js';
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

    /**
     * Keeps the toast region (`x-ref="toastRegion"`, a manual popover) inside the topmost modal dialog, or at its place
     * in `<body>` while none is open, and shows it again after every move so it is the last element of the top layer.
     * A dialog opened with showModal() is in the top layer and makes everything outside it inert: a toast left outside
     * sits under its blurred backdrop, cannot be dismissed and is hidden from screen readers. Called once by `init()`.
     */
    keepToastsAboveDialogs(): void {
      const region = this.$refs?.toastRegion;
      if (!region || typeof MutationObserver !== 'function') return;
      const home = region.parentNode!;
      const homeNext = region.nextSibling;
      // The open modal dialogs in the order they were opened; the last one is on top.
      const modals: HTMLDialogElement[] = [];
      const place = () => {
        const host = modals[modals.length - 1] ?? home;
        if (region.parentNode !== host) host.insertBefore(region, host === home ? homeNext : null);
        if (typeof region.showPopover !== 'function') return;
        if (region.matches(':popover-open')) region.hidePopover();
        region.showPopover();
      };
      new MutationObserver(records => {
        let changed = false;
        for (const { target } of records) {
          if (!(target instanceof HTMLDialogElement)) continue;
          changed = true;
          const at = modals.indexOf(target);
          if (at !== -1) modals.splice(at, 1);
          if (target.matches(':modal')) modals.push(target);
        }
        if (changed) place();
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
      place();
    },

    async copyToClipboard(text: unknown, message = 'Copied to clipboard!'): Promise<void> {
      if (!text) return;
      // The toast region is kept inside the topmost modal dialog.
      if (await writeClipboard(String(text), this.$refs?.toastRegion?.parentNode)) this.notify(message);
      else this.notify('Failed to copy to clipboard', 'error');
    },
  } satisfies ThisType<App>;
}
