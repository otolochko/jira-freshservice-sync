import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase, ConnectionUnreadableError, QUEUE_PRIORITY } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { heldRuleIds, isHeldForMaintenance, maintenanceHoldOf, maintenanceWindows, readMaintenance, setMaintenancePaused } from '../db/maintenance.js';
import { apiRoutes } from '../routes/api.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails, inboxSummary } from '../services/health/inbox.js';
import { MetadataCheckService, type MetadataCheckServiceDeps } from '../services/health/metadataCheckService.js';
import { renderMetrics } from '../services/health/metrics.js';
import { MigrationEngine, MigrationError } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { PollingService } from '../services/polling/pollingService.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { checkRouting } from '../services/sync/routingCheck.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { renderRecordContext } from '../services/trace/traceExport.js';
import { readRecordContext } from '../services/trace/traceRecordContext.js';
import type { IntegrationRule, MaintenanceResumeMode, MaintenanceWindow, QueueListJob } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';
import { answerFrom, bareRule, freshserviceWorld, jiraWorld, type World } from './helpers/metadataSites.js';

/**
 * Planned one-time maintenance windows (JFSHD-186). Real in-memory SQLite and an injected clock; the provider sites are
 * fakes. Rule `a` uses the connections `jira-a` and `fresh-a`, rule `b` uses `jira-b` and `fresh-b`.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Monday. */
const NOW = Date.parse('2027-01-11T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
/** `YYYY-MM-DDTHH:mm` of an instant in UTC, as the window routes take it. */
const local = (ms: number) => iso(ms).slice(0, 16);
const admin = { authorization: 'Bearer windows-token' };
const WINDOWS = '/api/settings/maintenance/windows';
const raw = (db: AppDatabase): any => (db as any).db;
const count = (db: AppDatabase, table: string): number => raw(db).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function rule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    jiraConnectionId: `jira-${id}`, freshConnectionId: `fresh-${id}`,
    createdAt: iso(NOW), updatedAt: iso(NOW), ...over
  };
}

const jiraSite = (db: AppDatabase, id: string, name: string, host: string) =>
  addJiraConnection(db, { id, name, config: { baseUrl: `https://${host}.jira.invalid` } });
const freshSite = (db: AppDatabase, id: string, name: string, host: string) =>
  addFreshConnection(db, { id, name, config: { domain: `${host}.fresh.invalid` } });

/** Two sites per product and the rules `a` and `b`, each with connections of its own. */
function addWorld(db: AppDatabase, over: Partial<IntegrationRule> = {}): void {
  for (const side of ['a', 'b']) {
    jiraSite(db, `jira-${side}`, `Jira ${side}`, side);
    freshSite(db, `fresh-${side}`, `Fresh ${side}`, side);
    db.saveIntegration(rule(side, over));
  }
}

function world(t: TestContext, over: Partial<IntegrationRule> = {}): AppDatabase {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  addWorld(db, over);
  return db;
}

/** A stored window, without the checks of the routes. */
function addWindow(db: AppDatabase, id: string, connectionId: string | null, from: number, to: number,
  resumeMode: MaintenanceResumeMode = 'AUTO', reason = 'Upgrade'): void {
  db.saveMaintenanceWindow({ id, connectionId, startsAt: iso(from), endsAt: iso(to), timezone: 'UTC', resumeMode, reason });
}

const body = (over: Record<string, unknown> = {}) => ({
  connectionId: 'jira-a', start: local(NOW), end: local(NOW + HOUR), timezone: 'UTC', resumeMode: 'AUTO', reason: 'Upgrade', ...over
});

/** The management API over `db` with the clock in `clock.now`. */
async function api(t: TestContext, db: AppDatabase, options: { syncEngine?: SyncEngine; migrationEngine?: MigrationEngine;
  rateLimitPause?: RateLimitPause; pollingService?: PollingService; now?: number } = {}) {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'windows-token';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const clock = { now: options.now ?? NOW };
  const app = Fastify();
  const alerts = new AlertService(db);
  await app.register(apiRoutes, {
    prefix: '/api', db, alertService: alerts, migrationEngine: options.migrationEngine ?? {} as MigrationEngine,
    syncEngine: options.syncEngine ?? new SyncEngine(db, alerts, options.rateLimitPause),
    rateLimitPause: options.rateLimitPause, pollingService: options.pollingService, now: () => clock.now
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  const send = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: admin, ...(payload === undefined ? {} : { payload: payload as object }) });
  const create = async (over: Record<string, unknown> = {}): Promise<MaintenanceWindow> => {
    const res = await send('POST', WINDOWS, body(over));
    assert.equal(res.statusCode, 201, res.body);
    return res.json().window;
  };
  const list = async (): Promise<MaintenanceWindow[]> => (await send('GET', WINDOWS)).json().windows;
  const end = (id: string) => send('POST', `${WINDOWS}/${id}/end`);
  const update = (id: string, over: Record<string, unknown> = {}) => send('PUT', `${WINDOWS}/${id}`, body(over));
  const preview = (over: Record<string, unknown> = {}) => send('POST', `${WINDOWS}/preview`, body(over));
  return { app, db, clock, send, create, list, end, update, preview };
}

// --- Bounds, scope, independence, the end of a hold ---

test('a window holds from its start to just before its end; a MANUAL one until an operator ends it', async t => {
  const db = world(t);
  const f = await api(t, db);
  const [start, end] = [NOW + 10 * MIN, NOW + 40 * MIN];
  const at = (ms: number) => ({ held: isHeldForMaintenance(db, 'a', ms), rules: heldRuleIds(db, ms),
    states: maintenanceWindows(db, ms).map(window => [window.state, window.endsSoon]) });
  const auto = await f.create({ start: local(start), end: local(end) });

  assert.deepEqual(at(start - 1), { held: false, rules: [], states: [['UPCOMING', false]] });
  assert.deepEqual(at(start), { held: true, rules: ['a'], states: [['ACTIVE', false]] });
  assert.deepEqual(at(end - 15 * MIN - 1).states, [['ACTIVE', false]]);
  assert.deepEqual(at(end - 15 * MIN).states, [['ACTIVE', true]]);
  assert.deepEqual(at(end - 1), { held: true, rules: ['a'], states: [['ACTIVE', true]] });
  assert.deepEqual(at(end), { held: false, rules: [], states: [] });
  assert.equal(isHeldForMaintenance(db, undefined, start), false, 'a connection window does not hold every rule');

  const manual = await f.create({ start: local(start), end: local(end), resumeMode: 'MANUAL' });
  assert.notEqual(manual.id, auto.id);
  assert.deepEqual(at(end - 1).states, [['ACTIVE', true], ['ACTIVE', true]]);
  assert.deepEqual(at(end), { held: true, rules: ['a'], states: [['AWAITING_RESUME', false]] });
  assert.deepEqual(at(end + 24 * HOUR), { held: true, rules: ['a'], states: [['AWAITING_RESUME', false]] });
  f.clock.now = end + 24 * HOUR;
  assert.deepEqual((await f.list()).map(window => [window.id, window.state]), [[manual.id, 'AWAITING_RESUME']]);
  assert.deepEqual((await f.end(manual.id)).json(), { success: true, result: 'ENDED' });
  assert.deepEqual(at(f.clock.now), { held: false, rules: [], states: [] });
});

