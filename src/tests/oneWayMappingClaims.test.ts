import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { findPreferredFieldMapping, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { buildFreshToJiraCreateInput, buildJiraToFreshCreateInput, resolveFreshToJiraValues, resolveJiraToFreshValues } from '../services/sync/ruleMapping.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssue } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

/**
 * A one-way field mapping claims the implicit (default) sync of its field pair in the other direction, so a
 * `summary -> subject` mapping that is Jira -> Freshworks only stops the Freshworks subject from being written to the
 * Jira summary. A mapping that mirrors a field into a different field (Jira status into a Freshworks custom field)
 * claims nothing in the other direction: the default sync of that field goes on.
 */

const J2F = 'JIRA_TO_FRESH' as const;
const F2J = 'FRESH_TO_JIRA' as const;

function rule(fieldMappings: Partial<FieldMapping>[]): IntegrationRule {
  return {
    id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: fieldMappings as FieldMapping[],
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 4 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }, { jiraPriority: 'Highest', freshPriority: 4 }],
    userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-5', freshUserId: 5 }] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '', updatedAt: ''
  } as IntegrationRule;
}

const ticket = (overrides: Partial<FreshTicket> = {}): FreshTicket =>
  ({ id: 7, subject: 'Ticket subject', description: '<p>Ticket body</p>', status: 3, priority: 4, responder_id: 5, custom_fields: {}, ...overrides }) as FreshTicket;
const issue = (fields: Record<string, unknown> = {}): JiraIssue =>
  ({ id: '1', key: 'P-1', fields: { summary: 'Issue summary', description: null, status: { name: 'In Progress' }, priority: { name: 'Highest' },
    assignee: { accountId: 'acc-5' }, customfield_9: 'x', ...fields } }) as unknown as JiraIssue;
const noFresh = {} as never;

// --- The lookup itself ---

test('findPreferredFieldMapping: an opposite-direction mapping claims only its own field pair', () => {
  const pick = (mappings: Partial<FieldMapping>[], direction: typeof J2F | typeof F2J, predicate: (m: FieldMapping) => boolean) =>
    findPreferredFieldMapping(mappings as FieldMapping[], direction, false, predicate)?.freshField;
  const jira = (field: string) => (m: FieldMapping) => m.jiraField.replace(/^fields\./, '') === field;
  const fresh = (field: string) => (m: FieldMapping) => m.freshField === field;

  // The same pair, one-way the other way: claimed (with the aliases the handlers accept).
  assert.equal(pick([{ jiraField: 'fields.summary', freshField: 'subject', direction: J2F }], F2J, jira('summary')), 'subject');
  assert.equal(pick([{ jiraField: 'title', freshField: 'title', direction: J2F }], F2J, jira('title')), 'title');
  assert.equal(pick([{ jiraField: 'description', freshField: 'description', direction: J2F }], F2J, jira('description')), 'description');
  assert.equal(pick([{ jiraField: 'status', freshField: 'status', direction: J2F }], F2J, jira('status')), 'status');
  assert.equal(pick([{ jiraField: 'priority', freshField: 'priority', direction: J2F }], F2J, jira('priority')), 'priority');
  assert.equal(pick([{ jiraField: 'assignee', freshField: 'responderId', direction: J2F }], F2J, jira('assignee')), 'responderId');
  assert.equal(pick([{ jiraField: 'summary', freshField: 'subject', direction: F2J }], J2F, fresh('subject')), 'subject');

  // A mirror into another field, one-way the other way: not claimed.
  assert.equal(pick([{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F }], F2J, jira('status')), undefined);
  assert.equal(pick([{ jiraField: 'status', freshField: 'custom_fields.status', direction: J2F }], F2J, jira('status')), undefined, 'a custom field named status is not the status');
  assert.equal(pick([{ jiraField: 'summary', freshField: 'custom_fields.cf_summary', direction: J2F }], F2J, jira('summary')), undefined);
  assert.equal(pick([{ jiraField: 'customfield_9', freshField: 'subject', direction: F2J }], J2F, fresh('subject')), undefined);

  // Same direction or both directions: returned as before, also when its lifecycle switch is off.
  assert.equal(pick([{ jiraField: 'status', freshField: 'custom_fields.cf_status', direction: F2J, syncOnUpdate: false }], F2J, jira('status')), 'custom_fields.cf_status');
  assert.equal(pick([{ jiraField: 'status', freshField: 'custom_fields.cf_status', direction: 'BIDIRECTIONAL', syncOnUpdate: false }], F2J, jira('status')), 'custom_fields.cf_status');
});

