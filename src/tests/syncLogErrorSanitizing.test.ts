import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AxiosError } from 'axios';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { handleJiraSubtask } from '../services/sync/subtaskSync.js';
import { addJiraConnection } from './helpers/connections.js';

/** Provider error text reaches the sync log, diagnostics, alerts and API replies only after sanitizing. */

const SECRETS = /c2VjcmV0|LEAKME123/;

/** A provider rejection whose message carries credentials and whose body explains the cause. */
const providerError = () => new AxiosError(
  'Request failed with status code 400 (Authorization: Basic c2VjcmV0, https://example.invalid/x?token=LEAKME123)', 'ERR_BAD_REQUEST',
  { headers: {} } as never, {},
  { status: 400, statusText: '', headers: {}, config: { headers: {} },
    data: { description: 'Validation failed', errors: [{ field: 'business_rules', message: 'Resolution Note is required', code: 'invalid_value' }] } } as never
);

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
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getSyncLinkByFreshId: () => link,
    getIntegration: () => rule, saveSyncLink: () => {}, addLog: (log: any) => logs.push(log) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async (alert: any) => { alerts.push(alert); } } as any);
  return { engine, db, rule, logs, alerts };
}

function assertSanitized(text: string) {
  assert.match(text, /^HTTP 400 Field Validation Error: business_rules \(invalid_value\): Resolution Note is required/);
  assert.doesNotMatch(text, SECRETS);
}

test('Jira → Freshworks failure: log, diagnostic and alert carry the sanitized provider reason', async () => {
  const f = fixture();
  f.engine.getClients = () => ({ jiraClient: {}, freshClient: {
    getTicket: async () => ({ id: 1, ...freshState, updated_at: OLD }),
    updateTicket: async () => { throw providerError(); } } });
  const diagnostics: any[] = [];
  await assert.rejects(f.engine.handleJiraEvent({ onDiagnostic: (d: any) => diagnostics.push(d), issue: { key: 'P-1', fields: jiraFields('edited in Jira', NEW) } }));
  const failed = f.logs.filter(log => log.status === 'FAILED');
  assert.equal(failed.length, 1);
  assertSanitized(failed[0].error);
  assert.deepEqual(diagnostics.map(d => d.status), ['FAILED']);
  assertSanitized(diagnostics[0].reason);
  assert.equal(f.alerts.length, 1);
  assertSanitized(f.alerts[0].error);
});

test('Freshworks → Jira failure: log, diagnostic and alert carry the sanitized provider reason', async () => {
  const f = fixture();
  f.engine.getClients = () => ({ freshClient: {}, jiraClient: {
    getIssue: async () => ({ key: 'P-1', fields: jiraFields('subject', OLD) }),
    validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => { throw providerError(); } } });
  const diagnostics: any[] = [];
  await assert.rejects(f.engine.handleFreshEvent({ onDiagnostic: (d: any) => diagnostics.push(d), ticket: { id: 1, ...freshState, subject: 'edited in Fresh', updated_at: NEW } }));
  const failed = f.logs.filter(log => log.status === 'FAILED');
  assert.equal(failed.length, 1);
  assertSanitized(failed[0].error);
  assertSanitized(diagnostics[0].reason);
  assertSanitized(f.alerts[0].error);
});

test('Jira sub-task failure: the log carries the sanitized provider reason', async () => {
  const f = fixture();
  // Any failure inside the handler reaches the same catch; the first lookup is the simplest one to fail.
  f.rule.subtaskSync = { enabled: true };
  f.db.getSyncedTaskByJiraKey = () => { throw providerError(); };
  await assert.rejects(handleJiraSubtask(f.db, { key: 'P-2', fields: { parent: { key: 'P-1' }, summary: 'sub', status: { name: 'Open' } } } as any, {} as any, {} as any, 'jira-connection'));
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0].action, 'SYNC_SUBTASK');
  assertSanitized(f.logs[0].error);
});

test('API: a provider failure behind a metadata route is answered with the sanitized reason', async t => {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  t.after(async () => {
    await app.close();
    db.close();
    if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN;
    else process.env.MANAGEMENT_API_TOKEN = prior;
  });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: new AlertService(db) });
  const connectionId = addJiraConnection(db, { config: { baseUrl: 'https://example.invalid', email: 'bot@example.invalid', apiToken: 'dummy' } });
  t.mock.method(JiraClient.prototype, 'getAllProjects', async () => { throw providerError(); });
  const res = await app.inject({ url: `/api/jira/projects?connectionId=${connectionId}`, headers: { authorization: 'Bearer test-management' } });
  assert.equal(res.statusCode, 500);
  assertSanitized(res.json().error);
});
