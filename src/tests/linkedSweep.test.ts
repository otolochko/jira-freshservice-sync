import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase, DEFAULT_LINKED_SWEEP, QUEUE_PRIORITY } from '../db/database.js';
import { PollingService } from '../services/polling/pollingService.js';
import { dueLinkedSweeps } from '../services/polling/sweepSchedule.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { isClosedLink, linkState, pendingWork, recordJiraWrite } from '../services/sync/linkSnapshots.js';
import type { IntegrationRule, SyncLink, SyncLinkMetadata } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

const closedMetadata = (): SyncLinkMetadata => ({
  jiraSnapshot: { status: 'Done', statusCategory: 'done' },
  freshSnapshot: { status: 5 }
});
const link = (metadata?: SyncLinkMetadata): SyncLink =>
  ({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, lastSyncedAt: '', metadata });

test('a pair is closed only when both sides were last seen closed', () => {
  assert.equal(isClosedLink(link(closedMetadata())), true);
  assert.equal(isClosedLink(link({ ...closedMetadata(), freshSnapshot: { status: '4' } })), true, 'Resolved counts, also as a string');
  assert.equal(isClosedLink(link({ ...closedMetadata(), freshSnapshot: { status: 2 } })), false, 'open ticket');
  assert.equal(isClosedLink(link({ ...closedMetadata(), freshSnapshot: { status: 6 } })), false, 'custom status');
  assert.equal(isClosedLink(link({ ...closedMetadata(), jiraSnapshot: { status: 'Done' } })), false, 'Jira category not read yet');
  assert.equal(isClosedLink(link({ ...closedMetadata(), jiraSnapshot: { status: 'In Progress', statusCategory: 'indeterminate' } })), false);
  assert.equal(isClosedLink(link({ freshSnapshot: { status: 5 } })), false, 'no Jira snapshot');
  assert.equal(isClosedLink(link(undefined)), false, 'no metadata');
});

test('a closed pair with unfinished work stays active', () => {
  const unfinished: SyncLinkMetadata[] = [
    { pendingCreationRecovery: 'FRESH_TO_JIRA' }, { creationRecoveryNeedsReview: true }, { pendingPostCreate: true },
    { pendingJiraDescription: { expectedHash: 'hash' } }, { pendingMarkerCleanup: { target: 'JIRA', marker: 'marker' } },
    { pendingJiraFields: ['priority'] }, { pendingJiraTransition: 'Done' }
  ];
  for (const extra of unfinished) {
    assert.equal(isClosedLink(link({ ...closedMetadata(), ...extra })), false, Object.keys(extra)[0]);
  }
  assert.equal(isClosedLink(link({ ...closedMetadata(), pendingJiraFields: [] })), true, 'an empty retry list is no work');
  assert.equal(isClosedLink(link(closedMetadata()), true), false, 'reserved side effect');
});

test('a Jira status write records the category only from a readback that shows the written status', () => {
  const rule = { fieldMappings: [] } as unknown as IntegrationRule;
  const written = link({ jiraSnapshot: { status: 'Open', statusCategory: 'new' } });
  recordJiraWrite(written, rule, {}, undefined, 'Done', { key: 'P-1', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } });
  assert.deepEqual([written.metadata!.jiraSnapshot!.status, written.metadata!.jiraSnapshot!.statusCategory], ['Done', 'done']);

  const unread = link({ jiraSnapshot: { status: 'Open', statusCategory: 'new' } });
  recordJiraWrite(unread, rule, {}, undefined, 'Done');
  assert.deepEqual([unread.metadata!.jiraSnapshot!.status, unread.metadata!.jiraSnapshot!.statusCategory], ['Done', undefined]);

  const untouched = link({ jiraSnapshot: { status: 'Done', statusCategory: 'done' } });
  recordJiraWrite(untouched, rule, { summary: 'New summary' });
  assert.equal(untouched.metadata!.jiraSnapshot!.statusCategory, 'done', 'a write of other fields keeps the category');
});

