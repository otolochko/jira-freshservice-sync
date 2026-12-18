import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase, ConnectionUnreadableError } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { MAINTENANCE_SETTING, maintenanceState, setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails, inboxSummary } from '../services/health/inbox.js';
import { renderMetrics } from '../services/health/metrics.js';
import { MAINTENANCE_START_ERROR, MigrationEngine, MigrationError } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

const NOW = Date.parse('2030-01-01T12:00:00.000Z');
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
const NOT_PAUSED = { paused: false, since: null, resumedAt: null };
const raw = (db: AppDatabase): any => (db as any).db;

function rule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: iso(0), updatedAt: iso(0), ...overrides
  };
}

// --- The setting ---

test('maintenanceState: a missing or invalid row is not paused, and it never throws', () => {
  const db = new AppDatabase(':memory:');
  try {
    assert.deepEqual(maintenanceState(db), NOT_PAUSED);
    for (const value of ['garbage', 'enc:v1:not-decryptable', true, 1, [], {}, { paused: 'yes' }, { paused: 1 }, null]) {
      db.setSetting(MAINTENANCE_SETTING, value);
      assert.deepEqual(maintenanceState(db), NOT_PAUSED, JSON.stringify(value));
    }
    db.setSetting(MAINTENANCE_SETTING, { paused: true, since: 'yesterday', resumedAt: 42 });
    assert.deepEqual(maintenanceState(db), { paused: true, since: null, resumedAt: null });
    db.setSetting(MAINTENANCE_SETTING, { paused: false, since: iso(-60), resumedAt: iso(-30) });
    assert.deepEqual(maintenanceState(db), { paused: false, since: null, resumedAt: iso(-30) });
  } finally { db.close(); }
});

test('setMaintenancePaused keeps the original since, records the resume and ignores a resume while running', () => {
  const db = new AppDatabase(':memory:');
  try {
    assert.deepEqual(setMaintenancePaused(db, false, new Date(iso(-500))), NOT_PAUSED);
    assert.equal(db.getSetting(MAINTENANCE_SETTING), null, 'a resume while running writes nothing');
    assert.deepEqual(setMaintenancePaused(db, true, new Date(iso(-400))), { paused: true, since: iso(-400), resumedAt: null });
    assert.deepEqual(setMaintenancePaused(db, true, new Date(iso(-300))), { paused: true, since: iso(-400), resumedAt: null });
    assert.deepEqual(setMaintenancePaused(db, false, new Date(iso(-200))), { paused: false, since: null, resumedAt: iso(-200) });
    assert.deepEqual(setMaintenancePaused(db, false, new Date(iso(-100))), { paused: false, since: null, resumedAt: iso(-200) });
    assert.deepEqual(setMaintenancePaused(db, true, new Date(iso(0))), { paused: true, since: iso(0), resumedAt: iso(-200) });
    assert.deepEqual(maintenanceState(db), { paused: true, since: iso(0), resumedAt: iso(-200) });
    const stored = raw(db).prepare('SELECT value FROM settings WHERE key = ?').get(MAINTENANCE_SETTING).value;
    assert.deepEqual(JSON.parse(stored), { paused: true, since: iso(0), resumedAt: iso(-200) }, 'stored as plain JSON');
  } finally { db.close(); }
});

test('the pause is stored in SQLite and survives a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-'));
  try {
    const file = path.join(dir, 'sync.db');
    let db = new AppDatabase(file, { encryptionKey: 'maintenance-test-key' });
    setMaintenancePaused(db, true, new Date(iso(0)));
    db.close();
    db = new AppDatabase(file, { encryptionKey: 'maintenance-test-key' });
    assert.deepEqual(maintenanceState(db), { paused: true, since: iso(0), resumedAt: null });
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- Routes ---

async function apiFixture() {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const clock = { now: NOW };
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), now: () => clock.now });
  await app.ready();
  return {
    app, db, clock,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}
const admin = { authorization: 'Bearer test-management' };