// --- Freshworks -> Jira ---

test('Freshworks -> Jira: a Jira field mirrored one-way into a Freshworks custom field keeps its default sync', async () => {
  for (const [field, expected] of [
    ['status', (v: any) => assert.equal(v.targetJiraStatus, 'In Progress')],
    ['priority', (v: any) => assert.deepEqual(v.targetJiraPriority, { name: 'Highest' })],
    ['assignee', (v: any) => assert.deepEqual(v.targetJiraAssignee, { accountId: 'acc-5' })]
  ] as const) {
    const values = await resolveFreshToJiraValues(rule([{ jiraField: field, freshField: `custom_fields.cf_jira_${field}`, direction: J2F }]), ticket(), false);
    expected(values);
  }
  const integration = rule([
    { jiraField: 'summary', freshField: 'custom_fields.cf_jira_summary', direction: J2F },
    { jiraField: 'description', freshField: 'custom_fields.cf_jira_description', direction: J2F }
  ]);
  const created = buildFreshToJiraCreateInput(integration, 7, 'Ticket subject', '<p>Ticket body</p>', await resolveFreshToJiraValues(integration, ticket(), true));
  assert.deepEqual([created.createSummary, created.description], ['Ticket subject', '<p>Ticket body</p>']);
});

test('Freshworks -> Jira: a one-way Jira -> Freshworks mapping of the same pair still claims the field', async () => {
  const values = await resolveFreshToJiraValues(rule([
    { jiraField: 'status', freshField: 'status', direction: J2F },
    { jiraField: 'priority', freshField: 'priority', direction: J2F },
    { jiraField: 'assignee', freshField: 'responder_id', direction: J2F }
  ]), ticket(), false);
  assert.deepEqual([values.targetJiraStatus, values.targetJiraPriority, values.targetJiraAssignee], [undefined, undefined, undefined]);
  const integration = rule([{ jiraField: 'summary', freshField: 'subject', direction: J2F }, { jiraField: 'description', freshField: 'description', direction: J2F }]);
  assert.throws(() => buildFreshToJiraCreateInput(integration, 7, 'Ticket subject', '<p>Ticket body</p>',
    { ...values, mappedCustomFields: { custom: {}, system: {} } as never, systemMapping: (field: string) => findPreferredFieldMapping(integration.fieldMappings, F2J, true, m => m.jiraField === field) }),
  /summary is required/);
});

// --- Jira -> Freshworks ---

test('Jira -> Freshworks: a Freshworks field mirrored one-way into a Jira custom field keeps its default sync', async () => {
  for (const field of ['status', 'priority', 'responder_id']) {
    const values = await resolveJiraToFreshValues(rule([{ jiraField: 'customfield_9', freshField: field, direction: F2J }]), issue(), noFresh, false);
    assert.deepEqual([values.mappedStatus, values.mappedPriority, values.mappedResponderId], [3, 4, 5], field);
  }
  const integration = rule([
    { jiraField: 'customfield_9', freshField: 'subject', direction: F2J },
    { jiraField: 'customfield_10', freshField: 'description', direction: F2J }
  ]);
  const created = buildJiraToFreshCreateInput(integration, 'P-1', 'Issue summary', '<p>Issue body</p>',
    mapCustomFieldsJiraToFresh(integration, issue().fields!, true, 'P-1'), 'freshservice');
  assert.deepEqual(created, { createSubject: 'Issue summary', description: '<p>Issue body</p>' });
});

test('Jira -> Freshworks: a one-way Freshworks -> Jira mapping of the same pair still claims the field', async () => {
  const values = await resolveJiraToFreshValues(rule([
    { jiraField: 'status', freshField: 'status', direction: F2J },
    { jiraField: 'priority', freshField: 'priority', direction: F2J },
    { jiraField: 'assignee', freshField: 'responder_id', direction: F2J }
  ]), issue(), noFresh, false);
  assert.deepEqual([values.mappedStatus, values.mappedPriority, values.mappedResponderId], [undefined, undefined, undefined]);
  // A same-direction mapping whose lifecycle switch is off claims too, whatever field it reads.
  const off = await resolveJiraToFreshValues(rule([{ jiraField: 'customfield_9', freshField: 'status', direction: J2F, syncOnUpdate: false }]), issue(), noFresh, false);
  assert.equal(off.mappedStatus, undefined);
});

