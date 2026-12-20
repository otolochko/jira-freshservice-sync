import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TraceKind, TraceLevel, TraceOutcome } from '../../types/index.js';
import { sanitizeTraceData, sanitizeTraceText, type TraceDataCaps } from './traceSanitize.js';

/**
 * Debug traces (Project Pitfalls §48): one trace per execution — a queue job's run of a record, a historical-migration
 * item, a polling cycle — collected in memory through its own AsyncLocalStorage and written to the trace store once,
 * when the execution ends. Independent of `LogRun` (src/db/logRun.ts): entering a log run joins an active one and keeps
 * its direction, so the worker must not open log runs.
 *
 * Node-only: never import this module from code the dashboard bundles (scheduleHelper, fieldMapping, ruleOrganization,
 * types). Tracing never changes or fails an execution: every method catches its own errors.
 */

export interface TraceMeta {
  kind: TraceKind;
  runId?: string;
  jobAttempt?: number;
  integrationId?: string;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  triggerSource?: string;
  jiraKey?: string;
  freshId?: number;
  ruleVersion?: number;
}

/** A finished execution as the store receives it. `body` is the JSON array of its lines, uncompressed. */
export interface FinishedTrace {
  id: string;
  kind: TraceKind;
  runId: string | null;
  attempt: number | null;
  jobAttempt: number | null;
  integrationId: string | null;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' | null;
  triggerSource: string | null;
  jiraKey: string | null;
  freshId: number | null;
  ruleVersion: number | null;
  outcome: TraceOutcome;
  reason: string | null;
  failed: boolean;
  /** Milliseconds since the epoch. */
  startedAt: number;
  durationMs: number;
  lineCount: number;
  droppedLines: number;
  rawBytes: number;
  body: string;
  /** Record references for the record search: Jira keys as they are, Freshworks ticket ids as `#123`. */
  records: string[];
  recordsTruncated: boolean;
  /** Changed nothing and said nothing (no remote write, no WARN or ERROR, not failed): a deferral may repeat it. */
  coalescible: boolean;
}

/** Where finished traces go (the trace store). `write` is synchronous; a throw is caught and reported once. */
export interface TraceSink {
  write(trace: FinishedTrace): void;
}

/** Maps an error that escaped a root execution to its outcome; the default is FAILED with the sanitized message. */
export type TraceErrorClassifier = (error: unknown) => { outcome: TraceOutcome; reason: string };

/** Size budget of one trace (UTF-16 length of the serialized lines, close to bytes for the mostly ASCII content). */
export const TRACE_HEAD_BUDGET = 768 * 1024;
export const TRACE_TAIL_BUDGET = 256 * 1024;
/** WARN and ERROR lines between the head and the tail are kept up to this much more. */
export const TRACE_ALERT_BUDGET = 256 * 1024;
/** One line's serialized data; larger data is replaced by a truncated preview. */
export const TRACE_LINE_DATA_MAX = 64 * 1024;
export const TRACE_MSG_MAX = 4000;
/** Record references indexed per trace (a polling cycle can see many). */
export const TRACE_MAX_RECORDS = 10_000;

/**
 * Outcomes of an execution that changed nothing: their DEBUG lines are dropped at the end unless it wrote or warned.
 * A skip keeps them: the source record it read is what explains why it was skipped.
 */
const QUIET_OUTCOMES: ReadonlySet<TraceOutcome> = new Set(['NO_CHANGE', 'DEFERRED']);
const FAILED_OUTCOMES: ReadonlySet<TraceOutcome> = new Set(['FAILED', 'RETRY', 'TIMEOUT', 'INTERRUPTED']);

interface BufferedLine {
  text: string;
  level: TraceLevel;
}

const storage = new AsyncLocalStorage<TraceSession>();
/** Sessions not flushed yet, for the flush at process exit. */
const openSessions = new Set<TraceSession>();
const warned = new Set<string>();

