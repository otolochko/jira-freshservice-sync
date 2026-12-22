import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { RULE_TEMPLATES } from '../services/setup/ruleTemplates.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const TOKEN = 'templates-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture(t: TestContext) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: new AlertService(db) });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
    }
  });
  const call = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: admin, payload: payload as object | undefined });
  return { db, call };
}

test('GET /api/integrations/templates lists the three templates without connection or project data', async t => {
  const f = await fixture(t);
  const res = await f.call('GET', '/api/integrations/templates');
  assert.equal(res.statusCode, 200);
  const { templates } = res.json();
  assert.deepEqual(templates.map((x: any) => x.id), ['itsm-incident', 'service-request', 'bug-escalation']);
  for (const template of templates) {
    for (const key of ['jiraConnectionId', 'freshConnectionId', 'jiraProjectKey', 'name', 'id']) assert.equal(template.rule[key], undefined, key);
  }
});

test('only the Service request template names its products: Freshservice', () => {
  assert.deepEqual(RULE_TEMPLATES.find(x => x.id === 'service-request')?.platforms, ['freshservice']);
  for (const template of RULE_TEMPLATES.filter(x => x.id !== 'service-request')) assert.equal(template.platforms, undefined, template.id);
});

test('every template saves through POST /api/integrations on Freshservice and Freshdesk connections', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  for (const platform of ['freshservice', 'freshdesk'] as const) {
    const freshConnectionId = addFreshConnection(f.db, { config: { platform, domain: `test.${platform}.com` } });
    for (const template of RULE_TEMPLATES.filter(t => !t.platforms || t.platforms.includes(platform))) {
      const payload = { ...template.rule, name: `${platform} ${template.id}`, jiraProjectKey: 'P', jiraIssueType: template.jiraIssueTypeCandidates[0], freshTicketType: template.freshTicketType, jiraConnectionId, freshConnectionId };
      const res = await f.call('POST', '/api/integrations', payload);
      assert.equal(res.statusCode, 200, `${platform} ${template.id}: ${res.body}`);
      const saved = res.json().integration;
      assert.equal(saved.direction, template.rule.direction);
      assert.deepEqual(saved.triggerFilters, template.rule.triggerFilters);
    }
  }
});

function stubProviders(t: TestContext, createMetaPages: any[][], extraFreshFields: any[] = []) {
  const pages: Array<{ startAt: number }> = [];
  t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({
    issueTypes: [{ id: '10001', name: 'Incident' }],
    statuses: [{ statuses: [{ id: '1', name: 'To Do', statusCategory: { name: 'To Do' } }, { id: '2', name: 'Done', statusCategory: { name: 'Done' } }] }],
    priorities: [{ name: 'High' }, { name: 'Low' }]
  }));
  // Stub the HTTP layer so the real pagination loop runs.
  const original = JiraClient.prototype.getCreateMetaFields;
  t.mock.method(JiraClient.prototype, 'getCreateMetaFields', async function (this: any, key: string, id: string) {
    this.client = { get: async (url: string, options: any) => {
      assert.equal(url, `/rest/api/3/issue/createmeta/${key}/issuetypes/${id}`);
      const index = pages.length;
      pages.push({ startAt: options.params.startAt });
      return { data: { values: createMetaPages[index] ?? [], isLast: index === createMetaPages.length - 1 } };
    } };
    return original.call(this, key, id);
  });
  t.mock.method(FreshClient.prototype, 'getTicketFields', async () => [
    { name: 'cf_site', label: 'Site', type: 'custom_text', default: false },
    { name: 'cf_tier', label: 'Tier', type: 'custom_dropdown', default: false, choices: [{ id: 1, value: 'gold' }, { id: 2, value: 'Silver tier' }] },
    ...extraFreshFields
  ]);
  return pages;
}

