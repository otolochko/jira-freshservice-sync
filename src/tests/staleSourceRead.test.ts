import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase, connectionSiteKey } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RecordBusyError } from '../services/sync/handlerSteps.js';
import { buildFreshBaseline, buildJiraBaseline, mappingSignatures } from '../services/sync/linkSnapshots.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import type { JiraClient } from '../services/jira/jiraClient.js';
import type { FreshClient } from '../services/freshservice/freshClient.js';
import type { FreshTicket, IntegrationRule, JiraIssue } from '../types/index.js';
import { addFreshConnection, addJiraConnection, TEST_JIRA_CONFIG } from './helpers/connections.js';

/**
 * JFSHD-124: the handlers read their source record before they take its lock. A run of the pair that holds the lock
 * is waited for without a read, and one that releases it during the read makes the run start over (RecordBusyError),
 * because the copy read may predate that run's writes.
 */

/** A promise the test resolves by hand, plus a flag promise that says the gated call began. */
function gate() {
  let release!: () => void, started!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  const begun = new Promise<void>(resolve => { started = resolve; });
  return { open, begun, release, started };
}

/** assert.rejects validator: a RecordBusyError for `lockKey` with the message historical migration matches. */
const busy = (lockKey: string) => (error: unknown) => {
  assert.ok(error instanceof RecordBusyError, `expected RecordBusyError, got ${String(error)}`);
  assert.equal(error.lockKey, lockKey);
  assert.equal(error.message, `Sync already in progress for ${lockKey}`);
  return true;
};

type Hook = () => Promise<void>;
interface FixtureOptions { linked?: boolean; subtaskSync?: boolean }

/**
 * Real database and SyncEngine with stateful fake providers: one Jira issue P-1 and one Freshworks ticket #1, linked as
 * `pair` when `linked`. A read returns the record as it was when the request was served, then awaits the next queued
 * hook, so a gated read hands back a copy that predates writes made meanwhile.
 */
