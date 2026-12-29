import type { AppDatabase, IntegrationRevisionRecord, UnreadableConnection } from '../../db/database.js';
import type { TraceListFilters, TraceStore } from '../../db/traceStore.js';
import type { Connection, LinkSideState, TraceLine, TraceSummary } from '../../types/index.js';
import { redactError } from '../http/logSafety.js';
import {
  RULE_UNREADABLE_REASON, readRecordContext, traceRecordRefs,
  type Capped, type ContextJob, type RecordContext, type TraceContextScope, type TraceRecordContextDeps
} from './traceRecordContext.js';
import { sanitizeTraceText, sanitizeTraceValue } from './traceSanitize.js';

/**
 * The debug trace file (Project Pitfalls §48): plain text a person reads or attaches to a bug report. The renderers
 * (`renderHeader`, `renderTrace`, `renderConnection`, `renderRuleContext`, `renderRecordContext`, `renderFooter`) are
 * pure: they only format what they are given. `traceFileContext` and `exportTraces` read the rules, revisions and
 * connections the traces refer to, and `readRecordContext` (traceRecordContext.ts) what the hub holds now about the
 * records of a file filtered by record or run. Nothing here writes, and the connection lines are an allowlist of
 * non-secret fields (never the config object, never a token, API key or credential e-mail).
 */

/** Traces one export file contains at most; the footer then says `# truncated`. */
export const TRACE_EXPORT_MAX_TRACES = 5_000;
/** Raw (uncompressed) trace body bytes one export file contains at most. */
export const TRACE_EXPORT_MAX_RAW_BYTES = 200 * 1024 * 1024;
const EXPORT_PAGE = 200;
const NOT_SHOWN_AFTER_TRACE = 'not shown (recorded after the trace; the database may have been restored)';

/**
 * One line of text from the database or the request (a rule or connection name, a reason, a filter value): line breaks
 * and other control characters become a space, and credentials are removed (`sanitizeTraceText`). The traces' own
 * lines come sanitized from `TraceStore.get`.
 */
function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return sanitizeTraceText(text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim());
}

function orDash(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}

/** `YYYY-MM-DD HH:MM:SS` (SQLite `datetime('now')`, UTC) or an ISO string as epoch ms; NaN when it is neither. */
function revisionTimeMs(createdAt: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(createdAt) ? `${createdAt.replace(' ', 'T')}Z` : createdAt);
}

function isoOrDash(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '-';
}

/** The first two lines of the file. `filter` lists the filters that were applied (undefined values are left out). */
export function renderHeader(info: { version: string; build: string | null; exportedAt: Date; filter: Record<string, string | number | boolean | undefined> }): string {
  const filter = Object.entries(info.filter).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${oneLine(String(value))}`);
  return `# Sync Hub debug traces — Sync Hub ${info.version} (${info.build ?? 'no build'}), exported ${info.exportedAt.toISOString()}\n`
    + `# filter: ${filter.length ? filter.join(' ') : 'none'}\n`;
}

/** The `==== TRACE` line of one trace. `integrationName` is the rule's current name when the API added it. */
export function renderTraceHeader(trace: TraceSummary): string {
  const repeats = trace.repeatCount > 1 ? ` | ×${trace.repeatCount} repeats` : '';
  const reason = trace.reason ? `: ${oneLine(trace.reason)}` : '';
  return `==== TRACE ${trace.id} | ${trace.kind} ${orDash(trace.triggerSource)} | rule ${orDash(trace.integrationName ? oneLine(trace.integrationName) : null)} (${orDash(trace.integrationId)})`
    + ` | ${orDash(trace.direction)} | ${orDash(trace.jiraKey)} → #${orDash(trace.freshId)}`
    + ` | attempt ${orDash(trace.attempt)} (queue ${orDash(trace.jobAttempt)}) | ${trace.startedAt} | ${orDash(trace.durationMs)} ms | ${trace.outcome}${reason}${repeats}`;
}

