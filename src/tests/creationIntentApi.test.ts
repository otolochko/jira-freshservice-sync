import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase, ConnectionUnreadableError } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections, addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

const admin = { authorization: 'Bearer recovery-test' };
const base = '/api/integrations/rule/creation-intents';

async function fixture(options: { rateLimitPause?: RateLimitPause; now?: () => number; freshPlatform?: 'freshdesk' | 'freshservice'; workspaceId?: number } = {}) {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'recovery-test';
  const db = new AppDatabase(':memory:');
  const ids = options.freshPlatform === 'freshdesk'
    ? { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db, { config: { platform: 'freshdesk', domain: 'test.freshdesk.com' } }) }
    : addConnections(db);
  const clients: any = { jiraClient: {}, freshClient: {}, ...ids };
  // A real engine for its record locks; its clients are the stubs above unless a test replaces getClients.
  const engine: any = new SyncEngine(db, {} as any);
  const state = { getClients: (): any => clients };
  engine.getClients = () => state.getClients();
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as any, alertService: {} as any,
    syncEngine: engine, rateLimitPause: options.rateLimitPause, now: options.now
  });
  await app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
    payload: { id: 'rule', jiraProjectKey: 'P', jiraIssueType: 'Task', ...ids, freshWorkspaceId: options.workspaceId } });
  return {
    db, clients, app, ids, engine, state,
    async close() {
      await app.close(); db.close();
      if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN;
      else process.env.MANAGEMENT_API_TOKEN = prior;
    }
  };
}

test('uncertain creation listing is authenticated, scoped, and excludes resolved ticket payloads', async () => {
  const f = await fixture();
  try {
    const pending = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.db.beginCreationIntent('FRESH_TO_JIRA', '2', 'another-rule', '');
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-3', 'rule', f.ids.jiraConnectionId);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-3', { id: 3, description: 'private data' }, f.ids.jiraConnectionId);
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-4', 'rule', f.ids.jiraConnectionId);
    f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-4', true, f.ids.jiraConnectionId);
    assert.equal((await f.app.inject(base)).statusCode, 401);
    const response = await f.app.inject({ url: base, headers: admin });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().intents, [{ direction: pending.direction, sourceId: pending.sourceId,
      marker: pending.marker, createdAt: pending.createdAt }]);
    assert.equal((await f.app.inject({ url: '/api/integrations/missing/creation-intents', headers: admin })).statusCode, 404);
  } finally { await f.close(); }
});

test('Fresh recovery validates a marker before persisting the result and queuing its original source', async () => {
  const f = await fixture();
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    let description = 'unrelated ticket';
    f.clients.freshClient.getTicket = async () => ({ id: 42, description, subject: 'recovered' });
    const request = { method: 'POST' as const, url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 } };
    assert.equal((await f.app.inject(request)).statusCode, 409);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.remoteResult, undefined);
    assert.equal(f.db.claimNextJob(), null);
    description = `<p>${intent.marker}</p>`;
    f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', true, f.ids.jiraConnectionId);
    setMaintenancePaused(f.db, true);
    const result = await f.app.inject(request);
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().queued, true);
    assert.deepEqual(result.json().maintenance, { detail: 'Sync is paused for maintenance', until: null }, 'the queued job waits');
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.remoteResult.id, 42);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.rejected, false);
    assert.deepEqual(f.db.claimNextJob()!.payload, { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  } finally { await f.close(); }
});

test('Jira recovery checks the target project and never exposes upstream error details', async () => {
  const f = await fixture();
  try {
    const intent = f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule', f.ids.freshConnectionId);
    let project = 'OTHER';
    let issueType = 'Task';
    f.clients.jiraClient.getIssue = async () => ({ id: '7', key: 'P-7', fields: {
      project: { key: project }, issuetype: { name: issueType }, description: descriptionToAdf(`<p>${intent.marker}</p>`) } });
    const request = { method: 'POST' as const, url: `${base}/resolve`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA', sourceId: '42', jiraKey: 'P-7' } };
    assert.equal((await f.app.inject(request)).statusCode, 409);
    project = 'P'; issueType = 'Bug';
    assert.equal((await f.app.inject(request)).statusCode, 409);
    f.clients.jiraClient.getIssue = async () => { throw new Error('upstream credential or content'); };
    const failed = await f.app.inject(request);
    assert.equal(failed.statusCode, 502);
    assert.doesNotMatch(failed.body, /upstream credential/);
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '42', f.ids.freshConnectionId)!.remoteResult, undefined);
    project = 'P';
    f.clients.jiraClient.getIssue = async () => ({ id: '7', key: 'P-7', fields: {
      project: { key: project }, issuetype: { name: 'Task' }, description: descriptionToAdf(`<p>${intent.marker}</p>`) } });
    assert.equal((await f.app.inject(request)).statusCode, 200);
    assert.equal(f.db.claimNextJob()!.payload.freshTicketId, 42);
  } finally { await f.close(); }
});

