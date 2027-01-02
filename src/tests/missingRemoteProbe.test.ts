import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { PollingService } from '../services/polling/pollingService.js';
import { addFreshConnection, saveConnectedIntegration } from './helpers/connections.js';

/**
 * JFSHD-99: a job can complete without ever contacting the missing record, so the "record missing" mark is
 * cleared only after the queue worker read both records of the pair with the pair's own rule.
 * Real database, SyncEngine, QueueWorker and PollingService; only the provider clients are fakes.
 */

const MIN = 60_000;
const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {}, headers: {} } });

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: true, syncInternalNotes: true, syncAttachments: true,
    syncInlineImages: false, pairingCommentEnabled: false, ...over };
}

function world(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T10:00:00.000Z') });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const raw = (db as any).db;
  const ids = saveConnectedIntegration(db, rule());
  const alerts: Array<{ title: string }> = [];
  const alertService: any = { sendFailureAlert: async (a: any) => { alerts.push(a); return true; } };

  // `ticket` is what getTicket answers; an unset state answers 200, so a missing record is a 404.
  const state = { jiraGone: false, freshGone: false, freshTrashed: false, freshOtherId: false, jiraError: null as any, freshError: null as any };
  let seq = 0;
  const stamp = () => new Date(Date.now() + (++seq)).toISOString();
  const issue: any = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject', description: null,
    status: { name: 'Open', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, assignee: null, labels: [], attachment: [], updated: stamp() } };
  const ticket: any = { id: 7, subject: 'subject', description: '', description_text: '', status: 2, priority: 2, responder_id: null, type: 'Incident', attachments: [], updated_at: stamp() };
  const jiraCall = <T>(fn: () => T): T => { if (state.jiraError) throw state.jiraError; if (state.jiraGone) throw httpError(404); return fn(); };
  const freshCall = <T>(fn: () => T): T => { if (state.freshError) throw state.freshError; if (state.freshGone) throw httpError(404); return fn(); };
  const jiraClient: any = {
    getIssue: async () => { return jiraCall(() => structuredClone(issue)); },
    getComments: async () => jiraCall(() => []),
    updateIssue: async () => jiraCall(() => undefined),
    transitionIssueToStatus: async () => jiraCall(() => true),
    validateFieldsAgainstEditMeta: async (_key: string, fields: unknown) => jiraCall(() => ({ validFields: fields, droppedFields: [] })),
    searchIssues: async () => ({ issues: [], isLast: true })
  };
  const freshClient: any = {
    getTicket: async () => { return freshCall(() => ({ ...structuredClone(ticket), ...(state.freshTrashed ? { deleted: true } : {}), ...(state.freshOtherId ? { id: 8 } : {}) })); },
    getConversations: async () => freshCall(() => []),
    getTasks: async () => freshCall(() => []),
    updateTicket: async () => freshCall(() => structuredClone(ticket)),
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getUpdatedTickets: async () => []
  };

  const engine: any = new SyncEngine(db, alertService);
  const clientsFor = new Map<string, any>([['rule', { jiraClient, freshClient, ...ids }]]);
  engine.getClients = (integrationId: string) => clientsFor.get(integrationId) ?? null;
  const worker: any = new QueueWorker(db, engine, alertService);
  const polling = new PollingService(db, engine);

  const jobs = () => raw.prepare('SELECT id, status, payload FROM queue_jobs ORDER BY rowid').all() as any[];
  const drain = async () => { for (let guard = 0; guard < 50 && await worker.processNext(); guard++); };
  const push = async (type: 'POLL_SYNC' | 'MANUAL_SYNC', payload: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    db.pushQueueJob({ id, type, payload: { integrationId: 'rule', ...payload }, maxAttempts: 3 });
    await drain();
    return db.getQueueJob(id)!;
  };
  const fromJira = (type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC') => push(type, { direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  const fromFresh = () => push('POLL_SYNC', { direction: 'FRESH_TO_JIRA', freshTicketId: 7 });
  const sweep = async (minutes: number) => {
    t.mock.timers.tick(minutes * MIN);
    const known = new Set(jobs().map(job => job.id));
    await polling.runOnce();
    const queued = jobs().filter(job => !known.has(job.id)).length;
    await drain();
    return queued;
  };
  const mark = () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!.metadata?.missingRemote ?? null;
  const fatalAlerts = () => alerts.filter(a => /^Fatal Sync Job Error.*\[NOT_FOUND\]/.test(a.title)).length;
  const notFoundLogs = () => (raw.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE message LIKE '%was not found%'").get() as any).n as number;
  const totals = () => ({ alerts: alerts.length, logs: (raw.prepare('SELECT COUNT(*) AS n FROM sync_logs').get() as any).n as number });

  /** Link P-1 <-> #7 with baselines, as after an ordinary earlier sync, and run both directions once. */
  const healthyPair = async () => {
    db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1001', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: '', metadata: {
      jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', customFields: {} },
      freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 2, assignee: null, customFields: {} } } } as any);
    assert.equal((await fromJira()).status, 'COMPLETED');
    assert.equal((await fromFresh()).status, 'COMPLETED');
  };
  /** The pair, then the given record is deleted and the first job marks it. */
  const markedPair = async (gone: 'fresh' | 'jira' = 'fresh') => {
    await healthyPair();
    if (gone === 'fresh') state.freshGone = true; else state.jiraGone = true;
    assert.equal((await (gone === 'fresh' ? fromFresh() : fromJira())).status, 'FAILED');
    assert.ok(mark(), 'the 404 marks the pair');
    assert.equal(fatalAlerts(), 1);
    assert.equal(notFoundLogs(), 1);
  };
  /** Runs the probe with an error on one provider only while it reads, so the job's own handler is unaffected. */
  const failProbeWith = (provider: 'jiraError' | 'freshError', error: unknown) => {
    const real = engine.linkRecordsReadable.bind(engine);
    engine.linkRecordsReadable = async (link: any) => { state[provider] = error; try { return await real(link); } finally { state[provider] = null; } };
    return () => { engine.linkRecordsReadable = real; };
  };

  return { db, ids, engine, state, clientsFor, jiraClient, drain, push, fromJira, fromFresh, sweep, mark, fatalAlerts, notFoundLogs, totals, healthyPair, markedPair, failProbeWith };
}

