import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { buildFreshBaseline, buildJiraBaseline, mappingSignatures } from '../services/sync/linkSnapshots.js';
import { freshNoteHash, jiraCommentHash } from '../services/sync/commentSync.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration, type ConnectionIds } from './helpers/connections.js';
import type { IntegrationRule } from '../types/index.js';

/** API tests for POST /api/integrations/:id/links (manual link of an existing pair, JFSHD-108). */

const TOKEN = 'manual-link-token';
const admin = { authorization: `Bearer ${TOKEN}` };

function baseRule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id,
    name: `Rule ${id}`,
    enabled: true,
    jiraProjectKey: 'TEST',
    jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [],
    priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false },
    fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
    syncComments: true,
    syncAttachments: true,
    syncInternalNotes: true,
    syncInlineImages: false,
    pairingCommentEnabled: false,
    createdAt: '',
    updatedAt: '',
    ...over
  };
}

const adf = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

function makeIssue(over: Record<string, unknown> = {}): any {
  return {
    id: '101',
    key: 'TEST-1',
    fields: {
      summary: 'Printer on fire',
      description: adf('Smoke everywhere'),
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      priority: { name: 'Medium' },
      project: { key: 'TEST' },
      issuetype: { name: 'Task', subtask: false },
      attachment: [{ id: 'a1', filename: 'log.txt', size: 10 }],
      subtasks: [],
      updated: '2026-11-01T10:00:00.000+0000',
      ...over
    }
  };
}

function makeTicket(over: Record<string, unknown> = {}): any {
  return {
    id: 42,
    subject: 'Printer is burning',
    description: '<p>Please help</p>',
    status: 2,
    priority: 2,
    responder_id: null,
    custom_fields: {},
    attachments: [{ id: 900, name: 'shot.png', size: 20 }],
    updated_at: '2026-11-01T11:00:00Z',
    deleted: false,
    ...over
  };
}

const jiraComment = { id: '10001', body: adf('Existing Jira comment') };
const freshConversation = { id: 500, body: '<p>Existing note</p>', body_text: 'Existing note', private: true, attachments: [{ id: 901, name: 'c.txt', size: 3 }] };

/** Provider fakes; every write is recorded in \`writes\`. Reads can be replaced per test. */
function fakeProviders() {
  const writes: string[] = [];
  const state = {
    issue: async (_key: string): Promise<any> => makeIssue(),
    ticket: async (_id: number): Promise<any> => makeTicket(),
    comments: async (_key: string): Promise<any[]> => [jiraComment],
    conversations: async (_id: number): Promise<any[]> => [freshConversation],
    tasks: async (_id: number): Promise<any[]> => [],
    addNote: async (_id: number, _body: string, _private: boolean): Promise<any> => ({ id: 777 })
  };
  const jiraClient = {
    getIssue: (key: string) => state.issue(key),
    getComments: (key: string) => state.comments(key),
    updateIssue: async (key: string, fields: unknown) => { writes.push(`jira.updateIssue ${key} ${JSON.stringify(fields)}`); },
    createRemoteLink: async (key: string, url: string, _title?: string, _summary?: string, branding?: { applicationType: string }) => { writes.push(`jira.createRemoteLink ${key} ${url}${branding ? ` ${branding.applicationType}` : ''}`); },
    addComment: async (key: string) => { writes.push(`jira.addComment ${key}`); return { id: 'pairing-comment' }; }
  };
  const freshClient = {
    getTicket: (id: number) => state.ticket(id),
    getConversations: (id: number) => state.conversations(id),
    getTasks: (id: number) => state.tasks(id),
    getTicketUrl: (id: number) => `https://test.freshservice.com/helpdesk/tickets/${id}`,
    getRemoteLinkBranding: () => ({ applicationType: 'com.freshworks.freshdesk', iconUrl: 'https://freshdesk.com/favicon.ico' }),
    updateTicket: async (id: number, payload: unknown) => { writes.push(`fresh.updateTicket ${id} ${JSON.stringify(payload)}`); return makeTicket(); },
    addNote: async (id: number, body: string, isPrivate: boolean) => { writes.push(`fresh.addNote ${id}`); return state.addNote(id, body, isPrivate); }
  };
  return { writes, state, jiraClient, freshClient };
}

const TABLES = ['sync_links', 'synced_comments', 'synced_attachments', 'synced_tasks', 'queue_jobs', 'sync_logs', 'creation_intents', 'ignored_records', 'side_effect_intents'];

async function createFixture(t: { mock: { method: (...args: any[]) => any } }, rules: IntegrationRule[] = [baseRule('rule-1')]) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';

  const db = new AppDatabase(':memory:');
  const alertService = new AlertService(db);
  const syncEngine = new SyncEngine(db, alertService);
  const migrationEngine = new MigrationEngine(db, syncEngine, new RateLimitPause());
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine });
  await app.ready();

  let ids: ConnectionIds | undefined;
  for (const rule of rules) ids = saveConnectedIntegration(db, rule, ids);
  const providers = fakeProviders();
  t.mock.method(syncEngine, 'getClients', (integrationId: string) => {
    const rule = db.getIntegration(integrationId);
    if (!rule?.jiraConnectionId || !rule.freshConnectionId) return null;
    return { jiraConnectionId: rule.jiraConnectionId, freshConnectionId: rule.freshConnectionId,
      jiraClient: providers.jiraClient, freshClient: providers.freshClient } as any;
  });

  const raw = (db as any).db;
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: admin, payload: payload as object | undefined });
  return {
    app, db, raw, syncEngine, ids: ids!, ...providers, call,
    link: (body: Record<string, unknown>, integrationId = 'rule-1') => call('POST', `/api/integrations/${integrationId}/links`, body),
    /** Every row a manual link may write, to prove a refusal wrote nothing. */
    dump: () => JSON.stringify(TABLES.map(table => raw.prepare(`SELECT * FROM ${table}`).all())),
    logs: (action: string) => (raw.prepare('SELECT * FROM sync_logs WHERE action = ?').all(action) as any[]),
    async close() {
      await migrationEngine.stop();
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

/** Asserts the request is refused with \`status\` and leaves the database and both providers untouched. */
async function assertRefused(f: Fixture, body: Record<string, unknown>, status: number, error?: RegExp, integrationId = 'rule-1') {
  const before = f.dump();
  const writes = f.writes.length;
  const res = await f.link(body, integrationId);
  assert.equal(res.statusCode, status, `${JSON.stringify(body)}: ${res.body}`);
  if (error) assert.match(res.json().error, error);
  assert.equal(f.dump(), before, 'a refused link writes no rows');
  assert.equal(f.writes.length, writes, 'a refused link writes nothing remote');
  return res.json();
}

const pair = { jiraKey: 'TEST-1', freshTicketId: 42 };

test('POST /links validates the body, the rule and its connections', async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('one-way', { direction: 'FRESH_TO_JIRA' }), baseRule('disabled', { enabled: false })]);
  try {
    for (const body of [{}, { jiraKey: 'TEST-1' }, { freshTicketId: 42 }, { ...pair, extra: 1 }, { ...pair, jiraKey: 'not a key' },
      { ...pair, freshTicketId: 0 }, { ...pair, freshTicketId: 'abc' }, { ...pair, initialDirection: 'BOTH' },
      { ...pair, pairingArtifacts: 'yes' }, { ...pair, allowSubtaskMirroring: 1 }]) {
      await assertRefused(f, body, 400);
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations/rule-1/links', payload: pair })).statusCode, 401);

    await assertRefused(f, pair, 404, /not found/i, 'missing');
    f.db.saveIntegration(baseRule('no-conn', { jiraConnectionId: null, freshConnectionId: null }));
    await assertRefused(f, pair, 400, /connections/i, 'no-conn');

    // A directed initial sync needs an enabled rule that syncs that way; NONE is allowed on a disabled rule.
    await assertRefused(f, { ...pair, initialDirection: 'JIRA_TO_FRESH' }, 400, /does not sync/i, 'one-way');
    await assertRefused(f, { ...pair, initialDirection: 'FRESH_TO_JIRA' }, 400, /enabled/i, 'disabled');
  } finally {
    await f.close();
  }
});

