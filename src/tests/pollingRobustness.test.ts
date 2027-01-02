import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { PollingService } from '../services/polling/pollingService.js';
import { AppDatabase } from '../db/database.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { MAX_RATE_LIMIT_PAUSE_SEC, RateLimitPause } from '../services/queue/rateLimitPause.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { BackupService } from '../db/backup.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails } from '../services/health/inbox.js';
import type { IntegrationRule } from '../types/index.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const rule = (id: string) => ({ id, enabled: true, direction: 'JIRA_TO_FRESH', jiraProjectKey: id, jiraIssueType: 'Task', subtaskSync: { enabled: false } });
function fixture(ids = ['A', 'B']) {
  const rules = ids.map(rule);
  const states = new Map(rules.map(r => [r.id, { cursor: new Date(Date.now() - 600_000).toISOString(), nextRunAt: '2000-01-01T00:00:00Z', lastReconciledAt: new Date().toISOString(), lastError: undefined as string | undefined }]));
  const completed: string[] = [], logs: any[] = [], enqueued: string[] = [];
  const db = {
    getAllIntegrations: (_cb: any) => rules,
    getIntegration: (id: string) => rules.find(r => r.id === id),
    getOrCreatePollingState: (id: string) => ({ ...states.get(id)! }),
    enqueuePollingEntities: (_id: string, _dir: string, keys: string[]) => enqueued.push(...keys),
    syncLinkPages: () => [],
    getLinkIdsWithSideEffectIntents: () => new Set<string>(),
    completePollingCycle: (id: string) => { completed.push(id); states.get(id)!.lastError = undefined; },
    failPollingCycle: (id: string, _dir: string, error: string) => { states.get(id)!.lastError = error; },
    addLog: (log: any) => logs.push(log),
  };
  const client = { searchIssues: async (..._args: any[]): Promise<any> => ({ issues: [], isLast: true }) };
  return { rules, states, db, client, completed, logs, enqueued, engine: { getClients: () => ({ jiraClient: client }) } };
}

test('invalid cursor is isolated from healthy rules', async () => {
  const f = fixture(); f.states.get('A')!.cursor = 'broken';
  await new PollingService(f.db as any, f.engine as any).runOnce();
  assert.deepEqual(f.completed, ['B']);
  assert.equal(f.logs.length, 1);
});

test('an empty search answered to rejected Jira credentials keeps the checkpoint and is an error', async () => {
  const f = fixture(['A']);
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'expired' });
  (jira as any).client.defaults.adapter = async (config: any) => ({ data: '{"issues":[],"isLast":true}', status: 200, statusText: 'OK',
    headers: { 'x-seraph-loginreason': 'AUTHENTICATED_FAILED' }, config });
  f.client.searchIssues = jira.searchIssues.bind(jira);
  await new PollingService(f.db as any, f.engine as any).runOnce();
  assert.deepEqual(f.completed, []);
  assert.match(f.states.get('A')!.lastError!, /HTTP 401 .*rejected the credentials/);
});

test('invalid integration callback logs only its ID', async () => {
  const f = fixture(['B']);
  f.db.getAllIntegrations = (cb: any) => { cb('bad', new Error('secret malformed JSON')); return f.rules; };
  const messages: string[] = []; const original = console.error;
  console.error = (...args: any[]) => { messages.push(args.join(' ')); };
  try { await new PollingService(f.db as any, f.engine as any).runOnce(); } finally { console.error = original; }
  assert.deepEqual(f.completed, ['B']);
  assert.match(messages.join(' '), /bad/); assert.doesNotMatch(messages.join(' '), /secret/);
});

test('legacy Jira paging uses stable keyset after shifting records', async () => {
  const f = fixture(['A']); const calls: any[][] = [];
  let records = Array.from({ length: 51 }, (_, i) => `A-${i + 1}`);
  f.client.searchIssues = async (...args: any[]) => {
    calls.push(args);
    const match = args[0].match(/key > "A-(\d+)"/);
    const candidates = match ? records.filter(key => Number(key.slice(2)) > Number(match[1])) : records;
    const page = candidates.slice(args[1], args[1] + 50);
    // An earlier issue leaves the result set after the first page was returned.
    if (calls.length === 1) records = records.filter(key => key !== 'A-1');
    return { issues: page.map(key => ({ key })), isLast: page.length < 50 };
  };
  await new PollingService(f.db as any, f.engine as any).runOnce();
  assert.match(calls[0][0], /ORDER BY key ASC$/);
  assert.match(calls[1][0], /AND key > "A-50" ORDER BY key ASC$/);
  assert.equal(calls[1][1], 0);
  assert.deepEqual(f.enqueued, Array.from({ length: 51 }, (_, i) => `A-${i + 1}`));
  assert.deepEqual(f.completed, ['A']);
});

