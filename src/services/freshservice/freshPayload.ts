import { currentTrace } from '../trace/traceContext.js';

const numericFields = new Set([
  'group_id', 'department_id', 'responder_id', 'requester_id', 'status', 'priority',
  'source', 'urgency', 'impact', 'workspace_id', 'company_id', 'product_id'
]);

/** The number an option ID or code stands for: `3`, `"3"` or `High (ID: 3)`; NaN for anything else. */
export function freshCode(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const labelledId = value.match(/\(ID:\s*(\d+)\)\s*$/i)?.[1];
  return /^\d+$/.test(value.trim()) ? Number(value.trim()) : labelledId ? Number(labelledId) : NaN;
}

/** Convert configured option IDs to the JSON numbers required by Freshworks APIs. */
export function normalizeFreshPayload(payload: Record<string, any>): Record<string, any> {
  const normalized = { ...payload };
  const trace = currentTrace();
  // Keys whose value or type the normalization changed, for the debug trace only.
  let changed: Record<string, { from: unknown; to: number | null }> | undefined;
  for (const key of numericFields) {
    if (!(key in normalized)) continue;
    const value = normalized[key];
    if (value === undefined || value === null) continue;
    if (value === '' && key.endsWith('_id')) {
      normalized[key] = null;
      if (trace) (changed ??= {})[key] = { from: value, to: null };
      continue;
    }
    const number = freshCode(value);
    if (!Number.isSafeInteger(number) || number <= 0) {
      currentTrace()?.error(`Freshworks payload rejected locally: field '${key}' requires a positive integer ID or code`, { key, value });
      throw Object.assign(new Error(`Freshworks field '${key}' requires a positive integer ID or code`), { status: 400 });
    }
    if (trace && value !== number) (changed ??= {})[key] = { from: value, to: number };
    normalized[key] = number;
  }
  if (trace && changed) trace.debug('Freshworks payload normalized', { changed });
  return normalized;
}
