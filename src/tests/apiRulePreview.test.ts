import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule } from '../types/index.js';

const TOKEN = 'rule-preview-token';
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


const issue = { id: '1', key: 'TEST-1', fields: { project: { key: 'TEST' }, issuetype: { name: 'Task' }, summary: 'Printer broken',
  description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'High' } } };
const ticket = { id: 42, subject: 'VPN down', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, type: 'Incident' };

function mockClients(t: any, f: Awaited<ReturnType<typeof createFixture>>, over: { jira?: any; fresh?: any } = {}) {
  t.mock.method(f.syncEngine, 'getClients', (id: string) => {
    const rule = f.db.getIntegration(id)!;
    if (!rule.jiraConnectionId || !rule.freshConnectionId) return null;
    return { jiraClient: over.jira ?? { getIssue: async () => issue, matchesIssueJql: async () => true },
      freshClient: over.fresh ?? { getTicket: async () => ticket },
      jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId };
  });
}

test('POST /api/integrations/:id/preview validates the body and the rule', async t => {
  const f = await createFixture();
  try {
    mockClients(t, f);
    saveConnectedIntegration(f.db, baseRule('rule-1'));
    saveConnectedIntegration(f.db, baseRule('jira-only', { direction: 'JIRA_TO_FRESH' }));
    saveConnectedIntegration(f.db, baseRule('fresh-only', { direction: 'FRESH_TO_JIRA' }));
    f.db.saveIntegration(baseRule('unassigned', { jiraConnectionId: null, freshConnectionId: null }));

    assert.equal((await f.call('POST', '/api/integrations/missing/preview', { jiraKey: 'TEST-1' })).statusCode, 404);
    assert.equal((await f.call('POST', '/api/integrations/rule-1/preview', { jiraKey: 'TEST-1', freshTicketId: 42 })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/integrations/rule-1/preview', {})).statusCode, 400);
    assert.equal((await f.call('POST', '/api/integrations/unassigned/preview', { jiraKey: 'TEST-1' })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/integrations/fresh-only/preview', { jiraKey: 'TEST-1' })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/integrations/jira-only/preview', { freshTicketId: 42 })).statusCode, 400);
    const project = await f.call('POST', '/api/integrations/rule-1/preview', { jiraKey: 'OTHER-1' });
    assert.equal(project.statusCode, 400);
    assert.match(project.json().error, /does not belong to project TEST/);
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/:id/preview returns the preview for a Jira issue and a Freshworks ticket', async t => {
  const f = await createFixture();
  try {
    mockClients(t, f);
    saveConnectedIntegration(f.db, baseRule('rule-1'));

    const jira = await f.call('POST', '/api/integrations/rule-1/preview', { jiraKey: 'TEST-1' });
    assert.equal(jira.statusCode, 200);
    const body = jira.json();
    assert.equal(body.integrationId, 'rule-1');
    assert.equal(body.direction, 'JIRA_TO_FRESH');
    assert.deepEqual(body.source, { system: 'jira', id: 'TEST-1', title: 'Printer broken' });
    assert.equal(body.action, 'CREATE');
    assert.deepEqual(body.errors, []);
    assert.deepEqual(body.notPreviewed, ['comments', 'attachments', 'inline images', 'subtasks']);
    assert.ok(body.fields.some((x: any) => x.field === 'subject' && x.proposed === 'Printer broken' && x.changes === true));

    const fresh = await f.call('POST', '/api/integrations/rule-1/preview', { freshTicketId: '42' });
    assert.equal(fresh.statusCode, 200);
    assert.equal(fresh.json().direction, 'FRESH_TO_JIRA');
    assert.equal(fresh.json().source.id, '42');
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/:id/preview maps a provider 404 to 404 and other failures to 500', async t => {
  const f = await createFixture();
  try {
    const notFound = Object.assign(new Error('nope'), { response: { status: 404 } });
    mockClients(t, f, { jira: { getIssue: async () => { throw notFound; } }, fresh: { getTicket: async () => { throw new Error('boom'); } } });
    saveConnectedIntegration(f.db, baseRule('rule-1'));

    const missing = await f.call('POST', '/api/integrations/rule-1/preview', { jiraKey: 'TEST-9' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, 'Jira issue TEST-9 not found');
    assert.equal((await f.call('POST', '/api/integrations/rule-1/preview', { freshTicketId: 7 })).statusCode, 500);
  } finally {
    await f.close();
  }
});
