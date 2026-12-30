import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase, QUEUE_PRIORITY, pollJobKey } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { isWithinSchedule } from '../services/sync/scheduleHelper.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, QueueHoldKind, QueueListJob } from '../types/index.js';
import { addConnections, addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

// Queue page explanation of PENDING jobs (JFSHD-175): GET /api/queue's `wait`, `rule`, `tier`, `lastDeferral` and its
// rule, tier and hold filters. The explanation is read with an injected clock; a few writes (enqueue, failJob,
// postponeJob) stamp the real clock, so every time the tests compare with the clock is set with raw SQL afterwards.

const TOKEN = 'queue-wait-token';
const admin = { authorization: `Bearer ${TOKEN}` };
/** Saturday 2026-12-19, noon UTC. */
const T0 = Date.parse('2026-12-19T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
/** Long ago: a job scheduled then is due at any test clock. */
const PAST = '2000-01-01T00:00:00.000Z';
const KINDS: QueueHoldKind[] = ['MAINTENANCE', 'SCHEDULE', 'RATE_LIMIT', 'CONNECTION', 'RECORD_BUSY', 'RETRY', 'DELAY'];

function rule(id: string, overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides
  };
}

interface JobSpec {
  rule?: string | null;
  type?: string;
  status?: string;
  priority?: number;
  scheduledAt?: string;
  scheduledBy?: string | null;
  deferralReason?: string | null;
  deferredAt?: string | null;
  lastError?: string | null;
  attempts?: number;
  /** The record the job is about; POLL_SYNC jobs get its real dedup key. */
  key?: string;
}

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const state = { clock: T0, runningKeys: [] as string[] };
  const db = new AppDatabase(':memory:');
  const raw = (db as any).db;
  const pause = new RateLimitPause(() => state.clock);
  const alerts = { sendFailureAlert: async () => true } as unknown as AlertService;
  const syncEngine = new SyncEngine(db, alerts, pause);
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: alerts, syncEngine,
    rateLimitPause: pause, queueWorker: { runningDedupKeys: () => state.runningKeys } as any, now: () => state.clock
  });
  await app.ready();

  /** A rule with its own Jira and Freshworks connections on sites of its own (a pause never reaches another rule). */
  const addRule = (id: string, overrides: Partial<IntegrationRule> = {}) => {
    const ids = {
      jiraConnectionId: addJiraConnection(db, { id: `jira-${id}`, name: `Jira ${id}`, config: { baseUrl: `https://${id}.atlassian.net` } }),
      freshConnectionId: addFreshConnection(db, { id: `fresh-${id}`, name: `Fresh ${id}`, config: { domain: `${id}.freshservice.com` } })
    };
    const saved = rule(id, overrides);
    saveConnectedIntegration(db, saved, ids);
    return saved;
  };
  /** Pauses the rule's Jira site for `seconds` of the test clock; returns the end (epoch ms). */
  const pauseJira = (id: string, seconds: number) => {
    syncEngine.getClients(id); // registers the connection in its site's bucket, as every caller does before pausing
    return pause.pause(`jira-${id}`, seconds);
  };
  /** Inserts a job row directly, every column under the test's control. */
  const insertJob = (id: string, spec: JobSpec = {}) => {
    const type = spec.type ?? 'POLL_SYNC';
    const ruleId = spec.rule === undefined ? 'a' : spec.rule;
    const key = spec.key ?? id;
    const payload = type === 'MANUAL_SYNC'
      ? { ...(ruleId ? { integrationId: ruleId } : {}), jiraKey: key }
      : { ...(ruleId ? { integrationId: ruleId } : {}), direction: 'JIRA_TO_FRESH', jiraKey: key };
    const dedup = type === 'POLL_SYNC' && ruleId ? pollJobKey(ruleId, 'JIRA_TO_FRESH', key) : null;
    raw.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, scheduled_at, dedup_key, priority,
        integration_id, scheduled_by, deferral_reason, deferred_at)
      VALUES (@id, @type, @payload, @status, @attempts, 5, @lastError, @scheduledAt, @dedup, @priority, @ruleId, @scheduledBy, @deferralReason, @deferredAt)`).run({
      id, type, payload: JSON.stringify(payload), status: spec.status ?? 'PENDING', attempts: spec.attempts ?? 0, lastError: spec.lastError ?? null,
      scheduledAt: spec.scheduledAt ?? PAST, dedup, priority: spec.priority ?? QUEUE_PRIORITY.DISCOVERY, ruleId,
      scheduledBy: spec.scheduledBy ?? null, deferralReason: spec.deferralReason ?? null, deferredAt: spec.deferredAt ?? null
    });
  };
  /** Makes a job created by the real enqueue calls due and gives it the scheduling columns of `set`. */
  const setJob = (id: string, set: Record<string, string | number | null>) => {
    const columns = Object.keys(set);
    raw.prepare(`UPDATE queue_jobs SET ${columns.map(column => `${column} = @${column}`).join(', ')} WHERE id = @id`).run({ ...set, id });
  };
  const idOfKey = (dedupKey: string): string => raw.prepare('SELECT id FROM queue_jobs WHERE dedup_key = ?').get(dedupKey).id;
  const get = async (query = '', expected = 200) => {
    const res = await app.inject({ method: 'GET', url: `/api/queue${query}`, headers: admin });
    assert.equal(res.statusCode, expected, res.body);
    return res;
  };
  /** The PENDING listing (every job on one page), keyed by id. */
  const pending = async (extra = '') => {
    const body = (await get(`?status=PENDING&limit=200${extra}`)).json() as { jobs: QueueListJob[]; total: number };
    return { ...body, byId: new Map(body.jobs.map(job => [job.id, job])), ids: body.jobs.map(job => job.id).sort() };
  };
  return {
    app, db, raw, state, pause, syncEngine, addRule, pauseJira, insertJob, setJob, idOfKey, get, pending,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

const waitOf = (job: QueueListJob) => job.wait!;
const kindsOf = (job: QueueListJob) => waitOf(job).holds.map(hold => hold.kind);

test('JFSHD-175 a maintenance pause and an HTTP 429 at once list both holds, with no known start until both end', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.insertJob('poll', { type: 'POLL_SYNC' });
    f.insertJob('manual', { type: 'MANUAL_SYNC', priority: QUEUE_PRIORITY.MANUAL });
    setMaintenancePaused(f.db, true, new Date(T0));
    const pauseEnd = f.pauseJira('a', 120);
    assert.equal(pauseEnd, T0 + 120_000);

    const both = await f.pending();
    assert.equal(both.total, 2);
    for (const id of ['poll', 'manual']) {
      assert.deepEqual(waitOf(both.byId.get(id)!), {
        holds: [
          { kind: 'MAINTENANCE', until: null, detail: 'Sync is paused for maintenance', fix: 'SETTINGS' },
          { kind: 'RATE_LIMIT', until: iso(pauseEnd), detail: 'Jira a' }
        ],
        ready: false, notBefore: null, nextWindow: false
      }, id);
    }
    assert.deepEqual((await f.pending('&hold=MAINTENANCE')).ids, ['manual', 'poll']);
    assert.deepEqual((await f.pending('&hold=RATE_LIMIT')).ids, ['manual', 'poll']);
    const ready = await f.pending('&hold=READY');
    assert.deepEqual([ready.total, ready.ids], [0, []]);

    // The pause ends by hand: only the rate limit is left, and the job may be claimed at its end.
    setMaintenancePaused(f.db, false, new Date(T0));
    const limited = await f.pending();
    for (const id of ['poll', 'manual']) {
      assert.deepEqual(waitOf(limited.byId.get(id)!), {
        holds: [{ kind: 'RATE_LIMIT', until: iso(pauseEnd), detail: 'Jira a' }],
        ready: false, notBefore: iso(pauseEnd), nextWindow: false
      }, id);
    }
    assert.deepEqual((await f.pending('&hold=MAINTENANCE')).ids, []);

    // Paused again, and the 429 pause has run out: only maintenance holds them.
    setMaintenancePaused(f.db, true, new Date(T0));
    f.state.clock = pauseEnd + 1000;
    const paused = await f.pending();
    for (const id of ['poll', 'manual']) {
      assert.deepEqual(waitOf(paused.byId.get(id)!), {
        holds: [{ kind: 'MAINTENANCE', until: null, detail: 'Sync is paused for maintenance', fix: 'SETTINGS' }], ready: false, notBefore: null, nextWindow: false
      }, id);
    }
    assert.deepEqual((await f.pending('&hold=RATE_LIMIT')).ids, []);

    // Both over: the jobs only wait for a free slot and their turn.
    setMaintenancePaused(f.db, false, new Date(f.state.clock));
    const free = await f.pending();
    for (const id of ['poll', 'manual']) {
      const wait = waitOf(free.byId.get(id)!);
      assert.deepEqual([wait.holds, wait.ready, wait.notBefore, wait.nextWindow], [[], true, PAST, false], id);
    }
    assert.deepEqual((await f.pending('&hold=READY')).ids, ['manual', 'poll']);
  } finally { await f.close(); }
});

test('JFSHD-175 a deferral uses no attempt, a real retry shows its used attempt and a past deferral is not a current hold', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.db.enqueuePollingEntities('a', 'JIRA_TO_FRESH', ['P-1']);
    const id = f.idOfKey(pollJobKey('a', 'JIRA_TO_FRESH', 'P-1'));
    const one = async () => (await f.pending()).byId.get(id)!;
    const claim = () => { f.setJob(id, { scheduled_at: PAST }); assert.equal(f.db.claimNextJob()!.id, id); };

    // Claimed, then deferred because another run holds the record: the attempt is given back, no error is recorded.
    claim();
    const busyUntil = iso(T0 + 30_000);
    f.db.postponeJob(id, new Date(T0 + 30_000), 'Waiting for another sync of the same record', 'RECORD_BUSY');
    let job = await one();
    assert.equal(job.attempts, 0);
    assert.equal(job.retryBudget, null, 'no retry yet');
    assert.equal(job.lastError, null);
    assert.equal(job.scheduledAt, busyUntil);
    assert.equal(job.lastDeferral!.reason, 'Waiting for another sync of the same record');
    assert.ok(Number.isFinite(Date.parse(job.lastDeferral!.at)));
    assert.deepEqual(waitOf(job), { holds: [{ kind: 'RECORD_BUSY', until: busyUntil }], ready: false, notBefore: busyUntil, nextWindow: false });

    // The deferral is over: no hold any more, but it stays as history.
    f.state.clock = T0 + 31_000;
    job = await one();
    assert.deepEqual([waitOf(job).holds, waitOf(job).ready], [[], true]);
    assert.equal(job.lastDeferral!.reason, 'Waiting for another sync of the same record');

    // A real failure uses its attempt, keeps its error and waits for its retry.
    claim();
    f.db.failJob(id, 'HTTP 500 boom', 60, 5);
    const retryAt = iso(f.state.clock + 60_000);
    f.setJob(id, { scheduled_at: retryAt });
    job = await one();
    assert.equal(job.attempts, 1);
    assert.equal(job.retryBudget, 5, 'the limit of its retries');
    assert.equal(job.lastError, 'HTTP 500 boom');
    assert.deepEqual(waitOf(job), { holds: [{ kind: 'RETRY', until: retryAt }], ready: false, notBefore: retryAt, nextWindow: false });
    assert.equal(job.lastDeferral!.reason, 'Waiting for another sync of the same record', 'the earlier deferral stays as history');

    // The retry is claimed and deferred by the schedule: the attempt is given back, the real error stays.
    claim();
    assert.equal(f.raw.prepare('SELECT status FROM queue_jobs WHERE id = ?').get(id).status, 'PROCESSING');
    const scheduleAt = f.state.clock + 120_000;
    f.db.postponeJob(id, new Date(scheduleAt), 'Outside the operating schedule', 'SCHEDULE');
    job = await one();
    assert.equal(job.attempts, 1, 'the claim\'s attempt is given back');
    assert.equal(job.lastError, 'HTTP 500 boom');
    assert.equal(job.lastDeferral!.reason, 'Outside the operating schedule');
    assert.ok(kindsOf(job).includes('SCHEDULE'));
    assert.ok(!kindsOf(job).includes('RETRY'), 'the retry wait is over; what set scheduled_at last is the schedule');
    assert.deepEqual(waitOf(job).holds, [{ kind: 'SCHEDULE', until: iso(scheduleAt) }]);
  } finally { await f.close(); }
});

test('JFSHD-175 the operating schedule holds a POLL_SYNC job only; manual sync and resyncs bypass it and a disabled rule is not held by it', async () => {
  const f = await fixture();
  try {
    // Monday to Friday: Saturday noon is outside.
    const weekdays = f.addRule('wk', { workingOnWeekends: false });
    const closed = isWithinSchedule(weekdays, new Date(T0));
    assert.equal(closed.allowed, false);
    assert.equal(closed.nextAvailable!.toISOString(), '2026-12-21T00:00:00.000Z');
    f.addRule('off', { enabled: false, workingOnWeekends: false });

    f.db.enqueuePollingEntities('wk', 'JIRA_TO_FRESH', ['P-1']);
    const poll = f.idOfKey(pollJobKey('wk', 'JIRA_TO_FRESH', 'P-1'));
    f.db.pushQueueJob({ id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'wk', jiraKey: 'P-2' }, maxAttempts: 5 });
    f.db.enqueueResyncLinks('wk', [{ id: 'link-1', jiraIssueKey: 'P-3', freshTicketId: 3 } as any]);
    f.db.enqueuePollingEntities('off', 'JIRA_TO_FRESH', ['P-4']);
    const offPoll = f.idOfKey(pollJobKey('off', 'JIRA_TO_FRESH', 'P-4'));
    f.raw.prepare('UPDATE queue_jobs SET scheduled_at = ?').run(PAST);
    const resyncId = (f.raw.prepare("SELECT id FROM queue_jobs WHERE type = 'RESYNC_LINK'").get() as { id: string }).id;

    const listed = await f.pending();
    assert.equal(listed.total, 4);
    assert.deepEqual(waitOf(listed.byId.get(poll)!), {
      holds: [{ kind: 'SCHEDULE', until: '2026-12-21T00:00:00.000Z', detail: closed.reason }],
      ready: false, notBefore: '2026-12-21T00:00:00.000Z', nextWindow: false
    });
    for (const id of ['manual', resyncId]) {
      const wait = waitOf(listed.byId.get(id)!);
      assert.deepEqual([wait.holds, wait.ready], [[], true], `${id} bypasses the schedule`);
    }
    const disabled = listed.byId.get(offPoll)!;
    assert.deepEqual([disabled.rule!.enabled, waitOf(disabled).holds, waitOf(disabled).ready], [false, [], true]);
    assert.deepEqual((await f.pending('&hold=SCHEDULE')).ids, [poll]);

    // The maintenance pause holds every job type, the manual sync included.
    setMaintenancePaused(f.db, true, new Date(T0));
    const paused = await f.pending();
    assert.deepEqual(kindsOf(paused.byId.get('manual')!), ['MAINTENANCE']);
    assert.deepEqual(kindsOf(paused.byId.get(poll)!), ['MAINTENANCE', 'SCHEDULE']);
  } finally { await f.close(); }
});

test('JFSHD-175 at the edge of the working hours a job is ready, then held; a retry that ends after closing moves to the next window', async () => {
  const f = await fixture();
  try {
    f.addRule('hrs', { workingHoursFrom: '08:00', workingHoursTo: '18:00', scheduleTimezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] });
    f.insertJob('poll', { rule: 'hrs' });

    f.state.clock = Date.parse('2026-12-19T17:59:59.000Z');
    let wait = waitOf((await f.pending()).byId.get('poll')!);
    assert.deepEqual([wait.holds, wait.ready], [[], true]);

    f.state.clock = Date.parse('2026-12-19T18:00:00.000Z');
    wait = waitOf((await f.pending()).byId.get('poll')!);
    assert.equal(wait.ready, false);
    assert.equal(wait.holds.length, 1);
    assert.deepEqual([wait.holds[0]!.kind, wait.holds[0]!.until], ['SCHEDULE', '2026-12-20T08:00:00.000Z']);
    assert.match(wait.holds[0]!.detail!, /^After working hours/);
    assert.deepEqual([wait.notBefore, wait.nextWindow], ['2026-12-20T08:00:00.000Z', false]);

    // A retry due at 18:03, seen at 17:59: the polling job may only be claimed in the next window, a manual sync at 18:03.
    f.state.clock = Date.parse('2026-12-19T17:59:00.000Z');
    const retryAt = '2026-12-19T18:03:00.000Z';
    f.insertJob('retry-poll', { rule: 'hrs', scheduledAt: retryAt, scheduledBy: 'RETRY', lastError: 'HTTP 500', attempts: 1 });
    f.insertJob('retry-manual', { rule: 'hrs', type: 'MANUAL_SYNC', priority: QUEUE_PRIORITY.MANUAL, scheduledAt: retryAt, scheduledBy: 'RETRY', lastError: 'HTTP 500', attempts: 1 });
    const listed = await f.pending();
    assert.deepEqual(waitOf(listed.byId.get('retry-poll')!), {
      holds: [{ kind: 'RETRY', until: retryAt }], ready: false, notBefore: '2026-12-20T08:00:00.000Z', nextWindow: true
    });
    assert.deepEqual(waitOf(listed.byId.get('retry-manual')!), {
      holds: [{ kind: 'RETRY', until: retryAt }], ready: false, notBefore: retryAt, nextWindow: false
    });
  } finally { await f.close(); }
});

test('JFSHD-175 a missing, deleted or unreadable connection holds a sync job with a fixed reason and the place to fix it', async () => {
  const f = await fixture();
  try {
    f.db.saveIntegration(rule('nocon'));
    f.db.saveIntegration(rule('gone', { jiraConnectionId: 'gone-jira', freshConnectionId: 'gone-fresh' }));
    const ids = addConnections(f.db);
    f.db.saveIntegration(rule('bad', ids));
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(ids.jiraConnectionId);
    for (const ruleId of ['nocon', 'gone', 'bad']) f.insertJob(ruleId, { rule: ruleId });

    const listed = await f.pending();
    assert.deepEqual(waitOf(listed.byId.get('nocon')!), {
      holds: [{ kind: 'CONNECTION', until: null, detail: 'No Jira/Freshworks connection assigned', fix: 'RULE' }],
      ready: false, notBefore: null, nextWindow: false
    });
    assert.deepEqual(waitOf(listed.byId.get('gone')!).holds,
      [{ kind: 'CONNECTION', until: null, detail: 'Jira or Freshworks connection is unavailable', fix: 'CONNECTIONS' }]);
    const bad = waitOf(listed.byId.get('bad')!);
    assert.deepEqual([bad.holds.length, bad.holds[0]!.kind, bad.holds[0]!.until, bad.holds[0]!.fix, bad.notBefore], [1, 'CONNECTION', null, 'CONNECTIONS', null]);
    assert.match(bad.holds[0]!.detail!, /cannot be read/);
    assert.doesNotMatch(JSON.stringify(listed.jobs), /SECRET/);
    assert.deepEqual((await f.pending('&hold=CONNECTION')).ids, ['bad', 'gone', 'nocon']);

    // The rule gets its connections, but a job still waits from the deferral the worker made earlier.
    f.setJob('nocon', { scheduled_by: 'CONNECTION', scheduled_at: iso(T0 + 60_000), deferral_reason: 'No Jira/Freshworks connection assigned', deferred_at: iso(T0 - 1000) });
    assert.deepEqual(waitOf((await f.pending()).byId.get('nocon')!).holds,
      [{ kind: 'CONNECTION', until: null, detail: 'No Jira/Freshworks connection assigned', fix: 'RULE' }], 'still unassigned: a live hold, ending when it is fixed');
    f.db.saveIntegration(rule('nocon', addConnections(f.db)));
    const fixed = (await f.pending()).byId.get('nocon')!;
    assert.deepEqual(waitOf(fixed), {
      holds: [{ kind: 'CONNECTION', until: iso(T0 + 60_000) }], ready: false, notBefore: iso(T0 + 60_000), nextWindow: false
    });
    assert.equal(fixed.lastDeferral!.reason, 'No Jira/Freshworks connection assigned');
  } finally { await f.close(); }
});

test('JFSHD-175 the connection and rate-limit gates hold every sync job type, as in the worker', async () => {
  const f = await fixture();
  try {
    f.db.saveIntegration(rule('nocon'));
    f.addRule('rl');
    const pauseEnd = f.pauseJira('rl', 90);
    const types: Array<[string, number]> = [['POLL_SYNC', QUEUE_PRIORITY.DISCOVERY], ['MANUAL_SYNC', QUEUE_PRIORITY.MANUAL], ['RESYNC_LINK', QUEUE_PRIORITY.RESYNC],
      ['REMOTE_DELETION', QUEUE_PRIORITY.SWEEP]];
    for (const ruleId of ['nocon', 'rl']) {
      for (const [type, priority] of types) f.insertJob(`${ruleId}-${type}`, { rule: ruleId, type, priority });
    }
    const listed = await f.pending();
    for (const [type] of types) {
      assert.deepEqual(waitOf(listed.byId.get(`nocon-${type}`)!), {
        holds: [{ kind: 'CONNECTION', until: null, detail: 'No Jira/Freshworks connection assigned', fix: 'RULE' }],
        ready: false, notBefore: null, nextWindow: false
      }, type);
      assert.deepEqual(waitOf(listed.byId.get(`rl-${type}`)!), {
        holds: [{ kind: 'RATE_LIMIT', until: iso(pauseEnd), detail: 'Jira rl' }], ready: false, notBefore: iso(pauseEnd), nextWindow: false
      }, type);
    }
    assert.deepEqual((await f.pending('&hold=CONNECTION')).ids, ['nocon-MANUAL_SYNC', 'nocon-POLL_SYNC', 'nocon-REMOTE_DELETION', 'nocon-RESYNC_LINK']);
    assert.deepEqual((await f.pending('&hold=RATE_LIMIT')).ids, ['rl-MANUAL_SYNC', 'rl-POLL_SYNC', 'rl-REMOTE_DELETION', 'rl-RESYNC_LINK']);
    assert.deepEqual((await f.pending('&hold=READY')).ids, []);
  } finally { await f.close(); }
});

test('JFSHD-175 a job the schedule deferred keeps to the next working window whatever its type; a manual retry and a disabled rule do not', async () => {
  const f = await fixture();
  try {
    // Every day 08:00-18:00 UTC: open at Saturday noon. The schedule was narrowed after the deferral, so the stored time
    // (19:00) now falls outside it.
    f.addRule('hrs', { workingHoursFrom: '08:00', workingHoursTo: '18:00', scheduleTimezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] });
    const at = '2026-12-19T19:00:00.000Z';
    f.insertJob('resync-deferred', { rule: 'hrs', type: 'RESYNC_LINK', priority: QUEUE_PRIORITY.RESYNC, scheduledAt: at, scheduledBy: 'SCHEDULE',
      deferralReason: 'Before working hours (paused until Saturday 2026-12-19 19:00 UTC)', deferredAt: iso(T0 - 60_000) });
    f.insertJob('resync-retry', { rule: 'hrs', type: 'RESYNC_LINK', priority: QUEUE_PRIORITY.RESYNC, scheduledAt: at, scheduledBy: 'RETRY', lastError: 'HTTP 500', attempts: 1 });
    let listed = await f.pending();
    assert.deepEqual(waitOf(listed.byId.get('resync-deferred')!), {
      holds: [{ kind: 'SCHEDULE', until: at }], ready: false, notBefore: '2026-12-20T08:00:00.000Z', nextWindow: true
    }, 'its run checked the schedule before, so it will again');
    assert.deepEqual(waitOf(listed.byId.get('resync-retry')!), {
      holds: [{ kind: 'RETRY', until: at }], ready: false, notBefore: at, nextWindow: false
    }, 'a resync runs as a manual sync, which the schedule does not hold');

    // Later, once its stored time has passed and the window has closed again, the schedule still holds it until the next
    // window; the retried resync bypasses the schedule and is ready.
    f.state.clock = Date.parse('2026-12-19T19:30:00.000Z');
    listed = await f.pending();
    const closedWait = waitOf(listed.byId.get('resync-deferred')!);
    assert.deepEqual([closedWait.holds.map(h => [h.kind, h.until]), closedWait.ready, closedWait.notBefore],
      [[['SCHEDULE', '2026-12-20T08:00:00.000Z']], false, '2026-12-20T08:00:00.000Z']);
    assert.match(closedWait.holds[0]!.detail!, /^After working hours/);
    assert.deepEqual([waitOf(listed.byId.get('resync-retry')!).holds, waitOf(listed.byId.get('resync-retry')!).ready], [[], true]);
    f.state.clock = T0;

    // A disabled rule's job is skipped before the schedule: it still waits for its stored time, but no window applies.
    f.db.saveIntegration({ ...f.db.getIntegration('hrs')!, enabled: false });
    listed = await f.pending();
    assert.deepEqual(waitOf(listed.byId.get('resync-deferred')!), {
      holds: [{ kind: 'SCHEDULE', until: at }], ready: false, notBefore: at, nextWindow: false
    });
  } finally { await f.close(); }
});

test('JFSHD-114 a deletion policy job waits for its stored time, then for the operating schedule, which its run checks', async () => {
  const f = await fixture();
  try {
    f.addRule('hrs', { workingHoursFrom: '08:00', workingHoursTo: '12:10', scheduleTimezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] });
    const at = iso(T0 + 15 * 60_000);
    f.insertJob('policy', { rule: 'hrs', type: 'REMOTE_DELETION', priority: QUEUE_PRIORITY.SWEEP, scheduledAt: at });
    assert.deepEqual(waitOf((await f.pending()).byId.get('policy')!), {
      holds: [{ kind: 'DELAY', until: at }], ready: false, notBefore: '2026-12-20T08:00:00.000Z', nextWindow: true
    });
    f.state.clock = T0 + 16 * 60_000;
    const due = waitOf((await f.pending()).byId.get('policy')!);
    assert.deepEqual([due.holds.map(h => h.kind), due.ready, due.notBefore], [['SCHEDULE'], false, '2026-12-20T08:00:00.000Z']);
  } finally { await f.close(); }
});

test('JFSHD-175 a job whose payload cannot be parsed is explained from its rule column, the one its hold flags read', async () => {
  const f = await fixture();
  try {
    f.addRule('wk', { workingOnWeekends: false }); // Saturday noon: closed until Monday
    f.db.saveIntegration(rule('nocon'));
    f.insertJob('bad-wk', { rule: 'wk' });
    f.insertJob('bad-nc', { rule: 'nocon' });
    f.raw.prepare("UPDATE queue_jobs SET payload = '{not json' WHERE id IN ('bad-wk', 'bad-nc')").run();

    const listed = await f.pending();
    const wk = listed.byId.get('bad-wk')!;
    assert.deepEqual([wk.integrationId, wk.rule], ['wk', { name: 'Rule wk', enabled: true, unreadable: false }]);
    assert.deepEqual([wk.direction, wk.jiraKey, wk.freshTicketId], [null, null, null]);
    assert.deepEqual(waitOf(wk).holds.map(h => [h.kind, h.until]), [['SCHEDULE', '2026-12-21T00:00:00.000Z']]);
    assert.match(waitOf(wk).holds[0]!.detail!, /^Weekend execution disabled/);
    assert.equal(waitOf(wk).notBefore, '2026-12-21T00:00:00.000Z', 'a known end, not "not known"');
    const nc = listed.byId.get('bad-nc')!;
    assert.equal(nc.rule!.name, 'Rule nocon');
    assert.deepEqual(waitOf(nc).holds,
      [{ kind: 'CONNECTION', until: null, detail: 'No Jira/Freshworks connection assigned', fix: 'RULE' }], 'with its reason and the place to fix it');
  } finally { await f.close(); }
});

test('JFSHD-175 a record another run holds keeps its polling job waiting with no known start; a manual sync of it is not held', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.db.enqueuePollingEntities('a', 'JIRA_TO_FRESH', ['P-1', 'P-2']);
    const busyKey = pollJobKey('a', 'JIRA_TO_FRESH', 'P-1');
    const busy = f.idOfKey(busyKey);
    const other = f.idOfKey(pollJobKey('a', 'JIRA_TO_FRESH', 'P-2'));
    f.db.pushQueueJob({ id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'a', jiraKey: 'P-1' }, maxAttempts: 5 });
    f.raw.prepare('UPDATE queue_jobs SET scheduled_at = ?').run(PAST);

    f.state.runningKeys = [busyKey];
    const listed = await f.pending();
    assert.deepEqual(waitOf(listed.byId.get(busy)!), { holds: [{ kind: 'RECORD_BUSY', until: null }], ready: false, notBefore: null, nextWindow: false });
    for (const id of [other, 'manual']) assert.deepEqual([waitOf(listed.byId.get(id)!).holds, waitOf(listed.byId.get(id)!).ready], [[], true], id);
    assert.deepEqual((await f.pending('&hold=RECORD_BUSY')).ids, [busy]);

    f.state.runningKeys = [];
    assert.deepEqual(waitOf((await f.pending()).byId.get(busy)!).holds, []);
    assert.deepEqual((await f.pending('&hold=RECORD_BUSY')).ids, []);
  } finally { await f.close(); }
});

test('JFSHD-175 the rule, tier and hold filters count every match and page without gaps or duplicates', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.addRule('b');
    const { MANUAL, DISCOVERY, RESYNC, SWEEP } = QUEUE_PRIORITY;
    f.insertJob('a-manual', { rule: 'a', type: 'MANUAL_SYNC', priority: MANUAL });
    f.insertJob('a-disc-1', { rule: 'a', priority: DISCOVERY });
    f.insertJob('a-disc-2', { rule: 'a', priority: DISCOVERY });
    f.insertJob('a-resync', { rule: 'a', type: 'RESYNC_LINK', priority: RESYNC });
    f.insertJob('a-sweep', { rule: 'a', priority: SWEEP });
    f.insertJob('a-retry', { rule: 'a', priority: DISCOVERY, scheduledAt: iso(T0 + 60_000), scheduledBy: 'RETRY', attempts: 1, lastError: 'HTTP 500' });
    f.insertJob('b-disc', { rule: 'b', priority: DISCOVERY });
    f.insertJob('b-sweep', { rule: 'b', priority: SWEEP });
    f.insertJob('b-manual', { rule: 'b', type: 'MANUAL_SYNC', priority: MANUAL });
    f.insertJob('a-failed', { rule: 'a', status: 'FAILED', priority: DISCOVERY, lastError: 'HTTP 400', attempts: 1 });
    f.insertJob('b-failed', { rule: 'b', status: 'FAILED', priority: SWEEP, lastError: 'HTTP 400', attempts: 1 });
    f.insertJob('a-done', { rule: 'a', status: 'COMPLETED', priority: MANUAL, type: 'MANUAL_SYNC' });
    f.insertJob('b-done', { rule: 'b', status: 'COMPLETED', priority: DISCOVERY });

    const check = async (query: string, expected: string[]) => {
      const result = await f.pending(query);
      assert.deepEqual(result.ids, [...expected].sort(), query);
      assert.equal(result.total, expected.length, query);
      // The total does not depend on the page size.
      const small = (await f.get(`?status=PENDING&limit=1${query}`)).json();
      assert.equal(small.total, expected.length, `${query} limit=1`);
      assert.equal(small.jobs.length, Math.min(1, expected.length), `${query} limit=1`);
    };
    const all = ['a-manual', 'a-disc-1', 'a-disc-2', 'a-resync', 'a-sweep', 'a-retry', 'b-disc', 'b-sweep', 'b-manual'];
    await check('', all);
    await check('&integrationId=a', ['a-manual', 'a-disc-1', 'a-disc-2', 'a-resync', 'a-sweep', 'a-retry']);
    await check('&integrationId=b', ['b-disc', 'b-sweep', 'b-manual']);
    await check('&integrationId=nobody', []);
    await check('&tier=discovery', ['a-disc-1', 'a-disc-2', 'a-retry', 'b-disc']);
    await check('&tier=SWEEP', ['a-sweep', 'b-sweep']);
    await check('&tier=Manual&integrationId=b', ['b-manual']);
    await check('&hold=RETRY', ['a-retry']);
    await check('&hold=retry', ['a-retry']);
    await check('&hold=READY', all.filter(id => id !== 'a-retry'));
    await check('&hold=READY&integrationId=b', ['b-disc', 'b-sweep', 'b-manual']);
    await check('&hold=READY&tier=manual', ['a-manual', 'b-manual']);
    await check('&hold=RETRY&tier=DISCOVERY&integrationId=a', ['a-retry']);
    await check('&hold=RETRY&tier=SWEEP', []);
    await check('&hold=SCHEDULE', []);

    // Paging walks every match once.
    for (const query of ['', '&integrationId=a', '&hold=READY', '&tier=discovery']) {
      const expected = (await f.pending(query)).ids;
      const walked: string[] = [];
      for (let offset = 0; offset < 20; offset += 2) {
        const page = (await f.get(`?status=PENDING&limit=2&offset=${offset}${query}`)).json() as { jobs: QueueListJob[]; total: number };
        assert.equal(page.total, expected.length, `${query} offset=${offset}`);
        walked.push(...page.jobs.map(job => job.id));
      }
      assert.equal(new Set(walked).size, walked.length, `${query}: no duplicates`);
      assert.deepEqual([...walked].sort(), expected, query);
    }

    // The rule and tier filters also apply to the other statuses.
    const ids = async (query: string) => ((await f.get(query)).json().jobs as QueueListJob[]).map(job => job.id).sort();
    assert.deepEqual(await ids('?status=FAILED'), ['a-failed', 'b-failed']);
    assert.deepEqual(await ids('?status=FAILED&integrationId=a'), ['a-failed']);
    assert.deepEqual(await ids('?status=failed&tier=sweep'), ['b-failed']);
    assert.deepEqual(await ids('?status=COMPLETED&tier=MANUAL'), ['a-done']);
    assert.deepEqual(await ids('?status=COMPLETED&integrationId=b&tier=DISCOVERY'), ['b-done']);
    assert.equal((await f.get('?status=FAILED&integrationId=a&tier=SWEEP')).json().total, 0);

    // Invalid queries.
    await f.get('?status=FAILED&hold=READY', 400);
    await f.get('?hold=READY', 400); // the default status is FAILED
    await f.get('?status=COMPLETED&hold=RETRY', 400);
    await f.get('?status=PROCESSING&hold=DELAY', 400);
    await f.get('?status=PENDING&hold=BOGUS', 400);
    await f.get('?status=PENDING&tier=BOGUS', 400);
    await f.get('?status=PENDING&integrationId=', 400);
    await f.get(`?status=PENDING&integrationId=${'x'.repeat(201)}`, 400);
    await f.get('?status=PENDING&unknown=1', 400);
  } finally { await f.close(); }
});

test('JFSHD-175 the listing returns names and states, never the payload, redacts text and explains only PENDING jobs', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.addRule('off', { enabled: false });
    f.db.saveIntegration(rule('bad', { name: 'Bad rule' }));
    f.raw.prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'bad');
    const { MANUAL, DISCOVERY, RESYNC, SWEEP } = QUEUE_PRIORITY;
    f.insertJob('tier-manual', { rule: 'a', type: 'MANUAL_SYNC', priority: MANUAL });
    f.insertJob('tier-discovery', { rule: 'a', priority: DISCOVERY });
    f.insertJob('tier-resync', { rule: 'a', type: 'RESYNC_LINK', priority: RESYNC });
    f.insertJob('tier-sweep', { rule: 'a', priority: SWEEP });
    f.insertJob('tier-none', { rule: 'a', priority: 0 });
    f.insertJob('no-rule', { rule: null });
    f.insertJob('ghost', { rule: 'deleted-rule' });
    f.insertJob('unreadable', { rule: 'bad' });
    f.insertJob('disabled', { rule: 'off' });
    f.insertJob('deferred', { rule: 'a', scheduledAt: iso(T0 + 45_000), scheduledBy: 'RATE_LIMIT',
      deferralReason: 'HTTP 429 from https://acme.atlassian.net/rest/api/3/search token=abc123 Retry', deferredAt: iso(T0 - 5000) });
    f.insertJob('delayed', { rule: 'a', scheduledAt: iso(T0 + 90_000) });
    f.insertJob('unknown-kind', { rule: 'a', scheduledAt: iso(T0 + 90_000), scheduledBy: 'SOMETHING_ELSE' });
    f.insertJob('processing', { rule: 'a', status: 'PROCESSING', attempts: 1 });
    f.insertJob('failed', { rule: 'a', status: 'FAILED', lastError: 'boom https://secret.example/x token=abc', attempts: 5, deferralReason: 'Waiting for another sync of the same record', deferredAt: iso(T0) });
    f.insertJob('completed', { rule: 'a', status: 'COMPLETED', attempts: 1 });

    const listed = await f.pending();
    for (const job of listed.jobs) {
      assert.equal('payload' in job, false, job.id);
      // The record the payload names (each inserted job's key is its id), for the diagnostic summary.
      assert.deepEqual([job.direction, job.jiraKey, job.freshTicketId],
        [job.type === 'MANUAL_SYNC' ? null : 'JIRA_TO_FRESH', job.id, null], job.id);
    }
    assert.doesNotMatch(JSON.stringify(listed.jobs), /SECRET|secret\.example|acme\.atlassian|abc123/);
    const job = (id: string) => listed.byId.get(id)!;

    assert.deepEqual(job('tier-discovery').rule, { name: 'Rule a', enabled: true, unreadable: false });
    assert.deepEqual(job('disabled').rule, { name: 'Rule off', enabled: false, unreadable: false });
    assert.deepEqual(job('unreadable').rule, { name: 'Bad rule', enabled: true, unreadable: true });
    assert.equal(job('ghost').rule, null);
    assert.equal(job('ghost').integrationId, 'deleted-rule');
    assert.equal(job('no-rule').rule, null);
    assert.equal(job('no-rule').integrationId, undefined);
    assert.deepEqual(['tier-manual', 'tier-discovery', 'tier-resync', 'tier-sweep', 'tier-none'].map(id => job(id).tier), ['MANUAL', 'DISCOVERY', 'RESYNC', 'SWEEP', null]);

    const deferral = job('deferred').lastDeferral!;
    assert.equal(deferral.reason, 'HTTP 429 from [URL] token=[redacted] Retry');
    assert.equal(deferral.at, iso(T0 - 5000));
    assert.equal(job('tier-discovery').lastDeferral, null);
    assert.deepEqual(waitOf(job('deferred')).holds, [{ kind: 'RATE_LIMIT', until: iso(T0 + 45_000) }], 'a stored hold with its gate open has no detail');

    // A later scheduled_at with no recorded cause (or an unknown one, as rows queued before the upgrade) is a plain delay.
    for (const id of ['delayed', 'unknown-kind']) {
      assert.deepEqual(waitOf(job(id)), { holds: [{ kind: 'DELAY', until: iso(T0 + 90_000) }], ready: false, notBefore: iso(T0 + 90_000), nextWindow: false }, id);
    }
    assert.deepEqual((await f.pending('&hold=DELAY')).ids, ['delayed', 'unknown-kind']);
    assert.equal(waitOf(job('unreadable')).ready, true, 'a rule that cannot be read adds no hold of its own');

    // Only PENDING jobs carry an explanation.
    const failed = (await f.get('?status=FAILED')).json().jobs as QueueListJob[];
    assert.deepEqual(failed.map(entry => entry.id), ['failed']);
    assert.equal('wait' in failed[0]!, false);
    assert.doesNotMatch(failed[0]!.lastError!, /secret\.example|abc/);
    assert.equal(failed[0]!.lastDeferral!.reason, 'Waiting for another sync of the same record');
    for (const [status, id] of [['PROCESSING', 'processing'], ['COMPLETED', 'completed']]) {
      const [entry] = (await f.get(`?status=${status}`)).json().jobs as QueueListJob[];
      assert.equal(entry!.id, id);
      assert.equal('wait' in entry!, false, status);
    }
    assert.equal('wait' in job('tier-discovery'), true);
  } finally { await f.close(); }
});

test('JFSHD-175 the hold filter and the explanation agree for every hold kind and for ready jobs', async () => {
  const f = await fixture();
  try {
    f.addRule('a');
    f.addRule('wk', { workingOnWeekends: false });
    f.addRule('off', { enabled: false, workingOnWeekends: false });
    f.addRule('rl');
    f.db.saveIntegration(rule('nocon'));

    const future = iso(T0 + 3_600_000);
    const stored: Array<[scheduledBy: string | null, scheduledAt: string]> = [
      [null, PAST], [null, future], ['RETRY', future], ['SCHEDULE', future], ['RATE_LIMIT', future], ['CONNECTION', future], ['RECORD_BUSY', future], ['RETRY', PAST]
    ];
    const runningKeys: string[] = [];
    let n = 0;
    for (const ruleId of ['a', 'wk', 'off', 'rl', 'nocon']) {
      for (const type of ['POLL_SYNC', 'MANUAL_SYNC', 'RESYNC_LINK']) {
        for (const [scheduledBy, scheduledAt] of stored) {
          const id = `${ruleId}-${type}-${n++}`;
          f.insertJob(id, { rule: ruleId, type, scheduledBy, scheduledAt, priority: type === 'MANUAL_SYNC' ? QUEUE_PRIORITY.MANUAL : type === 'RESYNC_LINK' ? QUEUE_PRIORITY.RESYNC : QUEUE_PRIORITY.DISCOVERY,
            deferralReason: scheduledBy && scheduledBy !== 'RETRY' ? 'earlier deferral' : null, deferredAt: scheduledBy && scheduledBy !== 'RETRY' ? iso(T0 - 1000) : null });
          if (type === 'POLL_SYNC' && n % 4 === 0) runningKeys.push(pollJobKey(ruleId, 'JIRA_TO_FRESH', id));
        }
      }
    }

    const seen = new Set<string>();
    const states: Array<[label: string, maintenance: boolean, rateLimited: boolean]> = [
      ['no gate', false, false], ['maintenance', true, false], ['rate limit', false, true], ['both', true, true]
    ];
    for (const [label, maintenance, rateLimited] of states) {
      setMaintenancePaused(f.db, maintenance, new Date(T0));
      f.state.clock = T0;
      f.state.runningKeys = label === 'maintenance' ? [] : runningKeys;
      if (rateLimited) f.pauseJira('rl', 300);
      const listed = await f.pending();
      assert.equal(listed.total, n, label);
      assert.equal(listed.jobs.length, n, label);

      const idsOf = (matches: (job: QueueListJob) => boolean) => listed.jobs.filter(matches).map(job => job.id).sort();
      for (const kind of KINDS) {
        const byHold = await f.pending(`&hold=${kind}`);
        const expected = idsOf(job => kindsOf(job).includes(kind));
        assert.deepEqual(byHold.ids, expected, `${label}: hold=${kind}`);
        assert.equal(byHold.total, expected.length, `${label}: hold=${kind} total`);
        if (expected.length) seen.add(kind);
      }
      const ready = await f.pending('&hold=READY');
      assert.deepEqual(ready.ids, idsOf(job => waitOf(job).ready), `${label}: hold=READY`);
      for (const job of listed.jobs) {
        assert.equal(waitOf(job).ready, waitOf(job).holds.length === 0, `${label}: ${job.id} is ready exactly when nothing holds it`);
        if (waitOf(job).ready) assert.deepEqual(waitOf(job).holds, [], job.id);
      }
      if (!maintenance && !rateLimited) assert.ok(ready.total > 0, 'some jobs are ready with every gate open');
    }
    assert.deepEqual([...seen].sort(), [...KINDS].sort(), 'the fixture exercises every hold kind');
  } finally { await f.close(); }
});
