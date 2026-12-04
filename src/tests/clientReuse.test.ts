import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/** Provider clients live across events so the editmeta cache works, and follow a settings change. */

test('the engine reuses its clients until the provider settings change', (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const engine = new SyncEngine(db);
  const rule: any = { id: 'rule', name: 'Reuse', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] };
  db.saveIntegration(rule);
  assert.equal(engine.getClients('rule'), null, 'an integration without connections has no clients');
  const jiraConnectionId = addJiraConnection(db, { config: { baseUrl: 'https://one.atlassian.net', email: 'bot@example.com', apiToken: 'a' } });
  const freshConnectionId = addFreshConnection(db, { config: { platform: 'freshservice', domain: 'one.freshservice.com', apiKey: 'k' } });
  saveConnectedIntegration(db, rule, { jiraConnectionId, freshConnectionId });
  const first = engine.getClients('rule')!;
  assert.equal(engine.getClients('rule')!.jiraClient, first.jiraClient);
  assert.equal(engine.getClients('rule')!.freshClient, first.freshClient);

  // Rotating one connection's secret replaces only that connection's client.
  addJiraConnection(db, { id: jiraConnectionId, config: { baseUrl: 'https://one.atlassian.net', email: 'bot@example.com', apiToken: 'rotated' } });
  const second = engine.getClients('rule')!;
  assert.notEqual(second.jiraClient, first.jiraClient);
  assert.equal(second.freshClient, first.freshClient);
});

test('the engine puts each connection into the rate-limit bucket of its site, also after a site move', (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const pause = new RateLimitPause();
  const engine = new SyncEngine(db, undefined, pause);
  const rule = (id: string): any => ({ id, name: id, enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] });
  const freshConnectionId = addFreshConnection(db);
  const j1 = addJiraConnection(db, { config: { baseUrl: 'https://one.atlassian.net' } });
  const j2 = addJiraConnection(db, { config: { baseUrl: 'https://ONE.atlassian.net/', email: 'service@example.com' } });
  saveConnectedIntegration(db, rule('A'), { jiraConnectionId: j1, freshConnectionId });
  saveConnectedIntegration(db, rule('B'), { jiraConnectionId: j2, freshConnectionId });
  engine.getClients('A');
  engine.getClients('B');
  pause.pause(j1, 60);
  assert.ok(pause.remainingMs(j2) > 0, 'a connection to the same site shares the pause');
  assert.equal(pause.remainingMs(freshConnectionId), 0);

  addJiraConnection(db, { id: j2, config: { baseUrl: 'https://two.atlassian.net', email: 'service@example.com' } });
  engine.getClients('B');
  assert.equal(pause.remainingMs(j2), 0, 'after moving to another site it no longer does');
});

test('metadata routes and sync share one client per connection', (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const pause = new RateLimitPause();
  const engine = new SyncEngine(db, undefined, pause);
  const jiraConnectionId = addJiraConnection(db, { config: { baseUrl: 'https://one.atlassian.net' } });
  const freshConnectionId = addFreshConnection(db);
  const jira = engine.jiraClientFor(jiraConnectionId, db.getJiraConnectionConfig(jiraConnectionId)!);
  const fresh = engine.freshClientFor(freshConnectionId, db.getFreshConnectionConfig(freshConnectionId)!);
  const both = engine.clientsForConnections(jiraConnectionId, freshConnectionId)!;
  assert.equal(both.jiraClient, jira);
  assert.equal(both.freshClient, fresh);

  // A connection reached only through a metadata route is registered under its site, like one used by a rule.
  const sibling = addJiraConnection(db, { config: { baseUrl: 'https://ONE.atlassian.net/', email: 'other@example.com' } });
  engine.jiraClientFor(sibling, db.getJiraConnectionConfig(sibling)!);
  pause.pause(jiraConnectionId, 60);
  assert.ok(pause.remainingMs(sibling) > 0);
});

test('editmeta is fetched once per issue within its lifetime and the cache stays bounded', async () => {
  const jira: any = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' });
  let calls = 0;
  jira.client = { get: async () => { calls++; return { data: { fields: { customfield_1: {} } } }; } };
  await jira.getEditMeta('P-1');
  await jira.getEditMeta('P-1');
  assert.equal(calls, 1);
  for (let i = 2; i <= 400; i++) await jira.getEditMeta(`P-${i}`);
  assert.ok(jira.editMetaCache.size <= 200);
  assert.ok(jira.editMetaCache.has('P-400'), 'the newest entry is kept');
  assert.ok(!jira.editMetaCache.has('P-1'), 'the oldest entry is dropped');
});

test('a Freshworks → Jira update reuses the Jira issue it already read for the ticket-id field check', async () => {
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], jiraCustomFieldForTicketId: 'customfield_9' };
  const link: any = { id: 'pair', integrationId: 'i', freshTicketId: 1, jiraIssueKey: 'P-1', metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} }
  } };
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), getSyncLinkByFreshId: () => link,
    getIntegration: () => rule, saveSyncLink: () => {}, addLog: () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  let reads = 0;
  const updates: any[] = [];
  engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => { reads++; return { key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject', description: null,
      assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' }, updated: '2025-01-01T00:00:00Z' } }; },
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: any, fields: any) => { updates.push(fields); } } });
  await engine.handleFreshEvent({ ticket: { id: 1, subject: 'edited in Fresh', description: '<p>body</p>', status: 2, priority: 2,
    responder_id: null, updated_at: '2025-02-01T00:00:00Z' } });
  assert.equal(updates[0].customfield_9, '1');
  assert.equal(reads, 2, 'one read for the conflict check, one read-back after the update');
});
