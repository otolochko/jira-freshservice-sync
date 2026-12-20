import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import type { TraceKind, TraceLine, TraceOutcome, TraceStoreStatus, TraceSummary } from '../types/index.js';
import type { FinishedTrace, TraceSink } from '../services/trace/traceContext.js';
import { sanitizeTraceText, sanitizeTraceValue } from '../services/trace/traceSanitize.js';

/**
 * The debug trace store (Project Pitfalls §48): a separate SQLite file next to the main database, never part of a
 * backup. The file is disposable: a corrupt file or one of another schema version is deleted and created again, and
 * any other failure to open it turns tracing off for the process without touching sync.
 *
 * Rows of `traces` are small (the gzip body lives in `trace_bodies`), so list scans, purge selection and the failed
 * propagation never read a body. Every list query has one of the Pitfalls §27 shapes: one indexed equality walked in
 * rowid order, or a rowid walk, both with a scan budget.
 */

/** Schema version of the trace file; a file of another version is recreated, never migrated. */
export const TRACE_SCHEMA_VERSION = 1;
/** Rows read per list request before the page ends early with a cursor (Pitfalls §27). */
export const TRACE_SCAN_BUDGET = 5_000;
/** Largest page of GET /api/traces. */
export const TRACE_LIST_MAX = 200;
/** Writes between two size checks. */
const SIZE_CHECK_EVERY = 200;
/** Traces deleted per transaction by purge and eviction. */
const PURGE_BATCH = 500;
/** Rows read per query of a list walk. */
const LIST_CHUNK = 500;
/** Pages released per incremental_vacuum step. */
const VACUUM_STEP = 2000;
/** Slack of the rowid bound derived from `from`: wall-clock adjustments may reorder flushes by this much. */
const FROM_BOUND_SLACK_MS = 10 * 60_000;
/** Bytes a trace takes besides its body (row, index and record entries), for sizing eviction batches. */
const EVICT_ROW_OVERHEAD = 256;
const MIB = 1024 * 1024;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Filters of GET /api/traces and the export. `from`/`to` are epoch milliseconds (`to` exclusive). */
export interface TraceListFilters {
  kind?: TraceKind;
  integrationId?: string;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  /** Only traces kept for the failed retention. */
  failed?: boolean;
  /** An exact record reference: a Jira key, or a Freshworks ticket id as `#123`. */
  record?: string;
  runId?: string;
  from?: number;
  to?: number;
}

/** One page, newest first. A page shorter than `limit` with a non-null cursor is not the end (bounded scan). */
export interface TraceListResult {
  traces: TraceSummary[];
  nextCursor: string | null;
}

/** Resolved retention of the trace store (see `traceRetention` in src/db/retention.ts). */
export interface TracePurgeConfig {
  traceHours: number;
  failedTraceDays: number;
  maxMb: number;
}

interface TraceRow {
  rowid: number;
  id: string;
  kind: string;
  run_id: string | null;
  attempt: number | null;
  job_attempt: number | null;
  integration_id: string | null;
  direction: string | null;
  trigger_source: string | null;
  jira_key: string | null;
  fresh_id: number | null;
  rule_version: number | null;
  outcome: string;
  reason: string | null;
  failed: number;
  repeat_count: number;
  last_at: number | null;
  started_at: number;
  duration_ms: number | null;
  line_count: number;
  dropped_lines: number;
  raw_bytes: number;
  stored_bytes: number;
  records_truncated: number;
}

const SCHEMA = `
  CREATE TABLE traces (
    rowid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    run_id TEXT,
    attempt INTEGER,
    job_attempt INTEGER,
    integration_id TEXT,
    direction TEXT,
    trigger_source TEXT,
    jira_key TEXT,
    fresh_id INTEGER,
    rule_version INTEGER,
    outcome TEXT NOT NULL,
    reason TEXT,
    failed INTEGER NOT NULL DEFAULT 0,
    repeat_count INTEGER NOT NULL DEFAULT 1,
    last_at INTEGER,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER,
    line_count INTEGER NOT NULL,
    dropped_lines INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL,
    stored_bytes INTEGER NOT NULL,
    records_truncated INTEGER NOT NULL DEFAULT 0,
    coalescible INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_traces_started ON traces(started_at);
  CREATE INDEX idx_traces_run ON traces(run_id);
  CREATE INDEX idx_traces_integration ON traces(integration_id);
  CREATE INDEX idx_traces_failed ON traces(failed);
  CREATE TABLE trace_bodies (trace_rowid INTEGER PRIMARY KEY, body BLOB NOT NULL);
  CREATE TABLE trace_records (
    record TEXT NOT NULL,
    trace_rowid INTEGER NOT NULL,
    PRIMARY KEY (record, trace_rowid)
  ) WITHOUT ROWID;
  CREATE INDEX idx_trace_records_trace ON trace_records(trace_rowid);
`;