function handlerFixture(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, { id: 'rule', name: 'Sweep', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [],
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Low', freshPriority: 1 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncAttachments: false,
    syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false } as any);
  const categories: Record<string, string> = { Open: 'new', Done: 'done' };
  const status = (name: string) => ({ name, statusCategory: { key: categories[name] } });
  // LAST_WINS polling compares timestamps, so every edit and every write moves the clock of its side.
  let clock = Date.parse('2026-11-26T10:00:00Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject',
    description: null, status: status('Open'), priority: { name: 'Low' }, assignee: null, updated: tick() } };
  const ticket: any = { id: 1, subject: 'subject', description: '', status: 2, priority: 1, responder_id: null, updated_at: tick() };
  db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
    metadata: {
      jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Low', customFields: {} },
      freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 1, assignee: null, customFields: {} }
    } } as any);
  const writes = { jira: 0, fresh: 0 };
  const jira: any = {
    getIssue: async () => structuredClone(issue),
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: string, fields: any) => { writes.jira++; Object.assign(issue.fields, structuredClone(fields), { updated: tick() }); },
    transitionIssueToStatus: async (_: string, name: string) => { writes.jira++; Object.assign(issue.fields, { status: status(name), updated: tick() }); return true; }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_: number, payload: any) => { writes.fresh++; Object.assign(ticket, structuredClone(payload), { updated_at: tick() }); return structuredClone(ticket); }
  };
  const edit = (side: 'jira' | 'fresh') => {
    if (side === 'jira') Object.assign(issue.fields, { status: status('Done'), updated: tick() });
    else Object.assign(ticket, { status: 5, updated_at: tick() });
  };
  const poll = async (side: 'jira' | 'fresh') => {
    const engine: any = new SyncEngine(db);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
    return side === 'jira'
      ? engine.handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'POLLING' })
      : engine.handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'POLLING' });
  };
  const stored = () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!;
  return { db, issue, ticket, writes, poll, stored, edit };
}

test('polling Jira records the status category, also for a link whose checksum is already current', async t => {
  const f = handlerFixture(t);
  await f.poll('jira');
  assert.equal(f.stored().metadata!.jiraSnapshot!.statusCategory, 'new');
  assert.ok(f.stored().jiraChecksum);

  // A link saved before the category was recorded: the unchanged-checksum path adds it without a write.
  const legacy = f.stored();
  delete legacy.metadata!.jiraSnapshot!.statusCategory;
  f.db.saveSyncLink(legacy);
  await f.poll('jira');
  assert.equal(f.stored().metadata!.jiraSnapshot!.statusCategory, 'new');
  assert.deepEqual(f.writes, { jira: 0, fresh: 0 });
});

test('a pair closed from either side becomes closed for the sweep without an echo', async t => {
  for (const source of ['jira', 'fresh'] as const) {
    const f = handlerFixture(t);
    await f.poll('jira');
    await f.poll('fresh');
    assert.equal(isClosedLink(f.stored()), false);

    f.edit(source);
    await f.poll(source);
    assert.deepEqual([f.issue.fields.status.name, f.ticket.status], ['Done', 5], source);
    for (let i = 0; i < 2; i++) { await f.poll('jira'); await f.poll('fresh'); }
    assert.deepEqual(f.writes, source === 'jira' ? { jira: 0, fresh: 1 } : { jira: 1, fresh: 0 }, `${source}: one write, no echo`);
    assert.equal(isClosedLink(f.stored()), true, source);
  }
});

// --- Sweep groups in the polling cycle ---

