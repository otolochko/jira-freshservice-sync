import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { TraceStore } from '../db/traceStore.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { withLogRun } from '../db/logRun.js';
import { exportTraces, renderTraceHeader } from '../services/trace/traceExport.js';
import type { FinishedTrace } from '../services/trace/traceContext.js';
import type { IntegrationRule, TraceDetail, TracePage, TraceRetentionConfig, TraceSummary } from '../types/index.js';
import { TEST_FRESH_CONFIG, TEST_JIRA_CONFIG, saveConnectedIntegration } from './helpers/connections.js';

/** The debug trace routes of the management API (GET /api/traces…, trace retention, traceCount of the runs page). */

const TOKEN = 'traces-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const H = 3600_000;

const RULE: IntegrationRule = {
  id: 'r1', name: 'Trace rule', enabled: false, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  jiraProjectKey: 'SD', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
  createdAt: '', updatedAt: ''
};

let seq = 0;
/** A finished trace as a session hands it over; `lines` become its body. */
function trace(patch: Partial<FinishedTrace> = {}, lines: unknown[] = [{ seq: 1, t: Date.now(), level: 'INFO', msg: 'hello' }]): FinishedTrace {
  const body = JSON.stringify(lines);
  return {
    id: crypto.randomUUID(), kind: 'RUN', runId: null, attempt: null, jobAttempt: null, integrationId: null, direction: null,
    triggerSource: null, jiraKey: null, freshId: null, ruleVersion: null, outcome: 'SUCCESS', reason: null, failed: false,
    startedAt: Date.now() - H + ++seq, durationMs: 10, lineCount: lines.length, droppedLines: 0, rawBytes: body.length,
    body, records: [], recordsTruncated: false, coalescible: true, ...patch
  };
}

const ENV_NAMES = ['MANAGEMENT_API_TOKEN', 'ALLOW_INSECURE_LOCAL', 'TRACE_RETENTION_HOURS', 'TRACE_FAILED_RETENTION_DAYS', 'TRACE_MAX_MB'];

