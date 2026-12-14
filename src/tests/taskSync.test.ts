import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { handleJiraSubtask, syncFreshTasksToJira, syncJiraSubtasksToFresh } from '../services/sync/subtaskSync.js';
import { effectIdentity } from '../services/sync/sideEffectHelpers.js';
import type { SyncedTask } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

function fixture(dbPath = ':memory:') {
  const db = new AppDatabase(dbPath);
  const rule: any = { id: 'i', name: 'tasks', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS', fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: {}, issueLinking: {},
    subtaskSync: { enabled: true }, syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false,
    createdAt: '', updatedAt: '' };
  const ids = saveConnectedIntegration(db, rule);
  Object.assign(rule, ids);
  db.saveSyncLink({ id: 'link', integrationId: 'i', jiraIssueKey: 'P-1', jiraIssueId: '1', freshTicketId: 1, lastSyncedAt: '' } as any);
  const task = { id: 9, title: 'Completed Fresh task', status: 3 };
  const updates: any[] = [];
  let creations = 0;
  const issue = (title = task.title, status = 'To Do') => ({ key: 'P-2', fields: {
    parent: { key: 'P-1' }, issuetype: { subtask: true }, project: { key: 'P' },
    summary: title, status: { name: status }, priority: null, description: null, assignee: null
  } });
  const jiraClient: any = { createIssue: async () => { creations++; return { key: 'P-2' }; }, getIssue: async (key: string) => key === 'P-1' ? { fields: { subtasks: [] } } : issue() };
  const freshClient: any = { getTasks: async () => [task], createTask: async (_id: number, payload: any) => ({ id: 9, ...payload }),
    updateTask: async (_ticketId: number, _taskId: number, payload: any) => { updates.push(payload); Object.assign(task, payload); } };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient, freshClient, ...ids });
  db.getJiraConnectionConfig = () => ({}) as any;
  db.getFreshConnectionConfig = () => ({}) as any;
  const createFromFresh = () => engine.syncFreshTasksToJira(1, 'P-1', 'link', rule, jiraClient, freshClient);
  const poll = (title?: string, status?: string) => engine.handleJiraEvent({ issue: issue(title, status), integrationId: 'i' });
  return { db, ids, task, updates, jiraClient, freshClient, engine, rule, issue, createFromFresh, poll, creations: () => creations };
}

test('completed Fresh task survives creation defaults and repeated Jira polls without title prefix', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    await f.poll();
    await f.poll();
    assert.deepEqual(f.updates, []);
    assert.equal(f.task.status, 3);
    assert.equal(f.task.title, 'Completed Fresh task');
    const stored = f.db.getSyncedTaskByFreshId(1, 9, 'link')!;
    assert.deepEqual(stored.metadata, { origin: 'FRESH', jiraSnapshot: { title: f.task.title, status: 'to do' },
      freshSnapshot: { title: f.task.title, status: '3' } });
    assert.equal(stored.status, '3');
  } finally { f.db.close(); }
});

test('later genuine Jira title and status edits flow independently and do not echo', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    await f.poll('Edited Jira title');
    assert.deepEqual(f.updates, [{ title: 'Edited Jira title' }]);
    assert.equal(f.task.status, 3);
    await f.poll('Edited Jira title', 'In Progress');
    await f.poll('Edited Jira title', 'In Progress');
    assert.deepEqual(f.updates, [{ title: 'Edited Jira title' }, { status: 2 }]);
    assert.equal(f.task.title, 'Edited Jira title');
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.freshSnapshot!.status, '2');
  } finally { f.db.close(); }
});

test('Jira-origin tasks keep their key prefix and synchronize later changes', async () => {
  const f = fixture();
  try {
    await f.poll('Original Jira title', 'Done');
    const stored = f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!;
    assert.equal(stored.metadata!.origin, 'JIRA');
    assert.equal(stored.metadata!.freshSnapshot!.title, '[P-2] Original Jira title');
    await f.poll('Original Jira title', 'Done');
    assert.equal(f.updates.length, 0);
    await f.poll('Changed Jira title', 'In Progress');
    assert.deepEqual(f.updates, [{ title: '[P-2] Changed Jira title', status: 2 }]);
  } finally { f.db.close(); }
});


