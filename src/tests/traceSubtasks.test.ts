import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { handleJiraSubtask, syncFreshTasksToJira, syncJiraSubtasksToFresh } from '../services/sync/subtaskSync.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import type { TraceLine } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const find = (trace: FinishedTrace, re: RegExp): TraceLine | undefined => linesOf(trace).find(line => re.test(line.msg));

function fixture(subtaskSync: any = { enabled: true }, overrides: Record<string, unknown> = {}) {
  const db = new AppDatabase(':memory:');
  const rule: any = { id: 'i', name: 'tasks', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS', fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: {}, issueLinking: {},
    subtaskSync, syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, createdAt: '', updatedAt: '', ...overrides };
  const ids = saveConnectedIntegration(db, rule);
  Object.assign(rule, ids);
  db.saveSyncLink({ id: 'link', integrationId: 'i', jiraIssueKey: 'P-1', jiraIssueId: '1', freshTicketId: 1, lastSyncedAt: '' } as any);
  const tasks: any[] = [{ id: 9, title: 'Task nine', status: 2 }, { id: 10, title: 'Task ten', status: 1 }];
  const subtask = (key = 'P-2', parent: string | null = 'P-1', description: any = null) => ({ key, fields: {
    parent: parent ? { key: parent } : undefined, issuetype: { subtask: true }, summary: 'Sub', status: { name: 'In Progress' }, description } });
  const jiraClient: any = { createIssue: async (p: any) => ({ key: p.summary === 'Task nine' ? 'P-30' : 'P-31' }), updateIssue: async () => {}, transitionIssueToStatus: async () => true, getIssue: async (key: string) => ({ key, fields: { summary: 'Sub', status: { name: 'To Do' }, description: null, subtasks: [] } }) };
  const freshClient: any = { getTasks: async () => tasks, createTask: async (_id: number, payload: any) => ({ id: 77, ...payload }), updateTask: async () => {} };
  return { db, ids, rule, tasks, subtask, jiraClient, freshClient };
}

async function traced<T>(fn: () => Promise<T>): Promise<{ result: T; trace: FinishedTrace }> {
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r' }, fn);
  assert.equal(traces.length, 1);
  return { result, trace: traces[0] };
}

test('a sub-task whose parent is not linked yet says so at INFO and keeps the line', async () => {
  const f = fixture();
  try {
    const run = () => handleJiraSubtask(f.db, f.subtask('P-2', 'P-9'), f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i');
    const { result, trace } = await traced(run);
    assert.equal(result, false);
    const line = find(trace, /parent P-9 is not linked/);
    assert.equal(line?.level, 'INFO');
    assert.match(line!.msg, /will sync once the parent is linked/);
    assert.equal(await run(), false, 'untraced run behaves the same');
  } finally { f.db.close(); }
});

test('the other silent returns of a sub-task run name their reason', async () => {
  const f = fixture();
  try {
    const run = (issue: any, integrationId = 'i') => handleJiraSubtask(f.db, issue, f.jiraClient, f.freshClient, f.ids.jiraConnectionId, integrationId);
    let r = await traced(() => run(f.subtask('P-2', null)));
    assert.equal(r.result, false);
    assert.match(find(r.trace, /has no parent/)!.msg, /no parent/);

    r = await traced(() => run(f.subtask(), 'other'));
    assert.equal(r.result, false);
    assert.match(find(r.trace, /another rule \(i\)/)!.msg, /another rule/);

    f.rule.subtaskSync = { enabled: false };
    f.db.saveIntegration(f.rule);
    r = await traced(() => run(f.subtask()));
    assert.equal(r.result, false);
    assert.equal(find(r.trace, /sub-task sync is off/)?.level, 'INFO');
    assert.equal(r.trace.outcome, 'SKIPPED');

    f.rule.subtaskSync = { enabled: true };
    f.rule.enabled = false;
    f.db.saveIntegration(f.rule);
    r = await traced(() => run(f.subtask()));
    assert.match(find(r.trace, /rule is disabled/)!.msg, /disabled/);

    f.rule.enabled = true;
    f.rule.direction = 'FRESH_TO_JIRA';
    f.db.saveIntegration(f.rule);
    r = await traced(() => run(f.subtask()));
    assert.match(find(r.trace, /one-way/)!.msg, /one-way/);
  } finally { f.db.close(); }
});

test('a pending side-effect marker is named', async () => {
  const f = fixture();
  try {
    const marker = '[###jira-sync-hub:effect|abc]';
    f.db.hasSideEffectMarker = () => true;
    const desc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: marker }] }] };
    const { result, trace } = await traced(() => handleJiraSubtask(f.db, f.subtask('P-2', 'P-1', desc), f.jiraClient, f.freshClient, f.ids.jiraConnectionId, 'i'));
    assert.equal(result, false);
    assert.equal(find(trace, /side-effect marker/)?.level, 'INFO');
  } finally { f.db.close(); }
});