test('a window holds the rules that use its connection on either side, also a rule that cannot be read; without a connection every rule', t => {
  const db = world(t);
  // Uses the Jira connection of `a` and the Freshworks connection of `b`; its stored configuration cannot be parsed.
  db.saveIntegration(rule('x', { jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-b' }));
  raw(db).prepare("UPDATE integrations SET field_mappings = '[' WHERE id = 'x'").run();
  assert.throws(() => db.getIntegration('x'));
  const held = () => ({ ids: [...heldRuleIds(db, NOW)].sort(), each: ['a', 'b', 'x'].filter(id => isHeldForMaintenance(db, id, NOW)),
    all: isHeldForMaintenance(db, undefined, NOW) });
  assert.deepEqual(held(), { ids: [], each: [], all: false });
  for (const [connectionId, ids] of [['jira-a', ['a', 'x']], ['fresh-a', ['a']], ['jira-b', ['b']], ['fresh-b', ['b', 'x']]] as const) {
    addWindow(db, 'w', connectionId, NOW - MIN, NOW + MIN);
    assert.deepEqual(held(), { ids: [...ids], each: [...ids], all: false }, connectionId);
    assert.deepEqual(maintenanceWindows(db, NOW)[0]!.rules.map(r => r.id).sort(), [...ids], connectionId);
  }
  addWindow(db, 'w', null, NOW - MIN, NOW + MIN);
  assert.deepEqual(held(), { ids: ['a', 'b', 'x'], each: ['a', 'b', 'x'], all: true });
  assert.equal(maintenanceWindows(db, NOW)[0]!.connection, null);
});

test('ending one window, by time or by /end, leaves the manual pause, another window and a rate limit in force; lifting the pause leaves the window', async t => {
  const db = world(t);
  const limits = new RateLimitPause(() => f.clock.now);
  const engine = new SyncEngine(db, new AlertService(db), limits);
  const f = await api(t, db, { syncEngine: engine, rateLimitPause: limits });
  db.pushQueueJob({ id: 'job', type: 'MANUAL_SYNC', payload: { integrationId: 'a', jiraKey: 'P-1' }, maxAttempts: 3, scheduledAt: '2000-01-01T00:00:00.000Z' });
  const holds = async () => ((await f.send('GET', '/api/queue?status=PENDING')).json().jobs as QueueListJob[])[0]!.wait!.holds.map(hold => hold.kind);
  const pause = (paused: boolean) => f.send('POST', '/api/settings/maintenance', { paused });
  engine.getClients('a'); // registers the connection in its site's bucket
  limits.pause('jira-a', 3600);
  await pause(true);
  const short = await f.create({ end: local(NOW + 10 * MIN) });
  const long = await f.create({ resumeMode: 'MANUAL', end: local(NOW + 20 * MIN) });
  const third = await f.create({ connectionId: 'fresh-a' });
  assert.deepEqual(await holds(), ['MAINTENANCE', 'RATE_LIMIT']);

  f.clock.now = NOW + 10 * MIN; // `short` ends by itself
  assert.deepEqual((await f.list()).map(window => window.id).sort(), [long.id, third.id].sort());
  assert.equal((await f.end(third.id)).statusCode, 200);
  assert.ok(isHeldForMaintenance(db, 'a', f.clock.now));
  assert.deepEqual((await f.send('GET', '/api/settings/maintenance')).json().paused, true);
  assert.notEqual(short.id, third.id);

  await pause(false);
  assert.deepEqual((await f.list()).map(window => window.id), [long.id], 'lifting the manual pause ends no window');
  assert.ok(isHeldForMaintenance(db, 'a', f.clock.now));
  assert.equal(isHeldForMaintenance(db, 'b', f.clock.now), false);
  await pause(true);
  assert.equal((await f.end(long.id)).statusCode, 200);
  assert.ok(isHeldForMaintenance(db, 'a', f.clock.now), 'the manual pause stays');
  await pause(false);
  assert.equal(isHeldForMaintenance(db, 'a', f.clock.now), false);
  assert.deepEqual(await holds(), ['RATE_LIMIT'], 'and the rate limit still holds the job');
});

test('the end of a hold is the end of a gapless chain of windows that end by themselves; a MANUAL window or the pause gives none', t => {
  const db = world(t);
  const until = () => maintenanceHoldOf(db, 'a', NOW)?.until;
  assert.equal(maintenanceHoldOf(db, 'a', NOW), null);
  addWindow(db, 'first', 'jira-a', NOW - 10 * MIN, NOW + 10 * MIN);
  assert.equal(until(), iso(NOW + 10 * MIN));
  addWindow(db, 'other', 'jira-b', NOW, NOW + 90 * MIN);
  addWindow(db, 'overlapping', 'fresh-a', NOW + 5 * MIN, NOW + 20 * MIN);
  addWindow(db, 'touching', 'jira-a', NOW + 20 * MIN, NOW + 30 * MIN);
  addWindow(db, 'after-gap', 'jira-a', NOW + 31 * MIN, NOW + 40 * MIN);
  assert.equal(until(), iso(NOW + 30 * MIN), 'through the overlap and the touching window, not past the gap, not through another connection');
  db.closeMaintenanceWindow('touching', iso(NOW));
  assert.equal(until(), iso(NOW + 20 * MIN));
  addWindow(db, 'manual', null, NOW + 20 * MIN, NOW + 25 * MIN, 'MANUAL');
  assert.equal(until(), null, 'a MANUAL window in the chain');
  db.closeMaintenanceWindow('manual', iso(NOW));
  assert.equal(until(), iso(NOW + 20 * MIN));
  setMaintenancePaused(db, true, new Date(NOW));
  assert.equal(until(), null, 'the manual pause');
  assert.match(maintenanceHoldOf(db, 'a', NOW)!.detail, /^Sync is paused for maintenance; The maintenance window for Jira connection "Jira a" .+: Upgrade$/, 'every cause is named');
});

// --- Routes ---

test('create, list, preview, edit and end a window', async t => {
  const db = world(t);
  db.saveIntegration(rule('off', { enabled: false, jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-b' }));
  const f = await api(t, db);
  const later = await f.create({ start: local(NOW + 2 * HOUR), end: local(NOW + 3 * HOUR), connectionId: null, reason: ' Later ' });
  const active = await f.create();
  assert.deepEqual(active, {
    id: active.id, connection: { id: 'jira-a', name: 'Jira a', type: 'jira' },
    startsAt: iso(NOW), endsAt: iso(NOW + HOUR), timezone: 'UTC',
    startText: 'Monday 2027-01-11 12:00 UTC (UTC+00:00)', endText: 'Monday 2027-01-11 13:00 UTC (UTC+00:00)',
    resumeMode: 'AUTO', reason: 'Upgrade', state: 'ACTIVE', endsSoon: false, rules: active.rules
  });
  assert.deepEqual([...active.rules].sort((a, b) => a.id.localeCompare(b.id)),
    [{ id: 'a', name: 'Rule a', enabled: true }, { id: 'off', name: 'Rule off', enabled: false }]);
  assert.deepEqual([later.state, later.connection, later.reason, later.rules.length], ['UPCOMING', null, 'Later', 3]);
  assert.deepEqual((await f.list()).map(window => window.id), [active.id, later.id], 'by start, not by creation');

  const stored = count(db, 'maintenance_windows');
  const preview = await f.preview({ connectionId: 'fresh-b', start: local(NOW + HOUR), end: local(NOW + 2 * HOUR + 30 * MIN) });
  assert.equal(preview.statusCode, 200, preview.body);
  const planned = preview.json();
  assert.deepEqual([planned.startsAt, planned.endsAt, planned.timezone, planned.durationMinutes, planned.sameSite],
    [iso(NOW + HOUR), iso(NOW + 2 * HOUR + 30 * MIN), 'UTC', 90, []]);
  assert.deepEqual([planned.startText, planned.endText], ['Monday 2027-01-11 13:00 UTC (UTC+00:00)', 'Monday 2027-01-11 14:30 UTC (UTC+00:00)']);
  assert.deepEqual(planned.rules.map((r: { id: string }) => r.id).sort(), ['b', 'off']);
  assert.equal((await f.preview({ id: later.id, connectionId: null, start: local(NOW + 2 * HOUR), end: local(NOW + 4 * HOUR) })).json().durationMinutes, 120);
  assert.equal(count(db, 'maintenance_windows'), stored, 'a preview stores nothing');
  assert.deepEqual((await f.list()).map(window => window.endsAt), [iso(NOW + HOUR), iso(NOW + 3 * HOUR)]);

  const edited = await f.update(later.id, { connectionId: 'fresh-a', start: local(NOW + 30 * MIN), end: local(NOW + 3 * HOUR), resumeMode: 'MANUAL', reason: 'Moved' });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.deepEqual([edited.json().success, edited.json().window.connection.id, edited.json().window.startsAt, edited.json().window.resumeMode, edited.json().window.reason],
    [true, 'fresh-a', iso(NOW + 30 * MIN), 'MANUAL', 'Moved']);
  assert.deepEqual((await f.list()).map(window => window.id), [active.id, later.id]);

  assert.deepEqual((await f.end(later.id)).json(), { success: true, result: 'CANCELLED' });
  assert.deepEqual((await f.list()).map(window => window.id), [active.id]);
  assert.deepEqual((await f.end(active.id)).json(), { success: true, result: 'ENDED' });
  assert.deepEqual(await f.list(), []);
  assert.equal(isHeldForMaintenance(db, 'a', NOW), false);
});

test('the preview names same-site sibling connections whose rules the window does not hold', async t => {
  const db = world(t);
  jiraSite(db, 'jira-unused', 'Jira unused', 'a');
  jiraSite(db, 'jira-sibling', 'Jira sibling', 'a');
  const f = await api(t, db);
  const sameSite = async (connectionId: string | null) => (await f.preview({ connectionId })).json().sameSite;
  assert.deepEqual(await sameSite('jira-a'), [], 'a sibling without rules calls nothing');
  db.saveIntegration(rule('s', { enabled: false, jiraConnectionId: 'jira-sibling', freshConnectionId: 'fresh-b' }));
  assert.deepEqual(await sameSite('jira-a'), [], 'nor does a disabled rule');
  db.saveIntegration(rule('s', { jiraConnectionId: 'jira-sibling', freshConnectionId: 'fresh-b' }));
  assert.deepEqual(await sameSite('jira-a'), [{ id: 'jira-sibling', name: 'Jira sibling' }]);
  // A connection that cannot be read may be on another site: it is not named.
  raw(db).prepare("UPDATE connections SET config = '[' WHERE id = 'jira-b'").run();
  assert.deepEqual(await sameSite('jira-a'), [{ id: 'jira-sibling', name: 'Jira sibling' }]);
  raw(db).prepare("UPDATE connections SET config = (SELECT config FROM connections WHERE id = 'jira-unused') WHERE id = 'jira-b'").run();
  assert.deepEqual((await sameSite('jira-b')).map((item: { id: string }) => item.id).sort(), ['jira-a', 'jira-sibling']);
  assert.deepEqual(await sameSite('fresh-a'), []);
  assert.deepEqual(await sameSite(null), []);
});

test('refused requests answer 400, 404, 409 and 401 and store nothing', async t => {
  const db = world(t);
  const f = await api(t, db, { now: NOW + 30_000 });
  const refusedBody = async (over: Record<string, unknown>, status: number, field: string | undefined, error: RegExp) => {
    for (const res of [await f.send('POST', WINDOWS, body(over)), await f.preview(over)]) {
      assert.equal(res.statusCode, status, `${JSON.stringify(over)} ${res.body}`);
      assert.match(res.json().error, error, JSON.stringify(over));
      assert.equal(res.json().field, field, JSON.stringify(over));
    }
  };
  await refusedBody({ start: '2027-02-30T10:00' }, 400, 'start', /not a valid date/);
  await refusedBody({ start: '2027-01-11T24:00' }, 400, 'start', /not a valid date/);
  await refusedBody({ end: '2027-01-12 10:00' }, 400, 'end', /not a valid date/);
  await refusedBody({ start: undefined }, 400, 'start', /start is required/);
  // 9999-12-31T23:59 in New York is an instant of the year 10000, which no longer sorts as text.
  await refusedBody({ end: '9999-12-31T23:59', timezone: 'America/New_York', start: '2027-01-11T08:00' }, 400, 'end', /not a valid date/);
  await refusedBody({ start: local(NOW - 11 * MIN) }, 400, 'start', /start is more than ten minutes in the past/);
  await refusedBody({ end: local(NOW) }, 400, 'end', /end must be after the start/);
  await refusedBody({ start: local(NOW + HOUR), end: local(NOW + 30 * MIN) }, 400, 'end', /end must be after the start/);
  await refusedBody({ startOffset: '+02:00' }, 400, 'start', /no UTC offset \+02:00/);
  await refusedBody({ endOffset: '+05:00' }, 400, 'end', /no UTC offset \+05:00/);
  await refusedBody({ connectionId: 'nope' }, 400, undefined, /^Connection not found$/);

  for (const invalid of [body({ extra: 1 }), body({ id: 'x' }), body({ reason: '   ' }), body({ reason: 'x'.repeat(201) }), body({ timezone: '+02:00' }),
    body({ timezone: 'Mars/Olympus' }), body({ resumeMode: 'NEVER' }), body({ end: undefined }), body({ connectionId: undefined }), body({ startOffset: '2:00' })]) {
    const res = await f.send('POST', WINDOWS, invalid);
    assert.equal(res.statusCode, 400, JSON.stringify(invalid));
    assert.equal(res.json().error, 'Invalid request body', JSON.stringify(invalid));
  }
  assert.equal((await f.preview({ extra: 1 })).json().error, 'Invalid request body');
  assert.equal(count(db, 'maintenance_windows'), 0);
  // A start a few minutes ago means now, and 200 characters are allowed as a reason.
  const ok = await f.create({ start: local(NOW - 9 * MIN), reason: 'x'.repeat(200) });
  assert.deepEqual([ok.startsAt, ok.state], [iso(NOW - 9 * MIN), 'ACTIVE']);

  for (const [method, url] of [['GET', WINDOWS], ['POST', WINDOWS], ['POST', `${WINDOWS}/preview`], ['PUT', `${WINDOWS}/${ok.id}`], ['POST', `${WINDOWS}/${ok.id}/end`]] as const) {
    assert.equal((await f.app.inject({ method, url, ...(method === 'GET' ? {} : { payload: body() }) })).statusCode, 401, `${method} ${url}`);
  }
  assert.deepEqual((await f.list()).map(window => window.id), [ok.id]);

  for (const res of [await f.update('missing'), await f.end('missing'), await f.preview({ id: 'missing' })]) {
    assert.equal(res.statusCode, 404, res.body);
  }
  f.clock.now = NOW + HOUR; // the window has ended by itself
  for (const res of [await f.update(ok.id, { end: local(NOW + 2 * HOUR) }), await f.end(ok.id), await f.preview({ id: ok.id, end: local(NOW + 2 * HOUR) })]) {
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error, /already ended/);
  }
  f.clock.now = NOW + 30_000;
  const closed = await f.create();
  assert.equal((await f.end(closed.id)).statusCode, 200);
  assert.equal((await f.end(closed.id)).statusCode, 409, 'ended by an operator');
  assert.equal((await f.update(closed.id)).statusCode, 409);
});

test('once a window has started only its end, time zone, resume mode and reason change; past its end it can be extended', async t => {
  const db = world(t);
  const f = await api(t, db);
  const window = await f.create();
  f.clock.now = NOW + 10 * MIN;
  const refused = async (over: Record<string, unknown>) => {
    const res = await f.update(window.id, over);
    assert.equal(res.statusCode, 409, `${JSON.stringify(over)} ${res.body}`);
    assert.match(res.json().error, /has started/);
  };
  await refused({ start: local(NOW + MIN) });
  await refused({ start: local(NOW + HOUR), end: local(NOW + 2 * HOUR) });
  await refused({ connectionId: 'jira-b' });
  await refused({ connectionId: null });
  const stored = () => db.getMaintenanceWindow(window.id)!;
  assert.deepEqual([stored().connectionId, stored().startsAt, stored().endsAt], ['jira-a', iso(NOW), iso(NOW + HOUR)]);
  const past = await f.update(window.id, { start: undefined, end: local(NOW + 5 * MIN) });
  assert.deepEqual([past.statusCode, past.json().field, past.json().error], [400, 'end', 'The end is in the past']);
  assert.equal(stored().endsAt, iso(NOW + HOUR));

  // The same start given again, a new end, mode and reason.
  assert.equal((await f.update(window.id, { end: local(NOW + 20 * MIN), resumeMode: 'MANUAL', reason: 'Longer' })).statusCode, 200);
  assert.deepEqual([stored().startsAt, stored().endsAt, stored().resumeMode, stored().reason], [iso(NOW), iso(NOW + 20 * MIN), 'MANUAL', 'Longer']);
  // A new time zone, with the start left out: the instant stays.
  const zoned = await f.update(window.id, { start: undefined, timezone: 'Europe/Kyiv', end: '2027-01-11T14:30', resumeMode: 'MANUAL' });
  assert.equal(zoned.statusCode, 200, zoned.body);
  assert.deepEqual([zoned.json().window.startsAt, zoned.json().window.startText, zoned.json().window.endsAt],
    [iso(NOW), 'Monday 2027-01-11 14:00 Europe/Kyiv (UTC+02:00)', iso(NOW + 30 * MIN)]);

  f.clock.now = NOW + HOUR;
  assert.equal((await f.list())[0]!.state, 'AWAITING_RESUME');
  assert.equal((await f.update(window.id, { start: undefined, end: local(NOW + 45 * MIN) })).statusCode, 400, 'AUTO with a past end');
  assert.equal((await f.update(window.id, { start: undefined, end: local(NOW + 45 * MIN), resumeMode: 'MANUAL' })).statusCode, 400, 'another past end');
  assert.equal((await f.update(window.id, { start: undefined, end: local(NOW + 30 * MIN) })).statusCode, 400, 'its own past end would end it as AUTO');
  const kept = await f.update(window.id, { start: undefined, end: local(NOW + 30 * MIN), resumeMode: 'MANUAL', reason: 'Vendor still at work' });
  assert.deepEqual([kept.statusCode, kept.json().window?.state, kept.json().window?.reason], [200, 'AWAITING_RESUME', 'Vendor still at work'], kept.body);
  assert.equal(maintenanceHoldOf(db, 'a', f.clock.now)!.detail,
    'The maintenance window for Jira connection "Jira a" was planned until Monday 2027-01-11 12:30 UTC (UTC+00:00) and waits for an operator to resume sync: Vendor still at work');
  assert.equal((await f.list())[0]!.state, 'AWAITING_RESUME');
  const extended = await f.update(window.id, { start: undefined, end: local(NOW + 2 * HOUR), resumeMode: 'MANUAL' });
  assert.equal(extended.statusCode, 200, extended.body);
  assert.deepEqual([extended.json().window.state, extended.json().window.startsAt, extended.json().window.endsAt], ['ACTIVE', iso(NOW), iso(NOW + 2 * HOUR)]);
});

// --- Daylight saving ---

test('Europe/Kyiv: the skipped hour is refused, the repeated one needs its offset, and durations are real minutes', async t => {
  const db = world(t);
  const f = await api(t, db);
  const kyiv = (over: Record<string, unknown>) => f.preview({ timezone: 'Europe/Kyiv', ...over });
  for (const field of ['start', 'end'] as const) {
    const res = await kyiv({ start: '2027-03-28T02:30', end: '2027-03-28T04:30', [field]: '2027-03-28T03:30' });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().field, field);
    assert.match(res.json().error, /does not exist in Europe\/Kyiv/);
    assert.equal(res.json().choices, undefined);
  }
  assert.equal((await kyiv({ start: '2027-03-28T02:30', end: '2027-03-28T04:30' })).json().durationMinutes, 60);

  const choices = [{ offset: '+03:00', at: '2027-10-31T00:30:00.000Z' }, { offset: '+02:00', at: '2027-10-31T01:30:00.000Z' }];
  for (const field of ['start', 'end'] as const) {
    const request = { start: '2027-10-31T02:30', end: '2027-10-31T04:30', [field]: '2027-10-31T03:30' };
    const twice = await kyiv(request);
    assert.equal(twice.statusCode, 400, twice.body);
    assert.deepEqual([twice.json().field, twice.json().choices], [field, choices]);
    assert.match(twice.json().error, /occurs twice/);
    for (const { offset, at } of choices) {
      const chosen = await kyiv({ ...request, [`${field}Offset`]: offset });
      assert.equal(chosen.statusCode, 200, chosen.body);
      assert.equal(chosen.json()[`${field}sAt`], at, `${field} ${offset}`);
    }
    const wrong = await kyiv({ ...request, [`${field}Offset`]: '+05:00' });
    assert.deepEqual([wrong.statusCode, wrong.json().field, wrong.json().choices], [400, field, choices]);
  }
  assert.equal((await kyiv({ start: '2027-10-31T02:30', end: '2027-10-31T04:30' })).json().durationMinutes, 180);
  const hour = await kyiv({ start: '2027-10-31T03:30', startOffset: '+03:00', end: '2027-10-31T03:30', endOffset: '+02:00' });
  assert.deepEqual([hour.json().durationMinutes, hour.json().startText, hour.json().endText],
    [60, 'Sunday 2027-10-31 03:30 Europe/Kyiv (UTC+03:00)', 'Sunday 2027-10-31 03:30 Europe/Kyiv (UTC+02:00)']);
  const backwards = await kyiv({ start: '2027-10-31T03:30', startOffset: '+02:00', end: '2027-10-31T03:30', endOffset: '+03:00' });
  assert.deepEqual([backwards.statusCode, backwards.json().field], [400, 'end']);

  // Created with the chosen offsets, the stored instants are those.
  const created = await f.create({ timezone: 'Europe/Kyiv', start: '2027-10-31T03:30', startOffset: '+02:00', end: '2027-10-31T04:00' });
  assert.deepEqual([created.startsAt, created.endsAt], ['2027-10-31T01:30:00.000Z', '2027-10-31T02:00:00.000Z']);
});

// --- Queue worker ---

/** A sync engine that records what it is asked to sync; `hook` runs inside the sync. */
function fakeEngine(hook: (key: string) => Promise<void> | void = () => {}) {
  const handled: string[] = [];
  const run = async (event: any) => { const key = event.issue?.key ?? `#${event.ticket?.id}`; handled.push(key); await hook(key); };
  return { handled, engine: { getClients: () => ({}), handleJiraEvent: run, handleFreshEvent: run } };
}

function pushJob(db: AppDatabase, id: string, integrationId: string, order: number, type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC'): void {
  db.pushQueueJob({
    id, type, maxAttempts: 5, scheduledAt: new Date(Date.UTC(2000, 0, 1, 0, 0, order)).toISOString(),
    payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: id },
    ...(type === 'MANUAL_SYNC' ? { priority: QUEUE_PRIORITY.MANUAL } : {})
  });
}

const jobRow = (db: AppDatabase, id: string) => raw(db).prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);

function worker(db: AppDatabase, engine: unknown, clock: { now: number }, concurrency = 1) {
  const instance = new QueueWorker(db, engine as any, { sendFailureAlert: async () => true } as any, undefined,
    { isPaused: () => isHeldForMaintenance(db, undefined, clock.now), heldRules: () => heldRuleIds(db, clock.now), concurrency });
  return (): Promise<boolean> => (instance as any).processNext();
}

test('the worker leaves the jobs of a held rule exactly as they are, runs the others, and takes them in their order afterwards', async t => {
  const db = world(t);
  const clock = { now: NOW };
  const { handled, engine } = fakeEngine();
  const next = worker(db, engine, clock);
  addWindow(db, 'w', 'fresh-a', NOW, NOW + HOUR);
  pushJob(db, 'P-1', 'a', 1);
  pushJob(db, 'P-2', 'b', 2);
  pushJob(db, 'P-3', 'a', 3);
  // Held jobs of a more urgent tier than the free one, among them a manual sync.
  pushJob(db, 'P-4', 'a', 4, 'MANUAL_SYNC');
  raw(db).prepare("UPDATE queue_jobs SET updated_at = '2000-01-01 00:00:00'").run();
  const held = ['P-1', 'P-3', 'P-4'];
  const before = held.map(id => jobRow(db, id));

  assert.equal(await next(), true);
  assert.equal(await next(), false);
  assert.equal(await next(), false);
  assert.deepEqual(handled, ['P-2']);
  assert.equal(jobRow(db, 'P-2').status, 'COMPLETED');
  assert.deepEqual(held.map(id => jobRow(db, id)), before, 'no claim, attempt, schedule, deferral or error');

  clock.now = NOW + HOUR;
  while (await next()) { /* drains the queue */ }
  assert.deepEqual(handled, ['P-2', 'P-4', 'P-1', 'P-3']);
});

test('a window that starts while a job of the rule runs lets it finish; the other slot goes on with the free rule only', async t => {
  const db = world(t);
  const clock = { now: NOW };
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { handled, engine } = fakeEngine(async key => { if (key === 'P-1') { entered(); await gate; } });
  const next = worker(db, engine, clock, 2);
  addWindow(db, 'w', 'jira-a', NOW + MIN, NOW + HOUR);
  for (const [index, id] of ['a', 'a', 'b', 'b'].entries()) pushJob(db, `P-${index + 1}`, id, index + 1);

  const running = next();
  // Released also when an assertion fails: a job left running keeps its watchdog timer, and so the test process, alive.
  try {
    await started;
    clock.now = NOW + MIN;
    assert.equal(await next(), true);
    assert.equal(await next(), true);
    assert.equal(await next(), false);
    assert.deepEqual(handled, ['P-1', 'P-3', 'P-4']);
    assert.equal(jobRow(db, 'P-1').status, 'PROCESSING');
  } finally {
    release();
  }
  assert.equal(await running, true);
  assert.equal(jobRow(db, 'P-1').status, 'COMPLETED');
  assert.equal(await next(), false);
  assert.deepEqual([jobRow(db, 'P-2').status, jobRow(db, 'P-2').attempts], ['PENDING', 0]);
});

// --- Polling ---

/** Polling over fake clients: one per rule, each call recorded as `rule side`. */
function polling(db: AppDatabase, clock: { now: number }) {
  const calls: string[] = [];
  /** The first argument after the rule's name of each listing call, by `rule side`. */
  const args = new Map<string, unknown[]>();
  const hooks: Record<string, () => void> = {};
  const broken: Record<string, 'none' | 'unreadable'> = {};
  const call = (name: string, arg: unknown) => {
    calls.push(name);
    args.set(name, [...args.get(name) ?? [], arg]);
    hooks[name]?.();
  };
  const getClients = (id: string) => {
    if (broken[id] === 'none') return null;
    if (broken[id] === 'unreadable') throw new ConnectionUnreadableError('jira-a', 'jira', 'Jira a', 'KEY_MISSING');
    const stored = db.getIntegration(id)!;
    return {
      jiraConnectionId: stored.jiraConnectionId, freshConnectionId: stored.freshConnectionId,
      jiraClient: { searchIssues: async (jql: string) => { call(`${id} jira`, jql); return { issues: [{ key: 'P-1' }], isLast: true }; } },
      freshClient: { getUpdatedTickets: async (from: string) => { call(`${id} fresh`, from); return [{ id: 1 }]; } }
    };
  };
  const service = new PollingService(db, { getClients } as any, { isPaused: id => isHeldForMaintenance(db, id, clock.now) });
  const queuedFor = (id: string): number => raw(db).prepare('SELECT COUNT(*) AS n FROM queue_jobs WHERE integration_id = ?').get(id).n;
  const statesOf = (id: string) => db.getPollingStates().filter(state => state.integrationId === id);
  const run = () => service.runOnce(new Date(clock.now));
  return { service, calls, args, hooks, broken, queuedFor, statesOf, run };
}

test('neither direction of a held rule is polled or writes polling state, also without usable connections', async t => {
  const db = world(t);
  db.saveIntegration(rule('none', { jiraConnectionId: 'jira-a' }));
  db.saveIntegration(rule('bad', { jiraConnectionId: 'jira-a' }));
  const clock = { now: Date.now() };
  const p = polling(db, clock);
  p.broken.none = 'none';
  p.broken.bad = 'unreadable';
  addWindow(db, 'w', 'jira-a', clock.now, clock.now + HOUR);
  await p.run();
  assert.deepEqual([...p.calls].sort(), ['b fresh', 'b jira']);
  assert.deepEqual(db.getPollingStates().map(state => state.integrationId), ['b', 'b']);
  assert.deepEqual([p.queuedFor('a'), p.queuedFor('b')], [0, 2]);

  clock.now += HOUR;
  await p.run();
  assert.deepEqual(p.calls.filter(name => name.startsWith('a ')), ['a jira', 'a fresh']);
  assert.equal(p.statesOf('a').length, 2);
  assert.deepEqual([p.statesOf('none').length, p.statesOf('bad').length], [2, 2]);
  assert.ok([...p.statesOf('none'), ...p.statesOf('bad')].every(state => state.lastError));
});

test('a page dropped at the very end of a window never moves the checkpoint, although the window is over when the cycle ends', async t => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const db = world(t, { direction });
    db.deleteIntegration('b');
    const base = Date.now();
    let reads: number[] | null = null; // the clock of each look at the window once the page is there
    const clock = { get now() { return reads?.shift() ?? base; } };
    const p = polling(db, clock);
    db.getOrCreatePollingState('a', direction, iso(base - HOUR));
    const before = p.statesOf('a').map(state => state.cursor);
    addWindow(db, 'w', 'jira-a', base + MIN, base + 2 * MIN);
    p.hooks[direction === 'JIRA_TO_FRESH' ? 'a jira' : 'a fresh'] = () => { reads = [base + 2 * MIN - 1, base + 2 * MIN, base + 2 * MIN]; };
    await p.service.runOnce(new Date(base));
    assert.equal(p.calls.length, 1, direction);
    assert.equal(p.queuedFor('a'), 0, 'the page is dropped');
    assert.deepEqual(p.statesOf('a').map(state => state.cursor), before, 'and will be read again');
    assert.equal(p.statesOf('a')[0]!.lastCompletedAt ?? null, null);
  }
});