// --- Handlers: linked pairs ---

function linkedFixture(t: import('node:test').TestContext, fieldMappings: Partial<FieldMapping>[]) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  db.saveIntegration({ ...rule(fieldMappings), ...ids });
  const jira: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Initial', description: null,
    status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00Z' } };
  const fresh: any = { id: 30, subject: 'Initial', description: '', status: 2, priority: 2, responder_id: null, custom_fields: {}, updated_at: '2026-01-01T00:00:00Z' };
  db.saveSyncLink({ id: 'l', integrationId: 'r', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 30, metadata: {
    jiraSnapshot: { summary: 'Initial', description: '', status: 'Open', priority: 'Medium', customFields: {}, updatedAt: '2026-01-01T00:00:00Z' },
    freshSnapshot: { summary: 'Initial', description: '', status: 2, priority: 2, assignee: null, customFields: {}, updatedAt: '2026-01-01T00:00:00Z' } } } as any);
  const writes = { jira: [] as any[], transitions: [] as string[], fresh: [] as any[] };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ ...ids,
    jiraClient: { getIssue: async () => structuredClone(jira), validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
      updateIssue: async (_k: string, f: any) => { writes.jira.push(f); Object.assign(jira.fields, f); },
      transitionIssueToStatus: async (_k: string, name: string) => { writes.transitions.push(name); jira.fields.status = { name }; return true; } },
    freshClient: { getTicket: async () => structuredClone(fresh), updateTicket: async (_id: number, p: any) => { writes.fresh.push(p); Object.assign(fresh, p); return structuredClone(fresh); } } });
  return { jira, fresh, writes,
    fromJira: () => { jira.fields.updated = '2026-01-02T00:00:00Z'; return engine.handleJiraEvent({ integrationId: 'r', issue: structuredClone(jira) }); },
    fromFresh: () => { fresh.updated_at = '2026-01-02T00:00:00Z'; return engine.handleFreshEvent({ integrationId: 'r', ticket: structuredClone(fresh) }); } };
}

test('a linked pair: Freshworks status, priority and subject reach Jira despite one-way mirrors into Freshworks custom fields', async t => {
  const f = linkedFixture(t, [
    { jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F },
    { jiraField: 'priority', freshField: 'custom_fields.cf_jira_priority', direction: J2F },
    { jiraField: 'summary', freshField: 'custom_fields.cf_jira_summary', direction: J2F }
  ]);
  Object.assign(f.fresh, { status: 3, priority: 4, subject: 'Edited in Freshworks' });
  await f.fromFresh();
  assert.deepEqual(f.writes.transitions, ['In Progress']);
  assert.deepEqual(f.writes.jira.map(fields => [fields.summary, fields.priority]), [['Edited in Freshworks', { name: 'Highest' }]]);
});

test('a linked pair: Jira status, priority and summary reach Freshworks despite one-way mirrors into Jira custom fields', async t => {
  const f = linkedFixture(t, [
    { jiraField: 'customfield_9', freshField: 'status', direction: F2J },
    { jiraField: 'customfield_10', freshField: 'priority', direction: F2J },
    { jiraField: 'customfield_11', freshField: 'subject', direction: F2J }
  ]);
  Object.assign(f.jira.fields, { status: { name: 'In Progress' }, priority: { name: 'Highest' }, summary: 'Edited in Jira' });
  await f.fromJira();
  assert.equal(f.writes.fresh.length, 1);
  assert.deepEqual([f.writes.fresh[0].status, f.writes.fresh[0].priority, f.writes.fresh[0].subject], [3, 4, 'Edited in Jira']);
});

test('a linked pair: a one-way mapping of the same pair still keeps the other direction from writing it', async t => {
  const f = linkedFixture(t, [{ jiraField: 'summary', freshField: 'subject', direction: J2F }, { jiraField: 'status', freshField: 'status', direction: J2F,
    valueMapping: [{ from: 'Open', to: '2' }, { from: 'In Progress', to: '3' }] }]);
  Object.assign(f.fresh, { status: 3, subject: 'Edited in Freshworks' });
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira.map(fields => fields.summary).filter(Boolean)], [[], []]);
});
