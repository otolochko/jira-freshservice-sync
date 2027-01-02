import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { linkState, mappingSignatures, pendingWork } from '../services/sync/linkSnapshots.js';
import type { IntegrationRule, PendingWork, SyncLink, SyncLinkMetadata } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

// JFSHD-227: the sweep, the resync and the save of a rule read its links in pages, and the "Needs attention" list only the
// links it can contain. The links of a large rule do not fit into memory, and reading them at once stops the server.

/** A Jira -> Freshworks rule with the pairs P-1 to P-`count`, whose links are read in pages of two. */
function fixture(t: TestContext, count: number) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule = {
    id: 'rule', name: 'Pages', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS', jiraProjectKey: 'P', jiraIssueType: 'Task',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], priorityMappings: [], fieldMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, ...addConnections(db)
  } as unknown as IntegrationRule;
  db.saveIntegration(rule);
  const save = (n: number, metadata?: SyncLinkMetadata) =>
    db.saveSyncLink({ id: `link-${n}`, integrationId: 'rule', jiraIssueId: String(n), jiraIssueKey: `P-${n}`, freshTicketId: n, lastSyncedAt: '', metadata });
  for (let n = 1; n <= count; n++) save(n);
  const raw = (db as any).db;
  const engine = new SyncEngine(db);
  engine.getClients = () => ({ jiraClient: { searchIssues: async () => ({ issues: [], isLast: true }) }, freshClient: {},
    jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId }) as any;
  /** Called in the turn of the event loop that follows each page, with the number of the page. */
  let between = (_page: number): void => {};
  const pages = db.syncLinkPages.bind(db);
  db.syncLinkPages = function* (id, options) {
    let page = 0;
    assert.equal(options?.size, undefined, 'the server reads pages of the default size');
    for (const links of pages(id, { ...options, size: 2 })) {
      setImmediate(() => between(++page)); // Queued before the turn the reader of this page asks for.
      yield links;
    }
  };
  return {
    db, raw, rule, engine, save,
    betweenPages: (act: (page: number) => void) => { between = act; },
    unlink: (n: number) => raw.prepare('DELETE FROM sync_links WHERE id = ?').run(`link-${n}`),
    damage: (n: number) => raw.prepare("UPDATE sync_links SET metadata = '{broken' || COALESCE(metadata, '') WHERE id = ?").run(`link-${n}`),
    queued: () => (raw.prepare("SELECT payload FROM queue_jobs WHERE status = 'PENDING' ORDER BY rowid").all() as Array<{ payload: string }>)
      .map(row => JSON.parse(row.payload).jiraKey as string)
  };
}

test('the links of a rule come in pages, once and in the order they were linked, also when they change in between', t => {
  const f = fixture(t, 5);
  const keys = (options?: { size: number }) => [...AppDatabase.prototype.syncLinkPages.call(f.db, 'rule', options)].map(links => links.map(link => link.jiraIssueKey));
  assert.deepEqual(keys({ size: 2 }), [['P-1', 'P-2'], ['P-3', 'P-4'], ['P-5']]);
  assert.deepEqual(keys({ size: 5 }), [['P-1', 'P-2', 'P-3', 'P-4', 'P-5']], 'no empty page after a full last one');
  assert.deepEqual(keys(), [['P-1', 'P-2', 'P-3', 'P-4', 'P-5']]);
  assert.deepEqual([...f.db.syncLinkPages('other')], []);

  const seen: string[] = [];
  for (const links of f.db.syncLinkPages('rule')) {
    seen.push(...links.map(link => link.jiraIssueKey));
    // A sync saves the pairs it has just read, an operator unlinks one and links another.
    for (const link of links) f.db.saveSyncLink(link);
    if (links.some(link => link.jiraIssueKey === 'P-1')) { f.unlink(4); f.save(6); }
  }
  assert.deepEqual(seen, ['P-1', 'P-2', 'P-3', 'P-5'], 'not the pair linked meanwhile');

  for (let n = 7; n <= 502; n++) f.save(n);
  assert.deepEqual(keys().map(page => page.length), [500, 1]);
});