test('a page in flight when a window starts is not queued, the checkpoint stays and is read from again; a Poll Now request survives', async t => {
  const db = world(t, { direction: 'FRESH_TO_JIRA', pollingIntervalSeconds: 3600 });
  db.deleteIntegration('b');
  const base = Date.now();
  const clock = { now: base };
  const p = polling(db, clock);
  await p.run();
  assert.deepEqual(p.calls, ['a fresh']);
  raw(db).prepare('DELETE FROM queue_jobs').run();
  const saved = () => p.statesOf('a').map(state => [state.cursor, state.nextRunAt, state.lastCompletedAt, state.lastError ?? null]);
  const before = saved();

  // Due only by the request; the window starts while the page is being read.
  addWindow(db, 'w', 'fresh-a', base + 3 * MIN, base + 4 * MIN);
  clock.now = base + 2 * MIN;
  p.hooks['a fresh'] = () => { clock.now = base + 3 * MIN; };
  p.service.requestPoll('a', ['FRESH_TO_JIRA']);
  await p.run();
  assert.equal(p.calls.length, 2);
  assert.equal(p.queuedFor('a'), 0, 'the page is dropped');
  assert.deepEqual(saved(), before);
  delete p.hooks['a fresh'];

  clock.now = base + 4 * MIN;
  await p.run();
  assert.equal(p.calls.length, 3, 'the request is still there');
  assert.equal(p.args.get('a fresh')![2], p.args.get('a fresh')![1], 'the same window is read from the old checkpoint');
  assert.equal(p.queuedFor('a'), 1);
  assert.notDeepEqual(saved(), before);
});

