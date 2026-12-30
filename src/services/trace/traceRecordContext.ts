import { QUEUE_PRIORITY, QUEUE_TIERS, deletionJobKey, pollJobKey, resyncJobKey, type AppDatabase, type QueueListRow } from '../../db/database.js';
import { describeWindow, readMaintenance } from '../../db/maintenance.js';
import type { IgnoredRecord, IntegrationRule, LinkRow, LinkSideState, PollingState, QueueJobWait, SyncLink, TraceSummary } from '../../types/index.js';
import { explainWait, queueWaitContext, queueWaitSql, type QueueWaitContext } from '../queue/pendingWait.js';
import type { RateLimitPause } from '../queue/rateLimitPause.js';
import { linkRow, linkSideState } from '../sync/linkRow.js';
import { isWithinSchedule } from '../sync/scheduleHelper.js';
import type { SyncEngine } from '../sync/syncEngine.js';

/**
 * The record context of a debug trace file (Project Pitfalls §48): what the hub holds now about the records a download
 * or export is about, so a file also answers why a record has no trace (never claimed, held by a gate, not due). Reads
 * SQLite and memory only, never a provider, and never writes: links through the `linkRow` / `linkSideState` whitelists
 * (§13), queue jobs with the Queue page's hold SQL and `explainWait` (§46), polling state, the gates the worker and the
 * polling cycle check, ignored records and creation intents. Every lookup is by record, link, job or rule id on an
 * index (§27); lists are capped. An unreadable rule or connection gives its fixed reason (§25). The renderer
 * (`renderRecordContext` in traceExport.ts) formats and sanitizes what this returns.
 */

/** Links, jobs, ignored rows, intents, records and rules one file lists at most, each; the rest is counted. */
export const TRACE_CONTEXT_MAX_ITEMS = 20;

/** What the record context reads besides the database: the same sources as GET /api/queue. */
export interface TraceRecordContextDeps {
  syncEngine: Pick<SyncEngine, 'getClients'>;
  rateLimitPause?: RateLimitPause;
  /** Dedup keys of the jobs the worker runs now. */
  runningKeys?: string[];
  /** Epoch ms; defaults to now. */
  now?: number;
}

/** What a file is about: record references (`P-1`, `#123`), a run id, and the rules of its traces. */
export interface TraceContextScope {
  records: string[];
  runId?: string;
  integrationIds?: string[];
}

/** A list cut at TRACE_CONTEXT_MAX_ITEMS: `more` items were left out. */
export interface Capped<T> {
  items: T[];
  more: number;
}

export interface ContextLink {
  row: LinkRow;
  jira: LinkSideState | null;
  fresh: LinkSideState | null;
}

export interface ContextJob {
  row: QueueListRow;
  tier: string | null;
  /** PENDING jobs only; null when the gates could not be read. */
  wait: QueueJobWait | null;
}

export interface ContextIntent {
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  sourceId: string;
  sourceConnectionId: string;
  integrationId: string;
  createdAt: string;
  state: 'OPEN' | 'RESOLVED' | 'REJECTED';
  /** The marker of an open intent, as GET /api/integrations/:id/creation-intents returns it; null otherwise. */
  marker: string | null;
}

export interface ContextRecord {
  ref: string;
  /** Null: the reference is neither a Jira key nor a Freshworks ticket id. */
  provider: 'JIRA' | 'FRESH' | null;
  links: Capped<ContextLink>;
  jobs: Capped<ContextJob>;
  ignored: Capped<IgnoredRecord>;
  intents: Capped<ContextIntent>;
  /** Lookups that failed, as fixed texts. */
  problems: string[];
}