/** One line of a trace, plus a second line with its data when it has some. */
export function renderTraceLine(trace: TraceSummary, line: TraceLine): string {
  const who = `${trace.runId ?? trace.id.slice(0, 8)}#${orDash(trace.attempt)}`;
  const msg = String(line.msg ?? '').replace(/\r\n|\r|\n/g, '\\n');
  let text = `[${line.level}] ${isoOrDash(line.t)} - [${who}] ${msg}\n`;
  if (line.data !== undefined) {
    let json: string | undefined;
    try { json = JSON.stringify(line.data); } catch { json = '"[data could not be rendered]"'; }
    if (json !== undefined) text += `\t(JSON) ${json}\n`;
  }
  return text;
}

/** One trace: its `==== TRACE` line and all its lines. */
export function renderTrace(trace: TraceSummary, lines: TraceLine[]): string {
  return `${renderTraceHeader(trace)}\n${lines.map(line => renderTraceLine(trace, line)).join('')}`;
}

/** The last line: how many traces the file holds and how they ended. */
export function renderFooter(count: number, outcomes: ReadonlyMap<string, number>): string {
  const list = [...outcomes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([outcome, n]) => `${outcome}=${n}`);
  return `# end: ${count} traces; outcomes: ${list.length ? list.join(', ') : 'none'}\n`;
}

/** The `# truncated` line of a file that stopped at a cap. */
export function renderTruncated(reason: string): string {
  return `# truncated: ${reason}\n`;
}

/** One connection as a comment line: an allowlist of non-secret fields; an unreadable one only its fixed reason. */
export function renderConnection(connection: Connection | UnreadableConnection): string {
  if ('unreadable' in connection) {
    return `# connection ${connection.id} | ${oneLine(connection.name)} | ${connection.type} | unreadable: ${oneLine(connection.unreadable.message)}\n`;
  }
  const parts = [`# connection ${connection.id}`, oneLine(connection.name), connection.type];
  if (connection.type === 'jira') {
    const { baseUrl, serviceAccountId, cloudId } = connection.config;
    parts.push('jira', siteOf(baseUrl), `apiGateway=${Boolean(cloudId)}`);
    if (serviceAccountId) parts.push(`serviceAccountId=${oneLine(String(serviceAccountId))}`);
  } else {
    const { platform, domain, serviceAgentId } = connection.config;
    parts.push(oneLine(String(platform)), oneLine(String(domain)), 'apiGateway=false');
    if (serviceAgentId !== undefined && serviceAgentId !== null) parts.push(`serviceAgentId=${oneLine(String(serviceAgentId))}`);
  }
  return `${parts.join(' | ')}\n`;
}

/** Site of a Jira base URL without credentials, query or fragment. */
function siteOf(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return '-';
  }
}

/** What the file says about one rule version used by the exported traces. */
export interface RuleContextEntry {
  integrationId: string;
  /** Null: the trace recorded no version; only the rule's current name is shown. */
  version: number | null;
  /** The current name of the rule; null when it is gone or unreadable. */
  currentName: string | null;
  /** The stored revision; null when there is none. */
  revision: IntegrationRevisionRecord | null;
  /** Start of the earliest exported trace that used this version (epoch ms). */
  earliestStartMs: number;
}

/** The rule context of one rule version: its snapshot when the revision predates the traces, else why it is not shown. */
export function renderRuleContext(entry: RuleContextEntry): string {
  if (entry.version === null) return `# ---- rule ${orDash(entry.currentName ? oneLine(entry.currentName) : null)} (${entry.integrationId})\n`;
  const { revision } = entry;
  if (!revision) return `# ---- rule ${entry.integrationId} revision ${entry.version}: not shown (no such revision)\n`;
  const createdMs = revisionTimeMs(revision.createdAt);
  if (!Number.isFinite(createdMs) || createdMs > entry.earliestStartMs) {
    return `# ---- rule ${entry.integrationId} revision ${entry.version}: ${NOT_SHOWN_AFTER_TRACE}\n`;
  }
  const name = revision.snapshot?.name ?? entry.currentName;
  const head = `# ---- rule ${orDash(name ? oneLine(name) : null)} (${entry.integrationId}) revision ${entry.version}\n`;
  if (!revision.snapshot) return `${head}# the snapshot of this revision cannot be read\n`;
  // Structurally: a template may hold a signed URL or a pasted credential (rule snapshots hold no stored secret, §40).
  return `${head}# ${JSON.stringify(sanitizeTraceValue(revision.snapshot))}\n`;
}

