import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { PollingService } from '../services/polling/pollingService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { FreshTicket, IntegrationRule } from '../types/index.js';

/**
 * JFSHD-108: unlinking a live pair. Real database, sync engine, polling service, queue worker, migration engine and
 * management API; only the provider HTTP boundary is faked (Jira client methods, Freshworks transport).
 */

const TOKEN = 'unlink-live-token';
const admin = { authorization: `Bearer ${TOKEN}` };

const RULE: IntegrationRule = {
  id: 'rule', name: 'Unlink rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', freshTicketType: 'Incident', freshGroupId: 23,
  statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
};

const notFound = () => Object.assign(new Error('HTTP 404'), { response: { status: 404 } });

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';

  const db = new AppDatabase(':memory:');
  const raw = (db as any).db;
  const ids = saveConnectedIntegration(db, RULE);
  const alertService = new AlertService(db);
  const engine = new SyncEngine(db, alertService);
  const migration = new MigrationEngine(db, engine, new RateLimitPause());
  (migration as any).sleep = async () => {};
  const polling = new PollingService(db, engine);
  const worker: any = new QueueWorker(db, engine, alertService, 1, { jobTimeoutMs: 60_000, terminate: () => {} });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: migration, alertService, syncEngine: engine });
  await app.ready();

  const clients = engine.getClients(RULE.id);
  assert.ok(clients);
  const { jiraClient: jira, freshClient: fresh } = clients;

  // Provider state: Jira issues by id (a moved issue answers to its old key too), Freshworks tickets by id.
  const issues = new Map<string, any>();
  const oldKeys = new Map<string, string>();
  const tickets = new Map<number, FreshTicket>();
  const created = { tickets: [] as number[], issues: [] as string[] };
  let nextTicketId = 42;
  let nextIssue = 50;
  const findIssue = (key: string) => [...issues.values()].find(issue => issue.key === key) ?? issues.get(oldKeys.get(key) ?? '');
  const addIssue = (id: string, key: string, summary: string) => {
    issues.set(id, { id, key, fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, summary, description: descriptionToAdf(`<p>${summary} body</p>`),
      status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: new Date().toISOString()
    } });
  };

  jira.getIssue = async (key: string) => {
    const issue = findIssue(key);
    if (!issue) throw notFound();
    return structuredClone(issue);
  };
  jira.createIssue = async params => {
    const id = String(nextIssue);
    const key = `P-${nextIssue++}`;
    addIssue(id, key, params.summary);
    if (params.description !== undefined) issues.get(id).fields.description = descriptionToAdf(params.description ?? '');
    created.issues.push(key);
    return { id, key };
  };
  jira.validateFieldsAgainstEditMeta = async (_key, fields) => ({ validFields: fields, droppedFields: [] });
  jira.updateIssue = async (key, fields, description) => {
    const issue = findIssue(key);
    if (!issue) throw notFound();
    Object.assign(issue.fields, fields);
    if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : description;
  };
  jira.transitionIssueToStatus = async () => true;
  jira.getComments = async () => [];
  // Discovery returns every issue: the window of the next poll always covers a recent update.
  jira.searchIssues = (async () => ({
    issues: [...issues.values()].map(issue => structuredClone(issue)), total: issues.size, isLast: true
  })) as any;
  fresh.getUpdatedTickets = async (_since: string, page = 1) => page === 1 ? [...tickets.values()].map(t => structuredClone(t)) : [];
  fresh.filterTickets = async (_query?: string, page = 1) => ({
    tickets: page === 1 ? [...tickets.values()].map(t => structuredClone(t)) : [], total: tickets.size, pageSize: 30
  });
  fresh.getConversations = async () => [];

  const ticketOf = (url: string) => {
    const ticket = tickets.get(Number(url.split('/').pop()));
    if (!ticket || ticket.deleted) throw notFound();
    return ticket;
  };
  Object.assign(fresh, { client: {
    post: async (url: string, body: Partial<FreshTicket>) => {
      assert.equal(url, '/api/v2/tickets');
      const id = nextTicketId++;
      tickets.set(id, { ...body, id, type: 'Incident', updated_at: new Date().toISOString() } as FreshTicket);
      created.tickets.push(id);
      return { data: { ticket: structuredClone(tickets.get(id)) } };
    },
    get: async (url: string) => ({ data: { ticket: structuredClone(ticketOf(url)) } }),
    put: async (url: string, body: Partial<FreshTicket>) => {
      const ticket = ticketOf(url);
      Object.assign(ticket, body, { updated_at: new Date().toISOString() });
      return { data: { ticket: structuredClone(ticket) } };
    }
  } });

  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: admin, payload: payload as object | undefined });

  /** Process every due queue job; the queue is the same one the server drains. */
  const drain = async () => {
    for (let i = 0; i < 50; i++) {
      const due = raw.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE status = 'PENDING' AND scheduled_at <= ?").get(new Date().toISOString()).n;
      if (!due) return;
      await worker.processNext();
    }
    assert.fail('queue did not drain');
  };
  /** One polling cycle of both directions (made due), then the jobs it queued. */
  const pollCycle = async () => {
    raw.prepare("UPDATE polling_state SET next_run_at = '2000-01-01T00:00:00Z'").run();
    await polling.runOnce();
    await drain();
  };
  /** Mark both records as freshly updated, as an operator editing them right before or after the unlink would. */
  const touch = (jiraKey: string, ticketId: number) => {
    findIssue(jiraKey).fields.updated = new Date().toISOString();
    tickets.get(ticketId)!.updated_at = new Date().toISOString();
  };
  const unlink = (linkId: string, body: Record<string, unknown>) => call('POST', `/api/integrations/rule/links/${linkId}/unlink`, body);
  const count = (sql: string, ...args: unknown[]) => raw.prepare(sql).get(...args).n as number;
  const jobs = () => raw.prepare('SELECT id, status, payload FROM queue_jobs ORDER BY rowid').all()
    .map((row: any) => ({ ...row, payload: JSON.parse(row.payload) }));
  const logs = () => db.getLogs(500);

  /** Create the pair P-1 <-> #42 the normal way: discovery of P-1 makes Freshworks ticket #42. */
  const createPair = async () => {
    addIssue('10', 'P-1', 'Printer jam');
    await engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: RULE.id, issue: { key: 'P-1' } });
    const link = db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1');
    assert.ok(link, 'the pair was created');
    assert.equal(link.freshTicketId, 42);
    assert.deepEqual(created, { tickets: [42], issues: [] });
    assert.equal(count("SELECT COUNT(*) AS n FROM creation_intents WHERE direction = 'JIRA_TO_FRESH' AND source_id = 'P-1' AND remote_result IS NOT NULL"), 1,
      'the creation left a resolved intent that would re-pair P-1 with #42');
    return link;
  };

  return {
    db, raw, ids, engine, migration, issues, oldKeys, tickets, created, call, drain, pollCycle, touch, unlink, count, jobs, logs, createPair, findIssue,
    async close() {
      await migration.stop();
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
}

test('unlink removes waiting and failed work, reserved deliveries and resolved intents, keeps open intents, and logs UNLINK', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    const other = { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-99' };
    f.db.pushQueueJob({ id: 'pending-key', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'pending-link', type: 'RESYNC_LINK', payload: { integrationId: 'rule', linkId: link.id }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'failed-ticket', type: 'MANUAL_SYNC', payload: { integrationId: 'rule', freshTicketId: 42 }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'pending-other', type: 'POLL_SYNC', payload: other, maxAttempts: 3 });
    f.raw.prepare("UPDATE queue_jobs SET status = 'FAILED', updated_at = '2000-01-01 00:00:00' WHERE id = 'failed-ticket'").run();
    f.db.beginSideEffectIntent('comment-intent', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule', linkId: link.id, sourceId: '1000', marker: 'm1' });
    f.db.recordSyncedComment(link.id, '1000', 7000, 'hash');
    f.db.recordSyncedAttachment(link.id, '2000', 8000, 'a.png', 10, null);
    f.db.saveSyncedTask({ id: 'task', syncLinkId: link.id, jiraSubtaskKey: 'P-2', freshTaskId: 5, freshTicketId: 42, status: 'open', lastSyncedAt: '' });
    // A Freshworks -> Jira creation of #42 with an unknown outcome: it must survive the unlink.
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule', f.ids.freshConnectionId);
    f.raw.prepare("UPDATE creation_intents SET created_at = '2000-01-01 00:00:00'").run();

    const res = await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), {
      success: true, removed: true, suppressRediscovery: true,
      pendingJobsRemoved: 2, failedJobsRemoved: 1, sideEffectIntentsRemoved: 1, creationIntentsRemoved: 1
    });

    assert.equal(f.db.getSyncLinkById('rule', link.id), null);
    assert.deepEqual(f.jobs().map((job: any) => job.id), ['pending-other']);
    assert.equal(f.count('SELECT COUNT(*) AS n FROM side_effect_intents'), 0);
    for (const table of ['synced_comments', 'synced_attachments', 'synced_tasks']) {
      assert.equal(f.count(`SELECT COUNT(*) AS n FROM ${table}`), 0, `${table} cascaded`);
    }
    const intents = f.raw.prepare('SELECT direction, source_id, remote_result FROM creation_intents').all();
    assert.deepEqual(intents, [{ direction: 'FRESH_TO_JIRA', source_id: '42', remote_result: null }], 'only the open intent is kept');

    // Neither a requeue of failed jobs nor the retention purge finds anything of the pair.
    assert.deepEqual(f.db.retryFailedJobs(), { requeued: 0, skipped: 0 });
    const purged = f.db.purgeExpired({ completedJobsHours: 1, failedJobsDays: 1, logsDays: 100_000 }, new Date('2100-01-01T00:00:00Z'));
    assert.equal(purged.failedJobs, 0);
    assert.equal(purged.creationIntents, 0);

    const ignored = (await f.call('GET', '/api/integrations/rule/ignored-records')).json().records;
    assert.deepEqual(ignored.map((r: any) => [r.provider, r.recordId, r.jiraIssueId, r.counterpart, r.connectionId]).sort(), [
      ['FRESH', '42', undefined, 'P-1', f.ids.freshConnectionId],
      ['JIRA', 'P-1', '10', '42', f.ids.jiraConnectionId]
    ]);
    const entry = f.logs().find(log => log.action === 'UNLINK');
    assert.ok(entry);
    assert.equal(entry.jiraKey, 'P-1');
    assert.equal(entry.freshId, 42);
    assert.equal(entry.triggerSource, 'MANUAL');
    assert.equal((entry.payload as any).suppressRediscovery, true);
    assert.equal((entry.payload as any).actor, 'bearer');
    assert.deepEqual((entry.payload as any).counts, { pendingJobsRemoved: 2, failedJobsRemoved: 1, sideEffectIntentsRemoved: 1, creationIntentsRemoved: 1 });
    // Nothing was written to either provider.
    assert.deepEqual(f.created, { tickets: [42], issues: [] });
  } finally { await f.close(); }
});