test('POST /links maps provider read failures and record mismatches to 404, 400 and 502 without writing', async t => {
  const f = await createFixture(t);
  try {
    f.state.issue = async () => { throw { response: { status: 404 } }; };
    await assertRefused(f, pair, 404, /Jira issue TEST-1 not found/);
    f.state.issue = async () => { throw { response: { status: 500 } }; };
    await assertRefused(f, pair, 502, /Reading Jira issue/);
    f.state.issue = async () => makeIssue();

    f.state.ticket = async () => { throw { response: { status: 404 } }; };
    await assertRefused(f, pair, 404, /#42 not found/);
    f.state.ticket = async () => { throw { response: { status: 503 } }; };
    await assertRefused(f, pair, 502, /Reading Freshworks ticket/);
    f.state.ticket = async () => makeTicket({ deleted: true });
    await assertRefused(f, pair, 404, /#42 not found/);
    f.state.ticket = async () => makeTicket({ id: 43 });
    await assertRefused(f, pair, 404, /#42 not found/);
    f.state.ticket = async () => makeTicket();

    f.state.issue = async () => makeIssue({ issuetype: { name: 'Sub-task', subtask: true } });
    await assertRefused(f, pair, 400, /sub-task/i);
    f.state.issue = async () => makeIssue({ project: { key: 'OTHER' } });
    await assertRefused(f, pair, 400, /project 'OTHER'/);
    f.state.issue = async () => makeIssue({ issuetype: { name: 'Bug', subtask: false } });
    await assertRefused(f, pair, 400, /type 'Bug'/);
    f.state.issue = async () => makeIssue();

    // The inventory is read before anything is stored: any listing failure is a 502 with no rows.
    f.state.comments = async () => { throw { response: { status: 500 } }; };
    await assertRefused(f, pair, 502, /Listing/);
    f.state.comments = async () => [jiraComment];
    f.state.conversations = async () => { throw new Error('socket hang up'); };
    await assertRefused(f, pair, 502, /Listing/);
  } finally {
    await f.close();
  }
});

test('POST /links refuses records that are already linked, also under another Jira key, and never re-binds a link', async t => {
  const f = await createFixture(t);
  try {
    f.db.saveSyncLink({ id: 'by-key', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 7, lastSyncedAt: '' });
    assert.equal((await assertRefused(f, pair, 409, /TEST-1 is already linked/)).existingLinkId, 'by-key');
    f.raw.prepare('DELETE FROM sync_links').run();

    // The issue moved: the link still has its old key, the issue id gives it away.
    f.db.saveSyncLink({ id: 'by-id', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'OLD-5', freshTicketId: 8, lastSyncedAt: '' });
    assert.equal((await assertRefused(f, pair, 409, /already linked/)).existingLinkId, 'by-id');
    f.raw.prepare('DELETE FROM sync_links').run();

    f.db.saveSyncLink({ id: 'by-fresh', integrationId: 'rule-1', jiraIssueId: '202', jiraIssueKey: 'TEST-2', freshTicketId: 42, lastSyncedAt: '' });
    assert.equal((await assertRefused(f, pair, 409, /#42 is already linked/)).existingLinkId, 'by-fresh');
    f.raw.prepare('DELETE FROM sync_links').run();

    // A link that appears after the pre-checks (here: while the inventory is listed) is caught inside the
    // transaction; the Jira-side link is never re-bound to the requested ticket.
    f.state.comments = async () => {
      f.db.saveSyncLink({ id: 'raced', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 99, lastSyncedAt: '' });
      return [jiraComment];
    };
    const raced = await f.link(pair);
    assert.equal(raced.statusCode, 409);
    assert.equal(raced.json().existingLinkId, 'raced');
    assert.equal(f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'TEST-1')?.freshTicketId, 99);
    assert.equal(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 42), null);
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM synced_comments').get().n, 0);
    assert.equal(f.logs('LINK').length, 0);
    assert.deepEqual(f.writes, []);
  } finally {
    await f.close();
  }
});

test('POST /links reports a linked issue that moved to another project as linked, not as outside the rule', async t => {
  const f = await createFixture(t);
  try {
    f.db.saveSyncLink({ id: 'moved', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' });
    f.state.issue = async () => ({ ...makeIssue({ project: { key: 'OTHER' } }), key: 'OTHER-9' });
    assert.equal((await assertRefused(f, pair, 409, /already linked/)).existingLinkId, 'moved');
  } finally {
    await f.close();
  }
});

test('POST /links stores no pair for a rule or a connection that changed while its records were read (JFSHD-185)', async t => {
  const f = await createFixture(t);
  try {
    const rule = f.db.getIntegration('rule-1')!;
    const jira = f.db.getConnection(f.ids.jiraConnectionId)!;
    const fresh = f.db.getConnection(f.ids.freshConnectionId)!;
    const elsewhere = addJiraConnection(f.db, { config: { baseUrl: 'https://other.atlassian.net' } });
    // The records come from the connections the request started with; the same key and id name others anywhere else.
    for (const change of [
      () => f.db.saveIntegration({ ...rule, jiraConnectionId: elsewhere }),
      () => f.db.updateConnection({ ...jira, config: { ...jira.config, baseUrl: 'https://other.atlassian.net' } } as typeof jira),
      () => f.db.updateConnection({ ...fresh, config: { ...fresh.config, domain: 'other.freshservice.com' } } as typeof fresh),
      () => f.db.saveIntegration({ ...rule, jiraProjectKey: 'OTHER' })
    ]) {
      f.state.comments = async () => { change(); return [jiraComment]; };
      assert.equal((await assertRefused(f, pair, 409, /changed while the records were read/)).busy, true);
      f.db.saveIntegration(rule);
      f.db.updateConnection(jira);
      f.db.updateConnection(fresh);
    }

    // New credentials of the same sites name the same records.
    f.state.comments = async () => { f.db.updateConnection({ ...jira, config: { ...jira.config, apiToken: 'rotated' } } as typeof jira); return [jiraComment]; };
    assert.equal((await f.link(pair)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test('POST /links refuses while a record lock is held or a job of the pair is processing', async t => {
  const f = await createFixture(t);
  try {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const held = f.syncEngine.withRecordLocks([`fresh:${f.ids.freshConnectionId}:42`], async () => { entered(); await gate; });
    await inside;
    await assertRefused(f, pair, 409, /being synchronized/);
    release();
    await held;

    f.db.pushQueueJob({ id: 'busy', type: 'POLL_SYNC', payload: { integrationId: 'rule-1', freshTicketId: 42 }, maxAttempts: 3 });
    assert.equal(f.db.claimNextJob()?.id, 'busy');
    await assertRefused(f, pair, 409, /being processed/);
    f.db.completeJob('busy');

    // Locks are released after a refusal: the same request now succeeds.
    assert.equal((await f.link(pair)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test('POST /links refuses open creation intents, creation markers and resolved intents that target either record', async t => {
  const f = await createFixture(t);
  try {
    const { jiraConnectionId: jc, freshConnectionId: fc } = f.ids;
    const reset = () => f.raw.prepare('DELETE FROM creation_intents').run();

    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'rule-1', jc);
    assert.deepEqual((await assertRefused(f, pair, 409, /unknown outcome/)).intent, { direction: 'JIRA_TO_FRESH', sourceId: 'TEST-1' });
    reset();
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule-1', fc);
    assert.deepEqual((await assertRefused(f, pair, 409, /unknown outcome/)).intent, { direction: 'FRESH_TO_JIRA', sourceId: '42' });
    reset();

    // A marker of another record's open creation in either description.
    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-9', 'rule-1', jc);
    f.state.ticket = async () => makeTicket({ description: `<p>Created ${toFresh.marker}</p>` });
    await assertRefused(f, pair, 409, new RegExp(toFresh.marker));
    f.state.ticket = async () => makeTicket();
    reset();
    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '70', 'rule-1', fc);
    f.state.issue = async () => makeIssue({ description: adf(`Created ${toJira.marker}`) });
    await assertRefused(f, pair, 409, new RegExp(toJira.marker));
    f.state.issue = async () => makeIssue();
    reset();

    // R3: a resolved intent of another source whose result is one of our records would re-pair that source.
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-9', 'rule-1', jc);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-9', { id: 42 }, jc);
    assert.deepEqual((await assertRefused(f, pair, 409, /resolved creation intent/)).intent, { direction: 'JIRA_TO_FRESH', sourceId: 'TEST-9' });
    reset();
    f.db.beginCreationIntent('FRESH_TO_JIRA', '70', 'rule-1', fc);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '70', { id: '101', key: 'TEST-1' }, fc);
    assert.deepEqual((await assertRefused(f, pair, 409, /resolved creation intent/)).intent, { direction: 'FRESH_TO_JIRA', sourceId: '70' });
    reset();
    f.db.beginCreationIntent('FRESH_TO_JIRA', '71', 'rule-1', fc);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '71', { id: '101', key: 'OLD-1' }, fc);
    await assertRefused(f, pair, 409, /resolved creation intent/);
    reset();

    // Resolved and rejected intents of the pair's own records do not block, and the link removes them.
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'rule-1', jc);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', { id: 42 }, jc);
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'rule-1', fc);
    f.db.setCreationIntentRejected('FRESH_TO_JIRA', '42', true, fc);
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-5', 'rule-1', jc);
    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', jc), null);
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '42', fc), null);
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-5', jc), 'unrelated intents stay');
  } finally {
    await f.close();
  }
});

test('POST /links ignores a resolved intent that targets the same ticket id in a Freshworks connection to another account', async t => {
  const f = await createFixture(t);
  try {
    const other = saveConnectedIntegration(f.db, baseRule('elsewhere'), {
      jiraConnectionId: addJiraConnection(f.db, { config: { baseUrl: 'https://elsewhere.atlassian.net' } }),
      freshConnectionId: addFreshConnection(f.db, { config: { domain: 'elsewhere.freshservice.com' } })
    });
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-9', 'elsewhere', other.jiraConnectionId);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-9', { id: 42 }, other.jiraConnectionId);
    // The same key and ticket id linked in connections to other sites are other records.
    f.db.saveSyncLink({ id: 'foreign', integrationId: 'elsewhere', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' });
    assert.equal((await f.link(pair)).statusCode, 201);
    assert.equal(f.db.getSyncLinkById('elsewhere', 'foreign')?.freshTicketId, 42);
  } finally {
    await f.close();
  }
});

test('POST /links refuses a record linked or being created through another connection to the same site', async t => {
  const f = await createFixture(t);
  try {
    // Default configs: both new connections point at the fixture's Jira site and Freshworks account.
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('old-fresh', { jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: oldFresh }));

    f.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 99, lastSyncedAt: '' });
    const jiraSide = await assertRefused(f, pair, 409, /same Jira site.*unlink it there/);
    assert.deepEqual([jiraSide.integrationId, jiraSide.existingLinkId], ['old', 'old-link']);
    f.raw.prepare('DELETE FROM sync_links').run();

    f.db.saveSyncLink({ id: 'old-fresh-link', integrationId: 'old-fresh', jiraIssueId: '303', jiraIssueKey: 'OLD-1', freshTicketId: 42, lastSyncedAt: '' });
    const freshSide = await assertRefused(f, pair, 409, /#42 is already linked to Jira issue OLD-1.*same Freshworks account/);
    assert.deepEqual([freshSide.integrationId, freshSide.existingLinkId], ['old-fresh', 'old-fresh-link']);
    f.raw.prepare('DELETE FROM sync_links').run();

    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'old', oldJira);
    const open = await assertRefused(f, pair, 409, /unknown outcome/);
    assert.deepEqual([open.integrationId, open.intent], ['old', { direction: 'JIRA_TO_FRESH', sourceId: 'TEST-1' }]);
  } finally {
    await f.close();
  }
});

test('POST /links re-homes a record whose resolved creation came from a same-site connection', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'old', oldJira);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', { id: 42 }, oldJira);

    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', oldJira), null, 'the stale intent is removed with the link');
    assert.equal(f.db.getSyncLinkByJiraKey(f.ids.jiraConnectionId, 'TEST-1')?.freshTicketId, 42);
  } finally {
    await f.close();
  }
});

test('POST /links re-homes a ticket whose resolved creation came from a same-account Freshworks connection', async t => {
  const f = await createFixture(t);
  try {
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: oldFresh }));
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'old', oldFresh);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '42', { id: '101', key: 'TEST-1' }, oldFresh);

    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(f.db.getCreationIntent('FRESH_TO_JIRA', '42', oldFresh), null, 'the stale intent is removed with the link');
    assert.equal(f.db.getSyncLinkByFreshId(f.ids.freshConnectionId, 42)?.jiraIssueKey, 'TEST-1');
  } finally {
    await f.close();
  }
});

