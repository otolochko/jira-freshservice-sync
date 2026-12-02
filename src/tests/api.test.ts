import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { addConnections, addFreshConnection, addJiraConnection } from './helpers/connections.js';

async function fixture(options: { management?: string; insecure?: boolean; migrationEngine?: Partial<MigrationEngine> } = { management: 'test-management' }) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  if (options.management) process.env.MANAGEMENT_API_TOKEN = options.management;
  else delete process.env.MANAGEMENT_API_TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = String(Boolean(options.insecure));
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: (options.migrationEngine ?? {}) as MigrationEngine, alertService: new AlertService(db) });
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
const admin = { authorization: 'Bearer test-management' };

test('Freshservice creation types are validated while inbound and disabled service request rules remain editable', async () => {
  const f = await fixture();
  try {
    const jiraConnectionId = addJiraConnection(f.db);
    const freshConnectionId = addFreshConnection(f.db, { config: { platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'dummy' } });
    const payload = { id: 'typed', jiraProjectKey: 'TEST', jiraIssueType: 'Task', freshTicketType: 'Service Request', jiraConnectionId, freshConnectionId };
    const invalid = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.json().error, /catalog/i);
    assert.equal(f.db.getIntegration('typed'), null);
    for (const configuration of [
      { ...payload, direction: 'FRESH_TO_JIRA' },
      { ...payload, enabled: false },
      { ...payload, freshTicketType: 'Incident' }
    ]) assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: configuration })).statusCode, 200);
    const deskConnectionId = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'test.freshdesk.com', apiKey: 'dummy' } });
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...payload, freshConnectionId: deskConnectionId, freshTicketType: 'Custom Support Type' } })).statusCode, 200);
  } finally { await f.close(); }
});

test('editing a legacy integration captures its previous mapping signatures before replacing the configuration', async () => {
  const f = await fixture();
  try {
    const payload = { id: 'legacy', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    const original = f.db.getIntegration('legacy')!;
    f.db.saveSyncLink({ id: 'pair', integrationId: original.id, jiraIssueId: '1', jiraIssueKey: 'TEST-1',
      freshTicketId: 1, jiraChecksum: 'old-jira', freshChecksum: 'old-fresh', lastSyncedAt: new Date().toISOString() });
    const oldMapping = original.fieldMappings.find(mapping => mapping.freshField === 'subject')!;
    const replacement = { ...oldMapping, jiraField: 'customfield_10001' };
    const response = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { ...original, fieldMappings: [replacement] } });
    assert.equal(response.statusCode, 200);
    const metadata = f.db.getSyncLinkByJiraKey(original.jiraConnectionId!, 'TEST-1')!.metadata!;
    const checksum = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    assert.equal(metadata.jiraMappingSignatures!.subject, checksum([oldMapping]));
    assert.notEqual(metadata.jiraMappingSignatures!.subject, checksum([replacement]));
    assert.equal(f.db.getIntegration(original.id)!.fieldMappings[0].jiraField, replacement.jiraField);
  } finally { await f.close(); }
});

test('management authentication stays required, health is public, and inbound webhooks are absent', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject('/api/health')).statusCode, 200);
    assert.equal((await f.app.inject('/api/integrations')).statusCode, 401);
    assert.equal((await f.app.inject({ url: '/api/integrations', headers: admin })).statusCode, 200);
    assert.equal((await f.app.inject({ url: '/api/polling/status', headers: admin })).statusCode, 200);
    for (const source of ['jira', 'freshservice', 'freshdesk']) {
      assert.equal((await f.app.inject({ method: 'POST', url: '/api/webhooks/' + source, headers: admin, payload: { id: 42 } })).statusCode, 404);
    }
    assert.equal(f.db.claimNextJob(), null);
  } finally { await f.close(); }
});

test('missing tokens fail closed unless insecure mode was explicitly requested', async () => {
  for (const insecure of [false, true]) {
    const f = await fixture({ insecure });
    try {
      assert.equal((await f.app.inject('/api/integrations')).statusCode, insecure ? 200 : 401);
    } finally { await f.close(); }
  }
});

