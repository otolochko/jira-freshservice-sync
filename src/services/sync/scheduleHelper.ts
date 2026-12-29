import type { IntegrationRule } from '../../types/index.js';

export interface ScheduleCheckResult {
  allowed: boolean;
  nextAvailable?: Date;
  reason?: string;
}

export class ScheduleDeferredError extends Error {
  public nextAvailable: Date;
  constructor(message: string, nextAvailable: Date) {
    super(message);
    this.name = 'ScheduleDeferredError';
    this.nextAvailable = nextAvailable;
  }
}

/** The rule settings the operating schedule reads. */
export type ScheduleRule = Pick<IntegrationRule, 'workingOnWeekends' | 'workingHoursFrom' | 'workingHoursTo' | 'scheduleTimezone' | 'workingDays' | 'holidayDates'>;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_MS = 86_400_000;
/** At most this many holiday dates per rule (also the API limit). */
export const MAX_HOLIDAY_DATES = 366;

/**
 * True for an IANA time zone name the runtime knows (`UTC`, `Europe/Kyiv`, `America/New_York`). Fixed offsets such as
 * `+02:00`, which `Intl` also accepts, are refused: they have no daylight saving time and are not IANA names.
 */
export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  return formatterFor(zone) !== null;
}

/**
 * A valid time zone name with the letter case the runtime uses when that is the only difference (`utc` → `UTC`,
 * `europe/kiev` → `Europe/Kiev`); other names (aliases such as `Europe/Kyiv`) are kept as written.
 */
export function canonicalTimeZoneCase(zone: string): string {
  const resolved = formatterFor(zone)?.resolvedOptions().timeZone;
  return resolved && resolved !== zone && resolved.toLowerCase() === zone.toLowerCase() ? resolved : zone;
}

/** True for a real calendar date written `YYYY-MM-DD`. */
export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * The days of the week (0 = Sunday … 6 = Saturday) the rule runs on: `workingDays` when it lists at least one valid day,
 * otherwise Monday–Friday when `workingOnWeekends` is false and every day when it is not.
 */
export function effectiveWorkingDays(rule: ScheduleRule): number[] {
  const days = Array.isArray(rule.workingDays) ? rule.workingDays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6) : [];
  if (days.length) return [...new Set(days)].sort((a, b) => a - b);
  return rule.workingOnWeekends === false ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6];
}

/** The rule's time zone, or `UTC` when it is unset or not a time zone this runtime knows. */
export function effectiveTimeZone(rule: ScheduleRule): string {
  const zone = typeof rule.scheduleTimezone === 'string' ? rule.scheduleTimezone.trim() : '';
  return zone && zone.toUpperCase() !== 'UTC' && isValidTimeZone(zone) ? zone : 'UTC';
}

/** Wall clock of an instant in a time zone. `weekday` is 0 = Sunday … 6 = Saturday. */
export interface LocalTime { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number; dateKey: string }

/** The wall clock of `at` in `zone` (an invalid zone reads as UTC). */
export function localTime(at: Date, zone: string): LocalTime {
  const fmt = zone === 'UTC' ? null : formatterFor(zone);
  let year: number, month: number, day: number, hour: number, minute: number, second: number;
  if (!fmt) {
    year = at.getUTCFullYear(); month = at.getUTCMonth() + 1; day = at.getUTCDate();
    hour = at.getUTCHours(); minute = at.getUTCMinutes(); second = at.getUTCSeconds();
  } else {
    const parts: Record<string, number> = {};
    for (const p of fmt.formatToParts(at)) if (p.type !== 'literal') parts[p.type] = Number(p.value);
    year = parts.year; month = parts.month; day = parts.day; hour = parts.hour % 24; minute = parts.minute; second = parts.second;
  }
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, weekday, dateKey: `${year}-${pad(month)}-${pad(day)}` };
}

type Window = { from: number; to: number } | null;
type Block = 'holiday' | 'day' | 'before' | 'after' | 'overnight';

/**
 * Checks whether an integration rule is currently within its operating schedule: the local day (in `scheduleTimezone`,
 * UTC by default) must be a working day and not a holiday, and the local time must be inside `workingHoursFrom` (inclusive)
 * – `workingHoursTo` (exclusive). The day of the instant decides, so an overnight window stops at midnight before a day
 * the rule does not run on. Outside the schedule, `nextAvailable` is the first instant after `now` at which this function
 * allows the rule (daylight saving gaps move a start to the end of the gap; a repeated hour counts at both occurrences).
 */