test('POST /links re-homes a resolved creation of the pair whose marker is still in the created record', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('old-fresh', { enabled: false, jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: oldFresh }));
    // The creation succeeded and was resolved, but the link was never saved, so the marker cleanup never ran.
    const cases = [
      ['JIRA_TO_FRESH', 'TEST-1', 'old', oldJira, { id: 42 }],
      ['FRESH_TO_JIRA', '42', 'old-fresh', oldFresh, { id: '101', key: 'TEST-1' }],
      ['JIRA_TO_FRESH', 'TEST-1', 'rule-1', f.ids.jiraConnectionId, { id: 42 }]
    ] as const;
    for (const [direction, sourceId, integrationId, connectionId, result] of cases) {
      const intent = f.db.beginCreationIntent(direction, sourceId, integrationId, connectionId);
      f.db.setCreationIntentResult(direction, sourceId, result, connectionId);
      f.state.ticket = async () => makeTicket({ description: `<p>Please help</p><p>${intent.marker}</p>` });
      f.state.issue = async () => makeIssue({ description: adf('Smoke ' + intent.marker) });

      const res = await f.link(pair);
      assert.equal(res.statusCode, 201, `${integrationId}: ${res.body}`);
      assert.equal(f.db.getCreationIntent(direction, sourceId, connectionId), null, 'the stale intent is removed with the link');
      f.raw.prepare('DELETE FROM sync_links').run();
    }
  } finally {
    await f.close();
  }
});

