import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, DEFAULT_LINKED_SWEEP, LegacyLinkConflictError, type RevisionContext } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationApplyResponse, IntegrationRule } from '../types/index.js';
import { addConnections, addFreshConnection, addJiraConnection } from './helpers/connections.js';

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
    freshDepartmentId: 7, freshGroupId: 9, freshWorkspaceId: 3, direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
    workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00', resyncChecks: true, pollingIntervalSeconds: 300,
    linkedSweep: { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: false, closedIntervalMinutes: 4320 },
    syncComments: false, syncAttachments: true, syncOnlyPublicAttachments: true, syncInternalNotes: false, syncInlineImages: false,
    pairingCommentEnabled: false, technicalSignaturesEnabled: false, jiraCustomFieldForTicketId: 'customfield_10185', freshCustomFieldForIssueKey: 'cf_issue_key',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2, direction: 'BIDIRECTIONAL', isCreationDefault: true }, { jiraStatus: 'Closed', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: 3, direction: 'JIRA_TO_FRESH' }],
    userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', jiraEmail: 'a@example.com', freshUserId: 42, freshName: 'Alice' }], fallbackFreshUserId: 5 },
    issueLinking: { syncRemoteLinks: false, jiraCustomFieldForFreshLink: 'customfield_1' },
    subtaskSync: { enabled: true, jiraSubtaskTypeName: 'Subtask', direction: 'JIRA_TO_FRESH' },
    fieldMappings: [{ id: 'm1', jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'a', to: 'b' }], syncOnCreate: true, syncOnUpdate: false, emptyFallback: 'n/a',
      condition: { jiraFilters: [{ field: 'issuetype', operator: 'EQUALS', value: 'Bug' }, { match: 'ANY', conditions: [{ field: 'labels', operator: 'IS_NOT_EMPTY', value: '' }] }], freshFilters: [{ field: 'type', operator: 'IN', value: 'Incident, Problem' }] } }],
    triggerFilters: { jiraFilters: { all: [{ field: 'labels', operator: 'CONTAINS', value: 'sync' }], newItems: [] }, freshFilters: [{ field: 'tags', operator: 'EQUALS', value: 'x' }] },
    filterJiraJql: 'labels = sync',
    freshResolveFields: [{ field: 'resolution_notes', value: 'Resolved in Jira {{jiraKey}}' }], freshBypassMandatoryOnResolve: true,
    jiraTransitionFields: [{ jiraStatus: 'Completed', field: 'resolution', value: 'As Design' }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress', 'In Review'] }],
    freshClosedStatuses: [6, 9000],
    onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Closed', freshStatus: 5, addNote: true }, onCommentDelete: 'MARK_DELETED',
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
    assert.deepEqual(exported.fieldMappings, richRules[0].fieldMappings);
    assert.equal(exported.freshWorkspaceId, 3);
    for (const key of ['jiraTransitionFields', 'jiraTransitionPaths', 'freshClosedStatuses', 'titleTemplates', 'commentHeaderTemplates', 'labelTagFilter', 'onRemoteDelete', 'remoteDeleteClose', 'onCommentDelete'] as const) assert.deepEqual(exported[key], richRules[0][key], key);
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
        assert.deepEqual(copy.fieldMappings, richRules[0].fieldMappings);
        assert.equal(copy.freshWorkspaceId, 3);
        for (const key of ['jiraTransitionFields', 'jiraTransitionPaths', 'freshClosedStatuses', 'titleTemplates', 'commentHeaderTemplates', 'labelTagFilter', 'onRemoteDelete', 'remoteDeleteClose', 'onCommentDelete'] as const) assert.deepEqual(copy[key], richRules[0][key], key);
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
    // By name: the seeded rules list newest first by created_at (whole seconds), so their order is not fixed.
    const first = (await seed(f)).find(rule => rule.name === richRules[0].name)!;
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

test('a field mapping condition that nothing would check, or on the title or description, is refused by save, import and apply (JFSHD-95)', async () => {
  const f = await fixture();
  try {
    const node = { field: 'issuetype', operator: 'EQUALS', value: 'Bug' };
    const mapping = { jiraField: 'customfield_1', freshField: 'cf_a', direction: 'BIDIRECTIONAL' };
    const refused: Array<[string, Record<string, unknown>, RegExp]> = [
      ['the other direction', { ...mapping, direction: 'JIRA_TO_FRESH', condition: { freshFilters: [node] } }, /freshFilters is never checked: this field mapping does not sync Freshworks to Jira/],
      ['the other direction', { ...mapping, direction: 'FRESH_TO_JIRA', condition: { jiraFilters: [node] } }, /jiraFilters is never checked: this field mapping does not sync Jira to Freshworks/],
      ['the subject', { ...mapping, freshField: 'title', condition: { jiraFilters: [node] } }, /takes no condition/],
      ['the Jira description', { ...mapping, jiraField: 'fields.description', condition: { freshFilters: [node] } }, /takes no condition/],
      ['a misspelt side', { ...mapping, condition: { jira: [node] } }, /condition/],
      ['an empty group', { ...mapping, condition: { jiraFilters: [{ match: 'ANY', conditions: [] }] } }, /condition/],
      ['a third group level', { ...mapping, condition: { jiraFilters: [{ match: 'ALL', conditions: [{ match: 'ANY', conditions: [{ match: 'ALL', conditions: [node] }] }] }] } }, /condition/],
      ['a condition without a field', { ...mapping, condition: { jiraFilters: [{ ...node, field: '' }] } }, /condition/]
    ];
    for (const [name, row, message] of refused) {
      const rule = { ...minimal, fieldMappings: [row] };
      for (const res of [await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: rule }), await importPost(f, envelope([rule])),
        await f.app.inject({ method: 'POST', url: '/api/integrations/apply', headers: admin, payload: envelope([{ ...rule, slug: 'min' }]) })]) {
        assert.equal(res.statusCode, 400, `${name}: ${res.body}`);
        assert.match(res.body, message, name);
      }
    }
    assert.equal(f.db.getAllIntegrations().length, 0);
    // The description as a source, and empty lists, are fine.
    for (const row of [{ jiraField: 'description', freshField: 'cf_a', direction: 'BIDIRECTIONAL', condition: { jiraFilters: [node] } }, { ...mapping, direction: 'JIRA_TO_FRESH', condition: { jiraFilters: [node], freshFilters: [] } }]) {
      const res = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...minimal, enabled: false, fieldMappings: [row] } });
      assert.equal(res.statusCode, 200, res.body);
    }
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

// --- Config as code: rule slugs, connection names in the export and declarative apply (JFSHD-165) ---

const SLUG_MESSAGE = 'slug takes 1 to 64 lowercase letters, digits and hyphens, and starts and ends with a letter or digit';
const rawDb = (f: Fixture) => (f.db as any).db as Database.Database;
const savePost = (f: Fixture, payload: Record<string, unknown>) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
const applyPost = (f: Fixture, payload: unknown, dryRun = false) =>
  f.app.inject({ method: 'POST', url: `/api/integrations/apply${dryRun ? '/dry-run' : ''}`, headers: admin, payload: payload as any });
/** Rules and revisions stored, counted without parsing a rule (a test may corrupt one). */
const storedCounts = (f: Fixture) => rawDb(f).prepare(
  'SELECT (SELECT COUNT(*) FROM integrations) AS rules, (SELECT COUNT(*) FROM integration_revisions) AS revisions').get() as { rules: number; revisions: number };
const ruleBySlug = (f: Fixture, slug: string) => f.db.getIntegration(f.db.findIntegrationBySlug(slug)!.id)!;

/**
 * Posts the file to the dry run and to the apply: both answer the same 409 that reports every rule of the file, the
 * `refused` ones (slug → error) with their error, and nothing is saved. Returns the apply's body.
 */
