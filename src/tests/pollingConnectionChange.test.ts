import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import type { IntegrationRule, PollingState } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

// JFSHD-147: a rule that changes its source connection while a discovery request of the old connection is in flight
// must not queue that response or advance its checkpoint, and the save drops the old side's queued work and checkpoint.

const raw = (db: AppDatabase): any => (db as any).db;

function rule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rule', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-a',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...overrides
  };
}

/** A provider request the test answers: `entered` settles when it is made, `release`/`fail` settle the response. */
function hold<T>() {
  let enter!: () => void, release!: (value: T) => void, fail!: (error: unknown) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const response = new Promise<T>((resolve, reject) => { release = resolve; fail = reject; });
  return { entered, response, enter, release, fail };
}

/**
 * A real database and PollingService with fake clients per connection id, resolved from the rule's current connections
 * like SyncEngine.getClients. Each call answers immediately unless the test queued a `hold` for that connection.
 */
function fixture(overrides: Partial<IntegrationRule> = {}, options: { onRepeatedFailure?: (id: string, direction: string, message: string) => void } = {}) {
  const db = new AppDatabase(':memory:');
  db.saveIntegration(rule(overrides));
  const calls: string[] = [];
  const holds = new Map<string, Array<ReturnType<typeof hold<any>>>>();
  const answer = async (connectionId: string, immediate: unknown) => {
    calls.push(connectionId);
    const held = holds.get(connectionId)?.shift();
    if (!held) return immediate;
    held.enter();
    return held.response;
  };
  const jiraClient = (connectionId: string) => ({
    searchIssues: (..._args: unknown[]) => answer(connectionId, { issues: [{ key: `${connectionId}-1` }], isLast: true })
  });
  const freshClient = (connectionId: string) => ({
    getUpdatedTickets: (..._args: unknown[]) => answer(connectionId, [{ id: connectionId === 'fresh-a' ? 1 : 2 }])
  });
  const engine = {
    getClients: (id: string) => {
      const current = db.getIntegration(id);
      if (!current?.jiraConnectionId || !current.freshConnectionId) return null;
      return { jiraConnectionId: current.jiraConnectionId, freshConnectionId: current.freshConnectionId,
        jiraClient: jiraClient(current.jiraConnectionId), freshClient: freshClient(current.freshConnectionId) };
    }
  };
  const polling = new PollingService(db, engine as any, { onRepeatedFailure: options.onRepeatedFailure });
  return {
    db, calls, polling,
    /** The next request to `connectionId` waits for the test. */
    hold: <T>(connectionId: string) => {
      const held = hold<T>();
      holds.set(connectionId, [...holds.get(connectionId) ?? [], held]);
      return held;
    },
    move: (change: Partial<IntegrationRule>) => db.saveIntegration({ ...db.getIntegration('rule')!, ...change }),
    jobs: () => (raw(db).prepare('SELECT type, status, payload FROM queue_jobs ORDER BY rowid').all() as any[])
      .map(row => ({ type: row.type, status: row.status, ...JSON.parse(row.payload) })),
    state: (direction: PollingState['direction']) => db.getPollingStates().find(state => state.integrationId === 'rule' && state.direction === direction),
    failedLogs: () => (raw(db).prepare("SELECT message, error FROM sync_logs WHERE status = 'FAILED'").all() as any[]),
    /** Puts the direction's checkpoint an hour back and makes it due, as after earlier cycles. */
    age: (direction: PollingState['direction']) => {
      raw(db).prepare('UPDATE polling_state SET cursor = ?, next_run_at = ? WHERE integration_id = ? AND direction = ?')
        .run(new Date(Date.now() - 3_600_000).toISOString(), '2000-01-01T00:00:00.000Z', 'rule', direction);
    }
  };
}

const nearNow = (iso: string | undefined) => Math.abs(Date.parse(iso ?? '') - Date.now()) < 10_000;

test('a Jira discovery response of the connection the rule left is not queued and does not advance the checkpoint', async () => {
  const f = fixture();
  try {
    await f.polling.runOnce();
    assert.deepEqual(f.jobs().map(job => job.jiraKey), ['jira-a-1']);
    raw(f.db).prepare('DELETE FROM queue_jobs').run();
    f.age('JIRA_TO_FRESH');

    const held = f.hold<any>('jira-a');
    const run = f.polling.runOnce();
    await held.entered;
    f.move({ jiraConnectionId: 'jira-b' });
    assert.equal(f.state('JIRA_TO_FRESH'), undefined, 'the save drops the old connection checkpoint');
    held.release({ issues: [{ key: 'P-7' }], isLast: true });
    await run;

    assert.deepEqual(f.jobs(), [], 'nothing from the old site is queued');
    assert.equal(f.state('JIRA_TO_FRESH'), undefined, 'the abandoned cycle writes no checkpoint');
    assert.deepEqual(f.failedLogs(), []);

    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['jira-a', 'jira-a', 'jira-b'], 'the next scan polls the new connection');
    assert.ok(nearNow(f.state('JIRA_TO_FRESH')?.cursor), 'seeded like a first activation');
    assert.deepEqual(f.jobs().map(job => job.jiraKey), ['jira-b-1']);
  } finally { f.db.close(); }
});

