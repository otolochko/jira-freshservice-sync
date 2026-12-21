import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RecordBusyError } from '../services/sync/handlerSteps.js';
import { ScheduleDeferredError } from '../services/sync/scheduleHelper.js';
import { withLogRun } from '../db/logRun.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { currentTrace, runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import type { IntegrationRule } from '../types/index.js';
import { saveConnectedIntegration, type ConnectionIds } from './helpers/connections.js';

/** Debug traces of queue job executions (Project Pitfalls §48): one trace per execution, its outcome set by the worker. */

const rule: IntegrationRule = {
  id: 'rule', name: 'Traced rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
};

class MemorySink implements TraceSink {
  readonly traces: FinishedTrace[] = [];
  write(trace: FinishedTrace): void { this.traces.push(trace); }
}

const messages = (trace: FinishedTrace): string[] => (JSON.parse(trace.body) as Array<{ msg: string }>).map(line => line.msg);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Handler = (event: any) => Promise<unknown>;

function fixture(options: { connected?: boolean; handler?: Handler; jobTimeoutMs?: number; terminate?: () => void } = {}) {
  const db = new AppDatabase(':memory:');
  let ids: ConnectionIds | undefined;
  if (options.connected === false) db.saveIntegration(rule);
  else ids = saveConnectedIntegration(db, rule);
  const sink = new MemorySink();
  const alerts = { sendFailureAlert: async () => true };
  const pause = new RateLimitPause();
  const engine = new SyncEngine(db, alerts as any, pause, { traceSink: sink });
  const handler: Handler = options.handler ?? (async () => true);
  engine.handleJiraEvent = handler as any;
  engine.handleFreshEvent = handler as any;
  const worker = new QueueWorker(db, engine, alerts as any, 1, {
    traceSink: sink, jobTimeoutMs: options.jobTimeoutMs, terminate: options.terminate ?? (() => {})
  }, pause);
  const push = (id: string, jiraKey = 'P-1') =>
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey }, maxAttempts: 5 });
  const run = () => (worker as any).processNext() as Promise<boolean>;
  const row = (id: string) => (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
  return { db, sink, engine, worker, pause, ids, push, run, row };
}

test('a completed job writes one RUN trace with the job header, its identity and SUCCESS', async () => {
  const f = fixture();
  try {
    f.push('job-1');
    assert.equal(await f.run(), true);
    assert.equal(f.sink.traces.length, 1);
    const [trace] = f.sink.traces;
    assert.equal(trace!.kind, 'RUN');
    assert.equal(trace!.runId, 'job-1');
    assert.equal(trace!.jobAttempt, 1);
    assert.equal(trace!.integrationId, 'rule');
    assert.equal(trace!.direction, 'JIRA_TO_FRESH');
    assert.equal(trace!.triggerSource, 'POLLING');
    assert.equal(trace!.jiraKey, 'P-1');
    assert.equal(trace!.outcome, 'SUCCESS');
    assert.equal(trace!.failed, false);
    assert.ok(trace!.records.includes('P-1'));
    const lines = messages(trace!);
    assert.ok(lines.some(msg => msg.startsWith('Job job-1 claimed: POLL_SYNC, tier DISCOVERY, attempt 1 of 5')), lines.join('\n'));
    assert.ok(lines.includes('Job completed'));
  } finally {
    f.db.close();
  }
});

test('the handler\'s NO_CHANGE hint stands when the job completes', async () => {
  const f = fixture({ handler: async () => { currentTrace()?.hint('NO_CHANGE', 'Nothing changed'); return true; } });
  try {
    f.push('job-1');
    await f.run();
    assert.equal(f.sink.traces[0]!.outcome, 'NO_CHANGE');
    assert.equal(f.sink.traces[0]!.reason, 'Nothing changed');
  } finally {
    f.db.close();
  }
});

test('deferrals end DEFERRED and are not failed: busy record, schedule, in-run rate limit', async () => {
  const cases: Array<{ error: () => unknown; reason: string }> = [
    { error: () => new RecordBusyError('jira:c:P-1'), reason: 'Waiting for another sync of the same record' },
    { error: () => new ScheduleDeferredError('Outside schedule', new Date(Date.now() + 3600_000)), reason: 'Outside schedule' },
    { error: () => Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } } }), reason: 'Provider rate limit' }
  ];
  for (const { error, reason } of cases) {
    const f = fixture({ handler: async () => { throw error(); } });
    try {
      f.push('job-1');
      await f.run();
      assert.equal(f.sink.traces.length, 1, reason);
      const [trace] = f.sink.traces;
      assert.equal(trace!.outcome, 'DEFERRED', reason);
      assert.equal(trace!.reason, reason);
      assert.equal(trace!.failed, false, reason);
      assert.equal(f.row('job-1').status, 'PENDING', 'the job itself is postponed as before');
      assert.equal(f.row('job-1').attempts, 0, 'no attempt is used');
    } finally {
      f.db.close();
    }
  }
});

