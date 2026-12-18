import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase, RATE_LIMIT_DEFERRAL_REASON } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { MAX_PACING_WAIT_MS, RateLimitPause } from '../services/queue/rateLimitPause.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { ScheduleDeferredError } from '../services/sync/scheduleHelper.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

function queueRow(db: AppDatabase, id: string): any {
  return (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
}

/** Pushes a job whose previous attempts count is `attempts - 1` and runs one worker cycle that fails with `error`. */
async function runFailingAttempt(error: any, attempts: number, maxAttempts = 5, lastError?: string, integrationId?: string) {
  const db = new AppDatabase(':memory:');
  const alertsSent: any[] = [];
  const alerts = { sendFailureAlert: async (a: any) => { alertsSent.push(a); return true; } };
  db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1', ...(integrationId && { integrationId }) }, maxAttempts });
  (db as any).db.prepare('UPDATE queue_jobs SET attempts = ?, last_error = ? WHERE id = ?').run(attempts - 1, lastError ?? null, 'job');
  const engine = { handleJiraEvent: async () => { throw error; } };
  const worker = new QueueWorker(db, engine as any, alerts as any);
  const before = Date.now();
  await (worker as any).processNext();
  const row = queueRow(db, 'job');
  db.close();
  return { row, alertsSent, delaySec: (Date.parse(row.scheduled_at) - before) / 1000 };
}

test('every worker alert carries the rule id of its job, so it is routed like the rule\'s other failures (JFSHD-130)', async () => {
  // Fatal, the first authentication rejection, and exhausted attempts: the three alerts the worker sends.
  for (const [error, attempts, title] of [[{ response: { status: 400 } }, 1, /Fatal Sync Job Error/], [{ response: { status: 401 } }, 1, /Authentication Error/], [new Error('weird'), 5, /Critical Sync Job Failure/]] as const) {
    const routed = await runFailingAttempt(error, attempts, 5, undefined, 'rule-x');
    assert.match(routed.alertsSent[0].title, title);
    assert.equal(routed.alertsSent[0].integrationId, 'rule-x');
    // A job without a rule id has no rule to route by: its alert is a system alert.
    const unrouted = await runFailingAttempt(error, attempts);
    assert.equal(unrouted.alertsSent[0].integrationId, undefined);
  }
});

test('claimNextJob fails a corrupt payload and returns the next valid job', () => {
  const db = new AppDatabase(':memory:');
  try {
    const raw = (db as any).db;
    raw.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, created_at, updated_at)
      VALUES ('bad', 'POLL_SYNC', 'not json', 'PENDING', 0, 5, '2000-01-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    db.pushQueueJob({ id: 'good', type: 'POLL_SYNC', payload: { jiraKey: 'TEST-1' }, maxAttempts: 5, scheduledAt: '2000-01-02T00:00:00.000Z' });

    const job = db.claimNextJob();
    assert.equal(job?.id, 'good');
    assert.deepEqual(job?.payload, { jiraKey: 'TEST-1' });
    assert.equal(job?.attempts, 1);
    assert.equal(queueRow(db, 'bad').status, 'FAILED');
    assert.equal(queueRow(db, 'bad').last_error, 'Corrupt job payload');
    assert.equal(db.claimNextJob(), null);
  } finally { db.close(); }
});

test('outage errors keep retrying past maxAttempts and fail with an alert at 12 attempts', async () => {
  for (const error of [{ response: { status: 503 } }, { code: 'ECONNRESET', message: 'socket hang up' }]) {
    const retry = await runFailingAttempt(error, 5);
    assert.equal(retry.row.status, 'PENDING');
    assert.equal(retry.alertsSent.length, 0);

    const last = await runFailingAttempt(error, 12);
    assert.equal(last.row.status, 'FAILED');
    assert.equal(last.alertsSent.length, 1);
    assert.match(last.alertsSent[0].message, /exhausted all 12 retry/);
  }
});

test('non-outage transient errors still stop at job.maxAttempts', async () => {
  const unknown = await runFailingAttempt(new Error('weird'), 5);
  assert.equal(unknown.row.status, 'FAILED');
  assert.equal(unknown.alertsSent.length, 1);
  assert.match(unknown.alertsSent[0].message, /exhausted all 5 retry/);

  const conflict = await runFailingAttempt({ response: { status: 409 } }, 5);
  assert.equal(conflict.row.status, 'FAILED');
});

test('classifier delay is a floor and exponential backoff takes over on late attempts', async () => {
  const early = await runFailingAttempt({ response: { status: 503 } }, 1);
  assert.ok(early.delaySec >= 29 && early.delaySec < 45);

  const late = await runFailingAttempt({ response: { status: 503 } }, 5);
  assert.ok(late.delaySec > 100, `expected backoff well beyond 30s, got ${late.delaySec}`);

  const longRetryAfter = await runFailingAttempt({ response: { status: 429, headers: { 'retry-after': '600' } } }, 6);
  assert.ok(longRetryAfter.delaySec >= 599);
});

test('auth rejections alert once, keep retrying and fail at 12 attempts', async () => {
  const first = await runFailingAttempt({ response: { status: 401 } }, 1);
  assert.equal(first.row.status, 'PENDING');
  assert.equal(first.alertsSent.length, 1);

  const middle = await runFailingAttempt({ response: { status: 403 } }, 5, 5, 'HTTP 401 Authentication/Permission Denied: Unauthorized');
  assert.equal(middle.row.status, 'PENDING');
  assert.equal(middle.alertsSent.length, 0);

  const last = await runFailingAttempt({ response: { status: 401 } }, 12, 5, 'HTTP 403 Authentication/Permission Denied: Forbidden');
  assert.equal(last.row.status, 'FAILED');
  assert.equal(last.alertsSent.length, 1);

  const notFound = await runFailingAttempt({ response: { status: 404 } }, 1);
  assert.equal(notFound.row.status, 'FAILED');
});

test('auth rejection after an earlier transient failure immediately alerts once and does not re-alert on next auth attempt', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const alertsSent: any[] = [];
    const alerts = { sendFailureAlert: async (a: any) => { alertsSent.push(a); return true; } };
    db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 5 });

    let nextError: any = { code: 'ECONNRESET', message: 'socket hang up' };
    const worker = new QueueWorker(db, { handleJiraEvent: async () => { throw nextError; } } as any, alerts as any);

    // Attempt 1: NETWORK_ERROR -> no auth alert
    await (worker as any).processNext();
    assert.equal(queueRow(db, 'job').status, 'PENDING');
    assert.equal(queueRow(db, 'job').attempts, 1);
    assert.equal(alertsSent.length, 0);

    // Attempt 2: 401 AUTH -> immediately sends 1 alert
    (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = 'job'").run();
    nextError = { response: { status: 401, data: { message: 'Unauthorized' } } };
    await (worker as any).processNext();
    assert.equal(queueRow(db, 'job').status, 'PENDING');
    assert.equal(queueRow(db, 'job').attempts, 2);
    assert.equal(alertsSent.length, 1);
    assert.match(alertsSent[0].title, /Authentication Error/);

    // Attempt 3: 401 AUTH again -> does not re-alert
    (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = 'job'").run();
    await (worker as any).processNext();
    assert.equal(queueRow(db, 'job').status, 'PENDING');
    assert.equal(queueRow(db, 'job').attempts, 3);
    assert.equal(alertsSent.length, 1);
  } finally {
    db.close();
  }
});

