import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AppDatabase } from '../db/database.js';
import { checkRouting } from '../services/sync/routingCheck.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/**
 * JFSHD-98: the follow-up run that completes a recovered creation (`pendingCreationRecovery`) must not be stopped
 * by the trigger filters (or the Jira JQL filter) of the side that created the record. Otherwise the flag never
 * clears and the opposite direction throws "awaiting ... creation recovery" on every sweep.
 * Real database, SyncEngine and QueueWorker; only the provider clients are fakes.
 */

type Side = 'fresh' | 'jira';

const JIRA_LABEL = 'freshservice-integration';
const FRESH_TAG = 'escalate';
const status = (name: string) => ({ name, id: name === 'Done' ? '3' : '1', statusCategory: { key: name === 'Done' ? 'done' : 'new' } });

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false, syncAttachments: false,
    syncInlineImages: false, pairingCommentEnabled: false, ...over };
}

/** Freshworks synced scope requires the tag; Jira synced scope requires the label. Both are also creation filters. */
const freshFilters = { newItems: [{ field: 'tags', operator: 'CONTAINS', value: FRESH_TAG }], synced: [{ field: 'tags', operator: 'CONTAINS', value: FRESH_TAG }] };
const jiraFilters = { newItems: [{ field: 'labels', operator: 'CONTAINS', value: JIRA_LABEL }], synced: [{ field: 'labels', operator: 'CONTAINS', value: JIRA_LABEL }] };

/**
 * `source` is the record that exists first: a Freshworks ticket #7 (creates Jira P-1) or a Jira issue P-1
 * (creates Freshworks #7). The next create request of each side can lose its response after it was applied.
 */