test('a Freshworks discovery response of the connection the rule left is not queued and does not advance the checkpoint', async () => {
  const f = fixture({ direction: 'FRESH_TO_JIRA' });
  try {
    await f.polling.runOnce();
    assert.deepEqual(f.jobs().map(job => job.freshTicketId), [1]);
    raw(f.db).prepare('DELETE FROM queue_jobs').run();
    f.age('FRESH_TO_JIRA');

    const held = f.hold<any>('fresh-a');
    const run = f.polling.runOnce();
    await held.entered;
    f.move({ freshConnectionId: 'fresh-b' });
    held.release([{ id: 9 }]);
    await run;

    assert.deepEqual(f.jobs(), []);
    assert.equal(f.state('FRESH_TO_JIRA'), undefined);
    assert.deepEqual(f.failedLogs(), []);

    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['fresh-a', 'fresh-a', 'fresh-b']);
    assert.ok(nearNow(f.state('FRESH_TO_JIRA')?.cursor));
    assert.deepEqual(f.jobs().map(job => job.freshTicketId), [2]);
  } finally { f.db.close(); }
});

test('in a bidirectional rule the second direction of the pass queues nothing from the clients read before the change', async () => {
  const f = fixture({ direction: 'BIDIRECTIONAL' });
  try {
    const held = f.hold<any>('jira-a');
    const run = f.polling.runOnce();
    await held.entered;
    // The Freshworks side moves while the Jira direction (whose connection stays) is being read.
    f.move({ freshConnectionId: 'fresh-b' });
    held.release({ issues: [{ key: 'P-7' }], isLast: true });
    await run;

    assert.deepEqual(f.calls, ['jira-a'], 'the second direction makes no request on the connection the rule left');
    assert.deepEqual(f.jobs().map(job => job.jiraKey ?? job.freshTicketId), ['P-7'], 'the Jira side did not move, so its page is queued');
    assert.equal(f.state('FRESH_TO_JIRA'), undefined, 'the stale Freshworks cycle does not create the checkpoint the save deleted');
    assert.ok(f.state('JIRA_TO_FRESH')?.lastCompletedAt);

    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['jira-a', 'fresh-b']);
    assert.deepEqual(f.jobs().map(job => job.jiraKey ?? job.freshTicketId), ['P-7', 2]);
  } finally { f.db.close(); }
});

test('a bidirectional rule disabled and cleared during the first direction keeps no checkpoint for a later first assignment', async () => {
  const f = fixture({ direction: 'BIDIRECTIONAL' });
  try {
    await f.polling.runOnce();
    f.age('JIRA_TO_FRESH');
    f.age('FRESH_TO_JIRA');
    const held = f.hold<any>('jira-a');
    const run = f.polling.runOnce();
    await held.entered;
    f.move({ enabled: false, freshConnectionId: null as any });
    held.release({ issues: [{ key: 'P-7' }], isLast: true });
    await run;
    assert.equal(f.state('FRESH_TO_JIRA'), undefined, 'the stale second direction does not seed the checkpoint again');

    // Later the rule gets a new Freshworks connection: a first assignment keeps checkpoints, so none may be left over.
    f.move({ enabled: true, freshConnectionId: 'fresh-b' });
    await f.polling.runOnce();
    assert.ok(nearNow(f.state('FRESH_TO_JIRA')?.cursor), 'the new connection is read from about now');
  } finally { f.db.close(); }
});

test('a rule disabled and cleared, or deleted, during an earlier rule\'s request writes no polling state and does not stop the pass', async () => {
  for (const change of ['clear', 'delete'] as const) {
    const f = fixture();
    try {
      f.db.saveIntegration(rule({ id: 'other', name: 'Other', jiraConnectionId: 'jira-c', freshConnectionId: 'fresh-c' }));
      const otherStates = () => f.db.getPollingStates().filter(state => state.integrationId === 'other');
      await f.polling.runOnce();
      assert.equal(otherStates().length, 1);
      f.age('JIRA_TO_FRESH');

      const held = f.hold<any>('jira-a');
      const run = f.polling.runOnce();
      await held.entered;
      if (change === 'clear') f.db.saveIntegration({ ...f.db.getIntegration('other')!, enabled: false, jiraConnectionId: null as any, freshConnectionId: null as any });
      else assert.equal(f.db.deleteIntegration('other').status, 'removed');
      held.release({ issues: [{ key: 'P-7' }], isLast: true });
      await run;

      assert.deepEqual(otherStates(), [], `${change}: the stale copy of the other rule writes no state`);
      assert.ok(f.jobs().some(job => job.jiraKey === 'P-7'), `${change}: the earlier rule's page is queued`);
    } finally { f.db.close(); }
  }
});