/** Thrown inside `openFile` when the file must be deleted and created again (corrupt, or another schema version). */
class RecreateTraceFile extends Error {}

function isCorruptError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code.startsWith('SQLITE_NOTADB'));
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? `${(error as { code?: unknown }).code ?? error.name}: ${error.message}` : String(error);
  return text.replace(/\s+/g, ' ').slice(0, 300);
}

/** The trace file of the main database file: `./data/sync.db` → `./data/sync.traces.db`. */
export function traceFilePath(mainDbPath: string): string {
  const base = path.basename(mainDbPath, path.extname(mainDbPath));
  return path.join(path.dirname(mainDbPath), `${base}.traces.db`);
}

/** Opens and prepares one connection; throws `RecreateTraceFile` for a file to recreate, anything else as is. */
function openConnection(filePath: string): Database.Database {
  const memory = filePath === ':memory:';
  if (!memory) {
    // Owner-only before SQLite opens it: SQLite keeps an existing file's mode and gives -wal and -shm the same one.
    if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600);
    else fs.closeSync(fs.openSync(filePath, 'a', 0o600));
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(filePath);
    const fresh = (db.pragma('page_count', { simple: true }) as number) === 0;
    if (!fresh) {
      const version = db.pragma('user_version', { simple: true }) as number;
      // A file that is not ours, a half-created one (version 0 with content), or another schema version.
      if (version !== TRACE_SCHEMA_VERSION) throw new RecreateTraceFile(`schema version ${version}`);
    } else {
      // Only effective before the first table is created.
      db.pragma('auto_vacuum = INCREMENTAL');
    }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('secure_delete = FAST');
    db.pragma('busy_timeout = 5000');
    if (fresh) {
      const conn = db;
      conn.transaction(() => {
        conn.exec(SCHEMA);
        conn.pragma(`user_version = ${TRACE_SCHEMA_VERSION}`);
      })();
    }
    return db;
  } catch (error) {
    try { db?.close(); } catch { /* already failing */ }
    if (isCorruptError(error)) throw new RecreateTraceFile('corrupt');
    throw error;
  }
}

