import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { currentLogRun, withLogRun } from '../db/logRun.js';
import {
  DEFAULT_QUEUE_CONCURRENCY, MAX_QUEUE_CONCURRENCY, MIN_QUEUE_CONCURRENCY, QueueWorker, queueConcurrency
} from '../services/queue/queueWorker.js';
import { RecordBusyError } from '../services/sync/handlerSteps.js';

/** Worker-level behaviour of QueueWorker with several slots (JFSHD-124): concurrency, drain, watchdog, fair claims. */

const POLL_MS = 10;
const noAlerts = { sendFailureAlert: async () => false };

interface Deferred { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

/** Lets every pending promise continuation run; setImmediate is real even while setTimeout is mocked. */
async function flush(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function memoryDb(t: TestContext): AppDatabase {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function queueRow(db: AppDatabase, id: string): any {
  return (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
}

function rowsForKey(db: AppDatabase, jiraKey: string): any[] {
  return (db as any).db.prepare("SELECT * FROM queue_jobs WHERE json_extract(payload, '$.jiraKey') = ? ORDER BY rowid").all(jiraKey);
}

/** Make every job due in insertion order, regardless of the wall clock. */
function stagger(db: AppDatabase): void {
  (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2000-01-01', '+' || rowid || ' seconds')").run();
}

function makeDue(db: AppDatabase, id: string): void {
  (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(id);
}

/** A due POLL_SYNC job whose Jira key is its id, so the fake engine reports it by job id. */
function pushJob(db: AppDatabase, id: string, integrationId: string, order: number): void {
  db.pushQueueJob({
    id, type: 'POLL_SYNC', payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: id }, maxAttempts: 5,
    scheduledAt: new Date(Date.UTC(2000, 0, 1, 0, 0, order)).toISOString()
  });
}

/**
 * A fake sync engine whose handlers block on a gate per record (Jira key, or `#id` for a ticket) until the test
 * releases it. Records which records entered, which are running, and the running set at every entry.
 */
function gatedEngine() {
  const gates = new Map<string, Deferred>();
  const entries = new Map<string, Deferred>();
  const order: string[] = [];
  const active = new Set<string>();
  const snapshots: string[][] = [];
  let open = false;
  const of = (map: Map<string, Deferred>, key: string): Deferred => {
    let value = map.get(key);
    if (!value) { value = deferred(); map.set(key, value); }
    return value;
  };
  const run = async (event: any): Promise<void> => {
    const key: string = event.issue?.key ?? `#${event.ticket?.id}`;
    order.push(key);
    active.add(key);
    snapshots.push([...active]);
    of(entries, key).resolve();
    try {
      if (!open) await of(gates, key).promise;
    } finally {
      active.delete(key);
    }
  };
  return {
    engine: { handleJiraEvent: run, handleFreshEvent: run },
    order,
    active,
    /** Most records running at once, optionally counting only those matching `filter`. */
    peak: (filter: (key: string) => boolean = () => true) => Math.max(0, ...snapshots.map(keys => keys.filter(filter).length)),
    entered: (key: string) => of(entries, key).promise,
    release: (key: string) => of(gates, key).resolve(),
    /** Releases every gate, including those of records that have not entered yet. */
    openAll: () => { open = true; for (const gate of gates.values()) gate.resolve(); }
  };
}

test('queueConcurrency parses QUEUE_CONCURRENCY and the worker rejects an invalid concurrency', () => {
  assert.equal(DEFAULT_QUEUE_CONCURRENCY, 3);
  assert.equal(MIN_QUEUE_CONCURRENCY, 1);
  assert.equal(MAX_QUEUE_CONCURRENCY, 10);
  const prior = process.env.QUEUE_CONCURRENCY;
  try {
    delete process.env.QUEUE_CONCURRENCY;
    assert.equal(queueConcurrency(), 3);
    assert.equal(queueConcurrency(undefined), 3);
    const cases: Array<[string, number]> = [
      ['', 3], ['abc', 3], ['0', 3], ['-1', 3], ['1', 1], ['2.5', 2], ['0.5', 1], ['10', 10], ['11', 10]
    ];
    for (const [raw, expected] of cases) assert.equal(queueConcurrency(raw), expected, `QUEUE_CONCURRENCY=${JSON.stringify(raw)}`);
    process.env.QUEUE_CONCURRENCY = '5';
    assert.equal(queueConcurrency(), 5);
  } finally {
    if (prior === undefined) delete process.env.QUEUE_CONCURRENCY;
    else process.env.QUEUE_CONCURRENCY = prior;
  }

  for (const concurrency of [0, 11, 2.5, Number.NaN]) {
    assert.throws(() => new QueueWorker({} as any, {} as any, {} as any, POLL_MS, { concurrency }), RangeError, `concurrency ${concurrency}`);
  }
  assert.equal((new QueueWorker({} as any, {} as any, {} as any, POLL_MS) as any).slots.length, 1);
  assert.equal((new QueueWorker({} as any, {} as any, {} as any, POLL_MS, { concurrency: 1 }) as any).slots.length, 1);
  assert.equal((new QueueWorker({} as any, {} as any, {} as any, POLL_MS, { concurrency: 10 }) as any).slots.length, 10);
});

test('concurrency 3 runs three jobs of different integrations at once and the fourth only when a slot frees', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  for (const n of [1, 2, 3, 4]) pushJob(db, `job-${n}`, `int-${n}`, n);
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 3 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3']);
    assert.equal(fake.active.size, 3);
    assert.deepEqual([1, 2, 3, 4].map(n => queueRow(db, `job-${n}`).status), ['PROCESSING', 'PROCESSING', 'PROCESSING', 'PENDING']);

    // No slot is free, however long the worker waits.
    t.mock.timers.tick(POLL_MS * 100);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3']);

    fake.release('job-2');
    await flush();
    t.mock.timers.tick(0);
    await flush();
    assert.equal(queueRow(db, 'job-2').status, 'COMPLETED');
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3', 'job-4']);
    assert.deepEqual([...fake.active].sort(), ['job-1', 'job-3', 'job-4']);
    assert.equal(fake.peak(), 3);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('concurrency 1 runs one job at a time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  pushJob(db, 'job-1', 'int-1', 1);
  pushJob(db, 'job-2', 'int-2', 2);
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 1 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    t.mock.timers.tick(POLL_MS * 100);
    await flush();
    assert.deepEqual(fake.order, ['job-1']);
    assert.equal(queueRow(db, 'job-2').status, 'PENDING');

    fake.release('job-1');
    await flush();
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2']);
    assert.equal(fake.peak(), 1);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('stop() drains every running slot and claims nothing afterwards', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  for (const n of [1, 2, 3, 4]) pushJob(db, `job-${n}`, `int-${n}`, n);
  const claims = t.mock.method(db, 'claimNextJob');
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 3 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3']);
    assert.equal(claims.mock.callCount(), 3);

    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    for (const id of ['job-2', 'job-1']) {
      fake.release(id);
      await flush();
      t.mock.timers.tick(POLL_MS * 10);
      await flush();
      assert.equal(stopped, false, `stop() resolved while a slot still ran (after releasing ${id})`);
      assert.equal(queueRow(db, id).status, 'COMPLETED');
    }
    assert.equal(queueRow(db, 'job-3').status, 'PROCESSING');
    fake.release('job-3');
    await stopping;
    assert.equal(stopped, true);
    assert.deepEqual([1, 2, 3].map(n => queueRow(db, `job-${n}`).status), ['COMPLETED', 'COMPLETED', 'COMPLETED']);

    t.mock.timers.tick(POLL_MS * 1000);
    await flush();
    assert.equal(claims.mock.callCount(), 3, 'no claim after stop()');
    assert.equal(queueRow(db, 'job-4').status, 'PENDING');
    assert.equal(queueRow(db, 'job-4').attempts, 0);
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3']);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('start() during a drain does not give a running slot a second chain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  for (const n of [1, 2, 3, 4, 5]) pushJob(db, `job-${n}`, `int-${n}`, n);
  const claims = t.mock.method(db, 'claimNextJob');
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 2 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2']);

    const stopping = worker.stop();
    worker.start();
    t.mock.timers.tick(POLL_MS * 100);
    await flush();
    assert.equal(claims.mock.callCount(), 2, 'start() armed a slot that was still running a job');
    assert.deepEqual(fake.order, ['job-1', 'job-2']);

    fake.release('job-1');
    fake.release('job-2');
    await stopping;
    await flush();
    t.mock.timers.tick(0);
    await flush();
    // Each finishing slot re-armed itself once: two claims, two jobs, never three at once.
    assert.equal(claims.mock.callCount(), 4);
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3', 'job-4']);
    assert.equal(fake.active.size, 2);

    fake.release('job-3');
    fake.release('job-4');
    await flush();
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(fake.order, ['job-1', 'job-2', 'job-3', 'job-4', 'job-5']);
    assert.equal(claims.mock.callCount(), 6);
    assert.equal(fake.peak(), 2);

    fake.release('job-5');
    await flush();
    assert.deepEqual([1, 2, 3, 4, 5].map(n => queueRow(db, `job-${n}`).status), Array(5).fill('COMPLETED'));
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('watchdog with two slots: one trip terminates once, stops claims and leaves the hung job unsettled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  const claims = t.mock.method(db, 'claimNextJob');
  const fake = gatedEngine();
  let terminated = 0;
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, {
    concurrency: 2, jobTimeoutMs: 1000, terminate: () => { terminated++; }
  });
  try {
    pushJob(db, 'job-a', 'int-a', 1);
    worker.start();
    t.mock.timers.tick(POLL_MS); // t = 10: slot 1 claims A (watchdog at 1010), slot 2 finds nothing
    await flush();
    assert.deepEqual(fake.order, ['job-a']);
    pushJob(db, 'job-b', 'int-b', 2);
    t.mock.timers.tick(POLL_MS); // t = 20: slot 2 claims B (watchdog at 1020)
    await flush();
    assert.deepEqual(fake.order, ['job-a', 'job-b']);

    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    t.mock.timers.tick(980); // t = 1000
    await flush();
    assert.equal(stopped, false);
    assert.equal(terminated, 0);

    t.mock.timers.tick(10); // t = 1010: A's watchdog trips
    await stopping;
    assert.equal(stopped, true, 'stop() resolves through the watchdog while A still runs');
    assert.equal(terminated, 1);
    await worker.stop(); // a later stop() does not wait for the hung job either
    const claimsAtTrip = claims.mock.callCount();

    fake.release('job-b');
    await flush();
    assert.equal(queueRow(db, 'job-b').status, 'COMPLETED');
    t.mock.timers.tick(100); // past B's (cleared) watchdog
    await flush();
    assert.equal(terminated, 1);

    pushJob(db, 'job-c', 'int-c', 3);
    worker.start();
    t.mock.timers.tick(POLL_MS * 1000);
    await flush();
    assert.equal(claims.mock.callCount(), claimsAtTrip, 'no claim after the trip, even after start()');
    assert.equal(queueRow(db, 'job-c').status, 'PENDING');
    assert.equal(queueRow(db, 'job-c').attempts, 0);

    fake.release('job-a');
    await flush();
    t.mock.timers.tick(POLL_MS * 1000);
    await flush();
    assert.equal(queueRow(db, 'job-a').status, 'PROCESSING', 'the abandoned job is neither completed nor failed');
    assert.equal(queueRow(db, 'job-a').attempts, 1);
    assert.equal(terminated, 1);
    assert.equal(claims.mock.callCount(), claimsAtTrip);
    assert.deepEqual(worker.getOutcomeCounts(), [{ type: 'POLL_SYNC', outcome: 'completed', count: 1 }]);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('two hung slots trip the watchdog once and no slot claims afterwards, without a stop()', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  for (const name of ['a', 'b', 'c']) pushJob(db, `job-${name}`, `int-${name}`, name.charCodeAt(0));
  const claims = t.mock.method(db, 'claimNextJob');
  const fake = gatedEngine();
  let terminated = 0;
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, {
    concurrency: 2, jobTimeoutMs: 1000, terminate: () => { terminated++; }
  });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['job-a', 'job-b']);
    t.mock.timers.tick(1000); // both watchdogs trip in the same tick
    await flush();
    assert.equal(terminated, 1);
    const claimsAtTrip = claims.mock.callCount();

    // The abandoned jobs return later: neither is settled and neither slot claims job C.
    fake.release('job-a');
    fake.release('job-b');
    await flush();
    t.mock.timers.tick(POLL_MS * 1000);
    await flush();
    assert.equal(claims.mock.callCount(), claimsAtTrip);
    assert.deepEqual(['job-a', 'job-b', 'job-c'].map(id => queueRow(db, id).status), ['PROCESSING', 'PROCESSING', 'PENDING']);
    assert.deepEqual(worker.getOutcomeCounts(), []);
    assert.equal(terminated, 1);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('each job logs under its own run while two slots interleave', async t => {
  const db = memoryDb(t);
  const gates = new Map<string, Deferred>();
  const entered = new Map<string, Deferred>();
  const finished = new Map<string, Deferred>();
  const of = (map: Map<string, Deferred>, key: string): Deferred => {
    let value = map.get(key);
    if (!value) { value = deferred(); map.set(key, value); }
    return value;
  };
  of(gates, 'job-3').resolve();
  const runsSeenOutside: Array<string | undefined> = [];
  const log = (id: string, integrationId: string, message: string) => db.addLog({
    id, integrationId, triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message
  });
  const handler = (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA') => async (event: any): Promise<void> => {
    runsSeenOutside.push(currentLogRun()?.runId);
    await withLogRun({ runId: event.runId, direction }, async () => {
      log(`${event.runId}-before`, event.integrationId, 'before');
      of(entered, event.runId).resolve();
      await of(gates, event.runId).promise;
      log(`${event.runId}-after`, event.integrationId, 'after');
    });
    of(finished, event.runId).resolve();
  };
  const engine = { handleJiraEvent: handler('JIRA_TO_FRESH'), handleFreshEvent: handler('FRESH_TO_JIRA') };
  db.pushQueueJob({ id: 'job-1', type: 'POLL_SYNC', payload: { integrationId: 'int-1', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5, scheduledAt: '2000-01-01T00:00:01.000Z' });
  db.pushQueueJob({ id: 'job-2', type: 'POLL_SYNC', payload: { integrationId: 'int-2', direction: 'FRESH_TO_JIRA', freshTicketId: 2 }, maxAttempts: 5, scheduledAt: '2000-01-01T00:00:02.000Z' });
  // Real timers: a slot timer carries the async context it was created in, which mock timers would not show.
  const worker = new QueueWorker(db, engine as any, noAlerts as any, 2, { concurrency: 2 });
  try {
    worker.start();
    await of(entered, 'job-1').promise;
    await of(entered, 'job-2').promise;
    of(gates, 'job-2').resolve();
    await of(finished, 'job-2').promise;
    // Claimed by the slot that just finished job 2, while job 1 still runs.
    db.pushQueueJob({ id: 'job-3', type: 'POLL_SYNC', payload: { integrationId: 'int-3', direction: 'JIRA_TO_FRESH', jiraKey: 'P-3' }, maxAttempts: 5, scheduledAt: '2000-01-01T00:00:03.000Z' });
    await of(finished, 'job-3').promise;
    assert.equal(queueRow(db, 'job-1').status, 'PROCESSING');
    of(gates, 'job-1').resolve();
    await of(finished, 'job-1').promise;
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await worker.stop();
  }

  assert.equal(currentLogRun(), undefined);
  assert.deepEqual(runsSeenOutside, [undefined, undefined, undefined], 'a handler started inside another job\'s run');
  const runs = new Map(db.getLogRuns().map(run => [run.runId, run]));
  assert.deepEqual([...runs.keys()].sort(), ['job-1', 'job-2', 'job-3']);
  for (const [runId, direction] of [['job-1', 'JIRA_TO_FRESH'], ['job-2', 'FRESH_TO_JIRA'], ['job-3', 'JIRA_TO_FRESH']] as const) {
    const run = runs.get(runId)!;
    assert.equal(run.direction, direction, runId);
    assert.equal(run.attempts, 1, runId);
    assert.deepEqual(run.entries.map(entry => entry.id), [`${runId}-before`, `${runId}-after`]);
  }
  const rows = (db as any).db.prepare('SELECT id, run_id, direction FROM sync_logs ORDER BY rowid').all() as Array<{ id: string; run_id: string; direction: string }>;
  assert.deepEqual(rows.map(row => row.id), ['job-1-before', 'job-2-before', 'job-2-after', 'job-3-before', 'job-3-after', 'job-1-after']);
  for (const row of rows) assert.equal(row.run_id, row.id.replace(/-(before|after)$/, ''));
  assert.deepEqual(['job-1', 'job-2', 'job-3'].map(id => queueRow(db, id).status), ['COMPLETED', 'COMPLETED', 'COMPLETED']);
});

test('a busy record postpones its job without an attempt, longer each time, until the wait outlasts the watchdog', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-06-01T00:00:00.000Z') });
  const db = memoryDb(t);
  const alertsSent: any[] = [];
  const alerts = { sendFailureAlert: async (alert: any) => { alertsSent.push(alert); return true; } };
  let mode: 'busy' | 'ok' | 'error' = 'busy';
  const engine = {
    handleJiraEvent: async () => {
      if (mode === 'busy') throw new RecordBusyError('link:x');
      if (mode === 'error') throw new Error('transient glitch');
    }
  };
  const run = async (worker: QueueWorker, id: string) => {
    makeDue(db, id);
    const before = Date.now();
    const processed = await (worker as any).processNext() as boolean;
    const row = queueRow(db, id);
    return { processed, row, delayMs: Date.parse(row.scheduled_at) - before };
  };
  const outcome = (worker: QueueWorker, kind: string) => worker.getOutcomeCounts().find(entry => entry.outcome === kind)?.count ?? 0;
  const assertWaiting = (result: Awaited<ReturnType<typeof run>>, minMs: number, attempts = 0, lastError: string | null = null) => {
    assert.equal(result.processed, true, 'the slot goes straight on');
    assert.equal(result.row.status, 'PENDING');
    assert.equal(result.row.attempts, attempts, 'a busy wait consumes no attempt');
    assert.equal(result.row.deferral_reason, 'Waiting for another sync of the same record');
    assert.equal(result.row.scheduled_by, 'RECORD_BUSY');
    assert.equal(result.row.last_error, lastError, 'a deferral keeps the last real error and records none of its own');
    assert.ok(result.delayMs >= minMs && result.delayMs < minMs + 1000, `expected ${minMs}-${minMs + 1000} ms, got ${result.delayMs}`);
  };

  pushJob(db, 'job', 'int-1', 1);
  const worker = new QueueWorker(db, engine as any, alerts as any, 2000);
  assertWaiting(await run(worker, 'job'), 5_000);
  assert.deepEqual(worker.getOutcomeCounts(), [{ type: 'POLL_SYNC', outcome: 'deferred', count: 1 }]);
  assertWaiting(await run(worker, 'job'), 10_000);
  assertWaiting(await run(worker, 'job'), 20_000);
  assert.equal(outcome(worker, 'deferred'), 3);
  assert.equal(alertsSent.length, 0);
  assert.equal(db.getLogs().length, 0, 'a busy wait writes no log entry');

  // A successful run ends the wait: the next busy run starts again at about 5 s.
  mode = 'ok';
  const done = await run(worker, 'job');
  assert.equal(done.row.status, 'COMPLETED');
  (db as any).db.prepare("UPDATE queue_jobs SET status = 'PENDING', attempts = 0 WHERE id = 'job'").run(); // queued again
  mode = 'busy';
  assertWaiting(await run(worker, 'job'), 5_000);
  assertWaiting(await run(worker, 'job'), 10_000);

  // So does a retried failure (it consumes its attempt as usual).
  mode = 'error';
  const retried = await run(worker, 'job');
  assert.equal(retried.row.status, 'PENDING');
  assert.equal(retried.row.attempts, 1);
  assert.equal(retried.row.last_error, 'transient glitch');
  mode = 'busy';
  const again = await run(worker, 'job');
  assert.equal(again.row.attempts, 1);
  assert.ok(again.delayMs >= 5_000 && again.delayMs < 6_000, `expected about 5 s, got ${again.delayMs}`);
  assert.equal(alertsSent.length, 0);

  // Time the job spends unclaimable for another reason (a maintenance pause, a park, a backlog) is not waiting for the
  // record: after 40 minutes away the next busy run still waits without an attempt.
  t.mock.timers.tick(40 * 60_000);
  assertWaiting(await run(worker, 'job'), 10_000, 1, 'transient glitch'); // the one attempt is the earlier retried failure's

  // Once the job was told to wait longer in total than twice the watchdog timeout, it takes the normal retry path, so a
  // stuck lock surfaces. With a 1 s timeout the first 5 s wait already exceeds the 2 s budget.
  pushJob(db, 'stuck', 'int-2', 2);
  (db as any).db.prepare("UPDATE queue_jobs SET max_attempts = 3 WHERE id = 'stuck'").run();
  const short = new QueueWorker(db, engine as any, alerts as any, 2000, { jobTimeoutMs: 1000 });
  assertWaiting(await run(short, 'stuck'), 5_000);
  const expired = await run(short, 'stuck');
  assert.equal(expired.processed, true);
  assert.equal(expired.row.status, 'PENDING');
  assert.equal(expired.row.attempts, 1, 'the attempt is consumed');
  assert.equal(expired.row.last_error, 'Sync already in progress for link:x');
  assert.ok(expired.delayMs >= 20_000, `normal backoff expected, got ${expired.delayMs}`);
  assert.equal(outcome(short, 'retried'), 1);
  assert.equal(alertsSent.length, 0);

  // Any other outcome ends the expired wait: after a retried failure the next busy run waits again without an attempt.
  mode = 'error';
  assert.equal((await run(short, 'stuck')).row.attempts, 2);
  mode = 'busy';
  assertWaiting(await run(short, 'stuck'), 5_000, 2, 'transient glitch');

  // An expired wait stays expired while the record stays busy, so the job ends FAILED with an alert.
  const expiredAgain = await run(short, 'stuck');
  assert.equal(expiredAgain.row.attempts, 3);
  const failed = await run(short, 'stuck');
  assert.equal(failed.row.status, 'FAILED');
  assert.equal(failed.row.attempts, 3);
  assert.equal(failed.row.last_error, 'Sync already in progress for link:x');
  assert.equal(outcome(short, 'failed'), 1);
  assert.equal(alertsSent.length, 1);
  assert.match(alertsSent[0].title, /^Critical Sync Job Failure #stuck/);
});

for (const concurrency of [2, 3]) {
  test(`concurrency ${concurrency} runs at most ${concurrency - 1} sweep job(s) at once and keeps a slot for a manual sync`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const db = memoryDb(t);
    const sweepKeys = ['S-1', 'S-2', 'S-3', 'S-4', 'T-1', 'T-2', 'T-3'];
    db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', sweepKeys.filter(key => key.startsWith('S')), { priority: QUEUE_PRIORITY.SWEEP });
    db.enqueuePollingEntities('int-b', 'JIRA_TO_FRESH', sweepKeys.filter(key => key.startsWith('T')), { priority: QUEUE_PRIORITY.SWEEP });
    stagger(db);
    const fake = gatedEngine();
    const isSweep = (key: string) => sweepKeys.includes(key);
    const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency });
    try {
      worker.start();
      t.mock.timers.tick(POLL_MS);
      await flush();
      t.mock.timers.tick(POLL_MS * 50);
      await flush();
      assert.equal(fake.active.size, concurrency - 1);
      const sweepsRunning = [...fake.active];

      db.pushQueueJob({ id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'int-a', jiraKey: 'M-1' }, maxAttempts: 5, scheduledAt: '2000-01-01T00:00:00.000Z' });
      t.mock.timers.tick(POLL_MS); // the free slot's next look
      await flush();
      assert.equal(queueRow(db, 'manual').status, 'PROCESSING');
      assert.deepEqual([...fake.active].sort(), [...sweepsRunning, 'M-1'].sort(), 'the manual sync ran while every sweep job still ran');

      fake.release('M-1');
      await flush();
      t.mock.timers.tick(0);
      await flush();
      t.mock.timers.tick(POLL_MS * 50);
      await flush();
      assert.equal(queueRow(db, 'manual').status, 'COMPLETED');
      assert.deepEqual([...fake.active].sort(), [...sweepsRunning].sort(), 'the freed slot took no sweep job');

      fake.openAll();
      for (let i = 0; i < 30; i++) {
        t.mock.timers.tick(POLL_MS);
        await flush();
      }
      assert.deepEqual(sweepKeys.map(key => rowsForKey(db, key)[0].status), Array(sweepKeys.length).fill('COMPLETED'));
      assert.equal(fake.peak(isSweep), concurrency - 1);
    } finally {
      fake.openAll();
      await worker.stop();
    }
  });
}

test('concurrency 1 has no sweep cap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', ['S-1'], { priority: QUEUE_PRIORITY.SWEEP });
  stagger(db);
  const fake = gatedEngine();
  fake.openAll();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 1 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['S-1']);
    assert.equal(rowsForKey(db, 'S-1')[0].status, 'COMPLETED');
  } finally {
    await worker.stop();
  }
});

test('the worker claims integrations round-robin within a tier', async t => {
  const db = memoryDb(t);
  db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6']);
  db.enqueuePollingEntities('int-b', 'JIRA_TO_FRESH', ['B-1', 'B-2']);
  stagger(db);
  const fake = gatedEngine();
  fake.openAll();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 1 });
  for (let i = 0; i < 8; i++) assert.equal(await (worker as any).processNext(), true);
  assert.equal(await (worker as any).processNext(), false);
  assert.deepEqual(fake.order, ['A-1', 'B-1', 'A-2', 'B-2', 'A-3', 'A-4', 'A-5', 'A-6']);
});

