import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import Fastify from 'fastify';
import { AppDatabase, pollJobKey } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { STUCK_AFTER_MS } from '../services/health/inbox.js';
import { jobGroupId } from '../services/health/inboxCause.js';
import type { IntegrationRule, SyncLinkMetadata } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const TOKEN = 'inbox-api-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const NOW = Date.now();
const OLD = new Date(NOW - STUCK_AFTER_MS - 60_000).toISOString().slice(0, 19).replace('T', ' ');
const raw = (db: AppDatabase) => (db as any).db;

async function fixture(options: { dbPath?: string; encryptionKey?: string } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(options.dbPath ?? ':memory:', { encryptionKey: options.encryptionKey });
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine, now: () => NOW
  });
  await app.ready();
  const get = (url: string) => app.inject({ method: 'GET', url, headers: admin });
  return {
    app, db, get,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

function rule(id: string, overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'SD', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: '', updatedAt: '', ...overrides
  };
}

/** Connections 'jira-1' and 'fresh-1' and the connected rule 'r1'. */
function seedRule(db: AppDatabase) {
  addJiraConnection(db, { id: 'jira-1' });
  addFreshConnection(db, { id: 'fresh-1' });
  db.saveIntegration(rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
}

function addLink(db: AppDatabase, id: string, key: string, fresh: number, metadata?: SyncLinkMetadata) {
  db.saveSyncLink({ id, integrationId: 'r1', jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '', metadata });
}

test('GET /api/inbox requires authentication, accepts no query outside the grouped view and answers 503 when the database does not respond', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/inbox' })).statusCode, 401);
    const ok = await f.get('/api/inbox');
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.deepEqual(ok.json(), {
      total: 0, counts: { system: 0, rules: 0, metadata: 0, polling: 0, intents: 0, links: 0, jobs: 0 }, unavailable: [], checkedAt: new Date(NOW).toISOString(),
      items: { system: [], rules: [], metadata: [], polling: [], intents: [], links: [], jobs: [] }
    });
    for (const query of ['?limit=5', '?x=', '?summary=1']) {
      const res = await f.get(`/api/inbox${query}`);
      assert.equal(res.statusCode, 400, query);
      assert.deepEqual(res.json(), { error: 'Invalid inbox query' });
    }
    f.db.ping = () => { throw new Error('locked'); };
    const down = await f.get('/api/inbox');
    assert.equal(down.statusCode, 503);
    assert.deepEqual(down.json(), { error: 'Database is not responding' });
    const health = await f.get('/api/health/details');
    assert.equal(health.statusCode, 503);
    assert.ok(!('inbox' in health.json()));
  } finally { await f.close(); }
});