function fixture(t: TestContext, options: FixtureOptions = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) };
  const rule = (id: string, jiraProjectKey: string): IntegrationRule => ({
    ...ids, id, name: id, enabled: true, jiraProjectKey, jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: options.subtaskSync === true, direction: 'BIDIRECTIONAL' },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  });
  db.saveIntegration(rule('i', 'P'));

  let tick = 0;
  /** Provider timestamps, one second apart in the order the test writes them. */
  const stamp = () => new Date(Date.UTC(2026, 0, 2, 0, 0, ++tick)).toISOString();
  const issues = new Map<string, JiraIssue>();
  issues.set('P-1', { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject',
    description: null, status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, updated: stamp() } });
  const tickets = new Map<number, FreshTicket>();
  tickets.set(1, { id: 1, subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null, updated_at: stamp() });

  const calls = { getIssue: 0, getTicket: 0, updateIssue: 0, transition: 0, createIssue: 0, updateTicket: 0, createTicket: 0, createTask: 0 };
  const hooks = { getIssue: [] as Hook[], getTicket: [] as Hook[], createTicket: [] as Hook[] };
  /** Every Jira write (field edit or transition) in order. */
  const jiraWrites: Array<Record<string, unknown>> = [];
  /** Every Freshworks ticket update payload in order. */
  const freshWrites: Array<Record<string, unknown>> = [];

  const jira = {
    getIssue: async (key: string) => {
      calls.getIssue++;
      const issue = issues.get(key);
      if (!issue) throw Object.assign(new Error(`Jira issue ${key} not found`), { status: 404, response: { status: 404 } });
      const served = structuredClone(issue);
      await hooks.getIssue.shift()?.();
      return served;
    },
    updateIssue: async (key: string, fields: Record<string, unknown>) => {
      calls.updateIssue++;
      jiraWrites.push({ key, ...fields });
      const issue = issues.get(key)!;
      if (typeof fields.summary === 'string') issue.fields!.summary = fields.summary;
      issue.fields!.updated = stamp();
    },
    transitionIssueToStatus: async (key: string, status: string) => {
      calls.transition++;
      jiraWrites.push({ key, status });
      const issue = issues.get(key)!;
      issue.fields!.status = { name: status };
      issue.fields!.updated = stamp();
      return true;
    },
    createIssue: async () => { calls.createIssue++; throw new Error('no Jira issue is created in these tests'); },
    validateFieldsAgainstEditMeta: async (_key: string, fields: Record<string, unknown>) => ({ validFields: fields, droppedFields: [] })
  };
  const fresh = {
    getTicket: async (id: number) => {
      calls.getTicket++;
      const ticket = tickets.get(id);
      if (!ticket) throw Object.assign(new Error(`Freshworks ticket ${id} not found`), { status: 404, response: { status: 404 } });
      const served = structuredClone(ticket);
      await hooks.getTicket.shift()?.();
      return served;
    },
    updateTicket: async (id: number, payload: Record<string, any>) => {
      calls.updateTicket++;
      freshWrites.push(payload);
      const ticket = tickets.get(id)!;
      for (const key of ['subject', 'description', 'status', 'priority'] as const) if (Object.hasOwn(payload, key)) Object.assign(ticket, { [key]: payload[key] });
      if (Object.hasOwn(payload, 'responderId')) ticket.responder_id = payload.responderId;
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    },
    createTicket: async (payload: Record<string, any>) => {
      calls.createTicket++;
      await hooks.createTicket.shift()?.();
      const ticket: FreshTicket = { id: 100 + calls.createTicket, subject: payload.subject, description: payload.description,
        status: payload.status ?? 2, priority: payload.priority ?? 2, responder_id: null, updated_at: stamp() };
      tickets.set(ticket.id, ticket);
      return structuredClone(ticket);
    },
    getTicketUrl: (id: number) => `https://fresh.invalid/tickets/${id}`,
    getTasks: async () => [],
    createTask: async (_ticketId: number, task: Record<string, unknown>) => { calls.createTask++; return { id: 500, ...task }; }
  };

  let alerts = 0;
  const engine = new SyncEngine(db, { sendFailureAlert: async () => { alerts++; } } as unknown as AlertService);
  engine.getClients = () => ({ jiraClient: jira as unknown as JiraClient, freshClient: fresh as unknown as FreshClient, ...ids });
  const internals = engine as unknown as { activeLocks: Set<string>; lockBusySince: (key: string, mark: number) => boolean };

  if (options.linked) {
    const integration = db.getIntegration('i')!;
    const jiraBaseline = buildJiraBaseline(issues.get('P-1')!, integration);
    const freshBaseline = buildFreshBaseline(tickets.get(1)!, integration);
    db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
      jiraChecksum: jiraBaseline.checksum, freshChecksum: freshBaseline.checksum, lastSyncedAt: '2026-01-02T00:00:00.000Z',
      metadata: { jiraSnapshot: jiraBaseline.snapshot, freshSnapshot: freshBaseline.snapshot,
        jiraMappingSignatures: mappingSignatures(integration, 'JIRA_TO_FRESH'), freshMappingSignatures: mappingSignatures(integration, 'FRESH_TO_JIRA') } });
  }

  const logCount = () => ((db as any).db.prepare('SELECT COUNT(*) AS n FROM sync_logs').get() as { n: number }).n;
  /** A Jira edit made by a user: changes the issue and its `updated` time. */
  const editIssue = (key: string, change: { summary?: string; status?: string }) => {
    const fields = issues.get(key)!.fields!;
    if (change.summary !== undefined) fields.summary = change.summary;
    if (change.status !== undefined) fields.status = { name: change.status };
    fields.updated = stamp();
  };
  /** A Freshworks edit made by an agent: changes the ticket and its `updated_at` time. */
  const editTicket = (id: number, change: { subject?: string; status?: number }) => {
    const ticket = tickets.get(id)!;
    if (change.subject !== undefined) ticket.subject = change.subject;
    if (change.status !== undefined) ticket.status = change.status;
    ticket.updated_at = stamp();
  };
  /** Polling payloads that carry only the record id, so the handler reads the record. */
  const jiraIdEvent = (key = 'P-1', integrationId = 'i') => engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId, issue: { key } as JiraIssue });
  const freshIdEvent = (id = 1, integrationId = 'i') => engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId, ticket: { id } as FreshTicket });

  return {
    db, ids, rule, engine, internals, calls, hooks, jiraWrites, freshWrites, issues, tickets, stamp,
    editIssue, editTicket, jiraIdEvent, freshIdEvent, logCount,
    get alerts() { return alerts; },
    locks: () => [...internals.activeLocks].sort()
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Pre-read check
// ---------------------------------------------------------------------------------------------------------------------

test('pre-read: a held pair lock rejects both handlers with RecordBusyError before any read, log entry or alert', async t => {
  const f = fixture(t, { linked: true });
  const g = gate();
  const holder = f.engine.withLinkLock('pair', async () => { g.started(); await g.open; return 'held'; });
  await g.begun;
  const before = f.locks();
  assert.deepEqual(before, ['link:pair']);

  await assert.rejects(f.jiraIdEvent(), busy('link:pair'));
  await assert.rejects(f.freshIdEvent(), busy('link:pair'));
  // MANUAL always re-reads the record; the check comes first all the same.
  await assert.rejects(f.engine.handleJiraEvent({ triggerSource: 'MANUAL', integrationId: 'i', issue: { key: 'P-1' } as JiraIssue }), busy('link:pair'));
  await assert.rejects(f.engine.handleFreshEvent({ triggerSource: 'MANUAL', integrationId: 'i', ticket: { id: 1 } as FreshTicket }), busy('link:pair'));

  assert.equal(f.calls.getIssue, 0);
  assert.equal(f.calls.getTicket, 0);
  assert.equal(f.logCount(), 0);
  assert.equal(f.alerts, 0);
  assert.deepEqual(f.locks(), before, 'RecordBusyError neither takes nor releases a lock');

  g.release();
  assert.deepEqual(await holder, { acquired: true, value: 'held' });
  assert.equal(f.internals.activeLocks.size, 0);
});

test('pre-read: a held new-record lock (jira:CONN:KEY, fresh:CONN:ID) rejects an unlinked record without a read', async t => {
  const f = fixture(t);
  const jiraKey = `jira:${f.ids.jiraConnectionId}:P-1`;
  const freshKey = `fresh:${f.ids.freshConnectionId}:1`;
  const g = gate();
  const holder = f.engine.withRecordLocks([jiraKey, freshKey], async () => { g.started(); await g.open; });
  await g.begun;
  const before = f.locks();

  await assert.rejects(f.jiraIdEvent(), busy(jiraKey));
  await assert.rejects(f.freshIdEvent(), busy(freshKey));

  assert.equal(f.calls.getIssue + f.calls.getTicket, 0);
  assert.equal(f.calls.createTicket + f.calls.createIssue, 0);
  assert.equal(f.logCount(), 0);
  assert.equal(f.alerts, 0);
  assert.deepEqual(f.locks(), before);
  g.release();
  await holder;
  assert.equal(f.internals.activeLocks.size, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Released during the read
// ---------------------------------------------------------------------------------------------------------------------

test('Freshworks -> Jira: the pair lock taken and released during the ticket read rejects before any Jira write; a rerun syncs', async t => {
  const f = fixture(t, { linked: true });
  f.editTicket(1, { subject: 'edited in Fresh' });
  const g = gate();
  let otherRun: { acquired: boolean; value?: string } | undefined;
  f.hooks.getTicket.push(async () => {
    // Another run of the pair starts and finishes while this read is in flight.
    otherRun = await f.engine.withLinkLock('pair', async () => 'other run');
    g.started();
    await g.open;
  });
  const run = f.freshIdEvent();
  await g.begun;
  assert.deepEqual(otherRun, { acquired: true, value: 'other run' });
  g.release();

  await assert.rejects(run, busy('link:pair'));
  assert.equal(f.calls.getTicket, 1);
  assert.deepEqual(f.jiraWrites, []);
  assert.equal(f.calls.createIssue, 0);
  assert.equal(f.logCount(), 0);
  assert.equal(f.alerts, 0);
  assert.equal(f.internals.activeLocks.size, 0);

  assert.equal(await f.freshIdEvent(), true);
  assert.deepEqual(f.jiraWrites, [{ key: 'P-1', summary: 'edited in Fresh' }]);
  assert.equal(f.issues.get('P-1')!.fields!.summary, 'edited in Fresh');
  assert.equal(f.alerts, 0);
  assert.equal(f.internals.activeLocks.size, 0);
});

test('Jira -> Freshworks: the pair lock taken and released during the issue read rejects before any Freshworks write; a rerun syncs', async t => {
  const f = fixture(t, { linked: true });
  f.editIssue('P-1', { summary: 'edited in Jira' });
  const g = gate();
  f.hooks.getIssue.push(async () => { g.started(); await g.open; });
  const run = f.jiraIdEvent();
  await g.begun;
  assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'other run'), { acquired: true, value: 'other run' });
  g.release();

  await assert.rejects(run, busy('link:pair'));
  assert.equal(f.calls.getIssue, 1);
  assert.equal(f.calls.getTicket, 0, 'no LAST_WINS target read either');
  assert.deepEqual(f.freshWrites, []);
  assert.equal(f.calls.createTicket, 0);
  assert.equal(f.logCount(), 0);
  assert.equal(f.alerts, 0);
  assert.equal(f.internals.activeLocks.size, 0);

  assert.equal(await f.jiraIdEvent(), true);
  assert.deepEqual(f.freshWrites, [{ subject: 'edited in Jira' }]);
  assert.equal(f.tickets.get(1)!.subject, 'edited in Jira');
  assert.equal(f.internals.activeLocks.size, 0);
});

/**
 * The interleaving the check exists for: a Freshworks edit (subject) queues a Freshworks -> Jira run whose ticket read
 * is served before a Jira status change is synced to Freshworks by a Jira -> Freshworks run of the pair. The copy the
 * first run gets back still holds the old status; LAST_WINS compares the Jira issue with the Jira baseline the second
 * run just advanced, sees no Jira change and would copy the old Freshworks status back to Jira.
 */
async function lastWinsInterleaving(f: ReturnType<typeof fixture>) {
  f.editTicket(1, { subject: 'edited in Fresh' });
  const g = gate();
  f.hooks.getTicket.push(async () => { g.started(); await g.open; });
  const freshToJira = f.freshIdEvent();
  await g.begun;

  f.editIssue('P-1', { status: 'In Progress' });
  assert.equal(await f.jiraIdEvent(), true);
  assert.deepEqual(f.freshWrites, [{ status: 3 }]);
  assert.equal(f.tickets.get(1)!.status, 3);
  f.jiraWrites.length = 0;

  g.release();
  return freshToJira;
}

test('LAST_WINS: a Freshworks -> Jira run whose ticket read predates a Jira -> Freshworks status write does not revert Jira', async t => {
  const f = fixture(t, { linked: true });
  const freshToJira = lastWinsInterleaving(f);
  await assert.rejects(freshToJira, busy('link:pair'));
  assert.deepEqual(f.jiraWrites, [], 'the stale status 2 (To Do) is not written to Jira');
  assert.equal(f.issues.get('P-1')!.fields!.status!.name, 'In Progress');
  assert.equal(f.internals.activeLocks.size, 0);

  // The rerun reads the current ticket: the subject edit reaches Jira, the status written by Jira -> Freshworks stays.
  assert.equal(await f.freshIdEvent(), true);
  assert.deepEqual(f.jiraWrites, [{ key: 'P-1', summary: 'edited in Fresh' }]);
  assert.equal(f.issues.get('P-1')!.fields!.status!.name, 'In Progress');
  assert.equal(f.issues.get('P-1')!.fields!.summary, 'edited in Fresh');
  assert.equal(f.tickets.get(1)!.status, 3);
  assert.equal(f.alerts, 0);
  assert.equal(f.internals.activeLocks.size, 0);
});

test('LAST_WINS control: with only the held-lock check the same interleaving reverts the Jira status (the scenario is real)', async t => {
  const f = fixture(t, { linked: true });
  // The check as it was before JFSHD-124: a lock counts only while it is held.
  f.internals.lockBusySince = key => f.internals.activeLocks.has(key);
  const freshToJira = lastWinsInterleaving(f);
  assert.equal(await freshToJira, true);
  assert.ok(f.jiraWrites.some(write => write.status === 'To Do'), `expected a revert to To Do, got ${JSON.stringify(f.jiraWrites)}`);
  assert.equal(f.issues.get('P-1')!.fields!.status!.name, 'To Do');
  assert.equal(f.internals.activeLocks.size, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Full-record events
// ---------------------------------------------------------------------------------------------------------------------

test('full-record events (no read) sync as before when nothing holds the lock, also after an earlier release', async t => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const f = fixture(t, { linked: true });
    // A run of the pair that finished before this event began does not make it start over.
    assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'earlier run'), { acquired: true, value: 'earlier run' });
    if (direction === 'JIRA_TO_FRESH') {
      f.editIssue('P-1', { summary: 'edited in Jira' });
      const issue = structuredClone(f.issues.get('P-1')!);
      assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'i', issue }), true);
      assert.equal(f.calls.getIssue, 0, 'the event carried the whole issue');
      assert.deepEqual(f.freshWrites, [{ subject: 'edited in Jira' }]);
    } else {
      f.editTicket(1, { subject: 'edited in Fresh' });
      const ticket = structuredClone(f.tickets.get(1)!);
      assert.equal(await f.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: 'i', ticket }), true);
      assert.equal(f.calls.getTicket, 0, 'the event carried the whole ticket');
      assert.deepEqual(f.jiraWrites, [{ key: 'P-1', summary: 'edited in Fresh' }]);
    }
    assert.equal(f.alerts, 0);
    assert.equal(f.internals.activeLocks.size, 0, direction);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Sub-task branch
