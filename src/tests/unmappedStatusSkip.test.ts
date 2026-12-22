import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { isClosedLink, linkState } from '../services/sync/linkSnapshots.js';
import { explainFreshStatusToJira, explainJiraStatusToFresh, hasStatusRowsFor } from '../services/sync/statusPriorityMapping.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { addJiraConnection, addFreshConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { FreshTicket, IntegrationRule, StatusMappingItem, SyncLink, SyncLog } from '../types/index.js';

/**
 * A status without its own status row is left alone on an update (JFSHD-214, Project Pitfalls §30): a rule with rows for
 * a direction no longer guesses a Jira status from keywords (Jira → Freshworks) or from the 2-5 table (Freshworks → Jira).
 * Each skip is one SKIPPED log entry, written after the link is saved, and a Jira workflow that offers no transition into
 * the mapped status no longer fails the job. A creation keeps the guess.
 */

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

// --- 1. Units ---

test('hasStatusRowsFor: a row counts for every direction but the opposite one', () => {
  const both = ruleWith(DEFAULT_ROWS);
  const none = ruleWith([]);
  const toJira = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'FRESH_TO_JIRA' }]);
  const toFresh = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'JIRA_TO_FRESH' }]);
  assert.deepEqual([hasStatusRowsFor(both, 'JIRA_TO_FRESH'), hasStatusRowsFor(both, 'FRESH_TO_JIRA')], [true, true]);
  assert.deepEqual([hasStatusRowsFor(none, 'JIRA_TO_FRESH'), hasStatusRowsFor(none, 'FRESH_TO_JIRA')], [false, false]);
  assert.deepEqual([hasStatusRowsFor(toJira, 'JIRA_TO_FRESH'), hasStatusRowsFor(toJira, 'FRESH_TO_JIRA')], [false, true]);
  assert.deepEqual([hasStatusRowsFor(toFresh, 'JIRA_TO_FRESH'), hasStatusRowsFor(toFresh, 'FRESH_TO_JIRA')], [true, false]);
  const unset = { ...none, statusMappings: undefined } as unknown as IntegrationRule;
  assert.deepEqual([hasStatusRowsFor(unset, 'JIRA_TO_FRESH'), hasStatusRowsFor(unset, 'FRESH_TO_JIRA')], [false, false], 'a rule without a row list has none');
});

test('Jira -> Freshworks update: a rule with rows gives no status for a Jira status without a row', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(explainJiraStatusToFresh('Blocked', rule, false), { value: undefined, via: 'no status row' });
  // Not even the keywords that used to be guessed.
  assert.deepEqual(explainJiraStatusToFresh('In Review', rule, false), { value: undefined, via: 'no status row' });
  assert.deepEqual(explainJiraStatusToFresh('Resolved', rule, false), { value: undefined, via: 'no status row' });
  // Its own rows still map, without regard to case; the creation default is no row of its own status on an update.
  assert.deepEqual(explainJiraStatusToFresh('in progress', rule, false), { value: 3, via: 'status mapping #2' });
  assert.deepEqual(explainJiraStatusToFresh('To Do', rule, false), { value: 2, via: 'status mapping #1' });
  const defaultOfOther = ruleWith([{ jiraStatus: 'Backlog', freshStatus: 9, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4 }]);
  assert.deepEqual(explainJiraStatusToFresh('Waiting', defaultOfOther, false), { value: undefined, via: 'no status row' });
});

test('Jira -> Freshworks creation is unchanged: creation default, then the row, then the keyword guess', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(explainJiraStatusToFresh('Blocked', rule, true), { value: 2, via: 'creation default (status mapping #1)' });
  assert.deepEqual(explainJiraStatusToFresh('In Progress', rule, true), { value: 2, via: 'creation default (status mapping #1)' }, 'the default beats its own row');

  const noDefault = ruleWith([{ jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 4 }]);
  assert.deepEqual(explainJiraStatusToFresh('Done', noDefault, true), { value: 4, via: 'status mapping #2' });
  assert.deepEqual(explainJiraStatusToFresh('In Review', noDefault, true), { value: 3, via: 'heuristic ("review")' });
  assert.deepEqual(explainJiraStatusToFresh('Resolved', noDefault, true), { value: 4, via: 'heuristic ("resolved")' });
  assert.deepEqual(explainJiraStatusToFresh('Blocked', noDefault, true), { value: 2, via: 'fallback' });
});

test('Jira -> Freshworks update with only Freshworks -> Jira rows keeps the keyword guess', () => {
  const rule = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'FRESH_TO_JIRA' }]);
  assert.deepEqual(explainJiraStatusToFresh('In Review', rule, false), { value: 3, via: 'heuristic ("review")' });
  assert.deepEqual(explainJiraStatusToFresh('Waiting', rule, false), { value: 2, via: 'fallback' }, 'the row of the other direction is no row here');
  assert.deepEqual(explainJiraStatusToFresh('Blocked', ruleWith([]), false), { value: 2, via: 'fallback' }, 'and so does a rule without rows');
});

test('Freshworks -> Jira update: a rule with rows gives no status for a code without a row', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(explainFreshStatusToJira(5, rule), { value: undefined, via: 'no status row' }, 'an update is not a creation by default');
  assert.deepEqual(explainFreshStatusToJira(5, rule, false), { value: undefined, via: 'no status row' });
  assert.deepEqual(explainFreshStatusToJira(7, rule, false), { value: undefined, via: 'no status row' });
  assert.deepEqual(explainFreshStatusToJira(3, rule, false), { value: 'In Progress', via: 'status mapping #2' });
  // A row of the other direction is no row here.
  const toFreshOnly = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'JIRA_TO_FRESH' }, { jiraStatus: 'In Progress', freshStatus: 3 }]);
  assert.deepEqual(explainFreshStatusToJira(6, toFreshOnly, false), { value: undefined, via: 'no status row' });
});

test('Freshworks -> Jira creation (and its post-create resume) keeps the 2-5 fallback next to rows', () => {
  const rule = ruleWith(DEFAULT_ROWS);
  assert.deepEqual(explainFreshStatusToJira(5, rule, true), { value: 'Done', via: 'fallback' });
  assert.deepEqual(explainFreshStatusToJira(2, ruleWith([{ jiraStatus: 'Done', freshStatus: 4 }]), true), { value: 'To Do', via: 'fallback' });
  assert.deepEqual(explainFreshStatusToJira(3, rule, true), { value: 'In Progress', via: 'status mapping #2' }, 'a row still wins');
  assert.deepEqual(explainFreshStatusToJira(7, rule, true), { value: undefined, via: 'default switch' }, 'a code the table does not know');
});

test('Freshworks -> Jira update with only Jira -> Freshworks rows keeps the 2-5 fallback', () => {
  const rule = ruleWith([{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'JIRA_TO_FRESH' }]);
  assert.deepEqual(explainFreshStatusToJira(5, rule, false), { value: 'Done', via: 'fallback' });
  assert.deepEqual(explainFreshStatusToJira(2, rule, false), { value: 'To Do', via: 'fallback' });
  assert.deepEqual(explainFreshStatusToJira(5, ruleWith([]), false), { value: 'Done', via: 'fallback' }, 'and so does a rule without rows');
});

// --- Harness over the offline scenario (Jira → Freshworks and Freshworks → Jira with real handlers) ---

const CATEGORY: Record<string, string> = { 'To Do': 'new', Open: 'new', Done: 'done' };
const jiraStatus = (name: string) => ({ name, statusCategory: { key: CATEGORY[name] ?? 'indeterminate' } });

/** The scenario with a Jira whose transitions move the issue, and a record of every transition and Freshworks update. */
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
  const h = {
    s, transitions, puts,
    fromJira: (runId?: string) => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, runId }),
    fromFresh: (runId?: string) => s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: 42 }, triggerSource: 'POLLING', runId }),
    /** The next `count` Jira transitions fail with a 500 before they move the issue. */
    failTransitions: (count: number) => { failTransitions = count; },
    /** A ticket created in Freshworks with this status, not yet seen by Jira -> Freshworks. */
    openTicket: (status: number) => {
      s.ticket = { id: 42, type: 'Incident', group_id: 23, subject: 'Freshworks subject', description: '<p>Freshworks body</p>', status, priority: 2,
        category: 'Software', responder_id: null, updated_at: stamp() } as FreshTicket;
    },
    setJira: (name: string, summary?: string) => {
      s.issue.fields.status = jiraStatus(name);
      if (summary !== undefined) s.issue.fields.summary = summary;
      s.issue.fields.updated = stamp();
    },
    setFresh: (patch: { status?: number; subject?: string }) => { s.ticket = { ...s.ticket, ...patch, updated_at: stamp() }; },
    edit: (patch: Partial<IntegrationRule>) => s.db.saveIntegration({ ...s.db.getIntegration(s.rule.id)!, ...s.ids, ...patch }),
    link: (): SyncLink => s.db.getSyncLinksByIntegration(s.rule.id)[0],
    logs: (): SyncLog[] => s.db.getLogs(500),
    create: async () => { await h.fromJira(); assert.equal(s.ticket.id, 42, 'the first run creates the ticket'); },
    /** Every status write since `clear`: transitions and Freshworks updates that carry a status. */
    statusWrites: () => ({ transitions: [...transitions], freshStatuses: puts.filter(body => 'status' in body).map(body => body.status) }),
    clear: () => { transitions.length = 0; puts.length = 0; }
  };
  return h;
}
type Harness = ReturnType<typeof harness>;

