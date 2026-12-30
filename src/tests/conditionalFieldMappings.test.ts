import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { conditionRefusal, possibleWriters } from '../services/sync/fieldMapping.js';
import { JiraTransitionUnavailableError } from '../services/sync/jiraTransitions.js';
import { calculateChecksum, mappingSignatures } from '../services/sync/linkSnapshots.js';
import { ManualLinkService } from '../services/sync/manualLinkService.js';
import { ruleForRecord } from '../services/sync/mappingCondition.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { runTraced, type FinishedTrace } from '../services/trace/traceContext.js';
import type { FieldMapping, IntegrationRule, SyncLink, TriggerFilterNode } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

/** Field mappings with a condition (JFSHD-95, Project Pitfalls §57). */

const J2F = 'JIRA_TO_FRESH' as const;
const F2J = 'FRESH_TO_JIRA' as const;
const BUG: TriggerFilterNode[] = [{ field: 'issuetype', operator: 'EQUALS', value: 'Bug' }];
const KIND_BUG: TriggerFilterNode[] = [{ field: 'cf_kind', operator: 'EQUALS', value: 'Bug' }];

const row = (jiraField: string, freshField: string, over: Partial<FieldMapping> = {}): FieldMapping =>
  ({ jiraField, freshField, direction: 'BIDIRECTIONAL', ...over });
/** The issue type copied into a ticket field, so one Jira edit makes both conditions hold. */
const KIND = row('issuetype', 'cf_kind', { direction: J2F });
/** Two Jira values share one Freshworks value: a write back would turn Platinum into Gold. */
const LOSSY = [{ from: 'Gold', to: 'VIP' }, { from: 'Platinum', to: 'VIP' }];

interface Start { jira?: Record<string, unknown>; custom?: Record<string, unknown>; fresh?: Record<string, unknown>; rule?: Partial<IntegrationRule>;
  /** What Jira puts into fields a creation leaves out. */
  jiraDefaults?: Record<string, unknown> }

/**
 * One pair over a real database and engine, with two fake providers that keep what is written, stamp every edit and write
 * with a running clock (LAST_WINS compares it) and leave impact and urgency out of a write's answer, as Freshservice does.
 */
function scenario(t: TestContext, fieldMappings: FieldMapping[], start: Start = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  let rule = {
    id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: '', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings, statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...start.rule, ...ids
  } as IntegrationRule;
  db.saveIntegration(rule);
  let minute = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 10, minute++)).toISOString();
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null,
    status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, ...start.jira, updated: now() } };
  const ticket: any = { id: 30, subject: 'S', description: '', status: 2, priority: 2, responder_id: null, tags: [], ...start.fresh,
    custom_fields: { ...start.custom }, updated_at: now() };
  const writes = { jira: [] as any[], fresh: [] as any[], moves: [] as string[] };
  const offScreen = new Set<string>();
  const answered = () => { const { impact: _impact, urgency: _urgency, ...answer } = structuredClone(ticket); return answer; };
  const jiraClient: any = {
    getIssue: async () => structuredClone(issue),
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({
      validFields: Object.fromEntries(Object.entries(fields).filter(([key]) => !offScreen.has(key))), droppedFields: Object.keys(fields).filter(key => offScreen.has(key)) }),
    createIssue: async ({ summary, customFields }: any) => {
      writes.jira.push(structuredClone(customFields));
      Object.assign(issue.fields, { summary }, structuredClone(start.jiraDefaults ?? {}), structuredClone(customFields), { updated: now() });
      return { id: '1', key: 'P-1' };
    },
    updateIssue: async (_key: string, fields: any) => {
      if (Object.keys(fields).length) writes.jira.push(structuredClone(fields));
      Object.assign(issue.fields, structuredClone(fields), { updated: now() });
    },
    transitionIssueToStatus: async (_key: string, name: string) => {
      if (issue.fields.status.name === name) return false;
      writes.moves.push(name); issue.fields.status = { name }; issue.fields.updated = now(); return true;
    },
    getComments: async () => []
  };
  const freshClient: any = {
    getTicket: async () => structuredClone(ticket),
    createTicket: async ({ subject, status, priority, customFields, standardFields }: any) => {
      writes.fresh.push(structuredClone({ ...standardFields, ...customFields }));
      Object.assign(ticket, { subject, status: status ?? 2, priority: priority ?? 2 }, standardFields, { updated_at: now() });
      Object.assign(ticket.custom_fields, customFields);
      return answered();
    },
    updateTicket: async (_id: number, { customFields, ...standard }: any) => {
      writes.fresh.push(structuredClone({ ...standard, ...customFields }));
      Object.assign(ticket, standard, { updated_at: now() });
      Object.assign(ticket.custom_fields, customFields);
      return answered();
    },
    getConversations: async () => []
  };
  const clients = { ...ids, jiraClient, freshClient };
  const engine = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => clients;
  const taken = () => { const made = structuredClone(writes); writes.jira.length = writes.fresh.length = writes.moves.length = 0; return made; };
  /** A run of one side; returns the writes it made to the other. */
  const fromJira = async (event: Record<string, unknown> = {}) => {
    await engine.handleJiraEvent({ integrationId: 'r', triggerSource: 'POLLING', issue: structuredClone(issue), ...event } as any);
    return taken().fresh;
  };
  const fromFresh = async (event: Record<string, unknown> = {}) => {
    await engine.handleFreshEvent({ integrationId: 'r', triggerSource: 'POLLING', ticket: structuredClone(ticket), ...event } as any);
    const made = taken();
    return made.moves.length ? [...made.jira, { status: made.moves[0] }] : made.jira;
  };
  return {
    db, engine, clients, issue, ticket, fromJira, fromFresh, offScreen,
    get rule() { return rule; },
    link: (): SyncLink => db.getSyncLinkByFreshId(ids.freshConnectionId, 30)!,
    editJira(fields: Record<string, unknown>) { Object.assign(issue.fields, fields, { updated: now() }); },
    editFresh(custom: Record<string, unknown>, top: Record<string, unknown> = {}) { Object.assign(ticket, top, { updated_at: now() }); Object.assign(ticket.custom_fields, custom); },
    saveRule(over: Partial<IntegrationRule>) {
      engine.initializeMappingSignatures('r');
      rule = { ...rule, ...over };
      db.saveIntegration(rule);
    },
    saveRows(rows: FieldMapping[]) { this.saveRule({ fieldMappings: rows }); },
    /** Three more rounds both ways write nothing: no echo and no ping-pong. */
    async assertSettled(message = 'settled') {
      for (let round = 1; round <= 3; round++) {
        assert.deepEqual([await fromJira(), await fromFresh()], [[], []], `${message}: round ${round}`);
      }
    }
  };
}
const type = (name: string) => ({ issuetype: { name } });

// --- The decision itself ---