export interface ContextRule {
  id: string;
  name: string | null;
  /** READABLE, UNREADABLE (its configuration cannot be parsed) or MISSING (no such rule). */
  state: 'READABLE' | 'UNREADABLE' | 'MISSING';
  enabled: boolean | null;
  direction: IntegrationRule['direction'] | null;
  schedule: { allowed: boolean; reason: string | null; nextAvailable: string | null } | null;
  /** The worker's rate-limit gate of the rule's connections now; null when none holds them. */
  rateLimit: { until: string; connections: string[] } | null;
  /** The worker's connection gate: a fixed reason, or null when the rule's clients resolve. */
  connection: string | null;
  polling: Array<{ direction: PollingState['direction']; state: PollingState | null }>;
}

export interface RecordContext {
  readAt: string;
  /** The manual pause and, in words, the maintenance windows in effect. */
  maintenance: { paused: boolean; since: string | null; windows: string[] };
  records: Capped<ContextRecord>;
  /** The queue job of a run id (a queue job id); null when no job has it (a migration item, or a purged job). */
  run: { runId: string; job: ContextJob | null } | null;
  rules: Capped<ContextRule>;
  /** The context could not be read; a fixed text. */
  error?: string;
}

/** The fixed reason of a rule whose configuration cannot be parsed (Project Pitfalls §25). */
export const RULE_UNREADABLE_REASON = 'its stored configuration cannot be parsed (polling and sync skip it)';

function capped<T>(all: T[]): Capped<T> {
  return { items: all.slice(0, TRACE_CONTEXT_MAX_ITEMS), more: Math.max(0, all.length - TRACE_CONTEXT_MAX_ITEMS) };
}

/** A filter's record reference as a provider and id: `#123` a Freshworks ticket, `P-1` a Jira key; null otherwise. */
function parseRecordRef(ref: string): { provider: 'JIRA'; key: string } | { provider: 'FRESH'; id: number } | null {
  const fresh = /^#?(\d{1,15})$/.exec(ref.trim());
  if (fresh) {
    const id = Number(fresh[1]);
    return id > 0 ? { provider: 'FRESH', id } : null;
  }
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(ref.trim()) ? { provider: 'JIRA', key: ref.trim().toUpperCase() } : null;
}

/** The record references of traces (their Jira key and Freshworks ticket), each once, in order. */
export function traceRecordRefs(traces: readonly TraceSummary[]): string[] {
  const refs = new Set<string>();
  for (const trace of traces) {
    if (trace.jiraKey) refs.add(trace.jiraKey);
    if (trace.freshId !== null) refs.add(`#${trace.freshId}`);
  }
  return [...refs];
}

/** The directions a rule polls. */
function pollDirections(direction: IntegrationRule['direction']): Array<PollingState['direction']> {
  return direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [direction];
}

/**
 * Reads the record context of a file about `scope`; null when the scope names no record and no run. Never throws: a
 * failure gives a context with a fixed `error`.
 */