/** The entries of a status left alone: not the "No field changes" entry a run without any write also leaves. */
const STATUS_SKIP = /left unchanged: |^No Jira transition to status /;
const skipped = (h: Harness, action: SyncLog['action']) => h.logs().filter(entry => entry.status === 'SKIPPED' && entry.action === action && STATUS_SKIP.test(entry.message));
const failed = (h: Harness) => h.logs().filter(entry => entry.status === 'FAILED');

/** A pair created from a To Do issue (ticket 2) with the default rows. */
async function linkedPair(rows: StatusMappingItem[] = DEFAULT_ROWS): Promise<Harness> {
  const h = harness('To Do', rows);
  await h.create();
  assert.equal(h.s.ticket.status, 2);
  h.clear();
  return h;
}

// --- 2. Jira -> Freshworks on a linked pair ---

test('J->F: a Jira status without a row is not written, the other fields are, one SKIPPED entry; a second run adds nothing', async () => {
  const h = await linkedPair();
  try {
    h.setJira('Blocked', 'Renamed in Jira');
    await h.fromJira();
    assert.equal(h.s.ticket.subject, 'Renamed in Jira', 'the subject reached Freshworks');
    assert.equal(h.s.ticket.status, 2, 'the ticket status is untouched');
    assert.equal(h.puts.length, 1);
    assert.equal(h.puts[0].subject, 'Renamed in Jira');
    assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [] });

    const entries = skipped(h, 'UPDATE_TICKET');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].message, 'Freshworks status of #42 left unchanged: Jira status "Blocked" of P-1 has no Jira → Freshworks row in the status matrix');
    assert.deepEqual([entries[0].jiraKey, entries[0].freshId], ['P-1', 42]);
    assert.deepEqual(failed(h), []);
    assert.equal(h.link().metadata?.jiraSnapshot?.status, 'Blocked', 'the baseline moves on, so the skip is not repeated');

    // A second run over the unchanged issue (a sweep) writes nothing and logs nothing.
    const before = h.logs().length;
    h.clear();
    await h.fromJira();
    assert.deepEqual(h.puts, []);
    assert.equal(h.logs().length, before, 'no new entry of any kind');
    assert.equal(skipped(h, 'UPDATE_TICKET').length, 1);
  } finally { h.s.db.close(); }
});

// --- 3. Freshworks -> Jira on a linked pair ---

test('F->J: a code without a row moves no Jira status, the summary is written, one SKIPPED entry; a second run adds nothing', async () => {
  const h = await linkedPair();
  try {
    h.setFresh({ status: 5, subject: 'Renamed in Freshworks' });
    await h.fromFresh();
    assert.equal(h.s.issue.fields.summary, 'Renamed in Freshworks', 'the summary reached Jira');
    assert.deepEqual(h.transitions, [], 'no transition');
    assert.equal(h.s.issue.fields.status?.name, 'To Do');

    const entries = skipped(h, 'UPDATE_ISSUE');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].message, 'Jira status of P-1 left unchanged: Freshworks status 5 of ticket #42 has no Freshworks → Jira row in the status matrix');
    assert.deepEqual([entries[0].jiraKey, entries[0].freshId], ['P-1', 42]);
    assert.deepEqual(failed(h), []);
    assert.equal(h.link().metadata?.freshSnapshot?.status, 5, 'the baseline moves on, so the skip is not repeated');

    const before = h.logs().length;
    const updates = h.s.jiraUpdates;
    await h.fromFresh();
    assert.deepEqual([h.transitions, h.s.jiraUpdates], [[], updates], 'a second run writes nothing');
    assert.equal(h.logs().length, before, 'no new entry of any kind');
  } finally { h.s.db.close(); }
});

// --- Handler fixture: a Jira workflow in memory, for transitions that are unavailable or stop part way ---

const CATEGORIES: Record<string, string> = { 'To Do': 'new', 'In Progress': 'indeterminate', Done: 'done' };
const status = (name: string) => ({ name, statusCategory: { key: CATEGORIES[name] ?? 'indeterminate' } });
const to = (name: string) => ({ id: name, name, statusCategory: { key: CATEGORIES[name] ?? 'indeterminate' } });
type Transition = { id: string; name: string; to: ReturnType<typeof to> };

/** A Jira workflow in memory: `workflow[status]` lists the transitions offered from that status; `fail(hop)` may throw before a transition. */
function fakeJira(workflow: Record<string, Transition[]>, start: string, opts: { fail?: (hop: number) => unknown; tick: () => string }) {
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject', description: null, status: status(start),
    priority: { name: 'Low' }, assignee: null, resolution: null, updated: opts.tick() } };
  const calls = { transitionIssue: [] as string[], legacy: [] as string[] };
  let hop = 0;
  const client: any = {
    getIssue: async () => structuredClone(issue),
    getTransitions: async () => (workflow[issue.fields.status.name] ?? []).map(t => structuredClone(t)),
    transitionIssue: async (_key: string, id: string) => {
      const failure = opts.fail?.(++hop);
      if (failure) throw failure;
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.id === id);
      if (!t) throw Object.assign(new Error('Transition not valid'), { response: { status: 400 } });
      calls.transitionIssue.push(id);
      issue.fields.status = status(t.to.name);
      issue.fields.updated = opts.tick();
    },
    transitionIssueToStatus: async (_key: string, name: string) => {
      calls.legacy.push(name);
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.to.name.toLowerCase() === name.toLowerCase());
      if (!t) return false;
      issue.fields.status = status(t.to.name);
      issue.fields.updated = opts.tick();
      return true;
    }
  };
  return { client, issue, calls };
}

/** Both transitions of the chain To Do → In Progress → Done. */
const CHAIN = (): Record<string, Transition[]> => ({
  'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
  'In Progress': [{ id: '21', name: 'Finish', to: to('Done') }, { id: '22', name: 'Stop', to: to('To Do') }],
  Done: [{ id: '31', name: 'Reopen', to: to('To Do') }]
});
/** A workflow with no way into Done. */
const NO_DONE = (): Record<string, Transition[]> => ({
  'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
  'In Progress': [{ id: '22', name: 'Stop', to: to('To Do') }]
});
const DONE_PATH = [{ jiraStatus: 'Done', via: ['In Progress'] }];

/** An alert service that counts the failure alerts it is asked to send. */
const alertSpy = () => { const spy = { sent: 0, sendFailureAlert: async () => { spy.sent++; return true; } }; return spy; };

function handlerFixture(t: TestContext, o: { workflow: Record<string, Transition[]>; start?: string; ticketStatus?: number; linked?: boolean; rows?: StatusMappingItem[];
  paths?: IntegrationRule['jiraTransitionPaths']; fail?: (hop: number) => unknown; ruleOver?: Partial<IntegrationRule> }) {
  const start = o.start ?? 'To Do';
  const ticketStatus = o.ticketStatus ?? 2;
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, { id: 'rule', name: 'Unmapped', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], statusMappings: structuredClone(o.rows ?? DEFAULT_ROWS),
    priorityMappings: [{ jiraPriority: 'Low', freshPriority: 1 }], userSync: { autoMapByEmail: false, userMappings: [] },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
    jiraTransitionPaths: o.paths ?? [], ...o.ruleOver } as any);
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  const jira = fakeJira(o.workflow, start, { tick, fail: o.fail });
  const ticket: any = { id: 1, subject: 'subject', description: '', status: ticketStatus, priority: 1, responder_id: null, custom_fields: {}, updated_at: tick() };
  if (o.linked !== false) {
    db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
      metadata: {
        jiraSnapshot: { summary: 'subject', description: '', status: start, statusCategory: CATEGORIES[start], priority: 'Low', customFields: {} },
        freshSnapshot: { summary: 'subject', description: '', status: ticketStatus, priority: 1, assignee: null, customFields: {} }
      } } as any);
  }
  jira.client.validateFieldsAgainstEditMeta = async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] });
  jira.client.updateIssue = async (_: string, fields: any) => { Object.assign(jira.issue.fields, structuredClone(fields), { updated: tick() }); };
  jira.client.createIssue = async () => ({ id: '1', key: 'P-1' });
  jira.client.findCreationMarker = async () => [];
  jira.client.createRemoteLink = async () => null;
  const freshWrites: any[] = [];
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    getTicketUrl: (id: number) => `https://fresh.invalid/${id}`,
    getRemoteLinkBranding: () => ({ applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' }),
    updateTicket: async (_: number, payload: any) => {
      freshWrites.push(structuredClone(payload));
      const { customFields, responderId: _responderId, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest), { updated_at: tick() });
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...structuredClone(customFields) };
      return structuredClone(ticket);
    }
  };
  const alerts = alertSpy();
  const engine: any = new SyncEngine(db, alerts as any);
  engine.getClients = () => ({ jiraClient: jira.client, freshClient: fresh, ...ids });
  const poll = (side: 'jira' | 'fresh', runId?: string) => side === 'jira'
    ? engine.handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'POLLING', runId })
    : engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'POLLING', runId });
  const stored = (): SyncLink => db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!;
  const editFresh = (patch: { status?: number; subject?: string }) => Object.assign(ticket, patch, { updated_at: tick() });
  const logs = (): SyncLog[] => db.getLogs(500);
  const editJira = (patch: { status?: string; summary?: string }) => Object.assign(jira.issue.fields, {
    ...(patch.status ? { status: status(patch.status) } : {}), ...(patch.summary ? { summary: patch.summary } : {}), updated: tick() });
  return { db, engine, jira, fresh, ticket, freshWrites, alerts, poll, stored, editFresh, editJira, logs, transitions: () => jira.calls.transitionIssue.length + jira.calls.legacy.length };
}

