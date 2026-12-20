/**
 * Freshworks -> Jira field values shaped by the target field's Jira schema (JFSHD-106, Project Pitfalls §9).
 * Jira Cloud REST v3 rejects raw strings for selects, user pickers, paragraph fields (ADF), labels with spaces,
 * numbers sent as text and dates in other formats; this module turns one Freshworks value into the exact shape
 * of the field's `schema` from editmeta or createmeta, or names why the field cannot be written.
 */
import { descriptionToAdf } from '../jira/adfHelper.js';
import type { IntegrationRule } from '../../types/index.js';
import { extractIdAndLabel } from './fieldMappers.js';
import { localTime, startOfLocalDay } from './scheduleHelper.js';
import { resolveFreshValueToJiraAccount } from './userMapping.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';
import { isSecretFieldName, traceFieldName, traceFieldValue, traceValue } from '../trace/traceValues.js';

/** Schema and allowed values of one Jira field, as editmeta and createmeta return them. */
export interface JiraFieldMeta {
  name?: string;
  schema?: { type?: string; items?: string; custom?: string; system?: string };
  allowedValues?: any[];
}

/** Field id -> metadata of the issue's edit screen or the create screen; undefined when it could not be read. */
export type JiraFieldMetaMap = Record<string, JiraFieldMeta>;

export type ShapedJiraValue = { value: unknown } | { skip: string };

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]).filter(item => !isEmpty(item));

const quoted = (value: unknown): string => JSON.stringify(typeof value === 'string' ? value : String(value));

/** How {@link findAllowedMatch} found an allowed value, in its search order. */
type AllowedMatchBy = 'labelled id' | 'id' | 'value' | 'name';

/**
 * Allowed value matching `value` by id (also `Label (ID: x)` from a value mapping), value or name; case-insensitive.
 * Returns the option with the comparison that found it.
 */
function findAllowedMatch(allowed: any[], value: unknown): { option: any; by: AllowedMatchBy } | undefined {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    value = record.id ?? record.value ?? record.name;
  }
  const text = String(value ?? '').trim();
  const parsed = extractIdAndLabel(text);
  const same = (candidate: unknown, wanted: string | undefined) =>
    wanted !== undefined && candidate != null && String(candidate).trim().toLowerCase() === wanted.toLowerCase();
  const byLabelledId = parsed.id ? allowed.find(option => same(option?.id, parsed.id)) : undefined;
  if (byLabelledId) return { option: byLabelledId, by: 'labelled id' };
  const byId = allowed.find(option => same(option?.id, text));
  if (byId) return { option: byId, by: 'id' };
  const byValueOrName = allowed.find(option => same(option?.value, parsed.label ?? text) || same(option?.name, parsed.label ?? text));
  if (byValueOrName) return { option: byValueOrName, by: same(byValueOrName?.value, parsed.label ?? text) ? 'value' : 'name' };
  return undefined;
}

/** Allowed value matching `value` by id (also `Label (ID: x)` from a value mapping), value or name; case-insensitive. */
function findAllowed(allowed: any[], value: unknown): any | undefined {
  return findAllowedMatch(allowed, value)?.option;
}