test('POST /links still refuses markers of open intents and of other pairs\' resolved creations', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    const withMarker = (marker: string) => { f.state.ticket = async () => makeTicket({ description: `<p>Please help</p><p>${marker}</p>` }); };
    const reset = () => f.raw.prepare('DELETE FROM creation_intents').run();

    // The pair's own source, but its creation produced another ticket.
    withMarker(f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'old', oldJira).marker);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', { id: 99 }, oldJira);
    await assertRefused(f, pair, 409, /marker|creation intent/);
    reset();

    // Another source's creation that produced this ticket.
    withMarker(f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-9', 'old', oldJira).marker);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-9', { id: 42 }, oldJira);
    await assertRefused(f, pair, 409);
    reset();

    // An open intent of another source.
    withMarker(f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-9', 'old', oldJira).marker);
    await assertRefused(f, pair, 409, /creation intent/);
  } finally {
    await f.close();
  }
});

test('POST /links re-homes a pair a same-site connection created, whose created record a sibling connection reads', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('old-fresh', { enabled: false, jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: oldFresh }));
    // TEST-1 created from #42 through a sibling Jira connection (the incident), and #42 from TEST-1 through a sibling
    // Freshworks connection; each with and without its marker still in the created record.
    const cases = [
      ['FRESH_TO_JIRA', '42', 'old', f.ids.freshConnectionId, { id: '101', key: 'TEST-1' }],
      ['JIRA_TO_FRESH', 'TEST-1', 'old-fresh', f.ids.jiraConnectionId, { id: 42 }]
    ] as const;
    for (const [direction, sourceId, integrationId, connectionId, result] of cases) {
      for (const withMarker of [false, true]) {
        const intent = f.db.beginCreationIntent(direction, sourceId, integrationId, connectionId);
        f.db.setCreationIntentResult(direction, sourceId, result, connectionId);
        f.state.ticket = async () => makeTicket(withMarker ? { description: `<p>Please help</p><p>${intent.marker}</p>` } : {});
        f.state.issue = async () => makeIssue(withMarker ? { description: adf('Smoke ' + intent.marker) } : {});

        const res = await f.link(pair);
        assert.equal(res.statusCode, 201, `${integrationId} ${withMarker}: ${res.body}`);
        assert.equal(f.db.getCreationIntent(direction, sourceId, connectionId), null, 'the stale intent is removed with the link');
        f.raw.prepare('DELETE FROM sync_links').run();
      }
    }
  } finally {
    await f.close();
  }
});

test('POST /links refuses to pair a record a same-site connection created with another record', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { enabled: false, jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('old-fresh', { enabled: false, jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: oldFresh }));
    // TEST-1 was created from #77, and #42 from OTHER-1; neither is the counterpart in the request.
    const cases = [
      ['FRESH_TO_JIRA', '77', 'old', f.ids.freshConnectionId, { id: '101', key: 'TEST-1' }],
      ['JIRA_TO_FRESH', 'OTHER-1', 'old-fresh', f.ids.jiraConnectionId, { id: 42 }]
    ] as const;
    for (const [direction, sourceId, integrationId, connectionId, result] of cases) {
      for (const withMarker of [false, true]) {
        const intent = f.db.beginCreationIntent(direction, sourceId, integrationId, connectionId);
        f.db.setCreationIntentResult(direction, sourceId, result, connectionId);
        f.state.ticket = async () => makeTicket(withMarker ? { description: `<p>Please help</p><p>${intent.marker}</p>` } : {});
        f.state.issue = async () => makeIssue(withMarker ? { description: adf('Smoke ' + intent.marker) } : {});

        await assertRefused(f, pair, 409, withMarker ? /creation intent/ : new RegExp(`resolved creation intent of ${direction} ${sourceId}`));
        f.raw.prepare('DELETE FROM creation_intents').run();
      }
    }
  } finally {
    await f.close();
  }
});

test('insertManualSyncLink refuses a record that a same-site resolved creation of another source produced', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { jiraConnectionId: oldJira, freshConnectionId: oldFresh }));
    const link = { id: 'manual', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' };
    const seed = { jiraComments: [], freshNotes: [], jiraAttachments: [], freshAttachments: [] };

    const toFresh = f.db.beginCreationIntent('JIRA_TO_FRESH', 'OTHER-1', 'old', oldJira);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'OTHER-1', { id: 42 }, oldJira);
    assert.deepEqual(f.db.insertManualSyncLink(link, seed),
      { status: 'intentPending', direction: 'JIRA_TO_FRESH', sourceId: 'OTHER-1', marker: toFresh.marker, resolved: true });
    f.raw.prepare('DELETE FROM creation_intents').run();

    const toJira = f.db.beginCreationIntent('FRESH_TO_JIRA', '77', 'old', oldFresh);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '77', { id: '101', key: 'TEST-1' }, oldFresh);
    assert.deepEqual(f.db.insertManualSyncLink(link, seed),
      { status: 'intentPending', direction: 'FRESH_TO_JIRA', sourceId: '77', marker: toJira.marker, resolved: true });
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM sync_links').get().n, 0);
  } finally {
    await f.close();
  }
});

test('insertManualSyncLink re-checks same-site links and open intents in its transaction', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const oldFresh = addFreshConnection(f.db, { name: 'Old Freshworks' });
    f.db.saveIntegration(baseRule('old', { jiraConnectionId: oldJira, freshConnectionId: oldFresh }));
    const link = { id: 'manual', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' };
    const seed = { jiraComments: [], freshNotes: [], jiraAttachments: [], freshAttachments: [] };

    f.db.saveSyncLink({ id: 'old-jira', integrationId: 'old', jiraIssueId: '101', jiraIssueKey: 'MOVED-1', freshTicketId: 7, lastSyncedAt: '' });
    assert.deepEqual(f.db.insertManualSyncLink(link, seed), { status: 'jiraLinked', existingLinkId: 'old-jira' });
    f.raw.prepare('DELETE FROM sync_links').run();

    f.db.saveSyncLink({ id: 'old-fresh', integrationId: 'old', jiraIssueId: '303', jiraIssueKey: 'OLD-1', freshTicketId: 42, lastSyncedAt: '' });
    assert.deepEqual(f.db.insertManualSyncLink(link, seed), { status: 'freshLinked', existingLinkId: 'old-fresh' });
    f.raw.prepare('DELETE FROM sync_links').run();

    const intent = f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'old', oldFresh);
    assert.deepEqual(f.db.insertManualSyncLink(link, seed),
      { status: 'intentPending', direction: 'FRESH_TO_JIRA', sourceId: '42', marker: intent.marker, resolved: false });
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM sync_links').get().n, 0);
  } finally {
    await f.close();
  }
});

