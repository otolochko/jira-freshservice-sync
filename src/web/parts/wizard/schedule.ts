import type { App } from '../../app.js';
import type { IntegrationRule } from '../../dto.js';
// The server's own schedule check (JFSHD-112): one implementation, so the preview never disagrees with polling and the
// queue (Project Pitfalls §32). It imports only a type, so it bundles into the browser code as is.
import {
  describeInstant, effectiveTimeZone, effectiveWorkingDays, isValidDateKey, isValidTimeZone, isWithinSchedule, MAX_HOLIDAY_DATES,
  type ScheduleRule
} from '../../../services/sync/scheduleHelper.js';
import type { WizardForm } from './types.js';

/** A weekday toggle of the operating schedule; `day` is 0 = Sunday … 6 = Saturday, as the rule stores it. */
export interface WeekdayToggle { day: number; short: string; label: string }

/** The toggles in the order the editor shows them, Monday first. */
const WEEKDAYS: WeekdayToggle[] = [
  { day: 1, short: 'Mon', label: 'Monday' }, { day: 2, short: 'Tue', label: 'Tuesday' }, { day: 3, short: 'Wed', label: 'Wednesday' },
  { day: 4, short: 'Thu', label: 'Thursday' }, { day: 5, short: 'Fri', label: 'Friday' }, { day: 6, short: 'Sat', label: 'Saturday' },
  { day: 0, short: 'Sun', label: 'Sunday' }
];

/** The live preview of the schedule the form describes. */
export interface SchedulePreview {
  /** The current wall clock in the rule's zone (`Sunday 2026-12-06 14:05 Europe/Kyiv`). */
  now: string;
  active: boolean;
  /** `Active` or `Paused until <wall clock of the next window in the rule's zone>`. */
  status: string;
  /** Why the rule is paused (`Holiday 2026-12-25`), '' while active. */
  reason: string;
  /** The next window as the dashboard shows dates (Local/UTC switch), '' while active. */
  nextShown: string;
}

/** Suggestions of the time zone input: UTC and every IANA zone the browser knows (Europe/Kyiv also under its new name). */
function timeZoneSuggestions(): string[] {
  let zones: string[] = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch (_e) { /* an older browser: any zone can still be typed */ }
  const list = ['UTC', ...zones.filter(zone => zone !== 'UTC')];
  if (!list.includes('Europe/Kyiv') && isValidTimeZone('Europe/Kyiv')) list.push('Europe/Kyiv');
  return list;
}