test('ticket missing: completed Jira-side jobs on an unchanged issue keep the mark and stay quiet', async t => {
  const w = world(t);
  await w.markedPair('fresh');
  const before = w.totals();
  assert.equal((await w.fromJira('POLL_SYNC')).status, 'COMPLETED');
  assert.ok(w.mark(), 'POLL_SYNC kept the mark');
  assert.equal((await w.fromJira('MANUAL_SYNC')).status, 'COMPLETED');
  assert.ok(w.mark(), 'MANUAL_SYNC kept the mark');
  assert.deepEqual(w.totals(), before);
  assert.equal(w.notFoundLogs(), 1);
});

test('issue missing: a completed Freshworks-side job on an unchanged ticket keeps the mark', async t => {
  const w = world(t);
  await w.markedPair('jira');
  const before = w.totals();
  assert.equal((await w.fromFresh()).status, 'COMPLETED');
  assert.ok(w.mark());
  assert.deepEqual(w.totals(), before);
});

test('sweeps of a deleted Jira issue alert once, log once and then queue nothing for the pair', async t => {
  const w = world(t);
  await w.healthyPair();
  w.state.jiraGone = true;
  const queued: number[] = [];
  for (let cycle = 0; cycle < 5; cycle++) queued.push(await w.sweep(16));
  assert.ok(queued[0] > 0, 'the first sweep reaches the pair');
  assert.deepEqual(queued.slice(1), [0, 0, 0, 0], 'later sweeps skip the marked pair');
  assert.equal(w.fatalAlerts(), 1);
  assert.equal(w.notFoundLogs(), 1);
  assert.ok(w.mark());
});

const restoreCases: Array<[string, (w: ReturnType<typeof world>) => Promise<unknown>]> = [
  ['a surviving-side discovery job', w => w.fromJira('POLL_SYNC')],
  ['a manual sync', w => w.fromJira('MANUAL_SYNC')],
  ['a RESYNC_LINK job', async w => { await w.engine.enqueueResync('rule'); await w.drain(); }]
];
for (const [name, act] of restoreCases) {
  test(`restore: ${name} clears the mark once the ticket is readable again, and the next sweep includes the pair`, async t => {
    const w = world(t);
    await w.markedPair('fresh');
    assert.equal(await w.sweep(16), 0, 'marked pair is skipped while the ticket is gone');
    w.state.freshGone = false;
    await act(w);
    assert.equal(w.mark(), null);
    assert.ok(await w.sweep(16) > 0, 'the pair is swept again');
    assert.equal(w.fatalAlerts(), 1, 'no new alert');
  });
}

for (const flag of ['freshTrashed', 'freshOtherId'] as const) {
  test(`a ticket reported as ${flag === 'freshTrashed' ? 'deleted' : 'another id'} still counts as missing`, async t => {
    const w = world(t);
    await w.markedPair('fresh');
    w.state.freshGone = false;
    w.state[flag] = true;
    assert.equal((await w.fromJira()).status, 'COMPLETED');
    assert.ok(w.mark(), `${flag}: mark stays`);
    w.state[flag] = false;
    assert.equal((await w.fromJira()).status, 'COMPLETED');
    assert.equal(w.mark(), null, `${flag}: cleared once the ticket is back`);
  });
}

