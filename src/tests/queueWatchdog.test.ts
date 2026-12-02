import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';

const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve));
const job = { id: 'one', type: 'MANUAL_SYNC', payload: { jiraKey: 'ABC-1' }, attempts: 1, maxAttempts: 3 };

test('watchdog stops claims and shutdown without settling an abandoned job', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  let claims = 0, completed = 0, failed = 0, terminated = 0;
  const db = { claimNextJob: () => { claims++; return job; }, completeJob: () => completed++, failJob: () => failed++ };
  const worker = new QueueWorker(db as any, { handleJiraEvent: async () => { entered(); await pending; } } as any, {} as any, 1, {
    jobTimeoutMs: 25, terminate: () => { terminated++; }
  });
  worker.start();
  t.mock.timers.tick(1);
  await started;
  const stopping = worker.stop();
  t.mock.timers.tick(25);
  await stopping;
  assert.equal(terminated, 1);
  worker.start();
  release();
  await flushMicrotasks();
  t.mock.timers.tick(100);
  await flushMicrotasks();
  assert.equal(claims, 1);
  assert.equal(completed, 0);
  assert.equal(failed, 0);
});

test('watchdog is cancelled on success and failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const throws of [false, true]) {
    let claims = 0, completed = 0, failed = 0, terminated = 0;
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const db = {
      getSyncLinkByJiraKey: () => null,
      claimNextJob: () => ++claims === 1 ? job : null,
      completeJob: () => { completed++; settle(); },
      failJob: () => { failed++; settle(); }
    };
    const worker = new QueueWorker(db as any, { handleJiraEvent: async () => { if (throws) throw new Error('failure'); } } as any, {} as any, 1, {
      jobTimeoutMs: 25, terminate: () => { terminated++; }
    });
    worker.start();
    t.mock.timers.tick(1);
    await settled;
    await worker.stop();
    t.mock.timers.tick(100);
    assert.equal(terminated, 0);
    assert.equal(completed, throws ? 0 : 1);
    assert.equal(failed, throws ? 1 : 0);
  }
});

test('classifies primitive thrown values and sanitizes messages', () => {
  for (const value of [null, undefined, 0, false, 'token=secret', { message: 'Bearer secret' }]) {
    const result = classifySyncError(value);
    assert.equal(typeof result.sanitizedMessage, 'string');
    assert.ok(result.sanitizedMessage.length > 0);
    assert.doesNotMatch(result.sanitizedMessage, /secret/);
  }
});