test('/api/health/details embeds the inbox counts without changing its status or problems', async () => {
  const f = await fixture();
  try {
    seedRule(f.db);
    addLink(f.db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
    f.db.saveIntegration(rule('draft', { enabled: true }));
    const health = (await f.get('/api/health/details')).json();
    const inbox = (await f.get('/api/inbox')).json();
    assert.equal(health.status, 'ok');
    assert.deepEqual(health.problems, []);
    assert.deepEqual(health.inbox, { total: inbox.total, counts: inbox.counts, unavailable: inbox.unavailable });
    assert.deepEqual(health.inbox.counts, { system: 1, rules: 1, metadata: 0, polling: 0, intents: 0, links: 1, jobs: 0 });
    assert.equal(health.inbox.total, 3);
  } finally { await f.close(); }
});

test('GET /api/inbox and /api/health/details are read-only and never return metadata, payloads or unredacted errors', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    addLink(f.db, 'review', 'SD-1', 1, {
      creationRecoveryNeedsReview: true, jiraSnapshot: { description: 'SNAPSHOT-DESCRIPTION-TEXT' } as any,
      pendingMarkerCleanup: { target: 'JIRA', marker: 'MARKER-STRING-VALUE' }, pendingJiraDescription: { expectedHash: 'EXPECTED-HASH-VALUE' }
    });
    raw(f.db).prepare("UPDATE sync_links SET jira_checksum = 'CHECKSUM-VALUE'").run();
    addLink(f.db, 'missing', 'SD-2', 2, { missingRemote: { since: 's', error: 'HTTP 404 at https://x.atlassian.net/rest api_key=abc123 Bearer tok.en' } });
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'SD-3', 'r1', 'jira-1');
    f.db.setCreationIntentSnapshot('JIRA_TO_FRESH', 'SD-3', 'jira-1', { summary: 'SOURCE-SNAPSHOT-TEXT' });
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'SD-4', 'r1', 'jira-1');
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'SD-4', { id: 9, note: 'REMOTE-RESULT-TEXT' }, 'jira-1');
    raw(f.db).prepare('UPDATE creation_intents SET created_at = ?').run(OLD);
    raw(f.db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, dedup_key)
      VALUES ('j1', 'POLL_SYNC', ?, 'FAILED', 5, 5, 'failed https://x.example.com/a Bearer secret-token token=abc123', ?)`)
      .run(JSON.stringify({ integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-9', extra: 'PAYLOAD-ONLY-TOKEN' }), pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-9'));
    f.db.getOrCreatePollingState('r1', 'JIRA_TO_FRESH', new Date(NOW).toISOString());
    f.db.failPollingCycle('r1', 'JIRA_TO_FRESH', 'boom at https://x.atlassian.net/rest', new Date(NOW).toISOString());
    f.db.beginSideEffectIntent('k', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'r1', linkId: 'missing', sourceId: 's', marker: 'm' });

    const snapshot = () => JSON.stringify(['sync_links', 'side_effect_intents', 'creation_intents', 'queue_jobs', 'polling_state']
      .map(table => raw(f.db).prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const before = snapshot();
    const details = await f.get('/api/inbox');
    const health = await f.get('/api/health/details');
    // The grouped view and a group page read the same tables and change none (JFSHD-172).
    const grouped = await f.get('/api/inbox?view=groups');
    const groupId = grouped.json().jobGroups.items[0].id;
    const page = await f.get(`/api/inbox/job-groups/${groupId}`);
    assert.equal(snapshot(), before, 'read-only');
    assert.equal(details.statusCode, 200);
    const body = details.json();
    assert.deepEqual(body.counts, { system: 0, rules: 0, metadata: 0, polling: 1, intents: 1, links: 2, jobs: 1 });
    assert.deepEqual(body.items.links.map((link: any) => [link.id, link.state]), [['missing', 'MISSING_REMOTE'], ['review', 'NEEDS_REVIEW']]);
    assert.deepEqual(body.items.links[0].pending.map((item: any) => item.kind), ['SIDE_EFFECT']);
    assert.equal(body.items.links[0].jiraUrl, 'https://test.atlassian.net/browse/SD-2');
    assert.equal(body.items.jobs[0].lastError, 'failed [URL] [credentials] token=[redacted]');
    assert.equal(body.items.polling[0].lastError, 'boom at [URL]');
    // The Inbox group of the metadata checks has the same name as a pair's stored metadata; its empty count and list are not one.
    const unnamed = (text: string) => text.replace(/"metadata":(0|\[\])/g, '');
    for (const text of [details.body, health.body].map(unnamed)) {
      for (const leaked of ['SNAPSHOT-DESCRIPTION-TEXT', 'MARKER-STRING-VALUE', 'EXPECTED-HASH-VALUE', 'CHECKSUM-VALUE', 'SOURCE-SNAPSHOT-TEXT',
        'REMOTE-RESULT-TEXT', 'PAYLOAD-ONLY-TOKEN', 'abc123', 'tok.en', 'secret-token', 'metadata', 'jiraSnapshot', 'payload', 'Snapshot', 'remoteResult']) {
        assert.ok(!text.includes(leaked), leaked);
      }
    }
    // The grouped view shows the redacted cause only: never the payload, the URL or a secret of the stored error.
    assert.equal(grouped.statusCode, 200);
    assert.equal(page.statusCode, 200);
    const cause = 'failed [URL] [credentials] token=[redacted]';
    assert.deepEqual(grouped.json().jobGroups.items.map((group: any) => [group.cause, group.category, group.jobs, group.records]), [[cause, 'UNKNOWN', 1, 1]]);
    assert.deepEqual([page.json().group.id, page.json().group.cause, page.json().total, page.json().jobs.map((job: any) => [job.id, job.lastError])], [groupId, cause, 1, [['j1', cause]]]);
    for (const text of [grouped.body, page.body].map(unnamed)) {
      for (const leaked of ['PAYLOAD-ONLY-TOKEN', 'https://x.example.com', 'secret-token', 'abc123', 'SNAPSHOT-DESCRIPTION-TEXT', 'MARKER-STRING-VALUE', 'EXPECTED-HASH-VALUE',
        'CHECKSUM-VALUE', 'SOURCE-SNAPSHOT-TEXT', 'REMOTE-RESULT-TEXT', 'tok.en', 'metadata', 'jiraSnapshot', 'payload', 'Snapshot', 'remoteResult']) {
        assert.ok(!text.includes(leaked), leaked);
      }
    }
  } finally { await f.close(); }
});

test('encrypted credentials without the key: health, inbox and links answer 200 with null URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-key-'));
  const dbPath = path.join(dir, 'sync.db');
  try {
    const seeded = new AppDatabase(dbPath, { encryptionKey: 'original-key' });
    seedRule(seeded);
    addLink(seeded, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
    seeded.beginCreationIntent('FRESH_TO_JIRA', '105', 'r1', 'fresh-1');
    raw(seeded).prepare('UPDATE creation_intents SET created_at = ?').run(OLD);
    seeded.close();

    const f = await fixture({ dbPath });
    try {
      const health = await f.get('/api/health/details');
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json().inbox.counts, { system: 1, rules: 0, metadata: 0, polling: 0, intents: 1, links: 1, jobs: 0 });
      const inbox = await f.get('/api/inbox');
      assert.equal(inbox.statusCode, 200);
      assert.equal(inbox.json().items.system[0].kind, 'ENCRYPTION_KEY_MISSING');
      assert.deepEqual([inbox.json().items.links[0].jiraUrl, inbox.json().items.links[0].freshUrl], [null, null]);
      assert.equal(inbox.json().items.intents[0].sourceUrl, null);
      const links = await f.get('/api/links');
      assert.equal(links.statusCode, 200);
      assert.deepEqual([links.json().links[0].jiraUrl, links.json().links[0].freshUrl], [null, null]);
    } finally { await f.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a connection stored without baseUrl or domain: queue, logs, links, inbox and health answer 200 with null URLs (JFSHD-208)', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    addLink(f.db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'SD-5', 'r1', 'jira-1');
    f.db.beginCreationIntent('FRESH_TO_JIRA', '105', 'r1', 'fresh-1');
    raw(f.db).prepare('UPDATE creation_intents SET created_at = ?').run(OLD);
    for (const id of ['pending', 'failed']) {
      f.db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: `SD-${id}`, freshTicketId: 9 }, maxAttempts: 5 });
    }
    f.db.failJob('failed', 'boom');
    f.db.addLog({ id: 'log', integrationId: 'r1', jiraKey: 'SD-1', freshId: 1, triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'ok' });

    /** Every record URL the pages show, by page. */
    const urls = async () => {
      const read = async (url: string) => {
        const res = await f.get(url);
        assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
        assert.doesNotMatch(res.body, /SECRET/, url);
        return res.json();
      };
      await read('/api/health/details');
      const pair = (row: any) => [row.jiraUrl, row.freshUrl];
      const inbox = (await read('/api/inbox')).items;
      return {
        pending: (await read('/api/queue?status=PENDING')).jobs.map(pair),
        failed: (await read('/api/queue?status=FAILED')).jobs.map(pair),
        logs: (await read('/api/logs/runs')).runs.map(pair),
        links: (await read('/api/links')).links.map(pair),
        details: [pair((await read('/api/links/review/details')).link)],
        inboxLinks: inbox.links.map(pair),
        inboxJobs: inbox.jobs.map(pair),
        intents: Object.fromEntries(inbox.intents.map((intent: any) => [intent.direction, intent.sourceUrl]))
      };
    };
    const store = (id: string, config: string) => raw(f.db).prepare('UPDATE connections SET config = ? WHERE id = ?').run(config, id);
    const valid = Object.fromEntries(['jira-1', 'fresh-1'].map(id => [id, raw(f.db).prepare('SELECT config FROM connections WHERE id = ?').get(id).config]));

    const before = await urls();
    for (const [page, rows] of Object.entries(before)) assert.ok(rows.length !== 0 && !JSON.stringify(rows).includes('null'), `${page} has its URLs: ${JSON.stringify(rows)}`);

    for (const config of ['{}', '{"email":"a","apiToken":"SECRET-TOKEN-123","apiKey":"SECRET-KEY-123"}']) {
      // The page keeps the URLs of the side that can be read.
      store('jira-1', config);
      const noJira = await urls();
      store('jira-1', valid['jira-1']);
      store('fresh-1', config);
      const noFresh = await urls();
      store('fresh-1', valid['fresh-1']);
      for (const page of ['pending', 'failed', 'logs', 'links', 'details', 'inboxLinks', 'inboxJobs'] as const) {
        assert.deepEqual(noJira[page], before[page].map(([, fresh]: string[]) => [null, fresh]), page);
        assert.deepEqual(noFresh[page], before[page].map(([jira]: string[]) => [jira, null]), page);
      }
      assert.deepEqual(noJira.intents, { ...before.intents, JIRA_TO_FRESH: null });
      assert.deepEqual(noFresh.intents, { ...before.intents, FRESH_TO_JIRA: null });
    }
  } finally { await f.close(); }
});

test('a corrupt rule row is an Inbox rules item; GET /api/inbox and /api/health/details still answer 200 (JFSHD-140)', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    f.db.saveIntegration(rule('bad', { name: 'Bad' }));
    // V8 quotes the stored text in a JSON.parse error.
    raw(f.db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'bad');
    const inbox = await f.get('/api/inbox');
    const health = await f.get('/api/health/details');
    assert.equal(inbox.statusCode, 200, inbox.body);
    assert.equal(health.statusCode, 200, health.body);
    assert.deepEqual(inbox.json().items.rules, [{ integrationId: 'bad', integrationName: 'Bad', enabled: true, missing: [], waitingJobs: 0, invalid: true }]);
    assert.ok(health.json().inbox);
    assert.deepEqual(health.json().inbox, { total: inbox.json().total, counts: inbox.json().counts, unavailable: inbox.json().unavailable });
    assert.deepEqual(health.json().inbox.unavailable, []);
    for (const res of [inbox, health]) assert.doesNotMatch(res.body, /SECRET/);
  } finally { await f.close(); }
});

test('a job of a rule whose row cannot be parsed fails with a fixed text, never the stored one (JFSHD-209)', async t => {
  const f = await fixture({ encryptionKey: 'k' });
  const logged: string[] = [];
  for (const level of ['error', 'warn'] as const) t.mock.method(console, level, (...args: unknown[]) => { logged.push(inspect(args)); });
  try {
    seedRule(f.db);
    raw(f.db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'r1');
    const alerts: unknown[] = [];
    const alertService = { sendFailureAlert: async (alert: unknown) => { alerts.push(alert); return true; } } as unknown as AlertService;
    const worker = new QueueWorker(f.db, new SyncEngine(f.db, alertService), alertService);
    f.db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' }, maxAttempts: 2 });

    // It still retries, then fails with an alert (Project Pitfalls §25).
    for (const [attempts, status] of [[1, 'PENDING'], [2, 'FAILED']] as const) {
      raw(f.db).prepare("UPDATE queue_jobs SET scheduled_at = '2000-01-01T00:00:00.000Z'").run();
      assert.equal(await (worker as any).processNext(), true);
      assert.deepEqual({ ...raw(f.db).prepare("SELECT status, attempts, last_error FROM queue_jobs WHERE id = 'job'").get() },
        { status, attempts, last_error: 'Integration r1 has invalid configuration' });
      const queue = await f.get(`/api/queue?status=${status}`);
      assert.equal(queue.json().jobs[0].lastError, 'Integration r1 has invalid configuration');
      const inbox = await f.get('/api/inbox');
      assert.equal(inbox.json().items.jobs.length, status === 'FAILED' ? 1 : 0);
      for (const res of [queue, inbox]) assert.doesNotMatch(res.body, /SECRET/);
    }
    assert.equal(alerts.length, 1);
    assert.doesNotMatch(JSON.stringify(alerts) + logged.join('\n'), /SECRET/);
  } finally { await f.close(); }
});

test('GET /api/integrations/:id/links returns the state of the pair', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    addLink(f.db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
    addLink(f.db, 'missing', 'SD-2', 2, { missingRemote: { since: 's', error: 'HTTP 404' } });
    addLink(f.db, 'reserved', 'SD-3', 3);
    f.db.beginSideEffectIntent('k', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'r1', linkId: 'reserved', sourceId: 's', marker: 'm' });
    addLink(f.db, 'active', 'SD-4', 4);
    const states = [];
    for (const id of [1, 2, 3, 4]) states.push((await f.get(`/api/integrations/r1/links?freshTicketId=${id}`)).json().link.state);
    assert.deepEqual(states, ['NEEDS_REVIEW', 'MISSING_REMOTE', 'RECOVERY_PENDING', 'ACTIVE']);
  } finally { await f.close(); }
});

// --- Job groups (JFSHD-172) ---------------------------------------------------------------------

const FIELD_A = 'HTTP 400 Field Validation Error: customfield_10050: Performance Details is required.';

function addFailedJob(db: AppDatabase, id: string, lastError: string, payload: object, dedupKey: string | null = null) {
  raw(db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, dedup_key)
    VALUES (?, 'POLL_SYNC', ?, 'FAILED', 5, 5, ?, ?)`).run(id, JSON.stringify(payload), lastError, dedupKey);
}