test('a rule without conditions is used as it is, with the signatures stored links already have', () => {
  const rows = [row('customfield_1', 'cf_a', { valueMapping: LOSSY, syncOnCreate: true }), row('customfield_2', 'cf_a'), row('customfield_3', 'cf_b', { direction: F2J })];
  const rule = { fieldMappings: rows } as IntegrationRule;
  assert.equal(ruleForRecord(rule, J2F, {}), rule);
  assert.equal(ruleForRecord({ ...rule, fieldMappings: [row('customfield_1', 'cf_a', { condition: { freshFilters: KIND_BUG } })] }, J2F, {}).fieldMappings[0].conditionUnmet, undefined, 'the other direction only');
  // The formula of the releases before conditions: every row of a key together, hashed as stored.
  assert.equal(mappingSignatures(rule, J2F).cf_a, calculateChecksum([rows[0], rows[1]]));
  assert.equal(mappingSignatures(rule, F2J).customfield_3, calculateChecksum([rows[2]]));
  // A field with a conditional row has the signature of the row that fills it, whatever the condition says, or none.
  const signed = (name: string, value = 'Bug') => mappingSignatures(ruleForRecord({ fieldMappings: [{ ...rows[0], condition: { jiraFilters: [{ ...BUG[0], value }] } }] } as IntegrationRule, J2F, { fields: type(name) } as any), J2F).cf_a;
  assert.equal(signed('Bug'), `~${calculateChecksum([rows[0]])}`);
  assert.equal(signed('Task', 'Task'), signed('Bug'));
  assert.equal(signed('Task'), undefined);
});

test('conditionRefusal and possibleWriters', () => {
  assert.equal(conditionRefusal(row('customfield_1', 'cf_a', { direction: F2J }), J2F), 'DIRECTION');
  assert.equal(conditionRefusal(row('customfield_1', 'title'), J2F), 'TITLE_OR_DESCRIPTION');
  assert.equal(conditionRefusal(row('fields.description', 'cf_a'), F2J), 'TITLE_OR_DESCRIPTION');
  assert.equal(conditionRefusal(row('fields.description', 'cf_a'), J2F), null, 'the description as a source is fine');
  const rows = [row('a', 'cf_x', { condition: { jiraFilters: BUG } }), row('b', 'cf_x', { syncOnUpdate: false }), row('c', 'cf_x'), row('d', 'cf_x')];
  const names = (isCreate: boolean, direction: typeof J2F | typeof F2J = J2F) => possibleWriters(rows, direction, isCreate, () => true).map(m => m.jiraField);
  assert.deepEqual([names(true), names(false), names(false, F2J)], [['a', 'b'], ['a', 'c'], ['a']]);
});

// --- Creation ---

test('a creation writes a conditional field only when the condition is met, defaults and fallback included', async t => {
  const rows = [row('customfield_1', 'cf_cause', { direction: J2F, defaultValueOnCreate: 'default', emptyFallback: 'fallback', condition: { jiraFilters: BUG } })];
  const bug = scenario(t, rows, { jira: { ...type('Bug'), customfield_1: 'leak' } });
  assert.deepEqual(await bug.fromJira(), [{ cf_cause: 'leak' }]);
  await bug.assertSettled();
  const task = scenario(t, rows, { jira: { customfield_1: null } });
  assert.deepEqual(await task.fromJira(), [{}]);
  await task.assertSettled();

  const back = [row('customfield_1', 'cf_cause', { direction: F2J, defaultValueOnCreate: 'default', condition: { freshFilters: KIND_BUG } })];
  assert.deepEqual(await scenario(t, back, { custom: { cf_kind: 'Bug', cf_cause: 'leak' } }).fromFresh(), [{ customfield_1: 'leak' }]);
  assert.deepEqual(await scenario(t, back, { custom: { cf_kind: 'Other' } }).fromFresh(), [{}]);
});

// --- A condition that switches ---

test('the value is sent once when the condition starts to hold, stays when it ends, and follows a change made meanwhile', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { customfield_1: 'leak' } });
  await s.fromJira();
  assert.equal(s.ticket.custom_fields.cf_cause, undefined);
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ cf_cause: 'leak' }], 'no mapped field changed, only the issue type');
  await s.assertSettled('met');
  s.editJira(type('Task'));
  assert.deepEqual(await s.fromJira(), []);
  s.editJira({ customfield_1: 'crash' });
  assert.deepEqual(await s.fromJira(), [], 'a change while the condition is not met');
  assert.equal(s.ticket.custom_fields.cf_cause, 'leak', 'the target keeps its value');
  await s.assertSettled('not met');
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ cf_cause: 'crash' }]);
  await s.assertSettled('met again');
});

test('the same Freshworks -> Jira', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_cause: 'leak' } });
  await s.fromFresh();
  s.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'leak' }]);
  await s.assertSettled('met');
  s.editFresh({ cf_kind: 'Other', cf_cause: 'crash' });
  assert.deepEqual(await s.fromFresh(), []);
  s.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'crash' }]);
  await s.assertSettled('met again');
});

test('a value the ticket already had is not sent again: what an agent wrote meanwhile stays', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { ...type('Bug'), customfield_1: 'leak' } });
  await s.fromJira();
  s.editFresh({ cf_cause: 'agent' });
  await s.fromFresh();
  s.editJira(type('Task'));
  await s.fromJira();
  s.editJira({ summary: 'Renamed' });
  assert.deepEqual(await s.fromJira(), [{ subject: 'Renamed' }], 'a run between the switches');
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), []);
  assert.equal(s.ticket.custom_fields.cf_cause, 'agent');
});

test('a condition that starts to hold never clears the target with an empty source; the next change is sent', async t => {
  for (const empty of [null, undefined, '', []]) {
    const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { customfield_1: empty }, custom: { cf_cause: 'agent' } });
    await s.fromJira();
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), []);
    s.editJira({ customfield_1: 'leak' });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'leak' }]);
    s.editJira({ customfield_1: null });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: null }], 'cleared while the condition is met');

    const back = scenario(t, [row('customfield_1', 'cf_cause', { condition: { freshFilters: KIND_BUG } })], { jira: { customfield_1: 'jira' }, custom: { cf_cause: empty } });
    await back.fromFresh();
    back.issue.fields.customfield_1 = 'jira';
    back.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await back.fromFresh(), []);
    assert.equal(back.issue.fields.customfield_1, 'jira');
  }
  const fallback = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, emptyFallback: 'N/A', condition: { jiraFilters: BUG } })], { custom: { cf_cause: 'agent' } });
  await fallback.fromJira();
  fallback.editJira(type('Bug'));
  assert.deepEqual(await fallback.fromJira(), [{ cf_cause: 'N/A' }], 'an empty fallback is a value');
  // Values the mapper turns into an empty one: an empty document, and a list, for which it does not use the fallback.
  for (const [empty, emptyFallback] of [[{ type: 'doc', version: 1, content: [] }, undefined], [{ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [] }] }, undefined], [[], 'N/A'], [null, '']] as const) {
    const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, emptyFallback, condition: { jiraFilters: BUG } })], { jira: { customfield_1: empty }, custom: { cf_cause: 'agent' } });
    await s.fromJira();
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), [], JSON.stringify([empty, emptyFallback]));
  }
  const title = scenario(t, [row('customfield_1', 'title', { direction: F2J, condition: { freshFilters: KIND_BUG } })]);
  await title.fromFresh();
  title.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await title.fromFresh(), [{ customfield_1: 'S' }], 'the subject, which no snapshot field is named title for');
});