test('recovery rejects already-paired targets and invalid direction-specific identifiers', async () => {
  const f = await fixture();
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.clients.freshClient.getTicket = async () => ({ id: 42, description: intent.marker });
    f.db.saveSyncLink({ id: 'existing', integrationId: 'rule', jiraIssueId: '2', jiraIssueKey: 'P-2',
      freshTicketId: 42, lastSyncedAt: new Date().toISOString() });
    assert.equal((await f.app.inject({ method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 } })).statusCode, 409);
    for (const payload of [
      { direction: 'JIRA_TO_FRESH', sourceId: '42', freshTicketId: 42 },
      { direction: 'FRESH_TO_JIRA', sourceId: 'P-1', jiraKey: 'P-7' },
      { direction: 'FRESH_TO_JIRA', sourceId: '42', jiraKey: 'P-7', freshTicketId: 42 }
    ]) assert.equal((await f.app.inject({ method: 'POST', url: `${base}/resolve`, headers: admin, payload })).statusCode, 400);
    assert.equal(f.db.claimNextJob(), null);
  } finally { await f.close(); }
});

test('verified recovery respects disabled rules and cannot resolve another integration intent', async () => {
  const f = await fixture();
  try {
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'another-rule', '');
    const request = { method: 'POST' as const, url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 } };
    assert.equal((await f.app.inject(request)).statusCode, 404);
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-2', 'rule', f.ids.jiraConnectionId);
    f.clients.freshClient.getTicket = async () => ({ id: 42, description: intent.marker });
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, enabled: false });
    const response = await f.app.inject({ ...request, payload: { ...request.payload, sourceId: 'P-2' } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().queued, false);
    assert.equal(f.db.claimNextJob(), null);
  } finally { await f.close(); }
});

test('recovery returns 400 when Jira or Freshworks connections are missing', async () => {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'recovery-test';
  const db = new AppDatabase(':memory:');
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as any, alertService: {} as any,
    syncEngine: { getClients: () => null } as any
  });
  const createRes = await app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
    payload: { id: 'rule', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false } });
  assert.equal(createRes.statusCode, 200);
  try {
    db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', '');
    const res = await app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 }
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'Jira and Freshworks connections are required');
  } finally {
    await app.close();
    db.close();
    if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN;
    else process.env.MANAGEMENT_API_TOKEN = prior;
  }
});

test('recovery returns 409 when creation intent is already resolved to a different record or source is linked', async () => {
  const f = await fixture();
  try {
    // 1. JIRA_TO_FRESH: already resolved to a different Freshworks ticket (lines 50-52)
    const j2f = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-1', { id: 41, description: j2f.marker }, f.ids.jiraConnectionId);
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: j2f.marker });

    const diffTicket = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 }
    });
    assert.equal(diffTicket.statusCode, 409);
    assert.equal(diffTicket.json().error, 'Creation intent is already resolved to a different ticket');
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.remoteResult.id, 41);
    assert.equal(f.db.claimNextJob(), null);

    // Resolving with the same ticket succeeds idempotently
    const sameTicket = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 41 }
    });
    assert.equal(sameTicket.statusCode, 200);
    assert.equal(sameTicket.json().queued, true);
    assert.ok(f.db.claimNextJob());

    // Source already paired with another ticket
    const p2Intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-2', 'rule', f.ids.jiraConnectionId);
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: p2Intent.marker });
    f.db.saveSyncLink({ id: 'src-j2f', integrationId: 'rule', jiraIssueId: '2', jiraIssueKey: 'P-2',
      freshTicketId: 99, lastSyncedAt: new Date().toISOString() });
    const sourcePairedJ2f = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-2', freshTicketId: 42 }
    });
    assert.equal(sourcePairedJ2f.statusCode, 409);
    assert.equal(sourcePairedJ2f.json().error, 'The source or target is already paired with another record');

    // 2. FRESH_TO_JIRA: already resolved to a different Jira issue (lines 72-74)
    const f2j = f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule', f.ids.freshConnectionId);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '42', { id: '6', key: 'P-6' }, f.ids.freshConnectionId);
    f.clients.jiraClient.getIssue = async (key: string) => ({
      id: key === 'P-6' ? '6' : '7',
      key,
      fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, description: descriptionToAdf(`<p>${f2j.marker}</p>`) }
    });

    const diffIssue = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA', sourceId: '42', jiraKey: 'P-7' }
    });
    assert.equal(diffIssue.statusCode, 409);
    assert.equal(diffIssue.json().error, 'Creation intent is already resolved to a different issue');
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '42', f.ids.freshConnectionId)!.remoteResult.key, 'P-6');
    assert.equal(f.db.claimNextJob(), null);

    // Resolving with the same issue succeeds idempotently
    const sameIssue = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA', sourceId: '42', jiraKey: 'P-6' }
    });
    assert.equal(sameIssue.statusCode, 200);
    assert.equal(sameIssue.json().queued, true);
    assert.ok(f.db.claimNextJob());

    // Target Jira issue already paired with another Freshworks ticket
    f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    f.clients.jiraClient.getIssue = async () => ({
      id: '8', key: 'P-8',
      fields: { project: { key: 'P' }, issuetype: { name: 'Task' },
        description: descriptionToAdf(`<p>${f.db.getCreationIntent('FRESH_TO_JIRA', '43', f.ids.freshConnectionId)!.marker}</p>`) }
    });
    f.db.saveSyncLink({ id: 'tgt-f2j', integrationId: 'rule', jiraIssueId: '8', jiraIssueKey: 'P-8',
      freshTicketId: 100, lastSyncedAt: new Date().toISOString() });
    const targetPairedF2j = await f.app.inject({
      method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA', sourceId: '43', jiraKey: 'P-8' }
    });
    assert.equal(targetPairedF2j.statusCode, 409);
    assert.equal(targetPairedF2j.json().error, 'The source or target is already paired with another record');
  } finally { await f.close(); }
});

