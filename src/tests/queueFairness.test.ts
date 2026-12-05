import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { AppDatabase, QUEUE_PRIORITY, pollJobKey, resyncJobKey, type RunningJob } from '../db/database.js';
import { CreationIntentService } from '../services/sync/creationIntentService.js';
import type { IntegrationRule, QueueJob, SyncLink } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/** Database-level tests of the JFSHD-124 priority tiers and the (fair) claim. */

const { MANUAL, DISCOVERY, RESYNC, SWEEP } = QUEUE_PRIORITY;
const timestamp = '2000-01-01T00:00:00.000Z';
const rule: IntegrationRule = {
  id: 'rule', name: 'Fairness', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
  createdAt: timestamp, updatedAt: timestamp
};
const link = (id: string, jiraIssueKey: string, freshTicketId: number): SyncLink =>
  ({ id, integrationId: rule.id, jiraIssueId: `1${freshTicketId}`, jiraIssueKey, freshTicketId, lastSyncedAt: timestamp });

function openDb(t: TestContext): AppDatabase {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function sql(db: AppDatabase): Database.Database {
  return (db as any).db;
}

function rows(db: AppDatabase): any[] {
  return sql(db).prepare('SELECT * FROM queue_jobs ORDER BY rowid').all();
}

/** `seconds` after 2000-01-01T00:00:00Z: always due, ordered by `seconds`. */
function at(seconds: number): string {
  return new Date(Date.UTC(2000, 0, 1) + seconds * 1000).toISOString();
}

/** Make every job due in insertion order, regardless of the wall clock. */
function stagger(db: AppDatabase): void {
  sql(db).prepare("UPDATE queue_jobs SET scheduled_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2000-01-01', '+' || rowid || ' seconds')").run();
}

interface RawJob {
  label: string;
  integrationId?: string | null;
  priority?: number;
  /** Seconds after 2000-01-01 (see at()), or an ISO timestamp. */
  scheduled?: number | string;
  dedupKey?: string | null;
  status?: QueueJob['status'];
  type?: QueueJob['type'];
  /** Raw payload text; default `{ integrationId, label }` as JSON. */
  payload?: string;
}

/** Inserts one row the way the enqueue paths would, with every claim-relevant column under the test's control. */
function insertJob(db: AppDatabase, job: RawJob): string {
  const id = `job-${job.label}`;
  const integrationId = job.integrationId === undefined ? 'A' : job.integrationId;
  const payload = job.payload ?? JSON.stringify(integrationId === null ? { label: job.label } : { integrationId, label: job.label });
  const scheduled = typeof job.scheduled === 'string' ? job.scheduled : at(job.scheduled ?? 1);
  sql(db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
    VALUES (?, ?, ?, ?, 0, 5, ?, ?, ?, ?)`)
    .run(id, job.type ?? 'POLL_SYNC', payload, job.status ?? 'PENDING', scheduled, job.dedupKey ?? null, job.priority ?? DISCOVERY, integrationId);
  return id;
}

function labelOf(job: QueueJob | null): string | null {
  return job ? job.payload.label : null;
}

/**
 * The queue worker's side of a fair claim, as in QueueWorker.processNext: the claim gets the running jobs and the
 * round-robin history, and each claimed job advances that integration's claim sequence.
 */
class Claimer {
  readonly lastClaimed = new Map<string, number>();
  running: RunningJob[] = [];
  private sequence = 0;
  constructor(private readonly db: AppDatabase, private readonly maxBackground?: number) {}

  claim(): QueueJob | null {
    const job = this.db.claimNextJob({ running: this.running, lastClaimed: this.lastClaimed, maxBackground: this.maxBackground });
    if (job) {
      // Continue after any history a test seeded, so the claim just made is always the most recent.
      this.sequence = Math.max(this.sequence, ...this.lastClaimed.values()) + 1;
      this.lastClaimed.set(job.integrationId ?? '', this.sequence);
    }
    return job;
  }

  /** Claims and completes jobs one after another (nothing left running) and returns their labels. */
  drain(limit = 100): string[] {
    const labels: string[] = [];
    for (let i = 0; i < limit; i++) {
      const job = this.claim();
      if (!job) break;
      this.db.completeJob(job.id);
      labels.push(labelOf(job)!);
    }
    return labels;
  }
}

/** One fair claim with no history and nothing running. */
function claimWithoutHistory(db: AppDatabase): QueueJob | null {
  return db.claimNextJob({ running: [], lastClaimed: new Map() });
}

function drainPlain(db: AppDatabase): string[] {
  const labels: string[] = [];
  for (let job = db.claimNextJob(); job; job = db.claimNextJob()) {
    db.completeJob(job.id);
    labels.push(labelOf(job)!);
  }
  return labels;
}

// 1. Tier assignment -----------------------------------------------------------------------------------------------

test('pushQueueJob queues MANUAL_SYNC as MANUAL and other types as DISCOVERY, honours an explicit priority, and sets integration_id from the payload', (t) => {
  const db = openDb(t);
  db.pushQueueJob({ id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'r', jiraKey: 'P-1' }, maxAttempts: 3 });
  db.pushQueueJob({ id: 'poll', type: 'POLL_SYNC', payload: { integrationId: 'r', direction: 'JIRA_TO_FRESH', jiraKey: 'P-2' }, maxAttempts: 5 });
  db.pushQueueJob({ id: 'resync', type: 'RESYNC_LINK', payload: { integrationId: 'r', linkId: 'l' }, maxAttempts: 5 });
  db.pushQueueJob({ id: 'manual-as-sweep', type: 'MANUAL_SYNC', payload: { integrationId: 'r' }, maxAttempts: 3, priority: SWEEP });
  db.pushQueueJob({ id: 'poll-as-manual', type: 'POLL_SYNC', payload: { integrationId: 'r' }, maxAttempts: 5, priority: MANUAL });
  db.pushQueueJob({ id: 'no-integration', type: 'MANUAL_SYNC', payload: { jiraKey: 'P-3' }, maxAttempts: 3 });
  db.pushQueueJob({ id: 'numeric-integration', type: 'MANUAL_SYNC', payload: { integrationId: 5 }, maxAttempts: 3 });
  assert.deepEqual(rows(db).map(row => [row.id, row.priority, row.integration_id, row.dedup_key]), [
    ['manual', MANUAL, 'r', null],
    ['poll', DISCOVERY, 'r', null],
    ['resync', DISCOVERY, 'r', null],
    ['manual-as-sweep', SWEEP, 'r', null],
    ['poll-as-manual', MANUAL, 'r', null],
    ['no-integration', MANUAL, null, null],
    ['numeric-integration', MANUAL, null, null]
  ]);
});

test('enqueuePollingEntities queues DISCOVERY by default and SWEEP when asked, with integration_id and the dedup key', (t) => {
  const db = openDb(t);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  db.enqueuePollingEntities('r', 'FRESH_TO_JIRA', [7], { priority: SWEEP });
  db.enqueuePollingEntities('other', 'JIRA_TO_FRESH', ['P-2'], { priority: RESYNC });
  assert.deepEqual(rows(db).map(row => [row.type, row.priority, row.integration_id, row.dedup_key]), [
    ['POLL_SYNC', DISCOVERY, 'r', pollJobKey('r', 'JIRA_TO_FRESH', 'P-1')],
    ['POLL_SYNC', SWEEP, 'r', pollJobKey('r', 'FRESH_TO_JIRA', 7)],
    ['POLL_SYNC', RESYNC, 'other', pollJobKey('other', 'JIRA_TO_FRESH', 'P-2')]
  ]);
});

test('enqueueResyncLinks queues RESYNC and enqueueLinkSync queues MANUAL, both with integration_id', (t) => {
  const db = openDb(t);
  assert.deepEqual(db.enqueueResyncLinks('r', [link('l1', 'P-1', 1), link('l2', 'P-2', 2)]), { queued: 2, alreadyQueued: 0 });
  const linked = db.enqueueLinkSync('r', link('l3', 'P-3', 3), 'JIRA_TO_FRESH');
  assert.equal(linked.queued, true);
  assert.deepEqual(rows(db).map(row => [row.type, row.priority, row.integration_id, row.dedup_key]), [
    ['RESYNC_LINK', RESYNC, 'r', resyncJobKey('r', 'l1')],
    ['RESYNC_LINK', RESYNC, 'r', resyncJobKey('r', 'l2')],
    ['RESYNC_LINK', MANUAL, 'r', resyncJobKey('r', 'l3')]
  ]);
  assert.equal(rows(db)[2].id, linked.jobId);
});

test('enqueueLinkSync raises a waiting bulk RESYNC job to MANUAL and gives it the direction instead of adding a job', (t) => {
  const db = openDb(t);
  db.enqueueResyncLinks('r', [link('l1', 'P-1', 1), link('l2', 'P-2', 2)]);
  const waiting = rows(db)[0];
  const result = db.enqueueLinkSync('r', link('l1', 'P-1', 1), 'FRESH_TO_JIRA');
  assert.deepEqual(result, { jobId: waiting.id, queued: false });
  const after = rows(db);
  assert.equal(after.length, 2);
  assert.equal(after[0].priority, MANUAL);
  assert.equal(JSON.parse(after[0].payload).direction, 'FRESH_TO_JIRA');
  assert.equal(after[0].integration_id, 'r');
  assert.equal(after[1].priority, RESYNC, 'the other link keeps its tier');
  // The bulk resync, started again, counts the raised job as already queued and leaves its tier alone.
  assert.deepEqual(db.enqueueResyncLinks('r', [link('l1', 'P-1', 1)]), { queued: 0, alreadyQueued: 1 });
  assert.equal(rows(db)[0].priority, MANUAL);
});

test('an enqueue of a waiting record keeps the more urgent tier: SWEEP never lowers, MANUAL raises', (t) => {
  const db = openDb(t);
  const tierOf = (key: string) => rows(db).filter(row => row.status === 'PENDING' && JSON.parse(row.payload).jiraKey === key).map(row => row.priority);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: SWEEP });
  assert.deepEqual(tierOf('P-1'), [DISCOVERY]);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: RESYNC });
  assert.deepEqual(tierOf('P-1'), [DISCOVERY]);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: MANUAL });
  assert.deepEqual(tierOf('P-1'), [MANUAL]);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  assert.deepEqual(tierOf('P-1'), [MANUAL]);
  // SWEEP raised step by step: RESYNC lowers nothing below it, DISCOVERY raises it.
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-2'], { priority: SWEEP });
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-2'], { priority: RESYNC });
  assert.deepEqual(tierOf('P-2'), [RESYNC]);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-2']);
  assert.deepEqual(tierOf('P-2'), [DISCOVERY]);
  assert.equal(rows(db).length, 2, 'waiting jobs are coalesced');
});

test('a running record gets one follow-up at the new tier; the running row keeps its own', (t) => {
  const db = openDb(t);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: SWEEP });
  const running = db.claimNextJob()!;
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: MANUAL });
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  assert.deepEqual(rows(db).map(row => [row.id === running.id, row.status, row.priority, row.integration_id]), [
    [true, 'PROCESSING', SWEEP, 'r'],
    [false, 'PENDING', MANUAL, 'r']
  ]);
});

// 2. Creation-intent operator requeues ---------------------------------------------------------------------------

test('rejecting an uncertain creation with queue requeues its source record in the MANUAL tier', (t) => {
  const db = openDb(t);
  const ids = saveConnectedIntegration(db, rule);
  const fresh = db.beginCreationIntent('FRESH_TO_JIRA', '7', rule.id, ids.freshConnectionId);
  const result = db.rejectCreationIntent(rule.id, 'FRESH_TO_JIRA', '7', ids.freshConnectionId, fresh.marker, fresh.createdAt,
    { queue: true, markerSearch: 'skipped' });
  assert.equal(result.status, 'rejected');
  // A waiting discovery job of the record is raised instead of duplicated.
  db.enqueuePollingEntities(rule.id, 'JIRA_TO_FRESH', ['P-1']);
  const jira = db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', rule.id, ids.jiraConnectionId);
  assert.equal(db.rejectCreationIntent(rule.id, 'JIRA_TO_FRESH', 'P-1', ids.jiraConnectionId, jira.marker, jira.createdAt,
    { queue: true, markerSearch: 'none-found' }).status, 'rejected');
  assert.deepEqual(rows(db).map(row => [row.dedup_key, row.status, row.priority, row.integration_id]), [
    [pollJobKey(rule.id, 'FRESH_TO_JIRA', 7), 'PENDING', MANUAL, rule.id],
    [pollJobKey(rule.id, 'JIRA_TO_FRESH', 'P-1'), 'PENDING', MANUAL, rule.id]
  ]);
});

test('resolving an uncertain creation requeues its source record in the MANUAL tier, raising a waiting sweep job', async (t) => {
  const db = openDb(t);
  const ids = saveConnectedIntegration(db, rule);
  const first = db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', rule.id, ids.jiraConnectionId);
  const second = db.beginCreationIntent('JIRA_TO_FRESH', 'P-2', rule.id, ids.jiraConnectionId);
  const markers = new Map([[41, first.marker], [42, second.marker]]);
  const clients: any = { jiraClient: {}, freshClient: { getTicket: async (id: number) => ({ id, description: `<p>${markers.get(id)}</p>` }) }, ...ids };
  const service = new CreationIntentService(db, () => clients);
  db.enqueuePollingEntities(rule.id, 'JIRA_TO_FRESH', ['P-2'], { priority: SWEEP });
  assert.deepEqual(await service.resolve(rule.id, { direction: 'JIRA_TO_FRESH', sourceId: 'P-1', freshTicketId: 41 }), { queued: true });
  assert.deepEqual(await service.resolve(rule.id, { direction: 'JIRA_TO_FRESH', sourceId: 'P-2', freshTicketId: 42 }), { queued: true });
  assert.deepEqual(rows(db).map(row => [JSON.parse(row.payload).jiraKey, row.status, row.priority, row.integration_id]), [
    ['P-2', 'PENDING', MANUAL, rule.id],
    ['P-1', 'PENDING', MANUAL, rule.id]
  ]);
});

// 3. Claim order without fairness --------------------------------------------------------------------------------

test('the plain claim takes MANUAL, DISCOVERY, RESYNC, SWEEP in that order regardless of scheduled order', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 'sweep', priority: SWEEP, scheduled: 1 });
  insertJob(db, { label: 'resync', priority: RESYNC, scheduled: 2 });
  insertJob(db, { label: 'discovery', priority: DISCOVERY, scheduled: 3 });
  insertJob(db, { label: 'manual', priority: MANUAL, scheduled: 4 });
  assert.deepEqual(drainPlain(db), ['manual', 'discovery', 'resync', 'sweep']);
  assert.equal(db.claimNextJob(), null);
});

test('the plain claim takes the oldest job within a tier, and equal scheduled_at in insertion order', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 't5', scheduled: 5 });
  insertJob(db, { label: 't1', scheduled: 1 });
  insertJob(db, { label: 't3', scheduled: 3 });
  // Ids are not in insertion order ('job-z…' sorts after 'job-a…'), so only the rowid can break these ties.
  for (const label of ['z', 'm', 'a', 'y', 'b', 'x']) insertJob(db, { label, scheduled: 4 });
  assert.deepEqual(drainPlain(db), ['t1', 't3', 'z', 'm', 'a', 'y', 'b', 'x', 't5']);
});

test('jobs scheduled in the future are not claimed, by the plain or the fair claim', (t) => {
  const db = openDb(t);
  const future = new Date(Date.now() + 60_000).toISOString();
  insertJob(db, { label: 'parked-manual', priority: MANUAL, scheduled: future });
  insertJob(db, { label: 'parked-b', integrationId: 'B', priority: DISCOVERY, scheduled: future });
  insertJob(db, { label: 'due', priority: SWEEP, scheduled: 1 });
  insertJob(db, { label: 'due-fair', priority: SWEEP, scheduled: 2 });
  assert.equal(labelOf(db.claimNextJob()), 'due');
  assert.equal(labelOf(new Claimer(db).claim()), 'due-fair');
  assert.equal(db.claimNextJob(), null);
  assert.equal(new Claimer(db).claim(), null);
  assert.deepEqual(rows(db).filter(row => row.status === 'PENDING').map(row => row.id).sort(), ['job-parked-b', 'job-parked-manual']);
});

test('the plain claim fails a corrupt payload in place and returns the next valid job', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 'corrupt', priority: MANUAL, scheduled: 1, payload: '{not json' });
  insertJob(db, { label: 'valid', priority: SWEEP, scheduled: 2 });
  assert.equal(labelOf(db.claimNextJob()), 'valid');
  const corrupt = rows(db).find(row => row.id === 'job-corrupt');
  assert.equal(corrupt.status, 'FAILED');
  assert.equal(corrupt.last_error, 'Corrupt job payload');
  assert.equal(corrupt.attempts, 0, 'no attempt is used on a payload that cannot run');
  assert.equal(db.claimNextJob(), null);
});

// 4. Fair claim --------------------------------------------------------------------------------------------------

test('the fair claim alternates integrations within a tier: A with five older jobs and B with one claim A, B, A, A, A, A', (t) => {
  const db = openDb(t);
  for (let i = 1; i <= 5; i++) insertJob(db, { label: `A${i}`, integrationId: 'A', scheduled: i });
  insertJob(db, { label: 'B1', integrationId: 'B', scheduled: 6 });
  assert.deepEqual(new Claimer(db).drain(), ['A1', 'B1', 'A2', 'A3', 'A4', 'A5']);
});

test('the fair claim goes round-robin over three integrations whose jobs are not interleaved in time', (t) => {
  const db = openDb(t);
  let second = 0;
  for (const group of ['A', 'B', 'C']) for (let i = 1; i <= 3; i++) insertJob(db, { label: `${group}${i}`, integrationId: group, scheduled: ++second });
  assert.deepEqual(new Claimer(db).drain(), ['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3', 'B3', 'C3']);
});

test('the fair claim with no history and nothing running equals the plain oldest-first order', (t) => {
  const seed = (db: AppDatabase) => {
    const plan: Array<[string, string | null, number, number]> = [
      ['A-d3', 'A', DISCOVERY, 3], ['B-d1', 'B', DISCOVERY, 1], ['N-d2', null, DISCOVERY, 2], ['C-d2', 'C', DISCOVERY, 2],
      ['A-d2', 'A', DISCOVERY, 2], ['B-s0', 'B', SWEEP, 0], ['C-m9', 'C', MANUAL, 9], ['N-r1', null, RESYNC, 1],
      ['A-m9', 'A', MANUAL, 9], ['B-d7', 'B', DISCOVERY, 7]
    ];
    for (const [label, integrationId, priority, scheduled] of plan) insertJob(db, { label, integrationId, priority, scheduled });
  };
  const fair = openDb(t);
  const plain = openDb(t);
  seed(fair);
  seed(plain);
  const fairOrder: string[] = [];
  for (let job = claimWithoutHistory(fair); job; job = claimWithoutHistory(fair)) {
    fair.completeJob(job.id);
    fairOrder.push(labelOf(job)!);
  }
  const expected = ['C-m9', 'A-m9', 'B-d1', 'N-d2', 'C-d2', 'A-d2', 'A-d3', 'B-d7', 'N-r1', 'B-s0'];
  assert.deepEqual(fairOrder, expected);
  assert.deepEqual(drainPlain(plain), expected);
});

test('the fair claim prefers the integration with fewer running jobs, before claim history and age', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 'A-old', integrationId: 'A', scheduled: 1 });
  insertJob(db, { label: 'B-new', integrationId: 'B', scheduled: 2 });
  const claimer = new Claimer(db);
  // A was claimed least recently and has the older job, but one of its jobs is running.
  claimer.lastClaimed.set('A', 1).set('B', 2);
  claimer.running = [{ integrationId: 'A', dedupKey: 'a-running', priority: DISCOVERY }];
  assert.equal(labelOf(claimer.claim()), 'B-new');
  insertJob(db, { label: 'B-newer', integrationId: 'B', scheduled: 3 });
  // Now B runs two and A one: A goes first.
  claimer.running = [
    { integrationId: 'A', dedupKey: 'a-running', priority: DISCOVERY },
    { integrationId: 'B', dedupKey: 'b-running-1', priority: DISCOVERY },
    { integrationId: 'B', dedupKey: 'b-running-2', priority: SWEEP }
  ];
  assert.equal(labelOf(claimer.claim()), 'A-old');
});

test('rows without an integration form their own group and are claimable by the fair claim', (t) => {
  const db = openDb(t);
  db.pushQueueJob({ id: 'job-N1', type: 'MANUAL_SYNC', payload: { label: 'N1' }, maxAttempts: 3, priority: DISCOVERY, scheduledAt: at(1) });
  insertJob(db, { label: 'N2', integrationId: null, scheduled: 2 });
  insertJob(db, { label: 'A1', integrationId: 'A', scheduled: 3 });
  insertJob(db, { label: 'A2', integrationId: 'A', scheduled: 4 });
  const claimer = new Claimer(db);
  const first = claimer.claim()!;
  assert.equal(labelOf(first), 'N1');
  assert.equal(first.integrationId, null);
  assert.equal(claimer.lastClaimed.get(''), 1, 'the null group is tracked under the empty key');
  db.completeJob(first.id);
  assert.deepEqual(claimer.drain(), ['A1', 'N2', 'A2']);
  // A running job without an integration counts against that group only.
  const other = openDb(t);
  insertJob(other, { label: 'N-old', integrationId: null, scheduled: 1 });
  insertJob(other, { label: 'A-new', integrationId: 'A', scheduled: 2 });
  const busy = new Claimer(other);
  busy.running = [{ integrationId: null, dedupKey: null, priority: MANUAL }];
  assert.equal(labelOf(busy.claim()), 'A-new');
  assert.equal(labelOf(busy.claim()), 'N-old');
});

test('tiers stay strict under the fair claim: a MANUAL job of the busiest integration beats every DISCOVERY job', (t) => {
  const db = openDb(t);
  for (let i = 1; i <= 3; i++) insertJob(db, { label: `A-d${i}`, integrationId: 'A', priority: DISCOVERY, scheduled: i });
  insertJob(db, { label: 'N-d', integrationId: null, priority: DISCOVERY, scheduled: 4 });
  insertJob(db, { label: 'B-m', integrationId: 'B', priority: MANUAL, scheduled: 10 });
  insertJob(db, { label: 'A-s', integrationId: 'A', priority: SWEEP, scheduled: 0 });
  insertJob(db, { label: 'C-r', integrationId: 'C', priority: RESYNC, scheduled: 20 });
  const claimer = new Claimer(db);
  claimer.lastClaimed.set('B', 5);
  claimer.running = [
    { integrationId: 'B', dedupKey: 'b1', priority: DISCOVERY },
    { integrationId: 'B', dedupKey: 'b2', priority: DISCOVERY }
  ];
  assert.equal(labelOf(claimer.claim()), 'B-m');
  claimer.running = [];
  assert.deepEqual(claimer.drain(), ['A-d1', 'N-d', 'A-d2', 'A-d3', 'C-r', 'A-s']);
});

// 5. Fair claim exclusions ---------------------------------------------------------------------------------------

test('the fair claim skips a waiting follow-up of a running record and claims it once that record is no longer running', (t) => {
  const db = openDb(t);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: MANUAL });
  const claimer = new Claimer(db);
  const first = claimer.claim()!;
  claimer.running = [{ integrationId: first.integrationId!, dedupKey: first.dedupKey!, priority: first.priority! }];
  // The record changes again while its job runs: one follow-up waits, more urgent than anything else.
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: MANUAL });
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-2'], { priority: SWEEP });
  db.pushQueueJob({ id: 'manual-without-key', type: 'MANUAL_SYNC', payload: { integrationId: 'r', label: 'push' }, maxAttempts: 3, priority: SWEEP });
  stagger(db);
  const next = claimer.claim()!;
  assert.equal(next.payload.jiraKey, 'P-2', 'the follow-up of P-1 is skipped while P-1 runs, even though it is MANUAL');
  claimer.running.push({ integrationId: 'r', dedupKey: next.dedupKey!, priority: next.priority! });
  assert.equal(labelOf(claimer.claim()), 'push', 'a row without a dedup key is never skipped');
  assert.equal(claimer.claim(), null);
  // The plain claim does not know what runs and takes the follow-up.
  assert.equal(db.claimNextJob()!.payload.jiraKey, 'P-1');
});

test('a waiting follow-up becomes claimable by the fair claim when its record finishes', (t) => {
  const db = openDb(t);
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  const claimer = new Claimer(db);
  const first = claimer.claim()!;
  claimer.running = [{ integrationId: 'r', dedupKey: first.dedupKey!, priority: first.priority! }];
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  assert.equal(claimer.claim(), null);
  db.completeJob(first.id);
  claimer.running = [];
  const followUp = claimer.claim()!;
  assert.equal(followUp.payload.jiraKey, 'P-1');
  assert.notEqual(followUp.id, first.id);
});

test('maxBackground: with that many background jobs running, RESYNC and SWEEP rows wait while MANUAL and DISCOVERY rows are claimed', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 'sweep', priority: SWEEP, scheduled: 1 });
  insertJob(db, { label: 'resync', integrationId: 'B', priority: RESYNC, scheduled: 2 });
  const claimer = new Claimer(db, 2);
  claimer.running = [
    { integrationId: 'X', dedupKey: 'x1', priority: RESYNC },
    { integrationId: 'Y', dedupKey: 'y1', priority: SWEEP }
  ];
  assert.equal(claimer.claim(), null, 'both slots for background work are taken');
  insertJob(db, { label: 'discovery', integrationId: 'C', priority: DISCOVERY, scheduled: 3 });
  insertJob(db, { label: 'manual', integrationId: 'D', priority: MANUAL, scheduled: 4 });
  assert.equal(labelOf(claimer.claim()), 'manual');
  assert.equal(labelOf(claimer.claim()), 'discovery');
  assert.equal(claimer.claim(), null);
  // Running foreground jobs do not count against the cap.
  claimer.running = [
    { integrationId: 'X', dedupKey: 'x1', priority: RESYNC },
    { integrationId: 'C', dedupKey: 'c1', priority: DISCOVERY },
    { integrationId: 'D', dedupKey: 'd1', priority: MANUAL }
  ];
  assert.equal(labelOf(claimer.claim()), 'resync');
  // Without a cap (one slot) background work is claimed whatever runs.
  const uncapped = new Claimer(db);
  uncapped.running = [
    { integrationId: 'X', dedupKey: 'x1', priority: RESYNC },
    { integrationId: 'Y', dedupKey: 'y1', priority: SWEEP },
    { integrationId: 'Z', dedupKey: 'z1', priority: SWEEP }
  ];
  assert.equal(labelOf(uncapped.claim()), 'sweep');
});

test('a claimed job carries its priority, dedup key and integration id, from the fair and the plain claim', (t) => {
  const db = openDb(t);
  db.enqueuePollingEntities('r', 'FRESH_TO_JIRA', [7], { priority: SWEEP });
  db.pushQueueJob({ id: 'push', type: 'MANUAL_SYNC', payload: { integrationId: 'r2', jiraKey: 'P-9' }, maxAttempts: 3 });
  db.pushQueueJob({ id: 'orphan', type: 'POLL_SYNC', payload: { jiraKey: 'P-8' }, maxAttempts: 3 });
  db.enqueueResyncLinks('r3', [link('l1', 'P-1', 1)]);
  stagger(db);
  const fair = new Claimer(db).claim()!;
  assert.deepEqual([fair.id, fair.priority, fair.dedupKey, fair.integrationId, fair.status, fair.attempts], ['push', MANUAL, null, 'r2', 'PROCESSING', 1]);
  const orphan = db.claimNextJob()!;
  assert.deepEqual([orphan.id, orphan.priority, orphan.dedupKey, orphan.integrationId], ['orphan', DISCOVERY, null, null]);
  const resync = new Claimer(db).claim()!;
  assert.deepEqual([resync.type, resync.priority, resync.dedupKey, resync.integrationId], ['RESYNC_LINK', RESYNC, resyncJobKey('r3', 'l1'), 'r3']);
  const sweep = db.claimNextJob()!;
  assert.deepEqual([sweep.priority, sweep.dedupKey, sweep.integrationId, sweep.payload.freshTicketId],
    [SWEEP, pollJobKey('r', 'FRESH_TO_JIRA', 7), 'r', 7]);
  const stored = rows(db).find(row => row.id === 'push');
  assert.deepEqual([stored.status, stored.attempts], ['PROCESSING', 1]);
});

// 6. Corrupt payload under the fair claim ------------------------------------------------------------------------

test('the fair claim fails a corrupt payload in place and returns the next valid job', (t) => {
  const db = openDb(t);
  insertJob(db, { label: 'corrupt-a', integrationId: 'A', priority: MANUAL, scheduled: 1, payload: 'not json' });
  insertJob(db, { label: 'corrupt-null', integrationId: null, priority: MANUAL, scheduled: 2, payload: '{"integrationId":' });
  insertJob(db, { label: 'valid-b', integrationId: 'B', priority: DISCOVERY, scheduled: 3 });
  insertJob(db, { label: 'valid-a', integrationId: 'A', priority: DISCOVERY, scheduled: 4 });
  const claimer = new Claimer(db);
  assert.equal(labelOf(claimer.claim()), 'valid-b');
  assert.deepEqual(rows(db).filter(row => row.id.startsWith('job-corrupt')).map(row => [row.id, row.status, row.last_error, row.attempts]), [
    ['job-corrupt-a', 'FAILED', 'Corrupt job payload', 0],
    ['job-corrupt-null', 'FAILED', 'Corrupt job payload', 0]
  ]);
  assert.equal(labelOf(claimer.claim()), 'valid-a');
  assert.equal(claimer.claim(), null);
});

// 7. Upgrade -----------------------------------------------------------------------------------------------------

function withFileDatabase(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync.db');
  new AppDatabase(file).close();
  return file;
}

function snapshot(file: string): Array<[string, string, number, string | null]> {
  const db = new AppDatabase(file);
  try {
    return rows(db).map(row => [row.id, row.status, row.priority, row.integration_id]);
  } finally { db.close(); }
}

test('rows an older build queued at priority 0 or 1 are mapped to the tiers on open, once', (t) => {
  const file = withFileDatabase(t, 'queue-fairness-tiers-');
  const raw = new Database(file);
  try {
    const insert = raw.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority)
      VALUES (?, ?, ?, ?, 0, 5, ?, ?, ?)`);
    const old: Array<[string, QueueJob['type'], QueueJob['status'], number]> = [
      ['manual-0', 'MANUAL_SYNC', 'PENDING', 0],
      ['poll-0', 'POLL_SYNC', 'PENDING', 0],
      ['poll-1', 'POLL_SYNC', 'PENDING', 1],
      ['resync-0', 'RESYNC_LINK', 'PENDING', 0],
      ['resync-1', 'RESYNC_LINK', 'PENDING', 1],
      ['failed-poll-1', 'POLL_SYNC', 'FAILED', 1],
      // Written by this build: already in a tier, never remapped.
      ['poll-manual', 'POLL_SYNC', 'PENDING', MANUAL],
      ['poll-sweep', 'POLL_SYNC', 'PENDING', SWEEP]
    ];
    for (const [id, type, status, priority] of old) {
      insert.run(id, type, JSON.stringify({ integrationId: 'r', label: id }), status, at(1), `key-${id}`, priority);
    }
  } finally { raw.close(); }
  const first = snapshot(file);
  assert.deepEqual(first, [
    ['manual-0', 'PENDING', MANUAL, 'r'],
    ['poll-0', 'PENDING', DISCOVERY, 'r'],
    ['poll-1', 'PENDING', SWEEP, 'r'],
    ['resync-0', 'PENDING', MANUAL, 'r'],
    ['resync-1', 'PENDING', RESYNC, 'r'],
    ['failed-poll-1', 'FAILED', SWEEP, 'r'],
    ['poll-manual', 'PENDING', MANUAL, 'r'],
    ['poll-sweep', 'PENDING', SWEEP, 'r']
  ]);
  assert.deepEqual(snapshot(file), first, 'a second open changes nothing');
});

