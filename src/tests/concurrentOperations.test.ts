import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

/**
 * JFSHD-153: operations that overlap in time, and a process that dies between a remote write and the local one. Real
 * SQLite, SyncEngine, QueueWorker, PollingService and MigrationEngine; only the two provider sites are fakes. Every
 * overlap is arranged with a provider call the test holds open, never with timers.
 */

/** A provider call the test holds open: `begun` settles when the call arrives, `release` lets it return. */
function gate() {
  let release!: () => void, started!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  const begun = new Promise<void>(resolve => { started = resolve; });
  return { begun, release, hook: async () => { started(); await open; } };
}

type Hook = () => Promise<void>;
/** No test waits on a timer; the limit only turns a deadlock (a regression in the locks) into a failure. */
const LIMIT = { timeout: 30_000 };
const status = (name: string) => ({ name, id: name === 'Done' ? '3' : '1', statusCategory: { key: name === 'Done' ? 'done' : 'new' } });
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { status: 404, response: { status: 404 } });

/**
 * The Jira and Freshworks sites. They are created apart from `boot`, so they keep their records when a test starts a
 * second process over the same database file. A read serves the record as it is when the request arrives and then
 * awaits the next queued hook of its name; a write applies its change first, so a held or failing hook models a
 * response that is late or lost after the provider accepted the request.
 */
function sites() {
  let clock = Date.parse('2026-11-28T09:00:00.000Z');
  /** Provider timestamps, a minute apart in the order of the edits and writes. */
  const stamp = () => new Date(clock += 60_000).toISOString();
  const issues = new Map<string, any>();
  const tickets = new Map<number, any>();
  const calls = { searchIssues: [] as string[], getUpdatedTickets: 0, getIssue: 0, getTicket: 0,
    createIssue: 0, updateIssue: 0, transition: 0, createTicket: 0, updateTicket: 0 };
  const hooks = { searchIssues: [] as Hook[], getUpdatedTickets: [] as Hook[], getIssue: [] as Hook[],
    createIssue: [] as Hook[], createTicket: [] as Hook[], updateIssue: [] as Hook[], updateTicket: [] as Hook[] };
  /** Every summary and subject an update request carried, in order. */
  const written = { summaries: [] as string[], subjects: [] as string[] };

  const addIssue = (key: string, fields: Record<string, unknown> = {}) => {
    issues.set(key, { id: String(1000 + issues.size + 1), key, fields: { project: { key: key.split('-')[0] }, issuetype: { name: 'Task' },
      summary: `summary ${key}`, description: descriptionToAdf('<p>body</p>'), status: status('Open'), priority: { name: 'Medium' },
      assignee: null, labels: [], attachment: [], updated: stamp(), ...fields } });
    return issues.get(key);
  };
  const addTicket = (id: number, fields: Record<string, unknown> = {}) => {
    tickets.set(id, { id, subject: `subject ${id}`, description: '<p>body</p>', description_text: 'body', status: 2, priority: 2,
      responder_id: null, type: 'Incident', tags: [], attachments: [], custom_fields: {}, updated_at: stamp(), ...fields });
    return tickets.get(id);
  };

  const jiraClient: any = {
    searchIssues: async (jql: string) => {
      calls.searchIssues.push(jql);
      const project = /project = "([^"]+)"/.exec(jql)?.[1];
      const served = [...issues.values()].filter(issue => issue.fields.project.key === project).map(issue => structuredClone(issue));
      await hooks.searchIssues.shift()?.();
      return { total: served.length, issues: served, isLast: true };
    },
    countIssues: async (jql: string) => (await jiraClient.searchIssues(jql)).total,
    getIssue: async (key: string) => {
      calls.getIssue++;
      const issue = issues.get(key);
      if (!issue) throw notFound(`Jira issue ${key}`);
      const served = structuredClone(issue);
      await hooks.getIssue.shift()?.();
      return served;
    },
    createIssue: async (p: any) => {
      calls.createIssue++;
      const key = `${p.projectKey}-${100 + calls.createIssue}`;
      addIssue(key, { summary: p.summary, description: descriptionToAdf(p.description), priority: { name: p.priorityName ?? 'Medium' } });
      await hooks.createIssue.shift()?.();
      return { id: issues.get(key).id, key };
    },
    findCreationMarker: async (marker: string) => [...issues.values()]
      .filter(issue => adfToText(issue.fields.description).includes(marker)).map(issue => ({ id: issue.id, key: issue.key })),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (key: string, name: string) => {
      const issue = issues.get(key);
      if (issue.fields.status.name === name) return true;
      calls.transition++;
      issue.fields.status = status(name);
      issue.fields.updated = stamp();
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (key: string, fields: any, description?: any) => {
      calls.updateIssue++;
      if (typeof fields.summary === 'string') written.summaries.push(fields.summary);
      const issue = issues.get(key);
      Object.assign(issue.fields, structuredClone(fields));
      if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
      issue.fields.updated = stamp();
      await hooks.updateIssue.shift()?.();
    },
    matchesIssueJql: async () => true,
    getComments: async () => []
  };
  const freshClient: any = {
    getUpdatedTickets: async (_since: string, page = 1) => {
      calls.getUpdatedTickets++;
      const served = page === 1 ? [...tickets.values()].map(ticket => structuredClone(ticket)) : [];
      await hooks.getUpdatedTickets.shift()?.();
      return served;
    },
    getTicket: async (id: number) => {
      calls.getTicket++;
      const ticket = tickets.get(Number(id));
      if (!ticket) throw notFound(`Freshworks ticket ${id}`);
      return structuredClone(ticket);
    },
    createTicket: async (p: any) => {
      calls.createTicket++;
      const id = 700 + calls.createTicket;
      addTicket(id, { subject: p.subject, description: p.description, description_text: '', status: p.status ?? 2, priority: p.priority ?? 2,
        responder_id: p.responderId ?? null });
      await hooks.createTicket.shift()?.();
      return structuredClone(tickets.get(id));
    },
    updateTicket: async (id: number, payload: any) => {
      calls.updateTicket++;
      if (typeof payload.subject === 'string') written.subjects.push(payload.subject);
      const ticket = tickets.get(Number(id));
      const { responderId, customFields, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest));
      if (responderId !== undefined) ticket.responder_id = responderId;
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...customFields };
      ticket.updated_at = stamp();
      await hooks.updateTicket.shift()?.();
      return structuredClone(ticket);
    },
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getConversations: async () => [],
    getTasks: async () => []
  };

  return {
    issues, tickets, calls, hooks, written, jiraClient, freshClient, addIssue, addTicket,
    /** A user's edit in Jira: the change and a newer `updated`. */
    editIssue: (key: string, fields: Record<string, unknown>) => Object.assign(issues.get(key).fields, fields, { updated: stamp() }),
    /** An agent's edit in Freshworks: the change and a newer `updated_at`. */
    editTicket: (id: number, fields: Record<string, unknown>) => Object.assign(tickets.get(id), fields, { updated_at: stamp() }),
    /** Provider writes made so far, to compare before and after a step. */
    writes: () => ({ createIssue: calls.createIssue, updateIssue: calls.updateIssue, transition: calls.transition,
      createTicket: calls.createTicket, updateTicket: calls.updateTicket })
  };
}