function world(t: TestContext, source: Side, over: Record<string, unknown> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const raw = (db as any).db;
  const ids = saveConnectedIntegration(db, rule(over));
  const alerts: Array<{ title: string }> = [];
  const alertService: any = { sendFailureAlert: async (a: any) => { alerts.push(a); return true; } };

  // Record timestamps move on every edit and write, independently of the queue clock.
  let clock = Date.parse('2026-11-28T09:00:00.000Z');
  const stamp = () => new Date(clock += 60_000).toISOString();
  const writes = { jira: 0, fresh: 0 };
  const lose = { jira: true, fresh: true };
  const state = { jqlMatch: true };
  /** Comments of each side; copies delivered by the engine are appended to the other side's list. */
  const comments = { jira: [] as any[], fresh: [] as any[] };

  let issue: any = source === 'jira' ? { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject',
    description: descriptionToAdf('<p>body</p>'), status: status('Open'), priority: { name: 'Medium' }, assignee: null, labels: [JIRA_LABEL], attachment: [],
    updated: stamp() } } : null;
  let ticket: any = source === 'fresh' ? { id: 7, subject: 'subject', description: '<p>body</p>', description_text: 'body', status: 2, priority: 2,
    responder_id: null, type: 'Incident', tags: [FRESH_TAG], attachments: [], custom_fields: {}, updated_at: stamp() } : null;

  const jiraClient: any = {
    createIssue: async (p: any) => {
      writes.jira++;
      issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: p.summary,
        description: descriptionToAdf(p.description), status: status('Open'), priority: { name: p.priorityName ?? 'Medium' }, assignee: null,
        labels: [], attachment: [], updated: stamp() } };
      if (lose.jira) { lose.jira = false; throw new Error('socket hang up'); }
      return { id: issue.id, key: issue.key };
    },
    findCreationMarker: async (marker: string) => issue && adfToText(issue.fields.description).includes(marker) ? [{ id: issue.id, key: issue.key }] : [],
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, name: string) => {
      if (issue.fields.status.name === name) return true;
      writes.jira++;
      issue.fields.status = status(name);
      issue.fields.updated = stamp();
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      writes.jira++;
      Object.assign(issue.fields, structuredClone(fields));
      if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
      issue.fields.updated = stamp();
    },
    matchesIssueJql: async () => state.jqlMatch,
    getComments: async () => structuredClone(comments.jira),
    addComment: async (_key: string, body: any) => {
      const id = String(9000 + comments.jira.length);
      comments.jira.push({ id, body: typeof body === 'string' ? descriptionToAdf(body) : structuredClone(body), author: { accountId: 'bot', displayName: 'Sync' } });
      return { id };
    }
  };
  const freshClient: any = {
    createTicket: async (p: any) => {
      writes.fresh++;
      ticket = { id: 7, subject: p.subject, description: p.description, description_text: '', status: p.status, priority: p.priority,
        responder_id: p.responderId ?? null, type: 'Incident', tags: [], attachments: [], custom_fields: {}, updated_at: stamp() };
      if (lose.fresh) { lose.fresh = false; throw new Error('socket hang up'); }
      return structuredClone(ticket);
    },
    getUpdatedTickets: async () => ticket ? [structuredClone(ticket)] : [],
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      writes.fresh++;
      const { responderId, customFields, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest));
      if (responderId !== undefined) ticket.responder_id = responderId;
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...customFields };
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    },
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getConversations: async () => structuredClone(comments.fresh),
    addNote: async (_ticket: number, body: string, privateNote: boolean) => {
      const note = { id: 8000 + comments.fresh.length, body, body_text: body, private: privateNote, incoming: false, attachments: [] };
      comments.fresh.push(note);
      return structuredClone(note);
    }
  };

  const engine: any = new SyncEngine(db, alertService);
  engine.getClients = (integrationId: string) => integrationId === 'rule' ? { jiraClient, freshClient, ...ids } : null;
  const worker: any = new QueueWorker(db, engine, alertService);

  const drain = async () => { for (let guard = 0; guard < 50 && await worker.processNext(); guard++); };
  const push = async (type: 'POLL_SYNC' | 'MANUAL_SYNC', payload: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    db.pushQueueJob({ id, type, payload: { integrationId: 'rule', ...payload }, maxAttempts: 5 });
    await drain();
    return db.getQueueJob(id)!;
  };
  const fromJira = (type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC', extra: Record<string, unknown> = {}) =>
    push(type, { direction: 'JIRA_TO_FRESH', jiraKey: 'P-1', ...extra });
  const fromFresh = (type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC', extra: Record<string, unknown> = {}) =>
    push(type, { direction: 'FRESH_TO_JIRA', freshTicketId: 7, ...extra });
  const link = () => db.getSyncLinkByFreshId(ids.freshConnectionId, 7);
  const logs = (pattern: string) => (raw.prepare('SELECT status, message, fresh_id FROM sync_logs WHERE message LIKE ? ORDER BY rowid').all(`%${pattern}%`) as any[]);
  /** Postpones the queued follow-up so another job can run before it. */
  const holdFollowUp = () => raw.prepare("UPDATE queue_jobs SET scheduled_at = '2999-01-01T00:00:00.000Z' WHERE status = 'PENDING'").run();
  const pendingFollowUps = () => (raw.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE status = 'PENDING'").get() as any).n as number;

  /**
   * The creation request of the source side is applied remotely but its response is lost; the retry finds the
   * marker and saves a recovered pair. The queued follow-up job is left PENDING for the caller to run.
   */
  const recoverCreation = async () => {
    const run = (s: Side) => s === 'fresh'
      ? engine.handleFreshEvent({ integrationId: 'rule', triggerSource: 'POLLING', ticket: { id: 7 } })
      : engine.handleJiraEvent({ integrationId: 'rule', triggerSource: 'POLLING', issue: { key: 'P-1' } });
    await assert.rejects(run(source), /socket hang up/);
    await run(source);
    const recovered = link();
    assert.ok(recovered, 'the recovery saved the pair');
    assert.equal(recovered.metadata?.pendingCreationRecovery, source === 'fresh' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH');
    assert.equal(pendingFollowUps(), 1, 'one follow-up job is queued');
  };
  /** The source record leaves the synced scope of its own trigger filter. */
  const leaveScope = () => {
    if (source === 'fresh') { ticket.tags = []; ticket.updated_at = stamp(); }
    else { issue.fields.labels = []; issue.fields.updated = stamp(); }
  };
  /** Puts a Jira issue in place, as created earlier by a request whose outcome was not recorded. */
  const placeJiraIssue = (descriptionHtml: string) => {
    issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Jira edit',
      description: descriptionToAdf(descriptionHtml), status: status('Open'), priority: { name: 'Medium' }, assignee: null, labels: [], attachment: [],
      updated: stamp() } };
  };
  const enterScope = () => {
    if (source === 'fresh') { ticket.tags = [FRESH_TAG]; ticket.updated_at = stamp(); }
    else { issue.fields.labels = [JIRA_LABEL]; issue.fields.updated = stamp(); }
  };
  const editJiraSummary = (value: string) => { issue.fields.summary = value; issue.fields.updated = stamp(); };
  /** Two rounds of polling jobs in both directions, as the sweep does; returns the provider writes they caused. */
  const pollBoth = async () => {
    const before = { ...writes };
    for (let round = 0; round < 2; round++) {
      assert.equal((await fromJira()).status, 'COMPLETED');
      assert.equal((await fromFresh()).status, 'COMPLETED');
    }
    return { jira: writes.jira - before.jira, fresh: writes.fresh - before.fresh };
  };

  return { db, ids, engine, state, writes, comments, alerts, drain, holdFollowUp, fromJira, fromFresh, link, logs, recoverCreation, leaveScope, enterScope,
    editJiraSummary, placeJiraIssue, pollBoth, issue: () => issue, ticket: () => ticket };
}

type World = ReturnType<typeof world>;

/** The pair finished its recovery: no pending flag, dashboard state ACTIVE, and the opposite side runs normally. */
async function assertHealed(w: World, opposite: Side) {
  const healed = w.link()!;
  assert.equal(healed.metadata?.pendingCreationRecovery, undefined, 'flag cleared');
  assert.equal(linkState(healed), 'ACTIVE');
  const job = await (opposite === 'jira' ? w.fromJira() : w.fromFresh());
  assert.equal(job.status, 'COMPLETED', 'the opposite direction no longer throws');
  assert.equal(job.attempts, 1);
  assert.deepEqual(w.logs('awaiting'), []);
}

const scenarios: Array<{ name: string; source: Side; over: Record<string, unknown>; leave: (w: World) => void; enter: (w: World) => void; bypassLog: string }> = [
  { name: 'FRESH_TO_JIRA with a Freshworks synced-scope trigger filter', source: 'fresh', over: { triggerFilters: { freshFilters } },
    leave: w => w.leaveScope(), enter: w => w.enterScope(), bypassLog: 'Trigger filters (synced) not applied' },
  { name: 'JIRA_TO_FRESH with a Jira synced-scope trigger filter (label removed)', source: 'jira', over: { triggerFilters: { jiraFilters } },
    leave: w => w.leaveScope(), enter: w => w.enterScope(), bypassLog: 'Trigger filters (synced) not applied' },
  { name: 'JIRA_TO_FRESH with filterJiraJql', source: 'jira', over: { filterJiraJql: 'labels = freshservice-integration' },
    leave: w => { w.state.jqlMatch = false; }, enter: w => { w.state.jqlMatch = true; }, bypassLog: 'JQL filter not applied' }
];

/** The routing check of the source record (JFSHD-168) with the world's clients; it must not ask for JQL a recovery ignores. */
async function routingRow(w: World, source: Side) {
  const { jiraClient, freshClient } = w.engine.getClients('rule');
  const result = await checkRouting({ db: w.db, syncEngine: { jiraClientFor: () => jiraClient, freshClientFor: () => freshClient, clientsForConnections: () => w.engine.getClients('rule') } },
    source === 'jira' ? { connectionId: w.ids.jiraConnectionId, jiraKey: 'P-1' } : { connectionId: w.ids.freshConnectionId, freshTicketId: 7 });
  return result.rules[0];
}

for (const s of scenarios) {
  test(`${s.name}: the routing check says the filter is not applied, as the follow-up does`, async t => {
    const w = world(t, s.source, s.over);
    await w.recoverCreation();
    s.leave(w);
    const before = JSON.stringify(w.link());
    const row = await routingRow(w, s.source);
    assert.equal(row.outcome, 'LINKED');
    assert.equal(row.hold, 'The creation of this pair is not complete yet; the rule finishes it first');
    assert.deepEqual(row.steps.map(step => step.result), ['PASSED', 'NOT_RUN'], JSON.stringify(row.steps));
    assert.match(row.steps[1].text, /^(Trigger filters|JQL filter) not applied: the next run completes the creation of this pair/);
    assert.equal(JSON.stringify(w.link()), before, 'the check does not touch the pair');
    await w.drain();
    assert.equal(w.logs(s.bypassLog).length, 1, 'the handler did not apply it either');
  });
}

test('a pair in review keeps its filters in the routing check, also before a run has marked it', async t => {
  const w = world(t, 'fresh', { triggerFilters: { freshFilters } });
  await w.recoverCreation();
  w.leaveScope();
  const pair = w.link()!;
  w.db.saveSyncLink({ ...pair, metadata: { ...pair.metadata, creationRecoveryNeedsReview: true } });
  const marked = await routingRow(w, 'fresh');
  assert.deepEqual(marked.steps.map(step => [step.check, step.result]), [['ROUTING', 'PASSED'], ['FILTERS', 'FAILED']]);
  assert.match(marked.hold!, /waits for operator review/);

  // Without its creation snapshot the next run puts the pair in review; the check says so and leaves the mark to the run.
  w.db.saveSyncLink(pair);
  (w.db as any).db.prepare('DELETE FROM creation_intents').run();
  const unmarked = await routingRow(w, 'fresh');
  assert.deepEqual([unmarked.steps[1].result, unmarked.hold], [marked.steps[1].result, marked.hold]);
  assert.equal(w.link()!.metadata?.creationRecoveryNeedsReview, undefined);
});

for (const s of scenarios) {
  test(`${s.name}: the follow-up completes the recovered creation although the source no longer matches`, async t => {
    const w = world(t, s.source, s.over);
    await w.recoverCreation();
    const alertsAfterRecovery = w.alerts.length;
    s.leave(w);
    await w.drain();

    const opposite: Side = s.source === 'fresh' ? 'jira' : 'fresh';
    await assertHealed(w, opposite);
    const bypass = w.logs(s.bypassLog);
    assert.equal(bypass.length, 1, 'the bypass is written to the audit log once');
    assert.equal(bypass[0].status, 'SKIPPED');
    assert.match(bypass[0].message, /recovered creation/);
    assert.deepEqual(w.logs('did not match'), [], 'no filter skip for the follow-up');
    assert.equal(w.link()!.metadata?.pendingMarkerCleanup, undefined, 'the creation marker was removed');

    // Echo check: no provider writes from later polling in either direction, in or out of the filter scope.
    assert.deepEqual(await w.pollBoth(), { jira: 0, fresh: 0 }, 'out of scope');
    s.enter(w);
    assert.deepEqual(await w.pollBoth(), { jira: 0, fresh: 0 }, 'back in scope');
    assert.equal(w.logs(s.bypassLog).length, 1, 'the bypass happened once');
    assert.equal(w.alerts.length, alertsAfterRecovery, 'no alert after the recovery');
  });
}

test('the opposite direction of a pending pair still throws "awaiting" before the follow-up ran, whatever its own filter says', async t => {
  for (const source of ['fresh', 'jira'] as const) {
    const w = world(t, source, { triggerFilters: { freshFilters, jiraFilters } });
    await w.recoverCreation();
    w.holdFollowUp();
    const job = await (source === 'fresh' ? w.fromJira() : w.fromFresh());
    assert.equal(job.status, 'PENDING', `${source}: the opposite job is retried`);
    assert.equal(job.attempts, 1);
    assert.match(String(job.lastError), source === 'fresh' ? /awaiting Freshworks creation recovery/ : /awaiting Jira creation recovery/);
    assert.equal(w.link()!.metadata?.pendingCreationRecovery, source === 'fresh' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH');
    assert.deepEqual(w.logs('not applied'), [], `${source}: no bypass for the opposite direction`);
  }
});

/** Closes the rule's schedule: its daily half hour starts two hours from now (UTC). */
function closeSchedule(w: World) {
  const hour = String((new Date().getUTCHours() + 2) % 24).padStart(2, '0');
  w.db.saveIntegration({ ...w.db.getIntegration('rule')!, workingOnWeekends: true, workingHoursFrom: `${hour}:00`, workingHoursTo: `${hour}:30` });
}

/** The three pending flags a handler refuses to run over, each with the direction that waits for the other side. */
const waitingSides: Array<{ flag: string; source: Side; run: (w: World, type: 'POLL_SYNC' | 'MANUAL_SYNC') => ReturnType<World['fromJira']>; pend: (w: World) => Promise<void>; error: RegExp }> = [
  { flag: "pendingCreationRecovery 'FRESH_TO_JIRA'", source: 'fresh', run: (w, type) => w.fromJira(type), pend: async w => w.recoverCreation(), error: /awaiting Freshworks creation recovery/ },
  { flag: "pendingCreationRecovery 'JIRA_TO_FRESH'", source: 'jira', run: (w, type) => w.fromFresh(type), pend: async w => w.recoverCreation(), error: /awaiting Jira creation recovery/ },
  { flag: 'pendingJiraDescription', source: 'fresh', run: (w, type) => w.fromJira(type), error: /awaiting Jira description image recovery/, pend: async w => {
    await w.recoverCreation();
    await w.drain();
    const pair = w.link()!;
    w.db.saveSyncLink({ ...pair, metadata: { ...pair.metadata, pendingJiraDescription: { expectedHash: 'hash' } } });
  } }
];

for (const side of waitingSides) {
  test(`JFSHD-207 a poll of a pair with ${side.flag} waits for the operating schedule without an attempt or an alert`, async t => {
    const w = world(t, side.source);
    await side.pend(w);
    w.holdFollowUp();
    closeSchedule(w);
    const alerts = w.alerts.length;
    const failures = () => w.logs('').filter(entry => entry.status === 'FAILED').length;
    const failed = failures();

    const job = await side.run(w, 'POLL_SYNC');
    const { scheduled_by: scheduledBy } = (w.db as any).db.prepare('SELECT scheduled_by FROM queue_jobs WHERE id = ?').get(job.id);
    assert.deepEqual([job.status, job.attempts, scheduledBy, job.lastError], ['PENDING', 0, 'SCHEDULE', null]);
    assert.ok(Date.parse(job.scheduledAt!) > Date.now(), 'the next working window');
    assert.equal(w.alerts.length, alerts, 'no alert');
    assert.equal(failures(), failed, 'no FAILED log entry');

    // A manual push bypasses the schedule and still meets the recovery it has to wait for.
    const manual = await side.run(w, 'MANUAL_SYNC');
    assert.equal(manual.attempts, 1);
    assert.match(String(manual.lastError), side.error);
  });
}

test('JFSHD-207 an explicit resume of a pair in review still completes outside the operating schedule', async t => {
  const w = world(t, 'fresh');
  const pair = await reviewPair(w);
  await w.drain();
  closeSchedule(w);
  const job = await w.fromFresh('MANUAL_SYNC', { resumeCreationRecovery: true, linkId: pair.id });
  assert.equal(job.status, 'COMPLETED');
  assert.equal(w.link()!.metadata?.creationRecoveryNeedsReview, undefined);
  assert.equal(w.link()!.metadata?.pendingCreationRecovery, undefined);
});

test('filters still apply to an ordinary linked pair without a pending recovery', async t => {
  for (const source of ['fresh', 'jira'] as const) {
    const w = world(t, source, { triggerFilters: { freshFilters, jiraFilters }, filterJiraJql: 'labels = freshservice-integration' });
    await w.recoverCreation();
    await w.drain();
    assert.equal(w.link()!.metadata?.pendingCreationRecovery, undefined);
    await w.pollBoth();

    w.leaveScope();
    if (source === 'fresh') w.ticket().subject = 'changed out of scope';
    else { w.issue().fields.summary = 'changed out of scope'; w.state.jqlMatch = false; }
    const before = { ...w.writes };
    const skipsBefore = w.logs('did not match').length;
    const job = await (source === 'fresh' ? w.fromFresh() : w.fromJira());
    assert.equal(job.status, 'COMPLETED');
    assert.deepEqual(w.writes, before, `${source}: nothing written`);
    const skipped = w.logs('did not match').slice(skipsBefore);
    assert.equal(skipped.length, 1, `${source}: one filter skip`);
    assert.equal(skipped[0].status, 'SKIPPED');
    assert.match(skipped[0].message, source === 'fresh' ? /Freshworks ticket #7 did not match (trigger filters \(synced\))/ : /Jira issue P-1 did not match (trigger filters|JQL)/);
    assert.deepEqual(w.logs('not applied'), [], `${source}: no bypass`);
  }
});

/**
 * A legacy recovered Freshworks creation without a saved snapshot: the pair is in review and its automated field
 * writes stay paused until an operator resumes it. The Jira issue was created without the Jira label.
 */
async function reviewPair(w: World) {
  const intent = w.db.beginCreationIntent('FRESH_TO_JIRA', '7', 'rule', w.ids.freshConnectionId);
  w.placeJiraIssue(`<p>Jira body</p><p>${intent.marker}</p>`);
  w.db.setCreationIntentResult('FRESH_TO_JIRA', '7', { id: '1001', key: 'P-1' }, w.ids.freshConnectionId);
  await w.engine.handleFreshEvent({ integrationId: 'rule', triggerSource: 'POLLING', ticket: { id: 7 } });
  const pair = w.link()!;
  assert.equal(pair.metadata?.creationRecoveryNeedsReview, true);
  assert.equal(pair.metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA');
  return pair;
}

test('a pair in review: the automatic follow-up still stops, and the Jira side keeps its own filter', async t => {
  const w = world(t, 'fresh', { triggerFilters: { freshFilters, jiraFilters } });
  await reviewPair(w);
  w.leaveScope();
  const before = { ...w.writes };
  await w.drain();
  const fresh = await w.fromFresh();
  const jira = await w.fromJira();
  assert.equal(fresh.status, 'COMPLETED');
  assert.equal(jira.status, 'COMPLETED');
  assert.deepEqual(w.writes, before, 'no field writes while the pair needs review');
  const pair = w.link()!;
  assert.equal(pair.metadata?.creationRecoveryNeedsReview, true);
  assert.equal(pair.metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA');
  assert.equal(linkState(pair), 'NEEDS_REVIEW');
  assert.deepEqual(w.logs('not applied'), [], 'no bypass without an explicit resume');
  const skips = w.logs('did not match trigger filters (synced)').map(entry => entry.message);
  assert.ok(skips.some(message => message.includes('Freshworks ticket #7')), 'the Freshworks follow-up is filtered');
  assert.ok(skips.some(message => message.includes('Jira issue P-1')), 'the Jira run of the pair in review is filtered');
});

/**
 * A Freshworks creation in review resumed from Jira: the run belongs to the opposite direction of the pending
 * recovery, so the Jira trigger filters and the JQL filter still apply and the pair stays in review.
 */
const oppositeResumeVariants: Array<{ name: string; over: Record<string, unknown>; leave: (w: World) => void; skipLog: string }> = [
  { name: 'Jira trigger filters', over: { triggerFilters: { jiraFilters } }, leave: () => {}, skipLog: 'Jira issue P-1 did not match trigger filters (synced)' },
  { name: 'filterJiraJql', over: { filterJiraJql: 'labels = freshservice-integration' }, leave: w => { w.state.jqlMatch = false; },
    skipLog: 'Jira issue P-1 did not match JQL filter' }
];

for (const v of oppositeResumeVariants) {
  test(`a pair in review: an explicit resume from Jira keeps the ${v.name} (no bypass for the opposite direction)`, async t => {
    const w = world(t, 'fresh', v.over);
    const pair = await reviewPair(w);
    v.leave(w);
    await w.drain();
    const before = { ...w.writes };

    const job = await w.fromJira('MANUAL_SYNC', { resumeCreationRecovery: true, linkId: pair.id });
    assert.equal(job.status, 'COMPLETED');
    assert.deepEqual(w.writes, before, 'nothing written');
    assert.deepEqual(w.logs('not applied'), [], 'no bypass for the opposite direction');
    assert.equal(w.logs(v.skipLog).length, 1, 'the Jira resume is filtered');
    // The skip of a linked pair carries its ticket, so the pair's history (GET /api/links/:id/details) lists it.
    assert.equal(w.logs(v.skipLog)[0].fresh_id, 7);
    const stillInReview = w.link()!;
    assert.equal(stillInReview.metadata?.creationRecoveryNeedsReview, true);
    assert.equal(stillInReview.metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA');
  });
}

test('a pair in review: an explicit resume from Freshworks completes the creation although the ticket no longer matches', async t => {
  const w = world(t, 'fresh', { triggerFilters: { freshFilters } });
  const pair = await reviewPair(w);
  w.leaveScope();
  await w.drain();
  w.ticket().subject = 'Fresh edit';
  w.ticket().updated_at = new Date(Date.parse(w.ticket().updated_at) + 60_000).toISOString();

  const job = await w.fromFresh('MANUAL_SYNC', { resumeCreationRecovery: true, linkId: pair.id });
  assert.equal(job.status, 'COMPLETED');
  const resumed = w.link()!;
  assert.equal(resumed.metadata?.creationRecoveryNeedsReview, undefined);
  assert.equal(resumed.metadata?.pendingCreationRecovery, undefined);
  assert.equal(w.issue().fields.summary, 'Fresh edit', 'the selected source was written');
  assert.equal(w.logs('Trigger filters (synced) not applied').length, 1);
  await assertHealed(w, 'jira');
  assert.deepEqual(await w.pollBoth(), { jira: 0, fresh: 0 });
});

test('LAST_WINS: a newer Jira edit made after the source left the filter is kept by the follow-up', async t => {
  const w = world(t, 'fresh', { triggerFilters: { freshFilters } });
  await w.recoverCreation();
  w.leaveScope();
  w.editJiraSummary('edited in Jira');
  await w.drain();

  assert.equal(w.issue().fields.summary, 'edited in Jira', 'the Freshworks subject did not overwrite the newer Jira edit');
  await assertHealed(w, 'jira');
  assert.equal(w.ticket().subject, 'edited in Jira', 'the Jira edit reached Freshworks');
  assert.deepEqual(await w.pollBoth(), { jira: 0, fresh: 0 });
  assert.equal(w.issue().fields.summary, 'edited in Jira');
});

/**
 * The bypass is not limited to fields: with comment sync on, a comment added to the source record while it was out
 * of the filter scope is delivered by the completing run, once, and later polls do not deliver it again.
 */
for (const s of scenarios.slice(0, 2)) {
  test(`${s.name}: comments of the source record are delivered once by the completing run`, async t => {
    const w = world(t, s.source, { ...s.over, syncComments: true });
    await w.recoverCreation();
    s.leave(w);
    if (s.source === 'fresh') {
      w.comments.fresh.push({ id: 501, body: '<div>Customer reply</div>', body_text: 'Customer reply', private: false, incoming: true, user_id: 42, attachments: [] });
    } else {
      w.comments.jira.push({ id: '501', body: descriptionToAdf('<p>Agent comment</p>'), author: { accountId: 'agent', displayName: 'Agent' },
        properties: [{ key: 'sd.public.comment', value: { internal: false } }] });
    }
    await w.drain();

    const opposite: Side = s.source === 'fresh' ? 'jira' : 'fresh';
    await assertHealed(w, opposite);
    const delivered = () => s.source === 'fresh'
      ? w.comments.jira.filter(c => adfToText(c.body).includes('Customer reply'))
      : w.comments.fresh.filter(n => String(n.body).includes('Agent comment'));
    assert.equal(delivered().length, 1, 'the comment was delivered by the completing run');
    await w.pollBoth();
    s.enter(w);
    await w.pollBoth();
    assert.equal(delivered().length, 1, 'no duplicate on later polls');
    const echoes = s.source === 'fresh' ? w.comments.fresh.length : w.comments.jira.length;
    assert.equal(echoes, 1, 'the delivered copy did not come back to the source');
  });
}
