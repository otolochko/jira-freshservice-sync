import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import {
  buildFreshBaseline, buildJiraBaseline, mappingSignatures, recordFreshWrite, recordJiraWrite, snapshotFieldChanges, valueMappingReplay, withValueMappings
} from '../services/sync/linkSnapshots.js';
import type { EntityFieldSnapshot, FreshTicket, IntegrationRule, JiraIssue, StatusMappingItem, SyncLink, TraceLine } from '../types/index.js';

/**
 * A status matrix edit re-sends a linked pair's status only where the rows now map the recorded status differently
 * (JFSHD-215, Project Pitfalls §49). Before, any edit of the matrix replayed the status of every linked pair in both
 * directions: a Freshworks ticket Closed (5) next to a Done Jira issue became Resolved (4).
 */

// --- Units ---

/** The mapping a baseline with this status records. */
const statusMappingOf = (side: 'JIRA' | 'FRESH', status: string | number | undefined, rule: IntegrationRule) =>
  withValueMappings(side, { status }, rule).statusMapping;
const statusMatrixReplay = (side: 'JIRA' | 'FRESH', baseline: EntityFieldSnapshot | undefined, rule: IntegrationRule, signatureChanged: boolean) =>
  valueMappingReplay('status', side, baseline, rule, signatureChanged);

const DEFAULT_ROWS: StatusMappingItem[] = [
  { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true },
  { jiraStatus: 'In Progress', freshStatus: 3 },
  { jiraStatus: 'Done', freshStatus: 4 }
];

/** A rule with only the parts the status mapping reads. */
const ruleWith = (statusMappings: StatusMappingItem[]): IntegrationRule => ({
  id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings, priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
  createdAt: '', updatedAt: ''
}) as IntegrationRule;

test('statusMappingOf: the Jira side gives the update mapping (rows case-insensitive, keyword heuristic, never the creation default)', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(statusMappingOf('JIRA', 'In Progress', rule), { of: 'In Progress', to: 3 });
  assert.deepEqual(statusMappingOf('JIRA', 'in progress', rule), { of: 'in progress', to: 3 }, 'a row matches without regard to case');
  assert.deepEqual(statusMappingOf('JIRA', 'To Do', rule), { of: 'To Do', to: 2 });
  // No row in a rule with Jira -> Freshworks rows: no mapping, the status is left alone (JFSHD-214).
  assert.deepEqual(statusMappingOf('JIRA', 'In Review', rule), { of: 'In Review', to: null });
  assert.deepEqual(statusMappingOf('JIRA', 'Blocked', rule), { of: 'Blocked', to: null });
  // No row in a rule without Jira -> Freshworks rows: the keyword heuristic, then the fallback 2 (JFSHD-214 keeps the guess there).
  const noRows = ruleWith([]);
  assert.deepEqual(statusMappingOf('JIRA', 'In Review', noRows), { of: 'In Review', to: 3 });
  assert.deepEqual(statusMappingOf('JIRA', 'Resolved', noRows), { of: 'Resolved', to: 4 });
  assert.deepEqual(statusMappingOf('JIRA', 'Blocked', noRows), { of: 'Blocked', to: 2 });
  // A creation default row of another status is for creations only: an update of a status without a row never takes it.
  const withDefault = ruleWith([{ jiraStatus: 'Backlog', freshStatus: 9, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }]);
  assert.deepEqual(statusMappingOf('JIRA', 'Waiting', withDefault), { of: 'Waiting', to: null }, 'with rows and no row of its own: none (JFSHD-214; before it was the guess 2)');
  assert.deepEqual(statusMappingOf('JIRA', 'Backlog', withDefault), { of: 'Backlog', to: 9 }, 'its own row still maps its own status');
  // A row of the other direction is no mapping here, and no Jira -> Freshworks rows keep the guess (JFSHD-214).
  const oneWay = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'FRESH_TO_JIRA' }]);
  assert.deepEqual(statusMappingOf('JIRA', 'Waiting', oneWay), { of: 'Waiting', to: 2 });
  assert.equal(statusMappingOf('JIRA', undefined, rule), undefined);
});

test('statusMappingOf: the Freshworks side gives the row, the 2-5 fallback only without rows, and null otherwise', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(statusMappingOf('FRESH', 3, rule), { of: 3, to: 'In Progress' });
  assert.deepEqual(statusMappingOf('FRESH', '4', rule), { of: '4', to: 'Done' }, 'a code kept as text matches a numeric row');
  // Closed (5) has no row here: with Freshworks -> Jira rows no status (JFSHD-214), without them the 2-5 fallback.
  assert.deepEqual(statusMappingOf('FRESH', 5, rule), { of: 5, to: null });
  assert.deepEqual(statusMappingOf('FRESH', 5, ruleWith([])), { of: 5, to: 'Done' }, 'Closed falls back to Done in a rule without Freshworks -> Jira rows');
  assert.deepEqual(statusMappingOf('FRESH', 7, rule), { of: 7, to: null });
  assert.deepEqual(statusMappingOf('FRESH', 7, ruleWith([...DEFAULT_ROWS, { jiraStatus: 'Waiting', freshStatus: 7 }])), { of: 7, to: 'Waiting' });
  // A row of the other direction is no mapping here.
  assert.deepEqual(statusMappingOf('FRESH', 7, ruleWith([{ jiraStatus: 'Waiting', freshStatus: 7, direction: 'JIRA_TO_FRESH' }])), { of: 7, to: null });
  assert.equal(statusMappingOf('FRESH', undefined, rule), undefined);
});