type Sites = ReturnType<typeof sites>;

const RULE_ID = 'rule';
function rule(over: Partial<IntegrationRule> = {}): IntegrationRule {
  return { id: RULE_ID, name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false, syncAttachments: false,
    syncInlineImages: false, pairingCommentEnabled: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over } as IntegrationRule;
}

/**
 * One server process over `file`: the database (the rule and its connections are created on the first boot), the engine,
 * a two-slot queue worker, polling and migration. A second `boot` over the same file is the process after a restart.
 */
function boot(t: TestContext, remote: Sites, file = ':memory:', over: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(file);
  const raw = (db as any).db;
  t.after(() => { if (raw.open) db.close(); });
  if (!db.getIntegration(RULE_ID)) {
    db.saveIntegration(rule({ jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db), ...over }));
  }
  const alerts: Array<{ title: string }> = [];
  const alertService: any = { sendFailureAlert: async (alert: { title: string }) => { alerts.push(alert); return true; } };
  const engine: any = new SyncEngine(db, alertService);
  /** The connection whose client each create request went through, in order. */
  const createdThrough = { jira: [] as string[], fresh: [] as string[] };
  // Like SyncEngine.getClients, a client belongs to one connection: the one the rule has when the run resolves it.
  engine.getClients = (integrationId: string) => {
    const current = db.getIntegration(integrationId);
    if (!current?.jiraConnectionId || !current.freshConnectionId) return null;
    const { jiraConnectionId, freshConnectionId } = current;
    return { jiraConnectionId, freshConnectionId,
      jiraClient: { ...remote.jiraClient, createIssue: (payload: unknown) => { createdThrough.jira.push(jiraConnectionId); return remote.jiraClient.createIssue(payload); } },
      freshClient: { ...remote.freshClient, createTicket: (payload: unknown) => { createdThrough.fresh.push(freshConnectionId); return remote.freshClient.createTicket(payload); } } };
  };
  // The watchdog is shorter than the test limit and does not exit the process, so a deadlocked job leaves no timer behind.
  const worker: any = new QueueWorker(db, engine, alertService, 2000, { concurrency: 2, jobTimeoutMs: 20_000, terminate: () => {} });
  const polling = new PollingService(db, engine);
  const migration: any = new MigrationEngine(db, engine);

  const jobs = () => (raw.prepare('SELECT * FROM queue_jobs ORDER BY rowid').all() as any[]).map(row => ({
    id: row.id as string, type: row.type as string, status: row.status as string, attempts: row.attempts as number,
    lastError: row.last_error as string | null, deferralReason: row.deferral_reason as string | null, scheduledAt: row.scheduled_at as string, payload: JSON.parse(row.payload) }));
  return {
    db, raw, engine, worker, polling, migration, alerts, jobs, createdThrough,
    connections: () => { const current = db.getIntegration(RULE_ID)!; return { jira: current.jiraConnectionId!, fresh: current.freshConnectionId! }; },
    /** One claim in one slot; resolves when that job has settled. Two calls without an await run two jobs at once. */
    slot: (): Promise<boolean> => worker.processNext(),
    /** Runs waiting jobs one at a time until none is due. */
    drain: async () => { for (let guard = 0; guard < 50 && await worker.processNext(); guard++); },
    /** Makes every waiting job due, as when its backoff or busy wait has elapsed. */
    makeDue: () => raw.prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z' WHERE status = 'PENDING'").run(),
    pushManual: (payload: Record<string, unknown>) => {
      const id = crypto.randomUUID();
      db.pushQueueJob({ id, type: 'MANUAL_SYNC', payload: { integrationId: RULE_ID, ...payload }, maxAttempts: 5 });
      return id;
    },
    job: (id: string) => jobs().find(job => job.id === id)!,
    links: () => db.getSyncLinksByIntegration(RULE_ID),
    save: (change: Partial<IntegrationRule>) => db.saveIntegration({ ...db.getIntegration(RULE_ID)!, ...change }),
    state: (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA') => db.getPollingStates().find(state => state.integrationId === RULE_ID && state.direction === direction),
    /** Puts every checkpoint an hour back and makes it due, as after earlier cycles. */
    age: () => raw.prepare('UPDATE polling_state SET cursor = ?, next_run_at = ?').run(new Date(Date.now() - 3_600_000).toISOString(), '2000-01-01T00:00:00.000Z'),
    logs: (pattern: string) => raw.prepare('SELECT status, message, error FROM sync_logs WHERE message LIKE ? ORDER BY rowid').all(`%${pattern}%`) as Array<{ status: string; message: string; error: string | null }>
  };
}

