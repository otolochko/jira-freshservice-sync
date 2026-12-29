import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { CreationScanIncompleteError, createWithRecovery, findFreshCreationMarker, needsCreationRecoveryReview } from '../services/sync/creationRecovery.js';
import { deliverSideEffect, throwSideEffectFailures } from '../services/sync/sideEffectRecovery.js';
import type { TraceLine } from '../types/index.js';

// Decision lines of creation recovery and side-effect delivery (Project Pitfalls §48): additive, outcomes unchanged.

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const find = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));

/** Runs `fn` in a trace session and returns the trace and what `fn` returned or threw. */
async function traced<T>(fn: () => Promise<T> | T): Promise<{ trace: FinishedTrace; result?: T; error?: unknown }> {
  const { traces, sink } = collector();
  let result: T | undefined;
  let error: unknown;
  try { result = await runTraced(sink, { kind: 'RUN', runId: 'r' }, async () => fn()); } catch (err) { error = err; }
  return { trace: traces[0], result, error };
}
const httpError = (status: number) => Object.assign(new Error(`Provider rejected ${status}`), { response: { status } });

// --- createWithRecovery ---

function creation(db: AppDatabase, overrides: Record<string, unknown> = {}) {
  return { db, direction: 'JIRA_TO_FRESH' as const, sourceId: 'P-1', sourceConnectionId: '', integrationId: 'rule', valid: (value: any) => Boolean(value?.id),
    create: async () => ({ id: 7 }), ...overrides };
}

test('a new creation intent and its stored result are traced', async () => {
  const db = new AppDatabase(':memory:');
  try {
    let marker = '';
    const { trace, result } = await traced(() => createWithRecovery<any>(creation(db, { create: async (m: string) => { marker = m; return { id: 7 }; } }) as any));
    assert.deepEqual(result, { id: 7 });
    const created = find(trace, `New creation intent ${marker}: creating`);
    assert.equal(created?.level, 'INFO');
    assert.deepEqual({ ...(created?.data as any), createdAt: undefined }, { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', marker, createdAt: undefined });
    assert.match((created?.data as any).createdAt, /^\d{4}-\d\d-\d\dT/);
    const stored = find(trace, `Create result stored in intent ${marker}`);
    assert.equal(stored?.level, 'DEBUG');
    assert.deepEqual((stored?.data as any).result, { id: 7 });

    // A second call finds the stored result.
    const again = await traced(() => createWithRecovery<any>(creation(db, { create: async () => assert.fail('no second create') }) as any));
    assert.deepEqual(again.result, { id: 7 });
    assert.equal(find(again.trace, 'Creation already succeeded in an earlier attempt: re-using the stored result 7')?.level, 'INFO');
  } finally { db.close(); }
});

test('a 4xx rejection marks the intent rejected, the next run re-uses it; any other failure leaves it open', async () => {
  const db = new AppDatabase(':memory:');
  try {
    let marker = '';
    const first = await traced(() => createWithRecovery<any>(creation(db, { create: async (m: string) => { marker = m; throw httpError(422); } }) as any));
    assert.equal((first.error as any).response.status, 422, 'the original error is thrown');
    const rejected = find(first.trace, `Create answered HTTP 422: intent ${marker} marked rejected, a later run may create again`);
    assert.equal(rejected?.level, 'INFO');
    assert.equal((rejected?.data as any).status, 422);

    const second = await traced(() => createWithRecovery<any>(creation(db, { create: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); } }) as any));
    assert.equal((second.error as any).code, 'ECONNRESET');
    assert.match(find(second.trace, new RegExp(`^Re-using rejected creation intent ${marker} \\(created \\d{4}-`))!.msg, /\): creating again$/);
    const unknown = find(second.trace, `Create failed without a definite answer (ECONNRESET): intent ${marker} stays open, the next run searches for its marker`);
    assert.equal(unknown?.level, 'INFO');
    assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-1', '')?.rejected, false);

    const server = new AppDatabase(':memory:');
    try {
      const failed = await traced(() => createWithRecovery<any>(creation(server, { create: async () => { throw httpError(500); } }) as any));
      assert.ok(find(failed.trace, /^Create failed without a definite answer \(500\)/));
    } finally { server.close(); }
  } finally { db.close(); }
});

test('an invalid create response is traced before the throw', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const { trace, error } = await traced(() => createWithRecovery<any>(creation(db, { create: async () => ({ key: 'X-9' }), valid: () => false }) as any));
    assert.match((error as Error).message, /^Invalid create response for JIRA_TO_FRESH P-1; reconcile marker syncintent/);
    const line = find(trace, /^Create returned an invalid response \(X-9\)/);
    assert.equal(line?.level, 'INFO');
    assert.deepEqual((line?.data as any).result, { key: 'X-9' });
  } finally { db.close(); }
});

