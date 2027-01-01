import { z } from 'zod';
import type { LogRunFilters } from '../../db/database.js';
import type { TraceListFilters } from '../../db/traceStore.js';

/** A browser sends empty or blank fields for unset filters: they mean "absent", not an invalid value. */
export const blankAsAbsent = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => (typeof value === 'string' ? (value.trim() === '' ? undefined : value.trim()) : value), schema);

export const logFilterShape = {
  status: blankAsAbsent(z.enum(['SUCCESS', 'FAILED', 'SKIPPED']).optional()),
  q: blankAsAbsent(z.string().max(200).optional()),
  integrationId: blankAsAbsent(z.string().min(1).max(200).optional()),
  triggerSource: blankAsAbsent(z.enum(['POLLING', 'MANUAL', 'MIGRATION', 'RESYNC_CHECKS']).optional()),
  direction: blankAsAbsent(z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional()),
  from: blankAsAbsent(z.string().max(40).optional()),
  to: blankAsAbsent(z.string().max(40).optional())
};

/** The last second a 'YYYY-MM-DD HH:MM:SS' bound can name. */
const LOG_BOUND_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/**
 * 'YYYY-MM-DD' or an ISO 8601 datetime (UTC when it has no offset) as the 'YYYY-MM-DD HH:MM:SS' UTC text of
 * `created_at`. A date-only `to` is the start of the next day, so it includes the whole day; the upper bound is
 * exclusive. Null when the value is not a valid date.
 */
export function parseLogBound(value: string, isTo: boolean): string | null {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let ms: number;
  if (dateOnly) {
    ms = Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    if (new Date(ms).toISOString().slice(0, 10) !== value) return null;
    if (isTo) ms += 86_400_000;
  } else {
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?$/i.exec(value);
    if (!parts) return null;
    // Date.parse rolls impossible values over (2026-02-30 becomes 2026-03-02, 24:00 the next day): check each part.
    const day = Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
    if (new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
    if (Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6] ?? 0) > 59) return null;
    if (Number(parts[7] ?? 0) > 23 || Number(parts[8] ?? 0) > 59) return null;
    ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
    if (!Number.isFinite(ms)) return null;
    // created_at has whole seconds: round down a lower bound and up the exclusive upper bound.
    ms = isTo ? Math.ceil(ms / 1000) * 1000 : Math.floor(ms / 1000) * 1000;
  }
  // Past year 9999 toISOString writes '+010000-…', which sorts before every created_at: cap at the last representable second.
  return new Date(Math.min(ms, LOG_BOUND_MAX_MS)).toISOString().slice(0, 19).replace('T', ' ');
}

export const traceFilterShape = {
  kind: blankAsAbsent(z.enum(['RUN', 'POLL']).optional()),
  integrationId: blankAsAbsent(z.string().min(1).max(200).optional()),
  direction: blankAsAbsent(z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional()),
  failed: blankAsAbsent(z.literal('true').optional()),
  record: blankAsAbsent(z.string().max(200).optional()),
  runId: blankAsAbsent(z.string().min(1).max(100).optional()),
  from: blankAsAbsent(z.string().max(40).optional()),
  to: blankAsAbsent(z.string().max(40).optional())
};

/**
 * Trace search filters of a validated query, or null for an invalid date or a `from` that is not before `to`. The
 * bounds parse like the log filters, as epoch milliseconds. A record of digits (with or without `#`) is a Freshworks
 * ticket id and is searched as `#<id>`; anything else (a Jira key) as given.
 */
export function toTraceFilters(query: { kind?: 'RUN' | 'POLL'; integrationId?: string; direction?: TraceListFilters['direction']; failed?: 'true'; record?: string; runId?: string; from?: string; to?: string }): TraceListFilters | null {
  const bound = (value: string | undefined, isTo: boolean): number | undefined | null => {
    if (value === undefined) return undefined;
    const text = parseLogBound(value, isTo);
    return text === null ? null : Date.parse(`${text.replace(' ', 'T')}Z`);
  };
  const from = bound(query.from, false);
  const to = bound(query.to, true);
  if (from === null || to === null) return null;
  if (from !== undefined && to !== undefined && from >= to) return null;
  const digits = /^#?(\d+)$/.exec(query.record ?? '');
  // A Jira key is stored as Jira writes it (upper case), like the Activity logs' exact search (logEntryFilter).
  const record = query.record === undefined ? undefined : digits ? `#${digits[1].replace(/^0+(?=\d)/, '')}`
    : /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(query.record) ? query.record.toUpperCase() : query.record;
  const filters: TraceListFilters = { kind: query.kind, integrationId: query.integrationId, direction: query.direction,
    failed: query.failed === 'true' ? true : undefined, record, runId: query.runId, from, to };
  for (const key of Object.keys(filters) as Array<keyof TraceListFilters>) if (filters[key] === undefined) delete filters[key];
  return filters;
}

/** Normalised search filters of a validated query, or null for an invalid date or a `from` that is not before `to`. */
export function toLogFilters(query: { status?: LogRunFilters['status']; q?: string; integrationId?: string; triggerSource?: LogRunFilters['triggerSource']; direction?: LogRunFilters['direction']; from?: string; to?: string }): LogRunFilters | null {
  const from = query.from === undefined ? undefined : parseLogBound(query.from, false);
  const to = query.to === undefined ? undefined : parseLogBound(query.to, true);
  if (from === null || to === null) return null;
  if (from !== undefined && to !== undefined && from >= to) return null;
  const filters: LogRunFilters = { status: query.status, q: query.q, integrationId: query.integrationId, triggerSource: query.triggerSource, direction: query.direction, from, to };
  for (const key of Object.keys(filters) as Array<keyof LogRunFilters>) if (filters[key] === undefined) delete filters[key];
  return filters;
}
