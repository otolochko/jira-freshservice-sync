import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import { AlertService } from '../services/notifications/alertService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { buildHealthReport, isPollingExpected } from '../services/health/healthReport.js';
import { inboxSummary } from '../services/health/inbox.js';
import { METRICS_CONTENT_TYPE, renderMetrics } from '../services/health/metrics.js';
import type { IntegrationRule } from '../types/index.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { addConnections, addFreshConnection, addJiraConnection } from './helpers/connections.js';

const NOW = Date.parse('2030-01-01T12:00:00.000Z');
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();

function rule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    createdAt: iso(0), updatedAt: iso(0), ...overrides
  };
}

function setup(ruleOverrides: Partial<IntegrationRule> = {}, connected = true) {
  const db = new AppDatabase(':memory:');
  const ids = connected ? addConnections(db) : {};
  db.saveIntegration(rule({ ...ids, ...ruleOverrides }));
  return { db, backups: new BackupService(db) };
}
const raw = (db: AppDatabase) => (db as any).db;
/** The connection ids the stored rule already uses. */
const connectionsOf = (db: AppDatabase) => {
  const stored = db.getIntegration('rule')!;
  return { jiraConnectionId: stored.jiraConnectionId, freshConnectionId: stored.freshConnectionId };
};

test('healthReport is ok when nothing is wrong', () => {
  const { db, backups } = setup();
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(0));
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.problems, []);
  // The direction without a checkpoint row is listed too (JFSHD-171).
  assert.deepEqual(report.polling.map(p => [p.direction, p.coverage, p.cursor, p.stale]),
    [['JIRA_TO_FRESH', 'INITIAL', iso(0), false], ['FRESH_TO_JIRA', 'INITIAL', null, false]]);
  db.close();
});

test('healthReport names the running build, and null when APP_BUILD is empty', () => {
  const { db, backups } = setup();
  const saved = process.env.APP_BUILD;
  try {
    process.env.APP_BUILD = 'v2.0.0-14-g4dfea75';
    const report = buildHealthReport(db, backups, undefined, NOW);
    assert.equal(report.version, JSON.parse(readFileSync('package.json', 'utf8')).version);
    assert.equal(report.build, 'v2.0.0-14-g4dfea75');
    process.env.APP_BUILD = '';
    assert.equal(buildHealthReport(db, backups, undefined, NOW).build, null);
  } finally {
    if (saved === undefined) delete process.env.APP_BUILD;
    else process.env.APP_BUILD = saved;
    db.close();
  }
});

test('healthReport flags polling errors and stale polling, and ignores disabled or unconnected integrations', () => {
  const { db, backups } = setup({ pollingIntervalSeconds: 120 });
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-601), iso(-500), false);
  let report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'degraded');
  assert.equal(report.polling[0]!.stale, true);
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-590), iso(-500), false);
  assert.equal(buildHealthReport(db, backups, undefined, NOW).status, 'ok');
  db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(10));
  report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'degraded');
  assert.equal(report.problems[0]!.area, 'polling');
  assert.match(report.problems[0]!.message, /boom/);
  db.saveIntegration({ ...db.getIntegration('rule')!, enabled: false });
  report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'ok');
  assert.equal(report.polling[0]!.lastError, 'boom');
  db.close();
  const unconnected = setup({}, false);
  unconnected.db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(0));
  unconnected.db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(10));
  assert.equal(buildHealthReport(unconnected.db, unconnected.backups, undefined, NOW).status, 'ok');
  unconnected.db.close();
});

test('healthReport ignores the polling state of a direction the rule no longer polls', () => {
  const { db, backups } = setup({ pollingIntervalSeconds: 120 });
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    db.getOrCreatePollingState('rule', direction, iso(-5000));
    db.completePollingCycle('rule', direction, 'c', iso(-4000), iso(60), false);
  }
  db.failPollingCycle('rule', 'FRESH_TO_JIRA', 'boom', iso(60));
  assert.equal(buildHealthReport(db, backups, undefined, NOW).problems.filter(p => p.area === 'polling').length, 3);
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-10), iso(60), false);
  db.saveIntegration({ ...db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.problems, []);
  const dropped = report.polling.find(p => p.direction === 'FRESH_TO_JIRA')!;
  assert.deepEqual([dropped.stale, dropped.lastError], [false, 'boom']);
  db.close();
});