test('an intent reserved by another rule is traced before the throw', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const intent = db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'other', '');
    const { trace, error } = await traced(() => createWithRecovery<any>(creation(db, { create: async () => assert.fail('never created') }) as any));
    assert.match((error as Error).message, /already reserved by integration other/);
    const line = find(trace, 'Creation intent of JIRA_TO_FRESH P-1 is reserved by rule other: not created');
    assert.equal(line?.level, 'INFO');
    assert.equal((line?.data as any).marker, intent.marker);
  } finally { db.close(); }
});

test('the marker search of an open intent: one match recovers, none or several stay unknown, a failed search is wrapped', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const intent = db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', '');
    const run = (matches: unknown[] | Error) => traced(() => createWithRecovery<any>(creation(db, {
      find: async () => { if (matches instanceof Error) throw matches; return matches; }, create: async () => assert.fail('never created') }) as any));

    const none = await run([]);
    assert.match((none.error as Error).message, /^Creation outcome unknown for JIRA_TO_FRESH P-1/);
    assert.equal(find(none.trace, `Marker search for ${intent.marker} found 0 records []`)?.level, 'INFO');
    assert.equal(find(none.trace, `Creation outcome unknown for intent ${intent.marker}: 0 matches`)?.level, 'INFO');

    const many = await run([{ id: 1 }, { key: 'K-2' }]);
    assert.match((many.error as Error).message, /^Creation outcome unknown/);
    assert.deepEqual((find(many.trace, `Marker search for ${intent.marker} found 2 records [1, K-2]`)?.data as any).matches, ['1', 'K-2']);
    assert.ok(find(many.trace, `Creation outcome unknown for intent ${intent.marker}: 2 matches`));

    const failed = await run(new Error('search down'));
    assert.equal((failed.error as Error).message, `Creation lookup failed for JIRA_TO_FRESH P-1, marker ${intent.marker}: search down`);
    assert.equal(find(failed.trace, `Marker search for ${intent.marker} failed: search down`)?.level, 'INFO');

    const one = await run([{ id: 5 }]);
    assert.deepEqual(one.result, { id: 5 });
    assert.ok(find(one.trace, `Marker search for ${intent.marker} found 1 records [5]`));
    assert.equal(find(one.trace, 'Recovered the record created by an earlier attempt: 5')?.level, 'INFO');
    assert.equal(find(one.trace, /^Creation outcome unknown/), undefined);
  } finally { db.close(); }
});

test('an open intent without a search is unknown', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const intent = db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule', '');
    const { trace, error } = await traced(() => createWithRecovery<any>(creation(db, { direction: 'FRESH_TO_JIRA', sourceId: '42' }) as any));
    assert.match((error as Error).message, /^Creation outcome unknown for FRESH_TO_JIRA 42/);
    assert.ok(find(trace, `Creation outcome unknown for intent ${intent.marker}: no marker search available`));
  } finally { db.close(); }
});

// --- needsCreationRecoveryReview ---

test('a recovered legacy creation without a snapshot is a WARN, and only in the branch that quarantines it', async () => {
  const saved: any[] = [];
  const db: any = { getCreationIntent: () => null, saveSyncLink: (link: any) => saved.push(link) };
  const link = () => ({ id: 'link-1', freshTicketId: 42, freshConnectionId: 'fc', metadata: { pendingCreationRecovery: 'FRESH_TO_JIRA' } }) as any;
  const first = await traced(() => needsCreationRecoveryReview(db, link(), 'fc'));
  assert.equal(first.result, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].metadata.creationRecoveryNeedsReview, true);
  const warn = find(first.trace, 'Creation recovery of link link-1 needs operator review: the creation snapshot of intent none is unavailable');
  assert.equal(warn?.level, 'WARN');

  const already = await traced(() => needsCreationRecoveryReview(db, { ...link(), metadata: { creationRecoveryNeedsReview: true } }, 'fc'));
  assert.equal(already.result, true);
  const other = await traced(() => needsCreationRecoveryReview(db, { ...link(), metadata: {} }, 'fc'));
  assert.equal(other.result, false);
  assert.equal(find(already.trace, /needs operator review/), undefined);
  assert.equal(find(other.trace, /needs operator review/), undefined);
  assert.equal(saved.length, 1);
});

// --- findFreshCreationMarker ---

const MARKER = `syncintent${'a'.repeat(32)}`;
const ticket = (id: number, description?: string) => ({ id, ...(description === undefined ? {} : { description }) }) as any;

