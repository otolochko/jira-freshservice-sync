import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, SyncLinkMetadata } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

// Poll Now (JFSHD-121): in-memory requests of the polling scheduler, POST /api/integrations/:id/poll, the per-rule
// summary of GET /api/integrations and the rule filter of GET /api/links.

const TOKEN = 'poll-now-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const raw = (db: AppDatabase): any => (db as any).db;

function rule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rule', enabled: true, direction: 'JIRA_TO_FRESH', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    jiraConnectionId: 'jira', freshConnectionId: 'fresh',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...overrides
  };
}

// --- The scheduler ---

function pollingFixture(overrides: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  db.saveIntegration(rule(overrides));
  const calls: string[] = [];
  const clients = {
    jiraConnectionId: 'jira', freshConnectionId: 'fresh',
    jiraClient: { searchIssues: async (..._args: unknown[]): Promise<any> => { calls.push('jira'); return { issues: [{ key: 'P-1' }], isLast: true }; } },
    freshClient: { getUpdatedTickets: async (..._args: unknown[]): Promise<any> => { calls.push('fresh'); return [{ id: 1 }]; } }
  };
  let clock = Date.now();
  const limits = new RateLimitPause(() => clock);
  const pause = { paused: false };
  const polling = new PollingService(db, { getClients: () => clients } as any, { isPaused: () => pause.paused }, limits);
  return { db, calls, clients, limits, pause, polling, tick: (ms: number) => { clock += ms; } };
}

test('a requested direction runs on the next pass even when it is not due, and the request is used once', async () => {
  const f = pollingFixture({ direction: 'BIDIRECTIONAL' });
  try {
    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['jira', 'fresh']);
    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['jira', 'fresh'], 'not due');

    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: false, running: false });
    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: true, running: false }, 'already pending, nothing running');
    await f.polling.runOnce();
    assert.deepEqual(f.calls, ['jira', 'fresh', 'jira'], 'only the requested direction');
    await f.polling.runOnce();
    assert.equal(f.calls.length, 3, 'used once');
    assert.ok(f.db.getPollingStates().every(state => Date.parse(state.nextRunAt) > Date.now()), 'the forced cycle completed normally');

    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']), { coalesced: false, running: false });
    await f.polling.runOnce();
    assert.deepEqual(f.calls.slice(3), ['jira', 'fresh']);
  } finally { f.db.close(); }
});

test('requests while a cycle of the rule runs coalesce into exactly one more cycle after it', async () => {
  const f = pollingFixture();
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.clients.jiraClient.searchIssues = async () => {
    f.calls.push('jira');
    if (f.calls.length === 1) { started(); await held; }
    return { issues: [{ key: 'P-1' }], isLast: true };
  };
  try {
    const first = f.polling.runOnce();
    await entered;
    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: true, running: true }, 'a cycle of the rule is running');
    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: true, running: true });
    assert.deepEqual(f.polling.requestPoll('other', ['JIRA_TO_FRESH']), { coalesced: false, running: false }, 'another rule is not running');
    assert.equal(f.polling.runOnce(), first, 'no overlapping pass');
    release();
    await first;
    assert.equal(f.calls.length, 1);
    const state = f.db.getPollingStates()[0]!;
    assert.ok(state.lastCompletedAt && Date.parse(state.nextRunAt) > Date.now(), 'completePollingCycle wrote the next run time');

    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'one follow-up cycle despite the written next run time');
    await f.polling.runOnce();
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'repeated clicks did not multiply cycles');
  } finally { f.db.close(); }
});

test('a request waits while the site is rate limited, sync is paused or the rule is outside its hours, then runs once', async () => {
  const f = pollingFixture();
  try {
    await f.polling.runOnce();
    assert.equal(f.calls.length, 1);

    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    f.limits.pause('jira', 60);
    await f.polling.runOnce();
    assert.equal(f.calls.length, 1, 'rate limited: not taken');
    f.pause.paused = true;
    f.tick(61_000);
    await f.polling.runOnce();
    assert.equal(f.calls.length, 1, 'paused for maintenance: not taken');
    f.pause.paused = false;

    // 2025-01-04 is a Saturday, 2025-01-06 a Monday (both before the next run time the first cycle wrote).
    f.db.saveIntegration(rule({ workingOnWeekends: false }));
    await f.polling.runOnce(new Date('2025-01-04T12:00:00Z'));
    assert.equal(f.calls.length, 1, 'outside the operating hours: not taken');
    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: true, running: false }, 'still pending');

    await f.polling.runOnce(new Date('2025-01-06T12:00:00Z'));
    assert.equal(f.calls.length, 2, 'taken once every gate allows it');
    await f.polling.runOnce(new Date('2025-01-06T12:00:00Z'));
    assert.equal(f.calls.length, 2, 'used up');
  } finally { f.db.close(); }
});