async function expectApplyRefused(f: Fixture, file: { integrations: unknown[] }, refused: Record<string, string | RegExp>): Promise<IntegrationApplyResponse> {
  const before = storedCounts(f);
  const bodies: IntegrationApplyResponse[] = [];
  for (const dryRun of [true, false]) {
    const res = await applyPost(f, file, dryRun);
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as IntegrationApplyResponse;
    assert.deepEqual([body.dryRun, body.applied], [dryRun, false]);
    assert.equal(body.error, `${Object.keys(refused).length} of ${file.integrations.length} integration rules cannot be applied; nothing was saved`);
    assert.equal(body.results.length, file.integrations.length, 'every rule of the file is reported');
    for (const result of body.results) {
      const expected = refused[result.slug];
      if (expected === undefined) assert.equal(result.error, undefined, result.slug);
      else if (typeof expected === 'string') assert.equal(result.error, expected, result.slug);
      else assert.match(result.error ?? '', expected, result.slug);
      assert.equal(result.version, undefined, result.slug);
    }
    assert.deepEqual(storedCounts(f), before, 'nothing saved');
    bodies.push(body);
  }
  assert.deepEqual({ ...bodies[0], dryRun: false }, bodies[1], 'the dry run answers what the apply answers');
  return bodies[1];
}

test('export carries the slug and names the assigned connections, never their ids (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db, { name: 'Jira Prod' });
    const freshConnectionId = addFreshConnection(f.db, { name: 'Fresh Prod' });
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'service-desk', jiraConnectionId, freshConnectionId });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().integration.id;
    assert.equal((await savePost(f, { ...minimal, name: 'Loose', enabled: false })).statusCode, 200);

    const res = await f.app.inject({ url: '/api/integrations/export', headers: admin });
    assert.equal(res.statusCode, 200);
    const file = res.json();
    assert.deepEqual([file.format, file.version], ['jira-fresh-sync-hub/integrations', 1]);
    const desk = file.integrations.find((r: any) => r.name === 'Desk');
    assert.deepEqual([desk.slug, desk.jiraConnectionName, desk.freshConnectionName], ['service-desk', 'Jira Prod', 'Fresh Prod']);
    const loose = file.integrations.find((r: any) => r.name === 'Loose');
    for (const key of ['slug', 'jiraConnectionName', 'freshConnectionName']) assert.equal(key in loose, false, key);
    for (const value of [jiraConnectionId, freshConnectionId, id]) assert.ok(!res.body.includes(value), `no id ${value}`);

    const single = await f.app.inject({ url: `/api/integrations/${id}/export`, headers: admin });
    assert.equal(single.statusCode, 200);
    assert.deepEqual(single.json().integrations, [desk]);
  } finally { await f.close(); }
});

test('import keeps a free slug, refuses one a stored rule has (409) or one repeated in the file (400), creating nothing then (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    addJiraConnection(f.db, { name: 'Jira Prod' });
    // Connection names in the file are ignored by import: rules still start unassigned and disabled.
    const res = await importPost(f, envelope([
      { ...minimal, slug: 'min', enabled: true, jiraConnectionName: 'Jira Prod', freshConnectionName: 'Fresh Prod' },
      { ...minimal, name: 'No slug' }, { ...minimal, name: 'Null slug', slug: null }
    ]));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().count, 3);
    const rule = ruleBySlug(f, 'min');
    assert.deepEqual([rule.name, rule.slug, rule.enabled, rule.jiraConnectionId, rule.freshConnectionId], ['Min', 'min', false, null, null]);
    assert.deepEqual(f.db.getAllIntegrations().filter(r => r.slug === undefined).map(r => r.name).sort(), ['No slug', 'Null slug']);
    const before = storedCounts(f);

    const taken = await importPost(f, envelope([{ ...minimal, name: 'Fresh one', slug: 'fresh-one' }, { ...minimal, name: 'Again', slug: 'min' }]));
    assert.equal(taken.statusCode, 409, taken.body);
    assert.deepEqual(taken.json(), { error: 'The slug "min" is already used by the integration rule "Min"; import creates new rules, so apply the file (POST /api/integrations/apply) to update it' });
    assert.equal(f.db.findIntegrationBySlug('fresh-one'), null, 'the free rule of the same file is not created');
    assert.deepEqual(storedCounts(f), before);

    const repeated = await importPost(f, envelope([{ ...minimal, slug: 'a' }, { ...minimal, slug: 'b' }, { ...minimal, slug: 'a' }]));
    assert.equal(repeated.statusCode, 400);
    assert.deepEqual(repeated.json(), { error: 'Integrations #1 and #3 have the same slug "a"' });
    const invalid = await importPost(f, envelope([{ ...minimal, slug: 'Not-Lower' }]));
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error, `Integration #1 (index 0) is invalid at slug: ${SLUG_MESSAGE}`);
    assert.deepEqual(storedCounts(f), before);
  } finally { await f.close(); }
});

test('POST /api/integrations validates the slug, keeps it when absent, clears it with null or a blank string and refuses another rule\'s slug (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const base = { id: 'r1', ...minimal, enabled: false };
    for (const slug of ['Desk', 'DESK', '-desk', 'desk-', 'a'.repeat(65), 'service desk', 'desk_1', 'désk', 'desk.1', 5]) {
      const res = await savePost(f, { ...base, slug });
      assert.equal(res.statusCode, 400, `${slug}: ${res.body}`);
      assert.equal(res.json().error, 'Invalid request body');
      assert.ok(res.json().details.fields.slug, `details name the slug for ${slug}`);
      if (typeof slug === 'string') assert.deepEqual(res.json().details.fields.slug, [SLUG_MESSAGE], String(slug));
    }
    assert.equal(f.db.integrationExists('r1'), false);

    const slugOf = () => f.db.getIntegration('r1')!.slug;
    const lastSummary = () => f.db.getIntegrationRevision('r1', f.db.currentRuleVersion('r1')!)!.summary;
    for (const slug of ['a', '0', 'a'.repeat(64), 'desk-2-b']) {
      const res = await savePost(f, { ...base, slug });
      assert.equal(res.statusCode, 200, `${slug}: ${res.body}`);
      assert.equal(slugOf(), slug);
    }
    assert.equal((await savePost(f, { ...base, slug: '  desk  ' })).statusCode, 200);
    assert.equal(slugOf(), 'desk', 'trimmed, never lowercased');
    assert.equal(lastSummary(), 'Changed: Config slug');
    // Absent keeps the stored slug.
    assert.equal((await savePost(f, { ...base, name: 'Renamed' })).statusCode, 200);
    assert.equal(slugOf(), 'desk');
    // null, an empty and a blank string remove it.
    for (const cleared of [null, '', '   ']) {
      assert.equal((await savePost(f, { ...base, name: 'Renamed', slug: 'desk' })).statusCode, 200);
      assert.equal(slugOf(), 'desk');
      const res = await savePost(f, { ...base, name: 'Renamed', slug: cleared });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(slugOf(), undefined, JSON.stringify(cleared));
      assert.equal('slug' in res.json().integration, false);
    }

    assert.equal((await savePost(f, { ...base, id: 'r2', name: 'Ops', slug: 'ops' })).statusCode, 200);
    const version = f.db.currentRuleVersion('r1');
    const taken = await savePost(f, { ...base, name: 'Changed', slug: 'ops' });
    assert.equal(taken.statusCode, 409);
    assert.deepEqual(taken.json(), { error: 'The slug "ops" is already used by the integration rule "Ops"' });
    assert.deepEqual([f.db.getIntegration('r1')!.name, slugOf(), f.db.currentRuleVersion('r1')], ['Renamed', undefined, version]);
    const newRule = await savePost(f, { ...base, id: 'r3', slug: 'ops' });
    assert.equal(newRule.statusCode, 409);
    assert.equal(f.db.integrationExists('r3'), false);
    // A rule keeps its own slug.
    assert.equal((await savePost(f, { ...base, id: 'r2', name: 'Ops 2', slug: 'ops' })).statusCode, 200);
    assert.equal(f.db.getIntegration('r2')!.slug, 'ops');
  } finally { await f.close(); }
});