/** A database file in its own temporary directory, removed after the test. */
function tempFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jfshd-153-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'sync.db');
}

// ---------------------------------------------------------------------------------------------------------------------
// The fixture itself
// ---------------------------------------------------------------------------------------------------------------------

test('fixture: a discovered Jira issue and a discovered Freshworks ticket each get one counterpart, and later polls write nothing', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote);
  remote.addIssue('P-1');
  remote.addTicket(7);
  await p.polling.runOnce();
  assert.deepEqual(p.jobs().map(job => [job.type, job.payload.jiraKey ?? job.payload.freshTicketId]), [['POLL_SYNC', 'P-1'], ['POLL_SYNC', 7]]);
  await p.drain();
  assert.deepEqual(p.jobs().map(job => job.status), ['COMPLETED', 'COMPLETED']);
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]).sort(), [['P-1', 701], ['P-101', 7]]);
  // Each creation is one create and one update of the new record, which takes the creation marker out of its description.
  const created = { createIssue: 1, updateIssue: 1, transition: 0, createTicket: 1, updateTicket: 1 };
  assert.deepEqual(remote.writes(), created);
  assert.doesNotMatch(remote.tickets.get(701).description + adfToText(remote.issues.get('P-101').fields.description), /syncintent/);

  // Both sides of both pairs are discovered again: nothing is written back.
  p.age();
  await p.polling.runOnce();
  await p.drain();
  assert.deepEqual(p.jobs().filter(job => job.status !== 'COMPLETED'), []);
  assert.deepEqual(remote.writes(), created);
  assert.deepEqual(p.alerts, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Concurrent manual sync, discovery jobs and historical migration
// ---------------------------------------------------------------------------------------------------------------------

for (const side of ['jira', 'fresh'] as const) {
  test(`a manual sync and a discovery job of one unlinked ${side === 'jira' ? 'Jira issue' : 'Freshworks ticket'} in two slots create one counterpart`, LIMIT, async t => {
    const remote = sites();
    const p = boot(t, remote);
    const direction = side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
    if (side === 'jira') remote.addIssue('P-1'); else remote.addTicket(7);
    const reads = () => side === 'jira' ? remote.calls.getIssue : remote.calls.getTicket;
    p.db.enqueuePollingEntities(RULE_ID, direction, [side === 'jira' ? 'P-1' : 7]);
    const discovery = p.jobs()[0]!.id;
    // A manual job has no dedup key, so the claim does not hold the discovery job of the same record back.
    const manual = p.pushManual(side === 'jira' ? { direction, jiraKey: 'P-1' } : { direction, freshTicketId: 7 });

    // The manual job (the more urgent tier) is inside its create request when the second slot claims the discovery job.
    const creating = gate();
    (side === 'jira' ? remote.hooks.createTicket : remote.hooks.createIssue).push(creating.hook);
    const first = p.slot();
    await creating.begun;
    assert.deepEqual([p.job(manual).status, p.job(discovery).status], ['PROCESSING', 'PENDING']);
    const readsBefore = reads();
    assert.equal(await p.slot(), true);
    // The discovery job waits for the record: no read, no attempt, no log entry, no alert.
    const waiting = p.job(discovery);
    assert.deepEqual([waiting.status, waiting.attempts, waiting.lastError, waiting.deferralReason], ['PENDING', 0, null, 'Waiting for another sync of the same record']);
    assert.ok(Date.parse(waiting.scheduledAt) > Date.now());
    assert.equal(reads(), readsBefore);
    assert.deepEqual(p.logs('%'), []);

    creating.release();
    assert.equal(await first, true);
    p.makeDue();
    await p.drain();
    assert.deepEqual(p.jobs().map(job => [job.type, job.status, job.attempts]), [['POLL_SYNC', 'COMPLETED', 1], ['MANUAL_SYNC', 'COMPLETED', 1]]);
    assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [side === 'jira' ? ['P-1', 701] : ['P-101', 7]]);
    // One create and its marker cleanup; the discovery job found the pair linked and in sync.
    assert.deepEqual(remote.writes(), side === 'jira'
      ? { createIssue: 0, updateIssue: 0, transition: 0, createTicket: 1, updateTicket: 1 }
      : { createIssue: 1, updateIssue: 1, transition: 0, createTicket: 0, updateTicket: 0 });
    assert.deepEqual(p.alerts, []);
  });
}

