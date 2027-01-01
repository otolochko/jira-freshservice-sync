import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase, deletionJobKey, pollJobKey, resyncJobKey } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { INBOX_ITEM_LIMIT, STUCK_AFTER_MS, inboxDetails, inboxDetailsWithJobGroups, inboxJobGroupPage, inboxSummary } from '../services/health/inbox.js';
import type { InboxJobGroupPageQuery, InboxJobGroupQuery } from '../services/health/inbox.js';
import { jobGroupId } from '../services/health/inboxCause.js';
import { freshTicketUrl, jiraIssueUrl } from '../services/sync/linkRow.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import type { InboxDetails, InboxJobGroup, IntegrationRule, SyncLinkMetadata } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

// Rows written with CURRENT_TIMESTAMP are seconds old at NOW; the tests age them with raw SQL.
const NOW = Date.now();
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
const sqliteTime = (offsetSec: number) => iso(offsetSec).slice(0, 19).replace('T', ' ');
const STUCK_SEC = STUCK_AFTER_MS / 1000;
const raw = (db: AppDatabase) => (db as any).db;

function rule(id: string, overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'SD', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: iso(0), updatedAt: iso(0), ...overrides
  };
}

/** An encrypted database (no key item) with connections 'jira-1' and 'fresh-1' and the connected rule 'r1'. */
function setup(options: { key?: boolean } = {}) {
  const db = new AppDatabase(':memory:', { encryptionKey: options.key === false ? undefined : 'inbox-test-key' });
  addJiraConnection(db, { id: 'jira-1', name: 'Jira Cloud' });
  addFreshConnection(db, { id: 'fresh-1', name: 'Freshservice' });
  db.saveIntegration(rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  return db;
}

function evaluate(db: AppDatabase, backups: BackupService = new BackupService(db)) {
  const report = buildHealthReport(db, backups, undefined, NOW);
  return { report, summary: inboxSummary(db, report, NOW), details: inboxDetails(db, report, NOW) };
}

function addLink(db: AppDatabase, id: string, key: string, fresh: number, metadata?: SyncLinkMetadata, integrationId = 'r1') {
  db.saveSyncLink({ id, integrationId, jiraIssueId: id, jiraIssueKey: key, freshTicketId: fresh, lastSyncedAt: '', metadata });
}

function reserve(db: AppDatabase, key: string, linkId: string, ageSec: number, integrationId = 'r1') {
  db.beginSideEffectIntent(key, { kind: 'COMMENT_JIRA_TO_FRESH', integrationId, linkId, sourceId: 's', marker: `m-${key}` });
  raw(db).prepare('UPDATE side_effect_intents SET created_at = ? WHERE intent_key = ?').run(sqliteTime(-ageSec), key);
}

function addIntent(db: AppDatabase, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', sourceId: string, ageSec: number, integrationId = 'r1') {
  const intent = db.beginCreationIntent(direction, sourceId, integrationId, direction === 'JIRA_TO_FRESH' ? 'jira-1' : 'fresh-1');
  raw(db).prepare('UPDATE creation_intents SET created_at = ? WHERE marker = ?').run(sqliteTime(-ageSec), intent.marker);
  return intent;
}

function addJob(db: AppDatabase, job: { id: string; type?: string; status?: string; key?: string | null; payload?: object; ageSec?: number; lastError?: string }) {
  raw(db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, dedup_key, updated_at, integration_id)
    VALUES (?, ?, ?, ?, 5, 5, ?, ?, ?, ?)`).run(job.id, job.type ?? 'POLL_SYNC', JSON.stringify(job.payload ?? {}), job.status ?? 'FAILED',
    job.lastError ?? 'HTTP 404', job.key ?? null, sqliteTime(-(job.ageSec ?? 60)), (job.payload as { integrationId?: string } | undefined)?.integrationId ?? null);
}

/** Saves the enabled rule `id` named 'Bad' without connections, then corrupts its stored field mappings. */
function corruptRule(db: AppDatabase, id: string) {
  db.saveIntegration(rule(id, { name: 'Bad' }));
  raw(db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{', id);
}

/** Every FAILED job counts once: as a standalone job or under the one intent or pair that owns it. */
function assertCountedOnce(details: InboxDetails, failed: number) {
  const owned = [...details.items.links, ...details.items.intents].reduce((sum, owner) => sum + owner.failedJobs, 0);
  assert.equal(details.counts.jobs + owned, failed);
}

test('an empty database with an encryption key has nothing in the inbox', () => {
  const db = setup();
  const { summary, details } = evaluate(db);
  assert.deepEqual(summary, { total: 0, counts: { system: 0, rules: 0, metadata: 0, polling: 0, intents: 0, links: 0, jobs: 0 }, unavailable: [] });
  assert.deepEqual(details.items, { system: [], rules: [], metadata: [], polling: [], intents: [], links: [], jobs: [] });
  assert.equal(details.checkedAt, iso(0));
  db.close();
});

test('system items: missing key, failed and overdue backups (redacted, as in health) and a stale queue', () => {
  const keyless = setup({ key: false });
  assert.deepEqual(evaluate(keyless).details.items.system, [{
    kind: 'ENCRYPTION_KEY_MISSING', severity: 'warning',
    message: 'SETTINGS_ENCRYPTION_KEY is not set: stored credentials are not encrypted at rest and backups cannot be downloaded from the dashboard. ' +
      'Set the key and restart the service; stored credentials are encrypted at startup.'
  }]);
  assert.equal(evaluate(keyless).summary.total, 1);
  keyless.close();

  const db = setup();
  const backups = { supported: true, lastError: 'disk full at https://backup.example.com/x token=abc', getConfig: () => ({ enabled: true, intervalHours: 24, keep: 7 }),
    list: () => [{ name: 'sync-x.db', size: 1, createdAt: iso(-49 * 3600) }] } as unknown as BackupService;
  db.pushQueueJob({ id: 'due', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-16 * 60) });
  const { report, details } = evaluate(db, backups);
  assert.deepEqual(details.items.system.map(item => [item.kind, item.severity]),
    [['BACKUP_FAILED', 'error'], ['BACKUP_OVERDUE', 'warning'], ['QUEUE_STALE', 'warning']]);
  assert.equal(details.items.system[0]!.message, 'Database backup failed: disk full at [URL] token=[redacted]');
  assert.equal(details.items.system[1]!.message, 'Database backups are overdue');
  assert.equal(details.items.system[2]!.message, report.problems.find(p => p.message.startsWith('The oldest due'))!.message);
  db.close();
});

test('rules without a connection count when enabled or when queued jobs wait for them', () => {
  const db = setup();
  db.saveIntegration(rule('enabled', { name: 'B enabled', jiraConnectionId: 'jira-1' }));
  db.saveIntegration(rule('waiting', { name: 'A waiting', enabled: false }));
  db.saveIntegration(rule('draft', { name: 'C draft', enabled: false }));
  for (const id of ['w1', 'w2']) db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'waiting' }, maxAttempts: 5, scheduledAt: iso(60) });
  // Claimed: it goes back to waiting as soon as the worker sees that the rule has no connections.
  addJob(db, { id: 'w3', status: 'PROCESSING', payload: { integrationId: 'waiting' } });
  for (const status of ['COMPLETED', 'FAILED']) addJob(db, { id: status, status, payload: { integrationId: 'waiting' } });
  const { details } = evaluate(db);
  assert.deepEqual(details.items.rules, [
    { integrationId: 'waiting', integrationName: 'A waiting', enabled: false, missing: ['jira', 'fresh'], waitingJobs: 3 },
    { integrationId: 'enabled', integrationName: 'B enabled', enabled: true, missing: ['fresh'], waitingJobs: 0 }
  ]);
  assert.equal(details.counts.rules, 2);
  db.close();
});

test('a rule with invalid configuration is one rules item and its jobs say why (JFSHD-140)', () => {
  const db = setup();
  corruptRule(db, 'bad');
  db.pushQueueJob({ id: 'bad-pending', type: 'POLL_SYNC', payload: { integrationId: 'bad' }, maxAttempts: 5, scheduledAt: iso(60) });
  addJob(db, { id: 'bad-failed', key: pollJobKey('bad', 'JIRA_TO_FRESH', 'SD-9'), payload: { integrationId: 'bad' } });
  addLink(db, 'bad-review', 'SD-20', 20, { creationRecoveryNeedsReview: true }, 'bad');
  addIntent(db, 'JIRA_TO_FRESH', 'SD-21', STUCK_SEC + 1, 'bad');
  const { summary, details } = evaluate(db);
  assert.deepEqual(details.items.rules, [{ integrationId: 'bad', integrationName: 'Bad', enabled: true, missing: [], waitingJobs: 1, invalid: true }]);
  assert.equal(details.counts.rules, 1);
  assert.deepEqual(details.items.jobs.map(job => [job.id, job.integrationName, job.retryable, job.note]),
    [['bad-failed', 'Bad', false, 'The rule of this job has invalid configuration; restore or delete the rule first']]);
  // Its pairs and intents carry its name too; polling and sync skip it, so an intent's rule counts as not enabled.
  assert.deepEqual(details.items.links.map(link => [link.id, link.integrationName]), [['bad-review', 'Bad']]);
  assert.deepEqual(details.items.intents.map(intent => [intent.sourceId, intent.integrationName, intent.ruleEnabled]), [['SD-21', 'Bad', false]]);
  assert.equal(summary.total, details.total);
  db.close();
});

test('a disabled rule with invalid configuration is still a health problem and a rules item while paused for maintenance', () => {
  const db = setup();
  db.saveIntegration(rule('bad', { name: 'Bad', enabled: false }));
  raw(db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{', 'bad');
  setMaintenancePaused(db, true);
  const { report, details } = evaluate(db);
  assert.equal(report.maintenance.paused, true);
  const problems = report.problems.filter(problem => problem.area === 'rules');
  assert.equal(problems.length, 1);
  assert.match(problems[0]!.message, /^Rule "Bad" \(bad\) has invalid configuration; polling and sync skip it/);
  assert.deepEqual(details.items.rules, [{ integrationId: 'bad', integrationName: 'Bad', enabled: false, missing: [], waitingJobs: 0, invalid: true }]);
  db.close();
});

test('polling items: monitored failures and stale directions only, with the polled connection', () => {
  const db = setup();
  db.getOrCreatePollingState('r1', 'JIRA_TO_FRESH', iso(-5000));
  db.getOrCreatePollingState('r1', 'FRESH_TO_JIRA', iso(-5000));
  db.completePollingCycle('r1', 'JIRA_TO_FRESH', 'c', iso(-30), iso(60), false);
  db.failPollingCycle('r1', 'JIRA_TO_FRESH', 'HTTP 500 at https://test.atlassian.net/rest', iso(60));
  db.completePollingCycle('r1', 'FRESH_TO_JIRA', 'c', iso(-4000), iso(60), false);
  db.failPollingCycle('r1', 'FRESH_TO_JIRA', 'timeout', iso(60));
  let { report, details } = evaluate(db);
  assert.deepEqual(details.items.polling, [
    { integrationId: 'r1', integrationName: 'Rule r1', direction: 'FRESH_TO_JIRA', connectionId: 'fresh-1', connectionName: 'Freshservice',
      lastError: 'timeout', lastCompletedAt: iso(-4000), stale: true },
    { integrationId: 'r1', integrationName: 'Rule r1', direction: 'JIRA_TO_FRESH', connectionId: 'jira-1', connectionName: 'Jira Cloud',
      lastError: 'HTTP 500 at [URL]', lastCompletedAt: iso(-30), stale: false }
  ]);
  assert.equal(report.problems.filter(p => p.area === 'polling').length, 3);

  // A direction the rule no longer polls is not monitored, so its old failure and age are no item.
  db.saveIntegration({ ...db.getIntegration('r1')!, direction: 'JIRA_TO_FRESH' });
  ({ report, details } = evaluate(db));
  assert.deepEqual(details.items.polling.map(item => item.direction), ['JIRA_TO_FRESH']);
  assert.equal(report.polling.find(p => p.direction === 'FRESH_TO_JIRA')!.stale, false);

  const hour = (offset: number) => `${String((new Date(NOW).getUTCHours() + offset) % 24).padStart(2, '0')}:00`;
  for (const change of [{ enabled: false }, { workingHoursFrom: hour(2), workingHoursTo: hour(3) }, { jiraConnectionId: null }]) {
    db.saveIntegration({ ...rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }), ...change });
    assert.deepEqual(evaluate(db).details.items.polling, [], JSON.stringify(change));
  }
  db.close();
});

test('polling items: a stale direction without an error is listed, a recent one is not', () => {
  const db = setup();
  db.getOrCreatePollingState('r1', 'JIRA_TO_FRESH', iso(-5000));
  db.getOrCreatePollingState('r1', 'FRESH_TO_JIRA', iso(-5000));
  db.completePollingCycle('r1', 'JIRA_TO_FRESH', 'c', iso(-4000), iso(60), false);
  db.completePollingCycle('r1', 'FRESH_TO_JIRA', 'c', iso(-30), iso(60), false);
  const { summary, details } = evaluate(db);
  assert.deepEqual(details.items.polling, [
    { integrationId: 'r1', integrationName: 'Rule r1', direction: 'JIRA_TO_FRESH', connectionId: 'jira-1', connectionName: 'Jira Cloud',
      lastError: null, lastCompletedAt: iso(-4000), stale: true }
  ]);
  assert.equal(summary.counts.polling, 1);
  db.close();
});

test('polling items: a direction that is catching up after a partial scan is no item, a failed or stale one still is (JFSHD-171)', () => {
  const db = setup();
  db.getOrCreatePollingState('r1', 'JIRA_TO_FRESH', iso(-5000));
  db.completePollingCycle('r1', 'JIRA_TO_FRESH', iso(-600), iso(-30), iso(-30), false, false, 'PARTIAL');
  let { report, summary, details } = evaluate(db);
  assert.deepEqual(report.polling.map(p => [p.direction, p.coverage]), [['JIRA_TO_FRESH', 'CATCHING_UP'], ['FRESH_TO_JIRA', 'INITIAL']]);
  assert.deepEqual([summary.counts.polling, details.items.polling], [0, []]);

  db.failPollingCycle('r1', 'JIRA_TO_FRESH', 'timeout', iso(60));
  ({ report, summary, details } = evaluate(db));
  assert.equal(report.polling[0]!.coverage, 'FAILED');
  assert.deepEqual([summary.counts.polling, details.items.polling.map(item => [item.direction, item.lastError, item.stale])], [1, [['JIRA_TO_FRESH', 'timeout', false]]]);

  db.completePollingCycle('r1', 'JIRA_TO_FRESH', iso(-600), iso(-4000), iso(-3900), false, false, 'PARTIAL');
  ({ report, summary, details } = evaluate(db));
  assert.equal(report.polling[0]!.coverage, 'OVERDUE');
  assert.deepEqual([summary.counts.polling, details.items.polling.map(item => [item.direction, item.lastError, item.stale])], [1, [['JIRA_TO_FRESH', null, true]]]);
  db.close();
});

test('links: pairs in review or with a missing record count at any age, reservations only after the job watchdog', () => {
  const db = setup();
  const closed = { jiraSnapshot: { status: 'Done', statusCategory: 'done' }, freshSnapshot: { status: 5 } } as SyncLinkMetadata;
  addLink(db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
  addLink(db, 'missing', 'SD-2', 2, { missingRemote: { since: iso(-10), error: 'HTTP 404' } });
  addLink(db, 'recovery', 'SD-3', 3, { pendingCreationRecovery: 'FRESH_TO_JIRA' });
  addLink(db, 'post', 'SD-4', 4, { pendingPostCreate: true });
  addLink(db, 'description', 'SD-5', 5, { pendingJiraDescription: { expectedHash: 'h' } });
  addLink(db, 'marker', 'SD-6', 6, { pendingMarkerCleanup: { target: 'JIRA', marker: 'm' } });
  addLink(db, 'fields', 'SD-7', 7, { pendingJiraFields: ['priority'] });
  addLink(db, 'quoted', 'SD-8', 8, { jiraSnapshot: { description: 'see "missingRemote" and "creationRecoveryNeedsReview"' } as any });
  addLink(db, 'closed', 'SD-9', 9, closed);
  addLink(db, 'active', 'SD-10', 10);
  addLink(db, 'old-effect', 'SD-11', 11, closed);
  addLink(db, 'young-effect', 'SD-12', 12);
  reserve(db, 'k-old', 'old-effect', STUCK_SEC + 1);
  reserve(db, 'k-young', 'young-effect', 14 * 60);
  // A reservation of another rule that names a link of r1 is not a reservation of that link.
  db.saveIntegration(rule('r2', { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) }));
  reserve(db, 'k-other', 'active', STUCK_SEC + 60, 'r2');

  assert.deepEqual(db.listFlaggedSyncLinks().map(link => link.id).sort(), ['missing', 'review']);
  const { details } = evaluate(db);
  assert.deepEqual(details.items.links.map(link => [link.id, link.state]).sort(),
    [['missing', 'MISSING_REMOTE'], ['old-effect', 'RECOVERY_PENDING'], ['review', 'NEEDS_REVIEW']]);
  assert.equal(details.counts.links, 3);
  db.close();
});

test('the flagged-link pre-filter is a superset of the pairs linkState puts in review or missing', () => {
  const db = setup();
  const values: unknown[] = [true, 1, 'yes', { since: 's', error: 'e' }, [], false, 0, '', null, undefined];
  let n = 0;
  for (const review of values) {
    for (const missing of values) {
      n++;
      addLink(db, `l${n}`, `SD-${n}`, n, { creationRecoveryNeedsReview: review, missingRemote: missing } as any);
    }
  }
  const candidates = new Set(db.listFlaggedSyncLinks().map(link => link.id));
  let flagged = 0;
  for (const link of db.getSyncLinksByIntegration('r1')) {
    const state = linkState(link);
    if (state === 'NEEDS_REVIEW' || state === 'MISSING_REMOTE') {
      flagged++;
      assert.ok(candidates.has(link.id), link.id);
    }
  }
  assert.ok(flagged > 0);
  assert.equal(evaluate(db).details.counts.links, flagged);
  db.close();
});

test('intents: unresolved after the job watchdog or with a failed job count; resolved and rejected never do', () => {
  const db = setup();
  addIntent(db, 'JIRA_TO_FRESH', 'SD-1', STUCK_SEC + 1);
  addIntent(db, 'JIRA_TO_FRESH', 'SD-2', 14 * 60);
  addIntent(db, 'FRESH_TO_JIRA', '105', 14 * 60);
  addJob(db, { id: 'f2j', key: pollJobKey('r1', 'FRESH_TO_JIRA', 105), payload: { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 105 } });
  addIntent(db, 'JIRA_TO_FRESH', 'SD-3', STUCK_SEC + 60);
  db.setCreationIntentResult('JIRA_TO_FRESH', 'SD-3', { id: 7 }, 'jira-1');
  addIntent(db, 'FRESH_TO_JIRA', '106', STUCK_SEC + 60);
  db.setCreationIntentRejected('FRESH_TO_JIRA', '106', true, 'fresh-1');

  const { details, report } = evaluate(db);
  assert.deepEqual(details.items.intents.map(intent => [intent.direction, intent.sourceId, intent.failedJobs]),
    [['JIRA_TO_FRESH', 'SD-1', 0], ['FRESH_TO_JIRA', '105', 1]]);
  const [jira, fresh] = details.items.intents;
  assert.equal(jira!.sourceUrl, 'https://test.atlassian.net/browse/SD-1');
  assert.equal(fresh!.sourceUrl, 'https://test.freshservice.com/helpdesk/tickets/105');
  assert.match(jira!.marker, /^syncintent[0-9a-f]{32}$/);
  assert.equal(jira!.createdAt, `${sqliteTime(-(STUCK_SEC + 1)).replace(' ', 'T')}Z`);
  assert.deepEqual([jira!.integrationName, jira!.ruleEnabled, jira!.ruleDirection], ['Rule r1', true, 'BIDIRECTIONAL']);
  // The intent owns its failed search job, which stays retryable (it repeats only the marker search).
  assert.deepEqual(fresh!.jobs.map(job => [job.id, job.retryable, job.note]), [['f2j', true, null]]);
  assert.equal(details.counts.jobs, 0);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('a failed job counts once: under its pair or intent, otherwise as a standalone job', () => {
  const db = setup();
  addLink(db, 'missing', 'SD-1', 1, { missingRemote: { since: iso(-10), error: 'HTTP 404' } });
  addJob(db, { id: 'poll', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1'), payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' }, ageSec: 30 });
  addJob(db, { id: 'resync', type: 'RESYNC_LINK', key: resyncJobKey('r1', 'missing'), payload: { integrationId: 'r1', linkId: 'missing', jiraKey: 'SD-1', freshTicketId: 1 }, ageSec: 20 });
  addJob(db, { id: 'policy', type: 'REMOTE_DELETION', key: deletionJobKey('r1', 'missing'), payload: { integrationId: 'r1', linkId: 'missing', jiraKey: 'SD-1', freshTicketId: 1 }, ageSec: 15 });
  // A manual push has no dedup key, so it is a standalone job even when it names the pair.
  addJob(db, { id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'r1', jiraKey: 'SD-1' }, ageSec: 10 });
  addIntent(db, 'JIRA_TO_FRESH', 'SD-2', 60);
  addJob(db, { id: 'search', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-2'), payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' } });
  addLink(db, 'active', 'SD-3', 3);
  addJob(db, { id: 'active-job', key: pollJobKey('r1', 'FRESH_TO_JIRA', 3), payload: { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 3 } });
  addJob(db, { id: 'pending', status: 'PENDING', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1'), payload: {} });

  const { report, summary, details } = evaluate(db);
  assert.deepEqual(details.counts, { system: 0, rules: 0, metadata: 0, polling: 0, intents: 1, links: 1, jobs: 2 });
  assert.deepEqual(summary.counts, details.counts);
  assert.equal(details.items.links[0]!.failedJobs, 3);
  assert.deepEqual(details.items.links[0]!.jobs.map(job => job.id), ['policy', 'resync', 'poll']);
  assert.deepEqual(details.items.intents[0]!.jobs.map(job => job.id), ['search']);
  assert.deepEqual(details.items.jobs.map(job => job.id), ['manual', 'active-job']);
  assert.equal(report.queue.failed, 6);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('a failed job carries the attempt limit of its retries: in the list, under a pair and in a group of one cause', () => {
  const db = setup();
  addLink(db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
  const fail = (id: string, jiraKey: string, retryBudget?: number) => {
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey }, maxAttempts: 5 });
    raw(db).prepare('UPDATE queue_jobs SET dedup_key = ? WHERE id = ?').run(pollJobKey('r1', 'JIRA_TO_FRESH', jiraKey), id);
    // As the worker does: every retry stores its limit, and the last failure keeps it.
    if (retryBudget) db.failJob(id, 'HTTP 503', 30, retryBudget);
    db.failJob(id, 'HTTP 503');
  };
  fail('pair-outage', 'SD-1', 12);
  fail('alone-outage', 'SD-2', 12);
  fail('alone-first', 'SD-3');
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  const details = inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE);
  const limits = (jobs: Array<{ id: string; maxAttempts: number; retryBudget: number | null }>) =>
    Object.fromEntries(jobs.map(job => [job.id, [job.maxAttempts, job.retryBudget]]));
  assert.deepEqual(limits(inboxDetails(db, report, NOW).items.jobs), { 'alone-outage': [5, 12], 'alone-first': [5, null] });
  assert.deepEqual(limits(details.items.links[0]!.jobs), { 'pair-outage': [5, 12] });
  assert.deepEqual(limits(groupPage(db, groupItems(details)[0]!.id).jobs), { 'alone-outage': [5, 12], 'alone-first': [5, null] });
  db.close();
});

test('retry is offered only for scheduled sync jobs of an existing rule whose pair is not in review or missing', () => {
  const db = setup();
  const poll = (id: string, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', entity: string | number, integrationId = 'r1') =>
    addJob(db, { id, key: pollJobKey(integrationId, direction, entity), lastError: 'Request failed: Bearer abc.def at https://x.example.com token=secret',
      payload: direction === 'JIRA_TO_FRESH' ? { integrationId, direction, jiraKey: entity } : { integrationId, direction, freshTicketId: entity } });
  addLink(db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
  poll('review-job', 'JIRA_TO_FRESH', 'SD-1');
  addLink(db, 'missing', 'SD-2', 2, { missingRemote: { since: iso(-10), error: 'HTTP 404' } });
  poll('missing-job', 'FRESH_TO_JIRA', 2);
  addJob(db, { id: 'resync-job', type: 'RESYNC_LINK', key: resyncJobKey('r1', 'missing'), payload: { integrationId: 'r1', linkId: 'missing' } });
  addJob(db, { id: 'policy-job', type: 'REMOTE_DELETION', key: deletionJobKey('r1', 'missing'), payload: { integrationId: 'r1', linkId: 'missing' } });
  addJob(db, { id: 'manual-job', type: 'MANUAL_SYNC', payload: { integrationId: 'r1', freshTicketId: 2 } });
  addLink(db, 'reserved', 'SD-3', 3);
  reserve(db, 'k', 'reserved', STUCK_SEC + 1);
  poll('reserved-job', 'JIRA_TO_FRESH', 'SD-3');
  addIntent(db, 'JIRA_TO_FRESH', 'SD-4', 60);
  poll('intent-job', 'JIRA_TO_FRESH', 'SD-4');
  poll('standalone-job', 'JIRA_TO_FRESH', 'SD-5');
  poll('gone-job', 'JIRA_TO_FRESH', 'SD-6', 'deleted-rule');
  addJob(db, { id: 'other-job', type: 'SOMETHING_ELSE', payload: { integrationId: 'r1' } });

  const { details } = evaluate(db);
  const jobs = [...details.items.links.flatMap(link => link.jobs), ...details.items.intents.flatMap(intent => intent.jobs), ...details.items.jobs];
  const byId = Object.fromEntries(jobs.map(job => [job.id, job]));
  assert.deepEqual(Object.fromEntries(Object.entries(byId).map(([id, job]) => [id, [job.retryable, job.note]])), {
    'review-job': [false, 'Resume the pair instead; a retry fails while it needs review'],
    'missing-job': [false, 'Push, retire or unlink the pair instead; a retry fails while a record is missing'],
    'resync-job': [false, 'A resync is not replayed from the Inbox; the next sweep or a new resync runs the pair again'],
    'policy-job': [false, 'The deletion policy is not replayed from the Inbox; the next linked check runs it again, or retry the job on the Queue page'],
    'manual-job': [false, 'A manual push is not replayed from the Inbox; push the pair again from its row'],
    'reserved-job': [true, null],
    'intent-job': [true, null],
    'standalone-job': [true, null],
    'gone-job': [false, 'The rule of this job no longer exists'],
    'other-job': [false, 'Only scheduled sync jobs can be retried here']
  });
  assert.equal(byId['review-job']!.lastError, 'Request failed: [credentials] at [URL] token=[redacted]');
  assert.deepEqual([byId['missing-job']!.integrationName, byId['missing-job']!.direction, byId['missing-job']!.jiraKey, byId['missing-job']!.freshTicketId],
    ['Rule r1', 'FRESH_TO_JIRA', null, 2]);
  assert.deepEqual([byId['gone-job']!.integrationId, byId['gone-job']!.integrationName], ['deleted-rule', null]);
  assert.equal(byId['manual-job']!.freshTicketId, 2);
  assert.ok(!('status' in byId['manual-job']!) && !('payload' in byId['manual-job']!));
  db.close();
});

test('lists are capped and ordered while the counts stay exact; the summary counts equal the details counts', () => {
  const db = setup();
  const standalone = Array.from({ length: INBOX_ITEM_LIMIT + 1 }, (_, i) => ({ id: `job-${String(i).padStart(3, '0')}`, ageSec: i % 2 ? 100 : 50 }));
  for (const job of standalone) addJob(db, { ...job, key: pollJobKey('r1', 'JIRA_TO_FRESH', job.id) });
  addIntent(db, 'JIRA_TO_FRESH', 'SD-2', STUCK_SEC + 100);
  addIntent(db, 'JIRA_TO_FRESH', 'SD-1', STUCK_SEC + 200);
  addLink(db, 'older', 'SD-5', 5, { creationRecoveryNeedsReview: true });
  addLink(db, 'never', 'SD-6', 6, { creationRecoveryNeedsReview: true });
  addLink(db, 'newer', 'SD-7', 7, { creationRecoveryNeedsReview: true });
  const synced = raw(db).prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?');
  synced.run('2026-01-01 00:00:00', 'older');
  synced.run(null, 'never');
  synced.run('2026-02-01 00:00:00', 'newer');

  const { report, summary, details } = evaluate(db);
  assert.deepEqual(summary, { total: details.total, counts: details.counts, unavailable: details.unavailable });
  assert.equal(details.counts.jobs, INBOX_ITEM_LIMIT + 1);
  assert.equal(details.items.jobs.length, INBOX_ITEM_LIMIT);
  // Newest first, then by id.
  const expected = standalone.sort((a, b) => a.ageSec - b.ageSec || (a.id < b.id ? -1 : 1)).slice(0, INBOX_ITEM_LIMIT).map(job => job.id);
  assert.deepEqual(details.items.jobs.map(job => job.id), expected);
  assert.deepEqual(details.items.intents.map(intent => intent.sourceId), ['SD-1', 'SD-2']);
  assert.deepEqual(details.items.links.map(link => link.id), ['newer', 'older', 'never']);
  assert.equal(details.total, INBOX_ITEM_LIMIT + 1 + 2 + 3);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('a group that cannot be evaluated is reported unavailable and its jobs count as standalone', () => {
  const db = setup();
  addIntent(db, 'JIRA_TO_FRESH', 'SD-1', STUCK_SEC + 1);
  addJob(db, { id: 'search', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1') });
  addLink(db, 'review', 'SD-2', 2, { creationRecoveryNeedsReview: true });
  db.listOpenCreationIntents = () => { throw new Error('SECRET-INTERNAL-ERROR'); };
  const errors: Array<[string, unknown]> = [];
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  const details = inboxDetails(db, report, NOW, (group, error) => errors.push([group, error]));
  const summary = inboxSummary(db, report, NOW);
  assert.deepEqual(details.unavailable, ['intents']);
  assert.deepEqual(summary.unavailable, ['intents']);
  assert.deepEqual(details.counts, { system: 0, rules: 0, metadata: 0, polling: 0, intents: 0, links: 1, jobs: 1 });
  assert.deepEqual(details.items.jobs.map(job => job.id), ['search']);
  assert.deepEqual(errors.map(([group]) => group), ['intents']);
  assert.ok(!JSON.stringify(details).includes('SECRET-INTERNAL-ERROR'));
  db.close();
});

test('the dedup key helpers match the keys the queue writes', () => {
  const db = setup();
  addLink(db, 'l1', 'SD-1', 105);
  db.enqueuePollingEntities('r1', 'JIRA_TO_FRESH', ['SD-1']);
  db.enqueuePollingEntities('r1', 'FRESH_TO_JIRA', [105]);
  const keys = () => (raw(db).prepare('SELECT dedup_key FROM queue_jobs').all() as Array<{ dedup_key: string }>).map(row => row.dedup_key);
  assert.deepEqual(keys().sort(), [pollJobKey('r1', 'FRESH_TO_JIRA', 105), pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1')].sort());
  raw(db).prepare('DELETE FROM queue_jobs').run();
  const link = db.getSyncLinkById('r1', 'l1')!;
  db.enqueueResyncLinks('r1', [link]);
  assert.deepEqual(keys(), [resyncJobKey('r1', 'l1')]);
  raw(db).prepare('DELETE FROM queue_jobs').run();
  db.enqueueLinkSync('r1', link, 'JIRA_TO_FRESH');
  assert.deepEqual(keys(), [resyncJobKey('r1', 'l1')]);
  raw(db).prepare('DELETE FROM queue_jobs').run();
  db.enqueueRemoteDeletion(link, new Date());
  db.enqueueRemoteDeletion(link, new Date());
  assert.deepEqual(keys(), [deletionJobKey('r1', 'l1')], 'one waiting job per pair');
  db.close();
});

test('every health problem has an inbox item', () => {
  const db = setup();
  const backups = { supported: true, lastError: 'disk full', getConfig: () => ({ enabled: true, intervalHours: 24, keep: 7 }),
    list: () => [{ name: 'sync-x.db', size: 1, createdAt: iso(-49 * 3600) }] } as unknown as BackupService;
  db.pushQueueJob({ id: 'due', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-16 * 60) });
  addJob(db, { id: 'failed', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1') });
  addLink(db, 'missing', 'SD-1', 1, { missingRemote: { since: iso(-10), error: 'HTTP 404' } });
  db.getOrCreatePollingState('r1', 'JIRA_TO_FRESH', iso(-5000));
  db.failPollingCycle('r1', 'JIRA_TO_FRESH', 'boom', iso(60));
  corruptRule(db, 'bad');
  const { report, details } = evaluate(db, backups);
  const groups: Record<string, number> = {
    queue: details.counts.jobs + details.counts.links + details.items.system.filter(item => item.kind === 'QUEUE_STALE').length,
    polling: details.counts.polling,
    backups: details.items.system.filter(item => item.kind.startsWith('BACKUP_')).length,
    rules: details.items.rules.filter(item => item.invalid).length
  };
  assert.deepEqual([...new Set(report.problems.map(problem => problem.area))].sort(), ['backups', 'polling', 'queue', 'rules']);
  for (const problem of report.problems) assert.ok(groups[problem.area]! > 0, problem.area);
  assert.ok(details.total > 0);
  db.close();
});

// --- Job groups (JFSHD-172) ---------------------------------------------------------------------

const FIELD_A = 'HTTP 400 Field Validation Error: customfield_10050: Performance Details is required.';
const FIELD_B = 'HTTP 400 Field Validation Error: customfield_10051: Justification is required.';
const FIRST_PAGE: InboxJobGroupQuery = { limit: 50, offset: 0 };

/** The Inbox with its job groups, from one evaluation. */
function grouped(db: AppDatabase, query: Partial<InboxJobGroupQuery> = {}) {
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  return { report, details: inboxDetailsWithJobGroups(db, report, NOW, { ...FIRST_PAGE, ...query }) };
}

function groupPage(db: AppDatabase, groupId: string, query: Partial<InboxJobGroupPageQuery> = {}) {
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  return inboxJobGroupPage(db, report, NOW, groupId, { limit: 50, offset: 0, ...query });
}

/** The standalone FAILED poll job of a record, as the poller leaves it. */
function failedPoll(db: AppDatabase, id: string, ageSec: number, lastError: string,
  entity: { direction: 'JIRA_TO_FRESH'; jiraKey: string } | { direction: 'FRESH_TO_JIRA'; freshTicketId: number }, integrationId = 'r1') {
  const record = entity.direction === 'JIRA_TO_FRESH' ? entity.jiraKey : entity.freshTicketId;
  addJob(db, { id, ageSec, lastError, key: pollJobKey(integrationId, entity.direction, record), payload: { integrationId, ...entity } });
}

function groupItems(details: InboxDetails): InboxJobGroup[] {
  return details.jobGroups!.items;
}

test('job groups: 344 failed tickets of one rule form two groups that add up to the jobs count and page by 50', () => {
  const db = setup();
  const ids = Array.from({ length: 342 }, (_, i) => `a-${String(i).padStart(3, '0')}`);
  // a-000 is the newest, a-341 the oldest.
  ids.forEach((id, i) => failedPoll(db, id, 1000 + i, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 5000 + i }));
  failedPoll(db, 'b-1', 10, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 9001 });
  failedPoll(db, 'b-2', 20, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 9002 });

  const { report, details } = grouped(db);
  const summary = inboxSummary(db, report, NOW);
  assert.equal(details.counts.jobs, 344);
  assert.equal(details.total, 344);
  assert.equal(details.total, inboxDetails(db, report, NOW).total);
  assert.equal(details.total, summary.total);
  const groups = details.jobGroups!;
  assert.deepEqual([groups.total, groups.jobs, groups.limit, groups.offset], [2, 344, 50, 0]);
  assert.equal(groups.jobs, details.counts.jobs);
  assert.deepEqual(groups.items.map(group => [group.jobs, group.records]), [[342, 342], [2, 2]]);
  assert.deepEqual(groups.items.map(group => group.cause), [FIELD_A, FIELD_B]);
  assert.deepEqual(groups.items.map(group => group.category), ['VALIDATION', 'VALIDATION']);
  assert.deepEqual(groups.items.map(group => [group.integrationId, group.integrationName, group.direction]), Array(2).fill(['r1', 'Rule r1', 'FRESH_TO_JIRA']));
  assert.deepEqual([groups.items[0]!.firstFailedAt, groups.items[0]!.lastFailedAt], [sqliteTime(-(1000 + 341)), sqliteTime(-1000)]);
  assert.deepEqual([groups.items[1]!.firstFailedAt, groups.items[1]!.lastFailedAt], [sqliteTime(-20), sqliteTime(-10)]);
  assert.equal(new Set(groups.items.map(group => group.id)).size, 2);

  const id = groups.items[0]!.id;
  const first = groupPage(db, id);
  assert.deepEqual([first.total, first.jobs.length, first.limit, first.offset, first.checkedAt], [342, 50, 50, 0, iso(0)]);
  assert.deepEqual(first.group, groups.items[0]);
  const page = groupPage(db, id, { limit: 50, offset: 100 });
  assert.equal(page.total, 342);
  assert.deepEqual(page.jobs.map(job => job.id), ids.slice(100, 150));
  assert.ok(page.jobs.every(job => job.retryable && job.note === null));
  assert.deepEqual([page.jobs[0]!.freshTicketId, page.jobs[0]!.lastError], [5100, FIELD_A]);
  const last = groupPage(db, id, { limit: 50, offset: 300 });
  assert.deepEqual(last.jobs.map(job => job.id), ids.slice(300));
  assert.equal(last.jobs.length, 42);
  assert.equal(groupPage(db, id, { limit: 50, offset: 342 }).jobs.length, 0);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('job groups: the same errors of another rule are other groups; the filters and the paging act on the groups', () => {
  const db = setup();
  db.saveIntegration(rule('r2', { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) }));
  const AUTH = 'HTTP 401 Authentication/Permission Denied: Unauthorized';
  let n = 0;
  const fail = (count: number, integrationId: string, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', error: string, ageSec: number) => {
    for (let i = 0; i < count; i++, n++) {
      failedPoll(db, `j${n}`, ageSec + i, error, direction === 'JIRA_TO_FRESH' ? { direction, jiraKey: `SD-${n}` } : { direction, freshTicketId: 100 + n }, integrationId);
    }
  };
  fail(3, 'r1', 'FRESH_TO_JIRA', FIELD_A, 100);
  fail(1, 'r1', 'FRESH_TO_JIRA', FIELD_B, 100);
  fail(2, 'r1', 'JIRA_TO_FRESH', FIELD_A, 100);
  fail(2, 'r2', 'FRESH_TO_JIRA', FIELD_A, 50);
  fail(1, 'r2', 'JIRA_TO_FRESH', AUTH, 100);

  const { report, details } = grouped(db);
  const all = groupItems(details);
  assert.deepEqual([details.jobGroups!.total, details.jobGroups!.jobs, details.counts.jobs], [5, 9, 9]);
  assert.deepEqual(all.map(group => group.jobs), [3, 2, 2, 1, 1]);
  assert.equal(new Set(all.map(group => group.id)).size, 5);
  const ofRule = (rule: string, direction: string, cause: string) => all.find(group => group.integrationId === rule && group.direction === direction && group.cause === cause)!;
  assert.notEqual(ofRule('r1', 'FRESH_TO_JIRA', FIELD_A).id, ofRule('r2', 'FRESH_TO_JIRA', FIELD_A).id);
  assert.notEqual(ofRule('r1', 'FRESH_TO_JIRA', FIELD_A).id, ofRule('r1', 'JIRA_TO_FRESH', FIELD_A).id);
  assert.equal(ofRule('r2', 'FRESH_TO_JIRA', FIELD_A).integrationName, 'Rule r2');
  // Equal sizes: the group that failed last comes first.
  assert.deepEqual(all.slice(1, 3).map(group => [group.integrationId, group.direction]), [['r2', 'FRESH_TO_JIRA'], ['r1', 'JIRA_TO_FRESH']]);

  const filtered = (query: Partial<InboxJobGroupQuery>) => {
    const groups = grouped(db, query).details.jobGroups!;
    return [groups.total, groups.jobs, groups.items.length];
  };
  assert.deepEqual(filtered({ integrationId: 'r2' }), [2, 3, 2]);
  assert.deepEqual(filtered({ integrationId: 'r1' }), [3, 6, 3]);
  assert.deepEqual(filtered({ integrationId: 'nope' }), [0, 0, 0]);
  assert.deepEqual(filtered({ direction: 'JIRA_TO_FRESH' }), [2, 3, 2]);
  assert.deepEqual(filtered({ direction: 'FRESH_TO_JIRA' }), [3, 6, 3]);
  assert.deepEqual(filtered({ category: 'AUTH' }), [1, 1, 1]);
  assert.deepEqual(filtered({ category: 'VALIDATION' }), [4, 8, 4]);
  assert.deepEqual(filtered({ category: 'RATE_LIMIT' }), [0, 0, 0]);
  assert.deepEqual(filtered({ integrationId: 'r1', direction: 'FRESH_TO_JIRA', category: 'VALIDATION' }), [2, 4, 2]);
  assert.deepEqual(groupItems(grouped(db, { category: 'AUTH' }).details).map(group => group.integrationId), ['r2']);

  // Paging moves over the groups only: the totals stay.
  const second = grouped(db, { limit: 1, offset: 1 }).details.jobGroups!;
  assert.deepEqual([second.total, second.jobs, second.limit, second.offset], [5, 9, 1, 1]);
  assert.deepEqual(second.items, [all[1]]);
  assert.deepEqual(grouped(db, { limit: 2, offset: 4 }).details.jobGroups!.items, [all[4]]);
  assert.deepEqual(grouped(db, { limit: 1, offset: 1, integrationId: 'r1' }).details.jobGroups!.items.map(group => group.id), [groupItems(grouped(db, { integrationId: 'r1' }).details)[1]!.id]);
  assert.deepEqual(grouped(db, { limit: 5, offset: 9 }).details.jobGroups!.items, []);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('job groups hold exactly the standalone jobs: a pair or creation that owns a failed job never doubles it', () => {
  const db = setup();
  addLink(db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
  assert.equal(linkState(db.getSyncLinkById('r1', 'review')!), 'NEEDS_REVIEW');
  addIntent(db, 'JIRA_TO_FRESH', 'SD-2', STUCK_SEC + 1);
  failedPoll(db, 'pair-job', 50, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' });
  failedPoll(db, 'intent-job', 40, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' });

  let { report, details } = grouped(db);
  assert.deepEqual(details.counts, { system: 0, rules: 0, metadata: 0, polling: 0, intents: 1, links: 1, jobs: 0 });
  assert.deepEqual([details.items.links[0]!.failedJobs, details.items.intents[0]!.failedJobs], [1, 1]);
  assert.deepEqual(details.jobGroups, { total: 0, jobs: 0, limit: 50, offset: 0, items: [] });
  const sharedId = jobGroupId('x', 'r1', 'JIRA_TO_FRESH', FIELD_A);
  assert.deepEqual(groupPage(db, sharedId), { checkedAt: iso(0), group: null, total: 0, limit: 50, offset: 0, jobs: [] });
  assertCountedOnce(details, report.queue.failed);

  // A standalone job with the same text is the only member of the group.
  failedPoll(db, 'free-job', 30, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-3' });
  ({ report, details } = grouped(db));
  const inbox = inboxDetails(db, report, NOW);
  const summary = inboxSummary(db, report, NOW);
  assert.deepEqual([details.counts, details.total, details.unavailable], [inbox.counts, inbox.total, inbox.unavailable]);
  assert.deepEqual([summary.counts, summary.total], [inbox.counts, inbox.total]);
  assert.deepEqual(details.counts, { system: 0, rules: 0, metadata: 0, polling: 0, intents: 1, links: 1, jobs: 1 });
  assert.equal(groupItems(details).reduce((sum, group) => sum + group.jobs, 0), details.counts.jobs);
  assert.deepEqual(groupItems(details).map(group => [group.id, group.jobs, group.records]), [[sharedId, 1, 1]]);
  assert.deepEqual(groupPage(db, sharedId).jobs.map(job => job.id), ['free-job']);
  assert.deepEqual(details.items.links[0]!.jobs.map(job => job.id), ['pair-job']);
  assert.deepEqual(details.items.intents[0]!.jobs.map(job => job.id), ['intent-job']);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('job group page: a manual push and a resync stay unretryable with their notes, a job of a missing rule is another group', () => {
  const db = setup();
  addLink(db, 'active', 'SD-6', 6);
  const payload = { integrationId: 'r1', direction: 'JIRA_TO_FRESH' };
  addJob(db, { id: 'manual', type: 'MANUAL_SYNC', ageSec: 30, lastError: FIELD_A, payload: { ...payload, jiraKey: 'SD-5' } });
  addJob(db, { id: 'resync', type: 'RESYNC_LINK', ageSec: 20, lastError: FIELD_A, key: resyncJobKey('r1', 'active'), payload: { ...payload, linkId: 'active', jiraKey: 'SD-6' } });
  failedPoll(db, 'poll', 10, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-7' });
  failedPoll(db, 'gone', 15, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-8' }, 'deleted-rule');

  const { report, details } = grouped(db);
  assert.equal(details.counts.jobs, 4);
  assert.deepEqual(groupItems(details).map(group => [group.integrationId, group.integrationName, group.jobs]), [['r1', 'Rule r1', 3], ['deleted-rule', null, 1]]);
  const [own, missing] = groupItems(details);
  assert.notEqual(own!.id, missing!.id);

  const page = groupPage(db, own!.id);
  assert.deepEqual(page.jobs.map(job => [job.id, job.retryable, job.note]), [
    ['poll', true, null],
    ['resync', false, 'A resync is not replayed from the Inbox; the next sweep or a new resync runs the pair again'],
    ['manual', false, 'A manual push is not replayed from the Inbox; push the pair again from its row']
  ]);
  const gone = groupPage(db, missing!.id);
  assert.deepEqual(gone.group, missing);
  assert.deepEqual(gone.jobs.map(job => [job.id, job.integrationName, job.retryable, job.note]), [['gone', null, false, 'The rule of this job no longer exists']]);
  assertCountedOnce(details, report.queue.failed);
  db.close();
});

test('job groups follow the queue: a retried or dismissed job leaves its group, an emptied group is gone', () => {
  const db = setup();
  const ids = ['a', 'b', 'c', 'd', 'e'];
  ids.forEach((id, i) => failedPoll(db, id, 10 + i, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 100 + i }));
  const id = groupItems(grouped(db).details)[0]!.id;
  assert.equal(groupPage(db, id).total, 5);

  assert.deepEqual(db.retryFailedJobs(['a', 'b']), { requeued: 2, skipped: 0 });
  let { details } = grouped(db);
  assert.deepEqual([details.counts.jobs, groupItems(details).map(group => group.jobs), details.jobGroups!.jobs], [3, [3], 3]);
  assert.deepEqual(groupPage(db, id).jobs.map(job => job.id), ['c', 'd', 'e']);

  assert.equal(db.deleteFailedJobs(['c']), 1);
  assert.equal(groupPage(db, id).group!.jobs, 2);
  assert.deepEqual(db.retryFailedJobs(['d']), { requeued: 1, skipped: 0 });
  assert.equal(db.deleteFailedJobs(['e']), 1);
  const empty = groupPage(db, id);
  assert.deepEqual([empty.group, empty.total, empty.jobs], [null, 0, []]);
  ({ details } = grouped(db));
  assert.deepEqual(details.jobGroups, { total: 0, jobs: 0, limit: 50, offset: 0, items: [] });
  assert.equal(details.counts.jobs, 0);

  // Dismissing every job of a group in one call gives the same.
  failedPoll(db, 'f', 10, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 200 });
  failedPoll(db, 'g', 20, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 201 });
  const other = groupItems(grouped(db).details)[0]!.id;
  assert.equal(db.deleteFailedJobs(['f', 'g']), 2);
  assert.equal(groupPage(db, other).group, null);
  assert.deepEqual(groupItems(grouped(db).details), []);
  db.close();
});

test('job groups: unknown errors group only when identical, a job without error text is a group of its own', () => {
  const db = setup();
  const entity = (n: number) => ({ direction: 'JIRA_TO_FRESH', jiraKey: `SD-${n}` }) as const;
  failedPoll(db, 'u1', 10, 'Something odd happened', entity(1));
  failedPoll(db, 'u2', 20, 'Something else happened', entity(2));
  failedPoll(db, 'u3', 30, 'Third thing happened', entity(3));
  failedPoll(db, 'd1', 40, 'Same thing happened', entity(4));
  failedPoll(db, 'd2', 50, 'Same thing happened', entity(5));
  failedPoll(db, 'n1', 60, '  ', entity(6));
  failedPoll(db, 'n2', 70, 'x', entity(7));
  raw(db).prepare('UPDATE queue_jobs SET last_error = NULL WHERE id = ?').run('n2');

  const { details } = grouped(db);
  const groups = groupItems(details);
  assert.equal(details.counts.jobs, 7);
  assert.equal(groups.length, 6);
  assert.deepEqual(groups.map(group => group.jobs), [2, 1, 1, 1, 1, 1]);
  assert.deepEqual([groups[0]!.cause, groups[0]!.category, groups[0]!.records], ['Same thing happened', 'UNKNOWN', 2]);
  assert.ok(groups.every(group => group.category === 'UNKNOWN'));
  assert.deepEqual(groups.filter(group => group.cause === null).length, 2);
  assert.equal(groups.filter(group => group.cause !== null && group.jobs === 1).length, 3);
  assert.equal(new Set(groups.map(group => group.id)).size, 6);
  for (const group of groups.filter(group => group.cause === null)) {
    const page = groupPage(db, group.id);
    assert.equal(page.jobs.length, 1);
    assert.equal(page.jobs[0]!.lastError === null || page.jobs[0]!.lastError!.trim() === '', true);
  }
  db.close();
});

test('job group page: the record filter keeps one Jira issue or Freshworks ticket; a record with two failed rows counts once as a record', () => {
  const db = setup();
  // A key can hold several FAILED rows (a retry of an earlier row is a new row).
  failedPoll(db, 'j1', 10, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' });
  failedPoll(db, 'j2a', 20, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' });
  failedPoll(db, 'j2b', 30, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' });
  failedPoll(db, 'f105a', 10, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 105 });
  failedPoll(db, 'f105b', 20, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 105 });
  failedPoll(db, 'f106', 30, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 106 });
  failedPoll(db, 'f107a', 10, 'HTTP 404 gone', { direction: 'FRESH_TO_JIRA', freshTicketId: 107 });
  failedPoll(db, 'f107b', 20, 'HTTP 404 gone', { direction: 'FRESH_TO_JIRA', freshTicketId: 107 });

  const { details } = grouped(db);
  const byCause = (cause: string) => groupItems(details).find(group => group.cause === cause)!;
  assert.deepEqual([byCause(FIELD_A).jobs, byCause(FIELD_A).records], [3, 2]);
  assert.deepEqual([byCause(FIELD_B).jobs, byCause(FIELD_B).records], [3, 2]);
  assert.deepEqual([byCause('HTTP 404 gone').jobs, byCause('HTTP 404 gone').records], [2, 1]);

  const jira = byCause(FIELD_A).id;
  const sd2 = groupPage(db, jira, { record: { jiraKey: 'SD-2' } });
  assert.deepEqual([sd2.total, sd2.jobs.map(job => job.id)], [2, ['j2a', 'j2b']]);
  assert.equal(sd2.group!.jobs, 3);
  assert.deepEqual(groupPage(db, jira, { record: { jiraKey: 'SD-1' } }).jobs.map(job => job.id), ['j1']);
  // Matched exactly: neither a prefix nor another case.
  assert.equal(groupPage(db, jira, { record: { jiraKey: 'SD' } }).total, 0);
  assert.equal(groupPage(db, jira, { record: { jiraKey: 'sd-2' } }).total, 0);
  assert.deepEqual(groupPage(db, jira, { record: { jiraKey: 'SD-2' }, limit: 1, offset: 1 }).jobs.map(job => job.id), ['j2b']);
  const nothing = groupPage(db, jira, { record: { jiraKey: 'SD-99' } });
  assert.deepEqual([nothing.total, nothing.jobs, nothing.group!.jobs], [0, [], 3]);

  const fresh = byCause(FIELD_B).id;
  const t105 = groupPage(db, fresh, { record: { freshTicketId: 105 } });
  assert.deepEqual([t105.total, t105.jobs.map(job => job.id)], [2, ['f105a', 'f105b']]);
  assert.deepEqual(groupPage(db, fresh, { record: { freshTicketId: 106 } }).jobs.map(job => job.id), ['f106']);
  assert.equal(groupPage(db, fresh, { record: { freshTicketId: 10 } }).total, 0);
  // A ticket of another group is not in this one.
  assert.equal(groupPage(db, fresh, { record: { freshTicketId: 107 } }).total, 0);
  assert.equal(groupPage(db, jira, { record: { freshTicketId: 105 } }).total, 0);
  db.close();
});

test('job groups: the id is stable across evaluations and changes with the rule', () => {
  const db = setup();
  db.saveIntegration(rule('r2', { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) }));
  failedPoll(db, 'x1', 10, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 1 });
  failedPoll(db, 'x2', 20, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 2 }, 'r2');
  const first = groupItems(grouped(db).details);
  const second = groupItems(grouped(db).details);
  assert.deepEqual(first, second);
  assert.equal(first.length, 2);
  assert.notEqual(first[0]!.id, first[1]!.id);
  assert.match(first[0]!.id, /^[0-9a-f]{24}$/);
  assert.equal(first.find(group => group.integrationId === 'r1')!.id, jobGroupId('any', 'r1', 'FRESH_TO_JIRA', FIELD_A));
  // The id does not depend on the record or the job: a new failure of another ticket joins the group.
  failedPoll(db, 'x3', 5, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 3 });
  assert.deepEqual(groupItems(grouped(db).details).map(group => [group.id, group.jobs]).sort(), first.map(group => [group.id, group.jobs + (group.integrationId === 'r1' ? 1 : 0)]).sort());
  db.close();
});

test('the health path never groups: it works while grouping fails, and a grouping failure leaves the counts alone', () => {
  const db = setup();
  failedPoll(db, 'x1', 10, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 1 });
  failedPoll(db, 'x2', 20, FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 2 });
  const expected = evaluate(db);
  let calls = 0;
  db.listFailedJobGroups = () => { calls++; throw new Error('SECRET-GROUPING-ERROR'); };

  const { report, summary, details } = evaluate(db);
  assert.equal(calls, 0);
  assert.deepEqual(summary, expected.summary);
  assert.deepEqual(details, expected.details);
  assert.ok(!('jobGroups' in details) && !('jobGroups' in summary));
  assert.equal(details.counts.jobs, 2);

  const errors: unknown[] = [];
  const withGroups = inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE, undefined, error => errors.push(error));
  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, 'SECRET-GROUPING-ERROR');
  assert.equal(withGroups.jobGroups, null);
  assert.deepEqual([withGroups.counts, withGroups.total, withGroups.unavailable, withGroups.items], [details.counts, details.total, details.unavailable, details.items]);
  assert.ok(!JSON.stringify(withGroups).includes('SECRET-GROUPING-ERROR'));
  // Without a handler the failure is silent.
  assert.equal(inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE).jobGroups, null);
  db.close();
});

test('job groups: while the jobs group itself is unavailable nothing is grouped and the counts stay as listed', () => {
  const db = setup();
  failedPoll(db, 'x1', 10, FIELD_A, { direction: 'FRESH_TO_JIRA', freshTicketId: 1 });
  let calls = 0;
  db.listFailedJobGroups = () => { calls++; return []; };
  db.listFailedJobsExcept = () => { throw new Error('jobs down'); };
  const { report, details } = evaluate(db);
  const withGroups = inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE);
  assert.deepEqual(withGroups.unavailable, ['jobs']);
  assert.equal(withGroups.counts.jobs, 0);
  assert.equal(withGroups.total, details.total);
  assert.equal(withGroups.jobGroups, null);
  assert.equal(calls, 0, 'no grouping pass');
  db.close();
});

test('job groups: when the links group is unavailable its pairs\' failed jobs are standalone and the sum still equals the jobs count', () => {
  const db = setup();
  addLink(db, 'review', 'SD-1', 1, { creationRecoveryNeedsReview: true });
  failedPoll(db, 'pair-job', 10, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' });
  failedPoll(db, 'free-job', 20, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' });
  const healthy = grouped(db);
  assert.deepEqual([healthy.details.counts.links, healthy.details.counts.jobs, healthy.details.jobGroups!.jobs], [1, 1, 1]);

  db.listFlaggedSyncLinks = () => { throw new Error('SECRET-INTERNAL-ERROR'); };
  const errors: string[] = [];
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  const details = inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE, group => errors.push(group));
  assert.deepEqual(details.unavailable, ['links']);
  assert.deepEqual(errors, ['links']);
  assert.deepEqual(details.counts, { system: 0, rules: 0, metadata: 0, polling: 0, intents: 0, links: 0, jobs: 2 });
  assert.equal(details.jobGroups!.jobs, details.counts.jobs);
  assert.deepEqual(groupItems(details).map(group => group.jobs), [2]);
  const page = inboxJobGroupPage(db, report, NOW, groupItems(details)[0]!.id, { limit: 50, offset: 0 });
  assert.deepEqual(page.jobs.map(job => [job.id, job.retryable]), [['pair-job', true], ['free-job', true]]);
  db.close();
});

test('jobs carry the browser URL of their record through the rule\'s connections', () => {
  const db = setup();
  const jira = db.getConnection('jira-1');
  const fresh = db.getConnection('fresh-1');
  const jiraUrl = jiraIssueUrl(jira, 'SD-1');
  const freshUrl = freshTicketUrl(fresh, 105);
  assert.equal(jiraUrl, 'https://test.atlassian.net/browse/SD-1');
  assert.equal(freshUrl, 'https://test.freshservice.com/helpdesk/tickets/105');

  addJob(db, { id: 'both', ageSec: 10, lastError: FIELD_A, payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshTicketId: 105 } });
  addJob(db, { id: 'jira-only', ageSec: 20, lastError: FIELD_A, payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' } });
  addJob(db, { id: 'fresh-only', ageSec: 30, lastError: FIELD_A, payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', freshTicketId: 105 } });
  addJob(db, { id: 'neither', ageSec: 40, lastError: FIELD_A, payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH' } });
  addJob(db, { id: 'gone', ageSec: 50, lastError: FIELD_A, payload: { integrationId: 'deleted-rule', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshTicketId: 105 } });
  addLink(db, 'review', 'SD-2', 2, { creationRecoveryNeedsReview: true });
  addJob(db, { id: 'pair-job', ageSec: 60, lastError: FIELD_A, key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-2'),
    payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2', freshTicketId: 2 } });
  addIntent(db, 'JIRA_TO_FRESH', 'SD-3', STUCK_SEC + 1);
  addJob(db, { id: 'intent-job', ageSec: 70, lastError: FIELD_A, key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-3'),
    payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-3' } });

  const { details } = grouped(db);
  const urls = (job: { id: string; jiraUrl: string | null; freshUrl: string | null }) => [job.id, job.jiraUrl, job.freshUrl];
  assert.deepEqual(details.items.jobs.map(urls), [
    ['both', jiraUrl, freshUrl], ['jira-only', jiraUrl, null], ['fresh-only', null, freshUrl], ['neither', null, null], ['gone', null, null]
  ]);
  assert.deepEqual(details.items.links[0]!.jobs.map(urls), [['pair-job', 'https://test.atlassian.net/browse/SD-2', freshTicketUrl(fresh, 2)]]);
  assert.deepEqual(details.items.intents[0]!.jobs.map(urls), [['intent-job', 'https://test.atlassian.net/browse/SD-3', null]]);
  // The same rows on a group page.
  const group = groupItems(details).find(item => item.integrationId === 'r1')!;
  assert.deepEqual(groupPage(db, group.id).jobs.map(urls), [['both', jiraUrl, freshUrl], ['jira-only', jiraUrl, null], ['fresh-only', null, freshUrl], ['neither', null, null]]);
  db.close();
});

test('the group page and the grouped list agree when a pair\'s row cannot be built', () => {
  const db = setup();
  // A missing-remote error that is not text makes linkRow throw while the rows are built: the links group is unavailable.
  addLink(db, 'broken', 'SD-1', 1, { missingRemote: { since: iso(-10), error: 123 as any } });
  failedPoll(db, 'pair-job', 10, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1' });
  failedPoll(db, 'free-job', 20, FIELD_A, { direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' });

  const errors: string[] = [];
  const report = buildHealthReport(db, new BackupService(db), undefined, NOW);
  const details = inboxDetailsWithJobGroups(db, report, NOW, FIRST_PAGE, group => errors.push(group));
  assert.deepEqual(details.unavailable, ['links']);
  assert.deepEqual(errors, ['links']);
  assert.equal(details.counts.links, 0);
  assert.equal(details.counts.jobs, 2);
  assert.deepEqual(groupItems(details).map(group => group.jobs), [2]);
  assert.equal(details.jobGroups!.jobs, details.counts.jobs);

  const page = inboxJobGroupPage(db, report, NOW, groupItems(details)[0]!.id, { limit: 50, offset: 0 });
  assert.deepEqual([page.group!.jobs, page.total], [2, 2]);
  assert.deepEqual(page.jobs.map(job => job.id), ['pair-job', 'free-job']);
  db.close();
});

test('one group is read with one call of inbox_job_group per job', () => {
  const db = setup();
  for (let i = 0; i < 200; i++) {
    failedPoll(db, `j${String(i).padStart(3, '0')}`, 10 + i, i % 2 ? FIELD_A : FIELD_B, { direction: 'FRESH_TO_JIRA', freshTicketId: 1000 + i });
  }
  let calls = 0;
  raw(db).function('inbox_job_group', { deterministic: true }, (id: unknown, integrationId: unknown, direction: unknown, lastError: unknown) => {
    // Four named parameters: better-sqlite3 registers the function by its declared arity, so a rest parameter would add a different one.
    calls++;
    return jobGroupId(String(id), typeof integrationId === 'string' ? integrationId : null, typeof direction === 'string' ? direction : null, typeof lastError === 'string' ? lastError : null);
  });
  const measure = <T>(read: () => T): [T, number] => {
    calls = 0;
    const result = read();
    return [result, calls];
  };

  const [groups, listCalls] = measure(() => db.listFailedJobGroups([]));
  assert.equal(listCalls, 200);
  assert.deepEqual(groups.map(group => group.jobs), [100, 100]);
  const id = groups[0]!.groupId;

  const [one, oneCalls] = measure(() => db.listFailedJobGroups([], id));
  assert.ok(oneCalls <= 201, `${oneCalls} calls`);
  assert.deepEqual(one, [groups[0]]);

  const [unknown, unknownCalls] = measure(() => db.listFailedJobGroups([], '0'.repeat(24)));
  assert.deepEqual(unknown, []);
  assert.ok(unknownCalls <= 201, `${unknownCalls} calls`);

  const [page, pageCalls] = measure(() => db.listFailedJobsInGroup([], id, { limit: 50, offset: 0 }));
  assert.deepEqual([page.total, page.jobs.length], [100, 50]);
  assert.ok(pageCalls <= 400, `${pageCalls} calls`);
  db.close();
});
