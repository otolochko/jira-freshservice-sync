import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TraceLine } from '../types/index.js';
import {
  TRACE_LINE_DATA_MAX, TRACE_MAX_RECORDS, currentTrace, ensureTraced, flushOpenTracesSync, openTraceSessionCount, runTraced, untraced,
  type FinishedTrace, type TraceMeta, type TraceSession, type TraceSink
} from '../services/trace/traceContext.js';

function collector(): { traces: FinishedTrace[]; sink: TraceSink } {
  const traces: FinishedTrace[] = [];
  return { traces, sink: { write: trace => { traces.push(trace); } } };
}

/** The lines of a trace body; asserts it is a JSON array whose seq values increase. */
function linesOf(trace: FinishedTrace): TraceLine[] {
  const lines = JSON.parse(trace.body) as TraceLine[];
  assert.ok(Array.isArray(lines));
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i].seq > lines[i - 1].seq, `seq ${lines[i].seq} after ${lines[i - 1].seq}`);
  assert.equal(trace.lineCount, lines.length);
  assert.equal(trace.rawBytes, trace.body.length);
  return lines;
}

const msgs = (trace: FinishedTrace) => linesOf(trace).map(l => l.msg);
const RUN: TraceMeta = { kind: 'RUN', runId: 'job-1' };

test('without a sink the function runs untraced', async () => {
  const result = await runTraced(undefined, RUN, async session => {
    assert.equal(session, undefined);
    assert.equal(currentTrace(), undefined);
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(await ensureTraced(undefined, RUN, async () => currentTrace()), undefined);
  assert.equal(openTraceSessionCount(), 0);
});

test('a root writes one trace with its meta, lines and default outcome', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'job-1', jobAttempt: 2, integrationId: 'r1', direction: 'JIRA_TO_FRESH', triggerSource: 'POLL_SYNC' }, async session => {
    assert.equal(currentTrace(), session);
    session?.info('Line\n  two https://h.example/x?token=abc', { a: 1, authorization: 'Basic x' });
    session?.setMeta({ jiraKey: 'NEF-1', freshId: undefined, ruleVersion: 3, kind: 'POLL' } as Partial<TraceMeta>);
  });
  assert.equal(traces.length, 1);
  const [trace] = traces;
  assert.equal(trace.kind, 'RUN');
  assert.equal(trace.outcome, 'SUCCESS');
  assert.equal(trace.failed, false);
  assert.equal(trace.runId, 'job-1');
  assert.equal(trace.jobAttempt, 2);
  assert.equal(trace.integrationId, 'r1');
  assert.equal(trace.direction, 'JIRA_TO_FRESH');
  assert.equal(trace.triggerSource, 'POLL_SYNC');
  assert.equal(trace.jiraKey, 'NEF-1');
  assert.equal(trace.freshId, null);
  assert.equal(trace.ruleVersion, 3);
  assert.equal(trace.attempt, null);
  const [line] = linesOf(trace);
  assert.equal(line.level, 'INFO');
  assert.equal(line.msg, 'Line two https://h.example/x?token=[redacted]');
  assert.deepEqual(line.data, { a: 1, authorization: '[redacted]' });
  assert.equal(openTraceSessionCount(), 0);
  assert.equal(currentTrace(), undefined);

  await runTraced(sink, { kind: 'POLL', integrationId: 'r1' }, async () => undefined);
  assert.equal(traces[1].outcome, 'EMPTY');
  assert.equal(traces[1].runId, null);
});