/** Runs a Jira -> Freshworks migration of the rule to its end and returns the stored task. */
async function migrate(p: ReturnType<typeof boot>) {
  const task = await p.migration.startMigration({ integrationId: RULE_ID, direction: 'JIRA_TO_FRESH' });
  return { id: task.id as string, done: async () => { await Promise.all(p.migration.activeTasks.values()); return p.db.getMigrationTask(task.id)!; } };
}

test('a migration item that meets a discovery job creating the same record waits for it and creates nothing', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote);
  remote.addIssue('P-1');
  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
  const creating = gate();
  remote.hooks.createTicket.push(creating.hook);
  const discovery = p.slot();
  await creating.begun;

  // The migration waits in one-second slices; the discovery job finishes during the first one.
  const sleeps: number[] = [];
  p.migration.sleep = async (ms: number) => {
    sleeps.push(ms);
    if (sleeps.length === 1) { creating.release(); await discovery; }
  };
  const task = await (await migrate(p)).done();
  assert.deepEqual([task.status, task.processedItems, task.successItems, task.failedItems, task.errors], ['COMPLETED', 1, 1, 0, []]);
  assert.deepEqual(sleeps.slice(0, 5), [1000, 1000, 1000, 1000, 1000], 'one busy wait of five seconds');
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1]]);
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-1', 701]]);
  assert.deepEqual(remote.writes(), { createIssue: 0, updateIssue: 0, transition: 0, createTicket: 1, updateTicket: 1 });
  assert.deepEqual(p.alerts, []);
});

test('a discovery job that meets a migration item creating the same record waits for it and creates nothing', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote);
  remote.addIssue('P-1');
  p.migration.sleep = async () => {};
  const creating = gate();
  remote.hooks.createTicket.push(creating.hook);
  const migration = await migrate(p);
  await creating.begun;

  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
  // The migration item has read its issue itself by now.
  const readsBefore = remote.calls.getIssue;
  assert.equal(await p.slot(), true);
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts, job.lastError, job.deferralReason]), [['PENDING', 0, null, 'Waiting for another sync of the same record']]);
  assert.equal(remote.calls.getIssue, readsBefore, 'the waiting job read nothing');

  creating.release();
  const task = await migration.done();
  assert.deepEqual([task.status, task.processedItems, task.successItems, task.failedItems, task.errors], ['COMPLETED', 1, 1, 0, []]);
  p.makeDue();
  await p.drain();
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1]]);
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-1', 701]]);
  assert.deepEqual(remote.writes(), { createIssue: 0, updateIssue: 0, transition: 0, createTicket: 1, updateTicket: 1 });
  assert.deepEqual(p.alerts, []);
});

