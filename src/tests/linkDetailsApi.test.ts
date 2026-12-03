import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { withLogRun } from '../db/logRun.js';
import { apiRoutes } from '../routes/api.js';
import { redactMarkers } from '../services/http/logSafety.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { linkSideState } from '../services/sync/linkRow.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import type { IntegrationRule, SyncLog, SyncLinkMetadata } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const TOKEN = 'link-details-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const raw = (db: AppDatabase) => (db as any).db;
let seq = 0;

async function fixture(options: { dbPath?: string; encryptionKey?: string } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(options.dbPath ?? ':memory:', { encryptionKey: options.encryptionKey });
  // No sync engine: the route must not need one (no clients, no provider call).
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine });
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

/** Connections 'jira-1' and 'fresh-1' and the connected rules 'r1' and 'r2'. */
function seedRules(db: AppDatabase) {
  addJiraConnection(db, { id: 'jira-1' });
  addFreshConnection(db, { id: 'fresh-1' });
  db.saveIntegration(rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  db.saveIntegration(rule('r2', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
}

function addLink(db: AppDatabase, id: string, key: string, fresh: number, metadata?: SyncLinkMetadata, integrationId = 'r1') {
  db.saveSyncLink({ id, integrationId, jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '', metadata });
}

interface Spec { run: string; integrationId?: string; jiraKey?: string; freshId?: number; action?: SyncLog['action']; status?: SyncLog['status'];
  message?: string; error?: string; payload?: unknown }

/** Writes one log entry into the run `spec.run`. */
async function put(db: AppDatabase, spec: Spec): Promise<void> {
  await withLogRun({ runId: spec.run, direction: 'JIRA_TO_FRESH' }, async () => {
    db.addLog({ id: `e-${++seq}`, integrationId: spec.integrationId ?? 'r1', jiraKey: spec.jiraKey, freshId: spec.freshId,
      triggerSource: 'POLLING', action: spec.action ?? 'UPDATE_TICKET', status: spec.status ?? 'SUCCESS',
      message: spec.message ?? 'Updated', error: spec.error, payload: spec.payload });
  });
}

const SIDE_KEYS = ['assignee', 'priority', 'status', 'statusCategory', 'updatedAt'];

test('GET /api/links/:id/details requires authentication, rejects any query and answers 404 for an unknown pair', async t => {
  const f = await fixture(); t.after(() => f.close());
  seedRules(f.db);
  addLink(f.db, 'l1', 'SD-1', 105);
  assert.equal((await f.app.inject({ method: 'GET', url: '/api/links/l1/details' })).statusCode, 401);
  const ok = await f.get('/api/links/l1/details');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  for (const url of ['/api/links/l1/details?x=1', '/api/links/l1/details?limit=5', '/api/links/%20/details']) {
    const res = await f.get(url);
    assert.equal(res.statusCode, 400, url);
    assert.deepEqual(res.json(), { error: 'Invalid link details query' });
  }
  // Fastify refuses a path parameter over 100 characters before the route runs.
  assert.equal((await f.get(`/api/links/${'a'.repeat(201)}/details`)).statusCode, 414);
  const missing = await f.get('/api/links/nope/details');
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: 'Sync link not found' });
  assert.equal((await f.get(`/api/links/${encodeURIComponent('l1 ')}/details`)).statusCode, 200, 'the id is trimmed');
});

test('GET /api/links/:id/details is a read-only whitelist: the link row, two side states and run summaries', async t => {
  const f = await fixture({ encryptionKey: 'k' }); t.after(() => f.close());
  seedRules(f.db);
  addLink(f.db, 'l1', 'SD-1', 105, {
    jiraSnapshot: { summary: 'SNAPSHOT-SUMMARY-TEXT', description: 'SNAPSHOT-DESCRIPTION-TEXT', status: 'In Review', statusCategory: 'indeterminate',
      priority: 'High', assignee: 'acc-1', updatedAt: '2026-11-30T10:00:00.000+0000', customFields: { customfield_1: 'CUSTOM-FIELD-TEXT' } },
    freshSnapshot: { summary: 'x', description: '<p>syncintent0123456789abcdef0123456789abcdef</p>', status: 3, priority: 4, assignee: null,
      updatedAt: '2026-11-30T10:01:00Z', customFields: { cf_x: 'CUSTOM-FIELD-TEXT' } },
    jiraMappingSignatures: { summary: 'SIGNATURE-VALUE' },
    pendingMarkerCleanup: { target: 'FRESH', marker: 'MARKER-STRING-VALUE' },
    pendingJiraDescription: { expectedHash: 'EXPECTED-HASH-VALUE' },
    transferredDescriptionImages: [['IMAGE-KEY', 'IMAGE-FILE.png', '9']]
  });
  raw(f.db).prepare("UPDATE sync_links SET jira_checksum = 'CHECKSUM-VALUE', fresh_checksum = 'CHECKSUM-VALUE'").run();
  f.db.beginSideEffectIntent('k', { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'r1', linkId: 'l1', sourceId: 's', marker: 'EFFECT-MARKER' });
  await put(f.db, { run: 'run-1', jiraKey: 'SD-1', freshId: 105, status: 'FAILED', message: 'Update failed', error: 'HTTP 500',
    payload: { secret: 'PAYLOAD-VALUE' } });

  const snapshot = () => JSON.stringify(['sync_links', 'side_effect_intents', 'sync_logs', 'integrations', 'connections']
    .map(table => raw(f.db).prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const before = snapshot();
  const res = await f.get('/api/links/l1/details');
  assert.equal(snapshot(), before, 'read-only');
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['fresh', 'jira', 'link', 'moreRuns', 'runs']);
  assert.deepEqual(Object.keys(body.link).sort(),
    ['freshTicketId', 'freshUrl', 'id', 'integrationId', 'integrationName', 'jiraIssueKey', 'jiraUrl', 'lastSyncedAt', 'missingRemote', 'pending', 'state']);
  assert.equal(body.link.state, 'RECOVERY_PENDING');
  assert.deepEqual(body.link.pending.map((item: { kind: string }) => item.kind), ['JIRA_DESCRIPTION', 'MARKER_CLEANUP', 'SIDE_EFFECT']);
  assert.equal(body.link.jiraUrl, 'https://test.atlassian.net/browse/SD-1');
  assert.deepEqual(body.jira, { status: 'In Review', statusCategory: 'indeterminate', priority: 'High', assignee: 'acc-1', updatedAt: '2026-11-30T10:00:00.000+0000' });
  assert.deepEqual(body.fresh, { status: 3, statusCategory: null, priority: 4, assignee: null, updatedAt: '2026-11-30T10:01:00Z' });
  assert.equal(body.runs.length, 1);
  assert.deepEqual(Object.keys(body.runs[0]).sort(),
    ['action', 'attempts', 'direction', 'endedAt', 'error', 'freshId', 'jiraKey', 'message', 'runId', 'startedAt', 'status', 'triggerSource']);
  assert.deepEqual({ ...body.runs[0], startedAt: '', endedAt: '' }, { runId: 'run-1', status: 'FAILED', attempts: 1, startedAt: '', endedAt: '',
    triggerSource: 'POLLING', action: 'UPDATE_TICKET', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshId: 105, message: 'Update failed', error: 'HTTP 500' });
  assert.equal(body.moreRuns, false);
  for (const leaked of ['SNAPSHOT-SUMMARY-TEXT', 'SNAPSHOT-DESCRIPTION-TEXT', 'CUSTOM-FIELD-TEXT', 'syncintent', 'SIGNATURE-VALUE', 'MARKER-STRING-VALUE',
    'EXPECTED-HASH-VALUE', 'CHECKSUM-VALUE', 'IMAGE-KEY', 'IMAGE-FILE', 'EFFECT-MARKER', 'PAYLOAD-VALUE', 'payload', 'entries', 'metadata',
    'jiraSnapshot', 'freshSnapshot', 'Signatures', 'jira-secret-token', 'fresh-secret-key']) {
    assert.ok(!res.body.includes(leaked), leaked);
  }
});

test('markers in run messages and errors are masked and errors are redacted', async t => {
  const f = await fixture(); t.after(() => f.close());
  seedRules(f.db);
  addLink(f.db, 'l1', 'SD-1', 105);
  const marker = 'syncintent0123456789ABCDEF0123456789abcdef';
  await put(f.db, { run: 'reject', action: 'RECONCILE', jiraKey: 'SD-1', freshId: 105,
    message: `Rejected the creation; marker ${marker} may be reused`, payload: { marker } });
  await put(f.db, { run: 'note', action: 'SYNC_COMMENTS', jiraKey: 'SD-1', freshId: 105, status: 'FAILED',
    message: 'Note [###jira-sync-hub:comment|r1|l1|c-9] failed', error: `HTTP 400 at https://x.atlassian.net/rest Bearer tok.en [###jira-sync-hub:r1|l1] ${marker}` });
  const res = await f.get('/api/links/l1/details');
  const runs = res.json().runs;
  assert.deepEqual(runs.map((run: { runId: string }) => run.runId), ['note', 'reject']);
  assert.equal(runs[0].message, 'Note [marker] failed');
  assert.equal(runs[0].error, 'HTTP 400 at [URL] [credentials] [marker] [marker]');
  assert.equal(runs[1].message, 'Rejected the creation; marker [marker] may be reused');
  assert.ok(!('error' in runs[1]));
  for (const leaked of ['syncintent', '[###', 'tok.en', 'x.atlassian.net']) assert.ok(!res.body.includes(leaked), leaked);

  assert.equal(redactMarkers('a [###external-sync:1|2] b [### not a marker] c'), 'a [marker] b [### not a marker] c');
  assert.equal(redactMarkers('syncintent0123'), 'syncintent0123', 'a shorter id is not a marker');
});

test('runs: at most five, newest first, of the pair\'s ticket under its rule, with sub-task runs and after a key move', async t => {
  const f = await fixture(); t.after(() => f.close());
  seedRules(f.db);
  addLink(f.db, 'l1', 'SD-1', 105);
  addLink(f.db, 'l2', 'SD-2', 106);
  await put(f.db, { run: 'old-key', jiraKey: 'OLD-7', freshId: 105 });
  for (let i = 1; i <= 3; i++) await put(f.db, { run: `r${i}`, jiraKey: 'SD-1', freshId: 105 });
  await put(f.db, { run: 'subtask', action: 'SYNC_SUBTASK', jiraKey: 'SD-9', freshId: 105, message: 'Sub-task mirrored' });
  await put(f.db, { run: 'other-rule', integrationId: 'r2', jiraKey: 'SD-1', freshId: 105 });
  await put(f.db, { run: 'other-ticket', jiraKey: 'SD-1', freshId: 1050 });
  await put(f.db, { run: 'key-only', jiraKey: 'SD-1' });
  await put(f.db, { run: 'r4', jiraKey: 'SD-1', freshId: 105 });

  const first = (await f.get('/api/links/l1/details')).json();
  assert.deepEqual(first.runs.map((run: { runId: string }) => run.runId), ['r4', 'subtask', 'r3', 'r2', 'r1']);
  assert.equal(first.moreRuns, true);
  assert.equal(first.runs[1].jiraKey, 'SD-9');
  assert.equal(first.runs[1].freshId, 105);

  // The issue moved: the pair keeps its ticket, so the runs logged under the old key stay listed.
  raw(f.db).prepare("DELETE FROM sync_logs WHERE run_id IN ('r1', 'r2', 'r3', 'r4')").run();
  raw(f.db).prepare("UPDATE sync_links SET jira_issue_key = 'NEW-1' WHERE id = 'l1'").run();
  const moved = (await f.get('/api/links/l1/details')).json();
  assert.equal(moved.link.jiraIssueKey, 'NEW-1');
  assert.deepEqual(moved.runs.map((run: { runId: string }) => run.runId), ['subtask', 'old-key']);
  assert.equal(moved.moreRuns, false);

  const empty = (await f.get('/api/links/l2/details')).json();
  assert.deepEqual(empty.runs, []);
  assert.equal(empty.moreRuns, false);
});

test('absent and corrupt snapshots give null sides and null fields', async t => {
  const f = await fixture(); t.after(() => f.close());
  seedRules(f.db);
  addLink(f.db, 'none', 'SD-1', 1);
  addLink(f.db, 'corrupt', 'SD-2', 2, {
    jiraSnapshot: { status: { name: 'OBJECT-STATUS' }, statusCategory: ['done'], priority: ['ARRAY-PRIORITY'], assignee: { accountId: 'OBJECT-ASSIGNEE' },
      updatedAt: 5 } as any,
    freshSnapshot: ['ARRAY-SNAPSHOT'] as any
  });
  addLink(f.db, 'partial', 'SD-3', 3, { freshSnapshot: { status: 2, updatedAt: undefined } });
  const none = (await f.get('/api/links/none/details')).json();
  assert.equal(none.jira, null);
  assert.equal(none.fresh, null);
  const corrupt = await f.get('/api/links/corrupt/details');
  assert.equal(corrupt.statusCode, 200);
  assert.deepEqual(corrupt.json().jira, { status: null, statusCategory: null, priority: null, assignee: null, updatedAt: null });
  assert.equal(corrupt.json().fresh, null);
  for (const leaked of ['OBJECT-STATUS', 'ARRAY-PRIORITY', 'OBJECT-ASSIGNEE', 'ARRAY-SNAPSHOT']) assert.ok(!corrupt.body.includes(leaked), leaked);
  const partial = (await f.get('/api/links/partial/details')).json();
  assert.deepEqual(partial.fresh, { status: 2, statusCategory: null, priority: null, assignee: null, updatedAt: null });

  assert.equal(linkSideState('text'), null);
  assert.equal(linkSideState(null), null);
  assert.deepEqual(Object.keys(linkSideState({ status: Number.NaN, priority: Infinity })!).sort(), SIDE_KEYS);
  assert.deepEqual(linkSideState({ status: Number.NaN, priority: Infinity, assignee: 7 }), { status: null, statusCategory: null, priority: null, assignee: 7, updatedAt: null });
});

test('encrypted connections without the key give null URLs, and a corrupt rule row gives no name, both with 200', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-details-'));
  const dbPath = path.join(dir, 'sync.db');
  const seeded = new AppDatabase(dbPath, { encryptionKey: 'original-key' });
  seedRules(seeded);
  addLink(seeded, 'l1', 'SD-1', 105, { jiraSnapshot: { status: 'Open' } });
  seeded.close();

  const f = await fixture({ dbPath });
  try {
    const locked = await f.get('/api/links/l1/details');
    assert.equal(locked.statusCode, 200, locked.body);
    assert.deepEqual([locked.json().link.jiraUrl, locked.json().link.freshUrl], [null, null]);
    assert.equal(locked.json().link.integrationName, 'Rule r1');
    assert.equal(locked.json().jira.status, 'Open');

    // V8 quotes the stored text in a JSON.parse error.
    raw(f.db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'r1');
    await put(f.db, { run: 'r', jiraKey: 'SD-1', freshId: 105 });
    const corrupt = await f.get('/api/links/l1/details');
    assert.equal(corrupt.statusCode, 200, corrupt.body);
    assert.equal(corrupt.json().link.integrationName, null);
    assert.deepEqual([corrupt.json().link.jiraUrl, corrupt.json().link.freshUrl], [null, null]);
    assert.deepEqual(corrupt.json().runs.map((run: { runId: string }) => run.runId), ['r']);
    assert.doesNotMatch(corrupt.body, /SECRET/);
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
