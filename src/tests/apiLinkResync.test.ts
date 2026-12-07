import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, SyncLink, SyncLinkMetadata } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/** JFSHD-104: forced resync of one linked pair through POST /api/integrations/:id/links/:linkId/resync. */

const TOKEN = 'link-resync-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const timestamp = '2026-01-01T00:00:00.000Z';

const RULE: IntegrationRule = {
  id: 'rule', name: 'Resync rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
  createdAt: timestamp, updatedAt: timestamp
};
const LINK: SyncLink = { id: 'link', integrationId: RULE.id, jiraIssueId: '101', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: timestamp };

async function fixture(t: TestContext, rule: Partial<IntegrationRule> = {}, metadata?: SyncLinkMetadata) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  saveConnectedIntegration(db, { ...RULE, ...rule });
  db.saveSyncLink({ ...LINK, ...(metadata ? { metadata } : {}) });
  const alertService = new AlertService(db);
  const engine = new SyncEngine(db, alertService);
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService, syncEngine: engine });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  const resync = (body?: object, url = `/api/integrations/${RULE.id}/links/${LINK.id}/resync`) =>
    app.inject({ method: 'POST', url, headers: admin, ...(body ? { payload: body } : {}) });
  const jobs = () => ((db as any).db.prepare('SELECT * FROM queue_jobs ORDER BY rowid').all() as any[])
    .map(row => ({ id: row.id, type: row.type, status: row.status, priority: row.priority, dedupKey: row.dedup_key, payload: JSON.parse(row.payload) }));
  return { app, db, engine, resync, jobs };
}

const payload = (direction?: string) => ({ integrationId: RULE.id, linkId: LINK.id, jiraKey: 'P-1', freshTicketId: 7, ...(direction ? { direction } : {}) });

test('the route requires the management token and answers 404 for an unknown rule or link', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.app.inject({ method: 'POST', url: `/api/integrations/${RULE.id}/links/${LINK.id}/resync` })).statusCode, 401);
  const unknownRule = await f.resync(undefined, `/api/integrations/other/links/${LINK.id}/resync`);
  assert.deepEqual([unknownRule.statusCode, unknownRule.json()], [404, { error: 'Integration not found' }]);
  const unknownLink = await f.resync(undefined, `/api/integrations/${RULE.id}/links/missing/resync`);
  assert.deepEqual([unknownLink.statusCode, unknownLink.json()], [404, { error: 'Sync link not found' }]);
  // A link of another rule is not found under this one.
  saveConnectedIntegration(f.db, { ...RULE, id: 'other' });
  const foreign = await f.resync(undefined, `/api/integrations/other/links/${LINK.id}/resync`);
  assert.equal(foreign.statusCode, 404);
  assert.deepEqual(f.jobs(), []);
});

test('a resync without a direction queues one MANUAL-tier RESYNC_LINK job and returns the waiting job on a repeat', async (t) => {
  const f = await fixture(t);
  const first = await f.resync();
  assert.equal(first.statusCode, 202);
  const { jobId } = first.json();
  assert.deepEqual(first.json(), { success: true, jobId, queued: true });
  assert.deepEqual(f.jobs(), [{ id: jobId, type: 'RESYNC_LINK', status: 'PENDING', priority: QUEUE_PRIORITY.MANUAL,
    dedupKey: JSON.stringify(['RESYNC_LINK', RULE.id, LINK.id]), payload: payload() }]);

  const again = await f.resync({});
  assert.deepEqual([again.statusCode, again.json()], [202, { success: true, jobId, queued: false }]);
  assert.equal(f.jobs().length, 1);
});

test('a direction is stored on the job; a waiting job takes it when it has none and the MANUAL tier', async (t) => {
  const f = await fixture(t);
  f.db.enqueueResyncLinks(RULE.id, [LINK]);
  const [bulk] = f.jobs();
  assert.equal(bulk.priority, QUEUE_PRIORITY.RESYNC);

  const response = await f.resync({ direction: 'FRESH_TO_JIRA' });
  assert.deepEqual([response.statusCode, response.json()], [202, { success: true, jobId: bulk.id, queued: false }]);
  assert.deepEqual(f.jobs().map(job => [job.id, job.priority, job.payload]), [[bulk.id, QUEUE_PRIORITY.MANUAL, payload('FRESH_TO_JIRA')]]);

  // The same direction, or none, returns that job; the other direction is refused rather than answered with it.
  assert.equal((await f.resync({ direction: 'FRESH_TO_JIRA' })).json().jobId, bulk.id);
  assert.equal((await f.resync()).json().jobId, bulk.id);
  const other = await f.resync({ direction: 'JIRA_TO_FRESH' });
  assert.deepEqual([other.statusCode, other.json()], [409, { error: 'A resync of this pair in the other direction is already queued' }]);
  assert.deepEqual(f.jobs().map(job => job.payload), [payload('FRESH_TO_JIRA')]);
});

