import type { AppDatabase, QueueListRow, QueueWaitSql, RuleConnections } from '../../db/database.js';
import { readMaintenance, type Maintenance } from '../../db/maintenance.js';
import type { IntegrationRule, QueueJobHold, QueueJobWait } from '../../types/index.js';
import { isWithinSchedule } from '../sync/scheduleHelper.js';
import type { SyncEngine } from '../sync/syncEngine.js';
import { rateLimitedConnectionIds, ruleConnectionProblem } from './queueGates.js';
import type { RateLimitPause } from './rateLimitPause.js';

/** The gates of one readable rule, read once per listing. */
interface RuleGates {
  rule: IntegrationRule;
  /** An enabled rule outside its operating schedule now: the first instant it allows sync, and the schedule's reason. */
  schedule: { next: number; reason: string } | null;
  /** The latest end of its connections' rate-limit pauses (the worker defers to it), and those connections' names. */
  rateLimit: { until: number; connections: string[] } | null;
  connection: { reason: string; fix: 'RULE' | 'CONNECTIONS' } | null;
}

/** Everything that may hold a PENDING job, read once per Queue listing. */
export interface QueueWaitContext {
  /** Epoch ms. */
  now: number;
  maintenance: Maintenance;
  /** The rules maintenance holds, also those that cannot be read. */
  maintenanceRules: Map<string, RuleConnections>;
  rules: Map<string, RuleGates>;
  /** Dedup keys of the jobs the worker runs now. */
  runningKeys: string[];
}

/**
 * Reads the queue worker's gates once (Project Pitfalls §46): maintenance (the pause and the windows), and per readable rule its operating
 * schedule (`isWithinSchedule`, enabled rules only: the handler skips a disabled rule's job before the schedule), its
 * sites' rate-limit pauses and its connections, through the same predicates as the worker (queueGates.ts). Reads SQLite
 * and memory only, never a provider.
 */
export function queueWaitContext(deps: {
  db: AppDatabase;
  rules: IntegrationRule[];
  syncEngine: Pick<SyncEngine, 'getClients'>;
  rateLimitPause?: RateLimitPause;
  runningKeys?: string[];
  now: number;
}): QueueWaitContext {
  const { db, syncEngine, rateLimitPause: pause, now } = deps;
  const names = new Map(db.getConnectionSummaries().map(connection => [connection.id, connection.name]));
  const rules = new Map<string, RuleGates>();
  for (const rule of deps.rules) {
    let schedule: RuleGates['schedule'] = null;
    if (rule.enabled) {
      const check = isWithinSchedule(rule, new Date(now));
      if (!check.allowed && check.nextAvailable) schedule = { next: check.nextAvailable.getTime(), reason: check.reason ?? 'Outside schedule' };
    }
    // The connection check first, as in the worker: resolving the clients registers the connections with their site's
    // rate-limit bucket, which the rate-limit check then reads.
    let connection: RuleGates['connection'] = null;
    try {
      const reason = ruleConnectionProblem(syncEngine, rule);
      if (reason) connection = { reason, fix: rule.jiraConnectionId && rule.freshConnectionId ? 'CONNECTIONS' : 'RULE' };
    } catch {
      // The worker takes the retry path on any other failure, so the job's own error will say what is wrong.
    }
    const held = pause ? rateLimitedConnectionIds(pause, rule) : [];
    const rateLimit = pause && held.length
      ? { until: Math.max(...held.map(id => pause.until(id))), connections: held.map(id => names.get(id) ?? id) } : null;
    rules.set(rule.id, { rule, schedule, rateLimit, connection });
  }
  const maintenance = readMaintenance(db, now);
  const held = maintenance.holdsAll || maintenance.windows.length ? db.listRuleConnections().filter(maintenance.holds) : [];
  return { now, maintenance, maintenanceRules: new Map(held.map(rule => [rule.id, rule])), rules, runningKeys: deps.runningKeys ?? [] };
}

/** The context as the parameters of listQueueJobs' hold SQL. */
export function queueWaitSql(context: QueueWaitContext): QueueWaitSql {
  const ids = (has: (gates: RuleGates) => boolean) => [...context.rules].filter(([, gates]) => has(gates)).map(([id]) => id);
  return {
    now: new Date(context.now).toISOString(),
    paused: context.maintenance.holdsAll,
    maintenanceRules: [...context.maintenanceRules.keys()],
    scheduleRules: ids(gates => gates.rule.enabled),
    scheduleClosed: ids(gates => gates.schedule !== null),
    rateLimited: ids(gates => gates.rateLimit !== null),
    connectionDown: ids(gates => gates.connection !== null),
    runningKeys: context.runningKeys
  };
}