function sweepFixture(t: TestContext, overrides: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: IntegrationRule = {
    id: 'rule', name: 'Sweep', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...overrides
  };
  db.saveIntegration(rule);
  const save = (key: string, id: number, metadata?: SyncLinkMetadata) =>
    db.saveSyncLink({ id: `link-${id}`, integrationId: rule.id, jiraIssueId: String(id), jiraIssueKey: key, freshTicketId: id, lastSyncedAt: '', metadata });
  save('P-OPEN', 1, { jiraSnapshot: { status: 'Open', statusCategory: 'new' }, freshSnapshot: { status: 2 } });
  save('P-CLOSED', 2, closedMetadata());
  save('P-HALF', 3, { jiraSnapshot: { status: 'Done' }, freshSnapshot: { status: 5 } });
  save('P-RETRY', 4, { ...closedMetadata(), pendingJiraFields: ['priority'] });
  save('P-EFFECT', 5, closedMetadata());
  db.beginSideEffectIntent('effect', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: rule.id, linkId: 'link-5', sourceId: '10', marker: 'marker' });
  const engine = { getClients: () => ({ jiraClient: { searchIssues: async () => ({ issues: [], isLast: true }) }, freshClient: {} }) };
  const polling = new PollingService(db, engine as any);
  const raw = (db as any).db;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  /** Runs one due cycle with the given ages (minutes) of the last active and closed sweeps; returns the queued keys. */
  const cycle = async (activeAge: number | null, closedAge: number | null) => {
    db.getOrCreatePollingState(rule.id, 'JIRA_TO_FRESH', new Date().toISOString());
    raw.prepare("UPDATE polling_state SET next_run_at = '2000-01-01T00:00:00Z', last_reconciled_at = ?, last_closed_reconciled_at = ?")
      .run(activeAge === null ? null : minutesAgo(activeAge), closedAge === null ? null : minutesAgo(closedAge));
    raw.prepare('DELETE FROM queue_jobs').run();
    const before = db.getPollingStates()[0];
    await polling.runOnce();
    const after = db.getPollingStates()[0];
    const jobs = raw.prepare('SELECT payload, priority FROM queue_jobs ORDER BY rowid').all() as Array<{ payload: string; priority: number }>;
    assert.ok(jobs.every(job => job.priority === QUEUE_PRIORITY.SWEEP), 'sweep jobs are background work');
    return {
      keys: jobs.map(job => JSON.parse(job.payload).jiraKey as string),
      activeSwept: after.lastReconciledAt !== before.lastReconciledAt,
      closedSwept: after.lastClosedReconciledAt !== before.lastClosedReconciledAt
    };
  };
  return { db, rule, cycle };
}

test('a database created before the sweep groups and the scan result gets the new columns and completes a polling cycle', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sweep-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync.db');
  const rule = { id: 'rule', name: 'Upgrade', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [], fieldMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as IntegrationRule;
  // The schema as it was before this change: no linked_sweep, no last_closed_reconciled_at and no last_scan, with a checkpoint
  // row of a cycle that completed back then (JFSHD-171).
  const created = new AppDatabase(file);
  created.saveIntegration(rule);
  const checkpoint = new Date(Date.now() - 60 * 60_000).toISOString();
  created.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', checkpoint);
  created.completePollingCycle('rule', 'JIRA_TO_FRESH', checkpoint, checkpoint, '2000-01-01T00:00:00Z', false);
  created.close();
  const legacy = new Database(file);
  legacy.exec(`
    ALTER TABLE integrations DROP COLUMN linked_sweep;
    ALTER TABLE polling_state DROP COLUMN last_closed_reconciled_at;
    ALTER TABLE polling_state DROP COLUMN last_scan;
  `);
  legacy.close();

  const db = new AppDatabase(file);
  t.after(() => db.close());
  const columns = (db as any).db.prepare('PRAGMA table_info(polling_state)').all().map((column: { name: string }) => column.name);
  assert.ok(columns.includes('last_scan') && columns.includes('last_closed_reconciled_at'), columns.join());
  assert.deepEqual(db.getIntegration('rule')!.linkedSweep, DEFAULT_LINKED_SWEEP);
  const existing = db.getPollingStates()[0];
  assert.deepEqual([existing.cursor, existing.lastCompletedAt, existing.lastScan], [checkpoint, checkpoint, undefined], 'an existing row has no recorded scan result');
  const engine = { getClients: () => ({ jiraClient: { searchIssues: async () => ({ issues: [], isLast: true }) }, freshClient: {} }) };
  await new PollingService(db, engine as any).runOnce();
  const state = db.getPollingStates()[0];
  assert.equal(state.lastError, undefined);
  assert.ok(state.lastCompletedAt && state.lastReconciledAt && state.lastClosedReconciledAt);
  assert.equal(state.lastScan, 'FULL');
});

const ACTIVE_KEYS = ['P-OPEN', 'P-HALF', 'P-RETRY', 'P-EFFECT'];

test('a stored integration without a sweep setting gets the defaults', t => {
  const f = sweepFixture(t);
  assert.deepEqual(f.db.getIntegration(f.rule.id)!.linkedSweep, DEFAULT_LINKED_SWEEP);
  assert.deepEqual(DEFAULT_LINKED_SWEEP, { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 });
});