test('a condition that ends is recorded also when no mapped value changed with it', async t => {
  // Bug: row 1, Epic: none, Task: row 2, whose source is empty.
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }), row('customfield_2', 'cf_cause', { direction: J2F, condition: { jiraFilters: [{ ...BUG[0], value: 'Task' }] } })],
    { jira: { ...type('Bug'), customfield_1: 'one', customfield_2: null } });
  await s.fromJira();
  s.editJira(type('Epic'));
  assert.deepEqual(await s.fromJira(), []);
  s.editFresh({ cf_cause: 'agent' });
  await s.fromFresh();
  s.editJira(type('Task'));
  assert.deepEqual(await s.fromJira(), [], 'no row filled the field before, so the empty source clears nothing');

  const back = scenario(t, [row('customfield_1', 'cf_a', { direction: F2J, condition: { freshFilters: KIND_BUG } }), row('customfield_1', 'cf_b', { direction: F2J, condition: { freshFilters: [{ ...KIND_BUG[0], value: 'Task' }] } })],
    { custom: { cf_kind: 'Bug', cf_a: 'one', cf_b: null } });
  await back.fromFresh();
  back.editFresh({ cf_kind: 'Epic' });
  assert.deepEqual(await back.fromFresh(), []);
  back.editJira({ customfield_1: 'user' });
  await back.fromJira();
  back.editFresh({ cf_kind: 'Task' });
  assert.deepEqual(await back.fromFresh(), []);
  assert.equal(back.issue.fields.customfield_1, 'user');
});

test('an older read of the record records no condition', async t => {
  // The row fills its field and is not in step: the other direction replaced its source. A read from before the condition held must not end it.
  const s = scenario(t, [row('customfield_1', 'cf_a'), row('customfield_1', 'cf_b', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { ...type('Bug'), customfield_1: 'one' } });
  const back = scenario(t, [row('customfield_1', 'cf_a'), row('customfield_2', 'cf_a', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug', cf_a: 'one' } });
  await s.fromJira();
  await back.fromFresh();
  s.editFresh({ cf_a: 'two' });
  back.editJira({ customfield_1: 'two' });
  assert.deepEqual([await s.fromFresh(), await back.fromJira()], [[{ customfield_1: 'two' }], [{ cf_a: 'two' }]]);
  assert.deepEqual([await s.fromJira(), await back.fromFresh()], [[], []]);
  s.editFresh({ cf_b: 'agent' });
  back.editJira({ customfield_2: 'user' });
  await s.fromFresh();
  await back.fromJira();
  const before = [s.link().metadata, back.link().metadata];
  const older = '2026-01-01T09:00:00.000Z';
  const issue = structuredClone(s.issue), ticket = structuredClone(back.ticket);
  Object.assign(issue.fields, type('Task'), { updated: older });
  Object.assign(ticket, { updated_at: older }).custom_fields.cf_kind = 'Other';
  const { getIssue } = s.clients.jiraClient, { getTicket } = back.clients.freshClient;
  s.clients.jiraClient.getIssue = async () => structuredClone(issue);
  back.clients.freshClient.getTicket = async () => structuredClone(ticket);
  assert.deepEqual([await s.fromJira({ issue }), await back.fromFresh({ ticket })], [[], []]);
  assert.deepEqual([s.link().metadata, back.link().metadata], before);
  s.clients.jiraClient.getIssue = getIssue;
  back.clients.freshClient.getTicket = getTicket;
  assert.deepEqual([await s.fromJira(), await back.fromFresh()], [[], []]);
  assert.deepEqual([s.ticket.custom_fields.cf_b, back.issue.fields.customfield_2], ['agent', 'user']);
});

test('a value another row wrote into the source is sent when the condition holds again', async t => {
  for (const writtenWhile of ['Other', 'Bug']) {
    const s = scenario(t, [row('customfield_1', 'cf_b', { direction: J2F }), row('customfield_3', 'cf_b', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug', cf_b: 'one' } });
    assert.deepEqual(await s.fromFresh(), [{ customfield_3: 'one' }]);
    s.editFresh({ cf_kind: writtenWhile });
    await s.fromFresh();
    s.editJira({ customfield_1: 'two' });
    assert.deepEqual(await s.fromJira(), [{ cf_b: 'two' }]);
    assert.deepEqual(await s.fromFresh(), []);
    s.editFresh({ cf_kind: 'Other' });
    assert.deepEqual(await s.fromFresh(), []);
    s.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await s.fromFresh(), [{ customfield_3: 'two' }], `written while the ticket was: ${writtenWhile}`);
  }
});

test('a value sent by the creation is in step, both ways', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { ...type('Bug'), customfield_1: 'one' } });
  const back = scenario(t, [row('customfield_1', 'cf_cause', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug', cf_cause: 'one' } });
  assert.deepEqual([await s.fromJira(), await back.fromFresh()], [[{ cf_cause: 'one' }], [{ customfield_1: 'one' }]]);
  s.editFresh({ cf_cause: 'agent' });
  back.editJira({ customfield_1: 'user' });
  await s.fromFresh();
  await back.fromJira();
  for (const name of ['Task', 'Bug']) {
    s.editJira(type(name));
    back.editFresh({ cf_kind: name });
    assert.deepEqual([await s.fromJira(), await back.fromFresh()], [[], []], name);
  }
});

test('a write that makes the other direction\'s condition hold is not sent back', async t => {
  const rows = [KIND, row('customfield_1', 'cf_tier', { valueMapping: LOSSY, condition: { jiraFilters: BUG, freshFilters: KIND_BUG } })];
  const linked = scenario(t, rows, { jira: { customfield_1: 'Platinum' } });
  await linked.fromJira();
  await linked.fromFresh();
  linked.editJira(type('Bug'));
  assert.deepEqual(await linked.fromJira(), [{ cf_kind: 'Bug', cf_tier: 'VIP' }]);
  await linked.assertSettled('switched on by our own write');
  assert.equal(linked.issue.fields.customfield_1, 'Platinum');

  const created = scenario(t, rows, { jira: { ...type('Bug'), customfield_1: 'Platinum' } });
  assert.deepEqual(await created.fromJira(), [{ cf_kind: 'Bug', cf_tier: 'VIP' }]);
  await created.assertSettled('created');

  const fromTicket = scenario(t, [row('customfield_1', 'cf_tier', { valueMapping: [{ from: 'VIP', to: 'Gold' }, { from: 'VIP', to: 'Platinum' }], condition: { jiraFilters: BUG } })],
    { jira: type('Bug'), custom: { cf_tier: 'Platinum' } });
  assert.deepEqual(await fromTicket.fromFresh(), [{ customfield_1: 'VIP' }]);
  await fromTicket.assertSettled('created from the ticket');
  assert.equal(fromTicket.ticket.custom_fields.cf_tier, 'Platinum');

  // The issue becomes a bug only after its creation: it still has what the ticket gave it.
  const later = scenario(t, [row('customfield_1', 'cf_tier', { valueMapping: [{ from: 'VIP', to: 'Gold' }, { from: 'VIP', to: 'Platinum' }], condition: { jiraFilters: BUG } })],
    { custom: { cf_tier: 'Platinum' } });
  await later.fromFresh();
  later.editJira(type('Bug'));
  assert.deepEqual(await later.fromJira(), []);
  assert.equal(later.ticket.custom_fields.cf_tier, 'Platinum');
});

test('a write from Jira replaces what an agent typed while the way back was off, and is not sent back when it turns on', async t => {
  const s = scenario(t, [KIND, row('customfield_1', 'cf_tier', { valueMapping: LOSSY, condition: { jiraFilters: BUG, freshFilters: KIND_BUG } })], { jira: { customfield_1: 'Platinum' } });
  await s.fromJira();
  s.editFresh({ cf_tier: 'Basic' });
  await s.fromFresh();
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ cf_kind: 'Bug', cf_tier: 'VIP' }]);
  await s.assertSettled();
  assert.equal(s.issue.fields.customfield_1, 'Platinum');
});

test('a row that reads a part of the Jira field is in step with a write of the whole field', async t => {
  const valueMapping = [{ from: 'VIP', to: 'Gold' }, { from: 'VIP', to: 'Platinum' }];
  const s = scenario(t, [row('customfield_1', 'cf_tier', { direction: F2J, valueMapping }), row('customfield_1.value', 'cf_tier', { direction: J2F, valueMapping, condition: { jiraFilters: BUG } })], { custom: { cf_tier: 'Basic' } });
  // Jira stores a select option as an object.
  const update = s.clients.jiraClient.updateIssue;
  s.clients.jiraClient.updateIssue = (key: string, fields: any) => update(key, { ...fields, customfield_1: { value: fields.customfield_1 } });
  await s.fromFresh();
  s.editFresh({ cf_tier: 'Platinum' });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: { value: 'VIP' } }]);
  await s.fromJira();
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), []);
  assert.equal(s.ticket.custom_fields.cf_tier, 'Platinum');
});