/** Epoch ms of a stored time: ISO 8601, or SQLite UTC text without a zone (NaN when neither). */
function timeOf(value: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value);
}

/**
 * Explains a PENDING row listed with `queueWaitSql(context)`. Which holds apply comes from the row's SQL flags, the same
 * SQL as the `hold` filter; this adds when each ends: a stored hold at `scheduled_at`, a live one when its gate does. The
 * maintenance pause, a window an operator has to end, an unusable connection and a running job of the same record have no
 * known end, and leave `notBefore` null. Otherwise `notBefore` is the latest end, moved to the rule's next working window when the schedule applies and is
 * closed then. It is the earliest the worker may claim the job, never a promised start.
 */
export function explainWait(row: QueueListRow, context: QueueWaitContext): QueueJobWait {
  const flags = row.holds ?? { live: [], stored: [], ready: false, scheduleApplies: false };
  const live = new Set<string>(flags.live);
  const stored = new Set<string>(flags.stored);
  const gates = row.integrationId ? context.rules.get(row.integrationId) : undefined;
  const scheduledAt = timeOf(row.scheduledAt);
  /** The latest of a hold's known ends (its gate's, and `scheduled_at` when it set that); null when none is known. */
  const until = (kind: string, gateEnd?: number): string | null => {
    const ends = [gateEnd, stored.has(kind) ? scheduledAt : undefined].filter((end): end is number => Number.isFinite(end));
    return ends.length ? new Date(Math.max(...ends)).toISOString() : null;
  };

  const holds: QueueJobHold[] = [];
  if (live.has('MAINTENANCE')) {
    // A job whose rule is gone is held by the maintenance of every rule only.
    const hold = context.maintenance.holdOf(context.maintenanceRules.get(row.integrationId ?? '') ?? null);
    holds.push({ kind: 'MAINTENANCE', until: hold?.until ?? null, ...(hold ? { detail: hold.detail } : {}), fix: 'SETTINGS' });
  }
  if (live.has('CONNECTION')) {
    const connection = gates?.connection;
    holds.push({ kind: 'CONNECTION', until: null, ...(connection ? { detail: connection.reason, fix: connection.fix } : {}) });
  } else if (stored.has('CONNECTION')) {
    holds.push({ kind: 'CONNECTION', until: until('CONNECTION') });
  }
  if (live.has('RATE_LIMIT') || stored.has('RATE_LIMIT')) {
    const limit = live.has('RATE_LIMIT') ? gates?.rateLimit : null;
    holds.push({ kind: 'RATE_LIMIT', until: until('RATE_LIMIT', limit?.until), ...(limit ? { detail: limit.connections.join(', ') } : {}) });
  }
  // The handler checks the record's lock before the rule's schedule.
  if (live.has('RECORD_BUSY')) holds.push({ kind: 'RECORD_BUSY', until: null });
  else if (stored.has('RECORD_BUSY')) holds.push({ kind: 'RECORD_BUSY', until: until('RECORD_BUSY') });
  if (live.has('SCHEDULE') || stored.has('SCHEDULE')) {
    const schedule = live.has('SCHEDULE') ? gates?.schedule : null;
    holds.push({ kind: 'SCHEDULE', until: until('SCHEDULE', schedule?.next), ...(schedule ? { detail: schedule.reason } : {}) });
  }
  for (const kind of ['RETRY', 'DELAY'] as const) if (stored.has(kind)) holds.push({ kind, until: until(kind) });

  let notBefore = holds.some(hold => hold.until === null) ? NaN : Math.max(scheduledAt, ...holds.map(hold => Date.parse(hold.until!)));
  let nextWindow = false;
  if (notBefore > context.now && flags.scheduleApplies && gates) {
    const check = isWithinSchedule(gates.rule, new Date(notBefore));
    if (!check.allowed && check.nextAvailable) {
      notBefore = check.nextAvailable.getTime();
      nextWindow = true;
    }
  }
  return { holds, ready: flags.ready, notBefore: Number.isFinite(notBefore) ? new Date(notBefore).toISOString() : null, nextWindow };
}
