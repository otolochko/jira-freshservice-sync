import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';

const TOKEN = 'delete-cleanup-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

function saveIntegration(db: AppDatabase, id: string) {
  db.saveIntegration({ id, name: `rule-${id}`, enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS', fieldMappings: [], syncComments: true, syncInternalNotes: true, syncAttachments: false, syncInlineImages: false } as any);
}

function corruptStatusMappings(db: AppDatabase, id: string) {
  (db as any).db.prepare('UPDATE integrations SET status_mappings = ? WHERE id = ?').run('{not json', id);
}

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine
  });
  await app.ready();
  for (const id of ['a', 'b']) {
    saveIntegration(db, id);
  }
  const raw = (db as any).db;
  const job = (id: string, integrationId: string, status: string) => raw.prepare(
    `INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, created_at, updated_at, integration_id)
     VALUES (?, 'POLL_SYNC', ?, ?, 0, 5, '2000-01-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`).run(id, JSON.stringify({ integrationId }), status, integrationId);
  const jobIds = () => (raw.prepare('SELECT id FROM queue_jobs ORDER BY id').all() as Array<{ id: string }>).map(r => r.id);
  return {
    app, db, job, jobIds,
    del: (id: string) => app.inject({ method: 'DELETE', url: `/api/integrations/${id}`, headers: admin }),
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

const intent = { kind: 'COMMENT', linkId: 'l', sourceId: 's', marker: 'm' };

test('deleting an integration removes its waiting jobs and intents but keeps other data', async () => {
  const f = await fixture();
  try {
    f.job('a-pending', 'a', 'PENDING');
    f.job('a-failed', 'a', 'FAILED');
    f.job('a-done', 'a', 'COMPLETED');
    f.job('b-pending', 'b', 'PENDING');
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'a', '');
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-2', 'b', '');
    f.db.beginSideEffectIntent('key-a', { ...intent, integrationId: 'a' });
    f.db.beginSideEffectIntent('key-b', { ...intent, integrationId: 'b', marker: 'm2' });

    const res = await f.del('a');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { success: true, jobsRemoved: 2 });
    assert.equal(f.db.getIntegration('a'), null);
    assert.deepEqual(f.jobIds(), ['a-done', 'b-pending']);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', ''), null);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-2', '')?.integrationId, 'b');
    assert.equal(f.db.getSideEffectIntent('key-a'), null);
    assert.ok(f.db.getSideEffectIntent('key-b'));

    assert.equal(f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'b', '').integrationId, 'b');
  } finally { await f.close(); }
});

test('a deletion removes exactly the jobs the rule list counts: from every writer and tier, and also one with a damaged payload', async () => {
  const f = await fixture();
  try {
    f.db.enqueuePollingEntities('a', 'JIRA_TO_FRESH', ['P-1', 'P-2']);
    f.db.enqueuePollingEntities('a', 'FRESH_TO_JIRA', [7], { priority: QUEUE_PRIORITY.SWEEP });
    f.db.pushQueueJob({ id: 'a-manual', type: 'MANUAL_SYNC', payload: { integrationId: 'a', jiraKey: 'P-3' }, maxAttempts: 5, scheduledAt: '2000-01-01T00:00:00.000Z' });
    const link = (id: string) => ({ id, integrationId: 'a', jiraIssueKey: 'P-4', freshTicketId: 4 }) as any;
    f.db.enqueueResyncLinks('a', [link('bulk')]);
    f.db.enqueueLinkSync('a', link('linked'), 'JIRA_TO_FRESH');
    f.db.enqueueLinkResync('a', link('resync'));
    f.db.enqueueRemoteDeletion(link('gone'), new Date());
    f.job('a-failed', 'a', 'FAILED');
    f.job('a-damaged', 'a', 'FAILED');
    (f.db as any).db.prepare("UPDATE queue_jobs SET payload = '{not json', priority = ? WHERE id = 'a-damaged'").run(QUEUE_PRIORITY.DISCOVERY);
    f.job('a-done', 'a', 'COMPLETED');
    f.job('b-pending', 'b', 'PENDING');

    assert.deepEqual(f.db.countWorkByIntegration().get('a'), { links: 0, pendingJobs: 8, failedJobs: 2 });
    assert.deepEqual((await f.del('a')).json(), { success: true, jobsRemoved: 10 });
    assert.deepEqual(f.jobIds(), ['a-done', 'b-pending']);
  } finally { await f.close(); }
});