export function isWithinSchedule(rule: ScheduleRule, now: Date = new Date()): ScheduleCheckResult {
  const zone = effectiveTimeZone(rule);
  const days = new Set(effectiveWorkingDays(rule));
  const holidays = new Set((Array.isArray(rule.holidayDates) ? rule.holidayDates : []).filter(isValidDateKey));
  const window = workingWindow(rule);

  const blockAt = (at: Date): { block: Block; local: LocalTime } | null => {
    const local = localTime(at, zone);
    if (holidays.has(local.dateKey)) return { block: 'holiday', local };
    if (!days.has(local.weekday)) return { block: 'day', local };
    if (!window) return null;
    const minutes = local.hour * 60 + local.minute;
    if (window.from < window.to) {
      if (minutes < window.from) return { block: 'before', local };
      if (minutes >= window.to) return { block: 'after', local };
    } else if (minutes < window.from && minutes >= window.to) {
      return { block: 'overnight', local };
    }
    return null;
  };

  const current = blockAt(now);
  if (!current) return { allowed: true };

  const next = findNextAvailable(now, current.local, zone, days, holidays, window, at => blockAt(at) === null);
  if (!next) {
    // Not reachable through the API (at least one working day, a bounded holiday list), but a stored rule must never
    // defer for zero or negative time: look again in a day.
    return { allowed: false, nextAvailable: new Date(now.getTime() + DAY_MS), reason: 'No working time found in the operating schedule (checked again in 24 hours)' };
  }
  const until = `paused until ${describeInstant(next, zone)}`;
  const legacyWeekend = !(Array.isArray(rule.workingDays) && rule.workingDays.length) && (current.local.weekday === 0 || current.local.weekday === 6);
  const reason = current.block === 'holiday' ? `Holiday ${current.local.dateKey} (${until})`
    : current.block === 'day' ? `${legacyWeekend ? 'Weekend execution disabled' : `Not a working day (${DAY_NAMES[current.local.weekday]})`} (${until})`
      : current.block === 'before' ? `Before working hours (${until})`
        : current.block === 'after' ? `After working hours (${until})`
          : `Outside overnight working hours (${until})`;
  return { allowed: false, nextAvailable: next, reason };
}

/** `Monday 2026-12-07 08:00 Europe/Kyiv`: the wall clock of an instant in the rule's time zone. */
export function describeInstant(at: Date, zone: string): string {
  const local = localTime(at, zone);
  return `${DAY_NAMES[local.weekday]} ${local.dateKey} ${pad(local.hour)}:${pad(local.minute)} ${zone}`;
}

/**
 * The first allowed instant after `now`. Allowed time only starts at a local midnight, at the window start (or at the
 * end of a daylight saving gap that swallows one of them) or at a clock change that sets the clock back into the window,
 * so those candidates are tried day by day; days that are not
 * working days or are holidays are skipped without a time zone lookup. Every candidate is confirmed with `allowed`, the
 * same check `isWithinSchedule` makes, so the result is always strictly later than `now` and always allowed.
 */
function findNextAvailable(now: Date, local: LocalTime, zone: string, days: Set<number>, holidays: Set<string>, window: Window,
  allowed: (at: Date) => boolean): Date | null {
  // Every blocked stretch of days is bounded by the holidays (one week per holiday at worst, with one working day a week)
  // plus a few weeks for days whose window falls inside a daylight saving gap.
  const horizon = 7 * (holidays.size + 4);
  const start = Date.UTC(local.year, local.month - 1, local.day);
  for (let k = 0; k <= horizon; k++) {
    const date = new Date(start + k * DAY_MS);
    const key = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
    if (holidays.has(key) || !days.has(date.getUTCDay())) continue;
    const candidates = [...wallInstants(date.getTime(), zone)];
    if (window) candidates.push(...wallInstants(date.getTime() + window.from * 60_000, zone));
    if (zone !== 'UTC') {
      // A clock change that shows this local day (searched with an hour of margin either side, since a change at midnight
      // can set the clock back into the previous day; one that shows another day belongs to that day's candidates).
      const change = clockChangeBetween(Math.min(...candidates) - 3_600_000, Math.min(...candidates) + 27 * 3_600_000, zone);
      if (change !== null && localTime(new Date(change), zone).dateKey === key) candidates.push(change);
    }
    candidates.sort((a, b) => a - b);
    for (const t of candidates) if (t > now.getTime() && allowed(new Date(t))) return new Date(t);
  }
  return null;
}

/**
 * The instant the calendar day `dateKey` (`YYYY-MM-DD`) starts in `zone`: local midnight, or the end of a daylight
 * saving gap that skips it.
 */