test('GET and POST /api/settings/maintenance pause and resume sync', async () => {
  const f = await apiFixture();
  try {
    const get = async () => (await f.app.inject({ method: 'GET', url: '/api/settings/maintenance', headers: admin })).json();
    const post = (paused: boolean) => f.app.inject({ method: 'POST', url: '/api/settings/maintenance', headers: admin, payload: { paused } });
    assert.deepEqual(await get(), NOT_PAUSED);

    const paused = await post(true);
    assert.equal(paused.statusCode, 200);
    assert.deepEqual(paused.json(), { success: true, paused: true, since: iso(0), resumedAt: null });
    assert.deepEqual(await get(), { paused: true, since: iso(0), resumedAt: null });
    f.clock.now += 60_000;
    assert.deepEqual((await post(true)).json(), { success: true, paused: true, since: iso(0), resumedAt: null }, 'pausing again keeps since');
    const details = await f.app.inject({ method: 'GET', url: '/api/health/details', headers: admin });
    assert.deepEqual(details.json().maintenance, { paused: true, since: iso(0), resumedAt: null });

    f.clock.now += 60_000;
    assert.deepEqual((await post(false)).json(), { success: true, paused: false, since: null, resumedAt: iso(120) });
    assert.deepEqual(await get(), { paused: false, since: null, resumedAt: iso(120) });
  } finally { await f.close(); }
});

test('POST /api/settings/maintenance rejects invalid bodies and both routes require authentication', async () => {
  const f = await apiFixture();
  try {
    for (const payload of [{ paused: 'yes' }, {}, { paused: true, extra: 1 }, { paused: null }]) {
      const res = await f.app.inject({ method: 'POST', url: '/api/settings/maintenance', headers: admin, payload });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(res.json().error, 'Invalid request body');
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/maintenance', headers: admin })).statusCode, 400, 'no body');
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/settings/maintenance' })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/maintenance', payload: { paused: true } })).statusCode, 401);
    assert.deepEqual(maintenanceState(f.db), NOT_PAUSED, 'nothing was stored');
  } finally { await f.close(); }
});

// --- Manual link: its pairing artifacts are written inside the request, so the pause refuses them ---

const LINK_PAUSED_ERROR = 'Sync is paused for maintenance; resume it, or link without pairing artifacts (they are written to Jira and Freshworks at once)';

