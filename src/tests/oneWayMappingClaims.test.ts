import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { normalizeFreshPayload } from '../services/freshservice/freshPayload.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { findPreferredFieldMapping, mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { buildFreshBaseline, buildJiraBaseline, mappingSignatures, recordFreshWrite, recordJiraWrite } from '../services/sync/linkSnapshots.js';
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

test('a property path of the Jira status, priority or assignee counts as that field (claims and writes)', async () => {
  // Jira -> Freshworks only: claims the Freshworks -> Jira default sync like the plain field does.
  const claimed = await resolveFreshToJiraValues(rule([
    { jiraField: 'status.name', freshField: 'status', direction: J2F },
    { jiraField: 'fields.priority.name', freshField: 'priority', direction: J2F },
    { jiraField: 'assignee.accountId', freshField: 'responder_id', direction: J2F }
  ]), ticket(), false);
  assert.deepEqual([claimed.targetJiraStatus, claimed.targetJiraPriority, claimed.targetJiraAssignee], [undefined, undefined, undefined]);
  // Freshworks -> Jira only: claims the Jira -> Freshworks default sync.
  const back = await resolveJiraToFreshValues(rule([
    { jiraField: 'status.name', freshField: 'status', direction: F2J },
    { jiraField: 'priority.name', freshField: 'priority', direction: F2J },
    { jiraField: 'assignee.accountId', freshField: 'responder_id', direction: F2J }
  ]), issue(), noFresh, false);
  assert.deepEqual([back.mappedStatus, back.mappedPriority, back.mappedResponderId], [undefined, undefined, undefined]);
  // Written as the field itself, not sent as a field named `status.name` (which the edit screen check drops).
  const mapped = mapCustomFieldsFreshToJira(rule([{ jiraField: 'status.name', freshField: 'status', direction: 'BIDIRECTIONAL' as never,
    valueMapping: [{ from: 'In Progress', to: '3' }] as never }]), ticket(), false);
  assert.deepEqual([mapped.system, mapped.custom], [{ status: 'In Progress' }, {}]);
  // Other dotted paths keep their own name.
  assert.deepEqual(Object.keys(mapCustomFieldsFreshToJira(rule([{ jiraField: 'customfield_1.value', freshField: 'status', direction: F2J }]), ticket(), false).custom), ['customfield_1.value']);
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
  let stored = (payload: any) => payload;
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ ...ids,
    jiraClient: { getIssue: async () => structuredClone(jira), validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
      updateIssue: async (_k: string, f: any) => { writes.jira.push(f); Object.assign(jira.fields, f); },
      transitionIssueToStatus: async (_k: string, name: string) => { writes.transitions.push(name); jira.fields.status = { name }; return true; } },
    freshClient: { getTicket: async () => structuredClone(fresh), updateTicket: async (_id: number, p: any) => { writes.fresh.push(p); Object.assign(fresh, stored(p)); return structuredClone(fresh); } } });
  return { jira, fresh, writes, normalizeWrites: () => { stored = normalizeFreshPayload; },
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

test('a linked pair: a Jira -> Freshworks only `status.name` -> `status` keeps Freshworks status changes from reaching Jira', async t => {
  const f = linkedFixture(t, [{ jiraField: 'status.name', freshField: 'status', direction: J2F }]);
  Object.assign(f.fresh, { status: 3 });
  await f.fromFresh();
  assert.deepEqual(f.writes.transitions, []);
});

test('a linked pair: a one-way mapping of the same pair still keeps the other direction from writing it', async t => {
  const f = linkedFixture(t, [{ jiraField: 'summary', freshField: 'subject', direction: J2F }, { jiraField: 'status', freshField: 'status', direction: J2F,
    valueMapping: [{ from: 'Open', to: '2' }, { from: 'In Progress', to: '3' }] }]);
  Object.assign(f.fresh, { status: 3, subject: 'Edited in Freshworks' });
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira.map(fields => fields.summary).filter(Boolean)], [[], []]);
});

