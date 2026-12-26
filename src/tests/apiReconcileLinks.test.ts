import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, ConnectionUnreadableError } from '../db/database.js';
import { maintenanceState } from '../db/maintenance.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import { textToAdf } from '../services/jira/adfHelper.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration, type ConnectionIds } from './helpers/connections.js';
import type { FreshConfig, IntegrationRule, JiraConfig, MigrationTask } from '../types/index.js';

/**
 * JFSHD-134: POST /api/integrations/:id/reconcile-links and the reconcile it starts. The provider fakes answer reads
 * only; every other call is recorded as a write, and every test asserts that none happened.
 */

const TOKEN = 'reconcile-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const JIRA_BOT = 'jira-bot';
const FRESH_BOT = 77;
const START = Date.parse('2026-12-01T12:00:00.000Z');
const SINCE = '2026-12-01T11:00:00.000Z';
const raw = (db: AppDatabase) => (db as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): any; all(...a: unknown[]): any[]; run(...a: unknown[]): any } } }).db;

function baseRule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: false, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: true }, subtaskSync: { enabled: false },
    fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
    syncComments: true, syncAttachments: true, syncInternalNotes: true, syncInlineImages: false, pairingCommentEnabled: true,
    createdAt: '', updatedAt: '', ...over
  };
}

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { response: { status: 404 } });
let seq = 1000;
const humanComment = (text: string) => ({ id: String(++seq), author: { accountId: 'human' }, body: textToAdf(text) });
const humanNote = (text: string) => ({ id: ++seq, private: false, incoming: true, user_id: 5, body: `<div>${text}</div>`, body_text: text, attachments: [] });
/** The pairing comment postPairingArtifacts posts on the Jira issue (JiraClient.addComment turns the text into ADF). */
const pairingComment = (ruleId: string, linkId: string, freshId: number, accountId = JIRA_BOT) => ({ id: String(++seq), author: { accountId },
  body: textToAdf(InlineImageService.createPairingComment('FRESH', `#${freshId}`, `https://test.freshservice.com/a/tickets/${freshId}`, ruleId, linkId)) });
/** The pairing note postPairingArtifacts posts on the ticket. */
const pairingNote = (ruleId: string, linkId: string, jiraKey: string) => {
  const text = InlineImageService.createPairingComment('JIRA', jiraKey, `https://test.atlassian.net/browse/${jiraKey}`, ruleId, linkId);
  return { id: ++seq, private: true, incoming: false, user_id: FRESH_BOT, body: text.replace(/\n/g, '<br/>'), body_text: text, attachments: [] };
};

/** Reads answer from these maps; any other client call is a write (recorded, then refused). */
function fakeWorld(clock: { now: number }) {
  const writes: string[] = [];
  const searches: Array<{ jql: string; token: unknown }> = [];
  const listings: string[] = [];
  const issues = new Map<string, { id: string; key: string; fields: Record<string, any>; comments: any[] }>();
  const aliases = new Map<string, string>();
  const tickets = new Map<number, { ticket: Record<string, any>; conversations: any[] }>();
  const counts = { getTicket: new Map<number, number>() };
  const hooks: {
    onSearch?: () => void;
    getTicket?: (id: number, call: number) => void;
    getComments?: (key: string) => Promise<void> | void;
    freshListing?: (page: number) => any[] | undefined;
  } = {};
  const resolve = (key: string) => issues.get(aliases.get(key.toUpperCase()) ?? key.toUpperCase());
  const num = (key: string) => Number(key.split('-')[1]);

  const reads = {
    jira: {
      searchIssues: async (jql: string, _startAt: number, max: number, fields: string[], token?: string) => {
        searches.push({ jql, token });
        hooks.onSearch?.();
        const after = jql.match(/AND key > "([^"]+)"/)?.[1];
        const listed = [...issues.values()].filter(issue => issue.fields.project?.key === 'TEST' && issue.fields.issuetype?.name === 'Task')
          .sort((a, b) => num(a.key) - num(b.key)).filter(issue => !after || num(issue.key) > num(after));
        const page = listed.slice(0, max);
        return { total: 0, isLast: listed.length <= max, nextPageToken: 'never-use-me',
          issues: page.map(issue => ({ id: issue.id, key: issue.key, fields: Object.fromEntries(fields.map(field => [field, structuredClone(issue.fields[field])])) })) };
      },
      getIssue: async (key: string) => {
        const issue = resolve(key);
        if (!issue) throw notFound(key);
        return structuredClone({ id: issue.id, key: issue.key, fields: issue.fields });
      },
      getComments: async (key: string) => {
        await hooks.getComments?.(key);
        const issue = resolve(key);
        if (!issue) throw notFound(key);
        return structuredClone(issue.comments);
      }
    },
    fresh: {
      getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
      getUpdatedTickets: async (since: string, page: number) => {
        listings.push(`${since} p${page}`);
        const custom = hooks.freshListing?.(page);
        if (custom) return structuredClone(custom);
        const all = [...tickets.values()].map(entry => entry.ticket).sort((a, b) => a.id - b.id);
        return structuredClone(all.slice((page - 1) * 30, page * 30));
      },
      getTicket: async (id: number) => {
        const call = (counts.getTicket.get(id) ?? 0) + 1;
        counts.getTicket.set(id, call);
        hooks.getTicket?.(id, call);
        const entry = tickets.get(id);
        if (!entry) throw notFound(`#${id}`);
        return structuredClone(entry.ticket);
      },
      getConversations: async (id: number) => {
        const entry = tickets.get(id);
        if (!entry) throw notFound(`#${id}`);
        return structuredClone(entry.conversations);
      },
      getTasks: async () => []
    }
  };
  const guard = <T extends object>(name: string, target: T) => new Proxy(target, {
    get(object, prop) {
      if (typeof prop === 'symbol' || prop in object) return (object as any)[prop];
      return (...args: unknown[]) => {
        writes.push(`${name}.${String(prop)} ${JSON.stringify(args).slice(0, 120)}`);
        throw new Error(`unexpected ${name}.${String(prop)}`);
      };
    }
  });
  return {
    writes, searches, listings, issues, aliases, tickets, counts, hooks, clock,
    jiraClient: guard('jira', reads.jira),
    freshClient: guard('fresh', reads.fresh),
    /** A Jira issue of the rule's project and type, updated in the window (it is listed). */
    issue(key: string, over: { id?: string; fields?: Record<string, any>; comments?: any[] } = {}) {
      const issue = { id: over.id ?? String(num(key) + 100), key, comments: over.comments ?? [humanComment('Existing Jira comment')],
        fields: { summary: `Issue ${key}`, description: textToAdf('Body'), status: { name: 'To Do' }, priority: { name: 'Medium' },
          project: { key: key.split('-')[0] }, issuetype: { name: 'Task', subtask: false }, attachment: [], subtasks: [],
          updated: '2026-12-01T11:30:00.000+0000', ...over.fields } };
      issues.set(key, issue);
      return issue;
    },
    ticket(id: number, over: { ticket?: Record<string, any>; conversations?: any[] } = {}) {
      const entry = { ticket: { id, subject: `Ticket ${id}`, description: '<p>Help</p>', status: 2, priority: 2, type: 'Incident',
        custom_fields: {}, attachments: [], updated_at: `2026-12-01T11:${String(10 + (id % 40)).padStart(2, '0')}:00Z`, deleted: false, ...over.ticket },
      conversations: over.conversations ?? [humanNote('Existing reply')] };
      tickets.set(id, entry);
      return entry;
    },
    /** The pairing comment and note of one link on both records. */
    pair(jiraKey: string, freshId: number, ruleId = 'rule-1', linkId: string = crypto.randomUUID()) {
      resolve(jiraKey)!.comments.push(pairingComment(ruleId, linkId, freshId));
      tickets.get(freshId)!.conversations.push(pairingNote(ruleId, linkId, jiraKey));
      return linkId;
    }
  };
}

