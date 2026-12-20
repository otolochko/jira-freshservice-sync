import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { handleJiraSubtask } from '../services/sync/subtaskSync.js';
import { itemFailure } from '../services/sync/sideEffectHelpers.js';

/**
 * JFSHD-210: a provider rate limit inside a run is a deferral, not a failure (Project Pitfalls §20). The queue worker and
 * historical migration run the record again once the site's pause ends, so the run writes no FAILED entry, reports no
 * FAILED diagnostic and sends no failure alert. Other errors still do (syncLogErrorSanitizing.test.ts).
 */

const rateLimited = () => Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } } });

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
  const alerts: any[] = [];
  const diagnostics: any[] = [];
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getSyncLinkByFreshId: () => link,
    getIntegration: () => rule, saveSyncLink: () => {}, addLog: (log: any) => logs.push(log) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async (alert: any) => { alerts.push(alert); } } as any);
  const onDiagnostic = (d: any) => diagnostics.push(d);
  return { engine, db, rule, logs, alerts, diagnostics, onDiagnostic };
}

test('Jira → Freshworks: a 429 is rethrown unchanged, with no FAILED entry, diagnostic or alert', async () => {
  const f = fixture();
  const error = rateLimited();
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => ({ id: 1, ...freshState, updated_at: OLD }),
    updateTicket: async () => { throw error; } } });
  await assert.rejects(f.engine.handleJiraEvent({ onDiagnostic: f.onDiagnostic, issue: { key: 'P-1', fields: jiraFields('edited in Jira', NEW) } }),
    (actual: unknown) => actual === error);
  assert.deepEqual(f.logs.filter(log => log.status === 'FAILED'), []);
  assert.deepEqual(f.diagnostics.filter(d => d.status === 'FAILED'), []);
  assert.deepEqual(f.alerts, []);
});

test('Freshworks → Jira: a 429 is rethrown unchanged, with no FAILED entry, diagnostic or alert', async () => {
  const f = fixture();
  const error = rateLimited();
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => ({ key: 'P-1', fields: jiraFields('subject', OLD) }),
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => { throw error; } } });
  await assert.rejects(f.engine.handleFreshEvent({ onDiagnostic: f.onDiagnostic, ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: NEW } }),
    (actual: unknown) => actual === error);
  assert.deepEqual(f.logs.filter(log => log.status === 'FAILED'), []);
  assert.deepEqual(f.diagnostics.filter(d => d.status === 'FAILED'), []);
  assert.deepEqual(f.alerts, []);
});

test('Jira sub-task: a 429 is rethrown unchanged with no FAILED entry', async () => {
  const f = fixture();
  const error = rateLimited();
  f.rule.subtaskSync = { enabled: true };
  f.db.getSyncedTaskByJiraKey = () => { throw error; };
  await assert.rejects(handleJiraSubtask(f.db, { key: 'P-2', fields: { parent: { key: 'P-1' }, summary: 'sub', status: { name: 'Open' } } } as any, {} as any, {} as any, 'jira-connection'),
    (actual: unknown) => actual === error);
  assert.deepEqual(f.logs, []);
});

test('a rate-limited comment, attachment or sub-task item is kept for the run\'s error but not logged as failed', () => {
  const logs: any[] = [];
  const db: any = { addLog: (log: any) => logs.push(log) };
  const failures: unknown[] = [];
  const limited = rateLimited();
  itemFailure(db, failures, limited, 'SYNC_COMMENTS', 'pair', 10);
  assert.deepEqual(failures, [limited]);
  assert.equal(logs.length, 0);
  // Any other error is still a failed delivery.
  const broken = Object.assign(new Error('Bad Request'), { response: { status: 400, headers: {} } });
  itemFailure(db, failures, broken, 'SYNC_ATTACHMENTS', 'pair', 11);
  assert.deepEqual(failures, [limited, broken]);
  assert.deepEqual(logs.map(log => [log.action, log.status]), [['SYNC_ATTACHMENTS', 'FAILED']]);
});
