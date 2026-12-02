import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase, pollJobKey } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import { STUCK_AFTER_MS } from '../services/health/inbox.js';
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

test('GET /api/inbox requires authentication, accepts no query and answers 503 when the database does not respond', async () => {
  const f = await fixture({ encryptionKey: 'k' });
  try {
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/inbox' })).statusCode, 401);
    const ok = await f.get('/api/inbox');
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.deepEqual(ok.json(), {
      total: 0, counts: { system: 0, rules: 0, polling: 0, intents: 0, links: 0, jobs: 0 }, unavailable: [], checkedAt: new Date(NOW).toISOString(),
      items: { system: [], rules: [], polling: [], intents: [], links: [], jobs: [] }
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
    assert.deepEqual(health.inbox.counts, { system: 1, rules: 1, polling: 0, intents: 0, links: 1, jobs: 0 });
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
    assert.equal(snapshot(), before, 'read-only');
    assert.equal(details.statusCode, 200);
    const body = details.json();
    assert.deepEqual(body.counts, { system: 0, rules: 0, polling: 1, intents: 1, links: 2, jobs: 1 });
    assert.deepEqual(body.items.links.map((link: any) => [link.id, link.state]), [['missing', 'MISSING_REMOTE'], ['review', 'NEEDS_REVIEW']]);
    assert.deepEqual(body.items.links[0].pending.map((item: any) => item.kind), ['SIDE_EFFECT']);
    assert.equal(body.items.links[0].jiraUrl, 'https://test.atlassian.net/browse/SD-2');
    assert.equal(body.items.jobs[0].lastError, 'failed [URL] [credentials] token=[redacted]');
    assert.equal(body.items.polling[0].lastError, 'boom at [URL]');
    for (const text of [details.body, health.body]) {
      for (const leaked of ['SNAPSHOT-DESCRIPTION-TEXT', 'MARKER-STRING-VALUE', 'EXPECTED-HASH-VALUE', 'CHECKSUM-VALUE', 'SOURCE-SNAPSHOT-TEXT',
        'REMOTE-RESULT-TEXT', 'PAYLOAD-ONLY-TOKEN', 'abc123', 'tok.en', 'secret-token', 'metadata', 'jiraSnapshot', 'payload', 'Snapshot', 'remoteResult']) {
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
      assert.deepEqual(health.json().inbox.counts, { system: 1, rules: 0, polling: 0, intents: 1, links: 1, jobs: 0 });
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
