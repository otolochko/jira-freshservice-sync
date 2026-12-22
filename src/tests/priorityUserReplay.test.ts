import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import {
  buildFreshBaseline, buildJiraBaseline, completeJiraBaseline, mappingSignatures, recordFreshWrite, recordJiraWrite, snapshotFieldChanges, valueMappingReplay
} from '../services/sync/linkSnapshots.js';
import type { EntityFieldSnapshot, FreshTicket, IntegrationRule, JiraIssue, PriorityMappingItem, SyncLink, TraceLine, UserSyncConfig } from '../types/index.js';

/**
 * An edit of the priority rows or the user mappings re-sends a linked pair's priority or assignee only where a row now maps
 * the recorded value differently (JFSHD-216, Project Pitfalls §49). Before, any such edit replayed both fields of every
 * linked pair in both directions, so pairs whose values differ on purpose got the other side's value.
 */

// --- Units ---

/** A rule with only the parts the priority and user mappings read. */
const ruleWith = (priorityMappings: PriorityMappingItem[] = [], userSync: Partial<UserSyncConfig> = {}): IntegrationRule => ({
  id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [], priorityMappings, userSync: { autoMapByEmail: false, userMappings: [], ...userSync },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
  createdAt: '', updatedAt: ''
}) as IntegrationRule;

const userA = (freshUserId = 5) => ({ jiraAccountId: 'acc-A', freshUserId });
const userB = (freshUserId = 99) => ({ jiraAccountId: 'acc-B', freshUserId });

const jiraIssue = (priority = 'Medium', assignee: string | null = 'acc-A'): JiraIssue => ({ id: '1', key: 'P-1', fields: { summary: 'S', description: null,
  status: { name: 'Open' }, priority: { name: priority }, assignee: assignee ? { accountId: assignee } : null, updated: '2026-01-01T00:00:00.000Z' } }) as unknown as JiraIssue;
const freshTicket = (priority = 3, responder: number | null = 5): FreshTicket => ({ id: 7, subject: 'S', description: '<p>D</p>', status: 2, priority,
  responder_id: responder, updated_at: '2026-01-01T00:00:00.000Z' }) as FreshTicket;

test('u1: the baseline builders record both mappings, outside the checksum and outside the field comparison', () => {
  const a = ruleWith([{ jiraPriority: 'Medium', freshPriority: 2 }, { jiraPriority: 'High', freshPriority: 3 }], { userMappings: [userA()] });
  const b = ruleWith([{ jiraPriority: 'Medium', freshPriority: 4 }, { jiraPriority: 'Critical', freshPriority: 3 }], { userMappings: [userA(6), userB(5)] });

  const jiraA = buildJiraBaseline(jiraIssue(), a);
  const jiraB = buildJiraBaseline(jiraIssue(), b);
  assert.deepEqual([jiraA.snapshot.priorityMapping, jiraA.snapshot.assigneeMapping], [{ of: 'Medium', to: 2 }, { of: 'acc-A', to: 5 }]);
  assert.deepEqual([jiraB.snapshot.priorityMapping, jiraB.snapshot.assigneeMapping], [{ of: 'Medium', to: 4 }, { of: 'acc-A', to: 6 }]);
  assert.equal(jiraA.checksum, jiraB.checksum, 'a mapping edit changes no checksum of a record');

  const freshA = buildFreshBaseline(freshTicket(), a);
  const freshB = buildFreshBaseline(freshTicket(), b);
  assert.deepEqual([freshA.snapshot.priorityMapping, freshA.snapshot.assigneeMapping], [{ of: 3, to: 'High' }, { of: 5, to: 'acc-A' }]);
  assert.deepEqual([freshB.snapshot.priorityMapping, freshB.snapshot.assigneeMapping], [{ of: 3, to: 'Critical' }, { of: 5, to: 'acc-B' }]);
  assert.equal(freshA.checksum, freshB.checksum);

  for (const signature of ['@priority', '@assignee']) assert.notEqual(mappingSignatures(a, 'JIRA_TO_FRESH')[signature], mappingSignatures(b, 'JIRA_TO_FRESH')[signature]);
  assert.deepEqual(snapshotFieldChanges(jiraA.snapshot, jiraB.snapshot), [], 'two snapshots that differ only in the recorded mappings have no change');
  assert.deepEqual(snapshotFieldChanges(freshA.snapshot, freshB.snapshot), []);
  assert.deepEqual(snapshotFieldChanges({ ...jiraA.snapshot, priorityMapping: undefined, assigneeMapping: undefined }, jiraB.snapshot), []);

  // Without a row: the built-in guess and the fallback user, null for none.
  const plain = ruleWith();
  assert.deepEqual(buildJiraBaseline(jiraIssue('High', 'acc-X'), plain).snapshot.priorityMapping, { of: 'High', to: 3 });
  assert.deepEqual(buildJiraBaseline(jiraIssue('High', 'acc-X'), plain).snapshot.assigneeMapping, { of: 'acc-X', to: null });
  assert.deepEqual(buildFreshBaseline(freshTicket(4, 99), plain).snapshot.priorityMapping, { of: 4, to: 'Highest' });
  assert.deepEqual(buildFreshBaseline(freshTicket(4, 99), plain).snapshot.assigneeMapping, { of: 99, to: null });
  const fallbacks = ruleWith([], { fallbackFreshUserId: 7, fallbackJiraAccountId: 'acc-FB' });
  assert.deepEqual(buildJiraBaseline(jiraIssue('High', 'acc-X'), fallbacks).snapshot.assigneeMapping, { of: 'acc-X', to: 7 });
  assert.deepEqual(buildFreshBaseline(freshTicket(4, 99), fallbacks).snapshot.assigneeMapping, { of: 99, to: 'acc-FB' });

  // No assignee, nothing to record, also with fallback users.
  assert.equal(buildJiraBaseline(jiraIssue('High', null), fallbacks).snapshot.assigneeMapping, undefined);
  assert.equal(buildFreshBaseline(freshTicket(4, null), fallbacks).snapshot.assigneeMapping, undefined);
});