test('recovery returns 409 when the source or target is linked through another connection to the same site', async () => {
  const f = await fixture();
  try {
    // Default configs: the same Jira site and Freshworks account as the rule's own connections.
    saveConnectedIntegration(f.db, { ...f.db.getIntegration('rule')!, id: 'old', name: 'old' });
    f.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '7', jiraIssueKey: 'P-7', freshTicketId: 42, lastSyncedAt: '' });

    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: toFresh.marker });
    const ticket = await f.app.inject({ method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 } });
    assert.equal(ticket.statusCode, 409);
    assert.match(ticket.json().error, /same site/);

    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    f.clients.jiraClient.getIssue = async () => ({ id: '7', key: 'P-7', fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, description: descriptionToAdf(`<p>${toJira.marker}</p>`) } });
    const issue = await f.app.inject({ method: 'POST', url: `${base}/resolve`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA', sourceId: '43', jiraKey: 'P-7' } });
    assert.equal(issue.statusCode, 409);
    assert.match(issue.json().error, /same site/);

    // The sources linked through the sibling instead of the targets.
    (f.db as any).db.prepare('DELETE FROM sync_links').run();
    f.db.saveSyncLink({ id: 'old-sources', integrationId: 'old', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 43, lastSyncedAt: '' });
    for (const payload of [{ direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 42 }, { direction: 'FRESH_TO_JIRA', sourceId: '43', jiraKey: 'P-7' }]) {
      const res = await f.app.inject({ method: 'POST', url: `${base}/resolve`, headers: admin, payload });
      assert.equal(res.statusCode, 409, payload.direction);
      assert.match(res.json().error, /same site/);
    }

    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.remoteResult, undefined);
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '43', f.ids.freshConnectionId)!.remoteResult, undefined);
    assert.equal(f.db.claimNextJob(), null);
  } finally { await f.close(); }
});

// --- Reject and allow retry (JFSHD-116) ---