test('a linked pair: status and priority mapped with `Name (ID: code)` rows sync both ways without an echo', async t => {
  const f = linkedFixture(t, [
    { jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL' as never, valueMapping: [{ from: 'Open', to: 'Open (ID: 2)' }, { from: 'Done', to: 'Closed (ID: 5)' }] },
    { jiraField: 'priority', freshField: 'priority', direction: 'BIDIRECTIONAL' as never, valueMapping: [{ from: 'Medium', to: 'Medium (ID: 2)' }, { from: 'Highest', to: 'Urgent (ID: 4)' }] }
  ]);
  // The fake keeps the numbers Freshworks stores, as FreshClient.updateTicket sends them.
  f.normalizeWrites();
  Object.assign(f.jira.fields, { status: { name: 'Done' }, priority: { name: 'Highest' } });
  await f.fromJira();
  assert.deepEqual([f.fresh.status, f.fresh.priority], [5, 4]);
  await f.fromFresh();
  assert.deepEqual([f.writes.jira, f.writes.transitions], [[], []], 'the written codes are the baseline, so nothing comes back');
  Object.assign(f.fresh, { status: 2, priority: 2 });
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira.map(fields => fields.priority)], [['Open'], [{ name: 'Medium' }]]);
});

// --- Handlers: one-way mirrors refreshed after a write the other way (JFSHD-144) ---

/**
 * A linked pair whose baselines are built as the handlers build them, with a clock that stamps every write and user
 * edit (LAST_WINS compares them), fake clients that record writes, and hooks for an edit made while a write is in flight
 * and for one failing Jira field update.
 */
function mirrorFixture(t: import('node:test').TestContext, fieldMappings: Partial<FieldMapping>[],
  init: { jira?: Record<string, unknown>; freshCustom?: Record<string, unknown>; rule?: Partial<IntegrationRule> } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const integration = { ...rule(fieldMappings), ...init.rule, ...ids };
  db.saveIntegration(integration);
  let minute = 0;
  const clock = () => new Date(Date.UTC(2026, 0, 1, 10, minute++)).toISOString();
  const jira: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Initial', description: null,
    status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, ...init.jira, updated: clock() } };
  const fresh: any = { id: 30, subject: 'Initial', description: '', status: 2, priority: 2, responder_id: null, custom_fields: { ...init.freshCustom }, updated_at: clock() };
  const jb = buildJiraBaseline(jira, integration);
  const fb = buildFreshBaseline(fresh, integration);
  db.saveSyncLink({ id: 'l', integrationId: 'r', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 30, jiraChecksum: jb.checksum, freshChecksum: fb.checksum,
    metadata: { jiraSnapshot: jb.snapshot, freshSnapshot: fb.snapshot,
      jiraMappingSignatures: mappingSignatures(integration, J2F), freshMappingSignatures: mappingSignatures(integration, F2J) } } as any);
  const writes = { jira: [] as any[], transitions: [] as string[], fresh: [] as any[] };
  const hooks: { inFlight?: () => void; failJiraUpdate?: boolean } = {};
  const inFlight = () => { const edit = hooks.inFlight; hooks.inFlight = undefined; edit?.(); };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ ...ids,
    jiraClient: { getIssue: async () => structuredClone(jira), validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
      updateIssue: async (_k: string, f: any) => {
        if (hooks.failJiraUpdate) { hooks.failJiraUpdate = false; throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }); }
        writes.jira.push(f); inFlight(); Object.assign(jira.fields, structuredClone(f)); jira.fields.updated = clock();
      },
      transitionIssueToStatus: async (_k: string, name: string) => {
        writes.transitions.push(name); inFlight(); jira.fields.status = { name }; jira.fields.updated = clock(); return true;
      } },
    freshClient: { getTicket: async () => structuredClone(fresh), updateTicket: async (_id: number, p: any) => {
      writes.fresh.push(p); inFlight();
      const { customFields, responderId, ...top } = p;
      Object.assign(fresh, top, responderId !== undefined ? { responder_id: responderId } : {});
      Object.assign(fresh.custom_fields, customFields);
      fresh.updated_at = clock();
      return structuredClone(fresh);
    } } });
  const total = () => writes.jira.length + writes.transitions.length + writes.fresh.length;
  return { jira, fresh, writes, hooks, clock, total,
    editRule: (rows: Partial<FieldMapping>[]) => db.saveIntegration({ ...integration, fieldMappings: rows as FieldMapping[] }),
    fromJira: () => engine.handleJiraEvent({ integrationId: 'r', issue: structuredClone(jira) }),
    fromFresh: () => engine.handleFreshEvent({ integrationId: 'r', ticket: structuredClone(fresh) }) };
}