test('a condition on impact or urgency is checked on the new ticket, not on the answer that leaves them out', async t => {
  for (const field of ['impact', 'urgency']) {
    // The row applies since the start of the pair, so a Jira edit of its source does not make it start.
    const s = scenario(t, [row('customfield_9', 'cf_a', { direction: J2F }), row('customfield_1', 'cf_a', { direction: F2J, condition: { freshFilters: [{ field, operator: 'EQUALS', value: '3' }] } })],
      { jira: { customfield_9: 'one', customfield_1: 'user' }, fresh: { [field]: 3 } });
    await s.fromJira();
    s.editJira({ customfield_9: 'two' });
    assert.deepEqual(await s.fromJira(), [{ cf_a: 'two' }]);
    assert.deepEqual(await s.fromFresh(), [], field);
    assert.equal(s.issue.fields.customfield_1, 'user');
  }
});

test('a row that applies since the start of a pair does not start later: it sends no value that another field gave its source', async t => {
  const value = row('customfield_1', 'cf_a');
  for (const start of ['created', 'linked'] as const) for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    const s = scenario(t, [value, row('customfield_2', 'cf_a', { direction: F2J, condition: { freshFilters: [{ field: 'cf_none', operator: 'IS_EMPTY', value: '' }] } })],
      { jira: { customfield_1: 'one', customfield_2: 'user' }, custom: { cf_a: 'one' }, rule: { conflictResolution } });
    const back = scenario(t, [value, row('customfield_1', 'cf_b', { direction: J2F, condition: { jiraFilters: BUG } })],
      { jira: { ...type('Bug'), customfield_1: 'one' }, custom: { cf_a: 'one', cf_b: 'agent' }, rule: { conflictResolution } });
    if (start === 'created') await Promise.all([s.fromJira(), back.fromFresh()]);
    else for (const pair of [s, back]) await new ManualLinkService(pair.db, pair.engine).link('r', { jiraKey: 'P-1', freshTicketId: 30, initialDirection: 'NONE', pairingArtifacts: false } as any);
    s.editJira({ customfield_1: 'two' });
    back.editFresh({ cf_a: 'two' });
    await s.fromJira({ triggerSource: 'MANUAL' });
    await back.fromFresh({ triggerSource: 'MANUAL' });
    await s.fromFresh({ triggerSource: 'MANUAL' });
    await back.fromJira({ triggerSource: 'MANUAL' });
    assert.deepEqual([s.ticket.custom_fields.cf_a, s.issue.fields.customfield_2], ['two', 'user'], `${start}, ${conflictResolution}`);
    assert.deepEqual([back.issue.fields.customfield_1, back.ticket.custom_fields.cf_b], ['two', 'agent'], `${start}, ${conflictResolution}, the other way`);
  }
});

test('a write that changes nothing keeps a row in step', async t => {
  // Two Jira values for one Freshworks value: the write of Gold after Platinum stores VIP again.
  const s = scenario(t, [row('customfield_1', 'cf_tier', { direction: J2F, valueMapping: LOSSY }), row('customfield_2', 'cf_tier', { direction: F2J, condition: { freshFilters: KIND_BUG } })],
    { jira: { customfield_1: 'Gold' } });
  await s.fromJira();
  s.editFresh({ cf_kind: 'Bug' });
  await s.fromFresh();
  s.editFresh({ cf_kind: 'Other' });
  await s.fromFresh();
  s.editJira({ customfield_2: 'user' });
  await s.fromJira();
  s.editJira({ customfield_1: 'Platinum' });
  assert.deepEqual(await s.fromJira(), [{ cf_tier: 'VIP' }]);
  s.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await s.fromFresh(), []);
  assert.equal(s.issue.fields.customfield_2, 'user');
});

test('a default Jira gave a field that the creation left out is not sent to the ticket', async t => {
  for (const field of ['customfield_1', 'fields.customfield_1.value']) for (const condition of [{ freshFilters: KIND_BUG }, { freshFilters: KIND_BUG, jiraFilters: BUG }]) {
    const s = scenario(t, [row(field, 'cf_cause', { condition })], { custom: { cf_kind: 'Other', cf_cause: 'leak' }, jiraDefaults: { customfield_1: { value: 'Unknown' } } });
    assert.deepEqual(await s.fromFresh(), [{}]);
    assert.deepEqual(await s.fromJira(), []);
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), []);
    s.editJira({ customfield_1: { value: 'Outage' } });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'Outage' }], 'an edit is');
  }
  // The answer of the creation is lost, and a later run recovers the issue by its marker.
  for (const others of [[], [row('customfield_2', 'cf_other')]]) {
    const s = scenario(t, [...others, row('customfield_1', 'cf_cause', { condition: { freshFilters: KIND_BUG } })],
      { custom: { cf_kind: 'Other', cf_cause: 'leak', cf_other: 'x' }, jiraDefaults: { customfield_1: { value: 'Unknown' } }, rule: { jiraIssueType: 'Task' } });
    const client = s.clients.jiraClient, create = client.createIssue;
    client.createIssue = async (input: any) => { await create(input); s.issue.fields.priority = { name: input.priorityName }; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
    client.findCreationMarker = async () => [structuredClone(s.issue)];
    client.getCreationStatusHistory = async () => 'unchanged';
    await assert.rejects(s.fromFresh());
    await s.fromFresh();
    await s.fromFresh();
    assert.equal(s.link().metadata?.pendingCreationRecovery, undefined, 'the recovery is finished');
    assert.deepEqual(await s.fromJira(), [], `recovered, ${others.length} other rows`);
    assert.equal(s.ticket.custom_fields.cf_cause, 'leak');
  }
});

