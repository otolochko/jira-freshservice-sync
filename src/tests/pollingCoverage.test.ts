import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { buildHealthReport, linkedSweepStatusOf, pollingCoverageOf } from '../services/health/healthReport.js';
import { inboxDetails, inboxSummary } from '../services/health/inbox.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import type { IntegrationRule, PollingCoverage, PollingState } from '../types/index.js';
import { addConnections, addJiraConnection } from './helpers/connections.js';

// JFSHD-171: where discovery of each rule direction stands, and the state of its linked-pair sweeps.

const NOW = Date.parse('2030-01-01T12:00:00.000Z'); // 12:00 UTC, a Tuesday
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
const raw = (db: AppDatabase): any => (db as any).db;
/** Outside the operating hours at NOW. */
const OUTSIDE = { workingHoursFrom: '08:00', workingHoursTo: '10:00' };

function rule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1', pollingIntervalSeconds: 120,
    createdAt: iso(0), updatedAt: iso(0), ...overrides
  };
}
function state(overrides: Partial<PollingState> = {}): PollingState {
  return { integrationId: 'rule', direction: 'JIRA_TO_FRESH', cursor: iso(-60), lastCompletedAt: iso(-30), lastScan: 'FULL', nextRunAt: iso(60), ...overrides };
}
const context = (overrides: Partial<Parameters<typeof pollingCoverageOf>[3]> = {}) => ({ paused: false, stale: false, rateLimited: false, nowMs: NOW, ...overrides });

// --- pollingCoverageOf ---

test('coverage is OFF when the rule is disabled, lacks a connection or does not poll the direction, whatever else is true (JFSHD-171)', () => {
  const everything = context({ paused: true, stale: true, rateLimited: true });
  const failing = state({ lastError: 'boom', lastScan: 'PARTIAL' });
  const off: Array<[string, IntegrationRule, PollingState['direction']]> = [
    ['disabled', rule({ enabled: false }), 'JIRA_TO_FRESH'],
    ['no Jira connection', rule({ jiraConnectionId: undefined }), 'JIRA_TO_FRESH'],
    ['no Freshworks connection', rule({ freshConnectionId: undefined }), 'FRESH_TO_JIRA'],
    ['the direction was dropped from the rule', rule({ direction: 'JIRA_TO_FRESH' }), 'FRESH_TO_JIRA'],
    ['the other direction was dropped', rule({ direction: 'FRESH_TO_JIRA' }), 'JIRA_TO_FRESH']
  ];
  for (const [label, r, direction] of off) {
    assert.equal(pollingCoverageOf(r, direction, { ...failing, direction }, everything), 'OFF', label);
    assert.equal(pollingCoverageOf(r, direction, null, context()), 'OFF', `${label}, without a row`);
  }
  assert.equal(pollingCoverageOf(rule({ direction: 'JIRA_TO_FRESH' }), 'JIRA_TO_FRESH', null, context()), 'INITIAL', 'a polled direction is not OFF');
});

test('coverage follows its precedence: PAUSED, OUTSIDE_SCHEDULE, FAILED, OVERDUE, RATE_LIMITED, CATCHING_UP, CURRENT (JFSHD-171)', () => {
  const walk: Array<[PollingCoverage, IntegrationRule, PollingState | null, Parameters<typeof pollingCoverageOf>[3]]> = [];
  const everything = context({ paused: true, stale: true, rateLimited: true });
  const failing = state({ lastError: 'boom', lastScan: 'PARTIAL' });
  walk.push(['PAUSED', rule(OUTSIDE), failing, everything]);
  walk.push(['OUTSIDE_SCHEDULE', rule(OUTSIDE), failing, { ...everything, paused: false }]);
  walk.push(['FAILED', rule(), failing, { ...everything, paused: false }]);
  walk.push(['OVERDUE', rule(), state({ lastScan: 'PARTIAL' }), { ...everything, paused: false }]);
  walk.push(['RATE_LIMITED', rule(), state({ lastScan: 'PARTIAL' }), { ...everything, paused: false, stale: false }]);
  walk.push(['CATCHING_UP', rule(), state({ lastScan: 'PARTIAL' }), context()]);
  walk.push(['CURRENT', rule(), state({ lastScan: 'FULL' }), context()]);
  for (const [expected, r, s, c] of walk) assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', s, c), expected);
});