const rejectUrl = `${base}/reject`;
type Intent = { direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'; sourceId: string; marker: string; createdAt: string };
const rejectBody = (intent: Intent, extra: Record<string, unknown> = {}) =>
  ({ direction: intent.direction, sourceId: intent.sourceId, marker: intent.marker, createdAt: intent.createdAt, noRecordContainsMarker: true, ...extra });
const rejectRequest = (payload: Record<string, unknown>, url = rejectUrl) =>
  ({ method: 'POST' as const, url, headers: admin, payload });
const raw = (db: AppDatabase) => (db as any).db;
const addJob = (db: AppDatabase, id: string, type: string, status: string, payload: Record<string, unknown>) =>
  raw(db).prepare('INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts) VALUES (?, ?, ?, ?, 0, 5)')
    .run(id, type, JSON.stringify(payload), status);
const jobIds = (db: AppDatabase) => (raw(db).prepare('SELECT id FROM queue_jobs ORDER BY id').all() as Array<{ id: string }>).map(row => row.id);
/** Provider stubs that fail the test when the marker search calls them. */
function forbidSearch(clients: any) {
  clients.freshClient.getUpdatedTickets = async () => { throw new Error('unexpected Freshworks call'); };
  clients.freshClient.getTicket = async () => { throw new Error('unexpected Freshworks call'); };
  clients.jiraClient.findCreationMarker = async () => { throw new Error('unexpected Jira call'); };
}
function assertOpen(f: Awaited<ReturnType<typeof fixture>>, intent: Intent) {
  const stored = f.db.getCreationIntent(intent.direction, intent.sourceId,
    intent.direction === 'JIRA_TO_FRESH' ? f.ids.jiraConnectionId : f.ids.freshConnectionId)!;
  assert.equal(stored.rejected, false);
  assert.equal(stored.remoteResult, undefined);
  assert.equal(stored.marker, intent.marker);
}

test('reject is authenticated, validated and scoped to the rule and its open intent', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    assert.equal((await f.app.inject({ method: 'POST', url: rejectUrl, payload: rejectBody(intent) })).statusCode, 401);
    const unknownRule = await f.app.inject(rejectRequest(rejectBody(intent), '/api/integrations/missing/creation-intents/reject'));
    assert.equal(unknownRule.statusCode, 404);
    assert.equal(unknownRule.json().error, 'Integration not found');
    const foreign = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-9', 'another-rule', f.ids.jiraConnectionId);
    for (const payload of [rejectBody(foreign), rejectBody({ ...intent, sourceId: 'P-2' }), rejectBody({ ...intent, direction: 'FRESH_TO_JIRA', sourceId: '7' })]) {
      const res = await f.app.inject(rejectRequest(payload));
      assert.equal(res.statusCode, 404, JSON.stringify(payload));
      assert.equal(res.json().error, 'Creation intent not found');
    }
    for (const payload of [
      { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', marker: intent.marker, createdAt: intent.createdAt },
      { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', marker: intent.marker, noRecordContainsMarker: true },
      rejectBody(intent, { createdAt: '' }),
      rejectBody(intent, { createdAt: 'x'.repeat(41) }),
      rejectBody(intent, { createdAt: 1 }),
      rejectBody(intent, { noRecordContainsMarker: false }),
      rejectBody(intent, { markerSearchedManually: false }),
      rejectBody(intent, { freshTicketId: 42 }),
      rejectBody({ ...intent, marker: 'syncintentXYZ' }),
      rejectBody({ ...intent, sourceId: '42' }),
      rejectBody({ ...intent, direction: 'FRESH_TO_JIRA', sourceId: 'P-1' })
    ]) assert.equal((await f.app.inject(rejectRequest(payload))).statusCode, 400, JSON.stringify(payload));
    assertOpen(f, intent);
    assert.deepEqual(jobIds(f.db), []);
  } finally { await f.close(); }
});

test('reject refuses a changed marker and an intent that is already resolved or rejected', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    const changed = await f.app.inject(rejectRequest(rejectBody({ ...intent, marker: `syncintent${'0'.repeat(32)}` })));
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error, 'The creation intent changed; reload the Inbox');
    assertOpen(f, intent);

    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-1', { id: 42 }, f.ids.jiraConnectionId);
    const resolved = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(resolved.statusCode, 409);
    assert.equal(resolved.json().error, 'Creation intent is already resolved');

    const second = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    f.db.setCreationIntentRejected('FRESH_TO_JIRA', '43', true, f.ids.freshConnectionId);
    const rejected = await f.app.inject(rejectRequest(rejectBody(second)));
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error, 'Creation intent is already rejected');
    assert.deepEqual(jobIds(f.db), []);
  } finally { await f.close(); }
});

test('reject refuses a request for another attempt: a different createdAt, or an attempt reopened with the same marker', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    raw(f.db).prepare("UPDATE creation_intents SET created_at = '2020-01-01 00:00:00'").run();
    const listed = (await f.app.inject({ url: base, headers: admin })).json().intents[0];
    assert.equal(listed.createdAt, '2020-01-01T00:00:00Z');
    const other = await f.app.inject(rejectRequest(rejectBody({ ...intent, createdAt: '2020-01-01T00:00:01Z' })));
    assert.equal(other.statusCode, 409);
    assert.equal(other.json().error, 'The creation intent changed; reload the Inbox');
    assertOpen(f, intent);

    // Rejected and reopened by the next sync: the marker stays, createdAt restarts, so the old row cannot reject it.
    f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', true, f.ids.jiraConnectionId);
    f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', false, f.ids.jiraConnectionId);
    const reopened = await f.app.inject(rejectRequest(rejectBody(listed)));
    assert.equal(reopened.statusCode, 409);
    assert.equal(reopened.json().error, 'The creation intent changed; reload the Inbox');
    assertOpen(f, intent);
    assert.deepEqual(jobIds(f.db), []);
    assert.equal(raw(f.db).prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE action = 'RECONCILE'").get().n, 0);
  } finally { await f.close(); }
});