test('a database whose queue_jobs lacks integration_id and idx_queue_fair gains both on open and backfills the column', (t) => {
  const file = withFileDatabase(t, 'queue-fairness-column-');
  const raw = new Database(file);
  try {
    raw.exec('DROP INDEX idx_queue_fair; ALTER TABLE queue_jobs DROP COLUMN integration_id');
    const insert = raw.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, priority)
      VALUES (?, ?, ?, ?, ?, 5, ?, ?)`);
    insert.run('pending', 'POLL_SYNC', JSON.stringify({ integrationId: 'A', jiraKey: 'P-1' }), 'PENDING', 0, at(1), DISCOVERY);
    insert.run('failed', 'RESYNC_LINK', JSON.stringify({ integrationId: 'B', linkId: 'l' }), 'FAILED', 5, at(2), RESYNC);
    insert.run('processing', 'MANUAL_SYNC', JSON.stringify({ integrationId: 'C' }), 'PROCESSING', 1, at(3), MANUAL);
    insert.run('corrupt', 'POLL_SYNC', '{broken', 'PENDING', 0, at(4), DISCOVERY);
    insert.run('no-integration', 'MANUAL_SYNC', JSON.stringify({ jiraKey: 'P-2' }), 'PENDING', 0, at(5), MANUAL);
    insert.run('completed', 'POLL_SYNC', JSON.stringify({ integrationId: 'D' }), 'COMPLETED', 1, at(6), DISCOVERY);
  } finally { raw.close(); }
  const db = new AppDatabase(file);
  t.after(() => db.close());
  const h = sql(db);
  const columns = (h.prepare('PRAGMA table_info(queue_jobs)').all() as Array<{ name: string }>).map(column => column.name);
  assert.ok(columns.includes('integration_id'));
  const indexColumns = (h.prepare("PRAGMA index_info('idx_queue_fair')").all() as Array<{ name: string }>).map(column => column.name);
  assert.deepEqual(indexColumns, ['status', 'priority', 'integration_id', 'scheduled_at']);
  assert.deepEqual(rows(db).map(row => [row.id, row.status, row.integration_id]), [
    ['pending', 'PENDING', 'A'],
    ['failed', 'FAILED', 'B'],
    ['processing', 'PENDING', 'C'],
    ['corrupt', 'PENDING', null],
    ['no-integration', 'PENDING', null],
    ['completed', 'COMPLETED', null]
  ]);
  // The backfilled column drives the fair claim at once: the corrupt row is failed, the others claimed by tier.
  const claimer = new Claimer(db);
  const claimed: string[] = [];
  for (let job = claimer.claim(); job; job = claimer.claim()) {
    db.completeJob(job.id);
    claimed.push(`${job.id}:${job.integrationId}`);
  }
  assert.deepEqual(claimed, ['processing:C', 'no-integration:null', 'pending:A']);
  assert.equal(rows(db).find(row => row.id === 'corrupt').status, 'FAILED');
});

// 8. Performance guard -------------------------------------------------------------------------------------------

test('a fair claim over 20k waiting sweep rows of 10 integrations plus parked rows stays fast', (t) => {
  const db = openDb(t);
  const h = sql(db);
  const integrations = Array.from({ length: 10 }, (_, i) => `rule-${i}`);
  const future = new Date(Date.now() + 15 * 60_000).toISOString();
  const insert = h.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
    VALUES (?, 'POLL_SYNC', ?, 'PENDING', 0, 5, ?, ?, ?, ?)`);
  h.transaction(() => {
    for (let i = 0; i < 20_000; i++) {
      const integrationId = integrations[i % integrations.length]!;
      const key = pollJobKey(integrationId, 'JIRA_TO_FRESH', `S-${i}`);
      insert.run(`sweep-${i}`, JSON.stringify({ integrationId, direction: 'JIRA_TO_FRESH', jiraKey: `S-${i}` }), at(i), key, SWEEP, integrationId);
    }
    // Parked by a rate limit or a busy deferral: due later, in the more urgent tiers, so every claim walks past them.
    for (let i = 0; i < 5_000; i++) {
      const integrationId = integrations[i % integrations.length]!;
      const priority = i % 2 ? MANUAL : DISCOVERY;
      const key = pollJobKey(integrationId, 'FRESH_TO_JIRA', i);
      insert.run(`parked-${i}`, JSON.stringify({ integrationId, direction: 'FRESH_TO_JIRA', freshTicketId: i }), future, key, priority, integrationId);
    }
  })();
  const claimer = new Claimer(db, 2);
  const durations: number[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const job = claimer.claim();
    durations.push(performance.now() - start);
    assert.ok(job, 'a sweep job is claimed');
    assert.equal(job.priority, SWEEP);
    seen.add(job.integrationId!);
    claimer.running = [{ integrationId: job.integrationId!, dedupKey: job.dedupKey!, priority: job.priority! }];
    db.completeJob(job.id);
  }
  assert.equal(seen.size, integrations.length, 'consecutive claims rotate over the integrations');
  durations.sort((a, b) => a - b);
  const median = durations[Math.floor(durations.length / 2)]!;
  assert.ok(median < 50, `median fair claim took ${median.toFixed(2)} ms (all: ${durations.map(d => d.toFixed(2)).join(', ')})`);
});