test('unlink refuses a processing job, changed identifiers and a busy link lock without writing anything', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    const body = { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true };
    assert.equal((await f.call('POST', `/api/integrations/missing/links/${link.id}/unlink`, body)).statusCode, 404);
    assert.equal((await f.unlink('missing', body)).statusCode, 404);
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42 })).statusCode, 400, 'suppressRediscovery is required');

    for (const stale of [{ ...body, freshTicketId: 43 }, { ...body, jiraKey: 'P-2' }]) {
      const res = await f.unlink(link.id, stale);
      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /Link changed; reload/);
    }

    f.db.pushQueueJob({ id: 'busy', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 42 }, maxAttempts: 3 });
    assert.equal(f.db.claimNextJob()?.id, 'busy');
    assert.equal((await f.unlink(link.id, body)).statusCode, 409, 'a PROCESSING job of the pair');
    f.db.completeJob('busy');

    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const held = f.engine.withLinkLock(link.id, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
    await inside;
    const locked = await f.unlink(link.id, body);
    assert.equal(locked.statusCode, 409);
    assert.match(locked.json().error, /processed/);
    release();
    await held;

    assert.ok(f.db.getSyncLinkById('rule', link.id), 'the pair is still linked');
    assert.equal(f.db.listIgnoredRecords('rule').length, 0);
    assert.equal(f.logs().filter(log => log.action === 'UNLINK').length, 0);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM creation_intents WHERE remote_result IS NOT NULL"), 1);
  } finally { await f.close(); }
});