// ---------------------------------------------------------------------------------------------------------------------

test('Jira sub-task: the parent pair lock released during the sub-task read rejects before a task is written; a rerun mirrors it', async t => {
  const f = fixture(t, { linked: true, subtaskSync: true });
  f.issues.set('P-2', { id: '2', key: 'P-2', fields: { project: { key: 'P' }, issuetype: { name: 'Sub-task', subtask: true },
    parent: { key: 'P-1' }, summary: 'child', description: null, status: { name: 'To Do' }, priority: { name: 'Medium' },
    assignee: null, updated: f.stamp() } });
  const g = gate();
  f.hooks.getIssue.push(async () => { g.started(); await g.open; });
  const run = f.jiraIdEvent('P-2');
  await g.begun;
  // The sub-task's own key is not locked by anyone; the parent pair is held and released meanwhile.
  assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'parent run'), { acquired: true, value: 'parent run' });
  g.release();

  await assert.rejects(run, busy('link:pair'));
  assert.equal(f.calls.createTask, 0);
  assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId), null);
  assert.equal(f.logCount(), 0);
  assert.equal(f.internals.activeLocks.size, 0);

  assert.equal(await f.jiraIdEvent('P-2'), true);
  assert.equal(f.calls.createTask, 1);
  assert.equal(f.db.getSyncedTaskByJiraKey('P-2', f.ids.jiraConnectionId)?.syncLinkId, 'pair');
  assert.equal(f.internals.activeLocks.size, 0);
});