test('jobs of both directions of one pair in two slots: the second waits, then finds its own side written and echoes nothing', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote);
  remote.addIssue('P-1');
  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
  await p.drain();
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-1', 701]]);
  const before = remote.writes();

  // An agent renames the ticket. Its job is inside the Jira write when the Jira job of the pair is claimed.
  remote.editTicket(701, { subject: 'renamed in Freshworks' });
  p.db.enqueuePollingEntities(RULE_ID, 'FRESH_TO_JIRA', [701]);
  const writing = gate();
  remote.hooks.updateIssue.push(writing.hook);
  const first = p.slot();
  await writing.begun;
  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
  const issueReads = remote.calls.getIssue;
  assert.equal(await p.slot(), true);
  assert.deepEqual(p.jobs().slice(1).map(job => [job.payload.direction, job.status, job.attempts]),
    [['FRESH_TO_JIRA', 'PROCESSING', 1], ['JIRA_TO_FRESH', 'PENDING', 0]]);
  assert.equal(remote.calls.getIssue, issueReads, 'the waiting job read nothing');

  writing.release();
  assert.equal(await first, true);
  p.makeDue();
  await p.drain();
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1], ['COMPLETED', 1], ['COMPLETED', 1]]);
  assert.equal(remote.issues.get('P-1').fields.summary, 'renamed in Freshworks');
  assert.equal(remote.tickets.get(701).subject, 'renamed in Freshworks');
  // One Jira write for the rename; the Jira job that ran after it wrote nothing back.
  assert.deepEqual(remote.writes(), { ...before, updateIssue: before.updateIssue + 1 });
  assert.deepEqual(p.alerts, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The process dies between a remote write and the local one
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A hook for a provider write: the provider has applied the request, and the process is gone before the response
 * arrives. Closing the database at that point keeps everything the process would have written afterwards off the disk.
 */
const dieAfterRemoteWrite = (p: ReturnType<typeof boot>): Hook => async () => {
  p.db.close();
  throw new Error('the process was killed');
};

/** Runs waiting jobs, also those backing off, until none waits; fails when they do not settle. */
async function settle(p: ReturnType<typeof boot>) {
  for (let round = 0; round < 10; round++) {
    p.makeDue();
    await p.drain();
    if (!p.jobs().some(job => job.status === 'PENDING')) return;
  }
  assert.fail(`jobs did not settle: ${JSON.stringify(p.jobs().map(job => [job.status, job.attempts, job.lastError]))}`);
}

/** Discovery and the queue, two rounds in both directions; returns the provider writes they caused. */
async function pollRounds(p: ReturnType<typeof boot>, remote: Sites) {
  const before = remote.writes();
  for (let round = 0; round < 2; round++) {
    p.age();
    await p.polling.runOnce();
    await settle(p);
  }
  const after = remote.writes();
  return Object.fromEntries(Object.entries(after).map(([name, count]) => [name, count - before[name as keyof typeof before]]));
}
const NO_WRITES = { createIssue: 0, updateIssue: 0, transition: 0, createTicket: 0, updateTicket: 0 };

for (const side of ['jira', 'fresh'] as const) {
  const target = side === 'jira' ? 'Freshworks' : 'Jira';
  const direction = side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
  const createdCount = (remote: Sites) => side === 'jira' ? remote.calls.createTicket : remote.calls.createIssue;
  /** The source record with its discovery job claimed, and the process killed once the provider stored the new record. */
  const killedDuringCreate = async (t: TestContext) => {
    const remote = sites();
    const file = tempFile(t);
    const before = boot(t, remote, file);
    if (side === 'jira') remote.addIssue('P-1'); else remote.addTicket(7);
    before.db.enqueuePollingEntities(RULE_ID, direction, [side === 'jira' ? 'P-1' : 7]);
    (side === 'jira' ? remote.hooks.createTicket : remote.hooks.createIssue).push(dieAfterRemoteWrite(before));
    await assert.rejects(before.slot());
    assert.equal(createdCount(remote), 1, `${target} stored the record`);
    const atDeath = remote.writes();
    const after = boot(t, remote, file);
    assert.deepEqual(remote.writes(), atDeath, 'nothing was sent after the process died');
    // Startup makes the interrupted job claimable again; the attempt it had claimed stays counted.
    assert.deepEqual(after.jobs().map(job => [job.status, job.attempts]), [['PENDING', 1]]);
    assert.deepEqual(after.links(), []);
    // The second boot shares this Node process, so module-level state survives it (creationRecovery.ts keeps creation
    // snapshots in a Map as well). What the recovery must find in the file is therefore read from the reopened database.
    const intent = side === 'jira'
      ? after.db.getCreationIntent(direction, 'P-1', after.connections().jira)!
      : after.db.getCreationIntent(direction, '7', after.connections().fresh)!;
    assert.match(intent.marker, /^syncintent[a-f0-9]{32}$/);
    assert.deepEqual([intent.rejected, intent.remoteResult], [false, undefined], 'the outcome of the create is unknown');
    // Freshworks -> Jira stores the Jira baseline of the creation before the request; the recovered pair starts from it.
    if (side === 'fresh') assert.ok(intent.sourceSnapshot, 'the creation baseline is in the file');
    return { remote, after };
  };
  const assertOnePair = (remote: Sites, after: ReturnType<typeof boot>) => {
    assert.equal(createdCount(remote), 1, 'no second create');
    assert.deepEqual(after.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [side === 'jira' ? ['P-1', 701] : ['P-101', 7]]);
    const link = after.links()[0]!;
    assert.equal(link.metadata?.pendingCreationRecovery, undefined);
    assert.equal(linkState(link), 'ACTIVE');
    assert.doesNotMatch(side === 'jira' ? remote.tickets.get(701).description : adfToText(remote.issues.get('P-101').fields.description), /syncintent/);
  };

  test(`the process dies after ${target} accepted a create: the restarted job links the record it finds by its marker`, LIMIT, async t => {
    const { remote, after } = await killedDuringCreate(t);
    await settle(after);
    assertOnePair(remote, after);
    // The rerun (the job's second attempt) links the pair, and the follow-up job it queues completes the creation.
    assert.deepEqual(after.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 2], ['COMPLETED', 1]]);
    // Both records are discovered again from both sides: nothing is created or written.
    assert.deepEqual(await pollRounds(after, remote), NO_WRITES);
    assert.equal(after.links().length, 1);
    assert.deepEqual(after.alerts, []);
  });

  test(`after that death the new ${target} record is discovered before its source job reruns: it waits, and no second record is created`, LIMIT, async t => {
    const { remote, after } = await killedDuringCreate(t);
    // The source job is still backing off when discovery finds the new, unlinked record on the other side.
    after.raw.prepare("UPDATE queue_jobs SET scheduled_at = '2999-01-01T00:00:00.000Z'").run();
    after.db.enqueuePollingEntities(RULE_ID, side === 'jira' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH', [side === 'jira' ? 701 : 'P-101']);
    await after.drain();
    const [source, discovered] = after.jobs();
    assert.deepEqual([source!.status, source!.attempts], ['PENDING', 1]);
    assert.deepEqual([discovered!.status, discovered!.attempts], ['PENDING', 1], 'a retry, not a failure');
    assert.match(discovered!.lastError ?? '', /Unlinked target carries creation intent/);
    assert.deepEqual(after.links(), []);
    assert.deepEqual(remote.writes(), { ...NO_WRITES, [side === 'jira' ? 'createTicket' : 'createIssue']: 1 });

    await settle(after);
    assertOnePair(remote, after);
    assert.deepEqual(after.jobs().filter(job => job.status !== 'COMPLETED'), []);
    assert.deepEqual(await pollRounds(after, remote), NO_WRITES);
    assert.equal(after.links().length, 1);
  });
}