test('with suppression, a poll whose window covers a fresh update creates nothing in either direction', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);
    f.touch('P-1', 42);

    await f.pollCycle();
    // Freshworks discovery does not even queue the ignored ticket; the Jira job reaches the handler and is skipped.
    const queued = f.jobs().filter((job: any) => job.payload.jiraKey === 'P-1' || job.payload.freshTicketId === 42);
    assert.deepEqual(queued.map((job: any) => [job.payload.direction, job.status]), [['JIRA_TO_FRESH', 'COMPLETED']]);
    f.touch('P-1', 42);
    await f.pollCycle();

    assert.deepEqual(f.created, { tickets: [42], issues: [] });
    assert.equal(f.db.getSyncLinksByIntegration('rule').length, 0);
    assert.equal(f.jobs().filter((job: any) => job.status !== 'COMPLETED').length, 0, 'no job failed or waits for a retry');
  } finally { await f.close(); }
});

test('without suppression, a poll re-creates counterparts but never silently restores the old pair', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: false })).statusCode, 200);
    assert.equal(f.db.listIgnoredRecords('rule').length, 0);
    f.touch('P-1', 42);

    await f.pollCycle();

    // Each record is unlinked again, so each gets a new counterpart (the documented risk of not suppressing);
    // the resolved intent of P-1 was removed, so it is not re-paired with #42.
    const jiraSide = f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'P-1');
    const freshSide = f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 42);
    assert.ok(jiraSide && freshSide);
    assert.notEqual(jiraSide.freshTicketId, 42);
    assert.notEqual(freshSide.jiraIssueKey, 'P-1');
    assert.deepEqual(f.created, { tickets: [42, 43], issues: ['P-50'] });
    assert.equal(jiraSide.freshTicketId, 43);
    assert.equal(freshSide.jiraIssueKey, 'P-50');
    assert.equal(f.jobs().filter((job: any) => job.status !== 'COMPLETED').length, 0);
  } finally { await f.close(); }
});