async function linkFixture() {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService);
  const ids = addConnections(db);
  db.saveIntegration(rule(ids));
  // Every provider call is recorded, reads included.
  const calls: string[] = [];
  const answer = (name: string, value: unknown) => async () => { calls.push(name); return value; };
  const issue = { id: '101', key: 'P-1', fields: { summary: 'Printer', description: null, status: { name: 'To Do', statusCategory: { key: 'new' } },
    priority: { name: 'Medium' }, project: { key: 'P' }, issuetype: { name: 'Task', subtask: false }, attachment: [], subtasks: [], updated: iso(0) } };
  const ticket = { id: 42, subject: 'Printer', description: '<p>Help</p>', status: 2, priority: 2, custom_fields: {}, attachments: [], updated_at: iso(0), deleted: false };
  const clients = {
    ...ids,
    jiraClient: { getIssue: answer('jira.getIssue', issue), getComments: answer('jira.getComments', []), updateIssue: answer('jira.updateIssue', undefined),
      createRemoteLink: answer('jira.createRemoteLink', undefined), addComment: answer('jira.addComment', { id: 'c1' }) },
    freshClient: { getTicket: answer('fresh.getTicket', ticket), getConversations: answer('fresh.getConversations', []), getTasks: answer('fresh.getTasks', []),
      updateTicket: answer('fresh.updateTicket', ticket), addNote: answer('fresh.addNote', { id: 1 }),
      getTicketUrl: (id: number) => `https://test.freshservice.com/helpdesk/tickets/${id}` }
  };
  syncEngine.getClients = (() => clients) as unknown as SyncEngine['getClients'];
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService, syncEngine });
  await app.ready();
  return {
    app, db, calls,
    link: (payload: Record<string, unknown>, integrationId = 'rule') =>
      app.inject({ method: 'POST', url: `/api/integrations/${integrationId}/links`, headers: admin, payload }),
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

test('while paused, a manual link with pairing artifacts (the default) is 409 and calls no provider', async () => {
  const f = await linkFixture();
  try {
    setMaintenancePaused(f.db, true);
    for (const payload of [{ jiraKey: 'P-1', freshTicketId: 42 }, { jiraKey: 'P-1', freshTicketId: 42, pairingArtifacts: true, initialDirection: 'NONE' }]) {
      const res = await f.link(payload);
      assert.equal(res.statusCode, 409, JSON.stringify(payload));
      assert.deepEqual(res.json(), { error: LINK_PAUSED_ERROR });
    }
    assert.equal((await f.link({ jiraKey: 'P-1', freshTicketId: 42 }, 'missing')).statusCode, 404, 'an unknown rule is 404 also while paused');
    assert.equal((await f.link({ jiraKey: 'P-1' })).statusCode, 400, 'an invalid body is 400 first');
    assert.deepEqual(f.calls, []);
    assert.equal(raw(f.db).prepare('SELECT COUNT(*) AS n FROM sync_links').get().n, 0);
  } finally { await f.close(); }
});

test('while paused, a manual link without pairing artifacts only reads, stores the pair and queues its initial sync, which waits', async () => {
  const f = await linkFixture();
  try {
    setMaintenancePaused(f.db, true);
    const res = await f.link({ jiraKey: 'P-1', freshTicketId: 42, pairingArtifacts: false, initialDirection: 'JIRA_TO_FRESH' });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json();
    assert.equal(body.artifacts, false);
    assert.deepEqual([...f.calls].sort(), ['fresh.getConversations', 'fresh.getTicket', 'jira.getComments', 'jira.getIssue'], 'reads only');
    assert.equal(f.db.getSyncLinkById('rule', body.link.id)?.jiraIssueKey, 'P-1');
    const job = f.db.getQueueJob(body.jobId)!;
    assert.deepEqual([job.type, job.status, job.attempts], ['RESYNC_LINK', 'PENDING', 0], 'the initial sync waits in the queue');
  } finally { await f.close(); }
});

// --- Queue worker ---

test('the queue worker claims nothing while paused, lets a running job finish and claims again after the resume', async () => {
  const db = new AppDatabase(':memory:');
  try {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let handled = 0;
    const engine = {
      handleJiraEvent: async () => {
        if (++handled === 1) { entered(); await new Promise<void>(resolve => { release = resolve; }); }
      }
    };
    const alerts = { sendFailureAlert: async () => true };
    const worker = new QueueWorker(db, engine as any, alerts as any, undefined, { isPaused: () => maintenanceState(db).paused });
    const job = (id: string) => db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: id }, maxAttempts: 5 });
    job('A-1');
    job('A-2');

    const running = (worker as any).processNext();
    await started;
    setMaintenancePaused(db, true);
    release();
    assert.equal(await running, true, 'the job that was running finishes');
    assert.equal(db.getQueueJob('A-1')!.status, 'COMPLETED');

    assert.equal(await (worker as any).processNext(), false);
    assert.equal(await (worker as any).processNext(), false);
    const held = db.getQueueJob('A-2')!;
    assert.deepEqual([held.status, held.attempts, held.lastError ?? null], ['PENDING', 0, null], 'no claim, no attempt, no error');
    assert.equal(handled, 1);
    assert.deepEqual(worker.getOutcomeCounts(), [{ type: 'POLL_SYNC', outcome: 'completed', count: 1 }], 'no outcome counted while paused');

    setMaintenancePaused(db, false);
    assert.equal(await (worker as any).processNext(), true);
    assert.equal(db.getQueueJob('A-2')!.status, 'COMPLETED');
    assert.equal(db.getQueueJob('A-2')!.attempts, 1);
  } finally { db.close(); }
});