for (const [provider, status] of [['jiraError', 503], ['freshError', 429]] as const) {
  test(`a probe answered with ${status} keeps the mark without failing the job; a later working probe clears it`, async t => {
    const w = world(t);
    await w.markedPair('fresh');
    w.state.freshGone = false;
    const before = w.totals();
    const restore = w.failProbeWith(provider, httpError(status));
    assert.equal((await w.fromJira()).status, 'COMPLETED', `${status}: job completes`);
    assert.ok(w.mark(), `${status}: mark stays`);
    assert.deepEqual(w.totals(), before, `${status}: no alert and no log entry`);
    restore();
    assert.equal((await w.fromJira()).status, 'COMPLETED');
    assert.equal(w.mark(), null);
  });
}

test('JFSHD-124: a run of the pair in another slot cannot undo the mark or the clear by saving a copy of the link read before it', async t => {
  const w = world(t);
  await w.healthyPair();
  const link = () => w.db.getSyncLinkById('rule', 'link')!;
  // Another slot's run read the link, then this slot meets the deleted ticket and marks the pair (outside any lock: the
  // 404 came from a read, before this run took the pair).
  const readBeforeMark = link();
  w.state.freshGone = true;
  assert.equal((await w.fromFresh()).status, 'FAILED');
  assert.ok(w.mark());
  w.db.saveSyncLink({ ...readBeforeMark, jiraChecksum: 'saved-by-the-other-run' });
  assert.equal(link().jiraChecksum, 'saved-by-the-other-run', 'the rest of the save is written');
  assert.ok(w.mark(), 'the save keeps the stored mark');
  assert.equal(await w.sweep(16), 0, 'sweeps still skip the pair');
  assert.equal(w.fatalAlerts(), 1);

  // The other way round: a copy read while the pair was marked, saved after the probe cleared the mark.
  const readBeforeClear = link();
  assert.ok(readBeforeClear.metadata?.missingRemote);
  w.state.freshGone = false;
  assert.equal((await w.fromJira()).status, 'COMPLETED');
  assert.equal(w.mark(), null, 'the probe cleared the mark');
  w.db.saveSyncLink({ ...readBeforeClear, jiraChecksum: 'saved-later' });
  assert.equal(w.mark(), null, 'the save does not bring the mark back');
  assert.ok(await w.sweep(16) > 0, 'sweeps reach the pair again');
});

test('JFSHD-124: a probe does not clear the mark when another slot met the 404 again while the probe read', async t => {
  const w = world(t);
  await w.markedPair('fresh');
  w.state.freshGone = false; // the probe's reads both answer 200 ...
  const realProbe = w.engine.linkRecordsReadable.bind(w.engine);
  let newer: Promise<{ status: string }> | undefined;
  w.engine.linkRecordsReadable = async (link: any) => {
    const readable = await realProbe(link);
    // ... but before it can clear, the ticket is gone again and a job in another slot meets the 404.
    w.state.freshGone = true;
    newer = w.fromFresh();
    await newer;
    return readable;
  };
  assert.equal((await w.fromJira()).status, 'COMPLETED');
  assert.equal((await newer!).status, 'FAILED');
  assert.ok(w.mark(), 'the older reads do not undo the newer 404');
  assert.equal(await w.sweep(16), 0, 'sweeps still skip the pair');

  w.engine.linkRecordsReadable = realProbe;
  w.state.freshGone = false;
  assert.equal((await w.fromJira()).status, 'COMPLETED');
  assert.equal(w.mark(), null, 'a probe with no 404 during its reads clears the mark');
  w.state.freshGone = true;
  assert.equal((await w.fromFresh()).status, 'FAILED');
  assert.ok(w.mark(), 'a 404 after the clear marks the pair again');
});