test('renderMetrics exports polling state only for the directions the rule polls, like health (JFSHD-141)', () => {
  const { db, backups } = setup({ pollingIntervalSeconds: 120 });
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    db.getOrCreatePollingState('rule', direction, iso(-5000));
    db.completePollingCycle('rule', direction, 'c', iso(-10), iso(60), false);
  }
  db.failPollingCycle('rule', 'FRESH_TO_JIRA', 'boom', iso(60));
  const polling = () => renderMetrics(db, backups, {}, NOW).match(/^sync_hub_polling_\w+\{.*$/gm)?.sort();
  const series = (direction: string, error: 0 | 1) => [
    `sync_hub_polling_last_success_timestamp_seconds{integration_id="rule",direction="${direction}"} ${(NOW - 10_000) / 1000}`,
    `sync_hub_polling_error{integration_id="rule",direction="${direction}"} ${error}`];
  const both = [...series('JIRA_TO_FRESH', 0), ...series('FRESH_TO_JIRA', 1)].sort();
  assert.deepEqual(polling(), both);
  const pollingIssues = () => {
    const report = buildHealthReport(db, backups, undefined, NOW);
    return [report.problems.filter(p => p.area === 'polling').length, inboxSummary(db, report, NOW).counts.polling];
  };
  assert.deepEqual(pollingIssues(), [1, 1]);

  // Dropped direction: no series in either family; health and the Inbox agree.
  db.saveIntegration({ ...db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
  const oneWay = db.getIntegration('rule')!;
  assert.deepEqual(polling(), series('JIRA_TO_FRESH', 0).sort());
  assert.deepEqual(pollingIssues(), [0, 0]);

  // Not filtered by enabled, connections, schedule (NOW is 12:00 UTC) or a maintenance pause, so the series stay
  // stable; alert rules join sync_hub_integration_active for that.
  for (const overrides of [{ enabled: false }, { workingHoursFrom: '08:00', workingHoursTo: '10:00' }]) {
    db.saveIntegration({ ...oneWay, ...overrides });
    assert.deepEqual(polling(), series('JIRA_TO_FRESH', 0).sort(), JSON.stringify(overrides));
  }
  // A save that moves the rule away from its Jira connection deletes that side's checkpoint (JFSHD-147), so the
  // connection is unset in the row here: the series do not depend on it.
  raw(db).prepare('UPDATE integrations SET jira_connection_id = NULL WHERE id = ?').run('rule');
  assert.deepEqual(polling(), series('JIRA_TO_FRESH', 0).sort(), 'no Jira connection');
  db.saveIntegration(oneWay);
  setMaintenancePaused(db, true, new Date(NOW));
  assert.deepEqual(polling(), series('JIRA_TO_FRESH', 0).sort(), 'paused');
  setMaintenancePaused(db, false, new Date(NOW));

  // The dropped direction kept its checkpoint row, so adding it back exports it again.
  db.saveIntegration({ ...oneWay, direction: 'BIDIRECTIONAL' });
  assert.deepEqual(polling(), both);

  // A row whose configuration cannot be parsed is skipped by polling and by health; metrics leave its state out too
  // (this rule has no connections, which alone would not hide its series).
  db.saveIntegration(rule({ id: 'bad', name: 'Bad' }));
  db.getOrCreatePollingState('bad', 'JIRA_TO_FRESH', iso(-5000));
  db.failPollingCycle('bad', 'JIRA_TO_FRESH', 'boom', iso(60));
  assert.match(renderMetrics(db, backups, {}, NOW), /^sync_hub_polling_error\{integration_id="bad",direction="JIRA_TO_FRESH"\} 1$/m);
  raw(db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":', 'bad');
  assert.deepEqual(polling(), both);
  db.close();
});

test('healthReport and the active gauge ignore polling outside the UTC operating schedule', () => {
  // NOW is 12:00 UTC; the rule only runs 08:00-10:00, so polling deliberately did not run since then.
  const { db, backups } = setup({ pollingIntervalSeconds: 120, workingHoursFrom: '08:00', workingHoursTo: '10:00' });
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-9000));
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-7200), iso(-7000), false);
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'ok');
  assert.equal(report.polling[0]!.stale, false);
  assert.match(renderMetrics(db, backups, {}, NOW), /sync_hub_integration_active\{integration_id="rule"\} 0/);
  db.saveIntegration({ ...db.getIntegration('rule')!, workingHoursFrom: undefined, workingHoursTo: undefined });
  assert.equal(buildHealthReport(db, backups, undefined, NOW).status, 'degraded');
  assert.match(renderMetrics(db, backups, {}, NOW), /sync_hub_integration_active\{integration_id="rule"\} 1/);
  db.close();
});