test('integration edit and toggle preserve filters and disabled pairing comments', async () => {
  const f = await fixture();
  try {
    const triggerFilters = { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'customer' }], freshFilters: [{ field: 'group_id', operator: 'EQUALS', value: '42' }] };
    const payload = { id: 'imported-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', conflictResolution: 'JIRA_WINS', triggerFilters, pairingCommentEnabled: false, technicalSignaturesEnabled: false, pollingIntervalSeconds: 60, ...addConnections(f.db) };
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload })).statusCode, 200);
    const original = f.db.getIntegration(payload.id)!;
    assert.deepEqual(original.triggerFilters, triggerFilters);
    assert.equal(original.pairingCommentEnabled, false);
    assert.equal(original.technicalSignaturesEnabled, false);
    assert.equal(original.pollingIntervalSeconds, 60);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...original, enabled: false } })).statusCode, 200);
    const saved = f.db.getIntegration(payload.id)!;
    assert.deepEqual(saved.triggerFilters, triggerFilters);
    assert.equal(saved.pairingCommentEnabled, false);
    assert.equal(saved.enabled, false);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: payload.id, jiraProjectKey: 'TEST', jiraIssueType: 'Task' } })).statusCode, 200);
    assert.deepEqual(f.db.getIntegration(payload.id)!.triggerFilters, triggerFilters);
    assert.equal(f.db.getIntegration(payload.id)!.pairingCommentEnabled, false);
    assert.equal(f.db.getIntegration(payload.id)!.technicalSignaturesEnabled, false);
    assert.equal(f.db.getIntegration(payload.id)!.pollingIntervalSeconds, 60);
  } finally { await f.close(); }
});

test('the linked-record sweep setting defaults, merges partial updates and rejects invalid values', async () => {
  const f = await fixture();
  try {
    const base = { id: 'sweep-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    const save = (payload: Record<string, unknown>) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...base, ...payload } });
    assert.equal((await save({})).statusCode, 200);
    assert.deepEqual(f.db.getIntegration(base.id)!.linkedSweep, { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 });
    assert.equal((await save({ linkedSweep: { closedEnabled: false, activeIntervalMinutes: 60 } })).statusCode, 200);
    assert.equal((await save({ linkedSweep: { closedIntervalMinutes: 10080 } })).statusCode, 200);
    assert.equal((await save({})).statusCode, 200);
    assert.deepEqual(f.db.getIntegration(base.id)!.linkedSweep, { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: false, closedIntervalMinutes: 10080 });
    for (const linkedSweep of [{ closedIntervalMinutes: 0 }, { activeIntervalMinutes: 10081 }, { activeIntervalMinutes: 1.5 }, { activeEnabled: 'yes' }, { unknown: true }]) {
      assert.equal((await save({ linkedSweep })).statusCode, 400, JSON.stringify(linkedSweep));
    }
    assert.deepEqual(f.db.getIntegration(base.id)!.linkedSweep, { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: false, closedIntervalMinutes: 10080 });
  } finally { await f.close(); }
});

test('integrations accept grouped trigger filters and reject invalid ones', async () => {
  const f = await fixture();
  try {
    const c = (field: string, operator: string, value = '') => ({ field, operator, value });
    const group = (match: string, ...conditions: any[]) => ({ match, conditions });
    const triggerFilters = {
      jiraFilters: [c('labels', 'NOT_CONTAINS', 'x'), group('ANY', c('status', 'IN', 'Open,Closed'), group('ALL', c('priority', 'IS_EMPTY'), c('summary', 'IS_NOT_EMPTY')))],
      freshFilters: { all: [group('ALL', c('group_id', 'EQUALS', '42'))], newItems: [c('type', 'IS_EMPTY')] }
    };
    const post = (filters: any, id = 'grouped') => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin,
      payload: { id, jiraProjectKey: 'TEST', jiraIssueType: 'Task', triggerFilters: filters, ...addConnections(f.db) } });
    assert.equal((await post(triggerFilters)).statusCode, 200);
    assert.deepEqual(f.db.getIntegration('grouped')!.triggerFilters, triggerFilters);
    const updated = { jiraFilters: [group('ALL', c('summary', 'CONTAINS', 'a'))] };
    assert.equal((await post(updated)).statusCode, 200);
    assert.deepEqual(f.db.getIntegration('grouped')!.triggerFilters, updated);

    const tooDeep = group('ALL', group('ANY', group('ALL', c('a', 'EQUALS', 'b'))));
    assert.equal((await post({ jiraFilters: [tooDeep] })).statusCode, 400);
    assert.equal((await post({ jiraFilters: { synced: [tooDeep] } })).statusCode, 400);
    assert.equal((await post({ jiraFilters: [group('ANY')] })).statusCode, 400);
    assert.equal((await post({ jiraFilters: [group('ALL', group('ANY'))] })).statusCode, 400);
    assert.equal((await post({ jiraFilters: [c('a', 'MATCHES', 'b')] })).statusCode, 400);
    assert.equal((await post({ jiraFilters: [group('SOME', c('a', 'EQUALS', 'b'))] })).statusCode, 400);
    assert.equal((await post({ jiraFilters: [group('ALL', c('a', 'BOGUS', 'b'))] })).statusCode, 400);
    assert.deepEqual(f.db.getIntegration('grouped')!.triggerFilters, updated);
  } finally { await f.close(); }
});