/** `… N more <what>` for a capped list, or nothing. */
function moreLine(indent: string, list: Capped<unknown>, what: string): string {
  return list.more > 0 ? `#${indent}… ${list.more} more ${what}\n` : '';
}

/** The whitelisted last synced state of one side of a link (`linkSideState`). */
function sideState(side: LinkSideState): string {
  return (['status', 'statusCategory', 'priority', 'assignee', 'updatedAt'] as const)
    .map(key => `${key}=${oneLine(orDash(side[key]))}`).join(' ');
}

/** One queue job of the record context, with its hold explanation (`explainWait`) when it is PENDING. */
function renderContextJob(indent: string, job: ContextJob): string {
  const { row } = job;
  const parts = [`#${indent}job ${oneLine(row.id)}`, oneLine(row.type), oneLine(row.status), `tier ${orDash(job.tier)}`,
    `rule ${oneLine(orDash(row.integrationId))}`, `attempts ${row.attempts}/${row.maxAttempts}${row.retryBudget !== null ? ` (retry budget ${row.retryBudget})` : ''}`,
    `scheduled ${oneLine(orDash(row.scheduledAt))}${row.scheduledBy ? ` by ${oneLine(row.scheduledBy)}` : ''}`, `updated ${oneLine(orDash(row.updatedAt))}`];
  if (row.deferralReason) parts.push(`last deferral: ${oneLine(redactError(row.deferralReason) ?? '')}${row.deferredAt ? ` at ${oneLine(row.deferredAt)}` : ''}`);
  if (row.lastError) parts.push(`last error: ${oneLine(redactError(row.lastError) ?? '')}`);
  let text = `${parts.join(' | ')}\n`;
  if (row.status === 'PENDING') {
    if (!job.wait) return `${text}#${indent}  waits: unknown (the gates could not be read)\n`;
    const { holds, ready, notBefore, nextWindow } = job.wait;
    const held = holds.map(hold => `${hold.kind} until ${hold.until ? oneLine(hold.until) : 'its condition ends'}${hold.detail ? ` (${oneLine(hold.detail)})` : ''}`);
    text += `#${indent}  waits: ${ready ? 'ready (due; waits for a free worker slot and its turn)' : held.length ? held.join('; ') : 'not due yet'}`
      + ` | not before ${notBefore ? oneLine(notBefore) : 'unknown'}${nextWindow ? ' (the next working window)' : ''}\n`;
  }
  return text;
}

/**
 * The `# context` block of a file filtered by record or run: per record its links (the `linkRow` whitelist and
 * `linkSideState` per side), queue jobs with their holds, ignored rows and creation intents; the run's queue job; per
 * rule its gates and polling state; the maintenance pause and windows. Every text is one sanitized line.
 */