for (const side of ['jira', 'fresh'] as const) {
  const target = side === 'jira' ? 'Freshworks' : 'Jira';
  const sourceWins = side === 'jira' ? 'JIRA_WINS' : 'FRESH_WINS';
  for (const conflictResolution of ['LAST_WINS', sourceWins] as const) {
    test(`the process dies after ${target} accepted an update (${conflictResolution}): one more write of the new value at most, and neither side goes back to the old one`, LIMIT, async t => {
      const remote = sites();
      const file = tempFile(t);
      const before = boot(t, remote, file, { conflictResolution });
      remote.addIssue('P-1');
      before.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
      await before.drain();
      assert.deepEqual(before.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-1', 701]]);
      remote.written.summaries.length = 0;
      remote.written.subjects.length = 0;

      // A user renames the source record; the job that copies the name dies once the other provider has stored it.
      const renamed = `renamed in ${side === 'jira' ? 'Jira' : 'Freshworks'}`;
      if (side === 'jira') remote.editIssue('P-1', { summary: renamed }); else remote.editTicket(701, { subject: renamed });
      before.db.enqueuePollingEntities(RULE_ID, side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA', [side === 'jira' ? 'P-1' : 701]);
      (side === 'jira' ? remote.hooks.updateTicket : remote.hooks.updateIssue).push(dieAfterRemoteWrite(before));
      await assert.rejects(before.slot());
      assert.deepEqual([remote.issues.get('P-1').fields.summary, remote.tickets.get(701).subject], [renamed, renamed], `${target} stored the update`);

      const after = boot(t, remote, file);
      assert.deepEqual(after.jobs().at(-1) && [after.jobs().at(-1)!.status, after.jobs().at(-1)!.attempts], ['PENDING', 1]);
      await settle(after);
      // The handlers do not compare a field with the target's value before writing it, so the policy decides who repeats
      // the write. LAST_WINS: the written record is the newer one and differs from its baseline, the rerun is suppressed,
      // and the poll of that record copies the name back to the source once. Source wins: the rerun writes the name to
      // the target again and records both baselines.
      const repeated = { target: (side === 'jira' ? remote.written.subjects : remote.written.summaries).length - 1,
        source: (side === 'jira' ? remote.written.summaries : remote.written.subjects).length };
      assert.deepEqual(repeated, conflictResolution === 'LAST_WINS' ? { target: 0, source: 0 } : { target: 1, source: 0 }, 'after the rerun');
      await pollRounds(after, remote);
      const total = { target: (side === 'jira' ? remote.written.subjects : remote.written.summaries).length - 1,
        source: (side === 'jira' ? remote.written.summaries : remote.written.subjects).length };
      assert.deepEqual(total, conflictResolution === 'LAST_WINS' ? { target: 0, source: 1 } : { target: 1, source: 0 }, 'after both sides were discovered');
      assert.deepEqual([remote.issues.get('P-1').fields.summary, remote.tickets.get(701).subject], [renamed, renamed]);
      assert.deepEqual([...remote.written.summaries, ...remote.written.subjects].filter(value => value !== renamed), [], 'only the new name was ever written');
      assert.deepEqual(after.jobs().filter(job => job.status !== 'COMPLETED'), []);
      assert.deepEqual(await pollRounds(after, remote), NO_WRITES, 'converged');
      assert.equal(after.links().length, 1);
      assert.deepEqual(after.alerts, []);
    });
  }
}

test('the process dies while a migration item is being created: the task is PAUSED after the restart and its resume links the stored record', LIMIT, async t => {
  const remote = sites();
  const file = tempFile(t);
  const before = boot(t, remote, file);
  remote.addIssue('P-1');
  before.migration.sleep = async () => {};
  remote.hooks.createTicket.push(dieAfterRemoteWrite(before));
  const first = await before.migration.startMigration({ integrationId: RULE_ID, direction: 'JIRA_TO_FRESH' });
  await Promise.allSettled([...before.migration.activeTasks.values()]);
  assert.equal(remote.calls.createTicket, 1, 'Freshworks stored the ticket');

  const after = boot(t, remote, file);
  after.migration.sleep = async () => {};
  const interrupted = after.db.getMigrationTask(first.id)!;
  assert.deepEqual([interrupted.status, interrupted.pauseReason, interrupted.processedItems, interrupted.resumable], ['PAUSED', 'RESTART', 0, true]);
  assert.deepEqual(after.links(), []);
  after.migration.resumeMigration(first.id);
  await Promise.all(after.migration.activeTasks.values());
  const resumed = after.db.getMigrationTask(first.id)!;
  assert.deepEqual([resumed.status, resumed.processedItems, resumed.successItems, resumed.failedItems, resumed.errors], ['COMPLETED', 1, 1, 0, []]);
  assert.equal(after.db.getAllMigrationTasks().length, 1);
  await settle(after);
  assert.equal(remote.calls.createTicket, 1, 'no second create');
  assert.deepEqual(after.links().map(link => [link.jiraIssueKey, link.freshTicketId, link.metadata?.pendingCreationRecovery, linkState(link)]),
    [['P-1', 701, undefined, 'ACTIVE']]);
  assert.doesNotMatch(remote.tickets.get(701).description, /syncintent/);
  assert.deepEqual(await pollRounds(after, remote), NO_WRITES);
  assert.deepEqual(after.alerts, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// The rule changes while a discovery request is in flight
// ---------------------------------------------------------------------------------------------------------------------

/** A rule whose checkpoints are an hour old and due, with a discovery request of `side` held open during a pass. */
async function heldDiscovery(t: TestContext, side: 'jira' | 'fresh', over: Partial<IntegrationRule> = {}) {
  const remote = sites();
  const p = boot(t, remote, ':memory:', over);
  await p.polling.runOnce();
  p.age();
  const cursors = { jira: p.state('JIRA_TO_FRESH')?.cursor, fresh: p.state('FRESH_TO_JIRA')?.cursor };
  remote.addIssue('P-1');
  remote.addTicket(7, { group_id: 42 });
  const page = gate();
  (side === 'jira' ? remote.hooks.searchIssues : remote.hooks.getUpdatedTickets).push(page.hook);
  const pass = p.polling.runOnce();
  await page.begun;
  return { remote, p, cursors, answer: async () => { page.release(); await pass; } };
}

test('the rule moves to another Jira project during the request: the page of the old project is queued, its job creates nothing, and the next cycle reads the new project', LIMIT, async t => {
  const { remote, p, answer } = await heldDiscovery(t, 'jira', { direction: 'JIRA_TO_FRESH' });
  remote.addIssue('Q-1');
  p.save({ jiraProjectKey: 'Q' });
  await answer();
  // The page comes from the connection the rule still polls, so it is queued; the handler applies the rule as it is now.
  assert.deepEqual(p.jobs().map(job => job.payload.jiraKey), ['P-1']);
  await p.drain();
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1]]);
  assert.deepEqual(remote.writes(), NO_WRITES);
  assert.deepEqual(p.links(), []);

  p.age();
  await p.polling.runOnce();
  assert.match(remote.calls.searchIssues.at(-1)!, /^project = "Q" /);
  await p.drain();
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['Q-1', 701]]);
  assert.equal(remote.calls.createTicket, 1);
  assert.deepEqual(p.alerts, []);
});