test('reject refuses an attempt reopened while the marker search ran (the update requires the same createdAt)', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    raw(f.db).prepare("UPDATE creation_intents SET created_at = '2020-01-01 00:00:00'").run();
    const listed = { ...intent, createdAt: '2020-01-01T00:00:00Z' };
    addJob(f.db, 'failed-poll', 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
    f.clients.freshClient.getUpdatedTickets = async () => {
      f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', true, f.ids.jiraConnectionId);
      f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', false, f.ids.jiraConnectionId);
      return [];
    };
    const raced = await f.app.inject(rejectRequest(rejectBody(listed)));
    assert.equal(raced.statusCode, 409);
    assert.equal(raced.json().error, 'The creation intent changed; reload the Inbox');
    assertOpen(f, intent);
    assert.notEqual(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.createdAt, listed.createdAt);
    assert.deepEqual(jobIds(f.db), ['failed-poll']);
    assert.equal(raw(f.db).prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE action = 'RECONCILE'").get().n, 0);
  } finally { await f.close(); }
});

test('reject holds the source record lock through the marker search, so no sync of the record runs meanwhile', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    const attempts: unknown[] = [];
    // The handlers take the record lock the same way; during the search it is refused.
    const handlerAttempt = async (key: string) => attempts.push(await f.engine.withRecordLocks([key], async () => 'synced'));
    let options: unknown;
    f.clients.freshClient.getUpdatedTickets = async (_since: string, _page: number, listing: unknown) => {
      options = listing;
      await handlerAttempt(`jira:${f.ids.jiraConnectionId}:P-1`);
      return [];
    };
    f.clients.jiraClient.findCreationMarker = async () => { await handlerAttempt(`fresh:${f.ids.freshConnectionId}:43`); return []; };
    assert.equal((await f.app.inject(rejectRequest(rejectBody(toFresh)))).statusCode, 200);
    assert.equal((await f.app.inject(rejectRequest(rejectBody(toJira)))).statusCode, 200);
    assert.deepEqual(attempts, [{ acquired: false }, { acquired: false }]);
    // The operator scan lists by creation time, so an update during the scan does not move a ticket between pages.
    assert.deepEqual(options, { orderBy: 'created_at', workspaceId: undefined, includeDescription: true });
    // Released afterwards.
    assert.deepEqual(await f.engine.withRecordLocks([`jira:${f.ids.jiraConnectionId}:P-1`, `fresh:${f.ids.freshConnectionId}:43`], async () => 'synced'),
      { acquired: true, value: 'synced' });
  } finally { await f.close(); }
});

test('reject refuses an intent resolved while the marker search ran, and writes nothing', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    addJob(f.db, 'failed-poll', 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
    f.clients.freshClient.getUpdatedTickets = async () => {
      f.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-1', { id: 42 }, f.ids.jiraConnectionId);
      return [];
    };
    const raced = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(raced.statusCode, 409);
    assert.equal(raced.json().error, 'The creation intent changed; reload the Inbox');
    const stored = f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!;
    assert.equal(stored.rejected, false);
    assert.deepEqual(stored.remoteResult, { id: 42 });
    assert.deepEqual(jobIds(f.db), ['failed-poll']);
    assert.equal(raw(f.db).prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE action = 'RECONCILE'").get().n, 0);
  } finally { await f.close(); }
});

test('reject refuses when the target provider has a record with the marker, in both directions', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    let since = '';
    f.clients.freshClient.getUpdatedTickets = async (updatedSince: string) => {
      since = updatedSince;
      return [{ id: 104, description: 'other' }, { id: 105 }];
    };
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: `<p>${toFresh.marker}</p>` });
    const ticket = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(ticket.statusCode, 409);
    assert.deepEqual(ticket.json(), { error: 'A record containing the creation marker exists; resolve the creation with it instead of rejecting',
      found: [{ freshTicketId: 105 }] });
    assert.equal(since, new Date(Date.parse(toFresh.createdAt) - 300_000).toISOString());
    assertOpen(f, toFresh);

    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    let searched = '';
    f.clients.jiraClient.findCreationMarker = async (marker: string) => { searched = marker; return [{ id: '101', key: 'SD-101' }]; };
    const issue = await f.app.inject(rejectRequest(rejectBody(toJira)));
    assert.equal(issue.statusCode, 409);
    assert.deepEqual(issue.json().found, [{ jiraKey: 'SD-101' }]);
    assert.equal(searched, toJira.marker);
    assertOpen(f, toJira);
    assert.deepEqual(jobIds(f.db), []);
  } finally { await f.close(); }
});

