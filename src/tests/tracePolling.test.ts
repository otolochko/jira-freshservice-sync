import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { PollingService } from '../services/polling/pollingService.js';
import type { FinishedTrace, TraceSink } from '../services/trace/traceContext.js';
import type { IntegrationRule } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/** Debug traces of polling cycles (Project Pitfalls §48): one POLL trace per rule × direction that passed its due check. */

class MemorySink implements TraceSink {
  readonly traces: FinishedTrace[] = [];
  write(trace: FinishedTrace): void { this.traces.push(trace); }
}

type Line = { level: string; msg: string; data?: any };
const linesOf = (trace: FinishedTrace): Line[] => JSON.parse(trace.body) as Line[];

function fixture(direction: IntegrationRule['direction'], extra: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  const rule: IntegrationRule = {
    id: 'rule', name: 'Traced polling', enabled: true, direction, conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra
  };
  const ids = saveConnectedIntegration(db, rule);
  const clients: any = {
    ...ids,
    jiraClient: { searchIssues: async () => ({ issues: [], isLast: true }) },
    freshClient: { getUpdatedTickets: async () => [] }
  };
  const sink = new MemorySink();
  const polling = new PollingService(db, { getClients: () => clients } as any, { traceSink: sink });
  return { db, rule, ids, clients, sink, polling };
}

test('a Jira cycle traces its JQL, the ids of each page, the enqueue results and ends FOUND', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    // P-2 already waits at the SWEEP tier: discovery raises it; P-3 waits at DISCOVERY: coalesced.
    f.db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-2'], { priority: QUEUE_PRIORITY.SWEEP });
    f.db.enqueuePollingEntities('rule', 'JIRA_TO_FRESH', ['P-3']);
    f.clients.jiraClient.searchIssues = async () => ({ issues: [{ key: 'P-1' }, { key: 'P-2' }, { key: 'P-3' }], isLast: true });
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 1);
    const [trace] = f.sink.traces;
    assert.equal(trace!.kind, 'POLL');
    assert.equal(trace!.runId, null);
    assert.equal(trace!.integrationId, 'rule');
    assert.equal(trace!.direction, 'JIRA_TO_FRESH');
    assert.equal(trace!.triggerSource, 'SCHEDULED');
    assert.equal(trace!.outcome, 'FOUND');
    assert.equal(trace!.failed, false);
    assert.deepEqual([...trace!.records].sort(), ['P-1', 'P-2', 'P-3']);
    const lines = linesOf(trace!);
    assert.ok(lines.some(line => /^JQL: project = "P" AND issuetype = "Task" AND updated >= "-\d+m"$/.test(line.msg)));
    assert.ok(lines.some(line => line.msg.startsWith('First cycle: records updated before ')), 'the first cycle names its window');
    assert.deepEqual(lines.find(line => line.msg.startsWith('Page 1: 3 issues'))?.data.keys, ['P-1', 'P-2', 'P-3']);
    const queued = lines.find(line => line.msg.startsWith('Queued 3:'));
    assert.deepEqual(queued?.data, { inserted: 1, coalesced: 1, raised: 1 });
    const jobs = lines.find(line => line.msg === 'Queue jobs')?.data as Array<{ id: string; action: string; jobId: string }>;
    assert.deepEqual(jobs.map(job => [job.id, job.action]), [['P-1', 'inserted'], ['P-2', 'raised'], ['P-3', 'coalesced']]);
    assert.ok(jobs.every(job => typeof job.jobId === 'string' && job.jobId));
    assert.ok(lines.some(line => line.msg.startsWith('Checkpoint advanced to ') && line.msg.includes('(FULL scan)')));
  } finally {
    f.db.close();
  }
});

test('a cycle that is not due writes no trace; Poll Now is the trigger of the one it starts', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    await f.polling.runOnce();
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 1, 'the second pass found the direction not due');
    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 2);
    assert.equal(f.sink.traces[1]!.triggerSource, 'POLL_NOW');
    assert.equal(f.sink.traces[1]!.outcome, 'EMPTY');
    assert.ok(!linesOf(f.sink.traces[1]!).some(line => line.msg.startsWith('First cycle')), 'a cycle completed before');
  } finally {
    f.db.close();
  }
});