test('real corrupt integration is skipped and logged once until recovery', async () => {
  const db = new AppDatabase(':memory:');
  const raw = (db as any).db;
  const insert = raw.prepare(`INSERT INTO integrations (id, name, enabled, jira_project_key, jira_issue_type, direction, field_mappings)
    VALUES (?, ?, 1, ?, 'Task', 'JIRA_TO_FRESH', ?)`);
  insert.run('bad', 'bad', 'BAD', '{secret malformed JSON');
  insert.run('good', 'good', 'GOOD', '[]');
  const seen: string[] = [], messages: string[] = [];
  const engine = { getClients: () => ({ jiraClient: { searchIssues: async (jql: string) => {
    seen.push(jql); return { issues: [], isLast: true };
  } } }) };
  const polling = new PollingService(db, engine as any);
  const original = console.error; console.error = (...args: any[]) => { messages.push(args.join(' ')); };
  try {
    await polling.runOnce(); await polling.runOnce();
    assert.equal(seen.length, 1); assert.match(seen[0], /GOOD/);
    assert.equal(messages.length, 1); assert.match(messages[0], /bad/); assert.doesNotMatch(messages[0], /secret/);
    raw.prepare("UPDATE integrations SET field_mappings = '[]', enabled = 0 WHERE id = 'bad'").run();
    await polling.runOnce();
    raw.prepare("UPDATE integrations SET field_mappings = '{secret malformed JSON' WHERE id = 'bad'").run();
    await polling.runOnce();
    assert.equal(messages.length, 2); assert.doesNotMatch(messages[1], /secret/);
  } finally { console.error = original; db.close(); }
});

test('budget exhaustion retains cursor and allows later rules', async t => {
  let clock = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  const f = fixture(); const before = f.states.get('A')!.cursor; let calls = 0;
  f.client.searchIssues = async (...args: any[]) => {
    calls++;
    if (args[0].includes('project = "A"')) {
      clock += 1500;
      return { issues: Array.from({ length: 50 }, (_, i) => ({ key: `A-${i}` })), isLast: false };
    }
    return { issues: [], isLast: true };
  };
  await new PollingService(f.db as any, f.engine as any, { directionBudgetMs: 1000 }).runOnce(new Date(clock));
  assert.equal(calls, 2); assert.equal(f.states.get('A')!.cursor, before); assert.deepEqual(f.completed, ['B']);
});

test('a completed cycle is recorded as a FULL scan; a Jira direction out of budget is no partial scan (JFSHD-171)', async t => {
  let clock = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  const f = fixture(['A']);
  const completions: unknown[][] = [];
  f.db.completePollingCycle = (...args: unknown[]) => { completions.push(args); };
  const failures: unknown[][] = [];
  f.db.failPollingCycle = (...args: unknown[]) => { failures.push(args); };
  const polling = new PollingService(f.db as any, f.engine as any, { directionBudgetMs: 1000 });

  await polling.runOnce(new Date(clock));
  assert.deepEqual(completions.map(args => args[7]), ['FULL']);
  assert.equal(failures.length, 0);

  // Jira lists by key, not by update time, so a scan that ran out of time has no checkpoint it could advance to.
  f.client.searchIssues = async () => { clock += 1500; return { issues: Array.from({ length: 50 }, (_, i) => ({ key: `A-${i}` })), isLast: false }; };
  await polling.runOnce(new Date(clock));
  assert.equal(completions.length, 1, 'no second completion, partial or not');
  assert.match(String(failures[0]![2]), /Polling direction time budget exceeded; checkpoint retained/);
  assert.deepEqual(f.logs.map(log => log.status), ['FAILED'], 'no SKIPPED catch-up entry');
});