test('the connection gate and the rate-limit gate end DEFERRED with their fixed reasons', async () => {
  const unassigned = fixture({ connected: false });
  try {
    unassigned.push('job-1');
    await unassigned.run();
    const [trace] = unassigned.sink.traces;
    assert.equal(trace!.outcome, 'DEFERRED');
    assert.equal(trace!.reason, 'No Jira/Freshworks connection assigned');
    assert.equal(trace!.failed, false);
  } finally {
    unassigned.db.close();
  }

  let handled = 0;
  const limited = fixture({ handler: async () => { handled++; return true; } });
  try {
    limited.engine.getClients('rule'); // registers the connections with their sites, as the worker's gate does
    limited.pause.pause(limited.ids!.jiraConnectionId, 120);
    limited.push('job-1');
    await limited.run();
    assert.equal(handled, 0);
    const [trace] = limited.sink.traces;
    assert.equal(trace!.outcome, 'DEFERRED');
    assert.equal(trace!.failed, false);
    const gate = (JSON.parse(trace!.body) as Array<{ msg: string; data?: any }>).find(line => line.msg.includes('provider rate limit until'));
    assert.ok(gate, 'the gate line is written');
    assert.deepEqual(gate.data.connectionIds, [limited.ids!.jiraConnectionId]);
    assert.equal(typeof gate.data.parkedJobs, 'number');
  } finally {
    limited.db.close();
  }
});

test('a transient failure with attempts left ends RETRY (failed); a fatal one ends FAILED', async () => {
  const transient = fixture({ handler: async () => { throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }); } });
  try {
    transient.push('job-1');
    await transient.run();
    const [trace] = transient.sink.traces;
    assert.equal(trace!.outcome, 'RETRY');
    assert.equal(trace!.failed, true);
    const retry = (JSON.parse(trace!.body) as Array<{ msg: string; data?: any }>).find(line => line.msg.startsWith('Attempt 1 of'));
    assert.ok(retry, 'the retry arithmetic is written');
    assert.equal(retry.data.attempt, 1);
    assert.equal(retry.data.maxAttempts, 12, 'an outage gets the larger retry budget');
    assert.equal(typeof retry.data.backoffSec, 'number');
    assert.equal(transient.row('job-1').status, 'PENDING');
  } finally {
    transient.db.close();
  }

  const fatal = fixture({ handler: async () => { throw Object.assign(new Error('Bad Request'), { response: { status: 400 } }); } });
  try {
    fatal.push('job-1');
    await fatal.run();
    const [trace] = fatal.sink.traces;
    assert.equal(trace!.outcome, 'FAILED');
    assert.equal(trace!.failed, true);
    assert.ok(messages(trace!).some(msg => msg.includes('no retry (fatal)')));
    assert.equal(fatal.row('job-1').status, 'FAILED');
  } finally {
    fatal.db.close();
  }
});

test('the watchdog writes the job\'s trace as TIMEOUT before terminating', async () => {
  let terminated = 0;
  let traceAtTerminate: string | undefined;
  const f = fixture({
    jobTimeoutMs: 20,
    handler: () => new Promise(() => {}),
    terminate: () => { terminated++; traceAtTerminate = f.sink.traces[0]?.outcome; }
  });
  try {
    f.push('job-1');
    void f.run();
    await delay(60);
    assert.equal(terminated, 1);
    assert.equal(traceAtTerminate, 'TIMEOUT', 'flushed before terminate()');
    assert.equal(f.sink.traces.length, 1);
    assert.equal(f.sink.traces[0]!.outcome, 'TIMEOUT');
    assert.equal(f.sink.traces[0]!.failed, true);
  } finally {
    f.db.close();
  }
});

test('a timer left by one job writes into no trace, and the next job gets its own', async () => {
  let lateTrace: unknown = 'not run';
  let calls = 0;
  const f = fixture({
    handler: async () => {
      if (++calls === 1) {
        setTimeout(() => {
          lateTrace = currentTrace();
          currentTrace()?.info('late line');
        }, 15);
        return true;
      }
      await delay(40);
      return true;
    }
  });
  try {
    f.push('job-1', 'P-1');
    f.push('job-2', 'P-2');
    f.worker.start();
    for (let i = 0; i < 100 && f.sink.traces.length < 2; i++) await delay(10);
    await f.worker.stop();
    assert.equal(f.sink.traces.length, 2);
    assert.equal(lateTrace, undefined, 'the ended session is not current in the timer');
    for (const trace of f.sink.traces) assert.ok(!messages(trace).includes('late line'));
    assert.deepEqual(f.sink.traces.map(trace => trace.runId).sort(), ['job-1', 'job-2']);
    assert.notEqual(f.sink.traces[0]!.id, f.sink.traces[1]!.id);
  } finally {
    f.db.close();
  }
});