export function readRecordContext(db: AppDatabase, scope: TraceContextScope, deps: TraceRecordContextDeps): RecordContext | null {
  if (scope.records.length === 0 && !scope.runId) return null;
  const now = deps.now ?? Date.now();
  const base: RecordContext = {
    readAt: new Date(now).toISOString(), maintenance: { paused: false, since: null, windows: [] },
    records: { items: [], more: 0 }, run: null, rules: { items: [], more: 0 }
  };
  try {
    const { pause, windows } = readMaintenance(db, now);
    base.maintenance = { paused: pause.paused, since: pause.since, windows: windows.map(window => describeWindow(window, now)) };
    const { rules, invalid } = db.listIntegrations();
    const readable = new Map(rules.map(rule => [rule.id, rule]));
    const unreadable = new Map(invalid.map(rule => [rule.id, rule]));
    const allRuleIds = [...readable.keys(), ...unreadable.keys()];
    const connections = db.getConnectionSummaries();
    const connectionIds = (type: 'jira' | 'fresh') => connections.filter(connection => connection.type === type).map(connection => connection.id);
    // The Queue page's gates, read once the way GET /api/queue reads them (§46).
    let wait: QueueWaitContext | null = null;
    try {
      wait = queueWaitContext({ db, rules, syncEngine: deps.syncEngine, rateLimitPause: deps.rateLimitPause, runningKeys: deps.runningKeys, now });
    } catch { /* the jobs are listed without their holds */ }
    const waitSql = wait ? queueWaitSql(wait) : undefined;
    const toJob = (row: QueueListRow): ContextJob => ({
      row,
      tier: QUEUE_TIERS.find(name => QUEUE_PRIORITY[name] === row.priority) ?? null,
      wait: row.status === 'PENDING' && wait ? explainWait(row, wait) : null
    });
    const ruleIds = new Set<string>();

    const recordRefs = capped([...new Set(scope.records)]);
    base.records.more = recordRefs.more;
    for (const ref of recordRefs.items) {
      const parsed = parseRecordRef(ref);
      const record: ContextRecord = {
        ref, provider: parsed?.provider ?? null,
        links: { items: [], more: 0 }, jobs: { items: [], more: 0 }, ignored: { items: [], more: 0 }, intents: { items: [], more: 0 }, problems: []
      };
      base.records.items.push(record);
      if (!parsed) continue;
      const recordId = parsed.provider === 'JIRA' ? parsed.key : String(parsed.id);

      // Links: a record is identified within a connection, so each connection of its product is asked (unique index).
      const links: SyncLink[] = [];
      for (const connectionId of connectionIds(parsed.provider === 'JIRA' ? 'jira' : 'fresh')) {
        try {
          const link = parsed.provider === 'JIRA' ? db.getSyncLinkByJiraKey(connectionId, parsed.key) : db.getSyncLinkByFreshId(connectionId, parsed.id);
          if (link && !links.some(known => known.id === link.id)) links.push(link);
        } catch { if (!record.problems.includes('a link cannot be read')) record.problems.push('a link cannot be read'); }
      }
      const linkItems: ContextLink[] = [];
      for (const link of links) {
        ruleIds.add(link.integrationId);
        try {
          const rule = readable.get(link.integrationId) ?? null;
          const effects = db.listSideEffectIntents(link.integrationId).filter(effect => effect.linkId === link.id);
          linkItems.push({ row: linkRow(link, rule, null, null, effects), jira: linkSideState(link.metadata?.jiraSnapshot), fresh: linkSideState(link.metadata?.freshSnapshot) });
        } catch { if (!record.problems.includes('a link cannot be read')) record.problems.push('a link cannot be read'); }
      }
      record.links = capped(linkItems);

      // Jobs: the record's polling job under every rule, and the resync and deletion policy jobs of its links (dedup keys). Manual sync jobs
      // carry no dedup key and are not found here.
      try {
        const entity = parsed.provider === 'JIRA' ? parsed.key : parsed.id;
        const direction = parsed.provider === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
        const dedupKeys = [...allRuleIds.map(id => pollJobKey(id, direction, entity)), ...links.flatMap(link => [resyncJobKey(link.integrationId, link.id), deletionJobKey(link.integrationId, link.id)])];
        const { jobs, total } = db.listQueueJobsByKeys({ dedupKeys, ids: [] }, TRACE_CONTEXT_MAX_ITEMS, waitSql);
        record.jobs = { items: jobs.map(toJob), more: Math.max(0, total - jobs.length) };
        for (const job of jobs) if (job.integrationId) ruleIds.add(job.integrationId);
      } catch { record.problems.push('queue jobs cannot be read'); }

      // Ignored records: one unique-index lookup per rule.
      const ignored: IgnoredRecord[] = [];
      for (const integrationId of allRuleIds) {
        try {
          const row = db.getIgnoredRecord(integrationId, parsed.provider, recordId);
          if (row) { ignored.push(row); ruleIds.add(integrationId); }
        } catch { if (!record.problems.includes('ignored records cannot be read')) record.problems.push('ignored records cannot be read'); }
      }
      record.ignored = capped(ignored);

      // Creation intents of the record as a source: one primary-key lookup per connection of its product.
      const intents: ContextIntent[] = [];
      const intentDirection = parsed.provider === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
      for (const connectionId of connectionIds(parsed.provider === 'JIRA' ? 'jira' : 'fresh')) {
        try {
          const intent = db.getCreationIntent(intentDirection, recordId, connectionId);
          if (!intent) continue;
          const state = intent.rejected ? 'REJECTED' : intent.remoteResult ? 'RESOLVED' : 'OPEN';
          intents.push({ direction: intent.direction, sourceId: intent.sourceId, sourceConnectionId: intent.sourceConnectionId, integrationId: intent.integrationId,
            createdAt: intent.createdAt, state, marker: state === 'OPEN' ? intent.marker : null });
          ruleIds.add(intent.integrationId);
        } catch { if (!record.problems.includes('a creation intent cannot be read')) record.problems.push('a creation intent cannot be read'); }
      }
      record.intents = capped(intents);

      // The rules that could discover the record, so an unlinked record without a job still shows their polling and gates.
      for (const rule of rules) {
        if (parsed.provider === 'JIRA'
          ? rule.direction !== 'FRESH_TO_JIRA' && rule.jiraProjectKey.toUpperCase() === parsed.key.replace(/-\d+$/, '')
          : rule.direction !== 'JIRA_TO_FRESH') ruleIds.add(rule.id);
      }
    }

    if (scope.runId) {
      base.run = { runId: scope.runId, job: null };
      try {
        const { jobs } = db.listQueueJobsByKeys({ dedupKeys: [], ids: [scope.runId] }, 1, waitSql);
        if (jobs[0]) {
          base.run.job = toJob(jobs[0]);
          if (jobs[0].integrationId) ruleIds.add(jobs[0].integrationId);
        }
      } catch { /* listed as no job */ }
    }
    for (const id of scope.integrationIds ?? []) ruleIds.add(id);

    let pollingStates: PollingState[] = [];
    try { pollingStates = db.getPollingStates(); } catch { /* no polling state is shown */ }
    const stateOf = (integrationId: string, direction: PollingState['direction']) =>
      pollingStates.find(state => state.integrationId === integrationId && state.direction === direction) ?? null;
    const ruleList = capped([...ruleIds]);
    base.rules.more = ruleList.more;
    for (const id of ruleList.items) {
      const rule = readable.get(id);
      if (rule) {
        let schedule: ContextRule['schedule'] = null;
        try {
          const check = isWithinSchedule(rule, new Date(now));
          schedule = { allowed: check.allowed, reason: check.reason ?? null, nextAvailable: check.nextAvailable ? check.nextAvailable.toISOString() : null };
        } catch { /* shown as unknown */ }
        const gates = wait?.rules.get(id);
        base.rules.items.push({
          id, name: rule.name, state: 'READABLE', enabled: rule.enabled, direction: rule.direction, schedule,
          rateLimit: gates?.rateLimit ? { until: new Date(gates.rateLimit.until).toISOString(), connections: gates.rateLimit.connections } : null,
          connection: gates?.connection?.reason ?? null,
          polling: pollDirections(rule.direction).map(direction => ({ direction, state: stateOf(id, direction) }))
        });
        continue;
      }
      const broken = unreadable.get(id);
      base.rules.items.push({
        id, name: broken?.name ?? null, state: broken ? 'UNREADABLE' : 'MISSING', enabled: broken ? broken.enabled : null, direction: null,
        schedule: null, rateLimit: null, connection: null,
        polling: (['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const).map(direction => ({ direction, state: stateOf(id, direction) })).filter(entry => entry.state !== null)
      });
    }
    return base;
  } catch {
    return { ...base, error: 'the record context could not be read' };
  }
}
