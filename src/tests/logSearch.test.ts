import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase, LOG_SCAN_BUDGET, type LogRunFilters } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { csvCell } from '../services/http/csv.js';
import { exportLogs, LOG_EXPORT_MAX_RUNS } from '../services/http/logExport.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import { withLogRun } from '../db/logRun.js';
import type { IntegrationRule } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const TOKEN = 'log-search-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const raw = (db: AppDatabase) => (db as any).db;
let seq = 0;

interface Spec { run: string; jiraKey?: string; freshId?: number; integrationId?: string; triggerSource?: string; direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  status?: string; message?: string; error?: string; at?: string }

/** Writes one entry (optionally back-dated) into the run `spec.run`. */
async function put(db: AppDatabase, spec: Spec): Promise<void> {
  const id = `e-${++seq}`;
  await withLogRun({ runId: spec.run, direction: spec.direction }, async () => {
    db.addLog({ id, integrationId: spec.integrationId, jiraKey: spec.jiraKey, freshId: spec.freshId,
      triggerSource: (spec.triggerSource ?? 'POLLING') as any, action: 'UPDATE_TICKET', status: (spec.status ?? 'SUCCESS') as any,
      message: spec.message ?? 'updated', error: spec.error });
  });
  if (spec.at) raw(db).prepare('UPDATE sync_logs SET created_at = ? WHERE id = ?').run(spec.at, id);
}

const ids = (runs: Array<{ runId: string }>) => runs.map(run => run.runId);
const search = (db: AppDatabase, filters: LogRunFilters, extra: { limit?: number; offset?: number; cursor?: number } = {}) =>
  db.searchLogRuns({ limit: 50, filters, ...extra });

test('q: exact Jira key (case-insensitive) and Freshworks id with or without #', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  await put(db, { run: 'a', jiraKey: 'ABC-1', freshId: 123 });
  await put(db, { run: 'b', jiraKey: 'ABC-12', freshId: 1234 });
  await put(db, { run: 'c', jiraKey: 'XYZ-1', freshId: 9 });
  assert.deepEqual(ids(search(db, { q: 'abc-1' }).runs), ['a']);
  assert.deepEqual(ids(search(db, { q: 'ABC-12' }).runs), ['b']);
  assert.deepEqual(ids(search(db, { q: '#123' }).runs), ['a']);
  assert.deepEqual(ids(search(db, { q: '123' }).runs), ['a']);
  assert.deepEqual(ids(search(db, { q: '9' }).runs), ['c']);
});

test('q: free text matches message, error, key and id substrings; wildcards are literal', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  await put(db, { run: 'm', message: 'Ticket Updated fine' });
  await put(db, { run: 'e', status: 'FAILED', message: 'x', error: 'HTTP 500 gateway' });
  await put(db, { run: 'pct', message: '100% done' });
  await put(db, { run: 'under', message: 'a_b' });
  await put(db, { run: 'plain', message: 'axb' });
  await put(db, { run: 'bs', message: 'path C:\\temp' });
  await put(db, { run: 'k', jiraKey: 'ABC-77', message: 'k' });
  assert.deepEqual(ids(search(db, { q: 'ticket updated' }).runs), ['m']);
  assert.deepEqual(ids(search(db, { q: 'GATEWAY' }).runs), ['e']);
  assert.deepEqual(ids(search(db, { q: '100%' }).runs), ['pct']);
  assert.deepEqual(ids(search(db, { q: '%' }).runs), ['pct']);
  assert.deepEqual(ids(search(db, { q: 'a_b' }).runs), ['under']);
  assert.deepEqual(ids(search(db, { q: '\\temp' }).runs), ['bs']);
  assert.deepEqual(ids(search(db, { q: 'abc-' }).runs), ['k']);
});