test('the marker scan traces each page and one summary at its return', async () => {
  const page1 = Array.from({ length: 30 }, (_, i) => ticket(i + 1, i === 3 ? `body ${MARKER}` : 'other'));
  const page2 = [ticket(101), ticket(102, 'x')];
  const read: number[] = [];
  const client: any = {
    getUpdatedTickets: async (_since: string, page: number) => page === 1 ? page1 : page2,
    getTicket: async (id: number) => { read.push(id); return id === 101 ? ticket(id, MARKER) : page1[id - 1]; }
  };
  const { trace, result } = await traced(() => findFreshCreationMarker(client, MARKER, new Date().toISOString()));
  assert.deepEqual(result!.map(t => t.id), [4, 101]);
  assert.deepEqual(read, [4, 101]);
  const first = find(trace, 'Freshworks marker scan page 1: 30 tickets, 0 read for their description, matches [4]');
  assert.equal(first?.level, 'DEBUG');
  assert.equal((first?.data as any).ids.length, 30);
  const second = find(trace, 'Freshworks marker scan page 2: 2 tickets, 1 read for their description, matches [101]');
  assert.equal(second?.level, 'DEBUG');
  const summary = find(trace, `Freshworks marker scan for ${MARKER}: 2 pages, 32 tickets, matches [4, 101]`);
  assert.equal(summary?.level, 'INFO');
  assert.deepEqual(summary?.data, { marker: MARKER, pages: 2, tickets: 32, matches: [4, 101] });
});

test('a bounded scan stops at its first match, the page ids in a line are capped at 100, an empty scan says so', async () => {
  const big = Array.from({ length: 150 }, (_, i) => ticket(i + 1, i === 120 ? MARKER : 'other'));
  const client: any = { getUpdatedTickets: async () => big, getTicket: async () => assert.fail('descriptions are listed') };
  const bounded = await traced(() => findFreshCreationMarker(client, MARKER, new Date().toISOString(), { maxPages: 3 }));
  assert.deepEqual(bounded.result!.map(t => t.id), [121]);
  const page = find(bounded.trace, /^Freshworks marker scan page 1:/);
  assert.equal((page?.data as any).ids.length, 100);
  assert.ok(find(bounded.trace, `Freshworks marker scan for ${MARKER}: 1 pages, 150 tickets, matches [121]`));

  const clean = await traced(() => findFreshCreationMarker({ getUpdatedTickets: async () => [ticket(1, 'a'), ticket(2, 'longer')],
    getTicket: async (id: number) => ticket(id, 'longer') } as any, MARKER, new Date().toISOString()));
  assert.deepEqual(clean.result, []);
  assert.ok(find(clean.trace, 'Freshworks marker scan: 1 tickets read to check that the listing gives whole descriptions, matches []'));

  const empty = await traced(() => findFreshCreationMarker({ getUpdatedTickets: async () => [], getTicket: async () => assert.fail('none') } as any, MARKER, new Date().toISOString()));
  assert.deepEqual(empty.result, []);
  assert.ok(find(empty.trace, `Freshworks marker scan for ${MARKER}: 1 pages, 0 tickets, matches []`));
});

test('the scan limits still throw as before with a trace session', async () => {
  const full = Array.from({ length: 30 }, (_, i) => ticket(i + 1, 'other'));
  const client: any = { getUpdatedTickets: async () => full, getTicket: async () => assert.fail('listed') };
  const { error } = await traced(() => findFreshCreationMarker(client, MARKER, new Date().toISOString(), { maxPages: 2 }));
  assert.ok(error instanceof CreationScanIncompleteError);
  assert.match((error as Error).message, /more than 2 pages/);
});

// --- deliverSideEffect and throwSideEffectFailures ---

const identity = { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'i', linkId: 'pair', sourceId: '101', marker: '[###jira-sync-hub:test|101]' };