/** The working days of the form as the save sends them: distinct whole numbers 0–6, sorted. */
function formWorkingDays(form: WizardForm): number[] {
  const days = Array.isArray(form.workingDays) ? form.workingDays as unknown[] : [];
  return [...new Set(days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
}

/** The holidays of the form as the save sends them: distinct `YYYY-MM-DD` dates, sorted. */
function formHolidayDates(form: WizardForm): string[] {
  const dates = Array.isArray(form.holidayDates) ? form.holidayDates as unknown[] : [];
  return [...new Set(dates.map(d => String(d ?? '').trim()).filter(isValidDateKey))].sort();
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The schedule keys of the save body (each only when the form has it): the time zone trimmed, or null (UTC), the working
 * days with `workingOnWeekends` derived from them (Saturday or Sunday included), so older readers of the flag agree, and
 * the holidays (`[]` removes them). Days that `workingOnWeekends` alone gives (Monday–Friday, or every day) are sent as
 * `workingDays: null`, so a rule saved without changing its days stores no list and keeps its reasons.
 */
export function schedulePayload(form: WizardForm): Record<string, unknown> {
  const days = formWorkingDays(form);
  return {
    ...(form.scheduleTimezone !== undefined ? { scheduleTimezone: text(form.scheduleTimezone) || null } : {}),
    ...(days.length ? { workingDays: storedWorkingDays(days), workingOnWeekends: days.includes(0) || days.includes(6) } : {}),
    ...(Array.isArray(form.holidayDates) ? { holidayDates: formHolidayDates(form) } : {})
  };
}

/** The day list a save stores: null for the days `workingOnWeekends` alone gives (Monday–Friday, or every day). */
function storedWorkingDays(days: number[]): number[] | null {
  const key = days.join(',');
  return key === '1,2,3,4,5' || key === '0,1,2,3,4,5,6' ? null : days;
}

/** The schedule the form describes, as `isWithinSchedule` reads it once saved (so the preview gives the server's reasons). */
function formScheduleRule(form: WizardForm): ScheduleRule {
  const days = formWorkingDays(form);
  return {
    workingOnWeekends: days.length ? days.includes(0) || days.includes(6) : form.workingOnWeekends as boolean | undefined,
    workingHoursFrom: text(form.workingHoursFrom) || undefined,
    workingHoursTo: text(form.workingHoursTo) || undefined,
    scheduleTimezone: text(form.scheduleTimezone) || undefined,
    workingDays: days.length ? storedWorkingDays(days) ?? undefined : undefined,
    holidayDates: formHolidayDates(form)
  };
}

/**
 * Working days for the rule list, Monday first: runs of three or more as a range (`Mon–Fri`, `Sun–Thu` across the week
 * end), others listed (`Mon,Wed,Fri`). '' for every day.
 */
export function workingDaysLabel(days: number[]): string {
  const on = WEEKDAYS.map(w => days.includes(w.day));
  if (on.every(Boolean) || !on.some(Boolean)) return '';
  // Start at a selected day whose previous day is not, so a run across Sunday–Monday stays one run.
  const start = on.findIndex((selected, i) => selected && !on[(i + 6) % 7]);
  const parts: string[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= 3) parts.push(WEEKDAYS[run[0]].short + '–' + WEEKDAYS[run[run.length - 1]].short);
    else parts.push(...run.map(i => WEEKDAYS[i].short));
    run = [];
  };
  for (let k = 0; k < 7; k++) {
    const i = (start + k) % 7;
    if (on[i]) run.push(i); else if (run.length) flush();
  }
  if (run.length) flush();
  return parts.join(',');
}

/** The operating schedule card of the rule editor (General stage) and the schedule summary of the rule list. */
export function wizardSchedulePart() {
  return {
    scheduleWeekdays: WEEKDAYS.map(day => ({ ...day })),
    scheduleTimeZones: timeZoneSuggestions(),
    // The date typed in the "add a holiday" input; not part of the rule.
    holidayDateInput: '',
    // The clock of the live preview (ms): set when a rule is opened and on each 4-second poll tick while the editor is open.
    scheduleClock: Date.now(),

    /** Why the typed time zone cannot be saved; '' when it is empty (UTC) or a known IANA name. */
    get scheduleTimeZoneError(): string {
      const zone = text(this.wizardForm.scheduleTimezone);
      return !zone || isValidTimeZone(zone) ? '' : `"${zone}" is not a time zone: use an IANA name such as Europe/Kyiv, America/New_York or UTC`;
    },

    /** The form's schedule now, from the server's own check; null while the time zone is not valid. */
    get schedulePreview(): SchedulePreview | null {
      if (this.scheduleTimeZoneError) return null;
      const rule = formScheduleRule(this.wizardForm);
      const zone = effectiveTimeZone(rule);
      const now = new Date(this.scheduleClock);
      const result = isWithinSchedule(rule, now);
      if (result.allowed) return { now: describeInstant(now, zone), active: true, status: 'Active', reason: '', nextShown: '' };
      const next = result.nextAvailable;
      return {
        now: describeInstant(now, zone),
        active: false,
        status: next ? 'Paused until ' + describeInstant(next, zone) : 'Paused',
        // The reason ends with the same "(paused until …)" the status already shows.
        reason: (result.reason || '').replace(/ \(paused until [^)]*\)$/, ''),
        nextShown: next ? this.formatDate(next.toISOString()) : ''
      };
    },

    /** `schedulePreview` for the preview's lines, blank while there is none (the card is hidden then). */
    get schedulePreviewShown(): SchedulePreview {
      return this.schedulePreview || { now: '', active: false, status: '', reason: '', nextShown: '' };
    },

    isWorkingDay(day: number): boolean {
      return Array.isArray(this.wizardForm.workingDays) && (this.wizardForm.workingDays as number[]).includes(day);
    },

    /** Switches a weekday on or off; the last working day cannot be switched off (the API needs one). */
    toggleWorkingDay(day: number): void {
      const days = formWorkingDays(this.wizardForm);
      if (days.includes(day)) {
        if (days.length > 1) this.wizardForm.workingDays = days.filter(d => d !== day);
      } else {
        this.wizardForm.workingDays = [...days, day].sort((a, b) => a - b);
      }
    },

    /** Adds the typed date to the holidays: kept sorted, without duplicates, at most MAX_HOLIDAY_DATES. */
    addHolidayDate(): void {
      const date = text(this.holidayDateInput);
      if (!isValidDateKey(date)) {
        this.notify('Pick a date to add as a holiday.', 'error');
        return;
      }
      const dates = formHolidayDates(this.wizardForm);
      if (!dates.includes(date)) {
        if (dates.length >= MAX_HOLIDAY_DATES) {
          this.notify(`A rule takes at most ${MAX_HOLIDAY_DATES} holidays; remove past ones first.`, 'error');
          return;
        }
        dates.push(date);
      }
      this.wizardForm.holidayDates = dates.sort();
      this.holidayDateInput = '';
    },

    removeHolidayDate(date: string): void {
      this.wizardForm.holidayDates = formHolidayDates(this.wizardForm).filter(d => d !== date);
    },

    /**
     * The schedule of a rule row, '' when it runs at all times: `09:00-18:00 Europe/Kyiv · Mon–Fri · +2 holidays`. The
     * hours count only when both ends are set (the server ignores one alone); the zone is the stored name, also when the
     * rule restricts only days, since its days start at midnight in that zone.
     */
    scheduleSummary(item: IntegrationRule): string {
      const zone = text(item.scheduleTimezone) || 'UTC';
      const hours = item.workingHoursFrom && item.workingHoursTo ? `${item.workingHoursFrom}-${item.workingHoursTo} ${zone}` : '';
      const days = workingDaysLabel(effectiveWorkingDays(item));
      const holidays = Array.isArray(item.holidayDates) ? item.holidayDates.length : 0;
      const parts = [hours, days, holidays ? `+${holidays} ${holidays === 1 ? 'holiday' : 'holidays'}` : ''].filter(Boolean);
      if (parts.length && !hours && zone !== 'UTC') parts.push(zone);
      return parts.join(' · ');
    },
  } satisfies ThisType<App>;
}