test('healthReport and isPollingExpected follow the rule time zone, working days and holidays (JFSHD-112)', () => {
  // NOW is Tuesday 2030-01-01 12:00 UTC: 21:00 in Tokyo, 07:00 in New York, 14:00 in Kyiv.
  const window = { pollingIntervalSeconds: 120, workingHoursFrom: '08:00', workingHoursTo: '18:00' };
  const { db, backups } = setup(window);
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-9000));
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-7200), iso(-7000), false);
  const cases: Array<[Partial<IntegrationRule>, boolean]> = [
    [{}, true], // UTC 12:00
    [{ scheduleTimezone: 'Asia/Tokyo' }, false],
    [{ scheduleTimezone: 'America/New_York' }, false],
    [{ scheduleTimezone: 'Europe/Kyiv' }, true],
    [{ scheduleTimezone: 'Europe/Kyiv', holidayDates: ['2030-01-01'] }, false],
    [{ scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 3, 4, 5] }, false],
    [{ scheduleTimezone: 'Bogus/Zone' }, true] // an unknown stored zone reads as UTC
  ];
  for (const [overrides, expected] of cases) {
    const stored = rule({ ...connectionsOf(db), ...window, ...overrides });
    db.saveIntegration(stored);
    assert.equal(isPollingExpected(db.getIntegration('rule')!, NOW), expected, JSON.stringify(overrides));
    assert.equal(buildHealthReport(db, backups, undefined, NOW).status, expected ? 'degraded' : 'ok', JSON.stringify(overrides));
    assert.match(renderMetrics(db, backups, {}, NOW), new RegExp(`sync_hub_integration_active\\{integration_id="rule"\\} ${expected ? 1 : 0}`), JSON.stringify(overrides));
  }
  db.close();
});

test('healthReport flags failed jobs and old due jobs; a rate-limit pause is listed per connection and hides nothing', () => {
  const { db, backups } = setup({}, false);
  addJiraConnection(db, { id: 'jira-1', name: 'Jira Cloud' });
  addFreshConnection(db, { id: 'fresh-1' });
  db.pushQueueJob({ id: 'old', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-901) });
  db.pushQueueJob({ id: 'future', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(4000) });
  let report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'degraded');
  assert.equal(report.queue.oldestDueAgeSeconds, 901);
  assert.deepEqual(report.rateLimits, []);
  const pause = new RateLimitPause(() => NOW);
  pause.pause('jira-1', 60);
  report = buildHealthReport(db, backups, pause, NOW);
  // Jobs of a paused site are parked, so a due job this old is a problem on some other connection.
  assert.equal(report.status, 'degraded');
  assert.deepEqual(report.rateLimits, [{ connectionId: 'jira-1', name: 'Jira Cloud', provider: 'jira', pausedUntil: iso(60) }]);
  raw(db).prepare("UPDATE queue_jobs SET status = 'FAILED' WHERE id = 'old'").run();
  report = buildHealthReport(db, backups, undefined, NOW);
  assert.ok(report.problems.some(p => p.area === 'queue' && p.message === '1 failed queue job needs attention'));
  db.close();
});

test('healthReport flags a failed backup when backups are supported and enabled', () => {
  const { db } = setup();
  const backups = { supported: true, lastError: 'disk full', getConfig: () => ({ enabled: true, intervalHours: 24, keep: 7 }),
    list: () => [{ name: 'sync-x.db', size: 1, createdAt: iso(-3600) }] } as unknown as BackupService;
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'degraded');
  assert.equal(report.backups.overdue, false);
  assert.equal(report.problems[0]!.area, 'backups');
  assert.match(report.problems[0]!.message, /disk full/);
  const old = { ...backups, list: () => [{ name: 'sync-x.db', size: 1, createdAt: iso(-49 * 3600) }], lastError: null } as unknown as BackupService;
  assert.equal(buildHealthReport(db, old, undefined, NOW).backups.overdue, true);
  db.close();
});

test('healthReport reports error when the database probe fails', () => {
  const { db, backups } = setup();
  db.ping = () => { throw new Error('locked'); };
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'error');
  assert.equal(report.database.ok, false);
});