test('statusMatrixReplay: replays only for a changed signature and a recorded mapping that the rows now give differently', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  const recorded: EntityFieldSnapshot = { status: 'In Progress', statusMapping: { of: 'In Progress', to: 3 } };

  // No signature change: nothing to decide.
  assert.deepEqual(statusMatrixReplay('JIRA', recorded, rule, false), { replay: false, reason: 'rows unchanged' });
  assert.deepEqual(statusMatrixReplay('JIRA', undefined, rule, false), { replay: false, reason: 'rows unchanged' });

  // No mapping recorded for the status: the earlier rule, any edit replays a status that a row maps.
  assert.equal(statusMatrixReplay('JIRA', { status: 'In Progress' }, rule, true).replay, true);
  assert.equal(statusMatrixReplay('JIRA', { status: 'In Progress' }, rule, true).reason, 'no recorded mapping');
  assert.deepEqual([statusMatrixReplay('JIRA', { status: 'Waiting' }, rule, true).replay, statusMatrixReplay('JIRA', undefined, rule, true).replay], [false, false], 'nor a status without a row, nor none');
  // A mapping recorded for another status than the baseline's is no mapping of it.
  const stale = statusMatrixReplay('JIRA', { status: 'Done', statusMapping: { of: 'In Progress', to: 3 } }, rule, true);
  assert.deepEqual([stale.replay, stale.reason], [true, 'no recorded mapping']);

  // The rows map the status as when it was recorded.
  const same = statusMatrixReplay('JIRA', recorded, rule, true);
  assert.deepEqual(same, { replay: false, reason: 'same mapping', recorded: { of: 'In Progress', to: 3 }, current: { of: 'In Progress', to: 3 } });
  // A code kept as text and a number are the same status.
  assert.equal(statusMatrixReplay('FRESH', { status: 3, statusMapping: { of: '3', to: 'In Progress' } }, rule, true).reason, 'same mapping');
  // The case of a status name is no difference, as for the row lookup and the transitions.
  assert.equal(statusMatrixReplay('FRESH', { status: 3, statusMapping: { of: 3, to: 'in progress' } }, rule, true).reason, 'same mapping');

  // A status without a row now is never sent again: none before, a removed row, or a guess in a direction without rows.
  assert.deepEqual(statusMatrixReplay('FRESH', { status: 7, statusMapping: { of: 7, to: null } }, rule, true),
    { replay: false, reason: 'no row', recorded: { of: 7, to: null }, current: { of: 7, to: null } });
  assert.deepEqual(statusMatrixReplay('JIRA', recorded, ruleWith([DEFAULT_ROWS[0]]), true),
    { replay: false, reason: 'no row', recorded: { of: 'In Progress', to: 3 }, current: { of: 'In Progress', to: null } });
  assert.deepEqual(statusMatrixReplay('JIRA', { status: 'Blocked', statusMapping: { of: 'Blocked', to: 3 } }, ruleWith([]), true),
    { replay: false, reason: 'no row', recorded: { of: 'Blocked', to: 3 }, current: { of: 'Blocked', to: 2 } });

  // The rows map it to something else.
  const edited = ruleWith([{ jiraStatus: 'In Progress', freshStatus: 6 }]);
  assert.deepEqual(statusMatrixReplay('JIRA', recorded, edited, true),
    { replay: true, reason: 'mapping changed', recorded: { of: 'In Progress', to: 3 }, current: { of: 'In Progress', to: 6 } });
  const gained = ruleWith([...DEFAULT_ROWS, { jiraStatus: 'Waiting', freshStatus: 7 }]);
  assert.deepEqual(statusMatrixReplay('FRESH', { status: 7, statusMapping: { of: 7, to: null } }, gained, true),
    { replay: true, reason: 'mapping changed', recorded: { of: 7, to: null }, current: { of: 7, to: 'Waiting' } });
});