test('the rule stops syncing Jira -> Freshworks during its Jira request: the page is dropped, the checkpoint stays, and the other direction of the pass runs', LIMIT, async t => {
  const { remote, p, cursors, answer } = await heldDiscovery(t, 'jira');
  p.save({ direction: 'FRESH_TO_JIRA' });
  await answer();
  assert.deepEqual(p.jobs().map(job => [job.payload.direction, job.payload.freshTicketId]), [['FRESH_TO_JIRA', 7]]);
  assert.equal(p.state('JIRA_TO_FRESH')!.cursor, cursors.jira, 'the Jira checkpoint did not advance');
  assert.ok(Date.parse(p.state('FRESH_TO_JIRA')!.cursor) > Date.parse(cursors.fresh!));
  await p.drain();
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-101', 7]]);

  // Back to both directions: the Jira window that was not committed is read again, and P-1 gets its ticket once.
  p.save({ direction: 'BIDIRECTIONAL' });
  await p.polling.runOnce();
  await settle(p);
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]).sort(), [['P-1', 701], ['P-101', 7]]);
  assert.deepEqual([remote.calls.createIssue, remote.calls.createTicket], [1, 1]);
  assert.ok(Date.parse(p.state('JIRA_TO_FRESH')!.cursor) > Date.parse(cursors.jira!));
  assert.deepEqual(p.alerts, []);
});

for (const side of ['jira', 'fresh'] as const) {
  test(`the rule is disabled during its ${side === 'jira' ? 'Jira' : 'Freshworks'} request and enabled again: nothing is queued or committed, and the next pass reads the window again`, LIMIT, async t => {
    const direction = side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
    const { remote, p, cursors, answer } = await heldDiscovery(t, side, { direction });
    p.save({ enabled: false });
    await answer();
    assert.deepEqual(p.jobs(), []);
    assert.equal(p.state(direction)!.cursor, cursors[side]);
    assert.equal(p.state(direction)!.lastError, undefined, 'an abandoned cycle is not a failure');
    // A pass over the disabled rule asks nothing.
    const requests = remote.calls.searchIssues.length + remote.calls.getUpdatedTickets;
    await p.polling.runOnce();
    assert.equal(remote.calls.searchIssues.length + remote.calls.getUpdatedTickets, requests);

    p.save({ enabled: true });
    await p.polling.runOnce();
    assert.equal(p.jobs().length, 1);
    assert.ok(Date.parse(p.state(direction)!.cursor) > Date.parse(cursors[side]!));
    await p.drain();
    assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [side === 'jira' ? ['P-1', 701] : ['P-101', 7]]);
    assert.deepEqual(p.logs('discovery failed'), []);
    assert.deepEqual(p.alerts, []);
  });
}

