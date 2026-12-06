import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections } from './helpers/connections.js';

const TOKEN = 'transfer-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: {} as AlertService, syncEngine: {} as SyncEngine
  });
  await app.ready();
  return {
    app, db,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const richRules = [
  {
    name: 'Service Desk / Incidents', jiraProjectKey: 'SD', jiraIssueType: 'Bug', freshTicketType: 'Incident',
    freshDepartmentId: 7, freshGroupId: 9, direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
    workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00', resyncChecks: true, pollingIntervalSeconds: 300,
    linkedSweep: { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: false, closedIntervalMinutes: 4320 },
    syncComments: false, syncAttachments: true, syncOnlyPublicAttachments: true, syncInternalNotes: false, syncInlineImages: false,
    pairingCommentEnabled: false, technicalSignaturesEnabled: false, jiraCustomFieldForTicketId: 'customfield_10185', freshCustomFieldForIssueKey: 'cf_issue_key',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2, direction: 'BIDIRECTIONAL', isCreationDefault: true }, { jiraStatus: 'Closed', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: 3, direction: 'JIRA_TO_FRESH' }],
    userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', jiraEmail: 'a@example.com', freshUserId: 42, freshName: 'Alice' }], fallbackFreshUserId: 5 },
    issueLinking: { syncRemoteLinks: false, jiraCustomFieldForFreshLink: 'customfield_1' },
    subtaskSync: { enabled: true, jiraSubtaskTypeName: 'Subtask', direction: 'JIRA_TO_FRESH' },
    fieldMappings: [{ id: 'm1', jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'a', to: 'b' }], syncOnCreate: true, syncOnUpdate: false, emptyFallback: 'n/a' }],
    triggerFilters: { jiraFilters: { all: [{ field: 'labels', operator: 'CONTAINS', value: 'sync' }], newItems: [] }, freshFilters: [{ field: 'tags', operator: 'EQUALS', value: 'x' }] },
    filterJiraJql: 'labels = sync',
    freshResolveFields: [{ field: 'resolution_notes', value: 'Resolved in Jira {{jiraKey}}' }], freshBypassMandatoryOnResolve: true,
    jiraTransitionFields: [{ jiraStatus: 'Completed', field: 'resolution', value: 'As Design' }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress', 'In Review'] }],
    freshClosedStatuses: [6, 9000],
    titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' },
    commentHeaderTemplates: { freshNote: '{{author}} ({{timestamp}}):', jiraComment: false },
    labelTagFilter: { mode: 'ALLOW', patterns: ['sync-*'] }
  },
  { name: 'Second', jiraProjectKey: 'OPS', jiraIssueType: 'Task', enabled: true }
];

async function seed(f: Fixture) {
  const connections = addConnections(f.db);
  for (const payload of richRules) {
    const res = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...payload, ...connections } });
    assert.equal(res.statusCode, 200, res.body);
  }
  return f.db.getAllIntegrations();
}
const strip = (r: any) => { const { id: _id, createdAt: _c, updatedAt: _u, enabled: _e, jiraConnectionId: _j, freshConnectionId: _f, ...rest } = r; return rest; };
const envelope = (integrations: unknown[]) => ({ format: 'jira-fresh-sync-hub/integrations', version: 1, integrations });
const minimal = { name: 'Min', jiraProjectKey: 'MIN', jiraIssueType: 'Task' };
const importPost = (f: Fixture, payload: unknown) => f.app.inject({ method: 'POST', url: '/api/integrations/import', headers: admin, payload: payload as any });

test('export then import into a fresh database round-trips rules as new disabled integrations', async () => {
  const a = await fixture(); const b = await fixture();
  try {
    const originals = await seed(a);
    const res = await a.app.inject({ url: '/api/integrations/export', headers: admin });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-disposition']), /^attachment; filename="sync-hub-integrations-\d{4}-\d{2}-\d{2}\.json"$/);
    const file = res.json();
    assert.equal(file.integrations.find((r: any) => r.name === richRules[0].name).technicalSignaturesEnabled, false);
    const exported = file.integrations.find((r: any) => r.name === richRules[0].name);
    assert.deepEqual(exported.freshResolveFields, richRules[0].freshResolveFields);
    assert.equal(exported.freshBypassMandatoryOnResolve, true);
    for (const key of ['jiraTransitionFields', 'jiraTransitionPaths', 'freshClosedStatuses', 'titleTemplates', 'commentHeaderTemplates', 'labelTagFilter'] as const) assert.deepEqual(exported[key], richRules[0][key], key);
    assert.deepEqual(Object.keys(file).slice(0, 3), ['format', 'version', 'exportedAt']);
    const imported = await importPost(b, file);
    assert.equal(imported.statusCode, 200, imported.body);
    assert.equal(imported.json().count, 2);
    const stored = b.db.getAllIntegrations();
    assert.equal(stored.length, 2);
    for (const original of originals) {
      const copy = stored.find(r => r.name === original.name)!;
      assert.deepEqual(strip(copy), strip(original));
      if (original.name === richRules[0].name) {
        assert.deepEqual(copy.freshResolveFields, richRules[0].freshResolveFields);
        assert.equal(copy.freshBypassMandatoryOnResolve, true);
        for (const key of ['jiraTransitionFields', 'jiraTransitionPaths', 'freshClosedStatuses', 'titleTemplates', 'commentHeaderTemplates', 'labelTagFilter'] as const) assert.deepEqual(copy[key], richRules[0][key], key);
      }
      assert.equal(copy.enabled, false);
      // Connections belong to an instance: an imported rule starts unassigned.
      assert.ok(original.jiraConnectionId && original.freshConnectionId);
      assert.equal(copy.jiraConnectionId, null);
      assert.equal(copy.freshConnectionId, null);
      assert.notEqual(copy.id, original.id);
      assert.ok(copy.createdAt && copy.updatedAt);
    }
  } finally { await a.close(); await b.close(); }
});