const rateRule = (id: string, jiraConnectionId: string, freshConnectionId: string) => ({
  id, name: id, enabled: true, direction: 'JIRA_TO_FRESH' as const, conflictResolution: 'LAST_WINS' as const,
  jiraProjectKey: id, jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
  createdAt: '', updatedAt: '', jiraConnectionId, freshConnectionId
});

/**
 * Integrations X (jira-a + fresh), Y (jira-b + fresh) and Z (jira-a2, another account on jira-a's site + fresh), a real
 * SyncEngine sharing the coordinator, and one job per entry of `jobs` (scheduled in order).
 */
function rateFixture(jobs: Array<[id: string, integrationId: string]>, handle: (integrationId: string) => Promise<void>) {
  const db = new AppDatabase(':memory:');
  addJiraConnection(db, { id: 'jira-a', config: { baseUrl: 'https://a.atlassian.net' } });
  addJiraConnection(db, { id: 'jira-a2', config: { baseUrl: 'https://a.atlassian.net', email: 'other@example.com' } });
  addJiraConnection(db, { id: 'jira-b', config: { baseUrl: 'https://b.atlassian.net' } });
  addFreshConnection(db, { id: 'fresh' });
  db.saveIntegration(rateRule('X', 'jira-a', 'fresh'));
  db.saveIntegration(rateRule('Y', 'jira-b', 'fresh'));
  db.saveIntegration(rateRule('Z', 'jira-a2', 'fresh'));
  const start = Date.now() - 60_000;
  jobs.forEach(([id, integrationId], i) => db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: `${integrationId}-${i}` },
    maxAttempts: 5, scheduledAt: new Date(start + i * 1000).toISOString() }));
  const pause = new RateLimitPause();
  const engine = new SyncEngine(db, { sendFailureAlert: async () => true } as any, pause);
  const runs: string[] = [];
  engine.handleJiraEvent = async (event: any) => { runs.push(event.integrationId); await handle(event.integrationId); return true; };
  const worker: any = new QueueWorker(db, engine, { sendFailureAlert: async () => true } as any, 2000, {}, pause);
  return { db, pause, engine, runs, next: () => worker.processNext() as Promise<boolean> };
}

