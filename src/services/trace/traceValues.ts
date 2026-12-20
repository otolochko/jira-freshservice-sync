import crypto from 'node:crypto';
import { adfToText } from '../jira/adfHelper.js';
import { isSecretKey, sanitizeTraceText } from './traceSanitize.js';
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

/**
 * A text cut to {@link TRACE_VALUE_TEXT_MAX} characters, sanitized BEFORE the cut: a cut can separate a credential from
 * the name or scheme that lets the sanitizer recognise it (`X-Amz-Signature=`, `Basic `), and the stored line is only
 * sanitized after it.
 */
function text(value: string): string {
  const clean = sanitizeTraceText(value);
  return clean.length > TRACE_VALUE_TEXT_MAX ? `${clean.slice(0, TRACE_VALUE_TEXT_MAX)}… (${clean.length} chars)` : clean;
}

/** A text as a trace message quotes it: sanitized first, then cut at `max` characters. Never throws. */
export function traceText(value: string, max: number): string {
  try {
    const clean = sanitizeTraceText(String(value));
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  } catch {
    return '[unreadable]';
  }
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
 * key-based redaction decides it (`isSecretKey`), by the whole name or any of its dotted segments. For decision lines that
 * show a field's value under a neutral key or in their text. Never throws.
 */
export function isSecretFieldName(field: string | undefined): boolean {
  try {
    if (!field) return false;
    // Any segment of a path: `custom_fields.cf_temporary_password.value` names the secret field in its middle.
    return isSecretKey(field) || field.split('.').some(segment => segment !== '' && isSecretKey(segment));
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

/** Names of one text field in either product and in a mapping: the Jira summary, its `title` alias, the Freshworks subject. */
const TITLE_ALIASES = new Set(['summary', 'title', 'subject']);

/**
 * The field a name refers to, as {@link traceFieldName} compares names: without the `customFields.`, `fields.` or
 * `custom_fields.` prefix, without a property path (`fields.customfield_200.value`, `status.name`), in lower case
 * (filters and the case-insensitive field lookup accept `CUSTOMFIELD_200`), and `summary` for `title` and `subject`.
 */
function canonicalFieldName(name: string): string {
  const root = String(name ?? '').trim().replace(/^(?:customFields|fields|custom_fields)\./i, '').split('.')[0].toLowerCase();
  return TITLE_ALIASES.has(root) ? 'summary' : root;
}

/**
 * The name that decides whether a decision line redacts a field's value: `field` itself when it is a credential name,
 * else the credential name of a field mapping either side of which names the same field ({@link canonicalFieldName}:
 * prefixes, property paths, case and the `title`/`summary`/`subject` aliases do not matter), so a Jira field id such
 * as `customfield_10050`, or the summary, mapped from `cf_temporary_password` is redacted too; else `field`. `side`
 * names the product the field belongs to when the caller knows it (a record or snapshot of one product): then only
 * that end of each mapping is compared. Without it either end counts, which may redact more than needed, never less.
 * Never throws.
 */
export function traceFieldName(field: string, mappings: readonly FieldMapping[] | undefined = [], side?: 'jira' | 'fresh'): string {
  try {
    if (isSecretFieldName(field)) return field;
    const key = canonicalFieldName(field);
    for (const mapping of mappings ?? []) {
      // With a side, only that product's end of a mapping names the field: the Freshworks subject is not the Jira summary
      // a mapping fills from `cf_temporary_password`, although the aliases make both `summary`.
      const jiraMatches = side !== 'fresh' && canonicalFieldName(mapping.jiraField) === key;
      const freshMatches = side !== 'jira' && canonicalFieldName(mapping.freshField) === key;
      if (!jiraMatches && !freshMatches) continue;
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
  /** The first offset at which the sanitized texts differ (the windows are cut there). */
  offset?: number;
  /** Set when the texts differ only inside values the sanitizer redacts: no window is shown. */
  note?: string;
}

/**
 * Two texts (descriptions, already normalized by the caller as the decision compares them) by their hashes and, when
 * they differ, the first differing offset with up to `radius` characters on each side, instead of both bodies. The
 * hashes and lengths are those of the texts as compared; the offset and the windows come from the texts sanitized in
 * full first, because a window cut out of a long credential (a signed URL's `X-Amz-Signature`) would leave its name
 * outside the window and the sanitizer would keep the rest. Never throws.
 */
export function describeTextDifference(previous: string, current: string, radius = 200): TextDifference {
  const a = String(previous ?? '');
  const b = String(current ?? '');
  const hashes = { previous: { hash: traceHash(a), length: a.length }, current: { hash: traceHash(b), length: b.length } };
  if (a === b) return { equal: true, ...hashes };
  try {
    const cleanA = sanitizeTraceText(a);
    const cleanB = sanitizeTraceText(b);
    if (cleanA === cleanB) return { equal: false, ...hashes, note: 'the texts differ only inside redacted values' };
    let offset = 0;
    const shorter = Math.min(cleanA.length, cleanB.length);
    while (offset < shorter && cleanA.charCodeAt(offset) === cleanB.charCodeAt(offset)) offset++;
    const start = Math.max(0, offset - radius);
    return {
      equal: false,
      offset,
      previous: { ...hashes.previous, window: cleanA.slice(start, offset + radius) },
      current: { ...hashes.current, window: cleanB.slice(start, offset + radius) }
    };
  } catch {
    return { equal: false, ...hashes };
  }
}

/**
 * {@link describeTextDifference} for a text field (`summary`, `description`, `subject`) that a field mapping may fill
 * from a field with a credential name (`cf_temporary_password → description`): then `[redacted]` for both sides
 * instead of hashes and windows ({@link traceFieldName}). Never throws.
 */
export function describeFieldTextDifference(field: string, previous: string, current: string, mappings: readonly FieldMapping[] = []): TextDifference | { redacted: true } {
  if (isSecretFieldName(traceFieldName(field, mappings))) return { redacted: true };
  return describeTextDifference(previous, current);
}