test('a root started from a timer of another session gets a new session and the lines stay apart', async () => {
  const { traces, sink } = collector();
  let releaseA!: () => void;
  const aMayEnd = new Promise<void>(resolve => { releaseA = resolve; });
  let bDone!: Promise<void>;
  await runTraced(sink, { kind: 'RUN', runId: 'A' }, async a => {
    a?.info('a1');
    setTimeout(() => {
      bDone = runTraced(sink, { kind: 'RUN', runId: 'B' }, async b => {
        assert.notEqual(b, a);
        assert.equal(currentTrace(), b);
        currentTrace()?.info('b1');
        await delay(1);
        currentTrace()?.info('b2');
      }).finally(releaseA);
    }, 1);
    await aMayEnd;
    currentTrace()?.info('a2');
  });
  await bDone;
  const byRun = new Map(traces.map(t => [t.runId, msgs(t)]));
  assert.deepEqual(byRun.get('A'), ['a1', 'a2']);
  assert.deepEqual(byRun.get('B'), ['b1', 'b2']);
});

test('a timer that fires after the flush writes nothing and does not throw', async () => {
  const { traces, sink } = collector();
  let fired = false;
  let seen: TraceSession | undefined;
  let held: TraceSession | undefined;
  await runTraced(sink, RUN, async session => {
    held = session;
    session?.info('inside');
    setTimeout(() => {
      seen = currentTrace();
      currentTrace()?.info('late');
      held?.info('late direct');
      held?.end('FAILED');
      held?.markFailed();
      held?.addRecord('NEF-9');
      held?.noteSyncLog({ action: 'UPDATE', status: 'FAILED', message: 'x' });
      held?.flush('FAILED');
      fired = true;
    }, 5);
  });
  await delay(20);
  assert.equal(fired, true);
  assert.equal(seen, undefined);
  assert.equal(held?.isClosed, true);
  assert.equal(traces.length, 1);
  assert.deepEqual(msgs(traces[0]), ['inside']);
  assert.equal(traces[0].outcome, 'SUCCESS');
});

test('ensureTraced joins and merges meta, starts a root without a session and runs untraced in a closed one', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'job-1' }, async outer => {
    await ensureTraced(sink, { kind: 'POLL', jiraKey: 'NEF-1', integrationId: 'r1', direction: 'FRESH_TO_JIRA' }, async () => {
      assert.equal(currentTrace(), outer);
      currentTrace()?.info('joined');
    });
  });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].kind, 'RUN');
  assert.equal(traces[0].jiraKey, 'NEF-1');
  assert.equal(traces[0].integrationId, 'r1');
  assert.equal(traces[0].direction, 'FRESH_TO_JIRA');
  assert.deepEqual(msgs(traces[0]), ['joined']);

  await ensureTraced(sink, { kind: 'RUN', runId: 'item-1', freshId: 5 }, async () => { currentTrace()?.info('root'); });
  assert.equal(traces.length, 2);
  assert.equal(traces[1].runId, 'item-1');
  assert.deepEqual(msgs(traces[1]), ['root']);

  let late!: Promise<unknown>;
  await runTraced(sink, RUN, async () => {
    setTimeout(() => {
      late = ensureTraced(sink, { kind: 'RUN', runId: 'orphan' }, async () => {
        currentTrace()?.info('orphan');
        return currentTrace();
      });
    }, 1);
  });
  await delay(10);
  assert.equal(await late, undefined);
  assert.equal(traces.length, 3);
  assert.ok(!traces.some(t => t.runId === 'orphan'));
});

test('untraced runs outside the session', async () => {
  const { sink } = collector();
  await runTraced(sink, RUN, async session => {
    assert.equal(untraced(() => currentTrace()), undefined);
    assert.equal(currentTrace(), session);
  });
});

test('concurrent roots with interleaved awaits keep their lines apart', async () => {
  const { traces, sink } = collector();
  const run = (id: string) => runTraced(sink, { kind: 'RUN', runId: id }, async () => {
    for (let i = 0; i < 5; i++) {
      currentTrace()?.info(`${id}-${i}`);
      await new Promise(resolve => setImmediate(resolve));
    }
  });
  await Promise.all([run('x'), run('y'), run('z')]);
  assert.equal(traces.length, 3);
  for (const trace of traces) {
    assert.deepEqual(msgs(trace), [0, 1, 2, 3, 4].map(i => `${trace.runId}-${i}`));
  }
});