test('apply creates the rules of a file disabled, resolves connections by name and records APPLY revisions, after a dry run that planned the same and saved nothing (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const jiraProd = addJiraConnection(f.db, { name: 'Jira Prod' });
    addJiraConnection(f.db, { name: 'Jira Test' });
    addFreshConnection(f.db, { name: 'Fresh Test' });
    const freshProd = addFreshConnection(f.db, { name: 'Fresh Prod' });
    const file = envelope([
      { ...minimal, name: 'Desk', slug: 'desk', enabled: true, jiraConnectionName: 'Jira Prod', freshConnectionName: 'Fresh Prod' },
      // Ids, timestamps and connection ids of a hand-edited file are ignored, as import ignores them.
      { name: 'Ops', slug: 'ops', jiraProjectKey: 'OPS', jiraIssueType: 'Task', id: 'chosen-id', createdAt: '2001-01-01T00:00:00.000Z', jiraConnectionId: jiraProd }
    ]);
    const dry = await applyPost(f, file, true);
    assert.equal(dry.statusCode, 200, dry.body);
    assert.deepEqual(dry.json(), { dryRun: true, applied: false, summary: { create: 2, update: 0, unchanged: 0 }, results: [
      { slug: 'desk', name: 'Desk', action: 'create', integrationId: null, changes: [] },
      { slug: 'ops', name: 'Ops', action: 'create', integrationId: null, changes: [] }
    ] });
    assert.deepEqual(storedCounts(f), { rules: 0, revisions: 0 }, 'a dry run saves nothing');

    const res = await applyPost(f, file);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as IntegrationApplyResponse;
    assert.deepEqual([body.dryRun, body.applied, body.summary], [false, true, { create: 2, update: 0, unchanged: 0 }]);
    // The plan of the dry run, now with the ids of the rules and the revisions they recorded.
    assert.deepEqual(body.results.map(({ integrationId: _id, version: _version, ...rest }) => rest),
      dry.json().results.map(({ integrationId: _id, ...rest }: any) => rest));
    const desk = ruleBySlug(f, 'desk');
    const ops = ruleBySlug(f, 'ops');
    assert.deepEqual(body.results.map(result => [result.integrationId, result.version]), [[desk.id, 1], [ops.id, 1]]);
    // The file's `enabled` is ignored: a new rule starts disabled.
    assert.deepEqual([desk.name, desk.enabled, desk.jiraConnectionId, desk.freshConnectionId], ['Desk', false, jiraProd, freshProd]);
    assert.deepEqual([ops.name, ops.enabled, ops.jiraConnectionId, ops.freshConnectionId], ['Ops', false, null, null]);
    assert.notEqual(ops.id, 'chosen-id');
    assert.ok(ops.createdAt > '2020', ops.createdAt);
    for (const rule of [desk, ops]) {
      const revision = f.db.getIntegrationRevision(rule.id, 1)!;
      assert.deepEqual([revision.kind, revision.actor, revision.summary, revision.note], ['APPLY', 'management-token', 'Applied', null]);
    }
    assert.deepEqual(storedCounts(f), { rules: 2, revisions: 2 });
  } finally { await f.close(); }
});

test('a repeated apply changes nothing; an update keeps the rule\'s id, creation time, on/off state, connections and links and reports its changes (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db, { name: 'Jira Prod' });
    const freshConnectionId = addFreshConnection(f.db, { name: 'Fresh Prod' });
    // A rule the file does not have, and a rule of the same name without a slug: apply neither deletes nor matches them.
    assert.equal((await savePost(f, { id: 'other', ...minimal, name: 'Other', slug: 'other', enabled: false })).statusCode, 200);
    assert.equal((await savePost(f, { id: 'unslugged', ...minimal, name: 'Desk', enabled: false })).statusCode, 200);
    const item = { ...minimal, name: 'Desk', slug: 'desk', jiraConnectionName: 'Jira Prod', freshConnectionName: 'Fresh Prod' };
    const first = await applyPost(f, envelope([item]));
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().results[0].action, 'create');
    const id = f.db.findIntegrationBySlug('desk')!.id;
    assert.ok(!['other', 'unslugged'].includes(id));

    // The same file again: unchanged, no write and no revision.
    rawDb(f).prepare("UPDATE integrations SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(id);
    const updatedAt = f.db.getIntegration(id)!.updatedAt;
    const again = await applyPost(f, envelope([item]));
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json(), { dryRun: false, applied: true, summary: { create: 0, update: 0, unchanged: 1 },
      results: [{ slug: 'desk', name: 'Desk', action: 'unchanged', integrationId: id, changes: [] }] });
    assert.equal(f.db.currentRuleVersion(id), 1);
    assert.equal(f.db.getIntegration(id)!.updatedAt, updatedAt);

    // An operator enables the rule, and it links a pair.
    const enabled = await savePost(f, { ...f.db.getIntegration(id)!, enabled: true });
    assert.equal(enabled.statusCode, 200, enabled.body);
    f.db.saveSyncLink({ id: 'pair', integrationId: id, jiraIssueId: '1', jiraIssueKey: 'MIN-1', freshTicketId: 1, lastSyncedAt: '' });
    const before = f.db.getIntegration(id)!;
    assert.equal(f.db.currentRuleVersion(id), 2);

    // The file says enabled: false; the instance keeps its on/off state.
    const changed = envelope([{ ...item, name: 'Service Desk', syncComments: false, enabled: false }]);
    const expectedChanges = [
      { field: 'name', label: 'Rule name', before: 'Desk', after: 'Service Desk' },
      { field: 'syncComments', label: 'Sync comments', before: true, after: false }
    ];
    const dry = await applyPost(f, changed, true);
    assert.equal(dry.statusCode, 200, dry.body);
    assert.deepEqual(dry.json(), { dryRun: true, applied: false, summary: { create: 0, update: 1, unchanged: 0 },
      results: [{ slug: 'desk', name: 'Service Desk', action: 'update', integrationId: id, changes: expectedChanges }] });
    assert.equal(f.db.currentRuleVersion(id), 2);
    const res = await applyPost(f, changed);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { dryRun: false, applied: true, summary: { create: 0, update: 1, unchanged: 0 },
      results: [{ slug: 'desk', name: 'Service Desk', action: 'update', integrationId: id, changes: expectedChanges, version: 3 }] });
    const after = f.db.getIntegration(id)!;
    assert.deepEqual([after.id, after.createdAt, after.enabled, after.jiraConnectionId, after.freshConnectionId, after.name, after.syncComments, after.slug],
      [id, before.createdAt, true, jiraConnectionId, freshConnectionId, 'Service Desk', false, 'desk']);
    assert.ok(f.db.getSyncLinkByJiraKey(jiraConnectionId, 'MIN-1'), 'the link is kept');
    const revision = f.db.getIntegrationRevision(id, 3)!;
    assert.deepEqual([revision.kind, revision.actor, revision.summary], ['APPLY', 'management-token', 'Applied: Rule name, Sync comments']);

    // A file without connection names keeps the rule's connections.
    const unnamed = await applyPost(f, envelope([{ ...minimal, name: 'Service Desk', slug: 'desk', syncComments: false }]));
    assert.equal(unnamed.statusCode, 200, unnamed.body);
    assert.equal(unnamed.json().results[0].action, 'unchanged');
    assert.deepEqual([f.db.getIntegration(id)!.jiraConnectionId, f.db.getIntegration(id)!.freshConnectionId], [jiraConnectionId, freshConnectionId]);
    // Rules the file does not have are left as they are.
    assert.deepEqual([f.db.getIntegration('other')!.name, f.db.currentRuleVersion('other')], ['Other', 1]);
    assert.deepEqual([f.db.getIntegration('unslugged')!.name, f.db.currentRuleVersion('unslugged')], ['Desk', 1]);
  } finally { await f.close(); }
});