const jiraIssue = (status = 'In Progress'): JiraIssue => ({ id: '1', key: 'P-1', fields: { summary: 'S', description: null, status: { name: status, statusCategory: { key: 'indeterminate' } },
  priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00.000Z' } }) as unknown as JiraIssue;
const freshTicket = (status = 3): FreshTicket => ({ id: 7, subject: 'S', description: '<p>D</p>', status, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00.000Z' }) as FreshTicket;

test('the baseline builders record the status mapping, outside the checksum and outside the field comparison', () => {
  const a = ruleWith(DEFAULT_ROWS);
  const b = ruleWith([{ jiraStatus: 'In Progress', freshStatus: 6 }, { jiraStatus: 'Done', freshStatus: 4 }]);
  const jiraA = buildJiraBaseline(jiraIssue(), a);
  const jiraB = buildJiraBaseline(jiraIssue(), b);
  assert.deepEqual(jiraA.snapshot.statusMapping, { of: 'In Progress', to: 3 });
  assert.deepEqual(jiraB.snapshot.statusMapping, { of: 'In Progress', to: 6 });
  assert.equal(jiraA.checksum, jiraB.checksum, 'a status matrix edit changes no checksum of a record');
  const freshA = buildFreshBaseline(freshTicket(5), a);
  const freshB = buildFreshBaseline(freshTicket(5), ruleWith([{ jiraStatus: 'Closed', freshStatus: 5 }]));
  assert.deepEqual(freshA.snapshot.statusMapping, { of: 5, to: null }, 'Closed has no row in the default matrix (JFSHD-214: no fallback next to rows)');
  assert.deepEqual(freshB.snapshot.statusMapping, { of: 5, to: 'Closed' });
  assert.equal(freshA.checksum, freshB.checksum);
  // The matrix has its own signature; the baselines only differ in what they recorded.
  assert.notEqual(mappingSignatures(a, 'JIRA_TO_FRESH')['@status'], mappingSignatures(b, 'JIRA_TO_FRESH')['@status']);

  assert.deepEqual(snapshotFieldChanges(jiraA.snapshot, jiraB.snapshot), [], 'two snapshots that differ only in statusMapping have no change');
  assert.deepEqual(snapshotFieldChanges(freshA.snapshot, freshB.snapshot), []);
  assert.deepEqual(snapshotFieldChanges({ ...jiraA.snapshot, statusMapping: undefined }, jiraB.snapshot), []);
  assert.deepEqual(snapshotFieldChanges(jiraA.snapshot, { ...jiraB.snapshot, status: 'Done' }).map(change => change.field), ['status']);
});

const linkOf = (metadata: SyncLink['metadata']): SyncLink => ({ id: 'l', integrationId: 'r', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7, metadata }) as SyncLink;

test('a Jira status write and a Freshworks status write record the mapping of the status written', () => {
  const rule = ruleWith(DEFAULT_ROWS);

  const jiraLink = linkOf({ jiraSnapshot: { status: 'In Progress', statusMapping: { of: 'In Progress', to: 3 }, customFields: {} } });
  const readback = jiraIssue('Done');
  (readback.fields as any).status = { name: 'Done', statusCategory: { key: 'done' } };
  recordJiraWrite(jiraLink, rule, {}, undefined, 'Done', readback);
  assert.equal(jiraLink.metadata?.jiraSnapshot?.status, 'Done');
  assert.deepEqual(jiraLink.metadata?.jiraSnapshot?.statusMapping, { of: 'Done', to: 4 });

  const freshLink = linkOf({ freshSnapshot: { status: 3, statusMapping: { of: 3, to: 'In Progress' }, customFields: {} } });
  recordFreshWrite(freshLink, rule, { status: 4 }, undefined);
  assert.equal(freshLink.metadata?.freshSnapshot?.status, 4);
  assert.deepEqual(freshLink.metadata?.freshSnapshot?.statusMapping, { of: 4, to: 'Done' });

  // A write that does not carry the status leaves the recorded mapping of the recorded status alone.
  recordFreshWrite(freshLink, ruleWith([{ jiraStatus: 'Resolved', freshStatus: 4 }]), { priority: 3 }, undefined);
  assert.deepEqual(freshLink.metadata?.freshSnapshot?.statusMapping, { of: 4, to: 'Done' });
});

// --- End to end ---

const CATEGORY: Record<string, string> = { 'To Do': 'new', Open: 'new', Backlog: 'new', Done: 'done', Closed: 'done' };
const jiraStatus = (name: string) => ({ name, statusCategory: { key: CATEGORY[name] ?? 'indeterminate' } });

type Order = 'JIRA_FIRST' | 'FRESH_FIRST';
const ORDERS: Order[] = ['JIRA_FIRST', 'FRESH_FIRST'];

/**
 * The offline scenario with the default matrix, a Jira whose transitions move the issue, and a record of every
 * transition and every Freshworks update, so a test can tell a status write from none.
 */
function harness(startJiraStatus = 'To Do', rows: StatusMappingItem[] = DEFAULT_ROWS) {
  const s = createSyncScenario('freshservice', 'Incident');
  s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: structuredClone(rows) });
  const jira = s.engine.getClients(s.rule.id)!.jiraClient;
  const transitions: string[] = [];
  const puts: Record<string, unknown>[] = [];
  let tick = 0;
  let failTransitions = 0;
  const stamp = () => new Date(Date.UTC(2026, 1, 1, 0, 0, ++tick)).toISOString();
  jira.transitionIssueToStatus = async (_key, name) => {
    if (failTransitions > 0) { failTransitions--; throw Object.assign(new Error('Jira unavailable'), { response: { status: 500 } }); }
    transitions.push(name);
    s.issue.fields.status = jiraStatus(name);
    s.issue.fields.updated = stamp();
    return true;
  };
  const transport = (s.fresh as any).client;
  const put = transport.put;
  transport.put = async (url: string, body: Record<string, unknown>) => { puts.push(structuredClone(body)); return put(url, body); };
  s.issue.fields.status = jiraStatus(startJiraStatus);
  // The Jira client of a Freshworks-origin creation reads no screen metadata (no request for it in the offline scenario).
  Object.assign(jira, { getEditMeta: undefined, getCreateFieldMeta: undefined });

  const fromJira = () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
  const fromFresh = () => s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: 42 }, triggerSource: 'POLLING' });
  const h = {
    s, transitions, puts, fromJira, fromFresh,
    /** The status the Jira issue and the ticket have now. */
    state: () => ({ jira: s.issue.fields.status?.name, fresh: s.ticket.status }),
    /** Every status write since the last `clear`: Jira transitions and Freshworks updates that carry a status. */
    statusWrites: () => ({ transitions: [...transitions], freshStatuses: puts.filter(body => 'status' in body).map(body => body.status) }),
    clear: () => { transitions.length = 0; puts.length = 0; },
    /** The next `count` Jira transitions fail with a 500 before they move the issue. */
    failTransitions: (count: number) => { failTransitions = count; },
    /** A ticket created in Freshworks with this status, not yet seen by Jira -> Freshworks. */
    openTicket: (status: number) => {
      s.ticket = { id: 42, type: 'Incident', group_id: 23, subject: 'Freshworks subject', description: '<p>Freshworks body</p>', status, priority: 2,
        category: 'Software', responder_id: null, updated_at: stamp() } as FreshTicket;
    },
    setJira: (name: string) => { s.issue.fields.status = jiraStatus(name); s.issue.fields.updated = stamp(); },
    setFresh: (status: number) => { s.ticket = { ...s.ticket, status, updated_at: stamp() }; },
    edit: (patch: Partial<IntegrationRule>) => s.db.saveIntegration({ ...s.db.getIntegration(s.rule.id)!, ...s.ids, ...patch }),
    /** One queue round over the pair in the given order. */
    round: async (order: Order) => {
      if (order === 'JIRA_FIRST') { await fromJira(); await fromFresh(); } else { await fromFresh(); await fromJira(); }
    },
    link: (): SyncLink => s.db.getSyncLinksByIntegration(s.rule.id)[0],
    create: async () => { await fromJira(); assert.equal(s.ticket.id, 42, 'the first run creates the ticket'); }
  };
  return h;
}
type Harness = ReturnType<typeof harness>;