test('a Poll Now request accepted before a window runs after it; a closed operating schedule still holds the rule then', async t => {
  const db = world(t, { pollingIntervalSeconds: 3600 });
  const base = Date.now();
  const clock = { now: base };
  const p = polling(db, clock);
  await p.run();
  assert.equal(p.calls.length, 4);
  addWindow(db, 'w', 'jira-a', base + MIN, base + 2 * MIN);
  p.service.requestPoll('a', ['JIRA_TO_FRESH']);
  clock.now = base + MIN;
  await p.run();
  assert.equal(p.calls.length, 4, 'held');
  clock.now = base + 2 * MIN;
  await p.run();
  assert.deepEqual(p.calls.slice(4), ['a jira'], 'only the request: nothing is due yet');

  // Outside its operating days after a later window.
  const today = new Date(base + 3 * HOUR).getUTCDay();
  db.saveIntegration(rule('a', { pollingIntervalSeconds: 3600, workingDays: [(today + 3) % 7] }));
  addWindow(db, 'w2', 'jira-a', base + 2 * HOUR, base + 3 * HOUR);
  clock.now = base + 3 * HOUR;
  p.calls.length = 0;
  await p.run();
  assert.deepEqual(p.calls, ['b jira', 'b fresh']);
});

// --- Historical migration ---