const limited = (connectionId?: string) => ({ response: { status: 429, headers: { 'retry-after': '120' } }, ...(connectionId ? { connectionId } : {}) });

test('a rate limit pauses only the site it came from; other connections keep running and no attempt is consumed', async () => {
  const f = rateFixture([['x1', 'X'], ['x2', 'X'], ['y1', 'Y']], async id => { if (id === 'X') throw limited('jira-a'); });
  try {
    const before = Date.now();
    assert.equal(await f.next(), true); // x1: 429 from jira-a
    for (const id of ['x1', 'x2']) {
      const row = queueRow(f.db, id);
      assert.equal(row.status, 'PENDING');
      assert.equal(row.attempts, 0);
      assert.ok(Date.parse(row.scheduled_at) >= before + 119_000, `${id} is parked until the pause ends`);
    }
    assert.equal(await f.next(), true); // y1 shares the Freshworks connection but not the limited Jira site
    assert.deepEqual(f.runs, ['X', 'Y']);
    assert.equal(queueRow(f.db, 'y1').status, 'COMPLETED');
    assert.equal(await f.next(), false);
    assert.deepEqual(f.pause.pausedConnectionIds(), ['jira-a']);
    assert.equal(f.pause.pauseCounts().get('jira-a'), 1);
  } finally { f.db.close(); }
});

test('an untagged rate limit pauses both connections of the integration', async () => {
  const f = rateFixture([['x1', 'X'], ['y1', 'Y']], async id => { if (id === 'X') throw limited(); });
  try {
    assert.equal(await f.next(), true);
    assert.deepEqual(f.pause.pausedConnectionIds().sort(), ['fresh', 'jira-a']);
    // Y uses the paused Freshworks connection, so its job is parked, not run.
    assert.equal(await f.next(), false);
    assert.deepEqual(f.runs, ['X']);
    assert.equal(queueRow(f.db, 'y1').attempts, 0);
  } finally { f.db.close(); }
});

