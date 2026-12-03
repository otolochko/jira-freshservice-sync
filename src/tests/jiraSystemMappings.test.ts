import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';

function fixture(mappings: any[], linked = false, extra: Record<string, unknown> = {}) {
  const intents = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'FRESH_WINS', fieldMappings: mappings, pairingCommentEnabled: false, ...extra };
  const ticket: any = { id: 7, subject: 'ticket', description: '<p>body</p>', status: 2, priority: 2, responder_id: 1, custom_fields: { priority: 'High', assignee: 'account-a', status: 'Done' }, updated_at: '2026-01-02T00:00:00Z' };
  const ids = saveConnectedIntegration(intents, { ...rule, name: 'Rule' });
  let link: any = linked ? { id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7, metadata: { freshSnapshot: { summary: 'ticket', description: '<p>body</p>', status: 2, priority: 2, assignee: 1, customFields: {} } } } : null;
  const creates: any[] = [], updates: any[] = [], transitions: any[] = [];
  const db: any = { getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents), setCreationIntentResult: intents.setCreationIntentResult.bind(intents), setCreationIntentRejected: intents.setCreationIntentRejected.bind(intents), getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
    getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), isRecordIgnored: () => false, getAllIntegrations: () => [rule], getIntegration: () => rule,
    getSyncLinkByFreshId: () => link && structuredClone(link), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link && structuredClone(link), saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: () => {} };
  const jira: any = { createIssue: async (params: any) => { creates.push(params); return { id: '1', key: 'P-1' }; },
    getIssue: async () => ({ fields: { description: descriptionToAdf('<p>body</p>'), status: { name: 'Open' } } }),
    updateIssue: async (_: string, fields: any, description?: string) => updates.push({ fields, description }),
    transitionIssueToStatus: async (_: string, status: string) => { transitions.push(status); return true; },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: {}, ...ids });
  return { intents, rule, ticket, engine, creates, updates, transitions, poll: () => engine.handleFreshEvent({ ticket: structuredClone(ticket) }) };
}

const mappings = (): any[] => [
  { freshField: 'custom_fields.priority', jiraField: 'fields.priority', direction: 'FRESH_TO_JIRA' },
  { freshField: 'custom_fields.assignee', jiraField: 'assignee', direction: 'FRESH_TO_JIRA' },
  { freshField: 'custom_fields.status', jiraField: 'status', direction: 'FRESH_TO_JIRA' }
];

test('creation sends typed priority and assignee and transitions status separately', async () => {
  const f = fixture(mappings());
  try {
    await f.poll();
    assert.deepEqual(f.creates[0].customFields, { priority: { name: 'High' }, assignee: { accountId: 'account-a' } });
    assert.equal(f.creates[0].priorityName, undefined);
    assert.equal(f.creates[0].assigneeAccountId, undefined);
    assert.deepEqual(f.transitions, ['Done']);
    assert.equal('status' in f.creates[0].customFields, false);
  } finally { f.intents.close(); }
});

test('updates send typed changed fields and transition status, including clearing assignee', async () => {
  const f = fixture(mappings(), true);
  try {
    await f.poll();
    f.updates.length = 0; f.transitions.length = 0;
    f.ticket.custom_fields.priority = 'Highest (ID: 1)';
    f.ticket.custom_fields.assignee = null;
    f.ticket.custom_fields.status = 'In Progress';
    await f.poll();
    assert.deepEqual(f.updates.at(-1).fields, { priority: { id: '1' }, assignee: null });
    assert.deepEqual(f.transitions, ['In Progress']);
    assert.equal('status' in f.updates.at(-1).fields, false);
  } finally { f.intents.close(); }
});

test('changing a priority mapping replays only the affected system field', async () => {
  const f = fixture(mappings(), true);
  try {
    await f.poll();
    f.updates.length = 0; f.transitions.length = 0;
    f.rule.fieldMappings[0].valueMapping = [{ from: 'Urgent', to: 'High' }];
    await f.poll();
    assert.deepEqual(f.updates.at(-1).fields, { priority: { name: 'Urgent' } });
    assert.deepEqual(f.transitions, []);
    await f.poll();
    assert.equal(f.updates.length, 1);
  } finally { f.intents.close(); }
});

test('disabled or opposite-direction system mappings suppress implicit defaults on create and update', async () => {
  const fields = mappings();
  fields[0].syncOnCreate = false; fields[0].syncOnUpdate = false;
  // The same pair, one-way the other way; with user mappings the responder would otherwise be written.
  fields[1] = { freshField: 'responder_id', jiraField: 'assignee', direction: 'JIRA_TO_FRESH' };
  fields[2].syncOnCreate = false; fields[2].syncOnUpdate = false;
  const userSync = { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 1 }, { jiraAccountId: 'acc-5', freshUserId: 5 }] };
  for (const linked of [false, true]) {
    const f = fixture(fields, linked, { userSync });
    try {
      await f.poll();
      if (linked) {
        f.ticket.status = 3; f.ticket.priority = 4; f.ticket.responder_id = 5;
        await f.poll();
        for (const entry of f.updates) {
          assert.equal('priority' in entry.fields, false);
          assert.equal('assignee' in entry.fields, false);
          assert.equal('status' in entry.fields, false);
        }
      } else {
        assert.equal(f.creates[0].priorityName, undefined);
        assert.equal(f.creates[0].assigneeAccountId, undefined);
        assert.equal('priority' in f.creates[0].customFields, false);
        assert.equal('assignee' in f.creates[0].customFields, false);
      }
      assert.deepEqual(f.transitions, []);
    } finally { f.intents.close(); }
  }
});

test('disabled required summary mapping fails before POST and disabled description is not copied', async () => {
  const missing = fixture([{ freshField: 'subject', jiraField: 'fields.title', direction: 'FRESH_TO_JIRA', syncOnCreate: false }]);
  try { await assert.rejects(missing.poll(), /summary is required/); assert.equal(missing.creates.length, 0); }
  finally { missing.intents.close(); }
  const omitted = fixture([{ freshField: 'description', jiraField: 'fields.description', direction: 'JIRA_TO_FRESH' }]);
  try { await omitted.poll(); assert.doesNotMatch(omitted.creates[0].description, /body/); assert.match(omitted.creates[0].description, /syncintent/); }
  finally { omitted.intents.close(); }
});
