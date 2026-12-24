import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { applyValueMapping, extractJiraCustomFields, freshTargetField, mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { addConnections } from './helpers/connections.js';

const rule = (fieldMappings: any[]) => ({ fieldMappings } as any);
const map = (fieldMappings: any[], fields: any, key?: string) =>
  mapCustomFieldsJiraToFresh(rule(fieldMappings), fields, true, key);

test('freshTargetField gives every spelling of a Freshworks field one name', () => {
  for (const [freshField, target] of [
    ['subject', 'subject'], ['title', 'subject'], ['description', 'description'],
    ['status', 'standard.status'], ['Status', 'standard.status'], [' status ', 'standard.status'],
    ['group_id', 'standard.group_id'], ['groupId', 'standard.group_id'], ['responderId', 'standard.responder_id'],
    ['cf_x', 'custom.cf_x'], ['custom_fields.cf_x', 'custom.cf_x'], ['custom_fields.status', 'custom.status']
  ]) assert.equal(freshTargetField(freshField), target, freshField);
});

test('array custom fields are unwrapped per element', () => {
  const m = [{ jiraField: 'customfield_1', freshField: 'cf_a', direction: 'JIRA_TO_FRESH' }];
  assert.deepEqual(map(m, { customfield_1: [{ self: 'x', value: 'A', id: '1' }, { value: 'B' }] }).custom.cf_a, ['A', 'B']);
  assert.deepEqual(map(m, { customfield_1: [{ name: 'Comp1' }, { name: 'Comp2' }] }).custom.cf_a, ['Comp1', 'Comp2']);
  assert.deepEqual(map(m, { customfield_1: ['l1', 'l2'] }).custom.cf_a, ['l1', 'l2']);
});

test('value mapping applies per array element', () => {
  const m = [{ jiraField: 'customfield_1', freshField: 'cf_a', direction: 'JIRA_TO_FRESH',
    valueMapping: [{ from: 'High', to: 'Urgent' }] }];
  assert.deepEqual(map(m, { customfield_1: [{ value: 'High' }, { value: 'Low' }] }).custom.cf_a, ['Urgent', 'Low']);
});

test('ADF custom field converts to HTML', () => {
  const m = [{ jiraField: 'customfield_1', freshField: 'cf_a', direction: 'JIRA_TO_FRESH' }];
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello rich' }] }] };
  const out = map(m, { customfield_1: doc }).custom.cf_a;
  assert.equal(typeof out, 'string');
  assert.match(out, /Hello rich/);
});

test('key mapping uses the issue key and is never written to Jira', () => {
  const m = [{ jiraField: 'key', freshField: 'cf_key', direction: 'BIDIRECTIONAL' }];
  assert.equal(map(m, {}, 'PROJ-7').custom.cf_key, 'PROJ-7');
  const back = mapCustomFieldsFreshToJira(rule(m), { custom_fields: { cf_key: 'PROJ-9' } }, false);
  assert.equal('key' in back.custom, false);
  assert.equal('key' in back.system, false);
});

test('issuekey mapping (Jira /field id) sends the issue key on create only', () => {
  const m = [{ jiraField: 'issuekey', freshField: 'cf_jira_key', direction: 'JIRA_TO_FRESH', syncOnCreate: true, syncOnUpdate: false }];
  assert.equal(map(m, {}, 'FS-401').custom.cf_jira_key, 'FS-401');
  const update = mapCustomFieldsJiraToFresh(rule(m), {}, false, 'FS-401');
  assert.equal('cf_jira_key' in update.custom, false);
  assert.deepEqual(extractJiraCustomFields({ summary: 'S' } as any, m as any, 'FS-401'), { issuekey: 'FS-401' });
});

test('issuekey mapping is never written to Jira', () => {
  const m = [{ jiraField: 'issuekey', freshField: 'cf_key', direction: 'BIDIRECTIONAL' }];
  const back = mapCustomFieldsFreshToJira(rule(m), { custom_fields: { cf_key: 'PROJ-9' } }, false);
  assert.equal('issuekey' in back.custom, false);
  assert.equal('issuekey' in back.system, false);
});

test('value mapping without IDs is strictly directional', () => {
  const vm = [{ from: 'High', to: 'Urgent' }];
  assert.equal(applyValueMapping('High', vm, 'JIRA_TO_FRESH'), 'Urgent');
  assert.equal(applyValueMapping('Urgent', vm, 'FRESH_TO_JIRA'), 'High');
  assert.equal(applyValueMapping('Urgent', vm, 'JIRA_TO_FRESH'), 'Urgent');
  assert.equal(applyValueMapping('High', vm, 'FRESH_TO_JIRA'), 'High');
});

test('ID-bearing value mappings behave as before', () => {
  const vm = [{ from: 'High', to: 'Urgent (ID: 4)' }];
  assert.equal(applyValueMapping('High', vm, 'JIRA_TO_FRESH'), 'Urgent (ID: 4)');
  assert.equal(applyValueMapping('4', vm, 'FRESH_TO_JIRA'), 'High');
  const vm2 = [{ from: 'High (ID: 3)', to: 'Urgent' }];
  assert.equal(applyValueMapping('High', vm2, 'JIRA_TO_FRESH'), 'High (ID: 3)');
  assert.equal(applyValueMapping('Urgent', vm2, 'FRESH_TO_JIRA'), 'Urgent');
});

test('mapCustomFieldsFreshToJira maps array elements individually via valueMapping', () => {
  const m = [{
    jiraField: 'labels',
    freshField: 'tags',
    direction: 'FRESH_TO_JIRA',
    valueMapping: [{ from: 'sev-1', to: 'Urgent' }, { from: 'sev-3', to: 'Low' }]
  }];
  const res = mapCustomFieldsFreshToJira(rule(m), { tags: ['Urgent', 'other', 'Low'] }, false);
  assert.deepEqual(res.custom.labels, ['sev-1', 'other', 'sev-3']);
});

test('extractJiraCustomFields captures key mapping and detects updates after rekeyMovedJiraIssue', async t => {
  const mappings: any[] = [{ jiraField: 'key', freshField: 'custom_fields.cf_key', direction: 'JIRA_TO_FRESH' }];
  assert.deepEqual(extractJiraCustomFields({ summary: 'S' } as any, mappings, 'PROJ-7'), { key: 'PROJ-7' });

  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const integration: any = {
    ...ids, id: 'r1', name: 'R1', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
    fieldMappings: mappings, statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false
  };
  db.saveIntegration(integration);

  let ticket: any = { id: 10, subject: 'S', description: '', status: 2, priority: 2, responder_id: null, custom_fields: {} };
  const freshUpdates: any[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    ...ids,
    jiraClient: {},
    freshClient: {
      getTicket: async () => structuredClone(ticket),
      createTicket: async (p: any) => { ticket = { id: 10, subject: p.subject, description: p.description, status: 2, priority: 2, custom_fields: { ...p.customFields } }; return structuredClone(ticket); },
      updateTicket: async (_id: number, p: any) => { freshUpdates.push(p); if (p.customFields) Object.assign(ticket.custom_fields, p.customFields); return structuredClone(ticket); }
    }
  });

  const makeIssue = (key: string) => ({
    id: '101', key,
    fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null }
  });

  await engine.handleJiraEvent({ integrationId: 'r1', issue: makeIssue('P-1') });
  assert.equal(ticket.custom_fields.cf_key, 'P-1');
  const writesBeforeMove = freshUpdates.length;

  // Issue moves to Q-5 with identical summary/status/etc.; key mapping change must still propagate.
  await engine.handleJiraEvent({ integrationId: 'r1', issue: makeIssue('Q-5') });
  assert.equal(freshUpdates.length, writesBeforeMove + 1);
  assert.deepEqual(freshUpdates.at(-1), { customFields: { cf_key: 'Q-5' } });
});