test('Jira -> Freshworks mirrors of status, priority and assignee are refreshed once after a Freshworks -> Jira write, with no echo', async t => {
  // Freshworks 6 also maps to In Progress, which maps back to 3: an echo of the status would overwrite the 6.
  const f = mirrorFixture(t, [
    { jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F },
    { jiraField: 'priority', freshField: 'custom_fields.cf_jira_priority', direction: J2F },
    { jiraField: 'assignee', freshField: 'custom_fields.cf_jira_assignee', direction: J2F }
  ], { freshCustom: { cf_jira_status: 'Open', cf_jira_priority: 'Medium' },
    rule: { statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'In Progress', freshStatus: 6 }] } });
  Object.assign(f.fresh, { status: 6, priority: 4, responder_id: 5, updated_at: f.clock() });
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira], [['In Progress'], [{ priority: { name: 'Highest' }, assignee: { accountId: 'acc-5' } }]]);
  await f.fromJira();
  assert.deepEqual(f.writes.fresh, [{ customFields: { cf_jira_status: 'In Progress', cf_jira_priority: 'Highest', cf_jira_assignee: 5 } }]);
  const settled = f.total();
  await f.fromFresh(); await f.fromJira(); await f.fromFresh();
  assert.equal(f.total(), settled, 'no echo in the following rounds');
  assert.equal(f.fresh.status, 6);
});

test('a mirror into a Freshworks standard field the other side does not sync by default is refreshed too, beside a custom-field mirror of the same Jira field', async t => {
  const f = mirrorFixture(t, [
    { jiraField: 'priority', freshField: 'urgency', direction: J2F, valueMapping: [{ from: 'Medium', to: '2' }, { from: 'Highest', to: '3' }] as any },
    { jiraField: 'priority', freshField: 'custom_fields.cf_jira_priority', direction: J2F }
  ], { freshCustom: { cf_jira_priority: 'Medium' } });
  Object.assign(f.fresh, { priority: 4, updated_at: f.clock() });
  await f.fromFresh();
  assert.deepEqual(f.writes.jira, [{ priority: { name: 'Highest' } }]);
  await f.fromJira();
  assert.equal(f.writes.fresh.length, 1);
  assert.deepEqual([f.fresh.urgency, f.fresh.custom_fields.cf_jira_priority], ['3', 'Highest']);
  const settled = f.total();
  await f.fromFresh(); await f.fromJira();
  assert.equal(f.total(), settled, 'no echo');
});

test('Freshworks -> Jira mirrors of status, priority and responder are refreshed once after a Jira -> Freshworks write, with no echo', async t => {
  const f = mirrorFixture(t, [
    { jiraField: 'customfield_9', freshField: 'status', direction: F2J },
    { jiraField: 'customfield_10', freshField: 'priority', direction: F2J },
    { jiraField: 'customfield_11', freshField: 'responder_id', direction: F2J }
  ], { jira: { customfield_9: 2, customfield_10: 2 } });
  Object.assign(f.jira.fields, { status: { name: 'In Progress' }, priority: { name: 'Highest' }, assignee: { accountId: 'acc-5' }, updated: f.clock() });
  await f.fromJira();
  assert.deepEqual(f.writes.fresh.map(p => [p.status, p.priority, p.responderId]), [[3, 4, 5]]);
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira], [[], [{ customfield_9: 3, customfield_10: 4, customfield_11: 5 }]]);
  const settled = f.total();
  await f.fromJira(); await f.fromFresh(); await f.fromJira();
  assert.equal(f.total(), settled, 'no echo in the following rounds');
});