test('export never contains id or timestamps, and an empty database exports an empty list', async () => {
  const f = await fixture();
  try {
    const empty = await f.app.inject({ url: '/api/integrations/export', headers: admin });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json().integrations, []);
    await seed(f);
    const res = await f.app.inject({ url: '/api/integrations/export', headers: admin });
    for (const rule of res.json().integrations) {
      for (const key of ['id', 'createdAt', 'updatedAt', 'jiraConnectionId', 'freshConnectionId', 'group']) assert.ok(!(key in rule), key);
    }
  } finally { await f.close(); }
});

test('single export returns one rule with a slugged filename; unknown id is 404; /export is not shadowed by /:id', async () => {
  const f = await fixture();
  try {
    const [first] = await seed(f);
    const res = await f.app.inject({ url: `/api/integrations/${first.id}/export`, headers: admin });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-disposition']), /^attachment; filename="sync-hub-integration-service-desk-incidents-\d{4}-\d{2}-\d{2}\.json"$/);
    assert.equal(res.json().integrations.length, 1);
    assert.equal(res.json().integrations[0].name, first.name);
    const missing = await f.app.inject({ url: '/api/integrations/nope/export', headers: admin });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: 'Integration not found' });
    const all = await f.app.inject({ url: '/api/integrations/export', headers: admin });
    assert.equal(all.json().integrations.length, 2);
    const slugless = f.db.getAllIntegrations()[1];
    f.db.saveIntegration({ ...slugless, name: '!!!' });
    const fallback = await f.app.inject({ url: `/api/integrations/${slugless.id}/export`, headers: admin });
    assert.match(String(fallback.headers['content-disposition']), /sync-hub-integration-rule-/);
    f.db.saveIntegration({ ...slugless, name: 'A'.repeat(100) });
    const long = await f.app.inject({ url: `/api/integrations/${slugless.id}/export`, headers: admin });
    assert.ok(String(long.headers['content-disposition']).includes(`integration-${'a'.repeat(60)}-`));
  } finally { await f.close(); }
});

test('import rejects malformed files and creates nothing', async () => {
  const f = await fixture();
  try {
    const bad: Array<[string, unknown, RegExp]> = [
      ['wrong format', { ...envelope([minimal]), format: 'other' }, /format/],
      ['version 2', { ...envelope([minimal]), version: 2 }, /Unsupported integration export version 2/],
      ['missing integrations', { format: 'jira-fresh-sync-hub/integrations', version: 1 }, /non-empty array/],
      ['empty integrations', envelope([]), /non-empty array/],
      ['too many', envelope(Array.from({ length: 201 }, () => minimal)), /At most 200/],
      ['bad item names index', envelope([minimal, minimal, { name: 'x', secretish: 'SENSITIVE-VALUE' }]), /index 2.*jiraProjectKey/],
      ['non-object body', [1, 2], /JSON object/]
    ];
    for (const [label, payload, pattern] of bad) {
      const res = await importPost(f, payload);
      assert.equal(res.statusCode, 400, label);
      assert.match(res.json().error, pattern, label);
      assert.ok(!res.body.includes('SENSITIVE-VALUE'), label);
      assert.equal(f.db.getAllIntegrations().length, 0, label);
    }
    const text = await f.app.inject({ method: 'POST', url: '/api/integrations/import', headers: { ...admin, 'content-type': 'application/json' }, payload: '"just a string"' });
    assert.equal(text.statusCode, 400);
    assert.equal(f.db.getAllIntegrations().length, 0);
  } finally { await f.close(); }
});