// --- Polling ---

function pollingFixture(withClients: boolean | 'unreadable' = true) {
  const db = new AppDatabase(':memory:');
  // The connections of the clients below: a page read from another connection than the rule's is dropped (JFSHD-147).
  db.saveIntegration(rule({ jiraConnectionId: 'jira', freshConnectionId: 'fresh' }));
  const calls: unknown[][] = [];
  const clients = {
    jiraConnectionId: 'jira', freshConnectionId: 'fresh',
    jiraClient: { searchIssues: async (...args: unknown[]): Promise<any> => { calls.push(args); return { issues: [{ key: 'P-1' }], isLast: true }; } },
    freshClient: { getUpdatedTickets: async (...args: unknown[]): Promise<any> => { calls.push(args); return [{ id: 1 }]; } }
  };
  const state = { paused: false };
  const getClients = () => {
    if (withClients === 'unreadable') throw new ConnectionUnreadableError('jira', 'jira', 'Jira', 'KEY_MISSING');
    return withClients ? clients : null;
  };
  const polling = new PollingService(db, { getClients } as any, { isPaused: () => state.paused });
  const queued = () => raw(db).prepare('SELECT COUNT(*) AS n FROM queue_jobs').get().n as number;
  return { db, calls, clients, state, polling, queued };
}

test('while paused, polling calls no provider and writes no polling state, also for a rule without connections or with one that cannot be read', async () => {
  for (const withClients of [true, false, 'unreadable'] as const) {
    const f = pollingFixture(withClients);
    try {
      f.state.paused = true;
      await f.polling.runOnce();
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.db.getPollingStates(), [], 'no state row created or failed');
      assert.equal(f.queued(), 0);
      f.state.paused = false;
      await f.polling.runOnce();
      assert.equal(f.db.getPollingStates().length, 2);
      assert.equal(f.calls.length, withClients === true ? 2 : 0);
      if (withClients === 'unreadable') assert.ok(f.db.getPollingStates().every(state => /cannot be read/.test(state.lastError ?? '')));
    } finally { f.db.close(); }
  }
});

test('while paused, the health report shows every polled direction as paused and polling writes nothing; the resume restores what the state says (JFSHD-171)', async () => {
  const f = pollingFixture();
  try {
    const backups = new BackupService(f.db);
    const rows = () => buildHealthReport(f.db, backups, undefined).polling.map(row => [row.direction, row.coverage, row.cursor === null]);
    const pause = (paused: boolean) => { f.state.paused = paused; setMaintenancePaused(f.db, paused); };

    // No checkpoint rows yet: the directions are listed, as paused.
    pause(true);
    await f.polling.runOnce();
    assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'PAUSED', true], ['FRESH_TO_JIRA', 'PAUSED', true]]);
    assert.deepEqual(f.db.getPollingStates(), [], 'the pause creates no row');
    pause(false);
    assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'INITIAL', true], ['FRESH_TO_JIRA', 'INITIAL', true]]);

    // A partial result, an error and a stale cycle all read as paused, and the saved state is untouched by the pause.
    for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
      f.db.getOrCreatePollingState('rule', direction, iso(-5000));
      f.db.completePollingCycle('rule', direction, iso(-4000), new Date(Date.now() - 30_000).toISOString(), iso(-3900), false, false, 'PARTIAL');
    }
    f.db.failPollingCycle('rule', 'FRESH_TO_JIRA', 'boom', iso(-3800));
    const saved = JSON.stringify(f.db.getPollingStates());
    assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'CATCHING_UP', false], ['FRESH_TO_JIRA', 'FAILED', false]]);
    pause(true);
    await f.polling.runOnce();
    assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'PAUSED', false], ['FRESH_TO_JIRA', 'PAUSED', false]]);
    assert.equal(JSON.stringify(f.db.getPollingStates()), saved, 'nothing is written to polling_state while paused');
    assert.equal(f.calls.length, 0);
    pause(false);
    assert.deepEqual(rows(), [['JIRA_TO_FRESH', 'CATCHING_UP', false], ['FRESH_TO_JIRA', 'FAILED', false]]);
  } finally { f.db.close(); }
});

