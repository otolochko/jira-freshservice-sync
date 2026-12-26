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
import { JiraClient } from '../services/jira/jiraClient.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { addConnections, saveConnectedIntegration } from './helpers/connections.js';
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

test('POST /api/integrations/:id/preview names the linked record when that one is gone', async t => {
  const f = await createFixture();
  try {
    mockClients(t, f, { jira: { getIssue: async () => { throw Object.assign(new Error('nope'), { response: { status: 404 } }); } },
      fresh: { getTicket: async () => ({ id: 7, subject: 'Ticket', status: 2, priority: 2 }) } });
    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    f.db.saveSyncLink({ id: 'l1', integrationId: 'rule-1', jiraIssueId: '9', jiraIssueKey: 'TEST-9', freshTicketId: 7, lastSyncedAt: '', ...ids });
    const missing = await f.call('POST', '/api/integrations/rule-1/preview', { freshTicketId: 7 });
    assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Linked Jira issue TEST-9 not found' }]);
  } finally {
    await f.close();
  }
});

// --- JFSHD-120: draft preview, JQL test, create metadata ---

/** A client whose reads come from `reads`; any other method is a write and throws (as in rulePreview.test.ts). */
function readOnlyClient(reads: Record<string, (...args: any[]) => any>): any {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in reads) return reads[prop];
      return () => { throw new Error(`Preview attempted a write: ${prop}`); };
    }
  });
}

