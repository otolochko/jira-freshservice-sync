import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { textToAdf } from '../services/jira/adfHelper.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule, PairLinkRow } from '../types/index.js';

/** The two bulk link routes (JFSHD-185): what the check finds, what the link stores, and what stops either. */

const TOKEN = 'bulk-link-token';
/** In every text a provider holds or answers with: none of it may leave Sync Hub's own texts. */
const SECRET = 'SECRET-CUSTOMER-DATA';

const baseRule = (id: string, over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id, name: `Rule ${id}`, enabled: false, jiraProjectKey: 'SD', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: true },
  subtaskSync: { enabled: false }, fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
  syncComments: true, syncAttachments: true, syncInternalNotes: true, syncInlineImages: false, pairingCommentEnabled: true,
  createdAt: '', updatedAt: '', ...over
});

const TABLES = ['sync_links', 'synced_comments', 'synced_attachments', 'synced_tasks', 'queue_jobs', 'sync_logs', 'creation_intents', 'ignored_records', 'side_effect_intents'];

/** Issues SD-1… with ids 1001… and tickets 1…; a read can be made to fail or to do something first. */
async function createFixture(t: TestContext, rules: IntegrationRule[] = [baseRule('rule-1')]) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const clock = { now: Date.parse('2026-12-28T10:00:00Z') };
  const rateLimitPause = new RateLimitPause(() => clock.now);
  const syncEngine = new SyncEngine(db, alertService, rateLimitPause);
  const migrationEngine = new MigrationEngine(db, syncEngine, rateLimitPause);
  const output: string[] = [];
  const app = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { output.push(line); } } } });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine, rateLimitPause });
  await app.ready();
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, (...args: unknown[]) => { output.push(args.map(String).join(' ')); });

  const ids = { jiraConnectionId: addJiraConnection(db, { name: 'Jira' }), freshConnectionId: addFreshConnection(db, { name: 'Helpdesk' }) };
  for (const rule of rules) saveConnectedIntegration(db, rule, { ...ids, ...pick(rule) });

  const reads: string[] = [];
  const writes: string[] = [];
  const world = {
    /** Overrides of a record, by key or id. */
    issues: {} as Record<string, any>,
    tickets: {} as Record<number, any>,
    /** Runs before a read answers, with `jira SD-1`, `fresh 1`, `comments SD-1`, `conversations 1`, `tasks 1` or `account`. */
    before: (_read: string): void | Promise<void> => {},
    tasks: [] as any[]
  };
  const read = async <T>(name: string, answer: () => T): Promise<T> => {
    reads.push(name);
    await world.before(name);
    return answer();
  };
  const jiraClient = {
    getIssue: (key: string) => read(`jira ${key}`, () => {
      const n = Number(key.split('-')[1]);
      const over = world.issues[key] ?? {};
      return { id: String(1000 + n), key, ...over, fields: {
        summary: `${SECRET} issue ${n}`, description: textToAdf(SECRET), status: { name: 'Open' }, priority: { name: 'High' }, project: { key: 'SD' },
        issuetype: { name: 'Task', subtask: false }, attachment: [{ id: `att-${n}`, filename: `${SECRET}.txt`, size: 5 }], subtasks: [], ...over.fields } };
    }),
    getComments: (key: string) => read(`comments ${key}`, () => [{ id: `c-${key}`, body: textToAdf(SECRET) }]),
    updateIssue: async () => { writes.push('jira.updateIssue'); },
    createRemoteLink: async () => { writes.push('jira.createRemoteLink'); },
    addComment: async () => { writes.push('jira.addComment'); return { id: 'x' }; }
  };
  const freshClient = {
    getTicket: (id: number) => read(`fresh ${id}`, () => ({ id, subject: `${SECRET} ticket ${id}`, description: `<p>${SECRET}</p>`, status: 2, priority: 2,
      custom_fields: {}, attachments: [], ...world.tickets[id] })),
    getConversations: (id: number) => read(`conversations ${id}`, () => [{ id: 5000 + id, body: SECRET, body_text: SECRET, private: true, attachments: [] }]),
    getTasks: (id: number) => read(`tasks ${id}`, () => world.tasks),
    diagnosticRead: (path: string) => read('account', () => { assert.equal(path, '/api/v2/agents/me'); return { agent: { id: 1 } }; }),
    updateTicket: async () => { writes.push('fresh.updateTicket'); },
    addNote: async () => { writes.push('fresh.addNote'); return { id: 1 }; }
  };
  t.mock.method(syncEngine, 'getClients', (integrationId: string) => {
    const rule = db.getIntegration(integrationId);
    return rule?.jiraConnectionId && rule.freshConnectionId
      ? { jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId, jiraClient, freshClient } as any : null;
  });

  const raw = (db as any).db;
  const post = (url: string, payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
    app.inject({ method: 'POST', url, headers, payload: payload as object });
  const url = (id = 'rule-1') => `/api/integrations/${id}/links/bulk`;
  const fixture = {
    db, raw, ids, clock, world, reads, writes, output, rateLimitPause, syncEngine, post, url,
    check: (pairs: unknown[], id?: string) => post(url(id) + '/check', { pairs }),
    link: (pairs: unknown[], basis: string, id?: string) => post(url(id), { pairs, basis }),
    basis: async (id?: string) => (await post(url(id) + '/check', { pairs: [{ jiraKey: 'SD-999', freshTicketId: 999 }] })).json().basis as string,
    /** An answer of a provider with a text that must stay out of Sync Hub's. */
    fail: (site: 'jira' | 'fresh', status: number, headers: Record<string, string> = {}) => {
      throw Object.assign(new Error(`${SECRET} HTTP ${status}`), { connectionId: site === 'jira' ? ids.jiraConnectionId : ids.freshConnectionId,
        response: { status, headers, data: { message: SECRET, errorMessages: [SECRET] } } });
    },
    dump: () => JSON.stringify(TABLES.map(table => raw.prepare(`SELECT * FROM ${table}`).all())),
    saveLink: (key: string, ticket: number, issueId = String(1000 + Number(key.split('-')[1])), integrationId = 'rule-1') =>
      db.saveSyncLink({ id: `link-${key}-${ticket}`, integrationId, jiraIssueId: issueId, jiraIssueKey: key, freshTicketId: ticket, lastSyncedAt: '' }),
    ignore: (provider: 'JIRA' | 'FRESH', recordId: string, issueId: string | null = null) => raw.prepare(
      'INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`${provider}-${recordId}`, 'rule-1', provider, provider === 'JIRA' ? ids.jiraConnectionId : ids.freshConnectionId, recordId, issueId),
    links: () => (raw.prepare('SELECT jira_issue_key AS k, fresh_ticket_id AS t FROM sync_links ORDER BY rowid').all() as any[]).map(row => `${row.k}/${row.t}`)
  };
  t.after(async () => {
    await migrationEngine.stop();
    await app.close();
    db.close();
    // Such as a route that goes on after its answer was sent: the caller sees nothing of it.
    assert.deepEqual(output.filter(line => /"level":[56]0/.test(line)), [], 'no error in the server log');
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  return fixture;
}

/** The connections a test rule names itself. */
const pick = (rule: IntegrationRule) => Object.fromEntries(Object.entries({ jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId }).filter(([, id]) => id));

const pairOf = (n: number, ticket = n) => ({ jiraKey: `SD-${n}`, freshTicketId: ticket });
const pairsOf = (count: number) => Array.from({ length: count }, (_, i) => pairOf(i + 1));
const statuses = (rows: PairLinkRow[]) => rows.map(row => `${row.jiraKey}/${row.freshTicketId} ${row.status}`);

test('both routes validate the body, the rule, its connections and the caller', async t => {
  const f = await createFixture(t);
  f.db.saveIntegration(baseRule('no-connections', { jiraConnectionId: null, freshConnectionId: null }));
  const one = [pairOf(1)];
  for (const pairs of [undefined, [], pairsOf(11), [pairOf(1), pairOf(1, 2)], [pairOf(1), { jiraKey: 'sd-1', freshTicketId: 2 }], [pairOf(1), pairOf(2, 1)],
    [{ jiraKey: 'SD' , freshTicketId: 1 }], [{ jiraKey: 'SD-0', freshTicketId: 1 }], [{ jiraKey: 'SD-1', freshTicketId: 0 }], [{ jiraKey: 'SD-1' }], [{ ...pairOf(1), extra: 1 }]]) {
    assert.equal((await f.post(f.url() + '/check', { pairs })).statusCode, 400, JSON.stringify(pairs));
    assert.equal((await f.post(f.url(), { pairs, basis: 'b' })).statusCode, 400, JSON.stringify(pairs));
  }
  assert.equal((await f.post(f.url(), { pairs: one })).statusCode, 400, 'a link names the basis of its check');
  assert.equal((await f.post(f.url() + '/check', { pairs: one, basis: 'b' })).statusCode, 400);
  for (const [url, payload] of [[f.url() + '/check', { pairs: one }], [f.url(), { pairs: one, basis: 'b' }]] as const) {
    assert.equal((await f.post(url, payload, {})).statusCode, 401);
    const missing = await f.post(url.replace('rule-1', 'missing'), payload);
    assert.deepEqual([missing.statusCode, missing.json().error], [404, 'Integration not found']);
    assert.equal((await f.post(url.replace('rule-1', 'no-connections'), payload)).statusCode, 400);
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual((await f.check([{ jiraKey: ' sd-1 ', freshTicketId: '1' }])).json().rows.map((row: PairLinkRow) => [row.jiraKey, row.freshTicketId]), [['SD-1', 1]]);
});

test('a connection that cannot be read is a 409 with the fixed reason', async t => {
  const f = await createFixture(t);
  t.mock.method(f.syncEngine, 'getClients', SyncEngine.prototype.getClients.bind(f.syncEngine));
  f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN' WHERE id = ?").run(f.ids.jiraConnectionId);
  for (const res of [await f.check([pairOf(1)]), await f.link([pairOf(1)], 'b')]) {
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /cannot be read/);
    assert.doesNotMatch(res.body, /SECRET/);
  }
});

test('the check tells every case apart, stores nothing and reads no comments', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true } }), baseRule('rule-2', { name: 'Old rule' })]);
  const sibling = addJiraConnection(f.db, { name: 'Jira again' });
  saveConnectedIntegration(f.db, baseRule('rule-3', { name: 'Same site' }), { jiraConnectionId: sibling, freshConnectionId: addFreshConnection(f.db, { config: { domain: 'other.freshservice.com' } }) });

  f.saveLink('SD-2', 2);
  f.saveLink('OLD-3', 3, '1003');
  f.saveLink('OLD-4', 400, '1004');
  f.saveLink('SD-500', 5);
  f.saveLink('SD-6', 6, undefined, 'rule-2');
  f.saveLink('SD-7', 700, undefined, 'rule-3');
  f.ignore('JIRA', 'OLD-8', '1008');
  f.ignore('FRESH', '9');
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'SD-10', 'rule-1', f.ids.jiraConnectionId);
  const marker = f.db.beginCreationIntent('FRESH_TO_JIRA', '1100', 'rule-1', f.ids.freshConnectionId).marker;
  f.world.issues = {
    'SD-11': { fields: { description: textToAdf(`x ${marker}`) } },
    'SD-12': { fields: { subtasks: [{ key: 'SD-1200' }] } },
    'SD-13': { key: 'HIDDEN-13', fields: { project: { key: 'HIDDEN' } } },
    'SD-14': { fields: { issuetype: { name: SECRET } } },
    'SD-15': { fields: { issuetype: { name: 'Task', subtask: true } } },
    'SD-21': { key: 'SD-2100' }
  };
  f.world.tickets = { 17: { deleted: true } };
  f.world.before = read => {
    if (read === 'jira SD-16') f.fail('jira', 404);
    if (read === 'fresh 18') f.fail('fresh', 404);
    if (read === 'fresh 19') f.fail('fresh', 403);
    if (read === 'jira SD-20') f.fail('jira', 500);
  };

  const before = f.dump();
  const rows: PairLinkRow[] = [];
  for (const batch of [pairsOf(10), pairsOf(21).slice(10, 20), [pairOf(21)]]) {
    const res = await f.check(batch);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().stopped, null);
    rows.push(...res.json().rows);
  }
  const row = (n: number) => rows.find(item => item.jiraKey === `SD-${n}`)!;
  assert.deepEqual(rows.map(item => item.status), ['READY', 'ALREADY_LINKED', 'ALREADY_LINKED', 'CONFLICT', 'CONFLICT', 'CONFLICT', 'CONFLICT', 'IGNORED', 'IGNORED', 'CREATING',
    'CREATING', 'SUBTASKS', 'OUT_OF_SCOPE', 'OUT_OF_SCOPE', 'OUT_OF_SCOPE', 'NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND', 'NO_ACCESS', 'FAILED', 'READY']);
  assert.deepEqual(row(1), { ...pairOf(1), status: 'READY', reason: '', jiraIssueId: '1001',
    jiraUrl: 'https://test.atlassian.net/browse/SD-1', freshUrl: 'https://test.freshservice.com/helpdesk/tickets/1' });
  assert.equal(row(3).reason, 'Linked as OLD-3', 'a moved issue is recognised by its id, as those of rows 4 and 8 are');
  assert.equal(row(4).reason, 'Jira issue SD-4 is already linked with Freshworks ticket #400');
  assert.equal(row(5).reason, 'Freshworks ticket #5 is already linked with Jira issue SD-500');
  assert.match(row(6).reason, /already linked with each other by the rule "Old rule"/);
  assert.match(row(7).reason, /'Same site'.*'Jira again'.*same Jira site/);
  assert.match(row(8).reason, /SD-8 is one of the ignored records/);
  assert.match(row(9).reason, /#9 is one of the ignored records/);
  assert.match(row(10).reason, /unknown outcome/);
  assert.match(row(11).reason, /creation intent \[marker\]/);
  assert.match(row(12).reason, /1 existing sub-tasks and tasks/);
  for (const n of [13, 14, 15]) assert.equal(row(n).reason, 'This rule syncs only "Task" issues of project SD, and no sub-tasks');
  assert.match(row(16).reason, /SD-16 not found, or hidden from the connection's account/);
  assert.equal(row(18).jiraIssueId, '1018', 'known without its ticket, so another key of the issue in the file is still found');
  assert.equal(row(19).reason, "Freshworks does not let the connection's account read this record (HTTP 403)");
  assert.equal(row(20).reason, 'Reading the pair from Jira failed (HTTP 500); check the row again');
  assert.deepEqual([row(21).reason, row(21).jiraIssueId], ['The issue is SD-2100 now', '1021']);

  assert.equal(f.dump(), before, 'a check stores nothing');
  assert.deepEqual(f.writes, []);
  assert.ok(!f.reads.some(read => /^(comments|conversations)/.test(read)), 'the inventory is read only by the link');
  assert.ok(!f.reads.includes('jira SD-2'), 'a link stored under the key costs no request');
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(`${SECRET}|HIDDEN|${marker}`));
});