test('coverage INITIAL until a cycle completed; CATCHING_UP only after a partial one; a row without a recorded scan is CURRENT (JFSHD-171)', () => {
  const r = rule();
  assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', null, context()), 'INITIAL', 'no row');
  assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', state({ lastCompletedAt: undefined, lastScan: undefined }), context()), 'INITIAL', 'a row seeded and never completed');
  assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', state({ lastScan: 'PARTIAL' }), context()), 'CATCHING_UP');
  assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', state({ lastScan: 'FULL' }), context()), 'CURRENT');
  assert.equal(pollingCoverageOf(r, 'JIRA_TO_FRESH', state({ lastScan: undefined }), context()), 'CURRENT', 'completed before the scan result was recorded');
});

// --- linkedSweepStatusOf ---

const SWEEP = { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 };
const sweepStatus = (r: IntegrationRule, s: PollingState | null, coverage: PollingCoverage) => {
  const { activeSweep, closedSweep } = linkedSweepStatusOf(r, s, coverage, NOW);
  return [activeSweep, closedSweep];
};

test('a sweep group is OFF when switched off, NEVER before its first sweep and DONE with its last time afterwards (JFSHD-171)', () => {
  const off = { ...SWEEP, activeEnabled: false, closedEnabled: false };
  assert.deepEqual(sweepStatus(rule({ linkedSweep: off }), state({ lastScan: 'PARTIAL', lastError: 'boom', lastReconciledAt: iso(-3600) }), 'FAILED'),
    [{ state: 'OFF', lastAt: iso(-3600) }, { state: 'OFF', lastAt: null }], 'off beats deferred');
  assert.deepEqual(sweepStatus(rule({ linkedSweep: { ...SWEEP, closedEnabled: false } }), state(), 'CURRENT'),
    [{ state: 'NEVER', lastAt: null }, { state: 'OFF', lastAt: null }]);
  assert.deepEqual(sweepStatus(rule(), null, 'INITIAL'), [{ state: 'NEVER', lastAt: null }, { state: 'NEVER', lastAt: null }], 'no row');
  assert.deepEqual(sweepStatus(rule(), state({ lastReconciledAt: iso(-60), lastClosedReconciledAt: iso(-7200) }), 'CURRENT'),
    [{ state: 'DONE', lastAt: iso(-60) }, { state: 'DONE', lastAt: iso(-7200) }]);
  assert.deepEqual(sweepStatus(rule(), state({ lastReconciledAt: iso(-3600), lastClosedReconciledAt: iso(-7200) }), 'CURRENT'),
    [{ state: 'DONE', lastAt: iso(-3600) }, { state: 'DONE', lastAt: iso(-7200) }], 'due after a full scan is simply waiting for the next sweep');
});

test('a due group is DEFERRED after a partial or failed cycle, keeping the time of the last sweep that ran (JFSHD-171)', () => {
  const lastSweeps = { lastReconciledAt: iso(-20 * 60), lastClosedReconciledAt: iso(-25 * 3600) };
  const deferred = [{ state: 'DEFERRED', lastAt: iso(-20 * 60) }, { state: 'DEFERRED', lastAt: iso(-25 * 3600) }];
  assert.deepEqual(sweepStatus(rule(), state({ ...lastSweeps, lastScan: 'PARTIAL' }), 'CATCHING_UP'), deferred);
  assert.deepEqual(sweepStatus(rule(), state({ ...lastSweeps, lastScan: 'FULL', lastError: 'boom' }), 'FAILED'), deferred, 'a failed cycle defers too');
  assert.deepEqual(sweepStatus(rule(), state({ ...lastSweeps, lastScan: 'PARTIAL' }), 'CATCHING_UP')[0]!.state, 'DEFERRED');
  // Never swept and due: deferred too, with no time.
  assert.deepEqual(sweepStatus(rule(), state({ lastScan: 'PARTIAL' }), 'CATCHING_UP'), [{ state: 'DEFERRED', lastAt: null }, { state: 'DEFERRED', lastAt: null }]);
});