test('Freshworks discovery traces every dropped ticket with its reason and routing values', async () => {
  const f = fixture('FRESH_TO_JIRA', { freshGroupId: 5 });
  try {
    const other = { ...f.rule, id: 'other', name: 'Other rule' };
    f.db.saveIntegration({ ...other, ...f.ids });
    f.db.saveSyncLink({ id: 'l', integrationId: 'other', jiraIssueId: '9', jiraIssueKey: 'P-9', freshTicketId: 3,
      lastSyncedAt: new Date().toISOString(), ...f.ids } as any);
    (f.db as any).db.prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, counterpart)
      VALUES ('ig', 'rule', 'FRESH', ?, '4', 'P-4')`).run(f.ids.freshConnectionId);
    f.clients.freshClient.getUpdatedTickets = async () => [
      { id: 1, group_id: 5 }, { id: 2, group_id: 6, type: 'Incident', department_id: 8 }, { id: 3, group_id: 5 }, { id: 4, group_id: 5 }
    ];
    await f.polling.runOnce();
    const trace = f.sink.traces.find(t => t.integrationId === 'rule')!;
    assert.equal(trace.outcome, 'FOUND');
    assert.deepEqual([...trace.records].sort(), ['#1', '#2', '#3', '#4'], 'discovered and dropped ids are both searchable');
    const lines = linesOf(trace);
    assert.ok(lines.some(line => line.msg.startsWith('Freshworks listing: updated_since=')));
    const drops = lines.find(line => line.msg === 'Page 1: 3 of 4 tickets not queued')?.data as Array<Record<string, unknown>>;
    assert.deepEqual(drops.map(drop => [drop.id, drop.reason]), [
      [2, "Ticket group ID '6' does not match rule group ID '5'"],
      [3, 'linked to another rule (other)'],
      [4, 'ignored record']
    ]);
    assert.deepEqual(drops[0], { id: 2, reason: "Ticket group ID '6' does not match rule group ID '5'", type: 'Incident', department_id: 8,
      group_id: 6, company_id: null, product_id: null, workspace_id: null });
    assert.deepEqual(lines.find(line => line.msg.startsWith('Queued 1:'))?.data, { inserted: 1, coalesced: 0, raised: 0 });
  } finally {
    f.db.close();
  }
});

test('a cycle with nothing to queue ends EMPTY', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 1);
    assert.equal(f.sink.traces[0]!.outcome, 'EMPTY');
    assert.equal(f.sink.traces[0]!.failed, false);
  } finally {
    f.db.close();
  }
});

test('a failed cycle ends FAILED with its category, delay and streak; the checkpoint is kept as before', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    f.clients.jiraClient.searchIssues = async () => { throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }); };
    await f.polling.runOnce();
    const [trace] = f.sink.traces;
    assert.equal(trace!.outcome, 'FAILED');
    assert.equal(trace!.failed, true);
    const failure = linesOf(trace!).find(line => line.level === 'ERROR' && line.msg.startsWith('Polling cycle failed'));
    assert.ok(failure);
    assert.equal(failure.data.streak, 1);
    assert.equal(typeof failure.data.category, 'string');
    assert.equal(typeof failure.data.delaySec, 'number');
    const state = f.db.getPollingStates()[0]!;
    assert.ok(state.lastError);
    assert.equal(state.lastCompletedAt, undefined);
  } finally {
    f.db.close();
  }
});

test('a cycle abandoned because the rule was disabled during a page read ends ABANDONED and writes no checkpoint', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    f.clients.jiraClient.searchIssues = async () => {
      f.db.saveIntegration({ ...f.rule, ...f.ids, enabled: false });
      return { issues: [{ key: 'P-1' }], isLast: true };
    };
    await f.polling.runOnce();
    const [trace] = f.sink.traces;
    assert.equal(trace!.outcome, 'ABANDONED');
    assert.equal(trace!.failed, false);
    assert.equal(f.db.getPollingStates()[0]!.lastCompletedAt, undefined);
  } finally {
    f.db.close();
  }
});

test('a rule without clients writes a short FAILED trace only when its state is written', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: IntegrationRule = {
      id: 'rule', name: 'Unassigned', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
      jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
      issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
      syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    db.saveIntegration(rule);
    const sink = new MemorySink();
    const polling = new PollingService(db, { getClients: () => null } as any, { traceSink: sink });
    await polling.runOnce();
    await polling.runOnce();
    assert.equal(sink.traces.length, 1, 'the unchanged reason inside its backoff is not rewritten, so not traced');
    assert.equal(sink.traces[0]!.kind, 'POLL');
    assert.equal(sink.traces[0]!.outcome, 'FAILED');
    assert.equal(sink.traces[0]!.reason, 'No Jira/Freshworks connection assigned');
    const lines = JSON.parse(sink.traces[0]!.body) as Array<{ msg: string }>;
    assert.ok(lines.some(line => /^First cycle: polling state created with checkpoint .+; records updated before it are not discovered/.test(line.msg)),
      'the trace of the write that created the state names its checkpoint as the first lower bound');
  } finally {
    db.close();
  }
});

test('the first-cycle line is written on the first cycle that runs, not on a later cycle after a failed first one', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    const search = f.clients.jiraClient.searchIssues;
    f.clients.jiraClient.searchIssues = async () => { throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }); };
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 1);
    assert.ok(linesOf(f.sink.traces[0]!).some(line => line.msg.startsWith('First cycle: records updated before ')), 'the first cycle');
    assert.equal(f.db.getPollingStates()[0]!.lastCompletedAt, undefined, 'it never completed');

    f.clients.jiraClient.searchIssues = search;
    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 2);
    assert.equal(f.sink.traces[1]!.outcome, 'EMPTY');
    assert.ok(!linesOf(f.sink.traces[1]!).some(line => line.msg.startsWith('First cycle')), 'an earlier cycle ran (and failed)');
    assert.ok(f.db.getPollingStates()[0]!.lastCompletedAt, 'this cycle completed');
  } finally {
    f.db.close();
  }
});

test('a state created on an earlier scan that did not run a cycle (schedule closed) still gets the first-cycle line on the first cycle', async () => {
  const f = fixture('JIRA_TO_FRESH');
  try {
    // What a scan outside the operating schedule leaves: the row, created before the schedule check, and no cycle.
    f.db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', new Date().toISOString());
    await f.polling.runOnce();
    assert.equal(f.sink.traces.length, 1);
    assert.ok(linesOf(f.sink.traces[0]!).some(line => line.msg.startsWith('First cycle: records updated before ')));
  } finally {
    f.db.close();
  }
});

test('getOrCreatePollingState reports only the call that inserted the row', () => {
  const { db } = fixture('JIRA_TO_FRESH');
  try {
    let created = 0;
    const first = db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', '2026-01-01T00:00:00.000Z', () => { created++; });
    const second = db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', '2026-02-01T00:00:00.000Z', () => { created++; });
    assert.equal(created, 1);
    assert.deepEqual(second, first, 'the second call returns the stored row unchanged');
  } finally {
    db.close();
  }
});