test('a match on the first page refuses the reject with found even when the next page would fail (HTTP 429)', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    let listed = 0;
    f.clients.freshClient.getUpdatedTickets = async () => {
      listed++;
      if (listed > 1) throw Object.assign(new Error('rate limited'), { response: { status: 429, headers: {} } });
      // A full page, so a scan that kept going would ask for the next one.
      return Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, description: i === 0 ? `<p>${intent.marker}</p>` : 'other' }));
    };
    const res = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'A record containing the creation marker exists; resolve the creation with it instead of rejecting',
      found: [{ freshTicketId: 100 }] });
    assert.equal(listed, 1);
    assertOpen(f, intent);
  } finally { await f.close(); }
});

test('on Freshservice only a match counts: a scan without one is incomplete (one workspace at a time)', async () => {
  const f = await fixture();
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    let options: unknown = 'not called';
    f.clients.freshClient.getUpdatedTickets = async (_since: string, _page: number, listing: unknown) => {
      options = listing;
      return [{ id: 104, description: 'other' }];
    };
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: 'other' });
    const empty = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(empty.statusCode, 409);
    assert.deepEqual(empty.json(), { searchIncomplete: true, error: 'The marker search could not be completed: '
      + 'Sync Hub reads one Freshservice workspace at a time, so a scan without a match is not proof that no ticket has the marker' });
    assert.deepEqual(options, { orderBy: 'created_at', workspaceId: undefined, includeDescription: true });
    assertOpen(f, intent);

    f.clients.freshClient.getUpdatedTickets = async () => [{ id: 105, description: `<p>${intent.marker}</p>` }];
    const match = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(match.statusCode, 409);
    assert.deepEqual(match.json().found, [{ freshTicketId: 105 }]);
    assertOpen(f, intent);

    f.clients.freshClient.getUpdatedTickets = async () => { throw new Error('the search is skipped'); };
    const manual = await f.app.inject(rejectRequest(rejectBody(intent, { markerSearchedManually: true })));
    assert.equal(manual.statusCode, 200);
    assert.equal(manual.json().markerSearch, 'skipped');
  } finally { await f.close(); }
});

test('the marker scan of a reject lists the workspace of the rule, and a match there refuses the reject (JFSHD-190)', async () => {
  const f = await fixture({ workspaceId: 3 });
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    let options: unknown;
    f.clients.freshClient.getUpdatedTickets = async (_since: string, _page: number, listing: unknown) => {
      options = listing;
      return [{ id: 105, description: `<p>${intent.marker}</p>` }];
    };
    const match = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(match.statusCode, 409);
    assert.deepEqual(match.json().found, [{ freshTicketId: 105 }]);
    assert.deepEqual(options, { orderBy: 'created_at', workspaceId: 3, includeDescription: true });
    assertOpen(f, intent);
  } finally { await f.close(); }
});

test('an incomplete marker search never authorizes the reject', async () => {
  let clock = Date.parse('2026-12-02T10:00:00Z');
  const f = await fixture({ now: () => clock, freshPlatform: 'freshdesk' });
  try {
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    // Page cap: every page is full, so the scan never reaches the end.
    let pages = 0;
    f.clients.freshClient.getUpdatedTickets = async (_: string, page: number) => {
      pages++;
      return Array.from({ length: 30 }, (_, i) => ({ id: page * 100 + i, description: 'x' }));
    };
    const capped = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(capped.statusCode, 409);
    assert.equal(capped.json().searchIncomplete, true);
    assert.match(capped.json().error, /^The marker search could not be completed: more than 10 pages/);
    assert.equal(pages, 10);

    // Deadline: the first page takes longer than the budget, so the next call is not made.
    pages = 0;
    f.clients.freshClient.getUpdatedTickets = async (_: string, page: number) => {
      pages++;
      clock += 25_000;
      return Array.from({ length: 30 }, (_, i) => ({ id: page * 100 + i, description: 'x' }));
    };
    const late = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(late.statusCode, 409);
    assert.deepEqual(late.json(), { error: 'The marker search could not be completed: the Freshworks scan ran out of time', searchIncomplete: true });
    assert.equal(pages, 1);

    // Provider failure: a fixed reason with the HTTP status, never the response body.
    f.clients.freshClient.getUpdatedTickets = async () => {
      throw Object.assign(new Error('secret upstream body'), { response: { status: 503, data: 'secret upstream body' } });
    };
    const failed = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(failed.statusCode, 409);
    assert.deepEqual(failed.json(), { error: 'The marker search could not be completed: the Freshworks search failed (HTTP 503)', searchIncomplete: true });
    assert.doesNotMatch(failed.body, /secret/);
    assertOpen(f, toFresh);

    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    f.clients.jiraClient.findCreationMarker = async () => { throw new Error('Repeated Jira search cursor with secret'); };
    const jira = await f.app.inject(rejectRequest(rejectBody(toJira)));
    assert.equal(jira.statusCode, 409);
    assert.deepEqual(jira.json(), { error: 'The marker search could not be completed: the Jira search failed', searchIncomplete: true });
    assertOpen(f, toJira);
    assert.deepEqual(jobIds(f.db), []);
  } finally { await f.close(); }
});