test('requests of deleted or disabled rules and of directions a rule no longer polls are dropped; stop() drops all', async () => {
  const f = pollingFixture({ direction: 'BIDIRECTIONAL' });
  try {
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2);

    f.polling.requestPoll('gone', ['JIRA_TO_FRESH']);
    f.polling.requestPoll('rule', ['FRESH_TO_JIRA']);
    f.db.saveIntegration(rule({ direction: 'JIRA_TO_FRESH' }));
    await f.polling.runOnce();
    f.db.saveIntegration(rule({ direction: 'BIDIRECTIONAL' }));
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'the dropped direction did not run when it came back');
    assert.deepEqual(f.polling.requestPoll('gone', ['JIRA_TO_FRESH']), { coalesced: false, running: false }, 'the request of a deleted rule was dropped');

    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    f.db.saveIntegration(rule({ direction: 'BIDIRECTIONAL', enabled: false }));
    await f.polling.runOnce();
    f.db.saveIntegration(rule({ direction: 'BIDIRECTIONAL' }));
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'a disabled rule drops its requests');

    assert.equal(f.polling.accepting, false, 'not started');
    f.polling.start();
    assert.equal(f.polling.accepting, true);
    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    await f.polling.stop();
    assert.equal(f.polling.accepting, false, 'stopping');
    assert.deepEqual(f.polling.requestPoll('rule', ['JIRA_TO_FRESH']), { coalesced: false, running: false }, 'stop() cleared the requests');
  } finally { f.db.close(); }
});

test('a request whose cycle a pause abandons is put back and runs after the resume, although its direction is not due', async () => {
  const f = pollingFixture();
  try {
    await f.polling.runOnce();
    assert.equal(f.calls.length, 1);
    const completed = f.db.getPollingStates()[0]!;
    assert.ok(Date.parse(completed.nextRunAt) > Date.now(), 'not due');

    f.polling.requestPoll('rule', ['JIRA_TO_FRESH']);
    const searchIssues = f.clients.jiraClient.searchIssues;
    f.clients.jiraClient.searchIssues = async (...args: unknown[]) => {
      const page = await searchIssues(...args);
      f.pause.paused = true; // the pause starts while the forced cycle reads its page
      return page;
    };
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'the request was taken');
    const abandoned = f.db.getPollingStates()[0]!;
    assert.deepEqual([abandoned.lastCompletedAt, abandoned.nextRunAt, abandoned.cursor], [completed.lastCompletedAt, completed.nextRunAt, completed.cursor],
      'abandoned: neither completed nor failed');

    f.clients.jiraClient.searchIssues = searchIssues;
    await f.polling.runOnce();
    assert.equal(f.calls.length, 2, 'held while paused');
    // A completion is stamped to the millisecond, and a fast runner completes the first cycle and the next one within the
    // same one: mark the stored stamp, so only a completion of the next cycle changes it.
    raw(f.db).prepare("UPDATE polling_state SET last_completed_at = 'before the resume' WHERE integration_id = 'rule'").run();
    f.pause.paused = false;
    await f.polling.runOnce();
    assert.equal(f.calls.length, 3, 'the request survived the abandoned cycle');
    assert.notEqual(f.db.getPollingStates().find(state => state.integrationId === 'rule')!.lastCompletedAt, 'before the resume', 'completed now');
    await f.polling.runOnce();
    assert.equal(f.calls.length, 3, 'and is used once');
  } finally { f.db.close(); }
});

// --- POST /api/integrations/:id/poll ---