/** A value as a trace message names it: text quoted, anything else as compact JSON, at most 200 characters. */
function shown(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(traceValue(value)) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * The id of an allowed option, for a trace line; null when it has none. Its value and name are left out: the line does
 * not know its field (shapeJiraFieldValue, shared with rule preview, does not take it), so it cannot tell whether the
 * field's name is a credential name; the field's own line shows the value. Never throws.
 */
function allowedOptionId(option: unknown): unknown {
  if (option === null || typeof option !== 'object') return null;
  const id = (option as Record<string, unknown>).id;
  return id == null ? null : traceValue(id);
}

/**
 * `{ id }` of an allowed reference value, else `{ [key]: text }` when the screen lists none. A disabled option is
 * listed by editmeta and createmeta but rejected by Jira (HTTP 400): an enabled one is preferred, and a value that
 * matches only a disabled option skips the field.
 */
function reference(meta: JiraFieldMeta, value: unknown, key: 'value' | 'name'): ShapedJiraValue {
  const allowed = Array.isArray(meta.allowedValues) && meta.allowedValues.length ? meta.allowedValues : undefined;
  if (allowed) {
    const found = findAllowedMatch(allowed.filter(option => option?.disabled !== true), value);
    const match = found?.option;
    const trace = currentTrace();
    if (!match) {
      const disabled = findAllowed(allowed, value);
      if (trace && disabled) {
        trace.debug(`Allowed value matches only a disabled option (id ${JSON.stringify(allowedOptionId(disabled))})`, { optionId: allowedOptionId(disabled) });
      }
      return { skip: disabled ? `${quoted(value)} is a disabled option` : `${quoted(value)} is not an allowed value` };
    }
    if (trace && found) {
      const optionId = allowedOptionId(match);
      trace.debug(`Allowed value matched by ${found.by}: option id ${JSON.stringify(optionId)}`, { by: found.by, optionId });
    }
    return { value: match.id != null ? { id: String(match.id) } : match.value != null ? { value: match.value } : { name: match.name } };
  }
  if (value !== null && typeof value === 'object') return { value };
  const text = String(value).trim();
  const parsed = extractIdAndLabel(text);
  return { value: parsed.id ? { id: parsed.id } : { [key]: text } };
}

function shapeNumber(value: unknown): ShapedJiraValue {
  if (typeof value === 'number' && Number.isFinite(value)) return { value };
  const text = String(value).trim();
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? { value: number } : { skip: `${quoted(value)} is not a number` };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

/** The `YYYY-MM-DD` a value starts with, when that day exists in the calendar (no `2026-02-30`). */
function calendarDate(text: string): string | undefined {
  const match = DATE.exec(text);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? text.slice(0, 10) : undefined;
}

/**
 * The calendar day of a value. An instant (a time with `Z` or an offset) is the day it falls on in `dateTimezone`, the
 * time zone of the Freshworks connection: Freshservice stores a picked day as local midnight and returns it in UTC, which
 * is the day before east of UTC (JFSHD-206). Without a time zone, and for a date alone, the day is the one written.
 */
function shapeDate(value: unknown, dateTimezone: string | undefined): ShapedJiraValue {
  const text = String(value).trim();
  const date = calendarDate(text);
  if (!date) return { skip: `${quoted(value)} is not a date (YYYY-MM-DD)` };
  const instant = dateTimezone && /[T ].*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    ? Date.parse(text.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN;
  return { value: Number.isFinite(instant) ? localTime(new Date(instant), dateTimezone!).dateKey : date };
}

/**
 * Jira's datetime format, always UTC: `2026-12-04T10:00:00.000+0000`. A date alone is the start of that day in
 * `dateTimezone` (UTC without one), and a time without an offset is read as UTC, never in the server's time zone.
 */
function shapeDateTime(value: unknown, dateTimezone: string | undefined): ShapedJiraValue {
  const text = String(value).trim().replace(' ', 'T');
  const date = calendarDate(text);
  const rest = text.slice(10);
  if (date && rest === '' && dateTimezone) return { value: startOfLocalDay(date, dateTimezone).toISOString().replace('Z', '+0000') };
  const withOffset = rest === '' ? `${text}T00:00:00Z` : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(rest) ? text : `${text}Z`;
  const time = date && /^(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(rest)
    ? Date.parse(withOffset.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN;
  if (!Number.isFinite(time)) return { skip: `${quoted(value)} is not a date and time` };
  return { value: new Date(time).toISOString().replace('Z', '+0000') };
}

function shapeText(value: unknown): ShapedJiraValue {
  if (Array.isArray(value)) {
    return value.every(item => item === null || typeof item !== 'object')
      ? { value: value.filter(item => !isEmpty(item)).map(String).join(', ') }
      : { skip: 'a list of objects cannot be written as text' };
  }
  return typeof value === 'object' ? { skip: 'an object cannot be written as text' } : { value: String(value) };
}

function shapeUser(value: unknown, integration: IntegrationRule): ShapedJiraValue {
  const accountId = resolveFreshValueToJiraAccount(value, integration);
  if (accountId === undefined) return { skip: `no Jira user is mapped to ${quoted(value)}` };
  return { value: accountId === null ? null : { accountId } };
}

/** Each item shaped alone; the first one that cannot be written skips the whole field. Duplicates are dropped. */
function shapeList(value: unknown, item: (entry: unknown) => ShapedJiraValue): ShapedJiraValue {
  const shaped: unknown[] = [];
  const seen = new Set<string>();
  for (const entry of listOf(value)) {
    const result = item(entry);
    if ('skip' in result) return result;
    if (result.value === null) continue;
    const key = JSON.stringify(result.value);
    if (seen.has(key)) continue;
    seen.add(key);
    shaped.push(result.value);
  }
  return { value: shaped };
}

function shapeLabel(value: unknown): ShapedJiraValue {
  if (typeof value === 'object') return { skip: 'a label must be text' };
  const label = String(value).trim();
  return /\s/.test(label) ? { skip: `label ${quoted(label)} contains a space` } : { value: label };
}

/**
 * One Freshworks value shaped for a Jira field by its schema. An empty value clears the field (`[]` for a list,
 * `null` otherwise). A schema type the engine does not know keeps the value unchanged, as before JFSHD-106.
 * `dateTimezone` is the Freshworks connection's time zone of dates (JFSHD-206).
 */
export function shapeJiraFieldValue(meta: JiraFieldMeta, value: unknown, integration: IntegrationRule, dateTimezone?: string): ShapedJiraValue {
  const schema = meta.schema ?? {};
  const type = schema.type;
  const custom = String(schema.custom ?? '');
  if (isEmpty(value)) return { value: type === 'array' ? [] : null };
  switch (type) {
    case 'option':
    case 'option-with-child':
      // A cascading select gets its parent option; one Freshworks field holds no child (Project Pitfalls §9).
      return Array.isArray(value) ? { skip: 'a list cannot be written to a single select' } : reference(meta, value, 'value');
    case 'user':
      return Array.isArray(value) ? { skip: 'a list cannot be written to a single user field' } : shapeUser(value, integration);
    case 'version':
    case 'component':
      return Array.isArray(value) ? { skip: `a list cannot be written to a single ${type} field` } : reference(meta, value, 'name');
    case 'number':
      return Array.isArray(value) ? { skip: 'a list cannot be written to a number field' } : shapeNumber(value);
    case 'date':
      return shapeDate(value, dateTimezone);
    case 'datetime':
      return shapeDateTime(value, dateTimezone);
    case 'array':
      switch (schema.items) {
        case 'option': return shapeList(value, entry => reference(meta, entry, 'value'));
        case 'user': return shapeList(value, entry => shapeUser(entry, integration));
        case 'component':
        case 'version': return shapeList(value, entry => reference(meta, entry, 'name'));
        case 'string':
          // Only Jira labels forbid spaces; another list of text (an app field) keeps its items as text.
          return schema.system === 'labels' || custom.endsWith(':labels')
            ? shapeList(value, shapeLabel)
            : shapeList(value, entry => typeof entry === 'object' ? { skip: 'a list item must be text' } : { value: String(entry) });
        default: return { value };
      }
    case 'string':
      if (custom.endsWith(':textarea') || schema.system === 'environment') {
        const text = shapeText(value);
        return 'skip' in text ? text : { value: descriptionToAdf(String(text.value)) };
      }
      return shapeText(value);
    default:
      return { value };
  }
}

/**
 * Shapes the Freshworks -> Jira values of `fields` by the screen metadata `meta`. Fields without metadata (not on
 * the screen, or no metadata could be read) keep their value. `skipped` lists the fields that cannot be written,
 * each with its reason; they are left out of `fields`.
 */
export function shapeJiraFields(
  fields: Record<string, any>,
  meta: JiraFieldMetaMap | undefined,
  integration: IntegrationRule,
  dateTimezone?: string
): { fields: Record<string, any>; skipped: Array<{ field: string; reason: string }> } {
  const shaped: Record<string, any> = {};
  const skipped: Array<{ field: string; reason: string }> = [];
  const trace = currentTrace();
  if (trace && !meta) trace.debug(`No Jira screen metadata: ${Object.keys(fields).length} fields sent as mapped`, { fields: Object.keys(fields) });
  for (const [field, value] of Object.entries(fields)) {
    const fieldMeta = meta?.[field];
    if (!fieldMeta?.schema) {
      if (trace && meta) {
        try {
          trace.debug(`Jira field ${field}: ${fieldMeta ? 'no schema in the screen metadata' : 'not on the screen metadata'}, sent as mapped`,
            { field, value: traceFieldValue(traceFieldName(field, integration.fieldMappings), value) });
        } catch { /* never throw from tracing */ }
      }
      shaped[field] = value;
      continue;
    }
    const result = shapeJiraFieldValue(fieldMeta, value, integration, dateTimezone);
    if (trace) traceShapedField(trace, field, fieldMeta, value, result, integration);
    if ('skip' in result) skipped.push({ field, reason: result.skip });
    else shaped[field] = result.value;
  }
  return { fields: shaped, skipped };
}

/** One DEBUG line of a shaped field: its schema, the mapped value and what is sent, or why it is skipped. Never throws. */
function traceShapedField(trace: TraceSession, field: string, fieldMeta: JiraFieldMeta, value: unknown, result: ShapedJiraValue, integration: IntegrationRule): void {
  try {
    const schema = (fieldMeta.schema ?? {}) as NonNullable<JiraFieldMeta['schema']>;
    const type = schema.type === 'array' && schema.items ? `array of ${schema.items}` : String(schema.type ?? 'no type');
    // A field with a credential name, or mapped from one, shows its values as [redacted], also inside a skip reason.
    const name = traceFieldName(field, integration.fieldMappings);
    const secret = isSecretFieldName(name);
    const skip = 'skip' in result && secret && value != null && value !== '' ? result.skip.split(quoted(value)).join('"[redacted]"') : 'skip' in result ? result.skip : undefined;
    const data = {
      field,
      schema: { type: schema.type, items: schema.items, custom: schema.custom, system: schema.system },
      allowedValues: Array.isArray(fieldMeta.allowedValues) ? fieldMeta.allowedValues.length : 0,
      value: traceFieldValue(name, value),
      ...('skip' in result ? { skip } : { shaped: traceFieldValue(name, result.value) })
    };
    trace.debug('skip' in result
      ? `Jira field ${field} (${type}): skipped: ${skip}`
      : `Jira field ${field} (${type}): ${shown(secret ? data.value : value)} → ${shown(secret ? traceFieldValue(name, result.value) : result.value)}`, data);
  } catch { /* never throw from tracing */ }
}

/** The log text naming each skipped field and its reason. */
export function describeSkippedJiraFields(skipped: Array<{ field: string; reason: string }>): string {
  return `Jira field value not written: ${skipped.map(entry => `${entry.field} (${entry.reason})`).join('; ')}`;
}