const TABLES = ['sync_links', 'sync_logs', 'creation_intents', 'side_effect_intents', 'queue_jobs', 'integrations', 'ignored_records'];
/** Every row of the tables a sync or a save writes; an upsert (initializeMappingSignatures, saveSyncLink) changes no count. */
const tableRows = (db: AppDatabase) => Object.fromEntries(TABLES.map(table =>
  [table, (db as any).db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
/** Stores a configuration that cannot be parsed; V8 would quote it in a JSON.parse error. */
const breakConnection = (db: AppDatabase, id: string) => (db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(id);

/** Draft clients built from the connection ids, read-only; records which connections were asked for. */
function mockDraftClients(t: any, f: Awaited<ReturnType<typeof createFixture>>, over: { jira?: any; fresh?: any } = {}) {
  return t.mock.method(f.syncEngine, 'clientsForConnections', (jiraConnectionId: string, freshConnectionId: string) => ({
    jiraClient: over.jira ?? readOnlyClient({ getIssue: async () => issue, matchesIssueJql: async () => true, getEditMeta: async () => ({}), getCreateFieldMeta: async () => undefined }),
    freshClient: over.fresh ?? readOnlyClient({ getTicket: async () => ticket }),
    jiraConnectionId, freshConnectionId }));
}

/** A rule as the wizard posts it: no id for a new one. */
const draftOf = (over: Partial<IntegrationRule> = {}) => {
  const { id: _id, ...rule } = baseRule('unused', over);
  return over.id ? { ...rule, id: over.id } : rule;
};

test('POST /api/integrations/preview-draft previews an unsaved rule without writing anything', async t => {
  const f = await createFixture();
  try {
    const clients = mockDraftClients(t, f);
    const ids = addConnections(f.db);
    setMaintenancePaused(f.db, true); // read-only, so not held by the pause
    const before = tableRows(f.db);

    const jira = await f.call('POST', '/api/integrations/preview-draft', { rule: draftOf(ids), jiraKey: 'TEST-1' });
    assert.equal(jira.statusCode, 200);
    assert.equal(jira.json().integrationId, null, 'a new draft has no rule id');
    assert.equal(jira.json().action, 'CREATE');
    assert.ok(jira.json().fields.some((x: any) => x.field === 'subject' && x.proposed === 'Printer broken'));
    assert.deepEqual(clients.mock.calls[0].arguments, [ids.jiraConnectionId, ids.freshConnectionId], 'clients come from the draft connections');

    const fresh = await f.call('POST', '/api/integrations/preview-draft', { rule: draftOf(ids), freshTicketId: 42 });
    assert.equal(fresh.statusCode, 200);
    assert.equal(fresh.json().direction, 'FRESH_TO_JIRA');
    assert.equal(fresh.json().integrationId, null);

    // A disabled draft previews too, with the reason that automatic sync will not run.
    const disabled = await f.call('POST', '/api/integrations/preview-draft', { rule: { ...draftOf(ids), enabled: false }, jiraKey: 'TEST-1' });
    assert.equal(disabled.statusCode, 200);
    assert.ok(disabled.json().reasons.some((reason: string) => /disabled/.test(reason)));

    assert.deepEqual(tableRows(f.db), before, 'no table changes');
    assert.deepEqual(f.db.getAllIntegrations(), [], 'the draft is never saved');
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/preview-draft on an edited saved rule sees its links and never changes it', async t => {
  const f = await createFixture();
  try {
    mockDraftClients(t, f);
    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    f.db.saveSyncLink({ id: 'l1', integrationId: 'rule-1', jiraIssueId: '1', jiraIssueKey: 'TEST-1', freshTicketId: 42, ...ids } as any);
    const saved = f.db.getIntegration('rule-1');
    const before = tableRows(f.db);

    const edited = { ...draftOf({ id: 'rule-1', ...ids }), name: 'Edited', fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' }] };
    const update = await f.call('POST', '/api/integrations/preview-draft', { rule: edited, jiraKey: 'TEST-1' });
    assert.equal(update.statusCode, 200);
    assert.equal(update.json().integrationId, 'rule-1');
    assert.equal(update.json().action, 'UPDATE', "the rule's own link applies");

    // Absent connection ids keep the stored ones, as on save.
    const { jiraConnectionId: _j, freshConnectionId: _f, ...withoutConnections } = edited;
    assert.equal((await f.call('POST', '/api/integrations/preview-draft', { rule: withoutConnections, jiraKey: 'TEST-1' })).json().action, 'UPDATE');

    // A new draft does not borrow the saved rule's link.
    const fresh = await f.call('POST', '/api/integrations/preview-draft', { rule: draftOf(ids), jiraKey: 'TEST-1' });
    assert.equal(fresh.json().action, 'SKIP');
    assert.match(fresh.json().reasons.join(' '), /already linked under another integration \(rule-1\)/);

    assert.deepEqual(tableRows(f.db), before, 'no row changes, not even the link baselines');
    assert.deepEqual(f.db.getIntegration('rule-1'), saved, 'the saved rule is unchanged');
  } finally {
    await f.close();
  }
});

test('POST /api/integrations/preview-draft validates the body, the connections and the record', async t => {
  const f = await createFixture();
  try {
    const notFound = Object.assign(new Error('nope'), { response: { status: 404 } });
    mockDraftClients(t, f, { jira: readOnlyClient({ getIssue: async () => { throw notFound; } }) });
    const ids = addConnections(f.db);
    const draft = draftOf(ids);
    const post = (payload: unknown) => f.call('POST', '/api/integrations/preview-draft', payload);

    const invalid = await post({ rule: { ...draft, jiraProjectKey: '' }, jiraKey: 'TEST-1' });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error, 'Invalid request body');
    assert.ok(invalid.json().details.fields['rule.jiraProjectKey'], 'details name the rule field');
    assert.equal((await post({ rule: draft })).statusCode, 400, 'a record is required');
    assert.equal((await post({ rule: draft, jiraKey: 'TEST-1', freshTicketId: 42 })).statusCode, 400, 'only one record');
    assert.equal((await post({ jiraKey: 'TEST-1' })).statusCode, 400, 'the rule is required');

    const unassigned = await post({ rule: { ...draft, freshConnectionId: '' }, jiraKey: 'TEST-1' });
    assert.equal(unassigned.statusCode, 400);
    assert.equal(unassigned.json().error, 'Select a Jira and a Freshworks connection to preview the rule');
    const wrongType = await post({ rule: { ...draft, jiraConnectionId: ids.freshConnectionId }, jiraKey: 'TEST-1' });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(wrongType.json().error, 'jiraConnectionId does not refer to a Jira connection');
    assert.equal((await post({ rule: { ...draft, freshConnectionId: 'missing' }, jiraKey: 'TEST-1' })).statusCode, 400);

    assert.equal((await post({ rule: { ...draft, direction: 'FRESH_TO_JIRA' }, jiraKey: 'TEST-1' })).statusCode, 400);
    assert.equal((await post({ rule: { ...draft, direction: 'JIRA_TO_FRESH' }, freshTicketId: 42 })).statusCode, 400);
    const project = await post({ rule: draft, jiraKey: 'OTHER-1' });
    assert.equal(project.statusCode, 400);
    assert.match(project.json().error, /does not belong to project TEST/);

    const missing = await post({ rule: draft, jiraKey: 'TEST-9' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, 'Jira issue TEST-9 not found');
  } finally {
    await f.close();
  }
});

test('both preview routes answer 409 with the fixed reason for a connection that cannot be read', async t => {
  const f = await createFixture();
  try {
    const getIssue = t.mock.method(JiraClient.prototype, 'getIssue', async () => issue);
    const getTicket = t.mock.method(FreshClient.prototype, 'getTicket', async () => ticket);
    const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
    breakConnection(f.db, ids.jiraConnectionId);
    for (const [url, payload] of [['/api/integrations/rule-1/preview', { jiraKey: 'TEST-1' }],
      ['/api/integrations/preview-draft', { rule: draftOf(ids), jiraKey: 'TEST-1' }]] as const) {
      const res = await f.call('POST', url, payload);
      assert.equal(res.statusCode, 409, url);
      assert.match(res.json().error, /^Jira connection "Jira" \(.+\) cannot be read: its stored configuration is not valid/);
      assert.doesNotMatch(res.body, /SECRET/);
    }
    assert.equal(getIssue.mock.callCount() + getTicket.mock.callCount(), 0, 'no provider call');
  } finally {
    await f.close();
  }
});

test('POST /api/jira/jql/test scopes the JQL like polling and reports invalid JQL as an answer', async t => {
  const f = await createFixture();
  try {
    const ids = addConnections(f.db);
    const sent: string[] = [];
    let failure: unknown = null;
    t.mock.method(JiraClient.prototype, 'countIssues', async (jql: string) => { sent.push(jql); if (failure) throw failure; return 12; });
    const search = t.mock.method(JiraClient.prototype, 'searchIssues', async (jql: string) => {
      sent.push(jql);
      if (failure) throw failure;
      return { total: 0, issues: ['TEST-1', 'TEST-2', 'TEST-3', 'TEST-4', 'TEST-5', 'TEST-6'].map(key => ({ key })) };
    });
    const post = (payload: object) => f.call('POST', '/api/jira/jql/test', { connectionId: ids.jiraConnectionId, ...payload });
    setMaintenancePaused(f.db, true); // read-only, so not held by the pause

    const ok = await post({ jql: 'status = Open ORDER BY created DESC', projectKey: 'TEST', issueType: 'Task' });
    assert.equal(ok.statusCode, 200);
    const scoped = 'project = "TEST" AND issuetype = "Task" AND (status = Open)';
    assert.deepEqual(ok.json(), { valid: true, jql: scoped, count: 12, sampleKeys: ['TEST-1', 'TEST-2', 'TEST-3', 'TEST-4', 'TEST-5'], error: null });
    assert.deepEqual(sent, [scoped, scoped]);
    assert.deepEqual(search.mock.calls[0].arguments, [scoped, 0, 5, ['summary'], undefined, false]);

    assert.equal((await post({ jql: 'summary ~ "order by x"' })).json().jql, '(summary ~ "order by x")', 'a quoted ORDER BY stays');
    assert.equal((await post({ jql: 'labels = a order by rank', projectKey: 'TEST' })).json().jql, 'project = "TEST" AND (labels = a)');
    // Only an ORDER BY selects nothing: the scope alone would count the whole project, so nothing is sent.
    const sentBefore = sent.length;
    const orderOnly = await post({ jql: 'ORDER BY created DESC', projectKey: 'TEST', issueType: 'Task' });
    assert.equal(orderOnly.statusCode, 200);
    const { error: orderOnlyError, ...orderOnlyRest } = orderOnly.json() as { error: string };
    assert.deepEqual(orderOnlyRest, { valid: false, jql: '', count: null, sampleKeys: [] });
    assert.match(orderOnlyError, /only an ORDER BY clause/);
    assert.equal(sent.length, sentBefore);

    failure = Object.assign(new Error('Request failed with status code 400'),
      { response: { status: 400, data: { errorMessages: ["Error in the JQL Query: Expecting operator but got 'Open'."] } } });
    const invalid = await post({ jql: 'status Open', projectKey: 'TEST' });
    assert.equal(invalid.statusCode, 200);
    assert.equal(invalid.json().valid, false);
    assert.equal(invalid.json().count, null);
    assert.deepEqual(invalid.json().sampleKeys, []);
    assert.equal(invalid.json().jql, 'project = "TEST" AND (status Open)');
    assert.match(invalid.json().error, /HTTP 400 .*Error in the JQL Query/);

    failure = Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, data: {} } });
    const denied = await post({ jql: 'status = Open', projectKey: 'TEST' });
    assert.equal(denied.statusCode, 500, 'a bad token is not invalid JQL');
    assert.ok(denied.json().error);
    assert.equal(denied.json().valid, undefined);
  } finally {
    await f.close();
  }
});

test('POST /api/jira/jql/test validates the connection', async t => {
  const f = await createFixture();
  try {
    const ids = addConnections(f.db);
    const count = t.mock.method(JiraClient.prototype, 'countIssues', async () => 0);
    t.mock.method(JiraClient.prototype, 'searchIssues', async () => ({ total: 0, issues: [] }));
    assert.equal((await f.call('POST', '/api/jira/jql/test', { jql: 'status = Open' })).statusCode, 400);
    assert.equal((await f.call('POST', '/api/jira/jql/test', { connectionId: ids.jiraConnectionId, jql: ' ' })).statusCode, 400);
    const wrongType = await f.call('POST', '/api/jira/jql/test', { connectionId: ids.freshConnectionId, jql: 'status = Open' });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(wrongType.json().error, 'connectionId does not refer to a Jira connection');

    breakConnection(f.db, ids.jiraConnectionId);
    const unreadable = await f.call('POST', '/api/jira/jql/test', { connectionId: ids.jiraConnectionId, jql: 'status = Open' });
    assert.equal(unreadable.statusCode, 409);
    assert.match(unreadable.json().error, /cannot be read: its stored configuration is not valid/);
    assert.doesNotMatch(unreadable.body, /SECRET/);
    assert.equal(count.mock.callCount(), 0, 'no provider call');

    // An unreadable connection of the other type is not a Jira connection (400, its reason is not given).
    breakConnection(f.db, ids.freshConnectionId);
    const otherType = await f.call('POST', '/api/jira/jql/test', { connectionId: ids.freshConnectionId, jql: 'status = Open' });
    assert.equal(otherType.statusCode, 400);
    assert.equal(otherType.json().error, 'connectionId does not refer to a Jira connection');
  } finally {
    await f.close();
  }
});

test('GET /api/jira/createmeta returns the create fields of the issue type with required and hasDefaultValue', async t => {
  const f = await createFixture();
  try {
    const ids = addConnections(f.db);
    const project = t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ issueTypes: [{ id: '10001', name: 'Task' }] }));
    const original = JiraClient.prototype.getCreateMetaFields;
    const urls: string[] = [];
    t.mock.method(JiraClient.prototype, 'getCreateMetaFields', async function (this: any, key: string, id: string) {
      this.client = { get: async (url: string) => {
        urls.push(url);
        return { data: { isLast: true, values: [
          { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false, schema: { type: 'string', system: 'summary' } },
          { fieldId: 'reporter', name: 'Reporter', required: true, hasDefaultValue: true, schema: { type: 'user', system: 'reporter' } },
          { fieldId: 'customfield_10050', name: 'Site', required: false, schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
            allowedValues: [{ id: '1', value: 'Kyiv' }, { id: '2', value: 'Lviv', disabled: true }, { id: '3', value: ' Kyiv ' }, { id: '4', name: 'Odesa' }] }
        ] } };
      } };
      return original.call(this, key, id);
    });
    const get = (query: string) => f.call('GET', `/api/jira/createmeta?connectionId=${ids.jiraConnectionId}&${query}`);

    const res = await get('projectKey=TEST&issueType=task');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(urls, ['/rest/api/3/issue/createmeta/TEST/issuetypes/10001'], 'the issue type is resolved by name, case-insensitive');
    assert.equal(res.json().issueTypeId, '10001');
    assert.deepEqual(res.json().fields.map((field: any) => [field.fieldId, field.required, field.hasDefaultValue]),
      [['summary', true, false], ['reporter', true, true], ['customfield_10050', false, false]]);
    assert.equal(res.json().fields[2].schema.type, 'option');
    assert.ok(res.json().fields.every((field: any) => !('allowedValues' in field)), 'allowed values are dropped');
    // Only their labels are kept, for the value mapping pickers: enabled ones, each once (JFSHD-117).
    assert.deepEqual(res.json().fields.map((field: any) => field.options), [undefined, undefined, ['Kyiv', 'Odesa']]);
    assert.equal(res.json().truncated, false);

    const unknown = await get('projectKey=TEST&issueType=Epic');
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error, 'Issue type "Epic" is not available in project TEST');
    assert.equal((await get('issueType=Task')).statusCode, 400);
    assert.equal((await get('projectKey=TEST')).statusCode, 400);
    assert.equal((await f.call('GET', '/api/jira/createmeta?projectKey=TEST&issueType=Task')).statusCode, 400);
    assert.equal((await f.call('GET', `/api/jira/createmeta?connectionId=${ids.freshConnectionId}&projectKey=TEST&issueType=Task`)).statusCode, 400);

    breakConnection(f.db, ids.jiraConnectionId);
    const calls = project.mock.callCount();
    const unreadable = await get('projectKey=TEST&issueType=Task');
    assert.equal(unreadable.statusCode, 409);
    assert.match(unreadable.json().error, /^Jira connection "Jira" \(.+\) cannot be read: its stored configuration is not valid/);
    assert.doesNotMatch(unreadable.body, /SECRET/);
    assert.equal(project.mock.callCount(), calls, 'no provider call');

    // An unreadable Freshworks connection: 409 on the Freshworks metadata, 400 where a Jira connection is expected.
    breakConnection(f.db, ids.freshConnectionId);
    const fields = t.mock.method(FreshClient.prototype, 'getTicketFields', async () => []);
    const fresh = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
    assert.equal(fresh.statusCode, 409);
    assert.match(fresh.json().error, /^Freshworks connection "Freshworks" \(.+\) cannot be read: its stored configuration is not valid/);
    assert.doesNotMatch(fresh.body, /SECRET/);
    assert.equal(fields.mock.callCount(), 0, 'no provider call');
    const otherType = await f.call('GET', `/api/jira/createmeta?connectionId=${ids.freshConnectionId}&projectKey=TEST&issueType=Task`);
    assert.equal(otherType.statusCode, 400);
    assert.equal(otherType.json().error, 'connectionId does not refer to a Jira connection');
  } finally {
    await f.close();
  }
});

test('GET /api/jira/createmeta says when the page cap cut the fields', async t => {
  const f = await createFixture();
  try {
    const ids = addConnections(f.db);
    t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ issueTypes: [{ id: '10001', name: 'Task' }] }));
    t.mock.method(JiraClient.prototype, 'getCreateMetaFields', async () => ({ truncated: true,
      items: [{ fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false }] }));
    const res = await f.call('GET', `/api/jira/createmeta?connectionId=${ids.jiraConnectionId}&projectKey=TEST&issueType=Task`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { issueTypeId: '10001', truncated: true, fields: [{ fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false }] });
  } finally {
    await f.close();
  }
});