test('apply builds each rule from the file alone: a stored setting the file omits takes its default and is reported as a change (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const ids = addConnections(f.db);
    const created = await savePost(f, { ...minimal, slug: 'desk', ...ids,
      titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}' }, linkedSweep: { activeIntervalMinutes: 5, closedEnabled: false },
      triggerFilters: { jiraFilters: [{ field: 'summary', operator: 'CONTAINS', value: 'urgent' }] },
      workingHoursFrom: '08:00', workingHoursTo: '18:00', pairingCommentEnabled: false, freshClosedStatuses: [6] });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().integration.id;
    const stored = f.db.getIntegration(id)!;
    assert.equal(stored.enabled, true);

    const file = envelope([{ ...minimal, slug: 'desk' }]);
    const dry = await applyPost(f, file, true);
    assert.equal(dry.statusCode, 200, dry.body);
    const [result] = dry.json().results;
    assert.equal(result.action, 'update');
    assert.deepEqual(result.changes.map((change: any) => [change.field, change.label, change.before, change.after]), [
      ['linkedSweep', 'Linked-record sweep', stored.linkedSweep, DEFAULT_LINKED_SWEEP],
      ['workingHoursFrom', 'Working hours from', '08:00', null],
      ['workingHoursTo', 'Working hours to', '18:00', null],
      ['pairingCommentEnabled', 'Pairing comment', false, true],
      ['titleTemplates', 'Title templates', stored.titleTemplates, null],
      ['triggerFilters', 'Trigger filters', stored.triggerFilters, { jiraFilters: [], freshFilters: [] }],
      ['freshClosedStatuses', 'Freshworks closed statuses', [6], []]
    ]);

    const res = await applyPost(f, file);
    assert.equal(res.statusCode, 200, res.body);
    const after = f.db.getIntegration(id)!;
    assert.deepEqual(after.linkedSweep, DEFAULT_LINKED_SWEEP);
    assert.deepEqual(after.triggerFilters, { jiraFilters: [], freshFilters: [] });
    assert.deepEqual(after.freshClosedStatuses, []);
    assert.deepEqual([after.titleTemplates, after.workingHoursFrom, after.workingHoursTo, after.pairingCommentEnabled], [undefined, undefined, undefined, true]);
    // Instance state is not part of the file: the rule stays enabled on its connections.
    assert.deepEqual([after.enabled, after.jiraConnectionId, after.freshConnectionId], [true, ids.jiraConnectionId, ids.freshConnectionId]);
    assert.equal(f.db.getIntegrationRevision(id, 2)!.summary,
      'Applied: Linked-record sweep, Working hours from, Working hours to, Pairing comment, Title templates, Trigger filters, Freshworks closed statuses');
  } finally { await f.close(); }
});

test('an export applied to the instance it came from reports every rule unchanged and saves nothing (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const rules = [
      { ...richRules[0], slug: 'service-desk' },
      { ...richRules[1], slug: 'second' },
      { name: 'Scheduled', slug: 'scheduled', jiraProjectKey: 'SCH', jiraIssueType: 'Task', enabled: false, workingOnWeekends: false,
        workingHoursFrom: '09:00', workingHoursTo: '17:00', scheduleTimezone: 'Europe/Kyiv', workingDays: [5, 1, 2], holidayDates: ['2027-01-01', '2026-12-25'],
        commentHeaderTemplates: { freshNote: false }, jiraUnflaggedCommentVisibility: 'PUBLIC', direction: 'FRESH_TO_JIRA', freshTicketType: 'Service Request' }
    ];
    for (const payload of rules) {
      const res = await savePost(f, { ...payload, ...connections });
      assert.equal(res.statusCode, 200, res.body);
    }
    // A rule without connections exports without connection names.
    assert.equal((await savePost(f, { name: 'Unassigned', slug: 'unassigned', jiraProjectKey: 'UN', jiraIssueType: 'Task', enabled: false })).statusCode, 200);
    rawDb(f).prepare("UPDATE integrations SET updated_at = '2020-01-01 00:00:00'").run();
    const before = { counts: storedCounts(f), rules: f.db.getAllIntegrations() };

    const exported = await f.app.inject({ url: '/api/integrations/export', headers: admin });
    const file = exported.json();
    assert.equal(file.integrations.length, 4);
    for (const dryRun of [true, false]) {
      const res = await applyPost(f, file, dryRun);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().summary, { create: 0, update: 0, unchanged: 4 });
      for (const result of res.json().results) {
        assert.deepEqual([result.action, result.changes], ['unchanged', []], `${result.slug}: ${JSON.stringify(result.changes)}`);
      }
    }
    // The export of one rule is a file apply takes as well.
    const single = await f.app.inject({ url: `/api/integrations/${f.db.findIntegrationBySlug('service-desk')!.id}/export`, headers: admin });
    const one = await applyPost(f, single.json());
    assert.equal(one.statusCode, 200, one.body);
    assert.deepEqual(one.json().summary, { create: 0, update: 0, unchanged: 1 });
    assert.deepEqual(storedCounts(f), before.counts);
    assert.deepEqual(f.db.getAllIntegrations(), before.rules, 'no rule was written');
  } finally { await f.close(); }
});

test('apply refuses a file naming a connection that does not exist or is ambiguous; every rule is reported and nothing saved (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    addJiraConnection(f.db, { name: 'Jira' });
    addJiraConnection(f.db, { name: 'Jira' });
    addJiraConnection(f.db, { name: 'Jira Prod' });
    addFreshConnection(f.db, { name: 'Fresh Prod' });
    const valid = { ...minimal, name: 'Valid', slug: 'valid', jiraConnectionName: 'Jira Prod', freshConnectionName: 'Fresh Prod' };
    const body = await expectApplyRefused(f, envelope([
      valid,
      { ...minimal, name: 'Unknown Jira', slug: 'unknown-jira', jiraConnectionName: 'Nope', freshConnectionName: 'Fresh Prod' },
      // A name is matched among connections of the type: a Jira connection's name is no Freshworks connection.
      { ...minimal, name: 'Unknown Fresh', slug: 'unknown-fresh', freshConnectionName: 'Jira Prod' },
      { ...minimal, name: 'Ambiguous', slug: 'ambiguous', jiraConnectionName: 'Jira' },
      // Names are matched exactly.
      { ...minimal, name: 'Case', slug: 'case', jiraConnectionName: 'jira prod' }
    ]), {
      'unknown-jira': 'No Jira connection is named "Nope"',
      'unknown-fresh': 'No Freshworks connection is named "Jira Prod"',
      ambiguous: '2 Jira connections are named "Jira"; give them distinct names',
      case: 'No Jira connection is named "jira prod"'
    });
    assert.deepEqual(body.summary, { create: 5, update: 0, unchanged: 0 });
    assert.deepEqual(body.results[0], { slug: 'valid', name: 'Valid', action: 'create', integrationId: null, changes: [] });
    assert.equal(f.db.findIntegrationBySlug('valid'), null, 'the valid rule of the file is not created');
  } finally { await f.close(); }
});

test('a stored rule whose file names a connection that does not resolve is refused, never kept on its stored connection (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db, { name: 'Jira Prod' });
    const freshConnectionId = addFreshConnection(f.db, { name: 'Fresh Prod' });
    addJiraConnection(f.db, { name: 'Jira Twin' });
    addJiraConnection(f.db, { name: 'Jira Twin' });
    assert.equal((await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', jiraConnectionId, freshConnectionId })).statusCode, 200);
    const stored = ruleBySlug(f, 'desk');
    const file = (await f.app.inject({ url: '/api/integrations/export', headers: admin })).json();
    assert.equal(file.integrations[0].jiraConnectionName, 'Jira Prod');
    // A typo, or a connection renamed on the instance, and a name two connections share: everything else is unchanged.
    for (const [name, error] of [['Jira Prdo', 'No Jira connection is named "Jira Prdo"'],
      ['Jira Twin', '2 Jira connections are named "Jira Twin"; give them distinct names']]) {
      const body = await expectApplyRefused(f, envelope([{ ...file.integrations[0], jiraConnectionName: name }]), { desk: error });
      assert.deepEqual(body.summary, { create: 0, update: 0, unchanged: 1 });
      assert.deepEqual(body.results[0], { slug: 'desk', name: 'Desk', action: 'unchanged', integrationId: stored.id, changes: [], error });
    }
    assert.deepEqual(ruleBySlug(f, 'desk'), stored, 'the stored rule and its connection are untouched');
  } finally { await f.close(); }
});