test('a group whose interval has not elapsed is not DEFERRED after a partial cycle; resyncChecks defers the active group anyway (JFSHD-171)', () => {
  const recent = { lastReconciledAt: iso(-5 * 60), lastClosedReconciledAt: iso(-60 * 60), lastScan: 'PARTIAL' as const };
  assert.deepEqual(sweepStatus(rule(), state(recent), 'CATCHING_UP'),
    [{ state: 'DONE', lastAt: iso(-5 * 60) }, { state: 'DONE', lastAt: iso(-60 * 60) }]);
  assert.deepEqual(sweepStatus(rule({ resyncChecks: true }), state(recent), 'CATCHING_UP'),
    [{ state: 'DEFERRED', lastAt: iso(-5 * 60) }, { state: 'DONE', lastAt: iso(-60 * 60) }]);
  // Only the group that is due is deferred.
  assert.deepEqual(sweepStatus(rule(), state({ ...recent, lastReconciledAt: iso(-20 * 60) }), 'CATCHING_UP').map(g => g.state), ['DEFERRED', 'DONE']);
});

test('a direction that is OFF never shows a deferred sweep (JFSHD-171)', () => {
  const partial = state({ lastScan: 'PARTIAL', lastError: 'boom' });
  assert.deepEqual(sweepStatus(rule({ enabled: false }), partial, 'OFF').map(g => g.state), ['NEVER', 'NEVER']);
  const db = new AppDatabase(':memory:');
  try {
    const ids = addConnections(db);
    db.saveIntegration(rule({ ...ids, enabled: false }));
    db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-5000));
    db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-4000), iso(-30), iso(60), false, false, 'PARTIAL');
    const [row] = buildHealthReport(db, new BackupService(db), undefined, NOW).polling;
    assert.deepEqual([row!.coverage, row!.activeSweep.state, row!.closedSweep.state], ['OFF', 'NEVER', 'NEVER']);
  } finally { db.close(); }
});

// --- buildHealthReport rows ---

function setup(overrides: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  const ids = addConnections(db);
  db.saveIntegration(rule({ ...ids, ...overrides }));
  return { db, ids, backups: new BackupService(db) };
}
type Db = ReturnType<typeof setup>['db'];
/** A completed cycle of the direction at `completedOffset` seconds from NOW; the sweeps it ran are timestamped with it. */
function complete(db: Db, direction: PollingState['direction'], completedOffset: number, scan: 'FULL' | 'PARTIAL' = 'FULL', swept = false) {
  db.getOrCreatePollingState('rule', direction, iso(-5000));
  db.completePollingCycle('rule', direction, iso(-600), iso(completedOffset), iso(completedOffset + 120), swept, swept, scan);
}
const report = (f: ReturnType<typeof setup>, pause?: RateLimitPause) => buildHealthReport(f.db, f.backups, pause, NOW);

test('a rule without checkpoint rows lists every direction it polls, waiting for its first check; a disabled one lists none (JFSHD-171)', () => {
  const f = setup();
  try {
    const initial = report(f);
    assert.deepEqual(initial.polling.map(row => row.direction), ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
    for (const row of initial.polling) {
      assert.deepEqual(row, { integrationId: 'rule', name: 'Rule', direction: row.direction, lastCompletedAt: null, lastError: null, nextRunAt: null,
        stale: false, cursor: null, lastScan: null, coverage: 'INITIAL',
        activeSweep: { state: 'NEVER', lastAt: null }, closedSweep: { state: 'NEVER', lastAt: null } });
    }
    assert.deepEqual([initial.status, initial.problems], ['ok', []]);

    setMaintenancePaused(f.db, true, new Date(NOW));
    assert.deepEqual(report(f).polling.map(row => row.coverage), ['PAUSED', 'PAUSED']);
    setMaintenancePaused(f.db, false, new Date(NOW));

    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, enabled: false });
    assert.deepEqual(report(f).polling, [], 'a disabled rule without rows lists nothing');
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, enabled: true, freshConnectionId: undefined });
    assert.deepEqual(report(f).polling, [], 'an enabled rule without both connections is not polled and lists nothing');
    f.db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(0));
    f.db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'No Jira/Freshworks connection assigned', iso(60));
    assert.deepEqual(report(f).polling.map(row => [row.direction, row.coverage, row.lastError]),
      [['JIRA_TO_FRESH', 'OFF', 'No Jira/Freshworks connection assigned']], 'the row the poller writes for it is listed as not polled');
    raw(f.db).prepare('DELETE FROM polling_state').run();
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, freshConnectionId: f.ids.freshConnectionId, direction: 'FRESH_TO_JIRA' });
    assert.deepEqual(report(f).polling.map(row => row.direction), ['FRESH_TO_JIRA'], 'only the direction the rule polls');
  } finally { f.db.close(); }
});