test('historical migration over ignored records creates nothing in either direction', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);

    for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
      const task = await f.migration.startMigration({ integrationId: 'rule', direction });
      await Promise.all((f.migration as any).activeTasks.values());
      const done = f.db.getMigrationTask(task.id)!;
      assert.equal(done.status, 'COMPLETED', direction);
      assert.equal(done.processedItems, 1, direction);
      assert.equal(done.successItems, 0, direction);
      assert.equal(done.failedItems, 0, direction);
      const items = f.db.listMigrationItems(task.id, { limit: 10 });
      assert.deepEqual(items.map(item => item.status), ['SKIPPED'], direction);
      assert.match(items[0].reason!, /unlinked with re-creation suppressed/, direction);
    }

    assert.deepEqual(f.created, { tickets: [42], issues: [] });
    assert.equal(f.db.getSyncLinksByIntegration('rule').length, 0);
    const skipped = f.logs().filter(log => log.triggerSource === 'MIGRATION' && log.status === 'SKIPPED');
    assert.equal(skipped.length, 2, 'migration writes one SKIPPED entry per ignored record');
  } finally { await f.close(); }
});

test('an ignored Jira issue stays ignored under a new key', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);
    // The issue gets a new key; the old key still resolves to it, as in Jira.
    f.findIssue('P-1').key = 'P-7';
    f.oldKeys.set('P-1', '10');

    assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'MANUAL', integrationId: 'rule', issue: { key: 'P-7' } }), false);
    assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'rule', issue: { key: 'P-1' } }), false);
    f.touch('P-7', 42);
    await f.pollCycle();

    assert.deepEqual(f.created, { tickets: [42], issues: [] });
    assert.equal(f.db.getSyncLinksByIntegration('rule').length, 0);
    assert.ok(f.logs().some(log => log.triggerSource === 'MANUAL' && log.status === 'SKIPPED' && /P-7 was unlinked/.test(log.message)));
  } finally { await f.close(); }
});