test('apply refuses moving the connections of a rule with links, a processing job or open creation intents, saving nothing (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const jiraA = addJiraConnection(f.db, { name: 'Jira A' });
    const jiraB = addJiraConnection(f.db, { name: 'Jira B' });
    const freshConnectionId = addFreshConnection(f.db, { name: 'Fresh' });
    for (const id of ['linked', 'busy', 'intent']) {
      const res = await savePost(f, { id, ...minimal, name: id, slug: id, enabled: false, jiraConnectionId: jiraA, freshConnectionId });
      assert.equal(res.statusCode, 200, res.body);
    }
    f.db.saveSyncLink({ id: 'pair', integrationId: 'linked', jiraIssueId: '1', jiraIssueKey: 'MIN-1', freshTicketId: 1, lastSyncedAt: '' });
    f.db.pushQueueJob({ id: 'sync-job', type: 'POLL_SYNC', payload: { integrationId: 'busy', direction: 'JIRA_TO_FRESH', jiraKey: 'MIN-2' }, maxAttempts: 5 });
    assert.equal(f.db.claimNextJob()?.status, 'PROCESSING');
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'MIN-3', 'intent', jiraA);

    const move = (slug: string) => ({ ...minimal, name: slug, slug, jiraConnectionName: 'Jira B', freshConnectionName: 'Fresh' });
    const body = await expectApplyRefused(f, envelope([{ ...minimal, name: 'Valid', slug: 'valid' }, move('linked'), move('busy'), move('intent')]), {
      linked: 'The connections of an integration with links cannot be changed; delete its links or the integration first',
      busy: 'The connections of an integration cannot be changed while a sync job or historical migration for it is running; try again when it finishes',
      intent: 'The connections of an integration with unresolved creation intents cannot be changed; resolve or reject them first'
    });
    assert.deepEqual(body.summary, { create: 1, update: 3, unchanged: 0 });
    assert.deepEqual(body.results[1].changes, [{ field: 'jiraConnectionId', label: 'Jira connection', before: jiraA, after: jiraB }]);
    for (const id of ['linked', 'busy', 'intent']) assert.equal(f.db.getIntegration(id)!.jiraConnectionId, jiraA, id);
    assert.equal(f.db.findIntegrationBySlug('valid'), null);
  } finally { await f.close(); }
});

test('apply refuses updating an enabled Freshdesk rule to sub-task sync or a department, which Freshdesk does not have', async () => {
  const f = await fixture();
  try {
    const ids = { jiraConnectionId: addJiraConnection(f.db, { name: 'Jira Prod' }),
      freshConnectionId: addFreshConnection(f.db, { name: 'Desk Prod', config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } }) };
    assert.equal((await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', ...ids })).statusCode, 200);
    await expectApplyRefused(f, envelope([{ ...minimal, name: 'Desk', slug: 'desk', subtaskSync: { enabled: true } }]), {
      desk: 'Freshdesk has no ticket tasks; turn off sub-task sync for this rule'
    });
    await expectApplyRefused(f, envelope([{ ...minimal, name: 'Desk', slug: 'desk', freshDepartmentId: 7 }]), {
      desk: 'Freshdesk has no departments; clear the Freshworks department of this rule'
    });
  } finally { await f.close(); }
});

test('apply sets and clears the company and product of a Freshdesk rule, the export carries them, and a Freshservice rule is refused them (JFSHD-199)', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db, { name: 'Jira Prod' });
    const deskId = addFreshConnection(f.db, { name: 'Desk Prod', config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
    const serviceId = addFreshConnection(f.db, { name: 'Service Prod' });
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', jiraConnectionId, freshConnectionId: deskId });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal((await savePost(f, { ...minimal, name: 'Service', slug: 'service', jiraConnectionId, freshConnectionId: serviceId })).statusCode, 200);
    const id = created.json().integration.id;
    await expectApplyRefused(f, envelope([{ ...minimal, name: 'Service', slug: 'service', freshCompanyId: 5 }]), {
      service: 'Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule'
    });

    const scoped = { ...minimal, name: 'Desk', slug: 'desk', freshCompanyId: 5, freshProductId: 6 };
    const applied = await applyPost(f, envelope([scoped]));
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(applied.json().results[0].changes, [{ field: 'freshCompanyId', label: 'Freshdesk company', before: null, after: 5 },
      { field: 'freshProductId', label: 'Freshdesk product', before: null, after: 6 }]);
    const exported = (await f.app.inject({ url: `/api/integrations/${id}/export`, headers: admin })).json().integrations[0];
    assert.deepEqual([exported.freshCompanyId, exported.freshProductId], [5, 6]);
    assert.equal((await applyPost(f, envelope([scoped]))).json().results[0].action, 'unchanged');
    assert.equal((await applyPost(f, envelope([{ ...minimal, name: 'Desk', slug: 'desk' }]))).statusCode, 200);
    assert.equal(f.db.getIntegration(id)!.freshCompanyId, undefined, 'the rule is built from the file alone');
  } finally { await f.close(); }
});

test('apply sets and clears the Freshservice workspace of a rule, the export carries it, and a Freshdesk rule is refused it (JFSHD-190)', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db, { name: 'Jira Prod' });
    const deskId = addFreshConnection(f.db, { name: 'Desk Prod', config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
    const serviceId = addFreshConnection(f.db, { name: 'Service Prod' });
    const created = await savePost(f, { ...minimal, name: 'Service', slug: 'service', jiraConnectionId, freshConnectionId: serviceId });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal((await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', jiraConnectionId, freshConnectionId: deskId })).statusCode, 200);
    const id = created.json().integration.id;
    await expectApplyRefused(f, envelope([{ ...minimal, name: 'Desk', slug: 'desk', freshWorkspaceId: 3 }]), {
      desk: 'Freshdesk has no workspaces; clear the Freshservice workspace of this rule'
    });

    const scoped = { ...minimal, name: 'Service', slug: 'service', freshWorkspaceId: 3 };
    const applied = await applyPost(f, envelope([scoped]));
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(applied.json().results[0].changes, [{ field: 'freshWorkspaceId', label: 'Freshservice workspace', before: null, after: 3 }]);
    assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, 3);
    const exported = (await f.app.inject({ url: `/api/integrations/${id}/export`, headers: admin })).json().integrations[0];
    assert.equal(exported.freshWorkspaceId, 3);
    assert.equal((await applyPost(f, envelope([scoped]))).json().results[0].action, 'unchanged');
    assert.equal((await applyPost(f, envelope([{ ...minimal, name: 'Service', slug: 'service' }]))).statusCode, 200);
    assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, undefined, 'the rule is built from the file alone');
  } finally { await f.close(); }
});

test('apply refuses updating an enabled rule the save guards refuse (ticket type, unreadable connection), quoting nothing stored (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const ids = { jiraConnectionId: addJiraConnection(f.db, { name: 'Jira Prod' }), freshConnectionId: addFreshConnection(f.db, { name: 'Fresh Prod' }) };
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', ...ids });
    assert.equal(created.json().integration.enabled, true);
    // The save guards of an enabled rule apply: Freshservice cannot create a Service Request.
    await expectApplyRefused(f, envelope([{ ...minimal, name: 'Valid', slug: 'valid' }, { ...minimal, name: 'Desk', slug: 'desk', freshTicketType: 'Service Request' }]), {
      desk: /^Freshservice Service Request creation requires a service catalog item/
    });
    rawDb(f).prepare('UPDATE connections SET config = ? WHERE id = ?').run('{SECRET-CONFIG-TEXT', ids.freshConnectionId);

    const body = await expectApplyRefused(f, envelope([{ ...minimal, name: 'Valid', slug: 'valid' }, { ...minimal, name: 'Desk renamed', slug: 'desk' }]), {
      desk: /^The rule cannot be saved enabled: Freshworks connection "Fresh Prod" \(.+\) cannot be read: its stored configuration is not valid/
    });
    assert.deepEqual(body.summary, { create: 1, update: 1, unchanged: 0 });
    assert.doesNotMatch(JSON.stringify(body), /SECRET-CONFIG-TEXT/);
    assert.equal(f.db.getIntegration(created.json().integration.id)!.name, 'Desk');
    // A rule that would not change is not refused.
    const same = await applyPost(f, envelope([{ ...minimal, name: 'Desk', slug: 'desk' }]));
    assert.equal(same.statusCode, 200, same.body);
    assert.equal(same.json().results[0].action, 'unchanged');
  } finally { await f.close(); }
});

