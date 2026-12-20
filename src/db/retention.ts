import type { SettingSource, TraceRetentionConfig } from '../types/index.js';
import type { AppDatabase } from './database.js';
import type { TracePurgeConfig } from './traceStore.js';

/** Positive number from env, otherwise the default. */
export function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Days to keep sync log rows: dashboard setting, then RETENTION_LOGS_DAYS, then 30. Read on every call. */
export function logRetention(db: AppDatabase): { logsDays: number; source: 'settings' | 'environment' | 'default' } {
  const stored = db.getSetting<{ logsDays?: unknown }>('retention_config')?.logsDays;
  if (typeof stored === 'number' && Number.isInteger(stored) && stored >= 1 && stored <= 365) return { logsDays: stored, source: 'settings' };
  const fromEnv = positiveEnv('RETENTION_LOGS_DAYS', 0);
  if (fromEnv > 0) return { logsDays: fromEnv, source: 'environment' };
  return { logsDays: 30, source: 'default' };
}

/** Argument for `purgeExpired`; queue windows stay env-only. */
export function retentionOptions(db: AppDatabase): { completedJobsHours: number; failedJobsDays: number; logsDays: number } {
  return {
    completedJobsHours: positiveEnv('RETENTION_COMPLETED_JOBS_HOURS', 24),
    failedJobsDays: positiveEnv('RETENTION_FAILED_JOBS_DAYS', 30),
    logsDays: logRetention(db).logsDays
  };
}

/** Ranges and defaults of the debug trace retention (setting `trace_retention`, Settings → Data retention). */
export const TRACE_RETENTION_LIMITS = {
  traceHours: { min: 1, max: 168, fallback: 24, env: 'TRACE_RETENTION_HOURS' },
  failedTraceDays: { min: 1, max: 30, fallback: 7, env: 'TRACE_FAILED_RETENTION_DAYS' },
  maxMb: { min: 100, max: 102400, fallback: 1024, env: 'TRACE_MAX_MB' }
} as const;

/**
 * Debug trace retention, each value on its own: the dashboard setting when it is an integer in range, then the
 * environment variable when it is one, then the default. Read on every call.
 */
export function traceRetention(db: AppDatabase): TraceRetentionConfig {
  const stored = db.getSetting<Record<string, unknown>>('trace_retention');
  const inRange = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
  const resolve = (name: keyof typeof TRACE_RETENTION_LIMITS): { value: number; source: SettingSource } => {
    const { min, max, fallback, env } = TRACE_RETENTION_LIMITS[name];
    const fromSetting = stored && typeof stored === 'object' ? stored[name] : undefined;
    if (inRange(fromSetting, min, max)) return { value: fromSetting, source: 'settings' };
    const raw = process.env[env]?.trim();
    const fromEnv = raw ? Number(raw) : NaN;
    if (inRange(fromEnv, min, max)) return { value: fromEnv, source: 'environment' };
    return { value: fallback, source: 'default' };
  };
  const traceHours = resolve('traceHours');
  const failedTraceDays = resolve('failedTraceDays');
  const maxMb = resolve('maxMb');
  return {
    traceHours: traceHours.value,
    failedTraceDays: failedTraceDays.value,
    maxMb: maxMb.value,
    sources: { traceHours: traceHours.source, failedTraceDays: failedTraceDays.source, maxMb: maxMb.source }
  };
}

/** Argument for `TraceStore.purge`. */
export function tracePurgeConfig(db: AppDatabase): TracePurgeConfig {
  const { traceHours, failedTraceDays, maxMb } = traceRetention(db);
  return { traceHours, failedTraceDays, maxMb };
}