async function createFixture(t: TestContext, rules: IntegrationRule[] = [baseRule('rule-1')],
  options: { platform?: FreshConfig['platform']; jira?: Partial<JiraConfig> } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const clock = { now: START };
  const pause = new RateLimitPause(() => clock.now);
  const syncEngine = new SyncEngine(db, alertService, pause);
  const migration = new MigrationEngine(db, syncEngine, pause, { isPaused: () => maintenanceState(db).paused });
  const delays: number[] = [];
  const afterSleep: Array<() => void> = [];
  (migration as any).sleep = async (ms: number) => {
    delays.push(ms);
    clock.now += ms;
    for (const hook of afterSleep.splice(0)) hook();
  };
  (migration as any).now = () => clock.now;
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: migration, alertService, syncEngine, rateLimitPause: pause });
  await app.ready();

  const ids: ConnectionIds = { jiraConnectionId: addJiraConnection(db, { config: options.jira }),
    freshConnectionId: addFreshConnection(db, { config: { platform: options.platform ?? 'freshservice' } }) };
  for (const rule of rules) saveConnectedIntegration(db, rule, ids);
  const world = fakeWorld(clock);
  t.mock.method(syncEngine, 'getClients', (integrationId: string) => {
    if (integrationId === 'unreadable-conn') throw new ConnectionUnreadableError(ids.jiraConnectionId, 'jira', 'Jira', 'KEY_MISSING');
    const rule = db.getIntegration(integrationId);
    if (!rule?.jiraConnectionId || !rule.freshConnectionId) return null;
    return { jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId, jiraClient: world.jiraClient, freshClient: world.freshClient } as any;
  });

  const call = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: admin, payload: payload as object | undefined });
  const reconcile = (body?: unknown, integrationId = 'rule-1') => call('POST', `/api/integrations/${integrationId}/reconcile-links`, body);
  const settle = () => Promise.all((migration as any).activeTasks.values());
  return {
    app, db, rows: raw(db), migration, pause, clock, delays, afterSleep, ids, world, call, reconcile, settle,
    /** Starts a reconcile, waits for it and returns the finished task. */
    async run(body: unknown = { since: SINCE }, integrationId = 'rule-1'): Promise<MigrationTask> {
      const res = await reconcile(body, integrationId);
      assert.equal(res.statusCode, 202, res.body);
      await settle();
      return db.getMigrationTask(res.json().task.id)!;
    },
    links: () => raw(db).prepare('SELECT * FROM sync_links ORDER BY jira_issue_key').all() as any[],
    reconcileLogs: () => raw(db).prepare("SELECT * FROM sync_logs WHERE action = 'RECONCILE' ORDER BY rowid").all() as any[],
    outcomes: () => (raw(db).prepare("SELECT status, message, jira_key, fresh_id, payload FROM sync_logs WHERE action = 'RECONCILE' AND payload LIKE '%outcome%' ORDER BY rowid").all() as any[])
      .map(row => ({ outcome: JSON.parse(row.payload).outcome, status: row.status, message: row.message, jiraKey: row.jira_key, freshId: row.fresh_id })),
    linkLogs: () => (raw(db).prepare("SELECT * FROM sync_logs WHERE action = 'LINK' ORDER BY rowid").all() as any[]).map(row => ({ ...row, payload: JSON.parse(row.payload) })),
    async close() {
      await migration.stop();
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function assertNoWrites(f: Fixture) {
  assert.deepEqual(f.world.writes, [], 'reconcile never writes to Jira or Freshworks');
}

test('POST /reconcile-links refuses, in order, without creating a task or calling a provider', async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('enabled', { enabled: true }), baseRule('unreadable-conn'), baseRule('busy'), baseRule('corrupt')]);
  try {
    f.db.saveIntegration(baseRule('no-conn', { jiraConnectionId: null, freshConnectionId: null }));
    f.rows.prepare('UPDATE integrations SET field_mappings = ? WHERE id = ?').run('{"x":SECRET-FIELD', 'corrupt');
    f.db.createMigrationTask({ id: 'm1', integrationId: 'busy', kind: 'MIGRATION', direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0,
      successItems: 0, failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
    const tasks = () => (f.rows.prepare('SELECT COUNT(*) AS n FROM migration_tasks').get() as any).n;

    for (const body of [{ since: 'yesterday' }, { since: '2026-12-01T10:00:00' }, { since: 5 }, { since: null }, { extra: 1 }, { since: SINCE, dryRun: true }, []]) {
      const res = await f.reconcile(body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(res.json().error, 'Invalid request body');
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations/rule-1/reconcile-links', payload: {} })).statusCode, 401);

    const expect = async (id: string, body: unknown, status: number, error: string | RegExp) => {
      const res = await f.reconcile(body, id);
      assert.equal(res.statusCode, status, `${id}: ${res.body}`);
      if (typeof error === 'string') assert.equal(res.json().error, error);
      else assert.match(res.json().error, error);
      return res.json().error as string;
    };
    await expect('missing', {}, 404, 'Integration not found');
    const unreadable = await expect('corrupt', {}, 409, "The rule's stored configuration cannot be read");
    assert.doesNotMatch(unreadable, /SECRET/);
    await expect('enabled', { since: SINCE }, 409, 'Disable the rule before reconciling its links');
    await expect('no-conn', { since: SINCE }, 400, 'Jira and Freshworks connections are required');
    await expect('unreadable-conn', { since: SINCE }, 409, /Jira connection "Jira" \(.+\) cannot be read: SETTINGS_ENCRYPTION_KEY is required/);
    await expect('busy', { since: SINCE }, 409, 'A historical migration or link reconcile is already running for this rule');
    await expect('rule-1', { since: '2026-12-01T12:00:01.000Z' }, 400, 'since must not be in the future');
    await expect('rule-1', undefined, 400, 'since is required: this rule has no polling checkpoint in this database; use the time of the backup');
    await expect('rule-1', {}, 400, /^since is required/);
    assert.equal((f.rows.prepare('SELECT COUNT(*) AS n FROM polling_state').get() as any).n, 0, 'no checkpoint row is created');
    assert.equal(tasks(), 1, 'only the seeded task');
    assert.deepEqual([f.world.searches, f.world.listings, f.world.writes], [[], [], []]);

    await f.migration.stop();
    await expect('rule-1', { since: SINCE }, 503, 'Migration engine is shutting down');
    assert.equal(tasks(), 1);
  } finally {
    await f.close();
  }
});

test('POST /reconcile-links starts while paused for maintenance, is audited and is listed as a RECONCILE task', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    assert.equal((await f.call('POST', '/api/settings/maintenance', { paused: true })).statusCode, 200);
    const res = await f.reconcile({ since: '2026-12-01T13:00:00+02:00' });
    assert.equal(res.statusCode, 202, res.body);
    const { task } = res.json();
    assert.equal(res.json().success, true);
    assert.deepEqual({ kind: task.kind, direction: task.direction, query: task.query, status: task.status },
      { kind: 'RECONCILE', direction: 'BIDIRECTIONAL', query: SINCE, status: 'RUNNING' });
    await f.settle();
    const done = f.db.getMigrationTask(task.id)!;
    assert.equal(done.status, 'COMPLETED');
    // Paused or not, both listings ran from the window start, the records were read and the proven pair linked.
    assert.equal(f.world.searches.length, 1);
    assert.deepEqual(f.world.listings, [`${SINCE} p1`]);
    assert.equal(done.successItems, 1);
    assert.deepEqual(f.links().map(link => [link.jira_issue_key, link.fresh_ticket_id]), [['TEST-1', 42]]);
    assert.deepEqual(f.delays, [], 'nothing waited for the pause');
    assert.equal(maintenanceState(f.db).paused, true);
    const listed = (await f.call('GET', '/api/migration/tasks')).json().tasks;
    assert.equal(listed.find((row: MigrationTask) => row.id === task.id).kind, 'RECONCILE');

    const audit = f.rows.prepare("SELECT * FROM admin_audit_logs WHERE action = 'link.reconcile'").all() as any[];
    assert.equal(audit.length, 1);
    assert.deepEqual({ resourceType: audit[0].resource_type, resourceId: audit[0].resource_id, outcome: audit[0].outcome, summary: JSON.parse(audit[0].diff_summary) },
      { resourceType: 'integration', resourceId: 'rule-1', outcome: 202, summary: { taskId: task.id, since: SINCE } });
    // A refusal is audited too, with its status.
    assert.equal((await f.reconcile({ since: '2027-01-01T00:00:00Z' })).statusCode, 400);
    assert.equal((f.rows.prepare("SELECT outcome FROM admin_audit_logs WHERE action = 'link.reconcile' ORDER BY rowid DESC").get() as any).outcome, 400);

    const logs = f.reconcileLogs();
    assert.deepEqual(logs.map(row => [row.status, row.message, row.trigger_source]), [
      ['SUCCESS', `Link reconcile started for rule "Rule rule-1" from ${SINCE}`, 'MANUAL'],
      ['SUCCESS', 'Link reconcile finished: 1 linked, 0 need review, 0 without evidence', 'MANUAL']
    ]);
    assert.ok(logs.every(row => row.run_id === task.id), 'one reconcile is one log run');
    assertNoWrites(f);
  } finally {
    await f.close();
  }
});

test('without since the window starts at the earliest polling checkpoint minus the polling overlap', async t => {
  const f = await createFixture(t);
  try {
    for (const [direction, cursor] of [['JIRA_TO_FRESH', '2026-12-01T10:00:00.000Z'], ['FRESH_TO_JIRA', '2026-12-01T09:00:00.000Z']]) {
      f.rows.prepare('INSERT INTO polling_state (integration_id, direction, cursor, next_run_at) VALUES (?, ?, ?, ?)').run('rule-1', direction, cursor, cursor);
    }
    const task = await f.run({});
    assert.equal(task.query, '2026-12-01T08:55:00.000Z');
    assert.deepEqual(f.world.listings, ['2026-12-01T08:55:00.000Z p1']);
    // -N minutes from the fixed start: 3h05m before the clock, plus one.
    assert.match(f.world.searches[0].jql, /updated >= "-186m"/);
  } finally {
    await f.close();
  }
});

test('saving a rule enabled while its reconcile runs is refused; disabled saves and other tasks are not', async t => {
  const f = await createFixture(t);
  try {
    const task = (kind: 'RECONCILE' | 'MIGRATION', status: MigrationTask['status']) => f.db.createMigrationTask({ id: crypto.randomUUID(), integrationId: 'rule-1', kind,
      direction: 'BIDIRECTIONAL', totalItems: 0, processedItems: 0, successItems: 0, failedItems: 0, status, createdAt: '', updatedAt: '' });
    const save = (enabled: boolean) => f.call('POST', '/api/integrations', { id: 'rule-1', name: 'Rule rule-1', enabled, jiraProjectKey: 'TEST', jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL', freshTicketType: 'Incident', jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: f.ids.freshConnectionId });
    task('RECONCILE', 'RUNNING');
    const refused = await save(true);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, 'A link reconcile is running or being cancelled for this rule; wait for it to stop (cancel it if it is running) before enabling the rule');
    assert.equal(f.db.getIntegration('rule-1')!.enabled, false);
    assert.equal((await save(false)).statusCode, 200);
    f.rows.prepare("UPDATE migration_tasks SET status = 'CANCELLED'").run();
    task('MIGRATION', 'RUNNING');
    assert.equal((await save(true)).statusCode, 200, 'a historical migration does not block enabling');
    assert.equal(f.db.getIntegration('rule-1')!.enabled, true);
  } finally {
    await f.close();
  }
});

test('a pair proven by its pairing token is linked like a manual link: seeded, no artifacts, no remote write', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1', { fields: { attachment: [{ id: 'a1', filename: 'log.txt', size: 10 }] } });
    f.world.ticket(42, { ticket: { attachments: [{ id: 900, name: 'shot.png', size: 20 }] } });
    const linkId = f.world.pair('TEST-1', 42);
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual({ status: task.status, total: task.totalItems, processed: task.processedItems, success: task.successItems, failed: task.failedItems },
      { status: 'COMPLETED', total: 1, processed: 1, success: 1, failed: 0 });
    assert.deepEqual(task.diagnostics!.map(diag => [diag.itemKey, diag.status, diag.reason]), [['TEST-1 ↔ #42', 'SYNCED', 'Linked by pairing token']]);
    const [link] = f.links();
    assert.deepEqual({ key: link.jira_issue_key, id: link.jira_issue_id, ticket: link.fresh_ticket_id, integration: link.integration_id },
      { key: 'TEST-1', id: '101', ticket: 42, integration: 'rule-1' });
    assert.notEqual(link.id, linkId, 'a new link id; the old token stays as it is');
    const seeded = (table: string) => (f.rows.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE sync_link_id = ?`).get(link.id) as any).n;
    assert.equal(seeded('synced_comments'), 4, 'both comments and both notes are recorded as seen');
    assert.equal(seeded('synced_attachments'), 2);
    const [log] = f.linkLogs();
    assert.equal(log.run_id, task.id);
    assert.deepEqual({ ...log.payload, seeded: undefined }, { initialDirection: 'NONE', pairingArtifacts: false, subtasks: 0, tasks: 0,
      reconcileTaskId: task.id, evidence: 'pairingToken', seeded: undefined, actor: 'bearer' });
    assert.equal(f.db.getIntegration('rule-1')!.enabled, false, 'the rule stays disabled');
    assert.equal((f.rows.prepare('SELECT COUNT(*) AS n FROM queue_jobs').get() as any).n, 0, 'nothing is queued');
    assert.deepEqual(f.reconcileLogs().map(row => row.message).slice(-1), ['Link reconcile finished: 1 linked, 0 need review, 0 without evidence']);
    // The run spans many records: it is labelled with none of them, each entry keeps its own.
    const run = f.db.getLogRun(task.id)!;
    assert.deepEqual([run.jiraKey, run.freshId, run.entries.length], [undefined, undefined, 3]);
    assert.deepEqual(run.entries.map(entry => [entry.action, entry.jiraKey, entry.freshId]),
      [['RECONCILE', null, null], ['LINK', 'TEST-1', 42], ['RECONCILE', null, null]]);
  } finally {
    await f.close();
  }
});

test('a pair whose cross-reference fields name each other is linked', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key' })]);
  try {
    f.world.issue('TEST-1', { fields: { customfield_300: '42' } });
    f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'test-1' } } });
    const task = await f.run();
    assertNoWrites(f);
    assert.equal(task.successItems, 1);
    assert.equal(f.links().length, 1);
    assert.equal(f.linkLogs()[0].payload.evidence, 'crossReferenceFields');
  } finally {
    await f.close();
  }
});

test('one-sided evidence and two named counterparts need manual review and link nothing', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.issues.get('TEST-1')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 42)); // no note on #42
    f.world.issue('TEST-2');
    f.world.ticket(43);
    f.world.ticket(44);
    f.world.pair('TEST-2', 43);
    f.world.pair('TEST-2', 44);
    // Tokens of two different links naming each other prove nothing: both records must carry the same link id.
    f.world.issue('TEST-3');
    f.world.ticket(45);
    f.world.issues.get('TEST-3')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 45));
    f.world.tickets.get(45)!.conversations.push(pairingNote('rule-1', crypto.randomUUID(), 'TEST-3'));
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    const outcomes = f.outcomes();
    assert.deepEqual(outcomes.filter(o => o.outcome === 'CONFLICT').map(o => [o.status, o.message, o.jiraKey, o.freshId]), [
      ['SKIPPED', 'Reconcile: needs manual review: Jira TEST-1 has one-sided evidence (names Freshworks #42)', 'TEST-1', null],
      ['SKIPPED', 'Reconcile: needs manual review: Jira TEST-2 names several counterparts (Freshworks #43, Freshworks #44)', 'TEST-2', null],
      ['SKIPPED', 'Reconcile: needs manual review: Jira TEST-3 has one-sided evidence (names Freshworks #45)', 'TEST-3', null]
    ]);
    // The partners of the conflicting issue are not linked on their own; #42 has no evidence of its own; #45, which
    // claims only TEST-3, is decided with it.
    assert.deepEqual(outcomes.filter(o => o.outcome !== 'CONFLICT').map(o => [o.outcome, o.freshId]), [['NO_EVIDENCE', 42]]);
    assert.equal(task.failedItems, 3);
    assert.equal(task.status, 'COMPLETED');
    assert.match(task.diagnostics!.find(diag => diag.itemKey === 'TEST-1')!.reason, /^Needs manual review: Jira TEST-1 has one-sided evidence/);
  } finally {
    await f.close();
  }
});

for (const direction of ['BIDIRECTIONAL', 'JIRA_TO_FRESH'] as const) {
  test(`${direction}: a partner that also names another Jira issue needs review once and is not decided again`, async t => {
    const f = await createFixture(t, [baseRule('rule-1', { direction, freshCustomFieldForIssueKey: 'cf_jira_key' })]);
    try {
      f.world.issue('TEST-1');
      f.world.issue('TEST-2'); // exists and claims nothing
      f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'TEST-2' } } });
      f.world.pair('TEST-1', 42);
      const task = await f.run();
      assertNoWrites(f);
      assert.deepEqual(f.links(), []);
      assert.deepEqual(f.linkLogs(), []);
      // The Freshworks pass does not take #42 up again as a candidate of its own.
      assert.deepEqual(f.outcomes().map(o => [o.outcome, o.message]), [
        ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-1 names Freshworks #42, which also names another Jira issue'],
        ['NO_EVIDENCE', 'Reconcile: Jira TEST-2 has no pairing evidence: enabling the rule creates a Freshworks ticket for it unless its filters exclude it']
      ]);
      assert.deepEqual([task.successItems, task.failedItems], [0, 1]);
    } finally {
      await f.close();
    }
  });
}

test('a candidate proven with one counterpart that also names another is a conflict; counterparts naming it back are covered', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { freshCustomFieldForIssueKey: 'cf_jira_key' })]);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(41);
    f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'TEST-1' } } });
    f.world.ticket(43);
    f.world.pair('TEST-1', 41);
    // A token of an older pairing whose note on #42 is gone.
    f.world.issues.get('TEST-1')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 42));
    // #43 names TEST-1 back but has a bot note of its own that is not recognised: it is reported on its own.
    f.world.pair('TEST-1', 43);
    f.world.tickets.get(43)!.conversations.push({ ...pairingNote('rule-1', crypto.randomUUID(), 'TEST-1'), body: 'edited [###jira-sync-hub:x', body_text: 'edited [###jira-sync-hub:x' });
    const task = await f.run();
    assertNoWrites(f);
    // TEST-1 is proven with #41 alone, yet it names three tickets that exist: nothing is linked.
    assert.deepEqual(f.links(), []);
    assert.deepEqual(f.outcomes().map(o => [o.outcome, o.message]), [
      ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-1 names several counterparts (Freshworks #41, Freshworks #42, Freshworks #43)'],
      ['CONFLICT', 'Reconcile: needs manual review: Freshworks #43 has a pairing comment that is not recognised']
    ]);
    assert.deepEqual([task.totalItems, task.successItems, task.failedItems], [2, 0, 2]);
  } finally {
    await f.close();
  }
});

for (const moved of [false, true]) {
  test(`a ticket that names two live Jira issues is a conflict whichever pass reaches it (${moved ? 'Freshworks pass: its issue moved out of the rule' : 'Jira pass'})`, async t => {
    const f = await createFixture(t, [baseRule('rule-1', { freshCustomFieldForIssueKey: 'cf_jira_key' })]);
    try {
      // #42 and TEST-1 share a pairing token; #42's field names TEST-2, which exists and claims nothing.
      f.world.issue(moved ? 'Q-1' : 'TEST-1', { id: '101', fields: moved ? { project: { key: 'Q' } } : {} });
      if (moved) f.world.aliases.set('TEST-1', 'Q-1');
      f.world.issue('TEST-2');
      f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'TEST-2' } } });
      f.world.pair('TEST-1', 42);
      await f.run();
      assertNoWrites(f);
      assert.deepEqual(f.links(), []);
      const conflict = moved
        ? 'Reconcile: needs manual review: Freshworks #42 names several counterparts (Jira Q-1, Jira TEST-2)'
        : 'Reconcile: needs manual review: Jira TEST-1 names Freshworks #42, which also names another Jira issue';
      assert.deepEqual(f.outcomes().filter(o => o.outcome === 'CONFLICT').map(o => o.message), [conflict]);
    } finally {
      await f.close();
    }
  });
}

test('a ticket whose only Jira issue also names another live ticket is a conflict that says so', async t => {
  const f = await createFixture(t);
  try {
    // Q-1 is out of the rule's project, so only the Freshworks pass reaches the pair.
    f.world.issue('Q-1', { fields: { project: { key: 'Q' } } });
    f.world.ticket(42);
    f.world.ticket(43);
    f.world.pair('Q-1', 42);
    f.world.issues.get('Q-1')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 43));
    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    assert.deepEqual(f.outcomes().map(o => [o.outcome, o.message]), [
      ['CONFLICT', 'Reconcile: needs manual review: Freshworks #42 names Jira Q-1, which also names another Freshworks ticket'],
      ['NO_EVIDENCE', 'Reconcile: Freshworks #43 has no pairing evidence: enabling the rule creates a Jira issue for it unless its filters exclude it']
    ]);
  } finally {
    await f.close();
  }
});

test('a claim of a record that no longer exists is dropped; the proven pair is linked', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.issues.get('TEST-1')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 41)); // #41 was deleted
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    f.world.ticket(45, { ticket: { deleted: true } });
    f.world.issues.get('TEST-1')!.comments.push(pairingComment('rule-1', crypto.randomUUID(), 45)); // #45 is in the trash
    const task = await f.run();
    assertNoWrites(f);
    assert.equal(task.successItems, 1);
    assert.deepEqual(f.links().map(link => [link.jira_issue_key, link.fresh_ticket_id]), [['TEST-1', 42]]);
  } finally {
    await f.close();
  }
});

test('negative evidence: an audited unlink drops its token, an UNLINK log entry blocks a field-only proof', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key' })]);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    // Linked and unlinked through the real routes: the unlink's admin audit row names the link id its tokens carry.
    const linked = await f.call('POST', '/api/integrations/rule-1/links', { jiraKey: 'TEST-1', freshTicketId: 42, pairingArtifacts: false });
    assert.equal(linked.statusCode, 201, linked.body);
    const removed = f.world.pair('TEST-1', 42, 'rule-1', linked.json().link.id);
    const unlinked = await f.call('POST', `/api/integrations/rule-1/links/${removed}/unlink`, { jiraKey: 'TEST-1', freshTicketId: 42, suppressRediscovery: false });
    assert.equal(unlinked.statusCode, 200, unlinked.body);
    assert.deepEqual(f.links(), []);
    // A refused unlink does not count.
    f.world.issue('TEST-2');
    f.world.ticket(43);
    const kept = f.world.pair('TEST-2', 43);
    f.db.addAdminAudit({ actor: 'management-token', authMode: 'bearer', action: 'link.unlink', resourceType: 'integration', resourceId: 'rule-1',
      summary: { linkId: kept }, outcome: 409 });
    // Fields only, unlinked before the snapshot.
    f.world.issue('TEST-3', { fields: { customfield_300: 44 } });
    f.world.ticket(44, { ticket: { custom_fields: { cf_jira_key: 'TEST-3' } } });
    f.db.addLog({ id: crypto.randomUUID(), integrationId: 'rule-1', jiraKey: 'TEST-3', freshId: 44, triggerSource: 'MANUAL', action: 'UNLINK', status: 'SUCCESS', message: 'Unlinked' });
    // The same through the dropped token: fields name each other, the only token is of a removed link.
    f.world.issue('TEST-4', { fields: { customfield_300: 46 } });
    f.world.ticket(46, { ticket: { custom_fields: { cf_jira_key: 'TEST-4' } } });
    const retired = f.world.pair('TEST-4', 46);
    f.db.addAdminAudit({ actor: 'insecure-local', authMode: 'insecure_local', action: 'link.retire', resourceType: 'integration', resourceId: 'rule-1',
      summary: { linkId: retired }, outcome: 200 });

    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links().map(link => link.jira_issue_key), ['TEST-2']);
    const byRecord = Object.fromEntries(f.outcomes().map(o => [o.jiraKey ?? `#${o.freshId}`, [o.outcome, o.message]]));
    assert.equal(byRecord['TEST-1'][0], 'NO_EVIDENCE');
    assert.equal(byRecord['#42'][0], 'NO_EVIDENCE');
    assert.deepEqual(byRecord['TEST-3'], ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-3 and Freshworks #44 were unlinked before the snapshot; link manually if still wanted']);
    assert.deepEqual(byRecord['TEST-4'], ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-4 and Freshworks #46 were unlinked before the snapshot; link manually if still wanted']);
    // A refused pair is decided once: its ticket, which claims only that issue, is not reported again.
    assert.equal(byRecord['#44'], undefined);
    assert.equal(byRecord['#46'], undefined);
  } finally {
    await f.close();
  }
});

test('negative evidence recorded under the old key of a moved issue blocks a field-only proof', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key' })]);
  try {
    // OLD-1 was unlinked from #42 (an UNLINK log entry under that key) and then moved to TEST-1.
    f.world.issue('TEST-1', { fields: { customfield_300: 42 } });
    f.world.aliases.set('OLD-1', 'TEST-1');
    f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'TEST-1' } } });
    f.db.addLog({ id: crypto.randomUUID(), integrationId: 'rule-1', jiraKey: 'OLD-1', freshId: 42, triggerSource: 'MANUAL', action: 'UNLINK', status: 'SUCCESS', message: 'Unlinked' });
    // The same through an audited removed token: #43 keeps the pairing note of the removed link, naming OLD-2.
    f.world.issue('TEST-2', { fields: { customfield_300: 43 } });
    f.world.aliases.set('OLD-2', 'TEST-2');
    const removed = crypto.randomUUID();
    f.world.ticket(43, { ticket: { custom_fields: { cf_jira_key: 'TEST-2' } }, conversations: [pairingNote('rule-1', removed, 'OLD-2')] });
    f.db.addAdminAudit({ actor: 'management-token', authMode: 'bearer', action: 'link.unlink', resourceType: 'integration', resourceId: 'rule-1',
      summary: { linkId: removed }, outcome: 200 });
    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    assert.deepEqual(f.outcomes().map(o => [o.outcome, o.message]), [
      ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-1 and Freshworks #42 were unlinked before the snapshot; link manually if still wanted'],
      ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-2 and Freshworks #43 were unlinked before the snapshot; link manually if still wanted']
    ]);
  } finally {
    await f.close();
  }
});