test('Jira subtasks created through a parent sweep persist an echo baseline', async () => {
  const f = fixture();
  try {
    const sub = f.issue('Parent-discovered task', 'Done');
    await f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [sub] } }, 1, 'link', f.freshClient, f.rule, f.jiraClient);
    await f.poll('Parent-discovered task', 'Done');
    assert.deepEqual(f.updates, []);
    assert.deepEqual(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.jiraSnapshot,
      { title: 'Parent-discovered task', status: 'done' });
  } finally { f.db.close(); }
});

test('legacy rows establish baselines without overwriting existing Fresh title or status', async () => {
  const f = fixture();
  try {
    f.db.saveSyncedTask({ id: 'task', syncLinkId: 'link', jiraSubtaskKey: 'P-2', freshTaskId: 9,
      freshTicketId: 1, status: '1', lastSyncedAt: '' });
    await f.poll();
    await f.poll();
    assert.deepEqual(f.updates, []);
    assert.equal(f.task.status, 3);
    assert.equal(f.task.title, 'Completed Fresh task');
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.status, '3');
    assert.deepEqual(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.freshSnapshot,
      { title: 'Completed Fresh task', status: '3' });
    await f.poll(undefined, 'In Progress');
    assert.deepEqual(f.updates, [{ status: 2 }]);
  } finally { f.db.close(); }
});

test('failed creation baseline read keeps the pair and first Jira poll only observes default status', async () => {
  const f = fixture();
  try {
    f.jiraClient.getIssue = async (key: string) => { if (key === 'P-1') return { fields: { subtasks: [] } }; throw new Error('read unavailable'); };
    await assert.rejects(f.createFromFresh(), /read unavailable/);
    assert.ok(f.db.getSyncedTaskByFreshId(1, 9, 'link'));
    await f.createFromFresh();
    assert.equal(f.creations(), 1);
    await f.poll();
    assert.deepEqual(f.updates, []);
    assert.equal(f.task.status, 3);
    await f.poll(undefined, 'In Progress');
    assert.deepEqual(f.updates, [{ status: 2 }]);
  } finally { f.db.close(); }
});

test('task snapshot migration preserves legacy rows and persists metadata across restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sync-'));
  const dbPath = path.join(directory, 'sync.db');
  let db: AppDatabase | undefined;
  try {
    const f = fixture(dbPath);
    db = f.db;
    const jiraConnectionId = f.ids.jiraConnectionId;
    const legacy: SyncedTask = { id: 'task', syncLinkId: 'link', jiraSubtaskKey: 'P-2', freshTaskId: 9,
      freshTicketId: 1, status: '3', lastSyncedAt: '' };
    db.saveSyncedTask(legacy);
    (db as any).db.exec('ALTER TABLE synced_tasks DROP COLUMN metadata');
    db.close();
    db = new AppDatabase(dbPath);
    assert.equal(db.getSyncedTaskByJiraKey('P-2', jiraConnectionId)!.status, '3');
    assert.equal(db.getSyncedTaskByJiraKey('P-2', jiraConnectionId)!.metadata, undefined);
    legacy.metadata = { origin: 'FRESH', jiraSnapshot: { title: 'Task', status: 'to do' }, freshSnapshot: { title: 'Task', status: '3' } };
    db.saveSyncedTask(legacy);
    db.close();
    db = new AppDatabase(dbPath);
    assert.deepEqual(db.getSyncedTaskByJiraKey('P-2', jiraConnectionId)!.metadata, legacy.metadata);
    assert.deepEqual(db.getSyncedTaskByFreshId(1, 9, 'link')!.metadata, legacy.metadata);
  } finally { db?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('parent sweeps update linked children and subsequent child and Fresh polls are echoes', async () => {
  const f = fixture();
  try {
    const sweep = (title: string, status: string) => f.engine.syncJiraSubtasksToFresh(
      { fields: { subtasks: [f.issue(title, status)] } }, 1, 'link', f.freshClient, f.rule, f.jiraClient);
    await sweep('Original', 'Open');
    await sweep('Edited', 'Resolved');
    await sweep('Edited', 'Resolved');
    await f.poll('Edited', 'Resolved');
    f.jiraClient.updateIssue = async () => assert.fail('Fresh echo must not update Jira');
    f.jiraClient.transitionIssueToStatus = async () => assert.fail('Fresh echo must not transition Jira');
    await f.createFromFresh();
    assert.deepEqual(f.updates, [{ title: '[P-2] Edited', status: 3 }]);
  } finally { f.db.close(); }
});

test('Fresh edits update Jira summary and task workflow status without echoing back', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    const writes: any[] = [];
    f.jiraClient.updateIssue = async (key: string, fields: any) => writes.push({ key, fields });
    f.jiraClient.transitionIssueToStatus = async (key: string, status: string) => { writes.push({ key, status }); return true; };
    f.task.title = 'Fresh edit'; f.task.status = 2;
    await f.createFromFresh();
    await f.createFromFresh();
    await f.poll('Fresh edit', 'In Progress');
    assert.deepEqual(writes, [{ key: 'P-2', fields: { summary: 'Fresh edit' } }, { key: 'P-2', status: 'In Progress' }]);
    assert.deepEqual(f.updates, []);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.status, '2');
    f.task.status = 3;
    await f.createFromFresh();
    assert.deepEqual(writes.at(-1), { key: 'P-2', status: 'Done' });
    f.task.status = 1;
    await f.createFromFresh();
    assert.deepEqual(writes.at(-1), { key: 'P-2', status: 'To Do' });
  } finally { f.db.close(); }
});