test('rows with a checkpoint come first in polling_state order, then the directions without one (JFSHD-171)', () => {
  const f = setup();
  try {
    f.db.saveIntegration(rule({ ...f.ids, id: 'second', name: 'Second' }));
    // Inserted in this order; the first rule's other direction and the second rule's both have no row.
    f.db.getOrCreatePollingState('second', 'FRESH_TO_JIRA', iso(-300));
    f.db.getOrCreatePollingState('rule', 'FRESH_TO_JIRA', iso(-200));
    const withState = f.db.getPollingStates().map(s => `${s.integrationId}:${s.direction}`);
    assert.deepEqual(withState, ['second:FRESH_TO_JIRA', 'rule:FRESH_TO_JIRA']);
    const rows = report(f).polling;
    assert.deepEqual(rows.slice(0, 2).map(row => `${row.integrationId}:${row.direction}`), withState);
    assert.deepEqual(rows.slice(0, 2).map(row => row.cursor), [iso(-300), iso(-200)]);
    assert.deepEqual(rows.slice(2).map(row => `${row.integrationId}:${row.direction}`).sort(), ['rule:JIRA_TO_FRESH', 'second:JIRA_TO_FRESH']);
    assert.ok(rows.slice(2).every(row => row.cursor === null && row.nextRunAt === null && row.coverage === 'INITIAL'));
  } finally { f.db.close(); }
});

test('a direction dropped from the rule keeps its row as OFF, never stale and never a problem (JFSHD-171)', () => {
  const f = setup();
  try {
    complete(f.db, 'JIRA_TO_FRESH', -30);
    complete(f.db, 'FRESH_TO_JIRA', -4000, 'PARTIAL');
    f.db.failPollingCycle('rule', 'FRESH_TO_JIRA', 'boom', iso(60));
    assert.equal(report(f).problems.filter(p => p.area === 'polling').length, 2, 'monitored while the rule polls it');

    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
    const after = report(f);
    const dropped = after.polling.find(row => row.direction === 'FRESH_TO_JIRA')!;
    assert.deepEqual([dropped.coverage, dropped.stale, dropped.lastError, dropped.lastScan], ['OFF', false, 'boom', 'PARTIAL']);
    assert.deepEqual(after.problems, []);
    assert.equal(after.polling.find(row => row.direction === 'JIRA_TO_FRESH')!.coverage, 'CURRENT');
  } finally { f.db.close(); }
});

test('a row without a recorded scan result is CURRENT with lastScan null (JFSHD-171)', () => {
  const f = setup();
  try {
    complete(f.db, 'JIRA_TO_FRESH', -30);
    raw(f.db).prepare('UPDATE polling_state SET last_scan = NULL').run();
    const row = report(f).polling.find(r => r.direction === 'JIRA_TO_FRESH')!;
    assert.deepEqual([row.coverage, row.lastScan, row.lastCompletedAt], ['CURRENT', null, iso(-30)]);
  } finally { f.db.close(); }
});