test('LAST_WINS: a mirror waiting for its refresh is not taken for a Jira edit (retry after a partly applied run)', async t => {
  const f = mirrorFixture(t, [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F }], { freshCustom: { cf_jira_status: 'Open' } });
  Object.assign(f.fresh, { status: 3, priority: 4, updated_at: f.clock() });
  f.hooks.failJiraUpdate = true;
  await assert.rejects(f.fromFresh(), /Service Unavailable/);
  assert.deepEqual([f.writes.transitions, f.writes.jira], [['In Progress'], []]);
  await f.fromFresh(); // the retry: Jira is newer (our transition), but none of its fields changed
  assert.deepEqual(f.writes.jira, [{ priority: { name: 'Highest' } }]);
  await f.fromJira();
  assert.deepEqual(f.writes.fresh, [{ customFields: { cf_jira_status: 'In Progress' } }]);
});

test('LAST_WINS: an edit made while the other direction was writing still syncs at once in both directions', async t => {
  const j2f = mirrorFixture(t, [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F }], { freshCustom: { cf_jira_status: 'Open' } });
  Object.assign(j2f.fresh, { status: 3, updated_at: j2f.clock() });
  j2f.hooks.inFlight = () => { j2f.fresh.subject = 'Edited in flight'; j2f.fresh.updated_at = j2f.clock(); };
  await j2f.fromFresh();
  await j2f.fromFresh();
  assert.deepEqual(j2f.writes.jira, [{ summary: 'Edited in flight' }]);

  const f2j = mirrorFixture(t, [{ jiraField: 'customfield_9', freshField: 'status', direction: F2J }], { jira: { customfield_9: 2 } });
  Object.assign(f2j.jira.fields, { status: { name: 'In Progress' }, updated: f2j.clock() });
  f2j.hooks.inFlight = () => { f2j.jira.fields.summary = 'Edited in flight'; f2j.jira.fields.updated = f2j.clock(); };
  await f2j.fromJira();
  await f2j.fromJira();
  assert.deepEqual(f2j.writes.fresh.map(p => p.subject), [undefined, 'Edited in flight']);
});

// Rotation: Jira -> Freshworks A -> a, B -> b, C -> c; Freshworks -> Jira a -> B, b -> C, c -> A (not inverses).
const SAME_DIRECTION_VM = [{ from: 'A', to: 'a' }, { from: 'B', to: 'b' }, { from: 'C', to: 'c' }];
const ROTATION_VM = [{ from: 'B', to: 'a' }, { from: 'C', to: 'b' }, { from: 'A', to: 'c' }];
for (const spelled of ['the same', 'differently'] as const) {
  test(`one-way mappings that form a pair or a cycle (fields spelled ${spelled}) write once and never ping-pong`, async t => {
    const prefixed = spelled === 'differently';
    const pair = mirrorFixture(t, [
      { jiraField: 'customfield_1', freshField: prefixed ? 'cf_y' : 'custom_fields.cf_y', direction: J2F, valueMapping: SAME_DIRECTION_VM as any },
      { jiraField: prefixed ? 'fields.customfield_1' : 'customfield_1', freshField: 'custom_fields.cf_y', direction: F2J, valueMapping: ROTATION_VM as any }
    ], { jira: { customfield_1: 'A' }, freshCustom: { cf_y: 'a' } });
    pair.fresh.custom_fields.cf_y = 'b'; pair.fresh.updated_at = pair.clock();
    for (let round = 0; round < 4; round++) { await pair.fromFresh(); await pair.fromJira(); }
    assert.deepEqual([pair.writes.jira, pair.writes.fresh, pair.fresh.custom_fields.cf_y], [[{ customfield_1: 'C' }], [], 'b']);

    const cycle = mirrorFixture(t, [
      { jiraField: 'customfield_1', freshField: 'custom_fields.cf_y', direction: J2F },
      { jiraField: 'customfield_2', freshField: prefixed ? 'cf_y' : 'custom_fields.cf_y', direction: F2J },
      { jiraField: prefixed ? 'fields.customfield_2' : 'customfield_2', freshField: 'custom_fields.cf_v', direction: J2F },
      { jiraField: prefixed ? 'fields.customfield_1' : 'customfield_1', freshField: prefixed ? 'cf_v' : 'custom_fields.cf_v', direction: F2J, valueMapping: ROTATION_VM as any }
    ], { jira: { customfield_1: 'a', customfield_2: 'a' }, freshCustom: { cf_y: 'a', cf_v: 'a' } });
    cycle.jira.fields.customfield_1 = 'b'; cycle.jira.fields.updated = cycle.clock();
    for (let round = 0; round < 5; round++) { await cycle.fromJira(); await cycle.fromFresh(); }
    assert.equal(cycle.total(), 1, JSON.stringify(cycle.writes));
  });
}