test('a Fresh task moving to Blocked (4) leaves the Jira sub-task alone and records the baseline; unknown statuses still throw', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    const writes: any[] = [];
    f.jiraClient.updateIssue = async (key: string, fields: any) => writes.push({ key, fields });
    f.jiraClient.transitionIssueToStatus = async (key: string, status: string) => { writes.push({ key, status }); return true; };
    f.task.status = 1;
    await f.createFromFresh();
    writes.length = 0;
    f.task.status = 4;
    await f.createFromFresh();
    assert.deepEqual(writes, []);
    const stored = f.db.getSyncedTaskByFreshId(1, 9, 'link')!;
    assert.equal(stored.status, '4');
    assert.equal(stored.metadata?.freshSnapshot?.status, '4');
    assert.equal(stored.metadata?.jiraSnapshot?.status, 'to do', 'the Jira baseline is unchanged');
    await f.createFromFresh();
    assert.deepEqual(writes, [], 'the next poll sees no change');
    f.task.status = 3;
    await f.createFromFresh();
    assert.deepEqual(writes, [{ key: 'P-2', status: 'Done' }]);
    f.task.status = 9;
    await assert.rejects(f.createFromFresh(), /Unsupported Freshworks task status 9/);
  } finally { f.db.close(); }
});

test('Fresh edits of Jira-origin titles strip only the matching key prefix', async () => {
  const f = fixture();
  try {
    await f.poll('Original', 'Done');
    const summaries: string[] = [];
    f.jiraClient.updateIssue = async (_key: string, fields: any) => summaries.push(fields.summary);
    f.task.title = '[P-2] Edited';
    await f.createFromFresh();
    await f.poll('Edited', 'Done');
    assert.deepEqual(summaries, ['Edited']);
    assert.deepEqual(f.updates, []);
    f.task.title = '[OTHER-9] Literal title';
    await f.createFromFresh();
    assert.equal(summaries.at(-1), '[OTHER-9] Literal title');
  } finally { f.db.close(); }
});

test('Fresh task statuses ignore ticket status mappings with different numeric meanings', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    f.rule.statusMappings = [{ freshStatus: 2, jiraStatus: 'Open', direction: 'FRESH_TO_JIRA' }];
    const statuses: string[] = [];
    f.jiraClient.transitionIssueToStatus = async (_key: string, status: string) => { statuses.push(status); return true; };
    f.task.status = 2;
    await f.createFromFresh();
    assert.deepEqual(statuses, ['In Progress']);
  } finally { f.db.close(); }
});