test('apply refuses a slug whose stored rule cannot be read with a fixed message that quotes nothing stored (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', enabled: false });
    const id = created.json().integration.id;
    rawDb(f).prepare("UPDATE integrations SET field_mappings = '[SECRET-ROW-TEXT' WHERE id = ?").run(id);
    const error = 'The stored configuration of the integration rule with this slug cannot be read, so it cannot be updated; delete that rule first';
    const file = envelope([{ ...minimal, name: 'Valid', slug: 'valid' }, { ...minimal, name: 'Desk', slug: 'desk' }]);
    const body = await expectApplyRefused(f, file, { desk: error });
    assert.deepEqual(body.results[1], { slug: 'desk', name: 'Desk', action: 'update', integrationId: id, changes: [], error });
    assert.doesNotMatch(JSON.stringify(body), /SECRET-ROW-TEXT/);

    // Once that rule is deleted, the same file creates it again.
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/integrations/${id}`, headers: admin })).statusCode, 200);
    const res = await applyPost(f, file);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().summary, { create: 2, update: 0, unchanged: 0 });
  } finally { await f.close(); }
});

test('apply and its dry run refuse a malformed file with 400 and save nothing (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const item = (slug: string) => ({ ...minimal, slug });
    const cases: Array<[string, unknown, string | RegExp]> = [
      ['missing slug', envelope([item('a'), minimal]), 'Integration #2 (index 1) is invalid at slug: slug is required: apply finds the rule to create or update by its slug'],
      ['null slug', envelope([{ ...minimal, slug: null }]), 'Integration #1 (index 0) is invalid at slug: slug is required: apply finds the rule to create or update by its slug'],
      ['blank slug', envelope([item('  ')]), `Integration #1 (index 0) is invalid at slug: ${SLUG_MESSAGE}`],
      ['invalid slug', envelope([item('Desk')]), `Integration #1 (index 0) is invalid at slug: ${SLUG_MESSAGE}`],
      ['long slug', envelope([item('a'.repeat(65))]), `Integration #1 (index 0) is invalid at slug: ${SLUG_MESSAGE}`],
      ['repeated slug', envelope([item('a'), item('b'), item('a')]), 'Integrations #1 and #3 have the same slug "a"'],
      ['wrong format', { ...envelope([item('a')]), format: 'other' }, 'Unsupported format; expected "jira-fresh-sync-hub/integrations"'],
      ['version 2', { ...envelope([item('a')]), version: 2 }, 'Unsupported integration export version 2'],
      ['missing list', { format: 'jira-fresh-sync-hub/integrations', version: 1 }, 'integrations must be a non-empty array'],
      ['empty list', envelope([]), 'integrations must be a non-empty array'],
      ['too many', envelope(Array.from({ length: 201 }, (_, index) => item(`r${index}`))), 'At most 200 integrations can be imported at once'],
      ['invalid item', envelope([item('a'), { slug: 'b', name: 'x', secretish: 'SENSITIVE-VALUE' }]), /^Integration #2 \(index 1\) is invalid at jiraProjectKey: /],
      ['blank connection name', envelope([{ ...item('a'), jiraConnectionName: '' }]), /^Integration #1 \(index 0\) is invalid at jiraConnectionName: /],
      ['long connection name', envelope([{ ...item('a'), freshConnectionName: 'x'.repeat(121) }]), /^Integration #1 \(index 0\) is invalid at freshConnectionName: /],
      ['non-object body', [1, 2], 'Import body must be a JSON object']
    ];
    for (const dryRun of [true, false]) {
      for (const [label, payload, expected] of cases) {
        const res = await applyPost(f, payload, dryRun);
        assert.equal(res.statusCode, 400, `${label} (dry run: ${dryRun}): ${res.body}`);
        assert.deepEqual(Object.keys(res.json()), ['error'], label);
        if (typeof expected === 'string') assert.equal(res.json().error, expected, label);
        else assert.match(res.json().error, expected, label);
        assert.ok(!res.body.includes('SENSITIVE-VALUE'), label);
      }
    }
    assert.deepEqual(storedCounts(f), { rules: 0, revisions: 0 });
    for (const url of ['/api/integrations/apply', '/api/integrations/apply/dry-run']) {
      assert.equal((await f.app.inject({ method: 'POST', url, payload: envelope([item('a')]) })).statusCode, 401, url);
    }
    assert.deepEqual(storedCounts(f), { rules: 0, revisions: 0 });
  } finally { await f.close(); }
});

test('a save refused inside the apply transaction rolls back every rule of the file (JFSHD-165)', async t => {
  const f = await fixture();
  try {
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', enabled: false });
    const id = created.json().integration.id;
    const original = f.db.getIntegration(id)!;
    const before = storedCounts(f);
    let calls = 0;
    const save = f.db.saveIntegration.bind(f.db);
    t.mock.method(f.db, 'saveIntegration', (rule: IntegrationRule, revision?: RevisionContext) => {
      if (++calls === 2) throw new LegacyLinkConflictError();
      return save(rule, revision);
    });

    const res = await applyPost(f, envelope([{ ...minimal, name: 'Desk renamed', slug: 'desk' }, { ...minimal, name: 'New', slug: 'new' }]));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(calls, 2, 'the first rule was saved before the second was refused');
    const body = res.json() as IntegrationApplyResponse;
    assert.deepEqual([body.dryRun, body.applied, body.error], [false, false, '1 of 2 integration rules cannot be applied; nothing was saved']);
    assert.deepEqual(body.summary, { create: 1, update: 1, unchanged: 0 });
    assert.deepEqual(body.results.map(result => [result.slug, result.action, result.error, result.version]),
      [['desk', 'update', undefined, undefined], ['new', 'create', new LegacyLinkConflictError().message, undefined]]);
    // Rolled back: the first rule as it was, no new rule, no revision.
    assert.deepEqual(storedCounts(f), before);
    assert.deepEqual(f.db.getIntegration(id), original);
    assert.equal(f.db.currentRuleVersion(id), 1);
    assert.equal(f.db.findIntegrationBySlug('new'), null);
    const audit = (await f.app.inject({ url: '/api/audit/admin?action=integration.apply', headers: admin })).json();
    assert.deepEqual(audit.entries.map((entry: any) => [entry.outcome, entry.summary]), [[409, { count: 2, create: 1, update: 1, unchanged: 0, refused: ['new'] }]]);
  } finally { await f.close(); }
});

// --- Folders and tags of the Sync rules page in export, import and apply (JFSHD-179) ---

const orgOf = (f: Fixture, id: string) => f.db.getRuleOrganization(id)!;
const folderNames = (f: Fixture) => f.db.listRuleFolders().map(folder => folder.name);
const setOrganization = (f: Fixture, id: string, folder: string | null, tags: string[]) =>
  f.db.setRuleOrganization(id, { folderId: folder ? f.db.ensureRuleFolder(folder).id : null, tags });

