import crypto from 'node:crypto';
import type { AppDatabase, StoredMaintenanceWindow } from '../../db/database.js';
import { maintenanceWindows, rulesOfWindow, windowState, zonedText } from '../../db/maintenance.js';
import type { MaintenanceWindow, MaintenanceWindowPreview, MaintenanceWindowRequest, MaintenanceWindowTimeError } from '../../types/index.js';
import { localInstants } from '../sync/scheduleHelper.js';

const MINUTE_MS = 60_000;
/** A start this long ago still means "now": filling in, checking and saving the form takes minutes. */
const START_GRACE_MS = 10 * MINUTE_MS;

/** A window request that is refused; `details` goes into the answer beside the message. */
export class MaintenanceWindowError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, message: string, readonly details: Omit<MaintenanceWindowTimeError, 'error'> | Record<string, never> = {}) {
    super(message);
    this.name = 'MaintenanceWindowError';
  }
}

type Plan = Pick<StoredMaintenanceWindow, 'connectionId' | 'startsAt' | 'endsAt' | 'timezone' | 'resumeMode' | 'reason'>;
type PlanField = keyof Plan;

const NOT_FOUND = 'Maintenance window not found';
const HAS_ENDED = 'The maintenance window has already ended';
const HAS_STARTED = 'The maintenance window has started: only its end, time zone, resume mode and reason can still be changed';

/** The instant a local time means. Refuses a text that is no real date, a time the clock skips, and one that occurs twice without the offset that settles it. */
function resolveTime(field: 'start' | 'end', value: string, offset: string | undefined, zone: string): Date {
  // Past year 9999 an instant no longer sorts as text (`+010000-…`), and the stored ones are compared so.
  const instants = localInstants(value, zone);
  if (!instants || instants.some(({ at }) => at.getUTCFullYear() > 9999)) throw new MaintenanceWindowError(400, `The ${field} is not a valid date and time`, { field });
  if (!instants.length) throw new MaintenanceWindowError(400, `The ${field} does not exist in ${zone}: the clock goes forward over it`, { field });
  const choices = instants.map(instant => ({ offset: instant.offset, at: instant.at.toISOString() }));
  if (offset !== undefined) {
    const chosen = instants.find(instant => instant.offset === offset);
    if (!chosen) throw new MaintenanceWindowError(400, `The ${field} has no UTC offset ${offset} in ${zone}`, { field, choices });
    return chosen.at;
  }
  if (instants.length > 1) throw new MaintenanceWindowError(400, `The ${field} occurs twice in ${zone}, because the clock goes back; choose the UTC offset`, { field, choices });
  return instants[0].at;
}

/**
 * What a request stores, checked against the clock and, for an edit, against the stored window: once a window has started
 * its start and what it holds are facts, so only the rest changes. A start a few minutes ago starts it at once; an earlier one is a mistake.
 */
function planOf(db: AppDatabase, request: MaintenanceWindowRequest, nowMs: number, stored: StoredMaintenanceWindow | null): Plan {
  const { connectionId, timezone, resumeMode, reason } = request;
  const started = stored !== null && windowState(stored, nowMs) !== 'UPCOMING';
  if (started && connectionId !== stored.connectionId) throw new MaintenanceWindowError(409, HAS_STARTED);
  if (connectionId !== null && !db.getConnectionSummaries().some(connection => connection.id === connectionId)) throw new MaintenanceWindowError(400, 'Connection not found');
  if (request.start === undefined && !stored) throw new MaintenanceWindowError(400, 'The start is required', { field: 'start' });
  const start = request.start === undefined ? new Date(stored!.startsAt) : resolveTime('start', request.start, request.startOffset, timezone);
  if (started && start.getTime() !== Date.parse(stored.startsAt)) throw new MaintenanceWindowError(409, HAS_STARTED);
  if (!started && start.getTime() < nowMs - START_GRACE_MS) throw new MaintenanceWindowError(400, 'The start is more than ten minutes in the past', { field: 'start' });
  const end = resolveTime('end', request.end, request.endOffset, timezone);
  if (end <= start) throw new MaintenanceWindowError(400, 'The end must be after the start', { field: 'end' });
  // A MANUAL window past its planned end keeps that end while something else about it changes.
  const keptEnd = started && resumeMode === 'MANUAL' && end.getTime() === Date.parse(stored.endsAt);
  if (end.getTime() <= nowMs && !keptEnd) throw new MaintenanceWindowError(400, 'The end is in the past', { field: 'end' });
  return { connectionId, startsAt: start.toISOString(), endsAt: end.toISOString(), timezone, resumeMode, reason };
}