const entries = (f: { logs: () => SyncLog[] }, logStatus: SyncLog['status'], action?: SyncLog['action']) =>
  f.logs().filter(entry => entry.status === logStatus && (action === undefined || entry.action === action) && (logStatus !== 'SKIPPED' || STATUS_SKIP.test(entry.message)));

/** The browser matcher of src/web/errorHints.ts, built in memory (a test of the stored text, not of the dashboard bundle). */
async function loadErrorHint(): Promise<(text: string) => { code: string } | null> {
  const { webBuildOptions } = await import(pathToFileURL(path.resolve('scripts/build-web.mjs')).href);
  const code = buildSync({ ...webBuildOptions, entryPoints: ['src/web/errorHints.ts'], globalName: '__webModule', write: false, logLevel: 'silent' }).outputFiles![0].text;
  const context = vm.createContext({});
  vm.runInContext(code, context);
  return (context as any).__webModule.errorHint;
}

// --- 4. Freshworks -> Jira: no transition into the mapped status on an update ---

test('F->J: no Jira transition into the mapped status no longer fails the update: other fields written, baseline advanced, one SKIPPED entry', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE() });
  f.editFresh({ status: 4, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh'), true, 'the handler resolves');
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks', 'the summary reached Jira');
  assert.equal(f.jira.issue.fields.status.name, 'To Do');
  assert.deepEqual(f.jira.calls.legacy, ['Done'], 'one attempt');

  const skips = entries(f, 'SKIPPED', 'UPDATE_ISSUE');
  assert.equal(skips.length, 1);
  assert.equal(skips[0].message, 'No Jira transition to status Done for P-1; the Jira status stays "To Do" (Freshworks ticket #1 status 4)');
  assert.ok(skips[0].message.startsWith('No Jira transition to status Done for'));
  assert.ok(skips[0].message.includes('the Jira status stays "'));
  assert.deepEqual(entries(f, 'FAILED'), []);
  assert.equal(f.alerts.sent, 0, 'no failure alert');
  assert.equal(f.stored().metadata!.freshSnapshot!.status, 4, 'the Freshworks baseline advanced');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined, 'nothing is held for a retry that cannot succeed');
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'To Do', 'Jira keeps the status it has');

  // The next run has nothing to do.
  const before = f.logs().length;
  assert.equal(await f.poll('fresh'), true);
  assert.deepEqual(f.jira.calls.legacy, ['Done'], 'no second attempt');
  assert.equal(f.logs().length, before, 'no new entry of any kind');

  // The stored text is still recognised by the dashboard hint.
  const errorHint = await loadErrorHint();
  assert.equal(errorHint(skips[0].message)?.code, 'JIRA_TRANSITION_UNAVAILABLE');
});

// --- 5. A path that stops part way on an update ---

test('F->J: a path stopped part way on an update records the reached status, sets no pending flag, one SKIPPED entry, no echo', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), paths: DONE_PATH });
  f.editFresh({ status: 4 });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'the first hop was made');
  assert.deepEqual(f.jira.calls.transitionIssue, ['11']);

  const link = f.stored();
  assert.deepEqual([link.metadata!.jiraSnapshot!.status, link.metadata!.jiraSnapshot!.statusCategory], ['In Progress', 'indeterminate'], 'the readback of the reached status');
  assert.equal(link.metadata!.pendingJiraTransition, undefined);
  assert.equal(link.metadata!.freshSnapshot!.status, 4);

  const skips = entries(f, 'SKIPPED', 'UPDATE_ISSUE');
  assert.equal(skips.length, 1);
  assert.ok(skips[0].message.startsWith('No Jira transition to status Done for P-1'), skips[0].message);
  assert.ok(skips[0].message.includes('stopped at'), skips[0].message);
  assert.ok(skips[0].message.endsWith('; the Jira status stays "In Progress" (Freshworks ticket #1 status 4)'), skips[0].message);
  assert.deepEqual(entries(f, 'FAILED'), []);
  assert.equal(f.alerts.sent, 0);

  // Jira -> Freshworks does not copy the intermediate status back.
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [], 'no echo of In Progress to Freshworks');
  assert.equal(f.ticket.status, 4);
  // Freshworks -> Jira attempts nothing, and logs nothing.
  const [hops, before] = [f.transitions(), f.logs().length];
  await f.poll('fresh');
  assert.equal(f.transitions(), hops, 'no transition attempted');
  assert.equal(f.logs().length, before, 'no new entry');
});

// --- 6. The resume of a pendingJiraTransition finds no transition ---

test('F->J: a pending transition whose resume finds no transition into the target is dropped with one SKIPPED entry', async t => {
  let failing = true;
  const workflow = CHAIN();
  const f = handlerFixture(t, { workflow, paths: DONE_PATH,
    fail: hop => failing && hop === 2 ? Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } }) : undefined });
  f.editFresh({ status: 4 });
  // Any other error after a hop keeps the old behaviour: the flag is set and the error thrown.
  await assert.rejects(f.poll('fresh'), /status code 400/);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'In Progress');
  assert.equal(entries(f, 'SKIPPED', 'UPDATE_ISSUE').length, 0, 'a failed run does not log the skip');
  const failures = entries(f, 'FAILED').length;
  assert.ok(failures >= 1, 'the failed run is logged as FAILED');
  const alerts = f.alerts.sent;

  // The workflow changed: In Progress no longer leads to Done.
  failing = false;
  workflow['In Progress'] = [{ id: '22', name: 'Stop', to: to('To Do') }];
  assert.equal(await f.poll('fresh'), true, 'the resume resolves');
  const link = f.stored();
  assert.equal(link.metadata!.pendingJiraTransition, undefined, 'the flag is cleared');
  assert.equal(link.metadata!.jiraSnapshot!.status, 'In Progress', 'the target is not recorded as the Jira status');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  const skips = entries(f, 'SKIPPED', 'UPDATE_ISSUE');
  assert.equal(skips.length, 1);
  assert.equal(skips[0].message, 'No Jira transition to status Done for P-1; the Jira status stays "In Progress" (Freshworks ticket #1 status 4)');
  assert.equal(entries(f, 'FAILED').length, failures, 'no further failure');
  assert.equal(f.alerts.sent, alerts);

  // The first Jira -> Freshworks run of this hand-built link only refreshes its baseline; after it, nothing is left to do.
  await f.poll('jira');
  const before = f.logs().length;
  await f.poll('fresh');
  await f.poll('jira');
  assert.equal(f.logs().length, before, 'nothing more to do');
  assert.deepEqual(f.freshWrites, []);
});

// --- 7. Creations keep creation semantics ---

test('F->J creation from a ticket in 5 with the default rows still tries the initial transition to Done (2-5 fallback)', async t => {
  const f = handlerFixture(t, { workflow: { 'To Do': [{ id: '31', name: 'Finish', to: to('Done') }] }, linked: false, ticketStatus: 5 });
  assert.equal(await f.poll('fresh'), true);
  assert.deepEqual(f.jira.calls.legacy, ['Done'], 'the initial status is Done although code 5 has no row');
  assert.equal(f.jira.issue.fields.status.name, 'Done');
  const link = f.stored();
  assert.equal(link.metadata!.jiraSnapshot!.status, 'Done');
  assert.equal(link.metadata!.pendingPostCreate, undefined);
  assert.deepEqual(entries(f, 'FAILED'), []);
  assert.equal(entries(f, 'SKIPPED').length, 0);

  // The same code is left alone on the next update.
  f.editFresh({ subject: 'Renamed in Freshworks' });
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks');
  assert.deepEqual(f.jira.calls.legacy, ['Done'], 'no further transition');
});

test('J->F creation from a Jira status without a row and without a creation default takes the keyword guess (2)', async () => {
  const h = harness('Blocked', [{ jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 4 }]);
  try {
    await h.create();
    assert.equal(h.s.posts.length, 1);
    assert.equal(h.s.posts[0].status, 2, 'created with the guess for Blocked, not without a status');
    assert.equal(h.s.ticket.status, 2);
    assert.deepEqual(failed(h), []);
    // The next run over the same issue neither writes the status nor logs a skip: the status did not change.
    h.clear();
    await h.fromJira();
    assert.deepEqual(h.puts, []);
    assert.equal(skipped(h, 'UPDATE_TICKET').length, 0);
  } finally { h.s.db.close(); }
});

// --- 8. The closed sweep ---