test('Fresh update failure retains failed baseline and retries only the failed field', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    let summaries = 0, transitions = 0;
    f.jiraClient.updateIssue = async () => { summaries++; };
    f.jiraClient.transitionIssueToStatus = async () => { transitions++; if (transitions === 1) throw new Error('transition unavailable'); return true; };
    f.task.title = 'New title'; f.task.status = 2;
    await assert.rejects(f.createFromFresh(), /transition unavailable/);
    let stored = f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!;
    assert.deepEqual(stored.metadata!.freshSnapshot, { title: 'New title', status: '3' });
    assert.equal(stored.metadata!.jiraSnapshot!.status, 'to do');
    await f.createFromFresh();
    stored = f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!;
    assert.equal(stored.metadata!.freshSnapshot!.status, '2');
    assert.equal(summaries, 1); assert.equal(transitions, 2); assert.equal(f.creations(), 1);
  } finally { f.db.close(); }
});

test('Jira parent update failures leave baselines retryable and continue other children', async () => {
  const f = fixture();
  try {
    await f.poll('Original', 'Open');
    const other: SyncedTask = { ...f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!, id: 'other', jiraSubtaskKey: 'P-3', freshTaskId: 10 };
    f.db.saveSyncedTask(other);
    const sweep = () => f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [
      f.issue('Changed', 'Done'), { ...f.issue('Other changed', 'Done'), key: 'P-3' }
    ] } }, 1, 'link', f.freshClient, f.rule, f.jiraClient);
    let fail = true;
    const delivered: number[] = [];
    f.freshClient.updateTask = async (_ticket: number, id: number) => {
      if (id === 9 && fail) throw new Error('Fresh unavailable');
      delivered.push(id);
    };
    await assert.rejects(sweep(), /Fresh unavailable/);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.jiraSnapshot!.title, 'Original');
    assert.deepEqual(delivered, [10]);
    fail = false;
    await sweep();
    assert.deepEqual(delivered, [10, 9]);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.jiraSnapshot!.title, 'Changed');
  } finally { f.db.close(); }
});

test('Fresh legacy rows observe both sides before propagating subsequent edits', async () => {
  const f = fixture();
  try {
    f.db.saveSyncedTask({ id: 'task', syncLinkId: 'link', jiraSubtaskKey: 'P-2', freshTaskId: 9,
      freshTicketId: 1, status: '1', lastSyncedAt: '' });
    const summaries: string[] = [];
    f.jiraClient.updateIssue = async (_key: string, fields: any) => summaries.push(fields.summary);
    await f.createFromFresh();
    assert.deepEqual(summaries, []);
    f.task.title = 'Fresh edit';
    await f.createFromFresh();
    assert.deepEqual(summaries, ['Fresh edit']);
  } finally { f.db.close(); }
});

test('sparse Jira child references hydrate before parent sweep updates', async () => {
  const f = fixture();
  try {
    await f.poll('Original', 'Done');
    f.jiraClient.getIssue = async () => f.issue('Hydrated edit', 'In Progress');
    await f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [{ key: 'P-2' }] } },
      1, 'link', f.freshClient, f.rule, f.jiraClient);
    assert.deepEqual(f.updates, [{ title: '[P-2] Hydrated edit', status: 2 }]);
  } finally { f.db.close(); }
});

test('failed Fresh title delivery leaves both baselines intact and does not block other tasks', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    f.db.saveSyncedTask({ ...f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!, id: 'other', jiraSubtaskKey: 'P-3', freshTaskId: 10 });
    f.freshClient.getTasks = async () => [f.task, { id: 10, title: 'Other edit', status: 3 }];
    f.task.title = 'Failed edit';
    let fail = true;
    const writes: string[] = [];
    f.jiraClient.updateIssue = async (key: string) => {
      if (key === 'P-2' && fail) throw new Error('summary unavailable');
      writes.push(key);
    };
    await assert.rejects(f.createFromFresh(), /summary unavailable/);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.freshSnapshot!.title, 'Completed Fresh task');
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.jiraSnapshot!.title, 'Completed Fresh task');
    assert.deepEqual(writes, ['P-3']);
    fail = false;
    await f.createFromFresh();
    assert.deepEqual(writes, ['P-3', 'P-2']);
  } finally { f.db.close(); }
});