test('the link stores each pair as a single link without artifacts does, and writes nothing remote', async t => {
  const f = await createFixture(t);
  const single = await f.post('/api/integrations/rule-1/links', { ...pairOf(50), pairingArtifacts: false });
  assert.equal(single.statusCode, 201, single.body);
  const res = await f.link(pairsOf(10), await f.basis());
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(statuses(res.json().rows), pairsOf(10).map(pair => `${pair.jiraKey}/${pair.freshTicketId} LINKED`));
  assert.equal(res.json().stopped, null);
  assert.deepEqual(f.links(), ['SD-50/50', ...pairsOf(10).map(pair => `${pair.jiraKey}/${pair.freshTicketId}`)]);

  const [bySingle, byBulk] = [50, 1].map(n => {
    const link = f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, n)!;
    const seeds = ['synced_comments', 'synced_attachments'].map(table => f.raw.prepare(`SELECT * FROM ${table} WHERE sync_link_id = ?`).all(link.id)
      .map(({ id: _id, sync_link_id: _link, created_at: _created, synced_at: _synced, ...rest }: any) => rest));
    // The connection ids stay out of the text: a random id can hold one of these numbers by chance.
    const text = JSON.stringify([link.metadata, seeds]).replaceAll(String(1000 + n), 'ISSUE').replaceAll(String(5000 + n), 'NOTE')
      .replaceAll(`SD-${n}`, 'KEY').replaceAll(`att-${n}`, 'ATT').replace(/(issue|ticket) \d+/g, '$1');
    return [link.integrationId, link.jiraConnectionId, link.freshConnectionId, text];
  });
  assert.deepEqual(byBulk, bySingle, 'same connections, baselines, signatures and seeds');

  assert.deepEqual(f.writes, [], 'no comment, note, link or field, although the rule configures them');
  assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM queue_jobs').get().n, 0, 'no sync is queued');
  const logs = f.raw.prepare("SELECT * FROM sync_logs WHERE action = 'LINK' AND jira_key <> 'SD-50'").all() as any[];
  assert.equal(logs.length, 10);
  const { actor, source, pairingArtifacts, initialDirection } = JSON.parse(logs[0].payload);
  assert.deepEqual({ actor, source, pairingArtifacts, initialDirection }, { actor: 'bearer', source: 'CSV', pairingArtifacts: false, initialDirection: 'NONE' });
});

