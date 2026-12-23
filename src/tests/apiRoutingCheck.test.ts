import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections, addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule, RoutingCheckResult } from '../types/index.js';

/** POST /api/integrations/routing-check (JFSHD-168). */

const TOKEN = 'routing-check-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const URL = '/api/integrations/routing-check';

function baseRule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false }, fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, createdAt: '', updatedAt: '',
    ...over
  };
}

/** A rule as the wizard posts it: no id for a new one. */
const draftOf = (over: Partial<IntegrationRule> = {}) => {
  const { id: _id, ...rule } = baseRule('unused', over);
  return over.id ? { ...rule, id: over.id } : rule;
};

const issue = { id: '1', key: 'TEST-1', fields: { project: { key: 'TEST' }, issuetype: { name: 'Task' }, summary: 'Printer broken',
  description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'High' } } };
const ticket = { id: 42, subject: 'VPN down', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, type: 'Incident' };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

type Reads = Record<string, (...args: any[]) => any>;

async function fixture(t: TestContext) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService);
  const migrationEngine = new MigrationEngine(db, syncEngine, new RateLimitPause());
  const app = Fastify();
  t.after(async () => {
    await migrationEngine.stop();
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });

  // Clients by connection, read-only: any method outside the reads is a write, recorded and thrown.
  const reads: { jira: Reads; fresh: Reads } = {
    jira: { getIssue: async () => structuredClone(issue), matchIssueJqls: async (_id: string, jqls: string[]) => jqls.map(() => true) },
    fresh: { getTicket: async () => structuredClone(ticket), getWorkspaces: async () => ({ items: [], truncated: false }) }
  };
  const writes: string[] = [];
  const asked: string[] = [];
  const client = (connectionId: string, methods: Reads): any => new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return (...args: unknown[]) => {
        if (!methods[prop]) {
          writes.push(`${connectionId}.${prop}`);
          throw new Error(`Routing check attempted a write: ${prop}`);
        }
        asked.push(`${connectionId} ${prop}`);
        return methods[prop](...args);
      };
    }
  });
  t.mock.method(syncEngine, 'jiraClientFor', (id: string) => client(id, reads.jira));
  t.mock.method(syncEngine, 'freshClientFor', (id: string) => client(id, reads.fresh));

  const rateLimitPause = new RateLimitPause();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine, rateLimitPause });
  await app.ready();
  const post = (payload: unknown, headers: Record<string, string> = admin) => app.inject({ method: 'POST', url: URL, headers, payload: payload as object });
  const check = async (payload: unknown): Promise<RoutingCheckResult> => {
    const response = await post(payload);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(writes, [], 'no write client is called');
    return response.json();
  };
  return { app, db, reads, writes, asked, post, check, rateLimitPause };
}

/** Every row of every table of the database. */
function allRows(db: AppDatabase) {
  const sqlite = (db as any).db;
  const tables: string[] = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row: { name: string }) => row.name);
  for (const table of ['integrations', 'integration_revisions', 'sync_links', 'sync_logs', 'creation_intents', 'queue_jobs', 'ignored_records', 'admin_audit_logs']) {
    assert.ok(tables.includes(table), `${table} is compared`);
  }
  return Object.fromEntries(tables.map(table => [table, sqlite.prepare(`SELECT * FROM "${table}"`).all()]));
}

const verdict = (result: RoutingCheckResult) => result.rules.map(rule => [rule.integrationId, rule.outcome, rule.enabled, rule.draft]);

