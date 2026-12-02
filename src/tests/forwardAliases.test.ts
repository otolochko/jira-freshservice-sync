import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';

test('Jira to Fresh updates resolve canonical standard aliases without overriding mapped responders', async () => {
  const rule: any = {
    id: 'rule', enabled: true, name: 'test', jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS',
    fieldMappings: [
      { jiraField: 'customfield_1', freshField: 'groupId', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'customfield_2', freshField: 'responderId', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'customfield_3', freshField: 'custom_fields.group_id', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'customfield_4', freshField: 'departmentId', direction: 'FRESH_TO_JIRA' }
    ],
    userSync: { autoMapByEmail: false, userMappings: [], fallbackFreshUserId: 99 },
    statusMappings: [], priorityMappings: [], syncComments: false, syncInternalNotes: false,
    syncAttachments: false, pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false }
  };
  const issue: any = {
    id: '1', key: 'P-1', fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Summary',
      description: descriptionToAdf('<p>Body</p>'), status: { name: 'Open' },
      priority: { name: 'Medium' }, assignee: null,
      customfield_1: 22, customfield_2: 8, customfield_3: 'custom-value', customfield_4: 44,
      updated: '2026-01-02T00:00:00Z'
    }
  };
  const ticket: any = { id: 7, subject: 'Summary', description: '<p>Body</p>', status: 2, priority: 2, responder_id: 99, updated_at: '2026-01-01T00:00:00Z' };
  const link: any = {
    id: 'link', integrationId: rule.id, jiraIssueId: issue.id, jiraIssueKey: issue.key, freshTicketId: ticket.id,
    jiraChecksum: 'stale-checksum', freshChecksum: 'fresh-checksum',
    metadata: { jiraSnapshot: {
      summary: 'Summary', description: '<p>Body</p>', status: 'Open', priority: 'Medium', assignee: null,
      customFields: { customfield_1: 11, customfield_2: 5, customfield_3: 'old-custom', customfield_4: 33 }
    }, freshSnapshot: { summary: 'Summary', description: '<p>Body</p>', status: 2, priority: 2, assignee: 99, customFields: {} } }
  };
  const writes: any[] = [];
  const db: any = {
    getJiraConnectionConfig: () => ({ baseUrl: 'https://jira.example' }),
    getFreshConnectionConfig: () => ({ platform: 'freshdesk' }),
    getIntegration: () => rule,
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => structuredClone(link),
    saveSyncLink: () => {}, addLog: () => {}
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    jiraClient: { transitionIssueToStatus: async () => false },
    freshClient: {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, payload: any) => { writes.push(payload); }
    }
  });

  await engine.handleJiraEvent({ issue: structuredClone(issue), integrationId: rule.id, triggerSource: 'POLLING' });

  assert.deepEqual(writes, [{
    group_id: 22,
    responder_id: 8,
    customFields: { group_id: 'custom-value' }
  }]);
  assert.equal(Object.hasOwn(writes[0], 'responderId'), false);
  assert.equal(Object.hasOwn(writes[0], 'department_id'), false);
});