test('the link repeats every check: refused pairs are not linked and an ignored record stays ignored', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true } })]);
  const basis = await f.basis();
  // All were ready in the check; the records changed since.
  f.saveLink('SD-2', 200);
  f.ignore('JIRA', 'OLD-3', '1003');
  f.ignore('FRESH', '4');
  f.world.issues = { 'SD-5': { fields: { subtasks: [{ key: 'SD-500' }] } }, 'SD-6': { fields: { project: { key: 'OTHER' } } } };
  const ignored = JSON.stringify(f.db.listIgnoredRecords('rule-1'));
  const rows = (await f.link(pairsOf(7), basis)).json().rows;
  assert.deepEqual(rows.map((row: PairLinkRow) => row.status), ['LINKED', 'CONFLICT', 'IGNORED', 'IGNORED', 'SUBTASKS', 'OUT_OF_SCOPE', 'LINKED']);
  assert.deepEqual(f.links(), ['SD-2/200', 'SD-1/1', 'SD-7/7']);
  assert.equal(JSON.stringify(f.db.listIgnoredRecords('rule-1')), ignored);
});

test('a repeated request links nothing twice and asks no provider about the pairs it linked', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  await f.link(pairsOf(3), basis);
  const stored = f.links();
  f.reads.length = 0;
  const again = (await f.link(pairsOf(4), basis)).json();
  assert.deepEqual(again.rows.map((row: PairLinkRow) => row.status), ['ALREADY_LINKED', 'ALREADY_LINKED', 'ALREADY_LINKED', 'LINKED']);
  assert.deepEqual(f.links(), [...stored, 'SD-4/4']);
  assert.ok(f.reads.every(read => read.endsWith('4')), f.reads.join());
});