test('Jira sub-task: a held parent pair lock rejects the sub-task event after its read', async t => {
  const f = fixture(t, { linked: true, subtaskSync: true });
  f.issues.set('P-2', { id: '2', key: 'P-2', fields: { project: { key: 'P' }, issuetype: { name: 'Sub-task', subtask: true },
    parent: { key: 'P-1' }, summary: 'child', description: null, status: { name: 'To Do' }, priority: { name: 'Medium' },
    assignee: null, updated: f.stamp() } });
  const g = gate();
  const holder = f.engine.withLinkLock('pair', async () => { g.started(); await g.open; });
  await g.begun;
  // The pre-read check looks at the sub-task's own key (free); the parent lock is only known after the read.
  await assert.rejects(f.jiraIdEvent('P-2'), busy('link:pair'));
  assert.equal(f.calls.getIssue, 1);
  assert.equal(f.calls.createTask, 0);
  assert.deepEqual(f.locks(), ['link:pair']);
  g.release();
  await holder;
  assert.equal(f.internals.activeLocks.size, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. jiraid lock
// ---------------------------------------------------------------------------------------------------------------------

test('jiraid lock: an issue moved to another rule\'s project while its creation is in flight is not created twice', async t => {
  const f = fixture(t);
  // Rule "b" shares the Jira and Freshworks connections and syncs project Q.
  f.db.saveIntegration(f.rule('b', 'Q'));
  const issue = structuredClone(f.issues.get('P-1')!);
  const moved: JiraIssue = { ...structuredClone(issue), key: 'Q-5', fields: { ...structuredClone(issue.fields!), project: { key: 'Q' } } };
  const idLock = `jiraid:${connectionSiteKey('jira', TEST_JIRA_CONFIG)}:1`;

  const g = gate();
  f.hooks.createTicket.push(async () => { g.started(); await g.open; });
  const first = f.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'i', issue });
  await g.begun;
  const before = f.locks();
  assert.ok(before.includes(idLock), `expected ${idLock} among ${before.join(', ')}`);
  assert.ok(before.includes(`jira:${f.ids.jiraConnectionId}:P-1`));

  // Polled under its new key by rule "b": the key lock is free, the id lock is not.
  await assert.rejects(f.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'b', issue: structuredClone(moved) }), busy(idLock));
  assert.equal(f.calls.createTicket, 1);
  assert.deepEqual(f.locks(), before, 'RecordBusyError leaves the first run\'s locks alone');
  assert.equal(f.alerts, 0);

  g.release();
  assert.equal(await first, true);
  assert.equal(f.internals.activeLocks.size, 0);
  const link = f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'P-1');
  assert.ok(link);
  assert.equal(link.integrationId, 'i');

  // The rerun finds the link by the issue id, follows the move and creates nothing.
  assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'b', issue: structuredClone(moved) }), false);
  assert.equal(f.calls.createTicket, 1);
  const followed = f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'Q-5');
  assert.equal(followed?.id, link.id);
  assert.equal(followed?.integrationId, 'i');
  assert.equal(followed?.freshTicketId, link.freshTicketId);
  assert.equal(f.internals.activeLocks.size, 0);
});