test('a move during the second page drops the queued first page and does not queue the second', async () => {
  const f = fixture();
  try {
    const keys = Array.from({ length: 50 }, (_, i) => ({ key: `P-${i + 1}` }));
    const first = f.hold<any>('jira-a');
    const second = f.hold<any>('jira-a');
    const run = f.polling.runOnce();
    await first.entered;
    first.release({ issues: keys, isLast: false, nextPageToken: 't1' });
    await second.entered;
    assert.equal(f.jobs().length, 50, 'the first page is durably queued');
    f.move({ jiraConnectionId: 'jira-b' });
    assert.equal(f.jobs().length, 0, 'the save deletes the queued jobs of the old site');
    second.release({ issues: [{ key: 'P-51' }], isLast: true });
    await run;

    assert.deepEqual(f.jobs(), []);
    assert.equal(f.state('JIRA_TO_FRESH'), undefined);
  } finally { f.db.close(); }
});

test('a late failure of the connection the rule left records no error, log entry, streak or alert', async () => {
  const alerts: string[] = [];
  const f = fixture({}, { onRepeatedFailure: (_id, _direction, message) => { alerts.push(message); } });
  try {
    const boom = () => Object.assign(new Error('provider unavailable'), { status: 500 });
    for (let i = 0; i < 2; i++) {
      const failing = f.hold<any>('jira-a');
      f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
      const run = f.polling.runOnce();
      await failing.entered;
      failing.fail(boom());
      await run;
    }
    assert.equal(f.failedLogs().length, 1, 'two identical failures: one log entry');
    assert.ok(f.state('JIRA_TO_FRESH')?.lastError);

    const late = f.hold<any>('jira-a');
    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    const run = f.polling.runOnce();
    await late.entered;
    f.move({ jiraConnectionId: 'jira-b' });
    late.fail(Object.assign(new Error('another failure'), { status: 500 }));
    await run;

    assert.deepEqual(alerts, [], 'the third failure belongs to the old connection: no repeated-failure alert');
    assert.equal(f.failedLogs().length, 1, 'no log entry for it');
    assert.equal(f.state('JIRA_TO_FRESH'), undefined, 'no lastError written');

    await f.polling.runOnce();
    assert.equal(f.calls.at(-1), 'jira-b');
    assert.equal(f.state('JIRA_TO_FRESH')?.lastError, undefined);
  } finally { f.db.close(); }
});

test('a failure streak of the connection the rule left does not carry over to the new connection', async () => {
  const alerts: string[] = [];
  const f = fixture({}, { onRepeatedFailure: (_id, _direction, message) => { alerts.push(message); } });
  try {
    const failOnce = async (connectionId: string) => {
      const failing = f.hold<any>(connectionId);
      f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
      const run = f.polling.runOnce();
      await failing.entered;
      failing.fail(Object.assign(new Error(`${connectionId} unavailable`), { status: 500 }));
      await run;
    };
    await failOnce('jira-a');
    await failOnce('jira-a');
    f.move({ jiraConnectionId: 'jira-b' });
    await failOnce('jira-b');
    await failOnce('jira-b');
    assert.deepEqual(alerts, [], 'two failures of each connection: no repeated-failure alert yet');
    await failOnce('jira-b');
    assert.deepEqual(alerts, ['HTTP 500 Internal Server Error: jira-b unavailable'], 'the third failure of the new connection alerts');
  } finally { f.db.close(); }
});

// --- saveIntegration ---

