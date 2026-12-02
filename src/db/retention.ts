import type { AppDatabase } from './database.js';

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