test('freshCustomFieldForIssueKey writes on create and only when missing or different on update', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const integration: any = {
    ...ids, id: 'r2', name: 'R2', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
    freshCustomFieldForIssueKey: 'cf_jira_key',
    fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false
  };
  db.saveIntegration(integration);

  let ticket: any;
  const freshUpdates: any[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    ...ids,
    jiraClient: {},
    freshClient: {
      getTicket: async () => structuredClone(ticket),
      createTicket: async (p: any) => { ticket = { id: 20, subject: p.subject, description: p.description, status: 2, priority: 2, custom_fields: { ...p.customFields } }; return structuredClone(ticket); },
      updateTicket: async (_id: number, p: any) => { freshUpdates.push(p); if (p.customFields) Object.assign(ticket.custom_fields, p.customFields); return structuredClone(ticket); }
    }
  });

  const makeIssue = (key: string, summary: string) => ({
    id: '202', key,
    fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary, description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null }
  });

  await engine.handleJiraEvent({ integrationId: 'r2', issue: makeIssue('P-1', 'One') });
  assert.equal(ticket.custom_fields.cf_jira_key, 'P-1');
  const afterCreate = freshUpdates.length;

  // Normal update when Fresh ticket already holds 'P-1': must not rewrite cf_jira_key.
  await engine.handleJiraEvent({ integrationId: 'r2', issue: makeIssue('P-1', 'Two') });
  assert.equal(freshUpdates.length, afterCreate + 1);
  assert.deepEqual(freshUpdates.at(-1), { subject: 'Two' });

  // Stale/moved key: must update cf_jira_key to 'Q-9'.
  await engine.handleJiraEvent({ integrationId: 'r2', issue: makeIssue('Q-9', 'Two') });
  assert.equal(freshUpdates.length, afterCreate + 2);
  assert.deepEqual(freshUpdates.at(-1), { customFields: { cf_jira_key: 'Q-9' } });
});