test('entry filters, status combined with q, and a run matched by an older entry lists all its entries', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  await put(db, { run: 'r1', integrationId: 'i1', triggerSource: 'MANUAL', direction: 'JIRA_TO_FRESH', message: 'needle', at: '2026-01-10 10:00:00' });
  await put(db, { run: 'r1', integrationId: 'i1', triggerSource: 'MANUAL', direction: 'JIRA_TO_FRESH', message: 'later', at: '2026-01-10 11:00:00' });
  await put(db, { run: 'r2', integrationId: 'i2', triggerSource: 'POLLING', direction: 'FRESH_TO_JIRA', message: 'needle', status: 'FAILED', at: '2026-01-12 10:00:00' });
  await put(db, { run: 'r3', integrationId: 'i2', triggerSource: 'POLLING', direction: 'FRESH_TO_JIRA', message: 'other', at: '2026-01-14 10:00:00' });
  assert.deepEqual(ids(search(db, { integrationId: 'i2' }).runs), ['r3', 'r2']);
  assert.deepEqual(ids(search(db, { triggerSource: 'MANUAL' }).runs), ['r1']);
  assert.deepEqual(ids(search(db, { direction: 'FRESH_TO_JIRA' }).runs), ['r3', 'r2']);
  assert.deepEqual(ids(search(db, { from: '2026-01-11 00:00:00' }).runs), ['r3', 'r2']);
  assert.deepEqual(ids(search(db, { to: '2026-01-12 10:00:00' }).runs), ['r1']);
  assert.deepEqual(ids(search(db, { from: '2026-01-10 10:30:00', to: '2026-01-13 00:00:00' }).runs), ['r2', 'r1']);
  assert.deepEqual(ids(search(db, { from: '2027-01-01 00:00:00' }).runs), []);
  assert.deepEqual(ids(search(db, { to: '2025-01-01 00:00:00' }).runs), []);
  assert.deepEqual(ids(search(db, { q: 'needle', status: 'FAILED' }).runs), ['r2']);
  assert.deepEqual(ids(search(db, { q: 'needle', status: 'SUCCESS' }).runs), ['r1']);
  const [r1] = search(db, { q: 'needle', integrationId: 'i1' }).runs;
  assert.equal(r1.entries.length, 2);
  // Only the entry that matches the date window is needed for the run to be listed; the run keeps both entries.
  assert.equal(search(db, { to: '2026-01-10 10:30:00' }).runs[0].entries.length, 2);
});

test('cursor paging lists every matching run exactly once, including runs that straddle the cursor', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  for (let i = 0; i < 12; i++) await put(db, { run: `r${i}`, message: 'hit', status: i % 3 === 0 ? 'FAILED' : 'SUCCESS' });
  // r3 has an old and a new matching entry: it is first seen at its newest one.
  await put(db, { run: 'r3', message: 'hit again' });
  await put(db, { run: 'r5', message: 'hit again' });
  for (const [filters, expected] of [
    [{ q: 'hit' }, 12], [{ q: 'hit', status: 'FAILED' as const }, 3], [{}, 12]] as Array<[LogRunFilters, number]>) {
    const listed: string[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 20; page++) {
      const result = search(db, filters, { limit: 3, cursor });
      listed.push(...ids(result.runs));
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
    }
    assert.equal(listed.length, expected);
    assert.equal(new Set(listed).size, expected);
    assert.deepEqual(listed.slice(0, 2), filters.status ? ['r9', 'r6'] : ['r5', 'r3']);
  }
});

test('index mode pages by cursor too', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  for (let i = 0; i < 7; i++) await put(db, { run: `k${i}`, jiraKey: 'ABC-1' });
  await put(db, { run: 'k2', jiraKey: 'ABC-1' });
  const listed: string[] = [];
  let cursor: number | undefined;
  do {
    const result = search(db, { q: 'abc-1' }, { limit: 2, cursor });
    listed.push(...ids(result.runs));
    cursor = result.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(listed, ['k2', 'k6', 'k5', 'k4', 'k3', 'k1', 'k0']);
});

test('a spent scan budget returns a cursor with fewer runs, and continuing finds the rest', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  await put(db, { run: 'old', message: 'needle' });
  for (let i = 0; i < 40; i++) await put(db, { run: `f${i}`, message: 'filler' });
  const first = db.searchLogRuns({ limit: 5, filters: { q: 'needle' }, scanBudget: 10, scanWindow: 5 });
  assert.deepEqual(ids(first.runs), []);
  assert.notEqual(first.nextCursor, null);
  let cursor = first.nextCursor!;
  let found: string[] = [];
  for (let i = 0; i < 20 && found.length === 0; i++) {
    const next = db.searchLogRuns({ limit: 5, cursor, filters: { q: 'needle' }, scanBudget: 10, scanWindow: 5 });
    found = ids(next.runs);
    if (next.nextCursor === null) break;
    cursor = next.nextCursor;
  }
  assert.deepEqual(found, ['old']);
  assert.ok(LOG_SCAN_BUDGET >= 100_000);
});