test('the first sweep queues every pair; afterwards each group follows its own interval', async t => {
  const f = sweepFixture(t);
  assert.deepEqual(await f.cycle(null, null), { keys: ['P-OPEN', 'P-CLOSED', 'P-HALF', 'P-RETRY', 'P-EFFECT'], activeSwept: true, closedSwept: true });
  assert.deepEqual(await f.cycle(5, 60), { keys: [], activeSwept: false, closedSwept: false });
  assert.deepEqual(await f.cycle(16, 60), { keys: ACTIVE_KEYS, activeSwept: true, closedSwept: false });
  assert.deepEqual(await f.cycle(5, 25 * 60), { keys: ['P-CLOSED'], activeSwept: false, closedSwept: true });
});

test('each group honours its switch and its configured interval', async t => {
  const off = sweepFixture(t, { linkedSweep: { activeEnabled: false, activeIntervalMinutes: 15, closedEnabled: false, closedIntervalMinutes: 1440 } });
  assert.deepEqual(await off.cycle(null, null), { keys: [], activeSwept: false, closedSwept: false });

  const custom = sweepFixture(t, { linkedSweep: { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: true, closedIntervalMinutes: 30 } });
  assert.deepEqual(await custom.cycle(40, 40), { keys: ['P-CLOSED'], activeSwept: false, closedSwept: true });
  assert.deepEqual(await custom.cycle(61, 10), { keys: ACTIVE_KEYS, activeSwept: true, closedSwept: false });
});

test('a custom Freshworks status counts as closed in the sweep only when the rule lists it', async t => {
  const plain = sweepFixture(t);
  plain.db.saveSyncLink({ id: 'link-6', integrationId: 'rule', jiraIssueId: '6', jiraIssueKey: 'P-CUSTOM', freshTicketId: 6, lastSyncedAt: '',
    metadata: { ...closedMetadata(), freshSnapshot: { status: 6 } } });
  assert.deepEqual((await plain.cycle(16, 60)).keys, [...ACTIVE_KEYS, 'P-CUSTOM']);

  const custom = sweepFixture(t, { freshClosedStatuses: [6] });
  custom.db.saveSyncLink({ id: 'link-6', integrationId: 'rule', jiraIssueId: '6', jiraIssueKey: 'P-CUSTOM', freshTicketId: 6, lastSyncedAt: '',
    metadata: { ...closedMetadata(), freshSnapshot: { status: 6 } } });
  assert.deepEqual((await custom.cycle(16, 60)).keys, ACTIVE_KEYS);
  assert.deepEqual((await custom.cycle(5, 25 * 60)).keys, ['P-CLOSED', 'P-CUSTOM']);
});

test('resyncChecks sweeps the active group every cycle and leaves the closed group on its interval', async t => {
  const f = sweepFixture(t, { resyncChecks: true });
  assert.deepEqual(await f.cycle(1, 60), { keys: ACTIVE_KEYS, activeSwept: true, closedSwept: false });

  const disabled = sweepFixture(t, { resyncChecks: true, linkedSweep: { ...DEFAULT_LINKED_SWEEP, activeEnabled: false } });
  assert.deepEqual(await disabled.cycle(1, 60), { keys: [], activeSwept: false, closedSwept: false });
});

test('pendingWork lists every unfinished step without markers or hashes', () => {
  assert.deepEqual(pendingWork(undefined), []);
  assert.deepEqual(pendingWork({ pendingJiraFields: [] }), [], 'an empty retry list is no work');
  assert.deepEqual(pendingWork({
    pendingCreationRecovery: 'JIRA_TO_FRESH', creationRecoveryNeedsReview: true, pendingPostCreate: true, pendingJiraTransition: 'Done',
    pendingJiraDescription: { expectedHash: 'secret-hash' }, pendingMarkerCleanup: { target: 'FRESH', marker: 'secret-marker' },
    pendingJiraFields: ['priority']
  }), [
    { kind: 'CREATION_RECOVERY', direction: 'JIRA_TO_FRESH' }, { kind: 'NEEDS_REVIEW' }, { kind: 'POST_CREATE' }, { kind: 'JIRA_TRANSITION' },
    { kind: 'JIRA_DESCRIPTION' }, { kind: 'MARKER_CLEANUP', target: 'FRESH' }, { kind: 'JIRA_FIELDS', fields: ['priority'] }
  ]);
  assert.deepEqual(pendingWork({ missingRemote: { since: 's', error: 'e' } }), [], 'a missing remote is not pending work');
});