test('a one-way mapping into a field the other direction syncs by default never writes back what that sync brought from it', async t => {
  // Jira status -> Freshworks priority is no default pair, so the status matrix still writes Jira both ways. The user
  // sets the Freshworks status and priority at once; a refresh of the mapping would overwrite that priority with 4.
  const f = mirrorFixture(t, [{ jiraField: 'status', freshField: 'priority', direction: J2F, valueMapping: [{ from: 'Open', to: '2' }, { from: 'In Progress', to: '4' }] as any }]);
  Object.assign(f.fresh, { status: 3, priority: 1, updated_at: f.clock() });
  for (let round = 0; round < 3; round++) { await f.fromFresh(); await f.fromJira(); }
  assert.deepEqual([f.writes.transitions, f.writes.fresh, f.fresh.priority], [['In Progress'], [], 1]);

  // The other way: the Jira status matrix writes the Freshworks status, which a Freshworks -> Jira mapping into the Jira
  // priority reads.
  const back = mirrorFixture(t, [{ jiraField: 'priority', freshField: 'status', direction: F2J }]);
  Object.assign(back.jira.fields, { status: { name: 'In Progress' }, updated: back.clock() });
  for (let round = 0; round < 3; round++) { await back.fromJira(); await back.fromFresh(); }
  assert.deepEqual([back.writes.fresh.map(p => p.status), back.writes.jira, back.writes.transitions], [[3], [], []]);
});

test('an empty source of a mapping into the Jira status skips the transition, and the other fields still sync', async t => {
  for (const empty of [null, '', '  ']) {
    const values = await resolveFreshToJiraValues(rule([{ jiraField: 'status.name', freshField: 'custom_fields.cf_state', direction: 'BIDIRECTIONAL' as never }]),
      ticket({ custom_fields: { cf_state: empty } }), false);
    assert.equal(values.targetJiraStatus, undefined, JSON.stringify(empty));
  }
  const f = mirrorFixture(t, [{ jiraField: 'status.name', freshField: 'custom_fields.cf_state', direction: F2J }], { freshCustom: { cf_state: null } });
  Object.assign(f.fresh, { subject: 'Edited in Freshworks', updated_at: f.clock() });
  await f.fromFresh();
  assert.deepEqual([f.writes.transitions, f.writes.jira], [[], [{ summary: 'Edited in Freshworks' }]]);
});

test('two mappings into the Jira status: the first one decides both the change and the value', async t => {
  const mappings = [
    { jiraField: 'status', freshField: 'custom_fields.cf_a', direction: F2J },
    { jiraField: 'status.name', freshField: 'custom_fields.cf_b', direction: F2J }
  ];
  assert.deepEqual(mapCustomFieldsFreshToJira(rule(mappings), ticket({ custom_fields: { cf_a: 'In Progress', cf_b: 'Done' } }), false).system, { status: 'In Progress' });
  const f = mirrorFixture(t, mappings, { freshCustom: { cf_a: 'Open', cf_b: 'Open' } });
  f.fresh.custom_fields.cf_b = 'Done'; f.fresh.updated_at = f.clock();
  await f.fromFresh();
  assert.deepEqual(f.writes.transitions, [], 'a change of the second mapping\'s source moves nothing');
  f.fresh.custom_fields.cf_a = 'In Progress'; f.fresh.updated_at = f.clock();
  await f.fromFresh();
  assert.deepEqual(f.writes.transitions, ['In Progress'], 'the first mapping\'s value, not the second one\'s');
});