test('a new draft is checked beside the saved rules, and an edited draft stands in for its saved rule', async t => {
  const f = await fixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('saved'));
  const before = allRows(f.db);
  const target = { connectionId: ids.jiraConnectionId, jiraKey: 'TEST-1' };

  const added = await f.check({ ...target, rule: draftOf({ ...ids, name: 'New draft' }) });
  assert.deepEqual(verdict(added), [[null, 'MATCH', true, true], ['saved', 'MATCH', true, false]]);
  assert.equal(added.overlap, true);
  f.rateLimitPause.pause(ids.freshConnectionId, 600);
  for (const row of (await f.check({ ...target, rule: draftOf({ ...ids, name: 'New draft' }) })).rules) {
    assert.match(row.blockers.join(), /^The provider rate limit pauses connection/, 'the route passes the rate limits on');
  }
  for (const row of added.rules) assert.deepEqual(row.steps, [{ check: 'ROUTING', result: 'PASSED', text: 'Matches project TEST, type Task' }]);

  // The edited rule replaces the saved one with its id: one row, judged on the unsaved values.
  const edited = await f.check({ ...target, rule: { ...draftOf({ id: 'saved', ...ids }), name: 'Edited', jiraIssueType: 'Bug' } });
  assert.deepEqual(verdict(edited), [['saved', 'NO_MATCH', true, true]]);
  assert.equal(edited.rules[0].name, 'Edited');
  assert.match(edited.rules[0].steps[0].text, /^Issue type 'Task' does not match rule configured type 'Bug'$/);
  assert.equal(edited.overlap, false);

  // A disabled draft is listed, matches and does not count as an overlap.
  const off = await f.check({ ...target, rule: draftOf({ ...ids, enabled: false }) });
  assert.deepEqual(verdict(off), [['saved', 'MATCH', true, false], [null, 'MATCH', false, true]]);
  assert.equal(off.overlap, false);
  assert.deepEqual(allRows(f.db), before, 'nothing is saved');

  // The edited rule keeps its link, also when the draft carries no connection ids (they stay the stored ones).
  f.db.saveSyncLink({ id: 'l', integrationId: 'saved', jiraIssueId: '1', jiraIssueKey: 'TEST-1', freshTicketId: 42, ...ids, lastSyncedAt: '' });
  const linked = await f.check({ ...target, rule: { ...draftOf({ id: 'saved' }), jiraIssueType: 'Bug' } });
  assert.deepEqual(verdict(linked), [['saved', 'LINKED', true, true]]);
  assert.equal(linked.rules[0].hold, null);
  assert.equal(linked.overlap, false);
});

test("a draft that uses another site's connection is refused", async t => {
  const f = await fixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('saved'));
  const farJira = addJiraConnection(f.db, { name: 'Far Jira', config: { baseUrl: 'https://far.atlassian.net' } });
  const farFresh = addFreshConnection(f.db, { name: 'Far Fresh', config: { domain: 'far.freshservice.com' } });
  const before = allRows(f.db);

  for (const [record, rule, product] of [
    [{ connectionId: ids.jiraConnectionId, jiraKey: 'TEST-1' }, draftOf({ ...ids, jiraConnectionId: farJira }), 'Jira'],
    [{ connectionId: ids.freshConnectionId, freshTicketId: 42 }, draftOf({ ...ids, freshConnectionId: farFresh }), 'Freshworks'],
    [{ connectionId: ids.jiraConnectionId, jiraKey: 'TEST-1' }, draftOf({ ...ids, id: 'saved', jiraConnectionId: farJira }), 'Jira']
  ] as const) {
    const response = await f.post({ ...record, rule });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error, `The draft does not use this ${product} connection or another one to the same site`);
  }
  assert.deepEqual(allRows(f.db), before, 'nothing is saved');
  assert.deepEqual(f.writes, []);
});

test('the request is validated before anything is read', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const connectionId = ids.jiraConnectionId;
  const before = allRows(f.db);
  const refused = async (payload: unknown, status = 400) => {
    const response = await f.post(payload);
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };

  assert.equal((await refused({ connectionId, jiraKey: 'TEST-1', freshTicketId: 42 })).error, 'Invalid request body');
  assert.equal((await refused({ connectionId })).error, 'Invalid request body');
  assert.equal((await refused({ connectionId, jiraKey: 'not a key' })).error, 'Invalid request body');
  const missing = await refused({ jiraKey: 'TEST-1' });
  assert.ok(missing.details.fields.connectionId, JSON.stringify(missing));
  const invalid = await refused({ connectionId, jiraKey: 'TEST-1', rule: { ...draftOf(ids), jiraProjectKey: '' } });
  assert.ok(invalid.details.fields['rule.jiraProjectKey'], 'details name the rule field');

  assert.equal((await refused({ connectionId: ids.freshConnectionId, jiraKey: 'TEST-1' })).error, 'connectionId does not refer to a Jira connection');
  assert.equal((await refused({ connectionId: ids.jiraConnectionId, freshTicketId: 42 })).error, 'connectionId does not refer to a Freshworks connection');
  assert.equal((await refused({ connectionId: 'gone', jiraKey: 'TEST-1' })).error, 'connectionId does not refer to a Jira connection');
  assert.equal((await refused({ connectionId, jiraKey: 'TEST-1', rule: draftOf({ ...ids, jiraConnectionId: ids.freshConnectionId }) })).error,
    'jiraConnectionId does not refer to a Jira connection');
  assert.equal((await refused({ connectionId, jiraKey: 'TEST-1', rule: draftOf({ ...ids, freshConnectionId: 'gone' }) })).error,
    'freshConnectionId does not refer to a Freshworks connection');

  assert.deepEqual(f.asked, [], 'no provider call');
  assert.deepEqual(allRows(f.db), before);
});