test('u2: valueMappingReplay replays only where a row now maps the recorded value to something else', () => {
  const rows: PriorityMappingItem[] = [{ jiraPriority: 'High', freshPriority: 3 }];
  const rule = ruleWith(rows, { userMappings: [userA()], fallbackFreshUserId: 7, fallbackJiraAccountId: 'acc-FB' });
  const cases = [
    { field: 'priority', side: 'JIRA', value: 'High', to: 3, other: 'Low' },
    { field: 'priority', side: 'FRESH', value: 3, to: 'High', other: 1 },
    { field: 'assignee', side: 'JIRA', value: 'acc-A', to: 5, other: 'acc-X' },
    { field: 'assignee', side: 'FRESH', value: 5, to: 'acc-A', other: 42 }
  ] as const;
  for (const { field, side, value, to, other } of cases) {
    const what = `${side} ${field}`;
    const key = field === 'priority' ? 'priorityMapping' : 'assigneeMapping';
    const baseline = (recordedTo: string | number | null, of: string | number = value): EntityFieldSnapshot => ({ [field]: value, [key]: { of, to: recordedTo } });

    assert.deepEqual(valueMappingReplay(field, side, baseline('something else'), rule, false), { replay: false, reason: 'rows unchanged' }, what);

    assert.deepEqual(valueMappingReplay(field, side, { [field]: value }, rule, true),
      { replay: true, reason: 'no recorded mapping', recorded: undefined, current: { of: value, to } }, what);
    const stale = valueMappingReplay(field, side, baseline(to, other), rule, true);
    assert.deepEqual([stale.replay, stale.reason], [true, 'no recorded mapping'], `${what}: a mapping recorded for another value is none of this one`);

    assert.deepEqual(valueMappingReplay(field, side, baseline(to), rule, true),
      { replay: false, reason: 'same mapping', recorded: { of: value, to }, current: { of: value, to } }, what);
    assert.deepEqual(valueMappingReplay(field, side, baseline(null), rule, true),
      { replay: true, reason: 'mapping changed', recorded: { of: value, to: null }, current: { of: value, to } }, what);

    // A value without a row: the guess or the fallback differs from what was recorded, and is still not sent.
    const noRow = valueMappingReplay(field, side, { [field]: other, [key]: { of: other, to: 'something else' } }, rule, true);
    assert.deepEqual([noRow.replay, noRow.reason], [false, 'no row'], what);
    const noRowUnrecorded = valueMappingReplay(field, side, { [field]: other }, rule, true);
    assert.deepEqual([noRowUnrecorded.replay, noRowUnrecorded.reason], [false, 'no row'], `${what}: nor without a recorded mapping`);
    const noValue = valueMappingReplay(field, side, {}, rule, true);
    assert.deepEqual([noValue.replay, noValue.reason], [false, 'no row'], what);
    assert.equal(valueMappingReplay(field, side, undefined, rule, true).replay, false, what);
  }
  assert.deepEqual(valueMappingReplay('assignee', 'FRESH', { assignee: null }, rule, true).replay, false, 'an unassigned ticket is never sent by an edit');

  // A code kept as text and a number are the same value.
  assert.equal(valueMappingReplay('priority', 'FRESH', { priority: 3, priorityMapping: { of: '3', to: 'High' } }, rule, true).reason, 'same mapping');
  // The guess High -> 3 is recorded; the row added later gives the same 3.
  const guessed = buildJiraBaseline(jiraIssue('High'), ruleWith()).snapshot;
  assert.deepEqual(guessed.priorityMapping, { of: 'High', to: 3 });
  assert.equal(valueMappingReplay('priority', 'JIRA', guessed, ruleWith(rows), true).reason, 'same mapping');
  // A row of the other direction is no row here.
  assert.equal(valueMappingReplay('priority', 'JIRA', guessed, ruleWith([{ jiraPriority: 'High', freshPriority: 4, direction: 'FRESH_TO_JIRA' }]), true).reason, 'no row');
  assert.equal(valueMappingReplay('priority', 'FRESH', { priority: 3 }, ruleWith([{ jiraPriority: 'P1', freshPriority: 3, direction: 'JIRA_TO_FRESH' }]), true).reason, 'no row');
});

test('u4: a completed Jira baseline (JFSHD-217) takes the mapping of each value from where it takes the value', () => {
  const current = buildJiraBaseline(jiraIssue('Medium', 'acc-B'), ruleWith([{ jiraPriority: 'Medium', freshPriority: 2 }], { userMappings: [userA(), userB()] })).snapshot;
  const mappings = (stored: EntityFieldSnapshot) => { const s = completeJiraBaseline(stored, current); return [s.priority, s.priorityMapping, s.assignee, s.assigneeMapping]; };
  assert.deepEqual(mappings({}), ['Medium', { of: 'Medium', to: 2 }, 'acc-B', { of: 'acc-B', to: 99 }]);
  assert.deepEqual(mappings({ priority: 'High', priorityMapping: { of: 'High', to: 3 }, assignee: 'acc-A', assigneeMapping: { of: 'acc-A', to: 5 } }),
    ['High', { of: 'High', to: 3 }, 'acc-A', { of: 'acc-A', to: 5 }], 'values the creation wrote keep theirs');
  assert.deepEqual(mappings({ priority: 'High', assignee: 'acc-A' }), ['High', undefined, 'acc-A', undefined], 'never the mapping of another value');
});

const linkOf = (metadata: SyncLink['metadata']): SyncLink => ({ id: 'l', integrationId: 'r', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7, metadata }) as SyncLink;