const NOTHING = { transitions: [], freshStatuses: [] };
const rowsWith = (...extra: StatusMappingItem[]) => [...structuredClone(DEFAULT_ROWS), ...extra];

/**
 * A Freshworks -> Jira row Done <- 5 next to the bidirectional Done <-> 4: Closed reaches Done through its own row, since a
 * rule with Freshworks -> Jira rows no longer falls back for a code without one on an update (JFSHD-214). Jira Done still maps to 4.
 */
const CLOSED_ROW: StatusMappingItem = { jiraStatus: 'Done', freshStatus: 5, direction: 'FRESH_TO_JIRA' };

/** Freshworks Closed (5) and Jira Done, reached through the real handlers: the ticket is closed, and Freshworks → Jira maps it to Done by CLOSED_ROW. */
async function closedPair(): Promise<Harness> {
  const h = harness('To Do', rowsWith(CLOSED_ROW));
  await h.create();
  assert.equal(h.s.ticket.status, 2);
  h.setFresh(5);
  await h.fromFresh();
  assert.equal(h.s.issue.fields.status?.name, 'Done');
  await h.fromJira();
  assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, 'Done in Jira does not close the ticket as Resolved before any edit');
  h.clear();
  return h;
}

/** Freshworks status 6 (no row, no fallback) next to Jira In Progress. */
async function divergedPair(): Promise<Harness> {
  const h = harness('In Progress');
  await h.create();
  assert.equal(h.s.ticket.status, 2, 'the ticket is created with the creation default');
  h.setFresh(6);
  await h.fromFresh();
  await h.fromJira();
  assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 6 });
  h.clear();
  return h;
}

/** A consistent pair: Jira In Progress, Freshworks 3. */
async function inProgressPair(rows: StatusMappingItem[] = DEFAULT_ROWS): Promise<Harness> {
  const h = harness('To Do', rows);
  await h.create();
  h.setJira('In Progress');
  await h.fromJira();
  await h.fromFresh();
  assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 3 });
  h.clear();
  return h;
}

/** A second round after an edit writes nothing at all: no transition, no Freshworks update. */
async function assertSettled(h: Harness, order: Order, what: string): Promise<void> {
  h.clear();
  await h.round(order);
  assert.deepEqual([h.transitions, h.puts], [[], []], `${what}: a second round writes nothing`);
}

test('an unrelated matrix edit keeps a Freshworks Closed ticket Closed next to a Done Jira issue (many-to-one, the reported bug)', async () => {
  const edits: Array<[string, () => StatusMappingItem[]]> = [
    ['an appended row Backlog <-> 2', () => rowsWith(CLOSED_ROW, { jiraStatus: 'Backlog', freshStatus: 2 })],
    ['a moved creation default', () => [{ jiraStatus: 'To Do', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }, CLOSED_ROW]]
  ];
  for (const [name, rows] of edits) for (const order of ORDERS) {
    const h = await closedPair();
    try {
      h.edit({ statusMappings: rows() });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, `${name}, ${order}: no status write in either direction`);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, `${name}, ${order}`);
      await assertSettled(h, order, `${name}, ${order}`);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 });
    } finally { h.s.db.close(); }
  }
});

test('an unrelated matrix edit writes no status for a pair whose Freshworks status has no row (6 next to In Progress)', async () => {
  for (const order of ORDERS) {
    const h = await divergedPair();
    try {
      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, order);
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 6 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a changed row still re-sends the status of the pairs in that status, once, and the other direction stays quiet', async () => {
  // Only the Jira -> Freshworks half proves the fix: code 6 has no row before or after the edit, so before JFSHD-215 the
  // Freshworks -> Jira half already had nothing to transition to.
  for (const order of ORDERS) {
    const h = await inProgressPair();
    try {
      h.edit({ statusMappings: [DEFAULT_ROWS[0], { jiraStatus: 'In Progress', freshStatus: 6 }, DEFAULT_ROWS[2]] });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [6] }, `${order}: Jira -> Freshworks writes 6 exactly once, Freshworks -> Jira transitions nothing`);
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 6 }, order);
      await assertSettled(h, order, order);
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 6 }, order);
    } finally { h.s.db.close(); }
  }
});