test('a record that cannot be read ends the check: 404, 409 or 500', async t => {
  const f = await fixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
  const jira = { connectionId: ids.jiraConnectionId, jiraKey: 'TEST-9' };
  const fresh = { connectionId: ids.freshConnectionId, freshTicketId: 42 };
  const before = allRows(f.db);
  const answer = async (payload: unknown, status: number, error: string | RegExp) => {
    const response = await f.post(payload);
    assert.equal(response.statusCode, status, response.body);
    if (typeof error === 'string') assert.equal(response.json().error, error);
    else assert.match(response.json().error, error);
  };

  const reads = { ...f.reads.jira };
  f.reads.jira.getIssue = async () => { throw httpError(404); };
  await answer(jira, 404, 'Jira issue TEST-9 not found');
  f.reads.jira.getIssue = async () => { throw new Error('boom'); };
  await answer(jira, 500, /boom/);
  Object.assign(f.reads.jira, reads);

  f.reads.fresh.getTicket = async () => { throw httpError(404); };
  await answer(fresh, 404, 'Freshworks ticket 42 not found');
  f.reads.fresh.getTicket = async () => ({ ...ticket, deleted: true });
  await answer(fresh, 404, 'Freshworks ticket 42 not found');
  assert.deepEqual(allRows(f.db), before);

  f.rateLimitPause.pause(ids.jiraConnectionId, 600);
  const calls = f.asked.length;
  const paused = await f.post(jira);
  assert.equal(paused.statusCode, 409, paused.body);
  assert.match(paused.json().error, /^The Jira site is rate limited until /);
  assert.ok(Date.parse(paused.json().pausedUntil) > Date.now());
  assert.equal(f.asked.length, calls, 'a paused site is not asked');

  (f.db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(ids.jiraConnectionId);
  const asked = f.asked.length;
  const damaged = allRows(f.db);
  await answer(jira, 409, /^Jira connection "Jira" \(.+\) cannot be read: its stored configuration is not valid/);
  assert.equal(f.asked.length, asked, 'no provider call');
  assert.deepEqual(allRows(f.db), damaged);
  assert.deepEqual(f.writes, []);
});

test('the check needs a token, runs while sync is paused, writes nothing and is not audited', async t => {
  const f = await fixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('rule-1', { filterJiraJql: 'priority = High' }));
  saveConnectedIntegration(f.db, baseRule('rule-2'), ids);
  setMaintenancePaused(f.db, true);
  const before = allRows(f.db);
  assert.deepEqual(before.admin_audit_logs, []);

  for (const headers of [{}, { authorization: 'Bearer wrong' }] as Record<string, string>[]) {
    const response = await f.post({ connectionId: ids.jiraConnectionId, jiraKey: 'TEST-1' }, headers);
    assert.equal(response.statusCode, 401);
  }
  assert.deepEqual(f.asked, []);

  const jira = await f.check({ connectionId: ids.jiraConnectionId, jiraKey: 'TEST-1' });
  assert.equal(jira.maintenancePaused, true);
  assert.equal(jira.overlap, true);
  assert.deepEqual(jira.rules.map(rule => [rule.integrationId, rule.outcome, rule.enabled]), [['rule-1', 'MATCH', true], ['rule-2', 'MATCH', true]]);
  assert.deepEqual(jira.record, { system: 'jira', id: 'TEST-1', requestedId: 'TEST-1', title: 'Printer broken', connection: { id: ids.jiraConnectionId, name: 'Jira' } });
  const fresh = await f.check({ connectionId: ids.freshConnectionId, freshTicketId: '42', rule: draftOf(ids) });
  assert.equal(fresh.record.id, '42');
  assert.equal(fresh.rules.length, 3);

  assert.deepEqual(allRows(f.db), before, 'no table changes, the audit log included');
});