test('linkState ranks review over a missing remote over pending work over closed', () => {
  const missingRemote = { since: 's', error: 'e' };
  assert.equal(linkState(link({ ...closedMetadata(), creationRecoveryNeedsReview: true, missingRemote, pendingPostCreate: true })), 'NEEDS_REVIEW');
  assert.equal(linkState(link({ ...closedMetadata(), missingRemote, pendingPostCreate: true })), 'MISSING_REMOTE');
  assert.equal(linkState(link({ ...closedMetadata(), pendingPostCreate: true })), 'RECOVERY_PENDING');
  assert.equal(linkState(link(closedMetadata()), true), 'RECOVERY_PENDING', 'a side effect alone is pending');
  assert.equal(linkState(link(closedMetadata())), 'CLOSED');
  assert.equal(linkState(link({ freshSnapshot: { status: 2 } })), 'ACTIVE');
  assert.equal(linkState(link(undefined)), 'ACTIVE');
});

test('a link with pending work is never closed', () => {
  const unfinished: SyncLinkMetadata[] = [
    { pendingCreationRecovery: 'FRESH_TO_JIRA' }, { creationRecoveryNeedsReview: true }, { pendingPostCreate: true },
    { pendingJiraDescription: { expectedHash: 'hash' } }, { pendingMarkerCleanup: { target: 'JIRA', marker: 'marker' } },
    { pendingJiraFields: ['priority'] }, { pendingJiraTransition: 'Done' }
  ];
  for (const extra of unfinished) {
    const candidate = link({ ...closedMetadata(), ...extra });
    assert.ok(pendingWork(candidate.metadata).length > 0);
    assert.equal(isClosedLink(candidate), false);
  }
});

test('dueLinkedSweeps: a group is due when enabled and its interval elapsed or it was never swept (JFSHD-171)', () => {
  const NOW = Date.parse('2030-01-01T12:00:00.000Z');
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  const due = (rule: Partial<IntegrationRule>, state: { lastReconciledAt?: string; lastClosedReconciledAt?: string }) =>
    dueLinkedSweeps(rule as IntegrationRule, state, NOW);

  assert.deepEqual(due({}, {}), { active: true, closed: true }, 'never swept, default settings');
  assert.deepEqual(due({}, { lastReconciledAt: ago(14), lastClosedReconciledAt: ago(1439) }), { active: false, closed: false }, 'defaults are 15 minutes and 1440');
  assert.deepEqual(due({}, { lastReconciledAt: ago(15), lastClosedReconciledAt: ago(1440) }), { active: true, closed: true }, 'due when the interval has just elapsed');
  assert.deepEqual(due({}, { lastReconciledAt: ago(14) }), { active: false, closed: true }, 'the groups are independent');

  const custom = { linkedSweep: { activeEnabled: true, activeIntervalMinutes: 60, closedEnabled: true, closedIntervalMinutes: 30 } };
  assert.deepEqual(due(custom, { lastReconciledAt: ago(40), lastClosedReconciledAt: ago(40) }), { active: false, closed: true });

  const off = { linkedSweep: { ...DEFAULT_LINKED_SWEEP, activeEnabled: false, closedEnabled: false } };
  assert.deepEqual(due(off, {}), { active: false, closed: false }, 'a switched-off group is never due');
  assert.deepEqual(due({ ...off, resyncChecks: true }, {}), { active: false, closed: false }, 'resyncChecks does not switch a group on');

  assert.deepEqual(due({ resyncChecks: true }, { lastReconciledAt: ago(1), lastClosedReconciledAt: ago(60) }), { active: true, closed: false },
    'resyncChecks makes the active group due every cycle and leaves the closed one on its interval');
  assert.deepEqual(due({ linkedSweep: { activeEnabled: true } as any }, {}), { active: true, closed: true }, 'a partial setting falls back to the defaults');
});