test('the Freshservice task pass counts per reason and a traced run matches an untraced one', async () => {
  const run = async (withTrace: boolean) => {
    const f = fixture();
    try {
      await syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient);
      f.tasks[0].title = 'Renamed';
      const call = () => syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient);
      const trace = withTrace ? (await traced(call)).trace : (await call(), undefined);
      return { trace, rows: [9, 10].map(id => f.db.getSyncedTaskByFreshId(1, id, 'link')?.metadata) };
    } finally { f.db.close(); }
  };
  const a = await run(true);
  const b = await run(false);
  assert.deepEqual(a.rows, b.rows);
  const pass = find(a.trace!, /^Freshservice tasks → Jira sub-tasks:/);
  assert.equal(pass?.level, 'INFO');
  assert.deepEqual((pass!.data as any).counts, { updated: 1, unchanged: 1 });
  assert.equal(linesOf(a.trace!).filter(l => l.level === 'INFO' && /^Freshservice tasks/.test(l.msg)).length, 1);
});

test('the first Freshservice task pass counts created tasks; the Jira sub-task sweep counts too', async () => {
  const f = fixture();
  try {
    const { trace } = await traced(() => syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient));
    assert.deepEqual((find(trace, /^Freshservice tasks → Jira sub-tasks:/)!.data as any).counts, { created: 2 });
    assert.ok(find(trace, /Created Jira sub-task P-30 for Freshworks task #9/));

    const parent: any = { key: 'P-1', fields: { subtasks: [{ key: 'P-5' }] } };
    const sweep = await traced(() => syncJiraSubtasksToFresh(f.db, parent, 1, 'link', f.freshClient, f.rule, f.jiraClient));
    assert.deepEqual((find(sweep.trace, /^Jira sub-tasks → Freshworks tasks:/)!.data as any).counts, { created: 1 });
  } finally { f.db.close(); }
});

test('feature off is traced at INFO and Freshworks task status mapping at DEBUG', async () => {
  const f = fixture({ enabled: false });
  try {
    const { trace } = await traced(() => syncFreshTasksToJira(f.db, 1, 'P-1', 'link', f.rule, f.jiraClient, f.freshClient));
    assert.equal(find(trace, /not synced, sub-task sync is off/)?.level, 'INFO');
  } finally { f.db.close(); }
  const g = fixture();
  try {
    await syncFreshTasksToJira(g.db, 1, 'P-1', 'link', g.rule, g.jiraClient, g.freshClient);
    g.tasks[0].status = 3;
    const { trace } = await traced(() => syncFreshTasksToJira(g.db, 1, 'P-1', 'link', g.rule, g.jiraClient, g.freshClient));
    const line = find(trace, /Freshworks task status 3 → Jira status "Done"/);
    assert.equal(line?.level, 'DEBUG');
  } finally { g.db.close(); }
});