test('legacy offset and getLogRuns keep working', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  for (let i = 0; i < 5; i++) await put(db, { run: `r${i}` });
  assert.deepEqual(ids(search(db, {}, { limit: 2, offset: 1 }).runs), ['r3', 'r2']);
  assert.deepEqual(ids(db.getLogRuns(2, 3)), ['r1', 'r0']);
  assert.equal(search(db, {}, { limit: 5 }).nextCursor, null);
});

test('csvCell quotes, escapes formulas and leaves plain values alone', () => {
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(undefined), '');
  assert.equal(csvCell(42), '42');
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
  assert.equal(csvCell('a\rb'), '"a\rb"');
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) assert.equal(csvCell(`${lead}x`).replace(/"/g, ''), `'${lead}x`);
  assert.equal(csvCell('=1,2'), '"\'=1,2"');
});

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db), syncEngine: {} as SyncEngine });
  await app.ready();
  const get = (url: string, headers: Record<string, string> = admin) => app.inject({ method: 'GET', url, headers });
  return {
    app, db, get,
    async close() {
      await app.close(); db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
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

test('GET /api/logs/runs validates the query and accepts blank params', async t => {
  const f = await fixture(); t.after(() => f.close());
  for (const query of ['from=nope', 'to=2026-02-30', 'from=2026-03-02&to=2026-03-01', 'from=2026-03-01&to=2026-03-01T00:00:00Z',
    'offset=1&cursor=5', 'bogus=1', 'status=OTHER', 'limit=0', 'cursor=0', 'direction=SIDEWAYS',
    // Impossible datetimes that Date.parse would roll over to a real instant.
    'to=2026-02-30T00:00:00Z', 'from=2026-04-31T10:00', 'from=2026-03-01T24:00:00Z', 'from=2026-03-01T10:60Z',
    'from=2026-03-01T10:00:60Z', 'from=2026-03-01T10:00%2B24:00', 'from=2026-03-01T10:00%2B02:60']) {
    const response = await f.get(`/api/logs/runs?${query}`);
    assert.equal(response.statusCode, 400, query);
    assert.deepEqual(response.json(), { error: 'Invalid log query' });
  }
  const blank = await f.get('/api/logs/runs?q=&integrationId=&status=&triggerSource=&direction=&from=&to=&cursor=&offset=');
  assert.equal(blank.statusCode, 200);
  assert.deepEqual(blank.json(), { runs: [], nextCursor: null });
  assert.equal((await f.get('/api/logs/runs?from=2026-03-01&to=2026-03-01')).statusCode, 200);
  for (const query of ['from=2028-02-29T23:59:59Z', 'to=2026-03-01T10:00%2B02:00', 'from=2026-03-01T10:00:59.999']) {
    assert.equal((await f.get(`/api/logs/runs?${query}`)).statusCode, 200, query);
  }

  // A far-future To is open-ended, not a bound that sorts below every created_at ('+010000-…').
  f.db.addLog({ id: 'far-future', triggerSource: 'MANUAL', action: 'UPDATE_ISSUE', status: 'SUCCESS', message: 'kept' });
  for (const query of ['to=9999-12-31', 'from=2026-01-01&to=9999-12-31', 'to=9999-12-31T23:59:59.5Z']) {
    const response = await f.get(`/api/logs/runs?${query}`);
    assert.equal(response.statusCode, 200, query);
    assert.ok(response.json().runs.some((r: { runId: string }) => r.runId === 'far-future'), query);
  }
});

test('GET /api/logs/runs adds the rule name and record URLs, with nulls for missing or corrupt rules', async t => {
  const f = await fixture(); t.after(() => f.close());
  addJiraConnection(f.db, { id: 'jira-1' });
  addFreshConnection(f.db, { id: 'fresh-1' });
  f.db.saveIntegration(rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  f.db.saveIntegration(rule('bad', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  raw(f.db).prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{', 'bad');
  await put(f.db, { run: 'ok', integrationId: 'r1', jiraKey: 'SD-5', freshId: 42 });
  await put(f.db, { run: 'gone', integrationId: 'deleted', jiraKey: 'SD-6', freshId: 43 });
  await put(f.db, { run: 'corrupt', integrationId: 'bad', jiraKey: 'SD-7', freshId: 44 });
  await put(f.db, { run: 'none', jiraKey: 'SD-8' });
  const { runs, nextCursor } = (await f.get('/api/logs/runs')).json();
  assert.equal(nextCursor, null);
  const by = Object.fromEntries(runs.map((run: any) => [run.runId, run]));
  assert.equal(by.ok.integrationName, 'Rule r1');
  assert.equal(by.ok.jiraUrl, 'https://test.atlassian.net/browse/SD-5');
  assert.match(by.ok.freshUrl, /^https:\/\/test\.freshservice\.com\/.*42/);
  for (const key of ['gone', 'corrupt', 'none']) assert.deepEqual([by[key].integrationName, by[key].jiraUrl, by[key].freshUrl], [null, null, null], key);
  const single = (await f.get('/api/logs/runs?runId=ok')).json();
  assert.equal(single.runs[0].jiraUrl, 'https://test.atlassian.net/browse/SD-5');
  assert.equal(single.nextCursor, null);
  assert.deepEqual((await f.get('/api/logs/runs?runId=missing')).json(), { runs: [], nextCursor: null });
});

test('GET /api/logs/runs pages with nextCursor and filters by date', async t => {
  const f = await fixture(); t.after(() => f.close());
  await put(f.db, { run: 'a', at: '2026-03-01 23:59:59' });
  await put(f.db, { run: 'b', at: '2026-03-02 00:00:00' });
  await put(f.db, { run: 'c', at: '2026-03-02 12:00:00' });
  const first = (await f.get('/api/logs/runs?limit=1')).json();
  assert.deepEqual([ids(first.runs), first.nextCursor !== null], [['c'], true]);
  const second = (await f.get(`/api/logs/runs?limit=5&cursor=${first.nextCursor}`)).json();
  assert.deepEqual([ids(second.runs), second.nextCursor], [['b', 'a'], null]);
  assert.deepEqual(ids((await f.get('/api/logs/runs?from=2026-03-02&to=2026-03-02')).json().runs), ['c', 'b']);
  assert.deepEqual(ids((await f.get('/api/logs/runs?to=2026-03-01')).json().runs), ['a']);
  assert.deepEqual(ids((await f.get('/api/logs/runs?from=2026-03-02T12:00:00Z')).json().runs), ['c']);
  assert.deepEqual(ids((await f.get('/api/logs/runs?to=2026-03-02T00:00:00')).json().runs), ['a']);
});

test('GET /api/logs/export streams CSV with a BOM, CRLF, escaping and one row per entry', async t => {
  const f = await fixture(); t.after(() => f.close());
  addJiraConnection(f.db, { id: 'jira-1' });
  addFreshConnection(f.db, { id: 'fresh-1' });
  f.db.saveIntegration(rule('r1', { name: 'Rule, "one"', jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  await put(f.db, { run: 'x', integrationId: 'r1', jiraKey: 'SD-5', freshId: 42, direction: 'JIRA_TO_FRESH', message: '=HYPERLINK("http://evil")' });
  await put(f.db, { run: 'x', integrationId: 'r1', jiraKey: 'SD-5', freshId: 42, direction: 'JIRA_TO_FRESH', status: 'FAILED', message: 'line1\nline2', error: 'boom, bad' });
  await put(f.db, { run: 'y', jiraKey: 'SD-9', message: 'other' });
  const response = await f.get('/api/logs/export?format=csv');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'text/csv; charset=utf-8');
  assert.match(String(response.headers['content-disposition']), /^attachment; filename="sync-logs-\d{8}T\d{6}Z\.csv"$/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(response.body.startsWith('\uFEFFrunId,runStatus,attempt,createdAt,integrationId,integrationName,direction,triggerSource,action,status,jiraKey,freshId,jiraUrl,freshUrl,message,error\r\n'));
  const body = response.body.slice(1);
  assert.ok(body.includes('"\'=HYPERLINK(""http://evil"")"'), body);
  assert.ok(body.includes('"line1\nline2","boom, bad"\r\n'));
  assert.ok(body.includes('"Rule, ""one"""'));
  assert.ok(body.includes('https://test.atlassian.net/browse/SD-5'));
  assert.equal(body.split('\r\n').filter(line => line.startsWith('x,') || line.startsWith('y,')).length, 3);
  assert.ok(body.indexOf('y,SUCCESS') < body.indexOf('x,FAILED'), body);

  const filtered = (await f.get('/api/logs/export?format=csv&q=SD-9')).body;
  assert.ok(filtered.includes('SD-9') && !filtered.includes('SD-5'));
});

test('GET /api/logs/export JSON parses, reports filters and truncated, and respects filters', async t => {
  const f = await fixture(); t.after(() => f.close());
  await put(f.db, { run: 'x', jiraKey: 'SD-5', message: 'one' });
  await put(f.db, { run: 'y', jiraKey: 'SD-9', message: 'two' });
  const response = await f.get('/api/logs/export?format=json&q=sd-9&to=2099-01-01');
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  assert.match(String(response.headers['content-disposition']), /\.json"$/);
  const body = response.json();
  assert.equal(body.truncated, false);
  assert.deepEqual(ids(body.runs), ['y']);
  assert.equal(body.filters.q, 'sd-9');
  assert.equal(body.filters.to, '2099-01-02 00:00:00'.replace('01-02', '01-02'));
  assert.match(body.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok('jiraUrl' in body.runs[0]);
  assert.equal((await f.get('/api/logs/export?format=json')).json().runs.length, 2);
});

test('the export cap marks the body truncated', async t => {
  const db = new AppDatabase(':memory:'); t.after(() => db.close());
  for (let i = 0; i < 5; i++) await put(db, { run: `r${i}` });
  let text = '';
  for await (const chunk of exportLogs(db, 'json', {}, 3)) text += chunk;
  const body = JSON.parse(text);
  assert.equal(body.runs.length, 3);
  assert.equal(body.truncated, true);
  assert.equal(LOG_EXPORT_MAX_RUNS, 10_000);
});

test('GET /api/logs/export validates the query and requires the management token', async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.equal((await f.get('/api/logs/export?format=csv', {})).statusCode, 401);
  assert.equal((await f.get('/api/logs/export?format=csv', { authorization: 'Bearer wrong' })).statusCode, 401);
  for (const query of ['', 'format=xml', 'format=csv&limit=5', 'format=csv&cursor=1', 'format=csv&from=bad', 'format=csv&from=2026-05-02&to=2026-05-01']) {
    assert.equal((await f.get(`/api/logs/export?${query}`)).statusCode, 400, query);
  }
});

test('GET /api/queue jobs carry record URLs', async t => {
  const f = await fixture(); t.after(() => f.close());
  addJiraConnection(f.db, { id: 'jira-1' });
  addFreshConnection(f.db, { id: 'fresh-1' });
  f.db.saveIntegration(rule('r1', { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' }));
  f.db.pushQueueJob({ id: 'j1', type: 'RESYNC_LINK', payload: { integrationId: 'r1', linkId: 'l', jiraKey: 'SD-5', freshTicketId: 42 }, maxAttempts: 1 });
  f.db.pushQueueJob({ id: 'j2', type: 'MANUAL_SYNC', payload: { jiraKey: 'SD-6' }, maxAttempts: 1 });
  f.db.pushQueueJob({ id: 'j3', type: 'MANUAL_SYNC', payload: { integrationId: 'r1' }, maxAttempts: 1 });
  f.db.pushQueueJob({ id: 'j4', type: 'POLL_SYNC', payload: { integrationId: 'r1', direction: 'FRESH_TO_JIRA', freshTicketId: 7 }, maxAttempts: 1 });
  const { jobs } = (await f.get('/api/queue?status=PENDING')).json();
  const by = Object.fromEntries(jobs.map((job: any) => [job.id, job]));
  assert.equal(by.j1.jiraUrl, 'https://test.atlassian.net/browse/SD-5');
  assert.match(by.j1.freshUrl, /42/);
  assert.deepEqual([by.j2.jiraUrl, by.j2.freshUrl], [null, null]);
  // The rule id is returned (the Queue page's error hints open it), with the direction and record ids the payload names
  // (the diagnostic summary); the payload itself is not.
  assert.equal(by.j1.integrationId, 'r1');
  assert.ok(!('integrationId' in by.j2) && !('payload' in by.j1) && !('linkId' in by.j1));
  const record = (id: string) => [by[id].direction, by[id].jiraKey, by[id].freshTicketId];
  assert.deepEqual(record('j1'), [null, 'SD-5', 42]);
  assert.deepEqual(record('j2'), [null, 'SD-6', null]);
  assert.deepEqual(record('j3'), [null, null, null]);
  assert.deepEqual(record('j4'), ['FRESH_TO_JIRA', null, 7]);
});