export function renderRecordContext(context: RecordContext): string {
  let text = `# context (read-only; read ${context.readAt}): what the hub holds now about the records of this file\n`;
  if (context.error) return `${text}# ${oneLine(context.error)}\n`;
  text += `# maintenance pause: ${context.maintenance.paused ? `on${context.maintenance.since ? ` since ${oneLine(context.maintenance.since)}` : ''} (the worker claims nothing, polling reads nothing)` : 'off'}\n`;
  for (const window of context.maintenance.windows) text += `# maintenance window in effect: ${oneLine(window)}\n`;
  for (const record of context.records.items) {
    text += `# record ${oneLine(record.ref)}\n`;
    if (!record.provider) { text += '#   not a Jira key or Freshworks ticket id: nothing to look up\n'; continue; }
    if (!record.links.items.length) text += '#   no link\n';
    for (const { row, jira, fresh } of record.links.items) {
      const pending = row.pending.map(item => item.kind === 'SIDE_EFFECT' ? `SIDE_EFFECT ${oneLine(item.effect)} since ${oneLine(orDash(item.since))}`
        : item.kind === 'CREATION_RECOVERY' ? `CREATION_RECOVERY ${item.direction}` : item.kind === 'MARKER_CLEANUP' ? `MARKER_CLEANUP ${item.target}`
          : item.kind === 'JIRA_FIELDS' ? `JIRA_FIELDS ${oneLine(item.fields.join(', '))}` : item.kind);
      text += `#   link ${oneLine(row.id)} | rule ${oneLine(orDash(row.integrationName))} (${oneLine(row.integrationId)}) | ${oneLine(row.jiraIssueKey)} ↔ #${row.freshTicketId}`
        + ` | state ${row.state} | last synced ${oneLine(orDash(row.lastSyncedAt))} | pending: ${pending.length ? pending.join(', ') : 'none'}`
        + ` | missing remote: ${row.missingRemote ? `since ${oneLine(orDash(row.missingRemote.since))}: ${oneLine(row.missingRemote.error)}` : 'no'}\n`;
      text += `#     jira (last synced): ${jira ? sideState(jira) : 'no snapshot'}\n`;
      text += `#     fresh (last synced): ${fresh ? sideState(fresh) : 'no snapshot'}\n`;
    }
    text += moreLine('   ', record.links, 'links');
    if (!record.jobs.items.length) text += '#   no queue job (polling and resync jobs; manual sync jobs carry no record key and are not listed)\n';
    for (const job of record.jobs.items) text += renderContextJob('   ', job);
    text += moreLine('   ', record.jobs, 'queue jobs');
    for (const row of record.ignored.items) {
      text += `#   ignored under rule ${oneLine(row.integrationId)} | ${row.provider} ${oneLine(row.recordId)} | connection ${oneLine(row.connectionId)}`
        + ` | counterpart ${oneLine(orDash(row.counterpart))} | reason ${oneLine(orDash(row.reason))} | since ${oneLine(row.createdAt)}\n`;
    }
    text += moreLine('   ', record.ignored, 'ignored rows');
    for (const intent of record.intents.items) {
      text += `#   creation intent ${intent.direction} ${oneLine(intent.sourceId)} | rule ${oneLine(intent.integrationId)} | connection ${oneLine(intent.sourceConnectionId)}`
        + ` | ${intent.state}${intent.marker ? ` | marker ${oneLine(intent.marker)}` : ''} | since ${oneLine(intent.createdAt)}\n`;
    }
    text += moreLine('   ', record.intents, 'creation intents');
    for (const problem of record.problems) text += `#   ${oneLine(problem)}\n`;
  }
  text += moreLine('', context.records, 'records');
  if (context.run) {
    text += `# run ${oneLine(context.run.runId)}: ${context.run.job ? 'its queue job' : 'no queue job has this id (a migration item, or a job already purged)'}\n`;
    if (context.run.job) text += renderContextJob('   ', context.run.job);
  }
  for (const rule of context.rules.items) {
    if (rule.state === 'MISSING') { text += `# rule ${oneLine(rule.id)}: no such rule\n`; continue; }
    const head = `# rule ${oneLine(orDash(rule.name))} (${oneLine(rule.id)})`;
    if (rule.state === 'UNREADABLE') {
      text += `${head} | ${rule.enabled ? 'enabled' : 'disabled'} | unreadable: ${RULE_UNREADABLE_REASON}\n`;
    } else {
      const schedule = !rule.schedule ? 'unknown' : rule.schedule.allowed ? 'open'
        : `closed (${oneLine(orDash(rule.schedule.reason))})${rule.schedule.nextAvailable ? `, opens ${oneLine(rule.schedule.nextAvailable)}` : ''}`;
      const rateLimit = rule.rateLimit ? `until ${oneLine(rule.rateLimit.until)} (${oneLine(rule.rateLimit.connections.join(', '))})` : 'none';
      text += `${head} | ${rule.enabled ? 'enabled' : 'disabled'} | ${orDash(rule.direction)} | schedule: ${schedule} | rate limit: ${rateLimit}`
        + ` | connections: ${rule.connection ? oneLine(rule.connection) : 'usable'}\n`;
    }
    for (const { direction, state } of rule.polling) {
      text += state
        ? `#   polling ${direction} | cursor ${oneLine(state.cursor)} | next run ${oneLine(state.nextRunAt)} | last scan ${oneLine(orDash(state.lastScan))}`
          + ` | last completed ${oneLine(orDash(state.lastCompletedAt))} | last error: ${state.lastError ? oneLine(redactError(state.lastError) ?? '') : 'none'}\n`
        : `#   polling ${direction}: no polling state (never polled)\n`;
    }
  }
  return text + moreLine('', context.rules, 'rules');
}