test('reject does not search a rate-limited site, and a 429 during the search pauses the site', async () => {
  const limits = new RateLimitPause();
  const f = await fixture({ rateLimitPause: limits, freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    const until = limits.pause(f.ids.freshConnectionId, 120);
    const held = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(held.statusCode, 409);
    assert.deepEqual(held.json(), { error: 'The marker search could not be completed: the Freshworks site is rate limited',
      searchIncomplete: true, pausedUntil: new Date(until).toISOString() });
    assertOpen(f, toFresh);

    // The Jira site is not paused: a 429 from it pauses it and parks its waiting jobs.
    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    assert.equal(limits.remainingMs(f.ids.jiraConnectionId), 0);
    f.clients.jiraClient.findCreationMarker = async () => {
      throw Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } } });
    };
    const limited = await f.app.inject(rejectRequest(rejectBody(toJira)));
    assert.equal(limited.statusCode, 409);
    assert.equal(limited.json().error, 'The marker search could not be completed: the Jira site is rate limited');
    assert.equal(limited.json().searchIncomplete, true);
    assert.ok(limits.remainingMs(f.ids.jiraConnectionId) > 25_000);
    assert.equal(limited.json().pausedUntil, new Date(limits.until(f.ids.jiraConnectionId)).toISOString());
    assertOpen(f, toJira);
  } finally { await f.close(); }
});

test('an operator who searched manually skips the search; an unreadable connection blocks only the search', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    f.state.getClients = () => { throw new ConnectionUnreadableError(f.ids.freshConnectionId, 'fresh', 'Freshworks', 'KEY_MISSING'); };
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    const unreadable = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(unreadable.statusCode, 409);
    assert.match(unreadable.json().error, /^Freshworks connection "Freshworks" \(.+\) cannot be read: SETTINGS_ENCRYPTION_KEY is required/);
    assertOpen(f, intent);

    const manual = await f.app.inject(rejectRequest(rejectBody(intent, { markerSearchedManually: true })));
    assert.equal(manual.statusCode, 200);
    assert.deepEqual(manual.json(), { success: true, queued: true, markerSearch: 'skipped', failedJobsRemoved: 0 });
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.rejected, true);
    const log = raw(f.db).prepare("SELECT message, payload FROM sync_logs WHERE action = 'RECONCILE'").get();
    assert.match(log.message, /operator searched manually/);
    assert.equal(JSON.parse(log.payload).markerSearch, 'skipped');
  } finally { await f.close(); }
});

test('reject waits for the record lock and for a running job of the record', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    f.clients.jiraClient.findCreationMarker = async () => [];
    const intent = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    const lockKey = `fresh:${f.ids.freshConnectionId}:43`;
    assert.equal(f.engine.acquireLock(lockKey), true);
    const locked = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.json().error, 'The record is being synchronized; retry shortly');
    assertOpen(f, intent);
    f.engine.releaseLock(lockKey);

    addJob(f.db, 'running', 'POLL_SYNC', 'PROCESSING', { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 43 });
    const running = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(running.statusCode, 409);
    assert.equal(running.json().error, 'A sync job of this record is running; retry shortly');
    assertOpen(f, intent);
    assert.deepEqual(jobIds(f.db), ['running']);
    assert.equal(raw(f.db).prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE action = 'RECONCILE'").get().n, 0);
  } finally { await f.close(); }
});

