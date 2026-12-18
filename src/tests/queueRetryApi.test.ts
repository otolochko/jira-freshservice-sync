import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';

const admin = { authorization: 'Bearer test-management' };

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: {} as AlertService });
  await app.ready();
  return {
    app, db,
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

function seed(f: Awaited<ReturnType<typeof fixture>>) {
  f.db.enqueuePollingEntities('rule-1', 'JIRA_TO_FRESH', ['ITSM-1']);
  const failedJob = f.db.claimNextJob()!;
  f.db.failJob(failedJob.id, 'boom https://secret.example/x token=abc');
  f.db.failJob(failedJob.id, 'boom https://secret.example/x token=abc'); // stays FAILED
  return failedJob.id;
}

test('listing returns failed jobs with a label, redacted error and no payload', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    f.db.pushQueueJob({ id: 'done', type: 'MANUAL_SYNC', payload: { jiraKey: 'X-1' }, maxAttempts: 3 } as any);
    const res = await f.app.inject({ method: 'GET', url: '/api/queue?status=FAILED', headers: admin });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 1);
    assert.equal(body.jobs[0].id, id);
    assert.equal(body.jobs[0].entity, 'ITSM-1 rule-1 JIRA_TO_FRESH');
    assert.equal(body.jobs[0].payload, undefined);
    assert.equal(body.jobs[0].integrationId, 'rule-1');
    assert.doesNotMatch(body.jobs[0].lastError, /secret\.example|abc/);
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/queue?limit=0', headers: admin })).statusCode, 400);
    assert.equal((await f.app.inject({ method: 'GET', url: '/api/queue?status=pending', headers: admin })).json().jobs.length, 1);
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/queue/jobs/${id}`, headers: admin })).statusCode, 200);
  } finally { await f.close(); }
});

test('retry-all requeues FAILED jobs, resets attempts and leaves other statuses alone', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    f.db.pushQueueJob({ id: 'pending', type: 'MANUAL_SYNC', payload: { jiraKey: 'X-1' }, maxAttempts: 3 } as any);
    f.db.pushQueueJob({ id: 'done', type: 'MANUAL_SYNC', payload: { jiraKey: 'X-2' }, maxAttempts: 3 } as any);
    f.db.completeJob('done');
    const res = await f.app.inject({ method: 'POST', url: '/api/queue/retry-all', headers: admin });
    assert.deepEqual(res.json(), { requeued: 1, skipped: 0 });
    const job = f.db.getQueueJob(id)!;
    assert.equal(job.status, 'PENDING');
    assert.equal(job.attempts, 0);
    assert.match(job.lastError!, /boom/);
    assert.equal(f.db.getQueueJob('done')!.status, 'COMPLETED');
    assert.equal(f.db.getQueueJob('pending')!.status, 'PENDING');
  } finally { await f.close(); }
});

test('retrying a FAILED job clears what set its schedule and keeps its last error (JFSHD-175)', async () => {
  const f = await fixture();
  try {
    const raw = (f.db as any).db;
    const scheduledBy = (id: string) => raw.prepare('SELECT scheduled_by FROM queue_jobs WHERE id = ?').get(id).scheduled_by;
    const first = seed(f);
    f.db.enqueuePollingEntities('rule-1', 'JIRA_TO_FRESH', ['ITSM-2']);
    const second = f.db.claimNextJob()!.id;
    f.db.failJob(second, 'HTTP 500 boom', 30, 5); // a retry backoff: scheduled_by RETRY
    assert.equal(scheduledBy(second), 'RETRY');
    f.db.failJob(second, 'HTTP 500 boom'); // and the last attempt: FAILED, the stale marker may remain
    // Whatever a failed job carried, the requeue starts with no hold of its own.
    raw.prepare("UPDATE queue_jobs SET scheduled_by = 'RETRY' WHERE id = ?").run(first);
    assert.equal(f.db.getQueueJob(first)!.status, 'FAILED');

    const one = await f.app.inject({ method: 'POST', url: `/api/queue/${first}/retry`, headers: admin });
    assert.deepEqual(one.json(), { requeued: 1, skipped: 0 });
    assert.equal(scheduledBy(first), null);
    assert.match(f.db.getQueueJob(first)!.lastError!, /boom/);

    const all = await f.app.inject({ method: 'POST', url: '/api/queue/retry-all', headers: admin });
    assert.deepEqual(all.json(), { requeued: 1, skipped: 0 });
    assert.equal(scheduledBy(second), null);
    assert.equal(f.db.getQueueJob(second)!.lastError, 'HTTP 500 boom');
    assert.equal(f.db.getQueueJob(second)!.attempts, 0);
  } finally { await f.close(); }
});

test('single retry returns 404, 409 and 200', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/queue/nope/retry', headers: admin })).statusCode, 404);
    f.db.pushQueueJob({ id: 'pending', type: 'MANUAL_SYNC', payload: {}, maxAttempts: 3 } as any);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/queue/pending/retry', headers: admin })).statusCode, 409);
    const ok = await f.app.inject({ method: 'POST', url: `/api/queue/${id}/retry`, headers: admin });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { requeued: 1, skipped: 0 });
    assert.equal(f.db.getQueueJob(id)!.status, 'PENDING');
  } finally { await f.close(); }
});

test('a FAILED job whose dedup key already has a PENDING job is skipped', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    f.db.enqueuePollingEntities('rule-1', 'JIRA_TO_FRESH', ['ITSM-1']); // new PENDING job, same key
    const res = await f.app.inject({ method: 'POST', url: '/api/queue/retry-all', headers: admin });
    assert.deepEqual(res.json(), { requeued: 0, skipped: 1 });
    assert.equal(f.db.getQueueJob(id)!.status, 'FAILED');
    assert.deepEqual((await f.app.inject({ method: 'POST', url: `/api/queue/${id}/retry`, headers: admin })).json(), { requeued: 0, skipped: 1 });
  } finally { await f.close(); }
});

test('a requeued POLL_SYNC job is claimable again', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    assert.equal(f.db.claimNextJob(), null);
    await f.app.inject({ method: 'POST', url: '/api/queue/retry-all', headers: admin });
    const claimed = f.db.claimNextJob();
    assert.equal(claimed?.id, id);
    assert.equal(claimed?.type, 'POLL_SYNC');
    assert.equal(claimed?.attempts, 1);
  } finally { await f.close(); }
});

test('queue retry routes require the management token', async () => {
  const f = await fixture();
  try {
    for (const [method, url] of [['GET', '/api/queue'], ['POST', '/api/queue/retry-all'], ['POST', '/api/queue/x/retry'], ['DELETE', '/api/queue/failed'], ['DELETE', '/api/queue/x']] as const) {
      assert.equal((await f.app.inject({ method, url })).statusCode, 401, url);
    }
  } finally { await f.close(); }
});

test('single dismiss returns 404, 409 and 200 and removes only that row', async () => {
  const f = await fixture();
  try {
    const id = seed(f);
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/queue/nope', headers: admin })).statusCode, 404);
    f.db.pushQueueJob({ id: 'pending', type: 'MANUAL_SYNC', payload: {}, maxAttempts: 3 } as any);
    const conflict = await f.app.inject({ method: 'DELETE', url: '/api/queue/pending', headers: admin });
    assert.equal(conflict.statusCode, 409);
    assert.deepEqual(conflict.json(), { error: 'Only FAILED jobs can be dismissed' });
    assert.ok(f.db.getQueueJob('pending'));
    const ok = await f.app.inject({ method: 'DELETE', url: `/api/queue/${id}`, headers: admin });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { deleted: 1 });
    assert.equal(f.db.getQueueJob(id), null);
  } finally { await f.close(); }
});

test('DELETE /queue/failed deletes only FAILED rows and is not treated as an id', async () => {
  const f = await fixture();
  try {
    seed(f);
    f.db.pushQueueJob({ id: 'pending', type: 'MANUAL_SYNC', payload: {}, maxAttempts: 3 } as any);
    f.db.pushQueueJob({ id: 'done', type: 'MANUAL_SYNC', payload: {}, maxAttempts: 3 } as any);
    f.db.completeJob('done');
    const res = await f.app.inject({ method: 'DELETE', url: '/api/queue/failed', headers: admin });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { deleted: 1 });
    assert.equal(f.db.listQueueJobs('FAILED', 10, 0).total, 0);
    assert.ok(f.db.getQueueJob('pending'));
    assert.ok(f.db.getQueueJob('done'));
    assert.deepEqual((await f.app.inject({ method: 'DELETE', url: '/api/queue/failed', headers: admin })).json(), { deleted: 0 });
  } finally { await f.close(); }
});