test('a write in step with one row leaves the other rows of the field as they were', async t => {
  // The Jira field is filled from cf_a for a bug, and Jira's own edits go to cf_b.
  const s = scenario(t, [row('customfield_1', 'cf_a', { direction: F2J, condition: { freshFilters: KIND_BUG } }), row('customfield_1', 'cf_b')], { custom: { cf_kind: 'Bug', cf_a: 'a', cf_b: 'b' } });
  await s.fromFresh();
  s.editJira({ customfield_1: 'jira' });
  assert.deepEqual(await s.fromJira(), [{ cf_b: 'jira' }]);
  assert.deepEqual(await s.fromFresh(), []);
  assert.equal(s.issue.fields.customfield_1, 'jira');

  // A row that copies the written field into another Jira field has not had the value yet.
  for (const editedBefore of [true, false]) {
    const chain = scenario(t, [row('customfield_1', 'cf_b', { direction: J2F }), row('customfield_3', 'cf_b', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { jira: { customfield_1: 'one' } });
    await chain.fromJira();
    if (editedBefore) { chain.editFresh({ cf_b: 'agent' }); await chain.fromFresh(); }
    chain.editJira({ customfield_1: 'two' });
    await chain.fromJira();
    chain.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await chain.fromFresh(), [{ customfield_3: 'two' }]);
    await chain.assertSettled();
  }

  // Created through the second row: its value is the one in step, not the first row's.
  const other = (field: string, value: string): TriggerFilterNode[] => [{ field, operator: 'EQUALS', value }];
  const second = scenario(t, [row('customfield_1', 'cf_a', { condition: { jiraFilters: BUG, freshFilters: KIND_BUG } }),
    row('customfield_1', 'cf_b', { valueMapping: LOSSY, condition: { jiraFilters: other('issuetype', 'Task'), freshFilters: other('cf_kind', 'Task') } })], { jira: { customfield_1: 'Platinum' } });
  assert.deepEqual(await second.fromJira(), [{ cf_b: 'VIP' }]);
  second.editFresh({ cf_kind: 'Task' });
  assert.deepEqual(await second.fromFresh(), []);
  assert.equal(second.issue.fields.customfield_1, 'Platinum');
});

test('a condition an agent makes hold later sends back only a value edited in Freshworks', async t => {
  const rows = [row('customfield_1', 'cf_tier', { valueMapping: LOSSY, condition: { jiraFilters: BUG, freshFilters: KIND_BUG } })];
  for (const viaCreation of [true, false]) {
    const s = scenario(t, rows, { jira: { ...type(viaCreation ? 'Bug' : 'Task'), customfield_1: 'Platinum' } });
    await s.fromJira();
    if (!viaCreation) { s.editJira(type('Bug')); await s.fromJira(); }
    assert.equal(s.ticket.custom_fields.cf_tier, 'VIP');
    s.editFresh({}, { subject: 'Edited' });
    await s.fromFresh();
    s.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await s.fromFresh(), [], 'the ticket still has what Jira gave it');
    assert.equal(s.issue.fields.customfield_1, 'Platinum');
    s.editFresh({ cf_kind: 'Other' });
    await s.fromFresh();
    s.editFresh({ cf_tier: 'Basic' });
    await s.fromFresh();
    s.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'Basic' }]);
    await s.assertSettled();
  }
});

// --- Several rows into one field ---

test('the first row whose condition is met fills the field, and a row that takes over sends its value', async t => {
  for (const second of ['cf_cause', 'custom_fields.cf_cause']) {
    const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }), row('customfield_2', second, { direction: J2F })],
      { jira: { ...type('Bug'), customfield_1: 'bug text', customfield_2: 'other text' } });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'bug text' }], second);
    await s.assertSettled(second);
    s.editJira({ customfield_2: 'other text 2' });
    assert.deepEqual(await s.fromJira(), [], 'the row behind is not used');
    s.editJira(type('Task'));
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'other text 2' }]);
    await s.assertSettled(second);
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'bug text' }], 'back to a value that did not change');
    s.editJira(type('Task'));
    assert.deepEqual(await s.fromJira(), [{ cf_cause: 'other text 2' }]);
    s.editJira({ ...type('Bug'), customfield_1: null });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: null }], 'a takeover writes an empty value: the old one is of the other row');
    await s.assertSettled(second);
  }
});

test('a row that takes over with an empty source clears the value of the other row, in every spelling of the field', async t => {
  for (const [jiraField, freshField] of [['customfield_1', 'cf_cause'], ['fields.customfield_1', 'custom_fields.cf_cause']]) {
    const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }), row('customfield_2', freshField, { direction: J2F })], { jira: { ...type('Bug'), customfield_1: 'one', customfield_2: null } });
    await s.fromJira();
    s.editJira(type('Task'));
    assert.deepEqual(await s.fromJira(), [{ cf_cause: null }], freshField);
    const back = scenario(t, [row('customfield_1', 'cf_a', { direction: F2J, condition: { freshFilters: KIND_BUG } }), row(jiraField, 'cf_b', { direction: F2J })], { custom: { cf_kind: 'Bug', cf_a: 'one', cf_b: null } });
    await back.fromFresh();
    back.editFresh({ cf_kind: 'Other' });
    assert.deepEqual(await back.fromFresh(), [{ customfield_1: null }], jiraField);
  }
});

test('several rows into one Jira field follow the ticket', async t => {
  const other: TriggerFilterNode[] = [{ field: 'cf_kind', operator: 'NOT_EQUALS', value: 'Bug' }];
  const s = scenario(t, [row('customfield_1', 'cf_a', { condition: { freshFilters: KIND_BUG } }), row('customfield_1', 'cf_b', { condition: { freshFilters: other } })],
    { custom: { cf_kind: 'Bug', cf_a: 'a', cf_b: 'b' } });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'a' }]);
  await s.fromJira();
  s.editFresh({ cf_kind: 'Other', cf_b: 'b2' });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'b2' }]);
});

test('two rows filled from one ticket field are both in step until one of them writes it', async t => {
  const rows = [row('customfield_1', 'cf_tier', { condition: { jiraFilters: BUG } }), row('customfield_2', 'cf_tier', { valueMapping: [{ from: 'VIP', to: 'Gold' }, { from: 'VIP', to: 'Platinum' }] })];
  const pair = async () => {
    const s = scenario(t, rows, { custom: { cf_tier: 'Platinum' } });
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'Platinum', customfield_2: 'VIP' }]);
    return s;
  };
  const switched = await pair();
  for (const name of ['Bug', 'Task', 'Bug']) {
    switched.editJira(type(name));
    assert.deepEqual(await switched.fromJira(), [], `${name}: both rows hold what the ticket gave them`);
  }
  const edited = await pair();
  edited.editJira({ customfield_2: 'Basic' });
  assert.deepEqual(await edited.fromJira(), [{ cf_tier: 'Basic' }]);
  edited.editJira(type('Bug'));
  assert.deepEqual(await edited.fromJira(), [{ cf_tier: 'Platinum' }], 'the other row wrote the field meanwhile');
  const forced = await pair();
  assert.equal((await forced.fromJira({ triggerSource: 'MANUAL', forceFieldSync: true }))[0].cf_tier, 'Gold');
  forced.editJira(type('Bug'));
  assert.deepEqual(await forced.fromJira(), [{ cf_tier: 'Platinum' }], 'a forced run wrote it too');
});

test('a condition of a row that is not used sends nothing', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }),
    row('customfield_2', 'cf_cause', { direction: J2F, condition: { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'x' }] } })],
  { jira: { ...type('Bug'), customfield_1: 'one', customfield_2: 'two', labels: ['x'] } });
  await s.fromJira();
  s.editFresh({ cf_cause: 'agent' });
  await s.fromFresh();
  s.editJira({ labels: [] });
  assert.deepEqual(await s.fromJira(), []);
  assert.equal(s.ticket.custom_fields.cf_cause, 'agent');
});

// --- Fields with a built-in sync ---

test('a conditional row still owns the assignee while its condition is not met', async t => {
  const user = (accountId: string) => ({ accountId, displayName: accountId });
  const userSync = { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'a', freshUserId: 11 }, { jiraAccountId: 'b', freshUserId: 12 }] } as any;
  const s = scenario(t, [row('customfield_1', 'responder_id', { direction: J2F, condition: { jiraFilters: BUG } }), row('assignee', 'cf_agent', { direction: F2J, condition: { freshFilters: KIND_BUG } })],
    { jira: { customfield_1: user('b') }, rule: { userSync } });
  await s.fromJira();
  s.editJira({ assignee: user('a') });
  assert.deepEqual(await s.fromJira(), [], 'the user mappings stay off');
  s.editFresh({}, { responder_id: 12 });
  assert.deepEqual(await s.fromFresh(), []);
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ responder_id: 12 }]);
});