async function apiFixture(options: { pollingService?: unknown; noPolling?: boolean; now?: number; db?: AppDatabase; syncEngine?: SyncEngine } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = options.db ?? new AppDatabase(':memory:');
  const requests: Array<[string, string[]]> = [];
  const service = { accepting: true, coalesced: false, running: false,
    requestPoll(id: string, directions: string[]) { requests.push([id, directions]); return { coalesced: this.coalesced, running: this.running }; } };
  const clientsOf: Record<string, unknown> = {};
  let clock = Date.parse('2030-01-02T12:00:00Z');
  const limits = new RateLimitPause(() => clock);
  const app = Fastify();
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db),
    syncEngine: options.syncEngine ?? { getClients: (id: string) => clientsOf[id] ?? null } as unknown as SyncEngine, rateLimitPause: limits,
    pollingService: options.noPolling ? undefined : (options.pollingService ?? service) as PollingService,
    ...(options.now ? { now: () => options.now! } : {})
  });
  await app.ready();
  const connect = (id: string) => { clientsOf[id] = { jiraConnectionId: `${id}-jira`, freshConnectionId: `${id}-fresh` }; };
  return {
    app, db, requests, service, limits, connect,
    tick: (ms: number) => { clock += ms; },
    poll: (id: string, headers: Record<string, string> = admin) => app.inject({ method: 'POST', url: `/api/integrations/${id}/poll`, headers }),
    async close() {
      await app.close();
      if (!options.db) db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

test('POST /api/integrations/:id/poll: auth, 503, 404, every 409 with its fields, and 202 with the polled directions', async () => {
  const f = await apiFixture();
  try {
    f.db.saveIntegration(rule({ id: 'both', direction: 'BIDIRECTIONAL' }));
    f.connect('both');
    assert.equal((await f.poll('both', {})).statusCode, 401);
    assert.equal((await f.poll('both', { authorization: 'Bearer wrong' })).statusCode, 401);

    const unknown = await f.poll('missing');
    assert.equal(unknown.statusCode, 404);
    assert.deepEqual(unknown.json(), { error: 'Integration not found' });

    setMaintenancePaused(f.db, true);
    assert.equal((await f.poll('missing')).statusCode, 404, 'an unknown rule is 404 also while paused');
    const paused = await f.poll('both');
    assert.equal(paused.statusCode, 409);
    assert.deepEqual(paused.json(), { error: 'Sync is paused for maintenance; resume it before polling',
      maintenance: { detail: 'Sync is paused for maintenance', until: null } });
    setMaintenancePaused(f.db, false);

    f.db.saveIntegration(rule({ id: 'off', enabled: false }));
    f.connect('off');
    const disabled = await f.poll('off');
    assert.equal(disabled.statusCode, 409);
    assert.deepEqual(disabled.json(), { error: 'The integration rule is disabled; enable it before polling' });

    f.db.saveIntegration(rule({ id: 'unconnected' }));
    const noClients = await f.poll('unconnected');
    assert.equal(noClients.statusCode, 409);
    assert.deepEqual(noClients.json(), { error: 'Jira and Freshworks connections are required for polling' });

    // Rate limits: refused only when every site the rule polls is held back.
    f.limits.pause('both-jira', 60);
    const partly = await f.poll('both');
    assert.equal(partly.statusCode, 202, 'the Freshworks direction can still run');
    f.limits.pause('both-fresh', 30);
    const limited = await f.poll('both');
    assert.equal(limited.statusCode, 409);
    assert.deepEqual(limited.json(), {
      error: 'The Jira or Freshworks site of this rule is rate limited; polling resumes on its own when the limit ends',
      pausedUntil: '2030-01-02T12:00:30.000Z'
    });
    f.tick(31_000);

    const accepted = await f.poll('both');
    assert.equal(accepted.statusCode, 202);
    assert.deepEqual(accepted.json(), { success: true, coalesced: false, running: false, directions: ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] });
    f.service.coalesced = true;
    f.db.saveIntegration(rule({ id: 'one', direction: 'FRESH_TO_JIRA' }));
    f.connect('one');
    const coalesced = await f.poll('one');
    assert.equal(coalesced.statusCode, 202);
    assert.deepEqual(coalesced.json(), { success: true, coalesced: true, running: false, directions: ['FRESH_TO_JIRA'] });
    f.service.running = true;
    assert.deepEqual((await f.poll('one')).json(), { success: true, coalesced: true, running: true, directions: ['FRESH_TO_JIRA'] });
    assert.deepEqual(f.requests, [['both', ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']], ['both', ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']], ['one', ['FRESH_TO_JIRA']], ['one', ['FRESH_TO_JIRA']]],
      'only accepted requests reach the scheduler');

    f.service.accepting = false;
    const stopping = await f.poll('both');
    assert.equal(stopping.statusCode, 503);
    assert.deepEqual(stopping.json(), { error: 'Polling is not running' });
  } finally { await f.close(); }

  const none = await apiFixture({ noPolling: true });
  try {
    none.db.saveIntegration(rule());
    none.connect('rule');
    assert.equal((await none.poll('rule')).statusCode, 503, 'no polling service');
    assert.equal((await none.poll('missing')).statusCode, 503, '503 comes first');
  } finally { await none.close(); }
});