test('POST /links with NONE stores both baselines, seeds what exists, clears ignored rows and writes nothing remote', async t => {
  const f = await createFixture(t);
  try {
    const rule = f.db.getIntegration('rule-1')!;
    const insertIgnored = (id: string, provider: string, recordId: string, jiraIssueId: string | null) => f.raw.prepare(
      'INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'rule-1', provider, provider === 'JIRA' ? f.ids.jiraConnectionId : f.ids.freshConnectionId, recordId, jiraIssueId);
    insertIgnored('i-jira', 'JIRA', 'OLD-1', '101');
    insertIgnored('i-fresh', 'FRESH', '42', null);
    insertIgnored('i-other', 'FRESH', '43', null);

    const res = await f.link({ ...pair, pairingArtifacts: false });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ['artifacts', 'link', 'seeded', 'warnings']);
    assert.equal(body.artifacts, false);
    assert.deepEqual(body.warnings, []);
    assert.deepEqual(body.seeded, { comments: 1, notes: 1, jiraAttachments: 1, freshAttachments: 2, tasks: 0 });
    assert.deepEqual(Object.keys(body.link).sort(), ['freshTicketId', 'id', 'integrationId', 'jiraIssueId', 'jiraIssueKey', 'lastSyncedAt']);
    assert.deepEqual([body.link.integrationId, body.link.jiraIssueKey, body.link.jiraIssueId, body.link.freshTicketId], ['rule-1', 'TEST-1', '101', 42]);
    assert.deepEqual(f.writes, []);

    const link = f.db.getSyncLinkById('rule-1', body.link.id)!;
    assert.equal(link.jiraConnectionId, f.ids.jiraConnectionId);
    assert.equal(link.freshConnectionId, f.ids.freshConnectionId);
    const jira = buildJiraBaseline(makeIssue(), rule);
    const fresh = buildFreshBaseline(makeTicket(), rule);
    assert.equal(link.jiraChecksum, jira.checksum);
    assert.equal(link.freshChecksum, fresh.checksum);
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
    assert.deepEqual(link.metadata, plain({
      jiraSnapshot: jira.snapshot,
      freshSnapshot: fresh.snapshot,
      jiraMappingSignatures: mappingSignatures(rule, 'JIRA_TO_FRESH'),
      freshMappingSignatures: mappingSignatures(rule, 'FRESH_TO_JIRA')
    }), 'baselines and signatures only: no pending work');

    // Existing comments, notes and attachments are recorded as seen on their own side only.
    const comment = f.db.getSyncedComment(link.id, '10001')!;
    assert.deepEqual([comment.freshNoteId, comment.contentHash], [null, jiraCommentHash(jiraComment)]);
    const note = f.db.getSyncedComment(link.id, undefined, 500)!;
    assert.deepEqual([note.jiraCommentId, note.contentHash], [null, freshNoteHash(freshConversation)]);
    assert.deepEqual(f.raw.prepare(`SELECT jira_attachment_id AS j, fresh_attachment_id AS fr, file_name AS name, file_size AS size
      FROM synced_attachments WHERE sync_link_id = ? ORDER BY file_name`).all(link.id).map((row: any) => ({ ...row })), [
      { j: null, fr: 901, name: 'c.txt', size: 3 },
      { j: 'a1', fr: null, name: 'log.txt', size: 10 },
      { j: null, fr: 900, name: 'shot.png', size: 20 }
    ]);

    // Ignored rows of both records are cleared (the Jira one by issue id), others stay.
    assert.deepEqual(f.db.listIgnoredRecords('rule-1').map(row => row.id), ['i-other']);

    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM queue_jobs').get().n, 0, 'NONE queues nothing');
    const [log] = f.logs('LINK');
    assert.equal(f.logs('LINK').length, 1);
    assert.deepEqual([log.integration_id, log.jira_key, log.fresh_id, log.trigger_source, log.status], ['rule-1', 'TEST-1', 42, 'MANUAL', 'SUCCESS']);
    const payload = JSON.parse(log.payload);
    assert.equal(payload.actor, 'bearer');
    assert.equal(payload.initialDirection, 'NONE');
    assert.deepEqual(payload.seeded, body.seeded);

    // A second POST for the same pair is refused with the stored link.
    assert.equal((await assertRefused(f, pair, 409, /already linked/)).existingLinkId, link.id);
  } finally {
    await f.close();
  }
});

test('POST /links with NONE is allowed on a disabled rule', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { enabled: false })]);
  try {
    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().jobId, undefined);
  } finally {
    await f.close();
  }
});

test('POST /links writes the pairing artifacts, overwrites a stale id field and reports failed steps as warnings', async t => {
  const f = await createFixture(t, [baseRule('rule-1', {
    pairingCommentEnabled: true,
    jiraCustomFieldForTicketId: 'customfield_10185',
    freshCustomFieldForIssueKey: 'cf_jira_key',
    issueLinking: { syncRemoteLinks: true, freshCustomFieldForJiraLink: 'cf_jira_link' }
  })]);
  t.mock.method(console, 'warn', () => {});
  try {
    f.state.issue = async () => makeIssue({ customfield_10185: '999' });
    f.state.ticket = async () => makeTicket({ custom_fields: { cf_jira_key: 'TEST-1' } });
    f.state.addNote = async () => { throw { response: { status: 500 } }; };

    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json();
    assert.equal(body.artifacts, true);
    assert.equal(body.warnings.length, 1);
    assert.match(body.warnings[0], /pairing note/i);
    assert.deepEqual(f.writes, [
      'jira.updateIssue TEST-1 {"customfield_10185":"42"}',
      'jira.createRemoteLink TEST-1 https://test.freshservice.com/helpdesk/tickets/42 com.freshworks.freshdesk',
      'fresh.updateTicket 42 {"customFields":{"cf_jira_link":"https://test.atlassian.net/browse/TEST-1"}}',
      'jira.addComment TEST-1',
      'fresh.addNote 42'
    ], 'the Freshworks key field already holds the key and is not rewritten');

    // The link stays; the pairing comment is recorded, and unmapped artifact fields leave the baselines alone.
    const link = f.db.getSyncLinkById('rule-1', body.link.id)!;
    assert.ok(f.db.getSyncedComment(link.id, 'pairing-comment'));
    const rule = f.db.getIntegration('rule-1')!;
    assert.equal(link.jiraChecksum, buildJiraBaseline(makeIssue({ customfield_10185: '999' }), rule).checksum);
    assert.equal(link.freshChecksum, buildFreshBaseline(makeTicket({ custom_fields: { cf_jira_key: 'TEST-1' } }), rule).checksum);

    // pairingArtifacts: false writes nothing remote, not even the rule's remote link.
    f.writes.length = 0;
    f.state.issue = async () => ({ ...makeIssue(), id: '102', key: 'TEST-2' });
    f.state.ticket = async () => makeTicket({ id: 43 });
    const second = await f.link({ jiraKey: 'TEST-2', freshTicketId: 43, pairingArtifacts: false });
    assert.equal(second.statusCode, 201, second.body);
    assert.deepEqual(f.writes, []);
  } finally {
    await f.close();
  }
});