test('jiraid lock: the id lock is per Jira site, so a rule on another connection to the same site does not create twice', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  // Two Jira connections to the same site (same baseUrl, Project Pitfalls §18), one rule on each, one Freshworks connection.
  const jiraA = addJiraConnection(db, { name: 'Jira A' });
  const jiraB = addJiraConnection(db, { name: 'Jira B' });
  const freshConnectionId = addFreshConnection(db);
  const rule = (id: string, jiraConnectionId: string, jiraProjectKey: string): IntegrationRule => ({
    id, name: id, enabled: true, jiraConnectionId, freshConnectionId, jiraProjectKey, jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false, direction: 'BIDIRECTIONAL' },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  });
  db.saveIntegration(rule('a', jiraA, 'P'));
  db.saveIntegration(rule('b', jiraB, 'Q'));
  const issue: JiraIssue = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject',
    description: null, status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-02T00:00:00.000Z' } };
  const moved: JiraIssue = { ...structuredClone(issue), key: 'Q-5', fields: { ...structuredClone(issue.fields!), project: { key: 'Q' } } };

  let created = 0;
  const g = gate();
  const fresh = {
    createTicket: async (payload: { subject: string; description: string }) => {
      const id = 100 + ++created;
      if (created === 1) { g.started(); await g.open; }
      return { id, subject: payload.subject, description: payload.description, status: 2, priority: 2, responder_id: null, updated_at: '2026-01-02T00:00:01.000Z' };
    },
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getTicket: async (id: number) => ({ id, description: '' }),
    getTasks: async () => [],
    updateTicket: async () => ({})
  };
  const jira = {
    getIssue: async () => structuredClone(moved),
    updateIssue: async () => {},
    validateFieldsAgainstEditMeta: async (_key: string, fields: Record<string, unknown>) => ({ validFields: fields, droppedFields: [] })
  };
  let alerts = 0;
  const engine = new SyncEngine(db, { sendFailureAlert: async () => { alerts++; return true; } } as unknown as AlertService);
  const internals = engine as unknown as { activeLocks: Set<string>; getClients: unknown };
  internals.getClients = (integrationId: string) => ({ jiraClient: jira as unknown as JiraClient, freshClient: fresh as unknown as FreshClient,
    jiraConnectionId: integrationId === 'a' ? jiraA : jiraB, freshConnectionId });

  const first = engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'a', issue: structuredClone(issue) });
  await g.begun;
  // Rule "b" polls the moved issue through the other connection: its key lock is free, the site's id lock is not.
  await assert.rejects(engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'b', issue: structuredClone(moved) }),
    busy(`jiraid:${connectionSiteKey('jira', TEST_JIRA_CONFIG)}:1`));
  assert.equal(created, 1);
  g.release();
  assert.equal(await first, true);

  // The rerun sees the issue held through the other connection (the same-site check) and creates nothing.
  assert.equal(await engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'b', issue: structuredClone(moved) }), false);
  assert.equal(created, 1);
  const links = (db as any).db.prepare('SELECT integration_id, jira_issue_id FROM sync_links').all() as Array<{ integration_id: string; jira_issue_id: string }>;
  assert.deepEqual(links, [{ integration_id: 'a', jira_issue_id: '1' }]);
  assert.equal(internals.activeLocks.size, 0);
  assert.equal(alerts, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// 6. resyncLink
// ---------------------------------------------------------------------------------------------------------------------

test('resyncLink: a held pair lock rejects before its reads', async t => {
  const f = fixture(t, { linked: true });
  const g = gate();
  const holder = f.engine.withLinkLock('pair', async () => { g.started(); await g.open; });
  await g.begun;
  await assert.rejects(f.engine.resyncLink('i', 'pair'), busy('link:pair'));
  assert.equal(f.calls.getIssue + f.calls.getTicket, 0);
  assert.deepEqual(f.locks(), ['link:pair']);
  assert.equal(f.logCount(), 0);
  g.release();
  await holder;
  assert.equal(f.internals.activeLocks.size, 0);
});

test('resyncLink: the pair lock taken and released during its reads rejects before any write; a rerun resyncs', async t => {
  const f = fixture(t, { linked: true });
  // The newer Jira edit decides the LAST_WINS direction of the resync.
  f.editIssue('P-1', { summary: 'edited in Jira' });
  const g = gate();
  f.hooks.getTicket.push(async () => { g.started(); await g.open; });
  const run = f.engine.resyncLink('i', 'pair');
  await g.begun;
  assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'other run'), { acquired: true, value: 'other run' });
  g.release();

  await assert.rejects(run, busy('link:pair'));
  assert.equal(f.calls.getIssue, 1);
  assert.equal(f.calls.getTicket, 1);
  assert.equal(f.freshWrites.length, 0);
  assert.equal(f.jiraWrites.length, 0);
  assert.equal(f.logCount(), 0);
  assert.equal(f.internals.activeLocks.size, 0);

  assert.equal(await f.engine.resyncLink('i', 'pair'), true);
  assert.equal(f.freshWrites.length, 1);
  assert.equal(f.freshWrites[0].subject, 'edited in Jira');
  assert.equal(f.jiraWrites.length, 0);
  assert.equal(f.tickets.get(1)!.subject, 'edited in Jira');
  assert.equal(f.internals.activeLocks.size, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// 8. Migration compatibility
// ---------------------------------------------------------------------------------------------------------------------

test('RecordBusyError keeps the prefix historical migration retries on', () => {
  const error = new RecordBusyError('link:x');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'RecordBusyError');
  assert.ok(error.message.startsWith('Sync already in progress'));
  assert.equal(error.message, 'Sync already in progress for link:x');
});

test('migration: a RecordBusyError from the handler is retried after five seconds and the item then syncs', async t => {
  const f = fixture(t, { linked: true });
  f.editTicket(1, { subject: 'edited in Fresh' });
  const g = gate();
  const holder = f.engine.withLinkLock('pair', async () => { g.started(); await g.open; });
  await g.begun;

  const migration = new MigrationEngine(f.db, f.engine);
  const internals = migration as unknown as {
    runningTasks: Set<string>;
    sleep: (ms: number) => Promise<void>;
    withTransientRetry: <T>(task: { id: string; integrationId: string }, connectionIds: string[], run: () => Promise<T>) => Promise<T>;
  };
  internals.runningTasks.add('task');
  const delays: number[] = [];
  internals.sleep = async ms => {
    delays.push(ms);
    // The other run of the pair finishes during the first wait.
    if (delays.length === 1) { g.release(); await holder; }
  };
  let attempts = 0;
  const synced = await internals.withTransientRetry({ id: 'task', integrationId: 'rule' }, [f.ids.jiraConnectionId, f.ids.freshConnectionId], () => {
    attempts++;
    return f.engine.handleFreshEvent({ triggerSource: 'MIGRATION', integrationId: 'i', ticket: { id: 1 } as FreshTicket });
  });
  assert.equal(synced, true);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1000, 1000, 1000, 1000, 1000]);
  assert.equal(f.calls.getTicket, 1, 'the busy attempt read nothing');
  assert.deepEqual(f.jiraWrites, [{ key: 'P-1', summary: 'edited in Fresh' }]);
  assert.equal(f.internals.activeLocks.size, 0);
});

