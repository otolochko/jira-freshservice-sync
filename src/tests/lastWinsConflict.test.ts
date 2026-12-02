import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';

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
  return { engine, link, logs };
}

test('LAST_WINS Jira→Fresh: a newer Freshworks timestamp without field changes does not block the Jira edit', async () => {
  const f = fixture();
  const updates: any[] = [];
  // Freshworks was touched later (a note or our own write) but its fields still match what we last saw.
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => ({ id: 1, ...freshState, updated_at: NEW }),
    updateTicket: async (_: number, payload: any) => { updates.push(payload); return { id: 1, ...freshState, ...payload }; } } });
  await f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: jiraFields('edited in Jira', OLD) } });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].subject, 'edited in Jira');
});

test('LAST_WINS Jira→Fresh: a newer Freshworks field edit still wins', async () => {
  const f = fixture();
  let updates = 0;
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => ({ id: 1, ...freshState, subject: 'edited in Fresh', updated_at: NEW }),
    updateTicket: async () => { updates++; } } });
  await f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: jiraFields('edited in Jira', OLD) } });
  assert.equal(updates, 0);
});

test('LAST_WINS Fresh→Jira: a newer Jira timestamp without field changes does not block the Freshworks edit', async () => {
  const f = fixture();
  const updates: any[] = [];
  // Jira was touched later by a comment (for example our own synced note); its fields are unchanged.
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => ({ key: 'P-1', fields: jiraFields('subject', NEW) }),
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: any, fields: any) => { updates.push(fields); } } });
  await f.engine.handleFreshEvent({ ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: OLD } });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].summary, 'edited in Fresh');
});

test('LAST_WINS Fresh→Jira: a newer Jira field edit still wins', async () => {
  const f = fixture();
  let updates = 0;
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => ({ key: 'P-1', fields: jiraFields('edited in Jira', NEW) }),
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => { updates++; } } });
  await f.engine.handleFreshEvent({ ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: OLD } });
  assert.equal(updates, 0);
});

test('LAST_WINS Jira→Fresh: an unchanged linked record makes no Freshworks fetch', async () => {
  const f = fixture();
  let fetches = 0;
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => { fetches++; return { id: 1, ...freshState, updated_at: NEW }; },
    updateTicket: async (_: number, payload: any) => ({ id: 1, ...freshState, ...payload }) } });
  const event = { issue: { key: 'P-1', fields: jiraFields('edited in Jira', OLD) }, triggerSource: 'POLLING' };
  await f.engine.handleJiraEvent(event); // establishes the checksum
  fetches = 0;
  assert.equal(await f.engine.handleJiraEvent(event), true);
  assert.equal(fetches, 0);
});

test('LAST_WINS Fresh→Jira: an unchanged linked record makes no Jira fetch', async () => {
  const f = fixture();
  let fetches = 0;
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => { fetches++; return { key: 'P-1', fields: jiraFields('subject', NEW) }; },
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => {} } });
  const event = { ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: OLD }, triggerSource: 'POLLING' };
  await f.engine.handleFreshEvent(event); // establishes the checksum
  fetches = 0;
  assert.equal(await f.engine.handleFreshEvent(event), true);
  assert.equal(fetches, 0);
});