test('a pause stops a running direction at its next page without completing the cycle; the checkpoint is kept', async () => {
  const f = pollingFixture();
  try {
    const started = new Date(Date.now() - 60_000);
    f.clients.jiraClient.searchIssues = async (...args: unknown[]) => {
      f.calls.push(args);
      f.state.paused = true; // paused while the first page was being read
      return { issues: [{ key: 'P-1' }], isLast: false, nextPageToken: 'next' };
    };
    await f.polling.runOnce(started);
    assert.equal(f.calls.length, 1, 'no further page and no Freshworks direction');
    assert.equal(f.queued(), 0);
    const states = f.db.getPollingStates();
    assert.equal(states.length, 1);
    assert.equal(states[0]!.cursor, started.toISOString(), 'checkpoint retained');
    assert.ok(!states[0]!.lastCompletedAt);
    assert.ok(!states[0]!.lastError);

    f.state.paused = false;
    f.clients.jiraClient.searchIssues = async (...args: unknown[]) => { f.calls.push(args); return { issues: [{ key: 'P-1' }], isLast: true }; };
    await f.polling.runOnce();
    assert.ok(f.db.getPollingStates().every(state => state.lastCompletedAt && !state.lastError), 'both directions complete after the resume');
    assert.equal(f.queued(), 2);
  } finally { f.db.close(); }
});

// --- Historical migration ---

function migrationFixture(opts: { searchIssues?: (call: number) => void; onSlice?: (count: number) => void } = {}) {
  let task: any;
  let searches = 0;
  let slices = 0;
  const state = { paused: false, handled: 0, statuses: [] as string[] };
  const db = {
    addLog: () => {},
    parkQueueJobsForConnections: () => 0,
    getIntegration: () => ({ id: 'selected', name: 'rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task' }),
    getSyncLinkByJiraKey: () => null,
    getSyncLinkByFreshId: () => null,
    createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => { Object.assign(task, update); },
    markMigrationCancelling: () => { if (task.status !== 'RUNNING') return false; task.status = 'CANCELLING'; return true; },
    hasRunningMigration: () => false
  };
  const engine = {
    getClients: () => ({
      jiraConnectionId: 'jira-conn', freshConnectionId: 'fresh-conn',
      jiraClient: { searchIssues: async (_jql: string, start: number) => {
        opts.searchIssues?.(++searches);
        return { total: 1, issues: start === 0 ? [{ key: 'T-1' }] : [], isLast: true };
      } },
      freshClient: { filterTickets: async () => ({ total: 0, tickets: [] }) }
    }),
    handleJiraEvent: async () => {
      assert.equal(state.paused, false, 'no item sync while paused');
      state.handled++;
      return true;
    }
  };
  const migration = new MigrationEngine(db as any, engine as any, new RateLimitPause(), { isPaused: () => state.paused });
  (migration as any).sleep = async (ms: number) => {
    if (ms !== 1000) return; // the 500 ms page throttle
    state.statuses.push(task?.status);
    opts.onSlice?.(++slices);
  };
  const start = () => migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  const settle = () => Promise.all((migration as any).activeTasks.values());
  return { migration, state, start, settle, getTask: () => task, searches: () => searches, slices: () => slices };
}