test('health and metrics report the database size, with the write-ahead log only for a file database', () => {
  const memory = setup();
  const report = buildHealthReport(memory.db, memory.backups, undefined, NOW);
  assert.equal(report.database.ok, true);
  assert.ok(report.database.sizeBytes! > 0);
  assert.equal(report.database.walBytes, null);
  assert.match(renderMetrics(memory.db, memory.backups, {}, NOW), /^sync_hub_database_size_bytes\{file="main"\} \d+$/m);
  assert.doesNotMatch(renderMetrics(memory.db, memory.backups, {}, NOW), /file="wal"/);
  memory.db.close();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-db-'));
  try {
    const db = new AppDatabase(path.join(dir, 'sync.db'));
    db.saveIntegration(rule());
    const info = db.getStorageInfo();
    assert.ok(info.sizeBytes > 0);
    assert.equal(info.walBytes, fs.statSync(path.join(dir, 'sync.db-wal')).size);
    assert.match(renderMetrics(db, new BackupService(db), {}, NOW), new RegExp(`sync_hub_database_size_bytes\\{file="wal"\\} ${info.walBytes}`));
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('renderMetrics output is valid exposition text with escaped labels', () => {
  const { db, backups } = setup({ name: 'We "quote" \\ back\nslash' });
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(0));
  db.completePollingCycle('rule', 'JIRA_TO_FRESH', 'c', iso(-10), iso(100), false);
  db.pushQueueJob({ id: 'j', type: 'POLL_SYNC', payload: {}, maxAttempts: 5, scheduledAt: iso(-30) });
  addJiraConnection(db, { id: 'jira-1' });
  addFreshConnection(db, { id: 'fresh-1' });
  const pause = new RateLimitPause(() => NOW);
  pause.pause('jira-1', 30);
  const worker = new QueueWorker(db, {} as any, {} as any, undefined, {}, pause);
  const text = renderMetrics(db, backups, { rateLimitPause: pause, queueWorker: worker }, NOW);
  const line = /^[a-z_:][a-zA-Z0-9_:]*(\{.*\})? (-?[0-9.eE+-]+|NaN|[+-]?Inf)$/;
  for (const l of text.trimEnd().split('\n')) assert.ok(l.startsWith('# HELP ') || l.startsWith('# TYPE ') || line.test(l), `bad line: ${l}`);
  for (const family of ['sync_hub_up', 'sync_hub_maintenance_paused', 'sync_hub_maintenance_resumed_timestamp_seconds', 'sync_hub_database_size_bytes', 'sync_hub_queue_jobs', 'sync_hub_queue_oldest_due_job_age_seconds', 'sync_hub_integrations',
    'sync_hub_integration_info', 'sync_hub_integration_active', 'sync_hub_sync_links', 'sync_hub_polling_last_success_timestamp_seconds', 'sync_hub_polling_error',
    'sync_hub_rate_limit_pause_remaining_seconds', 'sync_hub_queue_job_outcomes_total', 'sync_hub_rate_limit_pauses_total']) {
    assert.match(text, new RegExp(`# HELP ${family} `));
    assert.match(text, new RegExp(`# TYPE ${family} (gauge|counter)`));
  }
  assert.match(text, /sync_hub_integration_info\{integration_id="rule",name="We \\"quote\\" \\\\ back\\nslash"\} 1/);
  assert.match(text, /sync_hub_queue_jobs\{status="PENDING",type="POLL_SYNC"\} 1/);
  assert.match(text, /sync_hub_queue_oldest_due_job_age_seconds 30/);
  assert.match(text, /sync_hub_rate_limit_pause_remaining_seconds\{connection_id="jira-1"\} 30/);
  assert.match(text, /sync_hub_rate_limit_pause_remaining_seconds\{connection_id="fresh-1"\} 0/);
  assert.match(text, /sync_hub_rate_limit_pauses_total\{connection_id="jira-1"\} 1/);
  assert.match(text, /sync_hub_rate_limit_pauses_total\{connection_id="fresh-1"\} 0/);
  assert.doesNotMatch(renderMetrics(db, backups, {}, NOW), /rate_limit|outcomes/);
  db.close();
});

test('queue worker counts completed, failed, retried and deferred outcomes', async () => {
  const db = new AppDatabase(':memory:');
  const alerts = { sendFailureAlert: async () => true };
  let error: any = null;
  const engine = { handleJiraEvent: async () => { if (error) throw error; } };
  const pause = new RateLimitPause();
  const worker = new QueueWorker(db, engine as any, alerts as any, undefined, {}, pause);
  const run = async (id: string) => {
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'T-1' }, maxAttempts: 5 });
    await (worker as any).processNext();
  };
  await run('a');
  error = { response: { status: 404 } };
  await run('b');
  error = { response: { status: 503 } };
  await run('c');
  error = { response: { status: 429, headers: { 'retry-after': '5' } } };
  // The retried job 'c' is delayed, so only 'd' is due.
  await run('d');
  assert.deepEqual(pause.pausedConnectionIds(), []); // a job without an integration pauses no connection
  const counts = Object.fromEntries(worker.getOutcomeCounts().map(c => [`${c.type}/${c.outcome}`, c.count]));
  assert.deepEqual(counts, { 'POLL_SYNC/completed': 1, 'POLL_SYNC/failed': 1, 'POLL_SYNC/retried': 1, 'POLL_SYNC/deferred': 1 });
  db.close();
});

