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

test('the deletion settings default to absent, round-trip, are preserved when omitted and cleared by their defaults (JFSHD-114)', async () => {
  const f = await fixture();
  try {
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    const base = { id: 'delete-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    const settings = () => {
      const { onRemoteDelete, remoteDeleteClose, onCommentDelete } = f.db.getIntegration(base.id)!;
      return [onRemoteDelete, remoteDeleteClose, onCommentDelete];
    };
    assert.equal((await post(base)).statusCode, 200);
    assert.deepEqual(settings(), [undefined, undefined, undefined]);
    // A rule saved before these settings and saved again with the defaults the editor shows is not changed.
    assert.equal((await post({ ...base, onRemoteDelete: 'MARK_MISSING', onCommentDelete: 'IGNORE', remoteDeleteClose: { jiraStatus: 'Done' } })).statusCode, 200);
    assert.deepEqual(settings(), [undefined, undefined, undefined]);
    assert.equal(f.db.currentRuleVersion(base.id), 1);

    const remoteDeleteClose = { jiraStatus: 'Done', freshStatus: 5, addNote: true };
    const saved = await post({ ...base, onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { ...remoteDeleteClose, freshStatus: '5' }, onCommentDelete: 'MARK_DELETED' });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(settings(), ['CLOSE_COUNTERPART', remoteDeleteClose, 'MARK_DELETED']);
    assert.equal((await post(base)).statusCode, 200);
    assert.deepEqual(settings(), ['CLOSE_COUNTERPART', remoteDeleteClose, 'MARK_DELETED']);
    assert.equal((await post({ ...base, remoteDeleteClose: { ...remoteDeleteClose, addNote: false } })).statusCode, 200);
    assert.deepEqual(settings()[1], { jiraStatus: 'Done', freshStatus: 5 });

    assert.equal((await post({ ...base, onRemoteDelete: 'ADD_INTERNAL_NOTE' })).statusCode, 200);
    assert.deepEqual(settings(), ['ADD_INTERNAL_NOTE', undefined, 'MARK_DELETED']);
    assert.equal((await post({ ...base, onRemoteDelete: 'MARK_MISSING', onCommentDelete: 'IGNORE' })).statusCode, 200);
    assert.deepEqual(settings(), [undefined, undefined, undefined]);
  } finally { await f.close(); }
});