function openWindow(db: AppDatabase, id: string, nowMs: number): StoredMaintenanceWindow {
  const stored = db.getMaintenanceWindow(id);
  if (!stored) throw new MaintenanceWindowError(404, NOT_FOUND);
  if (stored.closedAt !== null || (stored.resumeMode === 'AUTO' && Date.parse(stored.endsAt) <= nowMs)) throw new MaintenanceWindowError(409, HAS_ENDED);
  return stored;
}

const viewOf = (db: AppDatabase, id: string, nowMs: number): MaintenanceWindow => maintenanceWindows(db, nowMs).find(window => window.id === id)!;

/** What a new window, or the edit of window `id`, would store and hold; stores nothing. */
export function previewMaintenanceWindow(db: AppDatabase, request: MaintenanceWindowRequest, nowMs: number, id?: string): MaintenanceWindowPreview {
  const plan = planOf(db, request, nowMs, id === undefined ? null : openWindow(db, id, nowMs));
  const all = db.listRuleConnections();
  const rules = rulesOfWindow(all, plan.connectionId);
  const held = new Set(rules.map(rule => rule.id));
  const going = new Set(all.filter(rule => rule.enabled && !held.has(rule.id)).map(rule => rule.id));
  const siblings = plan.connectionId === null ? [] : db.getConnectionDependencies(plan.connectionId)?.sameSite ?? [];
  return {
    startsAt: plan.startsAt, endsAt: plan.endsAt, timezone: plan.timezone,
    startText: zonedText(new Date(plan.startsAt), plan.timezone), endText: zonedText(new Date(plan.endsAt), plan.timezone),
    durationMinutes: (Date.parse(plan.endsAt) - Date.parse(plan.startsAt)) / MINUTE_MS, rules,
    sameSite: siblings.filter(sibling => !sibling.siteUnknown && sibling.usedBy.some(rule => going.has(rule.id))).map(sibling => ({ id: sibling.id, name: sibling.name }))
  };
}

export function createMaintenanceWindow(db: AppDatabase, request: MaintenanceWindowRequest, nowMs: number): MaintenanceWindow {
  const id = crypto.randomUUID();
  db.saveMaintenanceWindow({ id, ...planOf(db, request, nowMs, null) });
  return viewOf(db, id, nowMs);
}

/** Changes a window that has not ended; `changed` names what the edit changed. */
export function updateMaintenanceWindow(db: AppDatabase, id: string, request: MaintenanceWindowRequest, nowMs: number): { window: MaintenanceWindow; changed: PlanField[] } {
  const stored = openWindow(db, id, nowMs);
  const plan = planOf(db, request, nowMs, stored);
  db.saveMaintenanceWindow({ id, ...plan });
  return { window: viewOf(db, id, nowMs), changed: (Object.keys(plan) as PlanField[]).filter(field => plan[field] !== stored[field]) };
}

/** Ends a window now: cancels one that has not started, resumes sync from one in effect. The manual pause and other windows stay. */
export function endMaintenanceWindow(db: AppDatabase, id: string, nowMs: number): { window: MaintenanceWindow; result: 'CANCELLED' | 'ENDED' } {
  openWindow(db, id, nowMs);
  const window = viewOf(db, id, nowMs);
  db.closeMaintenanceWindow(id, new Date(nowMs).toISOString());
  return { window, result: window.state === 'UPCOMING' ? 'CANCELLED' : 'ENDED' };
}
