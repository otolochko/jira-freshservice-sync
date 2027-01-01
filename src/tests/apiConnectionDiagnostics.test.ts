import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { ConnectionDiagnostics, FreshConfig, IntegrationRule, JiraConfig } from '../types/index.js';

/** POST /api/connections/:id/diagnostics (JFSHD-187). */

const TOKEN = 'diagnostics-token';
const admin = { authorization: `Bearer ${TOKEN}` };

const rule: IntegrationRule = {
  id: 'rule-1', name: 'Rule one', enabled: true, jiraProjectKey: 'PROJ', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false },
  subtaskSync: { enabled: false }, fieldMappings: [], syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false,
  createdAt: '', updatedAt: ''
};

async function fixture(t: TestContext) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const rateLimitPause = new RateLimitPause();
  const syncEngine = new SyncEngine(db, alertService, rateLimitPause);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService, syncEngine, rateLimitPause });
  await app.ready();

  const ids = {
    jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://jira.invalid' } }),
    freshConnectionId: addFreshConnection(db, { config: { domain: 'fresh.invalid' } })
  };
  saveConnectedIntegration(db, rule, ids);
  const otherJira = addJiraConnection(db, { config: { baseUrl: 'https://other.invalid' } });

  // No request leaves the process: every client the engine hands out answers from here.
  const sent: string[] = [];
  const gate = { hold: Promise.resolve() };
  const answer = async (config: InternalAxiosRequestConfig) => {
    sent.push(`${config.method!.toUpperCase()} ${config.url}`);
    await gate.hold;
    return { data: [], status: 200, statusText: 'OK', headers: {}, config };
  };
  const jiraClientFor = syncEngine.jiraClientFor.bind(syncEngine);
  const freshClientFor = syncEngine.freshClientFor.bind(syncEngine);
  const offline = <T>(client: T): T => { (client as any).client.defaults.adapter = answer; return client; };
  t.mock.method(syncEngine, 'jiraClientFor', (id: string, config: JiraConfig) => offline(jiraClientFor(id, config)));
  t.mock.method(syncEngine, 'freshClientFor', (id: string, config: FreshConfig) => offline(freshClientFor(id, config)));

  const post = (id: string, payload?: unknown, headers: Record<string, string> = admin) =>
    app.inject({ method: 'POST', url: `/api/connections/${id}/diagnostics`, headers, ...(payload !== undefined && { payload: payload as object }) });
  const sqlite = (db as any).db;
  return { app, db, sqlite, ids, otherJira, sent, gate, post };
}

/** Every row of every table of the database. */
function allRows(sqlite: any) {
  const tables: string[] = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row: { name: string }) => row.name);
  for (const table of ['connections', 'integrations', 'sync_links', 'sync_logs', 'queue_jobs', 'admin_audit_logs']) assert.ok(tables.includes(table), table);
  return Object.fromEntries(tables.map(table => [table, sqlite.prepare(`SELECT * FROM "${table}"`).all()]));
}

test('the route answers 200 with and without a body, writes no row and is not audited', async t => {
  const f = await fixture(t);
  const before = allRows(f.sqlite);
  const context = async (id: string, payload?: unknown) => {
    const response = await f.post(id, payload);
    assert.equal(response.statusCode, 200, response.body);
    const result: ConnectionDiagnostics = response.json();
    assert.ok(result.checks.length > 5);
    return result.context;
  };
  const none = { integrationId: null, integrationName: null, projectKey: null, issueType: null, workspaceId: null };
  assert.deepEqual(await context(f.ids.jiraConnectionId), none);
  assert.deepEqual(await context(f.ids.jiraConnectionId, {}), none);
  assert.deepEqual(await context(f.ids.jiraConnectionId, { projectKey: 'Ab_1' }), { ...none, projectKey: 'Ab_1' });
  assert.deepEqual(await context(f.ids.jiraConnectionId, { integrationId: 'rule-1' }),
    { ...none, integrationId: 'rule-1', integrationName: 'Rule one', projectKey: 'PROJ', issueType: 'Task' });
  assert.deepEqual(await context(f.ids.freshConnectionId, { integrationId: 'rule-1' }), { ...none, integrationId: 'rule-1', integrationName: 'Rule one' });
  assert.ok(f.sent.every(request => request.startsWith('GET ') || request === 'POST /rest/api/3/search/jql'));
  assert.deepEqual(allRows(f.sqlite), before);
});

test('it needs authentication, and a run that cannot start sends nothing', async t => {
  const f = await fixture(t);
  const jira = f.ids.jiraConnectionId;
  assert.equal((await f.post(jira, {}, {})).statusCode, 401);
  const refused = async (status: number, id: string, payload?: unknown, message?: RegExp) => {
    const response = await f.post(id, payload);
    assert.equal(response.statusCode, status, response.body);
    if (message) assert.match(response.json().error, message);
    return response;
  };
  await refused(400, jira, { integrationId: 'rule-1', projectKey: 'PROJ' });
  await refused(400, jira, { projectKey: 'PROJ-1' });
  await refused(400, jira, { projectKey: '../x' });
  await refused(400, jira, { integrationId: '' });
  await refused(400, jira, { path: '/x' });
  await refused(400, f.ids.freshConnectionId, { projectKey: 'PROJ' }, /Jira connections only/);
  await refused(400, f.otherJira, { integrationId: 'rule-1' }, /does not use this Jira connection/);
  await refused(404, 'no-such-connection', {}, /Connection not found/);
  await refused(404, jira, { integrationId: 'no-such-rule' }, /Integration not found/);

  f.sqlite.prepare("UPDATE integrations SET status_mappings = '{SECRET-RULE' WHERE id = 'rule-1'").run();
  const rowError = await refused(409, jira, { integrationId: 'rule-1' });
  assert.deepEqual(rowError.json(), { error: 'Integration rule-1 has invalid configuration' });

  f.sqlite.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(jira);
  const unreadable = await refused(409, jira, {}, /^Jira connection "Jira" \(.+\) cannot be read: its stored configuration is not valid/);
  assert.doesNotMatch(unreadable.body, /SECRET/);
  assert.deepEqual(f.sent, []);
});

test('one run per connection at a time', async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.gate.hold = new Promise<void>(resolve => { release = resolve; });
  const first = f.post(f.ids.jiraConnectionId, {}).then(response => response);
  while (!f.sent.length) await new Promise(resolve => setImmediate(resolve));
  const second = await f.post(f.ids.jiraConnectionId, {});
  assert.equal(second.statusCode, 409);
  assert.deepEqual(second.json(), { error: 'Diagnostics of this connection are already running' });
  const other = f.post(f.otherJira, {}).then(response => response);
  release();
  assert.deepEqual([(await first).statusCode, (await other).statusCode], [200, 200]);
  assert.equal((await f.post(f.ids.jiraConnectionId, {})).statusCode, 200);
});

test('a 429 pauses the site like the sync does, so the next run sends nothing', async t => {
  const f = await fixture(t);
  f.gate.hold = Promise.reject(new AxiosError('limited', 'ERR_BAD_REQUEST', undefined, undefined, { status: 429, headers: { 'retry-after': '120' } } as any));
  f.gate.hold.catch(() => {}); // awaited only once the first request is sent
  const run = async (): Promise<ConnectionDiagnostics> => (await f.post(f.ids.jiraConnectionId, {})).json();
  const first = await run();
  assert.ok(first.pausedUntil);
  assert.equal(f.sent.length, 1);
  assert.equal((await run()).pausedUntil, first.pausedUntil);
  assert.equal(f.sent.length, 1);
});