test('a record linked through a same-site connection that cannot be read needs review, unread; a readable holder is skipped', async t => {
  const f = await createFixture(t);
  try {
    const siblings = (name: string) => ({ jiraConnectionId: addJiraConnection(f.db, { name: `${name} Jira` }),
      freshConnectionId: addFreshConnection(f.db, { name: `${name} Freshworks` }) });
    // A readable pair of connections to the same sites links TEST-2 and #43: skipped without a word.
    f.db.saveIntegration(baseRule('sibling', { jiraProjectKey: 'OTHER', ...siblings('Sibling') }));
    f.db.saveSyncLink({ id: 'sibling-link', integrationId: 'sibling', jiraIssueId: '102', jiraIssueKey: 'TEST-2', freshTicketId: 43, lastSyncedAt: '' });
    // A pair whose configuration cannot be read (it may be another site) links TEST-1 and #42: both are reported.
    const broken = siblings('Broken');
    f.db.saveIntegration(baseRule('broken', { jiraProjectKey: 'OTHER', ...broken }));
    f.db.saveSyncLink({ id: 'broken-link', integrationId: 'broken', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' });
    f.rows.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id IN (?, ?)").run(broken.jiraConnectionId, broken.freshConnectionId);
    for (const [key, id] of [['TEST-1', 42], ['TEST-2', 43]] as const) {
      f.world.issue(key);
      f.world.ticket(id);
      f.world.pair(key, id);
    }
    const commentReads: string[] = [];
    f.world.hooks.getComments = key => { commentReads.push(key); };
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links().filter(link => link.integration_id === 'rule-1'), []);
    assert.deepEqual([commentReads, [...f.world.counts.getTicket.keys()]], [[], []], 'no record is read');
    const outcomes = f.outcomes();
    assert.deepEqual(outcomes.map(o => [o.outcome, o.jiraKey, o.freshId]), [['CONFLICT', 'TEST-1', null], ['CONFLICT', null, 42]]);
    assert.match(outcomes[0].message, /^Reconcile: needs manual review: Jira issue TEST-1 is already linked to Freshworks ticket #42 by integration 'Rule broken' \(broken\) through connection 'Broken Jira' \([^)]+\), whose configuration cannot be read, so it counts as the same Jira site; make connection 'Broken Jira' readable again first/);
    assert.match(outcomes[1].message, /^Reconcile: needs manual review: Freshworks ticket #42 is already linked to Jira issue TEST-1 by integration 'Rule broken' \(broken\) through connection 'Broken Freshworks' \([^)]+\), whose configuration cannot be read, so it counts as the same Freshworks account; make connection 'Broken Freshworks' readable again first/);
    assert.doesNotMatch(JSON.stringify(outcomes), /SECRET/);
    assert.deepEqual([task.totalItems, task.successItems, task.failedItems], [2, 0, 2]);
  } finally {
    await f.close();
  }
});

test("another rule's pairing token makes the record a conflict, naming the rule or how to recreate it", async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('rule-2', { jiraProjectKey: 'OTHER' })]);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42, 'rule-2');
    f.world.issue('TEST-2');
    f.world.ticket(43);
    f.world.pair('TEST-2', 43, 'lost-rule');
    f.world.pair('TEST-2', 43); // its own token does not outweigh the other one
    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    const messages = f.outcomes().map(o => o.message);
    assert.ok(messages.includes('Reconcile: needs manual review: Jira TEST-1 carries the pairing marker of rule "Rule rule-2" (rule-2); reconcile that rule'), messages.join('\n'));
    assert.ok(messages.includes('Reconcile: needs manual review: Jira TEST-2 carries the pairing marker of rule lost-rule, which is not in this database; ' +
      'recreate the rule with this id (POST /api/integrations with id and enabled:false) and reconcile it'), messages.join('\n'));
  } finally {
    await f.close();
  }
});