test('deliverSideEffect traces a reservation and the created result, then the stored result', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const created = await traced(() => deliverSideEffect({ db, identity, find: async () => [], create: async () => ({ id: 'c1', extra: 'dropped' }) }));
    assert.deepEqual(created.result, { id: 'c1', extra: 'dropped' });
    const base = { kind: identity.kind, sourceId: '101', marker: identity.marker };
    assert.deepEqual(find(created.trace, /found 0 remote items/)?.data, { ...base, reservation: 'none' });
    assert.deepEqual(find(created.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: reservation taken, creating')?.data, base);
    const done = find(created.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: created c1');
    assert.equal(done?.level, 'DEBUG');
    assert.deepEqual((done?.data as any).result, { id: 'c1' });

    const again = await traced(() => deliverSideEffect({ db, identity, find: async () => assert.fail('stored'), create: async () => assert.fail('stored') }));
    assert.deepEqual(again.result, { id: 'c1' });
    assert.equal(find(again.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: stored result c1 reused')?.level, 'INFO');
  } finally { db.close(); }
});

test('deliverSideEffect traces a find of one match, of several, and a held outcome', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const many = await traced(() => deliverSideEffect({ db, identity, find: async () => [{ id: 1 }, { id: 2 }], create: async () => assert.fail('no create') }));
    assert.match((many.error as Error).message, /^Multiple remote items match/);
    assert.equal(find(many.trace, /the marker search found 2 remote items \[1, 2\]/)?.level, 'INFO');

    const one = await traced(() => deliverSideEffect({ db, identity, find: async () => [{ id: 9, body: 'x' }], create: async () => assert.fail('no create') }));
    assert.deepEqual(one.result, { id: 9, body: 'x' });
    assert.equal(find(one.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: the marker search found 9, recovered and intent recorded')?.level, 'INFO');

    const held = { ...identity, sourceId: '102', marker: '[###jira-sync-hub:test|102]' };
    await assert.rejects(deliverSideEffect({ db, identity: held, find: async () => [], create: async () => { throw new Error('socket'); } }), /socket/);
    const retry = await traced(() => deliverSideEffect({ db, identity: held, find: async () => [], create: async () => assert.fail('held') }));
    assert.match((retry.error as Error).message, /^Side-effect outcome unknown for COMMENT_JIRA_TO_FRESH 102/);
    assert.ok(find(retry.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 102: outcome unknown, a reservation from an earlier attempt is held'));
  } finally { db.close(); }
});

test('deliverSideEffect traces a rejected create (reservation deleted), an uncertain one (kept), an invalid response and a reservation conflict', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rejected = await traced(() => deliverSideEffect({ db, identity, find: async () => [], create: async () => { throw httpError(422); } }));
    assert.equal((rejected.error as any).response.status, 422);
    assert.equal(find(rejected.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: create rejected with HTTP 422, reservation deleted')?.level, 'INFO');
    assert.equal(db.getSideEffectIntent(JSON.stringify([identity.kind, identity.integrationId, identity.linkId, identity.sourceId])), null);

    const uncertain = await traced(() => deliverSideEffect({ db, identity, find: async () => [], create: async () => { throw httpError(503); } }));
    assert.equal((uncertain.error as any).response.status, 503);
    assert.ok(find(uncertain.trace, 'Side-effect COMMENT_JIRA_TO_FRESH 101: create failed without a definite answer (503), reservation kept'));

    const invalid = { ...identity, sourceId: '103', marker: '[###jira-sync-hub:test|103]' };
    const bad = await traced(() => deliverSideEffect({ db, identity: invalid, find: async () => [], create: async () => ({ nothing: true }), valid: (r: any) => Boolean(r.id) }));
    assert.match((bad.error as Error).message, /^Invalid remote response for/);
    assert.ok(find(bad.trace, /^Side-effect COMMENT_JIRA_TO_FRESH 103: invalid remote response/));

    const conflict = { ...identity, sourceId: '104', marker: '[###jira-sync-hub:test|104]' };
    const raced = await traced(() => deliverSideEffect({ db, identity: conflict, find: async () => [],
      create: async () => assert.fail('conflict'), prepare: async () => { db.beginSideEffectIntent(JSON.stringify([conflict.kind, conflict.integrationId, conflict.linkId, conflict.sourceId]), conflict); } }));
    assert.match((raced.error as Error).message, /^Side-effect already reserved for/);
    assert.ok(find(raced.trace, /^Side-effect COMMENT_JIRA_TO_FRESH 104: reservation conflict/));
  } finally { db.close(); }
});

test('throwSideEffectFailures traces one WARN per failure and throws what it threw before', async () => {
  const one = httpError(404);
  const single = await traced(() => throwSideEffectFailures([one]));
  assert.equal(single.error, one, 'a single failure is rethrown as it is');
  const warns = linesOf(single.trace).filter(line => line.level === 'WARN');
  assert.equal(warns.length, 1);
  assert.match(warns[0].msg, /^Side-effect delivery failed \(1 of 1\): NOT_FOUND: /);

  const rate = httpError(429);
  const auth = httpError(401);
  const aggregate = await traced(() => throwSideEffectFailures([auth, rate]));
  assert.ok(aggregate.error instanceof AggregateError);
  assert.equal((aggregate.error as AggregateError).message, '2 side-effect deliveries failed; retry or reconcile failed items');
  assert.equal((aggregate.error as AggregateError).cause, rate, 'the rate limit stays the most actionable');
  const aggregateWarns = linesOf(aggregate.trace).filter(line => line.level === 'WARN').map(line => line.msg);
  assert.equal(aggregateWarns.length, 2);
  assert.match(aggregateWarns[0], /^Side-effect delivery failed \(1 of 2\): AUTH: /);
  assert.match(aggregateWarns[1], /^Side-effect delivery failed \(2 of 2\): RATE_LIMIT: /);

  const none = await traced(() => throwSideEffectFailures([]));
  assert.equal(none.error, undefined);
  assert.equal(linesOf(none.trace).filter(line => line.level === 'WARN').length, 0);
});