test('u3: a write records the current mapping of a changed value, keeps the one of an unchanged value and touches only its fields', () => {
  const rule = ruleWith([{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Low', freshPriority: 1 }], { userMappings: [userA(), userB()] });
  // Recorded mappings that the current rows no longer give, so "kept" and "taken again" differ.
  const jiraLink = linkOf({ jiraSnapshot: { priority: 'High', priorityMapping: { of: 'High', to: 9 }, assignee: 'acc-A', assigneeMapping: { of: 'acc-A', to: 9 }, customFields: {} } });
  const jiraMappings = () => [jiraLink.metadata?.jiraSnapshot?.priorityMapping, jiraLink.metadata?.jiraSnapshot?.assigneeMapping];
  const kept = [{ of: 'High', to: 9 }, { of: 'acc-A', to: 9 }];

  recordJiraWrite(jiraLink, rule, { summary: 'Other' });
  assert.deepEqual(jiraMappings(), kept, 'a write without the fields leaves their mappings alone');
  recordJiraWrite(jiraLink, rule, { priority: { name: 'High' }, assignee: { accountId: 'acc-A' } });
  assert.deepEqual(jiraMappings(), kept, 'a write of the same values keeps them');
  recordJiraWrite(jiraLink, rule, { priority: { name: 'Low' } });
  assert.deepEqual(jiraMappings(), [{ of: 'Low', to: 1 }, { of: 'acc-A', to: 9 }]);
  recordJiraWrite(jiraLink, rule, { assignee: { accountId: 'acc-B' } });
  assert.deepEqual(jiraMappings(), [{ of: 'Low', to: 1 }, { of: 'acc-B', to: 99 }]);
  recordJiraWrite(jiraLink, rule, { assignee: null });
  assert.equal(jiraLink.metadata?.jiraSnapshot?.assignee, undefined);
  assert.equal(jiraLink.metadata?.jiraSnapshot?.assigneeMapping, undefined, 'an unassigned side records none');

  const freshLink = linkOf({ freshSnapshot: { priority: 3, priorityMapping: { of: 3, to: 'P9' }, assignee: 5, assigneeMapping: { of: 5, to: 'acc-9' }, customFields: {} } });
  const freshMappings = () => [freshLink.metadata?.freshSnapshot?.priorityMapping, freshLink.metadata?.freshSnapshot?.assigneeMapping];
  const freshKept = [{ of: 3, to: 'P9' }, { of: 5, to: 'acc-9' }];

  recordFreshWrite(freshLink, rule, { subject: 'Other' }, undefined);
  assert.deepEqual(freshMappings(), freshKept);
  recordFreshWrite(freshLink, rule, { priority: 3, responderId: 5 }, undefined);
  assert.deepEqual(freshMappings(), freshKept);
  recordFreshWrite(freshLink, rule, { priority: 1 }, undefined);
  assert.deepEqual(freshMappings(), [{ of: 1, to: 'Low' }, { of: 5, to: 'acc-9' }]);
  recordFreshWrite(freshLink, rule, { responderId: 99 }, undefined);
  assert.deepEqual(freshMappings(), [{ of: 1, to: 'Low' }, { of: 99, to: 'acc-B' }]);
  recordFreshWrite(freshLink, rule, { responderId: null }, undefined);
  assert.equal(freshLink.metadata?.freshSnapshot?.assignee, null);
  assert.equal(freshLink.metadata?.freshSnapshot?.assigneeMapping, undefined);
});

// --- End to end ---

type Order = 'JIRA_FIRST' | 'FRESH_FIRST';
const ORDERS: Order[] = ['JIRA_FIRST', 'FRESH_FIRST'];

interface PairOptions {
  priority?: string;
  assignee?: string | null;
  /** The e-mail address of the Jira assignee. */
  email?: string;
  rows?: PriorityMappingItem[];
  userSync?: Partial<UserSyncConfig>;
}

const jiraUser = (accountId: string | null, emailAddress?: string) => accountId ? { accountId, displayName: accountId, ...(emailAddress ? { emailAddress } : {}) } : null;

/**
 * The offline scenario with a record of every Jira field update and every Freshworks update, so a test can assert the
 * exact writes of a round.
 */
function harness(options: PairOptions = {}) {
  const s = createSyncScenario('freshservice', 'Incident');
  s.db.saveIntegration({ ...s.rule, ...s.ids, priorityMappings: structuredClone(options.rows ?? []),
    userSync: { autoMapByEmail: false, userMappings: [], ...structuredClone(options.userSync ?? {}) } });
  const jira = s.engine.getClients(s.rule.id)!.jiraClient;
  const jiraWrites: Record<string, unknown>[] = [];
  const puts: Record<string, unknown>[] = [];
  let tick = 0;
  const stamp = () => new Date(Date.UTC(2026, 1, 1, 0, 0, ++tick)).toISOString();
  const update = jira.updateIssue;
  jira.updateIssue = async (key, fields, description) => {
    jiraWrites.push(structuredClone(fields));
    await update(key, fields, description);
    s.issue.fields.updated = stamp();
  };
  jira.transitionIssueToStatus = async (_key, name) => {
    s.issue.fields.status = { name };
    s.issue.fields.updated = stamp();
    return true;
  };
  const transport = (s.fresh as any).client;
  const put = transport.put;
  transport.put = async (url: string, body: Record<string, unknown>) => {
    puts.push(structuredClone(body));
    s.ticket.updated_at = stamp();
    return put(url, body);
  };
  s.issue.fields.priority = { name: options.priority ?? 'Medium' };
  s.issue.fields.assignee = jiraUser(options.assignee ?? null, options.email);
  // The Jira client of a Freshworks-origin creation reads no screen metadata (no request for it in the offline scenario).
  Object.assign(jira, { getEditMeta: undefined, getCreateFieldMeta: undefined });

  const fromJira = () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
  const fromFresh = () => s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: 42 }, triggerSource: 'POLLING' });
  const link = (): SyncLink => s.db.getSyncLinksByIntegration(s.rule.id)[0];
  return {
    s, fromJira, fromFresh, link,
    /** Every Jira field update and every Freshworks update since the last `clear`. */
    writes: () => ({ jira: [...jiraWrites], fresh: [...puts] }),
    clear: () => { jiraWrites.length = 0; puts.length = 0; },
    /** [Jira, Freshworks] of each field; no assignee is null. */
    state: () => ({
      priority: [s.issue.fields.priority?.name, s.ticket.priority],
      assignee: [s.issue.fields.assignee?.accountId ?? null, s.ticket.responder_id ?? null]
    }),
    setJiraAssignee: (accountId: string) => { s.issue.fields.assignee = jiraUser(accountId); s.issue.fields.updated = stamp(); },
    setResponder: (responder_id: number) => { s.ticket = { ...s.ticket, responder_id, updated_at: stamp() }; },
    setSubjects: (side: 'JIRA' | 'FRESH') => {
      if (side === 'JIRA') { s.issue.fields.summary = 'Edited in Jira'; s.issue.fields.updated = stamp(); }
      else s.ticket = { ...s.ticket, subject: 'Edited in Freshworks', updated_at: stamp() };
    },
    edit: (patch: Partial<IntegrationRule>) => s.db.saveIntegration({ ...s.db.getIntegration(s.rule.id)!, ...s.ids, ...structuredClone(patch) }),
    /** One queue round over the pair in the given order. */
    round: async (order: Order) => {
      if (order === 'JIRA_FIRST') { await fromJira(); await fromFresh(); } else { await fromFresh(); await fromJira(); }
    }
  };
}
type Harness = ReturnType<typeof harness>;

const NOTHING = { jira: [], fresh: [] };