test('a job claimed while its site is paused is postponed without an attempt, also through a same-site sibling', async () => {
  const f = rateFixture([['z1', 'Z'], ['x1', 'X'], ['y1', 'Y']], async () => {});
  try {
    f.engine.getClients('X'); // registers jira-a in the a.atlassian.net bucket, as every caller does before pausing
    f.pause.pause('jira-a', 60);
    const before = Date.now();
    assert.equal(await f.next(), true); // z1: jira-a2 joins jira-a's site bucket when its clients are resolved
    const z1 = queueRow(f.db, 'z1');
    assert.equal(z1.status, 'PENDING');
    assert.equal(z1.attempts, 0);
    assert.equal(z1.deferral_reason, RATE_LIMIT_DEFERRAL_REASON);
    assert.equal(z1.scheduled_by, 'RATE_LIMIT');
    assert.equal(z1.last_error, null, 'a deferral is not an error');
    assert.ok(Date.parse(z1.scheduled_at) >= before + 59_000);
    const x1 = queueRow(f.db, 'x1');
    assert.ok(Date.parse(x1.scheduled_at) >= before + 59_000, 'jobs of the paused site are parked again');
    assert.equal(x1.scheduled_by, 'RATE_LIMIT');
    assert.equal(x1.deferral_reason, RATE_LIMIT_DEFERRAL_REASON);
    const y1 = queueRow(f.db, 'y1');
    assert.equal(y1.scheduled_by, null, 'a job of another site is not parked');
    assert.equal(y1.deferral_reason, null);
    assert.equal(await f.next(), true); // y1 runs
    assert.deepEqual(f.runs, ['Y']);
    assert.equal(await f.next(), false);
  } finally { f.db.close(); }
});

test('a deferral after a real transient failure keeps the error and does not use the attempt (JFSHD-175)', async () => {
  let mode: 'fail' | 'schedule' | 'ok' = 'fail';
  const f = rateFixture([['x1', 'X']], async () => {
    if (mode === 'fail') throw { response: { status: 503 } };
    if (mode === 'schedule') throw new ScheduleDeferredError('Outside the operating schedule', new Date(Date.now() + 3_600_000));
  });
  try {
    const makeDue = () => (f.db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = 'x1'").run();
    assert.equal(await f.next(), true);
    const failed = queueRow(f.db, 'x1');
    assert.equal(failed.status, 'PENDING');
    assert.equal(failed.attempts, 1);
    assert.equal(failed.scheduled_by, 'RETRY');
    assert.match(failed.last_error, /503/);
    assert.equal(failed.deferral_reason, null);
    const realError = failed.last_error;

    // The next claim is a schedule deferral raised by the handler: not an attempt, the error stays.
    mode = 'schedule';
    makeDue();
    assert.equal(await f.next(), false);
    const scheduled = queueRow(f.db, 'x1');
    assert.equal(scheduled.status, 'PENDING');
    assert.equal(scheduled.attempts, 1, 'the claim\'s attempt is given back');
    assert.equal(scheduled.last_error, realError);
    assert.equal(scheduled.scheduled_by, 'SCHEDULE');
    assert.equal(scheduled.deferral_reason, 'Outside the operating schedule');
    assert.ok(Number.isFinite(Date.parse(scheduled.deferred_at)));

    // Then the claim meets the site's rate-limit pause: a deferral too.
    f.engine.getClients('X');
    f.pause.pause('jira-a', 60);
    makeDue();
    assert.equal(await f.next(), true);
    const limited = queueRow(f.db, 'x1');
    assert.equal(limited.status, 'PENDING');
    assert.equal(limited.attempts, 1);
    assert.equal(limited.last_error, realError);
    assert.equal(limited.scheduled_by, 'RATE_LIMIT');
    assert.equal(limited.deferral_reason, RATE_LIMIT_DEFERRAL_REASON);
  } finally { f.db.close(); }
});

test('a deferral between two auth rejections does not alert twice (JFSHD-175)', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const alertsSent: any[] = [];
    const alerts = { sendFailureAlert: async (a: any) => { alertsSent.push(a); return true; } };
    db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 5 });
    let nextError: any = { response: { status: 401, data: { message: 'Unauthorized' } } };
    const worker = new QueueWorker(db, { handleJiraEvent: async () => { throw nextError; } } as any, alerts as any);
    const makeDue = () => (db as any).db.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE id = 'job'").run();

    await (worker as any).processNext();
    assert.equal(queueRow(db, 'job').attempts, 1);
    assert.equal(alertsSent.length, 1);
    assert.match(alertsSent[0].title, /Authentication Error/);

    // A deferral in between (a schedule window) used to overwrite last_error, so the next rejection looked like the first.
    nextError = new ScheduleDeferredError('Outside the operating schedule', new Date(Date.now() + 3_600_000));
    makeDue();
    await (worker as any).processNext();
    const deferred = queueRow(db, 'job');
    assert.equal(deferred.attempts, 1);
    assert.equal(deferred.scheduled_by, 'SCHEDULE');
    assert.match(deferred.last_error, /401/);

    nextError = { response: { status: 401, data: { message: 'Unauthorized' } } };
    makeDue();
    await (worker as any).processNext();
    assert.equal(queueRow(db, 'job').status, 'PENDING');
    assert.equal(queueRow(db, 'job').attempts, 2);
    assert.equal(alertsSent.length, 1, 'exactly one auth alert');
  } finally { db.close(); }
});