test('export carries each rule\'s folder name and tags after the connection names, none as {folder: null, tags: []}, also for the single-rule export (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const connections = { jiraConnectionId: addJiraConnection(f.db, { name: 'Jira Prod' }), freshConnectionId: addFreshConnection(f.db, { name: 'Fresh Prod' }) };
    const organized = (await savePost(f, { ...minimal, name: 'Organized', slug: 'organized', ...connections })).json().integration.id;
    const loose = (await savePost(f, { ...minimal, name: 'Loose', enabled: false })).json().integration.id;
    setOrganization(f, organized, 'Customers', ['eu', 'prod']);
    f.db.ensureRuleFolder('Empty');

    const file = (await f.app.inject({ url: '/api/integrations/export', headers: admin })).json();
    const exported = file.integrations.find((r: any) => r.name === 'Organized');
    assert.deepEqual(exported.organization, { folder: 'Customers', tags: ['eu', 'prod'] });
    assert.deepEqual(file.integrations.find((r: any) => r.name === 'Loose').organization, { folder: null, tags: [] }, 'always written');
    const keys = Object.keys(exported);
    assert.ok(keys.indexOf('organization') > keys.indexOf('freshConnectionName'), 'after the connection names');
    assert.equal(keys[keys.length - 1], 'organization');
    // The folder travels by name: no folder id, and an empty folder is not exported.
    assert.doesNotMatch(JSON.stringify(file), new RegExp(f.db.findRuleFolderByName('Customers')!.id));
    assert.doesNotMatch(JSON.stringify(file), /Empty/);

    const single = (await f.app.inject({ url: `/api/integrations/${organized}/export`, headers: admin })).json();
    assert.deepEqual(single.integrations, [exported]);
    const singleLoose = (await f.app.inject({ url: `/api/integrations/${loose}/export`, headers: admin })).json();
    assert.deepEqual(singleLoose.integrations[0].organization, { folder: null, tags: [] });
  } finally { await f.close(); }
});

test('import with organization creates a missing folder, reuses one case-insensitively and normalizes the tags (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    f.db.createRuleFolder('Existing');
    const file = envelope([
      { ...minimal, name: 'A', organization: { folder: 'existing', tags: ['Prod', ' prod ', 'Team  A'] } },
      { ...minimal, name: 'B', organization: { folder: '  Brand   New ', tags: [] } },
      { ...minimal, name: 'C', organization: { folder: 'BRAND NEW', tags: ['x'] } },
      { ...minimal, name: 'D', organization: { folder: '   ', tags: ['only-tags'] } },
      { ...minimal, name: 'E', organization: {} }
    ]);
    const res = await importPost(f, file);
    assert.equal(res.statusCode, 200, res.body);
    const idOf = (name: string) => f.db.getAllIntegrations().find(rule => rule.name === name)!.id;
    assert.deepEqual(folderNames(f).sort(), ['Brand New', 'Existing'], 'one new folder, the existing one reused');
    const existing = f.db.findRuleFolderByName('Existing')!;
    const brandNew = f.db.findRuleFolderByName('brand new')!;
    assert.deepEqual(orgOf(f, idOf('A')), { folderId: existing.id, tags: ['prod', 'team a'] });
    assert.deepEqual(orgOf(f, idOf('B')), { folderId: brandNew.id, tags: [] });
    assert.deepEqual(orgOf(f, idOf('C')), { folderId: brandNew.id, tags: ['x'] });
    assert.deepEqual(orgOf(f, idOf('D')), { folderId: null, tags: ['only-tags'] }, 'a blank folder is none');
    assert.deepEqual(orgOf(f, idOf('E')), { folderId: null, tags: [] });
    // The imported rules themselves hold no organization and are written as always.
    assert.ok(f.db.getAllIntegrations().every(rule => !('organization' in rule) && rule.enabled === false));
    assert.equal(f.db.currentRuleVersion(idOf('A')), 1);
  } finally { await f.close(); }
});

test('import without organization (an older file) imports the rule with no folder and no tags; a malformed organization is refused and saves nothing (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const res = await importPost(f, envelope([{ ...minimal, name: 'Old file' }]));
    assert.equal(res.statusCode, 200, res.body);
    const id = res.json().integrations[0].id;
    assert.deepEqual(orgOf(f, id), { folderId: null, tags: [] });
    assert.deepEqual(folderNames(f), []);

    const before = storedCounts(f);
    for (const organization of [{ folder: 'x'.repeat(65), tags: [] }, { folder: 'A', tags: ['a,b'] }, { folder: 'A', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, 'nope']) {
      const bad = await importPost(f, envelope([{ ...minimal, name: 'Fine' }, { ...minimal, name: 'Bad', organization }]));
      assert.equal(bad.statusCode, 400, JSON.stringify(organization));
    }
    assert.deepEqual(storedCounts(f), before);
    assert.deepEqual(folderNames(f), [], 'a refused file creates no folder');
  } finally { await f.close(); }
});

test('apply with organization creates a missing folder, sets the tags, and folder null with tags [] clears them; the dry run lists the changes and saves nothing (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const item = { ...minimal, name: 'Desk', slug: 'desk' };
    const created = envelope([{ ...item, organization: { folder: 'Customers', tags: ['Prod', 'eu'] } }]);
    const dryCreate = await applyPost(f, created, true);
    assert.equal(dryCreate.statusCode, 200, dryCreate.body);
    assert.deepEqual(dryCreate.json().results, [{ slug: 'desk', name: 'Desk', action: 'create', integrationId: null, changes: [] }], 'a create lists no changes');
    assert.deepEqual([folderNames(f), storedCounts(f)], [[], { rules: 0, revisions: 0 }], 'a dry run creates no folder');

    const first = await applyPost(f, created);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json().results[0].changes, []);
    const id = f.db.findIntegrationBySlug('desk')!.id;
    assert.deepEqual(folderNames(f), ['Customers']);
    assert.deepEqual(orgOf(f, id), { folderId: f.db.findRuleFolderByName('Customers')!.id, tags: ['eu', 'prod'] });
    assert.deepEqual(first.json().results[0].version, 1);

    // Another folder and other tags: the two changes, with what was added and removed.
    const moved = envelope([{ ...item, organization: { folder: 'Internal', tags: ['prod', 'beta'] } }]);
    const dry = await applyPost(f, moved, true);
    assert.equal(dry.statusCode, 200, dry.body);
    assert.deepEqual(dry.json().summary, { create: 0, update: 1, unchanged: 0 });
    assert.deepEqual(dry.json().results[0].changes, [
      { field: 'organization.folder', label: 'Folder', before: 'Customers', after: 'Internal' },
      { field: 'organization.tags', label: 'Rule tags', before: ['eu', 'prod'], after: ['beta', 'prod'], added: ['beta'], removed: ['eu'] }
    ]);
    assert.deepEqual(folderNames(f), ['Customers'], 'the dry run did not create the folder');
    assert.deepEqual(orgOf(f, id).tags, ['eu', 'prod']);

    const applied = await applyPost(f, moved);
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(folderNames(f), ['Customers', 'Internal']);
    assert.deepEqual(orgOf(f, id), { folderId: f.db.findRuleFolderByName('Internal')!.id, tags: ['beta', 'prod'] });

    // Clearing: folder null and no tags. The folders stay.
    const clear = await applyPost(f, envelope([{ ...item, organization: { folder: null, tags: [] } }]));
    assert.equal(clear.statusCode, 200, clear.body);
    assert.equal(clear.json().results[0].action, 'update');
    assert.deepEqual(clear.json().results[0].changes.map((change: any) => [change.field, change.after]), [['organization.folder', null], ['organization.tags', []]]);
    assert.deepEqual(orgOf(f, id), { folderId: null, tags: [] });
    assert.deepEqual(folderNames(f), ['Customers', 'Internal']);
    // A missing folder or tags key in `organization` is none.
    setOrganization(f, id, 'Internal', ['x']);
    assert.equal((await applyPost(f, envelope([{ ...item, organization: {} }]))).statusCode, 200);
    assert.deepEqual(orgOf(f, id), { folderId: null, tags: [] });
  } finally { await f.close(); }
});

