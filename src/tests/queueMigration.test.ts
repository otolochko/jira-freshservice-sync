import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import type { MigrationTask } from '../types/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

function queueRow(db: AppDatabase, id: string): any {
  return (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
}

const alerts = { sendFailureAlert: async () => false };

test('worker retries transient errors and immediately fails fatal errors', async () => {
  const db = new AppDatabase(':memory:');
  try {
    for (const [id, status] of [['transient', 429], ['fatal', 400]] as const) {
      db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 3 });
      const engine = { handleJiraEvent: async () => { throw { response: { status, headers: { 'retry-after': '75' } } }; } };
      const worker = new QueueWorker(db, engine as any, alerts as any);
      await (worker as any).processNext();
      const row = queueRow(db, id);
      assert.equal(row.status, status === 429 ? 'PENDING' : 'FAILED');
      assert.equal(row.attempts, status === 429 ? 0 : 1); // a rate limit pauses the worker without using an attempt
      if (status === 429) assert.ok(Date.parse(row.scheduled_at) > Date.now() + 70_000);
    }
  } finally { db.close(); }
});

test('worker stop drains an active job before resolving', async () => {
  const db = new AppDatabase(':memory:');
  const entered = deferred();
  const release = deferred();
  const engine = { handleJiraEvent: async () => { entered.resolve(); await release.promise; } };
  const worker = new QueueWorker(db, engine as any, alerts as any, 1);
  try {
    db.pushQueueJob({ id: 'drain', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 3 });
    worker.start();
    await entered.promise;
    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    assert.equal(db.getStats().queuePendingCount, 1);
    release.resolve();
    await stopping;
    assert.equal(queueRow(db, 'drain').status, 'COMPLETED');
  } finally { release.resolve(); await worker.stop(); db.close(); }
});