test('an unexpected error is the row of its pair only, without the text it quotes', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  f.saveLink('SD-2', 200);
  f.raw.prepare('UPDATE sync_links SET metadata = ?').run(`${SECRET} is not JSON`);
  const res = await f.link(pairsOf(3), basis);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(statuses(res.json().rows), ['SD-1/1 LINKED', 'SD-2/2 FAILED', 'SD-3/3 LINKED'], 'an unrelated damaged link does not stop the others');
  assert.equal(res.json().rows[1].reason, 'Sync Hub could not process this pair because of an internal error');
  assert.ok(f.output.some(line => /\[BulkLink\] Unexpected SyntaxError for Jira SD-2 and Freshworks #2/.test(line)), f.output.join('\n'));
  assert.doesNotMatch(res.body + f.output.join('\n'), new RegExp(SECRET));
});

test('HTTP 429 keeps the pairs linked by then, pauses the site and lets the same request finish after the pause', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  let limited = true;
  f.world.before = read => { if (limited && (read === 'fresh 3' || read === 'conversations 4')) f.fail('fresh', 429, { 'retry-after': '30' }); };
  const first = (await f.link(pairsOf(5), basis)).json();
  assert.deepEqual(statuses(first.rows), ['SD-1/1 LINKED', 'SD-2/2 LINKED', 'SD-5/5 LINKED'], 'the pairs that met the limit have no row');
  assert.equal(first.stopped.pausedUntil, '2026-12-28T10:00:30.000Z');
  assert.match(first.stopped.reason, /^The Freshworks site is rate limited until 2026-12-28T10:00:30\.000Z/);
  assert.deepEqual(f.links(), ['SD-1/1', 'SD-2/2', 'SD-5/5']);
  assert.ok(f.rateLimitPause.remainingMs(f.ids.freshConnectionId) > 0, 'the sync waits, too');

  limited = false;
  f.reads.length = 0;
  for (const res of [await f.check(pairsOf(5)), await f.link(pairsOf(5), basis)]) {
    assert.deepEqual([res.json().rows, res.json().stopped.pausedUntil, res.json().basis], [[], '2026-12-28T10:00:30.000Z', basis]);
  }
  assert.deepEqual(f.reads, [], 'a paused site is not asked');

  f.clock.now += 30_000;
  const last = (await f.link([pairOf(3), pairOf(4)], basis)).json();
  assert.deepEqual([statuses(last.rows), last.stopped], [['SD-3/3 LINKED', 'SD-4/4 LINKED'], null]);
  assert.equal(f.links().length, 5);

  // A pause of the other site, for example by the sync, holds the request as well.
  f.rateLimitPause.pause(f.ids.jiraConnectionId, 30);
  f.reads.length = 0;
  assert.match((await f.check([pairOf(9)])).json().stopped.reason, /^The Jira site is rate limited until/);
  assert.deepEqual(f.reads, []);
});