test('a Jira user without an agent is named when the condition starts, and sent when it holds again', async t => {
  for (const created of ['Task', 'Bug']) {
    const s = scenario(t, [row('customfield_1', 'cf_agent', { direction: J2F, condition: { jiraFilters: BUG } })], { jira: { ...type(created), customfield_1: { accountId: 'u', displayName: 'Ann' } } });
    await s.fromJira();
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), []);
    const skipped = () => s.db.getLogs(100).filter(log => log.message.includes('cf_agent (no Freshworks agent')).length;
    assert.equal(skipped(), 1);
    s.saveRule({ userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'u', freshUserId: 77 }] } as any });
    s.editJira(type('Task'));
    await s.fromJira();
    s.editJira(type('Bug'));
    assert.deepEqual(await s.fromJira(), [{ cf_agent: 77 }], `created as ${created}`);
    assert.equal(skipped(), 1);
  }
});

test('a value Jira does not accept, or a status without a transition, is sent when the condition holds again', async t => {
  for (const refusedOn of ['creation', 'update']) {
    const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: F2J, condition: { freshFilters: KIND_BUG } }), row('status', 'cf_state', { direction: F2J, condition: { freshFilters: KIND_BUG } })],
      { custom: { cf_kind: refusedOn === 'creation' ? 'Bug' : 'Other', cf_cause: 'leak', cf_state: 'Done' } });
    const client = s.clients.jiraClient, options: any[] = [{ id: '0', value: 'other' }], transition = client.transitionIssueToStatus;
    client.getCreateFieldMeta = client.getEditMeta = async () => ({ customfield_1: { schema: { type: 'option' }, allowedValues: options } });
    client.transitionIssueToStatus = async (_key: string, name: string) => { throw new JiraTransitionUnavailableError(`No transition into "${name}"`, 'To Do'); };
    await s.fromFresh();
    s.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await s.fromFresh(), []);
    options.push({ id: '1', value: 'leak' });
    client.transitionIssueToStatus = transition;
    s.editFresh({ cf_kind: 'Other' });
    assert.deepEqual(await s.fromFresh(), []);
    s.editFresh({ cf_kind: 'Bug' });
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: { id: '1' } }, { status: 'Done' }], `refused on ${refusedOn}`);
  }
});

test('an initial status that failed is applied when the condition holds again after the retry', async t => {
  const s = scenario(t, [row('status', 'cf_state', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug', cf_state: 'Done' } });
  const transition = s.clients.jiraClient.transitionIssueToStatus;
  s.clients.jiraClient.transitionIssueToStatus = async () => { throw new Error('unavailable'); };
  await assert.rejects(s.fromFresh());
  s.clients.jiraClient.transitionIssueToStatus = transition;
  s.editFresh({ cf_kind: 'Other' });
  await s.fromFresh();
  assert.equal(s.issue.fields.status.name, 'To Do');
  s.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await s.fromFresh(), [{ status: 'Done' }]);
  // A retry that finds no transition does not count either.
  const refused = scenario(t, [row('status', 'cf_state', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug', cf_state: 'Done' } });
  const move = refused.clients.jiraClient.transitionIssueToStatus;
  refused.clients.jiraClient.transitionIssueToStatus = async () => { throw new Error('unavailable'); };
  await assert.rejects(refused.fromFresh());
  refused.clients.jiraClient.transitionIssueToStatus = async () => { throw new JiraTransitionUnavailableError('No transition into "Done"', 'To Do'); };
  await refused.fromFresh();
  refused.clients.jiraClient.transitionIssueToStatus = move;
  refused.editFresh({ cf_kind: 'Other' });
  await refused.fromFresh();
  refused.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await refused.fromFresh(), [{ status: 'Done' }]);
  // A retry that applies it through a row that is on only for creations keeps the way back in step.
  const states = [{ from: 'Done', to: 'finished' }, { from: 'Done', to: 'closed' }];
  const createOnly = scenario(t, [row('status', 'cf_state', { direction: F2J, syncOnUpdate: false, valueMapping: states }),
    row('status', 'cf_state', { direction: J2F, valueMapping: states, condition: { jiraFilters: BUG } })], { custom: { cf_state: 'closed' } });
  const apply = createOnly.clients.jiraClient.transitionIssueToStatus;
  createOnly.clients.jiraClient.transitionIssueToStatus = async () => { throw new Error('unavailable'); };
  await assert.rejects(createOnly.fromFresh());
  createOnly.clients.jiraClient.transitionIssueToStatus = apply;
  assert.deepEqual(await createOnly.fromFresh(), [{}, { status: 'Done' }], 'the creation and the retried status');
  await createOnly.fromJira();
  createOnly.editJira(type('Bug'));
  assert.deepEqual(await createOnly.fromJira(), []);
  assert.equal(createOnly.ticket.custom_fields.cf_state, 'closed');
  // The retry that applies no status leaves the way back in step.
  const both = scenario(t, [row('status', 'cf_state', { condition: { freshFilters: KIND_BUG, jiraFilters: BUG } })], { custom: { cf_kind: 'Bug', cf_state: 'Done' } });
  both.clients.jiraClient.transitionIssueToStatus = async () => { throw new Error('unavailable'); };
  await assert.rejects(both.fromFresh());
  both.editFresh({ cf_kind: 'Other' });
  await both.fromFresh();
  both.editJira(type('Bug'));
  assert.deepEqual(await both.fromJira(), []);
  assert.equal(both.ticket.custom_fields.cf_state, 'Done');
});

test('a conditional row still owns the status and priority while its condition is not met', async t => {
  const s = scenario(t, [row('customfield_1', 'priority', { direction: J2F, condition: { jiraFilters: BUG } }), row('status', 'cf_status', { direction: F2J, condition: { freshFilters: KIND_BUG } })],
    { jira: { customfield_1: 4 } });
  await s.fromJira();
  s.editJira({ priority: { name: 'Highest' } });
  assert.deepEqual(await s.fromJira(), [], 'the priority matrix stays off');
  s.editFresh({}, { status: 4 });
  assert.deepEqual(await s.fromFresh(), [], 'the status matrix stays off');
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ priority: 4 }]);
  s.editFresh({ cf_kind: 'Bug', cf_status: 'Done' });
  assert.deepEqual(await s.fromFresh(), [{ status: 'Done' }]);
});

// --- Conflict policies ---

test('every conflict policy settles when both conditions switch, and a field that is not synced holds nothing back', async t => {
  for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    const s = scenario(t, [KIND, row('customfield_1', 'cf_tier', { valueMapping: LOSSY, condition: { jiraFilters: BUG, freshFilters: KIND_BUG } })],
      { jira: { customfield_1: 'Platinum' }, rule: { conflictResolution } });
    await s.fromJira();
    for (const [name, value] of [['Bug', 'Gold'], ['Task', 'Platinum'], ['Bug', 'Platinum']] as const) {
      s.editJira({ ...type(name), customfield_1: value });
      await s.fromJira();
      await s.fromFresh();
      await s.assertSettled(`${conflictResolution} ${name}`);
      assert.equal(s.issue.fields.customfield_1, value, conflictResolution);
      if (conflictResolution !== 'FRESH_WINS' && name === 'Bug') assert.equal(s.ticket.custom_fields.cf_tier, 'VIP', conflictResolution);
    }
  }

  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } })]);
  await s.fromJira();
  s.editJira({ summary: 'Renamed' });
  s.editFresh({ cf_cause: 'agent' });
  assert.deepEqual(await s.fromJira(), [{ subject: 'Renamed' }], 'the newer ticket changed only a field this issue does not sync');

  const back = scenario(t, [row('customfield_1', 'cf_cause', { direction: F2J, condition: { freshFilters: KIND_BUG } })]);
  await back.fromFresh();
  back.editFresh({}, { subject: 'Renamed' });
  back.editJira({ customfield_1: 'jira' });
  assert.deepEqual(await back.fromFresh(), [{ summary: 'Renamed' }], 'the same the other way');
});