test('the size budget keeps the head, the tail and the WARN and ERROR lines of the middle', async () => {
  const { traces, sink } = collector();
  const total = 400;
  await runTraced(sink, RUN, async session => {
    for (let i = 1; i <= total; i++) {
      if (i === 200) session?.warn('middle warning', 'w'.repeat(8000));
      if (i === 201) session?.error('middle error');
      session?.info(`line ${i}`, 'x'.repeat(8000));
    }
  });
  const [trace] = traces;
  const lines = linesOf(trace);
  const infos = lines.filter(l => l.msg.startsWith('line '));
  assert.equal(infos[0].msg, 'line 1');
  assert.equal(infos[infos.length - 1].msg, `line ${total}`);
  assert.ok(lines.some(l => l.level === 'WARN' && l.msg === 'middle warning'));
  assert.ok(lines.some(l => l.level === 'ERROR' && l.msg === 'middle error'));
  const markerAt = lines.findIndex(l => /^\d+ lines dropped: the trace exceeded its size budget$/.test(l.msg));
  assert.ok(markerAt > 0);
  assert.equal(lines[markerAt].level, 'WARN');
  assert.equal(lines[markerAt].msg, `${trace.droppedLines} lines dropped: the trace exceeded its size budget`);
  assert.ok(trace.droppedLines > 0);
  // Every written line is either kept or counted as dropped (the marker is not a written line).
  assert.equal(lines.length - 1 + trace.droppedLines, total + 2);
  // Head lines come before the marker, kept middle and tail lines after it.
  assert.ok(lines.slice(0, markerAt).every(l => l.msg.startsWith('line ')));
  assert.equal(lines[markerAt + 1].msg, 'middle warning');
  assert.ok(trace.rawBytes < 1.4 * 1024 * 1024);
});

test('the quiet rule drops DEBUG lines of an execution that changed nothing', async () => {
  const { traces, sink } = collector();
  const quiet = async (setup: (s: TraceSession) => void) => {
    await runTraced(sink, RUN, async session => {
      session?.debug('d1');
      session?.info('i1');
      session?.debug('d2');
      if (session) setup(session);
    });
    return traces[traces.length - 1];
  };
  for (const setup of [(s: TraceSession) => s.end('NO_CHANGE'), (s: TraceSession) => s.end('DEFERRED', 'schedule')]) {
    const trace = await quiet(setup);
    const lines = linesOf(trace);
    assert.deepEqual(lines.map(l => l.msg), ['i1', '2 DEBUG lines omitted: the execution changed nothing']);
    assert.equal(lines[1].level, 'INFO');
    assert.equal(trace.droppedLines, 2);
  }
  for (const setup of [
    (s: TraceSession) => { s.noteRemoteWrite(); s.end('NO_CHANGE'); },
    (s: TraceSession) => { s.warn('w'); s.hint('NO_CHANGE'); },
    (s: TraceSession) => s.hint('SKIPPED', 'filtered'), // a skip keeps the source dump that explains it
    (s: TraceSession) => { s.markFailed(); s.end('DEFERRED'); },
    (s: TraceSession) => s.end('SUCCESS')
  ]) {
    const trace = await quiet(setup);
    assert.deepEqual(msgs(trace).filter(m => m.startsWith('d')), ['d1', 'd2']);
    assert.equal(trace.droppedLines, 0);
  }
  const noDebug = await quiet(s => s.end('NO_CHANGE'));
  assert.equal(noDebug.droppedLines, 2);
  await runTraced(sink, RUN, async session => { session?.info('only'); session?.end('NO_CHANGE'); });
  assert.deepEqual(msgs(traces[traces.length - 1]), ['only']);
});