test('reject marks the intent rejected, removes its failed jobs, queues the source and logs the decision', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.clients.freshClient.getUpdatedTickets = async () => [{ id: 104, description: 'other' }];
    f.clients.freshClient.getTicket = async (id: number) => ({ id, description: 'other' });
    addJob(f.db, 'a-failed-poll', 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
    addJob(f.db, 'b-failed-manual', 'MANUAL_SYNC', 'FAILED', { integrationId: 'rule', jiraKey: 'P-1' });
    addJob(f.db, 'c-failed-other-record', 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-2' });
    addJob(f.db, 'd-failed-other-rule', 'POLL_SYNC', 'FAILED', { integrationId: 'another-rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
    addJob(f.db, 'e-pending-manual', 'MANUAL_SYNC', 'PENDING', { integrationId: 'rule', jiraKey: 'P-1' });
    assert.equal((await f.app.inject({ url: base, headers: admin })).json().intents.length, 1);
    setMaintenancePaused(f.db, true);

    const res = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { success: true, queued: true, markerSearch: 'none-found', failedJobsRemoved: 2,
      maintenance: { detail: 'Sync is paused for maintenance', until: null } });
    const stored = f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!;
    assert.equal(stored.rejected, true);
    assert.equal(stored.remoteResult, undefined);
    assert.equal(stored.marker, intent.marker);
    assert.deepEqual((await f.app.inject({ url: base, headers: admin })).json().intents, []);
    const remaining = raw(f.db).prepare('SELECT id, type, status, payload FROM queue_jobs ORDER BY id').all() as any[];
    assert.deepEqual(remaining.filter(job => job.type !== 'POLL_SYNC' || job.status !== 'PENDING').map(job => job.id),
      ['c-failed-other-record', 'd-failed-other-rule', 'e-pending-manual']);
    const queued = remaining.filter(job => job.type === 'POLL_SYNC' && job.status === 'PENDING');
    assert.equal(queued.length, 1);
    assert.deepEqual(JSON.parse(queued[0].payload), { integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });

    const log = raw(f.db).prepare("SELECT * FROM sync_logs WHERE action = 'RECONCILE'").get();
    assert.equal(log.integration_id, 'rule');
    assert.equal(log.jira_key, 'P-1');
    assert.equal(log.fresh_id, null);
    assert.equal(log.trigger_source, 'MANUAL');
    assert.equal(log.status, 'SUCCESS');
    assert.equal(log.message, `Rejected uncertain creation of Jira P-1 (marker ${intent.marker}): marker search found nothing; the next sync creates it again`);
    assert.deepEqual(JSON.parse(log.payload), { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', marker: intent.marker,
      markerSearch: 'none-found', failedJobsRemoved: 2, queued: true, actor: 'bearer' });

    // A second reject of the same intent is refused.
    const again = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error, 'Creation intent is already rejected');
  } finally { await f.close(); }
});

test('reject queues nothing when the rule is disabled or does not sync the direction', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    f.clients.jiraClient.findCreationMarker = async () => [];
    f.clients.freshClient.getUpdatedTickets = async () => [];
    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule', f.ids.freshConnectionId);
    addJob(f.db, 'failed', 'POLL_SYNC', 'FAILED', { integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 43 });
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
    const oneWay = await f.app.inject(rejectRequest(rejectBody(toJira)));
    assert.equal(oneWay.statusCode, 200);
    assert.deepEqual(oneWay.json(), { success: true, queued: false, markerSearch: 'none-found', failedJobsRemoved: 1 });
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '43', f.ids.freshConnectionId)!.rejected, true);
    const log = raw(f.db).prepare("SELECT * FROM sync_logs WHERE action = 'RECONCILE'").get();
    assert.equal(log.fresh_id, 43);
    assert.equal(log.jira_key, null);
    assert.equal(log.message, `Rejected uncertain creation of Freshworks #43 (marker ${toJira.marker}): marker search found nothing; nothing was queued because the rule is disabled or does not sync this direction`);

    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, direction: 'BIDIRECTIONAL', enabled: false });
    const disabled = await f.app.inject(rejectRequest(rejectBody(toFresh)));
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().queued, false);
    assert.deepEqual(jobIds(f.db), []);
  } finally { await f.close(); }
});

test('reject answers a fixed message for a rule whose configuration cannot be read', async () => {
  const f = await fixture({ freshPlatform: 'freshdesk' });
  try {
    forbidSearch(f.clients);
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', f.ids.jiraConnectionId);
    raw(f.db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'rule');
    const res = await f.app.inject(rejectRequest(rejectBody(intent)));
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'The rule configuration cannot be read; fix or delete the rule first' });
    assert.doesNotMatch(res.body, /SECRET/);
    assert.equal(raw(f.db).prepare('SELECT rejected FROM creation_intents').get().rejected, 0);
  } finally { await f.close(); }
});