/** Resolves rule names for a request, once per rule; null when the rule is gone or cannot be read (Pitfalls §25). */
export function integrationNamer(db: AppDatabase): (integrationId: string | null) => string | null {
  const cache = new Map<string, string | null>();
  return integrationId => {
    if (integrationId === null) return null;
    if (!cache.has(integrationId)) {
      try { cache.set(integrationId, db.getIntegration(integrationId)?.name ?? null); } catch { cache.set(integrationId, null); }
    }
    return cache.get(integrationId) ?? null;
  };
}

/**
 * The comment block before the traces: per (rule, version) the revision snapshot or why it is not shown, then the
 * connections those rules use. Reads the database; a rule or connection that cannot be read is skipped, never fatal.
 */
export function traceFileContext(db: AppDatabase, traces: readonly TraceSummary[]): string {
  const groups = new Map<string, RuleContextEntry>();
  const namer = integrationNamer(db);
  for (const trace of traces) {
    if (!trace.integrationId) continue;
    const key = `${trace.integrationId}\u0000${trace.ruleVersion ?? ''}`;
    const start = Date.parse(trace.startedAt);
    const existing = groups.get(key);
    if (existing) {
      if (start < existing.earliestStartMs) existing.earliestStartMs = start;
      continue;
    }
    let revision: IntegrationRevisionRecord | null = null;
    if (trace.ruleVersion !== null) {
      try { revision = db.getIntegrationRevision(trace.integrationId, trace.ruleVersion); } catch { revision = null; }
    }
    groups.set(key, { integrationId: trace.integrationId, version: trace.ruleVersion, currentName: namer(trace.integrationId), revision, earliestStartMs: start });
  }
  if (groups.size === 0) return '';
  let text = '';
  const connectionIds = new Set<string>();
  for (const entry of groups.values()) {
    text += renderRuleContext(entry);
    try {
      const rule = db.getIntegration(entry.integrationId);
      if (rule?.jiraConnectionId) connectionIds.add(rule.jiraConnectionId);
      if (rule?.freshConnectionId) connectionIds.add(rule.freshConnectionId);
    } catch { /* an unreadable rule row: its connections are not listed */ }
    const snapshot = entry.revision?.snapshot;
    if (snapshot?.jiraConnectionId) connectionIds.add(snapshot.jiraConnectionId);
    if (snapshot?.freshConnectionId) connectionIds.add(snapshot.freshConnectionId);
  }
  if (connectionIds.size > 0) {
    let connections: Array<Connection | UnreadableConnection> = [];
    try { connections = db.listConnections(); } catch { /* connections cannot be listed: none are shown */ }
    for (const connection of connections) if (connectionIds.has(connection.id)) text += renderConnection(connection);
  }
  return text;
}

/** The record context block of `scope`, or '' when the scope names no record and no run. */
function recordContextText(db: AppDatabase, scope: TraceContextScope, deps: TraceRecordContextDeps): string {
  const context = readRecordContext(db, scope, deps);
  return context ? renderRecordContext(context) : '';
}

/**
 * A whole file for traces already read: header, context, the traces and the footer. With `recordContext`, the
 * `# context` block of the traces' records and runs follows the rule and connection context.
 */