// --- Edits of the rule, pending fields, forced runs ---

test('adding, editing or removing a condition sends a value only to the pairs it newly applies to', async t => {
  const plain = row('customfield_1', 'cf_cause', { direction: J2F });
  for (const name of ['Bug', 'Task']) {
    const s = scenario(t, [plain], { jira: { ...type(name), customfield_1: 'leak' } });
    await s.fromJira();
    s.editFresh({ cf_cause: 'agent' });
    await s.fromFresh();
    s.saveRows([{ ...plain, condition: { jiraFilters: BUG } }]);
    assert.deepEqual(await s.fromJira(), [], `added: ${name}`);
    s.editJira({ summary: `Renamed ${name}` });
    await s.fromJira();
    s.saveRows([plain]);
    assert.deepEqual(await s.fromJira(), [], `added and removed: ${name}`);
    s.saveRows([{ ...plain, condition: { jiraFilters: BUG } }]);
    assert.deepEqual(await s.fromJira(), [], `added again: ${name}`);
    s.saveRows([{ ...plain, condition: { jiraFilters: [{ field: 'issuetype', operator: 'IN', value: 'Bug, Task' }] } }]);
    assert.deepEqual(await s.fromJira(), [], `widened: ${name} had the value already`);
    s.saveRows([plain]);
    assert.deepEqual(await s.fromJira(), [], `removed: ${name}`);
  }
  const never = scenario(t, [{ ...plain, condition: { jiraFilters: BUG } }], { jira: { customfield_1: 'leak' } });
  await never.fromJira();
  never.saveRows([plain]);
  assert.deepEqual(await never.fromJira(), [{ cf_cause: 'leak' }], 'removed: the pair never had the value');
});

test('an edit of the conditions alone sends nothing where the same row fills the field before and after', async t => {
  const [first, second] = [row('customfield_1', 'cf_cause', { direction: J2F }), row('customfield_2', 'cf_cause', { direction: J2F })];
  const when = (m: FieldMapping, name: string): FieldMapping => ({ ...m, condition: { jiraFilters: [{ ...BUG[0], value: name }] } });
  const edits: Array<[string, FieldMapping[], FieldMapping[]]> = [
    ['added to the first', [first, second], [when(first, 'Bug'), second]], ['removed from the first', [when(first, 'Bug'), second], [first, second]],
    ['added to the unused second', [first, second], [first, when(second, 'Epic')]], ['removed from the unused second', [first, when(second, 'Epic')], [first, second]],
    ['a conditional row put before it', [first], [when(second, 'Epic'), first]]
  ];
  for (const [name, before, after] of edits) for (const fromTicket of [false, true]) {
    const s = scenario(t, before, { jira: { ...type('Bug'), customfield_1: 'one', customfield_2: 'two' }, custom: { cf_cause: 'ticket' } });
    if (fromTicket) await s.fromFresh(); else await s.fromJira();
    await s.fromJira();
    s.editFresh({ cf_cause: 'agent' });
    await s.fromFresh();
    s.saveRows(after);
    s.editJira({ labels: ['touched'] });
    assert.deepEqual(await s.fromJira(), [], `${name}, created from ${fromTicket ? 'the ticket' : 'the issue'}`);
    assert.equal(s.ticket.custom_fields.cf_cause, 'agent');
  }
  // The second row takes over: its value was never sent.
  for (const other of [second, { ...second, freshField: 'custom_fields.cf_cause' }]) {
    const taken = scenario(t, [first, other], { jira: { customfield_1: 'one', customfield_2: 'two' } });
    await taken.fromJira();
    taken.saveRows([when(first, 'Bug'), other]);
    assert.deepEqual(await taken.fromJira(), [{ cf_cause: 'two' }], other.freshField);
  }
  // A row that fills its field and is not in step: a write from the ticket replaced its source.
  const filling = scenario(t, [row('customfield_1', 'cf_a'), when(row('customfield_1', 'cf_cause', { direction: J2F }), 'Bug')], { jira: { ...type('Bug'), customfield_1: 'one' } });
  await filling.fromJira();
  filling.editFresh({ cf_a: 'two' });
  assert.deepEqual([await filling.fromFresh(), await filling.fromJira()], [[{ customfield_1: 'two' }], []]);
  filling.editFresh({ cf_cause: 'agent' });
  await filling.fromFresh();
  filling.saveRows([row('customfield_1', 'cf_a'), row('customfield_1', 'cf_cause', { direction: J2F })]);
  filling.editJira({ labels: ['touched'] });
  assert.deepEqual(await filling.fromJira(), []);
  // The row applied before the edit too, and started without sending its empty value.
  for (const removedAs of ['Bug', 'Task']) {
    const empty = scenario(t, [when(first, 'Bug')], { jira: { customfield_1: null }, custom: { cf_cause: 'agent' } });
    await empty.fromJira();
    empty.editJira(type('Bug'));
    assert.deepEqual(await empty.fromJira(), []);
    empty.editJira(type(removedAs));
    assert.deepEqual(await empty.fromJira(), []);
    empty.saveRows([first]);
    empty.editJira({ labels: ['touched'] });
    assert.deepEqual(await empty.fromJira(), [], `removed while the issue is a ${removedAs}`);
  }
});

test('a row without a condition added to a rule sends an empty value too, as before conditions existed', async t => {
  for (const others of [[], [row('customfield_2', 'cf_other', { direction: J2F, condition: { jiraFilters: BUG } })]]) {
    const s = scenario(t, others, { jira: { customfield_1: null }, custom: { cf_cause: 'agent' } });
    await s.fromJira();
    s.saveRows([...others, row('customfield_1', 'cf_cause', { direction: J2F })]);
    s.editJira({ labels: ['touched'] });
    assert.deepEqual(await s.fromJira(), [{ cf_cause: null }]);
  }
});

test('a value Jira could not take yet is sent when the condition holds again', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: F2J, condition: { freshFilters: KIND_BUG } })], { custom: { cf_kind: 'Bug' } });
  await s.fromFresh();
  s.offScreen.add('customfield_1');
  s.editFresh({ cf_cause: 'leak' });
  assert.deepEqual(await s.fromFresh(), []);
  assert.deepEqual(s.link().metadata?.pendingJiraFields, ['customfield_1']);
  s.editFresh({ cf_kind: 'Other' });
  assert.deepEqual(await s.fromFresh(), []);
  s.offScreen.clear();
  s.editFresh({}, { subject: 'Edited' });
  assert.deepEqual(await s.fromFresh(), [{ summary: 'Edited' }], 'not while the condition is not met');
  s.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'leak' }]);
});

