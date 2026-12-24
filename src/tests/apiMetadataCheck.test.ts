import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, pollJobKey } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';
import { answerFrom, bareRule, freshserviceWorld, jiraWorld } from './helpers/metadataSites.js';
import type { FreshConfig, JiraConfig } from '../types/index.js';

/** GET and POST /api/integrations/:id/metadata-check (JFSHD-161), with the real clients and their HTTP adapter replaced. */

const TOKEN = 'metadata-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const raw = (db: AppDatabase) => (db as any).db;

/** A rule whose one finding is a priority Jira does not have. */
const drifted = { priorityMappings: [{ jiraPriority: 'Blocker', freshPriority: 4 }], freshGroupId: 11 };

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
    jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://jira.example.invalid' } }),
    freshConnectionId: addFreshConnection(db, { config: { domain: 'fresh.example.invalid' } })
  };
  db.saveIntegration(bareRule({ ...ids, ...drifted }));

  // No request leaves the process: every client the engine hands out answers from here.
  const sent: string[] = [];
  const world = { ...jiraWorld(), ...freshserviceWorld() };
  const answer = async (config: InternalAxiosRequestConfig) => {
    const url = new URL(axios.getUri({ baseURL: config.baseURL, url: config.url }));
    sent.push(`${config.method!.toUpperCase()} ${url.pathname}`);
    return { data: await answerFrom(world, url.pathname, config.params), status: 200, statusText: 'OK', headers: {}, config };
  };
  const jiraClientFor = syncEngine.jiraClientFor.bind(syncEngine);
  const freshClientFor = syncEngine.freshClientFor.bind(syncEngine);
  const offline = <T>(client: T): T => { (client as any).client.defaults.adapter = answer; return client; };
  t.mock.method(syncEngine, 'jiraClientFor', (id: string, config: JiraConfig) => offline(jiraClientFor(id, config)));
  t.mock.method(syncEngine, 'freshClientFor', (id: string, config: FreshConfig) => offline(freshClientFor(id, config)));

  const get = (url: string, headers: Record<string, string> = admin) => app.inject({ method: 'GET', url, headers });
  const read = (id: string, headers?: Record<string, string>) => get(`/api/integrations/${id}/metadata-check`, headers);
  const check = (id: string, headers: Record<string, string> = admin) => app.inject({ method: 'POST', url: `/api/integrations/${id}/metadata-check`, headers });
  return { db, ids, sent, get, read, check };
}

test('GET before any check, then POST and GET of the stored result', async t => {
  const f = await fixture(t);
  const before = await f.read('rule-1');
  assert.equal(before.statusCode, 200);
  assert.deepEqual(before.json(), { check: null, current: false, running: false });
  assert.deepEqual(f.sent, []);

  const posted = await f.check('rule-1');
  assert.equal(posted.statusCode, 200, posted.body);
  const result = posted.json();
  assert.deepEqual([result.current, result.running], [true, false]);
  assert.deepEqual(result.check.findings.map((finding: any) => [finding.catalogue, finding.setting, finding.stage]),
    [['jiraPriorities', 'Priority row 1 (Blocker ⟷ 4)', 'priorities']]);
  assert.deepEqual(result.check.catalogues.map((state: any) => [state.catalogue, state.status]),
    [['jiraProject', 'CHECKED'], ['jiraPriorities', 'CHECKED'], ['freshGroups', 'CHECKED']]);
  assert.equal(result.check.requests, f.sent.length);
  assert.deepEqual((await f.read('rule-1')).json(), result);
});

test('the routes need authentication, a known rule and both connections', async t => {
  const f = await fixture(t);
  assert.equal((await f.read('rule-1', {})).statusCode, 401);
  assert.equal((await f.check('rule-1', {})).statusCode, 401);
  for (const response of [await f.read('nothing'), await f.check('nothing')]) {
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { error: 'Integration not found' });
  }
  f.db.saveIntegration(bareRule({ id: 'loose' }));
  const loose = await f.check('loose');
  assert.equal(loose.statusCode, 409);
  assert.deepEqual(loose.json(), { error: 'The rule needs a Jira and a Freshworks connection' });
  assert.deepEqual((await f.read('loose')).json(), { check: null, current: false, running: false });
  assert.deepEqual(f.sent, []);
});

test('a check is audited, only reads the providers and changes nothing but its own result', async t => {
  const f = await fixture(t);
  f.db.saveSyncLink({ id: 'link', integrationId: 'rule-1', jiraIssueId: '1', jiraIssueKey: 'PROJ-1', freshTicketId: 1, lastSyncedAt: '' });
  raw(f.db).prepare("INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, dedup_key) VALUES ('j', 'POLL_SYNC', '{}', 'PENDING', 0, 5, ?)")
    .run(pollJobKey('rule-1', 'JIRA_TO_FRESH', 'PROJ-1'));
  const snapshot = () => ['queue_jobs', 'sync_logs', 'sync_links', 'integration_revisions', 'integrations', 'connections', 'polling_state']
    .map(table => raw(f.db).prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  assert.equal((await f.check('rule-1')).statusCode, 200);
  assert.deepEqual(snapshot(), before);
  assert.ok(f.sent.length && f.sent.every(request => request.startsWith('GET ')));
  await f.read('rule-1');
  const entries = f.db.searchAdminAudit({ limit: 10 }).entries;
  assert.deepEqual(entries.map(entry => [entry.action, entry.resourceType, entry.resourceId, entry.outcome]), [['integration.metadata_check', 'integration', 'rule-1', 200]]);
});

test('health and the Inbox show the findings of an enabled rule, not of a disabled one', async t => {
  const f = await fixture(t);
  f.db.saveIntegration(bareRule({ ...f.ids, ...drifted, id: 'off', name: 'Off', enabled: false }));
  assert.equal((await f.check('off')).json().check.findings.length, 1);
  const metadata = async () => {
    const health = (await f.get('/api/health/details')).json();
    const inbox = (await f.get('/api/inbox')).json();
    return { problems: health.problems.filter((problem: any) => problem.area === 'metadata').map((problem: any) => problem.message),
      counts: [health.inbox.counts.metadata, inbox.counts.metadata], items: inbox.items.metadata };
  };
  assert.deepEqual(await metadata(), { problems: [], counts: [0, 0], items: [] });

  await f.check('rule-1');
  const sent = f.sent.length;
  const { problems, counts, items } = await metadata();
  assert.deepEqual(problems, ['Rule "Rule one": 1 setting names something Jira or Freshworks no longer has']);
  assert.deepEqual(counts, [1, 1]);
  assert.deepEqual(items.map((item: any) => [item.integrationId, item.integrationName, item.findings.length]), [['rule-1', 'Rule one', 1]]);
  assert.equal(f.sent.length, sent, 'health and the Inbox ask no provider');
});