test('a manual link of an ignored record lifts its suppression', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);

    // Re-linking the same pair clears both rows; the pair then polls quietly.
    const relinked = await f.call('POST', '/api/integrations/rule/links', { jiraKey: 'P-1', freshTicketId: 42, pairingArtifacts: false });
    assert.equal(relinked.statusCode, 201, relinked.body);
    const relinkId = relinked.json().link.id;
    assert.equal(f.db.listIgnoredRecords('rule').length, 0);
    assert.ok(f.logs().some(log => log.action === 'LINK' && log.jiraKey === 'P-1' && log.freshId === 42));
    f.touch('P-1', 42);
    await f.pollCycle();
    assert.deepEqual(f.created, { tickets: [42], issues: [] });
    assert.deepEqual(f.db.getSyncLinksByIntegration('rule').map(l => l.id), [relinkId]);

    // Unlinked again with suppression, then P-1 is linked with another ticket: only P-1's row is lifted.
    assert.equal((await f.unlink(relinkId, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);
    f.tickets.set(55, { id: 55, subject: 'Other', description: '<p>Other</p>', status: 2, priority: 2, type: 'Incident',
      group_id: 23, updated_at: new Date().toISOString() } as FreshTicket);
    const other = await f.call('POST', '/api/integrations/rule/links', { jiraKey: 'P-1', freshTicketId: 55, pairingArtifacts: false });
    assert.equal(other.statusCode, 201, other.body);
    assert.deepEqual(f.db.listIgnoredRecords('rule').map(r => [r.provider, r.recordId]), [['FRESH', '42']]);
    assert.equal(f.db.isRecordIgnored('rule', 'JIRA', 'P-1', '10'), false);
    f.touch('P-1', 42);
    await f.pollCycle();
    assert.deepEqual(f.created, { tickets: [42], issues: [] }, '#42 stays ignored');
    assert.equal(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 42), null);

    // Deleting the remaining row lets the rule create a counterpart for #42 again.
    const row = f.db.listIgnoredRecords('rule')[0];
    assert.equal((await f.call('DELETE', `/api/integrations/rule/ignored-records/${row.id}`)).statusCode, 200);
    f.touch('P-1', 42);
    await f.pollCycle();
    assert.deepEqual(f.created, { tickets: [42], issues: ['P-50'] });
  } finally { await f.close(); }
});