test('import ignores id, timestamps, enabled and the legacy group label and applies POST defaults', async () => {
  const f = await fixture();
  try {
    const res = await importPost(f, envelope([{ ...minimal, id: 'chosen-id', enabled: true, group: '/Old', jiraConnectionId: 'foreign', freshConnectionId: 'foreign', createdAt: '2001-01-01T00:00:00.000Z', updatedAt: '2001-01-01T00:00:00.000Z' }]));
    assert.equal(res.statusCode, 200, res.body);
    const [rule] = res.json().integrations;
    assert.notEqual(rule.id, 'chosen-id');
    assert.equal(rule.enabled, false);
    assert.ok(rule.createdAt > '2020');
    assert.equal(rule.direction, 'BIDIRECTIONAL');
    assert.equal(rule.technicalSignaturesEnabled, true);
    assert.equal('group' in rule, false);
    assert.equal(rule.statusMappings.length, 3);
    assert.equal(f.db.getIntegration('chosen-id'), null);
    const stored = f.db.getIntegration(rule.id);
    assert.ok(stored);
    assert.equal(stored.enabled, false);
    assert.equal('group' in stored, false);
  } finally { await f.close(); }
});

test('import and create silently drop the removed transformType and filterFreshCondition properties', async () => {
  const f = await fixture();
  try {
    const legacy = {
      ...minimal, filterFreshCondition: 'tag:sync',
      fieldMappings: [{ jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL', transformType: 'ADF_TO_HTML' }]
    };
    const imported = await importPost(f, envelope([legacy]));
    assert.equal(imported.statusCode, 200, imported.body);
    const created = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...legacy, enabled: false } });
    assert.equal(created.statusCode, 200, created.body);
    for (const rule of f.db.getAllIntegrations() as any[]) {
      assert.equal('filterFreshCondition' in rule, false);
      assert.equal(rule.fieldMappings.length, 1);
      assert.equal('transformType' in rule.fieldMappings[0], false);
    }
    assert.equal(f.db.getAllIntegrations().length, 2);
  } finally { await f.close(); }
});

test('POST /api/integrations accepts and drops the legacy group label', async () => {
  const f = await fixture();
  try {
    const res = await f.app.inject({
      method: 'POST',
      url: '/api/integrations',
      headers: admin,
      payload: { ...minimal, enabled: false, group: '/Old' },
    });
    assert.equal(res.statusCode, 200, res.body);
    const { integration } = res.json();
    assert.equal('group' in integration, false);

    const stored = f.db.getIntegration(integration.id);
    assert.ok(stored);
    assert.equal('group' in stored, false);
  } finally { await f.close(); }
});

test('all transfer routes require the management token', async () => {
  const f = await fixture();
  try {
    const [first] = await seed(f);
    for (const [method, url] of [['GET', '/api/integrations/export'], ['GET', `/api/integrations/${first.id}/export`], ['POST', '/api/integrations/import']] as const) {
      const res = await f.app.inject({ method, url, payload: method === 'POST' ? envelope([minimal]) : undefined });
      assert.equal(res.statusCode, 401, url);
    }
    assert.equal(f.db.getAllIntegrations().length, 2);
  } finally { await f.close(); }
});

test('export and import carry the operating schedule time zone, working days and holiday dates (JFSHD-112)', async () => {
  const a = await fixture(); const b = await fixture();
  try {
    const schedule = { scheduleTimezone: 'Europe/Kyiv', workingDays: [0, 1, 2, 3, 4], holidayDates: ['2026-12-25', '2027-01-01'] };
    const created = await a.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { ...minimal, enabled: false, workingHoursFrom: '09:00', workingHoursTo: '18:00', ...schedule } });
    assert.equal(created.statusCode, 200, created.body);
    await a.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...minimal, name: 'Plain', enabled: false } });
    const file = (await a.app.inject({ url: '/api/integrations/export', headers: admin })).json();
    const exported = file.integrations.find((r: any) => r.name === minimal.name);
    for (const [key, value] of Object.entries(schedule)) assert.deepEqual(exported[key], value, key);
    const plain = file.integrations.find((r: any) => r.name === 'Plain');
    for (const key of Object.keys(schedule)) assert.equal(plain[key], undefined, key);

    const imported = await importPost(b, file);
    assert.equal(imported.statusCode, 200, imported.body);
    const copy = b.db.getAllIntegrations().find(r => r.name === minimal.name)!;
    for (const [key, value] of Object.entries(schedule)) assert.deepEqual((copy as any)[key], value, key);
    const plainCopy = b.db.getAllIntegrations().find(r => r.name === 'Plain')!;
    for (const key of Object.keys(schedule)) assert.equal((plainCopy as any)[key], undefined, key);
  } finally { await a.close(); await b.close(); }
});

test('import refuses an invalid operating schedule and creates nothing (JFSHD-112)', async () => {
  const f = await fixture();
  try {
    for (const [item, pattern] of [
      [{ scheduleTimezone: 'Bogus/Zone' }, /index 0\) is invalid at scheduleTimezone/],
      [{ workingDays: [7] }, /index 0\) is invalid at workingDays\.0/],
      [{ holidayDates: ['2026-02-30'] }, /index 0\) is invalid at holidayDates\.0/]
    ] as const) {
      const res = await importPost(f, envelope([{ ...minimal, ...item }]));
      assert.equal(res.statusCode, 400, JSON.stringify(item));
      assert.match(res.json().error, pattern);
      assert.equal(f.db.getAllIntegrations().length, 0);
    }
  } finally { await f.close(); }
});