test('a diverged pair (ticket 5 without a row, Jira In Progress) stays active, and a sweep of both directions writes nothing and logs nothing', async t => {
  const f = handlerFixture(t, { workflow: CHAIN(), start: 'In Progress', ticketStatus: 3 });
  f.editFresh({ status: 5 });
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'no row for 5: Jira is left alone');
  assert.equal(entries(f, 'SKIPPED', 'UPDATE_ISSUE').length, 1);
  const link = f.stored();
  assert.equal(link.metadata!.freshSnapshot!.status, 5);
  assert.equal(isClosedLink(link, false, []), false, 'not a closed link');
  assert.equal(linkState(link), 'ACTIVE');

  await f.poll('jira'); // the first Jira -> Freshworks run of this hand-built link only refreshes its baseline
  const before = f.logs().length;
  const transitions = f.transitions();
  for (let round = 0; round < 2; round++) { await f.poll('jira'); await f.poll('fresh'); }
  assert.equal(f.transitions(), transitions);
  assert.deepEqual(f.freshWrites, []);
  assert.equal(f.logs().length, before, 'a sweep adds no entry');
  assert.equal(isClosedLink(f.stored(), false, []), false);
});

// --- 9. Rule preview ---

const previewRuleOver = (over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }, { jiraStatus: 'In Progress', freshStatus: 3 }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Low', freshPriority: 1 }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, createdAt: '', updatedAt: '', ...over
});

/** A client whose reads come from `reads`; any other method is a write and throws. */
function readOnlyClient(reads: Record<string, (...args: any[]) => any>): any {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in reads) return reads[prop];
      return () => { throw new Error(`Preview attempted a write: ${prop}`); };
    }
  });
}

function previewFixture(t: TestContext, remote: { issue: any; ticket: any }) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, previewRuleOver(), { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) });
  const integration = db.getIntegration('i')!;
  const jiraClient = readOnlyClient({ getIssue: async () => remote.issue, matchesIssueJql: async () => true, getEditMeta: async () => ({}), getCreateFieldMeta: async () => undefined, getComments: async () => [] });
  const freshClient = readOnlyClient({ getTicket: async () => remote.ticket, getConversations: async () => [], getTimedDateFields: async () => new Set(['due']) });
  db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, ...ids } as any);
  return (input: { jiraKey?: string; freshTicketId?: number }) => previewRule(db, { jiraClient, freshClient, ...ids }, integration, input);
}

const issueIn = (name: string): any => ({ id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Printer broken',
  description: null, assignee: null, status: { name }, priority: { name: 'High' } } });
const ticketIn = (statusCode: number): any => ({ id: 5, subject: 'VPN down', description: '<p>cannot connect</p>', status: statusCode, priority: 3, responder_id: null, type: 'Incident' });

test('preview of a linked pair: an unmapped status is a reason, not a status row', async t => {
  const run = previewFixture(t, { issue: issueIn('Blocked'), ticket: ticketIn(6) });
  const fromJira = await run({ jiraKey: 'P-1' });
  assert.equal(fromJira.action, 'UPDATE');
  assert.equal(fromJira.fields.some(f => f.field === 'status'), false, 'J->F: no status row');
  const jiraReason = fromJira.reasons.find(reason => reason.startsWith('Not written: status (Jira status "'));
  assert.ok(jiraReason, JSON.stringify(fromJira.reasons));
  assert.ok(jiraReason.includes('"Blocked"'));

  const fromFresh = await run({ freshTicketId: 5 });
  assert.equal(fromFresh.action, 'UPDATE');
  assert.equal(fromFresh.fields.some(f => f.field === 'status'), false, 'F->J: no status row');
  const freshReason = fromFresh.reasons.find(reason => reason.startsWith('Not written: status (Freshworks status '));
  assert.ok(freshReason, JSON.stringify(fromFresh.reasons));
  assert.ok(freshReason.startsWith('Not written: status (Freshworks status 6 '));

  // A status with a row keeps its row and gets no reason.
  const mapped = await previewFixture(t, { issue: issueIn('In Progress'), ticket: ticketIn(3) })({ jiraKey: 'P-1' });
  assert.equal(mapped.fields.find(f => f.field === 'status')?.proposed, 3);
  assert.equal(mapped.reasons.some(reason => reason.startsWith('Not written: status')), false);
});

// --- 10. JFSHD-215 with JFSHD-214: deleting a row ---

test('deleting the row of the pairs\' status re-runs J->F with no mapping: no Freshworks status write, one SKIPPED entry', async () => {
  const h = await linkedPair();
  try {
    h.setJira('In Progress');
    await h.fromJira();
    await h.fromFresh();
    assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['In Progress', 3]);
    assert.deepEqual(h.link().metadata?.jiraSnapshot?.statusMapping, { of: 'In Progress', to: 3 });
    h.clear();
    const before = h.logs().length;

    h.edit({ statusMappings: [DEFAULT_ROWS[0], DEFAULT_ROWS[2]] });
    await h.fromJira();
    assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [] }, 'no Freshworks status write');
    assert.equal(h.s.ticket.status, 3, 'the ticket keeps 3');
    const entries = skipped(h, 'UPDATE_TICKET');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].message, 'Freshworks status of #42 left unchanged: Jira status "In Progress" of P-1 has no Jira → Freshworks row in the status matrix');
    assert.deepEqual(failed(h), []);
    assert.deepEqual(h.link().metadata?.jiraSnapshot?.statusMapping, { of: 'In Progress', to: null }, 'the baseline records that there is no mapping now');

    // The skip is not repeated by the next runs of either direction.
    const afterFirst = h.logs().length;
    assert.ok(afterFirst >= before);
    await h.fromJira();
    assert.equal(skipped(h, 'UPDATE_TICKET').length, 1, 'J->F: one entry only');
    assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [] });

    // The row was bidirectional: the other direction maps code 3 to nothing now, too. It moves no Jira status, logs its own entry once.
    await h.fromFresh();
    await h.fromFresh();
    const fromFresh = skipped(h, 'UPDATE_ISSUE');
    assert.equal(fromFresh.length, 1);
    assert.equal(fromFresh[0].message, 'Jira status of P-1 left unchanged: Freshworks status 3 of ticket #42 has no Freshworks → Jira row in the status matrix');
    assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [] });
    assert.equal(h.s.issue.fields.status?.name, 'In Progress');
    assert.deepEqual(failed(h), []);
  } finally { h.s.db.close(); }
});

// --- Review follow-ups (JFSHD-214) ---

const statusSkips = (logs: SyncLog[]) => logs.filter(entry => entry.status === 'SKIPPED' && STATUS_SKIP.test(entry.message));

// A. The post-create resume of this run already applied the creation's status.

test('post-create resume of a ticket in 5 (default rows): Jira moves to Done and the run logs no "left unchanged" entry', async () => {
  const h = harness();
  try {
    h.openTicket(5);
    h.failTransitions(1);
    await assert.rejects(h.fromFresh(), /Jira unavailable/);
    assert.equal(h.link().metadata?.pendingPostCreate, true);
    const failures = failed(h).length;

    await h.fromFresh();
    assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['Done', 5], 'the resume applied the creation status of 5 (fallback)');
    assert.equal(h.link().metadata?.pendingPostCreate, undefined);
    assert.equal(h.link().metadata?.jiraSnapshot?.status, 'Done');
    assert.deepEqual(statusSkips(h.logs()), [], 'no false "left unchanged" entry');
    assert.equal(failed(h).length, failures, 'the retry does not fail');
  } finally { h.s.db.close(); }
});

test('post-create resume when the ticket moved 3 -> 5 before the retry: Jira ends in Done, no "left unchanged" entry', async () => {
  const h = harness();
  try {
    h.openTicket(3);
    h.failTransitions(1);
    await assert.rejects(h.fromFresh(), /Jira unavailable/);
    assert.equal(h.link().metadata?.pendingPostCreate, true);
    assert.equal(h.link().metadata?.freshSnapshot?.status, 3, 'the baseline holds the status of the creation');

    h.setFresh({ status: 5 });
    await h.fromFresh();
    assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['Done', 5]);
    assert.equal(h.link().metadata?.pendingPostCreate, undefined);
    assert.deepEqual(statusSkips(h.logs()), [], 'the status changed for the run, but the resume applied it');
    assert.deepEqual(h.transitions, ['Done'], 'one transition: the resume, not a second one from the update block');
  } finally { h.s.db.close(); }
});

// B. Only the status rows' decision is logged.

