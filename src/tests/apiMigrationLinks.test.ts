import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule, SyncLinkMetadata } from '../types/index.js';

const TOKEN = 'migration-links-token';
const admin = { authorization: `Bearer ${TOKEN}` };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function baseRule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id,
    name: `Rule ${id}`,
    enabled: true,
    jiraProjectKey: 'TEST',
    jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [],
    priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false },
    fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
    syncComments: false,
    syncAttachments: false,
    syncInternalNotes: false,
    syncInlineImages: false,
    createdAt: '',
    updatedAt: '',
    ...over
  };
}

async function createFixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';

  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService);
  const migrationEngine = new MigrationEngine(db, syncEngine, new RateLimitPause());
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine });
  await app.ready();

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: admin, payload: payload as object | undefined });

  return {
    app,
    db,
    syncEngine,
    migrationEngine,
    call,
    async close() {
      await migrationEngine.stop();
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

test('GET /api/integrations/:id/links returns link, null, 400 validation, and 404 for unknown integration', async () => {
  const f = await createFixture();
  try {
    assert.equal((await f.call('GET', '/api/integrations/missing/links?jiraKey=TEST-1')).statusCode, 404);

    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    saveConnectedIntegration(f.db, baseRule('rule-2'), ids);
    f.db.saveIntegration(baseRule('unassigned', { jiraConnectionId: null, freshConnectionId: null }));

    f.db.saveSyncLink({
      id: 'link-1',
      integrationId: 'rule-1',
      jiraIssueId: '101',
      jiraIssueKey: 'TEST-1',
      freshTicketId: 42,
      lastSyncedAt: ''
    });

    // Validation failures
    for (const query of ['', '?jiraKey=TEST-1&freshTicketId=42', '?freshTicketId=0', '?freshTicketId=abc', '?jiraKey=TEST-1&extra=1']) {
      assert.equal((await f.call('GET', `/api/integrations/rule-1/links${query}`)).statusCode, 400, query);
    }

    // Rule without connections or link belonging to another rule returns null
    assert.deepEqual((await f.call('GET', '/api/integrations/unassigned/links?jiraKey=TEST-1')).json(), { link: null });
    assert.deepEqual((await f.call('GET', '/api/integrations/rule-2/links?jiraKey=TEST-1')).json(), { link: null });
    assert.deepEqual((await f.call('GET', '/api/integrations/rule-1/links?jiraKey=TEST-999')).json(), { link: null });

    // Happy paths by jiraKey and freshTicketId
    const byKey = await f.call('GET', '/api/integrations/rule-1/links?jiraKey=TEST-1');
    assert.equal(byKey.statusCode, 200);
    assert.equal(byKey.json().link.id, 'link-1');
    assert.equal(byKey.json().link.freshTicketId, 42);
    assert.equal(byKey.json().link.state, 'ACTIVE');

    const byFresh = await f.call('GET', '/api/integrations/rule-1/links?freshTicketId=42');
    assert.equal(byFresh.statusCode, 200);
    assert.equal(byFresh.json().link.jiraIssueKey, 'TEST-1');
    assert.equal(byFresh.json().link.state, 'ACTIVE');

    // The state of the pair, with reservations of its own rule only (the push outcome on the dashboard reads it).
    f.db.beginSideEffectIntent('other', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule-2', linkId: 'link-1', sourceId: 's', marker: 'm2' });
    assert.equal((await f.call('GET', '/api/integrations/rule-1/links?jiraKey=TEST-1')).json().link.state, 'ACTIVE');
    f.db.beginSideEffectIntent('own', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule-1', linkId: 'link-1', sourceId: 's', marker: 'm1' });
    assert.equal((await f.call('GET', '/api/integrations/rule-1/links?jiraKey=TEST-1')).json().link.state, 'RECOVERY_PENDING');
    f.db.setSyncLinkMissingRemote('link-1', { since: 's', error: 'HTTP 404' });
    assert.equal((await f.call('GET', '/api/integrations/rule-1/links?jiraKey=TEST-1')).json().link.state, 'MISSING_REMOTE');
  } finally {
    await f.close();
  }
});

test('DELETE /api/integrations/:id/links/:linkId enforces existence, remote absence, lock contention, and cleans pending jobs', async t => {
  const f = await createFixture();
  try {
    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    f.db.saveSyncLink({
      id: 'link-1',
      integrationId: 'rule-1',
      jiraIssueId: '101',
      jiraIssueKey: 'TEST-1',
      freshTicketId: 42,
      lastSyncedAt: ''
    });

    // 404 for unknown integration or unknown link
    assert.equal((await f.call('DELETE', '/api/integrations/missing/links/link-1')).statusCode, 404);
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/links/missing')).statusCode, 404);

    let jiraResponse: () => Promise<any> = async () => ({ id: '101', key: 'TEST-1' });
    let freshResponse: () => Promise<any> = async () => ({ id: 42, deleted: false });

    t.mock.method(f.syncEngine, 'getClients', (integrationId: string) => {
      if (integrationId !== 'rule-1') return null;
      return {
        ...ids,
        jiraClient: { getIssue: () => jiraResponse() },
        freshClient: { getTicket: () => freshResponse() }
      } as any;
    });

    // Lock contention via withLinkLock -> 409
    let releaseLock!: () => void;
    const lockGate = new Promise<void>(r => { releaseLock = r; });
    let lockEntered!: () => void;
    const entered = new Promise<void>(r => { lockEntered = r; });
    const heldLock = f.syncEngine.withLinkLock('link-1', async () => {
      lockEntered();
      await lockGate;
    });
    await entered;
    const lockedRes = await f.call('DELETE', '/api/integrations/rule-1/links/link-1');
    assert.equal(lockedRes.statusCode, 409);
    assert.match(lockedRes.json().error, /processed/i);
    releaseLock();
    await heldLock;

    // Still exists on Jira -> 409
    const existsRes = await f.call('DELETE', '/api/integrations/rule-1/links/link-1');
    assert.equal(existsRes.statusCode, 409);
    assert.match(existsRes.json().error, /still exists/i);

    // Jira 404, Fresh still exists -> 409
    jiraResponse = async () => { throw { response: { status: 404 } }; };
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/links/link-1')).statusCode, 409);

    // Jira 500 -> 502 unconfirmed
    jiraResponse = async () => { throw { response: { status: 500 } }; };
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/links/link-1')).statusCode, 502);

    // PROCESSING queue job -> 409
    jiraResponse = async () => { throw { response: { status: 404 } }; };
    freshResponse = async () => ({ id: 42, deleted: true });
    f.db.pushQueueJob({ id: 'job-proc', type: 'POLL_SYNC', payload: { integrationId: 'rule-1', jiraKey: 'TEST-1' }, maxAttempts: 3 });
    assert.equal(f.db.claimNextJob()?.id, 'job-proc');
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/links/link-1')).statusCode, 409);
    f.db.completeJob('job-proc');

    // Missing provider config -> 502
    f.db.saveIntegration(baseRule('no-clients', { jiraConnectionId: null, freshConnectionId: null }));
    f.db.saveSyncLink({ id: 'link-nc', integrationId: 'no-clients', jiraIssueId: '102', jiraIssueKey: 'TEST-2', freshTicketId: 43, lastSyncedAt: '' });
    assert.equal((await f.call('DELETE', '/api/integrations/no-clients/links/link-nc')).statusCode, 502);

    // Both absent (Jira 404, Fresh soft-deleted) -> 200 and cleans matching PENDING queue jobs while leaving unrelated jobs untouched
    f.db.pushQueueJob({ id: 'job-match-1', type: 'POLL_SYNC', payload: { integrationId: 'rule-1', jiraKey: 'TEST-1' }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'job-match-2', type: 'MANUAL_SYNC', payload: { integrationId: 'rule-1', freshTicketId: 42 }, maxAttempts: 3 });
    f.db.pushQueueJob({ id: 'job-other', type: 'POLL_SYNC', payload: { integrationId: 'rule-1', jiraKey: 'TEST-99' }, maxAttempts: 3 });

    const deleted = await f.call('DELETE', '/api/integrations/rule-1/links/link-1');
    assert.equal(deleted.statusCode, 200);
    assert.deepEqual(deleted.json(), { success: true, removed: true, pendingJobsRemoved: 2 });
    assert.equal(f.db.getSyncLinkById('rule-1', 'link-1'), null);
    assert.equal(f.db.getQueueJob('job-match-1'), null);
    assert.equal(f.db.getQueueJob('job-match-2'), null);
    assert.ok(f.db.getQueueJob('job-other'));
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/import/external imports rules, preserves connections on replace, and enforces Freshservice Service Request rule check', async t => {
  const f = await createFixture();
  try {
    const jsonPath = [
      path.resolve(process.cwd(), 'src/fixtures/external_config_demo.json'),
      path.resolve(__dirname, '../fixtures/external_config_demo.json'),
      path.resolve(__dirname, '../../src/fixtures/external_config_demo.json')
    ].find(p => fs.existsSync(p));
    assert.ok(jsonPath);
    const demoConfig = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

    // Invalid config -> 400
    assert.equal((await f.call('POST', '/api/integrations/import/external', {})).statusCode, 400);

    // Happy path
    const imported = await f.call('POST', '/api/integrations/import/external', demoConfig);
    assert.equal(imported.statusCode, 200);
    assert.equal(imported.json().success, true);
    assert.equal(imported.json().count, 2);
    assert.deepEqual(imported.json().warnings, []);
    const serviceReqRule = imported.json().integrations.find((r: any) => r.freshTicketType === 'Service Request');
    assert.ok(serviceReqRule);
    assert.equal(serviceReqRule.enabled, false);
    assert.equal(serviceReqRule.jiraConnectionId, null);

    // Enabling the imported Freshservice Service Request rule fails with 400
    const jiraConnectionId = addJiraConnection(f.db);
    const fsConnectionId = addFreshConnection(f.db, { config: { platform: 'freshservice', domain: 'org.freshservice.com' } });
    const enableAttempt = await f.call('POST', '/api/integrations', {
      ...serviceReqRule,
      enabled: true,
      jiraConnectionId,
      freshConnectionId: fsConnectionId
    });
    assert.equal(enableAttempt.statusCode, 400);
    assert.match(enableAttempt.json().error, /catalog/i);

    // Connection preservation on replace (deterministic UUID matches an existing rule id)
    const replaceId = 'replace-target-id';
    f.db.saveIntegration(baseRule(replaceId, { jiraConnectionId, freshConnectionId: fsConnectionId }));
    f.db.saveSyncLink({ id: 'old-link', integrationId: replaceId, jiraIssueId: '1', jiraIssueKey: 'DEMO-1', freshTicketId: 99, lastSyncedAt: '' });

    const minimalExternal = {
      triggers: { left: { configuration: { project: { key: 'DEMO' } } } },
      types: [{ left: { name: 'Task' }, right: { name: 'Incident' }, direction: 'Both' }]
    };
    const origUuid = crypto.randomUUID.bind(crypto);
    let uuidCalls = 0;
    t.mock.method(crypto, 'randomUUID', () => (++uuidCalls === 1 ? replaceId : origUuid()));

    const withQuery = await f.call('POST', '/api/integrations/import/external', {
      ...minimalExternal,
      triggers: { ...minimalExternal.triggers, right: { configuration: { query: 'priority:>1' } } }
    });
    assert.equal(withQuery.statusCode, 200);
    assert.equal(withQuery.json().warnings.length, 1);
    assert.equal('filterFreshCondition' in withQuery.json().integrations[0], false);

    const replaced = await f.call('POST', '/api/integrations/import/external', minimalExternal);
    assert.equal(replaced.statusCode, 200);
    const saved = f.db.getIntegration(replaceId)!;
    assert.equal(saved.jiraConnectionId, jiraConnectionId);
    assert.equal(saved.freshConnectionId, fsConnectionId);
    assert.equal(saved.enabled, false);
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/import/external keeps the folder and tags of a rule it replaces; a created rule has none (JFSHD-179)', async t => {
  const f = await createFixture();
  try {
    const replaceId = 'replace-target-id';
    f.db.saveIntegration(baseRule(replaceId));
    const folder = f.db.createRuleFolder('Customers');
    assert.equal(f.db.setRuleOrganization(replaceId, { folderId: folder.id, tags: ['eu', 'prod'] }), true);
    const minimalExternal = {
      triggers: { left: { configuration: { project: { key: 'DEMO' } } } },
      types: [{ left: { name: 'Task' }, right: { name: 'Incident' }, direction: 'Both' }]
    };
    const origUuid = crypto.randomUUID.bind(crypto);
    let uuidCalls = 0;
    // The importer's first id is the rule id: it matches the stored rule, so the import replaces it.
    t.mock.method(crypto, 'randomUUID', () => (++uuidCalls === 1 ? replaceId : origUuid()));

    const replaced = await f.call('POST', '/api/integrations/import/external', minimalExternal);
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.equal(replaced.json().integrations[0].id, replaceId);
    assert.equal(f.db.getIntegration(replaceId)!.jiraProjectKey, 'DEMO', 'the rule was replaced');
    assert.deepEqual(f.db.getRuleOrganization(replaceId), { folderId: folder.id, tags: ['eu', 'prod'] });

    const created = await f.call('POST', '/api/integrations/import/external', minimalExternal);
    assert.equal(created.statusCode, 200, created.body);
    const newId = created.json().integrations[0].id;
    assert.notEqual(newId, replaceId);
    assert.deepEqual(f.db.getRuleOrganization(newId), { folderId: null, tags: [] });
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/import/external keeps the slug of a rule it replaces (JFSHD-165)', async t => {
  const f = await createFixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db);
    const freshConnectionId = addFreshConnection(f.db);
    const replaceId = 'replace-target-id';
    f.db.saveIntegration(baseRule(replaceId, { slug: 'service-desk', jiraConnectionId, freshConnectionId }));
    const minimalExternal = {
      triggers: { left: { configuration: { project: { key: 'DEMO' } } } },
      types: [{ left: { name: 'Task' }, right: { name: 'Incident' }, direction: 'Both' }]
    };
    const origUuid = crypto.randomUUID.bind(crypto);
    let uuidCalls = 0;
    // The importer's first id is the rule id: it matches the stored rule, so the import replaces it.
    t.mock.method(crypto, 'randomUUID', () => (++uuidCalls === 1 ? replaceId : origUuid()));

    const replaced = await f.call('POST', '/api/integrations/import/external', minimalExternal);
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.deepEqual([replaced.json().integrations[0].id, replaced.json().integrations[0].slug], [replaceId, 'service-desk']);
    const saved = f.db.getIntegration(replaceId)!;
    assert.deepEqual([saved.slug, saved.jiraProjectKey, saved.enabled, saved.jiraConnectionId, saved.freshConnectionId],
      ['service-desk', 'DEMO', false, jiraConnectionId, freshConnectionId]);
    assert.deepEqual(f.db.findIntegrationBySlug('service-desk'), { id: replaceId, name: saved.name });

    // A rule the import creates has no slug.
    const created = await f.call('POST', '/api/integrations/import/external', minimalExternal);
    assert.equal(created.statusCode, 200, created.body);
    const newId = created.json().integrations[0].id;
    assert.notEqual(newId, replaceId);
    assert.equal(f.db.getIntegration(newId)!.slug, undefined);
    assert.equal(f.db.getIntegration(replaceId)!.slug, 'service-desk');
  } finally {
    await f.close();
  }
});

test('POST /api/migration/dry-run and /start return proper 200, 400, 404, 409, and sanitized 500 responses', async t => {
  const f = await createFixture();
  try {
    // 404 missing rule
    assert.equal((await f.call('POST', '/api/migration/dry-run', { integrationId: 'nope', direction: 'JIRA_TO_FRESH' })).statusCode, 404);
    assert.equal((await f.call('POST', '/api/migration/start', { integrationId: 'nope', direction: 'JIRA_TO_FRESH' })).statusCode, 404);

    // 400 missing connection
    f.db.saveIntegration(baseRule('no-conn', { jiraConnectionId: null, freshConnectionId: null }));
    assert.equal((await f.call('POST', '/api/migration/dry-run', { integrationId: 'no-conn', direction: 'JIRA_TO_FRESH' })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/migration/start', { integrationId: 'no-conn', direction: 'JIRA_TO_FRESH' })).statusCode, 400);

    // 400 incompatible direction
    const ids = saveConnectedIntegration(f.db, baseRule('one-way', { direction: 'JIRA_TO_FRESH' }));
    assert.equal((await f.call('POST', '/api/migration/dry-run', { integrationId: 'one-way', direction: 'FRESH_TO_JIRA' })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/migration/start', { integrationId: 'one-way', direction: 'FRESH_TO_JIRA' })).statusCode, 400);

    // Disabled rule: dry-run 200, start 400
    saveConnectedIntegration(f.db, baseRule('disabled-rule', { enabled: false }), ids);

    let releaseBg!: () => void;
    const bgGate = new Promise<void>(r => { releaseBg = r; });
    t.mock.method(f.syncEngine, 'getClients', (integrationId: string) => {
      if (integrationId === 'no-conn') return null;
      return {
        ...ids,
        jiraClient: {
          searchIssues: async () => ({ total: 1, issues: [{ key: 'TEST-1', fields: { summary: 'Hello', status: { name: 'To Do' }, priority: { name: 'Medium' }, created: '2026-01-01' } }], isLast: true })
        },
        freshClient: {
          filterTickets: async () => ({ tickets: [], total: 0 })
        }
      } as any;
    });
    t.mock.method(f.syncEngine, 'handleJiraEvent', async () => {
      await bgGate;
      return true;
    });

    const dryDisabled = await f.call('POST', '/api/migration/dry-run', { integrationId: 'disabled-rule', direction: 'JIRA_TO_FRESH' });
    assert.equal(dryDisabled.statusCode, 200);
    assert.equal(dryDisabled.json().total, 1);

    const startDisabled = await f.call('POST', '/api/migration/start', { integrationId: 'disabled-rule', direction: 'JIRA_TO_FRESH' });
    assert.equal(startDisabled.statusCode, 400);

    // Happy dry-run & start
    const dryOk = await f.call('POST', '/api/migration/dry-run', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' });
    assert.equal(dryOk.statusCode, 200);
    assert.equal(dryOk.json().preview[0].key, 'TEST-1');

    const started = await f.call('POST', '/api/migration/start', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' });
    assert.equal(started.statusCode, 200);
    assert.equal(started.json().success, true);
    assert.equal(started.json().task.status, 'RUNNING');

    // 409 concurrent migration for same integration
    const conflict = await f.call('POST', '/api/migration/start', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' });
    assert.equal(conflict.statusCode, 409);

    releaseBg();
    await Promise.all((f.migrationEngine as any).activeTasks.values());

    // 400 Freshdesk 300-ticket filter limit
    saveConnectedIntegration(f.db, baseRule('bidi-rule', { direction: 'BIDIRECTIONAL' }), ids);
    t.mock.method(f.syncEngine, 'getClients', (integrationId: string) => {
      if (integrationId === 'no-conn') return null;
      return {
        ...ids,
        jiraClient: {
          searchIssues: async () => ({ total: 1, issues: [{ key: 'TEST-1', fields: { summary: 'Hello', status: { name: 'To Do' }, priority: { name: 'Medium' }, created: '2026-01-01' } }], isLast: true })
        },
        freshClient: {
          filterTickets: async () => { throw new Error('Freshdesk filter exceeds the 300 ticket limit; narrow the migration query'); }
        }
      } as any;
    });
    const fdLimitDry = await f.call('POST', '/api/migration/dry-run', { integrationId: 'bidi-rule', direction: 'FRESH_TO_JIRA', query: 'status:2' });
    assert.equal(fdLimitDry.statusCode, 400);
    assert.match(fdLimitDry.json().error, /300 ticket limit/);

    // Sanitized 500 on unexpected engine error
    const dryRunMock = t.mock.method(f.migrationEngine, 'dryRun', async () => {
      throw new Error('Dry-run boom Basic c2VjcmV0OnBhc3M=');
    });
    const unexpectedDry = await f.call('POST', '/api/migration/dry-run', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' });
    assert.equal(unexpectedDry.statusCode, 500);
    assert.ok(!unexpectedDry.body.includes('c2VjcmV0OnBhc3M='));
    assert.match(unexpectedDry.json().error, /Basic \[REDACTED\]/);
    dryRunMock.mock.restore();

    const startMock = t.mock.method(f.migrationEngine, 'startMigration', async () => {
      throw new Error('Unexpected crash Bearer LEAKED-SECRET-TOKEN');
    });
    const unexpected = await f.call('POST', '/api/migration/start', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' });
    assert.equal(unexpected.statusCode, 500);
    assert.ok(!unexpected.body.includes('LEAKED-SECRET-TOKEN'));
    assert.match(unexpected.json().error, /Bearer \[REDACTED\]/);
    startMock.mock.restore();

    // 503 when shutting down
    await f.migrationEngine.stop();
    assert.equal((await f.call('POST', '/api/migration/dry-run', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' })).statusCode, 503);
    assert.equal((await f.call('POST', '/api/migration/start', { integrationId: 'one-way', direction: 'JIRA_TO_FRESH' })).statusCode, 503);
  } finally {
    await f.close();
  }
});

test('migration task listing, deletion (200/409/404), delete alias, and clear endpoints enforce RUNNING protection', async () => {
  const f = await createFixture();
  try {
    saveConnectedIntegration(f.db, baseRule('rule-1'));

    f.db.createMigrationTask({
      id: 'm-running',
      integrationId: 'rule-1',
      direction: 'JIRA_TO_FRESH',
      totalItems: 5,
      processedItems: 1,
      successItems: 1,
      failedItems: 0,
      status: 'RUNNING',
      errors: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    f.db.createMigrationTask({
      id: 'm-done-1',
      integrationId: 'rule-1',
      direction: 'JIRA_TO_FRESH',
      totalItems: 2,
      processedItems: 2,
      successItems: 2,
      failedItems: 0,
      status: 'COMPLETED',
      errors: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    f.db.createMigrationTask({
      id: 'm-done-2',
      integrationId: 'rule-1',
      direction: 'JIRA_TO_FRESH',
      totalItems: 2,
      processedItems: 2,
      successItems: 2,
      failedItems: 0,
      status: 'COMPLETED',
      errors: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    f.db.createMigrationTask({
      id: 'm-failed',
      integrationId: 'rule-1',
      direction: 'FRESH_TO_JIRA',
      totalItems: 1,
      processedItems: 1,
      successItems: 0,
      failedItems: 1,
      status: 'FAILED',
      errors: ['boom'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const list = await f.call('GET', '/api/migration/tasks');
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().tasks.length, 4);

    // Block DELETE and POST /delete for RUNNING task -> 409
    assert.equal((await f.call('DELETE', '/api/migration/tasks/m-running')).statusCode, 409);
    assert.equal((await f.call('POST', '/api/migration/tasks/m-running/delete')).statusCode, 409);
    assert.ok(f.db.getMigrationTask('m-running'));

    // 404 for missing task
    assert.equal((await f.call('DELETE', '/api/migration/tasks/missing')).statusCode, 404);
    assert.equal((await f.call('POST', '/api/migration/tasks/missing/delete')).statusCode, 404);

    // 200 for finished tasks
    assert.equal((await f.call('DELETE', '/api/migration/tasks/m-done-1')).statusCode, 200);
    assert.equal((await f.call('POST', '/api/migration/tasks/m-done-2/delete')).statusCode, 200);
    assert.equal(f.db.getMigrationTask('m-done-1'), null);
    assert.equal(f.db.getMigrationTask('m-done-2'), null);

    // Clear removes remaining finished tasks while preserving RUNNING
    const cleared = await f.call('POST', '/api/migration/clear');
    assert.equal(cleared.statusCode, 200);
    assert.deepEqual(cleared.json(), { success: true, cleared: 1 });
    assert.equal(f.db.getMigrationTask('m-failed'), null);
    assert.ok(f.db.getMigrationTask('m-running'));
  } finally {
    await f.close();
  }
});

test('a cancelled migration keeps its rule busy until the item in flight finishes, then ends CANCELLED (JFSHD-152)', async t => {
  const f = await createFixture();
  try {
    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    const otherJira = addJiraConnection(f.db, { name: 'Other Jira', config: { baseUrl: 'https://other.atlassian.net' } });
    let providerCalls = 0;
    t.mock.method(f.syncEngine, 'getClients', () => ({
      ...ids,
      jiraClient: { searchIssues: async () => { providerCalls++; return { total: 2, isLast: true, issues: [{ key: 'TEST-1', fields: {} }, { key: 'TEST-2', fields: {} }] }; } },
      freshClient: {}
    }) as any);
    let entered!: () => void;
    const inFlight = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const synced: string[] = [];
    t.mock.method(f.syncEngine, 'handleJiraEvent', async (event: any) => {
      providerCalls++;
      synced.push(event.issue.key);
      entered();
      await gate;
      return true;
    });

    const started = await f.call('POST', '/api/migration/start', { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH' });
    assert.equal(started.statusCode, 200, started.body);
    const taskId = started.json().task.id;
    await inFlight;
    assert.equal((await f.call('POST', `/api/migration/cancel/${taskId}`)).statusCode, 200);
    const callsAtCancel = providerCalls;

    // The item's sync still runs: the task is CANCELLING and the rule stays guarded.
    assert.equal(f.db.getMigrationTask(taskId)!.status, 'CANCELLING');
    assert.equal(f.db.integrationIsBusy('rule-1'), true);
    const again = await f.call('POST', `/api/migration/cancel/${taskId}`);
    assert.equal(again.statusCode, 404);
    assert.equal(again.json().error, 'Migration task is not running');
    assert.deepEqual(f.db.deleteIntegration('rule-1'), { status: 'busy' });
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1')).statusCode, 409);
    const move = () => f.call('POST', '/api/integrations', { ...f.db.getIntegration('rule-1'), jiraConnectionId: otherJira });
    const moving = await move();
    assert.equal(moving.statusCode, 409);
    assert.match(moving.json().error, /cannot be changed while a sync job or historical migration for it is running/);
    assert.equal(f.db.getIntegration('rule-1')!.jiraConnectionId, ids.jiraConnectionId);
    assert.equal(f.db.deleteMigrationTask(taskId), 'RUNNING');
    const removeTask = await f.call('DELETE', `/api/migration/tasks/${taskId}`);
    assert.equal(removeTask.statusCode, 409);
    assert.equal(removeTask.json().error, 'Cannot delete a running or cancelling migration task; cancel it first or wait for it to stop');
    assert.deepEqual((await f.call('POST', '/api/migration/clear')).json(), { success: true, cleared: 0 });
    assert.equal((await f.call('POST', '/api/migration/start', { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH' })).statusCode, 409);
    assert.equal(f.db.hasRunningMigration('rule-1'), true);

    release();
    await Promise.all((f.migrationEngine as any).activeTasks.values());
    const task = f.db.getMigrationTask(taskId)!;
    assert.equal(task.status, 'CANCELLED');
    assert.deepEqual([task.processedItems, task.successItems], [1, 1], 'the item in flight completed');
    assert.deepEqual(synced, ['TEST-1']);
    assert.equal(providerCalls, callsAtCancel, 'no provider call after the cancel');
    assert.equal(f.db.integrationIsBusy('rule-1'), false);
    assert.equal((await move()).statusCode, 200);
    assert.equal(f.db.getIntegration('rule-1')!.jiraConnectionId, otherJira);
    assert.equal((await f.call('DELETE', `/api/migration/tasks/${taskId}`)).statusCode, 200);
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1')).statusCode, 200);
  } finally {
    await f.close();
  }
});

test('GET /api/links lists, paginates, searches and never exposes secrets', async () => {
  const f = await createFixture();
  try {
    saveConnectedIntegration(f.db, baseRule('rule-1'));
    const deskJira = addJiraConnection(f.db, { config: { baseUrl: 'https://other.atlassian.net/' } });
    const deskFresh = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'desk.freshdesk.com' } });
    saveConnectedIntegration(f.db, baseRule('rule-2'), { jiraConnectionId: deskJira, freshConnectionId: deskFresh });
    const add = (id: string, integrationId: string, key: string, fresh: number, at: string) => {
      f.db.saveSyncLink({ id, integrationId, jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '' });
      (f.db as any).db.prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run(at, id);
    };
    add('a', 'rule-1', 'SD-101', 10, '2026-01-01T00:00:00.000Z');
    add('b', 'rule-1', 'SD-12', 105, '2026-01-03T00:00:00.000Z');
    add('c', 'rule-2', 'OPS_1', 1023, '2026-01-02T00:00:00.000Z');
    add('d', 'rule-2', 'OPS-77', 2000, '2026-01-04T00:00:00.000Z');

    const res = await f.call('GET', '/api/links');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 4);
    assert.deepEqual(body.links.map((l: any) => l.id), ['d', 'b', 'c', 'a']);

    const page = (await f.call('GET', '/api/links?limit=2&offset=2')).json();
    assert.equal(page.total, 4);
    assert.deepEqual(page.links.map((l: any) => l.id), ['c', 'a']);

    const ids1 = async (q: string) => (await f.call('GET', `/api/links?q=${encodeURIComponent(q)}`)).json().links.map((l: any) => l.id).sort();
    assert.deepEqual(await ids1('sd-1'), ['a', 'b']);
    assert.deepEqual(await ids1('10'), ['a', 'b', 'c']);
    assert.deepEqual(await ids1('#10'), ['a', 'b', 'c']);
    assert.deepEqual(await ids1('#105'), ['b']);
    assert.deepEqual(await ids1('%'), []);
    assert.deepEqual(await ids1('_'), ['c']);
    assert.deepEqual(await ids1('OPS_'), ['c']);
    assert.equal((await f.call('GET', '/api/links?q=%25&limit=1')).json().total, 0);
    // An exact key or ticket id comes first, before newer pairs whose keys or ids only contain it (the palette's
    // eight results and the Synced issues page searched for one pair).
    const ordered = async (q: string, limit = 50) => (await f.call('GET', `/api/links?q=${encodeURIComponent(q)}&limit=${limit}`)).json().links.map((l: any) => l.id);
    add('e', 'rule-1', 'SD-1010', 101, '2026-01-05T00:00:00.000Z');
    add('f', 'rule-1', 'SD-1011', 1010, '2026-01-06T00:00:00.000Z');
    assert.deepEqual(await ordered('SD-101'), ['a', 'f', 'e'], 'exact key first, then newest');
    assert.deepEqual(await ordered('sd-101', 1), ['a'], 'case-insensitive');
    assert.deepEqual(await ordered('#10', 1), ['a'], 'exact ticket id 10 before 1010, 1023, 101 and 105');
    assert.deepEqual(await ordered('101'), ['e', 'f', 'a'], 'ticket 101 first, then newest of the partial matches');
    assert.equal((await f.call('GET', '/api/links?q=SD-101&limit=1')).json().total, 3, 'the count is unchanged');
    for (const id of ['e', 'f']) (f.db as any).db.prepare('DELETE FROM sync_links WHERE id = ?').run(id);

    const byId = Object.fromEntries(body.links.map((l: any) => [l.id, l]));
    assert.equal(byId.a.jiraUrl, 'https://test.atlassian.net/browse/SD-101');
    assert.equal(byId.a.freshUrl, 'https://test.freshservice.com/helpdesk/tickets/10');
    assert.equal(byId.d.jiraUrl, 'https://other.atlassian.net/browse/OPS-77');
    assert.equal(byId.d.freshUrl, 'https://desk.freshdesk.com/a/tickets/2000');
    assert.equal(byId.a.integrationName, 'Rule rule-1');
    assert.deepEqual(Object.keys(byId.a).sort(), ['freshTicketId', 'freshUrl', 'id', 'integrationId', 'integrationName', 'jiraIssueKey', 'jiraUrl', 'lastSyncedAt', 'missingRemote', 'pending', 'state']);
    assert.doesNotMatch(res.body, /secret|bot@example\.com|apiKey|apiToken/);

    for (const query of ['limit=0', 'limit=201', 'limit=x', 'offset=-1', `q=${'x'.repeat(101)}`, 'extra=1']) {
      const bad = await f.call('GET', `/api/links?${query}`);
      assert.equal(bad.statusCode, 400, query);
      assert.deepEqual(bad.json(), { error: 'Invalid links query' });
    }
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/links' })).statusCode, 401);
  } finally {
    await f.close();
  }
});

test('GET /api/links reports state, pending work and missing remotes without leaking metadata', async () => {
  const f = await createFixture();
  try {
    saveConnectedIntegration(f.db, baseRule('rule-1'));
    const add = (id: string, key: string, fresh: number, at: string, metadata?: SyncLinkMetadata) => {
      f.db.saveSyncLink({ id, integrationId: 'rule-1', jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '', metadata });
      (f.db as any).db.prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run(at, id);
    };
    const closed = { jiraSnapshot: { status: 'Done', statusCategory: 'done', description: 'SNAPSHOT-DESCRIPTION-TEXT' }, freshSnapshot: { status: 5 } };
    // Inserted out of order so that the response order can only come from last_synced_at DESC.
    add('active', 'SD-6', 6, '2026-01-04T00:00:00.000Z', { ...closed, freshSnapshot: { status: 2 }, pendingJiraFields: [] });
    add('review', 'SD-1', 1, '2026-01-09T00:00:00.000Z', { ...closed, creationRecoveryNeedsReview: true, missingRemote: { since: 's', error: 'x' } });
    add('closed', 'SD-5', 5, '2026-01-05T00:00:00.000Z', closed);
    add('recovery', 'SD-3', 3, '2026-01-07T00:00:00.000Z', {
      ...closed, pendingCreationRecovery: 'FRESH_TO_JIRA', pendingJiraDescription: { expectedHash: 'EXPECTED-HASH-VALUE' },
      pendingMarkerCleanup: { target: 'JIRA', marker: 'MARKER-STRING-VALUE' }, pendingJiraFields: ['priority']
    });
    add('bare', 'SD-7', 7, '2026-01-03T00:00:00.000Z');
    add('missing', 'SD-2', 2, '2026-01-08T00:00:00.000Z', {
      ...closed, pendingPostCreate: true,
      missingRemote: { since: '2026-01-01T00:00:00.000Z', error: 'HTTP 404 at https://x.atlassian.net/rest api_key=abc123 Bearer tok.en' }
    });
    add('effect', 'SD-4', 4, '2026-01-06T00:00:00.000Z', closed);
    f.db.beginSideEffectIntent('k1', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule-1', linkId: 'effect', sourceId: 's', marker: 'm' });

    // A second integration: its closed link has a reservation, the closed link of rule-1 has none.
    saveConnectedIntegration(f.db, baseRule('rule-2'));
    f.db.saveSyncLink({ id: 'closed2', integrationId: 'rule-2', jiraIssueId: 'closed2', jiraIssueKey: 'SD-8', freshTicketId: 8, lastSyncedAt: '', metadata: closed });
    (f.db as any).db.prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run('2026-01-05T12:00:00.000Z', 'closed2');
    f.db.beginSideEffectIntent('k2', { kind: 'COMMENT_FRESH_TO_JIRA', integrationId: 'rule-2', linkId: 'closed2', sourceId: 's', marker: 'm2' });
    // A rule-2 reservation that names a rule-1 link: only a per-integration lookup keeps it away from that link.
    f.db.beginSideEffectIntent('k3', { kind: 'COMMENT_FRESH_TO_JIRA', integrationId: 'rule-2', linkId: 'closed', sourceId: 's', marker: 'm3' });

    const snapshot = () => JSON.stringify([
      (f.db as any).db.prepare('SELECT * FROM sync_links ORDER BY id').all(),
      (f.db as any).db.prepare('SELECT * FROM side_effect_intents ORDER BY intent_key').all()
    ]);
    const before = snapshot();
    const res = await f.call('GET', '/api/links');
    assert.deepEqual(res.json().links.map((l: any) => l.id), ['review', 'missing', 'recovery', 'effect', 'closed2', 'closed', 'active', 'bare']);
    const byId = Object.fromEntries(res.json().links.map((l: any) => [l.id, l]));
    assert.deepEqual(Object.values(byId).map((l: any) => l.state),
      ['NEEDS_REVIEW', 'MISSING_REMOTE', 'RECOVERY_PENDING', 'RECOVERY_PENDING', 'RECOVERY_PENDING', 'CLOSED', 'ACTIVE', 'ACTIVE']);
    assert.equal(byId.closed2.pending.length, 1);
    assert.deepEqual([byId.closed2.pending[0].kind, byId.closed2.pending[0].effect], ['SIDE_EFFECT', 'COMMENT_FRESH_TO_JIRA']);
    assert.equal(byId.closed2.integrationId, 'rule-2');
    assert.deepEqual(byId.closed.pending, []);
    assert.deepEqual(byId.review.pending, [{ kind: 'NEEDS_REVIEW' }]);
    assert.deepEqual(byId.missing.pending, [{ kind: 'POST_CREATE' }]);
    assert.deepEqual(byId.recovery.pending, [
      { kind: 'CREATION_RECOVERY', direction: 'FRESH_TO_JIRA' }, { kind: 'JIRA_DESCRIPTION' },
      { kind: 'MARKER_CLEANUP', target: 'JIRA' }, { kind: 'JIRA_FIELDS', fields: ['priority'] }
    ]);
    assert.equal(byId.effect.pending.length, 1);
    assert.equal(byId.effect.pending[0].kind, 'SIDE_EFFECT');
    assert.equal(byId.effect.pending[0].effect, 'COMMENT_JIRA_TO_FRESH');
    assert.match(byId.effect.pending[0].since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.deepEqual(byId.active.pending, []);
    assert.equal(byId.bare.missingRemote, null);
    assert.equal(byId.missing.missingRemote.since, '2026-01-01T00:00:00.000Z');
    assert.doesNotMatch(byId.missing.missingRemote.error, /https?:|abc123|tok\.en/);
    for (const leaked of ['SNAPSHOT-DESCRIPTION-TEXT', 'MARKER-STRING-VALUE', 'EXPECTED-HASH-VALUE', 'jiraSnapshot', 'freshSnapshot', 'metadata']) {
      assert.ok(!res.body.includes(leaked), leaked);
    }

    const ids = async (query: string) => (await f.call('GET', `/api/links?${query}`)).json();
    const all = await ids('attention=1');
    assert.equal(all.total, 5);
    assert.deepEqual(all.links.map((l: any) => l.id), ['review', 'missing', 'recovery', 'effect', 'closed2']);
    const paged = await ids('attention=1&limit=2&offset=1');
    assert.equal(paged.total, 5);
    assert.deepEqual(paged.links.map((l: any) => l.id), ['missing', 'recovery']);
    const lastPage = await ids('attention=1&limit=2&offset=3');
    assert.equal(lastPage.total, 5);
    assert.deepEqual(lastPage.links.map((l: any) => l.id), ['effect', 'closed2']);
    const searched = await ids('attention=1&q=SD-3');
    assert.equal(searched.total, 1);
    assert.deepEqual(searched.links.map((l: any) => l.id), ['recovery']);
    for (const query of ['attention=0', 'attention=true', 'attention=']) {
      assert.equal((await f.call('GET', `/api/links?${query}`)).statusCode, 400, query);
    }
    assert.equal(snapshot(), before, 'read-only');
  } finally {
    await f.close();
  }
});

test('GET /api/links tolerates a reservation without a creation time', async () => {
  const f = await createFixture();
  try {
    saveConnectedIntegration(f.db, baseRule('rule-1'));
    f.db.saveSyncLink({ id: 'l1', integrationId: 'rule-1', jiraIssueId: 'l1', jiraIssueKey: 'SD-1', freshTicketId: 1, lastSyncedAt: '' });
    f.db.beginSideEffectIntent('k1', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule-1', linkId: 'l1', sourceId: 's', marker: 'm' });
    (f.db as any).db.prepare('UPDATE side_effect_intents SET created_at = NULL').run();
    const res = await f.call('GET', '/api/links');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().links[0].pending.map((p: any) => [p.kind, p.since]), [['SIDE_EFFECT', '']]);
  } finally {
    await f.close();
  }
});