test('outcome precedence: end, then the thrown error, then the hint, then the default', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const { traces, sink } = collector();
  const last = () => traces[traces.length - 1];
  const boom = new Error('boom https://h.example/x?token=abc');

  await assert.rejects(runTraced(sink, RUN, async s => { s?.end('DEFERRED', 'busy'); throw boom; }), boom);
  assert.equal(last().outcome, 'DEFERRED');
  assert.equal(last().reason, 'busy');
  assert.equal(last().failed, false);

  await assert.rejects(runTraced(sink, RUN, async s => { s?.hint('NO_CHANGE', 'same'); throw boom; }, () => ({ outcome: 'RETRY', reason: 'transient' })), boom);
  assert.equal(last().outcome, 'RETRY');
  assert.equal(last().reason, 'transient');
  assert.equal(last().failed, true);
  assert.ok(linesOf(last()).some(l => l.level === 'ERROR' && l.msg === 'Execution failed'));

  await assert.rejects(runTraced(sink, RUN, async () => { throw boom; }), boom);
  assert.equal(last().outcome, 'FAILED');
  assert.equal(last().reason, 'boom https://h.example/x?token=[redacted]');
  assert.equal(last().failed, true);

  await assert.rejects(runTraced(sink, RUN, async () => { throw boom; }, () => { throw new Error('classifier'); }), boom);
  assert.equal(last().outcome, 'FAILED');
  assert.equal(last().failed, true);

  await runTraced(sink, RUN, async s => { s?.hint('NO_CHANGE', 'same'); });
  assert.equal(last().outcome, 'NO_CHANGE');
  assert.equal(last().reason, 'same');

  await runTraced(sink, RUN, async s => { s?.hint('SKIPPED', 'filter'); s?.end('SUCCESS'); });
  assert.equal(last().outcome, 'SUCCESS');
  assert.equal(last().reason, null);

  await runTraced(sink, RUN, async s => { s?.end('FAILED', 'first'); s?.end('DEFERRED', 'second'); });
  assert.equal(last().outcome, 'DEFERRED');
  assert.equal(last().reason, 'second');
});

test('failed is set by failed outcomes, a FAILED sync log and markFailed', async () => {
  const { traces, sink } = collector();
  const last = () => traces[traces.length - 1];
  for (const outcome of ['FAILED', 'RETRY', 'TIMEOUT', 'INTERRUPTED'] as const) {
    await runTraced(sink, RUN, async s => { s?.end(outcome); });
    assert.equal(last().failed, true, outcome);
  }
  for (const outcome of ['SUCCESS', 'NO_CHANGE', 'SKIPPED', 'DEFERRED'] as const) {
    await runTraced(sink, RUN, async s => { s?.end(outcome); });
    assert.equal(last().failed, false, outcome);
  }
  await runTraced(sink, RUN, async s => {
    s?.noteSyncLog({ action: 'UPDATE', status: 'FAILED', message: 'Update failed', error: 'HTTP 400', payload: { password: 'p' } });
    s?.end('SUCCESS');
  });
  assert.equal(last().failed, true);
  assert.equal(last().outcome, 'SUCCESS');
  const [line] = linesOf(last());
  assert.equal(line.level, 'ERROR');
  assert.equal(line.msg, '[sync log] UPDATE FAILED: Update failed');
  assert.deepEqual(line.data, { error: 'HTTP 400', payload: { password: '[redacted]' } });

  await runTraced(sink, RUN, async s => { s?.noteSyncLog({ action: 'UPDATE', status: 'SUCCESS', message: 'ok' }); });
  assert.equal(last().failed, false);
  assert.equal(linesOf(last())[0].level, 'INFO');
  assert.equal(linesOf(last())[0].data, undefined);

  await runTraced(sink, RUN, async s => { s?.markFailed(); });
  assert.equal(last().failed, true);
  assert.equal(last().outcome, 'SUCCESS');
});

test('noteSyncLog takes the attempt only from the run of the execution, once', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'job-1' }, async s => {
    const entry = { action: 'UPDATE', status: 'SUCCESS', message: 'ok' };
    s?.noteSyncLog(entry, { runId: 'other', attempt: 9 });
    s?.noteSyncLog(entry, { runId: 'job-1' });
    s?.noteSyncLog(entry, { runId: 'job-1', attempt: 2 });
    s?.noteSyncLog(entry, { runId: 'job-1', attempt: 3 });
  });
  assert.equal(traces[0].attempt, 2);
  await runTraced(sink, { kind: 'RUN' }, async s => {
    s?.noteSyncLog({ action: 'UPDATE', status: 'SUCCESS', message: 'ok' }, { runId: 'job-1', attempt: 2 });
  });
  assert.equal(traces[1].attempt, null);
});

