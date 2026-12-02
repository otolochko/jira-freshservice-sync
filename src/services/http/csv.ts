/**
 * One CSV cell (RFC 4180 quoting). null/undefined is empty. A value a spreadsheet would read as a formula
 * (starting with `=`, `+`, `-`, `@`, tab or CR) is prefixed with `'` so it is shown as text.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