test('one-way pairs through the title alias keep the value the user set', async t => {
  // Jira -> Freshworks customfield_1 -> `title` (the subject) with Freshworks -> Jira `subject` -> customfield_1.
  const fresh = mirrorFixture(t, [
    { jiraField: 'customfield_1', freshField: 'title', direction: J2F, valueMapping: SAME_DIRECTION_VM as any },
    { jiraField: 'customfield_1', freshField: 'subject', direction: F2J, valueMapping: ROTATION_VM as any }
  ], { jira: { customfield_1: 'A' } });
  fresh.jira.fields.customfield_1 = 'B'; fresh.jira.fields.updated = fresh.clock();
  for (let round = 0; round < 4; round++) { await fresh.fromJira(); await fresh.fromFresh(); }
  assert.deepEqual([fresh.writes.fresh.map(p => p.subject), fresh.writes.jira, fresh.jira.fields.customfield_1], [['b'], [], 'B']);

  // Jira -> Freshworks `summary` -> cf_y with Freshworks -> Jira cf_y -> `title` (the summary).
  const jira = mirrorFixture(t, [
    { jiraField: 'summary', freshField: 'custom_fields.cf_y', direction: J2F, valueMapping: ROTATION_VM.map(({ from, to }) => ({ from: to, to: from })) as any },
    { jiraField: 'title', freshField: 'custom_fields.cf_y', direction: F2J, valueMapping: ROTATION_VM as any }
  ], { freshCustom: { cf_y: 'a' } });
  jira.fresh.custom_fields.cf_y = 'b'; jira.fresh.updated_at = jira.clock();
  for (let round = 0; round < 4; round++) { await jira.fromFresh(); await jira.fromJira(); }
  assert.deepEqual([jira.writes.jira.map(p => p.summary), jira.writes.fresh, jira.fresh.custom_fields.cf_y], [['C'], [], 'b']);

  // A Freshworks -> Jira mapping reading `title` still gets the subject a Jira -> Freshworks run wrote.
  const source = mirrorFixture(t, [{ jiraField: 'customfield_t', freshField: 'title', direction: F2J }], { jira: { customfield_t: 'Initial' } });
  Object.assign(source.jira.fields, { summary: 'Edited in Jira', updated: source.clock() });
  await source.fromJira();
  await source.fromFresh();
  assert.deepEqual([source.writes.fresh.map(p => p.subject), source.writes.jira], [['Edited in Jira'], [{ customfield_t: 'Edited in Jira' }]]);
});

test('mirrors both ways under every conflict policy: refreshed where that direction syncs fields, then settled', async t => {
  // JIRA_WINS and FRESH_WINS never run field updates the other way on a linked pair, so those mirrors keep their value.
  const expected = { LAST_WINS: ['In Progress', 4], JIRA_WINS: ['Open', 2], FRESH_WINS: ['Open', 2] };
  for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    const f = mirrorFixture(t, [
      { jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: J2F },
      { jiraField: 'customfield_9', freshField: 'priority', direction: F2J }
    ], { freshCustom: { cf_jira_status: 'Open' }, jira: { customfield_9: 2 }, rule: { conflictResolution } });
    Object.assign(f.fresh, { status: 3, updated_at: f.clock() });
    Object.assign(f.jira.fields, { priority: { name: 'Highest' }, updated: f.clock() });
    for (let round = 0; round < 3; round++) { await f.fromFresh(); await f.fromJira(); }
    const settled = f.total();
    for (let round = 0; round < 3; round++) { await f.fromFresh(); await f.fromJira(); }
    assert.equal(f.total(), settled, `${conflictResolution}: ${JSON.stringify(f.writes)}`);
    assert.deepEqual([f.fresh.custom_fields.cf_jira_status, f.jira.fields.customfield_9], expected[conflictResolution], conflictResolution);
  }
});