test('the Freshworks routing of the rule changes during the request: a ticket of the old scope is queued, and its job creates no issue', LIMIT, async t => {
  const { remote, p, answer } = await heldDiscovery(t, 'fresh', { direction: 'FRESH_TO_JIRA', freshGroupId: 42 });
  remote.addTicket(8, { group_id: 43 });
  p.save({ freshGroupId: 43 });
  await answer();
  // The page was filtered with the rule as the cycle read it; the job runs under the rule as it is now.
  assert.deepEqual(p.jobs().map(job => job.payload.freshTicketId), [7]);
  await p.drain();
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1]]);
  assert.deepEqual(remote.writes(), NO_WRITES);
  assert.deepEqual(p.links(), []);

  // The next cycle applies the new routing: only the ticket of group 43 is queued and gets its issue.
  p.age();
  await p.polling.runOnce();
  await p.drain();
  assert.deepEqual(p.jobs().map(job => job.payload.freshTicketId), [7, 8]);
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-101', 8]]);
  assert.equal(remote.calls.createIssue, 1);
  assert.deepEqual(p.alerts, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Waiting work when the rule's connections change
// ---------------------------------------------------------------------------------------------------------------------

/** The management API over the process `p`, and a second Jira connection (another site) the rule can move to. */
async function withApi(t: TestContext, p: ReturnType<typeof boot>) {
  const TOKEN = 'jfshd-153-token';
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  t.after(async () => {
    await app.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await app.register(apiRoutes, { prefix: '/api', db: p.db, migrationEngine: p.migration as MigrationEngine,
    alertService: new AlertService(p.db), syncEngine: p.engine });
  await app.ready();
  const otherJira = addJiraConnection(p.db, { name: 'Jira B', config: { baseUrl: 'https://other.atlassian.net' } });
  return {
    otherJira,
    /** Saves the rule as it is stored, on another Jira connection. */
    moveJira: (jiraConnectionId: string) => app.inject({ method: 'POST', url: '/api/integrations',
      headers: { authorization: `Bearer ${TOKEN}` }, payload: { ...p.db.getIntegration(RULE_ID)!, jiraConnectionId } })
  };
}

test('a connection move is refused while a job of the rule runs and deletes nothing; after the job it drops the waiting work of the old site', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote, ':memory:', { direction: 'JIRA_TO_FRESH' });
  const api = await withApi(t, p);
  const original = p.connections().jira;
  // P-1 is of a type the rule does not sync, so its job ends without a pair (a rule with links cannot move at all).
  remote.addIssue('P-1', { issuetype: { name: 'Bug' } });
  remote.addIssue('P-2');
  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1', 'P-2']);
  p.db.getOrCreatePollingState(RULE_ID, 'JIRA_TO_FRESH', new Date().toISOString());
  const reading = gate();
  remote.hooks.getIssue.push(reading.hook);
  const running = p.slot();
  await reading.begun;

  const refused = await api.moveJira(api.otherJira);
  assert.deepEqual([refused.statusCode, refused.json().error],
    [409, 'The connections of an integration cannot be changed while a sync job or historical migration for it is running; try again when it finishes']);
  assert.deepEqual(p.jobs().map(job => [job.payload.jiraKey, job.status]), [['P-1', 'PROCESSING'], ['P-2', 'PENDING']]);
  assert.ok(p.state('JIRA_TO_FRESH'), 'the checkpoint is kept');
  assert.equal(p.connections().jira, original);

  reading.release();
  assert.equal(await running, true);
  const moved = await api.moveJira(api.otherJira);
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(p.connections().jira, api.otherJira);
  assert.deepEqual(p.jobs().map(job => [job.payload.jiraKey, job.status]), [['P-1', 'COMPLETED']]);
  assert.equal(p.state('JIRA_TO_FRESH'), undefined, 'the next scan seeds the checkpoint like a first activation');
  await p.drain();
  assert.deepEqual(remote.writes(), NO_WRITES, 'P-2 of the old site is never synced through the new one');
  assert.deepEqual(p.links(), []);
});

test('after the Jira side moved, a waiting Freshworks job creates its issue through the new connection and the pair belongs to it', LIMIT, async t => {
  const remote = sites();
  const p = boot(t, remote);
  const api = await withApi(t, p);
  const original = p.connections().jira;
  remote.addIssue('P-1');
  remote.addTicket(7);
  p.db.enqueuePollingEntities(RULE_ID, 'JIRA_TO_FRESH', ['P-1']);
  p.db.enqueuePollingEntities(RULE_ID, 'FRESH_TO_JIRA', [7]);

  const moved = await api.moveJira(api.otherJira);
  assert.equal(moved.statusCode, 200, moved.body);
  // The job of the old Jira site is gone; the Freshworks side did not move, so its job stays.
  assert.deepEqual(p.jobs().map(job => [job.payload.direction, job.status]), [['FRESH_TO_JIRA', 'PENDING']]);
  await p.drain();
  assert.deepEqual(p.jobs().map(job => [job.status, job.attempts]), [['COMPLETED', 1]]);
  assert.deepEqual([remote.calls.createIssue, remote.calls.createTicket], [1, 0], 'P-1 of the old Jira site got no ticket');
  assert.deepEqual(p.createdThrough, { jira: [api.otherJira], fresh: [] }, 'the issue was created with the client of the new connection');
  assert.deepEqual(p.links().map(link => [link.jiraIssueKey, link.freshTicketId, link.jiraConnectionId]), [['P-101', 7, api.otherJira]]);
  assert.ok(p.db.getSyncLinkByJiraKey(api.otherJira, 'P-101'));
  assert.equal(p.db.getSyncLinkByJiraKey(original, 'P-101'), null, 'link identity is scoped to the connection');
  assert.deepEqual(p.alerts, []);
});