test('restart makes interrupted processing jobs claimable again', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sync-recovery-'));
  const filename = path.join(directory, 'sync.db');
  let db = new AppDatabase(filename);
  try {
    db.pushQueueJob({ id: 'interrupted', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 3 });
    assert.equal(db.claimNextJob()?.attempts, 1);
    (db as any).db.prepare("INSERT INTO integrations (id,name,jira_project_key,jira_issue_type,direction,field_mappings,conflict_resolution) VALUES ('legacy','legacy','TEST','Task','BIDIRECTIONAL','[]','JIRA_MASTER')").run();
    db.close();
    db = new AppDatabase(filename);
    assert.equal(db.getIntegration('legacy')?.conflictResolution, 'JIRA_WINS');
    assert.equal(db.claimNextJob()?.id, 'interrupted');
    assert.equal(queueRow(db, 'interrupted').attempts, 2);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('restart ends a CANCELLING migration task as CANCELLED and a RUNNING one as FAILED, freeing the rule (JFSHD-152)', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sync-recovery-'));
  const filename = path.join(directory, 'sync.db');
  let db = new AppDatabase(filename);
  try {
    db.saveIntegration({ id: 'rule', name: 'Rule', enabled: false, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS', fieldMappings: [], createdAt: '', updatedAt: '' } as any);
    const task = (id: string, status: MigrationTask['status'], kind: MigrationTask['kind'] = 'MIGRATION') => db.createMigrationTask({ id, integrationId: 'rule', kind,
      direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0, status, errors: [], createdAt: '', updatedAt: '' });
    task('running', 'RUNNING');
    task('cancelling', 'CANCELLING');
    task('cancelling-reconcile', 'CANCELLING', 'RECONCILE');
    task('done', 'COMPLETED');
    assert.equal(db.integrationIsBusy('rule'), true);
    assert.equal(db.hasRunningReconcile('rule'), true);
    db.close();
    db = new AppDatabase(filename);
    const statuses = Object.fromEntries(['running', 'cancelling', 'cancelling-reconcile', 'done'].map(id => [id, db.getMigrationTask(id)!.status]));
    assert.deepEqual(statuses, { running: 'FAILED', cancelling: 'CANCELLED', 'cancelling-reconcile': 'CANCELLED', done: 'COMPLETED' });
    assert.deepEqual(db.getMigrationTask('running')!.errors, ['Migration interrupted by server restart; start a new migration to resume.']);
    assert.deepEqual(db.getMigrationTask('cancelling')!.errors, []);
    assert.equal(db.integrationIsBusy('rule'), false);
    assert.equal(db.hasRunningMigration('rule'), false);
    assert.equal(db.hasRunningReconcile('rule'), false);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('only a RUNNING migration task turns CANCELLING; a final status is never overwritten (JFSHD-152)', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration({ id: 'rule', name: 'Rule', enabled: false, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS', fieldMappings: [], createdAt: '', updatedAt: '' } as any);
    const statuses: MigrationTask['status'][] = ['RUNNING', 'CANCELLING', 'COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED'];
    for (const status of statuses) db.createMigrationTask({ id: status, integrationId: 'rule', direction: 'JIRA_TO_FRESH', totalItems: 0,
      processedItems: 0, successItems: 0, failedItems: 0, status, createdAt: '', updatedAt: '' });
    assert.deepEqual(statuses.map(id => db.markMigrationCancelling(id)), [true, false, false, false, false, false]);
    assert.deepEqual(statuses.map(id => db.getMigrationTask(id)!.status), ['CANCELLING', 'CANCELLING', 'COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']);
    assert.deepEqual(statuses.map(id => db.deleteMigrationTask(id)), ['RUNNING', 'RUNNING', 'DELETED', 'DELETED', 'DELETED', 'DELETED']);
    assert.equal(db.markMigrationCancelling('missing'), false);
  } finally { db.close(); }
});

test('failed sync logs are included in dashboard counts', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.addLog({ id: 'failure', triggerSource: 'MANUAL', action: 'UPDATE_ISSUE', status: 'FAILED', message: 'failed' });
    assert.equal(db.getStats().errorLogsCount, 1);
  } finally { db.close(); }
});

function migrationFixture(handleJiraEvent: (event: any) => Promise<void | boolean>) {
  let task: any;
  const updates: any[] = [];
  const db = {
    getIntegration: () => ({ id: 'selected', jiraProjectKey: 'TEST', jiraIssueType: 'Task' }),
    createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => { Object.assign(task, update); updates.push(update); },
    markMigrationCancelling: () => { if (task.status !== 'RUNNING') return false; task.status = 'CANCELLING'; return true; }
  };
  const engine = {
    getClients: () => ({ jiraClient: { searchIssues: async () => ({ total: 2, issues: [{ key: 'TEST-1' }, { key: 'TEST-2' }] }) } }),
    handleJiraEvent
  };
  const migration = new MigrationEngine(db as any, engine as any);
  return { migration, getTask: () => task, updates };
}

test('migration preserves selected integration and cancellation while draining', async () => {
  const entered = deferred();
  const release = deferred();
  const events: any[] = [];
  const fixture = migrationFixture(async event => { events.push(event); entered.resolve(); await release.promise; });
  const task = await fixture.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  await entered.promise;
  fixture.migration.cancelMigration(task.id);
  assert.equal(fixture.getTask().status, 'CANCELLING', 'the item in flight keeps the task from its final status');
  let stopped = false;
  const stopping = fixture.migration.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release.resolve();
  await stopping;
  assert.equal(events.length, 1);
  assert.equal(events[0].integrationId, 'selected');
  assert.equal(fixture.getTask().status, 'CANCELLED');
  assert.equal(fixture.getTask().processedItems, 1);
  await assert.rejects(fixture.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }), /shutting down/);
});

test('Freshworks listing propagates upstream errors instead of ending migration', async () => {
  const client = new FreshClient({ domain: 'example.invalid', apiKey: 'test', product: 'freshservice' } as any);
  const failure = new Error('rate limited');
  (client as any).client = { get: async () => { throw failure; } };
  await assert.rejects(client.filterTickets('department_id:1'), error => error === failure);
});


test('upstream listing failure marks migration failed rather than completed', async () => {
  let task: any;
  const db = {
    getIntegration: () => ({ id: 'selected', freshDepartmentId: 1 }),
    createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => { Object.assign(task, update); },
    markMigrationCancelling: () => { if (task.status !== 'RUNNING') return false; task.status = 'CANCELLING'; return true; }
  };
  const engine = { getClients: () => ({ freshClient: { filterTickets: async () => { throw new Error('upstream unavailable'); } } }) };
  const migration = new MigrationEngine(db as any, engine as any);
  await migration.startMigration({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  await Promise.all((migration as any).activeTasks.values());
  assert.equal(task.status, 'FAILED');
  assert.deepEqual(task.errors, ['upstream unavailable']);
  migration.cancelMigration(task.id);
  assert.equal(task.status, 'FAILED');
});

test('worker drains backlog without the idle polling delay between jobs', async () => {
  const db = new AppDatabase(':memory:');
  const processed = deferred();
  let calls = 0;
  const worker = new QueueWorker(db, { handleJiraEvent: async () => { if (++calls === 2) processed.resolve(); } } as any, alerts as any, 10_000);
  let timeout: NodeJS.Timeout | undefined;
  try {
    for (const id of ['first', 'second']) db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1' }, maxAttempts: 3 });
    worker.start();
    // Trigger the initial poll now; the idle interval remains deliberately long.
    const slot = (worker as any).slots[0];
    clearTimeout(slot.timer);
    (worker as any).arm(slot, 0);
    await Promise.race([processed.promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('backlog waited for idle interval')), 500); })]);
    assert.equal(calls, 2);
  } finally { clearTimeout(timeout); await worker.stop(); db.close(); }
});

