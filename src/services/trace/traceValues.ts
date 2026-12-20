import crypto from 'node:crypto';
import { adfToText } from '../jira/adfHelper.js';
import { isSecretKey } from './traceSanitize.js';
import type { FieldMapping } from '../../types/index.js';

/**
 * Compact forms of record values for decision lines of a debug trace (Project Pitfalls §48). The source dump of a run
 * already holds every value in full; a decision line names the value it decided on without repeating a whole document,
 * so a rule with a hundred field mappings stays within the trace's size budget. Call only inside `if (trace)`.
 * Node-only, like traceContext.ts: never import it from code the dashboard bundles.
 */

/** Longest text kept by {@link traceValue}; the length of a longer one is named. */
export const TRACE_VALUE_TEXT_MAX = 500;
const ITEMS_MAX = 20;
const KEYS_MAX = 20;
/** Provider links and pictures: not values (see `VOLATILE_KEYS` in linkSnapshots.ts). */
const VOLATILE_KEYS = new Set(['self', 'avatarUrls', 'iconUrl']);

const isAdfDoc = (value: unknown): value is { type: 'doc'; content: unknown[] } =>
  value !== null && typeof value === 'object' && (value as { type?: unknown }).type === 'doc' && Array.isArray((value as { content?: unknown }).content);

function text(value: string): string {
  return value.length > TRACE_VALUE_TEXT_MAX ? `${value.slice(0, TRACE_VALUE_TEXT_MAX)}… (${value.length} chars)` : value;
}

/**
 * A value as a decision line shows it: text up to {@link TRACE_VALUE_TEXT_MAX} characters, an ADF document as
 * `{ adf: <its text> }`, a Jira user as its account id and name, at most 20 list items and 20 keys, two levels deep.
 * Never throws.
 */
export function traceValue(value: unknown, depth = 0): unknown {
  try {
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') return text(value);
    if (typeof value !== 'object') return String(value);
    if (Array.isArray(value)) {
      const items = value.slice(0, ITEMS_MAX).map(item => traceValue(item, depth + 1));
      return value.length > ITEMS_MAX ? [...items, `… ${value.length - ITEMS_MAX} more`] : items;
    }
    if (isAdfDoc(value)) return { adf: text(adfToText(value).replace(/\n+$/, '')) };
    const record = value as Record<string, unknown>;
    if (typeof record.accountId === 'string') {
      return { accountId: record.accountId, ...(record.displayName !== undefined ? { displayName: record.displayName } : {}) };
    }
    if (depth >= 2) return '[object]';
    const entries = Object.entries(record).filter(([key]) => !VOLATILE_KEYS.has(key));
    const kept = Object.fromEntries(entries.slice(0, KEYS_MAX).map(([key, item]) => [key, traceValue(item, depth + 1)]));
    return entries.length > KEYS_MAX ? { ...kept, '…': `${entries.length - KEYS_MAX} more keys` } : kept;
  } catch {
    return '[unreadable]';
  }
}

/**
 * Whether a field name (`cf_temporary_password`, `customFields.cf_api_token`) is a credential name as the sanitizer's
 * key-based redaction decides it (`isSecretKey`), by the whole name or its last dotted segment. For decision lines that
 * show a field's value under a neutral key or in their text. Never throws.
 */
export function isSecretFieldName(field: string | undefined): boolean {
  try {
    if (!field) return false;
    return isSecretKey(field) || isSecretKey(field.slice(field.lastIndexOf('.') + 1));
  } catch {
    return false;
  }
}

/** undefined, null, '' or a list of only those: a value that shows nothing, so it stays visible under any name. */
const isEmptyValue = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.every(item => item === undefined || item === null || item === ''));

/**
 * The value of a named field as a decision line shows it: `[redacted]` when the field's name is a credential name
 * ({@link isSecretFieldName}) and the value is not empty (undefined, null, '' and a list of only those stay visible),
 * else {@link traceValue}. The key-based redaction of the sanitizer cannot see a value a decision line holds under a
 * neutral key (`raw`, `value`, `current`) or in its text. Never throws.
 */
export function traceFieldValue(field: string | undefined, value: unknown): unknown {
  if (isSecretFieldName(field) && !isEmptyValue(value)) return '[redacted]';
  return traceValue(value);
}

/**
 * The name that decides whether a decision line redacts a field's value: `field` itself when it is a credential name,
 * else the credential name of a field mapping either side of which names `field` (without `customFields.`, `fields.`
 * or `custom_fields.`), so a Jira field id such as `customfield_10050` mapped from `cf_temporary_password` is redacted
 * too; else `field`. Never throws.
 */
export function traceFieldName(field: string, mappings: readonly FieldMapping[] = []): string {
  try {
    if (isSecretFieldName(field)) return field;
    const bare = (name: string) => name.replace(/^(?:customFields|fields|custom_fields)\./, '');
    const key = bare(field);
    for (const mapping of mappings) {
      if (bare(mapping.jiraField) !== key && bare(mapping.freshField) !== key) continue;
      if (isSecretFieldName(mapping.freshField)) return mapping.freshField;
      if (isSecretFieldName(mapping.jiraField)) return mapping.jiraField;
    }
    return field;
  } catch {
    return field;
  }
}

/**
 * A copy of the fields of a write line (`Creating Jira issue`, `Updating Jira issue`) in which the value of each field
 * that {@link traceFieldName} gives a credential name (a Jira field id mapped from `cf_temporary_password`) is
 * `[redacted]`; the other values are kept as they are. The sanitizer redacts by key and cannot see that mapping.
 * Never throws: on an error it returns the fields as they are.
 */
export function redactMappedSecretFields<T>(fields: T, mappings: readonly FieldMapping[]): T {
  try {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return fields;
    const copy: Record<string, unknown> = { ...(fields as Record<string, unknown>) };
    for (const [key, value] of Object.entries(copy)) {
      if (isSecretFieldName(traceFieldName(key, mappings))) copy[key] = traceFieldValue(traceFieldName(key, mappings), value);
    }
    return copy as T;
  } catch {
    return fields;
  }
}

/** The first 16 hex characters of the SHA-256 of a text. */
export function traceHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export interface TextDifference {
  equal: boolean;
  previous: { hash: string; length: number; window?: string };
  current: { hash: string; length: number; window?: string };
  /** The first offset at which the texts differ. */
  offset?: number;
}

/**
 * Two texts (descriptions, already normalized by the caller as the decision compares them) by their hashes and, when
 * they differ, the first differing offset with up to `radius` characters on each side, instead of both bodies.
 */
export function describeTextDifference(previous: string, current: string, radius = 200): TextDifference {
  const a = String(previous ?? '');
  const b = String(current ?? '');
  if (a === b) return { equal: true, previous: { hash: traceHash(a), length: a.length }, current: { hash: traceHash(b), length: b.length } };
  let offset = 0;
  const shorter = Math.min(a.length, b.length);
  while (offset < shorter && a.charCodeAt(offset) === b.charCodeAt(offset)) offset++;
  const start = Math.max(0, offset - radius);
  return {
    equal: false,
    offset,
    previous: { hash: traceHash(a), length: a.length, window: a.slice(start, offset + radius) },
    current: { hash: traceHash(b), length: b.length, window: b.slice(start, offset + radius) }
  };
}