test('multi-mapping preference picks the active mapping for the current direction over inactive ones', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const integration: any = {
    ...ids, id: 'r3', name: 'R3', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [
      { jiraField: 'customfield_unused', freshField: 'subject', direction: 'FRESH_TO_JIRA', syncOnUpdate: false },
      { jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'priority', freshField: 'custom_fields.p_unused', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'priority', freshField: 'custom_fields.p_active', direction: 'FRESH_TO_JIRA' }
    ],
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false
  };
  db.saveIntegration(integration);

  const issue: any = {
    id: '303', key: 'P-1',
    fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Initial', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, customfield_unused: 'Ignored', updated: '2026-01-01T00:00:00Z' }
  };
  const ticket: any = {
    id: 30, subject: 'Initial', description: '', status: 2, priority: 2, responder_id: null,
    custom_fields: { p_unused: 'Low', p_active: 'Medium' }, updated_at: '2026-01-01T00:00:00Z'
  };
  db.saveSyncLink({
    id: 'link-multi', integrationId: 'r3', jiraIssueId: '303', jiraIssueKey: 'P-1', freshTicketId: 30,
    metadata: {
      jiraSnapshot: { summary: 'Initial', description: '', status: 'Open', priority: 'Medium', customFields: { summary: 'Initial', customfield_unused: 'Ignored', priority: { name: 'Medium' } }, updatedAt: '2026-01-01T00:00:00Z' },
      freshSnapshot: { summary: 'Initial', description: '', status: 2, priority: 2, assignee: null, customFields: { subject: 'Initial', 'custom_fields.p_unused': 'Low', 'custom_fields.p_active': 'Medium' }, updatedAt: '2026-01-01T00:00:00Z' }
    }
  } as any);

  const freshWrites: any[] = [];
  const jiraWrites: any[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    ...ids,
    jiraClient: {
      getIssue: async () => structuredClone(issue),
      validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
      updateIssue: async (_k: string, f: any) => { jiraWrites.push(f); }
    },
    freshClient: {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, p: any) => { freshWrites.push(p); return { ...ticket, ...p }; }
    }
  });

  issue.fields.summary = 'Edited summary';
  issue.fields.updated = '2026-01-02T00:00:00Z';
  await engine.handleJiraEvent({ integrationId: 'r3', issue: structuredClone(issue) });
  assert.deepEqual(freshWrites, [{ subject: 'Edited summary' }]);

  ticket.custom_fields.p_active = 'High';
  ticket.updated_at = '2026-01-03T00:00:00Z';
  await engine.handleFreshEvent({ integrationId: 'r3', ticket: structuredClone(ticket) });
  assert.deepEqual(jiraWrites, [{ priority: { name: 'High' } }]);
});