test('without a sink nothing is traced and the worker behaves as before', async () => {
  const db = new AppDatabase(':memory:');
  try {
    saveConnectedIntegration(db, rule);
    const engine = new SyncEngine(db, { sendFailureAlert: async () => true } as any);
    let seen: unknown = 'not run';
    engine.handleJiraEvent = (async () => { seen = currentTrace(); return true; }) as any;
    const worker = new QueueWorker(db, engine, { sendFailureAlert: async () => true } as any);
    db.pushQueueJob({ id: 'job-1', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
    assert.equal(await (worker as any).processNext(), true);
    assert.equal(seen, undefined);
    assert.equal((db as any).db.prepare("SELECT status FROM queue_jobs WHERE id = 'job-1'").get().status, 'COMPLETED');
  } finally {
    db.close();
  }
});

test('a handler call outside any execution (a migration item) is its own root; deferrals are not failures', async () => {
  const sink = new MemorySink();
  const link = { id: 'pair', integrationId: 'rule', jiraIssueKey: 'P-1', freshTicketId: 7, metadata: {} };
  const db: any = { getIntegration: () => rule, getSyncLinkById: () => link };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => true } as any, undefined, { traceSink: sink });
  const limited = Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: {} } });
  engine.getClients = () => ({ jiraClient: { getIssue: async () => { throw limited; } }, freshClient: { getTicket: async () => ({ id: 7 }) } });
  await assert.rejects(engine.resyncLink('rule', 'pair', 'run-1'), (actual: unknown) => actual === limited);
  assert.equal(sink.traces.length, 1);
  const [trace] = sink.traces;
  assert.equal(trace!.runId, 'run-1');
  assert.equal(trace!.triggerSource, 'RESYNC');
  assert.equal(trace!.jiraKey, 'P-1');
  assert.equal(trace!.freshId, 7);
  assert.equal(trace!.outcome, 'DEFERRED');
  assert.equal(trace!.reason, 'Provider rate limit');
  assert.equal(trace!.failed, false);

  engine.getClients = () => ({ jiraClient: { getIssue: async () => { throw new Error('boom'); } }, freshClient: { getTicket: async () => ({ id: 7 }) } });
  await assert.rejects(engine.resyncLink('rule', 'pair', 'run-2'));
  assert.equal(sink.traces[1]!.outcome, 'FAILED');
  assert.equal(sink.traces[1]!.failed, true);
});

type TraceLine = { level: string; msg: string; data?: any };
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const deferralLine = (trace: FinishedTrace) => linesOf(trace).find(line => line.msg.startsWith('Deferred without using an attempt'))!;

/** What a handler does when it meets the lock of another run: the engine's own check, with its detail. */
function busyHandler(engine: SyncEngine, key: string, beforeCheck?: () => Promise<void>): Handler {
  const internals = engine as any;
  return async () => {
    const mark = internals.lockMark();
    await beforeCheck?.();
    if (internals.lockBusySince(key, mark)) throw new RecordBusyError(key, internals.lockBusyDetail(key, mark) ?? undefined);
    return true;
  };
}

test('a busy deferral names the run and the trace that hold the record', async () => {
  let handler: Handler = async () => true;
  const f = fixture({ handler: event => handler(event) });
  try {
    const holderSink = new MemorySink();
    let holderTraceId: string | undefined;
    // The holder: a run with a run id and its own trace; its lock stays held.
    await runTraced(holderSink, { kind: 'RUN', runId: 'holder-run' }, async () => {
      await withLogRun({ runId: 'holder-run' }, async () => {
        holderTraceId = currentTrace()?.id;
        assert.equal((f.engine as any).acquireLock('jira:c:P-1'), true);
      });
    });
    assert.ok(holderTraceId);
    handler = busyHandler(f.engine, 'jira:c:P-1');
    f.push('job-2');
    await f.run();
    const [trace] = f.sink.traces;
    assert.equal(trace!.outcome, 'DEFERRED');
    assert.equal(trace!.reason, 'Waiting for another sync of the same record', 'the reason text is unchanged');
    const line = deferralLine(trace!);
    assert.ok(line.msg.includes('Sync already in progress for jira:c:P-1; held by run holder-run (trace ' + holderTraceId + '); consecutive wait 1'), line.msg);
    assert.equal(line.data.busy, 'held');
    assert.equal(line.data.holderRunId, 'holder-run');
    assert.equal(line.data.holderTraceId, holderTraceId);
    assert.equal(line.data.lockKey, 'jira:c:P-1');
    assert.equal(line.data.consecutiveWaits, 1);
    assert.equal(typeof line.data.totalWaitMs, 'number');
  } finally {
    f.db.close();
  }
});