test('POST /api/integrations/:id/poll outside the UTC operating hours is 409 with the reason and the next window', async () => {
  // 2030-01-05 is a Saturday.
  const f = await apiFixture({ now: Date.parse('2030-01-05T12:00:00Z') });
  try {
    f.db.saveIntegration(rule({ workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00' }));
    f.connect('rule');
    const res = await f.poll('rule');
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), {
      error: 'Outside the operating hours of this rule: Weekend execution disabled (paused until Monday 2030-01-07 08:00 UTC)',
      reason: 'Weekend execution disabled (paused until Monday 2030-01-07 08:00 UTC)',
      nextAvailable: '2030-01-07T08:00:00.000Z'
    });
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('POST /api/integrations/:id/poll is 409 for a rule whose connection cannot be read, without quoting its stored text (JFSHD-139)', async () => {
  const db = new AppDatabase(':memory:');
  const f = await apiFixture({ db, syncEngine: new SyncEngine(db) });
  try {
    const jiraConnectionId = addJiraConnection(db, { config: { baseUrl: 'https://jira.example.invalid' } });
    const freshConnectionId = addFreshConnection(db, { config: { domain: 'fresh.example.invalid' } });
    db.saveIntegration(rule({ jiraConnectionId, freshConnectionId }));
    raw(db).prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(jiraConnectionId);
    const res = await f.poll('rule');
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /cannot be read/);
    assert.doesNotMatch(res.body, /SECRET/);
    assert.deepEqual(f.requests, []);
  } finally {
    await f.close();
    db.close();
  }
});

test('Poll Now end to end: the running scheduler takes the request on its next pass, without the route running a pass', async () => {
  const db = new AppDatabase(':memory:');
  const calls: string[] = [];
  const clients = {
    jiraConnectionId: 'jira', freshConnectionId: 'fresh',
    jiraClient: { searchIssues: async () => { calls.push('jira'); return { issues: [], isLast: true }; } },
    freshClient: { getUpdatedTickets: async () => { calls.push('fresh'); return []; } }
  };
  const engine = { getClients: () => clients } as unknown as SyncEngine;
  const polling = new PollingService(db, engine);
  const f = await apiFixture({ pollingService: polling, db });
  const waitFor = async (count: number) => {
    for (let i = 0; i < 100 && calls.length < count; i++) await new Promise(resolve => setTimeout(resolve, 50));
  };
  try {
    db.saveIntegration(rule());
    f.connect('rule');
    polling.start();
    await waitFor(1);
    assert.deepEqual(calls, ['jira'], 'the first pass polled the new rule');
    const res = await f.poll('rule');
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json(), { success: true, coalesced: false, running: false, directions: ['JIRA_TO_FRESH'] });
    await waitFor(2);
    assert.deepEqual(calls, ['jira', 'jira'], 'polled again although the interval has not passed');
  } finally {
    await polling.stop();
    await f.close();
    db.close();
  }
});

// --- GET /api/integrations summary, GET /api/links?integrationId ---

test('GET /api/integrations returns a summary per rule: its links and exactly the PENDING and FAILED jobs a delete removes', async () => {
  const f = await apiFixture();
  try {
    for (const id of ['r1', 'r2', 'r3']) f.db.saveIntegration(rule({ id, name: id }));
    const link = (id: string, integrationId: string, fresh: number) =>
      f.db.saveSyncLink({ id, integrationId, jiraIssueId: id, jiraIssueKey: `P-${fresh}`, freshTicketId: fresh, lastSyncedAt: '' });
    link('a', 'r1', 1); link('b', 'r1', 2); link('c', 'r2', 3);
    f.db.enqueuePollingEntities('r1', 'JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3']);
    f.db.enqueuePollingEntities('r2', 'FRESH_TO_JIRA', [1, 2, 3]);
    f.db.enqueuePollingEntities('deleted-rule', 'JIRA_TO_FRESH', ['P-9']);
    const setStatus = (status: string, where: string) => raw(f.db).prepare(`UPDATE queue_jobs SET status = ? WHERE ${where}`).run(status);
    setStatus('FAILED', "json_extract(payload, '$.jiraKey') = 'P-3'");
    setStatus('COMPLETED', "json_extract(payload, '$.freshTicketId') = 1");
    setStatus('PROCESSING', "json_extract(payload, '$.freshTicketId') = 2");
    raw(f.db).prepare("INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at) VALUES ('bad', 'POLL_SYNC', 'not json', 'PENDING', 0, 5, ?)").run(new Date().toISOString());

    const res = await f.app.inject({ url: '/api/integrations', headers: admin });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.integrations.map((item: IntegrationRule) => item.id).sort(), ['r1', 'r2', 'r3']);
    assert.ok(body.integrations.every((item: Record<string, unknown>) => !('links' in item) && !('summary' in item)), 'the rule rows stay as stored');
    // currentVersion (JFSHD-127): each rule's latest revision, here its creation.
    assert.deepEqual(body.summary, {
      r1: { links: 2, pendingJobs: 2, failedJobs: 1, currentVersion: 1 },
      r2: { links: 1, pendingJobs: 1, failedJobs: 0, currentVersion: 1 },
      r3: { links: 0, pendingJobs: 0, failedJobs: 0, currentVersion: 1 }
    });

    const removed = await f.app.inject({ method: 'DELETE', url: '/api/integrations/r1', headers: admin });
    assert.deepEqual(removed.json(), { success: true, jobsRemoved: 3 }, 'the summary counts what the delete removes');
  } finally { await f.close(); }
});