test('lifting one ignored record by its row id changes nothing else, also after the Jira key moved', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    assert.equal((await f.unlink(link.id, { jiraKey: 'P-1', freshTicketId: 42, suppressRediscovery: true })).statusCode, 200);

    const jobsBefore = f.jobs();
    const createdBefore = structuredClone(f.created);
    const logCountBefore = f.logs().length;
    const providerBefore = JSON.stringify([[...f.issues.values()], [...f.tickets.values()]]);
    assert.equal(f.db.getSyncLinksByIntegration('rule').length, 0);

    // The issue gets a new key; the old key still resolves to it, as in Jira.
    f.findIssue('P-1').key = 'P-7';
    f.oldKeys.set('P-1', '10');
    const providerMoved = JSON.stringify([[...f.issues.values()], [...f.tickets.values()]]);

    const listed = await f.call('GET', '/api/integrations/rule/ignored-records');
    assert.equal(listed.statusCode, 200, listed.body);
    const rows = listed.json().records as Array<{ id: string; provider: string; recordId: string; jiraIssueId?: string; counterpart?: string }>;
    assert.equal(rows.length, 2);
    const jiraRow = rows.find(r => r.provider === 'JIRA')!;
    const freshRow = rows.find(r => r.provider === 'FRESH')!;
    assert.equal(jiraRow.recordId, 'P-1');
    assert.equal(jiraRow.jiraIssueId, '10');
    assert.equal(freshRow.recordId, '42');

    const lifted = await f.call('DELETE', `/api/integrations/rule/ignored-records/${jiraRow.id}`);
    assert.equal(lifted.statusCode, 200, lifted.body);
    assert.deepEqual(lifted.json(), { success: true });

    const after = await f.call('GET', '/api/integrations/rule/ignored-records');
    const remaining = after.json().records as Array<{ id: string; provider: string; recordId: string; counterpart?: string }>;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, freshRow.id);
    assert.equal(remaining[0].provider, 'FRESH');
    assert.equal(remaining[0].counterpart, 'P-1');
    assert.deepEqual(f.jobs(), jobsBefore, 'nothing was queued');
    assert.deepEqual(f.created, createdBefore, 'nothing was created remotely');
    assert.equal(JSON.stringify([[...f.issues.values()], [...f.tickets.values()]]), providerMoved, 'no remote update or comment');
    assert.notEqual(providerMoved, providerBefore, 'sanity: the fixture did record the key move');
    assert.equal(f.logs().length, logCountBefore, 'the DELETE writes no sync log');
    assert.equal(f.db.getSyncLinksByIntegration('rule').length, 0, 'the old pair is not restored');
    assert.equal(f.db.isRecordIgnored('rule', 'JIRA', 'P-7', '10'), false);
    assert.equal(f.db.isRecordIgnored('rule', 'FRESH', '42'), true);

    const again = await f.call('DELETE', `/api/integrations/rule/ignored-records/${jiraRow.id}`);
    assert.equal(again.statusCode, 404);
    assert.deepEqual(again.json(), { error: 'Ignored record not found' });

    // The moved issue is no longer suppressed: it gets a counterpart. #42 stays ignored.
    assert.equal(await f.engine.handleJiraEvent({ triggerSource: 'MANUAL', integrationId: 'rule', issue: { key: 'P-7' } }), true);
    assert.equal(f.created.tickets.length, 2);
    assert.deepEqual(f.created.tickets, [42, 43]);
    f.touch('P-7', 42);
    await f.pollCycle();
    assert.deepEqual(f.created.issues, [], 'no Jira issue for #42, it is still ignored');
  } finally { await f.close(); }
});

test('DELETE of a pair whose records are both gone also removes its reserved deliveries, failed jobs and resolved intents', async () => {
  const f = await fixture();
  try {
    const link = await f.createPair();
    f.db.pushQueueJob({ id: 'pending', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'failed', type: 'POLL_SYNC', payload: { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 42 }, maxAttempts: 3 });
    f.raw.prepare("UPDATE queue_jobs SET status = 'FAILED' WHERE id = 'failed'").run();
    f.db.beginSideEffectIntent('attachment-intent', { kind: 'ATTACHMENT_FRESH_TO_JIRA', integrationId: 'rule', linkId: link.id, sourceId: '9000', marker: 'm2' });
    f.issues.delete('10');
    f.tickets.get(42)!.deleted = true;

    const res = await f.call('DELETE', `/api/integrations/rule/links/${link.id}`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { success: true, removed: true, pendingJobsRemoved: 1 });
    assert.equal(f.db.getSyncLinkById('rule', link.id), null);
    assert.equal(f.count('SELECT COUNT(*) AS n FROM side_effect_intents'), 0, 'reserved deliveries are removed, not kept');
    assert.equal(f.count('SELECT COUNT(*) AS n FROM queue_jobs'), 0, 'the failed job is removed too');
    assert.equal(f.count('SELECT COUNT(*) AS n FROM creation_intents'), 0);
    assert.equal(f.db.listIgnoredRecords('rule').length, 0, 'retiring a gone pair never suppresses re-discovery');
    const entry = f.logs().find(log => log.action === 'UNLINK');
    assert.equal((entry?.payload as any)?.suppressRediscovery, false);
    assert.deepEqual(f.db.retryFailedJobs(), { requeued: 0, skipped: 0 });
  } finally { await f.close(); }
});

// --- Database-level cleanup --------------------------------------------------

const EMPTY_SEED = { jiraComments: [], freshNotes: [], jiraAttachments: [], freshAttachments: [] };