test('migration requests mapped Jira fields and updated timestamps', async () => {
  const requests: string[][] = [];
  const fixture = migrationFixture(async () => {});
  const migration = fixture.migration;
  (migration as any).db.getIntegration = () => ({ id: 'selected', jiraProjectKey: 'TEST', jiraIssueType: 'Task',
    fieldMappings: [{ jiraField: 'fields.customfield_12345.value' }], triggerFilters: { jiraFilters: [{ field: 'customfield_98765' }] } });
  (migration as any).syncEngine.getClients = () => ({ jiraClient: { searchIssues: async (_jql: string, _start: number, _size: number, fields: string[]) => {
    requests.push(fields);
    return { total: 1, issues: [{ key: 'TEST-1' }] };
  } } });
  await migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  await Promise.all((migration as any).activeTasks.values());
  assert.ok(requests[1].includes('customfield_12345'));
  assert.ok(requests[1].includes('customfield_98765'));
  assert.ok(requests[1].includes('updated'));
});

test('Freshworks dry run counts all pages while keeping preview small', async () => {
  const pages: number[] = [];
  const engine = { getClients: () => ({ freshClient: { filterTickets: async (_filter: string, page: number) => {
    pages.push(page);
    return { tickets: Array.from({ length: page === 1 ? 30 : 7 }, (_, id) => ({ id: page * 100 + id, department_id: 1 })) };
  } } }) };
  const migration = new MigrationEngine({ getIntegration: () => ({ freshDepartmentId: 1 }), getSyncLinkByFreshId: () => undefined } as any, engine as any);
  const result = await migration.dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  assert.equal(result.total, 37);
  assert.equal(result.preview.length, 10);
  assert.deepEqual(pages, [1, 2]);
});

