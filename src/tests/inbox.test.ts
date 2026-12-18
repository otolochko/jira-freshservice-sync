import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase, pollJobKey, resyncJobKey } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { INBOX_ITEM_LIMIT, STUCK_AFTER_MS, inboxDetails, inboxSummary } from '../services/health/inbox.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import type { InboxDetails, IntegrationRule, SyncLinkMetadata } from '../types/index.js';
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
  raw(db).prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, dedup_key, updated_at)
    VALUES (?, ?, ?, ?, 5, 5, ?, ?, ?)`).run(job.id, job.type ?? 'POLL_SYNC', JSON.stringify(job.payload ?? {}), job.status ?? 'FAILED',
    job.lastError ?? 'HTTP 404', job.key ?? null, sqliteTime(-(job.ageSec ?? 60)));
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
  assert.deepEqual(summary, { total: 0, counts: { system: 0, rules: 0, polling: 0, intents: 0, links: 0, jobs: 0 }, unavailable: [] });
  assert.deepEqual(details.items, { system: [], rules: [], polling: [], intents: [], links: [], jobs: [] });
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
  addJob(db, { id: 'w3', status: 'COMPLETED', payload: { integrationId: 'waiting' } });
  const { details } = evaluate(db);
  assert.deepEqual(details.items.rules, [
    { integrationId: 'waiting', integrationName: 'A waiting', enabled: false, missing: ['jira', 'fresh'], waitingJobs: 2 },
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
  // A manual push has no dedup key, so it is a standalone job even when it names the pair.
  addJob(db, { id: 'manual', type: 'MANUAL_SYNC', payload: { integrationId: 'r1', jiraKey: 'SD-1' }, ageSec: 10 });
  addIntent(db, 'JIRA_TO_FRESH', 'SD-2', 60);
  addJob(db, { id: 'search', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-2'), payload: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-2' } });
  addLink(db, 'active', 'SD-3', 3);
  addJob(db, { id: 'active-job', key: pollJobKey('r1', 'FRESH_TO_JIRA', 3), payload: { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 3 } });
  addJob(db, { id: 'pending', status: 'PENDING', key: pollJobKey('r1', 'JIRA_TO_FRESH', 'SD-1'), payload: {} });

  const { report, summary, details } = evaluate(db);
  assert.deepEqual(details.counts, { system: 0, rules: 0, polling: 0, intents: 1, links: 1, jobs: 2 });
  assert.deepEqual(summary.counts, details.counts);
  assert.equal(details.items.links[0]!.failedJobs, 2);
  assert.deepEqual(details.items.links[0]!.jobs.map(job => job.id), ['resync', 'poll']);
  assert.deepEqual(details.items.intents[0]!.jobs.map(job => job.id), ['search']);
  assert.deepEqual(details.items.jobs.map(job => job.id), ['manual', 'active-job']);
  assert.equal(report.queue.failed, 5);
  assertCountedOnce(details, report.queue.failed);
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
  assert.deepEqual(details.counts, { system: 0, rules: 0, polling: 0, intents: 0, links: 1, jobs: 1 });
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
