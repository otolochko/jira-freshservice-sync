import type { AppDatabase } from './database.js';
import type { MaintenanceState } from '../types/index.js';

/** Settings key of the global maintenance pause (plain JSON, not a secret). */
export const MAINTENANCE_SETTING = 'maintenance_paused';

const isoOrNull = (value: unknown): string | null =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

/**
 * The stored maintenance pause. A missing or invalid row (not an object with a boolean `paused`, or unreadable)
 * means not paused; invalid timestamps read as null. Read on every call, never throws for a bad row.
 */
export function maintenanceState(db: AppDatabase): MaintenanceState {
  let stored: unknown;
  try {
    stored = db.getSetting<unknown>(MAINTENANCE_SETTING);
  } catch {
    return { paused: false, since: null, resumedAt: null };
  }
  if (!stored || typeof stored !== 'object' || typeof (stored as { paused?: unknown }).paused !== 'boolean') {
    return { paused: false, since: null, resumedAt: null };
  }
  const { paused, since, resumedAt } = stored as { paused: boolean; since?: unknown; resumedAt?: unknown };
  return { paused, since: paused ? isoOrNull(since) : null, resumedAt: isoOrNull(resumedAt) };
}

/**
 * Pauses or resumes sync and returns the new state. Pausing while paused keeps the original `since`; resuming sets
 * `resumedAt` to `now` and clears `since`; resuming while not paused changes nothing.
 */
export function setMaintenancePaused(db: AppDatabase, paused: boolean, now: Date = new Date()): MaintenanceState {
  const current = maintenanceState(db);
  if (!paused && !current.paused) return current;
  const next: MaintenanceState = paused
    ? { paused: true, since: current.paused && current.since ? current.since : now.toISOString(), resumedAt: current.resumedAt }
    : { paused: false, since: null, resumedAt: now.toISOString() };
  db.setSetting(MAINTENANCE_SETTING, next);
  return next;
}
