import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase, connectionSiteKey } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, MigrationItemDiagnostic, MigrationTask } from '../types/index.js';
import { TEST_JIRA_CONFIG, saveConnectedIntegration } from './helpers/connections.js';

/** JFSHD-164: the item list, its CSV export and the pause, resume and retry routes of a historical migration. */

const TOKEN = 'migration-items-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const COLUMNS = '\uFEFFrecord,status,reason,finishedAt,recordUrl\r\n';
const JIRA = 'https://test.atlassian.net/browse/';
const FRESH = 'https://test.freshservice.com/helpdesk/tickets/';

function rule(over: Partial<IntegrationRule> = {}): IntegrationRule {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], createdAt: '', updatedAt: '', ...over } as IntegrationRule;
}

async function fixture(t: TestContext) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const ids = saveConnectedIntegration(db, rule());
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService);
  const migrationEngine = new MigrationEngine(db, syncEngine, new RateLimitPause());
  (migrationEngine as any).sleep = async () => {};
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine });
  await app.ready();
  t.after(async () => {
    await migrationEngine.stop();
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });

  const get = (url: string) => app.inject({ method: 'GET', url, headers: admin });
  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: admin, payload });
  /** A migration with a listed item list; `outcomes` are recorded in the order of `keys`, the rest stay PENDING. */
  const task = (id: string, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', keys: string[],
    outcomes: Array<[MigrationItemDiagnostic['status'], string]> = [], status: MigrationTask['status'] = 'COMPLETED') => {
    db.createMigrationTask({ id, integrationId: 'rule', direction, totalItems: keys.length, processedItems: 0, successItems: 0, failedItems: 0,
      status: 'RUNNING', createdAt: '', updatedAt: '' }, connectionSiteKey('jira', TEST_JIRA_CONFIG));
    db.addMigrationItems(id, keys);
    db.completeMigrationListing(id);
    outcomes.forEach(([outcome, reason], index) => db.finishMigrationItem(id, keys[index], { status: outcome, reason }));
    db.updateMigrationProgress(id, { status });
  };
  return { db, ids, app, syncEngine, migrationEngine, get, post, task };
}

test('the items route filters, searches and pages the records of a migration', async t => {
  const f = await fixture(t);
  f.task('jira', 'JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6'], [
    ['SYNCED', 'Synchronized successfully'], ['FAILED', '100% done, then refused'], ['FAILED', '100 percent done'],
    ['SKIPPED', 'field a_b is empty'], ['SKIPPED', 'field aXb is empty']
  ]);
  f.task('fresh', 'FRESH_TO_JIRA', ['123', '1234', '12'], [['SYNCED', 'ok']]);

  const all = await f.get('/api/migration/tasks/jira/items');
  assert.equal(all.statusCode, 200);
  const page = all.json();
  assert.equal(page.nextAfter, null);
  assert.deepEqual(Object.keys(page.items[0]), ['id', 'itemKey', 'status', 'reason', 'timestamp']);
  assert.deepEqual(page.items.map((item: any) => [item.itemKey, item.status, item.reason, item.timestamp === null]), [
    ['P-1', 'SYNCED', 'Synchronized successfully', false], ['P-2', 'FAILED', '100% done, then refused', false],
    ['P-3', 'FAILED', '100 percent done', false], ['P-4', 'SKIPPED', 'field a_b is empty', false],
    ['P-5', 'SKIPPED', 'field aXb is empty', false], ['P-6', 'PENDING', null, true]
  ]);

  const keys = async (query: string, taskId = 'jira') => {
    const response = await f.get(`/api/migration/tasks/${taskId}/items?${query}`);
    assert.equal(response.statusCode, 200, `${query} ${response.body}`);
    return response.json().items.map((item: any) => item.itemKey);
  };
  assert.deepEqual(await keys('status=FAILED'), ['P-2', 'P-3']);
  assert.deepEqual(await keys('status=PENDING'), ['P-6']);
  assert.deepEqual(await keys('q=p-4'), ['P-4']);
  assert.deepEqual(await keys('q=PERCENT'), ['P-3']);
  // % and _ are searched as themselves.
  assert.deepEqual(await keys(`q=${encodeURIComponent('100%')}`), ['P-2']);
  assert.deepEqual(await keys('q=a_b'), ['P-4']);
  assert.deepEqual(await keys('q=%25'), ['P-2']);
  assert.deepEqual(await keys('q=_'), ['P-4']);
  assert.deepEqual(await keys('q=%5C'), []);
  assert.deepEqual(await keys('q=done&status=SKIPPED'), []);
  // A ticket is named and searched as #id.
  assert.deepEqual(await keys(`q=${encodeURIComponent('#123')}`, 'fresh'), ['#123', '#1234']);
  assert.deepEqual(await keys(`q=${encodeURIComponent('#12')}&status=SYNCED`, 'fresh'), ['#123']);
  assert.deepEqual(await keys('q=&status=&limit=&after=', 'fresh'), ['#123', '#1234', '#12']);

  const paged = async (limit: number) => {
    const pages: string[][] = [];
    for (let after: number | null = 0; after !== null;) {
      const body: any = (await f.get(`/api/migration/tasks/jira/items?limit=${limit}&after=${after}`)).json();
      pages.push(body.items.map((item: any) => item.itemKey));
      assert.equal(body.nextAfter, body.nextAfter === null ? null : body.items.at(-1).id);
      after = body.nextAfter;
    }
    return pages;
  };
  assert.deepEqual(await paged(4), [['P-1', 'P-2', 'P-3', 'P-4'], ['P-5', 'P-6']]);
  // A last page that is exactly full says that nothing follows.
  assert.deepEqual(await paged(3), [['P-1', 'P-2', 'P-3'], ['P-4', 'P-5', 'P-6']]);
});

