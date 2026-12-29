import type { AppDatabase, RuleConnections, StoredMaintenanceWindow } from './database.js';
import type { MaintenanceHold, MaintenanceState, MaintenanceWindow, MaintenanceWindowState } from '../types/index.js';
import { describeInstant, utcOffset } from '../services/sync/scheduleHelper.js';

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

/** A window with at most this long left ends soon. */
export const MAINTENANCE_ENDS_SOON_MS = 15 * 60_000;

/** The connections of a rule, as an IntegrationRule or a row of plain columns has them. */
type ConnectionsOf = { jiraConnectionId?: string | null; freshConnectionId?: string | null };

/**
 * What holds sync for maintenance at one instant (Project Pitfalls §23): the manual pause and the maintenance windows,
 * read once. The one check of polling, the queue worker, migrations, Poll Now, health and the Queue page.
 */
export interface Maintenance {
  pause: MaintenanceState;
  /** The windows in effect, by start. */
  windows: StoredMaintenanceWindow[];
  /** Every rule is held: the manual pause, or a window without a connection. */
  holdsAll: boolean;
  /** Whether a rule is held: by either of its connections, so both of its directions wait. Null: a rule that does not exist. */
  holds(rule: ConnectionsOf | null): boolean;
  /** What holds a rule, in words, and when that ends by itself; null when nothing does. */
  holdOf(rule: ConnectionsOf | null): MaintenanceHold | null;
}

/** Whether a window is for the rule: for every rule, or for a connection the rule uses on either side. */
export const covers = (window: StoredMaintenanceWindow, rule: ConnectionsOf | null): boolean => window.connectionId === null
  || window.connectionId === rule?.jiraConnectionId || window.connectionId === rule?.freshConnectionId;

/** The windows that have not ended, without a row whose instants cannot be read (the API never writes one). */
function openWindows(db: AppDatabase, nowMs: number): StoredMaintenanceWindow[] {
  return db.listOpenMaintenanceWindows(new Date(nowMs).toISOString())
    .filter(window => Number.isFinite(Date.parse(window.startsAt)) && Number.isFinite(Date.parse(window.endsAt)));
}

/** Where a window that has not ended stands: it holds from its start (included) to its end (excluded), a MANUAL one until it is closed. */
export function windowState(window: StoredMaintenanceWindow, nowMs: number): MaintenanceWindowState {
  if (nowMs < Date.parse(window.startsAt)) return 'UPCOMING';
  return nowMs < Date.parse(window.endsAt) ? 'ACTIVE' : 'AWAITING_RESUME';
}

/**
 * Reads the maintenance state. Everything comes from the stored rows and the clock: no timer starts or ends a window, so
 * a restart in the middle of one or after it gives the same answer.
 */
export function readMaintenance(db: AppDatabase, nowMs: number = Date.now()): Maintenance {
  const pause = maintenanceState(db);
  const open = openWindows(db, nowMs);
  const windows = open.filter(window => windowState(window, nowMs) !== 'UPCOMING');
  const holdsAll = pause.paused || windows.some(window => window.connectionId === null);
  const holds = (rule: ConnectionsOf | null) => holdsAll || windows.some(window => covers(window, rule));
  return {
    pause, windows, holdsAll, holds,
    holdOf: rule => {
      if (!holds(rule)) return null;
      return {
        detail: [...(pause.paused ? ['Sync is paused for maintenance'] : []), ...windows.filter(window => covers(window, rule)).map(window => describeWindow(window, nowMs))].join('; '),
        until: pause.paused ? null : releaseAt(open.filter(window => covers(window, rule)), nowMs)
      };
    }
  };
}

/** When a chain of windows without a gap ends that covers `nowMs`; null when one of them waits for an operator. */
function releaseAt(windows: StoredMaintenanceWindow[], nowMs: number): string | null {
  for (let at = nowMs; ;) {
    const covering = windows.filter(window => Date.parse(window.startsAt) <= at && (window.resumeMode === 'MANUAL' || Date.parse(window.endsAt) > at));
    if (covering.some(window => window.resumeMode === 'MANUAL')) return null;
    if (!covering.length) return new Date(at).toISOString();
    at = Math.max(...covering.map(window => Date.parse(window.endsAt)));
  }
}

/** Whether maintenance holds the rule now, or without an id every rule (the background loops ask it before each step). */
export function isHeldForMaintenance(db: AppDatabase, integrationId?: string, nowMs: number = Date.now()): boolean {
  const maintenance = readMaintenance(db, nowMs);
  if (maintenance.holdsAll || integrationId === undefined || !maintenance.windows.length) return maintenance.holdsAll;
  return maintenance.holds(db.getRuleConnections(integrationId));
}