test('GET /api/links?integrationId narrows the list, the search and the attention filter to one rule', async () => {
  const f = await apiFixture();
  try {
    for (const id of ['r1', 'r2']) f.db.saveIntegration(rule({ id, name: id }));
    const add = (id: string, integrationId: string, key: string, fresh: number, at: string, metadata?: SyncLinkMetadata) => {
      f.db.saveSyncLink({ id, integrationId, jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '', metadata });
      raw(f.db).prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run(at, id);
    };
    const review: SyncLinkMetadata = { creationRecoveryNeedsReview: true };
    add('a', 'r1', 'SD-101', 10, '2026-01-01T00:00:00.000Z');
    add('b', 'r1', 'SD-12', 105, '2026-01-03T00:00:00.000Z', review);
    add('c', 'r2', 'OPS-1', 1023, '2026-01-02T00:00:00.000Z', review);
    add('d', 'r2', 'SD-77', 2000, '2026-01-04T00:00:00.000Z');

    const list = async (query: string) => {
      const res = await f.app.inject({ url: `/api/links?${query}`, headers: admin });
      assert.equal(res.statusCode, 200, query);
      const body = res.json();
      return [body.total, body.links.map((l: { id: string }) => l.id)];
    };
    assert.deepEqual(await list('integrationId=r1'), [2, ['b', 'a']]);
    assert.deepEqual(await list('integrationId=r2&limit=1&offset=1'), [2, ['c']]);
    // Ticket 10 itself comes first (an exact match), then the partial matches newest first.
    assert.deepEqual(await list('q=10'), [3, ['a', 'b', 'c']], 'without the rule: key or ticket matches of every rule');
    assert.deepEqual(await list('q=10&integrationId=r1'), [2, ['a', 'b']], 'the rule narrows both search terms');
    assert.deepEqual(await list('q=10&integrationId=r2'), [1, ['c']]);
    assert.deepEqual(await list('q=sd&integrationId=r2'), [1, ['d']]);
    assert.deepEqual(await list('attention=1'), [2, ['b', 'c']]);
    assert.deepEqual(await list('attention=1&integrationId=r2'), [1, ['c']]);
    assert.deepEqual(await list('attention=1&q=sd&integrationId=r2'), [0, []]);
    assert.deepEqual(await list('integrationId=unknown'), [0, []]);
    for (const query of ['integrationId=', `integrationId=${'x'.repeat(201)}`]) {
      const bad = await f.app.inject({ url: `/api/links?${query}`, headers: admin });
      assert.equal(bad.statusCode, 400, query);
    }
  } finally { await f.close(); }
});