test('a rule without status rows: a code without a table entry (6) moves no Jira status and logs no status entry', async t => {
  const f = handlerFixture(t, { workflow: CHAIN(), rows: [] });
  f.editFresh({ status: 6, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks');
  assert.equal(f.transitions(), 0, 'no transition');
  assert.equal(f.jira.issue.fields.status.name, 'To Do');
  assert.deepEqual(statusSkips(f.logs()), [], 'no row decided it, so no entry');
  assert.equal(f.logs().some(entry => entry.message.includes('left unchanged')), false);
  assert.deepEqual(entries(f, 'FAILED'), []);
});

test('a JIRA_TO_FRESH-only status <-> status field mapping next to default rows: a ticket status change logs no "left unchanged" entry', async t => {
  const f = handlerFixture(t, { workflow: CHAIN(),
    ruleOver: { fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'JIRA_TO_FRESH' }] } as any });
  f.editFresh({ status: 5, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks');
  assert.equal(f.transitions(), 0, 'the status pair owns the status: no row, no fallback, no transition');
  assert.deepEqual(statusSkips(f.logs()), [], 'a field mapping, not the rows, gave no status');
  assert.equal(f.logs().some(entry => entry.message.includes('left unchanged')), false);
  assert.deepEqual(entries(f, 'FAILED'), []);
});

// C. A path that stopped part way is recorded as completed for the Jira -> Freshworks mirrors of the status.

test('a one-way Jira status -> Freshworks custom field mirror gets the status a path stopped at, once', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), paths: DONE_PATH,
    ruleOver: { fieldMappings: [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' }] } as any });
  await f.poll('jira');
  const warmUp = f.freshWrites.length;

  f.editFresh({ status: 4 });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'the path stopped at In Progress');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  assert.equal(entries(f, 'SKIPPED', 'UPDATE_ISSUE').length, 1);
  assert.equal(f.freshWrites.length, warmUp, 'Freshworks -> Jira writes nothing to Freshworks');

  await f.poll('jira');
  assert.deepEqual(f.freshWrites.slice(warmUp), [{ customFields: { cf_jira_status: 'In Progress' } }], 'the mirror gets the reached status once');
  assert.equal(f.ticket.custom_fields.cf_jira_status, 'In Progress');
  assert.equal(f.ticket.status, 4, 'the ticket status is not touched');

  // The Freshworks run that sees the mirror write only refreshes its baseline (one "No field changes" entry); after it, nothing.
  await f.poll('fresh');
  await f.poll('jira');
  const [writes, transitions, logs] = [f.freshWrites.length, f.transitions(), f.logs().length];
  for (let round = 0; round < 2; round++) { await f.poll('fresh'); await f.poll('jira'); }
  assert.deepEqual([f.freshWrites.length, f.transitions(), f.logs().length], [writes, transitions, logs], 'then no further write, transition or entry');
});

// D. An explicit creation-recovery resume finishes the creation with creation semantics.

test('an explicit creation-recovery resume of a ticket in 5 with default rows moves Jira to Done', async t => {
  const f = handlerFixture(t, { workflow: { 'To Do': [{ id: '31', name: 'Finish', to: to('Done') }] }, linked: false, ticketStatus: 5 });
  // A creation whose response was lost and that was recovered: the issue exists, its initial status is still to be applied, and
  // the pair waits for an operator's review (the snapshot of the intent is gone).
  f.db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
    metadata: { pendingCreationRecovery: 'FRESH_TO_JIRA', creationRecoveryNeedsReview: true, pendingPostCreate: true } } as any);
  assert.equal(await f.engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'MANUAL', resumeCreationRecovery: true, resumeCreationRecoveryLinkId: 'link' }), true);
  assert.equal(f.jira.issue.fields.status.name, 'Done', 'code 5 has no row, the creation fallback applies');
  const link = f.stored();
  assert.equal(link.metadata!.pendingPostCreate, undefined);
  assert.equal(link.metadata!.creationRecoveryNeedsReview, undefined);
  assert.equal(link.metadata!.jiraSnapshot!.status, 'Done');
  assert.deepEqual(statusSkips(f.logs()), []);
  assert.deepEqual(entries(f, 'FAILED'), []);
});

// E. The status entry is the headline of the run.

test('F->J: the headline of a run whose transition was unavailable is the SKIPPED transition entry, and it carries the error hint', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE() });
  f.editFresh({ status: 4, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh', 'run-fresh'), true);
  assert.equal(entries(f, 'SUCCESS', 'UPDATE_ISSUE').length, 1, 'the run also has its own update entry');
  const run = f.db.getLogRun('run-fresh')!;
  assert.equal(run.message, 'No Jira transition to status Done for P-1; the Jira status stays "To Do" (Freshworks ticket #1 status 4)');
  assert.equal(run.entries.find(entry => entry.action === 'UPDATE_ISSUE')?.status, 'SKIPPED', 'it comes first');
  const errorHint = await loadErrorHint();
  assert.equal(errorHint(run.message)?.code, 'JIRA_TRANSITION_UNAVAILABLE');
});

test('F->J: the headline of a run whose code has no row is the "left unchanged" entry', async t => {
  const f = handlerFixture(t, { workflow: CHAIN() });
  f.editFresh({ status: 5, subject: 'Renamed in Freshworks' });
  await f.poll('fresh', 'run-fresh');
  assert.equal(f.db.getLogRun('run-fresh')!.message, 'Jira status of P-1 left unchanged: Freshworks status 5 of ticket #1 has no Freshworks → Jira row in the status matrix');
});

test('J->F: the headline of a run whose Jira status has no row is the "Freshworks status of #… left unchanged" entry', async () => {
  const h = await linkedPair();
  try {
    h.setJira('Blocked', 'Renamed in Jira');
    await h.fromJira('run-jira');
    const run = h.s.db.getLogRun('run-jira')!;
    assert.equal(run.message, 'Freshworks status of #42 left unchanged: Jira status "Blocked" of P-1 has no Jira → Freshworks row in the status matrix');
    assert.equal(run.entries.some(entry => entry.status === 'SUCCESS' && entry.action === 'UPDATE_TICKET'), true, 'the update entry follows it');
  } finally { h.s.db.close(); }
});

// Review gaps: creation semantics of the resume, and runs that fail after the status was decided.

test('post-create resume as a handler: a ticket in 5, the first initial transition fails with a 503, the retry resumes into Done', async t => {
  let failing = true;
  const f = handlerFixture(t, { workflow: CHAIN(), paths: DONE_PATH, linked: false, ticketStatus: 5, fail: hop => failing && hop === 1 ? unavailable503() : undefined });
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  const created = f.stored();
  assert.equal(created.metadata!.pendingPostCreate, true);
  assert.equal(f.jira.issue.fields.status.name, 'To Do');

  failing = false;
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'Done', 'code 5 has no row: the creation fallback of the resume applies');
  const link = f.stored();
  assert.equal(link.metadata!.pendingPostCreate, undefined);
  assert.equal(link.metadata!.jiraSnapshot!.status, 'Done');
  assert.deepEqual(statusSkips(f.logs()), []);
  const [transitions, logs] = [f.transitions(), f.logs().length];
  await f.poll('fresh');
  assert.deepEqual([f.transitions(), f.logs().length], [transitions, logs], 'the next run has nothing to do');
});

function unavailable503() { return Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }); }

test('F->J: a path stopped part way and then the field update fails (400): no pending flag, the reached status recorded, the skip logged once after the retry', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), paths: DONE_PATH });
  const updateIssue = f.jira.client.updateIssue;
  let failing = true;
  f.jira.client.updateIssue = async (...args: any[]) => {
    if (failing) throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } });
    return updateIssue(...args);
  };
  f.editFresh({ status: 4, subject: 'Renamed in Freshworks' });
  await assert.rejects(f.poll('fresh'), /status code 400/);
  const failedRun = f.stored();
  assert.equal(failedRun.metadata!.pendingJiraTransition, undefined, 'a path with no way on is not retried');
  assert.equal(failedRun.metadata!.jiraSnapshot!.status, 'In Progress', 'the reached status is recorded');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  assert.deepEqual(statusSkips(f.logs()), [], 'the failed run logs no status entry');
  assert.ok(entries(f, 'FAILED').length >= 1);
  assert.equal(failedRun.metadata!.freshSnapshot!.status, 2, 'the Freshworks baseline did not advance');

  failing = false;
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks');
  const skips = statusSkips(f.logs());
  assert.equal(skips.length, 1, 'exactly one entry, from the run that saved the link');
  assert.equal(skips[0].message, 'No Jira transition to status Done for P-1; the Jira status stays "In Progress" (Freshworks ticket #1 status 4)');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  assert.equal(f.stored().metadata!.freshSnapshot!.status, 4);
  const logs = f.logs().length;
  await f.poll('fresh');
  assert.equal(f.logs().length, logs, 'and none after that');
});

test('J->F: the Freshworks update fails once: no status entry in the failed run, one after the retry', async t => {
  const f = handlerFixture(t, { workflow: CHAIN() });
  await f.poll('jira'); // the first Jira -> Freshworks run of this hand-built link only refreshes its baseline
  const updateTicket = f.fresh.updateTicket;
  let failing = true;
  f.fresh.updateTicket = async (...args: any[]) => {
    if (failing) throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });
    return updateTicket(...args);
  };
  f.editJira({ status: 'Blocked', summary: 'Renamed in Jira' });
  await assert.rejects(f.poll('jira'), /Service Unavailable/);
  assert.deepEqual(statusSkips(f.logs()), [], 'the failed run logs no status entry');
  assert.ok(entries(f, 'FAILED').length >= 1);
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'To Do', 'the Jira baseline did not advance');

  failing = false;
  assert.equal(await f.poll('jira'), true);
  assert.equal(f.ticket.subject, 'Renamed in Jira');
  assert.equal(f.ticket.status, 2);
  const skips = statusSkips(f.logs());
  assert.equal(skips.length, 1);
  assert.equal(skips[0].message, 'Freshworks status of #1 left unchanged: Jira status "Blocked" of P-1 has no Jira → Freshworks row in the status matrix');
  const logs = f.logs().length;
  await f.poll('jira');
  assert.equal(f.logs().length, logs);
});

// --- A status left unsynced on purpose is not overwritten by a forced write of the other side (unsyncedStatus) ---

/** The Jira workflow of these tests: Done is not reachable from In Progress, and Blocked leads back to To Do and In Progress. */
const BLOCKABLE = (): Record<string, Transition[]> => ({
  'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
  'In Progress': [{ id: '22', name: 'Stop', to: to('To Do') }, { id: '23', name: 'Block', to: to('Blocked') }],
  Blocked: [{ id: '41', name: 'Back', to: to('To Do') }, { id: '42', name: 'Unblock', to: to('In Progress') }]
});