test('a resync while a job of the pair runs queues one follow-up behind it', async (t) => {
  const f = await fixture(t);
  const first = (await f.resync({ direction: 'JIRA_TO_FRESH' })).json().jobId;
  assert.equal(f.db.claimNextJob()?.id, first);
  const second = await f.resync({ direction: 'FRESH_TO_JIRA' });
  assert.equal(second.statusCode, 202);
  assert.equal(second.json().queued, true);
  assert.deepEqual(f.jobs().map(job => [job.status, job.payload.direction]), [['PROCESSING', 'JIRA_TO_FRESH'], ['PENDING', 'FRESH_TO_JIRA']]);
});

test('an invalid body, a disabled rule, missing connections or a direction the rule does not sync answer 400', async (t) => {
  const f = await fixture(t);
  for (const body of [{ direction: 'BOTH' }, { direction: 'JIRA_TO_FRESH', force: true }]) {
    const response = await f.resync(body);
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, 'Invalid request body');
  }

  const disabled = await fixture(t, { enabled: false });
  const disabledResponse = await disabled.resync();
  assert.deepEqual([disabledResponse.statusCode, disabledResponse.json()], [400, { error: 'Integration is disabled' }]);

  const oneWay = await fixture(t, { direction: 'JIRA_TO_FRESH' });
  const refused = await oneWay.resync({ direction: 'FRESH_TO_JIRA' });
  assert.deepEqual([refused.statusCode, refused.json()], [400, { error: 'Integration does not permit the requested sync direction' }]);
  assert.equal((await oneWay.resync({ direction: 'JIRA_TO_FRESH' })).statusCode, 202);

  const unassigned = await fixture(t);
  const stored = unassigned.db.getIntegration(RULE.id)!;
  t.mock.method(unassigned.db, 'getIntegration', () => ({ ...stored, freshConnectionId: undefined }));
  const noConnection = await unassigned.resync();
  assert.deepEqual([noConnection.statusCode, noConnection.json()], [400, { error: 'Integration has no Jira and Freshworks connections assigned' }]);
  for (const fixtureDb of [f, disabled, unassigned]) assert.deepEqual(fixtureDb.jobs(), []);
});

test('a connection that cannot be read answers 409 with its fixed reason', async (t) => {
  const f = await fixture(t);
  const unreadable = new ConnectionUnreadableError('jira-1', 'jira', 'Jira', 'KEY_MISSING');
  t.mock.method(f.engine, 'getClients', () => { throw unreadable; });
  const response = await f.resync();
  assert.deepEqual([response.statusCode, response.json()], [409, { error: unreadable.message }]);
  assert.deepEqual(f.jobs(), []);
});

test('the link state gates of the push buttons refuse the resync without queuing anything', async (t) => {
  const refusals: Array<[SyncLinkMetadata, object | undefined, RegExp]> = [
    [{ creationRecoveryNeedsReview: true }, undefined, /creation recovery review/],
    [{ creationRecoveryNeedsReview: true }, { direction: 'FRESH_TO_JIRA' }, /creation recovery review/],
    [{ pendingCreationRecovery: 'JIRA_TO_FRESH' }, { direction: 'JIRA_TO_FRESH' }, /still being recovered/],
    [{ pendingCreationRecovery: 'FRESH_TO_JIRA' }, undefined, /still being recovered/],
    [{ pendingJiraDescription: { expectedHash: 'h' } as any }, undefined, /direction FRESH_TO_JIRA/],
    [{ pendingJiraDescription: { expectedHash: 'h' } as any }, { direction: 'JIRA_TO_FRESH' }, /direction FRESH_TO_JIRA/],
    [{ pendingJiraTransition: { targetStatus: 'Done' } as any }, { direction: 'JIRA_TO_FRESH' }, /still being written/],
    [{ pendingPostCreate: true as any }, { direction: 'JIRA_TO_FRESH' }, /still being written/]
  ];
  for (const [metadata, body, error] of refusals) {
    const f = await fixture(t, {}, metadata);
    const response = await f.resync(body);
    assert.equal(response.statusCode, 409, JSON.stringify(metadata));
    assert.match(response.json().error, error);
    assert.deepEqual(f.jobs(), []);
  }

  // On a JIRA_TO_FRESH rule a resync without a direction runs forced from Jira too, so it is refused as well.
  for (const metadata of [{ pendingJiraTransition: 'Done' }, { pendingPostCreate: true }] as SyncLinkMetadata[]) {
    const oneWay = await fixture(t, { direction: 'JIRA_TO_FRESH' }, metadata);
    for (const body of [undefined, { direction: 'JIRA_TO_FRESH' }]) {
      const response = await oneWay.resync(body);
      assert.equal(response.statusCode, 409, JSON.stringify([metadata, body]));
      assert.match(response.json().error, /next scheduled Jira -> Freshworks sync/);
    }
    assert.deepEqual(oneWay.jobs(), []);
  }

  const missing = await fixture(t);
  missing.db.setSyncLinkMissingRemote(LINK.id, { since: timestamp, error: 'HTTP 404' });
  const response = await missing.resync();
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /reported missing/);
  assert.deepEqual(missing.jobs(), []);
});

