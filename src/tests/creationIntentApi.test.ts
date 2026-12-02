import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { addConnections, saveConnectedIntegration } from './helpers/connections.js';

const admin = { authorization: 'Bearer recovery-test' };
const base = '/api/integrations/rule/creation-intents';

async function fixture() {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'recovery-test';
  const db = new AppDatabase(':memory:');
  const ids = addConnections(db);
  const clients: any = { jiraClient: {}, freshClient: {}, ...ids };
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as any, alertService: {} as any,
    syncEngine: { getClients: () => clients } as any
  });
  await app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
    payload: { id: 'rule', jiraProjectKey: 'P', jiraIssueType: 'Task', ...ids } });
  return {
    db, clients, app, ids,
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
    const result = await f.app.inject(request);
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().queued, true);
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