test('a migration of a held rule cannot start, resume or retry, a running one waits, and dry runs and other rules go on', async t => {
  const db = world(t);
  const clock = { now: Date.now() };
  const listings: string[] = [];
  const synced: string[] = [];
  const hooks: { sync?: (key: string) => void; list?: () => void; slice?: () => Promise<void> } = {};
  const fail = new Set(['P-1']);
  const engine = {
    getClients: (integrationId: string) => ({
      jiraConnectionId: `jira-${integrationId}`, freshConnectionId: `fresh-${integrationId}`,
      jiraClient: { searchIssues: async (_jql: string, _start: number, _size: number, fields: string[]) => {
        if (fields.join() !== 'updated') return { total: 2, issues: [], isLast: true };
        listings.push(integrationId);
        hooks.list?.();
        return { total: 2, issues: [{ key: 'P-1' }, { key: 'P-2' }], isLast: true };
      } },
      freshClient: { filterTickets: async () => ({ tickets: [], total: 0 }) }
    }),
    handleJiraEvent: async (event: any) => {
      const key = event.issue.key;
      synced.push(`${event.integrationId} ${key}`);
      hooks.sync?.(key);
      if (fail.has(key)) throw Object.assign(new Error('HTTP 400'), { response: { status: 400, headers: {} } });
      return true;
    }
  };
  const migration = new MigrationEngine(db, engine as any, new RateLimitPause(), { isPaused: id => isHeldForMaintenance(db, id, clock.now) });
  (migration as any).sleep = async (ms: number) => { if (ms === 1000) await hooks.slice?.(); };
  const settle = () => Promise.all((migration as any).activeTasks.values());
  const start = async (integrationId = 'a') => (await migration.startMigration({ integrationId, direction: 'JIRA_TO_FRESH' })).id;
  const status = (id: string) => db.getMigrationTask(id)!.status;
  const f = await api(t, db, { migrationEngine: migration, now: clock.now });
  const tasks = async () => new Map(((await f.send('GET', '/api/migration/tasks')).json().tasks as any[]).map(task => [task.id, task]));

  const retryable = await start();
  await settle();
  fail.clear();
  hooks.sync = () => { migration.pauseMigration(resumable); };
  const resumable = await start();
  await settle();
  delete hooks.sync;
  assert.deepEqual([status(retryable), status(resumable)], ['COMPLETED', 'PAUSED']);

  const from = clock.now - MIN;
  addWindow(db, 'w', 'jira-a', from, from + HOUR);
  const [listed, items] = [listings.length, synced.length];
  const refused = (error: unknown) => {
    assert.ok(error instanceof MigrationError, String(error));
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /^The maintenance window for Jira connection "Jira a" holds sync until .*: Upgrade\. End the window or wait for its end before starting a migration$/);
    return true;
  };
  await assert.rejects(start(), refused);
  assert.throws(() => migration.resumeMigration(resumable), refused);
  assert.throws(() => migration.resumeMigration(retryable, { retryFailed: true }), refused);
  assert.deepEqual([listings.length, synced.length, status(retryable), status(resumable)], [listed, items, 'COMPLETED', 'PAUSED']);
  assert.equal((await migration.dryRun({ integrationId: 'a', direction: 'JIRA_TO_FRESH' })).total, 2);
  await start('b');
  await settle();
  assert.deepEqual(synced.slice(items), ['b P-1', 'b P-2']);

  // Running when the window starts: the task waits before its next call.
  db.closeMaintenanceWindow('w', iso(clock.now));
  synced.length = 0;
  listings.length = 0;
  hooks.list = () => { addWindow(db, 'w2', 'fresh-a', from, from + HOUR); };
  db.createMigrationTask({ id: 'reconcile', integrationId: 'a', kind: 'RECONCILE', direction: 'BIDIRECTIONAL', status: 'RUNNING',
    totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0, errors: [] } as any);
  raw(db).prepare("UPDATE migration_tasks SET status = 'CANCELLED' WHERE id = 'reconcile'").run();
  const slices: string[] = [];
  let during: Map<string, any> | undefined;
  let running = '';
  hooks.slice = async () => {
    slices.push(status(running));
    if (slices.length < 3) return;
    raw(db).prepare("UPDATE migration_tasks SET status = 'RUNNING' WHERE id = 'reconcile'").run();
    during = await tasks();
    assert.deepEqual(synced, [], 'no item while held');
    clock.now = from + HOUR;
  };
  running = await start();
  await settle();
  assert.deepEqual(slices, ['RUNNING', 'RUNNING', 'RUNNING']);
  assert.deepEqual(during!.get(running).maintenance, { detail: maintenanceHoldOf(db, 'a', from)!.detail, until: iso(from + HOUR) });
  assert.equal(during!.get('reconcile').status, 'RUNNING');
  assert.ok(!('maintenance' in during!.get('reconcile')), 'a link reconcile does not wait');
  assert.ok(!('maintenance' in during!.get(retryable)), 'a finished task waits for nothing');
  assert.deepEqual([listings, synced, status(running)], [['a'], ['a P-1', 'a P-2'], 'COMPLETED']);
});