test('a rule with fewer running jobs gets a freed slot before a rule claimed less recently', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  for (const [n, id] of ['A-1', 'A-2', 'A-3'].entries()) pushJob(db, id, 'int-a', n + 1);
  for (const [n, id] of ['B-1', 'B-2', 'B-3'].entries()) pushJob(db, id, 'int-b', n + 4);
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 3 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['A-1', 'B-1', 'A-2']);
    // Rule B's jobs are short, rule A's stay running. Each freed slot goes to B, which has no running job, although B
    // was claimed more recently than A: A cannot take every slot while B has a due job in the same tier.
    for (const done of ['B-1', 'B-2']) {
      fake.release(done);
      await flush();
      t.mock.timers.tick(0);
      await flush();
    }
    assert.deepEqual(fake.order, ['A-1', 'B-1', 'A-2', 'B-2', 'B-3']);
    assert.equal(queueRow(db, 'A-3').status, 'PENDING');
  } finally {
    fake.openAll();
    await worker.stop();
  }
});

test('a running record\'s follow-up waits for it instead of taking another slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = memoryDb(t);
  db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', ['X-1']);
  stagger(db);
  const fake = gatedEngine();
  const worker = new QueueWorker(db, fake.engine as any, noAlerts as any, POLL_MS, { concurrency: 2 });
  try {
    worker.start();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['X-1']);

    // Polling finds X-1 changed again while it runs, then another record.
    db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', ['X-1']);
    db.enqueuePollingEntities('int-a', 'JIRA_TO_FRESH', ['Y-1']);
    stagger(db);
    const [first, followUp] = rowsForKey(db, 'X-1');
    assert.equal(first.status, 'PROCESSING');
    assert.equal(followUp.status, 'PENDING');
    assert.equal(followUp.dedup_key, first.dedup_key);

    // The free slot skips the older follow-up and takes Y-1.
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['X-1', 'Y-1']);

    // With Y-1 done, the free slot still leaves the follow-up alone while X-1 runs.
    fake.release('Y-1');
    await flush();
    t.mock.timers.tick(POLL_MS * 100);
    await flush();
    assert.deepEqual(fake.order, ['X-1', 'Y-1']);
    assert.equal(queueRow(db, followUp.id).status, 'PENDING');
    assert.equal(queueRow(db, followUp.id).attempts, 0);

    fake.release('X-1');
    await flush();
    t.mock.timers.tick(POLL_MS);
    await flush();
    assert.deepEqual(fake.order, ['X-1', 'Y-1', 'X-1']);
    assert.equal(queueRow(db, first.id).status, 'COMPLETED');
    assert.equal(queueRow(db, followUp.id).status, 'COMPLETED');
    assert.equal(fake.peak(key => key === 'X-1'), 1);
  } finally {
    fake.openAll();
    await worker.stop();
  }
});