test('a row added for a status that had none re-sends only in its direction: Jira moves to Waiting, the ticket stays 6', async () => {
  for (const order of ORDERS) {
    const h = await divergedPair();
    try {
      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Waiting', freshStatus: 6 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), { transitions: ['Waiting'], freshStatuses: [] }, `${order}: one transition, no Freshworks status`);
      assert.deepEqual(h.state(), { jira: 'Waiting', fresh: 6 }, order);
      await assertSettled(h, order, order);
      assert.deepEqual(h.state(), { jira: 'Waiting', fresh: 6 }, order);
    } finally { h.s.db.close(); }
  }
});

test('a status the other direction wrote is not replayed back after an unrelated edit (Jira Blocked -> ticket 3, many-to-one with In Progress)', async () => {
  // JFSHD-214: a Jira status without a row is no longer guessed, so Blocked gets a Jira -> Freshworks row onto 3, the code
  // Freshworks -> Jira maps to In Progress. A replayed 3 would move the issue out of Blocked: that is what this guards.
  const BLOCKED_ROW: StatusMappingItem = { jiraStatus: 'Blocked', freshStatus: 3, direction: 'JIRA_TO_FRESH' };
  for (const order of ORDERS) {
    const h = await inProgressPair(rowsWith(BLOCKED_ROW));
    try {
      h.setJira('Blocked');
      await h.fromJira();
      assert.deepEqual(h.statusWrites().freshStatuses, [3], 'the row for Blocked is written to Freshworks');
      await h.fromFresh();
      assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 3 });
      h.clear();

      h.edit({ statusMappings: rowsWith(BLOCKED_ROW, { jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, `${order}: no transition of the issue out of Blocked`);
      assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 3 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a creation default survives an unrelated edit: a pair created from an In Progress issue keeps ticket 2 and In Progress', async () => {
  for (const order of ORDERS) {
    const h = harness('In Progress');
    try {
      await h.create();
      assert.equal(h.s.ticket.status, 2, 'created with the creation default');
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 2 });
      h.clear();

      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, `${order}: Freshworks -> Jira does not move the issue to To Do, Jira -> Freshworks does not write 3`);
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 2 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a pair created from a Closed Freshworks ticket keeps ticket 5 and Jira Done after an unrelated edit, before any Jira -> Freshworks run', async () => {
  for (const order of ORDERS) {
    const h = harness();
    try {
      h.openTicket(5);
      await h.fromFresh();
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, 'the issue is created and moved to Done by the 2-5 fallback');
      assert.equal(h.link().metadata?.pendingPostCreate, undefined);
      h.clear();

      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, `${order}: Jira Done is not written back to the ticket as 4`);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a pair whose creation stopped at the initial transition and was resumed keeps its status after an unrelated edit', async () => {
  for (const order of ORDERS) {
    const h = harness();
    try {
      h.openTicket(5);
      h.failTransitions(1);
      await assert.rejects(h.fromFresh(), /Jira unavailable/);
      assert.equal(h.link().metadata?.pendingPostCreate, true, 'the saved link keeps the unfinished post-create step');
      assert.equal(h.s.issue.fields.status?.name, 'Open', 'the issue is still in its creation status');

      await h.fromFresh();
      assert.equal(h.link().metadata?.pendingPostCreate, undefined);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, 'the resumed run finished the transition');
      h.clear();

      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, order);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a no-op write does not cancel the replay of the other direction: both orders end Waiting / 6', async () => {
  // Jira In Progress / Freshworks 6 (no row), recorded as In Progress -> 3 and 6 -> none. Now In Progress maps to 6 (one way)
  // and Waiting <-> 6: Jira -> Freshworks may write 6 onto a ticket that has 6, and that write must not hide that the
  // rows now map 6 to Waiting.
  for (const order of ORDERS) {
    const h = await divergedPair();
    try {
      h.edit({ statusMappings: [DEFAULT_ROWS[0], { jiraStatus: 'In Progress', freshStatus: 6, direction: 'JIRA_TO_FRESH' }, { jiraStatus: 'Waiting', freshStatus: 6 }, DEFAULT_ROWS[2]] });
      await h.round(order);
      assert.deepEqual(h.state(), { jira: 'Waiting', fresh: 6 }, order);
      assert.deepEqual(h.transitions, ['Waiting'], `${order}: one transition`);
      assert.ok(h.statusWrites().freshStatuses.every(status => status === 6), `${order}: a Freshworks status write is the 6 the ticket has`);
      await assertSettled(h, order, order);
      assert.deepEqual(h.state(), { jira: 'Waiting', fresh: 6 }, order);
    } finally { h.s.db.close(); }
  }
});

// --- Two edits with a run of the pair between them (JFSHD-216) ---

/** Applies each edit with one round after it, and asserts the status writes of each round and that it settles. */
async function assertEdits(build: () => Promise<Harness>, steps: Array<{ rows: StatusMappingItem[]; transitions?: string[]; freshStatuses?: number[] }>, what: string): Promise<void> {
  for (const order of ORDERS) {
    const h = await build();
    try {
      for (const [index, { rows, transitions = [], freshStatuses = [] }] of steps.entries()) {
        h.clear();
        h.edit({ statusMappings: structuredClone(rows) });
        await h.round(order);
        assert.deepEqual(h.statusWrites(), { transitions, freshStatuses }, `${what}, ${order}, edit ${index + 1}`);
        await assertSettled(h, order, `${what}, ${order}, edit ${index + 1}`);
      }
      assert.deepEqual(h.s.db.getLogs(500).filter(entry => /left unchanged/.test(entry.message)), [], `${what}, ${order}: an edit that writes nothing logs no status entry`);
    } finally { h.s.db.close(); }
  }
}

test('rows removed and restored later (a rollback) do not overwrite statuses that differ on purpose', async () => {
  // Jira Done maps to 4 and the ticket is Closed (5); code 5 maps to Done. The settling run takes the unchanged-checksum branch.
  await assertEdits(closedPair, [{ rows: [DEFAULT_ROWS[0], DEFAULT_ROWS[1]] }, { rows: rowsWith(CLOSED_ROW) }], 'the rows of Done');
  await assertEdits(closedPair, [{ rows: [] }, { rows: rowsWith(CLOSED_ROW) }], 'all rows');

  // The other direction: Jira Blocked (3) next to a ticket in 3, which maps to In Progress.
  const blocked: StatusMappingItem = { jiraStatus: 'Blocked', freshStatus: 3, direction: 'JIRA_TO_FRESH' };
  await assertEdits(async () => {
    const h = await inProgressPair(rowsWith(blocked));
    h.setJira('Blocked');
    await h.fromJira();
    await h.fromFresh();
    assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 3 });
    return h;
  }, [{ rows: [DEFAULT_ROWS[0], DEFAULT_ROWS[2]] }, { rows: rowsWith(blocked) }], 'the rows of 3');
});

