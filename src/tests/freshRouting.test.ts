import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { matchesFreshNewItem } from '../services/sync/freshRouting.js';
import { addConnections } from './helpers/connections.js';

function rule(id: string, type?: string): any {
  return { id, name: id, enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'FRESH_TO_JIRA',
    conflictResolution: 'FRESH_WINS', freshTicketType: type, fieldMappings: [], statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    pairingCommentEnabled: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}

test('new Freshworks routing checks type, department, group and direction', () => {
  const scoped = { ...rule('r', 'Service Request'), freshDepartmentId: 7, freshGroupId: 8 };
  const ticket = { type: 'service request', department_id: 7, group_id: 8 };
  assert.equal(matchesFreshNewItem(scoped, ticket), true);
  for (const changes of [{ type: 'Incident' }, { type: undefined }, { department_id: 9 }, { group_id: 9 }]) {
    assert.equal(matchesFreshNewItem(scoped, { ...ticket, ...changes }), false);
  }
  assert.equal(matchesFreshNewItem({ ...scoped, direction: 'JIRA_TO_FRESH' }, ticket), false);
  assert.equal(matchesFreshNewItem(rule('any'), {}), true);
});

test('new Freshdesk routing checks company and product; a ticket without one matches no rule that names it', () => {
  const ticket = { company_id: 5, product_id: 6 };
  const scoped = { ...rule('r'), freshCompanyId: 5, freshProductId: 6 };
  assert.equal(matchesFreshNewItem(scoped, ticket), true);
  for (const changes of [{ company_id: 7 }, { company_id: null }, { company_id: undefined }, { product_id: 7 }, { product_id: null }]) {
    assert.equal(matchesFreshNewItem(scoped, { ...ticket, ...changes }), false, JSON.stringify(changes));
  }
  assert.equal(matchesFreshNewItem({ ...rule('r'), freshCompanyId: 5 }, { company_id: 5, product_id: null }), true);
  // The database returns null for a rule without one.
  assert.equal(matchesFreshNewItem({ ...rule('r'), freshCompanyId: null, freshProductId: null } as any, { company_id: null }), true);
});

test('a ticket of another company or product is skipped with the reason, and a linked one keeps syncing after it moves', async () => {
  const db = new AppDatabase(':memory:');
  const ids = addConnections(db);
  db.saveIntegration({ ...rule('acme'), ...ids, freshCompanyId: 5, freshProductId: 6 });
  let creates = 0;
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: { createIssue: async () => ({ id: String(++creates), key: `P-${creates}` }), transitionIssueToStatus: async () => true },
    freshClient: {}, ...ids });
  const sync = async (id: number, company_id: number | null, product_id: number | null) => {
    let reason = '';
    await engine.handleFreshEvent({ integrationId: 'acme', onDiagnostic: (d: any) => { reason = d.reason; },
      ticket: { id, subject: 'test', description: '<p>body</p>', priority: 2, status: 2, responder_id: null, company_id, product_id } });
    return reason;
  };
  try {
    assert.equal(await sync(1, 9, 6), "Ticket company ID '9' does not match rule company ID '5'");
    assert.equal(await sync(1, null, 6), "Ticket company ID 'none' does not match rule company ID '5'");
    assert.equal(await sync(1, 5, 8), "Ticket product ID '8' does not match rule product ID '6'");
    assert.equal(creates, 0);
    await sync(1, 5, 6);
    assert.equal(creates, 1);
    await sync(1, 9, 8);
    assert.equal(creates, 1);
    assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!.integrationId, 'acme');
  } finally { db.close(); }
});

test('unlinked Incident and Service Request use separate integrations; linked records retain ownership', async () => {
  const db = new AppDatabase(':memory:');
  const ids = addConnections(db);
  db.saveIntegration({ ...rule('incident', 'Incident'), ...ids });
  db.saveIntegration({ ...rule('request', 'Service Request'), ...ids });
  let creates = 0;
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const jira: any = { createIssue: async () => ({ id: String(++creates), key: `P-${creates}` }),
    transitionIssueToStatus: async () => true };
  const clientIntegrationIds: string[] = [];
  engine.getClients = (integrationId: string) => {
    clientIntegrationIds.push(integrationId);
    return { jiraClient: jira, freshClient: {} as any, ...ids };
  };
  const ticket = (id: number, type: string) => ({ id, type, subject: 'test', description: '<p>body</p>',
    priority: 2, status: 2, responder_id: null });
  try {
    assert.equal(await engine.handleFreshEvent({ ticket: ticket(1, 'Incident'), integrationId: 'incident' }), true);
    assert.equal(await engine.handleFreshEvent({ ticket: ticket(2, 'Service Request'), integrationId: 'request' }), true);
    assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!.integrationId, 'incident');
    assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 2)!.integrationId, 'request');
    assert.equal(await engine.handleFreshEvent({ ticket: ticket(3, 'Service Request'), integrationId: 'incident' }), false);
    assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 3), null);
    assert.equal(creates, 2);
    await engine.handleFreshEvent({ ticket: ticket(1, 'Service Request'), integrationId: 'incident' });
    assert.equal(creates, 2);
    assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!.integrationId, 'incident');
    assert.deepEqual(clientIntegrationIds, ['incident', 'request', 'incident', 'incident']);
  } finally { db.close(); }
});