test('a 429 inside a run is recorded as a rate-limit deferral and leaves the last error alone (JFSHD-175)', async () => {
  const f = rateFixture([['x1', 'X'], ['x2', 'X']], async () => { throw limited('jira-a'); });
  try {
    // x2 failed for real earlier: its error survives the 429 that parks it.
    (f.db as any).db.prepare("UPDATE queue_jobs SET last_error = 'HTTP 500 earlier', attempts = 1, scheduled_by = 'RETRY' WHERE id = 'x2'").run();
    assert.equal(await f.next(), true);
    const row = queueRow(f.db, 'x1');
    const expected = classifySyncError(limited('jira-a')).sanitizedMessage;
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 0);
    assert.equal(row.scheduled_by, 'RATE_LIMIT');
    assert.equal(row.deferral_reason, expected);
    assert.match(row.deferral_reason, /HTTP 429 Rate Limit Exceeded/);
    assert.equal(row.last_error, null, 'a fresh job that was only rate limited has no error');
    assert.ok(Number.isFinite(Date.parse(row.deferred_at)));
    const parked = queueRow(f.db, 'x2');
    assert.equal(parked.last_error, 'HTTP 500 earlier');
    assert.equal(parked.attempts, 1);
    assert.equal(parked.scheduled_by, 'RATE_LIMIT');
  } finally { f.db.close(); }
});

test('parking for a rate limit records the deferral on the parked jobs only (JFSHD-175)', () => {
  const db = new AppDatabase(':memory:');
  try {
    addJiraConnection(db, { id: 'jira-a', config: { baseUrl: 'https://a.atlassian.net' } });
    addJiraConnection(db, { id: 'jira-b', config: { baseUrl: 'https://b.atlassian.net' } });
    addFreshConnection(db, { id: 'fresh' });
    db.saveIntegration(rateRule('X', 'jira-a', 'fresh'));
    db.saveIntegration(rateRule('Y', 'jira-b', 'fresh'));
    const past = new Date(Date.now() - 60_000).toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const push = (id: string, integrationId: string, scheduledAt = past) => db.pushQueueJob({ id, type: 'POLL_SYNC',
      payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: id }, maxAttempts: 5, scheduledAt });
    push('parked', 'X');
    push('parked-retry', 'X');
    push('later', 'X', later);
    push('other-site', 'Y');
    (db as any).db.prepare("UPDATE queue_jobs SET attempts = 2, last_error = 'HTTP 500 earlier', scheduled_by = 'RETRY' WHERE id = 'parked-retry'").run();
    (db as any).db.prepare("UPDATE queue_jobs SET scheduled_by = 'RETRY' WHERE id = 'later'").run();

    const runAt = new Date(Date.now() + 120_000);
    assert.equal(db.parkQueueJobsForConnections(['jira-a'], runAt), 2);
    for (const id of ['parked', 'parked-retry']) {
      const row = queueRow(db, id);
      assert.equal(row.scheduled_at, runAt.toISOString());
      assert.equal(row.scheduled_by, 'RATE_LIMIT');
      assert.equal(row.deferral_reason, RATE_LIMIT_DEFERRAL_REASON);
      assert.ok(Math.abs(Date.parse(row.deferred_at) - Date.now()) < 5_000);
      assert.equal(row.status, 'PENDING');
    }
    const retry = queueRow(db, 'parked-retry');
    assert.equal(retry.attempts, 2);
    assert.equal(retry.last_error, 'HTTP 500 earlier');
    assert.equal(queueRow(db, 'parked').attempts, 0);
    assert.equal(queueRow(db, 'parked').last_error, null);
    const later_ = queueRow(db, 'later');
    assert.equal(later_.scheduled_at, later, 'a job already scheduled later is not touched');
    assert.equal(later_.scheduled_by, 'RETRY');
    assert.equal(later_.deferral_reason, null);
    const other = queueRow(db, 'other-site');
    assert.equal(other.scheduled_at, past);
    assert.equal(other.scheduled_by, null);
    assert.equal(other.deferral_reason, null);
    assert.equal(other.deferred_at, null);
  } finally { db.close(); }
});