test('unavailable Jira task transitions keep the status baseline for retry', async () => {
  const f = fixture();
  try {
    await f.createFromFresh();
    f.task.status = 2;
    f.jiraClient.transitionIssueToStatus = async () => false;
    await assert.rejects(f.createFromFresh(), /No Jira transition/);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.freshSnapshot!.status, '3');
    f.jiraClient.getIssue = async () => f.issue(undefined, 'In Progress');
    await f.createFromFresh();
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!.metadata!.freshSnapshot!.status, '2');
  } finally { f.db.close(); }
});

test('first parent sweep hydrates sparse unpaired children for creation title and status', async () => {
  const f = fixture();
  try {
    let reads = 0;
    f.jiraClient.getIssue = async () => { reads++; return f.issue('Discovered before parent pairing', 'Resolved'); };
    await f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [{ key: 'P-2' }] } },
      1, 'link', f.freshClient, f.rule, f.jiraClient);
    const stored = f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)!;
    assert.deepEqual(stored.metadata!.jiraSnapshot, { title: 'Discovered before parent pairing', status: 'resolved' });
    assert.deepEqual(stored.metadata!.freshSnapshot, { title: '[P-2] Discovered before parent pairing', status: '3' });
    assert.equal(reads, 1);
  } finally { f.db.close(); }
});

test('subtaskSync.direction gates subtask syncing per direction and handleJiraSubtask logs triggerSource and integrationId', async () => {
  const f = fixture();
  try {
    // 1. FRESH_TO_JIRA blocks handleJiraSubtask and syncJiraSubtasksToFresh, allows syncFreshTasksToJira.
    f.rule.subtaskSync = { enabled: true, direction: 'FRESH_TO_JIRA' };
    f.db.saveIntegration(f.rule);
    assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'MANUAL', issue: f.issue('Sub', 'Open'), integrationId: 'i' }), false);
    await f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [f.issue('Sub', 'Open')] } }, 1, 'link', f.freshClient, f.rule, f.jiraClient);
    assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId), null);

    await f.createFromFresh();
    assert.equal(f.creations(), 1);

    // 2. JIRA_TO_FRESH blocks syncFreshTasksToJira, allows handleJiraSubtask and preserves triggerSource on success/error logs.
    f.rule.subtaskSync = { enabled: true, direction: 'JIRA_TO_FRESH' };
    f.db.saveIntegration(f.rule);
    const f2 = fixture();
    try {
      f2.rule.subtaskSync = { enabled: true, direction: 'JIRA_TO_FRESH' };
      f2.db.saveIntegration(f2.rule);
      await f2.createFromFresh();
      assert.equal(f2.creations(), 0);

      assert.equal(await f2.engine.handleJiraEvent({ triggerSource: 'MIGRATION', issue: f2.issue('Sub', 'Open'), integrationId: 'i' }), true);
      const successLog = f2.db.getLogs(10).find(l => l.action === 'SYNC_SUBTASK' && l.status === 'SUCCESS');
      assert.equal(successLog?.triggerSource, 'MIGRATION');
      assert.equal(successLog?.integrationId, 'i');

      f2.freshClient.updateTask = async () => { throw new Error('task fail'); };
      await assert.rejects(
        f2.engine.handleJiraEvent({ triggerSource: 'MANUAL', issue: f2.issue('Edited', 'Done'), integrationId: 'i' }),
        /task fail/
      );
      const failLog = f2.db.getLogs(10).find(l => l.action === 'SYNC_SUBTASK' && l.status === 'FAILED');
      assert.equal(failLog?.triggerSource, 'MANUAL');
      assert.equal(failLog?.integrationId, 'i');
    } finally { f2.db.close(); }
  } finally { f.db.close(); }
});

