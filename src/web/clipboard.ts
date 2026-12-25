/**
 * Puts a text on the clipboard; false when the browser does not allow it. Browsers give a page on plain HTTP no
 * `navigator.clipboard`; there the text is copied from a selected field. The field goes into `host`, the topmost open
 * modal dialog if there is one, because everything outside it is inert and cannot be selected.
 */
export async function writeClipboard(text: string, host: Node | null | undefined): Promise<boolean> {
  try {
    if (!navigator.clipboard) return copyFromField(text, host ?? document.body);
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_e) {
    return false;
  }
}

/** Runs within the click that asked for the copy, and is removed before the browser paints it. */
function copyFromField(text: string, host: Node): boolean {
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.position = 'fixed';
  field.style.top = '0';
  host.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    // Deprecated, but the only way without a secure context.
    return document.execCommand('copy');
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}
