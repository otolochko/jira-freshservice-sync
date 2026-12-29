import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase, connectionSiteKey } from '../db/database.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import { MigrationEngine, MigrationError } from '../services/migration/migrationEngine.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { Connection, IntegrationRule, MigrationTask } from '../types/index.js';
import { TEST_FRESH_CONFIG, TEST_JIRA_CONFIG, addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

const MAINTENANCE_START_ERROR = 'Sync is paused for maintenance; resume it before starting a migration';

/**
 * JFSHD-164: a historical migration lists its records, syncs them one by one, and can be paused, stopped by a restart,
 * resumed and retried. Real SQLite and MigrationEngine; the provider sites are fakes, and only the crash tests use the
 * real SyncEngine.
 */

/** No test waits on a timer; the limit only turns a deadlock into a failure. */
const LIMIT = { timeout: 30_000 };
const RULE_ID = 'rule';
const HTTP_400 = 'HTTP 400 Field Validation Error: HTTP 400';
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, headers: {} } });
const http400 = () => httpError(400);
const CANNOT_RESUME = 'This migration cannot be resumed; start a new one';
const NO_FAILED = 'This migration has no failed records to retry';
const RUNNING_ELSEWHERE = 'A migration is already running for this integration';

/** A provider call the test holds open: `begun` settles when the call arrives, `release` lets it return. */
function gate() {
  let release!: () => void, started!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  const begun = new Promise<void>(resolve => { started = resolve; });
  return { begun, release, hook: async () => { started(); await open; } };
}

function rule(over: Partial<IntegrationRule> = {}): IntegrationRule {
  return { id: RULE_ID, name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over } as IntegrationRule;
}

/** A database file in its own temporary directory, removed after the test. */
function tempFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jfshd-164-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'sync.db');
}

function database(t: TestContext, file = ':memory:') {
  const db = new AppDatabase(file);
  t.after(() => { if ((db as any).db.open) db.close(); });
  return db;
}

/** The whole row and item list of a task as stored, to show that a refusal changed nothing. */
function stored(db: AppDatabase, taskId: string) {
  const raw = (db as any).db;
  return { task: raw.prepare('SELECT * FROM migration_tasks WHERE id = ?').get(taskId),
    items: raw.prepare('SELECT * FROM migration_items WHERE task_id = ? ORDER BY id').all(taskId) };
}

/** What a caller sees of a task, without its ids and times. */
function row(db: AppDatabase, taskId: string) {
  const task = db.getMigrationTask(taskId)!;
  return { status: task.status, listed: task.listed, total: task.totalItems, processed: task.processedItems, success: task.successItems,
    failed: task.failedItems, pauseReason: task.pauseReason, resumable: task.resumable, retryable: task.retryableItems, errors: task.errors };
}

const items = (db: AppDatabase, taskId: string) => db.listMigrationItems(taskId, { limit: 1000 }).map(item => `${item.itemKey} ${item.status}`);
const logs = (db: AppDatabase) => ((db as any).db.prepare("SELECT status, message FROM sync_logs WHERE trigger_source = 'MIGRATION' ORDER BY rowid").all()) as
  Array<{ status: string; message: string }>;

const refused = (statusCode: number, message: string) => (error: unknown) => {
  assert.ok(error instanceof MigrationError, String(error));
  assert.deepEqual([error.statusCode, error.message], [statusCode, message]);
  return true;
};

type Page = { keys: string[]; next?: string };

/**
 * A rule on a fake pair of sites and a fake sync engine that records what it is asked to sync. The Jira listing serves
 * `pages` when given, else `keys` in token pages of `pageSize`.
 */