async function apiFixture(pingFails = false) {
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  if (pingFails) db.ping = () => { throw new Error('locked'); };
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  return { app, db, close: async () => { await app.close(); } };
}

test('/api/health stays public and returns 503 without details when the database probe fails', async () => {
  const ok = await apiFixture();
  const good = await ok.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(good.statusCode, 200);
  assert.equal(good.json().status, 'ok');
  await ok.close();
  const bad = await apiFixture(true);
  const res = await bad.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(Object.keys(res.json()).sort(), ['status', 'timestamp']);
  assert.equal(res.json().status, 'error');
  await bad.close();
});

test('/api/health/details and /api/metrics require authentication', async () => {
  const f = await apiFixture();
  for (const url of ['/api/health/details', '/api/metrics']) {
    assert.equal((await f.app.inject({ method: 'GET', url })).statusCode, 401);
    const res = await f.app.inject({ method: 'GET', url, headers: { authorization: 'Bearer test-management' } });
    assert.equal(res.statusCode, 200);
    if (url.endsWith('metrics')) {
      assert.equal(res.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
      assert.match(res.body, /^# HELP sync_hub_up /);
    } else assert.equal(res.json().status, 'ok');
  }
  await f.close();
});

test('a corrupt integration row is one health problem and metrics still render (JFSHD-140)', async () => {
  // V8 quotes the stored text in a JSON.parse error: none of it may reach health, metrics or the API.
  const corrupt = (db: AppDatabase) => {
    db.saveIntegration(rule({ id: 'bad', name: 'Bad' }));
    raw(db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'bad');
  };
  const { db, backups } = setup();
  corrupt(db);
  const report = buildHealthReport(db, backups, undefined, NOW);
  assert.equal(report.status, 'degraded');
  assert.deepEqual(report.problems.filter(problem => problem.area === 'rules'), [{ area: 'rules', message:
    'Rule "Bad" (bad) has invalid configuration; polling and sync skip it. Restore the database from a backup to keep its synced pairs, ' +
    'or delete the rule on the Sync rules tab (its pairs are forgotten)' }]);
  const text = renderMetrics(db, backups, {}, NOW);
  assert.match(text, /^sync_hub_up 1$/m);
  assert.deepEqual(text.match(/^sync_hub_integration_info\{.*$/gm), ['sync_hub_integration_info{integration_id="rule",name="Rule"} 1']);
  assert.doesNotMatch(JSON.stringify(report) + text, /SECRET/);
  db.close();

  const f = await apiFixture();
  try {
    corrupt(f.db);
    const health = await f.app.inject({ method: 'GET', url: '/api/health/details', headers: { authorization: 'Bearer test-management' } });
    assert.equal(health.statusCode, 200, health.body);
    assert.deepEqual(health.json().problems.map((problem: { area: string }) => problem.area), ['rules']);
    const metrics = await f.app.inject({ method: 'GET', url: '/api/metrics', headers: { authorization: 'Bearer test-management' } });
    assert.equal(metrics.statusCode, 200, metrics.body);
    assert.equal(metrics.headers['content-type'], METRICS_CONTENT_TYPE);
    for (const res of [health, metrics]) assert.doesNotMatch(res.body, /SECRET/);
  } finally {
    await f.close();
    f.db.close();
  }
});

test('renderMetrics exports the polling checkpoint per polled direction, and a catch-up keeps it behind the fresh last success (JFSHD-171)', () => {
  const { db, backups } = setup({ pollingIntervalSeconds: 120 });
  const family = 'sync_hub_polling_checkpoint_timestamp_seconds';
  const checkpoints = () => renderMetrics(db, backups, {}, NOW).match(new RegExp(`^${family}\\{.*$`, 'gm'))?.sort() ?? [];
  const series = (direction: string, offsetSec: number) => `${family}{integration_id="rule",direction="${direction}"} ${(NOW + offsetSec * 1000) / 1000}`;
  assert.match(renderMetrics(db, backups, {}, NOW), new RegExp(`^# TYPE ${family} gauge$`, 'm'));
  assert.deepEqual(checkpoints(), [], 'no checkpoint rows, no series');

  // A seeded checkpoint is exported before the first completed cycle; a completed partial cycle moves last success, not the checkpoint.
  db.getOrCreatePollingState('rule', 'FRESH_TO_JIRA', iso(-9000));
  db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-300));
  db.completePollingCycle('rule', 'FRESH_TO_JIRA', iso(-9000), iso(-10), iso(-10), false, false, 'PARTIAL');
  assert.deepEqual(checkpoints(), [series('FRESH_TO_JIRA', -9000), series('JIRA_TO_FRESH', -300)].sort());
  const text = renderMetrics(db, backups, {}, NOW);
  assert.ok(text.includes(`sync_hub_polling_last_success_timestamp_seconds{integration_id="rule",direction="FRESH_TO_JIRA"} ${(NOW - 10_000) / 1000}`));
  assert.ok(text.includes(series('FRESH_TO_JIRA', -9000)), 'time() minus the checkpoint is the discovery lag');

  // Same filter as the last-success gauge: a dropped direction is not exported, and an unreadable cursor has no series.
  db.saveIntegration({ ...db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
  assert.deepEqual(checkpoints(), [series('JIRA_TO_FRESH', -300)]);
  db.saveIntegration({ ...db.getIntegration('rule')!, direction: 'BIDIRECTIONAL' });
  raw(db).prepare("UPDATE polling_state SET cursor = 'not a date' WHERE direction = 'JIRA_TO_FRESH'").run();
  assert.deepEqual(checkpoints(), [series('FRESH_TO_JIRA', -9000)]);
  // Not filtered by enabled, schedule or a maintenance pause.
  db.saveIntegration({ ...db.getIntegration('rule')!, enabled: false });
  setMaintenancePaused(db, true, new Date(NOW));
  assert.deepEqual(checkpoints(), [series('FRESH_TO_JIRA', -9000)]);
  db.close();
});

test('GET /api/polling/status returns the scan result of each direction, and /api/health/details the coverage (JFSHD-171)', async () => {
  const f = await apiFixture();
  try {
    f.db.saveIntegration(rule({ ...addConnections(f.db) }));
    f.db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
    f.db.getOrCreatePollingState('rule', 'FRESH_TO_JIRA', iso(-5000));
    const recent = new Date(Date.now() - 30_000).toISOString();
    f.db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-5000), recent, recent, false, false, 'PARTIAL');
    f.db.completePollingCycle('rule', 'FRESH_TO_JIRA', iso(-5000), recent, recent, false);
    // A row completed before the result was recorded has none.
    raw(f.db).prepare("UPDATE polling_state SET last_scan = NULL WHERE direction = 'FRESH_TO_JIRA'").run();
    const headers = { authorization: 'Bearer test-management' };

    const status = await f.app.inject({ method: 'GET', url: '/api/polling/status', headers });
    assert.equal(status.statusCode, 200, status.body);
    const states = status.json().states as Array<{ direction: string; lastScan?: string }>;
    assert.equal(states.find(s => s.direction === 'JIRA_TO_FRESH')!.lastScan, 'PARTIAL');
    assert.equal('lastScan' in states.find(s => s.direction === 'FRESH_TO_JIRA')!, false);

    const details = await f.app.inject({ method: 'GET', url: '/api/health/details', headers });
    assert.equal(details.statusCode, 200, details.body);
    const rows = details.json().polling as Array<{ direction: string; coverage: string; lastScan: string | null; cursor: string }>;
    assert.deepEqual(rows.map(r => [r.direction, r.coverage, r.lastScan, r.cursor]),
      [['JIRA_TO_FRESH', 'CATCHING_UP', 'PARTIAL', iso(-5000)], ['FRESH_TO_JIRA', 'CURRENT', null, iso(-5000)]]);
    assert.equal(details.json().status, 'ok', 'catching up is no health problem');
  } finally {
    await f.close();
    f.db.close();
  }
});