test('the baselines a handler write leaves behind: one-way mirrors of the other direction, not into a default-synced field, not of a field a mapping of the write direction writes', () => {
  const blank = () => ({ metadata: { jiraSnapshot: { customFields: {} }, freshSnapshot: { customFields: {} } } }) as any;
  // A Freshworks -> Jira write of customfield_1: a recorded key is a baseline advanced, a missing one is left behind.
  const afterJiraWrite = (mappings: Partial<FieldMapping>[]) => {
    const link = blank();
    recordJiraWrite(link, rule(mappings), { customfield_1: 'x' }, undefined, undefined, undefined, true);
    return link.metadata.jiraSnapshot.customFields;
  };
  for (const target of ['subject', 'title', 'description', 'status', 'priority', 'responder_id', 'responderId']) {
    assert.deepEqual(afterJiraWrite([{ jiraField: 'customfield_1', freshField: target, direction: J2F }]), { customfield_1: 'x' }, target);
  }
  for (const target of ['custom_fields.cf_z', 'cf_z', 'urgency', 'custom_fields.status']) {
    assert.deepEqual(afterJiraWrite([{ jiraField: 'customfield_1', freshField: target, direction: J2F }]), {}, target);
  }
  assert.deepEqual(afterJiraWrite([{ jiraField: 'fields.customfield_1', freshField: 'cf_y', direction: 'BIDIRECTIONAL' as never },
    { jiraField: 'customfield_1', freshField: 'cf_z', direction: J2F }]), { 'fields.customfield_1': 'x', customfield_1: 'x' }, 'a bidirectional mapping may have written it');
  assert.deepEqual(afterJiraWrite([{ jiraField: 'customfield_1', freshField: 'cf_z', direction: J2F }]).customfield_1, undefined);

  // A Jira -> Freshworks write of cf_a.
  const afterFreshWrite = (mappings: Partial<FieldMapping>[]) => {
    const link = blank();
    recordFreshWrite(link, rule(mappings), { customFields: { cf_a: 'x' } }, undefined, true);
    return link.metadata.freshSnapshot.customFields;
  };
  for (const target of ['summary', 'title', 'fields.description', 'status', 'status.name', 'priority', 'assignee', 'assignee.accountId']) {
    assert.deepEqual(afterFreshWrite([{ jiraField: target, freshField: 'cf_a', direction: F2J }]), { cf_a: 'x' }, target);
  }
  for (const target of ['customfield_9', 'fields.customfield_9', 'labels']) {
    assert.deepEqual(afterFreshWrite([{ jiraField: target, freshField: 'cf_a', direction: F2J }]), {}, target);
  }
  assert.deepEqual(afterFreshWrite([{ jiraField: 'customfield_2', freshField: 'custom_fields.cf_a.value', direction: J2F },
    { jiraField: 'customfield_9', freshField: 'cf_a', direction: F2J }]).cf_a, 'x', 'a mapping of the write direction into a sub-path of cf_a');
});

test('the Freshworks ticket id written by a Freshworks -> Jira update reaches a Jira -> Freshworks mirror of that field', async t => {
  const f = mirrorFixture(t, [{ jiraField: 'customfield_300', freshField: 'custom_fields.cf_ticket_ref', direction: J2F }],
    { rule: { jiraCustomFieldForTicketId: 'customfield_300' } });
  Object.assign(f.fresh, { subject: 'Edited', updated_at: f.clock() });
  await f.fromFresh();
  assert.deepEqual(f.writes.jira, [{ summary: 'Edited', customfield_300: '30' }]);
  await f.fromJira();
  assert.deepEqual(f.writes.fresh, [{ customFields: { cf_ticket_ref: '30' } }]);
  const settled = f.total();
  await f.fromFresh(); await f.fromJira();
  assert.equal(f.total(), settled);
});