test('jiraUnflaggedCommentVisibility defaults to INTERNAL, round-trips, is preserved when omitted and rejects invalid values', async () => {
  const f = await fixture();
  try {
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    const base = { id: 'vis-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    assert.equal((await post(base)).statusCode, 200);
    assert.equal(f.db.getIntegration('vis-rule')!.jiraUnflaggedCommentVisibility, 'INTERNAL');
    assert.equal((await post({ ...base, jiraUnflaggedCommentVisibility: 'PUBLIC' })).statusCode, 200);
    assert.equal(f.db.getIntegration('vis-rule')!.jiraUnflaggedCommentVisibility, 'PUBLIC');
    assert.equal((await post(base)).statusCode, 200);
    assert.equal(f.db.getIntegration('vis-rule')!.jiraUnflaggedCommentVisibility, 'PUBLIC');
    assert.equal((await post({ ...base, jiraUnflaggedCommentVisibility: 'public' })).statusCode, 400);
  } finally { await f.close(); }
});

test('freshResolveFields and freshBypassMandatoryOnResolve are stored, returned and preserved when omitted', async () => {
  const f = await fixture();
  try {
    const freshResolveFields = [{ field: 'resolution_notes', value: 'Resolved in Jira {{jiraKey}}' }, { field: 'custom_fields.status', value: 'done' }];
    const payload = { id: 'resolve-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', freshResolveFields, freshBypassMandatoryOnResolve: true, ...addConnections(f.db) };
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload })).statusCode, 200);
    const listed = (await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations.find((r: any) => r.id === payload.id);
    assert.deepEqual(listed.freshResolveFields, freshResolveFields);
    assert.equal(listed.freshBypassMandatoryOnResolve, true);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: payload.id, jiraProjectKey: 'TEST', jiraIssueType: 'Task' } })).statusCode, 200);
    assert.deepEqual(f.db.getIntegration(payload.id)!.freshResolveFields, freshResolveFields);
    assert.equal(f.db.getIntegration(payload.id)!.freshBypassMandatoryOnResolve, true);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: payload.id, jiraProjectKey: 'TEST', jiraIssueType: 'Task', freshResolveFields: [], freshBypassMandatoryOnResolve: false } })).statusCode, 200);
    assert.deepEqual(f.db.getIntegration(payload.id)!.freshResolveFields, []);
    assert.equal(f.db.getIntegration(payload.id)!.freshBypassMandatoryOnResolve, false);
  } finally { await f.close(); }
});

test('freshResolveFields validation rejects blank, oversized and engine-owned fields', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (freshResolveFields: unknown) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { jiraProjectKey: 'TEST', jiraIssueType: 'Task', freshResolveFields, ...connections } });
    const row = { field: 'resolution_notes', value: 'text' };
    const rejected: unknown[] = [
      [{ ...row, field: '  ' }], [{ ...row, value: '' }], [{ ...row, value: '   ' }],
      Array.from({ length: 21 }, () => row),
      ...['status', 'subject', 'title', 'description', ' Status ', 'SUBJECT'].map(field => [{ ...row, field }])
    ];
    for (const body of rejected) assert.equal((await post(body)).statusCode, 400, JSON.stringify(body));
    const accepted: unknown[] = [
      Array.from({ length: 20 }, () => row), [{ field: 'custom_fields.status', value: 'x' }], [{ field: 'resolution_notes', value: ' a  b ' }]
    ];
    for (const body of accepted) assert.equal((await post(body)).statusCode, 200, JSON.stringify(body));
  } finally { await f.close(); }
});