/** Jira In Progress and ticket 3, in step; the ticket then closes (5, no row) and its subject changes: F->J skips the status. */
async function closedWithSkip(t: TestContext, ruleOver: Partial<IntegrationRule> = {}) {
  const f = handlerFixture(t, { workflow: BLOCKABLE(), start: 'In Progress', ticketStatus: 3, ruleOver });
  await f.poll('jira'); // the first Jira -> Freshworks run of this hand-built link only refreshes its baseline
  f.freshWrites.length = 0;
  f.editFresh({ status: 5, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks', 'the summary reached Jira, so Jira is the newer side');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  assert.equal(statusSkips(f.logs()).length, 1);
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 });
  return f;
}

/** Jira moves to Blocked (no row) and its summary changes: J->F skips the status. */
async function blockedWithSkip(t: TestContext, ruleOver: Partial<IntegrationRule> = {}) {
  const f = handlerFixture(t, { workflow: BLOCKABLE(), ruleOver });
  await f.poll('jira');
  f.freshWrites.length = 0;
  f.editJira({ status: 'Blocked', summary: 'Renamed in Jira' });
  assert.equal(await f.poll('jira'), true);
  assert.equal(f.ticket.subject, 'Renamed in Jira');
  assert.equal(f.ticket.status, 2);
  assert.equal(statusSkips(f.logs()).length, 1);
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'JIRA', status: 'Blocked' });
  return f;
}

test('Resync after a skipped Closed ticket: Jira is chosen (newer), the other fields are forced, the ticket stays 5', async t => {
  const f = await closedWithSkip(t);
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 5, 'In Progress -> 3 is not written over Closed');
  assert.ok(f.freshWrites.length >= 1, 'the forced run wrote the other fields');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
  assert.ok(f.freshWrites.some(payload => 'priority' in payload || 'subject' in payload), JSON.stringify(f.freshWrites));
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 }, 'still held');
  assert.deepEqual(entries(f, 'FAILED'), []);
});

test('Resync of a held Closed ticket passes a business rule that requires a resolution note on every update (JFSHD-218)', async t => {
  const run = async (ruleOver: Partial<IntegrationRule>) => {
    const f = await closedWithSkip(t, ruleOver);
    const update = f.fresh.updateTicket;
    // Freshservice checks the ticket as the update leaves it, whatever the update writes (checked on the sandbox).
    f.fresh.updateTicket = async (id: number, payload: any, options?: { bypassMandatory?: boolean }) => {
      const after = { ...f.ticket, ...payload };
      if ([4, 5].includes(after.status) && !after.resolution_notes && !options?.bypassMandatory) {
        throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { description: 'Validation failed',
          errors: [{ field: 'business_rules', message: 'Business Rules Violated - Resolution Note is required', code: 'invalid_value' }] } } });
      }
      return update(id, payload);
    };
    return f;
  };
  const refused = await run({});
  await assert.rejects(refused.engine.resyncLink('rule', 'link'), /status code 400/, 'control: without resolve settings the update is refused');

  const settings: Array<[Partial<IntegrationRule>, string | undefined]> = [
    [{ freshResolveFields: [{ field: 'resolution_notes', value: 'Note for {{jiraKey}}' }] }, 'Note for P-1'],
    [{ freshBypassMandatoryOnResolve: true }, undefined]
  ];
  for (const [ruleOver, note] of settings) {
    const f = await run(ruleOver);
    assert.equal(await f.engine.resyncLink('rule', 'link'), true);
    assert.equal(f.ticket.status, 5);
    assert.equal(f.ticket.resolution_notes, note);
    assert.ok(f.freshWrites.length >= 1 && f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
    assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 }, 'still held');
    assert.deepEqual(entries(f, 'FAILED'), []);
  }
});

test('Resync after a transition path stopped part way (ticket 4, Done unreachable): the ticket stays 4', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), paths: DONE_PATH });
  f.editFresh({ status: 4, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'the path stopped at In Progress');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
  assert.equal(statusSkips(f.logs()).length, 1);

  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 4, 'the mapping of the reached status (3) is not written over Resolved');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
});

test('Resync after a skipped Jira move to Blocked: Freshworks is chosen (newer), the other fields are forced, Jira stays in Blocked', async t => {
  const f = await blockedWithSkip(t);
  f.editFresh({ subject: 'Renamed again in Freshworks' });
  const transitions = f.transitions();
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.jira.issue.fields.status.name, 'Blocked', 'ticket status 2 does not move the issue back to To Do');
  assert.equal(f.transitions(), transitions, 'no transition');
  assert.equal(f.jira.issue.fields.summary, 'Renamed again in Freshworks', 'the forced run wrote the other fields');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'JIRA', status: 'Blocked' }, 'still held');
  assert.deepEqual(entries(f, 'FAILED'), []);
});

test('a real Jira status change to a mapped status still syncs after a skip and clears the marker', async t => {
  const f = await closedWithSkip(t);
  f.editJira({ status: 'Done' });
  await f.poll('jira');
  assert.equal(f.ticket.status, 4, 'Done -> 4 is written');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined);
});

test('a real ticket status change to a mapped code still moves Jira after a skip and clears the marker', async t => {
  const f = await blockedWithSkip(t);
  f.editFresh({ status: 3 });
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'code 3 moves the issue out of Blocked');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined);
});

test('a forced Freshworks -> Jira run that finds Jira already in the target clears the marker', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), paths: DONE_PATH });
  f.editFresh({ status: 4, subject: 'Renamed in Freshworks' });
  await f.poll('fresh');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });

  f.jira.issue.fields.status = status('Done'); // somebody finished it in Jira
  f.jira.issue.fields.updated = new Date(Date.parse(f.jira.issue.fields.updated) + 60_000).toISOString();
  const transitions = f.transitions();
  assert.equal(await f.engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'MANUAL', forceFieldSync: true }), true);
  assert.equal(f.transitions(), transitions, 'nothing to move');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined, 'the pair is in step');
});

test('a status row edit creates no marker: the F->J replay skips the status, the J->F replay of a remapped Jira status still writes (both orders)', async () => {
  for (const order of ['JIRA_FIRST', 'FRESH_FIRST'] as const) {
    const h = await linkedPair();
    try {
      h.setJira('In Progress');
      await h.fromJira();
      await h.fromFresh();
      assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['In Progress', 3]);
      h.clear();

      // Code 3 loses its Freshworks -> Jira row (the 215 replay of F->J skips it), In Progress now maps to 6 one way.
      h.edit({ statusMappings: [DEFAULT_ROWS[0], DEFAULT_ROWS[2], { jiraStatus: 'In Progress', freshStatus: 6, direction: 'JIRA_TO_FRESH' }] });
      if (order === 'JIRA_FIRST') { await h.fromJira(); await h.fromFresh(); } else { await h.fromFresh(); await h.fromJira(); }
      assert.equal(h.link().metadata?.unsyncedStatus, undefined, `${order}: a row edit leaves no marker`);
      assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [6] }, `${order}: the replay of the remapped Jira status is written`);
      assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['In Progress', 6], order);
      assert.deepEqual(failed(h), []);
    } finally { h.s.db.close(); }
  }
});

test('a skip of a forced run creates no marker (Resync choosing the side whose status has no row, without an earlier real change)', async t => {
  // Freshworks side: the ticket has been Closed (5) all along; Resync with FRESH_WINS forces Freshworks -> Jira.
  const fresh = handlerFixture(t, { workflow: BLOCKABLE(), ticketStatus: 5, ruleOver: { conflictResolution: 'FRESH_WINS' } });
  assert.equal(await fresh.engine.resyncLink('rule', 'link'), true);
  assert.equal(statusSkips(fresh.logs()).length, 1, 'the forced run did skip the status');
  assert.equal(fresh.jira.issue.fields.status.name, 'To Do');
  assert.equal(fresh.stored().metadata!.unsyncedStatus, undefined);

  // Jira side: the issue has been Blocked all along; Resync with JIRA_WINS forces Jira -> Freshworks.
  const jira = handlerFixture(t, { workflow: BLOCKABLE(), start: 'Blocked', ruleOver: { conflictResolution: 'JIRA_WINS' } });
  assert.equal(await jira.engine.resyncLink('rule', 'link'), true);
  assert.equal(statusSkips(jira.logs()).length, 1);
  assert.equal(jira.ticket.status, 2);
  assert.equal(jira.stored().metadata!.unsyncedStatus, undefined);
});

// --- unsyncedStatus: direction, field mappings, hold scope, stale baselines, suppressed resume, creations, entry order ---

const saveRule = (f: { db: AppDatabase }, patch: Partial<IntegrationRule>) => f.db.saveIntegration({ ...f.db.getIntegration('rule')!, ...patch });

test('(1) a Jira-side marker is dropped when the rule is switched to Freshworks -> Jira: Resync moves Jira to the ticket status', async t => {
  const f = await blockedWithSkip(t);
  saveRule(f, { direction: 'FRESH_TO_JIRA' });
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.jira.issue.fields.status.name, 'To Do', 'a rule that does not sync Jira -> Freshworks does not hold the Jira status');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined, 'the marker is gone');
});