// --- Restart ---

test('a window needs no timer: after a restart it is in effect, over, or still waiting for its operator', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-windows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync.db');
  let db = new AppDatabase(file);
  addWorld(db);
  addWindow(db, 'auto', 'jira-a', NOW, NOW + HOUR);
  addWindow(db, 'manual', 'jira-b', NOW, NOW + HOUR, 'MANUAL');
  const reopen = () => { db.close(); db = new AppDatabase(file); };
  const at = (ms: number) => ({ held: [...heldRuleIds(db, ms)].sort(), states: readMaintenance(db, ms).windows.map(window => window.id).sort() });
  try {
    reopen();
    assert.deepEqual(at(NOW + 30 * MIN), { held: ['a', 'b'], states: ['auto', 'manual'] });
    reopen();
    assert.deepEqual(at(NOW + HOUR), { held: ['b'], states: ['manual'] });
    assert.deepEqual(maintenanceWindows(db, NOW + HOUR).map(window => [window.id, window.state]), [['manual', 'AWAITING_RESUME']]);
  } finally { db.close(); }
});

// --- Health, Inbox and metrics ---

/** Both rules completed every direction long ago; each polled direction is stale unless something holds it. */
function completedLongAgo(db: AppDatabase, at: number): void {
  for (const id of ['a', 'b']) for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    db.getOrCreatePollingState(id, direction, iso(at - HOUR));
    db.completePollingCycle(id, direction, 'c', iso(at), iso(at + MIN), false);
  }
}

test('health and the Inbox leave the held rule out, report the other, and count waits from the end of the window', t => {
  const db = world(t, { pollingIntervalSeconds: 120 });
  const backups = new BackupService(db);
  completedLongAgo(db, NOW - 2 * HOUR);
  db.failPollingCycle('a', 'JIRA_TO_FRESH', 'boom', iso(NOW + HOUR));
  const due = (id: string, rule: string, ageSeconds: number, now: number) => db.pushQueueJob({ id, type: 'POLL_SYNC',
    payload: { integrationId: rule }, maxAttempts: 5, scheduledAt: iso(now - ageSeconds * 1000) });
  const at = (now: number) => {
    const report = buildHealthReport(db, backups, undefined, now);
    const details = inboxDetails(db, report, now);
    const summary = inboxSummary(db, report, now);
    const stalePolling = [...new Set(details.items.polling.map(item => item.integrationId))];
    assert.equal(summary.counts.polling, details.items.polling.length);
    const { oldestDueAgeSeconds, overdueSeconds } = report.queue;
    const waiting = overdueSeconds === null ? [] : [`The oldest due queue job has been waiting ${overdueSeconds}s`];
    assert.deepEqual(report.problems.filter(problem => problem.area === 'queue').map(problem => problem.message), waiting);
    assert.deepEqual(details.items.system.filter(item => item.kind === 'QUEUE_STALE').map(item => item.message), waiting);
    return { report, stalePolling, queue: [oldestDueAgeSeconds, overdueSeconds],
      pollingProblems: report.problems.filter(problem => problem.area === 'polling').map(problem => /"Rule (\w)"/.exec(problem.message)![1]) };
  };
  due('old-a', 'a', 5000, NOW);
  due('new-b', 'b', 100, NOW);
  const free = at(NOW);
  assert.deepEqual([free.queue, free.pollingProblems.sort()], [[5000, 5000], ['a', 'a', 'a', 'b', 'b']]);

  addWindow(db, 'w', 'jira-a', NOW - 3 * HOUR, NOW + MIN);
  addWindow(db, 'upcoming', 'jira-b', NOW + 2 * HOUR, NOW + 3 * HOUR);
  const held = at(NOW);
  assert.deepEqual(held.report.maintenanceWindows.map(window => [window.id, window.state, window.rules.map(r => r.id)]), [['w', 'ACTIVE', ['a']]]);
  assert.deepEqual(held.report.maintenance, { paused: false, since: null, resumedAt: null }, 'the manual pause only');
  assert.deepEqual(held.report.polling.map(row => [row.integrationId, row.coverage === 'PAUSED', row.stale]).sort(),
    [['a', true, false], ['a', true, false], ['b', false, true], ['b', false, true]]);
  assert.deepEqual([held.queue, held.pollingProblems, held.stalePolling], [[100, null], ['b', 'b'], ['b']]);
  due('old-b', 'b', 1000, NOW);
  assert.deepEqual(at(NOW).queue, [1000, 1000], 'the other rule is still watched');

  // After the end only the held rule's jobs and directions have the grace.
  db.failPollingCycle('a', 'JIRA_TO_FRESH', '', iso(NOW + HOUR));
  const end = NOW + MIN;
  assert.deepEqual(at(end + 60_000).queue, [5120, 1120], 'the queue of the other rule stays overdue, and the message gives its wait');
  raw(db).prepare("DELETE FROM queue_jobs WHERE integration_id = 'b'").run();
  const resumed = at(end + 60_000);
  assert.deepEqual([resumed.report.maintenanceWindows, resumed.queue, resumed.pollingProblems, resumed.stalePolling],
    [[], [5120, null], ['b', 'b'], ['b']]);
  const late = at(end + 901_000);
  assert.deepEqual([late.queue[1], late.pollingProblems.sort(), late.stalePolling.sort()], [5961, ['a', 'a', 'b', 'b'], ['a', 'b']]);
});

test('metrics: paused only when every rule is held, held rules inactive, and the last end of a pause or window', t => {
  const db = world(t);
  const backups = new BackupService(db);
  const metrics = (now: number) => {
    const text = renderMetrics(db, backups, {}, now);
    const value = (name: string) => Number(new RegExp(`^${name.replace(/[{}]/g, '\\$&')} (\\S+)$`, 'm').exec(text)![1]);
    return { paused: value('sync_hub_maintenance_paused'), a: value('sync_hub_integration_active{integration_id="a"}'),
      b: value('sync_hub_integration_active{integration_id="b"}'), resumed: value('sync_hub_maintenance_resumed_timestamp_seconds'),
      age: value('sync_hub_queue_oldest_due_job_age_seconds') };
  };
  const seconds = (ms: number) => ms / 1000;
  db.pushQueueJob({ id: 'a', type: 'POLL_SYNC', payload: { integrationId: 'a' }, maxAttempts: 5, scheduledAt: iso(NOW - 500_000) });
  db.pushQueueJob({ id: 'b', type: 'POLL_SYNC', payload: { integrationId: 'b' }, maxAttempts: 5, scheduledAt: iso(NOW - 100_000) });
  assert.deepEqual(metrics(NOW), { paused: 0, a: 1, b: 1, resumed: 0, age: 500 });

  addWindow(db, 'cancelled', null, NOW + HOUR, NOW + 2 * HOUR);
  db.closeMaintenanceWindow('cancelled', iso(NOW));
  assert.equal(metrics(NOW + 3 * HOUR).resumed, 0, 'a window cancelled before its start held nothing');

  addWindow(db, 'one', 'jira-a', NOW - MIN, NOW + 10 * MIN);
  assert.deepEqual(metrics(NOW), { paused: 0, a: 0, b: 1, resumed: 0, age: 100 });
  addWindow(db, 'all', null, NOW - MIN, NOW + HOUR, 'MANUAL');
  assert.deepEqual(metrics(NOW), { paused: 1, a: 0, b: 0, resumed: 0, age: 500 });
  db.closeMaintenanceWindow('all', iso(NOW + MIN));
  assert.deepEqual([metrics(NOW + 2 * MIN).paused, metrics(NOW + 2 * MIN).resumed], [0, seconds(NOW + MIN)], 'ended by an operator');
  assert.equal(metrics(NOW + 10 * MIN).resumed, seconds(NOW + 10 * MIN), 'ended by itself');
  setMaintenancePaused(db, true, new Date(NOW + 11 * MIN));
  setMaintenancePaused(db, false, new Date(NOW + 12 * MIN));
  assert.equal(metrics(NOW + 13 * MIN).resumed, seconds(NOW + 12 * MIN), 'the later pause');
  // A cancelled window moves neither the timestamp nor the grace of the queue.
  const health = () => buildHealthReport(db, backups, undefined, NOW + 30 * MIN).queue.overdueSeconds;
  const stale = health();
  addWindow(db, 'cancelled-later', null, NOW + 40 * MIN, NOW + 50 * MIN);
  db.closeMaintenanceWindow('cancelled-later', iso(NOW + 29 * MIN));
  assert.deepEqual([stale, health(), metrics(NOW + 60 * MIN).resumed], [2300, 2300, seconds(NOW + 12 * MIN)]);
});