function world(t: TestContext, options: { keys?: string[]; pageSize?: number; pages?: Page[]; rule?: Partial<IntegrationRule>; paused?: () => boolean } = {}) {
  const db = database(t);
  const ids = saveConnectedIntegration(db, rule(options.rule));
  const keys = options.keys ?? ['P-1', 'P-2', 'P-3', 'P-4'];
  const pageSize = options.pageSize ?? 100;
  /** The page tokens the listing asked for, and every listing and sync in the order they happened. */
  const listed: Array<string | undefined> = [];
  const events: string[] = [];
  /** The JQL of each listing call. */
  const jqls: string[] = [];
  const handled: string[] = [];
  /** By record: what its sync does (`false` skips it); without an entry it succeeds. */
  const behaviour: Record<string, () => Promise<unknown>> = {};
  /** By listing request (0 is the first), run before it answers. */
  const onListing: Array<(() => Promise<void> | void) | undefined> = [];
  const onCount: Array<() => Promise<void> | void> = [];
  const jiraClient = {
    searchIssues: async (jql: string, _start: number, _size: number, fields: string[], token?: string) => {
      if (fields.join() !== 'updated') {
        await onCount.shift()?.();
        return { total: keys.length, issues: [], isLast: true };
      }
      listed.push(token);
      jqls.push(jql);
      events.push(`list ${token ?? ''}`.trim());
      await onListing[listed.length - 1]?.();
      if (options.pages) {
        const page = options.pages[token ? Number(token) : 0];
        return { total: keys.length, issues: page.keys.map(key => ({ key })), nextPageToken: page.next, isLast: !page.next };
      }
      const from = Number(token ?? 0);
      const isLast = from + pageSize >= keys.length;
      return { total: keys.length, issues: keys.slice(from, from + pageSize).map(key => ({ key })),
        nextPageToken: isLast ? undefined : String(from + pageSize), isLast };
    }
  };
  const sync = async (key: string) => {
    handled.push(key);
    events.push(`sync ${key}`);
    return (await behaviour[key]?.()) !== false;
  };
  const engine = {
    getClients: (integrationId: string) => {
      const current = db.getIntegration(integrationId);
      if (!current?.jiraConnectionId || !current.freshConnectionId) return null;
      return { jiraConnectionId: current.jiraConnectionId, freshConnectionId: current.freshConnectionId, jiraClient,
        freshClient: { filterTickets: async () => ({ tickets: keys.map(key => ({ id: Number(key.replace(/\D/g, '')) })), total: keys.length }) } };
    },
    handleJiraEvent: async (event: any) => sync(event.issue.key),
    handleFreshEvent: async (event: any) => sync(`#${event.ticket.id}`)
  };
  const pause = new RateLimitPause();
  const migration = new MigrationEngine(db, engine as any, pause, { isPaused: options.paused });
  (migration as any).sleep = () => new Promise<void>(resolve => setImmediate(resolve));
  const done = async () => { await Promise.all((migration as any).activeTasks.values()); };
  const start = async (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' = 'JIRA_TO_FRESH', query?: string) =>
    (await migration.startMigration({ integrationId: RULE_ID, direction, query })).id;
  /** A migration started and run to its end. */
  const run = async (direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA') => { const id = await start(direction); await done(); return id; };
  return { db, ids, engine, pause, migration, listed, events, jqls, handled, behaviour, onListing, onCount, done, start, run };
}

// ---------------------------------------------------------------------------------------------------------------------
// Pause and resume
// ---------------------------------------------------------------------------------------------------------------------

test('a pause during an item keeps the rule guarded until that item is done, and the resume syncs exactly the rest, in order, once', LIMIT, async t => {
  const w = world(t, { pageSize: 2 });
  w.behaviour['P-1'] = async () => { throw http400(); };
  const second = gate();
  w.behaviour['P-2'] = second.hook;
  const id = await w.start();
  await second.begun;

  assert.equal(w.migration.pauseMigration(id), true);
  assert.equal(w.migration.pauseMigration(id), false, 'already pausing');
  const errors = [`P-1: ${HTTP_400}`];
  assert.deepEqual(row(w.db, id), { status: 'PAUSING', listed: true, total: 4, processed: 1, success: 0, failed: 1,
    pauseReason: undefined, resumable: false, retryable: 0, errors });
  assert.equal(w.db.integrationIsBusy(RULE_ID), true);
  assert.equal(w.db.hasRunningMigration(RULE_ID), true);
  assert.deepEqual(w.db.deleteIntegration(RULE_ID), { status: 'busy' });
  assert.equal(w.db.deleteMigrationTask(id), 'RUNNING');
  assert.equal(w.db.clearMigrationTasks(), 0);
  await assert.rejects(w.migration.startMigration({ integrationId: RULE_ID, direction: 'JIRA_TO_FRESH' }), refused(409, RUNNING_ELSEWHERE));
  assert.throws(() => w.migration.resumeMigration(id), refused(409, CANNOT_RESUME));

  second.release();
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'PAUSED', listed: true, total: 4, processed: 2, success: 1, failed: 1,
    pauseReason: 'OPERATOR', resumable: true, retryable: 0, errors });
  assert.deepEqual(items(w.db, id), ['P-1 FAILED', 'P-2 SYNCED', 'P-3 PENDING', 'P-4 PENDING']);
  assert.deepEqual(w.db.listMigrationItems(id, { limit: 10 }).map(item => item.timestamp !== null), [true, true, false, false]);
  assert.equal(w.db.integrationIsBusy(RULE_ID), false);
  assert.equal(w.migration.pauseMigration(id), false);
  assert.equal(w.migration.cancelMigration(id), false);
  assert.throws(() => w.migration.resumeMigration(id, { retryFailed: true }), refused(409, NO_FAILED));
  assert.deepEqual(w.handled, ['P-1', 'P-2']);

  const resumed = w.migration.resumeMigration(id);
  assert.deepEqual([resumed.id, resumed.status, resumed.pauseReason, resumed.resumable], [id, 'RUNNING', undefined, false]);
  assert.equal(w.db.integrationIsBusy(RULE_ID), true);
  await w.done();
  assert.deepEqual(w.handled, ['P-1', 'P-2', 'P-3', 'P-4']);
  assert.deepEqual(w.listed, [undefined, '2'], 'the records were not listed again');
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 4, processed: 4, success: 3, failed: 1,
    pauseReason: undefined, resumable: false, retryable: 1, errors });
  assert.deepEqual(logs(w.db), [
    { status: 'SUCCESS', message: 'Historical migration started (JIRA_TO_FRESH) for rule "Rule": ~4 items estimated' },
    { status: 'SKIPPED', message: 'Historical migration paused for rule "Rule": 2 processed, 1 synced, 1 failed (JIRA_TO_FRESH)' },
    { status: 'SUCCESS', message: 'Historical migration resumed with 2 items left (JIRA_TO_FRESH) for rule "Rule"' },
    { status: 'SUCCESS', message: 'Historical migration completed for rule "Rule": 4 processed, 3 synced, 1 failed (JIRA_TO_FRESH)' }
  ]);
});

