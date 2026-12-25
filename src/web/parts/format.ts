import type { App } from '../app.js';
import { effectiveTimeZone, localTime } from '../../services/sync/scheduleHelper.js';

/** How dates are shown: in the browser's time zone or in UTC. */
export type TimeZoneMode = 'local' | 'utc';

const pad = (n: number) => String(n).padStart(2, '0');

/** SQLite `CURRENT_TIMESTAMP` text: UTC without a zone, which `new Date()` would read as browser time. */
const SQLITE_TIMESTAMP = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/;

/** The time of a stored timestamp (SQLite text or ISO); an invalid date for any other text. */
export function timestampDate(text: string): Date {
  return new Date(SQLITE_TIMESTAMP.test(text) ? text.replace(' ', 'T') + 'Z' : text);
}

/** Minutes after midnight of an `HH:MM` value (00:00–23:59), or null. */
function clockMinutes(value: string | null | undefined): number | null {
  const match = /^(\d{1,2}):(\d\d)$/.exec(String(value ?? '').trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Formatting helpers the markup and the other parts share. */
export function formatPart() {
  return {
    /** The Local/UTC display choice (`localStorage` `syncHub.timeZone`); only the exact value `utc` selects UTC. */
    timeZone: (() => { try { return localStorage.getItem('syncHub.timeZone') === 'utc' ? 'utc' : 'local'; } catch (_e) { return 'local'; } })() as TimeZoneMode,

    setTimeZone(zone: string): void {
      if (zone !== 'local' && zone !== 'utc') return;
      this.timeZone = zone;
      try { localStorage.setItem('syncHub.timeZone', zone); } catch (_e) { /* storage unavailable */ }
    },

    /** `local time (Europe/Paris)` or `UTC`, for the titles of the Local/UTC controls. */
    timeZoneName(zone: string): string {
      if (zone === 'utc') return 'UTC';
      let name = '';
      try { name = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_e) { /* no Intl time zone */ }
      return name ? 'local time (' + name + ')' : 'local time';
    },

    /** Title and accessible name of the compact Local/UTC toggles: the current choice and what a click switches to. */
    get timeZoneToggleLabel(): string {
      const other = this.timeZone === 'utc' ? 'local' : 'utc';
      return 'Dates in ' + this.timeZoneName(this.timeZone) + '; switch to ' + this.timeZoneName(other);
    },

    /** A date in the chosen zone; SQLite timestamps (`YYYY-MM-DD HH:MM:SS`, no zone) are UTC, not browser time. */
    formatDate(dateStr: string | null | undefined): string {
      if (!dateStr) return '';
      const d = timestampDate(dateStr);
      if (this.timeZone === 'utc') return d.toLocaleString(undefined, { timeZone: 'UTC' }) + ' UTC';
      return d.toLocaleString();
    },

    /**
     * The operating hours of a rule, set in its schedule zone (`zone`, UTC when unset or unknown), in the browser's time
     * zone for today in the rule's zone, with the offsets of today (they can change with daylight saving time). '' when
     * either value is missing or not HH:MM, and when the browser's clock shows the same hours as the rule's zone; equal
     * values mean no hour restriction, as on the server (src/services/sync/scheduleHelper.ts), and a start after the end
     * is an overnight window.
     */
    scheduleHint(from: string | null | undefined, to: string | null | undefined, zone?: string | null): string {
      const start = clockMinutes(from);
      const end = clockMinutes(to);
      if (start === null || end === null) return '';
      // No '24/7': the working days and holidays still apply.
      if (start === end) return 'No hour restriction';
      const now = new Date();
      const local = localTime(now, effectiveTimeZone({ scheduleTimezone: zone ?? undefined }));
      // Minutes the rule's zone is ahead of UTC now.
      const ruleOffset = Math.round((Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - Math.floor(now.getTime() / 60000) * 60000) / 60000);
      const today = Date.UTC(local.year, local.month - 1, local.day);
      const first = new Date(today + (start - ruleOffset) * 60000);
      const last = new Date(today + ((end < start ? end + 1440 : end) - ruleOffset) * 60000);
      const offset = -first.getTimezoneOffset();
      if (offset === ruleOffset) return '';
      const clock = (d: Date) => pad(d.getHours()) + ':' + pad(d.getMinutes());
      const label = 'UTC' + (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
      const nextDay = last.toDateString() !== first.toDateString();
      return clock(first) + '–' + clock(last) + (nextDay ? ' (next day)' : '') + ' local time today (' + label + ')';
    },

    // Readable label for an integration direction.
    directionLabel(direction: string): string {
      return ({ BIDIRECTIONAL: 'Bidirectional', JIRA_TO_FRESH: 'Jira → Freshworks', FRESH_TO_JIRA: 'Freshworks → Jira' } as Record<string, string>)[direction] || direction;
    },

    // Sentence-case label for a run/log status (SUCCESS -> Success).
    statusLabel(status: string | null | undefined): string {
      return status ? status.charAt(0) + status.slice(1).toLowerCase() : '';
    },
  } satisfies ThisType<App>;
}