test('the deletion settings reject unknown values and a close without the status of a side the rule can close (JFSHD-114)', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...connections, ...payload } });
    for (const body of [{ onRemoteDelete: 'DELETE' }, { onCommentDelete: 'DELETE' }, { onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: ' ', freshStatus: 5 } },
      { onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Done', freshStatus: 0 } }]) {
      assert.equal((await post(body)).statusCode, 400, JSON.stringify(body));
    }
    const close = (direction: string, remoteDeleteClose?: object, enabled = true) => post({ direction, enabled, onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose });
    for (const [direction, remoteDeleteClose, error] of [
      ['BIDIRECTIONAL', { jiraStatus: 'Done' }, /Freshworks status/], ['BIDIRECTIONAL', { freshStatus: 5 }, /Jira status/],
      ['JIRA_TO_FRESH', { jiraStatus: 'Done' }, /Freshworks status/], ['FRESH_TO_JIRA', { freshStatus: 5 }, /Jira status/], ['BIDIRECTIONAL', undefined, /status/]
    ] as const) {
      for (const enabled of [true, false]) {
        const response = await close(direction, remoteDeleteClose, enabled);
        assert.equal(response.statusCode, 400, `${direction} ${JSON.stringify(remoteDeleteClose)} ${enabled}`);
        assert.match(response.json().error, error);
      }
    }
    assert.equal(f.db.getAllIntegrations().length, 0);
    assert.equal((await close('JIRA_TO_FRESH', { freshStatus: 5 })).statusCode, 200);
    assert.equal((await close('FRESH_TO_JIRA', { jiraStatus: 'Done' })).statusCode, 200);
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

test('jiraTransitionFields, jiraTransitionPaths and freshClosedStatuses are stored, returned and preserved when omitted', async () => {
  const f = await fixture();
  try {
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    const base = { id: 'transition-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    assert.equal((await post(base)).statusCode, 200);
    const created = f.db.getIntegration(base.id)!;
    assert.deepEqual([created.jiraTransitionFields, created.jiraTransitionPaths, created.freshClosedStatuses], [[], [], []]);

    const jiraTransitionFields = [
      { jiraStatus: 'Completed', field: 'resolution', value: 'As Design' },
      { jiraStatus: 'Completed', field: 'customfield_10116', value: '{"id":"10020"}' },
      { jiraStatus: 'In Progress', field: 'assignee', value: 'Ticket {{freshId}}' }
    ];
    const jiraTransitionPaths = [{ jiraStatus: 'Done', via: ['In Progress', 'In Review'] }, { jiraStatus: 'Completed', via: ['In Progress'] }];
    const saved = await post({ ...base, jiraTransitionFields, jiraTransitionPaths, freshClosedStatuses: [9000, '6', 7, 6] });
    assert.equal(saved.statusCode, 200, saved.body);
    // Closed codes are numbers, deduplicated and sorted.
    assert.deepEqual(saved.json().integration.freshClosedStatuses, [6, 7, 9000]);
    const listed = (await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations.find((r: any) => r.id === base.id);
    assert.deepEqual([listed.jiraTransitionFields, listed.jiraTransitionPaths, listed.freshClosedStatuses], [jiraTransitionFields, jiraTransitionPaths, [6, 7, 9000]]);

    assert.equal((await post(base)).statusCode, 200);
    const kept = f.db.getIntegration(base.id)!;
    assert.deepEqual([kept.jiraTransitionFields, kept.jiraTransitionPaths, kept.freshClosedStatuses], [jiraTransitionFields, jiraTransitionPaths, [6, 7, 9000]]);
    // What the API returns validates again unchanged (the dashboard posts a rule row back as it is).
    const again = await post(listed);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(f.db.getIntegration(base.id), { ...kept, updatedAt: f.db.getIntegration(base.id)!.updatedAt });

    assert.equal((await post({ ...base, jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [] })).statusCode, 200);
    const cleared = f.db.getIntegration(base.id)!;
    assert.deepEqual([cleared.jiraTransitionFields, cleared.jiraTransitionPaths, cleared.freshClosedStatuses], [[], [], []]);
  } finally { await f.close(); }
});

test('jiraTransitionFields validation rejects blank, oversized, duplicate and engine-owned fields', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (jiraTransitionFields: unknown) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { jiraProjectKey: 'TEST', jiraIssueType: 'Task', jiraTransitionFields, ...connections } });
    const row = { jiraStatus: 'Done', field: 'resolution', value: 'Fixed' };
    const rejected: unknown[] = [
      [{ ...row, jiraStatus: '  ' }], [{ ...row, jiraStatus: 'x'.repeat(256) }],
      [{ ...row, field: '' }], [{ ...row, field: 'custom field' }], [{ ...row, field: 'resolution;' }], [{ ...row, field: 'x'.repeat(256) }],
      [{ ...row, value: '' }], [{ ...row, value: '   ' }], [{ ...row, value: 'x'.repeat(2001) }],
      [row, { ...row, jiraStatus: ' done ', field: 'Resolution', value: 'Other' }],
      Array.from({ length: 21 }, (_, index) => ({ ...row, field: `customfield_${index}` })),
      ...['status', 'summary', 'description', 'issuetype', 'project', 'comment', ' Status ', 'ISSUETYPE'].map(field => [{ ...row, field }]),
      [{ jiraStatus: 'Done', field: 'resolution' }], 'resolution'
    ];
    for (const body of rejected) assert.equal((await post(body)).statusCode, 400, JSON.stringify(body).slice(0, 120));
    const accepted: unknown[] = [
      Array.from({ length: 20 }, (_, index) => ({ ...row, field: `customfield_${index}` })),
      [row, { ...row, jiraStatus: 'Closed' }], [{ ...row, field: 'custom-field.1_x', value: 'x'.repeat(2000) }], [{ ...row, jiraStatus: 'x'.repeat(255) }]
    ];
    for (const body of accepted) assert.equal((await post(body)).statusCode, 200, JSON.stringify(body).slice(0, 120));
  } finally { await f.close(); }
});

test('jiraTransitionPaths validation rejects blank, oversized, duplicate and self-referencing paths', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (jiraTransitionPaths: unknown) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { jiraProjectKey: 'TEST', jiraIssueType: 'Task', jiraTransitionPaths, ...connections } });
    const row = { jiraStatus: 'Done', via: ['In Progress'] };
    const rejected: unknown[] = [
      [{ ...row, jiraStatus: ' ' }], [{ ...row, via: [] }], [{ ...row, via: ['A', 'B', 'C'] }], [{ ...row, via: ['  '] }], [{ ...row, via: 'In Progress' }],
      [{ ...row, via: ['x'.repeat(256)] }], [{ ...row, jiraStatus: 'x'.repeat(256) }],
      [{ ...row, via: ['done'] }], [{ ...row, via: ['In Progress', 'in progress'] }],
      [row, { jiraStatus: ' DONE ', via: ['In Review'] }],
      Array.from({ length: 21 }, (_, index) => ({ ...row, jiraStatus: `Status ${index}` }))
    ];
    for (const body of rejected) assert.equal((await post(body)).statusCode, 400, JSON.stringify(body).slice(0, 120));
    const accepted: unknown[] = [
      Array.from({ length: 20 }, (_, index) => ({ ...row, jiraStatus: `Status ${index}` })),
      [{ ...row, via: ['In Progress', 'In Review'] }], [row, { jiraStatus: 'Closed', via: ['In Progress'] }]
    ];
    for (const body of accepted) assert.equal((await post(body)).statusCode, 200, JSON.stringify(body).slice(0, 120));
  } finally { await f.close(); }
});