test('auto-map returns field, status and priority suggestions and paginates createmeta', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const freshConnectionId = addFreshConnection(f.db);
  const pages = stubProviders(t, [
    [{ fieldId: 'customfield_1', name: 'Site', required: false, schema: { type: 'string', custom: 'x:textfield' } }],
    [{ fieldId: 'customfield_2', name: 'Tier', required: false, schema: { type: 'option' }, allowedValues: [{ value: 'Gold' }, { value: 'Silver-tier' }, { value: 'Other' }] }]
  ]);
  const res = await f.call('POST', '/api/integrations/auto-map', { jiraConnectionId, freshConnectionId, jiraProjectKey: 'P', jiraIssueType: 'incident', direction: 'BIDIRECTIONAL' });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(pages.length, 2);
  assert.deepEqual(body.fieldMappings.map((m: any) => [m.jiraField, m.freshField, m.direction]), [['customfield_1', 'cf_site', 'BIDIRECTIONAL'], ['customfield_2', 'cf_tier', 'BIDIRECTIONAL']]);
  assert.deepEqual(body.fieldMappings[1].valueMapping, [{ from: 'Silver-tier', to: 'Silver tier' }]);
  assert.deepEqual(body.statusMappings.map((m: any) => [m.jiraStatus, m.freshStatus, Boolean(m.isCreationDefault)]), [['To Do', '2', true], ['Done', '4', false]]);
  assert.deepEqual(body.priorityMappings.map((m: any) => [m.jiraPriority, m.freshPriority]), [['High', 3], ['Low', 1]]);
  assert.deepEqual(body.skipped.map((s: any) => s.value), ['Other']);
});

test('auto-map suggests a custom Freshworks status whose name matches a Jira status', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const freshConnectionId = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'test.freshdesk.com' } });
  stubProviders(t, [[]], [{ name: 'status', label: 'Status', type: 'default_status', default: true, choices: { 2: ['Open', 'Open'], 4: ['Resolved', 'Resolved'], 6: ['Done', 'Awaiting your Reply'] } }]);
  const res = await f.call('POST', '/api/integrations/auto-map', { jiraConnectionId, freshConnectionId, jiraProjectKey: 'P', jiraIssueType: 'Incident', direction: 'BIDIRECTIONAL' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().statusMappings.map((m: any) => [m.jiraStatus, m.freshStatus, m.reason]), [
    ['To Do', '2', 'Status name "To Do" matches a Freshworks status keyword'],
    ['Done', '6', 'Status name "Done" matches Freshworks status "Done"']
  ]);
});

test('auto-map rejects wrong connection types, bad bodies and unknown issue types', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const freshConnectionId = addFreshConnection(f.db);
  stubProviders(t, [[]]);
  const base = { jiraConnectionId, freshConnectionId, jiraProjectKey: 'P', jiraIssueType: 'Incident', direction: 'BIDIRECTIONAL' };
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, jiraConnectionId: freshConnectionId })).statusCode, 400);
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, freshConnectionId: jiraConnectionId })).statusCode, 400);
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, direction: 'NOPE' })).statusCode, 400);
  const unknown = await f.call('POST', '/api/integrations/auto-map', { ...base, jiraIssueType: 'Epic' });
  assert.equal(unknown.statusCode, 400);
  assert.match(unknown.json().error, /Epic/);
});

test('getCreateMetaFields reads fields or values and stops on an empty page', async () => {
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'x', apiToken: 'x' });
  const calls: number[] = [];
  const responses = [
    { fields: [{ fieldId: 'a', name: 'A', required: true }] },
    { values: [{ fieldId: 'b', name: 'B' }] },
    { values: [] }
  ];
  (jira as any).client = { get: async (_url: string, options: any) => { calls.push(options.params.startAt); return { data: responses[calls.length - 1] }; } };
  const { items: fields, truncated } = await jira.getCreateMetaFields('P', '1');
  assert.deepEqual(calls, [0, 1, 2]);
  assert.deepEqual(fields.map(field => [field.fieldId, field.required]), [['a', true], ['b', false]]);
  assert.equal(truncated, false);
});

test('getCreateMetaFields says the fields are cut only when the page cap stops the read', async () => {
  const read = async (page: (n: number) => Record<string, unknown>) => {
    const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'x', apiToken: 'x' });
    let calls = 0;
    (jira as any).client = { get: async () => {
      calls++;
      return { data: { values: Array.from({ length: 200 }, (_, i) => ({ fieldId: `f${calls}_${i}` })), ...page(calls) } };
    } };
    const { items, truncated } = await jira.getCreateMetaFields('P', '1');
    return [calls, items.length, truncated];
  };
  // Full pages that never say they are the last: the cap stops after 20 requests.
  assert.deepEqual(await read(() => ({})), [20, 4000, true]);
  assert.deepEqual(await read(n => ({ isLast: n === 3 })), [3, 600, false]);
  assert.deepEqual(await read(n => ({ isLast: n === 20 })), [20, 4000, false], 'the last page is the last one the cap allows');
  assert.deepEqual(await read(() => ({ total: 400 })), [2, 400, false]);
  assert.deepEqual(await read(() => ({ total: 4000 })), [20, 4000, false]);
});