test('handleJiraSubtask guards missing parent/marker and logs sanitized errors on create failure', async () => {
  const f = fixture();
  try {
    // Missing parent key or missing parent link or integration mismatch -> returns false cleanly
    assert.equal(await handleJiraSubtask(f.db, { key: 'P-2', fields: {} } as any, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i'), false);
    assert.equal(await handleJiraSubtask(f.db, { key: 'P-2', fields: { parent: { key: 'P-999' } } } as any, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i'), false);
    assert.equal(await handleJiraSubtask(f.db, f.issue('Sub', 'Open') as any, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'other-integration'), false);

    // Pending TASK_FRESH_TO_JIRA marker in subtask description prevents echo creation
    const marker = effectIdentity('TASK_FRESH_TO_JIRA', 'i', 'link', 9).marker;
    f.db.beginSideEffectIntent(`["TASK_FRESH_TO_JIRA","i","link",9]`, {
      kind: 'TASK_FRESH_TO_JIRA', integrationId: 'i', linkId: 'link', sourceId: '9', marker
    });
    const echoIssue: any = {
      key: 'P-2',
      fields: {
        parent: { key: 'P-1' },
        summary: 'Echo',
        status: { name: 'Open' },
        description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: marker }] }] }
      }
    };
    let created = 0;
    f.freshClient.createTask = async () => { created++; return { id: 9 }; };
    assert.equal(await handleJiraSubtask(f.db, echoIssue, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i', 'MANUAL'), false);
    assert.equal(created, 0);

    // Create failure logs SYNC_SUBTASK FAILED with sanitized error and rethrows
    f.freshClient.createTask = async () => { throw new Error('create failed Bearer super-secret-token'); };
    await assert.rejects(
      handleJiraSubtask(f.db, f.issue('New Sub', 'Open') as any, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i', 'MANUAL'),
      /create failed/
    );
    const failLog = f.db.getLogs(10).find(l => l.action === 'SYNC_SUBTASK' && l.status === 'FAILED');
    assert.equal(failLog?.jiraKey, 'P-2');
    assert.equal(failLog?.triggerSource, 'MANUAL');
    assert.doesNotMatch(failLog?.error ?? '', /super-secret-token/);
    assert.match(failLog?.error ?? '', /\[REDACTED\]/);
  } finally { f.db.close(); }
});

test('subtask listing handles empty lists and invalid Jira subtask recovery listing', async () => {
  const f = fixture();
  try {
    // 1. Empty / absent subtask lists are clean no-ops
    let calls = 0;
    f.jiraClient.getIssue = async () => { calls++; return { fields: { subtasks: [] } }; };
    f.freshClient.getTasks = async () => [];
    await syncJiraSubtasksToFresh(f.db, { key: 'P-1', fields: {} } as any, 1, 'link', f.freshClient, f.rule, f.jiraClient);
    await syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient);
    assert.equal(calls, 0);

    // 2. Invalid Jira subtask recovery listing (subtasks not an array) during recovery throws and prevents duplicate create
    f.freshClient.getTasks = async () => [f.task];
    const identity = effectIdentity('TASK_FRESH_TO_JIRA', f.rule.id, 'link', f.task.id);
    f.db.beginSideEffectIntent(`["TASK_FRESH_TO_JIRA","${f.rule.id}","link",${f.task.id}]`, {
      kind: 'TASK_FRESH_TO_JIRA', integrationId: f.rule.id, linkId: 'link', sourceId: String(f.task.id), marker: identity.marker
    });
    let creates = 0;
    f.jiraClient.createIssue = async () => { creates++; return { key: 'P-9' }; };
    f.jiraClient.getIssue = async () => ({ key: 'P-1', fields: { subtasks: null } });

    await assert.rejects(
      syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient),
      /Invalid Jira subtask recovery listing/
    );
    assert.equal(creates, 0);
    assert.ok(f.db.getLogs(10).some(l => l.action === 'SYNC_SUBTASK' && l.status === 'FAILED'));

    // 3. Empty subtasks array during recovery proceeds to createIssue cleanly
    f.jiraClient.getIssue = async (key: string) => key === 'P-1' ? { key: 'P-1', fields: { subtasks: [] } } : f.issue();
    await syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient);
    assert.equal(creates, 1);
    assert.ok(f.db.getSyncedTaskByFreshId(1, f.task.id, 'link'));
  } finally { f.db.close(); }
});

test('a Jira sub-task run is stamped with the revision of the parent rule it used', async () => {
  const f = fixture();
  try {
    f.db.saveIntegration({ ...f.db.getIntegration('i')!, name: 'tasks renamed' });
    await f.poll('Original Jira title', 'Done');
    const versions = ((f.db as any).db.prepare("SELECT DISTINCT rule_version AS v FROM sync_logs WHERE action = 'SYNC_SUBTASK'").all() as any[]).map(row => row.v);
    assert.deepEqual(versions, [2]);
  } finally { f.db.close(); }
});