async function fixture(t: TestContext, options: { store?: TraceStore | null } = {}) {
  const prior = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  for (const name of ENV_NAMES.slice(2)) delete process.env[name];
  const store = options.store === undefined ? TraceStore.memory() : options.store;
  const db = new AppDatabase(':memory:');
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), ...(store ? { traceStore: store } : {}) });
  await app.ready();
  t.after(async () => {
    await app.close();
    store?.close();
    db.close();
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const get = (url: string) => app.inject({ url: `/api${url}`, headers: admin });
  return { app, db, store, get, raw: (db as any).db as Database.Database };
}

const idsOf = (page: TracePage) => page.traces.map(item => item.id);

test('every trace route needs the management token', async t => {
  const f = await fixture(t);
  for (const [method, url] of [['GET', '/api/traces'], ['GET', '/api/traces/export'], ['GET', '/api/traces/x'], ['GET', '/api/traces/x/download'],
    ['GET', '/api/settings/trace-retention'], ['POST', '/api/settings/trace-retention']] as const) {
    assert.equal((await f.app.inject({ method, url })).statusCode, 401, `${method} ${url}`);
  }
});

test('GET /api/traces filters, normalises the record and pages by cursor', async t => {
  const f = await fixture(t);
  const store = f.store!;
  saveConnectedIntegration(f.db, RULE);
  const a = trace({ kind: 'RUN', runId: 'run-a', integrationId: 'r1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshId: 123, records: ['SD-1', '#123'] });
  const b = trace({ kind: 'POLL', integrationId: 'r1', direction: 'FRESH_TO_JIRA', outcome: 'EMPTY' });
  const c = trace({ kind: 'RUN', runId: 'run-c', integrationId: 'gone', outcome: 'FAILED', failed: true, records: ['SD-2', '#7'] });
  for (const item of [a, b, c]) store.write(item);

  const all = (await f.get('/traces')).json() as TracePage;
  assert.deepEqual(idsOf(all), [c.id, b.id, a.id]);
  assert.equal(all.nextCursor, null);
  const named = Object.fromEntries(all.traces.map(item => [item.id, item.integrationName]));
  assert.deepEqual(named, { [a.id]: 'Trace rule', [b.id]: 'Trace rule', [c.id]: null });

  const idsFor = async (query: string) => idsOf((await f.get(`/traces?${query}`)).json());
  assert.deepEqual(await idsFor('kind=POLL'), [b.id]);
  assert.deepEqual(await idsFor('integrationId=r1'), [b.id, a.id]);
  assert.deepEqual(await idsFor('direction=FRESH_TO_JIRA'), [b.id]);
  assert.deepEqual(await idsFor('failed=true'), [c.id]);
  assert.deepEqual(await idsFor('runId=run-a'), [a.id]);
  // Digits, #digits and a Jira key are record references; blank filters are absent.
  for (const record of ['123', '%23123', '%20%23123%20', '000123']) assert.deepEqual(await idsFor(`record=${record}`), [a.id], record);
  assert.deepEqual(await idsFor('record=SD-2'), [c.id]);
  assert.deepEqual(await idsFor('record=sd-2'), [c.id], 'a Jira key is upper-cased like the Activity logs search');
  assert.deepEqual(await idsFor('record=%2399'), []);
  assert.deepEqual(await idsFor('record=&kind=&failed='), [c.id, b.id, a.id]);
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(await idsFor(`from=${day}&to=${day}`), [c.id, b.id, a.id]);
  assert.deepEqual(await idsFor('to=2001-01-01'), []);

  const first = (await f.get('/traces?limit=2')).json() as TracePage;
  assert.deepEqual(idsOf(first), [c.id, b.id]);
  assert.ok(first.nextCursor);
  const second = (await f.get(`/traces?limit=2&cursor=${first.nextCursor}`)).json() as TracePage;
  assert.deepEqual(idsOf(second), [a.id]);
  assert.equal(second.nextCursor, null);
});

test('GET /api/traces rejects an invalid query', async t => {
  const f = await fixture(t);
  for (const query of ['kind=OTHER', 'direction=SIDEWAYS', 'failed=false', 'failed=1', 'limit=0', 'limit=201', 'cursor=abc', 'cursor=-1', 'bogus=1',
    'from=nope', 'to=2026-02-30', 'from=2026-03-02&to=2026-03-01', 'from=2026-03-01T00:00:00Z&to=2026-03-01T00:00:00Z', `record=${'x'.repeat(201)}`, `runId=${'x'.repeat(101)}`]) {
    assert.equal((await f.get(`/traces?${query}`)).statusCode, 400, query);
  }
  assert.equal((await f.get('/traces/export?format=csv')).statusCode, 400);
  assert.equal((await f.get('/traces/export?from=nope')).statusCode, 400);
});

test('GET /api/traces/:id returns the trace with its lines, or 404', async t => {
  const f = await fixture(t);
  saveConnectedIntegration(f.db, RULE);
  const item = trace({ integrationId: 'r1', jiraKey: 'SD-1' }, [{ seq: 1, t: 1, level: 'INFO', msg: 'one' }, { seq: 2, t: 2, level: 'WARN', msg: 'two', data: { a: 1 } }]);
  f.store!.write(item);
  const response = await f.get(`/traces/${item.id}`);
  assert.equal(response.statusCode, 200);
  const detail = response.json() as TraceDetail;
  assert.equal(detail.trace.id, item.id);
  assert.equal(detail.trace.integrationName, 'Trace rule');
  assert.deepEqual(detail.lines.map(line => line.msg), ['one', 'two']);
  assert.equal((await f.get('/traces/missing')).statusCode, 404);
  assert.equal((await f.get('/traces/missing/download')).statusCode, 404);
});

test('GET /api/traces/:id/download renders the file with the rule revision and a connection allowlist', async t => {
  const f = await fixture(t);
  saveConnectedIntegration(f.db, RULE);
  const item = trace({
    kind: 'RUN', runId: 'run-1', attempt: 2, jobAttempt: 3, integrationId: 'r1', direction: 'JIRA_TO_FRESH', triggerSource: 'POLLING', jiraKey: 'SD-1', freshId: 55,
    ruleVersion: 1, outcome: 'RETRY', reason: 'Jira said\nno', failed: true, startedAt: Date.now() + 5_000, durationMs: 1420
  }, [{ seq: 1, t: Date.parse('2026-12-20T10:00:00.000Z'), level: 'INFO', msg: 'first\r\nsecond' },
    { seq: 2, t: Date.parse('2026-12-20T10:00:01.000Z'), level: 'ERROR', msg: 'boom', data: { status: 500, body: 'x' } }]);
  f.store!.write(item);

  const response = await f.get(`/traces/${item.id}/download`);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(response.headers['content-disposition'], `attachment; filename="sync-trace-${item.id.slice(0, 8)}.log"`);
  assert.equal(response.headers['cache-control'], 'no-store');
  const text = response.body;
  const fileLines = text.split('\n');
  assert.match(fileLines[0], /^# Sync Hub debug traces — Sync Hub \S+ \((?:no build|.+)\), exported \d{4}-\d\d-\d\dT/);
  assert.equal(fileLines[1], `# filter: id=${item.id}`);
  const header = fileLines.find(line => line.startsWith('===='))!;
  assert.equal(header, `==== TRACE ${item.id} | RUN POLLING | rule Trace rule (r1) | JIRA_TO_FRESH | SD-1 → #55 | attempt 2 (queue 3) | ${new Date(item.startedAt).toISOString()} | 1420 ms | RETRY: Jira said no`);
  assert.ok(text.includes('[INFO] 2026-12-20T10:00:00.000Z - [run-1#2] first\\nsecond\n'));
  assert.ok(text.includes('[ERROR] 2026-12-20T10:00:01.000Z - [run-1#2] boom\n\t(JSON) {"status":500,"body":"x"}\n'));
  assert.ok(text.endsWith('# end: 1 traces; outcomes: RETRY=1\n'));
  // Rule revision 1 was recorded before the trace started: its snapshot is shown, with the rule's connections.
  assert.ok(text.includes('# ---- rule Trace rule (r1) revision 1\n# {'));
  assert.ok(text.includes('"jiraProjectKey":"SD"'));
  const connections = fileLines.filter(line => line.startsWith('# connection '));
  assert.equal(connections.length, 2);
  assert.ok(connections.some(line => line.includes('| jira | jira | https://test.atlassian.net | apiGateway=false | serviceAccountId=jira-bot')));
  assert.ok(connections.some(line => line.includes('| fresh | freshservice | test.freshservice.com | apiGateway=false | serviceAgentId=77')));
  // Credentials never reach the file.
  for (const secret of [TEST_JIRA_CONFIG.apiToken, TEST_FRESH_CONFIG.apiKey, TEST_JIRA_CONFIG.email]) assert.ok(!text.includes(secret), secret);
});

test('a rule revision recorded after the trace started is not shown', async t => {
  const f = await fixture(t);
  saveConnectedIntegration(f.db, RULE);
  const item = trace({ integrationId: 'r1', ruleVersion: 1, startedAt: Date.now() - 2 * H });
  const noVersion = trace({ integrationId: 'r1', ruleVersion: null });
  const missing = trace({ integrationId: 'r1', ruleVersion: 9 });
  for (const entry of [item, noVersion, missing]) f.store!.write(entry);
  const text = (await f.get(`/traces/${item.id}/download`)).body;
  assert.ok(text.includes('# ---- rule r1 revision 1: not shown (recorded after the trace; the database may have been restored)\n'));
  assert.ok(!text.includes('"jiraProjectKey"'));
  const none = (await f.get(`/traces/${noVersion.id}/download`)).body;
  assert.ok(none.includes('# ---- rule Trace rule (r1)\n'));
  assert.ok((await f.get(`/traces/${missing.id}/download`)).body.includes('# ---- rule r1 revision 9: not shown (no such revision)\n'));
});

test('an unreadable connection is listed with its fixed reason only', async t => {
  const f = await fixture(t);
  const ids = saveConnectedIntegration(f.db, RULE);
  f.raw.prepare('UPDATE connections SET config = ? WHERE id = ?').run('enc:v1:not-readable-secret-text', ids.freshConnectionId);
  const item = trace({ integrationId: 'r1' });
  f.store!.write(item);
  const text = (await f.get(`/traces/${item.id}/download`)).body;
  const line = text.split('\n').find(entry => entry.startsWith(`# connection ${ids.freshConnectionId}`));
  assert.ok(line, text);
  assert.match(line!, /\| unreadable: Freshworks connection ".*" \(.*\) cannot be read: /);
  assert.ok(!text.includes('not-readable-secret-text'));
});

test('GET /api/traces/export streams every matching trace across pages, with a footer', async t => {
  const f = await fixture(t);
  saveConnectedIntegration(f.db, RULE);
  const written: string[] = [];
  for (let i = 0; i < 230; i++) {
    const item = trace({ integrationId: 'r1', outcome: i % 10 === 0 ? 'FAILED' : 'SUCCESS', failed: i % 10 === 0, jiraKey: `SD-${i}` });
    f.store!.write(item);
    written.push(item.id);
  }
  f.store!.write(trace({ integrationId: 'other', outcome: 'NO_CHANGE' }));

  const response = await f.get('/traces/export?integrationId=r1');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(String(response.headers['content-disposition']), /^attachment; filename="sync-traces-\d{8}T\d{6}Z\.log"$/);
  assert.equal(response.headers['cache-control'], 'no-store');
  const text = response.body;
  assert.ok(text.includes('# filter: integrationId=r1\n'));
  const headers = text.split('\n').filter(line => line.startsWith('==== TRACE '));
  assert.equal(headers.length, 230);
  // Newest first, like the list; every id exactly once.
  assert.deepEqual(headers.map(line => line.split(' ')[2]), [...written].reverse());
  assert.ok(text.endsWith('# end: 230 traces; outcomes: SUCCESS=207, FAILED=23\n'));
  assert.ok(!text.includes('# truncated'));

  const all = await f.get('/traces/export');
  assert.ok(all.body.endsWith('# end: 231 traces; outcomes: SUCCESS=207, FAILED=23, NO_CHANGE=1\n'));
  assert.ok(all.body.includes('# filter: none\n'));
});

test('an export stops at its caps and says so in the footer', async t => {
  const f = await fixture(t);
  const small: TraceSummary[] = [];
  for (let i = 0; i < 12; i++) {
    const item = trace({ jiraKey: `SD-${i}` });
    f.store!.write(item);
    small.push({ id: item.id } as TraceSummary);
  }
  const collect = async (options: { maxTraces?: number; maxRawBytes?: number }) => {
    let text = '';
    for await (const chunk of exportTraces(f.db, f.store!, {}, { version: '1.0.0', build: null, filter: {} }, options)) text += chunk;
    return text;
  };
  const byCount = await collect({ maxTraces: 5 });
  assert.equal(byCount.split('\n').filter(line => line.startsWith('==== TRACE ')).length, 5);
  assert.match(byCount, /# truncated: stopped after 5 traces[^\n]*\n# end: 5 traces; outcomes: SUCCESS=5\n$/);
  assert.ok(byCount.startsWith('# Sync Hub debug traces — Sync Hub 1.0.0 (no build), exported '));

  const rawBytes = (f.store!.list({}, { limit: 1 }).traces[0]).rawBytes;
  const byBytes = await collect({ maxRawBytes: rawBytes * 3 });
  assert.equal(byBytes.split('\n').filter(line => line.startsWith('==== TRACE ')).length, 3);
  assert.match(byBytes, /# truncated: stopped after 3 traces[^\n]*\n# end: 3 traces/);

  // Exactly at the cap is complete, not truncated.
  const exact = await collect({ maxTraces: 12 });
  assert.ok(!exact.includes('# truncated'));
  assert.ok(exact.endsWith('# end: 12 traces; outcomes: SUCCESS=12\n'));
});

test('a deferral that repeated is one trace header with its repeat count', () => {
  const header = renderTraceHeader({
    id: 'abc', kind: 'RUN', runId: 'r', attempt: null, jobAttempt: null, integrationId: null, direction: null, triggerSource: null, jiraKey: null,
    freshId: null, ruleVersion: null, outcome: 'DEFERRED', reason: 'schedule', failed: false, repeatCount: 14, lastAt: null, startedAt: '2026-12-20T10:00:00.000Z',
    durationMs: null, lineCount: 0, droppedLines: 0, rawBytes: 0, storedBytes: 0, recordsTruncated: false
  });
  assert.equal(header, '==== TRACE abc | RUN - | rule - (-) | - | - → #- | attempt - (queue -) | 2026-12-20T10:00:00.000Z | - ms | DEFERRED: schedule | ×14 repeats');
});

test('GET and POST /api/settings/trace-retention', async t => {
  const f = await fixture(t);
  const purges: unknown[] = [];
  f.store!.purge = async config => { purges.push(config); return { expired: 0, evicted: 0 }; };

  const initial = (await f.get('/settings/trace-retention')).json() as TraceRetentionConfig & { status: { enabled: boolean; traceCount: number } };
  assert.deepEqual([initial.traceHours, initial.failedTraceDays, initial.maxMb], [24, 7, 1024]);
  assert.deepEqual(initial.sources, { traceHours: 'default', failedTraceDays: 'default', maxMb: 'default' });
  assert.equal(initial.status.enabled, true);
  assert.equal(initial.status.traceCount, 0);

  const bad = [{}, { traceHours: 24, failedTraceDays: 7 }, { traceHours: 0, failedTraceDays: 7, maxMb: 1024 }, { traceHours: 169, failedTraceDays: 7, maxMb: 1024 },
    { traceHours: 24, failedTraceDays: 0, maxMb: 1024 }, { traceHours: 24, failedTraceDays: 31, maxMb: 1024 }, { traceHours: 24, failedTraceDays: 7, maxMb: 99 },
    { traceHours: 24, failedTraceDays: 7, maxMb: 102401 }, { traceHours: 1.5, failedTraceDays: 7, maxMb: 1024 }, { traceHours: '24', failedTraceDays: 7, maxMb: 1024 }];
  for (const payload of bad) {
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/trace-retention', headers: admin, payload })).statusCode, 400, JSON.stringify(payload));
  }
  assert.equal(purges.length, 0);
  assert.equal(f.db.getSetting('trace_retention'), null);

  const saved = await f.app.inject({ method: 'POST', url: '/api/settings/trace-retention', headers: admin, payload: { traceHours: 48, failedTraceDays: 14, maxMb: 2048 } });
  assert.equal(saved.statusCode, 200);
  const body = saved.json() as { success: boolean } & TraceRetentionConfig;
  assert.equal(body.success, true);
  assert.deepEqual([body.traceHours, body.failedTraceDays, body.maxMb], [48, 14, 2048]);
  assert.deepEqual(body.sources, { traceHours: 'settings', failedTraceDays: 'settings', maxMb: 'settings' });
  assert.deepEqual(f.db.getSetting('trace_retention'), { traceHours: 48, failedTraceDays: 14, maxMb: 2048 });
  assert.deepEqual(purges, [{ traceHours: 48, failedTraceDays: 14, maxMb: 2048 }]);
  const again = (await f.get('/settings/trace-retention')).json() as TraceRetentionConfig;
  assert.deepEqual([again.traceHours, again.failedTraceDays, again.maxMb], [48, 14, 2048]);

  const audit = f.raw.prepare("SELECT action, resource_type, diff_summary, outcome FROM admin_audit_logs WHERE action LIKE 'settings.trace_retention%' ORDER BY rowid").all() as
    Array<{ action: string; resource_type: string; diff_summary: string | null; outcome: number }>;
  // The refused saves are audited with their status, the accepted one with its allowlisted values.
  assert.equal(audit.length, bad.length + 1);
  const last = audit[audit.length - 1];
  assert.deepEqual([last.action, last.resource_type, last.outcome], ['settings.trace_retention.update', 'settings', 200]);
  assert.deepEqual(JSON.parse(last.diff_summary!), { traceHours: 48, failedTraceDays: 14, maxMb: 2048 });
});

test('trace retention without a trace store reports no status and saves the setting', async t => {
  const f = await fixture(t, { store: null });
  const initial = (await f.get('/settings/trace-retention')).json() as { status: unknown; traceHours: number };
  assert.equal(initial.status, null);
  assert.equal(initial.traceHours, 24);
  const saved = await f.app.inject({ method: 'POST', url: '/api/settings/trace-retention', headers: admin, payload: { traceHours: 2, failedTraceDays: 3, maxMb: 100 } });
  assert.equal(saved.statusCode, 200);
  assert.equal(f.db.getSetting<{ traceHours: number }>('trace_retention')!.traceHours, 2);
});

test('GET /api/logs/runs adds traceCount when the trace store is on', async t => {
  const f = await fixture(t);
  for (const run of ['run-with', 'run-without']) {
    await withLogRun({ runId: run }, async () => {
      f.db.addLog({ id: crypto.randomUUID(), triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'updated' });
    });
  }
  f.store!.write(trace({ runId: 'run-with' }));
  f.store!.write(trace({ runId: 'run-with', attempt: 2 }));
  const runs = ((await f.get('/logs/runs')).json() as { runs: Array<{ runId: string; traceCount?: number }> }).runs;
  assert.deepEqual(Object.fromEntries(runs.map(run => [run.runId, run.traceCount])), { 'run-with': 2, 'run-without': 0 });
  const one = ((await f.get('/logs/runs?runId=run-with')).json() as { runs: Array<{ traceCount?: number }> }).runs;
  assert.equal(one[0].traceCount, 2);
});

test('without a trace store the list is empty, the rest is 404 and runs carry no traceCount', async t => {
  const f = await fixture(t, { store: null });
  await withLogRun({ runId: 'run-x' }, async () => {
    f.db.addLog({ id: crypto.randomUUID(), triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'updated' });
  });
  assert.deepEqual((await f.get('/traces')).json(), { traces: [], nextCursor: null });
  assert.equal((await f.get('/traces/abc')).statusCode, 404);
  assert.equal((await f.get('/traces/abc/download')).statusCode, 404);
  assert.equal((await f.get('/traces/export')).statusCode, 404);
  const runs = ((await f.get('/logs/runs')).json() as { runs: Array<Record<string, unknown>> }).runs;
  assert.equal(runs.length, 1);
  assert.equal('traceCount' in runs[0], false);
});

test('a disabled trace store behaves like no store', async t => {
  const dir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'api-traces-'));
  // A file that cannot be created (the directory is a file) gives a disabled store.
  const store = TraceStore.open(`${dir}/missing-dir/nested/sync.db`);
  const f = await fixture(t, { store });
  assert.equal(store.enabled, false);
  assert.deepEqual((await f.get('/traces')).json(), { traces: [], nextCursor: null });
  assert.equal((await f.get('/traces/abc')).statusCode, 404);
  const status = ((await f.get('/settings/trace-retention')).json() as { status: { enabled: boolean } }).status;
  assert.equal(status.enabled, false);
});

test('the download and the export sanitize the rule snapshot and old trace bodies, not only new lines', async t => {
  const f = await fixture(t);
  // A template with a signed URL: rule snapshots hold no credentials, but their free text may hold a capability URL.
  saveConnectedIntegration(f.db, { ...RULE, commentHeaderTemplates: { freshNote: 'See https://cdn.example/img?return=https://x.example/a?token=SNAPSHOT-SECRET-1' } });
  // A body as a store written before a redaction rule would hold it (written raw, bypassing the session's sanitizer).
  const item = trace({ integrationId: 'r1', ruleVersion: 1, startedAt: Date.now() + 5_000 },
    [{ seq: 1, t: 1, level: 'DEBUG', msg: 'GET https://site.test/?id=123;token=BODY-SECRET-2', data: { header: 'Authorization: Basic dXNlcjpwYXNz' } }]);
  f.store!.write(item);
  const download = (await f.get(`/traces/${item.id}/download`)).body;
  const exported = (await f.get('/traces/export?integrationId=r1')).body;
  const detail = (await f.get(`/traces/${item.id}`)).body;
  for (const [name, text] of [['download', download], ['export', exported], ['detail', detail]] as const) {
    for (const secret of ['SNAPSHOT-SECRET-1', 'BODY-SECRET-2', 'dXNlcjpwYXNz']) assert.ok(!text.includes(secret), `${name} holds ${secret}`);
  }
  assert.ok(download.includes('token=[redacted]'), 'the redaction is visible where the value was');
});