test('a sweep gives the server a turn after each page and completes after the last', async t => {
  const f = fixture(t, 5);
  const turns: unknown[] = [];
  f.betweenPages(page => turns.push([page, f.queued().length, f.db.getPollingStates()[0].lastReconciledAt]));
  await new PollingService(f.db, f.engine).runOnce();
  assert.deepEqual(turns, [[1, 2, undefined], [2, 4, undefined], [3, 5, undefined]]);
  assert.deepEqual(f.queued(), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']);
  const state = f.db.getPollingStates()[0];
  assert.ok(state.lastCompletedAt && state.lastReconciledAt && state.lastClosedReconciledAt);
});

test('a pair unlinked between two pages of a sweep gets no job', async t => {
  const f = fixture(t, 5);
  f.betweenPages(page => { if (page === 1) f.unlink(3); });
  await new PollingService(f.db, f.engine).runOnce();
  assert.deepEqual(f.queued(), ['P-1', 'P-2', 'P-4', 'P-5'], 'its job would create a second counterpart');
});

test('a page is decided by what is stored at its turn: a delivery reserved meanwhile keeps a closed pair in the active sweep', async t => {
  const f = fixture(t, 0);
  for (let n = 1; n <= 5; n++) f.save(n, { jiraSnapshot: { statusCategory: 'done' }, freshSnapshot: { status: 5 } });
  const now = new Date().toISOString();
  f.db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', now);
  f.raw.prepare('UPDATE polling_state SET last_closed_reconciled_at = ?').run(now);
  f.betweenPages(page => { if (page === 1) f.db.beginSideEffectIntent('k', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule', linkId: 'link-3', sourceId: 's', marker: 'm' }); });
  await new PollingService(f.db, f.engine).runOnce();
  assert.deepEqual(f.queued(), ['P-3']);
});

for (const [what, change] of Object.entries<(f: ReturnType<typeof fixture>, polling: PollingService) => void>({
  'the rule is disabled': f => { f.db.saveIntegration({ ...f.rule, enabled: false }); },
  'the rule turns to the other direction': f => { f.db.saveIntegration({ ...f.rule, direction: 'FRESH_TO_JIRA' }); },
  'the rule is deleted': f => { f.db.deleteIntegration('rule'); },
  'the server stops': (_f, polling) => { void polling.stop(); },
  'maintenance starts': () => {}
})) {
  test(`${what} between two pages of a sweep: the cycle ends there without a checkpoint or a sweep time`, async t => {
    const f = fixture(t, 5);
    let paused = false;
    const lines: string[] = [];
    const polling = new PollingService(f.db, f.engine, { isPaused: () => paused,
      traceSink: { write: trace => { lines.push(...JSON.parse(trace.body).map((line: { msg: string }) => line.msg)); } } });
    f.betweenPages(page => { if (page === 1) { change(f, polling); paused = what === 'maintenance starts'; } });
    polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    await polling.runOnce();
    assert.deepEqual(f.queued(), what === 'the rule is deleted' ? [] : ['P-1', 'P-2']);
    const state = f.db.getPollingStates()[0];
    assert.deepEqual([state?.lastCompletedAt, state?.lastReconciledAt, state?.lastClosedReconciledAt, state?.lastError], [undefined, undefined, undefined, undefined]);
    assert.deepEqual(lines.slice(-2).map(line => line.split(/: | or /)[0]), ['Linked sweep (active and closed pairs)', 'Cycle abandoned'], 'the trace names the jobs queued before the end');
    assert.match(lines.at(-2)!, /: 2 records queued at SWEEP tier$/);

    if (!paused) return;
    // The Poll Now request was put back, so it is taken after the pause although the next regular cycle is far away.
    f.raw.prepare("UPDATE polling_state SET next_run_at = '2100-01-01T00:00:00Z'").run();
    f.betweenPages(() => {});
    paused = false;
    await polling.runOnce();
    assert.deepEqual(f.queued(), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5'], 'the waiting ones are not queued twice');
    assert.ok(f.db.getPollingStates()[0].lastReconciledAt);
  });
}

test('a pair linked while a resync is queued is not part of it', async t => {
  const f = fixture(t, 5);
  f.betweenPages(page => { if (page === 1) f.save(6); });
  assert.deepEqual(await f.engine.enqueueResync('rule'), { total: 5, queued: 5, alreadyQueued: 0 });
  assert.ok(!f.queued().includes('P-6'), 'a resync overwrites fields, and a manual link promises to copy nothing');
});

test('a resync queues its pairs page by page; one unlinked in between gets no job and is not counted', async t => {
  const f = fixture(t, 5);
  f.db.enqueueResyncLinks('rule', [f.db.getSyncLinkById('rule', 'link-2')!]);
  const waiting: number[] = [];
  f.betweenPages(page => { waiting.push(f.queued().length); if (page === 1) f.unlink(4); });
  assert.deepEqual(await f.engine.enqueueResync('rule'), { total: 4, queued: 3, alreadyQueued: 1 });
  assert.deepEqual(f.queued(), ['P-2', 'P-1', 'P-3', 'P-5']);
  assert.deepEqual(waiting, [2, 4]);
  assert.deepEqual(f.db.searchLogRuns({ limit: 5, filters: {} }).runs.map(run => run.message), ['Resync queued for 3 linked records (1 already queued)']);
});

test('a rule deleted between two pages of its resync leaves no job behind', async t => {
  const f = fixture(t, 5);
  f.betweenPages(page => { if (page === 1) assert.equal(f.db.deleteIntegration('rule').status, 'removed'); });
  assert.deepEqual(await f.engine.enqueueResync('rule'), { total: 2, queued: 2, alreadyQueued: 0 });
  assert.deepEqual(f.queued(), []);
});

test('the save of a rule records the signatures and mappings of the links on every page, in one step', t => {
  const f = fixture(t, 0);
  for (let n = 1; n <= 5; n++) f.save(n, { jiraSnapshot: { status: 'Open' } });
  f.betweenPages(() => assert.fail('the new rule could be stored by another request before the last page'));
  // SQLite's memory of a prepared statement is freed only after the step: two for each link of a large rule take gigabytes.
  const prepare = f.raw.prepare;
  let prepared = 0;
  f.raw.prepare = (sql: string) => { prepared++; return prepare.call(f.raw, sql); };
  f.engine.initializeMappingSignatures('rule');
  delete f.raw.prepare;
  assert.ok(prepared < 5, `${prepared} statements for five links`);
  for (let n = 1; n <= 5; n++) {
    const { jiraMappingSignatures, freshMappingSignatures, jiraSnapshot } = f.db.getSyncLinkById('rule', `link-${n}`)!.metadata!;
    assert.ok(jiraMappingSignatures?.['@status'] && freshMappingSignatures?.['@status'], `link-${n}`);
    assert.deepEqual(jiraSnapshot?.statusMapping, { of: 'Open', to: 2 }, `link-${n}`);
  }
  f.betweenPages(() => {});
});

test('a save that keeps every mapping reads no link of the rule; one that changes a mapping records the rule before it', async t => {
  const f = fixture(t, 0);
  for (let n = 1; n <= 5; n++) f.save(n, { jiraSnapshot: { status: 'Open' } }); // Links of an earlier version: no signatures, no mappings.
  const previous = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'link-pages-management-token';
  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (previous === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = previous;
  });
  await app.register(apiRoutes, { prefix: '/api', db: f.db, syncEngine: f.engine, migrationEngine: {} as any, alertService: new AlertService(f.db) });
  const pages = f.db.syncLinkPages;
  let reads = 0;
  f.db.syncLinkPages = (...args) => { reads++; return pages(...args); };
  const save = async (change: Partial<IntegrationRule>) => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations', headers: { authorization: 'Bearer link-pages-management-token' },
      payload: JSON.parse(JSON.stringify({ ...f.db.getIntegration('rule'), ...change })) });
    assert.equal(response.statusCode, 200, response.body);
    return reads;
  };

  for (const change of [{ name: 'Renamed' }, { enabled: false }, { enabled: true }, { pollingIntervalSeconds: 600 }, { direction: 'BIDIRECTIONAL' }] as Array<Partial<IntegrationRule>>) {
    assert.equal(await save(change), 0, JSON.stringify(change));
  }
  const before = f.db.getIntegration('rule')!;
  assert.equal(await save({ statusMappings: [{ jiraStatus: 'Open', freshStatus: 3 }] }), 1);
  for (let n = 1; n <= 5; n++) {
    const { jiraMappingSignatures, freshMappingSignatures, jiraSnapshot } = f.db.getSyncLinkById('rule', `link-${n}`)!.metadata!;
    assert.deepEqual([jiraMappingSignatures, freshMappingSignatures], [mappingSignatures(before, 'JIRA_TO_FRESH'), mappingSignatures(before, 'FRESH_TO_JIRA')]);
    assert.deepEqual(jiraSnapshot?.statusMapping, { of: 'Open', to: 2 }, 'so the next run of the pair sends the new status');
  }
  // A mapping of one direction is enough. The links have their signatures now, so the save writes none of them.
  f.raw.prepare("UPDATE sync_links SET last_synced_at = '2026-01-01 00:00:00'").run();
  const row = (n: number, direction: string) => ({ jiraField: `customfield_${n}`, freshField: `cf_${n}`, direction });
  assert.equal(await save({ fieldMappings: [row(1, 'JIRA_TO_FRESH')] as any }), 2);
  assert.equal(await save({ fieldMappings: [row(1, 'JIRA_TO_FRESH'), row(2, 'FRESH_TO_JIRA')] as any }), 3);
  assert.deepEqual(f.raw.prepare('SELECT DISTINCT last_synced_at FROM sync_links').pluck().all(), ['2026-01-01 00:00:00']);
});

test('a link whose metadata cannot be parsed is swept and resynced like an active one, and a rule save leaves it as it is', async t => {
  const f = fixture(t, 5);
  f.damage(4);
  await new PollingService(f.db, f.engine).runOnce();
  assert.deepEqual(f.queued(), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5'], 'only the job of that pair fails');
  assert.ok(f.db.getPollingStates()[0].lastReconciledAt, 'a failed cycle would sweep the first pages again every 30 seconds');
  f.raw.prepare('DELETE FROM queue_jobs').run();
  assert.deepEqual(await f.engine.enqueueResync('rule'), { total: 5, queued: 5, alreadyQueued: 0 });

  assert.throws(() => f.engine.initializeMappingSignatures('rule'), SyntaxError);
  assert.equal(f.raw.prepare("SELECT metadata FROM sync_links WHERE id = 'link-4'").pluck().get(), '{broken');
});

test('the attention list asks only about links with a reason in their metadata or a reserved delivery', t => {
  const f = fixture(t, 0);
  // `pending_reason` is an ordinary custom field of a ticket, not a flag.
  const closed: SyncLinkMetadata = { jiraSnapshot: { status: 'Done', statusCategory: 'done' }, freshSnapshot: { status: 5, customFields: { pending_reason: 'pending' } } };
  // A new kind of unfinished work needs its example here, and a flag that the list finds (PENDING_LINK_SQL).
  const unfinished: Record<PendingWork['kind'], SyncLinkMetadata> = {
    NEEDS_REVIEW: { creationRecoveryNeedsReview: true }, CREATION_RECOVERY: { pendingCreationRecovery: 'JIRA_TO_FRESH' }, POST_CREATE: { pendingPostCreate: true },
    JIRA_TRANSITION: { pendingJiraTransition: 'Done' }, JIRA_DESCRIPTION: { pendingJiraDescription: { expectedHash: 'h' } },
    MARKER_CLEANUP: { pendingMarkerCleanup: { target: 'JIRA', marker: 'm' } }, JIRA_FIELDS: { pendingJiraFields: ['priority'] }
  };
  Object.entries(unfinished).forEach(([kind, metadata], i) => {
    assert.deepEqual(pendingWork(metadata).map(work => work.kind), [kind]);
    f.save(i + 1, { ...closed, pendingJiraFields: [], ...metadata }); // Most pairs keep an empty retry list beside the rest.
  });
  f.save(8, { ...closed, missingRemote: { since: 's', error: 'e' } });
  f.save(20, closed);
  f.db.beginSideEffectIntent('k', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'rule', linkId: 'link-20', sourceId: 's', marker: 'm' });
  // No reason: nothing unfinished, an empty retry list, no metadata. A text that only names a flag is asked about, and not listed.
  f.save(21, closed);
  f.save(22, { ...closed, pendingJiraFields: [] });
  f.save(23);
  f.save(24, { ...closed, omittedDescriptionImages: ['the key "pendingPostCreate" in a text'] });
  f.raw.prepare("UPDATE sync_links SET last_synced_at = '2026-01-01 00:00:00'").run(); // So the list is in the order of the ids.

  const expected = [1, 2, 3, 4, 5, 6, 7, 8, 20].map(n => `link-${n}`).sort();
  const asked: string[] = [];
  const attention = (link: SyncLink) => {
    asked.push(link.id);
    return ['NEEDS_REVIEW', 'MISSING_REMOTE', 'RECOVERY_PENDING'].includes(linkState(link, link.id === 'link-20'));
  };
  const list = (options: { q?: string; limit?: number; offset?: number } = {}) => {
    const { links, total } = f.db.listSyncLinks({ limit: 50, offset: 0, ...options, attention });
    return [links.map(link => link.id), total];
  };
  assert.deepEqual(list(), [expected, 9]);
  assert.deepEqual(asked.sort(), [...expected, 'link-24'].sort());
  assert.deepEqual(list({ limit: 2, offset: 3 }), [expected.slice(3, 5), 9]);
  assert.deepEqual(list({ q: 'p-2' }), [['link-2', 'link-20'], 2], 'the exact key first');

  // A damaged row does not stop the creation of the index, and so the first start of the server.
  f.damage(3);
  f.raw.exec('REINDEX idx_sync_links_pending');
});