test('(1) a Freshworks-side marker is dropped when the rule is switched to Jira -> Freshworks', async t => {
  const f = await closedWithSkip(t);
  saveRule(f, { direction: 'JIRA_TO_FRESH' });
  await f.poll('jira');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined, 'nothing on this rule would clear it');
});

test('(2) a Freshworks -> Jira field mapping into the Jira status keeps its own change detection: a changed cf_state moves Jira after a J->F marker', async t => {
  const mapping = { jiraField: 'status', freshField: 'custom_fields.cf_state', direction: 'FRESH_TO_JIRA', valueMapping: [{ from: 'In Progress', to: 'working' }] };
  const f = await blockedWithSkip(t, { fieldMappings: [mapping] } as any);
  assert.equal(f.jira.issue.fields.status.name, 'Blocked');
  f.ticket.custom_fields.cf_state = 'working';
  f.editFresh({});
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'the mapped field changed: no hold');
});

test('(3a) a Freshworks-side marker holds any mapping that writes the Freshworks status, whatever Jira field it reads', async t => {
  const mapping = { jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Gold', to: '3' }] };
  const f = await closedWithSkip(t, { fieldMappings: [mapping] } as any);
  // The issue has had 'Gold' all along: only the forced run would write it.
  f.jira.issue.fields.customfield_1 = 'Gold';
  const link = f.stored();
  link.metadata!.jiraSnapshot!.customFields = { customfield_1: 'Gold' };
  f.db.saveSyncLink(link);
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 5, 'the forced run does not write 3 over the Closed ticket');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 });
});

test('(3b) a Freshworks-side marker does not hold a custom-field mirror of the Jira status: a forced run still updates it', async t => {
  const mirror = { jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' };
  const f = await closedWithSkip(t, { fieldMappings: [mirror] } as any);
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.ok(f.freshWrites.some(payload => payload.customFields?.cf_jira_status === 'In Progress'), JSON.stringify(f.freshWrites));
  assert.equal(f.ticket.custom_fields.cf_jira_status, 'In Progress');
  assert.equal(f.ticket.status, 5, 'the ticket status is still held');
});

test('(4) a suppressed run drops a Freshworks-side marker whose status the ticket left: a later JIRA_WINS Resync writes the mapping', async t => {
  const f = await closedWithSkip(t);
  saveRule(f, { conflictResolution: 'JIRA_WINS' });
  f.editFresh({ status: 2 }); // reopened; Freshworks -> Jira is suppressed under JIRA_WINS
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress', 'suppressed');
  assert.equal(f.stored().metadata!.unsyncedStatus, undefined, 'the ticket is no longer in the held status');
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 3, 'Jira wins: In Progress -> 3 is written');
});

test('(5) a suppressed resume of a path that lost its last transition records the marker and the ticket status; Resync keeps the ticket, no second entry', async t => {
  let failing = true;
  const workflow = CHAIN();
  const f = handlerFixture(t, { workflow, paths: DONE_PATH,
    fail: hop => failing && hop === 2 ? Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } }) : undefined });
  f.editFresh({ status: 4 });
  await assert.rejects(f.poll('fresh'), /status code 400/);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');

  failing = false;
  workflow['In Progress'] = [{ id: '22', name: 'Stop', to: to('To Do') }]; // the workflow lost the way into Done
  f.editJira({ summary: 'Edited in Jira' }); // Jira is newer: LAST_WINS suppresses the field sync of the next run
  await f.poll('fresh');
  const link = f.stored();
  assert.equal(link.metadata!.pendingJiraTransition, undefined);
  assert.deepEqual(link.metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
  assert.equal(link.metadata!.freshSnapshot!.status, 4, 'the ticket status is recorded as handled');
  assert.deepEqual(link.metadata!.freshSnapshot!.statusMapping, { of: 4, to: 'Done' });
  assert.equal(f.jira.issue.fields.summary, 'Edited in Jira');
  assert.equal(statusSkips(f.logs()).length, 1);

  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 4, 'Resync choosing Jira keeps the ticket');
  const [skips, transitions] = [statusSkips(f.logs()).length, f.transitions()];
  await f.poll('fresh');
  assert.equal(statusSkips(f.logs()).length, skips, 'the next run logs no second entry');
  assert.equal(f.transitions(), transitions, 'and tries no transition');
});

test('(6) a creation whose initial status the workflow refuses records the ticket status as unsynced: Resync choosing Jira keeps it', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), linked: false, ticketStatus: 4, ruleOver: { conflictResolution: 'JIRA_WINS' } });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'To Do');
  assert.ok(f.logs().some(entry => entry.status === 'SKIPPED' && entry.message.startsWith('Initial status transition to "Done"')));
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
  assert.equal(await f.engine.resyncLink('rule', f.stored().id), true);
  assert.equal(f.ticket.status, 4, 'To Do -> 2 is not written over Resolved');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
});

test('(6) a post-create resume the workflow refuses records the ticket status as unsynced too', async t => {
  let failing = true;
  const workflow = CHAIN();
  const f = handlerFixture(t, { workflow, paths: DONE_PATH, linked: false, ticketStatus: 4, ruleOver: { conflictResolution: 'JIRA_WINS' },
    fail: hop => failing && hop === 1 ? unavailable503() : undefined });
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  assert.equal(f.stored().metadata!.pendingPostCreate, true);

  failing = false;
  workflow['To Do'] = []; // no way on any more
  await f.poll('fresh');
  assert.equal(f.stored().metadata!.pendingPostCreate, undefined);
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
  assert.equal(await f.engine.resyncLink('rule', f.stored().id), true);
  assert.equal(f.ticket.status, 4);
});

test('(7) a run that drops a field by shaping and skips the status has the status entry as its headline', async t => {
  const mapping = { jiraField: 'customfield_5', freshField: 'custom_fields.cf_amount', direction: 'FRESH_TO_JIRA' };
  const f = handlerFixture(t, { workflow: CHAIN(), ruleOver: { fieldMappings: [mapping] } as any });
  f.jira.client.getEditMeta = async () => ({ customfield_5: { name: 'Amount', schema: { type: 'number' } } });
  f.jira.client.getCreateFieldMeta = async () => undefined; // the shaping reads screen metadata only from a client that has both reads
  f.ticket.custom_fields.cf_amount = 'two words';
  f.editFresh({ status: 5, subject: 'Renamed in Freshworks' });
  assert.equal(await f.poll('fresh', 'run-shaping'), true);
  const run = f.db.getLogRun('run-shaping')!;
  assert.equal(run.message, 'Jira status of P-1 left unchanged: Freshworks status 5 of ticket #1 has no Freshworks → Jira row in the status matrix');
  const index = (match: (message: string) => boolean) => run.entries.findIndex(entry => match(entry.message));
  const statusAt = index(message => message.startsWith('Jira status of P-1 left unchanged'));
  const shapingAt = index(message => message.includes('customfield_5') && message.includes('is not a number'));
  assert.ok(shapingAt >= 0, `the shaping entry exists: ${JSON.stringify(run.entries.map(entry => entry.message))}`);
  assert.ok(statusAt >= 0 && statusAt < shapingAt, 'the status entry comes first');
});

// --- unsyncedStatus: real changes decided by values, refused resumes under a conflict policy, creations, stale reads ---

test('[1] a forced Freshworks -> Jira run that comes with a real ticket status change (3 -> 5) records the marker: a later forced J->F keeps 5', async t => {
  const f = handlerFixture(t, { workflow: BLOCKABLE(), start: 'In Progress', ticketStatus: 3 });
  await f.poll('jira'); // the first Jira -> Freshworks run of this hand-built link only refreshes its baseline
  f.freshWrites.length = 0;
  f.editFresh({ status: 5 });
  // Resync choosing Freshworks: the first reason of the status is "forced", the ticket status really changed as well.
  assert.equal(await f.engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'MANUAL', forceFieldSync: true }), true);
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 });

  saveRule(f, { conflictResolution: 'JIRA_WINS' });
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 5, 'In Progress -> 3 is not written over Closed');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
});

test('[1] a status row edit that comes in the same run as a real ticket status change (3 -> 5, no row) records the marker', async () => {
  const h = await linkedPair();
  try {
    h.setJira('In Progress');
    await h.fromJira();
    await h.fromFresh();
    assert.deepEqual([h.s.issue.fields.status?.name, h.s.ticket.status], ['In Progress', 3]);
    h.clear();

    // Code 3 loses its Freshworks -> Jira row (the replay of the rows is the first reason) and the ticket closes (5) at once.
    h.edit({ statusMappings: [DEFAULT_ROWS[0], DEFAULT_ROWS[2], { jiraStatus: 'In Progress', freshStatus: 6, direction: 'JIRA_TO_FRESH' }] });
    h.setFresh({ status: 5 });
    await h.fromFresh();
    assert.deepEqual(h.link().metadata?.unsyncedStatus, { side: 'FRESH', status: 5 });

    // A forced Jira -> Freshworks run (Resync choosing Jira) does not write the remapped In Progress (6) over it.
    await h.s.engine.handleJiraEvent({ integrationId: h.s.rule.id, issue: h.s.issue, triggerSource: 'MANUAL', forceFieldSync: true });
    assert.equal(h.s.ticket.status, 5);
    assert.deepEqual(h.statusWrites(), { transitions: [], freshStatuses: [] });
  } finally { h.s.db.close(); }
});