test('rejected credentials stop the request without a row for the pairs that met them', async t => {
  const f = await createFixture(t);
  f.world.before = read => { if (read === 'fresh 2') f.fail('fresh', 429); if (read === 'jira SD-3') f.fail('jira', 401); };
  const res = (await f.check(pairsOf(3))).json();
  assert.deepEqual(statuses(res.rows), ['SD-1/1 READY']);
  assert.deepEqual(res.stopped, { reason: 'Jira rejected the credentials of its connection (HTTP 401); renew them on the Connections tab, then continue' },
    'it outlasts the rate limit of the other site');
});

test('HTTP 403 is the row of a hidden ticket, and stops the request when Freshworks refuses the whole connection', async t => {
  const f = await createFixture(t);
  f.world.before = read => { if (read === 'fresh 2') f.fail('fresh', 403); };
  const some = (await f.check(pairsOf(3))).json();
  assert.deepEqual([statuses(some.rows), some.stopped], [['SD-1/1 READY', 'SD-2/2 NO_ACCESS', 'SD-3/3 READY'], null]);
  assert.ok(!f.reads.includes('account'), 'the connection answers');

  // Only the account's own refusal says that the key is rejected.
  f.saveLink('SD-1', 1);
  for (const account of [200, 404, 429, 503]) {
    f.world.before = read => { if (read.startsWith('fresh')) f.fail('fresh', 403); if (read === 'account' && account !== 200) f.fail('fresh', account); };
    const hidden = (await f.check(pairsOf(3))).json();
    assert.deepEqual([statuses(hidden.rows), hidden.stopped], [['SD-1/1 ALREADY_LINKED', 'SD-2/2 NO_ACCESS', 'SD-3/3 NO_ACCESS'], null], String(account));
  }
  for (const account of [401, 403]) {
    f.world.before = read => { if (read !== 'jira SD-2') f.fail('fresh', read === 'account' ? account : 403); };
    const rejected = (await f.check([pairOf(1), pairOf(2)])).json();
    assert.deepEqual(statuses(rejected.rows), ['SD-1/1 ALREADY_LINKED']);
    assert.match(rejected.stopped.reason, /^Freshworks rejected the credentials of its connection \(HTTP 403\)/);
  }

  f.reads.length = 0;
  f.world.before = read => { if (read.startsWith('jira')) f.fail('jira', 403); };
  const byJira = (await f.check([pairOf(2), pairOf(3)])).json();
  assert.deepEqual([statuses(byJira.rows), byJira.stopped], [['SD-2/2 NO_ACCESS', 'SD-3/3 NO_ACCESS'], null], 'refused by Jira, which says nothing about Freshworks');
  assert.ok(!f.reads.includes('account'));
});