test('a linked sweep may take longer than the time budget; a scan that did starts no sweep (JFSHD-227)', async t => {
  let clock = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  const f = fixture(['A']);
  f.states.get('A')!.lastReconciledAt = '2000-01-01T00:00:00Z';
  let pages = 0;
  f.db.syncLinkPages = function* () { while (pages < 2) { pages++; clock += 1500; yield [{ id: 'l', jiraIssueKey: `A-${pages}` }]; } } as any;
  const polling = new PollingService(f.db as any, f.engine as any, { directionBudgetMs: 1000 });
  await polling.runOnce(new Date(clock));
  assert.deepEqual([f.enqueued, f.completed, f.states.get('A')!.lastError], [['A-1', 'A-2'], ['A'], undefined]);

  pages = 0;
  f.client.searchIssues = async () => { clock += 1500; return { issues: [], isLast: true }; };
  await polling.runOnce(new Date(clock));
  assert.deepEqual([pages, f.completed], [0, ['A']]);
  assert.match(f.states.get('A')!.lastError!, /Polling direction time budget exceeded; checkpoint retained/);
});

test('repeated identical failures log once and alert at threshold', async () => {
  const f = fixture(['A']); let alerts = 0;
  f.client.searchIssues = async () => { throw new Error('outage'); };
  const polling = new PollingService(f.db as any, f.engine as any, { onRepeatedFailure: () => { alerts++; } });
  for (let i = 0; i < 4; i++) await polling.runOnce();
  assert.equal(f.logs.length, 1); assert.equal(alerts, 1);
});

test('oversized 429 Retry-After headers are capped at MAX_RATE_LIMIT_PAUSE_SEC without Date overflow', async () => {
  for (const retryAfter of [1e13, '10000000000000', '31536000', '1e13', 'Fri, 31 Dec 9999 23:59:59 GMT']) {
    const classified = classifySyncError({ response: { status: 429, headers: { 'retry-after': retryAfter as any } } });
    assert.equal(classified.category, 'RATE_LIMIT');
    assert.ok(classified.retryDelaySec! <= MAX_RATE_LIMIT_PAUSE_SEC, `unexpected delay for ${String(retryAfter)}: ${classified.retryDelaySec}`);

    const f = fixture(['A']);
    let recordedNextRunAt = '';
    f.db.failPollingCycle = (_id: string, _dir: string, error: string, nextRunAt?: string) => {
      f.states.get('A')!.lastError = error;
      recordedNextRunAt = nextRunAt ?? '';
    };
    (f.db as any).failPollingCycle = (_id: string, _dir: string, error: string, nextRunAt: string) => {
      f.states.get('A')!.lastError = error;
      recordedNextRunAt = nextRunAt;
    };
    f.client.searchIssues = async () => {
      throw { response: { status: 429, headers: { 'retry-after': retryAfter } } };
    };
    await new PollingService(f.db as any, f.engine as any).runOnce();
    assert.ok(Number.isFinite(Date.parse(recordedNextRunAt)), `invalid nextRunAt for ${String(retryAfter)}: ${recordedNextRunAt}`);
    assert.ok(Date.parse(recordedNextRunAt) <= Date.now() + MAX_RATE_LIMIT_PAUSE_SEC * 1000 + 2000);
  }
});

/** Rules A and B polling Jira through their own connections, a queue job of each, and a stub engine. */
function rateLimitFixture(jiraOfB: string) {
  const db = new AppDatabase(':memory:');
  const baseRule = (id: string, jiraConnectionId: string) => ({
    id, name: id, enabled: true, direction: 'JIRA_TO_FRESH' as const, conflictResolution: 'LAST_WINS' as const,
    jiraProjectKey: id, jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    createdAt: '', updatedAt: '', jiraConnectionId, freshConnectionId: 'fresh'
  });
  db.saveIntegration(baseRule('A', 'jira-a'));
  db.saveIntegration(baseRule('B', jiraOfB));
  // getAllIntegrations lists newest first by created_at, which has whole seconds: pin it to make 'A' come first.
  (db as any).db.prepare("UPDATE integrations SET created_at = '2030-01-01 00:00:00' WHERE id = 'A'").run();
  const past = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();
  db.pushQueueJob({ id: 'qA', type: 'POLL_SYNC', payload: { integrationId: 'A', direction: 'JIRA_TO_FRESH', jiraKey: 'A-1' }, maxAttempts: 3, scheduledAt: past(2) });
  db.pushQueueJob({ id: 'qB', type: 'POLL_SYNC', payload: { integrationId: 'B', direction: 'JIRA_TO_FRESH', jiraKey: 'B-1' }, maxAttempts: 3, scheduledAt: past(1) });

  const pause = new RateLimitPause();
  const searched: string[] = [];
  const workerRuns: string[] = [];
  const engine = {
    getClients: (id: string) => ({
      jiraConnectionId: db.getIntegration(id)!.jiraConnectionId, freshConnectionId: 'fresh',
      jiraClient: {
        searchIssues: async (jql: string) => {
          searched.push(jql);
          if (jql.includes('project = "A"')) throw { response: { status: 429, headers: { 'retry-after': '120' } } };
          return { issues: [], isLast: true };
        }
      }
    }),
    handleJiraEvent: async (event: any) => { workerRuns.push(event.integrationId); }
  };
  const polling = new PollingService(db, engine as any, {}, pause);
  const worker = new QueueWorker(db, engine as any, { sendFailureAlert: async () => false } as any, 2000, {}, pause);
  const row = (id: string) => (db as any).db.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(id);
  return { db, pause, searched, workerRuns, polling, next: () => (worker as any).processNext() as Promise<boolean>, row };
}