test('a lock held with no run or trace is named as held by another run', async () => {
  let handler: Handler = async () => true;
  const f = fixture({ handler: event => handler(event) });
  try {
    (f.engine as any).acquireLock('jira:c:P-1');
    handler = busyHandler(f.engine, 'jira:c:P-1');
    f.push('job-1');
    await f.run();
    const line = deferralLine(f.sink.traces[0]!);
    assert.ok(line.msg.includes('Sync already in progress for jira:c:P-1; held by another run; consecutive wait 1'), line.msg);
    assert.equal(line.data.holderRunId, null);
  } finally {
    f.db.close();
  }
});

test('a record another run released after this run read it says so, with that run', async () => {
  let handler: Handler = async () => true;
  const f = fixture({ handler: event => handler(event) });
  try {
    const internals = f.engine as any;
    handler = busyHandler(f.engine, 'jira:c:P-1', async () => {
      // Another run takes and releases the key while this one reads the record.
      await withLogRun({ runId: 'writer-run' }, async () => {
        internals.acquireLock('jira:c:P-1');
        internals.releaseLock('jira:c:P-1');
      });
    });
    f.push('job-1');
    await f.run();
    const [trace] = f.sink.traces;
    assert.equal(trace!.outcome, 'DEFERRED');
    const line = deferralLine(trace!);
    assert.match(line.msg, /; released by run writer-run \(trace [0-9a-f-]+\) after this run read the record; consecutive wait 1/);
    assert.equal(line.data.busy, 'released');
    assert.equal(line.data.holderRunId, 'writer-run');
    assert.equal(internals.activeLocks.size, 0);
    assert.equal(internals.lockHolders.size, 0, 'a released lock keeps no holder');
  } finally {
    f.db.close();
  }
});

test('a RecordBusyError without detail keeps its message and writes no holder text', async () => {
  const error = new RecordBusyError('jira:c:P-1');
  assert.equal(error.message, 'Sync already in progress for jira:c:P-1');
  assert.equal(error.describeHolder(), '');
  const f = fixture({ handler: async () => { throw new RecordBusyError('jira:c:P-1'); } });
  try {
    f.push('job-1');
    await f.run();
    const line = deferralLine(f.sink.traces[0]!);
    assert.ok(line.msg.startsWith('Deferred without using an attempt: Sync already in progress for jira:c:P-1; consecutive wait 1'), line.msg);
    assert.equal(line.data.busy, null);
  } finally {
    f.db.close();
  }
});

test('an in-run rate limit names the header that set its delay', async () => {
  const reset = new Date(Date.now() + 90_000).toISOString();
  const cases: Array<{ headers: Record<string, string>; source: string; text: string }> = [
    { headers: { 'retry-after': '30' }, source: 'retry-after', text: 'paused 30 s (delay from the retry-after header)' },
    { headers: { 'x-ratelimit-reset': reset }, source: 'x-ratelimit-reset', text: 'delay from the x-ratelimit-reset header)' },
    { headers: { 'retry-after': 'soon' }, source: 'default', text: 'paused 60 s (no usable retry header, default delay)' }
  ];
  for (const { headers, source, text } of cases) {
    const limited = Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers } });
    assert.equal(classifySyncError(limited).retryDelaySource, source);
    const f = fixture({ handler: async () => { throw limited; } });
    try {
      f.push('job-1');
      await f.run();
      const line = deferralLine(f.sink.traces[0]!);
      assert.ok(line.msg.includes(text), line.msg);
      assert.equal(line.data.delaySource, source);
    } finally {
      f.db.close();
    }
  }
  assert.equal(classifySyncError({ response: { status: 503 } }).retryDelaySource, undefined, 'only a rate limit has a source');
});

test('the job header shows what postponed the job, only when it was postponed', async () => {
  const f = fixture();
  try {
    f.push('job-1');
    await f.run();
    assert.ok(!linesOf(f.sink.traces[0]!).find(line => line.msg.startsWith('Job job-1 claimed'))!.msg.includes('scheduled by'));

    f.push('job-2', 'P-2');
    const claimed = f.db.claimNextJob()!;
    assert.equal(claimed.scheduledBy, null);
    f.db.postponeJob(claimed.id, new Date(Date.now() - 1000), 'Waiting for another sync of the same record', 'RECORD_BUSY');
    await f.run();
    const header = linesOf(f.sink.traces[1]!).find(line => line.msg.startsWith('Job job-2 claimed'))!;
    assert.ok(header.msg.endsWith('attempt 1 of 5; scheduled by RECORD_BUSY: Waiting for another sync of the same record'), header.msg);
    assert.equal(header.data.scheduledBy, 'RECORD_BUSY');
    assert.equal(header.data.deferralReason, 'Waiting for another sync of the same record');
  } finally {
    f.db.close();
  }
});