test('pending Jira work allows the directions whose handler finishes it', async (t) => {
  const accepted: Array<[SyncLinkMetadata, object | undefined]> = [
    [{ pendingJiraDescription: { expectedHash: 'h' } as any }, { direction: 'FRESH_TO_JIRA' }],
    [{ pendingJiraTransition: { targetStatus: 'Done' } as any }, undefined],
    [{ pendingJiraTransition: { targetStatus: 'Done' } as any }, { direction: 'FRESH_TO_JIRA' }],
    [{ pendingPostCreate: true as any }, undefined],
    [{ pendingMarkerCleanup: { target: 'fresh', marker: 'm' } as any }, { direction: 'JIRA_TO_FRESH' }],
    [{ pendingJiraFields: ['customfield_1'] }, { direction: 'JIRA_TO_FRESH' }]
  ];
  for (const [metadata, body] of accepted) {
    const f = await fixture(t, {}, metadata);
    assert.equal((await f.resync(body)).statusCode, 202, JSON.stringify([metadata, body]));
  }
});

test('a resync is accepted while paused for maintenance and waits in the queue', async (t) => {
  const f = await fixture(t);
  setMaintenancePaused(f.db, true);
  const response = await f.resync({ direction: 'JIRA_TO_FRESH' });
  assert.equal(response.statusCode, 202);
  assert.deepEqual(f.jobs().map(job => job.status), ['PENDING']);
});

test('the worker runs the queued job as a forced resync in the requested direction', async (t) => {
  const f = await fixture(t);
  const issue = { id: '101', key: 'P-1', fields: { updated: '2026-02-01T00:00:00.000Z' } };
  // Under LAST_WINS the newer Freshworks ticket would win; the requested direction replaces that choice.
  const ticket = { id: 7, updated_at: '2026-03-01T00:00:00.000Z' };
  const clients = f.engine.getClients(RULE.id)!;
  t.mock.method(f.engine, 'getClients', () => ({ ...clients,
    jiraClient: { getIssue: async () => issue } as any, freshClient: { getTicket: async () => ticket } as any }));
  const jiraEvents = t.mock.method(f.engine, 'handleJiraEvent', async () => true);
  const freshEvents = t.mock.method(f.engine, 'handleFreshEvent', async () => true);
  const worker = new QueueWorker(f.db, f.engine, new AlertService(f.db));

  const jobId = (await f.resync({ direction: 'JIRA_TO_FRESH' })).json().jobId;
  assert.equal(await (worker as any).processNext(), true);
  assert.equal(freshEvents.mock.callCount(), 0);
  assert.deepEqual(jiraEvents.mock.calls.map(call => {
    const { triggerSource, integrationId, runId, forceFieldSync } = call.arguments[0] as any;
    return { triggerSource, integrationId, runId, forceFieldSync };
  }), [{ triggerSource: 'MANUAL', integrationId: RULE.id, runId: jobId, forceFieldSync: true }]);
  assert.deepEqual(f.jobs().map(job => job.status), ['COMPLETED']);

  // Without a direction the rule's resync choice applies: LAST_WINS takes the newer ticket.
  const second = (await f.resync()).json().jobId;
  assert.equal(await (worker as any).processNext(), true);
  assert.equal(jiraEvents.mock.callCount(), 1);
  assert.deepEqual(freshEvents.mock.calls.map(call => [(call.arguments[0] as any).runId, (call.arguments[0] as any).forceFieldSync]), [[second, true]]);
});