test('a field-only pair another rule could own is left for a manual link; with a token it is linked', async t => {
  const fields = { jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key' };
  // Disabled like every rule during the restore procedure: the state of the other rule does not matter.
  const f = await createFixture(t, [baseRule('rule-1', fields), baseRule('rule-2', { ...fields, enabled: false, jiraIssueType: '' })]);
  try {
    f.world.issue('TEST-1', { fields: { customfield_300: '42' } });
    f.world.ticket(42, { ticket: { custom_fields: { cf_jira_key: 'TEST-1' } } });
    f.world.issue('TEST-2', { fields: { customfield_300: '43' } });
    f.world.ticket(43, { ticket: { custom_fields: { cf_jira_key: 'TEST-2' } } });
    f.world.pair('TEST-2', 43);
    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links().map(link => link.jira_issue_key), ['TEST-2']);
    const [conflict, ...others] = f.outcomes();
    assert.deepEqual(others, [], 'the pair is reported once');
    assert.equal(conflict.message, 'Reconcile: needs manual review: Jira TEST-1 and Freshworks #42 name each other only in their fields, and another rule ' +
      'covers these records; link the pair manually under the right rule');
  } finally {
    await f.close();
  }
});

for (const direction of ['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  test(`${direction}: suppressed records are never lifted: both ignored is IGNORED, one ignored needs attention when the other can get a counterpart`, async t => {
    const f = await createFixture(t, [baseRule('rule-1', { direction })]);
    try {
      for (const [key, id] of [['TEST-1', 42], ['TEST-2', 43], ['TEST-3', 44]] as const) {
        f.world.issue(key);
        f.world.ticket(id);
        f.world.pair(key, id);
      }
      const ignore = (provider: 'JIRA' | 'FRESH', recordId: string, issueId: string | null, counterpart: string) =>
        f.rows.prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id, counterpart, reason)
          VALUES (?, 'rule-1', ?, ?, ?, ?, ?, 'unlinked by an operator')`).run(crypto.randomUUID(), provider,
          provider === 'JIRA' ? f.ids.jiraConnectionId : f.ids.freshConnectionId, recordId, issueId, counterpart);
      ignore('JIRA', 'TEST-1', '101', '42');
      ignore('FRESH', '42', null, 'TEST-1');
      ignore('JIRA', 'OLD-9', '102', '43'); // TEST-2, matched by issue id (it moved since)
      ignore('FRESH', '44', null, 'TEST-3');
      const task = await f.run();
      assertNoWrites(f);
      assert.deepEqual(f.links(), []);
      assert.equal((f.rows.prepare('SELECT COUNT(*) AS n FROM ignored_records').get() as any).n, 4, 'every suppression stays');
      // The other record gets a counterpart only when the rule discovers its side as new: a Jira -> Freshworks rule never
      // creates from a Freshworks ticket, a Freshworks -> Jira rule never from a Jira issue.
      const jiraSuppressed = direction === 'JIRA_TO_FRESH'
        ? ['IGNORED', 'SKIPPED', 'Reconcile: Jira TEST-2 is suppressed and the rule does not create counterparts for Freshworks #43; left unlinked']
        : ['ATTENTION', 'SKIPPED', 'Reconcile: needs manual review: Jira TEST-2 is suppressed; Freshworks #43 may get a counterpart when the rule is enabled; link manually if wanted'];
      const freshSuppressed = direction === 'FRESH_TO_JIRA'
        ? ['IGNORED', 'SKIPPED', 'Reconcile: Freshworks #44 is suppressed and the rule does not create counterparts for Jira TEST-3; left unlinked']
        : ['ATTENTION', 'SKIPPED', 'Reconcile: needs manual review: Freshworks #44 is suppressed; Jira TEST-3 may get a counterpart when the rule is enabled; link manually if wanted'];
      assert.deepEqual(f.outcomes().map(o => [o.outcome, o.status, o.message]), [
        ['IGNORED', 'SKIPPED', 'Reconcile: Jira TEST-1 and Freshworks #42 are proven a pair, but both were unlinked with re-creation suppressed; left unlinked'],
        jiraSuppressed,
        freshSuppressed
      ]);
      const review = [jiraSuppressed, freshSuppressed].map(([outcome]) => outcome === 'ATTENTION');
      assert.deepEqual([task.successItems, task.failedItems], [0, review.filter(Boolean).length]);
      assert.deepEqual(task.diagnostics!.map(diag => diag.status), ['SKIPPED', ...review.map(needed => needed ? 'FAILED' : 'SKIPPED')]);
    } finally {
      await f.close();
    }
  });
}

test("an open creation intent of the rule is resolved with the proven counterpart and removed by the link", async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('rule-2', { jiraProjectKey: 'OTHER' })]);
  try {
    // Each created record still carries its creation marker (the cleanup never ran): link() accepts it once resolved.
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'rule-1', f.ids.jiraConnectionId);
    f.world.issue('TEST-1');
    f.world.ticket(42, { ticket: { description: `<p>Help</p><p>${toFresh.marker}</p>` } });
    f.world.pair('TEST-1', 42);
    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '43', 'rule-1', f.ids.freshConnectionId);
    f.world.issue('TEST-2', { fields: { description: textToAdf(`Body\n${toJira.marker}`) } });
    f.world.ticket(43);
    f.world.pair('TEST-2', 43);
    // Another rule's open intent is not this reconcile's to resolve: the link is refused.
    f.world.issue('TEST-3');
    f.world.ticket(44);
    f.world.pair('TEST-3', 44);
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-3', 'rule-2', f.ids.jiraConnectionId);

    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links().map(link => [link.jira_issue_key, link.fresh_ticket_id]), [['TEST-1', 42], ['TEST-2', 43]]);
    assert.deepEqual(f.db.listCreationIntents().map(intent => [intent.direction, intent.sourceId, intent.integrationId, intent.remoteResult]),
      [['JIRA_TO_FRESH', 'TEST-3', 'rule-2', undefined]]);
    assert.deepEqual(f.linkLogs().map(log => log.payload.resolvedIntent), [
      [{ direction: 'JIRA_TO_FRESH', sourceId: 'TEST-1' }], [{ direction: 'FRESH_TO_JIRA', sourceId: '43' }]
    ]);
    assert.match(f.outcomes().find(o => o.jiraKey === 'TEST-3')!.message, /^Reconcile: needs manual review: Jira TEST-3 and Freshworks #44: A creation from Jira TEST-3 has an unknown outcome/);
  } finally {
    await f.close();
  }
});

test('an intent of the rule resolved for a pair whose link is then refused is open again', async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('rule-2', { jiraProjectKey: 'OTHER' })]);
  try {
    const intent = f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'rule-1', f.ids.jiraConnectionId);
    f.world.issue('TEST-1');
    f.world.ticket(42, { ticket: { description: `<p>Help</p><p>${intent.marker}</p>` } });
    f.world.pair('TEST-1', 42);
    // Another rule's open creation from #42: link() refuses the pair after the reconcile resolved TEST-1's intent.
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule-2', f.ids.freshConnectionId);
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    assert.deepEqual([task.successItems, task.failedItems], [0, 1]);
    assert.match(f.outcomes()[0].message, /^Reconcile: needs manual review: Jira TEST-1 and Freshworks #42: A creation from Freshworks #42 has an unknown outcome/);
    // Still unresolved, so it keeps blocking a second creation until an operator reviews it.
    const reopened = f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', f.ids.jiraConnectionId)!;
    assert.deepEqual([reopened.integrationId, reopened.marker, reopened.remoteResult, reopened.rejected], ['rule-1', intent.marker, undefined, false]);
    assert.deepEqual(f.db.listOpenCreationIntents().map(open => [open.direction, open.sourceId, open.integrationId]).sort(),
      [['FRESH_TO_JIRA', '42', 'rule-2'], ['JIRA_TO_FRESH', 'TEST-1', 'rule-1']]);
  } finally {
    await f.close();
  }
});

test('the Freshworks pass finds a pair whose issue moved out of the rule scope and links it; a sub-task partner is refused', async t => {
  const f = await createFixture(t);
  try {
    // OLD-7 moved to project Q as Q-9: the Jira listing of TEST never sees it, getIssue follows the move.
    f.world.issue('Q-9', { id: '700', fields: { project: { key: 'Q' } } });
    f.world.aliases.set('OLD-7', 'Q-9');
    f.world.ticket(42);
    const linkId = crypto.randomUUID();
    f.world.issues.get('Q-9')!.comments.push(pairingComment('rule-1', linkId, 42));
    f.world.tickets.get(42)!.conversations.push(pairingNote('rule-1', linkId, 'OLD-7'));
    // A sub-task with a pairing token: never linked as a record of its own.
    f.world.issue('TEST-5', { fields: { issuetype: { name: 'Sub-task', subtask: true } } });
    f.world.ticket(43);
    f.world.pair('TEST-5', 43);

    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links().map(link => [link.jira_issue_key, link.jira_issue_id, link.fresh_ticket_id]), [['Q-9', '700', 42]]);
    assert.deepEqual(f.outcomes().map(o => [o.outcome, o.message]), [
      ['CONFLICT', 'Reconcile: needs manual review: Jira TEST-5 and Freshworks #43: A Jira sub-task cannot be linked as a record of its own']
    ]);
    assert.deepEqual(task.diagnostics!.map(diag => diag.itemKey), ['Q-9 ↔ #42', 'TEST-5 ↔ #43']);
  } finally {
    await f.close();
  }
});

for (const [direction, jiraReported, freshListed] of [['BIDIRECTIONAL', true, true], ['JIRA_TO_FRESH', true, false], ['FRESH_TO_JIRA', false, true]] as const) {
  test(`${direction}: records without evidence are reported only where enabling the rule would create a counterpart`, async t => {
    const f = await createFixture(t, [baseRule('rule-1', { direction })]);
    try {
      f.world.issue('TEST-1');
      f.world.ticket(42);
      const task = await f.run();
      assertNoWrites(f);
      assert.equal(f.world.listings.length, freshListed ? 1 : 0);
      const expected = [
        ...(jiraReported ? [['NO_EVIDENCE', 'SKIPPED', 'Reconcile: Jira TEST-1 has no pairing evidence: enabling the rule creates a Freshworks ticket for it unless its filters exclude it']] : []),
        ...(freshListed ? [['NO_EVIDENCE', 'SKIPPED', 'Reconcile: Freshworks #42 has no pairing evidence: enabling the rule creates a Jira issue for it unless its filters exclude it']] : [])
      ];
      assert.deepEqual(f.outcomes().map(o => [o.outcome, o.status, o.message]), expected);
      assert.equal(task.totalItems, freshListed ? 2 : 1, 'a silent Jira record is still examined');
      assert.equal(task.processedItems, task.totalItems);
      assert.match(f.reconcileLogs().at(-1).message, new RegExp(`0 linked, 0 need review, ${expected.length} without evidence`));
    } finally {
      await f.close();
    }
  });
}

test('a rate limit inside the link pauses only its site and the pair is linked after the pause', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    let pausedJira = -1;
    f.world.hooks.getTicket = (id, call) => {
      // 1st read: the proof; 2nd: inside link().
      if (id === 42 && call === 2) {
        throw Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } }, connectionId: f.ids.freshConnectionId });
      }
      if (id === 42 && call === 3) pausedJira = f.pause.remainingMs(f.ids.jiraConnectionId);
    };
    const task = await f.run();
    assertNoWrites(f);
    assert.equal(task.successItems, 1);
    assert.equal(f.links().length, 1);
    assert.deepEqual([...f.pause.pauseCounts().keys()], [f.ids.freshConnectionId], 'only the Freshworks site was paused');
    assert.equal(pausedJira, 0, 'the Jira site was never held');
    assert.ok(f.delays.reduce((sum, ms) => sum + ms, 0) >= 30_000, 'it waited for the pause');
  } finally {
    await f.close();
  }
});

test('a link refused because a record is being processed is retried after 5 seconds', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    f.db.enqueuePollingEntities('rule-1', 'JIRA_TO_FRESH', ['TEST-1']);
    f.rows.prepare("UPDATE queue_jobs SET status = 'PROCESSING'").run();
    f.afterSleep.push(() => f.rows.prepare("UPDATE queue_jobs SET status = 'COMPLETED'").run());
    const task = await f.run();
    assertNoWrites(f);
    assert.equal(task.successItems, 1);
    assert.deepEqual(f.delays, [1000, 1000, 1000, 1000, 1000], 'one 5-second wait, in slices');
  } finally {
    await f.close();
  }
});

test('a Freshdesk listing at its page cap fails the task with the timestamp to resume from; links made are kept', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { freshTicketType: 'Incident' })], { platform: 'freshdesk' });
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    // Every page is full; only #42 is in the rule's scope (the rest is of another type).
    f.world.hooks.freshListing = page => Array.from({ length: 30 }, (_, i) => ({ id: 1000 + page * 30 + i, type: 'Problem',
      updated_at: new Date(Date.parse(SINCE) + page * 1000).toISOString() }));
    const task = await f.run();
    assertNoWrites(f);
    assert.equal(f.world.listings.length, 300);
    const reached = new Date(Date.parse(SINCE) + 300_000).toISOString();
    const reason = `Freshworks listing incomplete at ${reached}; the links made so far are kept; run reconcile again with since=${reached}`;
    assert.equal(task.status, 'FAILED');
    assert.deepEqual(task.errors, [reason]);
    assert.deepEqual(f.links().map(link => link.jira_issue_key), ['TEST-1']);
    const last = f.reconcileLogs().at(-1);
    assert.deepEqual([last.status, last.message, last.error], ['FAILED', `Link reconcile stopped: ${reason}; 1 linked, 0 need review, 0 without evidence`, reason]);
  } finally {
    await f.close();
  }
});

for (const platform of ['freshdesk', 'freshservice'] as const) {
  test(`a failed ${platform} listing names ${platform === 'freshdesk' ? 'the last updated_at reached' : 'the window start'} to run again from`, async t => {
    const f = await createFixture(t, [baseRule('rule-1', { freshTicketType: 'Incident' })], { platform });
    try {
      // Page 1 is full (out of the rule's scope); page 2 fails. Freshservice does not list by updated_at, so an unread
      // page can hold an earlier update than the last one read.
      f.world.hooks.freshListing = page => {
        if (page === 2) throw Object.assign(new Error('Bad Request'), { response: { status: 400 } });
        return Array.from({ length: 30 }, (_, i) => ({ id: 1000 + i, type: 'Problem', updated_at: `2026-12-01T11:${String(15 + i).padStart(2, '0')}:00Z` }));
      };
      const task = await f.run();
      assertNoWrites(f);
      const at = platform === 'freshdesk' ? '2026-12-01T11:44:00.000Z' : SINCE;
      assert.equal(task.status, 'FAILED');
      assert.deepEqual(f.world.listings, [`${SINCE} p1`, `${SINCE} p2`]);
      assert.match(task.errors![0], /^Freshworks listing failed: /);
      assert.equal(task.errors!.at(-1), `Freshworks listing incomplete at ${at}; the links made so far are kept; run reconcile again with since=${at}`);
    } finally {
      await f.close();
    }
  });
}

test('the Jira listing recomputes its window before every request and never sends a page token', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH' })]);
  try {
    for (let n = 1; n <= 120; n++) f.world.issue(`TEST-${n}`, { comments: [] });
    f.world.hooks.onSearch = () => { f.clock.now += 10 * 60_000; };
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.world.searches.map(search => search.token), [undefined, undefined, undefined]);
    assert.deepEqual(f.world.searches.map(search => search.jql), [
      'project = "TEST" AND issuetype = "Task" AND updated >= "-61m" ORDER BY key ASC',
      'project = "TEST" AND issuetype = "Task" AND updated >= "-71m" AND key > "TEST-50" ORDER BY key ASC',
      'project = "TEST" AND issuetype = "Task" AND updated >= "-81m" AND key > "TEST-100" ORDER BY key ASC'
    ]);
    assert.equal(task.totalItems, 120);
    assert.equal(task.status, 'COMPLETED');
  } finally {
    await f.close();
  }
});

test('a short Jira page that is not the last is followed by the next request', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH' })]);
  try {
    for (const [key, id] of [['TEST-1', 41], ['TEST-2', 42]] as const) {
      f.world.issue(key);
      f.world.ticket(id);
      f.world.pair(key, id);
    }
    // Jira may return fewer than maxResults on a page that is not the last: one issue per page, isLast false on the first.
    const original = f.world.jiraClient.searchIssues;
    (f.world.jiraClient as any).searchIssues = (jql: string, startAt: number, _max: number, fields: string[], token?: string) =>
      original(jql, startAt, 1, fields, token);
    const task = await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.world.searches.map(search => /AND key > "TEST-1"/.test(search.jql)), [false, true]);
    assert.deepEqual(f.links().map(link => [link.jira_issue_key, link.fresh_ticket_id]), [['TEST-1', 41], ['TEST-2', 42]]);
    assert.deepEqual([task.status, task.totalItems, task.successItems], ['COMPLETED', 2, 2]);
  } finally {
    await f.close();
  }
});

test('a repeated key or a failed search ends the task FAILED with a fixed reason', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH' })]);
  try {
    f.world.issue('TEST-1');
    const original = f.world.jiraClient.searchIssues;
    (f.world.jiraClient as any).searchIssues = async (...args: Parameters<typeof original>) => {
      const page = await original(...args);
      return { ...page, issues: [...page.issues, ...page.issues] };
    };
    let task = await f.run();
    assert.equal(task.status, 'FAILED');
    assert.deepEqual(task.errors, ['Jira listing incomplete (a key was returned twice); the links made so far are kept; run reconcile again']);

    (f.world.jiraClient as any).searchIssues = async () => { throw Object.assign(new Error('secret upstream text'), { response: { status: 400, data: { errorMessages: ['bad JQL'] } } }); };
    task = await f.run();
    assert.equal(task.status, 'FAILED');
    assert.equal(task.errors!.at(-1), 'Jira listing incomplete (the search failed); the links made so far are kept; run reconcile again');
    assertNoWrites(f);
  } finally {
    await f.close();
  }
});

test('a rerun is idempotent: linked pairs are no candidates and nothing is linked twice', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    await f.run();
    const second = await f.run();
    assertNoWrites(f);
    assert.deepEqual([second.status, second.totalItems, second.successItems], ['COMPLETED', 0, 0]);
    assert.equal(f.links().length, 1);
    assert.equal(f.linkLogs().length, 1);
  } finally {
    await f.close();
  }
});

test('a cancelled reconcile stops between candidates and ends CANCELLED', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.issue('TEST-2');
    f.world.ticket(42);
    f.world.pair('TEST-2', 42);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    f.world.hooks.getComments = async key => {
      if (key === 'TEST-1') { entered(); await gate; }
    };
    const res = await f.reconcile({ since: SINCE });
    assert.equal(res.statusCode, 202);
    await reading;
    assert.equal((await f.call('POST', `/api/migration/cancel/${res.json().task.id}`)).statusCode, 200);
    release();
    await f.settle();
    const task = f.db.getMigrationTask(res.json().task.id)!;
    assert.equal(task.status, 'CANCELLED');
    assert.deepEqual(f.links(), [], 'TEST-2 was never reached');
    assert.equal(f.reconcileLogs().at(-1).message, 'Link reconcile cancelled: 0 linked, 0 need review, 1 without evidence');
    assertNoWrites(f);
  } finally {
    await f.close();
  }
});

test('a cancelled reconcile keeps the rule from being enabled until the record in flight is done (JFSHD-152)', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    f.world.issue('TEST-2');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    f.world.hooks.getComments = async key => {
      if (key === 'TEST-1') { entered(); await gate; }
    };
    const enable = () => f.call('POST', '/api/integrations', { ...f.db.getIntegration('rule-1'), enabled: true });
    const res = await f.reconcile({ since: SINCE });
    assert.equal(res.statusCode, 202);
    const taskId = res.json().task.id;
    await reading;
    assert.equal((await f.call('POST', `/api/migration/cancel/${taskId}`)).statusCode, 200);
    assert.equal(f.db.getMigrationTask(taskId)!.status, 'CANCELLING');
    const refused = await enable();
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, 'A link reconcile is running or being cancelled for this rule; wait for it to stop (cancel it if it is running) before enabling the rule');
    assert.equal(f.db.getIntegration('rule-1')!.enabled, false);
    assert.equal((await f.call('POST', `/api/migration/cancel/${taskId}`)).statusCode, 404, 'a second cancel finds nothing running');
    assert.equal((await f.reconcile({ since: SINCE })).statusCode, 409, 'no second task of the rule while it drains');

    release();
    await f.settle();
    assert.equal(f.db.getMigrationTask(taskId)!.status, 'CANCELLED');
    assert.equal(f.reconcileLogs().at(-1).message, 'Link reconcile cancelled: 0 linked, 0 need review, 1 without evidence');
    assert.equal((await enable()).statusCode, 200);
    assert.equal(f.db.getIntegration('rule-1')!.enabled, true);
    assertNoWrites(f);
  } finally {
    await f.close();
  }
});

test('a cancel that arrives after the reconcile wrote its final status leaves that status (JFSHD-152)', async t => {
  const f = await createFixture(t);
  try {
    f.world.issue('TEST-1');
    const addLog = f.db.addLog.bind(f.db);
    const cancels: boolean[] = [];
    // The reconcile is still registered as running here: its final save is done, its cleanup not yet.
    t.mock.method(f.db, 'addLog', (entry: Parameters<AppDatabase['addLog']>[0]) => {
      addLog(entry);
      if (entry.message.startsWith('Link reconcile finished')) {
        for (const id of [...(f.migration as any).runningTasks]) cancels.push(f.migration.cancelMigration(id));
      }
    });
    const task = await f.run();
    assert.deepEqual(cancels, [false]);
    assert.equal(task.status, 'COMPLETED');
    assert.equal(f.db.markMigrationStopping(task.id, 'CANCELLING'), false);
    assert.equal(f.db.getMigrationTask(task.id)!.status, 'COMPLETED');
  } finally {
    await f.close();
  }
});

test('an unrecognised pairing comment needs review; an unknown bot account is reported once and fields still prove a pair', async t => {
  const fields = { jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key' };
  const f = await createFixture(t, [baseRule('rule-1', fields)]);
  try {
    f.world.issue('TEST-1');
    f.world.ticket(42);
    f.world.pair('TEST-1', 42);
    // An agent edited the pairing note (Freshworks keeps the bot as its author).
    const note = f.world.tickets.get(42)!.conversations.at(-1);
    note.body_text = note.body_text.replace('Paired with', 'Paired with (edited)');
    note.body = note.body.replace('Paired with', 'Paired with (edited)');
    await f.run();
    assertNoWrites(f);
    assert.deepEqual(f.links(), []);
    assert.deepEqual(f.outcomes().map(o => o.message), [
      'Reconcile: needs manual review: Jira TEST-1 names Freshworks #42, whose pairing comment is not recognised',
      'Reconcile: needs manual review: Freshworks #42 has a pairing comment that is not recognised'
    ]);
  } finally {
    await f.close();
  }

  const g = await createFixture(t, [baseRule('rule-1', fields)], { jira: { serviceAccountId: undefined } });
  try {
    g.world.issue('TEST-1');
    g.world.ticket(42);
    g.world.pair('TEST-1', 42);
    g.world.issue('TEST-2', { fields: { customfield_300: 43 } });
    g.world.ticket(43, { ticket: { custom_fields: { cf_jira_key: 'TEST-2' } } });
    const task = await g.run();
    assertNoWrites(g);
    assert.deepEqual(g.links().map(link => link.jira_issue_key), ['TEST-2']);
    assert.deepEqual(task.errors, ['Jira bot account id unknown: pairing comments cannot be checked; verify the connection']);
    assert.deepEqual(g.outcomes().map(o => [o.outcome, o.message]), [
      ['NO_EVIDENCE', 'Reconcile: Jira TEST-1 has no pairing evidence: enabling the rule creates a Freshworks ticket for it unless its filters exclude it'],
      ['CONFLICT', 'Reconcile: needs manual review: Freshworks #42 has one-sided evidence (names Jira TEST-1)']
    ]);
  } finally {
    await g.close();
  }
});

test('an unexpected error ends the task FAILED and keeps the errors recorded before it', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH' })], { jira: { serviceAccountId: undefined } });
  try {
    f.world.issue('TEST-1'); // its outcome saves the unknown bot account error on the task
    f.world.issue('TEST-2');
    const original = f.db.getSyncLinkByJiraKey.bind(f.db);
    t.mock.method(f.db, 'getSyncLinkByJiraKey', (connectionId: string, key: string) => {
      if (key === 'TEST-2') throw new Error('database disk image is malformed');
      return original(connectionId, key);
    });
    const task = await f.run();
    assertNoWrites(f);
    const failed = f.reconcileLogs().at(-1);
    assert.match(failed.message, /^Link reconcile failed: /);
    assert.equal(task.status, 'FAILED');
    assert.deepEqual(task.errors, ['Jira bot account id unknown: pairing comments cannot be checked; verify the connection', failed.error]);
  } finally {
    await f.close();
  }
});

test('an unexpected error before the first outcome keeps the errors recorded at the start', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH' })], { jira: { serviceAccountId: undefined } });
  try {
    f.world.issue('TEST-1');
    t.mock.method(f.db, 'getSyncLinkByJiraKey', () => { throw new Error('database disk image is malformed'); });
    const task = await f.run();
    assertNoWrites(f);
    const failed = f.reconcileLogs().at(-1);
    assert.equal(task.status, 'FAILED');
    assert.deepEqual(task.errors, ['Jira bot account id unknown: pairing comments cannot be checked; verify the connection', failed.error]);
  } finally {
    await f.close();
  }
});

test('a restart fails a running reconcile with its own next step; a running migration keeps its text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-restart-'));
  try {
    const file = path.join(dir, 'sync.db');
    const before = new AppDatabase(file);
    before.saveIntegration(baseRule('rule-1'));
    for (const kind of ['RECONCILE', 'MIGRATION'] as const) {
      before.createMigrationTask({ id: kind, integrationId: 'rule-1', kind, direction: 'BIDIRECTIONAL', totalItems: 0, processedItems: 0,
        successItems: 0, failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
    }
    before.close();
    const after = new AppDatabase(file);
    try {
      assert.deepEqual(['RECONCILE', 'MIGRATION'].map(id => [after.getMigrationTask(id)!.status, after.getMigrationTask(id)!.errors]), [
        ['FAILED', ['Link reconcile interrupted by server restart; run it again before enabling the rule']],
        ['FAILED', ['Migration interrupted by server restart; start a new migration to resume.']]
      ]);
    } finally {
      after.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