test('GET /api/inbox has no jobGroups without view=groups and answers the grouped view only on request', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    addFailedJob(f.db, 'a1', FIELD_A, { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 1 }, pollJobKey('r1', 'FRESH_TO_JIRA', 1));
    addFailedJob(f.db, 'a2', FIELD_A, { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' }, pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-2'));
    addFailedJob(f.db, 'a3', 'HTTP 401 Authentication/Permission Denied: Unauthorized', { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 3 }, pollJobKey('r1', 'FRESH_TO_JIRA', 3));

    const plain = (await f.get('/api/inbox')).json();
    assert.ok(!('jobGroups' in plain));
    assert.deepEqual(Object.keys(plain).sort(), ['checkedAt', 'counts', 'items', 'total', 'unavailable']);
    assert.equal(plain.counts.jobs, 3);

    const res = await f.get('/api/inbox?view=groups');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json();
    const { jobGroups, ...rest } = body;
    assert.deepEqual(rest, plain);
    assert.deepEqual([jobGroups.total, jobGroups.jobs, jobGroups.limit, jobGroups.offset, jobGroups.items.length], [3, 3, 50, 0, 3]);
    assert.equal(jobGroups.jobs, body.counts.jobs);
    assert.deepEqual(Object.keys(jobGroups.items[0]).sort(),
      ['category', 'cause', 'direction', 'firstFailedAt', 'id', 'integrationId', 'integrationName', 'jobs', 'lastFailedAt', 'records']);
    assert.ok(jobGroups.items.some((group: any) => group.id === jobGroupId('a1', 'r1', 'FRESH_TO_JIRA', FIELD_A) && group.cause === FIELD_A));

    const filtered = (await f.get('/api/inbox?view=groups&integrationId=r1&direction=FRESH_TO_JIRA&category=VALIDATION&limit=1&offset=0')).json().jobGroups;
    assert.deepEqual([filtered.total, filtered.jobs, filtered.limit, filtered.offset, filtered.items.map((group: any) => group.cause)], [1, 1, 1, 0, [FIELD_A]]);
    const paged = (await f.get('/api/inbox?view=groups&limit=2&offset=2')).json().jobGroups;
    assert.deepEqual([paged.total, paged.jobs, paged.limit, paged.offset, paged.items.length], [3, 3, 2, 2, 1]);
    assert.equal((await f.get('/api/inbox?view=groups&limit=200')).statusCode, 200);
    assert.equal((await f.get('/api/inbox?view=groups&integrationId=nope')).json().jobGroups.total, 0);
    assert.equal((await f.get('/api/inbox?view=groups&category=AUTH')).json().jobGroups.items[0].category, 'AUTH');

    for (const query of ['?view=list', '?view=', '?view=groups&limit=0', '?view=groups&limit=201', '?view=groups&limit=x', '?view=groups&offset=-1',
      '?view=groups&direction=BOTH', '?view=groups&category=FOO', '?view=groups&integrationId=', '?view=groups&x=1', '?x=1',
      // Filters and paging belong to the groups view.
      '?limit=5', '?offset=0', '?integrationId=r1', '?direction=JIRA_TO_FRESH', '?category=AUTH']) {
      const bad = await f.get(`/api/inbox${query}`);
      assert.equal(bad.statusCode, 400, query);
      assert.deepEqual(bad.json(), { error: 'Invalid inbox query' }, query);
    }
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/inbox?view=groups' })).statusCode, 401);

    f.db.ping = () => { throw new Error('locked'); };
    const down = await f.get('/api/inbox?view=groups');
    assert.equal(down.statusCode, 503);
    assert.deepEqual(down.json(), { error: 'Database is not responding' });
  } finally { await f.close(); }
});