test('an outage stops after a request in which every pair failed; one failing pair does not', async t => {
  const f = await createFixture(t);
  f.world.before = read => { if (read === 'jira SD-2') f.fail('jira', 500); };
  assert.equal((await f.check(pairsOf(3))).json().stopped, null);
  f.saveLink('SD-1', 1);
  assert.equal((await f.check(pairsOf(2))).json().stopped, null, 'one broken record among linked ones');

  f.world.before = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', connectionId: f.ids.freshConnectionId }); };
  const down = (await f.check([pairOf(4), pairOf(5), pairOf(6)])).json();
  assert.deepEqual(down.rows.map((row: PairLinkRow) => [row.status, row.reason])[0], ['FAILED', 'Reading the pair from Freshworks failed; check the row again']);
  assert.deepEqual(down.stopped, { reason: 'None of the last 3 pairs could be processed; see the reasons of the rows, then continue' });
});

test('a rule of a Freshdesk connection that still has sub-task sync on links its pairs: its tickets have no tasks', async t => {
  const f = await createFixture(t);
  saveConnectedIntegration(f.db, baseRule('desk', { subtaskSync: { enabled: true } }), { jiraConnectionId: f.ids.jiraConnectionId,
    freshConnectionId: addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'desk.freshdesk.com' } }) });
  f.world.issues = { 'SD-1': { fields: { subtasks: [{ key: 'SD-100' }] } } };
  // As the real client, which refuses before it sends anything.
  f.world.before = read => { if (read.startsWith('tasks')) throw Object.assign(new Error('Freshdesk has no ticket tasks'), { status: 400 }); };
  assert.deepEqual(statuses((await f.link([pairOf(1)], await f.basis('desk'), 'desk')).json().rows), ['SD-1/1 LINKED']);
});