test('POST /links with a direction stores baselines and queues one RESYNC_LINK job carrying it', async t => {
  const f = await createFixture(t);
  try {
    const res = await f.link({ ...pair, initialDirection: 'JIRA_TO_FRESH', pairingArtifacts: false });
    assert.equal(res.statusCode, 201, res.body);
    const { jobId, link } = res.json();
    assert.equal(typeof jobId, 'string');
    const job = f.raw.prepare('SELECT * FROM queue_jobs WHERE id = ?').get(jobId);
    assert.deepEqual([job.type, job.status, job.priority], ['RESYNC_LINK', 'PENDING', QUEUE_PRIORITY.MANUAL]);
    assert.deepEqual(JSON.parse(job.payload), { integrationId: 'rule-1', linkId: link.id, jiraKey: 'TEST-1', freshTicketId: 42, direction: 'JIRA_TO_FRESH' });
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM queue_jobs').get().n, 1);

    // A lost job still leaves a valid NONE link: both baselines are there.
    const stored = f.db.getSyncLinkById('rule-1', link.id)!;
    assert.ok(stored.jiraChecksum && stored.freshChecksum);
    assert.ok(stored.metadata?.jiraSnapshot && stored.metadata?.freshSnapshot);
    assert.equal(JSON.parse(f.logs('LINK')[0].payload).initialDirection, 'JIRA_TO_FRESH');
    assert.deepEqual(f.writes, []);
  } finally {
    await f.close();
  }
});

test('POST /links asks before mirroring existing sub-tasks and tasks, and links once confirmed', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true, direction: 'BIDIRECTIONAL' } })]);
  try {
    f.state.issue = async () => makeIssue({ subtasks: [{ key: 'TEST-5' }, { key: 'TEST-6' }] });
    f.state.tasks = async () => [{ id: 1 }];
    const refused = await assertRefused(f, pair, 409, /sub-task/i);
    assert.deepEqual([refused.subtasks, refused.tasks], [2, 1]);

    const res = await f.link({ ...pair, allowSubtaskMirroring: true });
    assert.equal(res.statusCode, 201, res.body);
    const payload = JSON.parse(f.logs('LINK')[0].payload);
    assert.deepEqual([payload.subtasks, payload.tasks], [2, 1]);
  } finally {
    await f.close();
  }
});

test('POST /links pairs children that already mirror each other again instead of counting them', async t => {
  // A re-link after an unlink: the unlink cascaded synced_tasks, the mirrors are still there on both sides.
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true, direction: 'BIDIRECTIONAL' } })]);
  try {
    const subtask = (key: string, summary: string, status: string, description: unknown) =>
      ({ id: key, key, fields: { summary, status: { name: status }, description, issuetype: { name: 'Sub-task', subtask: true } } });
    const subtasks: Record<string, any> = {
      'TEST-5': subtask('TEST-5', 'Replace toner', 'In Progress', adf('Toner')),
      'TEST-6': subtask('TEST-6', 'Call vendor', 'To Do', adf('[###jira-sync-hub:effect|TASK_FRESH_TO_JIRA|rule-1|old-link|8]'))
    };
    f.state.issue = async key => subtasks[key] ?? makeIssue({ subtasks: [{ key: 'TEST-5' }, { key: 'TEST-6' }] });
    f.state.tasks = async () => [
      { id: 7, title: '[TEST-5] Replace toner', status: 2, description: '[###jira-sync-hub:effect|TASK_JIRA_TO_FRESH|rule-1|old-link|TEST-5]' },
      { id: 8, title: 'Call vendor', status: 1, description: '' }
    ];
    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(JSON.parse(res.body).seeded.tasks, 2);
    const rows = f.raw.prepare('SELECT jira_subtask_key, fresh_task_id, status, metadata FROM synced_tasks ORDER BY jira_subtask_key').all();
    assert.deepEqual(rows.map((row: any) => ({ ...row, metadata: JSON.parse(row.metadata) })), [
      { jira_subtask_key: 'TEST-5', fresh_task_id: 7, status: '2', metadata: { origin: 'JIRA',
        jiraSnapshot: { title: 'Replace toner', status: 'in progress' }, freshSnapshot: { title: '[TEST-5] Replace toner', status: '2' } } },
      { jira_subtask_key: 'TEST-6', fresh_task_id: 8, status: '1', metadata: { origin: 'FRESH',
        jiraSnapshot: { title: 'Call vendor', status: 'to do' }, freshSnapshot: { title: 'Call vendor', status: '1' } } }
    ]);
    assert.deepEqual(f.writes, []);
  } finally {
    await f.close();
  }
});

test('POST /links counts only the children without a mirror', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true, direction: 'BIDIRECTIONAL' } })]);
  try {
    f.state.issue = async key => key === 'TEST-5'
      ? { id: '5', key, fields: { summary: 'Replace toner', status: { name: 'To Do' }, description: adf('') } }
      : makeIssue({ subtasks: [{ key: 'TEST-5' }] });
    f.state.tasks = async () => [{ id: 7, title: '[TEST-5] Replace toner', status: 1, description: '' }, { id: 9, title: 'New task', status: 1 }];
    const refused = await assertRefused(f, pair, 409, /sub-task/i);
    assert.deepEqual([refused.subtasks, refused.tasks], [0, 1]);
  } finally {
    await f.close();
  }
});

test('POST /links applies the sub-task gate to a rule whose sub-task sync has no explicit direction', async t => {
  // The engine mirrors both ways when subtaskSync.direction is unset, so the gate must apply too.
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true } })]);
  try {
    f.state.issue = async () => makeIssue({ subtasks: [{ key: 'TEST-5' }] });
    f.state.tasks = async () => [{ id: 1 }];
    const refused = await assertRefused(f, pair, 409, /sub-task/i);
    assert.deepEqual([refused.subtasks, refused.tasks], [1, 1]);
  } finally {
    await f.close();
  }
});