test('GET /api/inbox/job-groups/:groupId answers one page of a group, filtered by record, and rejects bad queries', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    seedRule(f.db);
    addFailedJob(f.db, 'sd9', FIELD_A, { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-9' }, pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-9'));
    addFailedJob(f.db, 'sd10', FIELD_A, { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-10' }, pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-10'));
    addFailedJob(f.db, 't105', FIELD_A, { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 105 }, pollJobKey('r1', 'FRESH_TO_JIRA', 105));
    addFailedJob(f.db, 't1050', FIELD_A, { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 1050 }, pollJobKey('r1', 'FRESH_TO_JIRA', 1050));
    const groups = (await f.get('/api/inbox?view=groups')).json().jobGroups.items;
    const jira = groups.find((group: any) => group.direction === 'JIRA_TO_FRESH').id;
    const fresh = groups.find((group: any) => group.direction === 'FRESH_TO_JIRA').id;

    assert.equal((await f.app.inject({ method: 'GET', url: `/api/inbox/job-groups/${jira}` })).statusCode, 401);
    const ok = await f.get(`/api/inbox/job-groups/${jira}`);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.deepEqual([ok.json().checkedAt, ok.json().limit, ok.json().offset, ok.json().total], [new Date(NOW).toISOString(), 50, 0, 2]);
    assert.deepEqual(ok.json().group, groups.find((group: any) => group.id === jira));
    assert.deepEqual(ok.json().jobs.map((job: any) => job.id).sort(), ['sd10', 'sd9']);
    assert.deepEqual(Object.keys(ok.json().jobs[0]).sort(), ['attempts', 'direction', 'freshTicketId', 'freshUrl', 'id', 'integrationId', 'integrationName', 'jiraKey',
      'jiraUrl', 'lastError', 'maxAttempts', 'note', 'retryBudget', 'retryable', 'type', 'updatedAt']);

    const ids = async (url: string) => (await f.get(url)).json().jobs.map((job: any) => job.id);
    // Jira keys match case-insensitively and exactly; ticket ids with or without '#'.
    assert.deepEqual(await ids(`/api/inbox/job-groups/${jira}?record=sd-9`), ['sd9']);
    assert.deepEqual(await ids(`/api/inbox/job-groups/${jira}?record=SD-9`), ['sd9']);
    assert.equal((await f.get(`/api/inbox/job-groups/${jira}?record=sd-9`)).json().total, 1);
    assert.deepEqual(await ids(`/api/inbox/job-groups/${fresh}?record=%23105`), ['t105']);
    assert.deepEqual(await ids(`/api/inbox/job-groups/${fresh}?record=105`), ['t105']);
    assert.deepEqual(await ids(`/api/inbox/job-groups/${fresh}?record=%231050`), ['t1050']);
    assert.deepEqual(await ids(`/api/inbox/job-groups/${jira}?record=105`), []);
    assert.equal((await f.get(`/api/inbox/job-groups/${jira}?record=SD-99`)).json().total, 0);
    const second = (await f.get(`/api/inbox/job-groups/${jira}?limit=1&offset=1`)).json();
    assert.deepEqual([second.total, second.limit, second.offset, second.jobs.length], [2, 1, 1, 1]);
    assert.equal((await f.get(`/api/inbox/job-groups/${jira}?limit=200&offset=0`)).statusCode, 200);

    const unknown = await f.get(`/api/inbox/job-groups/${'0'.repeat(24)}`);
    assert.equal(unknown.statusCode, 200);
    assert.deepEqual(unknown.json(), { checkedAt: new Date(NOW).toISOString(), group: null, total: 0, limit: 50, offset: 0, jobs: [] });

    for (const url of [`/api/inbox/job-groups/${jira.slice(0, 23)}`, `/api/inbox/job-groups/${jira}0`, `/api/inbox/job-groups/ABCDEF0123456789ABCDEF01`,
      `/api/inbox/job-groups/${'g'.repeat(24)}`, `/api/inbox/job-groups/${jira}?x=1`, `/api/inbox/job-groups/${jira}?view=groups`, `/api/inbox/job-groups/${jira}?category=AUTH`,
      `/api/inbox/job-groups/${jira}?record=a%20b`, `/api/inbox/job-groups/${jira}?record=0`, `/api/inbox/job-groups/${jira}?record=%230`,
      `/api/inbox/job-groups/${jira}?record=`, `/api/inbox/job-groups/${jira}?record=SD-`, `/api/inbox/job-groups/${jira}?limit=0`,
      `/api/inbox/job-groups/${jira}?limit=201`, `/api/inbox/job-groups/${jira}?offset=-1`, `/api/inbox/job-groups/${jira}?limit=x`]) {
      const bad = await f.get(url);
      assert.equal(bad.statusCode, 400, url);
      assert.deepEqual(bad.json(), { error: 'Invalid job group query' }, url);
    }

    f.db.ping = () => { throw new Error('locked'); };
    const down = await f.get(`/api/inbox/job-groups/${jira}`);
    assert.equal(down.statusCode, 503);
    assert.deepEqual(down.json(), { error: 'Database is not responding' });
  } finally { await f.close(); }
});
