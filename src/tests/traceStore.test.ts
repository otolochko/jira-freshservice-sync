import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { TRACE_SCHEMA_VERSION, TraceStore, traceFilePath, type TraceListFilters } from '../db/traceStore.js';
import type { FinishedTrace } from '../services/trace/traceContext.js';

const H = 3600_000;
const D = 24 * H;
const NOW = Date.parse('2026-12-20T12:00:00.000Z');

let seq = 0;
/** A finished trace as a session would hand it over; `lines` become its body. */
function trace(patch: Partial<FinishedTrace> = {}, lines: unknown[] = [{ seq: 1, t: NOW, level: 'INFO', msg: 'hello' }]): FinishedTrace {
  const body = JSON.stringify(lines);
  return {
    id: crypto.randomUUID(),
    kind: 'RUN',
    runId: null,
    attempt: null,
    jobAttempt: null,
    integrationId: null,
    direction: null,
    triggerSource: null,
    jiraKey: null,
    freshId: null,
    ruleVersion: null,
    outcome: 'SUCCESS',
    reason: null,
    failed: false,
    startedAt: NOW - H + ++seq,
    durationMs: 10,
    lineCount: lines.length,
    droppedLines: 0,
    rawBytes: body.length,
    body,
    coalescible: true,
    records: [],
    recordsTruncated: false,
    ...patch
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-store-'));
}

/** Captures console.warn for the duration of `fn`. */
function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try { return { result: fn(), warnings }; } finally { console.warn = original; }
}

/** Every trace matching `filters`, following cursors to the end. */
function listAll(store: TraceStore, filters: TraceListFilters, limit: number, scanBudget?: number): { ids: string[]; pages: number } {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = store.list(filters, { cursor, limit, scanBudget });
    pages++;
    ids.push(...page.traces.map(t => t.id));
    if (page.nextCursor === null) return { ids, pages };
    assert.notEqual(page.nextCursor, cursor, 'the cursor moves');
    cursor = page.nextCursor;
    assert.ok(pages < 10_000);
  }
}

const raw = (store: TraceStore): Database.Database => (store as unknown as { db: Database.Database }).db;

test('the trace file sits next to the main database', () => {
  assert.equal(traceFilePath('./data/sync.db'), path.join('data', 'sync.traces.db'));
  assert.equal(traceFilePath('/var/lib/hub/main.sqlite'), '/var/lib/hub/main.traces.db');
  assert.equal(traceFilePath('/x/noext'), '/x/noext.traces.db');
});

test('an in-memory main database gives an in-memory store', () => {
  for (const mainPath of [':memory:', '']) {
    const store = TraceStore.open(mainPath);
    assert.equal(store.enabled, true);
    assert.equal(store.filePath, ':memory:');
    store.close();
  }
});