/** A pair created from the Jira issue and seen once by each direction. */
async function pair(options: PairOptions = {}): Promise<Harness> {
  const h = harness(options);
  await h.fromJira();
  assert.equal(h.s.ticket.id, 42, 'the first run creates the ticket');
  await h.fromFresh();
  await h.fromJira();
  assert.equal(h.s.issue.fields.priority?.name, options.priority ?? 'Medium', 'building the pair keeps the Jira priority');
  h.clear();
  return h;
}

/** The pair after its ticket was given to an agent that no rule of the pair maps to a Jira user: the assignees differ. */
async function reassignedPair(options: PairOptions, responder = 99): Promise<Harness> {
  const h = await pair(options);
  h.setResponder(responder);
  await h.fromFresh();
  await h.fromJira();
  assert.deepEqual(h.state().assignee, [options.assignee ?? null, responder]);
  assert.deepEqual(h.writes(), NOTHING);
  return h;
}

/** A second round after an edit writes nothing at all. */
async function assertSettled(h: Harness, order: Order, what: string): Promise<void> {
  h.clear();
  await h.round(order);
  assert.deepEqual(h.writes(), NOTHING, `${what}: a second round writes nothing`);
}

/** One round after `edit` in each order: the exact writes, the state, and a quiet second round. */
async function assertEdit(build: () => Promise<Harness>, edit: Partial<IntegrationRule>, writes: { jira: object[]; fresh: object[] },
  state: Partial<ReturnType<Harness['state']>>, what: string): Promise<void> {
  for (const order of ORDERS) {
    const h = await build();
    try {
      h.edit(edit);
      await h.round(order);
      assert.deepEqual(h.writes(), writes, `${what}, ${order}`);
      for (const [field, expected] of Object.entries(state)) assert.deepEqual(h.state()[field as 'priority' | 'assignee'], expected, `${what}, ${order}: ${field}`);
      await assertSettled(h, order, `${what}, ${order}`);
      for (const [field, expected] of Object.entries(state)) assert.deepEqual(h.state()[field as 'priority' | 'assignee'], expected, `${what}, ${order}: ${field}`);
    } finally { h.s.db.close(); }
  }
}

// --- Priority ---

/** Jira Critical and High both give Freshworks 3, which gives High back: a Critical issue next to a ticket 3. */
const MANY_TO_ONE: PriorityMappingItem[] = [
  { jiraPriority: 'Medium', freshPriority: 2 },
  { jiraPriority: 'High', freshPriority: 3 },
  { jiraPriority: 'Critical', freshPriority: 3, direction: 'JIRA_TO_FRESH' }
];
const LOWEST: PriorityMappingItem = { jiraPriority: 'Lowest', freshPriority: 1 };
const P1: PriorityMappingItem = { jiraPriority: 'P1', freshPriority: 3 };
const criticalPair = () => pair({ priority: 'Critical', rows: MANY_TO_ONE });

test('p1: an unrelated added priority row keeps a Critical issue Critical next to a ticket 3 (many-to-one)', async () => {
  await assertEdit(criticalPair, { priorityMappings: [...MANY_TO_ONE, LOWEST] }, NOTHING, { priority: ['Critical', 3] }, 'added row');
});

test('p2: a changed row Critical -> 4 gives the ticket 4 once and writes nothing to Jira', async () => {
  const rows: PriorityMappingItem[] = [MANY_TO_ONE[0], MANY_TO_ONE[1], { jiraPriority: 'Critical', freshPriority: 4, direction: 'JIRA_TO_FRESH' }];
  await assertEdit(criticalPair, { priorityMappings: rows }, { jira: [], fresh: [{ priority: 4 }] }, { priority: ['Critical', 4] }, 'Critical -> 4');
});

test('p3: a row P1 <-> 3 changed to P1 <-> 4 ends P1 / 4 in both orders, without the guess High in Jira', async () => {
  await assertEdit(() => pair({ priority: 'P1', rows: [P1] }), { priorityMappings: [{ jiraPriority: 'P1', freshPriority: 4 }] },
    { jira: [], fresh: [{ priority: 4 }] }, { priority: ['P1', 4] }, 'P1 -> 4');
});

test('p4: removing the row of a pair writes nothing', async () => {
  for (const [what, rows] of [['the only row', []], ['the row among others', [LOWEST]]] as const) {
    await assertEdit(() => pair({ priority: 'P1', rows: [P1, LOWEST] }), { priorityMappings: [...rows] }, NOTHING, { priority: ['P1', 3] }, what);
  }
});

test('p5: an added row that equals the recorded guess writes nothing', async () => {
  await assertEdit(() => pair({ priority: 'High' }), { priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }] },
    NOTHING, { priority: ['High', 3] }, 'High <-> 3');
});

test('p5: an added row that differs from the recorded guess writes once, in the direction it differs', async () => {
  await assertEdit(() => pair({ priority: 'High' }), { priorityMappings: [{ jiraPriority: 'High', freshPriority: 4 }] },
    { jira: [], fresh: [{ priority: 4 }] }, { priority: ['High', 4] }, 'High <-> 4');
  await assertEdit(() => pair({ priority: 'Medium' }), { priorityMappings: [{ jiraPriority: 'Low', freshPriority: 2 }] },
    { jira: [{ priority: { name: 'Low' } }], fresh: [] }, { priority: ['Low', 2] }, 'Low <-> 2');
});

// --- Assignee ---

const USERS_A = { userMappings: [userA()] };
const reassignedA = () => reassignedPair({ assignee: 'acc-A', userSync: USERS_A });

test('a1: an unrelated added user mapping keeps the ticket with agent 99 next to the Jira assignee acc-A', async () => {
  await assertEdit(reassignedA, { userSync: { autoMapByEmail: false, userMappings: [userA(), { jiraAccountId: 'acc-Z', freshUserId: 77 }] } },
    NOTHING, { assignee: ['acc-A', 99] }, 'added mapping');
});

test('a2: a changed mapping acc-A 5 -> 6 gives the ticket 6 once, and Jira never gets the fallback account', async () => {
  await assertEdit(() => pair({ assignee: 'acc-A', userSync: { ...USERS_A, fallbackJiraAccountId: 'acc-FB' } }),
    { userSync: { autoMapByEmail: false, userMappings: [userA(6)], fallbackJiraAccountId: 'acc-FB' } },
    { jira: [], fresh: [{ responder_id: 6 }] }, { assignee: ['acc-A', 6] }, 'acc-A -> 6');
});