test('POST /links skips the sub-task gate for a direction that does not mirror that side', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true, direction: 'FRESH_TO_JIRA' } })]);
  try {
    f.state.issue = async () => makeIssue({ subtasks: [{ key: 'TEST-5' }] });
    assert.equal((await f.link(pair)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test('POST /links counts only the children the rule direction mirrors', async t => {
  // A one-way rule never runs the other handler, so that side's children are never mirrored (JIRA_TO_FRESH skips
  // handleFreshEvent, FRESH_TO_JIRA skips handleJiraEvent) and must not be counted.
  for (const [direction, expected] of [['JIRA_TO_FRESH', [1, 0]], ['FRESH_TO_JIRA', [0, 1]]] as const) {
    const f = await createFixture(t, [baseRule('rule-1', { direction, subtaskSync: { enabled: true } })]);
    try {
      f.state.issue = async key => key === 'TEST-5'
        ? { id: '5', key, fields: { summary: 'Replace toner', status: { name: 'To Do' }, description: adf('') } }
        : makeIssue({ subtasks: [{ key: 'TEST-5' }] });
      f.state.tasks = async () => [{ id: 9, title: 'New task', status: 1, description: '' }];
      const refused = await assertRefused(f, pair, 409, /sub-task/i);
      assert.deepEqual([refused.subtasks, refused.tasks], expected, direction);
    } finally {
      await f.close();
    }
  }
});

test('POST /links skips the sub-task gate when the rule and sub-task directions leave no side mirrored', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { direction: 'JIRA_TO_FRESH', subtaskSync: { enabled: true, direction: 'FRESH_TO_JIRA' } })]);
  try {
    f.state.issue = async () => makeIssue({ subtasks: [{ key: 'TEST-5' }] });
    f.state.tasks = async () => { throw new Error('tasks must not be listed'); };
    assert.equal((await f.link(pair)).statusCode, 201);
  } finally {
    await f.close();
  }
});

test('POST /links treats a damaged mirror marker as no marker instead of failing', async t => {
  const f = await createFixture(t, [baseRule('rule-1', { subtaskSync: { enabled: true, direction: 'BIDIRECTIONAL' } })]);
  try {
    f.state.issue = async key => key === 'TEST-5'
      ? { id: '5', key, fields: { summary: 'Replace toner', status: { name: 'To Do' }, description: adf('[###jira-sync-hub:effect|TASK_FRESH_TO_JIRA|rule-1|old-link|%E0%A4%A]') } }
      : makeIssue({ subtasks: [{ key: 'TEST-5' }] });
    f.state.tasks = async () => [{ id: 9, title: 'New task', status: 1, description: '[###jira-sync-hub:effect|%ZZ|rule-1|old-link|TEST-5]' }];
    const refused = await assertRefused(f, pair, 409, /sub-task/i);
    assert.deepEqual([refused.subtasks, refused.tasks], [1, 1]);
  } finally {
    await f.close();
  }
});

test('POST /links links a pair of a valid rule while another Jira connection cannot be read (JFSHD-139)', async t => {
  const f = await createFixture(t);
  try {
    const other = addJiraConnection(f.db, { name: 'Broken Jira' });
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(other);
    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.doesNotMatch(res.body, /SECRET/);
  } finally {
    await f.close();
  }
});

test('POST /links refuses a record a connection that cannot be read created a counterpart for, and keeps that intent', async t => {
  const f = await createFixture(t);
  try {
    // The connection may point at another site; its resolved, unlinked intent stops a second POST once it can be read.
    const brokenJira = addJiraConnection(f.db, { name: 'Broken Jira' });
    const brokenFresh = addFreshConnection(f.db, { name: 'Broken Freshworks' });
    f.db.saveIntegration(baseRule('broken', { jiraConnectionId: brokenJira, freshConnectionId: brokenFresh }));
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id IN (?, ?)").run(brokenJira, brokenFresh);
    const cases = [
      ['JIRA_TO_FRESH', 'TEST-1', brokenJira, { id: 555 }],
      ['FRESH_TO_JIRA', '42', brokenFresh, { id: '555', key: 'ABC-77' }]
    ] as const;
    for (const [direction, sourceId, connectionId, result] of cases) {
      f.db.beginCreationIntent(direction, sourceId, 'broken', connectionId);
      f.db.setCreationIntentResult(direction, sourceId, result, connectionId);

      const refused = await assertRefused(f, pair, 409, /whose configuration cannot be read, so it counts as the same.*; make connection 'Broken (Jira|Freshworks)' readable again first/);
      assert.deepEqual([refused.integrationId, refused.intent], ['broken', { direction, sourceId }]);
      assert.doesNotMatch(JSON.stringify(refused), /SECRET/);
      assert.ok(f.db.getCreationIntent(direction, sourceId, connectionId)?.remoteResult, 'the resolved intent is kept');
      f.raw.prepare('DELETE FROM creation_intents').run();
    }
  } finally {
    await f.close();
  }
});

test('POST /links is refused when a readable same-site resolved intent hides one through a connection that cannot be read', async t => {
  const f = await createFixture(t);
  try {
    // findSameSiteHolder returns one holder; with these ids it meets the readable connection's intent first.
    const oldJira = addJiraConnection(f.db, { id: 'aaaa-old-jira', name: 'Old Jira' });
    const brokenJira = addJiraConnection(f.db, { id: 'zzzz-broken-jira', name: 'Broken Jira' });
    f.db.saveIntegration(baseRule('old', { jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('broken', { jiraConnectionId: brokenJira, freshConnectionId: f.ids.freshConnectionId }));
    for (const [integrationId, connectionId, result] of [['old', oldJira, { id: 555 }], ['broken', brokenJira, { id: 556 }]] as const) {
      f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', integrationId, connectionId);
      f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', result, connectionId);
    }
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(brokenJira);
    const held = f.db.findSameSiteHolder('JIRA', f.ids.jiraConnectionId, 'TEST-1');
    assert.deepEqual([held?.connectionId, held?.siteUnknown], [oldJira, undefined], 'the readable holder is met first');

    const refused = await assertRefused(f, pair, 409,
      /^A creation from JIRA_TO_FRESH TEST-1 has a counterpart that was never linked, and a connection it used cannot be read; make that connection readable again first/);
    assert.deepEqual(refused.intent, { direction: 'JIRA_TO_FRESH', sourceId: 'TEST-1' });
    assert.doesNotMatch(JSON.stringify(refused), /SECRET/);
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', brokenJira)?.remoteResult, 'the unreadable connection keeps its intent');
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', oldJira)?.remoteResult, 'nothing is removed when the link is refused');
  } finally {
    await f.close();
  }
});

test('POST /links is refused when readable holders hide a creation of the pair whose target connection cannot be read', async t => {
  const f = await createFixture(t);
  try {
    // 'to-broken' created ticket #42 from TEST-1 into a Freshworks connection that cannot be read (maybe another account);
    // the holders the checks before the transaction meet are both readable.
    const readableJira = addJiraConnection(f.db, { id: 'aaaa-jira', name: 'Readable Jira' });
    const brokenFresh = addFreshConnection(f.db, { id: 'zzzz-fresh', name: 'Broken Freshworks' });
    const readableFresh = addFreshConnection(f.db, { id: 'aaaa-fresh', name: 'Readable Freshworks' });
    f.db.saveIntegration(baseRule('to-broken', { jiraConnectionId: readableJira, freshConnectionId: brokenFresh }));
    f.db.saveIntegration(baseRule('other', { jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: readableFresh }));
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'to-broken', readableJira);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', { id: 42 }, readableJira);
    f.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'other', readableFresh);
    f.db.setCreationIntentResult('FRESH_TO_JIRA', '42', { id: '101', key: 'TEST-1' }, readableFresh);
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(brokenFresh);
    assert.equal(f.db.findSameSiteHolder('JIRA', f.ids.jiraConnectionId, 'TEST-1', '101')?.siteUnknown, undefined);
    assert.equal(f.db.findSameSiteHolder('FRESH', f.ids.freshConnectionId, '42')?.siteUnknown, undefined);

    const refused = await assertRefused(f, pair, 409,
      /^A creation from JIRA_TO_FRESH TEST-1 has a counterpart that was never linked, and a connection it used cannot be read; make that connection readable again first/);
    assert.doesNotMatch(JSON.stringify(refused), /SECRET/);
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', readableJira)?.remoteResult, 'the creation into the unreadable connection is kept');
  } finally {
    await f.close();
  }
});