test('a new file is owner-only, incremental auto-vacuum, WAL, with the schema version', () => {
  const dir = tempDir();
  try {
    const store = TraceStore.open(path.join(dir, 'sync.db'));
    const file = path.join(dir, 'sync.traces.db');
    assert.equal(store.enabled, true);
    assert.equal(store.filePath, file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    store.write(trace());
    assert.equal(fs.statSync(`${file}-wal`).mode & 0o777, 0o600);
    const db = raw(store);
    assert.equal(db.pragma('auto_vacuum', { simple: true }), 2);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(db.pragma('secure_delete', { simple: true }), 2);
    assert.equal(db.pragma('user_version', { simple: true }), TRACE_SCHEMA_VERSION);
    store.close();
    store.close();
    // The main database is not created by the trace store.
    assert.equal(fs.existsSync(path.join(dir, 'sync.db')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing file is made owner-only and its traces are kept', () => {
  const dir = tempDir();
  try {
    const main = path.join(dir, 'sync.db');
    const first = TraceStore.open(main);
    const kept = trace();
    first.write(kept);
    first.close();
    fs.chmodSync(path.join(dir, 'sync.traces.db'), 0o644);
    const second = TraceStore.open(main);
    assert.equal(fs.statSync(path.join(dir, 'sync.traces.db')).mode & 0o777, 0o600);
    assert.equal(second.get(kept.id)?.trace.id, kept.id);
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file of another schema version is recreated', () => {
  const dir = tempDir();
  try {
    const main = path.join(dir, 'sync.db');
    const first = TraceStore.open(main);
    const old = trace();
    first.write(old);
    raw(first).pragma(`user_version = ${TRACE_SCHEMA_VERSION + 1}`);
    first.close();
    const { result: second, warnings } = captureWarnings(() => TraceStore.open(main));
    assert.equal(second.enabled, true);
    assert.equal(second.get(old.id), null);
    assert.equal(raw(second).pragma('user_version', { simple: true }), TRACE_SCHEMA_VERSION);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Recreating/);
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a foreign SQLite file without the schema version is recreated', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'sync.traces.db');
    const foreign = new Database(file);
    foreign.exec('CREATE TABLE other (x)');
    foreign.close();
    const { result: store } = captureWarnings(() => TraceStore.open(path.join(dir, 'sync.db')));
    assert.equal(store.enabled, true);
    assert.deepEqual(raw(store).prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'other'").get(), { n: 0 });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a garbage file and its stale -wal and -shm are replaced', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'sync.traces.db');
    fs.writeFileSync(file, crypto.randomBytes(8192));
    fs.writeFileSync(`${file}-shm`, crypto.randomBytes(100));
    const { result: store, warnings } = captureWarnings(() => TraceStore.open(path.join(dir, 'sync.db')));
    assert.equal(store.enabled, true);
    assert.equal(warnings.length, 1);
    const t = trace();
    store.write(t);
    assert.equal(store.get(t.id)?.trace.id, t.id);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a directory that cannot be written gives a disabled store that drops writes and reads nothing', { skip: process.getuid?.() === 0 }, () => {
  const dir = tempDir();
  try {
    fs.chmodSync(dir, 0o500);
    const { result: store, warnings } = captureWarnings(() => TraceStore.open(path.join(dir, 'sync.db')));
    assert.equal(store.enabled, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Debug traces are off/);
    const t = trace({ runId: 'r' });
    store.write(t);
    assert.equal(store.get(t.id), null);
    assert.deepEqual(store.list({}, { limit: 10 }), { traces: [], nextCursor: null });
    assert.equal(store.countByRunIds(['r']).size, 0);
    assert.deepEqual(store.status(), { enabled: false, sizeBytes: null, walBytes: null, traceCount: null, lastEvictionAt: null });
    store.close();
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('write and get round trip: summary fields, decoded lines, compressed body', async () => {
  const store = TraceStore.memory();
  const lines = [{ seq: 1, t: NOW, level: 'INFO', msg: 'start' }, { seq: 2, t: NOW + 5, level: 'ERROR', msg: 'boom', data: { status: 500 } }];
  const t = trace({
    kind: 'RUN', runId: 'job-1', attempt: 2, jobAttempt: 3, integrationId: 'rule-1', direction: 'JIRA_TO_FRESH',
    triggerSource: 'POLLING', jiraKey: 'NEF-1', freshId: 42, ruleVersion: 7, outcome: 'FAILED', reason: 'HTTP 500',
    failed: true, startedAt: NOW, durationMs: 1420, droppedLines: 3, records: ['NEF-1', '#42', 'NEF-1'], recordsTruncated: true
  }, lines);
  store.write(t);
  const got = store.get(t.id);
  assert.ok(got);
  assert.deepEqual(got.lines, lines);
  assert.deepEqual(got.trace, {
    id: t.id, kind: 'RUN', runId: 'job-1', attempt: 2, jobAttempt: 3, integrationId: 'rule-1', direction: 'JIRA_TO_FRESH',
    triggerSource: 'POLLING', jiraKey: 'NEF-1', freshId: 42, ruleVersion: 7, outcome: 'FAILED', reason: 'HTTP 500',
    failed: true, repeatCount: 1, lastAt: null, startedAt: new Date(NOW).toISOString(), durationMs: 1420, lineCount: 2,
    droppedLines: 3, rawBytes: t.body.length, storedBytes: got.trace.storedBytes, recordsTruncated: true
  });
  const stored = raw(store).prepare('SELECT body FROM trace_bodies').get() as { body: Buffer };
  assert.equal(got.trace.storedBytes, stored.body.length);
  assert.equal(zlib.gunzipSync(stored.body).toString('utf8'), t.body);
  assert.deepEqual((raw(store).prepare('SELECT record FROM trace_records ORDER BY record').all() as Array<{ record: string }>).map(r => r.record), ['#42', 'NEF-1']);
  assert.equal(store.get('missing'), null);
  store.close();
});

test('a body that cannot be decoded gives no lines and one warning', () => {
  const store = TraceStore.memory();
  const a = trace();
  const b = trace();
  store.write(a);
  store.write(b);
  raw(store).prepare('UPDATE trace_bodies SET body = ?').run(Buffer.from('not gzip'));
  const { result, warnings } = captureWarnings(() => [store.get(a.id), store.get(b.id)]);
  assert.deepEqual(result.map(r => r?.lines), [[], []]);
  assert.equal(result[0]?.trace.id, a.id);
  assert.equal(warnings.length, 1);
  store.close();
});

test('a write that fails is dropped with one warning and never throws', () => {
  const store = TraceStore.memory();
  const t = trace();
  store.write(t);
  const { warnings } = captureWarnings(() => {
    store.write(t);
    store.write(t);
  });
  assert.equal(warnings.length, 1);
  assert.equal(store.status().traceCount, 1);
  store.close();
  store.write(trace());
});

test('identical consecutive deferrals of a run are coalesced; a different reason is not', () => {
  const store = TraceStore.memory();
  const first = trace({ runId: 'job', outcome: 'DEFERRED', reason: 'connection unreadable', startedAt: NOW });
  store.write(first);
  store.write(trace({ runId: 'job', outcome: 'DEFERRED', reason: 'connection unreadable', startedAt: NOW + 60_000 }));
  store.write(trace({ runId: 'job', outcome: 'DEFERRED', reason: 'connection unreadable', startedAt: NOW + 120_000 }));
  let page = store.list({ runId: 'job' }, { limit: 10 }).traces;
  assert.equal(page.length, 1);
  assert.equal(page[0].id, first.id);
  assert.equal(page[0].repeatCount, 3);
  assert.equal(page[0].lastAt, new Date(NOW + 120_000).toISOString());
  store.write(trace({ runId: 'job', outcome: 'DEFERRED', reason: 'rate limit', startedAt: NOW + 180_000 }));
  // Another run's identical deferral is its own row.
  store.write(trace({ runId: 'other', outcome: 'DEFERRED', reason: 'connection unreadable' }));
  page = store.list({ runId: 'job' }, { limit: 10 }).traces;
  assert.deepEqual(page.map(t => [t.reason, t.repeatCount]), [['rate limit', 1], ['connection unreadable', 3]]);
  // A deferral after another outcome is not coalesced with an older one.
  store.write(trace({ runId: 'job', outcome: 'RETRY', reason: 'HTTP 500', failed: true }));
  store.write(trace({ runId: 'job', outcome: 'DEFERRED', reason: 'rate limit' }));
  assert.equal(store.list({ runId: 'job' }, { limit: 10 }).traces.length, 4);
  // No run id: never coalesced.
  store.write(trace({ outcome: 'DEFERRED', reason: 'x' }));
  store.write(trace({ outcome: 'DEFERRED', reason: 'x' }));
  assert.equal(store.list({ kind: 'RUN' }, { limit: 50 }).traces.filter(t => t.reason === 'x').length, 2);
  store.close();
});

test('a failed trace marks the earlier traces of its run failed, never later ones or other runs', () => {
  const store = TraceStore.memory();
  const deferred = trace({ runId: 'job', outcome: 'DEFERRED', reason: 'rate limit' });
  const noChange = trace({ runId: 'job', outcome: 'NO_CHANGE' });
  const other = trace({ runId: 'job-2', outcome: 'SUCCESS' });
  store.write(deferred);
  store.write(noChange);
  store.write(other);
  store.write(trace({ runId: 'job', outcome: 'RETRY', failed: true }));
  const later = trace({ runId: 'job', outcome: 'SUCCESS' });
  store.write(later);
  assert.equal(store.get(deferred.id)?.trace.failed, true);
  assert.equal(store.get(noChange.id)?.trace.failed, true);
  assert.equal(store.get(other.id)?.trace.failed, false);
  assert.equal(store.get(later.id)?.trace.failed, false);
  store.close();
});

test('a deferral that did something keeps its own trace and still marks its run failed', () => {
  const store = TraceStore.memory();
  const first = trace({ runId: 'job', outcome: 'DEFERRED', reason: 'Provider rate limit' });
  store.write(first);
  // A rate limit met after a remote write (or with a WARN line, or failed) is not a repeat of the first deferral.
  const wrote = trace({ runId: 'job', outcome: 'DEFERRED', reason: 'Provider rate limit', coalescible: false, failed: true });
  store.write(wrote);
  assert.equal(store.get(first.id)?.trace.repeatCount, 1);
  assert.equal(store.get(first.id)?.trace.failed, true, 'the earlier trace of the run is kept for the failed retention');
  assert.equal(store.get(wrote.id)?.trace.repeatCount, 1);
  // A quiet deferral after it does not fold into the one that wrote.
  const quiet = trace({ runId: 'job', outcome: 'DEFERRED', reason: 'Provider rate limit' });
  store.write(quiet);
  assert.ok(store.get(quiet.id), 'stored as its own row');
  assert.equal(store.get(wrote.id)?.trace.repeatCount, 1);
  store.close();
});

test('the failed propagation and the bounds use indexed plans, never a scan of the table', () => {
  const store = TraceStore.memory();
  const db = (store as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): Array<{ detail: string }> } } }).db;
  const plan = (sql: string, ...args: unknown[]) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join(' | ');
  assert.match(plan('UPDATE traces INDEXED BY idx_traces_run SET failed = 1 WHERE run_id = ? AND failed = 0', 'job'), /USING INDEX idx_traces_run/);
  const bounds = plan('SELECT (SELECT MIN(rowid) FROM traces) AS lo, (SELECT MAX(rowid) FROM traces) AS hi');
  assert.doesNotMatch(bounds, /SCAN traces/);
  store.close();
});

test('no size check runs before the configured cap is known', async () => {
  const store = TraceStore.memory();
  for (let i = 0; i < 450; i++) store.write(trace());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.status().lastEvictionAt, null);
  assert.equal(store.list({}, { limit: 200 }).traces.length, 200);
  store.setMaxMb(1024);
  store.close();
});

test('a to bound limits the walk to the rows written before it plus the longest execution', () => {
  const store = TraceStore.memory();
  const old = trace({ startedAt: NOW - 3 * D, durationMs: 1000 });
  store.write(old);
  for (let i = 0; i < 50; i++) store.write(trace({ startedAt: NOW - H + i, durationMs: 10 }));
  const page = store.list({ to: NOW - 2 * D }, { limit: 10, scanBudget: 5 });
  assert.deepEqual(page.traces.map(t => t.id), [old.id], 'found within a budget smaller than the newer rows');
  assert.equal(page.nextCursor, null);
  store.close();
});

test('record search finds a trace by Jira key or ticket reference', () => {
  const store = TraceStore.memory();
  const a = trace({ jiraKey: 'NEF-1', records: ['NEF-1', '#42'] });
  const b = trace({ kind: 'POLL', records: ['NEF-1', 'NEF-2', '#7'] });
  const c = trace({ records: ['NEF-10'] });
  for (const t of [a, b, c]) store.write(t);
  assert.deepEqual(store.list({ record: 'NEF-1' }, { limit: 10 }).traces.map(t => t.id), [b.id, a.id]);
  assert.deepEqual(store.list({ record: '#42' }, { limit: 10 }).traces.map(t => t.id), [a.id]);
  assert.deepEqual(store.list({ record: 'NEF-1', kind: 'POLL' }, { limit: 10 }).traces.map(t => t.id), [b.id]);
  assert.deepEqual(store.list({ record: 'NEF-3' }, { limit: 10 }), { traces: [], nextCursor: null });
  store.close();
});

test('filters combine: kind, rule, direction, failed, run, time range', () => {
  const store = TraceStore.memory();
  const all = [
    trace({ kind: 'POLL', integrationId: 'r1', direction: 'JIRA_TO_FRESH', outcome: 'FOUND', startedAt: NOW - 3 * H, durationMs: 100 }),
    trace({ kind: 'RUN', integrationId: 'r1', direction: 'JIRA_TO_FRESH', runId: 'j1', startedAt: NOW - 2 * H, durationMs: 100 }),
    trace({ kind: 'RUN', integrationId: 'r1', direction: 'FRESH_TO_JIRA', runId: 'j2', outcome: 'FAILED', failed: true, startedAt: NOW - H, durationMs: 100 }),
    trace({ kind: 'RUN', integrationId: 'r2', direction: 'FRESH_TO_JIRA', runId: 'j3', startedAt: NOW - 30 * 60_000, durationMs: 100 }),
    trace({ kind: 'POLL', integrationId: 'r2', direction: 'FRESH_TO_JIRA', outcome: 'EMPTY', startedAt: NOW - 10 * 60_000, durationMs: 100 })
  ];
  for (const t of all) store.write(t);
  const ids = (filters: TraceListFilters) => store.list(filters, { limit: 50 }).traces.map(t => all.findIndex(a => a.id === t.id));
  assert.deepEqual(ids({}), [4, 3, 2, 1, 0]);
  assert.deepEqual(ids({ kind: 'POLL' }), [4, 0]);
  assert.deepEqual(ids({ integrationId: 'r1' }), [2, 1, 0]);
  assert.deepEqual(ids({ integrationId: 'r1', direction: 'FRESH_TO_JIRA' }), [2]);
  assert.deepEqual(ids({ failed: true }), [2]);
  assert.deepEqual(ids({ failed: false, kind: 'RUN' }), [3, 1]);
  assert.deepEqual(ids({ runId: 'j3' }), [3]);
  assert.deepEqual(ids({ runId: 'j3', integrationId: 'r1' }), []);
  assert.deepEqual(ids({ from: NOW - 2 * H }), [4, 3, 2, 1]);
  assert.deepEqual(ids({ to: NOW - H }), [1, 0]);
  assert.deepEqual(ids({ from: NOW - 2 * H, to: NOW - 20 * 60_000, integrationId: 'r2' }), [3]);
  assert.deepEqual(ids({ from: NOW + H }), []);
  store.close();
});

test('the from bound keeps a long execution that ended after shorter ones started later', () => {
  const store = TraceStore.memory();
  const short = trace({ startedAt: NOW - 50 * 60_000, durationMs: 1000 });
  const long = trace({ startedAt: NOW - 59 * 60_000, durationMs: 20 * 60_000 });
  const before = trace({ startedAt: NOW - 2 * H, durationMs: 1000 });
  // Written in end order: `before`, then `short`, then `long`.
  for (const t of [before, short, long]) store.write(t);
  assert.deepEqual(store.list({ from: NOW - H }, { limit: 10 }).traces.map(t => t.id), [long.id, short.id]);
  store.close();
});

test('cursor paging lists every trace once, newest first', () => {
  const store = TraceStore.memory();
  const written: string[] = [];
  for (let i = 0; i < 1234; i++) {
    const t = trace({ integrationId: i % 3 === 0 ? 'r1' : 'r2', kind: i % 2 === 0 ? 'RUN' : 'POLL' });
    written.push(t.id);
    store.write(t);
  }
  const newestFirst = [...written].reverse();
  const plain = listAll(store, {}, 200);
  assert.deepEqual(plain.ids, newestFirst);
  assert.equal(plain.pages, 7);
  const byRule = listAll(store, { integrationId: 'r1' }, 37);
  assert.deepEqual(byRule.ids, newestFirst.filter((_, i) => (1233 - i) % 3 === 0));
  const polls = listAll(store, { kind: 'POLL' }, 50);
  assert.deepEqual(polls.ids, newestFirst.filter((_, i) => (1233 - i) % 2 === 1));
  // The limit is capped at 200.
  assert.equal(store.list({}, { limit: 10_000 }).traces.length, 200);
  // A cursor that is not a rowid ends the listing.
  assert.deepEqual(store.list({}, { cursor: 'abc', limit: 10 }), { traces: [], nextCursor: null });
  store.close();
});

test('the scan budget ends a page early with a cursor to continue', () => {
  const store = TraceStore.memory();
  const rare: string[] = [];
  for (let i = 0; i < 2600; i++) {
    const t = trace(i === 3 || i === 1500 ? { kind: 'POLL' } : {});
    if (t.kind === 'POLL') rare.unshift(t.id);
    store.write(t);
  }
  const first = store.list({ kind: 'POLL' }, { limit: 10, scanBudget: 1000 });
  assert.deepEqual(first.traces, []);
  assert.ok(first.nextCursor);
  const second = store.list({ kind: 'POLL' }, { limit: 10, scanBudget: 1000, cursor: first.nextCursor });
  assert.deepEqual(second.traces.map(t => t.id), [rare[0]]);
  assert.ok(second.nextCursor);
  const all = listAll(store, { kind: 'POLL' }, 10, 1000);
  assert.deepEqual(all.ids, rare);
  assert.equal(all.pages, 3);
  // The indexed walks are bounded the same way.
  for (let i = 0; i < 1200; i++) store.write(trace({ integrationId: 'busy', kind: i === 0 ? 'POLL' : 'RUN' }));
  const indexed = listAll(store, { integrationId: 'busy', kind: 'POLL' }, 10, 500);
  assert.equal(indexed.ids.length, 1);
  assert.equal(indexed.pages, 3);
  store.close();
});

test('purge removes traces past their window: normal after traceHours, failed after failedTraceDays', async () => {
  const store = TraceStore.memory();
  const config = { traceHours: 24, failedTraceDays: 7, maxMb: 1024 };
  const recent = trace({ startedAt: NOW - 23 * H });
  const old = trace({ startedAt: NOW - 25 * H, records: ['NEF-1'] });
  const failedMid = trace({ startedAt: NOW - 3 * D, failed: true, outcome: 'FAILED' });
  const failedOld = trace({ startedAt: NOW - 8 * D, failed: true, outcome: 'FAILED', records: ['#9'] });
  const veryOld = trace({ startedAt: NOW - 9 * D });
  for (const t of [veryOld, failedOld, failedMid, old, recent]) store.write(t);
  // Enough failed traces inside the normal window's range to need several keyset batches.
  for (let i = 0; i < 1100; i++) store.write(trace({ startedAt: NOW - 2 * D + i, failed: true, outcome: 'RETRY' }));
  const result = await store.purge(config, NOW);
  assert.deepEqual(result, { expired: 3, evicted: 0 });
  assert.equal(store.get(recent.id)?.trace.id, recent.id);
  assert.equal(store.get(failedMid.id)?.trace.id, failedMid.id);
  for (const gone of [old, failedOld, veryOld]) assert.equal(store.get(gone.id), null);
  const db = raw(store);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM trace_records').get(), { n: 0 });
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM trace_bodies').get(), { n: 1102 });
  // The failed window is never shorter than the normal one.
  const store2 = TraceStore.memory();
  const failed = trace({ startedAt: NOW - 3 * D, failed: true });
  store2.write(failed);
  assert.deepEqual(await store2.purge({ traceHours: 168, failedTraceDays: 1, maxMb: 1024 }, NOW), { expired: 0, evicted: 0 });
  assert.ok(store2.get(failed.id));
  store.close();
  store2.close();
});

test('purge on a file store truncates the WAL and releases free pages', async () => {
  const dir = tempDir();
  try {
    const store = TraceStore.open(path.join(dir, 'sync.db'));
    const big = crypto.randomBytes(30_000).toString('base64');
    for (let i = 0; i < 100; i++) store.write(trace({ startedAt: NOW - 2 * D }, [{ seq: 1, t: NOW, level: 'INFO', msg: big }]));
    const before = store.status();
    assert.equal(before.traceCount, 100);
    assert.ok((before.walBytes ?? 0) > 0);
    assert.deepEqual(await store.purge({ traceHours: 24, failedTraceDays: 7, maxMb: 1024 }, NOW), { expired: 100, evicted: 0 });
    const after = store.status();
    assert.equal(after.traceCount, 0);
    assert.equal(after.walBytes, 0);
    assert.ok((after.sizeBytes ?? Infinity) < (before.sizeBytes ?? 0) / 4, `${after.sizeBytes} < ${before.sizeBytes}/4`);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('above the size cap the oldest traces that did not fail go first, then the oldest failed ones', async () => {
  const store = TraceStore.memory();
  const written: Array<{ id: string; failed: boolean }> = [];
  for (let i = 0; i < 40; i++) {
    const failed = i % 2 === 1;
    const t = trace({ failed, outcome: failed ? 'FAILED' : 'SUCCESS' }, [{ seq: 1, t: NOW, level: 'INFO', msg: crypto.randomBytes(15_000).toString('base64') }]);
    written.push({ id: t.id, failed });
    store.write(t);
  }
  const used = (): number => {
    const db = raw(store);
    return ((db.pragma('page_count', { simple: true }) as number) - (db.pragma('freelist_count', { simple: true }) as number)) * (db.pragma('page_size', { simple: true }) as number);
  };
  // A cap that the 20 failed traces alone exceed.
  const maxMb = (used() * 0.35) / (1024 * 1024);
  assert.equal(store.status().lastEvictionAt, null);
  const result = await store.purge({ traceHours: 24, failedTraceDays: 7, maxMb }, NOW);
  assert.equal(result.expired, 0);
  assert.ok(result.evicted > 20);
  assert.ok(used() <= maxMb * 1024 * 1024 * 0.9);
  const left = written.filter(w => store.get(w.id) !== null);
  assert.ok(left.length > 0);
  assert.ok(left.every(w => w.failed), 'every trace that did not fail went first');
  const failedIds = written.filter(w => w.failed).map(w => w.id);
  assert.deepEqual(left.map(w => w.id), failedIds.slice(failedIds.length - left.length), 'the newest failed traces stay');
  assert.ok(store.status().lastEvictionAt);
  store.close();
});

test('every 200 writes a size check evicts above the cap of the last purge', async () => {
  const store = TraceStore.memory();
  await store.purge({ traceHours: 24, failedTraceDays: 7, maxMb: 0.2 }, NOW);
  for (let i = 0; i < 199; i++) store.write(trace({}, [{ seq: 1, t: NOW, level: 'INFO', msg: crypto.randomBytes(3000).toString('base64') }]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.status().traceCount, 199);
  store.write(trace());
  for (let i = 0; i < 20 && store.status().lastEvictionAt === null; i++) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(store.status().lastEvictionAt);
  assert.ok((store.status().traceCount ?? 0) < 200);
  store.close();
});

test('purge after close and of an empty store does nothing', async () => {
  const store = TraceStore.memory();
  assert.deepEqual(await store.purge({ traceHours: 1, failedTraceDays: 1, maxMb: 100 }, NOW), { expired: 0, evicted: 0 });
  store.close();
  assert.deepEqual(await store.purge({ traceHours: 1, failedTraceDays: 1, maxMb: 100 }, NOW), { expired: 0, evicted: 0 });
});

test('countByRunIds counts traces per run in chunks', () => {
  const store = TraceStore.memory();
  store.write(trace({ runId: 'a' }));
  store.write(trace({ runId: 'a', outcome: 'RETRY', failed: true }));
  store.write(trace({ runId: 'b' }));
  store.write(trace({ kind: 'POLL' }));
  const ids = Array.from({ length: 1200 }, (_, i) => `x${i}`).concat(['a', 'b', 'a']);
  assert.deepEqual([...store.countByRunIds(ids)].sort(), [['a', 2], ['b', 1]]);
  assert.equal(store.countByRunIds([]).size, 0);
  store.close();
});

test('status reports size, count and WAL; a closed store is off', () => {
  const dir = tempDir();
  try {
    const memory = TraceStore.memory();
    memory.write(trace());
    const status = memory.status();
    assert.equal(status.enabled, true);
    assert.equal(status.traceCount, 1);
    assert.equal(status.walBytes, null);
    assert.ok((status.sizeBytes ?? 0) > 0);
    memory.close();
    assert.equal(memory.status().enabled, false);
    assert.equal(memory.get('x'), null);

    const file = TraceStore.open(path.join(dir, 'sync.db'));
    assert.equal(file.status().traceCount, 0);
    file.write(trace());
    assert.ok((file.status().walBytes ?? 0) > 0);
    file.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('get sanitizes a body on the way out (a trace written before a redaction rule existed)', () => {
  const store = TraceStore.memory();
  const raw = trace({}, [{ seq: 1, t: NOW, level: 'INFO', msg: 'see https://site.test/?return=https://cdn.test/img?token=OLD-SECRET' }]);
  store.write(raw);
  const got = store.get(raw.id);
  assert.equal(got?.lines[0].msg, 'see https://site.test/?return=https://cdn.test/img?token=[redacted]');
  store.close();
});

test('list and get sanitize a stored reason on the way out', () => {
  const store = TraceStore.memory();
  const raw = trace({ reason: 'Download failed: https://cdn.test/x?return=https%253A%252F%252Fh%252Fy%253Ftoken%253DOLDREASON' });
  store.write(raw);
  for (const summary of [store.list({}, { limit: 10 }).traces[0], store.get(raw.id)!.trace]) {
    assert.ok(!summary.reason!.includes('OLDREASON'), summary.reason!);
  }
  store.close();
});