test('a row added after its status lost the earlier one is sent only when it gives another status', async () => {
  const without = [DEFAULT_ROWS[0], DEFAULT_ROWS[2]];
  await assertEdits(inProgressPair, [{ rows: without }, { rows: [...without, { jiraStatus: 'In Progress', freshStatus: 6 }], freshStatuses: [6] }], 'In Progress 3, no row, 6');
  await assertEdits(inProgressPair, [{ rows: without }, { rows: [...without, { jiraStatus: 'In Progress', freshStatus: 3 }] }], 'In Progress 3, no row, 3');
});

test('removing every row does not send the keyword guess or the 2-5 fallback to existing pairs', async () => {
  // Without rows, Blocked would be guessed as 2 and code 3 would fall back to In Progress.
  const rows: StatusMappingItem[] = [DEFAULT_ROWS[0], { jiraStatus: 'Blocked', freshStatus: 3 }];
  const build = async () => {
    const h = harness('To Do', rows);
    await h.create();
    h.setJira('Blocked');
    await h.fromJira();
    await h.fromFresh();
    assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 3 });
    return h;
  };
  await assertEdits(build, [{ rows: [] }, { rows }], 'all rows removed and restored');
});

test('a Resync without rows sends the guess or the fallback, and later rows are compared with that', async () => {
  const resync = { triggerSource: 'MANUAL' as const, forceFieldSync: true };
  for (const order of ORDERS) {
    // Jira -> Freshworks: Blocked (6) is guessed as 2 without rows; the restored row sends 6 again.
    const rows: StatusMappingItem[] = [DEFAULT_ROWS[0], { jiraStatus: 'Blocked', freshStatus: 6 }, DEFAULT_ROWS[2]];
    const h = harness('To Do', rows);
    try {
      await h.create();
      h.setJira('Blocked');
      await h.fromJira();
      await h.fromFresh();
      h.edit({ statusMappings: [] });
      await h.round(order);
      assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 6 }, order);
      await h.s.engine.handleJiraEvent({ integrationId: h.s.rule.id, issue: h.s.issue, ...resync });
      assert.deepEqual(h.state(), { jira: 'Blocked', fresh: 2 }, `${order}: the Resync writes the guess`);
      h.clear();
      h.edit({ statusMappings: rows });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [6] }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }

  // Freshworks -> Jira: 5 falls back to Done without rows. A row 5 -> Done added later is what was sent, a row 5 -> In Review is not.
  for (const [jiraStatusOfRow, transitions] of [['Done', []], ['In Review', ['In Review']]] as const) {
    const h = harness('To Do', [DEFAULT_ROWS[0]]);
    try {
      h.edit({ direction: 'FRESH_TO_JIRA' });
      h.openTicket(2);
      await h.fromFresh();
      h.setFresh(5);
      await h.fromFresh();
      h.edit({ statusMappings: [] });
      await h.fromFresh();
      await h.s.engine.handleFreshEvent({ integrationId: h.s.rule.id, ticket: { id: 42 }, ...resync });
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, 'the Resync writes the fallback');
      h.setJira('Blocked'); // On purpose, in Jira: the rule does not sync it.
      h.setFresh(5); // Touched, so the ticket is the newer side.
      h.clear();
      h.edit({ statusMappings: [DEFAULT_ROWS[0], { jiraStatus: jiraStatusOfRow, freshStatus: 5 }] });
      await h.fromFresh();
      assert.deepEqual(h.statusWrites(), { transitions: [...transitions], freshStatuses: [] }, `row 5 -> ${jiraStatusOfRow}`);
    } finally { h.s.db.close(); }
  }
});