test('migration: a pair that stays busy fails the item with RecordBusyError after two retries', async t => {
  const f = fixture(t, { linked: true });
  const g = gate();
  const holder = f.engine.withLinkLock('pair', async () => { g.started(); await g.open; });
  await g.begun;
  const migration = new MigrationEngine(f.db, f.engine);
  const internals = migration as unknown as {
    runningTasks: Set<string>;
    sleep: (ms: number) => Promise<void>;
    withTransientRetry: <T>(task: { id: string; integrationId: string }, connectionIds: string[], run: () => Promise<T>) => Promise<T>;
  };
  internals.runningTasks.add('task');
  let slept = 0;
  internals.sleep = async ms => { slept += ms; };
  let attempts = 0;
  await assert.rejects(internals.withTransientRetry({ id: 'task', integrationId: 'rule' }, [], () => {
    attempts++;
    return f.engine.handleFreshEvent({ triggerSource: 'MIGRATION', integrationId: 'i', ticket: { id: 1 } as FreshTicket });
  }), busy('link:pair'));
  assert.equal(attempts, 3);
  assert.equal(slept, 10_000);
  assert.equal(f.calls.getTicket, 0);
  assert.deepEqual(f.locks(), ['link:pair']);
  g.release();
  await holder;
  assert.equal(f.internals.activeLocks.size, 0);
});