test('a short pause of one site never parks jobs to the long pause of another', async () => {
  const f = rateFixture([['x1', 'X'], ['y1', 'Y']], async () => {});
  try {
    f.engine.getClients('X');
    f.engine.getClients('Y');
    f.pause.pause('jira-a', 900);
    f.pause.pause('fresh', 30);
    const before = Date.now();
    assert.equal(await f.next(), true); // x1 is held by both sites and waits for the later one
    assert.ok(Date.parse(queueRow(f.db, 'x1').scheduled_at) >= before + 899_000);
    const y1 = Date.parse(queueRow(f.db, 'y1').scheduled_at);
    assert.ok(y1 >= before + 29_000 && y1 <= Date.now() + 31_000, 'Y waits only for the Freshworks pause');
  } finally { f.db.close(); }
});

test('a rate limit on a job without an integration postpones only that job', async () => {
  const db = new AppDatabase(':memory:');
  try {
    db.pushQueueJob({ id: 'a', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 5, scheduledAt: new Date(Date.now() - 2000).toISOString() });
    db.pushQueueJob({ id: 'b', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-2' }, maxAttempts: 5, scheduledAt: new Date(Date.now() - 1000).toISOString() });
    let calls = 0;
    const engine = { handleJiraEvent: async () => { if (++calls === 1) throw limited(); } };
    const pause = new RateLimitPause();
    const worker: any = new QueueWorker(db, engine as any, { sendFailureAlert: async () => true } as any, 2000, {}, pause);
    const before = Date.now();
    assert.equal(await worker.processNext(), true);
    assert.equal(queueRow(db, 'a').attempts, 0);
    assert.ok(Date.parse(queueRow(db, 'a').scheduled_at) >= before + 119_000);
    assert.equal(await worker.processNext(), true);
    assert.equal(calls, 2);
    assert.deepEqual(pause.pausedConnectionIds(), []);
  } finally { db.close(); }
});

test('a pause is per site: siblings share it, a shorter one never shortens it, and it is capped at 15 minutes', () => {
  let now = 1_000_000;
  const pause = new RateLimitPause(() => now);
  pause.register('j1', 'jira\nhttps://a.atlassian.net');
  pause.register('j2', 'jira\nhttps://a.atlassian.net');
  pause.register('j3', 'jira\nhttps://b.atlassian.net');
  assert.equal(pause.pause('j1', 120), now + 120_000);
  pause.pause('j1', 10);
  assert.equal(pause.remainingMs('j1'), 120_000);
  assert.equal(pause.remainingMs('j2'), 120_000);
  assert.equal(pause.remainingMs('j3'), 0);
  assert.equal(pause.remainingMs(''), 0);
  assert.deepEqual(pause.connectionsSharingPause('j1'), ['j1', 'j2']);
  assert.deepEqual(pause.pausedConnectionIds(), ['j1', 'j2']);
  pause.pause('j2', 5000);
  assert.equal(pause.remainingMs('j1'), 900_000);
  assert.deepEqual([...pause.pauseCounts()], [['j1', 2], ['j2', 1]]);
  pause.register('j2', 'jira\nhttps://b.atlassian.net'); // the connection moved to another site
  assert.equal(pause.remainingMs('j2'), 0);
  now += 900_000;
  assert.equal(pause.remainingMs('j1'), 0);
  assert.equal(pause.pause('', 60), 0);
});

test('Freshworks pacing spaces requests below 20% of the budget, never past the cap, and holds the site when it is used up', () => {
  let now = 1_000_000;
  const pause = new RateLimitPause(() => now);
  pause.register('f1', 'fresh\nacme.freshservice.com\nfreshservice');
  pause.register('f2', 'fresh\nacme.freshservice.com\nfreshservice');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '50' });
  assert.equal(pause.reserve('f1'), 0);
  assert.equal(pause.reserve('f1'), 0);
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '10' });
  assert.deepEqual([pause.reserve('f2'), pause.reserve('f1'), pause.reserve('f1')], [0, 600, 1200]); // one pacer per site
  for (let i = 0; i < 50; i++) assert.ok(pause.reserve('f1') <= MAX_PACING_WAIT_MS);
  assert.equal(pause.remainingMs('f1'), 0);

  pause.observe('f2', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '0' });
  assert.equal(pause.remainingMs('f1'), 60_000); // waited out by the scheduler, not inside a request
  now += 30_000;
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '0' });
  assert.equal(pause.remainingMs('f1'), 30_000, 'one hold per window');
  assert.equal(pause.pauseCounts().size, 0, 'a hold is not an HTTP 429 pause');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '90' });
  assert.equal(pause.remainingMs('f1'), 0);
  assert.equal(pause.reserve('f1', now + MAX_PACING_WAIT_MS), 0, 'spacing ends above 20%');
  const windowEnd = new Date(now + 12_000).toISOString();
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '50.0', 'x-ratelimit-remaining': '0.0', 'x-ratelimit-account-window-end-at': windowEnd });
  assert.equal(pause.remainingMs('f1'), 12_000, 'Freshdesk names the end of its window');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '50.0', 'x-ratelimit-remaining': '49.0' });
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '50.0', 'x-ratelimit-remaining': '0' });
  assert.equal(pause.remainingMs('f1'), 60_000);
  // A later 429 says when to come back: its Retry-After replaces the hold, so the caller's shorter pause rules.
  pause.observe('f1', 'fresh', { 'retry-after': '10', 'x-ratelimit-total': '50.0', 'x-ratelimit-remaining': '0' });
  assert.equal(pause.remainingMs('f1'), 0);
  pause.pause('f1', 10);
  assert.equal(pause.remainingMs('f1'), 10_000);
  now += 10_000;
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '' });
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '  ' });
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': null });
  assert.equal(pause.remainingMs('f1'), 0, 'an empty Remaining is not a used-up budget');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': 'abc', 'x-ratelimit-remaining': '0' });
  pause.observe('f1', 'fresh', {});
  assert.equal(pause.remainingMs('f1'), 0);
});