test('records: meta keys plus added references, capped', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', jiraKey: 'NEF-1', freshId: 7 }, async s => {
    s?.addRecord('NEF-2');
    s?.addRecord(9);
    s?.addRecord(9);
    s?.addRecord(null);
    s?.addRecord(undefined);
    s?.addRecord('');
    s?.setMeta({ freshId: 8 });
  });
  assert.deepEqual([...traces[0].records].sort(), ['#7', '#8', '#9', 'NEF-1', 'NEF-2'], 'the replaced #7 stays findable');
  assert.equal(traces[0].recordsTruncated, false);

  await runTraced(sink, { kind: 'POLL' }, async s => {
    for (let i = 1; i <= TRACE_MAX_RECORDS + 5; i++) s?.addRecord(i);
    s?.addRecord(1);
  });
  assert.equal(traces[1].records.length, TRACE_MAX_RECORDS);
  assert.equal(traces[1].recordsTruncated, true);
});

test('flushOpenTracesSync flushes open sessions as INTERRUPTED, once', async () => {
  const { traces, sink } = collector();
  const before = openTraceSessionCount();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const running = runTraced(sink, { kind: 'RUN', runId: 'open' }, async s => {
    s?.info('working');
    await gate;
    currentTrace()?.info('after exit flush');
    return 'done';
  });
  await delay(1);
  assert.equal(openTraceSessionCount(), before + 1);
  flushOpenTracesSync();
  assert.equal(openTraceSessionCount(), before);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, 'INTERRUPTED');
  assert.equal(traces[0].failed, true);
  assert.equal(traces[0].reason, 'The process exited while the execution was running');
  const lines = linesOf(traces[0]);
  assert.deepEqual(lines.map(l => l.level), ['INFO', 'WARN']);
  release();
  assert.equal(await running, 'done');
  assert.equal(traces.length, 1);

  const timedOut = runTraced(sink, { kind: 'RUN', runId: 'watchdog' }, async () => { await delay(5); });
  await delay(1);
  flushOpenTracesSync('TIMEOUT', 'Watchdog');
  await timedOut;
  assert.equal(traces[1].outcome, 'TIMEOUT');
  assert.equal(traces[1].reason, 'Watchdog');
});

test('a throwing sink never fails the execution and is reported once', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const sink: TraceSink = { write: () => { throw new Error('disk full'); } };
  assert.equal(await runTraced(sink, RUN, async s => { s?.info('x'); return 1; }), 1);
  assert.equal(await runTraced(sink, RUN, async s => { s?.info('y'); return 2; }), 2);
  const boom = new Error('boom');
  await assert.rejects(runTraced(sink, RUN, async () => { throw boom; }), boom);
  const writeWarnings = warn.mock.calls.filter(call => String(call.arguments[0]).includes('trace write failed'));
  assert.equal(writeWarnings.length, 1);
  assert.match(String(writeWarnings[0].arguments[0]), /^\[Trace\] trace write failed: disk full$/);
  assert.equal(openTraceSessionCount(), 0);
});

test('a record the execution moves away from (a re-keyed Jira issue) stays in its record references', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'job-rekey', jiraKey: 'OLD-1', freshId: 7 }, async session => {
    session?.setMeta({ jiraKey: 'NEW-1' });
    session?.setMeta({ jiraKey: 'NEW-1', freshId: 7 });
  });
  const trace = traces[traces.length - 1];
  assert.equal(trace.jiraKey, 'NEW-1');
  assert.deepEqual([...trace.records].sort(), ['#7', 'NEW-1', 'OLD-1']);
});