test('freshClosedStatuses accepts custom codes from 6 as numbers or digit strings and rejects anything else', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (freshClosedStatuses: unknown) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { id: 'closed-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', freshClosedStatuses, ...connections } });
    const rejected: unknown[] = [
      [2], [4], [5], [0], [-6], ['5'], [6.5], ['6.5'], ['-7'], [''], [' 6'], ['six'], [null], [2147483648], 6,
      Array.from({ length: 51 }, (_, index) => 6 + index)
    ];
    for (const body of rejected) assert.equal((await post(body)).statusCode, 400, JSON.stringify(body));
    for (const [body, stored] of [
      [['6'], [6]], [[2147483647], [2147483647]], [[8, '7', 8, '6'], [6, 7, 8]],
      [Array.from({ length: 50 }, (_, index) => 6 + index), Array.from({ length: 50 }, (_, index) => 6 + index)]
    ] as const) {
      const res = await post(body);
      assert.equal(res.statusCode, 200, JSON.stringify(body));
      assert.deepEqual(f.db.getIntegration('closed-rule')!.freshClosedStatuses, stored);
    }
  } finally { await f.close(); }
});

test('titleTemplates, commentHeaderTemplates and labelTagFilter are stored, preserved when omitted, cleared by null and normalised', async () => {
  const f = await fixture();
  try {
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    const base = { id: 'template-rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...addConnections(f.db) };
    assert.equal((await post(base)).statusCode, 200);
    const created = f.db.getIntegration(base.id)!;
    assert.deepEqual([created.titleTemplates, created.commentHeaderTemplates, created.labelTagFilter], [undefined, undefined, undefined]);

    const titleTemplates = { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' };
    const commentHeaderTemplates = { freshNote: '{{author}} on {{jiraKey}} at {{timestamp}}:', jiraComment: false };
    const labelTagFilter = { mode: 'DENY', patterns: ['internal-*', 'Routing'] };
    const saved = await post({ ...base, titleTemplates, commentHeaderTemplates, labelTagFilter: { ...labelTagFilter, patterns: [' internal-* ', 'Routing'] } });
    assert.equal(saved.statusCode, 200, saved.body);
    const stored = f.db.getIntegration(base.id)!;
    assert.deepEqual([stored.titleTemplates, stored.commentHeaderTemplates, stored.labelTagFilter], [titleTemplates, commentHeaderTemplates, labelTagFilter]);

    assert.equal((await post(base)).statusCode, 200);
    const kept = f.db.getIntegration(base.id)!;
    assert.deepEqual([kept.titleTemplates, kept.commentHeaderTemplates, kept.labelTagFilter], [titleTemplates, commentHeaderTemplates, labelTagFilter]);
    // What the API returns validates again unchanged.
    const listed = (await f.app.inject({ url: '/api/integrations', headers: admin })).json().integrations.find((r: any) => r.id === base.id);
    const again = await post(listed);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(f.db.getIntegration(base.id), { ...kept, updatedAt: f.db.getIntegration(base.id)!.updatedAt });

    // A blank title template is unset; an object left without entries is no setting at all.
    assert.equal((await post({ ...base, titleTemplates: { freshSubject: '   ', jiraSummary: titleTemplates.jiraSummary }, commentHeaderTemplates: {} })).statusCode, 200);
    const normalised = f.db.getIntegration(base.id)!;
    assert.deepEqual(normalised.titleTemplates, { jiraSummary: titleTemplates.jiraSummary });
    assert.equal(normalised.commentHeaderTemplates, undefined);
    assert.equal((await post({ ...base, titleTemplates: { jiraSummary: '' } })).statusCode, 200);
    assert.equal(f.db.getIntegration(base.id)!.titleTemplates, undefined);

    assert.equal((await post({ ...base, titleTemplates, commentHeaderTemplates })).statusCode, 200);
    assert.equal((await post({ ...base, titleTemplates: null, commentHeaderTemplates: null, labelTagFilter: null })).statusCode, 200);
    const cleared = f.db.getIntegration(base.id)!;
    assert.deepEqual([cleared.titleTemplates, cleared.commentHeaderTemplates, cleared.labelTagFilter], [undefined, undefined, undefined]);
  } finally { await f.close(); }
});

test('titleTemplates, commentHeaderTemplates and labelTagFilter validation names the field and rejects invalid templates and patterns', async () => {
  const f = await fixture();
  try {
    const connections = addConnections(f.db);
    const post = (payload: any) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload: { jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...payload, ...connections } });
    const rejected: Array<[unknown, string]> = [
      [{ titleTemplates: { freshSubject: '[{{jiraKey}}]' } }, 'titleTemplates.freshSubject must contain {{summary}} exactly once'],
      [{ titleTemplates: { freshSubject: '{{summary}} {{summary}}' } }, 'titleTemplates.freshSubject must contain {{summary}} exactly once'],
      [{ titleTemplates: { jiraSummary: '{{subject}} {{jiraKey}}' } }, 'titleTemplates.jiraSummary may only use {{subject}}, {{freshId}}; unknown {{jiraKey}}'],
      [{ titleTemplates: { freshSubject: '{{summary}} {{freshId}}' } }, 'unknown {{freshId}}'],
      [{ titleTemplates: { freshSubject: '[###{{jiraKey}}] {{summary}}' } }, 'titleTemplates.freshSubject must not contain "[###"'],
      [{ titleTemplates: { freshSubject: '{{summary}}' + 'x'.repeat(245) } }, 'titleTemplates.freshSubject must be at most 255 characters'],
      [{ titleTemplates: { freshSubject: '{{summary}}', other: 'x' } }, ''],
      [{ titleTemplates: { freshSubject: 5 } }, ''],
      [{ titleTemplates: { jiraSummary: 'FS-{{freshId}}\n{{subject}}' } }, 'titleTemplates.jiraSummary must be a single line'],
      [{ commentHeaderTemplates: { freshNote: 'By {{author}}\non {{jiraKey}}' } }, 'commentHeaderTemplates.freshNote must be a single line'],
      [{ commentHeaderTemplates: { jiraComment: 'From {{author}}\r' } }, 'commentHeaderTemplates.jiraComment must be a single line'],
      [{ commentHeaderTemplates: { jiraComment: '   ' } }, 'commentHeaderTemplates.jiraComment must not be blank'],
      [{ commentHeaderTemplates: { jiraComment: '{{author}} {{email}}' } }, 'unknown {{email}}'],
      [{ commentHeaderTemplates: { freshNote: '[###x] {{author}}' } }, 'commentHeaderTemplates.freshNote must not contain "[###"'],
      [{ commentHeaderTemplates: { freshNote: 'x'.repeat(201) } }, 'commentHeaderTemplates.freshNote must be at most 200 characters'],
      [{ commentHeaderTemplates: { freshNote: true } }, ''],
      [{ commentHeaderTemplates: { freshNote: 'a', jiraNote: 'b' } }, ''],
      [{ labelTagFilter: { mode: 'ALLOW', patterns: [] } }, 'labelTagFilter needs at least one pattern'],
      [{ labelTagFilter: { mode: 'ALLOW', patterns: ['  '] } }, 'labelTagFilter patterns must not be blank'],
      [{ labelTagFilter: { mode: 'ALLOW', patterns: ['x'.repeat(101)] } }, 'labelTagFilter patterns must be at most 100 characters'],
      [{ labelTagFilter: { mode: 'ALLOW', patterns: Array.from({ length: 51 }, (_, index) => `p${index}`) } }, 'labelTagFilter takes at most 50 patterns'],
      [{ labelTagFilter: { mode: 'BLOCK', patterns: ['a'] } }, ''],
      [{ labelTagFilter: { patterns: ['a'] } }, ''],
      [{ labelTagFilter: { mode: 'ALLOW', patterns: ['a'], extra: true } }, '']
    ];
    for (const [body, message] of rejected) {
      const res = await post(body);
      assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 120));
      if (message) assert.ok(res.body.includes(JSON.stringify(message).slice(1, -1)), `${JSON.stringify(body).slice(0, 120)}: ${res.body.slice(0, 400)}`);
    }
    const accepted: unknown[] = [
      { titleTemplates: { freshSubject: '{{summary}}' } }, { titleTemplates: { jiraSummary: '{{subject}} (FS-{{freshId}}) {{freshId}}' } },
      { titleTemplates: { freshSubject: '{{summary}}' + 'x'.repeat(244) } }, { titleTemplates: { freshSubject: '{{ summary }} {{summary}}' } },
      { commentHeaderTemplates: { freshNote: false, jiraComment: '{{author}} {{timestamp}} {{jiraKey}} {{freshId}}' } },
      { commentHeaderTemplates: { freshNote: 'x'.repeat(200) } },
      { labelTagFilter: { mode: 'ALLOW', patterns: ['sync-*'] } },
      { labelTagFilter: { mode: 'DENY', patterns: Array.from({ length: 50 }, (_, index) => `${'p'.repeat(98)}${index}`.slice(-100)) } }
    ];
    for (const body of accepted) assert.equal((await post(body)).statusCode, 200, JSON.stringify(body).slice(0, 120));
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