test('a3: an added mapping agent 99 <-> acc-B gives Jira acc-B once, and the ticket stays with 99', async () => {
  await assertEdit(reassignedA, { userSync: { autoMapByEmail: false, userMappings: [userA(), userB()] } },
    { jira: [{ assignee: { accountId: 'acc-B' } }], fresh: [] }, { assignee: ['acc-B', 99] }, 'agent 99 <-> acc-B');
});

test('a4: adding or changing the fallback users writes nothing', async () => {
  const pairs: Array<[string, string | null]> = [['acc-A next to agent 99', 'acc-A'], ['unassigned in Jira next to agent 99', null]];
  for (const [what, assignee] of pairs) for (const order of ORDERS) {
    const h = await reassignedPair({ assignee, userSync: USERS_A });
    try {
      for (const [step, fallbackFreshUserId, fallbackJiraAccountId] of [['added', 7, 'acc-FB'], ['changed', 8, 'acc-FB2']] as const) {
        h.edit({ userSync: { autoMapByEmail: false, userMappings: [userA()], fallbackFreshUserId, fallbackJiraAccountId } });
        await h.round(order);
        assert.deepEqual(h.writes(), NOTHING, `${what}, fallback ${step}, ${order}`);
        assert.deepEqual(h.state().assignee, [assignee, 99], `${what}, fallback ${step}, ${order}`);
        await assertSettled(h, order, `${what}, fallback ${step}, ${order}`);
      }
    } finally { h.s.db.close(); }
  }
});

test('a5: switching auto-mapping by e-mail on writes nothing, although an agent has the address', async () => {
  for (const responder of [99, null]) for (const order of ORDERS) {
    const options = { assignee: 'acc-C', email: 'c@example.invalid' };
    const h = responder === null ? await pair(options) : await reassignedPair(options, responder);
    try {
      const lookups: string[] = [];
      h.s.fresh.findAgentByEmail = async email => { lookups.push(email); return { id: 8 }; };
      h.edit({ userSync: { autoMapByEmail: true, userMappings: [] } });
      await h.round(order);
      assert.ok(lookups.includes('c@example.invalid'), `${order}: the agent was looked up, so the resolution had a value to write`);
      assert.deepEqual(h.writes(), NOTHING, `ticket agent ${responder}, ${order}`);
      assert.deepEqual(h.state().assignee, ['acc-C', responder]);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a6: after a fallback edit, a real assignee change to an unmapped user still writes the new fallback', async () => {
  const changes: Array<[string, (h: Harness) => void, { jira: object[]; fresh: object[] }, Array<string | number>]> = [
    ['Jira assignee acc-X', h => h.setJiraAssignee('acc-X'), { jira: [], fresh: [{ responder_id: 7 }] }, ['acc-X', 7]],
    ['ticket agent 88', h => h.setResponder(88), { jira: [{ assignee: { accountId: 'acc-FB' } }], fresh: [] }, ['acc-FB', 88]]
  ];
  for (const [what, change, writes, assignees] of changes) for (const order of ORDERS) {
    const h = await reassignedA();
    try {
      h.edit({ userSync: { autoMapByEmail: false, userMappings: [userA()], fallbackFreshUserId: 7, fallbackJiraAccountId: 'acc-FB' } });
      await h.round(order);
      assert.deepEqual(h.writes(), NOTHING, `${what}, ${order}: the edit itself`);
      change(h);
      await h.round(order);
      assert.deepEqual(h.writes(), writes, `${what}, ${order}`);
      assert.deepEqual(h.state().assignee, assignees, `${what}, ${order}`);
      await assertSettled(h, order, `${what}, ${order}`);
    } finally { h.s.db.close(); }
  }
});

// --- Two edits with a run of the pair between them ---

/** Applies each edit with one round after it, and asserts the writes of each round. */
async function assertEdits(build: () => Promise<Harness>, steps: Array<{ edit: Partial<IntegrationRule>; jira?: object[]; fresh?: object[] }>, what: string): Promise<void> {
  for (const order of ORDERS) {
    const h = await build();
    try {
      for (const [index, { edit, jira = [], fresh = [] }] of steps.entries()) {
        h.clear();
        h.edit(edit);
        await h.round(order);
        assert.deepEqual(h.writes(), { jira, fresh }, `${what}, ${order}, edit ${index + 1}`);
        await assertSettled(h, order, `${what}, ${order}, edit ${index + 1}`);
      }
    } finally { h.s.db.close(); }
  }
}

test('r1: rows removed and restored later (a rollback) do not overwrite values that differ on purpose', async () => {
  // The run between the edits finds no row: it must not record the guess High -> 3 or "no agent" as what the values were sent with.
  const rows: PriorityMappingItem[] = [{ jiraPriority: 'High', freshPriority: 4, direction: 'JIRA_TO_FRESH' }];
  const build = async () => {
    const h = await pair({ priority: 'High', assignee: 'acc-A', rows, userSync: USERS_A });
    assert.deepEqual(h.state(), { priority: ['High', 4], assignee: ['acc-A', 5] });
    // Agent 99 has no Jira user, and code 3 gives the High the issue has: Jira keeps its values.
    h.s.ticket = { ...h.s.ticket, priority: 3 } as FreshTicket;
    h.setResponder(99);
    await h.fromFresh();
    await h.fromJira();
    assert.deepEqual(h.state(), { priority: ['High', 3], assignee: ['acc-A', 99] });
    return h;
  };
  await assertEdits(build, [
    { edit: { priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] } } },
    { edit: { priorityMappings: rows, userSync: { autoMapByEmail: false, ...USERS_A } } }
  ], 'removed and restored');
});

test('r2: a row added after its value lost the earlier one is sent, also when it equals the guess or the fallback user', async () => {
  const toFresh = (freshPriority: number): PriorityMappingItem => ({ jiraPriority: 'High', freshPriority, direction: 'JIRA_TO_FRESH' });
  await assertEdits(() => pair({ priority: 'High', rows: [toFresh(4)] }), [
    { edit: { priorityMappings: [] } },
    { edit: { priorityMappings: [toFresh(3)] }, fresh: [{ priority: 3 }] }
  ], 'High 4, no row, High 3 (the guess)');
  await assertEdits(() => pair({ assignee: 'acc-A', userSync: { fallbackFreshUserId: 5 } }), [
    { edit: { userSync: { autoMapByEmail: false, userMappings: [], fallbackFreshUserId: 6 } } },
    { edit: { userSync: { autoMapByEmail: false, userMappings: [userA(6)], fallbackFreshUserId: 6 } }, fresh: [{ responder_id: 6 }] }
  ], 'fallback 5, fallback 6, acc-A 6');
});