test('metrics: the windows past their planned end that wait for an operator are counted, of one connection too', t => {
  const db = world(t);
  const waiting = (now: number) => /^sync_hub_maintenance_windows_awaiting_resume (\S+)$/m.exec(renderMetrics(db, new BackupService(db), {}, now))?.[1];
  assert.equal(waiting(NOW), '0');
  addWindow(db, 'auto', 'jira-a', NOW, NOW + HOUR);
  addWindow(db, 'one', 'jira-a', NOW, NOW + HOUR, 'MANUAL');
  addWindow(db, 'all', null, NOW, NOW + 2 * HOUR, 'MANUAL');
  assert.deepEqual([NOW - 1, NOW, NOW + HOUR - 1, NOW + HOUR, NOW + 2 * HOUR].map(waiting), ['0', '0', '0', '1', '2']);
  setMaintenancePaused(db, true, new Date(NOW));
  assert.equal(waiting(NOW + HOUR), '1', 'the manual pause hides none');
  db.closeMaintenanceWindow('one', iso(NOW + HOUR));
  assert.equal(waiting(NOW + HOUR + 1), '0', 'resumed by an operator');
});

test('deleting a connection deletes its windows and no other, as the dialog says', t => {
  const db = world(t);
  addWindow(db, 'one', 'jira-a', NOW + HOUR, NOW + 2 * HOUR);
  addWindow(db, 'other', 'jira-b', NOW + HOUR, NOW + 2 * HOUR);
  addWindow(db, 'all', null, NOW + HOUR, NOW + 2 * HOUR);
  db.deleteIntegration('a');
  assert.deepEqual(db.deleteConnection('jira-a'), { status: 'removed' });
  assert.deepEqual(db.listOpenMaintenanceWindows(iso(NOW)).map(window => window.id).sort(), ['all', 'other']);
});

// --- Queue listing ---