export function renderTraceFile(db: AppDatabase, entries: ReadonlyArray<{ trace: TraceSummary; lines: TraceLine[] }>,
  info: { version: string; build: string | null; exportedAt?: Date; filter: Record<string, string | number | boolean | undefined> },
  recordContext?: TraceRecordContextDeps): string {
  const outcomes = new Map<string, number>();
  const traces = entries.map(entry => entry.trace);
  let text = renderHeader({ ...info, exportedAt: info.exportedAt ?? new Date() });
  text += traceFileContext(db, traces);
  if (recordContext) {
    const runIds = [...new Set(traces.map(trace => trace.runId).filter((id): id is string => id !== null))];
    text += recordContextText(db, {
      records: traceRecordRefs(traces), runId: runIds.length === 1 ? runIds[0] : undefined,
      integrationIds: [...new Set(traces.map(trace => trace.integrationId).filter((id): id is string => id !== null))]
    }, recordContext);
  }
  for (const { trace, lines } of entries) {
    text += renderTrace(trace, lines);
    outcomes.set(trace.outcome, (outcomes.get(trace.outcome) ?? 0) + 1);
  }
  return text + renderFooter(entries.length, outcomes);
}

/**
 * Body of GET /api/traces/export as chunks. Pages through `store.list` (200 traces at a time, following `nextCursor`
 * and yielding the event loop between pages) to find the traces, writes the header and rule and connection context,
 * then reads each body with `store.get` so a large export is never held in memory. Stops at `maxTraces` traces or
 * `maxRawBytes` of raw trace body and says so in the footer. Newest trace first, like the list. With
 * `options.recordContext`, an export filtered by `record` or `runId` has the `# context` block of that record (and of
 * the run's records and queue job) after the rule and connection context, also when no trace matched.
 */
export async function* exportTraces(db: AppDatabase, store: TraceStore, filters: TraceListFilters,
  info: { version: string; build: string | null; filter: Record<string, string | number | boolean | undefined> },
  options: { maxTraces?: number; maxRawBytes?: number; recordContext?: TraceRecordContextDeps } = {}): AsyncGenerator<string> {
  const maxTraces = options.maxTraces ?? TRACE_EXPORT_MAX_TRACES;
  const maxRawBytes = options.maxRawBytes ?? TRACE_EXPORT_MAX_RAW_BYTES;
  const namer = integrationNamer(db);
  const found: TraceSummary[] = [];
  let truncated: string | null = null;
  let rawBytes = 0;
  let cursor: string | undefined;
  collect: for (;;) {
    const page = store.list(filters, { cursor, limit: EXPORT_PAGE });
    for (const trace of page.traces) {
      if (found.length >= maxTraces) { truncated = `stopped after ${maxTraces} traces (the limit of one export); narrow the filter or export a shorter period`; break collect; }
      if (found.length > 0 && rawBytes + trace.rawBytes > maxRawBytes) {
        truncated = `stopped after ${found.length} traces (the limit of ${Math.floor(maxRawBytes / (1024 * 1024))} MB of trace text in one export); narrow the filter or export a shorter period`;
        break collect;
      }
      rawBytes += trace.rawBytes;
      found.push({ ...trace, integrationName: namer(trace.integrationId) });
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  yield renderHeader({ ...info, exportedAt: new Date() });
  const context = traceFileContext(db, found);
  if (context) yield context;
  if (options.recordContext && (filters.record !== undefined || filters.runId !== undefined)) {
    const records = [...(filters.record !== undefined ? [filters.record] : []), ...(filters.runId !== undefined ? traceRecordRefs(found) : [])];
    const block = recordContextText(db, {
      records, runId: filters.runId,
      integrationIds: [...new Set([filters.integrationId, ...(filters.runId !== undefined ? found.map(trace => trace.integrationId) : [])]
        .filter((id): id is string => typeof id === 'string'))]
    }, options.recordContext);
    if (block) yield block;
  }
  const outcomes = new Map<string, number>();
  let written = 0;
  for (const summary of found) {
    // Gone since the listing (purged): the file just has no such trace.
    const detail = store.get(summary.id);
    if (!detail) continue;
    yield renderTrace(summary, detail.lines);
    outcomes.set(summary.outcome, (outcomes.get(summary.outcome) ?? 0) + 1);
    written++;
    if (written % 20 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (truncated) yield renderTruncated(truncated);
  yield renderFooter(written, outcomes);
}