function insertJob(db: AppDatabase, type: string, status: string, payload: Record<string, unknown>): void {
  raw(db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, priority, integration_id)
    VALUES (?, ?, ?, ?, 0, 5, ?, 0, ?)`).run(crypto.randomUUID(), type, JSON.stringify(payload), status, new Date().toISOString(), payload.integrationId);
}

function seedWork(db: AppDatabase): void {
  const now = new Date().toISOString();
  for (const id of ['rule', 'other']) {
    for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) db.getOrCreatePollingState(id, direction, now);
  }
  insertJob(db, 'POLL_SYNC', 'PENDING', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'J-pending' });
  insertJob(db, 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'J-failed' });
  insertJob(db, 'MANUAL_SYNC', 'PENDING', { integrationId: 'rule', jiraKey: 'J-manual' });
  insertJob(db, 'MANUAL_SYNC', 'FAILED', { integrationId: 'rule', jiraKey: 'J-manual-failed' });
  insertJob(db, 'POLL_SYNC', 'PROCESSING', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'J-processing' });
  insertJob(db, 'POLL_SYNC', 'COMPLETED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'J-completed' });
  insertJob(db, 'RESYNC_LINK', 'PENDING', { integrationId: 'rule', linkId: 'link-1', jiraKey: 'J-resync' });
  insertJob(db, 'POLL_SYNC', 'PENDING', { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 101 });
  insertJob(db, 'MANUAL_SYNC', 'FAILED', { integrationId: 'rule', freshTicketId: 102 });
  insertJob(db, 'POLL_SYNC', 'PROCESSING', { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 103 });
  insertJob(db, 'POLL_SYNC', 'PENDING', { integrationId: 'other', direction: 'JIRA_TO_FRESH', jiraKey: 'J-other' });
  insertJob(db, 'POLL_SYNC', 'PENDING', { integrationId: 'other', direction: 'FRESH_TO_JIRA', freshTicketId: 201 });
}

const records = (db: AppDatabase) => (raw(db).prepare('SELECT payload FROM queue_jobs ORDER BY rowid').all() as any[])
  .map(row => { const payload = JSON.parse(row.payload); return `${payload.integrationId}:${payload.jiraKey ?? payload.freshTicketId}`; });
const states = (db: AppDatabase) => db.getPollingStates().map(state => `${state.integrationId}:${state.direction}`).sort();

test('moving the Jira side deletes its waiting and failed discovery and manual jobs and its checkpoint, nothing else', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    db.saveIntegration(rule({ id: 'other' }));
    seedWork(db);
    db.saveIntegration({ ...db.getIntegration('rule')!, jiraConnectionId: 'jira-b' });
    assert.deepEqual(records(db), ['rule:J-processing', 'rule:J-completed', 'rule:J-resync', 'rule:101', 'rule:102', 'rule:103', 'other:J-other', 'other:201']);
    assert.deepEqual(states(db), ['other:FRESH_TO_JIRA', 'other:JIRA_TO_FRESH', 'rule:FRESH_TO_JIRA']);
  } finally { db.close(); }
});

test('moving the Freshworks side to none deletes its jobs and checkpoint and keeps the Jira side', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    db.saveIntegration(rule({ id: 'other' }));
    seedWork(db);
    db.saveIntegration({ ...db.getIntegration('rule')!, enabled: false, freshConnectionId: null });
    assert.deepEqual(records(db), ['rule:J-pending', 'rule:J-failed', 'rule:J-manual', 'rule:J-manual-failed', 'rule:J-processing',
      'rule:J-completed', 'rule:J-resync', 'rule:103', 'other:J-other', 'other:201']);
    assert.deepEqual(states(db), ['other:FRESH_TO_JIRA', 'other:JIRA_TO_FRESH', 'rule:JIRA_TO_FRESH']);
  } finally { db.close(); }
});

test('a first assignment of connections and a save without a connection change keep jobs and checkpoints', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule({ enabled: false, jiraConnectionId: null, freshConnectionId: null }));
    db.saveIntegration(rule({ id: 'other' }));
    seedWork(db);
    const jobs = records(db);
    const checkpoints = states(db);
    db.saveIntegration({ ...db.getIntegration('rule')!, jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-a' });
    assert.deepEqual(records(db), jobs, 'a first assignment is not a move');
    assert.deepEqual(states(db), checkpoints);
    db.saveIntegration({ ...db.getIntegration('rule')!, name: 'Renamed', enabled: true });
    assert.deepEqual(records(db), jobs, 'an unchanged connection is not a move');
    assert.deepEqual(states(db), checkpoints);
  } finally { db.close(); }
});

test('POST /api/integrations that moves the Jira connection drops the queued jobs of the old site', async () => {
  const TOKEN = 'connection-change-token';
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const app = Fastify();
  try {
    await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
    await app.ready();
    const jiraA = addJiraConnection(db, { name: 'Jira A' });
    const jiraB = addJiraConnection(db, { name: 'Jira B', config: { baseUrl: 'https://other.atlassian.net' } });
    const fresh = addFreshConnection(db);
    const save = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/integrations',
      headers: { authorization: `Bearer ${TOKEN}` }, payload });
    const base = { id: 'rule', jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', enabled: false, freshConnectionId: fresh };
    assert.equal((await save({ ...base, jiraConnectionId: jiraA })).statusCode, 200);
    db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-1', 'P-2']);
    db.enqueuePollingEntities('rule', 'FRESH_TO_JIRA', [5]);
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', new Date().toISOString());
    db.getOrCreatePollingState('rule', 'FRESH_TO_JIRA', new Date().toISOString());

    const moved = await save({ ...base, jiraConnectionId: jiraB });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.deepEqual(records(db), ['rule:5']);
    assert.deepEqual(states(db), ['rule:FRESH_TO_JIRA']);
  } finally {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  }
});