test('the Queue page explains a window hold with its end, and its MAINTENANCE filter agrees', async t => {
  const db = world(t);
  db.saveIntegration(rule('h', { jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-b', workingHoursFrom: '08:00', workingHoursTo: '12:30' }));
  db.saveIntegration(rule('x', { jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-b' }));
  raw(db).prepare("UPDATE integrations SET field_mappings = '[' WHERE id = 'x'").run();
  const f = await api(t, db);
  for (const id of ['a', 'b', 'h', 'x']) {
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: id, direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5,
      scheduledAt: '2000-01-01T00:00:00.000Z' });
  }
  const list = async (query = '') => {
    const jobs = (await f.send('GET', `/api/queue?status=PENDING${query}`)).json().jobs as QueueListJob[];
    return new Map(jobs.map(job => [job.id, job.wait!]));
  };
  const ids = async (query: string) => [...(await list(query)).keys()].sort();
  const heldIds = async () => [...await list()].filter(([, wait]) => wait.holds.some(hold => hold.kind === 'MAINTENANCE')).map(([id]) => id).sort();
  assert.deepEqual([await heldIds(), await ids('&hold=MAINTENANCE')], [[], []]);

  addWindow(db, 'w', 'jira-a', NOW, NOW + HOUR);
  const end = iso(NOW + HOUR);
  const detail = 'The maintenance window for Jira connection "Jira a" holds sync until Monday 2027-01-11 13:00 UTC (UTC+00:00): Upgrade';
  const hold = { kind: 'MAINTENANCE', until: end, detail, fix: 'SETTINGS' };
  const waits = await list();
  assert.deepEqual(waits.get('a'), { holds: [hold], ready: false, notBefore: end, nextWindow: false });
  assert.deepEqual(waits.get('x')!.holds.find(item => item.kind === 'MAINTENANCE'), hold, 'a rule that cannot be read');
  // Open now, closed when the window ends: the next working window.
  assert.deepEqual(waits.get('h'), { holds: [hold], ready: false, notBefore: '2027-01-12T08:00:00.000Z', nextWindow: true });
  assert.deepEqual([waits.get('b')!.holds, waits.get('b')!.ready], [[], true]);
  assert.deepEqual([await heldIds(), await ids('&hold=MAINTENANCE'), await ids('&hold=READY')], [['a', 'h', 'x'], ['a', 'h', 'x'], ['b']]);

  // A shorter window of every rule beside it: the end stays the connection's, also for the rule that cannot be read.
  addWindow(db, 'all', null, NOW, NOW + 30 * MIN);
  const both = await list();
  for (const id of ['a', 'x']) assert.equal(both.get(id)!.holds.find(item => item.kind === 'MAINTENANCE')!.until, end, id);
  assert.equal(both.get('b')!.holds[0]!.until, iso(NOW + 30 * MIN));
  db.closeMaintenanceWindow('all', iso(NOW));

  addWindow(db, 'w', 'jira-a', NOW, NOW + HOUR, 'MANUAL');
  const manual = (await list()).get('a')!;
  assert.deepEqual([manual.holds[0]!.until, manual.notBefore, manual.ready], [null, null, false]);
  assert.match(manual.holds[0]!.detail!, /then waits for an operator to resume sync: Upgrade$/);
});

// --- Accepted and refused requests ---

test('an accepted request says what its job waits for; a manual link with artifacts and Poll Now are refused', async t => {
  const db = world(t);
  const calls: string[] = [];
  const answer = (name: string, value: unknown) => async () => { calls.push(name); return value; };
  const engine = new SyncEngine(db, new AlertService(db));
  engine.getClients = ((id: string) => ({
    jiraConnectionId: `jira-${id}`, freshConnectionId: `fresh-${id}`,
    jiraClient: { getIssue: answer('jira.getIssue', { id: '101', key: 'P-9', fields: { summary: 'Printer', description: null,
      status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, project: { key: 'P' },
      issuetype: { name: 'Task', subtask: false }, attachment: [], subtasks: [], updated: iso(NOW) } }), getComments: answer('jira.getComments', []),
      createRemoteLink: answer('jira.createRemoteLink', undefined), addComment: answer('jira.addComment', { id: 'c' }), updateIssue: answer('jira.updateIssue', undefined) },
    freshClient: { getTicket: answer('fresh.getTicket', { id: 9, subject: 'Printer', description: '<p>Help</p>', status: 2, priority: 2, custom_fields: {},
      attachments: [], updated_at: iso(NOW), deleted: false }), getConversations: answer('fresh.getConversations', []), getTasks: answer('fresh.getTasks', []),
      updateTicket: answer('fresh.updateTicket', {}), addNote: answer('fresh.addNote', { id: 1 }), getTicketUrl: () => 'https://a.freshservice.com/t/9' }
  })) as unknown as SyncEngine['getClients'];
  const polls: string[] = [];
  const pollingService = { accepting: true, requestPoll: (id: string) => { polls.push(id); return { coalesced: false, running: false }; } };
  const f = await api(t, db, { syncEngine: engine, pollingService: pollingService as any });
  for (const id of ['a', 'b']) {
    db.saveSyncLink({ id: `link-${id}`, integrationId: id, jiraConnectionId: `jira-${id}`, freshConnectionId: `fresh-${id}`,
      jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 1, lastSyncedAt: iso(NOW) } as any);
    db.pushQueueJob({ id: `failed-${id}`, type: 'MANUAL_SYNC', payload: { integrationId: id, jiraKey: 'P-5' }, maxAttempts: 3 });
  }
  const failAgain = () => raw(db).prepare("UPDATE queue_jobs SET status = 'FAILED' WHERE id LIKE 'failed-%'").run();
  const requests = (id: string) => [
    ['manual sync', () => f.send('POST', '/api/sync/manual', { integrationId: id, jiraKey: 'P-2' }), 200],
    ['rule resync', () => f.send('POST', `/api/integrations/${id}/resync`), 202],
    ['pair resync', () => f.send('POST', `/api/integrations/${id}/links/link-${id}/resync`), 202],
    ['job retry', () => f.send('POST', `/api/queue/failed-${id}/retry`), 200]
  ] as const;
  const answers = async (id: string) => {
    failAgain();
    const bodies: Array<[string, unknown]> = [];
    for (const [name, request, code] of requests(id)) {
      const res = await request();
      assert.equal(res.statusCode, code, `${id} ${name} ${res.body}`);
      bodies.push([name, res.json().maintenance]);
    }
    return bodies;
  };
  const nothing = [['manual sync', undefined], ['rule resync', undefined], ['pair resync', undefined], ['job retry', undefined]];
  assert.deepEqual(await answers('a'), nothing);
  assert.equal((await f.send('POST', '/api/integrations/a/poll')).statusCode, 202);

  addWindow(db, 'w', 'jira-a', NOW, NOW + HOUR);
  const hold = { detail: 'The maintenance window for Jira connection "Jira a" holds sync until Monday 2027-01-11 13:00 UTC (UTC+00:00): Upgrade', until: iso(NOW + HOUR) };
  const before = count(db, 'queue_jobs');
  assert.deepEqual(await answers('a'), [['manual sync', hold], ['rule resync', hold], ['pair resync', hold], ['job retry', hold]]);
  assert.ok(count(db, 'queue_jobs') > before, 'the jobs are queued');
  assert.equal(db.getQueueJob('failed-a')!.status, 'PENDING');
  assert.deepEqual(await answers('b'), nothing);
  failAgain();
  assert.deepEqual((await f.send('POST', '/api/queue/retry-all')).json(), { requeued: 2, skipped: 0, held: 1 }, 'one of the two waits');
  db.closeMaintenanceWindow('w', iso(NOW));
  failAgain();
  assert.deepEqual((await f.send('POST', '/api/queue/retry-all')).json(), { requeued: 2, skipped: 0 });
  raw(db).prepare('UPDATE maintenance_windows SET closed_at = NULL').run();

  calls.length = 0;
  const link = (id: string, over: Record<string, unknown> = {}) =>
    f.send('POST', `/api/integrations/${id}/links`, { jiraKey: 'P-9', freshTicketId: 9, ...over });
  const artifacts = await link('a');
  assert.equal(artifacts.statusCode, 409);
  assert.deepEqual(artifacts.json(), { error: `${hold.detail}. Wait for its end, or link without pairing artifacts (they are written to Jira and Freshworks at once)` });
  assert.deepEqual(calls, []);
  const without = await link('a', { pairingArtifacts: false, initialDirection: 'JIRA_TO_FRESH' });
  assert.equal(without.statusCode, 201, without.body);
  assert.deepEqual(without.json().maintenance, hold);
  assert.ok(without.json().jobId);
  const other = await link('b');
  assert.equal(other.statusCode, 201, other.body);
  assert.ok(!('maintenance' in other.json()));
  assert.ok(calls.some(name => ['jira.addComment', 'jira.createRemoteLink'].includes(name)), 'the other rule writes its artifacts');

  const refusedPoll = await f.send('POST', '/api/integrations/a/poll');
  assert.equal(refusedPoll.statusCode, 409);
  assert.deepEqual(refusedPoll.json(), { error: `${hold.detail}. End the window or wait for its end before polling`, maintenance: hold });
  assert.equal((await f.send('POST', '/api/integrations/b/poll')).statusCode, 202);
  assert.deepEqual(polls, ['a', 'b']);
});

// --- Admin audit ---

test('create, update and end are audited with their summaries, preview is not, and the reason is never in a row', async t => {
  const db = world(t);
  const f = await api(t, db);
  const reason = 'SECRET-REASON-TEXT';
  assert.equal((await f.preview({ reason })).statusCode, 200);
  const window = await f.create({ reason });
  assert.equal((await f.preview({ id: window.id, reason })).statusCode, 200);
  assert.equal((await f.update(window.id, { reason: `${reason} 2`, end: local(NOW + 2 * HOUR) })).statusCode, 200);
  assert.equal((await f.end(window.id)).statusCode, 200);
  assert.equal((await f.send('POST', WINDOWS, body({ reason, end: local(NOW) }))).statusCode, 400);

  const entries = ((await f.send('GET', '/api/audit/admin')).json().entries as any[]).reverse();
  const plan = { connectionId: 'jira-a', startsAt: iso(NOW), endsAt: iso(NOW + HOUR), timezone: 'UTC', resumeMode: 'AUTO' };
  const edited = { ...plan, endsAt: iso(NOW + 2 * HOUR) };
  assert.deepEqual(entries.map(e => [e.action, e.resourceType, e.resourceId, e.outcome, e.summary]), [
    ['maintenance_window.create', 'maintenance_window', window.id, 201, plan],
    ['maintenance_window.update', 'maintenance_window', window.id, 200, { ...edited, changed: ['endsAt', 'reason'] }],
    ['maintenance_window.end', 'maintenance_window', window.id, 200, { ...edited, result: 'ENDED' }],
    ['maintenance_window.create', 'maintenance_window', null, 400, null]
  ]);
  assert.ok(!JSON.stringify(raw(db).prepare('SELECT * FROM admin_audit_logs').all()).includes(reason));
});

// --- Connections, metadata check, routing check, traces ---

test('saving a connection keeps its windows; deleting a connection that no rule uses removes them', async t => {
  const db = world(t);
  jiraSite(db, 'jira-unused', 'Jira unused', 'unused');
  const f = await api(t, db);
  addWindow(db, 'mine', 'jira-unused', NOW, NOW + HOUR);
  addWindow(db, 'all', null, NOW, NOW + HOUR);
  addWindow(db, 'used', 'jira-a', NOW, NOW + HOUR);
  const ids = () => raw(db).prepare('SELECT id FROM maintenance_windows ORDER BY id').all().map((row: any) => row.id);
  db.saveConnection({ ...db.getConnection('jira-unused')!, name: 'Renamed' });
  assert.deepEqual(ids(), ['all', 'mine', 'used']);
  assert.equal((await f.send('DELETE', '/api/connections/jira-a')).statusCode, 409);
  assert.deepEqual(ids(), ['all', 'mine', 'used']);
  assert.equal((await f.send('DELETE', '/api/connections/jira-unused')).statusCode, 200);
  assert.deepEqual(ids(), ['all', 'used']);
});

test('the automatic settings check skips a held rule and takes another', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  for (const side of ['a', 'b']) {
    addJiraConnection(db, { id: `jira-${side}`, config: { baseUrl: `https://jira-${side}.example.invalid` } });
    addFreshConnection(db, { id: `fresh-${side}`, config: { domain: `fresh-${side}.example.invalid` } });
    db.saveIntegration(bareRule({ id: side, jiraConnectionId: `jira-${side}`, freshConnectionId: `fresh-${side}` }));
  }
  const clock = { now: NOW };
  const client = (answers: World) => ({ diagnosticRead: (url: string, params: Record<string, any> = {}, signal?: AbortSignal) => answerFrom(answers, url, params, signal) });
  const syncEngine = { jiraClientFor: () => client(jiraWorld()), freshClientFor: () => client(freshserviceWorld()) };
  const service = () => new MetadataCheckService({ db, syncEngine, now: () => clock.now,
    rateLimitPause: new RateLimitPause(() => clock.now, async () => {}),
    isPaused: (id?: string) => isHeldForMaintenance(db, id, clock.now) } as unknown as MetadataCheckServiceDeps);
  const [first, second] = db.listIntegrations().rules.map(item => item.id);
  addWindow(db, 'all', null, NOW, NOW + HOUR);
  assert.equal(await service().runDue(), null);
  db.closeMaintenanceWindow('all', iso(NOW));
  addWindow(db, 'one', `jira-${first}`, NOW, NOW + HOUR);
  const checks = service();
  assert.equal(await checks.runDue(), second);
  assert.equal(await checks.runDue(), null);
  clock.now = NOW + HOUR;
  assert.equal(await checks.runDue(), first);
});

test('the routing check names the window as a blocker of the held rule only', async t => {
  const db = world(t);
  // Both read the Jira issue on site `a`; only rule `a` uses the Freshworks connection of the window.
  db.saveIntegration(rule('b', { jiraConnectionId: 'jira-a', freshConnectionId: 'fresh-b' }));
  const engine = new SyncEngine(db);
  t.mock.method(engine, 'jiraClientFor', () => ({
    getIssue: async () => ({ id: '10', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 's', description: null,
      status: { name: 'Open' }, priority: { name: 'High' }, assignee: null, labels: [] } }),
    matchIssueJqls: async (_id: string, jqls: string[]) => jqls.map(() => true)
  }) as any);
  const check = async () => {
    const result = await checkRouting({ db, syncEngine: engine, now: new Date(NOW) }, { jiraKey: 'P-1', connectionId: 'jira-a' });
    return { paused: result.maintenancePaused, hold: result.maintenance?.until, blockers: Object.fromEntries(result.rules.map(item => [item.integrationId, item.blockers])) };
  };
  assert.deepEqual(await check(), { paused: false, hold: undefined, blockers: { a: [], b: [] } });
  addWindow(db, 'w', 'fresh-a', NOW, NOW + HOUR);
  assert.deepEqual(await check(), { paused: false, hold: undefined,
    blockers: { a: ['The maintenance window for Freshworks connection "Fresh a" holds sync until Monday 2027-01-11 13:00 UTC (UTC+00:00): Upgrade'], b: [] } });
  const blocked = (await check()).blockers.a;
  addWindow(db, 'every', null, NOW, NOW + MIN);
  assert.deepEqual(await check(), { paused: true, hold: iso(NOW + MIN), blockers: { a: blocked, b: [] } }, 'the window of its connection holds rule a longer');
});

test('the record context of a trace file names the windows in effect', t => {
  const db = world(t);
  const context = () => readRecordContext(db, { records: ['P-1'] }, { syncEngine: new SyncEngine(db), now: NOW })!;
  addWindow(db, 'upcoming', 'jira-b', NOW + HOUR, NOW + 2 * HOUR);
  assert.deepEqual(context().maintenance, { paused: false, since: null, windows: [] });
  assert.doesNotMatch(renderRecordContext(context()), /maintenance window/);
  addWindow(db, 'w', 'jira-a', NOW, NOW + HOUR, 'AUTO', 'Upgrade\nsecond line');
  const windows = context().maintenance.windows;
  assert.equal(windows.length, 1);
  assert.match(windows[0]!, /^The maintenance window for Jira connection "Jira a" holds sync until /);
  assert.match(renderRecordContext(context()), /^# maintenance window in effect: The maintenance window for Jira connection "Jira a" .*: Upgrade second line$/m);
});