/** The ids of the rules maintenance holds now; [] when nothing does. */
export function heldRuleIds(db: AppDatabase, nowMs: number = Date.now()): string[] {
  const maintenance = readMaintenance(db, nowMs);
  return maintenance.holdsAll || maintenance.windows.length ? db.listRuleConnections().filter(maintenance.holds).map(rule => rule.id) : [];
}

/** What holds one rule for maintenance now, or null. */
export function maintenanceHoldOf(db: AppDatabase, integrationId: string, nowMs: number = Date.now()): MaintenanceHold | null {
  const maintenance = readMaintenance(db, nowMs);
  return maintenance.holdsAll || maintenance.windows.length ? maintenance.holdOf(db.getRuleConnections(integrationId)) : null;
}

/**
 * When maintenance last let go of a rule (epoch ms; -Infinity when it never held it), for waits that count from then, and
 * `latest` of any rule.
 */
export function maintenanceEnds(db: AppDatabase, nowMs: number = Date.now()): { of(rule: ConnectionsOf | null): number; latest: number } {
  const resumedAt = Date.parse(maintenanceState(db).resumedAt ?? '');
  const ends = [{ connectionId: null as string | null, at: resumedAt }, ...db.lastMaintenanceWindowEnds(new Date(nowMs).toISOString())
    .map(({ connectionId, endedAt }) => ({ connectionId, at: Date.parse(endedAt) }))].filter(({ at }) => Number.isFinite(at));
  return {
    of: rule => Math.max(-Infinity, ...ends.filter(({ connectionId }) => connectionId === null
      || connectionId === rule?.jiraConnectionId || connectionId === rule?.freshConnectionId).map(({ at }) => at)),
    latest: Math.max(-Infinity, ...ends.map(({ at }) => at))
  };
}

/** `Tuesday 2026-12-29 22:00 Europe/Kyiv (UTC+02:00)`: an instant on the clock of a zone, with its UTC offset. */
export function zonedText(at: Date, zone: string): string {
  return `${describeInstant(at, zone)} (UTC${utcOffset(at, zone)})`;
}

/** What a window in effect holds, until when, and why. */
export function describeWindow(window: StoredMaintenanceWindow, nowMs: number): string {
  const what = window.connectionId === null ? 'every rule' : `${window.connectionType === 'jira' ? 'Jira' : 'Freshworks'} connection "${window.connectionName}"`;
  const end = zonedText(new Date(window.endsAt), window.timezone);
  const until = windowState(window, nowMs) === 'AWAITING_RESUME' ? `was planned until ${end} and waits for an operator to resume sync`
    : window.resumeMode === 'MANUAL' ? `is planned until ${end} and then waits for an operator to resume sync` : `holds sync until ${end}`;
  return `The maintenance window for ${what} ${until}: ${window.reason}`;
}

/** The windows that have not ended, as the API shows them; with `inEffect` only those that hold sync now. */
export function maintenanceWindows(db: AppDatabase, nowMs: number = Date.now(), inEffect = false): MaintenanceWindow[] {
  const windows = openWindows(db, nowMs).map(window => ({ window, state: windowState(window, nowMs) })).filter(({ state }) => !inEffect || state !== 'UPCOMING');
  if (!windows.length) return [];
  const rules = db.listRuleConnections();
  return windows.map(({ window, state }) => ({
    id: window.id,
    connection: window.connectionId === null ? null : { id: window.connectionId, name: window.connectionName!, type: window.connectionType! },
    startsAt: window.startsAt, endsAt: window.endsAt, timezone: window.timezone,
    startText: zonedText(new Date(window.startsAt), window.timezone), endText: zonedText(new Date(window.endsAt), window.timezone),
    resumeMode: window.resumeMode, reason: window.reason, state,
    endsSoon: state === 'ACTIVE' && Date.parse(window.endsAt) - nowMs <= MAINTENANCE_ENDS_SOON_MS,
    rules: rulesOfWindow(rules, window.connectionId)
  }));
}

/** The rules a window for `connectionId` (null: every rule) holds. */
export function rulesOfWindow(rules: RuleConnections[], connectionId: string | null): MaintenanceWindow['rules'] {
  return rules.filter(rule => connectionId === null || rule.jiraConnectionId === connectionId || rule.freshConnectionId === connectionId)
    .map(({ id, name, enabled }) => ({ id, name, enabled }));
}

/** Why an action that maintenance cannot hold is refused; `action` ends "… before". */
export function maintenanceRefusal(db: AppDatabase, integrationId: string, action: string, nowMs: number = Date.now()): string {
  const hold = maintenanceState(db).paused ? null : maintenanceHoldOf(db, integrationId, nowMs);
  return hold ? `${hold.detail}. End the window or wait for its end before ${action}` : `Sync is paused for maintenance; resume it before ${action}`;
}
