import type { DailyStatsDay } from '../../types/index.js';

/** A count is reused for this many times as long as it took, so counting for one period takes at most 2% of the server's time. */
const REUSE_FACTOR = 50;
/** The longest reuse. A count of 1.2 s reaches it, so a slower one takes a larger share. */
const MAX_REUSE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * Shares one count of the daily statistics between all dashboards (JFSHD-226). `count` reads every log entry of its days
 * and blocks the server meanwhile, and each open Overview asks every 4 seconds. A fast count is hardly reused, so the
 * charts of a small installation stay as current as before. A shorter period gets the last days of a longer count, so
 * switching the period never brings back older numbers. No answer outlives the UTC day in which its count started, because
 * its last entry is today, and none is used while the clock shows a time before its count (the clock was set back).
 */
export function dailyStatsCache(count: (days: number) => DailyStatsDay[], now: () => number): (days: number) => DailyStatsDay[] {
  let kept = { days: [] as DailyStatsDay[], from: 0, until: 0 };
  return range => {
    const started = now();
    if (kept.days.length < range || started < kept.from || started >= kept.until) {
      const days = count(range);
      const finished = now();
      const midnight = (Math.floor(started / DAY_MS) + 1) * DAY_MS;
      kept = { days, from: finished, until: Math.min(finished + Math.min((finished - started) * REUSE_FACTOR, MAX_REUSE_MS), midnight) };
    }
    return kept.days.slice(-range);
  };
}