test('saveSyncLink writes the given mark only for a new link and otherwise leaves metadata as given', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveConnectedIntegration(db, rule());
  const raw = (db as any).db;
  const base = { integrationId: 'rule', jiraIssueId: '1', freshTicketId: 1, lastSyncedAt: '' };
  const missingRemote = { since: '2026-11-27T10:00:00.000Z', error: 'HTTP 404' };
  db.saveSyncLink({ ...base, id: 'seeded', jiraIssueKey: 'P-1', metadata: { missingRemote } } as any);
  assert.deepEqual(db.getSyncLinkById('rule', 'seeded')!.metadata, { missingRemote }, 'a new link takes the mark it is saved with');
  db.saveSyncLink({ ...base, id: 'seeded', jiraIssueKey: 'P-1', metadata: undefined } as any);
  assert.deepEqual(db.getSyncLinkById('rule', 'seeded')!.metadata, { missingRemote }, 'an update without metadata keeps the mark');

  db.saveSyncLink({ ...base, id: 'plain', jiraIssueKey: 'P-2', freshTicketId: 2 } as any);
  db.saveSyncLink({ ...base, id: 'plain', jiraIssueKey: 'P-2', freshTicketId: 2, metadata: { missingRemote } } as any);
  assert.equal(raw.prepare("SELECT metadata FROM sync_links WHERE id = 'plain'").get().metadata, '{}', 'an update cannot set the mark');
  db.saveSyncLink({ ...base, id: 'plain', jiraIssueKey: 'P-2', freshTicketId: 2, metadata: { pendingPostCreate: true } } as any);
  assert.equal(raw.prepare("SELECT metadata FROM sync_links WHERE id = 'plain'").get().metadata, '{"pendingPostCreate":true}', 'unmarked metadata is written as given');
  db.saveSyncLink({ ...base, id: 'plain', jiraIssueKey: 'P-2', freshTicketId: 2 } as any);
  assert.equal(raw.prepare("SELECT metadata FROM sync_links WHERE id = 'plain'").get().metadata, null);

  raw.prepare("UPDATE sync_links SET metadata = 'not json' WHERE id = 'plain'").run();
  db.saveSyncLink({ ...base, id: 'plain', jiraIssueKey: 'P-2', freshTicketId: 2, metadata: { pendingPostCreate: true } } as any);
  assert.deepEqual(db.getSyncLinkById('rule', 'plain')!.metadata, { pendingPostCreate: true }, 'corrupt stored metadata does not block a save');
});

test('the probe uses the pair\'s own rule, not the rule of the completed job', async t => {
  const w = world(t);
  await w.markedPair('fresh');
  const otherSite = addFreshConnection(w.db, { name: 'Other site', config: { domain: 'other.freshservice.com' } });
  saveConnectedIntegration(w.db, rule({ id: 'rule2', name: 'Rule 2' }), { jiraConnectionId: w.ids.jiraConnectionId, freshConnectionId: otherSite });
  const otherCalls: string[] = [];
  const otherFresh: any = new Proxy({}, { get: (_target, name) => name === 'then' ? undefined : () => { otherCalls.push(String(name)); return Promise.reject(httpError(404)); } });
  w.clientsFor.set('rule2', { jiraClient: w.jiraClient, freshClient: otherFresh, jiraConnectionId: w.ids.jiraConnectionId, freshConnectionId: otherSite });

  const job = await w.push('POLL_SYNC', { integrationId: 'rule2', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  assert.equal(job.status, 'COMPLETED', 'the other rule only reports the pair as linked elsewhere');
  assert.ok(w.mark(), 'the ticket is still missing on its own site');
  w.state.freshGone = false;
  await w.push('POLL_SYNC', { integrationId: 'rule2', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  assert.equal(w.mark(), null);
  assert.deepEqual(otherCalls.filter(name => name === 'getTicket'), [], 'the other connection was never asked for the ticket');
});

test('healthy pairs cost nothing extra: an unmarked pair is not probed', async t => {
  const w = world(t);
  let probes = 0;
  const real = w.engine.linkRecordsReadable.bind(w.engine);
  w.engine.linkRecordsReadable = (link: any) => { probes++; return real(link); };
  await w.healthyPair();
  assert.equal((await w.fromJira('MANUAL_SYNC')).status, 'COMPLETED');
  assert.equal(probes, 0);
});

test('SyncEngine.linkRecordsReadable: true only when both records are readable', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const engine: any = new SyncEngine(db, {} as any);
  const link = { integrationId: 'rule', jiraIssueKey: 'P-1', freshTicketId: 7 } as any;
  const ok = (value: unknown) => async () => value;
  const fail = async () => { throw httpError(404); };
  const cases: Array<[string, any, boolean]> = [
    ['both readable', { getIssue: ok({ key: 'P-1' }), getTicket: ok({ id: 7 }) }, true],
    ['issue rejects', { getIssue: fail, getTicket: ok({ id: 7 }) }, false],
    ['ticket rejects', { getIssue: ok({ key: 'P-1' }), getTicket: fail }, false],
    ['ticket reported as deleted', { getIssue: ok({ key: 'P-1' }), getTicket: ok({ id: 7, deleted: true }) }, false],
    ['ticket id mismatch', { getIssue: ok({ key: 'P-1' }), getTicket: ok({ id: 8 }) }, false],
    ['issue without a key', { getIssue: ok({}), getTicket: ok({ id: 7 }) }, false]
  ];
  for (const [name, c, expected] of cases) {
    engine.getClients = () => ({ jiraClient: { getIssue: c.getIssue }, freshClient: { getTicket: c.getTicket } });
    assert.equal(await engine.linkRecordsReadable(link), expected, name);
  }
  engine.getClients = () => null;
  assert.equal(await engine.linkRecordsReadable(link), false, 'no clients for the rule');
});