test('a polling 429 pauses only the connection it came from: other integrations poll and run in the same pass', async () => {
  const f = rateLimitFixture('jira-b');
  try {
    const before = Date.now();
    await f.polling.runOnce();
    assert.equal(f.searched.length, 2);
    assert.match(f.searched[1], /project = "B"/);
    assert.ok(f.pause.remainingMs('jira-a') > 119_000);
    assert.equal(f.pause.remainingMs('jira-b'), 0);
    assert.equal(f.pause.remainingMs('fresh'), 0);
    // A's waiting job is parked at once, without consuming an attempt; B's job runs.
    assert.equal(f.row('qA').attempts, 0);
    assert.ok(Date.parse(f.row('qA').scheduled_at) >= before + 119_000);
    assert.equal(await f.next(), true);
    assert.deepEqual(f.workerRuns, ['B']);
    assert.equal(await f.next(), false);
  } finally {
    f.db.close();
  }
});

test('a polling 429 also holds back a connection to the same site', async () => {
  const f = rateLimitFixture('jira-a2');
  try {
    f.pause.register('jira-a', 'jira\nhttps://a.atlassian.net');
    f.pause.register('jira-a2', 'jira\nhttps://a.atlassian.net');
    await f.polling.runOnce();
    assert.equal(f.searched.length, 1, 'B shares the limited site and is skipped in the same pass');
    assert.ok(f.pause.remainingMs('jira-a2') > 119_000);
    assert.equal(f.db.getOrCreatePollingState('B', 'JIRA_TO_FRESH', new Date().toISOString()).lastError, undefined, 'a skipped direction records no failure');
    assert.equal(await f.next(), false, 'both jobs are parked');
    assert.deepEqual(f.workerRuns, []);
  } finally {
    f.db.close();
  }
});

/**
 * Rule 'newer' (Jira connection 'jira-bad', polled first) and rule 'older' (readable connections), both bidirectional,
 * on a real database and engine; the cached clients of 'older' are stubbed, then 'jira-bad' gets `config`.
 */
function unreadableConnectionFixture(config: string) {
  const db = new AppDatabase(':memory:');
  const raw = (db as any).db;
  const engine = new SyncEngine(db);
  addJiraConnection(db, { id: 'jira-bad', name: 'Broken Jira', config: { baseUrl: 'https://bad.example.invalid' } });
  addJiraConnection(db, { id: 'jira-ok', name: 'Jira', config: { baseUrl: 'https://ok.example.invalid' } });
  addFreshConnection(db, { id: 'fresh-ok', config: { domain: 'fresh.example.invalid' } });
  const baseRule = (id: string, jiraConnectionId: string): IntegrationRule => ({
    id, name: id, enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: id.toUpperCase(), jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    createdAt: '', updatedAt: '', jiraConnectionId, freshConnectionId: 'fresh-ok'
  });
  db.saveIntegration(baseRule('older', 'jira-ok'));
  db.saveIntegration(baseRule('newer', 'jira-bad'));
  // getAllIntegrations lists newest first by created_at, which has whole seconds: pin it to make 'newer' come first.
  raw.prepare("UPDATE integrations SET created_at = '2030-01-01 00:00:00' WHERE id = 'newer'").run();
  const polled: string[] = [];
  const clients = engine.getClients('older')!;
  clients.jiraClient.searchIssues = async (jql: string) => { polled.push(jql); return { issues: [], isLast: true } as any; };
  clients.freshClient.getUpdatedTickets = async () => { polled.push('fresh'); return []; };
  raw.prepare("UPDATE connections SET config = ? WHERE id = 'jira-bad'").run(config);
  const states = (id: string) => db.getPollingStates().filter(state => state.integrationId === id)
    .sort((a, b) => a.direction.localeCompare(b.direction));
  return { db, raw, engine, polled, states, polling: new PollingService(db, engine) };
}