test('a link is refused before any read when the rule points at other connections or sites than in the check', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  const other = addJiraConnection(f.db, { config: { baseUrl: 'https://other.atlassian.net' } });
  const rule = f.db.getIntegration('rule-1')!;
  const refused = async () => {
    f.reads.length = 0;
    const res = await f.link([pairOf(1)], basis);
    assert.deepEqual([res.statusCode, res.json()], [409, { error: 'The connections of this rule changed since the check; check the rows again', changed: true }]);
    assert.deepEqual([f.reads, f.links()], [[], []]);
  };
  f.db.saveIntegration({ ...rule, jiraConnectionId: other });
  await refused();
  f.db.saveIntegration(rule);
  // The same connection, pointed at another site: the same key names another issue there.
  const connection = f.db.getConnection(f.ids.jiraConnectionId)!;
  f.db.updateConnection({ ...connection, config: { ...connection.config, baseUrl: 'https://other.atlassian.net' } } as typeof connection);
  await refused();
  f.db.updateConnection({ ...connection, config: { ...connection.config, apiToken: 'rotated' } } as typeof connection);
  f.db.saveIntegration({ ...rule, name: 'Renamed', enabled: true });
  assert.deepEqual(statuses((await f.link([pairOf(1)], basis)).json().rows), ['SD-1/1 LINKED'], 'a new token, name or on/off state names the same records');
});

for (const [name, change] of [
  ['the rule moves to another connection', f => f.db.saveIntegration({ ...f.db.getIntegration('rule-1')!, jiraConnectionId: addJiraConnection(f.db, { config: { baseUrl: 'https://other.atlassian.net' } }) })],
  ['a connection is pointed at another site', f => {
    const connection = f.db.getConnection(f.ids.freshConnectionId)!;
    f.db.updateConnection({ ...connection, config: { ...connection.config, domain: 'other.freshservice.com' } } as typeof connection);
  }],
  ['the rule is edited', f => f.db.saveIntegration({ ...f.db.getIntegration('rule-1')!, jiraProjectKey: 'OTHER' })],
  ['the rule is deleted', f => f.db.deleteIntegration('rule-1')]
] as Array<[string, (f: Awaited<ReturnType<typeof createFixture>>) => unknown]>) {
  test(`a pair is not stored when ${name} while its records are read`, async t => {
    const f = await createFixture(t);
    const basis = await f.basis();
    f.world.before = read => { if (read === 'comments SD-1') change(f); };
    const res = (await f.link([pairOf(1)], basis)).json();
    assert.deepEqual(res.rows.map((row: PairLinkRow) => [row.status, row.reason]),
      [['BUSY', 'The rule or one of its connections changed while the records were read; try again']]);
    assert.deepEqual(f.links(), []);
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM synced_comments').get().n, 0);
  });
}