test('a forced run writes only the rows that apply', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }), row('customfield_2', 'cf_other', { direction: J2F })],
    { jira: { customfield_1: 'leak', customfield_2: 'x' } });
  await s.fromJira();
  const [forced] = await s.fromJira({ triggerSource: 'MANUAL', forceFieldSync: true });
  assert.deepEqual([forced.cf_other, Object.hasOwn(forced, 'cf_cause')], ['x', false]);
});

test('labels and tags merge when the condition starts to hold: nothing is removed', async t => {
  const s = scenario(t, [row('labels', 'tags', { condition: { jiraFilters: BUG } })], { jira: { labels: ['a', 'b'] }, fresh: { tags: ['own'] } });
  await s.fromJira();
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ tags: ['own', 'a', 'b'] }]);
});

test('labels and tags: a merge of the other direction does not count as the whole list', async t => {
  const s = scenario(t, [row('labels', 'tags', { condition: { jiraFilters: BUG } })], { jira: { labels: ['a', 'b'] } });
  await s.fromJira();
  s.editFresh({}, { tags: ['x'] });
  assert.deepEqual(await s.fromFresh(), [{ labels: ['a', 'b', 'x'] }]);
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), [{ tags: ['x', 'a', 'b'] }]);
  await s.assertSettled();
  const back = scenario(t, [row('labels', 'tags', { condition: { freshFilters: KIND_BUG } })], { fresh: { tags: ['a', 'b'] } });
  await back.fromFresh();
  back.editJira({ labels: ['x'] });
  assert.deepEqual(await back.fromJira(), [{ tags: ['a', 'b', 'x'] }]);
  back.editFresh({ cf_kind: 'Bug' });
  assert.deepEqual(await back.fromFresh(), [{ labels: ['x', 'a', 'b'] }]);
  await back.assertSettled();
});

test('a label/tag filter edited while the condition is not met applies when the condition holds again', async t => {
  for (const direction of [J2F, F2J]) {
    const forward = direction === J2F, items = ['a', 'b'];
    const s = scenario(t, [row('labels', 'tags', { direction, condition: forward ? { jiraFilters: BUG } : { freshFilters: KIND_BUG } })],
      { jira: { ...type('Bug'), labels: forward ? items : [] }, custom: { cf_kind: 'Bug' }, fresh: { tags: forward ? [] : items }, rule: { labelTagFilter: { mode: 'ALLOW', patterns: ['a'] } } });
    const run = forward ? s.fromJira : s.fromFresh, key = forward ? 'tags' : 'labels';
    const turn = (name: string) => forward ? s.editJira(type(name)) : s.editFresh({ cf_kind: name });
    assert.deepEqual(await run(), [{ [key]: ['a'] }]);
    turn('Task');
    await run();
    s.saveRule({ labelTagFilter: { mode: 'ALLOW', patterns: ['a', 'b'] } });
    assert.deepEqual(await run(), [], 'not while the condition is not met');
    turn('Bug');
    assert.deepEqual(await run(), [{ [key]: ['a', 'b'] }], direction);
  }
});

// --- A manual link and the preview ---

test('a manual link copies nothing, also when a condition holds later', async t => {
  const s = scenario(t, [row('customfield_1', 'cf_cause', { condition: { jiraFilters: BUG, freshFilters: KIND_BUG } })], { jira: { customfield_1: 'jira' }, custom: { cf_cause: 'fresh' } });
  await new ManualLinkService(s.db, s.engine).link('r', { jiraKey: 'P-1', freshTicketId: 30, initialDirection: 'NONE', pairingArtifacts: false } as any);
  s.editJira(type('Bug'));
  assert.deepEqual(await s.fromJira(), []);
  s.editJira({ customfield_1: 'jira 2' });
  assert.deepEqual(await s.fromJira(), [{ cf_cause: 'jira 2' }]);
});

test('the rule preview shows what a sync writes and names the rows that are not used', async t => {
  const rows = [row('customfield_1', 'cf_cause', { condition: { jiraFilters: BUG, freshFilters: KIND_BUG } }), row('customfield_2', 'cf_cause', { direction: J2F })];
  const s = scenario(t, rows, { jira: { customfield_1: 'one', customfield_2: 'two' }, custom: { cf_cause: 'fresh' } });
  const causes = async (input: Parameters<typeof previewRule>[3]) => {
    const result = await previewRule(s.db, s.clients, s.rule, input);
    return { value: result.fields.find(field => /cause|customfield_1/.test(field.field))?.proposed, notes: result.reasons.filter(reason => reason.startsWith('Field row not used')) };
  };
  const unmet = 'Field row not used: customfield_1 → cf_cause (its condition is not met: issuetype EQUALS "Bug")';
  assert.deepEqual(await causes({ jiraKey: 'P-1' }), { value: 'two', notes: [unmet] }, 'create');
  assert.deepEqual(await causes({ freshTicketId: 30 }), { value: undefined, notes: ['Field row not used: cf_cause → customfield_1 (its condition is not met: cf_kind EQUALS "Bug")'] });
  assert.deepEqual(await s.fromJira(), [{ cf_cause: 'two' }]);
  assert.deepEqual(await causes({ jiraKey: 'P-1' }), { value: 'two', notes: [unmet] }, 'update');
  s.editJira(type('Bug'));
  assert.deepEqual(await causes({ jiraKey: 'P-1' }), { value: 'one', notes: [] });
  assert.deepEqual(await s.fromJira(), [{ cf_cause: 'one' }]);

  // A value without an option row is reported only for the row that is used.
  const tier = (jiraField: string, over: Partial<FieldMapping> = {}) => row(jiraField, 'cf_tier', { direction: J2F, valueMapping: LOSSY, ...over });
  const options = scenario(t, [tier('customfield_1', { condition: { jiraFilters: BUG } }), tier('customfield_2')], { jira: { customfield_1: 'One', customfield_2: 'Two' } });
  const missing = async () => (await previewRule(options.db, options.clients, options.rule, { jiraKey: 'P-1' })).missingMappings.map(miss => miss.value);
  assert.deepEqual(await missing(), ['Two']);
  options.editJira(type('Bug'));
  assert.deepEqual(await missing(), ['One']);
});

test('a trace names each condition, its result and the rows left out, with secret values withheld', async t => {
  const rows = [row('customfield_1', 'cf_cause', { direction: J2F, condition: { jiraFilters: BUG } }),
    row('customfield_2', 'cf_other', { direction: J2F, condition: { jiraFilters: [{ field: 'customfield_9', operator: 'EQUALS', value: 'hunter2' }] } }),
    row('customfield_9', 'cf_password', { direction: J2F })];
  const s = scenario(t, rows, { jira: { customfield_1: 'leak', customfield_2: 'x', customfield_9: 'hunter2' } });
  const traces: FinishedTrace[] = [];
  await runTraced({ write: trace => { traces.push(trace); } }, { kind: 'RUN', runId: 'r1' }, () => s.fromJira());
  const lines = (JSON.parse(traces[0].body) as Array<{ msg: string }>).map(line => line.msg);
  const at = lines.indexOf('Condition of field mapping #1 customfield_1 → cf_cause: not met');
  assert.deepEqual(lines.slice(at + 1, at + 4), ['Condition issuetype EQUALS "bug": false (candidates: ["task"])',
    'Condition of field mapping #2 customfield_2 → cf_other: met', 'Condition customfield_9 EQUALS "[redacted]": true (candidates: [redacted])']);
  assert.ok(lines.includes('Field customfield_1 → cf_cause: skipped: the record does not meet its condition'));
  assert.ok(!traces[0].body.includes('hunter2'));
});