test('r3: with auto-mapping by e-mail, a user mapping to the fallback agent is sent to a ticket the e-mail match gave another agent', async () => {
  await assertEdits(async () => {
    const h = harness({ assignee: 'acc-A', email: 'a@example.com', userSync: { autoMapByEmail: true, fallbackFreshUserId: 5 } });
    h.s.fresh.findAgentByEmail = async () => ({ id: 77 });
    await h.round('JIRA_FIRST');
    await h.fromJira();
    assert.deepEqual(h.state().assignee, ['acc-A', 77]);
    return h;
  }, [{ edit: { userSync: { autoMapByEmail: true, userMappings: [userA(5)], fallbackFreshUserId: 5 } }, fresh: [{ responder_id: 5 }] }], 'mapped to the fallback agent');
});

test('r4: mappings recorded under rows that were rolled back before this side ran do not let a later unrelated edit send the values', async () => {
  const toFresh = 'JIRA_TO_FRESH' as const;
  const before: PriorityMappingItem[] = [{ jiraPriority: 'Medium', freshPriority: 2 }, { jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Critical', freshPriority: 3, direction: toFresh }];
  const interim: PriorityMappingItem[] = [{ jiraPriority: 'Medium', freshPriority: 2 }, { jiraPriority: 'High', freshPriority: 3, direction: toFresh }, { jiraPriority: 'Critical', freshPriority: 3 }];
  for (const order of ORDERS) {
    const h = await pair({ priority: 'Medium', rows: before });
    try {
      h.edit({ priorityMappings: interim });
      h.s.issue.fields.priority = { name: 'Critical' };
      h.s.issue.fields.updated = '2026-03-01T00:00:00.000Z';
      await h.fromJira();
      assert.deepEqual(h.link().metadata?.freshSnapshot?.priorityMapping, { of: 3, to: 'Critical' }, 'the write records the rows of the moment');
      h.clear();
      h.edit({ priorityMappings: before });
      await h.round(order);
      h.edit({ priorityMappings: [...before, { jiraPriority: 'Low', freshPriority: 1 }] });
      await h.round(order);
      assert.deepEqual(h.writes(), NOTHING, order);
      assert.deepEqual(h.state().priority, ['Critical', 3], order);
    } finally { h.s.db.close(); }
  }
});

test('r5: a value that changed while a field mapping drove the Jira field does not keep the mapping recorded for the earlier value', async () => {
  const HIGH: PriorityMappingItem = { jiraPriority: 'High', freshPriority: 3 };
  const HIGHEST: PriorityMappingItem = { jiraPriority: 'Highest', freshPriority: 4 };
  const users = (...userMappings: UserSyncConfig['userMappings']): UserSyncConfig => ({ autoMapByEmail: false, userMappings, fallbackJiraAccountId: 'acc-B' });
  const cases = [
    { what: 'rows for the new values, an unrelated edit', rows: [HIGH, HIGHEST], userMappings: [userA(), userB()],
      edit: { priorityMappings: [HIGH, HIGHEST, LOWEST], userSync: users(userA(), userB(), { jiraAccountId: 'acc-Z', freshUserId: 77 }) } },
    { what: 'no rows for the new values, then rows equal to the guess and the fallback user', rows: [HIGH], userMappings: [userA()],
      edit: { priorityMappings: [HIGH, HIGHEST], userSync: users(userA(), userB()) } }
  ];
  for (const { what, rows, userMappings, edit } of cases) for (const order of ORDERS) {
    const h = await pair({ priority: 'High', assignee: 'acc-A', rows, userSync: users(...userMappings) });
    try {
      // Severity and owner drive the Jira fields, so a change of the ticket's own priority and agent is not sent.
      h.edit({ fieldMappings: [
        { jiraField: 'priority', freshField: 'custom_fields.sev', direction: 'FRESH_TO_JIRA' },
        { jiraField: 'assignee', freshField: 'custom_fields.owner', direction: 'FRESH_TO_JIRA' }
      ] as IntegrationRule['fieldMappings'] });
      await h.round(order);
      h.s.ticket = { ...h.s.ticket, priority: 4 };
      h.setResponder(99);
      h.clear();
      await h.fromFresh();
      assert.deepEqual(h.writes(), NOTHING, `${what}: the ticket's own values are not sent`);
      assert.deepEqual(recorded(h).fresh, [{ of: 4, to: 'Highest' }, { of: 99, to: 'acc-B' }], what);

      h.edit({ fieldMappings: [], ...edit });
      await h.round(order);
      assert.deepEqual(h.writes(), NOTHING, `${what}, ${order}`);
      assert.deepEqual(h.state(), { priority: ['High', 4], assignee: ['acc-A', 99] }, `${what}, ${order}`);
    } finally { h.s.db.close(); }
  }
});

// --- Links saved before the mappings were recorded ---

/** Removes both recorded mappings from both stored snapshots, as an earlier version saved them. */
function makeLegacy(h: Harness): void {
  const link = h.link();
  for (const snapshot of [link.metadata!.jiraSnapshot!, link.metadata!.freshSnapshot!]) {
    delete snapshot.priorityMapping;
    delete snapshot.assigneeMapping;
  }
  h.s.db.saveSyncLink(link);
  assert.deepEqual(recorded(h), { jira: [undefined, undefined], fresh: [undefined, undefined] });
}

/** [priorityMapping, assigneeMapping] of each stored snapshot. */
function recorded(h: Harness) {
  const { jiraSnapshot, freshSnapshot } = h.link().metadata!;
  return { jira: [jiraSnapshot?.priorityMapping, jiraSnapshot?.assigneeMapping], fresh: [freshSnapshot?.priorityMapping, freshSnapshot?.assigneeMapping] };
}

const JIRA_RECORDED = [{ of: 'Critical', to: 3 }, { of: 'acc-A', to: 5 }];
const FRESH_RECORDED = [{ of: 3, to: 'High' }, { of: 99, to: null }];

/** Critical / 3 and acc-A / 99, every value with something a replay would overwrite, saved by an earlier version. */
async function legacyPair(): Promise<Harness> {
  const h = await reassignedPair({ priority: 'Critical', assignee: 'acc-A', rows: MANY_TO_ONE, userSync: USERS_A });
  assert.deepEqual(recorded(h), { jira: JIRA_RECORDED, fresh: FRESH_RECORDED }, 'the real handlers record the mappings');
  makeLegacy(h);
  return h;
}

/** An edit of the priority rows and the user mappings that concerns no value of the legacy pair. */
const UNRELATED: Partial<IntegrationRule> = {
  priorityMappings: [...MANY_TO_ONE, LOWEST],
  userSync: { autoMapByEmail: false, userMappings: [userA(), { jiraAccountId: 'acc-Z', freshUserId: 77 }] }
};

test('l1: a legacy link gets the mappings from a run without an edit, and then an unrelated edit writes nothing', async () => {
  for (const order of ORDERS) {
    const h = await legacyPair();
    try {
      assert.ok(h.link().jiraChecksum && h.link().freshChecksum, 'the runs below take the unchanged-checksum branch');
      if (order === 'JIRA_FIRST') {
        await h.fromJira();
        assert.deepEqual(recorded(h), { jira: JIRA_RECORDED, fresh: [undefined, undefined] }, 'the Freshworks baseline waits for its own direction');
        await h.fromFresh();
      } else {
        await h.fromFresh();
        assert.deepEqual(recorded(h), { jira: [undefined, undefined], fresh: FRESH_RECORDED });
        await h.fromJira();
      }
      assert.deepEqual(h.writes(), NOTHING, order);
      assert.deepEqual(recorded(h), { jira: JIRA_RECORDED, fresh: FRESH_RECORDED }, order);

      h.edit(UNRELATED);
      await h.round(order);
      assert.deepEqual(h.writes(), NOTHING, order);
      assert.deepEqual(h.state(), { priority: ['Critical', 3], assignee: ['acc-A', 99] }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('l2: initializeMappingSignatures records the mappings of a legacy link before the edit is saved', async () => {
  for (const order of ORDERS) {
    const h = await legacyPair();
    try {
      // What the API does with the stored rule before it saves an edit.
      h.s.engine.initializeMappingSignatures(h.s.rule.id);
      assert.deepEqual(recorded(h), { jira: JIRA_RECORDED, fresh: FRESH_RECORDED });
      h.edit(UNRELATED);
      await h.round(order);
      assert.deepEqual(h.writes(), NOTHING, order);
      assert.deepEqual(h.state(), { priority: ['Critical', 3], assignee: ['acc-A', 99] }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('l2: a link whose only pending signature is @priority gets the assignee mapping, not the priority one', async () => {
  // A write of one direction records the mapping of the other side, so each direction has its own scenario.
  const sides = [
    ['JIRA', { jira: [], fresh: [{ priority: 3 }] }],
    ['FRESH', { jira: [{ priority: { name: 'High' } }], fresh: [] }]
  ] as const;
  for (const [side, writes] of sides) {
    const h = await legacyPair();
    try {
      const link = h.link();
      link.metadata!.jiraMappingSignatures = { ...link.metadata!.jiraMappingSignatures, '@priority': 'x' };
      link.metadata!.freshMappingSignatures = { ...link.metadata!.freshMappingSignatures, '@priority': 'x' };
      h.s.db.saveSyncLink(link);

      h.s.engine.initializeMappingSignatures(h.s.rule.id);
      assert.deepEqual(recorded(h), { jira: [undefined, JIRA_RECORDED[1]], fresh: [undefined, FRESH_RECORDED[1]] });
      assert.equal(h.link().metadata?.jiraMappingSignatures?.['@priority'], 'x', 'the pending replay stays pending');
      assert.equal(h.link().metadata?.freshMappingSignatures?.['@priority'], 'x');

      await (side === 'JIRA' ? h.fromJira() : h.fromFresh());
      assert.deepEqual(h.writes(), writes, `${side}: the priority is re-sent by its row, the assignee is not`);
      await assertSettled(h, side === 'JIRA' ? 'JIRA_FIRST' : 'FRESH_FIRST', side);
    } finally { h.s.db.close(); }
  }
});

test('l3: a legacy link edited before any backfill re-sends a value that a row maps and no other (rows on the Jira side)', async () => {
  // Critical and acc-A have a row; ticket 3 and agent 99 have none, so the added fallback account never reaches Jira.
  const rows: PriorityMappingItem[] = [{ jiraPriority: 'Critical', freshPriority: 3, direction: 'JIRA_TO_FRESH' }];
  await assertEdit(async () => {
    const h = await reassignedPair({ priority: 'Critical', assignee: 'acc-A', rows, userSync: USERS_A });
    makeLegacy(h);
    return h;
  }, { priorityMappings: [...rows, LOWEST], userSync: { autoMapByEmail: false, userMappings: [userA()], fallbackJiraAccountId: 'acc-FB' } },
  { jira: [], fresh: [{ priority: 3, responder_id: 5 }] }, { priority: ['Critical', 3], assignee: ['acc-A', 5] }, 'rows on the Jira side');
});

test('l3: a legacy link edited before any backfill re-sends a value that a row maps and no other (rows on the Freshworks side)', async () => {
  // Ticket 3 and agent 99 have a row; Critical and acc-C have none, so the added fallback agent never reaches the ticket.
  const rows: PriorityMappingItem[] = [{ jiraPriority: 'High', freshPriority: 3, direction: 'FRESH_TO_JIRA' }];
  await assertEdit(async () => {
    const h = await reassignedPair({ priority: 'Critical', assignee: 'acc-C', rows });
    makeLegacy(h);
    return h;
  }, { priorityMappings: [...rows, LOWEST], userSync: { autoMapByEmail: false, userMappings: [userB()], fallbackFreshUserId: 7 } },
  { jira: [{ priority: { name: 'High' }, assignee: { accountId: 'acc-B' } }], fresh: [] }, { priority: ['High', 3], assignee: ['acc-B', 99] }, 'rows on the Freshworks side');
});

// --- Forced runs ---

const only = (body: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(keys.filter(key => key in body).map(key => [key, body[key]]));

test('f1: a forced run still writes priority and assignee, with a row or without one', async () => {
  const cases = [
    { what: 'values with rows', options: { priority: 'P1', assignee: 'acc-A', rows: [P1], userSync: USERS_A }, edit: {},
      fresh: { priority: 3, responder_id: 5 }, jira: { priority: { name: 'P1' }, assignee: { accountId: 'acc-A' } } },
    // The guess and the fallback users, which an edit alone never sends.
    { what: 'values without rows', options: { priority: 'High' }, edit: { userSync: { autoMapByEmail: false, userMappings: [], fallbackFreshUserId: 7, fallbackJiraAccountId: 'acc-FB' } },
      fresh: { priority: 3, responder_id: 7 }, jira: { priority: { name: 'High' }, assignee: { accountId: 'acc-FB' } } }
  ];
  for (const { what, options, edit, fresh, jira } of cases) for (const order of ORDERS) {
    const h = await pair(options);
    try {
      h.edit(edit);
      const forced = (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA') => h.s.engine.resyncLink(h.s.rule.id, h.link().id, undefined, direction);
      const jiraRun = async () => {
        h.clear();
        await forced('JIRA_TO_FRESH');
        assert.deepEqual(h.writes().fresh.map(body => only(body, 'priority', 'responder_id')), [fresh], `${what}, ${order}`);
      };
      const freshRun = async () => {
        h.clear();
        await forced('FRESH_TO_JIRA');
        assert.deepEqual(h.writes().jira.map(fields => only(fields, 'priority', 'assignee')), [jira], `${what}, ${order}`);
      };
      for (const run of order === 'JIRA_FIRST' ? [jiraRun, freshRun] : [freshRun, jiraRun]) await run();
      await assertSettled(h, order, `${what}, ${order}`);
    } finally { h.s.db.close(); }
  }
});

// --- Trace ---

const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];

const collector = () => {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
};

/** The DEBUG lines of one traced run of the pair in the direction that reads `side`. */
async function traced(h: Harness, side: 'JIRA' | 'FRESH'): Promise<TraceLine[]> {
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () => side === 'JIRA' ? h.fromJira() : h.fromFresh());
  assert.equal(traces.length, 1);
  return linesOf(traces[0]).filter(line => line.level === 'DEBUG');
}

test('t1: a priority or assignee sent again after an edit is traced with the rows\' comparison', async () => {
  const sides = [
    { side: 'JIRA', edit: { priorityMappings: [{ jiraPriority: 'P1', freshPriority: 4 }], userSync: { autoMapByEmail: false, userMappings: [userA(6)] } },
      priority: [{ of: 'P1', to: 3 }, { of: 'P1', to: 4 }], assignee: [{ of: 'acc-A', to: 5 }, { of: 'acc-A', to: 6 }] },
    { side: 'FRESH', edit: { priorityMappings: [{ jiraPriority: 'P2', freshPriority: 3 }], userSync: { autoMapByEmail: false, userMappings: [userB(5)] } },
      priority: [{ of: 3, to: 'P1' }, { of: 3, to: 'P2' }], assignee: [{ of: 5, to: 'acc-A' }, { of: 5, to: 'acc-B' }] }
  ] as const;
  for (const { side, edit, ...expected } of sides) {
    const h = await pair({ priority: 'P1', assignee: 'acc-A', rows: [P1], userSync: USERS_A });
    try {
      h.edit(structuredClone(edit) as unknown as Partial<IntegrationRule>);
      const lines = await traced(h, side);
      for (const field of ['priority', 'assignee'] as const) {
        const line = lines.find(l => l.msg === `Change detection: ${field} changed`);
        assert.ok(line, `${side}: the ${field} line is in the trace`);
        const data = line.data as any;
        assert.deepEqual([data.why, data.rows], ['mapping changed', 'mapping changed'], `${side} ${field}`);
        assert.deepEqual([data.recordedMapping, data.currentMapping], expected[field], `${side} ${field}`);
        assert.ok(!lines.some(l => l.msg.startsWith(`The ${field} mappings changed`)), `${side} ${field}`);
      }
    } finally { h.s.db.close(); }
  }
});

test('t1: an edit that re-sends nothing traces that no row maps the recorded value differently', async () => {
  const unrelated = { priorityMappings: [P1, LOWEST], userSync: { autoMapByEmail: false, userMappings: [userA(), { jiraAccountId: 'acc-Z', freshUserId: 77 }] } };
  const cases = [
    { what: 'values with rows', options: { priority: 'P1', assignee: 'acc-A', rows: [P1], userSync: USERS_A }, edit: unrelated, rows: 'same mapping',
      JIRA: { priority: { of: 'P1', to: 3 }, assignee: { of: 'acc-A', to: 5 } }, FRESH: { priority: { of: 3, to: 'P1' }, assignee: { of: 5, to: 'acc-A' } } },
    { what: 'values without rows', options: { priority: 'High', assignee: 'acc-C' },
      edit: { priorityMappings: [LOWEST], userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-Z', freshUserId: 77 }] } }, rows: 'no row',
      JIRA: { priority: { of: 'High', to: 3 }, assignee: { of: 'acc-C', to: null } }, FRESH: { priority: { of: 3, to: 'High' }, assignee: null } }
  ];
  for (const { what, options, edit, rows, ...mappings } of cases) for (const side of ['JIRA', 'FRESH'] as const) {
    const h = await pair(options);
    try {
      h.edit(edit);
      // A subject edit keeps the run from being a quiet one, whose DEBUG lines are dropped.
      h.setSubjects(side);
      const lines = await traced(h, side);
      for (const field of ['priority', 'assignee'] as const) {
        const by = field === 'priority' ? 'row' : side === 'JIRA' ? 'user mapping by account id' : 'user mapping';
        const msg = `The ${field} mappings changed, but no ${by} maps the recorded ${side === 'JIRA' ? 'Jira' : 'Freshworks'} ${field} differently: the ${field} is not sent again`;
        const line = lines.find(l => l.msg === msg);
        assert.ok(line, `${what}, ${side}: the ${field} line is in the trace`);
        assert.equal((line.data as any).rows, rows, `${what}, ${side} ${field}`);
        const mapping = mappings[side][field];
        assert.deepEqual((line.data as any).recordedMapping, mapping, `${what}, ${side} ${field}`);
        assert.ok(!lines.some(l => l.msg === `Change detection: ${field} changed`), `${what}, ${side} ${field}`);
      }
      const written = side === 'JIRA' ? h.writes().fresh : h.writes().jira;
      assert.equal(written.length, 1, 'only the subject reached the other side');
      assert.deepEqual(only(written[0], 'priority', 'responder_id', 'assignee'), {}, `${what}, ${side}`);
    } finally { h.s.db.close(); }
  }
});
