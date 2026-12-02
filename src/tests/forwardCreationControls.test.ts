import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';

function fixture(fieldMappings: any[], overrides: Record<string, any> = {}) {
  const rule: any = {
    id: 'rule', enabled: true, name: 'test', jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS', fieldMappings,
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 3 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 4 }],
    userSync: { autoMapByEmail: false, userMappings: [], fallbackFreshUserId: 99 },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false }, ...overrides
  };
  const issue: any = {
    id: '1', key: 'P-1', fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Source title',
      description: descriptionToAdf('<p>Private source description</p>'), status: { name: 'Open' },
      priority: { name: 'Medium' }, assignee: null, updated: '2026-01-02T00:00:00Z'
    }
  };
  const storage = new AppDatabase(':memory:');
  const ids = saveConnectedIntegration(storage, { name: 'Forward', ...rule });
  const db: any = {
    getCreationIntent: storage.getCreationIntent.bind(storage),
    beginCreationIntent: storage.beginCreationIntent.bind(storage),
    setCreationIntentResult: storage.setCreationIntentResult.bind(storage),
    setCreationIntentRejected: storage.setCreationIntentRejected.bind(storage),
    getJiraConnectionConfig: () => ({ baseUrl: 'https://jira.example' }),
    getFreshConnectionConfig: () => ({ platform: 'freshservice' }),
    getIntegration: () => rule,
    isRecordIgnored: () => false, getAllIntegrations: () => [rule],
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => null,
    saveSyncLink: () => {},
    addLog: () => {}
  };
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'tenant.freshservice.com', apiKey: 'test', serviceAgentId: 7 });
  let payload: any;
  (fresh as any).client = { post: async (_url: string, body: any) => {
    payload = body;
    return { data: { ticket: { id: 7, ...body } } };
  } };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: {}, freshClient: fresh, ...ids });
  return { rule, issue, storage, ids, engine, payload: () => payload };
}

test('disabled or reverse-only Jira subject mapping fails before reserving or posting a create', async () => {
  const f = fixture([{ jiraField: 'summary', freshField: 'subject', direction: 'FRESH_TO_JIRA', syncOnCreate: false }]);
  try {
    await assert.rejects(f.engine.handleJiraEvent({ issue: structuredClone(f.issue), integrationId: f.rule.id }), /subject is required.*enable a Jira-to-Freshworks subject mapping/i);
    assert.equal(f.storage.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId), null);
    assert.equal(f.payload(), undefined);
  } finally { f.storage.close(); }
});

test('disabled description and standard mappings do not copy Jira fields or implicit resolver values on create', async () => {
  const f = fixture([
    { jiraField: 'description', freshField: 'description', direction: 'JIRA_TO_FRESH', syncOnCreate: false },
    { jiraField: 'status', freshField: 'status', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'priority', freshField: 'priority', direction: 'JIRA_TO_FRESH', syncOnCreate: false },
    { jiraField: 'assignee', freshField: 'responderId', direction: 'FRESH_TO_JIRA' }
  ]);
  try {
    await f.engine.handleJiraEvent({ issue: structuredClone(f.issue), integrationId: f.rule.id });
    const payload = f.payload();
    assert.equal(payload.subject, 'Source title');
    assert.equal(payload.description, `<p>${f.storage.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.marker}</p>`);
    assert.equal(payload.description.includes('Private source description'), false);
    assert.equal(payload.status, 2);
    assert.equal(payload.priority, 2);
    assert.equal(payload.responder_id, undefined);
  } finally { f.storage.close(); }
});