test('health reports a polling problem exactly when the coverage is not OFF, PAUSED or OUTSIDE_SCHEDULE (JFSHD-171)', () => {
  const cases: Array<{ name: string; overrides?: Partial<IntegrationRule>; prepare?: (db: Db) => void; paused?: boolean; coverage: PollingCoverage; problems: number }> = [
    { name: 'no row', coverage: 'INITIAL', problems: 0 },
    { name: 'a seeded row', prepare: db => { db.getOrCreatePollingState('rule', 'JIRA_TO_FRESH', iso(-300)); }, coverage: 'INITIAL', problems: 0 },
    { name: 'a full cycle', prepare: db => complete(db, 'JIRA_TO_FRESH', -30), coverage: 'CURRENT', problems: 0 },
    { name: 'a partial cycle', prepare: db => complete(db, 'JIRA_TO_FRESH', -30, 'PARTIAL'), coverage: 'CATCHING_UP', problems: 0 },
    { name: 'no cycle for a long time', prepare: db => complete(db, 'JIRA_TO_FRESH', -4000, 'PARTIAL'), coverage: 'OVERDUE', problems: 1 },
    { name: 'a failed cycle', prepare: db => { complete(db, 'JIRA_TO_FRESH', -30); db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60)); }, coverage: 'FAILED', problems: 1 },
    { name: 'a failed and stale cycle', prepare: db => { complete(db, 'JIRA_TO_FRESH', -4000); db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60)); }, coverage: 'FAILED', problems: 2 },
    { name: 'a failed cycle while paused', paused: true, prepare: db => { complete(db, 'JIRA_TO_FRESH', -4000); db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60)); }, coverage: 'PAUSED', problems: 0 },
    { name: 'a failed cycle outside the operating hours', overrides: OUTSIDE, prepare: db => { complete(db, 'JIRA_TO_FRESH', -4000); db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60)); }, coverage: 'OUTSIDE_SCHEDULE', problems: 0 },
    { name: 'a failed cycle of a disabled rule', overrides: { enabled: false }, prepare: db => { complete(db, 'JIRA_TO_FRESH', -4000); db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60)); }, coverage: 'OFF', problems: 0 }
  ];
  for (const { name, overrides, prepare, paused, coverage, problems } of cases) {
    const f = setup({ direction: 'JIRA_TO_FRESH', ...overrides });
    try {
      prepare?.(f.db);
      if (paused) setMaintenancePaused(f.db, true, new Date(iso(-5000)));
      const result = report(f);
      assert.equal(result.polling.length, 1, name);
      assert.equal(result.polling[0]!.coverage, coverage, name);
      assert.equal(result.problems.filter(p => p.area === 'polling').length, problems, name);
      assert.equal(result.status, problems ? 'degraded' : 'ok', name);
    } finally { f.db.close(); }
  }
});

test('a rate-limit pause marks only the direction that reads the paused site; a stale or failed direction stays OVERDUE or FAILED (JFSHD-171)', () => {
  const f = setup();
  try {
    complete(f.db, 'JIRA_TO_FRESH', -30);
    complete(f.db, 'FRESH_TO_JIRA', -30);
    const coverage = (pause: RateLimitPause) => report(f, pause).polling.map(row => [row.direction, row.coverage]);

    const jiraPause = new RateLimitPause(() => NOW);
    jiraPause.pause(f.ids.jiraConnectionId, 60);
    assert.deepEqual(coverage(jiraPause), [['JIRA_TO_FRESH', 'RATE_LIMITED'], ['FRESH_TO_JIRA', 'CURRENT']]);
    const freshPause = new RateLimitPause(() => NOW);
    freshPause.pause(f.ids.freshConnectionId, 60);
    assert.deepEqual(coverage(freshPause), [['JIRA_TO_FRESH', 'CURRENT'], ['FRESH_TO_JIRA', 'RATE_LIMITED']]);
    assert.equal(report(f, jiraPause).status, 'ok', 'a rate limit is no polling problem');

    // A pause that already ended holds nothing.
    const ended = new RateLimitPause(() => NOW);
    ended.pause(f.ids.jiraConnectionId, 60);
    assert.deepEqual(buildHealthReport(f.db, f.backups, ended, NOW + 61_000).polling.map(row => row.coverage), ['CURRENT', 'CURRENT']);

    complete(f.db, 'JIRA_TO_FRESH', -4000);
    f.db.failPollingCycle('rule', 'FRESH_TO_JIRA', 'boom', iso(60));
    const both = new RateLimitPause(() => NOW);
    both.pause(f.ids.jiraConnectionId, 60);
    both.pause(f.ids.freshConnectionId, 60);
    assert.deepEqual(coverage(both), [['JIRA_TO_FRESH', 'OVERDUE'], ['FRESH_TO_JIRA', 'FAILED']]);
  } finally { f.db.close(); }
});