test('JFSHD-124: a late Freshworks response to a request sent before the hold changes neither the hold nor the spacing', () => {
  let now = 1_000_000;
  const pause = new RateLimitPause(() => now);
  const sentA = now - 200; // slot 1's request, still in flight
  const sentB = now - 100; // slot 2's request, answered first with the budget used up
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '0' }, now, sentB);
  assert.equal(pause.remainingMs('f1'), 60_000);
  now += 50;
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '50' }, now, sentA);
  assert.equal(pause.remainingMs('f1'), 59_950, 'the older answer does not end the hold');
  assert.deepEqual([pause.reserve('f1'), pause.reserve('f1')], [0, 600], 'nor the spacing');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '50' }, now, 1_000_000);
  assert.equal(pause.remainingMs('f1'), 59_950, 'a request sent the instant the hold was armed is not known to be later');
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '50' }, now, 1_000_001);
  assert.equal(pause.remainingMs('f1'), 0, 'a request sent after the hold was armed reports a new window');
  assert.equal(pause.reserve('f1', now + MAX_PACING_WAIT_MS), 0, 'and ends the spacing');

  // Once the hold is over, any response counts again.
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '0' }, now, now);
  now += 60_000;
  pause.observe('f1', 'fresh', { 'x-ratelimit-total': '100', 'x-ratelimit-remaining': '0' }, now, now - 70_000);
  assert.equal(pause.remainingMs('f1'), 60_000, 'a used-up budget after the hold arms the next one');
});