export function startOfLocalDay(dateKey: string, zone: string): Date {
  return new Date(wallInstants(Date.parse(`${dateKey}T00:00:00Z`), zone)[0]);
}

/**
 * The instants at which the wall clock in `zone` shows `wall` (a local date and time written as UTC milliseconds):
 * one normally, two in a repeated hour (fall back), and the end of the gap when daylight saving skips it (spring forward).
 */
function wallInstants(wall: number, zone: string): number[] {
  const found = exactWallInstants(wall, zone);
  if (found.length) return found;
  // In a gap: `wall - after` reads before the transition, `wall - before` after it; the gap ends at the transition.
  const before = offsetAt(wall - DAY_MS, zone);
  const after = offsetAt(wall + DAY_MS, zone);
  return [clockChangeBetween(Math.min(wall - after, wall - before), Math.max(wall - after, wall - before), zone) ?? wall - after];
}

/** The instants at which the wall clock in `zone` shows exactly `wall`: none when daylight saving skips it, two in a repeated hour. */
function exactWallInstants(wall: number, zone: string): number[] {
  if (zone === 'UTC') return [wall];
  const candidates = new Set([wall - offsetAt(wall - DAY_MS, zone), wall - offsetAt(wall + DAY_MS, zone)]);
  return [...candidates].filter(t => t + offsetAt(t, zone) === wall).sort((a, b) => a - b);
}

/** One reading of a local time: the instant and the UTC offset in force then (`+02:00`). */
export interface LocalInstant { at: Date; offset: string }

/**
 * What a local date and time (`YYYY-MM-DDTHH:mm`) in `zone` can mean, in order: one instant normally, two in the hour
 * that repeats when the clock goes back, none in the one it skips. Null for a text that is no real date and time.
 */
export function localInstants(value: string, zone: string): LocalInstant[] | null {
  const parts = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!parts || !isValidDateKey(parts[1])) return null;
  return exactWallInstants(Date.parse(`${value}:00Z`), zone).map(t => ({ at: new Date(t), offset: utcOffset(new Date(t), zone) }));
}

/** The UTC offset of the wall clock in `zone` at an instant: `+02:00`, `-03:30`, `+00:00`. */
export function utcOffset(at: Date, zone: string): string {
  const minutes = Math.round(offsetAt(at.getTime(), zone) / 60_000);
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

/**
 * The first instant (to the second) in (lo, hi] at which the UTC offset of `zone` differs from the offset at `lo`, or null
 * when the offsets at `lo` and `hi` are equal. Assumes at most one clock change in the range.
 */
function clockChangeBetween(lo: number, hi: number, zone: string): number | null {
  const offsetBefore = offsetAt(lo, zone);
  if (offsetAt(hi, zone) === offsetBefore) return null;
  lo = Math.floor(lo / 1000) * 1000;
  hi = Math.ceil(hi / 1000) * 1000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offsetAt(mid, zone) === offsetBefore) lo = mid; else hi = mid;
  }
  return hi;
}

/** Milliseconds the wall clock in `zone` is ahead of UTC at `at` (whole seconds). */
function offsetAt(at: number, zone: string): number {
  const base = Math.floor(at / 1000) * 1000;
  const l = localTime(new Date(base), zone);
  return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) - base;
}

function workingWindow(rule: ScheduleRule): Window {
  if (!rule.workingHoursFrom || !rule.workingHoursTo) return null;
  const [fromH, fromM] = parseTime(rule.workingHoursFrom, 0, 0);
  const [toH, toM] = parseTime(rule.workingHoursTo, 23, 59);
  const from = fromH * 60 + fromM;
  const to = toH * 60 + toM;
  // Equal from/to means no hour restriction.
  return from === to ? null : { from, to };
}

// Only zones that exist are cached, keyed without letter case (Intl matches zone names case-insensitively), so validating
// arbitrary input cannot grow the cache past one formatter per zone the runtime knows.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat | null {
  const key = zone.toLowerCase();
  let fmt = formatters.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric' });
    } catch (_e) {
      return null; // unknown time zone
    }
    formatters.set(key, fmt);
  }
  return fmt;
}

function parseTime(timeStr: string | undefined, defaultH: number, defaultM: number): [number, number] {
  if (!timeStr || !timeStr.includes(':')) return [defaultH, defaultM];
  const parts = timeStr.trim().split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(m) && m >= 0 && m <= 59) {
    return [h, m];
  }
  return [defaultH, defaultM];
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