test('[2] a post-create resume the workflow refuses in a run whose field sync is suppressed (JIRA_WINS) records the marker and the ticket status', async t => {
  const f = handlerFixture(t, { workflow: NO_DONE(), linked: false, ticketStatus: 3, ruleOver: { conflictResolution: 'JIRA_WINS' } });
  const transition = f.jira.client.transitionIssueToStatus;
  let failing = true;
  f.jira.client.transitionIssueToStatus = async (...args: any[]) => {
    if (failing) throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });
    return transition(...args);
  };
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  assert.equal(f.stored().metadata!.pendingPostCreate, true);

  failing = false;
  f.editFresh({ status: 4 }); // moved meanwhile; the workflow has no transition into Done
  await f.poll('fresh');
  const link = f.stored();
  assert.equal(link.metadata!.pendingPostCreate, undefined);
  assert.deepEqual(link.metadata!.unsyncedStatus, { side: 'FRESH', status: 4 });
  assert.equal(link.metadata!.freshSnapshot!.status, 4, 'the baseline takes the status the marker names');

  assert.equal(await f.engine.resyncLink('rule', link.id), true);
  assert.equal(f.ticket.status, 4, 'a JIRA_WINS Resync keeps it');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
});

test('[3] a suppressed resume of a stopped path whose ticket moved to a code without a row records the marker and the ticket status', async t => {
  let failing = true;
  const f = handlerFixture(t, { workflow: CHAIN(), paths: DONE_PATH,
    fail: hop => failing && hop === 2 ? Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } }) : undefined });
  f.editFresh({ status: 4 });
  await assert.rejects(f.poll('fresh'), /status code 400/);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');

  failing = false;
  f.editFresh({ status: 5 }); // moved meanwhile to a code without a row
  f.editJira({ summary: 'Edited in Jira' }); // Jira is newer: LAST_WINS suppresses the field sync of the next run
  await f.poll('fresh');
  const link = f.stored();
  assert.equal(link.metadata!.pendingJiraTransition, undefined);
  assert.deepEqual(link.metadata!.unsyncedStatus, { side: 'FRESH', status: 5 });
  assert.equal(link.metadata!.freshSnapshot!.status, 5);
  assert.equal(f.jira.issue.fields.summary, 'Edited in Jira');

  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.ticket.status, 5, 'Resync choosing Jira keeps it');
});

test('[4] a creation from a code without a row and without the 2-5 fallback (6) records the marker: Resync choosing Jira keeps 6', async t => {
  const f = handlerFixture(t, { workflow: CHAIN(), linked: false, ticketStatus: 6, ruleOver: { conflictResolution: 'JIRA_WINS' } });
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.jira.issue.fields.status.name, 'To Do');
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 6 });
  assert.equal(await f.engine.resyncLink('rule', f.stored().id), true);
  assert.equal(f.ticket.status, 6, 'To Do -> 2 is not written over 6');
  assert.ok(f.freshWrites.every(payload => !('status' in payload)), JSON.stringify(f.freshWrites));
});

test('[5] a stale Jira -> Freshworks run (an older read with an earlier status) does not drop a valid Jira-side marker', async t => {
  const f = await blockedWithSkip(t);
  assert.ok(f.stored().metadata!.jiraSnapshot!.updatedAt, 'the baseline knows when the issue was last updated');
  const real = { status: f.jira.issue.fields.status, updated: f.jira.issue.fields.updated };
  Object.assign(f.jira.issue.fields, { status: status('To Do'), updated: '2020-01-01T00:00:00.000Z' }); // a migration page read long ago
  await f.engine.handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MIGRATION' });
  assert.deepEqual(f.stored().metadata!.unsyncedStatus, { side: 'JIRA', status: 'Blocked' }, 'the stale status is not the issue\'s current one');
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'Blocked');
  Object.assign(f.jira.issue.fields, real);

  f.editFresh({ subject: 'Renamed in Freshworks' }); // Freshworks is the newer side
  const transitions = f.transitions();
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.jira.issue.fields.status.name, 'Blocked', 'a forced Freshworks -> Jira run leaves the issue in Blocked');
  assert.equal(f.transitions(), transitions);
  assert.equal(f.jira.issue.fields.summary, 'Renamed in Freshworks');
});

// --- Jira -> Freshworks full sync without a Jira baseline honours the status hold ---

/**
 * A pair of Jira In Progress and a Closed ticket (5, no row) whose link has no `jiraSnapshot` (a legacy link, or one after a
 * creation recovery), so the Jira -> Freshworks run is a full sync. `metadata` is added to the link.
 */
function noBaselineFixture(t: TestContext, metadata: Partial<NonNullable<SyncLink['metadata']>>, ruleOver: Partial<IntegrationRule> = {}) {
  const f = handlerFixture(t, { workflow: BLOCKABLE(), start: 'In Progress', ticketStatus: 5, ruleOver });
  const link = f.stored();
  link.metadata = { ...link.metadata, jiraSnapshot: undefined, ...metadata };
  f.db.saveSyncLink(link);
  assert.equal(f.stored().metadata!.jiraSnapshot, undefined);
  return f;
}
const FRESH_MARKER = { unsyncedStatus: { side: 'FRESH' as const, status: 5 } };
const writesStatus = (f: { freshWrites: any[] }) => f.freshWrites.some(payload => 'status' in payload);
const writesOther = (f: { freshWrites: any[] }) => f.freshWrites.some(payload => 'subject' in payload || 'priority' in payload);

test('full sync without a Jira baseline under a FRESH marker writes the other fields, not the status (poll, forced run and Resync)', async t => {
  const polled = noBaselineFixture(t, FRESH_MARKER);
  assert.equal(await polled.poll('jira'), true);
  assert.ok(writesOther(polled), JSON.stringify(polled.freshWrites));
  assert.equal(writesStatus(polled), false, JSON.stringify(polled.freshWrites));
  assert.equal(polled.ticket.status, 5);
  assert.deepEqual(polled.stored().metadata!.unsyncedStatus, { side: 'FRESH', status: 5 }, 'still held');

  const forced = noBaselineFixture(t, FRESH_MARKER);
  assert.equal(await forced.engine.handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL', forceFieldSync: true }), true);
  assert.ok(writesOther(forced));
  assert.equal(writesStatus(forced), false, JSON.stringify(forced.freshWrites));
  assert.equal(forced.ticket.status, 5);

  const resync = noBaselineFixture(t, FRESH_MARKER, { conflictResolution: 'JIRA_WINS' });
  assert.equal(await resync.engine.resyncLink('rule', 'link'), true);
  assert.ok(writesOther(resync));
  assert.equal(writesStatus(resync), false, JSON.stringify(resync.freshWrites));
  assert.equal(resync.ticket.status, 5);
});

test('full sync without a Jira baseline while a Freshworks -> Jira status write is pending writes no status and no mirror of the Jira status', async t => {
  const mirror = { fieldMappings: [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' }] } as Partial<IntegrationRule>;
  for (const pending of [{ pendingPostCreate: true }, { pendingJiraTransition: 'Done' }]) {
    const f = noBaselineFixture(t, pending, mirror);
    await f.poll('jira');
    assert.ok(writesOther(f), `${JSON.stringify(pending)}: ${JSON.stringify(f.freshWrites)}`);
    assert.equal(writesStatus(f), false, `${JSON.stringify(pending)}: ${JSON.stringify(f.freshWrites)}`);
    assert.equal(f.freshWrites.some(payload => payload.customFields?.cf_jira_status !== undefined), false, `${JSON.stringify(pending)}: the mirror is left out too`);
    assert.equal(f.ticket.status, 5);
    assert.equal(f.ticket.custom_fields.cf_jira_status, undefined);
  }
});

test('full sync without a Jira baseline under a FRESH marker leaves out a mapping into the Freshworks status, whatever Jira field it reads', async t => {
  // JIRA_WINS: the Freshworks ticket is the newer side here, which LAST_WINS would not let a poll overwrite.
  const mapping = { conflictResolution: 'JIRA_WINS', fieldMappings: [{ jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Gold', to: '3' }] }] } as Partial<IntegrationRule>;
  const f = noBaselineFixture(t, FRESH_MARKER, mapping);
  f.jira.issue.fields.customfield_1 = 'Gold';
  await f.poll('jira');
  assert.ok(writesOther(f), JSON.stringify(f.freshWrites));
  assert.equal(writesStatus(f), false, JSON.stringify(f.freshWrites));
  assert.equal(f.ticket.status, 5);
});

test('control: the same link without a hold gets the full sync, status and mirror included', async t => {
  const plain = noBaselineFixture(t, {});
  await plain.poll('jira');
  assert.deepEqual(plain.freshWrites.map(payload => payload.status).filter(value => value !== undefined), [3], 'In Progress -> 3');
  assert.equal(plain.ticket.status, 3);

  const mirror = noBaselineFixture(t, {}, { fieldMappings: [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' }] } as any);
  await mirror.poll('jira');
  assert.equal(mirror.ticket.custom_fields.cf_jira_status, 'In Progress');

  const mapped = noBaselineFixture(t, {}, { conflictResolution: 'JIRA_WINS', fieldMappings: [{ jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Gold', to: '3' }] }] } as any);
  mapped.jira.issue.fields.customfield_1 = 'Gold';
  await mapped.poll('jira');
  assert.equal(String(mapped.ticket.status), '3', 'the mapping writes the status');
});