test('starting a migration while paused returns 409 and calls nothing; a dry run stays allowed', async () => {
  const f = migrationFixture();
  f.state.paused = true;
  await assert.rejects(f.start(), (err: unknown) => err instanceof MigrationError && err.statusCode === 409 && err.message === MAINTENANCE_START_ERROR);
  assert.equal(f.getTask(), undefined);
  assert.equal(f.searches(), 0);
  assert.equal((await f.migration.dryRun({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' })).total, 1);

  // Paused while the start was counting the items: the start is still refused.
  const counting = migrationFixture({ searchIssues: () => { counting.state.paused = true; } });
  await assert.rejects(counting.start(), (err: unknown) => err instanceof MigrationError && err.statusCode === 409);
  assert.equal(counting.getTask(), undefined);
});

test('a running migration waits while paused before its next call, stays RUNNING and continues after the resume', async () => {
  const f = migrationFixture({
    searchIssues: call => { if (call === 2) f.state.paused = true; }, // call 1 is the item count, call 2 the first page
    onSlice: count => { if (count === 3) f.state.paused = false; }
  });
  await f.start();
  await f.settle();
  const task = f.getTask();
  assert.equal(f.slices(), 3, 'waited in 1 s slices');
  assert.deepEqual(f.state.statuses, ['RUNNING', 'RUNNING', 'RUNNING']);
  assert.equal(f.state.handled, 1);
  assert.equal(task.status, 'COMPLETED');
  assert.deepEqual([task.successItems, task.failedItems], [1, 0]);
});

test('cancelling a migration that waits for the resume ends it as CANCELLED without syncing or failing items', async () => {
  const f = migrationFixture({
    searchIssues: call => { if (call === 2) f.state.paused = true; },
    onSlice: count => { if (count === 3) f.migration.cancelMigration(f.getTask().id); }
  });
  await f.start();
  await f.settle();
  const task = f.getTask();
  assert.equal(task.status, 'CANCELLED');
  assert.ok(f.slices() <= 4);
  assert.equal(f.state.handled, 0);
  assert.deepEqual([task.processedItems, task.failedItems], [0, 0]);
});

// --- Health, Inbox and metrics ---

function healthSetup() {
  const db = new AppDatabase(':memory:', { encryptionKey: 'maintenance-test-key' });
  db.saveIntegration(rule({ ...addConnections(db), pollingIntervalSeconds: 120 }));
  return { db, backups: new BackupService(db) };
}

test('while paused, health is ok: polling is not stale, its last error and the waiting queue are no problem', () => {
  const { db, backups } = healthSetup();
  try {
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
    db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-601), iso(-500), false);
    db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(10));
    db.pushQueueJob({ id: 'due', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-901) });
    const before = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(before.status, 'degraded');
    assert.deepEqual(before.problems.map(p => p.area).sort(), ['polling', 'polling', 'queue']);
    assert.deepEqual(before.maintenance, NOT_PAUSED);

    setMaintenancePaused(db, true, new Date(iso(-700)));
    const report = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(report.status, 'ok');
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.maintenance, { paused: true, since: iso(-700), resumedAt: null });
    assert.deepEqual([report.polling[0]!.stale, report.polling[0]!.lastError], [false, 'boom'], 'the row keeps its data');
    assert.equal(report.queue.oldestDueAgeSeconds, 901, 'the queue section stays raw');

    // Failed jobs are real problems, paused or not.
    raw(db).prepare("UPDATE queue_jobs SET status = 'FAILED' WHERE id = 'due'").run();
    assert.deepEqual(buildHealthReport(db, backups, undefined, NOW).problems, [{ area: 'queue', message: '1 failed queue job needs attention' }]);
  } finally { db.close(); }
});

test('after a resume, polling staleness and the queue wait count from the resume', () => {
  const { db, backups } = healthSetup();
  try {
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
    db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-4000), iso(-3900), false);
    db.pushQueueJob({ id: 'due', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-4000) });
    setMaintenancePaused(db, true, new Date(iso(-4500)));
    setMaintenancePaused(db, false, new Date(iso(-60)));
    let report = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(report.status, 'ok');
    assert.equal(report.polling[0]!.stale, false);
    assert.deepEqual(report.maintenance, { paused: false, since: null, resumedAt: iso(-60) });

    setMaintenancePaused(db, true, new Date(iso(-1000)));
    setMaintenancePaused(db, false, new Date(iso(-901)));
    report = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(report.status, 'degraded');
    assert.equal(report.polling[0]!.stale, true);
    assert.deepEqual(report.problems.map(p => p.message), [
      'The oldest due queue job has been waiting 4000s',
      `Polling JIRA_TO_FRESH of "Rule" has not completed since ${iso(-4000)}`
    ]);
  } finally { db.close(); }
});

