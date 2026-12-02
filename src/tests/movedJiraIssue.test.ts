import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections } from './helpers/connections.js';

/** A Jira issue moved to another project keeps its id and its link; no second ticket is created. */
test('a moved Jira issue keeps its link under the new key', async (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const rule = (id: string, jiraProjectKey: string) => ({ ...ids, id, name: id, enabled: true, jiraProjectKey, jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS', fieldMappings: [], statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncAttachments: false,
    syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false } as any);
  db.saveIntegration(rule('old', 'P'));
  // The destination project has its own rule, so an unlinked issue there would create a ticket.
  db.saveIntegration(rule('new', 'Q'));
  db.saveSyncLink({ id: 'link', integrationId: 'old', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7,
    metadata: {
      jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Low', customFields: {} },
      freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 1, assignee: null, customFields: {} }
    } } as any);

  const moved: any = { id: '1', key: 'Q-5', fields: { project: { key: 'Q' }, issuetype: { name: 'Task' }, summary: 'renamed',
    description: null, status: { name: 'Open' }, priority: { name: 'Low' }, assignee: null } };
  const ticket: any = { id: 7, subject: 'subject', description: '', status: 2, priority: 1, responder_id: null };
  let creates = 0;
  const updates: any[] = [];
  const engine: any = new SyncEngine(db);
  engine.getClients = () => ({
    // Jira resolves the old key to the moved issue.
    jiraClient: { getIssue: async () => structuredClone(moved) },
    freshClient: {
      getTicket: async () => structuredClone(ticket),
      createTicket: async () => { creates++; return { id: 99 }; },
      updateTicket: async (_: number, payload: any) => { updates.push(payload); return { ...ticket, ...payload }; }
    },
    ...ids
  });

  await engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'old', issue: { key: 'P-1' } });

  assert.equal(creates, 0);
  assert.equal(db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1'), null);
  const link = db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'Q-5');
  assert.equal(link?.id, 'link');
  assert.equal(link?.freshTicketId, 7);
  assert.equal(link?.integrationId, 'old');
  assert.equal(updates.at(-1)?.subject, 'renamed');
  assert.ok(db.getLogs(20).some((log: any) => /P-1 is now Q-5/.test(log.message)));

  // Discovery in the destination project (rule "new") must not create a second ticket either.
  await engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'new', issue: { key: 'Q-5' } });
  assert.equal(creates, 0);
});

test('rekeyMovedJiraIssue leaves an issue with an unchanged key alone', (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  assert.equal(db.rekeyMovedJiraIssue('jira-connection', '1', 'P-1'), null);
});

test('moved Jira issue acquires link:<id> before calling rekeyMovedJiraIssue', async (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const rule: any = {
    ...ids, id: 'old', name: 'old', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS', fieldMappings: [], statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncAttachments: false,
    syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false
  };
  db.saveIntegration(rule);
  db.saveSyncLink({ id: 'link-moved', integrationId: 'old', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7 } as any);

  const moved: any = {
    id: '1', key: 'Q-5',
    fields: { project: { key: 'Q' }, issuetype: { name: 'Task' }, summary: 'renamed', description: null, status: { name: 'Open' }, priority: { name: 'Low' }, assignee: null }
  };
  const engine: any = new SyncEngine(db);
  engine.getClients = () => ({ jiraClient: { getIssue: async () => structuredClone(moved) }, freshClient: {}, ...ids });

  engine.activeLocks.add('link:link-moved');
  await assert.rejects(
    engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'old', issue: structuredClone(moved) }),
    /Sync already in progress for link:link-moved/
  );
  // Link key must NOT have been mutated while the link lock was held.
  assert.equal(db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')?.id, 'link-moved');
  assert.equal(db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'Q-5'), null);
});