test('a resumed creation status sent without a row is what a restored row is compared with', async () => {
  const closed: StatusMappingItem = { jiraStatus: 'Closed', freshStatus: 5 };
  for (const order of ORDERS) {
    const h = harness('To Do', rowsWith(closed));
    try {
      h.openTicket(5);
      h.failTransitions(1);
      await assert.rejects(h.fromFresh(), /Jira unavailable/);
      h.edit({ statusMappings: DEFAULT_ROWS });
      await h.fromFresh();
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, 'the retry applies the creation fallback');
      await h.fromJira();
      h.clear();
      h.edit({ statusMappings: rowsWith(closed) });
      await h.round(order);
      assert.deepEqual(h.transitions, ['Closed'], order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a mapping recorded under rows that were rolled back before this side ran does not let a later unrelated edit move the status', async () => {
  const before = rowsWith({ jiraStatus: 'In Review', freshStatus: 3, direction: 'JIRA_TO_FRESH' });
  const interim: StatusMappingItem[] = [DEFAULT_ROWS[0], { jiraStatus: 'In Progress', freshStatus: 3, direction: 'JIRA_TO_FRESH' }, DEFAULT_ROWS[2], { jiraStatus: 'In Review', freshStatus: 3 }];
  for (const order of ORDERS) {
    const h = harness('To Do', before);
    try {
      await h.create();
      await h.fromFresh();
      h.edit({ statusMappings: interim });
      h.setJira('In Review');
      await h.fromJira();
      assert.deepEqual(h.link().metadata?.freshSnapshot?.statusMapping, { of: 3, to: 'In Review' }, 'the write records the rows of the moment');
      h.clear();
      h.edit({ statusMappings: before });
      await h.round(order);
      assert.deepEqual(h.link().metadata?.freshSnapshot?.statusMapping, { of: 3, to: 'In Progress' });
      h.edit({ statusMappings: [...before, { jiraStatus: 'Blocked', freshStatus: 7 }] });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, order);
      assert.deepEqual(h.state(), { jira: 'In Review', fresh: 3 }, order);
    } finally { h.s.db.close(); }
  }
});

// --- Links saved before the mapping was recorded ---

/** The pair with `statusMapping` removed from both stored snapshots, as an earlier version saved it. */
async function legacyPair(): Promise<Harness> {
  const h = await inProgressPair();
  const link = h.link();
  assert.deepEqual(link.metadata?.jiraSnapshot?.statusMapping, { of: 'In Progress', to: 3 }, 'the real handlers record it');
  assert.deepEqual(link.metadata?.freshSnapshot?.statusMapping, { of: 3, to: 'In Progress' });
  delete link.metadata!.jiraSnapshot!.statusMapping;
  delete link.metadata!.freshSnapshot!.statusMapping;
  h.s.db.saveSyncLink(link);
  const stored = h.link().metadata!;
  assert.equal(stored.jiraSnapshot?.statusMapping, undefined);
  assert.equal(stored.freshSnapshot?.statusMapping, undefined);
  return h;
}

test('a legacy link: a run without a matrix edit writes nothing and records the mapping in the snapshot of its own direction', async () => {
  const h = await legacyPair();
  try {
    await h.fromJira();
    assert.deepEqual(h.statusWrites(), NOTHING);
    assert.deepEqual(h.link().metadata?.jiraSnapshot?.statusMapping, { of: 'In Progress', to: 3 });
    assert.equal(h.link().metadata?.freshSnapshot?.statusMapping, undefined, 'the Freshworks baseline waits for its own direction');

    await h.fromFresh();
    assert.deepEqual(h.statusWrites(), NOTHING);
    assert.deepEqual(h.link().metadata?.freshSnapshot?.statusMapping, { of: 3, to: 'In Progress' });
    assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 3 });
  } finally { h.s.db.close(); }
});