test('a header split over lines in a message or reason is redacted after flattening; large data stays structured', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'job-split' }, async session => {
    session?.info('Proxy said:\nAuthorization:\nBasic dXNlcjpwYXNz');
    session?.debug('big', { comments: Array.from({ length: 400 }, (_, i) => ({ id: i, body: 'x'.repeat(400) + ' Authorization: Basic dXNlcjpwYXNz' })) });
    session?.end('FAILED', 'Proxy said:\nAuthorization:\nBasic dXNlcjpwYXNz');
  });
  const trace = traces[traces.length - 1];
  assert.ok(!trace.body.includes('dXNlcjpwYXNz'), trace.body.slice(0, 300));
  assert.equal(trace.reason, 'Proxy said: Authorization: Basic [redacted]');
  const big = linesOf(trace).find(line => line.msg === 'big')!;
  assert.equal(typeof big.data, 'object', 'tighter caps, not a slice of serialized JSON');
  assert.ok(JSON.stringify(big.data).length <= TRACE_LINE_DATA_MAX);
});

test('the summary line counts, times the phases and always survives the size budget and the quiet rule', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, RUN, async session => {
    session?.phase('read');
    session?.count('http.jira.2xx', 2);
    session?.count('http.fresh.4xx');
    session?.count('fields.written', 3);
    session?.count('fields.skipped');
    session?.noteSyncLog({ action: 'UPDATE_TICKET', status: 'SKIPPED', message: 'nothing' });
    session?.phase('mapping');
    session?.phase('read');
    // Far past the head and tail budgets: the summary is still the last line.
    for (let i = 0; i < 300; i++) session?.debug(`line ${i}`, 'x'.repeat(8000));
    session?.hint('NO_CHANGE', 'nothing to do');
  });
  const [trace] = traces;
  const lines = linesOf(trace);
  assert.equal(trace.outcome, 'NO_CHANGE');
  assert.ok(lines.every(l => l.level !== 'DEBUG'), 'the quiet rule dropped the phase markers and the DEBUG lines');
  const summary = lines[lines.length - 1];
  assert.equal(summary.level, 'INFO');
  assert.match(summary.msg, /^Summary: HTTP 3 \(jira 2xx 2, fresh 4xx 1\); fields written 3, skipped 1; sync logs: UPDATE_TICKET SKIPPED 1; \d+ ms \(read \d+, mapping \d+\)$/);
  const data = summary.data as { durationMs: number; counters: Record<string, number>; phasesMs: Record<string, number> };
  assert.deepEqual(data.counters, { 'http.jira.2xx': 2, 'http.fresh.4xx': 1, 'fields.written': 3, 'fields.skipped': 1, 'syncLogs.UPDATE_TICKET SKIPPED': 1 });
  assert.deepEqual(Object.keys(data.phasesMs), ['read', 'mapping']);
  assert.ok(data.durationMs >= 0);
});

test('a phase marker is a DEBUG line naming the previous phase; a remote write is counted; no counters, no summary', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, RUN, async session => {
    session?.phase('read');
    session?.phase('write');
    session?.noteRemoteWrite();
  });
  await runTraced(sink, RUN, async session => { session?.info('only a line'); });
  const lines = linesOf(traces[0]);
  const write = lines.find(l => l.msg === 'Phase: write');
  assert.equal(write?.level, 'DEBUG');
  assert.equal((write?.data as { previous: string }).previous, 'read');
  assert.match(lines[lines.length - 1].msg, /^Summary: remote writes 1; \d+ ms \(read \d+, write \d+\)$/);
  assert.deepEqual(msgs(traces[1]), ['only a line']);
});

test('count and phase after the flush do nothing and never throw', async () => {
  const { traces, sink } = collector();
  let kept: TraceSession | undefined;
  await runTraced(sink, RUN, async session => { kept = session; });
  kept?.count('late');
  kept?.phase('late');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].lineCount, 0);
});