test('a manual link or a suppressed record that appears during the read wins over the file', async t => {
  const f = await createFixture(t);
  saveConnectedIntegration(f.db, baseRule('rule-2', { name: 'Same site' }), { jiraConnectionId: addJiraConnection(f.db, { config: { baseUrl: 'https://other.atlassian.net' } }),
    freshConnectionId: addFreshConnection(f.db, { name: 'Helpdesk again' }) });
  const basis = await f.basis();
  f.world.issues = { 'SD-4': { key: 'SD-40', id: '1040' } };
  f.world.before = read => {
    if (read === 'comments SD-1') f.saveLink('SD-1', 1);
    if (read === 'comments SD-2') f.saveLink('SD-2', 200);
    if (read === 'comments SD-3') f.saveLink('SD-300', 3);
    if (read === 'comments SD-40') f.saveLink('SD-40', 4, '1040');
    if (read === 'comments SD-5') f.ignore('FRESH', '5');
    if (read === 'comments SD-6') f.saveLink('SD-600', 6, undefined, 'rule-2');
  };
  const rows = (await f.link(pairsOf(6), basis)).json().rows as PairLinkRow[];
  assert.deepEqual(rows.map(row => [row.status, row.reason]), [
    ['ALREADY_LINKED', ''],
    ['CONFLICT', 'Jira issue SD-2 is already linked with Freshworks ticket #200'],
    ['CONFLICT', 'Freshworks ticket #3 is already linked with Jira issue SD-300'],
    ['ALREADY_LINKED', 'Linked as SD-40'],
    ['IGNORED', 'Freshworks ticket #5 is one of the ignored records of this rule'],
    ['CONFLICT', 'Jira issue SD-600 is already linked with Freshworks ticket #6 by the rule "Same site"']
  ]);
  assert.deepEqual(f.links().sort(), ['SD-1/1', 'SD-2/200', 'SD-300/3', 'SD-40/4', 'SD-600/6']);
  assert.equal(f.db.isRecordIgnored('rule-1', 'FRESH', '5'), true);
});

test('a record being synchronized is BUSY, and its pair links afterwards', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const held = f.syncEngine.withRecordLocks([`fresh:${f.ids.freshConnectionId}:2`], () => gate);
  assert.deepEqual(statuses((await f.link(pairsOf(2), basis)).json().rows), ['SD-1/1 LINKED', 'SD-2/2 BUSY']);
  release();
  await held;
  assert.deepEqual(statuses((await f.link([pairOf(2)], basis)).json().rows), ['SD-2/2 LINKED']);
});

test('both routes work on an enabled rule and while sync is paused for maintenance', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { enabled: true })]);
  setMaintenancePaused(f.db, true);
  assert.deepEqual(statuses((await f.link([pairOf(1)], await f.basis())).json().rows), ['SD-1/1 LINKED']);
  assert.deepEqual(f.writes, []);
});

test('the audit holds one entry with counts per link request, none per check, and nothing of the list or the records', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  f.saveLink('SD-77002', 88002);
  f.world.before = read => { if (read === 'fresh 88003') f.fail('fresh', 500); if (read === 'fresh 88004') f.fail('fresh', 429); };
  const res = await f.link([pairOf(77001, 88001), pairOf(77002, 88002), pairOf(77003, 88003), pairOf(77004, 88004)], basis);
  assert.equal(res.statusCode, 200, res.body);
  await f.link([pairOf(77005, 88005)], 'another basis');
  const entries = f.raw.prepare('SELECT * FROM admin_audit_logs ORDER BY rowid').all() as any[];
  assert.deepEqual(entries.map(entry => [entry.action, entry.resource_id, entry.outcome]), [['link.bulk_create', 'rule-1', 200], ['link.bulk_create', 'rule-1', 409]]);
  assert.match(JSON.stringify(entries[0]), /\\"pairs\\":4,\\"LINKED\\":1,\\"ALREADY_LINKED\\":1,\\"FAILED\\":1,\\"unprocessed\\":1/);
  // Without the random ids, which can hold these digits by chance.
  assert.doesNotMatch(JSON.stringify(entries.map(({ id: _id, ...entry }) => entry)), new RegExp(`${SECRET}|7700|8800`));
});

test('no text of a provider or a record reaches an answer, the activity log or the server output', async t => {
  const f = await createFixture(t);
  const basis = await f.basis();
  const failing: Record<string, number> = { 'jira SD-2': 400, 'fresh 3': 403, 'comments SD-4': 500, 'conversations 5': 422, 'jira SD-6': 404 };
  f.world.before = read => { if (failing[read]) f.fail(/^(jira|comments)/.test(read) ? 'jira' : 'fresh', failing[read]); };
  const bodies = [await f.check(pairsOf(6)), await f.link(pairsOf(6), basis)].map(res => res.body).join('\n');
  assert.match(bodies, /"status":"FAILED"/);
  const logs = JSON.stringify(f.raw.prepare('SELECT * FROM sync_logs').all());
  assert.match(logs, /Linked Jira SD-1/);
  assert.doesNotMatch(bodies + logs + f.output.join('\n'), new RegExp(SECRET));
});
