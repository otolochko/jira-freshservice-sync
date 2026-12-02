import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';

function fixture(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, { id: 'rule', name: 'Reversion', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [],
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3 }],
    priorityMappings: [{ jiraPriority: 'Low', freshPriority: 1 }, { jiraPriority: 'High', freshPriority: 3 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncAttachments: false,
    syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false } as any);
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject',
    description: null, status: { name: 'Open' }, priority: { name: 'Low' }, assignee: null } };
  const ticket: any = { id: 1, subject: 'subject', description: '', status: 2, priority: 1, responder_id: null };
  db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
    metadata: {
      jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Low', customFields: {} },
      freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 1, assignee: null, customFields: {} }
    } } as any);
  const writes = { jira: 0, fresh: 0 };
  const jira: any = {
    getIssue: async () => structuredClone(issue),
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: string, fields: any) => { writes.jira++; Object.assign(issue.fields, structuredClone(fields)); },
    transitionIssueToStatus: async (_: string, status: string) => { writes.jira++; issue.fields.status = { name: status }; return true; }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_: number, payload: any) => { writes.fresh++; Object.assign(ticket, structuredClone(payload)); return structuredClone(ticket); }
  };
  // Each delivery reads the persisted link with a new engine, as after a restart.
  const poll = async (side: 'jira' | 'fresh') => {
    const engine: any = new SyncEngine(db);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
    return side === 'jira'
      ? engine.handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL' })
      : engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'MANUAL' });
  };
  return { db, ids, issue, ticket, writes, poll };
}

for (const source of ['jira', 'fresh'] as const) {
  for (const field of ['priority', 'status'] as const) {
    test(`${source} ${field} write followed by target reverting to its previous checksum synchronizes once`, async t => {
      const f = fixture(t);
      await f.poll('jira');
      await f.poll('fresh');
      assert.deepEqual(f.writes, { jira: 0, fresh: 0 });
      const previous = f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'P-1')!;
      assert.ok(previous.jiraChecksum);
      assert.ok(previous.freshChecksum);

      const originalName = field === 'priority' ? 'Low' : 'Open';
      const editedName = field === 'priority' ? 'High' : 'In Progress';
      const originalNumber = field === 'priority' ? 1 : 2;
      if (source === 'jira') f.issue.fields[field] = { name: editedName };
      else f.ticket[field] = 3;
      await f.poll(source);
      assert.equal(f.issue.fields[field].name, editedName);
      assert.equal(f.ticket[field], 3);

      // No target poll occurs between the accepted write and this real user edit.
      const target = source === 'jira' ? 'fresh' : 'jira';
      if (target === 'fresh') f.ticket[field] = originalNumber;
      else f.issue.fields[field] = { name: originalName };
      await f.poll(target);
      assert.equal(f.issue.fields[field].name, originalName);
      assert.equal(f.ticket[field], originalNumber);
      assert.deepEqual(f.writes, { jira: 1, fresh: 1 });
      for (let i = 0; i < 3; i++) { await f.poll('jira'); await f.poll('fresh'); }
      assert.deepEqual(f.writes, { jira: 1, fresh: 1 }, 'unchanged polls must not echo either accepted write');
    });
  }
}