test('the items route refuses a bad query and an unknown task', async t => {
  const f = await fixture(t);
  f.task('jira', 'JIRA_TO_FRESH', ['P-1']);
  for (const query of ['limit=0', 'limit=501', 'limit=abc', 'limit=1.5', 'after=-1', 'after=x', 'status=DONE', `q=${'x'.repeat(201)}`, 'page=2']) {
    const response = await f.get(`/api/migration/tasks/jira/items?${query}`);
    assert.deepEqual([response.statusCode, response.json()], [400, { error: 'Invalid migration items query' }], query);
  }
  assert.equal((await f.get('/api/migration/tasks/jira/items?limit=500')).statusCode, 200);
  const missing = await f.get('/api/migration/tasks/none/items');
  assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Migration task not found' }]);
  for (const url of ['/api/migration/tasks/jira/items', '/api/migration/tasks/jira/export']) {
    assert.equal((await f.app.inject({ method: 'GET', url })).statusCode, 401, url);
  }
});

test('the export of a migration is one CSV line per record in both directions, with the pending ones', async t => {
  const f = await fixture(t);
  f.task('jira', 'JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3', 'P-4'], [
    ['SYNCED', 'Synchronized successfully'], ['FAILED', '=HYPERLINK("x")'], ['SKIPPED', 'status "Done", not mapped\nsecond line']
  ], 'PAUSED');
  f.task('fresh', 'FRESH_TO_JIRA', ['7', '8'], [['SYNCED', '+1']]);
  const finished = (taskId: string) => f.db.listMigrationItems(taskId, { limit: 10 }).map(item => item.timestamp);

  const jira = await f.get('/api/migration/tasks/jira/export');
  assert.equal(jira.statusCode, 200);
  assert.deepEqual([jira.headers['content-type'], jira.headers['content-disposition'], jira.headers['cache-control']],
    ['text/csv; charset=utf-8', 'attachment; filename="migration-jira.csv"', 'no-store']);
  const at = finished('jira');
  assert.equal(jira.body, COLUMNS
    + `P-1,SYNCED,Synchronized successfully,${at[0]},${JIRA}P-1\r\n`
    + `P-2,FAILED,"'=HYPERLINK(""x"")",${at[1]},${JIRA}P-2\r\n`
    + `P-3,SKIPPED,"status ""Done"", not mapped\nsecond line",${at[2]},${JIRA}P-3\r\n`
    + `P-4,PENDING,,,${JIRA}P-4\r\n`);

  const fresh = await f.get('/api/migration/tasks/fresh/export');
  assert.equal(fresh.body, COLUMNS
    + `#7,SYNCED,'+1,${finished('fresh')[0]},${FRESH}7\r\n`
    + `#8,PENDING,,,${FRESH}8\r\n`);
});