test('invalid integration, settings and migration bodies are rejected before side effects', async () => {
  const f = await fixture();
  try {
    for (const [url, payload] of [
      ['/api/integrations', { jiraProjectKey: 'TEST', jiraIssueType: 'Task', conflictResolution: 'JIRA_MASTER' }],
      ['/api/integrations', { jiraProjectKey: 'TEST', jiraIssueType: 'Task', statusMappings: {} }],
      ['/api/integrations', { jiraProjectKey: 'TEST', jiraIssueType: 'Task', technicalSignaturesEnabled: 'false' }],
      ['/api/connections', { type: 'jira', name: 'J', config: { baseUrl: 'not-a-url', email: 'a@example.com', apiToken: 'dummy' } }],
      ['/api/connections', { type: 'jira', name: 'J', config: { baseUrl: 'file:///tmp/test', email: 'a@example.com', apiToken: 'dummy' } }],
      ['/api/connections', { type: 'fresh', name: 'F', config: { domain: 'example.freshservice.com', apiKey: 'dummy', platform: 'invalid' } }],
      ['/api/settings/notifications', { enabled: true, channel: 'SLACK', webhookUrl: 'file:///tmp/test' }],
      ['/api/migration/start', { integrationId: 'test', direction: 'INVALID' }],
      ['/api/sync/manual', {}],
      ['/api/integrations', { jiraProjectKey: 'TEST', jiraIssueType: 'Task', pollingIntervalSeconds: 0 }],
      ['/api/integrations', { jiraProjectKey: 'TEST', jiraIssueType: 'Task', pollingIntervalSeconds: 30.5 }]
    ] as const) {
      assert.equal((await f.app.inject({ method: 'POST', url, headers: admin, payload })).statusCode, 400, url);
    }
    assert.equal(f.db.getAllIntegrations().length, 0);
    assert.equal(f.db.claimNextJob(), null);
  } finally { await f.close(); }
});

test('DELETE /integrations/:id returns 404 for an unknown id and deletes an existing one', async () => {
  const f = await fixture();
  try {
    const missing = await f.app.inject({ method: 'DELETE', url: '/api/integrations/nope', headers: admin });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, 'Integration not found');
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: 'del', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) } });
    const ok = await f.app.inject({ method: 'DELETE', url: '/api/integrations/del', headers: admin });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().success, true);
    assert.equal(f.db.getIntegration('del'), null);
  } finally { await f.close(); }
});

test('POST /migration/cancel/:id returns 404 when the task is not running and success when cancelled', async () => {
  const f = await fixture({ management: 'test-management', migrationEngine: { cancelMigration: (id: string) => id === 'running' } });
  try {
    const missing = await f.app.inject({ method: 'POST', url: '/api/migration/cancel/idle', headers: admin });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, 'Migration task is not running');
    const ok = await f.app.inject({ method: 'POST', url: '/api/migration/cancel/running', headers: admin });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().success, true);
  } finally { await f.close(); }
});

test('POST /integrations ignores a client createdAt on create and preserves the original on update', async () => {
  const f = await fixture();
  try {
    const payload = { id: 'stamp', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...payload, createdAt: '2000-01-01T00:00:00.000Z' } });
    const created = f.db.getIntegration('stamp')!;
    assert.notEqual(created.createdAt, '2000-01-01T00:00:00.000Z');
    await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { ...payload, name: 'renamed', createdAt: '1999-01-01T00:00:00.000Z' } });
    const updated = f.db.getIntegration('stamp')!;
    assert.equal(updated.name, 'renamed');
    assert.equal(updated.createdAt, created.createdAt);
  } finally { await f.close(); }
});

test('POST /api/integrations/import and /import/external roll back atomically on mid-batch save failure', async t => {
  const f = await fixture();
  try {
    let calls = 0;
    const origSave = f.db.saveIntegration.bind(f.db);
    t.mock.method(f.db, 'saveIntegration', (rule: any) => {
      calls++;
      if (calls === 2) throw new Error('Simulated DB constraint failure');
      return origSave(rule);
    });

    const nativeRes = await f.app.inject({
      method: 'POST',
      url: '/api/integrations/import',
      headers: admin,
      payload: {
        format: 'jira-fresh-sync-hub/integrations',
        version: 1,
        integrations: [
          { name: 'One', jiraProjectKey: 'ONE', jiraIssueType: 'Task' },
          { name: 'Two', jiraProjectKey: 'TWO', jiraIssueType: 'Task' }
        ]
      }
    });
    assert.equal(nativeRes.statusCode, 500);
    assert.equal(f.db.getAllIntegrations().length, 0, 'native bulk import must roll back completely');

    calls = 0;
    const extRes = await f.app.inject({
      method: 'POST',
      url: '/api/integrations/import/external',
      headers: admin,
      payload: {
        triggers: { left: { configuration: { project: { key: 'PROJ' } } } },
        types: [
          { left: { name: 'Task' }, right: { name: 'Incident' } },
          { left: { name: 'Bug' }, right: { name: 'Incident' } }
        ]
      }
    });
    assert.equal(extRes.statusCode, 400);
    assert.equal(f.db.getAllIntegrations().length, 0, 'external bulk import must roll back completely');
  } finally { await f.close(); }
});