test('a connection that shares the paused site marks the direction RATE_LIMITED (JFSHD-171)', () => {
  const db = new AppDatabase(':memory:');
  try {
    const paused = addJiraConnection(db);
    const sibling = addJiraConnection(db);
    const { freshConnectionId } = addConnections(db);
    db.saveIntegration(rule({ direction: 'JIRA_TO_FRESH', jiraConnectionId: sibling, freshConnectionId }));
    complete(db, 'JIRA_TO_FRESH', -30);
    const pause = new RateLimitPause(() => NOW);
    pause.register(paused, 'site');
    pause.register(sibling, 'site');
    pause.pause(paused, 60);
    assert.equal(buildHealthReport(db, new BackupService(db), pause, NOW).polling[0]!.coverage, 'RATE_LIMITED');
  } finally { db.close(); }
});

test('linked sweeps in the report: deferred while catching up or failed, DONE again after a full cycle (JFSHD-171)', () => {
  const f = setup({ direction: 'JIRA_TO_FRESH' });
  try {
    const sweeps = () => { const row = report(f).polling[0]!; return [row.coverage, row.activeSweep, row.closedSweep]; };
    // A full cycle 20 minutes ago swept both groups: the active one (15 minutes) is due again, the closed one (a day) is not.
    complete(f.db, 'JIRA_TO_FRESH', -20 * 60, 'FULL', true);
    f.db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-600), iso(-30), iso(60), false, false, 'FULL');
    assert.deepEqual(sweeps(), ['CURRENT', { state: 'DONE', lastAt: iso(-20 * 60) }, { state: 'DONE', lastAt: iso(-20 * 60) }]);

    f.db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-600), iso(-30), iso(-30), false, false, 'PARTIAL');
    assert.deepEqual(sweeps(), ['CATCHING_UP', { state: 'DEFERRED', lastAt: iso(-20 * 60) }, { state: 'DONE', lastAt: iso(-20 * 60) }]);

    f.db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-600), iso(-20), iso(60), false, false, 'FULL');
    f.db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60));
    assert.deepEqual(sweeps(), ['FAILED', { state: 'DEFERRED', lastAt: iso(-20 * 60) }, { state: 'DONE', lastAt: iso(-20 * 60) }]);

    // The full cycle that follows runs the due sweep, so the group shows its new time.
    f.db.completePollingCycle('rule', 'JIRA_TO_FRESH', iso(-5), iso(-5), iso(100), true, false, 'FULL');
    assert.deepEqual(sweeps(), ['CURRENT', { state: 'DONE', lastAt: iso(-5) }, { state: 'DONE', lastAt: iso(-20 * 60) }]);
  } finally { f.db.close(); }
});

test('catching up adds no health problem and no Inbox item, also for a direction that has no row yet (JFSHD-171)', () => {
  const f = setup();
  try {
    complete(f.db, 'JIRA_TO_FRESH', -30, 'PARTIAL');
    const result = report(f);
    assert.deepEqual(result.polling.map(row => [row.direction, row.coverage]), [['JIRA_TO_FRESH', 'CATCHING_UP'], ['FRESH_TO_JIRA', 'INITIAL']]);
    assert.deepEqual([result.status, result.problems], ['ok', []]);
    const summary = inboxSummary(f.db, result, NOW);
    assert.equal(summary.counts.polling, 0);
    assert.deepEqual(inboxDetails(f.db, result, NOW).items.polling, []);

    // A failure while catching up is a polling item, as before.
    f.db.failPollingCycle('rule', 'JIRA_TO_FRESH', 'boom', iso(60));
    const failed = report(f);
    assert.equal(inboxSummary(f.db, failed, NOW).counts.polling, 1);
    assert.deepEqual(inboxDetails(f.db, failed, NOW).items.polling.map(item => [item.direction, item.lastError]), [['JIRA_TO_FRESH', 'boom']]);
  } finally { f.db.close(); }
});