test('the export reads a long item list page by page, every record once and in order', async t => {
  const f = await fixture(t);
  const keys = Array.from({ length: 2500 }, (_, i) => `P-${i + 1}`);
  f.task('long', 'JIRA_TO_FRESH', keys);
  const pages = t.mock.method(f.db, 'listMigrationItems');
  const response = await f.get('/api/migration/tasks/long/export');
  assert.equal(response.body, COLUMNS + keys.map(key => `${key},PENDING,,,${JIRA}${key}\r\n`).join(''));
  assert.deepEqual(pages.mock.calls.map(call => (call.arguments[1] as { limit: number }).limit), [1000, 1000, 1000]);
});

test('a task without an item list has no export', async t => {
  const f = await fixture(t);
  f.db.createMigrationTask({ id: 'reconcile', integrationId: 'rule', kind: 'RECONCILE', direction: 'BIDIRECTIONAL', totalItems: 0, processedItems: 0,
    successItems: 0, failedItems: 0, status: 'COMPLETED', createdAt: '', updatedAt: '' });
  const refused = await f.get('/api/migration/tasks/reconcile/export');
  assert.deepEqual([refused.statusCode, refused.json()], [409, { error: 'This task keeps no item list to export' }]);
  const missing = await f.get('/api/migration/tasks/none/export');
  assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Migration task not found' }]);
});