for (const [name, held, kept] of [
  ['a page in the middle', 1, ['P-1', 'P-2', 'P-3', 'P-4']],
  ['the last page', 2, ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']]
] as const) {
  test(`a pause while ${name} is listed leaves the migration not listed; the resume lists again and syncs every record once`, LIMIT, async t => {
    const keys = ['P-1', 'P-2', 'P-3', 'P-4', 'P-5'];
    const w = world(t, { keys, pageSize: 2 });
    const page = gate();
    w.onListing[held] = page.hook;
    const id = await w.start();
    await page.begun;
    assert.equal(w.migration.pauseMigration(id), true);
    page.release();
    await w.done();

    assert.deepEqual(row(w.db, id), { status: 'PAUSED', listed: false, total: 5, processed: 0, success: 0, failed: 0,
      pauseReason: 'OPERATOR', resumable: true, retryable: 0, errors: [] });
    assert.deepEqual(items(w.db, id), kept.map(key => `${key} PENDING`));
    assert.deepEqual(w.handled, []);

    w.listed.length = 0;
    w.migration.resumeMigration(id);
    await w.done();
    assert.deepEqual(w.listed, [undefined, '2', '4']);
    assert.deepEqual(w.handled, keys);
    assert.deepEqual(items(w.db, id), keys.map(key => `${key} SYNCED`));
    assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 5, processed: 5, success: 5, failed: 0,
      pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
    assert.equal(logs(w.db).filter(log => log.message === 'Historical migration resumed (JIRA_TO_FRESH) for rule "Rule"').length, 1);
  });
}

test('a pause with the last record in flight has nothing left to resume: the migration ends COMPLETED', LIMIT, async t => {
  const w = world(t, { keys: ['P-1', 'P-2'] });
  const last = gate();
  w.behaviour['P-2'] = last.hook;
  const id = await w.start();
  await last.begun;
  assert.equal(w.migration.pauseMigration(id), true);
  last.release();
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 2, processed: 2, success: 2, failed: 0,
    pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
  assert.equal(logs(w.db).at(-1)!.status, 'SUCCESS');
});

test('a cancel over PAUSING ends CANCELLED, which cannot be resumed; a pause over CANCELLING changes nothing', LIMIT, async t => {
  for (const order of ['pause, cancel', 'cancel, pause'] as const) {
    const w = world(t);
    const first = gate();
    w.behaviour['P-1'] = first.hook;
    const id = await w.start();
    await first.begun;
    const answers = order === 'pause, cancel'
      ? [w.migration.pauseMigration(id), w.migration.cancelMigration(id)]
      : [w.migration.cancelMigration(id), w.migration.pauseMigration(id)];
    assert.deepEqual(answers, order === 'pause, cancel' ? [true, true] : [true, false], order);
    assert.equal(w.db.getMigrationTask(id)!.status, 'CANCELLING', order);
    first.release();
    await w.done();
    assert.deepEqual(row(w.db, id), { status: 'CANCELLED', listed: true, total: 4, processed: 1, success: 1, failed: 0,
      pauseReason: undefined, resumable: false, retryable: 0, errors: [] }, order);
    const before = stored(w.db, id);
    assert.throws(() => w.migration.resumeMigration(id), refused(409, CANNOT_RESUME));
    assert.deepEqual(stored(w.db, id), before);
    assert.deepEqual(w.handled, ['P-1'], order);
  }
});

test('a record outcome is written once: a second one changes neither the item nor the counters', t => {
  const db = database(t);
  saveConnectedIntegration(db, rule());
  db.createMigrationTask({ id: 'task', integrationId: RULE_ID, direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0, successItems: 0,
    failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' }, 'site');
  db.addMigrationItems('task', ['P-1', 'P-2']);
  db.finishMigrationItem('task', 'P-1', { status: 'SYNCED', reason: 'first' });
  db.finishMigrationItem('task', 'P-1', { status: 'FAILED', reason: 'second' });
  db.finishMigrationItem('task', 'P-9', { status: 'FAILED', reason: 'not on the list' });
  const task = db.getMigrationTask('task')!;
  assert.deepEqual([task.processedItems, task.successItems, task.failedItems], [1, 1, 0]);
  assert.deepEqual(db.listMigrationItems('task', { limit: 10 }).map(item => [item.itemKey, item.status, item.reason]),
    [['P-1', 'SYNCED', 'first'], ['P-2', 'PENDING', null]]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Shutdown and restart
// ---------------------------------------------------------------------------------------------------------------------

/** A client whose every call is held until the gate opens. */
const heldClient = (held: ReturnType<typeof gate>): any => new Proxy({}, {
  get: (_target, property) => property === 'then' ? undefined : async () => { await held.hook(); return { issues: [], tickets: [], total: 0, isLast: true }; }
});

test('a shutdown pauses a historical migration, which a resume goes on from, and cancels a link reconcile', LIMIT, async t => {
  const w = world(t);
  w.db.saveIntegration(rule({ id: 'second', name: 'Second', enabled: false, ...w.ids }));
  const reconciling = gate();
  const clients = w.engine.getClients;
  w.engine.getClients = (integrationId: string) => integrationId === 'second'
    ? { ...w.ids, jiraClient: heldClient(reconciling), freshClient: heldClient(reconciling) } : clients(integrationId);
  const item = gate();
  w.behaviour['P-1'] = item.hook;
  const id = await w.start();
  const reconcile = w.migration.startReconcile('second', { since: new Date(Date.now() - 3_600_000).toISOString() }).id;
  await Promise.all([item.begun, reconciling.begun]);
  assert.equal(w.migration.pauseMigration(reconcile), false, 'a reconcile cannot be paused');

  const stopping = w.migration.stop();
  assert.deepEqual([w.db.getMigrationTask(id)!.status, w.db.getMigrationTask(reconcile)!.status], ['PAUSING', 'CANCELLING']);
  item.release();
  reconciling.release();
  await stopping;

  assert.deepEqual(row(w.db, id), { status: 'PAUSED', listed: true, total: 4, processed: 1, success: 1, failed: 0,
    pauseReason: 'RESTART', resumable: true, retryable: 0, errors: [] });
  assert.equal(w.db.getMigrationTask(reconcile)!.status, 'CANCELLED');
  assert.deepEqual(w.handled, ['P-1']);
  assert.throws(() => w.migration.resumeMigration(id), refused(503, 'Migration engine is shutting down'));
});

test('a shutdown while the records are listed pauses the migration, and one already pausing keeps its reason', LIMIT, async t => {
  const listing = world(t, { pageSize: 2 });
  const page = gate();
  listing.onListing[0] = page.hook;
  const listingId = await listing.start();
  await page.begun;
  let stopping = listing.migration.stop();
  page.release();
  await stopping;
  assert.deepEqual([listing.db.getMigrationTask(listingId)!.status, listing.db.getMigrationTask(listingId)!.pauseReason,
    listing.db.getMigrationTask(listingId)!.listed, listing.handled], ['PAUSED', 'RESTART', false, []]);

  const paused = world(t);
  const item = gate();
  paused.behaviour['P-1'] = item.hook;
  const pausedId = await paused.start();
  await item.begun;
  paused.migration.pauseMigration(pausedId);
  stopping = paused.migration.stop();
  item.release();
  await stopping;
  assert.deepEqual([paused.db.getMigrationTask(pausedId)!.status, paused.db.getMigrationTask(pausedId)!.pauseReason], ['PAUSED', 'OPERATOR']);
});

const OLD_INTERRUPTED = 'Migration interrupted by server restart; start a new migration to resume.';

test('after a crash a historical migration is PAUSED and resumable, a reconcile FAILED and a cancel CANCELLED', t => {
  const file = tempFile(t);
  let db = database(t, file);
  saveConnectedIntegration(db, rule());
  const task = (id: string, status: MigrationTask['status'], site?: string, kind: MigrationTask['kind'] = 'MIGRATION') => db.createMigrationTask(
    { id, integrationId: RULE_ID, kind, direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0, status,
      errors: [], createdAt: '', updatedAt: '' }, site);
  task('running', 'RUNNING', 'site');
  task('pausing', 'RUNNING', 'site');
  db.markMigrationStopping('pausing', 'PAUSING', 'OPERATOR');
  task('cancelling', 'RUNNING', 'site');
  db.markMigrationStopping('cancelling', 'CANCELLING');
  task('reconcile', 'RUNNING', undefined, 'RECONCILE');
  task('old', 'RUNNING');
  db.close();

  db = database(t, file);
  const seen = Object.fromEntries(['running', 'pausing', 'cancelling', 'reconcile', 'old'].map(id => {
    const { status, pauseReason, resumable, itemsStored, errors } = db.getMigrationTask(id)!;
    return [id, { status, pauseReason, resumable, itemsStored, errors }];
  }));
  assert.deepEqual(seen, {
    running: { status: 'PAUSED', pauseReason: 'RESTART', resumable: true, itemsStored: true, errors: [] },
    pausing: { status: 'PAUSED', pauseReason: 'OPERATOR', resumable: true, itemsStored: true, errors: [] },
    cancelling: { status: 'CANCELLED', pauseReason: undefined, resumable: false, itemsStored: true, errors: [] },
    reconcile: { status: 'FAILED', pauseReason: undefined, resumable: false, itemsStored: false,
      errors: ['Link reconcile interrupted by server restart; run it again before enabling the rule'] },
    old: { status: 'FAILED', pauseReason: undefined, resumable: false, itemsStored: false, errors: [OLD_INTERRUPTED] }
  });
  assert.equal(db.integrationIsBusy(RULE_ID), false);
});

test('a database of an older version gets the item list: its interrupted migration is FAILED and cannot be resumed', t => {
  const file = tempFile(t);
  let db = database(t, file);
  saveConnectedIntegration(db, rule());
  db.createMigrationTask({ id: 'old', integrationId: RULE_ID, direction: 'JIRA_TO_FRESH', totalItems: 3, processedItems: 1, successItems: 1,
    failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
  const raw = (db as any).db;
  raw.exec('DROP TABLE migration_items');
  for (const column of ['listed_at', 'source_site', 'pause_reason']) raw.exec(`ALTER TABLE migration_tasks DROP COLUMN ${column}`);
  db.close();

  db = database(t, file);
  const task = db.getMigrationTask('old')!;
  assert.deepEqual([task.status, task.itemsStored, task.listed, task.resumable, task.retryableItems, task.processedItems, task.errors],
    ['FAILED', false, false, false, 0, 1, [OLD_INTERRUPTED]]);
  assert.deepEqual(db.listMigrationItems('old', { limit: 10 }), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Failure, retry and refusals
// ---------------------------------------------------------------------------------------------------------------------

test('a listing that fails leaves a FAILED migration that syncs nothing; the resume lists again and the old error is gone', LIMIT, async t => {
  const w = world(t, { keys: ['P-1', 'P-2', 'P-3'], pageSize: 2 });
  w.onListing[1] = () => { throw http400(); };
  const query = 'project = P AND labels = migrate ORDER BY key';
  const id = await w.start('JIRA_TO_FRESH', query);
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'FAILED', listed: false, total: 3, processed: 0, success: 0, failed: 0,
    pauseReason: undefined, resumable: true, retryable: 0, errors: [HTTP_400] });
  assert.deepEqual(items(w.db, id), ['P-1 PENDING', 'P-2 PENDING']);
  assert.deepEqual(w.handled, []);
  assert.deepEqual(logs(w.db).at(-1), { status: 'FAILED', message: `Historical migration failed: ${HTTP_400}` });

  const resumed = w.migration.resumeMigration(id);
  assert.deepEqual([resumed.status, resumed.errors], ['RUNNING', []]);
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 3, processed: 3, success: 3, failed: 0,
    pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
  assert.deepEqual(w.handled, ['P-1', 'P-2', 'P-3']);
  assert.deepEqual(w.jqls, [query, query, query, query], 'two pages before the failure and two after the resume');
});

test('a listing that failed is read anew: a record that no longer matches the query is not synced', LIMIT, async t => {
  const keys = ['P-1', 'P-2', 'P-3', 'P-4'];
  const w = world(t, { keys, pageSize: 2 });
  w.onListing[1] = () => { throw http400(); };
  const id = await w.run();
  assert.deepEqual(items(w.db, id), ['P-1 PENDING', 'P-2 PENDING']);
  keys.splice(0, 2);
  w.migration.resumeMigration(id);
  assert.deepEqual(items(w.db, id), []);
  await w.done();
  assert.deepEqual(items(w.db, id), ['P-3 SYNCED', 'P-4 SYNCED']);
  assert.deepEqual([w.handled, w.db.getMigrationTask(id)!.totalItems], [['P-3', 'P-4'], 2]);
});

test('rejected credentials stop the run at once, and the resume starts with the record it stopped at', LIMIT, async t => {
  const w = world(t);
  w.behaviour['P-2'] = async () => { throw httpError(401); };
  const id = await w.run();
  const stopped = 'Stopped at P-2, which is not synced yet: HTTP 401 Authentication/Permission Denied: HTTP 401';
  assert.deepEqual(row(w.db, id), { status: 'FAILED', listed: true, total: 4, processed: 1, success: 1, failed: 0,
    pauseReason: undefined, resumable: true, retryable: 0, errors: [stopped] });
  assert.deepEqual(items(w.db, id), ['P-1 SYNCED', 'P-2 PENDING', 'P-3 PENDING', 'P-4 PENDING']);
  assert.deepEqual(logs(w.db).at(-1), { status: 'FAILED', message: `Historical migration failed: ${stopped}` });

  delete w.behaviour['P-2'];
  w.migration.resumeMigration(id);
  await w.done();
  assert.deepEqual(w.handled, ['P-1', 'P-2', 'P-2', 'P-3', 'P-4']);
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 4, processed: 4, success: 4, failed: 0,
    pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
});

for (const status of [403, 503]) {
  test(`HTTP ${status} for three records in a row stops the run, whatever is skipped between them; a resume always gets further`, LIMIT, async t => {
    const w = world(t, { keys: Array.from({ length: 9 }, (_, i) => `P-${i + 1}`) });
    const down = async () => { throw httpError(status); };
    // Two failures, a success and a failure of the record itself start the count again.
    Object.assign(w.behaviour, { 'P-1': down, 'P-3': down, 'P-4': async () => { throw http400(); },
      'P-5': down, 'P-6': down, 'P-7': async () => false, 'P-8': down });
    const id = await w.run();
    assert.deepEqual(items(w.db, id), ['P-1 FAILED', 'P-2 SYNCED', 'P-3 FAILED', 'P-4 FAILED', 'P-5 FAILED', 'P-6 FAILED', 'P-7 SKIPPED', 'P-8 PENDING', 'P-9 PENDING']);
    const task = w.db.getMigrationTask(id)!;
    assert.deepEqual([task.status, task.resumable, task.failedItems], ['FAILED', true, 5]);
    assert.match(task.errors!.at(-1)!, new RegExp(`^Stopped at P-8, which is not synced yet: HTTP ${status} `));

    // The record it stopped at keeps failing: it is an outcome now, and the rest is synced.
    w.migration.resumeMigration(id);
    await w.done();
    assert.deepEqual(items(w.db, id).slice(7), ['P-8 FAILED', 'P-9 SYNCED']);
    assert.deepEqual([w.db.getMigrationTask(id)!.status, w.db.getMigrationTask(id)!.retryableItems], ['COMPLETED', 6]);
  });
}

test('an outage counts also when the next attempt only says that a creation outcome is unknown', LIMIT, async t => {
  const w = world(t);
  for (const key of ['P-1', 'P-2', 'P-3']) {
    let attempts = 0;
    w.behaviour[key] = async () => { throw attempts++ ? new Error(`Creation lookup failed for JIRA_TO_FRESH ${key}`) : httpError(503); };
  }
  const id = await w.run();
  assert.deepEqual(items(w.db, id), ['P-1 FAILED', 'P-2 FAILED', 'P-3 PENDING', 'P-4 PENDING']);
  assert.equal(w.db.getMigrationTask(id)!.errors!.at(-1), 'Stopped at P-3, which is not synced yet: HTTP 503 Upstream Service Outage / Gateway Timeout: HTTP 503');
});

for (const [change, refusal] of [
  [{ enabled: false }, 'Integration rule is disabled'],
  [{ direction: 'FRESH_TO_JIRA' }, 'Integration direction (FRESH_TO_JIRA) does not permit JIRA_TO_FRESH']
] as const) test(`a rule changed to ${JSON.stringify(change)} during a run pauses it instead of skipping the records left`, LIMIT, async t => {
  const w = world(t);
  w.behaviour['P-2'] = async () => { w.db.saveIntegration(rule({ ...w.ids, ...change })); return false; };
  const id = await w.run();
  assert.deepEqual(row(w.db, id), { status: 'PAUSED', listed: true, total: 4, processed: 1, success: 1, failed: 0,
    pauseReason: 'RULE_CHANGED', resumable: true, retryable: 0, errors: [] });
  assert.deepEqual(items(w.db, id), ['P-1 SYNCED', 'P-2 PENDING', 'P-3 PENDING', 'P-4 PENDING']);
  assert.throws(() => w.migration.resumeMigration(id), refused(400, refusal));

  delete w.behaviour['P-2'];
  w.db.saveIntegration(rule(w.ids));
  w.migration.resumeMigration(id);
  await w.done();
  assert.deepEqual(items(w.db, id), ['P-1 SYNCED', 'P-2 SYNCED', 'P-3 SYNCED', 'P-4 SYNCED']);
  assert.equal(w.db.getMigrationTask(id)!.status, 'COMPLETED');
});

test('a run that fails after the listing resumes with the records left and drops the error that ended it', LIMIT, async t => {
  const w = world(t, { keys: ['P-1', 'P-2'] });
  const finish = t.mock.method(w.db, 'finishMigrationItem', () => { throw new Error('disk full'); });
  const id = await w.run();
  assert.deepEqual(row(w.db, id), { status: 'FAILED', listed: true, total: 2, processed: 0, success: 0, failed: 0,
    pauseReason: undefined, resumable: true, retryable: 0, errors: ['disk full'] });
  finish.mock.restore();
  w.migration.resumeMigration(id);
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 2, processed: 2, success: 2, failed: 0,
    pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
  assert.deepEqual(w.listed, [undefined]);
  assert.deepEqual(w.handled, ['P-1', 'P-1', 'P-2'], 'the record without an outcome is synced again');
});

test('a final status that cannot be written once leaves a FAILED migration and a free rule', LIMIT, async t => {
  const w = world(t, { keys: ['P-1'] });
  const write = w.db.updateMigrationProgress.bind(w.db);
  let thrown = false;
  t.mock.method(w.db, 'updateMigrationProgress', (...args: Parameters<typeof write>) => {
    if (args[1].status && !thrown) {
      thrown = true;
      throw new Error('disk full');
    }
    return write(...args);
  });
  const id = await w.run();
  assert.equal(thrown, true);
  assert.deepEqual([w.db.getMigrationTask(id)!.status, w.db.getMigrationTask(id)!.errors], ['FAILED', ['disk full']]);
  assert.equal(w.db.integrationIsBusy(RULE_ID), false);
  await w.run();
  assert.deepEqual(w.handled, ['P-1', 'P-1'], 'the engine starts another migration of the rule');
});

test('retry-failed is refused for a cancelled migration that has failed records', LIMIT, async t => {
  const w = world(t, { keys: ['P-1', 'P-2', 'P-3'] });
  w.behaviour['P-1'] = async () => { throw http400(); };
  const second = gate();
  w.behaviour['P-2'] = second.hook;
  const id = await w.start();
  await second.begun;
  w.migration.cancelMigration(id);
  second.release();
  await w.done();
  assert.deepEqual(items(w.db, id), ['P-1 FAILED', 'P-2 SYNCED', 'P-3 PENDING']);
  assert.deepEqual([w.db.getMigrationTask(id)!.status, w.db.getMigrationTask(id)!.retryableItems], ['CANCELLED', 0]);
  const before = stored(w.db, id);
  assert.throws(() => w.migration.resumeMigration(id, { retryFailed: true }), refused(409, NO_FAILED));
  assert.deepEqual(stored(w.db, id), before);
});

test('retry-failed syncs only the failed records again, on the same task, with their counters and errors reset', LIMIT, async t => {
  const w = world(t, { keys: ['P-1', 'P-2', 'P-3'] });
  w.behaviour['P-2'] = async () => { throw http400(); };
  w.behaviour['P-3'] = async () => { throw http400(); };
  const id = await w.run();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 3, processed: 3, success: 1, failed: 2,
    pauseReason: undefined, resumable: false, retryable: 2, errors: [`P-2: ${HTTP_400}`, `P-3: ${HTTP_400}`] });
  assert.throws(() => w.migration.resumeMigration(id), refused(409, CANNOT_RESUME));

  const second = gate();
  w.behaviour['P-2'] = second.hook;
  const retried = w.migration.resumeMigration(id, { retryFailed: true });
  assert.deepEqual([retried.id, retried.status, retried.totalItems, retried.processedItems, retried.successItems, retried.failedItems,
    retried.errors, retried.retryableItems], [id, 'RUNNING', 3, 1, 1, 0, [], 0]);
  await second.begun;
  assert.deepEqual(items(w.db, id), ['P-1 SYNCED', 'P-2 PENDING', 'P-3 PENDING']);
  second.release();
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 3, processed: 3, success: 2, failed: 1,
    pauseReason: undefined, resumable: false, retryable: 1, errors: [`P-3: ${HTTP_400}`] });
  assert.deepEqual(w.handled, ['P-1', 'P-2', 'P-3', 'P-2', 'P-3']);
  assert.deepEqual(w.listed, [undefined]);
  assert.equal(logs(w.db).filter(log => log.message === 'Historical migration retries 2 items that failed (JIRA_TO_FRESH) for rule "Rule"').length, 1);

  delete w.behaviour['P-3'];
  w.migration.resumeMigration(id, { retryFailed: true });
  await w.done();
  assert.deepEqual(row(w.db, id), { status: 'COMPLETED', listed: true, total: 3, processed: 3, success: 3, failed: 0,
    pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
  const before = stored(w.db, id);
  assert.throws(() => w.migration.resumeMigration(id, { retryFailed: true }), refused(409, NO_FAILED));
  assert.deepEqual(stored(w.db, id), before);
});

test('retry-failed is refused once retention purged the items; the counters stay', LIMIT, async t => {
  const w = world(t, { keys: ['P-1'] });
  w.behaviour['P-1'] = async () => { throw http400(); };
  const id = await w.run();
  assert.equal(w.db.getMigrationTask(id)!.retryableItems, 1);
  assert.equal(w.db.purgeExpired({ completedJobsHours: 24, failedJobsDays: 30, logsDays: 30 }, new Date(Date.now() + 100 * 86_400_000)).migrationItems, 1);
  assert.throws(() => w.migration.resumeMigration(id, { retryFailed: true }), refused(409, NO_FAILED));
  const task = w.db.getMigrationTask(id)!;
  assert.deepEqual([task.status, task.processedItems, task.failedItems, task.retryableItems, task.itemsStored], ['COMPLETED', 1, 1, 0, true]);
});

/** A PAUSED migration of the rule, as an operator's pause leaves it. */
function pausedTask(db: AppDatabase, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' = 'JIRA_TO_FRESH', id = 'task') {
  const site = direction === 'JIRA_TO_FRESH' ? connectionSiteKey('jira', TEST_JIRA_CONFIG) : connectionSiteKey('fresh', TEST_FRESH_CONFIG);
  db.createMigrationTask({ id, integrationId: RULE_ID, direction, totalItems: 1, processedItems: 0, successItems: 0, failedItems: 0,
    status: 'RUNNING', createdAt: '', updatedAt: '' }, site);
  db.addMigrationItems(id, [direction === 'JIRA_TO_FRESH' ? 'P-1' : '1']);
  db.completeMigrationListing(id);
  db.markMigrationStopping(id, 'PAUSING', 'OPERATOR');
  db.updateMigrationProgress(id, { status: 'PAUSED' });
  return id;
}

test('a paused migration can be deleted together with its item list', t => {
  const db = database(t);
  saveConnectedIntegration(db, rule());
  const id = pausedTask(db);
  assert.equal(stored(db, id).items.length, 1);
  assert.equal(db.deleteMigrationTask(id), 'DELETED');
  assert.deepEqual(stored(db, id), { task: undefined, items: [] });
});

test('a resume is refused with its reason and changes nothing', LIMIT, async t => {
  let paused = false;
  const w = world(t, { paused: () => paused });
  const { db, migration } = w;
  const id = pausedTask(db);
  const refuse = (taskId: string, status: number, message: string) => {
    const before = stored(db, taskId);
    assert.throws(() => migration.resumeMigration(taskId), refused(status, message));
    assert.deepEqual(stored(db, taskId), before, message);
  };
  const task = (taskId: string, status: MigrationTask['status'], kind: MigrationTask['kind'] = 'MIGRATION', site?: string) => db.createMigrationTask(
    { id: taskId, integrationId: RULE_ID, kind, direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0,
      status, createdAt: '', updatedAt: '' }, site);

  assert.throws(() => migration.resumeMigration('missing'), refused(404, 'Migration task not found'));
  task('reconcile', 'FAILED', 'RECONCILE');
  refuse('reconcile', 409, 'A link reconcile cannot be resumed; start it again');
  task('completed', 'COMPLETED', 'MIGRATION', 'site');
  task('cancelled', 'CANCELLED', 'MIGRATION', 'site');
  task('old', 'FAILED');
  task('failed-done', 'FAILED', 'MIGRATION', 'site');
  db.addMigrationItems('failed-done', ['P-1']);
  db.completeMigrationListing('failed-done');
  db.finishMigrationItem('failed-done', 'P-1', { status: 'SYNCED', reason: 'ok' });
  for (const other of ['completed', 'cancelled', 'old', 'failed-done']) refuse(other, 409, CANNOT_RESUME);

  db.saveIntegration(rule({ ...w.ids, enabled: false }));
  refuse(id, 400, 'Integration rule is disabled');
  db.saveIntegration(rule({ ...w.ids, direction: 'FRESH_TO_JIRA' }));
  refuse(id, 400, 'Integration direction (FRESH_TO_JIRA) does not permit JIRA_TO_FRESH');
  db.saveIntegration(rule({ jiraConnectionId: null, freshConnectionId: null }));
  refuse(id, 400, 'Jira or Freshworks connection is missing');
  db.saveIntegration(rule(w.ids));

  paused = true;
  refuse(id, 409, MAINTENANCE_START_ERROR);
  paused = false;

  task('other', 'RUNNING');
  refuse(id, 409, RUNNING_ELSEWHERE);
  db.updateMigrationProgress('other', { status: 'COMPLETED' });

  // The keys on the list name other records on another site: through another connection, or after the connection moved.
  const otherJira = addJiraConnection(db, { config: { baseUrl: 'https://other.atlassian.net' } });
  db.saveIntegration(rule({ ...w.ids, jiraConnectionId: otherJira }));
  refuse(id, 409, 'The rule reads Jira from another site now; start a new migration');
  db.saveIntegration(rule(w.ids));
  const jira = db.getConnection(w.ids.jiraConnectionId)!;
  db.saveConnection({ ...jira, config: { ...TEST_JIRA_CONFIG, baseUrl: 'https://moved.atlassian.net' } } as Connection);
  refuse(id, 409, 'The rule reads Jira from another site now; start a new migration');
  db.saveConnection(jira);

  const fromFresh = pausedTask(db, 'FRESH_TO_JIRA', 'fresh-task');
  for (const config of [{ domain: 'other.freshservice.com' }, { platform: 'freshdesk' as const }]) {
    const otherFresh = addFreshConnection(db, { config });
    db.saveIntegration(rule({ ...w.ids, freshConnectionId: otherFresh }));
    refuse(fromFresh, 409, 'The rule reads Freshworks from another site now; start a new migration');
  }

  // Another connection to the same site reads the same records.
  const sameSite = addJiraConnection(db, { name: 'Same site', config: { baseUrl: 'HTTPS://test.atlassian.net/' } });
  db.saveIntegration(rule({ ...w.ids, jiraConnectionId: sameSite }));
  assert.equal(migration.resumeMigration(id).status, 'RUNNING');
  await w.done();
  assert.deepEqual([db.getMigrationTask(id)!.status, w.handled], ['COMPLETED', ['P-1']]);

  // A deleted rule takes its tasks with it.
  assert.equal(db.deleteIntegration(RULE_ID).status, 'removed');
  assert.throws(() => migration.resumeMigration(fromFresh), refused(404, 'Migration task not found'));
});

test('a resume on an unreadable connection is refused with the fixed text of the connection', t => {
  const db = database(t);
  const ids = saveConnectedIntegration(db, rule());
  const id = pausedTask(db);
  (db as any).db.prepare('UPDATE connections SET config = ? WHERE id = ?').run('SECRET-TOKEN-123', ids.jiraConnectionId);
  const migration = new MigrationEngine(db, new SyncEngine(db));
  const before = stored(db, id);
  assert.throws(() => migration.resumeMigration(id), refused(409, `Jira connection "Jira" (${ids.jiraConnectionId}) cannot be read: `
    + 'its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup'));
  assert.deepEqual(stored(db, id), before);
});

// ---------------------------------------------------------------------------------------------------------------------
// The rule or the records change while the migration starts or lists
// ---------------------------------------------------------------------------------------------------------------------

test('a rule deleted or disabled during the count of a start gets no task', LIMIT, async t => {
  for (const [change, status, message] of [
    ['delete', 404, 'Integration rule not found'],
    ['disable', 400, 'Integration rule is disabled']
  ] as const) {
    const w = world(t);
    w.onCount.push(() => {
      if (change === 'delete') w.db.deleteIntegration(RULE_ID);
      else w.db.saveIntegration(rule({ ...w.ids, enabled: false }));
    });
    await assert.rejects(w.start(), refused(status, message));
    assert.deepEqual(w.db.getAllMigrationTasks(), [], change);
    assert.deepEqual(w.listed, [], change);
  }
});

test('a rule moved to another Jira site during the count of a start records the site it really reads', LIMIT, async t => {
  const w = world(t, { keys: ['P-1'] });
  const otherJira = addJiraConnection(w.db, { config: { baseUrl: 'https://other.atlassian.net' } });
  w.onCount.push(() => { w.db.saveIntegration(rule({ ...w.ids, jiraConnectionId: otherJira })); });
  const id = await w.run();
  assert.equal(w.db.getMigrationSourceSite(id), 'https://other.atlassian.net');
  assert.equal(w.db.getMigrationTask(id)!.status, 'COMPLETED');
});

test('every record is listed before the first sync; one listed twice as it moves between pages is synced once', LIMIT, async t => {
  // P-2 moves to the second page and P-1, updated again, to the third; P-5 is created after the second page was read.
  const w = world(t, { keys: ['P-1', 'P-2', 'P-3', 'P-4', 'P-5'], pages: [
    { keys: ['P-1', 'P-2'], next: '1' },
    { keys: ['P-2', 'P-3'], next: '2' },
    { keys: ['P-4', 'P-1', 'P-5'] }
  ] });
  const id = await w.run();
  assert.deepEqual(w.events, ['list', 'list 1', 'list 2', 'sync P-1', 'sync P-2', 'sync P-3', 'sync P-4', 'sync P-5']);
  assert.deepEqual(items(w.db, id), ['P-1 SYNCED', 'P-2 SYNCED', 'P-3 SYNCED', 'P-4 SYNCED', 'P-5 SYNCED']);
  const task = w.db.getMigrationTask(id)!;
  assert.deepEqual([task.status, task.totalItems, task.processedItems, task.successItems], ['COMPLETED', 5, 5, 5]);
});

test('a record created after the listing is not part of the migration', LIMIT, async t => {
  const keys = ['P-1'];
  const w = world(t, { keys });
  w.behaviour['P-1'] = async () => { keys.push('P-2'); };
  const id = await w.run();
  assert.deepEqual([w.handled, items(w.db, id), w.db.getMigrationTask(id)!.totalItems], [['P-1'], ['P-1 SYNCED'], 1]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The process dies during an item
// ---------------------------------------------------------------------------------------------------------------------

type Hook = () => void;

/** Fake Jira and Freshworks sites that keep their records over a restart of the process. */
function sites() {
  let clock = Date.parse('2026-11-28T09:00:00.000Z');
  const stamp = () => new Date(clock += 60_000).toISOString();
  const issues = new Map<string, any>();
  const tickets = new Map<number, any>();
  const creates = { issues: 0, tickets: 0 };
  /** Run once the next create has been stored, before it answers. */
  const afterCreate: Hook[] = [];
  const status = { name: 'Open', id: '1', statusCategory: { key: 'new' } };
  const addIssue = (key: string, fields: Record<string, unknown> = {}) => issues.set(key, { id: String(1000 + issues.size + 1), key,
    fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: `summary ${key}`, description: descriptionToAdf('<p>body</p>'),
      status, priority: { name: 'Medium' }, assignee: null, labels: [], attachment: [], updated: stamp(), ...fields } });
  const addTicket = (id: number, fields: Record<string, unknown> = {}) => tickets.set(id, { id, subject: `subject ${id}`,
    description: '<p>body</p>', description_text: 'body', status: 2, priority: 2, responder_id: null, type: 'Incident', tags: [], attachments: [],
    custom_fields: {}, updated_at: stamp(), ...fields });
  const jiraClient: any = {
    searchIssues: async () => ({ total: issues.size, issues: [...issues.keys()].map(key => ({ key })), isLast: true }),
    getIssue: async (key: string) => structuredClone(issues.get(key) ?? assert.fail(`no issue ${key}`)),
    createIssue: async (p: any) => {
      const key = `P-${100 + ++creates.issues}`;
      addIssue(key, { summary: p.summary, description: descriptionToAdf(p.description) });
      afterCreate.shift()?.();
      return { id: issues.get(key).id, key };
    },
    findCreationMarker: async (marker: string) => [...issues.values()]
      .filter(issue => adfToText(issue.fields.description).includes(marker)).map(issue => ({ id: issue.id, key: issue.key })),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async () => true,
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (key: string, fields: any, description?: any) => {
      const issue = issues.get(key);
      Object.assign(issue.fields, structuredClone(fields));
      if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
      issue.fields.updated = stamp();
    },
    matchesIssueJql: async () => true,
    getComments: async () => []
  };
  const freshClient: any = {
    filterTickets: async () => ({ tickets: [...tickets.keys()].map(id => ({ id })), total: tickets.size }),
    getUpdatedTickets: async (_since: string, page = 1) => page === 1 ? structuredClone([...tickets.values()]) : [],
    getTicket: async (id: number) => structuredClone(tickets.get(Number(id)) ?? assert.fail(`no ticket ${id}`)),
    createTicket: async (p: any) => {
      const id = 700 + ++creates.tickets;
      addTicket(id, { subject: p.subject, description: p.description, description_text: '' });
      afterCreate.shift()?.();
      return structuredClone(tickets.get(id));
    },
    updateTicket: async (id: number, payload: any) => {
      const ticket = tickets.get(Number(id));
      Object.assign(ticket, structuredClone(payload), { updated_at: stamp() });
      return structuredClone(ticket);
    },
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getConversations: async () => [],
    getTasks: async () => []
  };
  return { issues, tickets, creates, afterCreate, addIssue, addTicket, jiraClient, freshClient };
}

/** One server process over `file`; a second one over the same file is the process after a restart. */
function boot(t: TestContext, remote: ReturnType<typeof sites>, file: string) {
  const db = database(t, file);
  if (!db.getIntegration(RULE_ID)) saveConnectedIntegration(db, rule());
  const alertService: any = { sendFailureAlert: async () => true };
  const engine: any = new SyncEngine(db, alertService);
  engine.getClients = () => {
    const { jiraConnectionId, freshConnectionId } = db.getIntegration(RULE_ID)!;
    return { jiraConnectionId, freshConnectionId, jiraClient: remote.jiraClient, freshClient: remote.freshClient };
  };
  const migration = new MigrationEngine(db, engine);
  (migration as any).sleep = async () => {};
  const worker: any = new QueueWorker(db, engine, alertService, 2000, { concurrency: 1, jobTimeoutMs: 20_000, terminate: () => {} });
  const done = async () => { await Promise.allSettled([...(migration as any).activeTasks.values()]); };
  /** Runs the queued follow-up jobs until none is due. */
  const drain = async () => { for (let guard = 0; guard < 20 && await worker.processNext(); guard++); };
  return { db, migration, done, drain };
}

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  for (const point of ['the remote create and the link', 'the link and the item outcome'] as const) {
    test(`a crash between ${point} (${direction}): the resume finishes the pair and creates nothing twice`, LIMIT, async t => {
      // The dead process cannot record its failure in the closed database, and says so.
      t.mock.method(console, 'error', () => {});
      const fromJira = direction === 'JIRA_TO_FRESH';
      const remote = sites();
      const file = tempFile(t);
      const before = boot(t, remote, file);
      if (fromJira) remote.addIssue('P-1'); else remote.addTicket(7);
      const die = () => { before.db.close(); throw new Error('the process was killed'); };
      if (point === 'the remote create and the link') remote.afterCreate.push(die);
      else before.db.finishMigrationItem = die;
      const { id } = await before.migration.startMigration({ integrationId: RULE_ID, direction });
      await before.done();
      assert.deepEqual(remote.creates, fromJira ? { issues: 0, tickets: 1 } : { issues: 1, tickets: 0 });

      const after = boot(t, remote, file);
      const label = fromJira ? 'P-1' : '#7';
      const interrupted = after.db.getMigrationTask(id)!;
      assert.deepEqual([interrupted.status, interrupted.pauseReason, interrupted.listed, interrupted.processedItems], ['PAUSED', 'RESTART', true, 0]);
      assert.deepEqual(items(after.db, id), [`${label} PENDING`]);
      assert.equal(after.db.getSyncLinksByIntegration(RULE_ID).length, point === 'the link and the item outcome' ? 1 : 0);

      after.migration.resumeMigration(id);
      await after.done();
      await after.drain();
      assert.deepEqual(row(after.db, id), { status: 'COMPLETED', listed: true, total: 1, processed: 1, success: 1, failed: 0,
        pauseReason: undefined, resumable: false, retryable: 0, errors: [] });
      assert.deepEqual(items(after.db, id), [`${label} SYNCED`]);
      assert.deepEqual(remote.creates, fromJira ? { issues: 0, tickets: 1 } : { issues: 1, tickets: 0 });
      const links = after.db.getSyncLinksByIntegration(RULE_ID);
      assert.deepEqual(links.map(link => [link.jiraIssueKey, link.freshTicketId, link.metadata?.pendingCreationRecovery, linkState(link)]),
        [[...(fromJira ? ['P-1', 701] : ['P-101', 7]), undefined, 'ACTIVE']]);
      assert.doesNotMatch(fromJira ? remote.tickets.get(701).description : adfToText(remote.issues.get('P-101').fields.description), /syncintent/);
    });
  }
}