test('insertManualSyncLink: a resolved intent through a connection that cannot be read blocks; one through a readable same-site connection is removed', async t => {
  const f = await createFixture(t);
  try {
    const oldJira = addJiraConnection(f.db, { name: 'Old Jira' });
    const brokenJira = addJiraConnection(f.db, { name: 'Broken Jira' });
    const brokenFresh = addFreshConnection(f.db, { name: 'Broken Freshworks' });
    f.db.saveIntegration(baseRule('old', { jiraConnectionId: oldJira, freshConnectionId: f.ids.freshConnectionId }));
    f.db.saveIntegration(baseRule('broken', { jiraConnectionId: brokenJira, freshConnectionId: brokenFresh }));
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'old', oldJira);
    f.db.setCreationIntentResult('JIRA_TO_FRESH', 'TEST-1', { id: 555 }, oldJira);
    f.raw.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id IN (?, ?)").run(brokenJira, brokenFresh);
    const link = { id: 'manual', integrationId: 'rule-1', jiraIssueId: '101', jiraIssueKey: 'TEST-1', freshTicketId: 42, lastSyncedAt: '' };
    const seed = { jiraComments: [], freshNotes: [], jiraAttachments: [], freshAttachments: [] };

    // Blocks whichever holder findSameSiteHolder meets first: kept, its rule would recover a second link on the same
    // site; removed, it would POST a second counterpart on another site.
    const cases = [
      ['JIRA_TO_FRESH', 'TEST-1', brokenJira, { id: 556 }],
      ['FRESH_TO_JIRA', '42', brokenFresh, { id: '557', key: 'ABC-77' }]
    ] as const;
    for (const [direction, sourceId, connectionId, result] of cases) {
      f.db.beginCreationIntent(direction, sourceId, 'broken', connectionId);
      f.db.setCreationIntentResult(direction, sourceId, result, connectionId);
      const refused = f.db.insertManualSyncLink(link, seed);
      assert.deepEqual(refused, { status: 'intentPending', direction, sourceId, marker: f.db.getCreationIntent(direction, sourceId, connectionId)!.marker,
        resolved: true, siteUnknown: true });
      assert.equal(f.db.getSyncLinkById('rule-1', 'manual'), null);
      assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', oldJira), 'nothing is removed when the link is refused');
      f.raw.prepare('DELETE FROM creation_intents WHERE source_connection_id = ?').run(connectionId);
    }

    // A creation of this very pair whose rule's target connection cannot be read: its source is readable, its target unknown.
    const midJira = addJiraConnection(f.db, { name: 'Mid Jira' });
    f.db.saveIntegration(baseRule('to-broken-fresh', { jiraConnectionId: midJira, freshConnectionId: brokenFresh }));
    f.db.saveIntegration(baseRule('to-broken-jira', { jiraConnectionId: brokenJira, freshConnectionId: f.ids.freshConnectionId }));
    const targets = [
      ['JIRA_TO_FRESH', 'TEST-1', 'to-broken-fresh', midJira, { id: 42 }],
      ['FRESH_TO_JIRA', '42', 'to-broken-jira', f.ids.freshConnectionId, { id: '101', key: 'TEST-1' }]
    ] as const;
    for (const [direction, sourceId, integrationId, connectionId, result] of targets) {
      f.raw.prepare('INSERT INTO creation_intents (direction, source_connection_id, source_id, integration_id, marker, remote_result, rejected) VALUES (?, ?, ?, ?, ?, ?, 0)')
        .run(direction, connectionId, sourceId, integrationId, `m-${integrationId}`, JSON.stringify(result));
      assert.deepEqual(f.db.insertManualSyncLink(link, seed), { status: 'intentPending', direction, sourceId, marker: `m-${integrationId}`, resolved: true, siteUnknown: true });
      assert.equal(f.db.getSyncLinkById('rule-1', 'manual'), null);
      f.raw.prepare('DELETE FROM creation_intents WHERE integration_id = ?').run(integrationId);
    }

    // A rejected intent there does not block (its rule creates again either way) and is kept.
    f.db.beginCreationIntent('JIRA_TO_FRESH', 'TEST-1', 'broken', brokenJira);
    f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'TEST-1', true, brokenJira);
    assert.equal(f.db.insertManualSyncLink(link, seed).status, 'created');
    assert.equal(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', oldJira), null, 'a readable same-site connection: removed with the link');
    assert.ok(f.db.getCreationIntent('JIRA_TO_FRESH', 'TEST-1', brokenJira)?.rejected, 'a connection whose site is unknown keeps its intent');
  } finally {
    await f.close();
  }
});

test('POST /links links a pair of a valid rule while another integration row cannot be parsed (JFSHD-140)', async t => {
  const f = await createFixture(t);
  try {
    // V8 quotes the stored text in a JSON.parse error.
    f.raw.prepare(`INSERT INTO integrations (id, name, jira_project_key, jira_issue_type, direction, field_mappings)
      VALUES ('bad', 'Bad', 'TEST', 'Task', 'BIDIRECTIONAL', '{"x":SECRET-FIELD')`).run();
    const res = await f.link(pair);
    assert.equal(res.statusCode, 201, res.body);
    assert.doesNotMatch(res.body, /SECRET/);
  } finally {
    await f.close();
  }
});

test('ignored-records routes list and delete the rows of one integration', async t => {
  const f = await createFixture(t, [baseRule('rule-1'), baseRule('rule-2')]);
  try {
    assert.equal((await f.call('GET', '/api/integrations/missing/ignored-records')).statusCode, 404);
    assert.equal((await f.call('DELETE', '/api/integrations/missing/ignored-records/x')).statusCode, 404);
    f.raw.prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, counterpart, reason)
      VALUES ('r1', 'rule-1', 'JIRA', 'c', 'TEST-1', '42', 'why'), ('r2', 'rule-2', 'FRESH', 'c', '42', 'TEST-1', NULL)`).run();
    const list = await f.call('GET', '/api/integrations/rule-1/ignored-records');
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().records.map((row: any) => [row.id, row.provider, row.recordId, row.counterpart, row.reason]), [['r1', 'JIRA', 'TEST-1', '42', 'why']]);
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/ignored-records/r2')).statusCode, 404, 'another rule\'s row');
    assert.equal((await f.call('DELETE', '/api/integrations/rule-1/ignored-records/r1')).statusCode, 200);
    assert.deepEqual((await f.call('GET', '/api/integrations/rule-1/ignored-records')).json().records, []);
    assert.equal(f.db.listIgnoredRecords('rule-2').length, 1);
  } finally {
    await f.close();
  }
});
