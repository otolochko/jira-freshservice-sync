import { currentTrace } from '../trace/traceContext.js';

const numericFields = new Set([
  'group_id', 'department_id', 'responder_id', 'requester_id', 'status', 'priority',
  'source', 'urgency', 'impact', 'workspace_id', 'company_id', 'product_id'
]);

/** Convert configured option IDs to the JSON numbers required by Freshworks APIs. */
export function normalizeFreshPayload(payload: Record<string, any>): Record<string, any> {
  const normalized = { ...payload };
  for (const key of numericFields) {
    if (!(key in normalized)) continue;
    const value = normalized[key];
    if (value === undefined || value === null) continue;
    if (value === '' && key.endsWith('_id')) { normalized[key] = null; continue; }
    const labelledId = typeof value === 'string' ? value.match(/\(ID:\s*(\d+)\)\s*$/i)?.[1] : undefined;
    const number = typeof value === 'number' ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim())
      : labelledId ? Number(labelledId) : NaN;
    if (!Number.isSafeInteger(number) || number <= 0) {
      currentTrace()?.error(`Freshworks payload rejected locally: field '${key}' requires a positive integer ID or code`, { key, value });
      throw Object.assign(new Error(`Freshworks field '${key}' requires a positive integer ID or code`), { status: 400 });
    }
    normalized[key] = number;
  }
  return normalized;
}
