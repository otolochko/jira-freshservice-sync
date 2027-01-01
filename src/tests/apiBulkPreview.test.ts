import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { addConnections, saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule } from '../types/index.js';

/** The two bulk preview routes (JFSHD-157): validation, statuses, saved rules and drafts, rate limits. */

const TOKEN = 'bulk-preview-token';
const RECORDS = '/api/integrations/preview-bulk/records';
const PREVIEW = '/api/integrations/preview-bulk';

const baseRule = (id: string, over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id, name: `Rule ${id}`, enabled: true, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false },
  subtaskSync: { enabled: false }, fieldMappings: [], syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false,
  createdAt: '', updatedAt: '', ...over
});

/** A rule as the wizard posts it: no id for a new one. */
const draftOf = (over: Partial<IntegrationRule> = {}) => {
  const { id: _id, ...rule } = baseRule('unused', over);
  return over.id ? { ...rule, id: over.id } : rule;
};

const issue = { id: '1', key: 'TEST-1', fields: { project: { key: 'TEST' }, issuetype: { name: 'Task' }, summary: 'Printer broken',
  description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'High' } } };
const ticket = { id: 42, subject: 'VPN down', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, type: 'Incident' };

async function createFixture(t: any, jira: Record<string, any> = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';

  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const clock = { now: Date.parse('2026-12-26T10:00:00Z') };
  const rateLimitPause = new RateLimitPause(() => clock.now);
  const syncEngine = new SyncEngine(db, alertService, rateLimitPause);
  const migrationEngine = new MigrationEngine(db, syncEngine, rateLimitPause);
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine, rateLimitPause });
  await app.ready();
  t.after(async () => {
    await migrationEngine.stop();
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });

  // Saved rules and drafts both get these clients, which can only read.
  const clientsFor = (jiraConnectionId: string, freshConnectionId: string) => ({
    jiraClient: { getIssue: async (key: string) => ({ ...issue, id: key.split('-')[1], key }), matchesIssueJql: async () => true, getEditMeta: async () => ({}),
      getCreateFieldMeta: async () => undefined, searchIssues: async () => ({ total: 1, issues: [issue], isLast: true }), ...jira },
    freshClient: { getTicket: async () => ticket, filterTickets: async () => ({ tickets: [ticket], pageSize: 100 }) },
    jiraConnectionId, freshConnectionId
  }) as any;
  t.mock.method(syncEngine, 'clientsForConnections', clientsFor);
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${TOKEN}` }, payload: payload as object });
  return { db, post, rateLimitPause, clock };
}

test('both routes validate the body', async t => {
  const f = await createFixture(t);
  saveConnectedIntegration(f.db, baseRule('rule-1'));
  const rows = { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', records: ['TEST-1'] };
  const listing = { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', source: 'LINKED' };
  for (const [url, payload] of [
    [RECORDS, { ...listing, rule: draftOf() }], [RECORDS, { ...listing, integrationId: undefined }], [RECORDS, { ...listing, limit: 0 }],
    [RECORDS, { ...listing, limit: 201 }], [RECORDS, { ...listing, direction: 'BIDIRECTIONAL' }], [RECORDS, { ...listing, source: 'ALL' }],
    [RECORDS, { ...listing, query: 'labels = a' }],
    [PREVIEW, { ...rows, rule: draftOf() }], [PREVIEW, { ...rows, integrationId: undefined }], [PREVIEW, { ...rows, records: [] }],
    [PREVIEW, { ...rows, records: Array.from({ length: 11 }, (_, i) => `TEST-${i + 1}`) }], [PREVIEW, { ...rows, records: ['42'] }],
    [PREVIEW, { ...rows, records: [42] }], [PREVIEW, { ...rows, direction: 'FRESH_TO_JIRA' }],
    [PREVIEW, { ...rows, direction: 'FRESH_TO_JIRA', records: [0] }]
  ] as const) {
    const res = await f.post(url, payload);
    assert.equal(res.statusCode, 400, `${url} ${JSON.stringify(payload)}`);
    assert.equal(res.json().error, 'Invalid request body');
  }
  assert.deepEqual((await f.post(PREVIEW, { ...rows, records: ['42'] })).json().details.fields.records, ['records must be Jira issue keys']);
  assert.equal((await f.post(PREVIEW, { ...rows, records: Array.from({ length: 10 }, (_, i) => `TEST-${i + 1}`) })).statusCode, 200);
  assert.equal((await f.post(RECORDS, { ...listing, limit: 200 })).statusCode, 200);
});

test('both routes answer 404, 400 and 409 as the single preview does', async t => {
  const f = await createFixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('jira-only', { direction: 'JIRA_TO_FRESH' }));
  f.db.saveIntegration(baseRule('unassigned', { jiraConnectionId: null, freshConnectionId: null }));
  const both = async (rule: Record<string, unknown>, direction = 'JIRA_TO_FRESH') => {
    const answers = [await f.post(RECORDS, { ...rule, direction, source: 'LINKED' }),
      await f.post(PREVIEW, { ...rule, direction, records: [direction === 'JIRA_TO_FRESH' ? 'TEST-1' : 42] })];
    assert.equal(answers[0].statusCode, answers[1].statusCode);
    assert.equal(answers[0].body, answers[1].body);
    return [answers[0].statusCode, answers[0].json().error];
  };
  assert.deepEqual(await both({ integrationId: 'missing' }), [404, 'Integration not found']);
  assert.deepEqual(await both({ integrationId: 'unassigned' }), [400, 'Integration has no Jira and Freshworks connections assigned']);
  assert.deepEqual(await both({ integrationId: 'jira-only' }, 'FRESH_TO_JIRA'), [400, 'Integration does not permit the requested sync direction']);
  assert.deepEqual(await both({ rule: draftOf({ ...ids, freshConnectionId: '' }) }), [400, 'Select a Jira and a Freshworks connection to preview the rule']);
  assert.deepEqual(await both({ rule: draftOf({ ...ids, jiraConnectionId: ids.freshConnectionId }) }),
    [400, 'jiraConnectionId does not refer to a Jira connection']);
});

test('both routes answer 409 with the fixed reason for a connection that cannot be read', async t => {
  const f = await createFixture(t);
  t.mock.restoreAll(); // the real client lookup, which reads the stored connection
  const getIssue = t.mock.method(JiraClient.prototype, 'getIssue', async () => issue);
  const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
  (f.db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(ids.jiraConnectionId);
  for (const rule of [{ integrationId: 'rule-1' }, { rule: draftOf(ids) }]) {
    for (const [url, payload] of [[RECORDS, { ...rule, direction: 'JIRA_TO_FRESH', source: 'QUERY' }],
      [PREVIEW, { ...rule, direction: 'JIRA_TO_FRESH', records: ['TEST-1'] }]] as const) {
      const res = await f.post(url, payload);
      assert.equal(res.statusCode, 409, url);
      assert.match(res.json().error, /^Jira connection "Jira" \(.+\) cannot be read: its stored configuration is not valid/);
      assert.doesNotMatch(res.body, /SECRET/);
    }
  }
  assert.equal(getIssue.mock.callCount(), 0, 'no provider call');
});

test('a saved rule lists and previews its records', async t => {
  const f = await createFixture(t);
  const ids = saveConnectedIntegration(f.db, baseRule('rule-1'));
  f.db.saveSyncLink({ id: 'l1', integrationId: 'rule-1', jiraIssueId: '1', jiraIssueKey: 'TEST-1', freshTicketId: 42, ...ids } as any);
  const listed = await f.post(RECORDS, { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', source: 'LINKED' });
  assert.deepEqual(listed.json(), { records: [{ id: 'TEST-1' }], total: 1, complete: true });
  const searched = await f.post(RECORDS, { integrationId: 'rule-1', direction: 'FRESH_TO_JIRA', source: 'QUERY', query: 'status:2' });
  assert.deepEqual(searched.json(), { records: [{ id: '42', title: 'VPN down' }], total: 1, complete: true });

  const res = await f.post(PREVIEW, { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', records: ['TEST-1', 'TEST-2'] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().stopped, null);
  assert.deepEqual(res.json().rows.map((row: any) => [row.id, row.action, row.target]), [['TEST-1', 'UPDATE', '42'], ['TEST-2', 'CREATE', null]]);
  const numbers = await f.post(PREVIEW, { integrationId: 'rule-1', direction: 'FRESH_TO_JIRA', records: [42, '42'] });
  assert.deepEqual(numbers.json().rows.map((row: any) => [row.id, row.action]), [['42', 'UPDATE'], ['42', 'UPDATE']]);
});

test('a draft previews without being saved, and a draft of a saved rule sees its links', async t => {
  const f = await createFixture(t);
  const ids = addConnections(f.db);
  const listing = { direction: 'JIRA_TO_FRESH', source: 'LINKED' };
  const rows = { direction: 'JIRA_TO_FRESH', records: ['TEST-1'] };
  assert.equal((await f.post(PREVIEW, { rule: draftOf(ids), ...rows })).json().rows[0].action, 'CREATE');
  assert.deepEqual((await f.post(RECORDS, { rule: draftOf(ids), ...listing })).json(), { records: [], total: 0, complete: true });
  assert.deepEqual(f.db.getAllIntegrations(), []);

  saveConnectedIntegration(f.db, baseRule('rule-1'), ids);
  f.db.saveSyncLink({ id: 'l1', integrationId: 'rule-1', jiraIssueId: '1', jiraIssueKey: 'TEST-1', freshTicketId: 42, ...ids } as any);
  const saved = f.db.getIntegration('rule-1');
  const edited = { ...draftOf({ id: 'rule-1', ...ids }), name: 'Edited' };
  assert.equal((await f.post(PREVIEW, { rule: edited, ...rows })).json().rows[0].action, 'UPDATE');
  assert.deepEqual((await f.post(RECORDS, { rule: edited, ...listing })).json().records, [{ id: 'TEST-1' }]);
  // A new draft does not borrow the saved rule's link.
  assert.equal((await f.post(PREVIEW, { rule: draftOf(ids), ...rows })).json().rows[0].action, 'SKIP');
  assert.deepEqual(f.db.getIntegration('rule-1'), saved);
});

test('a 429 stops the batch and then the listing until the pause ends', async t => {
  const limited = () => { throw Object.assign(new Error('HTTP 429'), { response: { status: 429, headers: { 'retry-after': '120' } } }); };
  const f = await createFixture(t, { getIssue: async () => limited(), searchIssues: async () => limited() });
  saveConnectedIntegration(f.db, baseRule('rule-1'));
  const listing = { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', source: 'QUERY' };
  const res = await f.post(PREVIEW, { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', records: ['TEST-1'] });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().rows, []);
  assert.match(res.json().stopped.reason, /^The Jira and Freshworks sites are rate limited until /);

  f.clock.now += 1000; // a new pause would end later
  const listed = await f.post(RECORDS, listing);
  assert.equal(listed.statusCode, 429);
  assert.match(listed.json().error, /^The Jira site is rate limited until /);
  assert.equal(listed.json().pausedUntil, res.json().stopped.pausedUntil);
});

test('a refused query is a 400 with the provider detail, another failure a 500', async t => {
  let status = 400;
  const f = await createFixture(t, { searchIssues: async () => {
    throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { errorMessages: ['bad JQL'] } } });
  } });
  saveConnectedIntegration(f.db, baseRule('rule-1'));
  const listing = { integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', source: 'QUERY', query: 'x y' };
  const bad = await f.post(RECORDS, listing);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /bad JQL/);
  assert.equal(bad.json().field, 'query');
  const own = await f.post(RECORDS, { ...listing, query: undefined });
  assert.deepEqual([own.statusCode, own.json().field], [400, undefined], 'the refused query is the rule\'s own');
  status = 503;
  assert.equal((await f.post(RECORDS, listing)).statusCode, 500);
});