test('unlink removes a resolved creation intent under a moved issue\'s old key, so the ticket can be linked again', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, RULE);
  // P-1 created ticket #10; the issue then moved to P-9 (the link follows, the intent keeps P-1).
  db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', RULE.id, ids.jiraConnectionId);
  db.setCreationIntentResult('JIRA_TO_FRESH', 'P-1', { id: 10 }, ids.jiraConnectionId);
  const link = { id: 'L1', integrationId: RULE.id, jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 10, lastSyncedAt: new Date().toISOString() };
  db.saveSyncLink(link);
  assert.equal(db.rekeyMovedJiraIssue(ids.jiraConnectionId, '10', 'P-9'), 'P-1');

  const removed = db.unlinkSyncLink(RULE.id, 'L1', 'P-9', 10, { suppressRediscovery: false });
  assert.equal(removed.status, 'removed');
  assert.equal(removed.creationIntentsRemoved, 1);
  assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-1', ids.jiraConnectionId), null);

  const relinked = db.insertManualSyncLink({ ...link, id: 'L2', jiraIssueKey: 'P-9' }, EMPTY_SEED);
  assert.equal(relinked.status, 'created');
});

test('changing a rule\'s connection deletes the ignored records of that provider only', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveConnectedIntegration(db, RULE);
  db.saveSyncLink({ id: 'L1', integrationId: RULE.id, jiraIssueId: '10', jiraIssueKey: 'P-5', freshTicketId: 12, lastSyncedAt: new Date().toISOString() });
  assert.equal(db.unlinkSyncLink(RULE.id, 'L1', 'P-5', 12, { suppressRediscovery: true }).status, 'removed');
  const saved = db.getIntegration(RULE.id)!;

  // Saving without a connection change keeps both rows and their former pairs.
  db.saveIntegration(saved);
  assert.equal(db.isRecordIgnored(RULE.id, 'JIRA', 'P-5'), true);
  assert.equal(db.isRecordIgnored(RULE.id, 'FRESH', '12'), true);
  assert.deepEqual(db.listIgnoredRecords(RULE.id).map(r => [r.provider, r.counterpart]).sort(), [['FRESH', 'P-5'], ['JIRA', '12']]);

  db.saveIntegration({ ...saved, freshConnectionId: addFreshConnection(db, { config: { domain: 'other.freshservice.com' } }) });
  assert.equal(db.isRecordIgnored(RULE.id, 'FRESH', '12'), false, 'ticket #12 on the new Freshworks connection is another ticket');
  assert.equal(db.isRecordIgnored(RULE.id, 'JIRA', 'P-5'), true);
  // P-5 stays ignored, but its former pair #12 was on the old connection: it is no longer named (JFSHD-173).
  assert.deepEqual(db.listIgnoredRecords(RULE.id).map(r => [r.provider, r.recordId, r.counterpart]), [['JIRA', 'P-5', undefined]]);

  db.saveIntegration({ ...db.getIntegration(RULE.id)!, jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://other.atlassian.net' } }) });
  assert.equal(db.isRecordIgnored(RULE.id, 'JIRA', 'P-5', '10'), false);
  assert.deepEqual(db.listIgnoredRecords(RULE.id), []);
});

test('a Jira connection change keeps the ignored tickets but forgets their former Jira pair', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveConnectedIntegration(db, RULE);
  db.saveSyncLink({ id: 'L1', integrationId: RULE.id, jiraIssueId: '10', jiraIssueKey: 'P-5', freshTicketId: 12, lastSyncedAt: new Date().toISOString() });
  assert.equal(db.unlinkSyncLink(RULE.id, 'L1', 'P-5', 12, { suppressRediscovery: true }).status, 'removed');

  db.saveIntegration({ ...db.getIntegration(RULE.id)!, jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://other.atlassian.net' } }) });
  assert.equal(db.isRecordIgnored(RULE.id, 'JIRA', 'P-5', '10'), false, 'P-5 on the new Jira connection is another issue');
  assert.equal(db.isRecordIgnored(RULE.id, 'FRESH', '12'), true, 'ticket #12 stays ignored');
  assert.deepEqual(db.listIgnoredRecords(RULE.id).map(r => [r.provider, r.recordId, r.counterpart]), [['FRESH', '12', undefined]]);
});