test('Freshservice historical dry run and migration both request old tickets, or every ticket of the department', async () => {
  for (const department of [undefined, 42]) {
    const client = new FreshClient({ domain: 'example.invalid', apiKey: 'test', platform: 'freshservice' });
    const requests: any[] = [];
    (client as any).client = { get: async (url: string, options: any) => {
      requests.push({ url, ...options.params });
      const old = [{ id: 1, department_id: 42, created_at: '2010-01-01' }];
      if (url === '/api/v2/tickets/filter') return { data: { tickets: options.params.page === 1 ? old : [], total: 1 } };
      return { data: { tickets: options.params.updated_since === '1970-01-01T00:00:00Z' ? old : [] } };
    } };
    let task: any;
    const db = { getIntegration: () => ({ id: 'selected', freshDepartmentId: department }), getSyncLinkByFreshId: () => undefined,
      createMigrationTask: (value: any) => { task = { ...value }; },
      updateMigrationProgress: (_id: string, update: any) => Object.assign(task, update) };
    const events: any[] = [];
    const engine = { getClients: () => ({ freshClient: client }), handleFreshEvent: async (event: any) => { events.push(event); } };
    const migration = new MigrationEngine(db as any, engine as any);
    assert.equal((await migration.dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' })).total, 1);
    await migration.startMigration({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
    await Promise.all((migration as any).activeTasks.values());
    assert.equal(task.status, 'COMPLETED');
    assert.equal(events[0].ticket.id, 1);
    // The listing refuses department_id, so a department goes to the filter endpoint, which takes no updated_since (JFSHD-196).
    const expected = department ? { url: '/api/v2/tickets/filter', query: '"department_id:42"', page: 1 }
      : { url: '/api/v2/tickets', page: 1, per_page: 100, updated_since: '1970-01-01T00:00:00Z' };
    assert.ok(requests.length >= 2);
    for (const request of requests) assert.deepEqual(request, expected);
  }
});

test('incomplete Freshworks filtered pages fail migration instead of reporting completion', async () => {
  let task: any;
  const db = { getIntegration: () => ({ id: 'selected' }), getSyncLinkByFreshId: () => undefined, createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => Object.assign(task, update) };
  const engine = { getClients: () => ({ freshClient: { filterTickets: async () => ({ tickets: [{ id: 1 }], total: 2 }) } }),
    handleFreshEvent: async () => true };
  const migration = new MigrationEngine(db as any, engine as any);
  await migration.startMigration({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query: 'status:2' });
  await Promise.all((migration as any).activeTasks.values());
  assert.equal(task.status, 'FAILED');
  assert.match(task.errors[0], /incomplete result set/);
});

test('migration enforces department scope on every raw page even if the provider ignores it', async () => {
  let task: any;
  const db = { getIntegration: () => ({ id: 'selected' }), getSyncLinkByFreshId: () => undefined, createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => Object.assign(task, update) };
  const engine = { getClients: () => ({ freshClient: { filterTickets: async (_filter: string, page: number) => ({
    tickets: page === 1 ? Array.from({ length: 30 }, (_, id) => ({ id: id + 1, department_id: 7 })) : [{ id: 31, department_id: 42 }]
  }) } }), handleFreshEvent: async (event: any) => { seen.push(event.ticket.id); return true; } };
  const seen: number[] = [];
  const migration = new MigrationEngine(db as any, engine as any);
  const params = { integrationId: 'selected', direction: 'FRESH_TO_JIRA' as const, query: 'department_id:42' };
  assert.equal((await migration.dryRun(params)).total, 1);
  await migration.startMigration(params);
  await Promise.all((migration as any).activeTasks.values());
  assert.equal(task.status, 'COMPLETED');
  assert.deepEqual(seen, [31]);
});

test('Freshworks conversation listing traverses pages and supports Freshdesk arrays', async () => {
  const client = new FreshClient({ domain: 'example.invalid', apiKey: 'test' } as any);
  const pages: number[] = [];
  (client as any).client = { get: async (_url: string, options: any) => {
    const page = options.params.page;
    pages.push(page);
    return { data: Array.from({ length: page === 1 ? 30 : 2 }, (_, id) => ({ id: page * 100 + id })) };
  } };
  assert.equal((await client.getConversations(1)).length, 32);
  assert.deepEqual(pages, [1, 2]);
});

test('attachment identity does not confuse files sharing a name and size', () => {
  const db = new AppDatabase(':memory:');
  try {
    const sqlite = (db as any).db;
    sqlite.prepare("INSERT INTO integrations (id,name,jira_project_key,jira_issue_type,direction,field_mappings) VALUES ('rule','rule','TEST','Task','BIDIRECTIONAL','[]')").run();
    sqlite.prepare("INSERT INTO sync_links (id,integration_id,jira_issue_id,jira_issue_key,fresh_ticket_id) VALUES ('link','rule','1','TEST-1',1)").run();
    db.recordSyncedAttachment('link', 'jira-1', 123, 'same.txt', 10, 'first-hash');
    assert.equal(db.isAttachmentSynced('link', 'same.txt', 10, undefined, 'jira-2'), false);
    assert.equal(db.isAttachmentSynced('link', 'same.txt', 10, undefined, 'jira-1'), true);
    assert.equal(db.isAttachmentSynced('link', 'same.txt', 10, undefined, undefined, 123), true);
    assert.equal(db.isAttachmentSynced('link', 'same.txt', 10, 'second-hash'), false);
    assert.equal(db.isAttachmentSynced('link', 'renamed.txt', 11, 'first-hash'), true);
  } finally { db.close(); }
});


test('migration records skipped entities as processed without counting success', async () => {
  const fixture = migrationFixture(async () => false);
  await fixture.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  await Promise.all((fixture.migration as any).activeTasks.values());
  const task = fixture.getTask();
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.processedItems, 2);
  assert.equal(task.successItems, 0);
  assert.equal(task.failedItems, 0);
});

test('migration task deletion and clear operations in database', () => {
  const db = new AppDatabase(':memory:');
  try {
    const sqlite = (db as any).db;
    sqlite.prepare("INSERT INTO integrations (id,name,jira_project_key,jira_issue_type,direction,field_mappings) VALUES ('rule','rule','TEST','Task','BIDIRECTIONAL','[]')").run();

    db.createMigrationTask({
      id: 'task-1',
      integrationId: 'rule',
      direction: 'JIRA_TO_FRESH',
      status: 'COMPLETED',
      totalItems: 10,
      processedItems: 10,
      successItems: 10,
      failedItems: 0,
      errors: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    db.createMigrationTask({
      id: 'task-2',
      integrationId: 'rule',
      direction: 'FRESH_TO_JIRA',
      status: 'FAILED',
      totalItems: 5,
      processedItems: 1,
      successItems: 0,
      failedItems: 1,
      errors: ['Sample error message'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    db.createMigrationTask({
      id: 'task-3',
      integrationId: 'rule',
      direction: 'JIRA_TO_FRESH',
      status: 'RUNNING',
      totalItems: 20,
      processedItems: 0,
      successItems: 0,
      failedItems: 0,
      errors: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    assert.equal(db.getAllMigrationTasks().length, 3);
    assert.deepEqual(db.getMigrationTask('task-2')?.errors, ['Sample error message']);

    // Block deletion of RUNNING task and report NOT_FOUND for unknown task
    assert.equal(db.deleteMigrationTask('task-3'), 'RUNNING');
    assert.ok(db.getMigrationTask('task-3'));
    assert.equal(db.deleteMigrationTask('missing-task'), 'NOT_FOUND');

    // Delete single finished task
    assert.equal(db.deleteMigrationTask('task-1'), 'DELETED');
    assert.equal(db.getAllMigrationTasks().length, 2);
    assert.equal(db.getMigrationTask('task-1'), null);

    // Clear completed/failed/cancelled tasks (task-2 is FAILED, task-3 is RUNNING)
    const cleared = db.clearMigrationTasks();
    assert.equal(cleared, 1);
    assert.equal(db.getAllMigrationTasks().length, 1);
    assert.equal(db.getAllMigrationTasks()[0].id, 'task-3');
  } finally { db.close(); }
});

test('migration engine handles cursor pagination with nextPageToken', async () => {
  const pagesRequested: any[] = [];
  const db = {
    getIntegration: () => ({ id: 'selected', jiraProjectKey: 'TEST', jiraIssueType: 'Task' }),
    createMigrationTask: () => {},
    updateMigrationProgress: () => {}
  };
  const jiraClientMock = {
    searchIssues: async (_jql: string, _start: number, _size: number, _fields: string[], nextPageToken?: string) => {
      pagesRequested.push(nextPageToken);
      if (!nextPageToken) {
        return { total: 4, issues: [{ key: 'TEST-1' }, { key: 'TEST-2' }], nextPageToken: 'token-page-2', isLast: false };
      } else {
        return { total: 4, issues: [{ key: 'TEST-3' }, { key: 'TEST-4' }], isLast: true };
      }
    }
  };
  const processedIssues: string[] = [];
  const engine = {
    getClients: () => ({ jiraClient: jiraClientMock }),
    handleJiraEvent: async (ev: any) => { processedIssues.push(ev.issue.key); return true; }
  };
  const migration = new MigrationEngine(db as any, engine as any);
  await migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  await Promise.all((migration as any).activeTasks.values());

  assert.deepEqual(pagesRequested, [undefined, undefined, 'token-page-2']);
  assert.deepEqual(processedIssues, ['TEST-1', 'TEST-2', 'TEST-3', 'TEST-4']);
});

test('migration captures per-item diagnostics with exact skip reasons', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule = {
      id: 'rule-diag',
      name: 'Diagnostic Test Rule',
      enabled: true,
      jiraProjectKey: 'ISM',
      jiraIssueType: 'Task',
      direction: 'JIRA_TO_FRESH' as const,
      fieldMappings: []
    };
    db.saveIntegration(rule as any);

    let capturedDiagnostics: any[] = [];
    const dbMock = {
      getIntegration: (id: string) => db.getIntegration(id),
      getAllIntegrations: () => db.getAllIntegrations(),
      createMigrationTask: (task: any) => db.createMigrationTask(task),
      updateMigrationProgress: (id: string, updates: any) => {
        if (updates.diagnostics) capturedDiagnostics = updates.diagnostics;
        db.updateMigrationProgress(id, updates);
      },
      addLog: () => {}
    };

    const issues = [
      { key: 'ISM-1', fields: { project: { key: 'ISM' }, issuetype: { name: 'Task' }, summary: 'Task 1' } },
      { key: 'ISM-13', fields: { project: { key: 'ISM' }, issuetype: { name: '[System] Change' }, summary: 'Change 13' } }
    ];

    const jiraClientMock = {
      searchIssues: async () => ({ total: 2, issues, isLast: true })
    };

    const syncEngineMock = {
      getClients: () => ({ jiraClient: jiraClientMock }),
      handleJiraEvent: async (ev: any) => {
        if (ev.issue.fields.issuetype.name !== 'Task') {
          const reason = `Issue type '${ev.issue.fields.issuetype.name}' does not match rule configured type 'Task'`;
          if (typeof ev.onDiagnostic === 'function') {
            ev.onDiagnostic({ itemKey: ev.issue.key, status: 'SKIPPED', reason });
          }
          return false;
        }
        if (typeof ev.onDiagnostic === 'function') {
          ev.onDiagnostic({ itemKey: ev.issue.key, status: 'SYNCED', reason: 'Created Freshworks ticket from Jira ISM-1' });
        }
        return true;
      }
    };

    const migration = new MigrationEngine(dbMock as any, syncEngineMock as any);
    const task = await migration.startMigration({ integrationId: 'rule-diag', direction: 'JIRA_TO_FRESH' });
    await Promise.all((migration as any).activeTasks.values());

    assert.equal(capturedDiagnostics.length, 2);
    assert.equal(capturedDiagnostics[0].itemKey, 'ISM-1');
    assert.equal(capturedDiagnostics[0].status, 'SYNCED');

    assert.equal(capturedDiagnostics[1].itemKey, 'ISM-13');
    assert.equal(capturedDiagnostics[1].status, 'SKIPPED');
    assert.match(capturedDiagnostics[1].reason, /\[System\] Change/);

    const savedTask = db.getMigrationTask(task.id);
    assert.ok(savedTask?.diagnostics);
    assert.equal(savedTask.diagnostics.length, 2);
    assert.equal(savedTask.diagnostics[1].itemKey, 'ISM-13');
  } finally {
    db.close();
  }
});