/** One `console.warn` per kind per process: trace problems are reported, never repeated per execution. */
function warnOnce(kind: string, error: unknown): void {
  if (warned.has(kind)) return;
  warned.add(kind);
  try {
    console.warn(`[Trace] ${kind}: ${sanitizeTraceText(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
  } catch { /* never throw from tracing */ }
}

function oneLine(text: string, max: number): string {
  // Linear: a pattern that starts with `\s*` before the newline backtracks quadratically over long runs of spaces.
  const flat = text.replace(/[\r\n]\s*/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A registered secret value shorter than this is not redacted by value: it would match ordinary words and numbers. */
export const TRACE_SECRET_VALUE_MIN = 4;
/**
 * A registered value shorter than this matches only as a whole token (not inside a longer word or number), and one of
 * digits only matches only as a whole value: a PIN `1234` must not hide ticket `41234`, nor `2026` every date.
 */
export const TRACE_SECRET_VALUE_SUBSTRING_MIN = 8;
/** At most this many secret values per session (a record holds a few). */
const TRACE_SECRET_VALUES_MAX = 200;

/** Jira may repeat rich text as ADF nodes in a request or as plain text in a message. Bound the trace-only walk. */
function secretAdfText(doc: unknown): string[] {
  const parts: string[] = [];
  let remaining = 1000;
  const visit = (node: unknown, level: number): void => {
    if (--remaining < 0 || level > 32 || !node || typeof node !== 'object') return;
    const { text, content } = node as Record<string, unknown>;
    if (typeof text === 'string') parts.push(text);
    if (Array.isArray(content)) {
      for (const child of content) {
        if (remaining <= 0) break;
        visit(child, level + 1);
      }
    }
  };
  visit(doc, 0);
  return parts.length > 1 ? [parts.join(''), ...parts] : parts;
}

/** Tighter caps tried in turn when a line's data does not fit `TRACE_LINE_DATA_MAX` with the default ones. */
const TIGHTER_CAPS: readonly TraceDataCaps[] = [{ string: 1024, items: 20, keys: 50 }, { string: 256, items: 5, keys: 20 }];

/**
 * The serialized data of one line, or undefined when there is none. Data that does not fit is walked again with
 * tighter caps, so a stored line is always structured JSON (the store re-sanitizes it structurally), never a slice of
 * serialized JSON. Never throws.
 */
function serializeData(data: unknown, redact?: (text: string) => string): string | undefined {
  if (data === undefined) return undefined;
  try {
    let json = JSON.stringify(sanitizeTraceData(data, undefined, redact));
    if (json === undefined) return undefined;
    for (const caps of TIGHTER_CAPS) {
      if (json.length <= TRACE_LINE_DATA_MAX) return json;
      json = JSON.stringify(sanitizeTraceData(data, caps, redact)) ?? '';
    }
    if (json.length <= TRACE_LINE_DATA_MAX) return json;
    return JSON.stringify({ _truncated: true, length: json.length });
  } catch (error) {
    return JSON.stringify({ _unserializable: error instanceof Error ? error.name : 'error' });
  }
}

export class TraceSession {
  readonly id = crypto.randomUUID();
  readonly startedAt = Date.now();
  readonly meta: TraceMeta;
  private closed = false;
  private seq = 0;
  private head: BufferedLine[] = [];
  private headBytes = 0;
  private tail: BufferedLine[] = [];
  private tailBytes = 0;
  /** WARN/ERROR lines pushed out of the tail after the head was full, in order. */
  private middle: BufferedLine[] = [];
  private middleBytes = 0;
  private dropped = 0;
  /** The seq of the size-budget marker, taken when the head fills, so that the body's seq values keep increasing. */
  private markerSeq: number | undefined;
  private records = new Set<string>();
  private recordsTruncated = false;
  private outcome: TraceOutcome | undefined;
  private reason: string | undefined;
  private hinted: { outcome: 'NO_CHANGE' | 'SKIPPED'; reason?: string } | undefined;
  private failed = false;
  private attempt: number | null = null;
  private wroteRemote = false;
  private alerted = false;
  /** Counters of the final summary line (`count`), in first-use order. */
  private counters = new Map<string, number>();
  /** Phases of the execution (`phase`): each lasts until the next one or the flush. */
  private phases: Array<{ name: string; start: number }> = [];
  /** Values of fields with credential names this execution read (`addSecretValues`). */
  private secretValues = new Set<string>();
  /** One case-insensitive pattern of {@link secretValues}, longest first; rebuilt when a value is added. */
  private secretPattern: RegExp | undefined;
  /** Short numbers and rendered secret titles match a whole string, including in HTTP bodies. */
  private secretExact = new Set<string>();

  constructor(private readonly sink: TraceSink, meta: TraceMeta) {
    this.meta = { ...meta };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  debug(msg: string, data?: unknown): void { this.line('DEBUG', msg, data); }
  info(msg: string, data?: unknown): void { this.line('INFO', msg, data); }
  warn(msg: string, data?: unknown): void { this.line('WARN', msg, data); }
  error(msg: string, data?: unknown): void { this.line('ERROR', msg, data); }

  /** Merges what the execution learned about itself (the rule, the record, the direction); undefined values are ignored. */
  setMeta(patch: Partial<Omit<TraceMeta, 'kind'>>): void {
    if (this.closed) return;
    try {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || value === null || key === 'kind') continue;
        // A record the execution moves away from (a re-keyed Jira issue) stays findable by its earlier reference.
        if (key === 'jiraKey' && this.meta.jiraKey && this.meta.jiraKey !== value) this.addRecord(this.meta.jiraKey);
        if (key === 'freshId' && this.meta.freshId !== undefined && this.meta.freshId !== value) this.addRecord(this.meta.freshId);
        (this.meta as unknown as Record<string, unknown>)[key] = value;
      }
    } catch (error) {
      warnOnce('meta update failed', error);
    }
  }

  /** Adds a record reference for the record search (a Jira key, or a Freshworks ticket id as `#123`). */
  addRecord(record: string | number | null | undefined): void {
    if (this.closed || record === null || record === undefined || record === '') return;
    const ref = typeof record === 'number' ? `#${record}` : String(record);
    if (this.records.has(ref)) return;
    if (this.records.size >= TRACE_MAX_RECORDS) {
      this.recordsTruncated = true;
      return;
    }
    this.records.add(ref);
  }

  /** The handler's view of how the execution ended (no change, a skip); the root's `end` takes precedence. */
  hint(outcome: 'NO_CHANGE' | 'SKIPPED', reason?: string): void {
    if (!this.closed) this.hinted = { outcome, reason };
  }

  /** The outcome of the execution, set by its root (worker, polling cycle, migration item). The last call wins. */
  end(outcome: TraceOutcome, reason?: string): void {
    if (this.closed) return;
    this.outcome = outcome;
    this.reason = reason;
  }

  /** Keeps the trace for the failed retention even when the execution ended otherwise. */
  markFailed(): void {
    if (!this.closed) this.failed = true;
  }

  /** A write to Jira or Freshworks succeeded: the execution's DEBUG lines are kept whatever its outcome. */
  noteRemoteWrite(): void {
    if (this.closed) return;
    this.wroteRemote = true;
    this.count('remoteWrites');
  }

  /**
   * Match the complete rendered title in the provider payload. A template can join a short secret to a prefix
   * without a token boundary. Registering the result keeps unrelated occurrences of the prefix and record id visible.
   */
  addSecretTitle(title: string): void {
    if (this.closed || !title) return;
    try {
      const text = sanitizeTraceText(title.trim()).toLowerCase();
      if (text) this.secretExact.add(text);
    } catch (error) {
      warnOnce('secret title registration failed', error);
    }
  }

  /**
   * Registers values of fields whose name is a credential name (or that a field mapping fills from one), read from a
   * record of this execution: every later line, its data, its keys and the reason have each occurrence replaced by
   * `[redacted]`, case-insensitively (filters compare lower case), wherever a decision line repeats the value under
   * another name (a Jira system field, an alias, a transition target, a message). Strings and numbers count, also in
   * lists and in `value`/`name` of option objects; shorter than {@link TRACE_SECRET_VALUE_MIN} characters they do not.
   * A value shorter than {@link TRACE_SECRET_VALUE_SUBSTRING_MIN} matches only as a whole token, and one of digits only
   * only as a whole string or number, so it hides no unrelated word, id or date. Lines written before the
   * registration are not changed. A mapped Jira status or assignee can also appear as a standalone argument
   * in a decision message or transition error. Match that argument without matching parts of dates or ids.
   */
  addSecretValues(value: unknown, usage?: 'jiraSystemField'): void {
    if (this.closed) return;
    try {
      const before = this.secretValues.size + this.secretExact.size;
      const add = (item: unknown, depth: number): void => {
        if (this.secretValues.size + this.secretExact.size >= TRACE_SECRET_VALUES_MAX || depth > 3 || item === null || item === undefined) return;
        if (typeof item === 'string' || typeof item === 'number') {
          // Match the representation used after URL and credential sanitization, before truncation.
          const text = sanitizeTraceText(String(item).trim());
          if (!text || text === '[redacted]') return;
          if (!usage && text.length < TRACE_SECRET_VALUE_MIN) return;
          if (!usage && text.length < TRACE_SECRET_VALUE_SUBSTRING_MIN && /^\d+$/.test(text)) this.secretExact.add(text.toLowerCase());
          else this.secretValues.add(text);
          return;
        }
        if (Array.isArray(item)) { item.slice(0, 50).forEach(entry => add(entry, depth + 1)); return; }
        if (typeof item === 'object') {
          const record = item as Record<string, unknown>;
          if (record.type === 'doc' && Array.isArray(record.content)) {
            for (const text of secretAdfText(record)) add(text, depth + 1);
          }
          add(record.value, depth + 1);
          add(record.name, depth + 1);
        }
      };
      add(value, 0);
      if (this.secretValues.size + this.secretExact.size !== before && this.secretValues.size) {
        const parts = [...this.secretValues].sort((a, b) => b.length - a.length).map(text => {
          const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // Only mapped system fields register short numbers (or values under four characters) here.
          // Decisions quote them, while the unavailable-transition error separates its arguments with spaces.
          if (text.length < TRACE_SECRET_VALUE_MIN || (text.length < TRACE_SECRET_VALUE_SUBSTRING_MIN && /^\d+$/.test(text))) {
            return `(?<![^"\\s])${escaped}(?![^"\\s])`;
          }
          // A short value only as a token of its own: not preceded or followed by a letter, digit or underscore.
          return text.length < TRACE_SECRET_VALUE_SUBSTRING_MIN ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
        });
        this.secretPattern = new RegExp(parts.join('|'), 'giu');
      }
    } catch (error) {
      warnOnce('secret value registration failed', error);
    }
  }

  /** Whether a value was registered: only then are lines checked for one. */
  private get hasSecrets(): boolean {
    return this.secretPattern !== undefined || this.secretExact.size > 0;
  }

  /** `text` with every registered secret value replaced; the text itself when there is none. */
  private redactSecrets = (text: string): string => {
    if (this.secretExact.size && this.secretExact.has(text.trim().toLowerCase())) return '[redacted]';
    if (!this.secretPattern) return text;
    this.secretPattern.lastIndex = 0;
    return text.replace(this.secretPattern, '[redacted]');
  };

  /**
   * Adds `n` to a counter of the summary line written at the flush, which always survives the size budget. Keys are
   * dotted, grouped by their first segment in the summary text: `http.jira.2xx`, `remoteWrites`, `fields.written`,
   * `syncLogs.UPDATE_TICKET SUCCESS`.
   */
  count(key: string, n = 1): void {
    if (this.closed) return;
    try {
      this.counters.set(key, (this.counters.get(key) ?? 0) + n);
    } catch (error) {
      warnOnce('trace count failed', error);
    }
  }

  /**
   * Starts a phase of the execution (read, rule, filters, baseline, mapping, write, link, comments, attachments, images,
   * subtasks): a DEBUG marker now, and the time spent in each phase (summed when a name repeats) in the summary line.
   */
  phase(name: string): void {
    if (this.closed) return;
    try {
      const now = Date.now();
      const previous = this.phases[this.phases.length - 1];
      this.phases.push({ name, start: now });
      this.line('DEBUG', `Phase: ${name}`, { atMs: now - this.startedAt, ...(previous ? { previous: previous.name, previousMs: now - previous.start } : {}) });
    } catch (error) {
      warnOnce('trace phase failed', error);
    }
  }

  /**
   * Mirrors a sync_logs entry. The Activity logs attempt is taken only from the log run of this execution's own run
   * (an entry written outside it, such as the worker's NOT_FOUND row, forms a run of its own).
   */
  noteSyncLog(entry: { action: string; status: string; message: string; error?: string; payload?: unknown }, run?: { runId: string; attempt?: number }): void {
    if (this.closed) return;
    try {
      if (run && this.attempt === null && run.attempt !== undefined && this.meta.runId !== undefined && run.runId === this.meta.runId) {
        this.attempt = run.attempt;
      }
      const level: TraceLevel = entry.status === 'FAILED' ? 'ERROR' : 'INFO';
      if (entry.status === 'FAILED') this.failed = true;
      this.count(`syncLogs.${entry.action} ${entry.status}`);
      const data = entry.error !== undefined || entry.payload !== undefined ? { error: entry.error, payload: entry.payload } : undefined;
      this.line(level, `[sync log] ${entry.action} ${entry.status}: ${entry.message}`, data);
    } catch (error) {
      warnOnce('sync log mirror failed', error);
    }
  }

  private line(level: TraceLevel, msg: string, data?: unknown): void {
    if (this.closed) return;
    try {
      const redact = this.hasSecrets ? this.redactSecrets : undefined;
      const json = serializeData(data, redact);
      if (this.markerSeq === undefined && this.headBytes >= TRACE_HEAD_BUDGET) this.markerSeq = ++this.seq;
      const flat = oneLine(String(msg), Number.MAX_SAFE_INTEGER);
      const text = `{"seq":${++this.seq},"t":${Date.now()},"level":"${level}","msg":${JSON.stringify(oneLine(this.redactSecrets(sanitizeTraceText(flat)), TRACE_MSG_MAX))}${json === undefined ? '' : `,"data":${json}`}}`;
      if (level === 'WARN' || level === 'ERROR') this.alerted = true;
      this.push({ text, level });
    } catch (error) {
      warnOnce('trace line failed', error);
    }
  }

  private push(line: BufferedLine): void {
    if (this.headBytes < TRACE_HEAD_BUDGET) {
      this.head.push(line);
      this.headBytes += line.text.length;
      return;
    }
    this.tail.push(line);
    this.tailBytes += line.text.length;
    while (this.tailBytes > TRACE_TAIL_BUDGET && this.tail.length > 1) {
      const out = this.tail.shift()!;
      this.tailBytes -= out.text.length;
      if ((out.level === 'WARN' || out.level === 'ERROR') && this.middleBytes + out.text.length <= TRACE_ALERT_BUDGET) {
        this.middle.push(out);
        this.middleBytes += out.text.length;
      } else {
        this.dropped++;
      }
    }
  }

  /**
   * Ends the session and hands the trace to the sink, once. Later writes are dropped and the buffers released: a timer
   * or socket created inside the execution keeps this session in its async context after the end.
   */
  flush(defaultOutcome?: TraceOutcome, defaultReason?: string): void {
    if (this.closed) return;
    this.closed = true;
    openSessions.delete(this);
    try {
      const outcome = this.outcome ?? defaultOutcome ?? this.hinted?.outcome ?? (this.meta.kind === 'POLL' ? 'EMPTY' : 'SUCCESS');
      const reason = this.outcome ? this.reason : (defaultOutcome ? defaultReason : this.hinted?.reason);
      const failed = this.failed || FAILED_OUTCOMES.has(outcome);
      let lines = [...this.head];
      let dropped = this.dropped;
      let afterHead: BufferedLine[] = [...this.middle, ...this.tail];
      let omitted = 0;
      if (QUIET_OUTCOMES.has(outcome) && !this.wroteRemote && !this.alerted && !failed) {
        const before = lines.length + afterHead.length;
        lines = lines.filter(l => l.level !== 'DEBUG');
        afterHead = afterHead.filter(l => l.level !== 'DEBUG');
        omitted = before - lines.length - afterHead.length;
        dropped += omitted;
      }
      if (this.dropped > 0) lines.push(this.marker('WARN', `${this.dropped} lines dropped: the trace exceeded its size budget`, this.markerSeq));
      lines.push(...afterHead);
      if (omitted > 0) lines.push(this.marker('INFO', `${omitted} DEBUG lines omitted: the execution changed nothing`));
      // Written here, after the budget and the quiet rule, so it is always the last line.
      let summary: BufferedLine | undefined;
      try { summary = this.summaryLine(); } catch (error) { warnOnce('trace summary failed', error); }
      if (summary) lines.push(summary);
      const body = `[${lines.map(l => l.text).join(',')}]`;
      const records = new Set(this.records);
      if (this.meta.jiraKey) records.add(this.meta.jiraKey);
      if (this.meta.freshId !== undefined) records.add(`#${this.meta.freshId}`);
      const trace: FinishedTrace = {
        id: this.id,
        kind: this.meta.kind,
        runId: this.meta.runId ?? null,
        attempt: this.attempt,
        jobAttempt: this.meta.jobAttempt ?? null,
        integrationId: this.meta.integrationId ?? null,
        direction: this.meta.direction ?? null,
        triggerSource: this.meta.triggerSource ?? null,
        jiraKey: this.meta.jiraKey ?? null,
        freshId: this.meta.freshId ?? null,
        ruleVersion: this.meta.ruleVersion ?? null,
        outcome,
        // Flattened (not cut) first: a header name and its value on separate lines must meet before the sanitizer runs,
        // and a cut could leave half a credential unmatched.
        reason: reason ? oneLine(this.redactSecrets(sanitizeTraceText(oneLine(reason, Number.MAX_SAFE_INTEGER))), 500) : null,
        failed,
        startedAt: this.startedAt,
        durationMs: Date.now() - this.startedAt,
        lineCount: lines.length,
        droppedLines: dropped,
        rawBytes: body.length,
        body,
        records: [...records],
        recordsTruncated: this.recordsTruncated,
        coalescible: !this.wroteRemote && !this.alerted && !failed
      };
      this.sink.write(trace);
    } catch (error) {
      warnOnce('trace write failed', error);
    } finally {
      this.head = [];
      this.tail = [];
      this.middle = [];
      this.records = new Set();
      this.counters = new Map();
      this.phases = [];
      this.secretValues = new Set();
      this.secretPattern = undefined;
      this.secretExact = new Set();
    }
  }

  private marker(level: TraceLevel, msg: string, seq = ++this.seq): BufferedLine {
    return { level, text: `{"seq":${seq},"t":${Date.now()},"level":"${level}","msg":${JSON.stringify(msg)}}` };
  }

  /**
   * The INFO summary of the execution from its counters and phases, or undefined when it has neither. Built at the
   * flush, so neither the size budget nor the quiet rule drops it.
   */
  private summaryLine(): BufferedLine | undefined {
    if (!this.counters.size && !this.phases.length) return undefined;
    const now = Date.now();
    const phasesMs: Record<string, number> = {};
    this.phases.forEach((phase, index) => {
      const end = this.phases[index + 1]?.start ?? now;
      phasesMs[phase.name] = (phasesMs[phase.name] ?? 0) + (end - phase.start);
    });
    const groups = new Map<string, string[]>();
    for (const [key, value] of this.counters) {
      const dot = key.indexOf('.');
      const group = dot < 0 ? key : key.slice(0, dot);
      const part = dot < 0 ? '' : key.slice(dot + 1).replace(/\./g, ' ');
      groups.set(group, [...(groups.get(group) ?? []), part ? `${part} ${value}` : String(value)]);
    }
    const parts = [...groups].map(([group, items]) => {
      if (group === 'http') return `HTTP ${[...this.counters].filter(([key]) => key.startsWith('http.')).reduce((sum, [, value]) => sum + value, 0)} (${items.join(', ')})`;
      if (group === 'remoteWrites') return `remote writes ${items.join(', ')}`;
      if (group === 'syncLogs') return `sync logs: ${items.join(', ')}`;
      return `${group} ${items.join(', ')}`;
    });
    const phaseText = Object.entries(phasesMs).map(([name, ms]) => `${name} ${ms}`).join(', ');
    const msg = `Summary: ${[...parts, `${now - this.startedAt} ms${phaseText ? ` (${phaseText})` : ''}`].join('; ')}`;
    const json = serializeData({ durationMs: now - this.startedAt, counters: Object.fromEntries(this.counters), ...(this.phases.length ? { phasesMs } : {}) });
    return { level: 'INFO', text: `{"seq":${++this.seq},"t":${now},"level":"INFO","msg":${JSON.stringify(oneLine(sanitizeTraceText(msg), TRACE_MSG_MAX))}${json === undefined ? '' : `,"data":${json}`}}` };
  }
}

/** The open trace session of the current execution, if any. Call sites use `currentTrace()?.debug(...)`. */
export function currentTrace(): TraceSession | undefined {
  const session = storage.getStore();
  return session && !session.isClosed ? session : undefined;
}

function defaultClassifier(error: unknown): { outcome: TraceOutcome; reason: string } {
  return { outcome: 'FAILED', reason: error instanceof Error ? error.message : String(error) };
}

/**
 * Runs a root execution (a queue job, a polling cycle) in a new trace session, always: a root never joins the session
 * of its async context, which may be an ended one inherited through a timer. Without a sink it just runs `fn`.
 * The session is flushed when `fn` settles; an escaping error is mapped by `classifyError` unless the root already
 * called `end`. `fn` receives the session (undefined without a sink).
 */
export async function runTraced<T>(sink: TraceSink | undefined, meta: TraceMeta, fn: (session: TraceSession | undefined) => Promise<T>, classifyError: TraceErrorClassifier = defaultClassifier): Promise<T> {
  if (!sink) return fn(undefined);
  const session = new TraceSession(sink, meta);
  openSessions.add(session);
  return storage.run(session, async () => {
    try {
      return await fn(session);
    } catch (error) {
      try {
        const mapped = classifyError(error);
        // A deferral is not a failure (AGENTS.md): it neither alerts the trace nor keeps its DEBUG lines.
        if (mapped.outcome === 'DEFERRED') session.info(`Execution deferred: ${mapped.reason}`);
        else session.error('Execution failed', error);
        session.flush(mapped.outcome, mapped.reason);
      } catch (inner) {
        warnOnce('trace error mapping failed', inner);
        session.flush('FAILED');
      }
      throw error;
    } finally {
      session.flush();
    }
  });
}

/**
 * Joins the open session of the current execution (merging `meta`), or starts a root when there is none (historical
 * migration items, direct callers). Inside an ended session it runs `fn` untraced: the code of a job the watchdog gave
 * up on must not write orphan traces.
 */
export function ensureTraced<T>(sink: TraceSink | undefined, meta: TraceMeta, fn: () => Promise<T>, classifyError?: TraceErrorClassifier): Promise<T> {
  const existing = storage.getStore();
  if (existing) {
    if (!existing.isClosed) {
      const { kind: _kind, ...patch } = meta;
      existing.setMeta(patch);
    }
    return fn();
  }
  return runTraced(sink, meta, () => fn(), classifyError);
}

/** Runs `fn` outside any trace session: for timers armed from inside an execution that belong to no execution. */
export function untraced<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** Flushes every open session synchronously: the process is exiting (watchdog, drain timeout, fatal error). */
export function flushOpenTracesSync(outcome: TraceOutcome = 'INTERRUPTED', reason = 'The process exited while the execution was running'): void {
  for (const session of [...openSessions]) {
    try {
      session.warn(reason);
      session.flush(outcome, reason);
    } catch (error) {
      warnOnce('exit flush failed', error);
    }
  }
}

let exitHookInstalled = false;

/** Installs the exit flush once (server start): `process.exit` runs `exit` listeners synchronously. */
export function installTraceExitFlush(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => flushOpenTracesSync());
}

/** Test helper: the number of sessions not flushed yet. */
export function openTraceSessionCount(): number {
  return openSessions.size;
}