test('pause, resume and retry-failed answer with their status codes and are audited', async t => {
  const f = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const inFlight = new Promise<void>(resolve => { entered = resolve; });
  let failing = true;
  t.mock.method(f.syncEngine, 'getClients', () => ({ ...f.ids, freshClient: {},
    jiraClient: { searchIssues: async () => ({ total: 2, isLast: true, issues: [{ key: 'P-1' }, { key: 'P-2' }] }) } }) as any);
  t.mock.method(f.syncEngine, 'handleJiraEvent', async (event: any) => {
    if (event.issue.key === 'P-1') { entered(); await gate; }
    if (event.issue.key === 'P-2' && failing) throw new Error('refused');
    return true;
  });
  const done = () => Promise.all((f.migrationEngine as any).activeTasks.values());
  const answer = async (url: string) => {
    const response = await f.post(url);
    return [response.statusCode, response.json()];
  };
  const listed = async () => (await f.get('/api/migration/tasks')).json().tasks[0];
  const state = async () => {
    const task = await listed();
    return { status: task.status, itemsStored: task.itemsStored, listed: task.listed, pauseReason: task.pauseReason,
      resumable: task.resumable, retryableItems: task.retryableItems };
  };

  const started = await f.post('/api/migration/start', { integrationId: 'rule', direction: 'JIRA_TO_FRESH' });
  const id = started.json().task.id as string;
  await inFlight;
  assert.deepEqual(await answer('/api/migration/pause/none'), [404, { error: 'Migration task is not running' }]);
  assert.deepEqual(await answer(`/api/migration/resume/${id}`), [409, { error: 'This migration cannot be resumed; start a new one' }]);
  assert.deepEqual(await answer(`/api/migration/pause/${id}`), [200, { success: true }]);
  assert.deepEqual(await answer(`/api/migration/pause/${id}`), [404, { error: 'Migration task is not running' }]);
  release();
  await done();
  assert.deepEqual(await state(), { status: 'PAUSED', itemsStored: true, listed: true, pauseReason: 'OPERATOR', resumable: true, retryableItems: 0 });

  assert.deepEqual(await answer('/api/migration/resume/none'), [404, { error: 'Migration task not found' }]);
  assert.deepEqual(await answer(`/api/migration/retry-failed/${id}`), [409, { error: 'This migration has no failed records to retry' }]);
  f.db.saveIntegration({ ...f.db.getIntegration('rule')!, enabled: false });
  assert.deepEqual(await answer(`/api/migration/resume/${id}`), [400, { error: 'Integration rule is disabled' }]);
  f.db.saveIntegration({ ...f.db.getIntegration('rule')!, enabled: true });

  const resumed = await f.post(`/api/migration/resume/${id}`);
  assert.equal(resumed.statusCode, 202, resumed.body);
  assert.deepEqual([resumed.json().success, resumed.json().task.id, resumed.json().task.status], [true, id, 'RUNNING']);
  await done();
  assert.deepEqual(await state(), { status: 'COMPLETED', itemsStored: true, listed: true, pauseReason: undefined, resumable: false, retryableItems: 1 });
  assert.deepEqual(await answer(`/api/migration/resume/${id}`), [409, { error: 'This migration cannot be resumed; start a new one' }]);

  failing = false;
  const retried = await f.post(`/api/migration/retry-failed/${id}`);
  assert.equal(retried.statusCode, 202, retried.body);
  assert.deepEqual([retried.json().success, retried.json().task.id, retried.json().task.status, retried.json().task.failedItems],
    [true, id, 'RUNNING', 0]);
  await done();
  assert.equal((await listed()).successItems, 2);
  assert.deepEqual(await answer('/api/migration/retry-failed/none'), [404, { error: 'Migration task not found' }]);

  f.db.createMigrationTask({ id: 'reconcile', integrationId: 'rule', kind: 'RECONCILE', direction: 'BIDIRECTIONAL', totalItems: 0, processedItems: 0,
    successItems: 0, failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
  assert.deepEqual(await answer('/api/migration/pause/reconcile'), [409, { error: 'A link reconcile cannot be paused; cancel it instead' }]);
  assert.equal(f.db.getMigrationTask('reconcile')!.status, 'RUNNING');
  f.db.updateMigrationProgress('reconcile', { status: 'FAILED' });

  await f.migrationEngine.stop();
  for (const action of ['resume', 'retry-failed']) {
    assert.deepEqual(await answer(`/api/migration/${action}/${id}`), [503, { error: 'Migration engine is shutting down' }], action);
  }

  const audit = (await f.get('/api/audit/admin?resourceType=migration&limit=200')).json();
  const entries = audit.entries.filter((entry: any) => entry.resourceId === id && entry.outcome < 300)
    .map((entry: any) => [entry.action, entry.resourceType, entry.outcome]).reverse();
  assert.deepEqual(entries, [
    ['migration.start', 'migration', 200],
    ['migration.pause', 'migration', 200],
    ['migration.resume', 'migration', 202],
    ['migration.retry_failed', 'migration', 202]
  ]);
  // Refusals are audited under the same actions.
  assert.deepEqual([...new Set(audit.entries.filter((entry: any) => entry.resourceId === id && entry.outcome === 503)
    .map((entry: any) => entry.action))].sort(), ['migration.resume', 'migration.retry_failed']);
});

test('a rule whose stored configuration cannot be read refuses resume and retry-failed with a fixed reason', async t => {
  const f = await fixture(t);
  const add = (id: string, status: 'PAUSED' | 'COMPLETED') => {
    f.db.createMigrationTask({ id, integrationId: 'rule', direction: 'JIRA_TO_FRESH', totalItems: 1, processedItems: 0, successItems: 0, failedItems: 0,
      status: 'RUNNING', createdAt: '', updatedAt: '' }, 'site');
    f.db.addMigrationItems(id, ['P-1']);
    f.db.completeMigrationListing(id);
    if (status === 'COMPLETED') f.db.finishMigrationItem(id, 'P-1', { status: 'FAILED', reason: 'refused' });
    f.db.updateMigrationProgress(id, { status });
  };
  add('paused', 'PAUSED');
  add('failed', 'COMPLETED');
  (f.db as any).db.prepare("UPDATE integrations SET field_mappings = '{bad' WHERE id = 'rule'").run();
  for (const url of ['/api/migration/resume/paused', '/api/migration/retry-failed/failed']) {
    const response = await f.post(url);
    assert.deepEqual([response.statusCode, response.json()], [409, { error: "The rule's stored configuration cannot be read" }], url);
  }
});

test('the task list has the newest 50 tasks and every older one that is not finished', async t => {
  const f = await fixture(t);
  const add = (id: string, status: 'PAUSED' | 'COMPLETED', createdAt: string) => {
    f.db.createMigrationTask({ id, integrationId: 'rule', direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0,
      status: 'RUNNING', createdAt: '', updatedAt: '' }, 'site');
    f.db.updateMigrationProgress(id, { status });
    (f.db as any).db.prepare('UPDATE migration_tasks SET created_at = ? WHERE id = ?').run(createdAt, id);
  };
  add('old-finished', 'COMPLETED', '2026-01-01 00:00:00');
  add('old-paused', 'PAUSED', '2026-01-02 00:00:00');
  for (let i = 0; i < 50; i++) add(`new-${i}`, 'COMPLETED', `2026-02-01 00:00:${String(i).padStart(2, '0')}`);
  const ids = (await f.get('/api/migration/tasks')).json().tasks.map((task: { id: string }) => task.id);
  assert.deepEqual(ids, [...Array.from({ length: 50 }, (_, i) => `new-${49 - i}`), 'old-paused']);
});