test('addSecretValues redacts registered values in later messages, data, keys and the reason, case-insensitively', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, RUN, async session => {
    session?.info('before: HiddenExample1 is still shown');
    session?.addSecretValues(['HiddenExample1', { value: 'Opt-Secret', name: 'Opt-Secret' }, 'abc', 42]);
    session?.info('Freshworks value "HiddenExample1" → no Jira account', { raw: 'x hiddenexample1 y', HiddenExample1: 'as a key', list: ['OPT-SECRET'], short: 'abc' });
    session?.end('FAILED', 'Transition to "HiddenExample1" is not available');
  });
  const [trace] = traces;
  const lines = linesOf(trace);
  assert.equal(lines[0].msg, 'before: HiddenExample1 is still shown', 'a line written before the registration is not changed');
  assert.equal(lines[1].msg, 'Freshworks value "[redacted]" → no Jira account');
  assert.deepEqual(lines[1].data, { raw: 'x [redacted] y', '[redacted]': 'as a key', list: ['[redacted]'], short: 'abc' });
  assert.equal(trace.reason, 'Transition to "[redacted]" is not available');
});

test('registered values cannot obscure credential names or signed URL parameters before sanitization', async () => {
  const { traces, sink } = collector();
  const url = 'https://files.example/a?X-Amz-Signature=HiddenSignedUrl';
  await runTraced(sink, RUN, async session => {
    session?.addSecretValues(['signature', 'password', 'cookie']);
    session?.info(url, { url, password: 'HiddenPassword', pair: { name: 'Cookie', value: 'HiddenHeader' }, tuple: ['Cookie', 'HiddenTuple'] });
    session?.end('FAILED', url);
  });
  assert.equal(linesOf(traces[0]).length, 1);
  assert.doesNotMatch(traces[0].body, /Hidden/i);
  assert.doesNotMatch(traces[0].reason!, /Hidden/i);
});

test('registered numbers and ADF text are redacted in subsequent HTTP bodies', async () => {
  const { traces, sink } = collector();
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'HiddenExample' }] }] };
  await runTraced(sink, RUN, async session => {
    session?.addSecretValues(718543);
    session?.addSecretValues(doc);
    session?.info('HTTP', { body: { pin: 718543, description: doc, plain: 'HiddenExample', count: 5 } });
  });
  assert.doesNotMatch(traces[0].body, /718543|HiddenExample/);
  assert.match(traces[0].body, /"count":5/);
});

test('a short registered value hides only itself: whole numbers and tokens, never an id, a size or a date that contains it', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, RUN, async session => {
    session?.addSecretValues([1234, '2026', 'Ab3x9']);
    session?.info('ticket 41234, pin 1234, token Ab3x9, word zAb3x9z', {
      freshTicketId: 41234, size: 123456, pin: 1234, pinText: '1234', updated: '2026-01-02T00:00:00.000Z', year: 2026,
      shortWord: 'x Ab3x9 y', inside: 'zab3x9z'
    });
  });
  const [line] = linesOf(traces[0]);
  assert.deepEqual(line.data, {
    freshTicketId: 41234, size: 123456, pin: '[redacted]', pinText: '[redacted]', updated: '2026-01-02T00:00:00.000Z', year: '[redacted]',
    shortWord: 'x [redacted] y', inside: 'zab3x9z'
  });
  assert.equal(line.msg, 'ticket 41234, pin 1234, token [redacted], word zAb3x9z', 'a short number inside a text is redacted by name only');
});

test('a PIN used as a Jira system field stays hidden without hiding dates or longer identifiers', async () => {
  const { traces, sink } = collector();
  await runTraced(sink, RUN, async session => {
    session?.addSecretValues('2026', 'jiraSystemField');
    session?.info('Transition of IT-2026 to "2026" on 2026-01-02', { id: 12026, key: 'IT-2026', date: '2026-01-02' });
  });
  const [line] = linesOf(traces[0]);
  assert.equal(line.msg, 'Transition of IT-2026 to "[redacted]" on 2026-01-02');
  assert.deepEqual(line.data, { id: 12026, key: 'IT-2026', date: '2026-01-02' });
});