test('a rule whose connection cannot be read is recorded and skipped; later rules are still polled (JFSHD-139)', async () => {
  const f = unreadableConnectionFixture('SECRET-TOKEN-123');
  const messages: string[] = []; const original = console.error;
  console.error = (...args: any[]) => { messages.push(args.map(arg => typeof arg === 'string' ? arg : inspect(arg, { depth: null })).join(' ')); };
  try {
    const now = new Date();
    await f.polling.runOnce(now);
    assert.equal(f.polled.length, 2, 'both directions of the later rule were polled');
    assert.ok(f.states('older').every(state => state.lastCompletedAt && !state.lastError));
    const newer = f.states('newer');
    assert.equal(newer.length, 2);
    for (const state of newer) {
      assert.equal(state.lastError, 'Jira connection "Broken Jira" (jira-bad) cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup');
      assert.equal(state.nextRunAt, new Date(now.getTime() + 60_000).toISOString());
    }

    await f.polling.runOnce(new Date(now.getTime() + 1000));
    assert.deepEqual(f.states('newer'), newer, 'unchanged within the backoff');

    const report = buildHealthReport(f.db, new BackupService(f.db), undefined);
    assert.equal(report.problems.filter(problem => problem.area === 'polling' && problem.message.includes('"newer"')).length, 2);
    const inbox = inboxDetails(f.db, report, Date.now());
    assert.deepEqual(inbox.items.polling.filter(item => item.integrationId === 'newer').map(item => item.direction).sort(), ['FRESH_TO_JIRA', 'JIRA_TO_FRESH']);

    const stored = JSON.stringify(f.raw.prepare('SELECT * FROM polling_state').all());
    for (const text of [stored, JSON.stringify(report), JSON.stringify(inbox), messages.join('\n')]) assert.doesNotMatch(text, /SECRET/);
  } finally { console.error = original; f.db.close(); }
});

test('a rule whose clients cannot be built for another reason gets a fixed text; the other rule is still polled (JFSHD-139)', async () => {
  // An invalid cloudId: the connection can be read, but building its client throws.
  const f = unreadableConnectionFixture('{"baseUrl":"https://bad.example.invalid","email":"a","apiToken":"SECRET-TOKEN-123","cloudId":"SECRET/CLOUD"}');
  const messages: string[] = []; const original = console.error;
  console.error = (...args: any[]) => { messages.push(args.map(arg => typeof arg === 'string' ? arg : inspect(arg, { depth: null })).join(' ')); };
  try {
    const now = new Date();
    await f.polling.runOnce(now);
    assert.equal(f.polled.length, 2, 'both directions of the later rule were polled');
    assert.ok(f.states('older').every(state => state.lastCompletedAt && !state.lastError));
    const newer = f.states('newer');
    assert.equal(newer.length, 2);
    for (const state of newer) {
      assert.equal(state.lastError, 'Jira or Freshworks connection cannot be read');
      assert.equal(state.nextRunAt, new Date(now.getTime() + 60_000).toISOString());
    }

    const report = buildHealthReport(f.db, new BackupService(f.db), undefined);
    const inbox = inboxDetails(f.db, report, Date.now());
    const stored = JSON.stringify(f.raw.prepare('SELECT * FROM polling_state').all());
    for (const text of [stored, JSON.stringify(report), JSON.stringify(inbox), messages.join('\n')]) assert.doesNotMatch(text, /SECRET/);
  } finally { console.error = original; f.db.close(); }
});

test('a rule whose connection is encrypted while no key is set names the key; the other rule is still polled (JFSHD-139)', async () => {
  const f = unreadableConnectionFixture('enc:v1:abc');
  try {
    await f.polling.runOnce();
    assert.equal(f.polled.length, 2);
    assert.ok(f.states('older').every(state => state.lastCompletedAt && !state.lastError));
    const newer = f.states('newer');
    assert.equal(newer.length, 2);
    for (const state of newer) assert.match(state.lastError ?? '', /SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service/);
  } finally { f.db.close(); }
});