test('dropping a Jira -> Freshworks row that an earlier one shadows: what the rule editor advises leaves the Jira field alone (JFSHD-220)', async t => {
  const used = { jiraField: 'customfield_9', freshField: 'subject', direction: J2F };
  const oneWay = { jiraField: 'summary', freshField: 'subject', direction: J2F };
  const twoWay = { ...oneWay, direction: 'BIDIRECTIONAL' as const };
  /** The Jira summary after the rule edit, then after an agent edited the ticket subject. */
  const summaries = async (before: Partial<FieldMapping>[], after: Partial<FieldMapping>[]) => {
    const f = mirrorFixture(t, before, { jira: { summary: 'Jira', customfield_9: 'Initial' } });
    f.editRule(after);
    await f.fromFresh(); await f.fromJira(); await f.fromFresh();
    const edited = f.jira.fields.summary;
    Object.assign(f.fresh, { subject: 'Agent', updated_at: f.clock() });
    await f.fromFresh();
    return [edited, f.jira.fields.summary];
  };
  assert.deepEqual(await summaries([used, oneWay], [used, oneWay]), ['Jira', 'Jira'], 'the unused one-way row keeps Freshworks out');
  assert.deepEqual(await summaries([used, oneWay], [used, { ...oneWay, syncOnCreate: false, syncOnUpdate: false }]), ['Jira', 'Jira'], 'and still does while it is off');
  assert.deepEqual(await summaries([used, oneWay], [used]), ['Jira', 'Agent'], 'removed, it opens that direction');
  assert.deepEqual(await summaries([used, twoWay], [used, twoWay]), ['Jira', 'Agent'], 'an unused two-way row still runs Freshworks -> Jira');
  assert.deepEqual(await summaries([used, twoWay], [used, { ...twoWay, direction: F2J }]), ['Initial', 'Agent'], 'a changed direction sends the value of the ticket');
});

test('dropping a shadowed Jira -> Freshworks row can write the used value over an agent\'s edit, as the rule editor warns (JFSHD-220)', async t => {
  const used = { jiraField: 'customfield_9', freshField: 'subject', direction: J2F };
  const unused = { jiraField: 'summary', freshField: 'subject', direction: J2F };
  const off = { syncOnCreate: false, syncOnUpdate: false };
  /** The ticket subject an agent edited, after the rule edit and a sync without any change in Jira. */
  const subject = async (after: Partial<FieldMapping>[], over: Partial<IntegrationRule> = {}, before: Partial<FieldMapping>[] = [used, unused]) => {
    const f = mirrorFixture(t, before, { jira: { summary: 'Jira', customfield_9: 'Initial' }, rule: over });
    Object.assign(f.fresh, { subject: 'Agent', updated_at: f.clock() });
    await f.fromFresh(); await f.fromJira();
    assert.equal(f.fresh.subject, 'Agent', 'the edit itself is left alone');
    f.editRule(after);
    await f.fromFresh(); await f.fromJira();
    return f.fresh.subject;
  };
  assert.equal(await subject([used, unused]), 'Agent', 'the same rows send nothing');
  assert.equal(await subject([used, { ...unused, ...off }]), 'Initial', 'turned off');
  assert.equal(await subject([used], { direction: J2F, conflictResolution: 'JIRA_WINS' }), 'Initial', 'removed');
  assert.equal(await subject([unused], { direction: J2F, conflictResolution: 'JIRA_WINS' }), 'Jira', 'the used one removed');
  assert.equal(await subject([used, { ...unused, ...off }], { conflictResolution: 'FRESH_WINS' }), 'Agent', 'Freshworks wins');
  assert.equal(await subject([used, { ...unused, syncOnUpdate: false, syncOnCreate: false }], {}, [used, { ...unused, syncOnUpdate: false }]), 'Agent', 'a create-only row');
  assert.equal(await subject([used, { ...unused, direction: F2J }], {}, [used, { ...unused, direction: 'BIDIRECTIONAL' as const }]), 'Initial', 'a two-way row set to Freshworks -> Jira');
  const title = { ...unused, freshField: 'title' };
  assert.equal(await subject([used, { ...title, ...off }], {}, [used, title]), 'Agent', 'another spelling is another signature');
});