test('the database-error report carries a not-paused maintenance field', () => {
  const { db, backups } = healthSetup();
  try {
    setMaintenancePaused(db, true, new Date(iso(0)));
    db.ping = () => { throw new Error('locked'); };
    const report = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(report.status, 'error');
    assert.deepEqual(report.maintenance, NOT_PAUSED);
  } finally { db.close(); }
});

test('the Inbox counts no polling or stale-queue items while paused, from the same report snapshot', () => {
  const { db, backups } = healthSetup();
  try {
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
    db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-601), iso(-500), false);
    db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(10));
    db.pushQueueJob({ id: 'due', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-901) });
    const evaluate = () => {
      const report = buildHealthReport(db, backups, undefined, NOW);
      return { report, summary: inboxSummary(db, report, NOW), details: inboxDetails(db, report, NOW) };
    };
    const before = evaluate();
    assert.deepEqual([before.summary.counts.system, before.summary.counts.polling], [1, 1]);
    assert.deepEqual(before.details.items.system.map(item => item.kind), ['QUEUE_STALE']);

    setMaintenancePaused(db, true, new Date(iso(-700)));
    const paused = evaluate();
    assert.equal(paused.summary.total, 0);
    assert.deepEqual([paused.details.items.system, paused.details.items.polling], [[], []]);

    // A report taken before the pause keeps its own snapshot: the Inbox follows the report, not a fresh read.
    assert.equal(inboxSummary(db, before.report, NOW).counts.polling, 1);
  } finally { db.close(); }
});

test('metrics: sync_hub_maintenance_paused is 1 while paused and no integration counts as active', () => {
  const { db, backups } = healthSetup();
  try {
    let text = renderMetrics(db, backups, {}, NOW);
    assert.match(text, /^# TYPE sync_hub_maintenance_paused gauge$/m);
    assert.match(text, /^sync_hub_maintenance_paused 0$/m);
    assert.match(text, /^sync_hub_integration_active\{integration_id="rule"\} 1$/m);
    setMaintenancePaused(db, true, new Date(iso(0)));
    text = renderMetrics(db, backups, {}, NOW);
    assert.match(text, /^sync_hub_maintenance_paused 1$/m);
    assert.match(text, /^sync_hub_integration_active\{integration_id="rule"\} 0$/m);
  } finally { db.close(); }
});

test('metrics: sync_hub_maintenance_resumed_timestamp_seconds is 0 before the first resume, then the Unix time of the last one', () => {
  const { db, backups } = healthSetup();
  try {
    assert.match(renderMetrics(db, backups, {}, NOW), /^# TYPE sync_hub_maintenance_resumed_timestamp_seconds gauge$/m);
    assert.match(renderMetrics(db, backups, {}, NOW), /^sync_hub_maintenance_resumed_timestamp_seconds 0$/m);
    setMaintenancePaused(db, true, new Date(iso(-600)));
    assert.match(renderMetrics(db, backups, {}, NOW), /^sync_hub_maintenance_resumed_timestamp_seconds 0$/m, 'paused, never resumed');
    setMaintenancePaused(db, false, new Date(iso(-30)));
    const text = renderMetrics(db, backups, {}, NOW);
    assert.match(text, new RegExp(`^sync_hub_maintenance_resumed_timestamp_seconds ${(NOW - 30_000) / 1000}$`, 'm'));
    assert.match(text, /^sync_hub_maintenance_paused 0$/m);
    setMaintenancePaused(db, true, new Date(iso(0)));
    assert.match(renderMetrics(db, backups, {}, NOW), new RegExp(`^sync_hub_maintenance_resumed_timestamp_seconds ${(NOW - 30_000) / 1000}$`, 'm'), 'kept while paused again');
  } finally { db.close(); }
});