test('deleting an integration removes its ignored records, also with foreign keys off, and keeps those of others', async () => {
  const f = await fixture();
  try {
    const raw = (f.db as any).db;
    raw.prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, counterpart)
      VALUES ('a-jira', 'a', 'JIRA', 'c', 'P-1', '7'), ('a-fresh', 'a', 'FRESH', 'c', '7', 'P-1'), ('b-jira', 'b', 'JIRA', 'c', 'P-1', '8')`).run();
    raw.pragma('foreign_keys = OFF');

    assert.equal((await f.del('a')).statusCode, 200);
    assert.deepEqual(f.db.listIgnoredRecords('a'), []);
    assert.deepEqual(f.db.listIgnoredRecords('b').map(row => row.id), ['b-jira']);
    assert.equal(f.db.isRecordIgnored('a', 'JIRA', 'P-1'), false);
    assert.equal(f.db.isRecordIgnored('b', 'JIRA', 'P-1'), true);
  } finally { await f.close(); }
});

test('deleting is refused while a job of the integration is processing', async () => {
  const f = await fixture();
  try {
    f.job('a-running', 'a', 'PROCESSING');
    f.job('a-pending', 'a', 'PENDING');
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'a', '');
    f.db.beginSideEffectIntent('key-a', { ...intent, integrationId: 'a' });

    const res = await f.del('a');
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /in progress/);
    assert.ok(f.db.getIntegration('a'));
    assert.deepEqual(f.jobIds(), ['a-pending', 'a-running']);
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', ''));
    assert.ok(f.db.getSideEffectIntent('key-a'));
  } finally { await f.close(); }
});

test('deleting is refused while a migration of the integration is running', async () => {
  const f = await fixture();
  try {
    f.db.createMigrationTask({ id: 'm1', integrationId: 'a', direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0,
      successItems: 0, failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
    f.job('a-pending', 'a', 'PENDING');

    assert.equal((await f.del('a')).statusCode, 409);
    assert.ok(f.db.getIntegration('a'));
    assert.deepEqual(f.jobIds(), ['a-pending']);
  } finally { await f.close(); }
});

test('deleting an unknown integration still answers 404', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.del('missing')).statusCode, 404);
  } finally { await f.close(); }
});

test('deleting an integration with corrupt status mappings removes the row', async t => {
  const f = await fixture();
  t.after(() => f.close());
  corruptStatusMappings(f.db, 'a');
  assert.throws(() => f.db.getIntegration('a'), /^Error: Integration a has invalid configuration$/);

  const res = await f.del('a');

  assert.equal(res.statusCode, 200);
  assert.equal(res.json().success, true);
  assert.equal((f.db as any).db.prepare('SELECT id FROM integrations WHERE id = ?').get('a'), undefined);
});

test('integrationExists checks for a row without parsing its status mappings', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveIntegration(db, 'a');

  assert.equal(db.integrationExists('a'), true);
  corruptStatusMappings(db, 'a');
  // A fixed text without a cause: the parser's own message quotes the stored text (JFSHD-209).
  assert.throws(() => db.getIntegration('a'), (error: Error) => {
    assert.equal(error.message, 'Integration a has invalid configuration');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack ?? '', /not json/);
    return true;
  });
  assert.equal(db.integrationExists('a'), true);
  assert.equal(db.integrationExists('missing'), false);
});

test('getAllIntegrations skips a row with corrupt status mappings; listIntegrations reports it (JFSHD-140)', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveIntegration(db, 'a');
  saveIntegration(db, 'b');
  corruptStatusMappings(db, 'a');

  assert.deepEqual(db.getAllIntegrations().map(rule => rule.id), ['b']);
  const reported: string[] = [];
  assert.deepEqual(db.getAllIntegrations(id => reported.push(id)).map(rule => rule.id), ['b']);
  assert.deepEqual(reported, ['a']);
  const listed = db.listIntegrations();
  assert.deepEqual(listed.rules.map(rule => rule.id), ['b']);
  assert.deepEqual(listed.invalid, [{ id: 'a', name: 'rule-a', enabled: true }]);
});