test('a legacy link: once both directions recorded the mapping, an unrelated edit writes nothing', async () => {
  for (const order of ORDERS) {
    const h = await legacyPair();
    try {
      await h.fromJira();
      await h.fromFresh();
      h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, order);
      assert.deepEqual(h.state(), { jira: 'In Progress', fresh: 3 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('a legacy link with an edit before any backfill keeps the earlier rule: the status is re-sent (documented fallback)', async () => {
  // Without a recorded mapping there is nothing to compare the edited rows with, so any edit re-sends the status as
  // it did before JFSHD-215. Each direction in its own scenario: a Jira -> Freshworks write would record the Freshworks mapping.
  const jiraSide = await legacyPair();
  try {
    jiraSide.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
    await jiraSide.fromJira();
    assert.deepEqual(jiraSide.statusWrites(), { transitions: [], freshStatuses: [3] });
  } finally { jiraSide.s.db.close(); }

  const freshSide = await legacyPair();
  try {
    freshSide.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
    await freshSide.fromFresh();
    assert.deepEqual(freshSide.statusWrites(), { transitions: ['In Progress'], freshStatuses: [] });
  } finally { freshSide.s.db.close(); }
});

test('the upgrade window: the API\'s initializeMappingSignatures records the mapping of a legacy link before the edit is saved', async () => {
  for (const order of ORDERS) {
    const h = await closedPair();
    try {
      const link = h.link();
      delete link.metadata!.jiraSnapshot!.statusMapping;
      delete link.metadata!.freshSnapshot!.statusMapping;
      h.s.db.saveSyncLink(link);
      assert.equal(h.link().metadata?.jiraSnapshot?.statusMapping, undefined);
      assert.equal(h.link().metadata?.freshSnapshot?.statusMapping, undefined);

      // What the API does with the stored rule before it saves an edit.
      h.s.engine.initializeMappingSignatures(h.s.rule.id);
      assert.deepEqual(h.link().metadata?.jiraSnapshot?.statusMapping, { of: 'Done', to: 4 });
      assert.deepEqual(h.link().metadata?.freshSnapshot?.statusMapping, { of: 5, to: 'Done' });

      h.edit({ statusMappings: rowsWith(CLOSED_ROW, { jiraStatus: 'Backlog', freshStatus: 2 }) });
      await h.round(order);
      assert.deepEqual(h.statusWrites(), NOTHING, order);
      assert.deepEqual(h.state(), { jira: 'Done', fresh: 5 }, order);
      await assertSettled(h, order, order);
    } finally { h.s.db.close(); }
  }
});

test('the upgrade window: a legacy link whose stored @status signature differs from the rule keeps no mapping and the earlier rule', async () => {
  // Its status replay is already pending, so recording the mapping now would hide it. Each direction in its own scenario:
  // a write of one direction records the mapping of the other side.
  for (const side of ['JIRA', 'FRESH'] as const) {
    const h = await closedPair();
    try {
      const link = h.link();
      delete link.metadata!.jiraSnapshot!.statusMapping;
      delete link.metadata!.freshSnapshot!.statusMapping;
      link.metadata!.jiraMappingSignatures = { ...link.metadata!.jiraMappingSignatures, '@status': 'x' };
      link.metadata!.freshMappingSignatures = { ...link.metadata!.freshMappingSignatures, '@status': 'x' };
      h.s.db.saveSyncLink(link);

      h.s.engine.initializeMappingSignatures(h.s.rule.id);
      const kept = h.link().metadata!;
      assert.equal(kept.jiraSnapshot?.statusMapping, undefined, 'no mapping recorded for a pending replay');
      assert.equal(kept.freshSnapshot?.statusMapping, undefined);
      assert.equal(kept.jiraMappingSignatures?.['@status'], 'x');
      assert.equal(kept.freshMappingSignatures?.['@status'], 'x');

      // The earlier rule: the status is re-sent (a Closed ticket becomes Resolved, or Jira is moved to Done again).
      if (side === 'JIRA') {
        await h.fromJira();
        assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [4] });
      } else {
        await h.fromFresh();
        assert.deepEqual(h.statusWrites(), { transitions: ['Done'], freshStatuses: [] });
      }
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

test('a Jira -> Freshworks run whose status rows changed but still map the status the same traces why the status is not sent again', async () => {
  const h = await inProgressPair();
  try {
    const { traces, sink } = collector();
    h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
    // A summary edit keeps the run from being a quiet one, whose DEBUG lines are dropped.
    h.s.issue.fields.summary = 'Edited in Jira';
    h.s.issue.fields.updated = '2026-03-01T00:00:00.000Z';
    await runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () => h.fromJira());
    assert.equal(traces.length, 1);
    const line = linesOf(traces[0]).find(l => l.msg.startsWith('Status rows changed, but they still map Jira status'));
    assert.ok(line, 'the DEBUG line is in the trace');
    assert.equal(line.level, 'DEBUG');
    assert.match(line.msg, /Freshworks status 3: the status is not sent again/);
    assert.deepEqual((line.data as any).recordedMapping, { of: 'In Progress', to: 3 });
    assert.deepEqual((line.data as any).currentMapping, { of: 'In Progress', to: 3 });
    assert.deepEqual(h.statusWrites().freshStatuses, [], 'the summary reached Freshworks, the status did not');
    assert.equal(h.s.ticket.subject, 'Edited in Jira');
  } finally { h.s.db.close(); }
});

test('a Freshworks -> Jira run whose status rows changed but still map the status the same traces why the status is not sent again', async () => {
  const h = await inProgressPair();
  try {
    const { traces, sink } = collector();
    h.edit({ statusMappings: rowsWith({ jiraStatus: 'Backlog', freshStatus: 2 }) });
    // A subject edit keeps the run from being a quiet one, whose DEBUG lines are dropped.
    h.s.ticket = { ...h.s.ticket, subject: 'Edited in Freshworks', updated_at: '2026-03-01T00:00:00.000Z' };
    await runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () => h.fromFresh());
    assert.equal(traces.length, 1);
    const line = linesOf(traces[0]).find(l => l.msg.startsWith('Status rows changed, but they still map Freshworks status'));
    assert.ok(line, 'the DEBUG line is in the trace');
    assert.equal(line.level, 'DEBUG');
    assert.match(line.msg, /Freshworks status 3 to Jira status "In Progress": the status is not sent again/);
    assert.deepEqual((line.data as any).recordedMapping, { of: 3, to: 'In Progress' });
    assert.deepEqual((line.data as any).currentMapping, { of: 3, to: 'In Progress' });
    assert.deepEqual(h.statusWrites().transitions, [], 'the subject reached Jira, the status did not');
    assert.equal(h.s.issue.fields.summary, 'Edited in Freshworks');
  } finally { h.s.db.close(); }
});