test('apply without organization (an older file) keeps the stored folder and tags, and its action follows the settings alone (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const item = { ...minimal, name: 'Desk', slug: 'desk' };
    assert.equal((await applyPost(f, envelope([item]))).statusCode, 200);
    const id = f.db.findIntegrationBySlug('desk')!.id;
    setOrganization(f, id, 'Customers', ['a', 'b']);
    const stored = orgOf(f, id);

    const same = await applyPost(f, envelope([item]), true);
    assert.deepEqual(same.json().results.map((r: any) => [r.action, r.changes]), [['unchanged', []]]);
    const unchanged = await applyPost(f, envelope([item]));
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.deepEqual(orgOf(f, id), stored);

    const renamed = await applyPost(f, envelope([{ ...item, name: 'Desk 2' }]));
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual(renamed.json().results[0].changes.map((change: any) => change.field), ['name'], 'no organization change is reported');
    assert.equal(renamed.json().results[0].action, 'update');
    assert.deepEqual(orgOf(f, id), stored, 'an update of the settings keeps the stored folder and tags');
    assert.equal(f.db.currentRuleVersion(id), 2);
  } finally { await f.close(); }
});

test('an update that changes only the folder or tags is an update with no revision and no save guard, where a settings change is refused (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const ids = { jiraConnectionId: addJiraConnection(f.db, { name: 'Jira Prod' }), freshConnectionId: addFreshConnection(f.db, { name: 'Fresh Prod' }) };
    const created = await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', ...ids });
    assert.equal(created.json().integration.enabled, true);
    const id = created.json().integration.id as string;
    rawDb(f).prepare("UPDATE integrations SET updated_at = '2020-01-01 00:00:00' WHERE id = ?").run(id);
    // The save guard of an enabled rule reads its connections: this one cannot be read now.
    rawDb(f).prepare('UPDATE connections SET config = ? WHERE id = ?').run('{SECRET-CONFIG-TEXT', ids.freshConnectionId);
    const stored = f.db.getIntegration(id)!;
    const item = { ...minimal, name: 'Desk', slug: 'desk' };

    // A settings change is refused by the guard.
    await expectApplyRefused(f, envelope([{ ...item, name: 'Desk renamed' }]), { desk: /^The rule cannot be saved enabled: Freshworks connection/ });

    // Only the organization differs: not refused, nothing written to the rule.
    const file = envelope([{ ...item, organization: { folder: 'Customers', tags: ['Prod'] } }]);
    for (const dryRun of [true, false]) {
      const res = await applyPost(f, file, dryRun);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().summary, { create: 0, update: 1, unchanged: 0 });
      const [result] = res.json().results;
      assert.deepEqual([result.slug, result.action, result.integrationId, result.error], ['desk', 'update', id, undefined]);
      assert.deepEqual(result.changes.map((change: any) => change.field), ['organization.folder', 'organization.tags']);
      if (!dryRun) assert.equal(result.version, 1, 'the current version, no new revision');
      assert.doesNotMatch(res.body, /SECRET-CONFIG-TEXT/);
    }
    assert.deepEqual(orgOf(f, id), { folderId: f.db.findRuleFolderByName('Customers')!.id, tags: ['prod'] });
    assert.equal(f.db.currentRuleVersion(id), 1);
    assert.equal(f.db.getIntegrationRevision(id, 2), null);
    assert.deepEqual(f.db.getIntegration(id), stored, 'the rule, updated_at included, is untouched');
    assert.equal(f.db.getIntegration(id)!.updatedAt, '2020-01-01 00:00:00');
    // Applied again: now unchanged.
    assert.deepEqual((await applyPost(f, file)).json().summary, { create: 0, update: 0, unchanged: 1 });
  } finally { await f.close(); }
});

test('a folder name that differs only in letter case is no change, and apply keeps the stored name (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const item = { ...minimal, name: 'Desk', slug: 'desk' };
    assert.equal((await applyPost(f, envelope([item]))).statusCode, 200);
    const id = f.db.findIntegrationBySlug('desk')!.id;
    setOrganization(f, id, 'Acme Corp', ['a']);
    const folder = f.db.findRuleFolderByName('Acme Corp')!;

    for (const name of ['ACME CORP', 'acme corp', ' Acme   Corp ']) {
      const file = envelope([{ ...item, organization: { folder: name, tags: ['a'] } }]);
      for (const dryRun of [true, false]) {
        const res = await applyPost(f, file, dryRun);
        assert.equal(res.statusCode, 200, res.body);
        assert.deepEqual(res.json().results.map((r: any) => [r.action, r.changes]), [['unchanged', []]], name);
      }
    }
    assert.deepEqual(f.db.listRuleFolders(), [folder], 'no folder was created or renamed');
    assert.deepEqual(orgOf(f, id), { folderId: folder.id, tags: ['a'] });

    // A creation with the same name in another case joins the existing folder.
    const other = await applyPost(f, envelope([{ ...minimal, name: 'Other', slug: 'other', organization: { folder: 'ACME CORP', tags: [] } }]));
    assert.equal(other.statusCode, 200, other.body);
    assert.deepEqual(f.db.listRuleFolders(), [folder]);
    assert.equal(orgOf(f, f.db.findIntegrationBySlug('other')!.id).folderId, folder.id);
  } finally { await f.close(); }
});

test('an export applied to the instance it came from reports every rule unchanged, organization included, and writes nothing (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    for (const [slug, folder, tags] of [['one', 'Customers', ['prod', 'eu']], ['two', 'Customers', []], ['three', null, ['solo']], ['four', null, []]] as const) {
      const res = await savePost(f, { ...minimal, name: slug, slug, ...connections });
      assert.equal(res.statusCode, 200, res.body);
      setOrganization(f, res.json().integration.id, folder, [...tags]);
    }
    const before = { counts: storedCounts(f), rules: f.db.getAllIntegrations(), folders: f.db.listRuleFolders(), organization: [...f.db.listRuleOrganization()] };
    const file = (await f.app.inject({ url: '/api/integrations/export', headers: admin })).json();
    assert.equal(file.integrations.length, 4);
    for (const dryRun of [true, false]) {
      const res = await applyPost(f, file, dryRun);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().summary, { create: 0, update: 0, unchanged: 4 });
      assert.ok(res.json().results.every((r: any) => r.action === 'unchanged' && r.changes.length === 0), JSON.stringify(res.json().results));
    }
    assert.deepEqual({ counts: storedCounts(f), rules: f.db.getAllIntegrations(), folders: f.db.listRuleFolders(), organization: [...f.db.listRuleOrganization()] }, before);
  } finally { await f.close(); }
});

test('a refused apply creates no folder, also when the refusal comes inside the transaction (JFSHD-179)', async t => {
  const f = await fixture();
  try {
    addJiraConnection(f.db, { name: 'Jira Prod' });
    assert.equal((await savePost(f, { ...minimal, name: 'Desk', slug: 'desk', enabled: false })).statusCode, 200);
    const before = storedCounts(f);
    const withFolder = (slug: string, folder: string, extra: Record<string, unknown> = {}) =>
      ({ ...minimal, name: slug, slug, organization: { folder, tags: ['t'] }, ...extra });

    // Refused by the plan: a connection that does not exist. The file's folders are not created.
    await expectApplyRefused(f, envelope([withFolder('new-a', 'Plan Folder'), withFolder('new-b', 'Plan Folder 2', { jiraConnectionName: 'Missing' })]), {
      'new-b': 'No Jira connection is named "Missing"'
    });
    assert.deepEqual(folderNames(f), []);

    // Refused inside the transaction: the first rule is saved and its folder created before the second save throws.
    let calls = 0;
    const save = f.db.saveIntegration.bind(f.db);
    t.mock.method(f.db, 'saveIntegration', (rule: IntegrationRule, revision?: RevisionContext) => {
      if (++calls === 2) throw new LegacyLinkConflictError();
      return save(rule, revision);
    });
    const res = await applyPost(f, envelope([withFolder('desk', 'Rolled Back Folder', { name: 'Desk renamed' }), withFolder('new', 'Another Folder')]));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(calls, 2);
    assert.deepEqual(storedCounts(f), before);
    assert.deepEqual(folderNames(f), [], 'the folders created before the refusal were rolled back');
    assert.deepEqual(orgOf(f, f.db.findIntegrationBySlug('desk')!.id), { folderId: null, tags: [] });
    assert.equal(f.db.findIntegrationBySlug('new'), null);
  } finally { await f.close(); }
});
