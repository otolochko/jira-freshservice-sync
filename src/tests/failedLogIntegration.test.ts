import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';

/** FAILED log rows carry the integration and the counterpart id of a known link. */

const OLD = '2025-01-01T00:00:00Z';
const NEW = '2025-02-01T00:00:00Z';
const freshState = { subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null };
const jiraFields = (summary: string, updated: string) => ({ project: { key: 'P' }, summary, description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' }, updated });

function fixture() {
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] };
  const link: any = { id: 'pair', integrationId: 'i', freshTicketId: 1, jiraIssueKey: 'P-1', metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} }
  } };
  const logs: any[] = [];
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getSyncLinkByFreshId: () => link,
    getIntegration: () => rule, saveSyncLink: () => {}, addLog: (log: any) => logs.push(log) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  return { engine, logs };
}

test('Jira → Freshworks failure log carries integrationId and freshId', async () => {
  const f = fixture();
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => ({ id: 1, ...freshState, updated_at: OLD }),
    updateTicket: async () => { throw new Error('boom'); } } });
  await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: jiraFields('edited in Jira', NEW) } }));
  const failed = f.logs.filter(log => log.status === 'FAILED');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].integrationId, 'i');
  assert.equal(failed[0].jiraKey, 'P-1');
  assert.equal(failed[0].freshId, 1);
});

test('Freshworks → Jira failure log carries integrationId and jiraKey', async () => {
  const f = fixture();
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => ({ key: 'P-1', fields: jiraFields('subject', OLD) }),
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => { throw new Error('boom'); } } });
  await assert.rejects(f.engine.handleFreshEvent({ ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: NEW } }));
  const failed = f.logs.filter(log => log.status === 'FAILED');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].integrationId, 'i');
  assert.equal(failed[0].freshId, 1);
  assert.equal(failed[0].jiraKey, 'P-1');
});