function removeTraceFiles(filePath: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${filePath}${suffix}`, { force: true });
}

function toSummary(row: TraceRow): TraceSummary {
  return {
    id: row.id,
    kind: row.kind as TraceKind,
    runId: row.run_id,
    attempt: row.attempt,
    jobAttempt: row.job_attempt,
    integrationId: row.integration_id,
    direction: row.direction as TraceSummary['direction'],
    triggerSource: row.trigger_source,
    jiraKey: row.jira_key,
    freshId: row.fresh_id,
    ruleVersion: row.rule_version,
    outcome: row.outcome as TraceOutcome,
    // Re-sanitized on the way out, like the lines: a reason stored before a redaction rule existed gets it.
    reason: row.reason === null ? null : sanitizeTraceText(row.reason),
    failed: row.failed === 1,
    repeatCount: row.repeat_count,
    lastAt: row.last_at === null ? null : new Date(row.last_at).toISOString(),
    startedAt: new Date(row.started_at).toISOString(),
    durationMs: row.duration_ms,
    lineCount: row.line_count,
    droppedLines: row.dropped_lines,
    rawBytes: row.raw_bytes,
    storedBytes: row.stored_bytes,
    recordsTruncated: row.records_truncated === 1
  };
}

const yieldToEventLoop = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

export class TraceStore implements TraceSink {
  /** False when the file could not be opened or created: writes are dropped, reads return nothing. */
  readonly enabled: boolean;
  /** The trace file, or ':memory:'. */
  readonly filePath: string;
  private db: Database.Database | null;
  private readonly warned = new Set<string>();
  private writes = 0;
  /**
   * The configured size cap (set by `setMaxMb` at start and by every purge), used by the write-triggered size check;
   * null until then, so no size check runs against a default that may be lower than the operator's cap.
   */
  private maxMb: number | null = null;
  /** The longest execution stored, for the rowid bound of a `to` filter (never lowered: purges keep it conservative). */
  private maxDurationMs = 0;
  private lastEvictionAt: number | null = null;
  /** The purge or size check in progress: they run one at a time. */
  private maintenance: Promise<unknown> | null = null;

  private constructor(db: Database.Database | null, filePath: string) {
    this.db = db;
    this.enabled = db !== null;
    this.filePath = filePath;
    try {
      this.maxDurationMs = (db?.prepare('SELECT MAX(duration_ms) AS max FROM traces').get() as { max: number | null } | undefined)?.max ?? 0;
    } catch { /* a read failure shows up on the first list */ }
  }

  /** The configured size cap (`tracePurgeConfig`), given right after the open: the write-triggered size check uses it. */
  setMaxMb(maxMb: number): void {
    if (Number.isFinite(maxMb) && maxMb > 0) this.maxMb = maxMb;
  }

  /**
   * Opens (or creates) `<dir>/<base>.traces.db` next to the main database file `mainDbPath`, never throwing: a corrupt
   * file or one of another schema version is deleted and recreated; any other failure gives a disabled store.
   * An in-memory main database (`:memory:` or '') gives an in-memory store.
   */
  static open(mainDbPath: string): TraceStore {
    if (!mainDbPath || mainDbPath === ':memory:') return TraceStore.memory();
    const filePath = traceFilePath(mainDbPath);
    try {
      try {
        return new TraceStore(openConnection(filePath), filePath);
      } catch (error) {
        if (!(error instanceof RecreateTraceFile)) throw error;
        console.warn(`[TraceStore] Recreating ${filePath} (${error.message})`);
        removeTraceFiles(filePath);
        return new TraceStore(openConnection(filePath), filePath);
      }
    } catch (error) {
      console.warn(`[TraceStore] Debug traces are off: ${filePath} could not be opened (${errorText(error)})`);
      return new TraceStore(null, filePath);
    }
  }

  /** An in-memory store (tests). */
  static memory(): TraceStore {
    try {
      return new TraceStore(openConnection(':memory:'), ':memory:');
    } catch (error) {
      console.warn(`[TraceStore] Debug traces are off: the in-memory store could not be opened (${errorText(error)})`);
      return new TraceStore(null, ':memory:');
    }
  }

  /** One `console.warn` per kind per store: trace problems are reported, never repeated per execution. */
  private warnOnce(kind: string, error: unknown): void {
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    try {
      console.warn(`[TraceStore] ${kind}: ${errorText(error)}`);
    } catch { /* never throw from tracing */ }
  }

  /**
   * Stores a finished trace in one transaction; never throws. A DEFERRED trace whose run's latest trace is DEFERRED
   * with the same reason only counts a repeat on that row. A failed trace of a run also marks the run's earlier
   * traces failed (never later ones), so they are kept for the failed retention.
   */
  write(trace: FinishedTrace): void {
    const db = this.db;
    if (!db) return;
    try {
      const body = zlib.gzipSync(trace.body, { level: 1 });
      db.transaction(() => {
        let coalesced = false;
        // Only a deferral that did nothing (no remote write, no WARN or ERROR, not failed) repeats an earlier one: a rate
        // limit met after a write keeps its own trace.
        if (trace.outcome === 'DEFERRED' && trace.runId && trace.coalescible) {
          const latest = db.prepare('SELECT rowid, outcome, reason, coalescible FROM traces INDEXED BY idx_traces_run WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
            .get(trace.runId) as { rowid: number; outcome: string; reason: string | null; coalescible: number } | undefined;
          if (latest && latest.outcome === 'DEFERRED' && latest.coalescible === 1 && latest.reason === (trace.reason ?? null)) {
            db.prepare('UPDATE traces SET repeat_count = repeat_count + 1, last_at = ? WHERE rowid = ?').run(trace.startedAt, latest.rowid);
            coalesced = true;
          }
        }
        if (!coalesced) {
          const rowid = Number(db.prepare(`INSERT INTO traces (id, kind, run_id, attempt, job_attempt, integration_id, direction,
            trigger_source, jira_key, fresh_id, rule_version, outcome, reason, failed, started_at, duration_ms, line_count,
            dropped_lines, raw_bytes, stored_bytes, records_truncated, coalescible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(trace.id, trace.kind, trace.runId, trace.attempt, trace.jobAttempt, trace.integrationId, trace.direction,
              trace.triggerSource, trace.jiraKey, trace.freshId, trace.ruleVersion, trace.outcome, trace.reason,
              trace.failed ? 1 : 0, trace.startedAt, trace.durationMs, trace.lineCount, trace.droppedLines, trace.rawBytes,
              body.length, trace.recordsTruncated ? 1 : 0, trace.coalescible ? 1 : 0).lastInsertRowid);
          if ((trace.durationMs ?? 0) > this.maxDurationMs) this.maxDurationMs = trace.durationMs;
          db.prepare('INSERT INTO trace_bodies (trace_rowid, body) VALUES (?, ?)').run(rowid, body);
          const addRecord = db.prepare('INSERT OR IGNORE INTO trace_records (record, trace_rowid) VALUES (?, ?)');
          for (const record of new Set(trace.records)) {
            if (typeof record === 'string' && record !== '') addRecord.run(record, rowid);
          }
        }
        if (trace.failed && trace.runId) {
          // INDEXED BY: without statistics SQLite would walk idx_traces_failed, i.e. every trace that did not fail.
          db.prepare('UPDATE traces INDEXED BY idx_traces_run SET failed = 1 WHERE run_id = ? AND failed = 0').run(trace.runId);
        }
      })();
    } catch (error) {
      this.warnOnce('trace write failed', error);
      return;
    }
    if (++this.writes % SIZE_CHECK_EVERY === 0) this.scheduleSizeCheck();
  }

  private scheduleSizeCheck(): void {
    if (this.maintenance || this.maxMb === null) return;
    setImmediate(() => {
      if (this.maintenance || !this.db || this.maxMb === null) return;
      const run = this.evictOverCap(this.maxMb)
        .then(evicted => this.finishMaintenance(evicted))
        .catch(error => this.warnOnce('trace size check failed', error))
        .finally(() => { if (this.maintenance === run) this.maintenance = null; });
      this.maintenance = run;
    });
  }

  /**
   * One page of traces, newest first (by write order). `cursor` is the opaque `nextCursor` of the previous page. At most
   * `scanBudget` rows are read per call (Pitfalls §27): a page can end short, even empty, with a cursor to continue.
   */
  list(filters: TraceListFilters, options: { cursor?: string; limit: number; scanBudget?: number }): TraceListResult {
    const db = this.db;
    if (!db) return { traces: [], nextCursor: null };
    try {
      const limit = Math.max(1, Math.min(TRACE_LIST_MAX, Math.floor(options.limit) || 1));
      const budget = options.scanBudget ?? TRACE_SCAN_BUDGET;
      const bounds = db.prepare('SELECT (SELECT MIN(rowid) FROM traces) AS lo, (SELECT MAX(rowid) FROM traces) AS hi').get() as { lo: number | null; hi: number | null };
      if (bounds.lo === null || bounds.hi === null) return { traces: [], nextCursor: null };
      let hi = bounds.hi + 1;
      if (options.cursor !== undefined) {
        const cursor = Number(options.cursor);
        if (!Number.isSafeInteger(cursor)) return { traces: [], nextCursor: null };
        hi = Math.min(hi, cursor);
      }
      let lo = bounds.lo;
      if (filters.from !== undefined) lo = Math.max(lo, this.firstRowidFlushedSince(filters.from - FROM_BOUND_SLACK_MS, lo, bounds.hi));
      // A trace started before `to` was written before `to` plus the longest execution: later rows cannot match.
      if (filters.to !== undefined) hi = Math.min(hi, this.firstRowidFlushedSince(filters.to + this.maxDurationMs + FROM_BOUND_SLACK_MS, lo, bounds.hi));

      // Exactly one indexed equality is walked; every other filter is checked on the rows read.
      let walk: Database.Statement;
      let key: unknown[] = [];
      if (filters.record !== undefined) {
        walk = db.prepare(`SELECT t.* FROM trace_records r JOIN traces t ON t.rowid = r.trace_rowid
          WHERE r.record = ? AND r.trace_rowid < ? AND r.trace_rowid >= ? ORDER BY r.trace_rowid DESC LIMIT ${LIST_CHUNK}`);
        key = [filters.record];
      } else if (filters.runId !== undefined) {
        walk = db.prepare(`SELECT * FROM traces INDEXED BY idx_traces_run WHERE run_id = ? AND rowid < ? AND rowid >= ? ORDER BY rowid DESC LIMIT ${LIST_CHUNK}`);
        key = [filters.runId];
      } else if (filters.integrationId !== undefined) {
        walk = db.prepare(`SELECT * FROM traces INDEXED BY idx_traces_integration WHERE integration_id = ? AND rowid < ? AND rowid >= ? ORDER BY rowid DESC LIMIT ${LIST_CHUNK}`);
        key = [filters.integrationId];
      } else if (filters.failed !== undefined) {
        walk = db.prepare(`SELECT * FROM traces INDEXED BY idx_traces_failed WHERE failed = ? AND rowid < ? AND rowid >= ? ORDER BY rowid DESC LIMIT ${LIST_CHUNK}`);
        key = [filters.failed ? 1 : 0];
      } else {
        walk = db.prepare(`SELECT * FROM traces WHERE rowid < ? AND rowid >= ? ORDER BY rowid DESC LIMIT ${LIST_CHUNK}`);
      }
      const matches = (row: TraceRow): boolean =>
        (filters.kind === undefined || row.kind === filters.kind)
        && (filters.direction === undefined || row.direction === filters.direction)
        && (filters.failed === undefined || (row.failed === 1) === filters.failed)
        && (filters.integrationId === undefined || row.integration_id === filters.integrationId)
        && (filters.runId === undefined || row.run_id === filters.runId)
        && (filters.from === undefined || row.started_at >= filters.from)
        && (filters.to === undefined || row.started_at < filters.to);

      // One more than `limit` is collected: it tells whether anything is left without a separate probe.
      const found: TraceRow[] = [];
      let scanned = 0;
      let exhausted = false;
      while (found.length <= limit) {
        if (hi <= lo) { exhausted = true; break; }
        if (scanned >= budget) break;
        const rows = walk.all(...key, hi, lo) as TraceRow[];
        let read = 0;
        for (const row of rows) {
          hi = row.rowid;
          scanned++;
          read++;
          if (matches(row)) found.push(row);
          if (found.length > limit || scanned >= budget) break;
        }
        // A short chunk read to its end is the end of the walk.
        if (rows.length < LIST_CHUNK && read === rows.length) { exhausted = true; break; }
      }
      let nextCursor: string | null = null;
      if (found.length > limit) nextCursor = String(found[limit - 1].rowid);
      else if (!exhausted) nextCursor = String(hi);
      return { traces: found.slice(0, limit).map(toSummary), nextCursor };
    } catch (error) {
      this.warnOnce('trace list failed', error);
      return { traces: [], nextCursor: null };
    }
  }

  /**
   * The lowest rowid written at or after `since` (epoch ms), by binary search over rowids: rows are inserted when the
   * execution ends, so `started_at + duration_ms` grows with the rowid. Every trace started at or after `since` ended
   * after it, so no such trace lies below the result. Returns `hi + 1` when none was.
   */
  private firstRowidFlushedSince(since: number, lo: number, hi: number): number {
    const probe = this.db!.prepare('SELECT rowid, started_at + COALESCE(duration_ms, 0) AS ended FROM traces WHERE rowid >= ? ORDER BY rowid LIMIT 1');
    let low = lo;
    let high = hi + 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const row = probe.get(mid) as { rowid: number; ended: number } | undefined;
      if (!row || row.rowid >= high) { high = mid; continue; }
      if (row.ended >= since) high = row.rowid;
      else low = row.rowid + 1;
    }
    return low;
  }

  /** The trace with its decoded lines, or null. A body that cannot be decoded gives no lines. */
  get(id: string): { trace: TraceSummary; lines: TraceLine[] } | null {
    const db = this.db;
    if (!db) return null;
    try {
      const row = db.prepare('SELECT t.*, b.body AS body FROM traces t LEFT JOIN trace_bodies b ON b.trace_rowid = t.rowid WHERE t.id = ?')
        .get(id) as (TraceRow & { body: Buffer | null }) | undefined;
      if (!row) return null;
      let lines: TraceLine[] = [];
      if (row.body) {
        try {
          // Sanitized again on the way out, structurally (every string and key of the parsed lines): the viewer, the
          // download and the export all read here, so a trace written before a redaction rule existed never leaves
          // the store without it.
          const parsed: unknown = sanitizeTraceValue(JSON.parse(zlib.gunzipSync(row.body).toString('utf8')));
          if (Array.isArray(parsed)) lines = parsed as TraceLine[];
          else this.warnOnce('trace body unreadable', new Error('the body is not a list of lines'));
        } catch (error) {
          this.warnOnce('trace body unreadable', error);
        }
      }
      return { trace: toSummary(row), lines };
    } catch (error) {
      this.warnOnce('trace read failed', error);
      return null;
    }
  }

  /** Number of traces per run id, for the Activity logs page (ids without traces are absent). */
  countByRunIds(runIds: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    const db = this.db;
    if (!db || runIds.length === 0) return counts;
    try {
      const ids = [...new Set(runIds)];
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db.prepare(`SELECT run_id, COUNT(*) AS n FROM traces INDEXED BY idx_traces_run WHERE run_id IN (${chunk.map(() => '?').join(', ')}) GROUP BY run_id`)
          .all(...chunk) as Array<{ run_id: string; n: number }>;
        for (const row of rows) counts.set(row.run_id, row.n);
      }
    } catch (error) {
      this.warnOnce('trace count failed', error);
    }
    return counts;
  }

  /**
   * Deletes expired traces and evicts the oldest above the size cap, in batches that yield to the event loop; never
   * throws (a failure is reported once and counts nothing). Traces expire after `traceHours`; failed ones after the
   * longer of `traceHours` and `failedTraceDays`. Above `maxMb` the oldest traces are evicted, failed ones last, until
   * the store is under 90% of it. The cap is remembered for the check made every few hundred writes.
   */
  async purge(config: TracePurgeConfig, now: number = Date.now()): Promise<{ expired: number; evicted: number }> {
    this.maxMb = config.maxMb;
    while (this.maintenance) await this.maintenance.catch(() => undefined);
    if (!this.db) return { expired: 0, evicted: 0 };
    const run = this.runPurge(config, now);
    const tracked = run.catch(() => undefined).finally(() => { if (this.maintenance === tracked) this.maintenance = null; });
    this.maintenance = tracked;
    try {
      return await run;
    } catch (error) {
      this.warnOnce('trace purge failed', error);
      return { expired: 0, evicted: 0 };
    }
  }

  private async runPurge(config: TracePurgeConfig, now: number): Promise<{ expired: number; evicted: number }> {
    const normalCutoff = now - config.traceHours * HOUR;
    const failedCutoff = now - Math.max(config.traceHours * HOUR, config.failedTraceDays * DAY);
    let expired = 0;
    // Everything started before the failed cutoff, failed or not: each batch is all deletions.
    const oldest = (): number[] => (this.db!.prepare(`SELECT rowid FROM traces INDEXED BY idx_traces_started WHERE started_at < ? ORDER BY started_at LIMIT ${PURGE_BATCH}`)
      .all(failedCutoff) as Array<{ rowid: number }>).map(row => row.rowid);
    for (let batch = oldest(); batch.length > 0; batch = this.db ? oldest() : []) {
      expired += this.deleteTraces(batch);
      await yieldToEventLoop();
    }
    // Then the traces kept only for the normal window: a keyset walk passes over the failed ones still kept.
    const window = this.db?.prepare(`SELECT rowid, started_at, failed FROM traces INDEXED BY idx_traces_started
      WHERE (started_at, rowid) > (?, ?) AND started_at < ? ORDER BY started_at, rowid LIMIT ${PURGE_BATCH}`);
    let after: [number, number] = [Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
    while (window && this.db) {
      const rows = window.all(after[0], after[1], normalCutoff) as Array<{ rowid: number; started_at: number; failed: number }>;
      if (rows.length === 0) break;
      const last = rows[rows.length - 1];
      after = [last.started_at, last.rowid];
      const batch = rows.filter(row => row.failed === 0).map(row => row.rowid);
      if (batch.length > 0) expired += this.deleteTraces(batch);
      await yieldToEventLoop();
    }
    const evicted = await this.evictOverCap(config.maxMb);
    await this.finishMaintenance(expired + evicted);
    return { expired, evicted };
  }

  /** Bytes in use: pages holding data, without the free list. */
  private usedBytes(): number {
    const db = this.db!;
    const pages = db.pragma('page_count', { simple: true }) as number;
    const free = db.pragma('freelist_count', { simple: true }) as number;
    return (pages - free) * (db.pragma('page_size', { simple: true }) as number);
  }

  /** Above `maxMb`, deletes the oldest traces that did not fail, then the oldest failed ones, to under 90% of it. */
  private async evictOverCap(maxMb: number): Promise<number> {
    if (!this.db) return 0;
    const cap = maxMb * MIB;
    if (this.usedBytes() <= cap) return 0;
    const target = cap * 0.9;
    const oldest = this.db.prepare(`SELECT rowid, stored_bytes FROM traces INDEXED BY idx_traces_failed WHERE failed = ? ORDER BY rowid LIMIT ${PURGE_BATCH}`);
    let evicted = 0;
    for (const failed of [0, 1]) {
      if (!this.db) break; // closed while an earlier batch yielded
      for (let used = this.usedBytes(); this.db && used > target; used = this.db ? this.usedBytes() : 0) {
        // The oldest candidates whose bodies add up to the excess, so a batch does not overshoot by much.
        const candidates = oldest.all(failed) as Array<{ rowid: number; stored_bytes: number }>;
        const batch: number[] = [];
        let freed = 0;
        for (const row of candidates) {
          if (freed >= used - target) break;
          batch.push(row.rowid);
          freed += row.stored_bytes + EVICT_ROW_OVERHEAD;
        }
        if (batch.length === 0) break;
        evicted += this.deleteTraces(batch);
        this.lastEvictionAt = Date.now();
        await yieldToEventLoop();
      }
    }
    return evicted;
  }

  /** After deletions: releases free pages in bounded steps when the free list is large, then truncates the WAL. */
  private async finishMaintenance(deleted: number): Promise<void> {
    if (!this.db || deleted === 0) return;
    const freePages = (): number => this.db!.pragma('freelist_count', { simple: true }) as number;
    if (freePages() > 0.25 * (this.db.pragma('page_count', { simple: true }) as number)) {
      let before = freePages();
      while (this.db && before > 0) {
        this.db.pragma(`incremental_vacuum(${VACUUM_STEP})`);
        await yieldToEventLoop();
        if (!this.db) return;
        const after = freePages();
        if (after >= before) break;
        before = after;
      }
    }
    if (this.db && this.filePath !== ':memory:') this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  /** Deletes traces with their bodies and record rows in one transaction; returns how many traces went. */
  private deleteTraces(rowids: number[]): number {
    const db = this.db;
    if (!db || rowids.length === 0) return 0;
    const records = db.prepare('DELETE FROM trace_records WHERE trace_rowid = ?');
    const bodies = db.prepare('DELETE FROM trace_bodies WHERE trace_rowid = ?');
    const traces = db.prepare('DELETE FROM traces WHERE rowid = ?');
    return db.transaction(() => {
      let deleted = 0;
      for (const rowid of rowids) {
        records.run(rowid);
        bodies.run(rowid);
        deleted += traces.run(rowid).changes;
      }
      return deleted;
    })();
  }

  /** Size and contents for health and Settings; all null when the store is off or closed. */
  status(): TraceStoreStatus {
    const lastEvictionAt = this.lastEvictionAt === null ? null : new Date(this.lastEvictionAt).toISOString();
    const db = this.db;
    if (!db) return { enabled: false, sizeBytes: null, walBytes: null, traceCount: null, lastEvictionAt };
    try {
      const sizeBytes = (db.pragma('page_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number);
      let walBytes: number | null = null;
      if (this.filePath !== ':memory:') {
        try { walBytes = fs.statSync(`${this.filePath}-wal`).size; } catch { walBytes = null; }
      }
      const traceCount = (db.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n;
      return { enabled: true, sizeBytes, walBytes, traceCount, lastEvictionAt };
    } catch (error) {
      this.warnOnce('trace status failed', error);
      return { enabled: true, sizeBytes: null, walBytes: null, traceCount: null, lastEvictionAt };
    }
  }

  /** Closes the connection; later writes are dropped and reads return nothing. */
  close(): void {
    const db = this.db;
    if (!db) return;
    this.db = null;
    try {
      db.close();
    } catch (error) {
      this.warnOnce('trace store close failed', error);
    }
  }
}
