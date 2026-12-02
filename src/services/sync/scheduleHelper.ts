import { IntegrationRule } from '../../types/index.js';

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

/**
 * Checks whether an integration rule is currently within its allowed operating schedule
 * based on UTC working hours and weekend settings.
 */
export function isWithinSchedule(rule: IntegrationRule, now: Date = new Date()): ScheduleCheckResult {
  const currentUtcDay = now.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const isWeekend = currentUtcDay === 0 || currentUtcDay === 6;

  // 1. Weekend check
  if (rule.workingOnWeekends === false && isWeekend) {
    const daysUntilMonday = currentUtcDay === 6 ? 2 : 1;
    const nextMonday = new Date(now.getTime());
    nextMonday.setUTCDate(nextMonday.getUTCDate() + daysUntilMonday);

    const [fromH, fromM] = parseTime(rule.workingHoursFrom, 0, 0);
    nextMonday.setUTCHours(fromH, fromM, 0, 0);

    return {
      allowed: false,
      nextAvailable: nextMonday,
      reason: `Weekend execution disabled (paused until Monday ${pad(fromH)}:${pad(fromM)} UTC)`
    };
  }

  // 2. Working hours check (UTC)
  if (rule.workingHoursFrom && rule.workingHoursTo) {
    const [fromH, fromM] = parseTime(rule.workingHoursFrom, 0, 0);
    const [toH, toM] = parseTime(rule.workingHoursTo, 23, 59);

    const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const fromMinutes = fromH * 60 + fromM;
    const toMinutes = toH * 60 + toM;

    if (fromMinutes === toMinutes) {
      // Equal from/to means no hour restriction.
    } else if (fromMinutes < toMinutes) {
      // Standard daytime window, e.g. 08:00 - 18:00
      if (nowMinutes < fromMinutes) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCHours(fromH, fromM, 0, 0);
        return {
          allowed: false,
          nextAvailable: nextTime,
          reason: `Before working hours (paused until today ${pad(fromH)}:${pad(fromM)} UTC)`
        };
      }

      if (nowMinutes >= toMinutes) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCDate(nextTime.getUTCDate() + 1);
        nextTime.setUTCHours(fromH, fromM, 0, 0);

        // If next day is weekend and weekends are disabled, advance to Monday
        const nextDayOfWeek = nextTime.getUTCDay();
        if (rule.workingOnWeekends === false && (nextDayOfWeek === 0 || nextDayOfWeek === 6)) {
          const daysToMon = nextDayOfWeek === 6 ? 2 : 1;
          nextTime.setUTCDate(nextTime.getUTCDate() + daysToMon);
        }

        return {
          allowed: false,
          nextAvailable: nextTime,
          reason: `After working hours (paused until next session ${pad(fromH)}:${pad(fromM)} UTC)`
        };
      }
    } else {
      // Overnight window, e.g. 22:00 - 06:00
      const isAllowed = nowMinutes >= fromMinutes || nowMinutes < toMinutes;
      if (!isAllowed) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCHours(fromH, fromM, 0, 0);
        return {
          allowed: false,
          nextAvailable: nextTime,
          reason: `Outside overnight working hours (paused until ${pad(fromH)}:${pad(fromM)} UTC)`
        };
      }
    }
  }

  return { allowed: true };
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