test('Jira X-RateLimit-NearLimit delays the next request to the next second; stop() ends pacing', async () => {
  const now = 1_000_250;
  const slept: number[] = [];
  const pause = new RateLimitPause(() => now, async ms => { slept.push(ms); });
  pause.observe('j1', 'jira', { 'x-ratelimit-nearlimit': 'false', 'x-ratelimit-limit': '350', 'x-ratelimit-remaining': '349' });
  pause.observe('j1', 'jira', {});
  assert.equal(pause.reserve('j1'), 0);
  pause.observe('j1', 'jira', { 'x-ratelimit-limit': '350', 'x-ratelimit-remaining': '' });
  assert.equal(pause.reserve('j1'), 0, 'an empty Remaining is not near the limit');
  pause.observe('j2', 'jira', { 'x-ratelimit-limit': '350', 'x-ratelimit-remaining': '60' }); // below 20% without NearLimit
  assert.equal(pause.reserve('j2'), 750);
  pause.observe('j1', 'jira', { 'x-ratelimit-nearlimit': 'true' });
  await pause.pace('j1');
  assert.deepEqual(slept, [750]);
  pause.stop();
  await pause.pace('j1');
  assert.deepEqual(slept, [750]);
});

test('an X-RateLimit-Reset date sets the 429 delay when Retry-After is missing', () => {
  const reset = new Date(Date.now() + 90_000).toUTCString();
  assert.ok(Math.abs(classifySyncError({ response: { status: 429, headers: { 'x-ratelimit-reset': reset } } }).retryDelaySec! - 90) <= 2);
  assert.equal(classifySyncError({ response: { status: 429, headers: { 'retry-after': '30', 'x-ratelimit-reset': reset } } }).retryDelaySec, 30);
  assert.equal(classifySyncError({ response: { status: 429, headers: { 'x-ratelimit-reset': 'soon' } } }).retryDelaySec, 60);
  const epoch = String(Math.floor(Date.now() / 1000) + 20);
  assert.ok(Math.abs(classifySyncError({ response: { status: 429, headers: { 'x-ratelimit-reset': epoch } } }).retryDelaySec! - 20) <= 2, 'a Unix time, not 900 s');
  assert.ok(Math.abs(classifySyncError({ response: { status: 429, headers: { 'retry-after': '0', 'x-ratelimit-reset': epoch } } }).retryDelaySec! - 20) <= 2);
  assert.equal(classifySyncError({ response: { status: 429, headers: { 'x-ratelimit-reset': '15' } } }).retryDelaySec, 15);
});

for (const status of [400, 405, 413, 422]) {
  test(`HTTP ${status} is a fatal validation error and fails the job without retry`, async () => {
    const classified = classifySyncError({ response: { status } });
    assert.equal(classified.isFatal, true);
    assert.equal(classified.isTransient, false);
    assert.equal(classified.category, 'VALIDATION');
    assert.equal(classified.statusCode, status);
    const { row } = await runFailingAttempt({ response: { status } }, 1);
    assert.equal(row.status, 'FAILED');
  });
}

test('a MANUAL_SYNC job without a Jira key or Freshworks ticket id fails instead of completing', async () => {
  const db = new AppDatabase(':memory:');
  try {
    db.pushQueueJob({ id: 'job', type: 'MANUAL_SYNC', payload: { integrationId: 'i' }, maxAttempts: 5 });
    const engine = { handleJiraEvent: async () => true, handleFreshEvent: async () => true };
    const worker = new QueueWorker(db, engine as any, { sendFailureAlert: async () => true } as any);
    await (worker as any).processNext();
    const row = queueRow(db, 'job');
    assert.equal(row.status, 'FAILED');
    assert.match(row.last_error, /Invalid manual sync job/);
  } finally { db.close(); }
});
