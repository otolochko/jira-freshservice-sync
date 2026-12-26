import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { BULK_VALUE_MAX, listPreviewRecords, previewRecords, PreviewPausedError } from '../services/sync/bulkPreview.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { addConnections, saveConnectedIntegration } from './helpers/connections.js';
import type { BulkPreviewRow, EntityFieldSnapshot, IntegrationRule } from '../types/index.js';

/** The bulk preview of a rule (JFSHD-157): which records, one row each, and nothing written. */

const rule = (over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: true, syncInternalNotes: true,
  syncAttachments: false, syncInlineImages: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over
});

const jiraIssue = (key = 'P-1', fields: Record<string, unknown> = {}): any => ({ id: key.split('-')[1], key, fields: {
  project: { key: 'P' }, issuetype: { name: 'Task' }, summary: `Summary of ${key}`, description: null, assignee: null,
  status: { name: 'Open' }, priority: { name: 'Medium' }, updated: '2026-01-01T00:00:00.000Z', ...fields
} });

const freshTicket = (id = 5, over: Record<string, unknown> = {}): any => ({
  id, subject: `Ticket ${id}`, description: '', status: 2, priority: 2, responder_id: null, type: 'Incident',
  updated_at: '2026-01-01T00:00:00.000Z', ...over
});

/** A client whose reads come from `reads`; any other method is a write and throws. */
function readOnlyClient(reads: Record<string, any>): any {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in reads) return reads[prop];
      return () => { throw new Error(`Preview attempted a write: ${prop}`); };
    }
  });
}

const TABLES = ['sync_links', 'sync_logs', 'creation_intents', 'side_effect_intents', 'queue_jobs', 'integrations', 'synced_comments'];
const counts = (db: AppDatabase) => Object.fromEntries(TABLES.map(table =>
  [table, ((db as any).db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]));

function fixture(t: TestContext, ruleOver: Partial<IntegrationRule> = {}, jira: Record<string, any> = {}, fresh: Record<string, any> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  saveConnectedIntegration(db, rule(ruleOver), ids);
  const integration = db.getIntegration('i')!;
  const clients = {
    jiraClient: readOnlyClient({ getIssue: async (key: string) => jiraIssue(key), matchesIssueJql: async () => true,
      getEditMeta: async () => ({}), getCreateFieldMeta: async () => undefined, ...jira }),
    freshClient: readOnlyClient({ getTicket: async (id: number) => freshTicket(id), ...fresh }),
    ...ids
  };
  const link = (over: Record<string, unknown> = {}) => db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1',
    freshTicketId: 5, ...ids, ...over } as any);
  const preview = async (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', records: string[], rateLimitPause?: RateLimitPause) => {
    const before = counts(db);
    const response = await previewRecords({ db, rateLimitPause }, clients, integration, direction, records);
    assert.deepEqual(counts(db), before, 'a bulk preview must not change any table');
    return response;
  };
  const row = async (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' = 'JIRA_TO_FRESH'): Promise<BulkPreviewRow> =>
    (await preview(direction, [direction === 'JIRA_TO_FRESH' ? 'P-1' : '5'])).rows[0];
  const list = (request: Partial<Parameters<typeof listPreviewRecords>[3]> = {}, rateLimitPause?: RateLimitPause) =>
    listPreviewRecords({ db, rateLimitPause }, clients, integration, { direction: 'JIRA_TO_FRESH', source: 'QUERY', limit: 50, ...request });
  return { db, ids, integration, clients, link, preview, row, list };
}

const rateLimited = () => Object.assign(new Error('HTTP 429'), { response: { status: 429, headers: { 'retry-after': '120' } } });

test('linked records are the rule\'s pairs, newest synced first, with the exact total and no provider request', async t => {
  const f = fixture(t, {}, { searchIssues: () => { throw new Error('no request'); } });
  f.link({ id: 'a', jiraIssueKey: 'P-1', jiraIssueId: '1', freshTicketId: 1 });
  f.link({ id: 'b', jiraIssueKey: 'P-2', jiraIssueId: '2', freshTicketId: 2 });
  f.link({ id: 'c', jiraIssueKey: 'P-3', jiraIssueId: '3', freshTicketId: 3 });
  for (const [id, at] of [['a', '2026-01-01'], ['b', '2026-03-01'], ['c', '2026-02-01']]) {
    (f.db as any).db.prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run(at, id);
  }
  assert.deepEqual(await f.list({ source: 'LINKED', limit: 2 }), { records: [{ id: 'P-2' }, { id: 'P-3' }], total: 3, complete: false });
  assert.deepEqual((await f.list({ source: 'LINKED', direction: 'FRESH_TO_JIRA' })).records, [{ id: '2' }, { id: '3' }, { id: '1' }]);
});

test('a draft without a saved id has no linked records', async t => {
  const f = fixture(t);
  f.link();
  const listed = await listPreviewRecords({ db: f.db }, f.clients, { ...f.integration, id: 'draft' }, { direction: 'JIRA_TO_FRESH', source: 'LINKED', limit: 50 });
  assert.deepEqual(listed, { records: [], total: 0, complete: true });
});

test('a draft on another connection has no linked records: its site has other tickets under the same ids', async t => {
  const f = fixture(t);
  f.link();
  const other = { ...f.clients, freshConnectionId: 'another' };
  const listed = await listPreviewRecords({ db: f.db }, other, f.integration, { direction: 'FRESH_TO_JIRA', source: 'LINKED', limit: 50 });
  assert.deepEqual(listed, { records: [], total: 0, complete: true });
});

test('a Jira search follows page tokens, lists a repeated record once, stops at the limit and keeps the first total', async t => {
  const calls: unknown[][] = [];
  const pages: Record<string, any> = {
    first: { total: 7, issues: [jiraIssue('P-1'), jiraIssue('P-2')], nextPageToken: 'two', isLast: false },
    two: { total: 2, issues: [jiraIssue('P-2'), jiraIssue('P-3')], nextPageToken: 'three', isLast: false },
    three: { total: 2, issues: [jiraIssue('P-4'), jiraIssue('P-5')], nextPageToken: 'four', isLast: false }
  };
  const f = fixture(t, {}, { searchIssues: async (...args: any[]) => { calls.push(args); return pages[args[4] ?? 'first']; } });
  const listed = await f.list({ limit: 4 });
  assert.deepEqual(listed, { total: 7, complete: false, records: ['P-1', 'P-2', 'P-3', 'P-4'].map(id => ({ id, title: `Summary of ${id}` })) });
  assert.deepEqual(calls.map(call => [call[0], call[1], call[2], call[4]]), [
    ['project = "P" AND issuetype = "Task" ORDER BY created DESC', 0, 100, undefined],
    ['project = "P" AND issuetype = "Task" ORDER BY created DESC', 2, 100, 'two'],
    ['project = "P" AND issuetype = "Task" ORDER BY created DESC', 4, 100, 'three']
  ]);
});

test('a Jira search with offset pages ends on the last page, with the typed JQL', async t => {
  const calls: unknown[][] = [];
  const f = fixture(t, {}, { searchIssues: async (...args: any[]) => {
    calls.push(args);
    return args[1] === 0 ? { total: 3, issues: [jiraIssue('P-1'), jiraIssue('P-2')], isLast: false } : { total: 3, issues: [jiraIssue('P-3')], isLast: true };
  } });
  const listed = await f.list({ query: 'labels = vpn' });
  assert.deepEqual(listed.records.map(record => record.id), ['P-1', 'P-2', 'P-3']);
  assert.deepEqual(calls.map(call => [call[0], call[1]]), [['labels = vpn', 0], ['labels = vpn', 2]]);
});

test('a Jira total that is only the size of a first page is no total, unless that page is the whole listing', async t => {
  for (const [isLast, total] of [[false, null], [true, 2]] as const) {
    // The client answers a failed count with the page size.
    const f = fixture(t, {}, { searchIssues: async () => ({ total: 2, issues: [jiraIssue('P-1'), jiraIssue('P-2')], isLast, nextPageToken: isLast ? undefined : 'next' }) });
    const listed = await f.list({ limit: 2 });
    assert.deepEqual([listed.records.length, listed.total, listed.complete], [2, total, isLast]);
  }
});

test('an empty Jira page that is not the last does not end the listing; one that never ends is not complete', async t => {
  let calls = 0;
  const answers = [{ total: 40, issues: [jiraIssue('P-1')], isLast: false, nextPageToken: 'a' }, { total: 0, issues: [], isLast: false, nextPageToken: 'b' },
    { total: 1, issues: [jiraIssue('P-2')], isLast: true }];
  const f = fixture(t, {}, { searchIssues: async () => answers[calls++] ?? { total: 0, issues: [], isLast: false, nextPageToken: 'c' } });
  const whole = await f.list();
  assert.deepEqual([whole.records.map(record => record.id), whole.complete], [['P-1', 'P-2'], true]);
  answers.splice(2);
  calls = 0;
  const endless = await f.list();
  assert.deepEqual([endless.records.map(record => record.id), endless.total, endless.complete, calls], [['P-1'], 40, false, 10]);
});

test('a Freshworks listing without a total counts exactly once it ends on a short page, and is capped before that', async t => {
  const calls: unknown[][] = [];
  const page = (from: number, size: number) => Array.from({ length: size }, (_, i) => freshTicket(from + i));
  const listing = { filterTickets: async (...args: any[]) => {
    calls.push(args);
    return { tickets: args[1] === 1 ? page(1, 3) : page(3, 2), pageSize: 3 };
  } };
  const f = fixture(t, { freshWorkspaceId: 4 }, {}, listing);
  const all = await f.list({ direction: 'FRESH_TO_JIRA' });
  assert.deepEqual(all, { total: 4, complete: true, records: [1, 2, 3, 4].map(id => ({ id: String(id), title: `Ticket ${id}` })) });
  assert.deepEqual(calls, [['', 1, 4, true], ['', 2, 4, true]]);

  const capped = await f.list({ direction: 'FRESH_TO_JIRA', limit: 2 });
  assert.deepEqual([capped.records.map(record => record.id), capped.total, capped.complete], [['1', '2'], null, false]);
});

test('a short Freshworks page below the search total is not the end', async t => {
  const pages = [[freshTicket(1)], [freshTicket(2)], []];
  const f = fixture(t, {}, {}, { filterTickets: async (_q: string, page: number) => ({ tickets: pages[page - 1] ?? [], total: 90, pageSize: 30 }) });
  const listed = await f.list({ direction: 'FRESH_TO_JIRA', query: 'status:2' });
  assert.deepEqual([listed.records.map(record => record.id), listed.total, listed.complete], [['1', '2'], 90, false]);
});

test('a Freshdesk search above its 300 readable tickets can be sampled', async t => {
  const client = new FreshClient({ platform: 'freshdesk', domain: 'example.freshdesk.com', apiKey: 'k' });
  const pages: number[] = [];
  (client as any).client = { get: async (_url: string, { params }: any) => {
    pages.push(params.page);
    return { data: { total: 450, results: Array.from({ length: 30 }, (_, i) => freshTicket((params.page - 1) * 30 + i + 1)) } };
  } };
  const f = fixture(t, {}, {}, { filterTickets: client.filterTickets.bind(client) });
  const listed = await f.list({ direction: 'FRESH_TO_JIRA', query: 'status:2', limit: 50 });
  assert.deepEqual([listed.records.length, listed.total, listed.complete, pages], [50, 450, false, [1, 2]]);
  await assert.rejects(client.filterTickets('status:2'), { message: 'Freshdesk filter exceeds the 300 ticket limit; narrow the migration query' });
});

test('a Freshworks filter uses the rule\'s department, its total, and drops tickets outside the scope', async t => {
  const calls: unknown[][] = [];
  const f = fixture(t, { freshDepartmentId: 9 }, {}, { filterTickets: async (...args: any[]) => {
    calls.push(args);
    return { tickets: [freshTicket(1, { department_id: 9 }), freshTicket(2, { department_id: 8 })], total: 2, pageSize: 30 };
  } });
  assert.deepEqual(await f.list({ direction: 'FRESH_TO_JIRA' }), { records: [{ id: '1', title: 'Ticket 1' }], total: 1, complete: true }, 'the total of the endpoint counts the ticket outside too');
  assert.deepEqual(calls, [['department_id:9', 1, undefined, true]]);
});

test('a Freshworks listing whose tickets are all outside the scope stops after a few pages and says it is not whole', async t => {
  let pages = 0;
  const f = fixture(t, { freshDepartmentId: 9 }, {}, { filterTickets: async (_query: string, page: number) => {
    pages++;
    return { tickets: Array.from({ length: 30 }, (_, i) => freshTicket(page * 30 + i, { department_id: 8 })), total: 30_000, pageSize: 30 };
  } });
  assert.deepEqual(await f.list({ direction: 'FRESH_TO_JIRA', limit: 200 }), { records: [], total: null, complete: false });
  assert.equal(pages, 10);
});

test('a listing that keeps returning the same page ends', async t => {
  let calls = 0;
  const f = fixture(t, {}, {}, { filterTickets: async () => { calls++; return { tickets: [freshTicket(1)], pageSize: 1 }; } });
  assert.deepEqual(await f.list({ direction: 'FRESH_TO_JIRA' }), { records: [{ id: '1', title: 'Ticket 1' }], total: null, complete: false });
  assert.equal(calls, 2);
});

test('a record listing while the site is paused asks nothing; a 429 pauses the site', async t => {
  let calls = 0;
  const f = fixture(t, {}, { searchIssues: async () => { calls++; throw rateLimited(); } });
  const pause = new RateLimitPause(() => Date.parse('2026-05-01T10:00:00.000Z'));
  const stopped = {
    reason: 'The Jira site is rate limited until 2026-05-01T10:02:00.000Z; try again after that',
    pausedUntil: '2026-05-01T10:02:00.000Z'
  };
  for (const expected of [1, 1]) {
    await assert.rejects(f.list({}, pause), (error: unknown) => {
      assert.ok(error instanceof PreviewPausedError);
      assert.deepEqual(error.stopped, stopped);
      return true;
    });
    assert.equal(calls, expected);
  }
});

test('rows: create, update with only the changed fields, no change, skip', async t => {
  const create = await fixture(t).row();
  assert.deepEqual(create, {
    id: 'P-1', title: 'Summary of P-1', action: 'CREATE', target: null,
    changes: [{ field: 'subject', proposed: 'Summary of P-1' }, { field: 'description', proposed: 'Created from Jira P-1' },
      { field: 'status', proposed: '2' }, { field: 'priority', proposed: '2' }],
    valuesShortened: false, conflict: null, missingMappings: [], reasons: [], errors: [], requests: { jira: 2, fresh: 4 }
  });

  const update = fixture(t, {}, {}, { getTicket: async () => freshTicket(5, { subject: 'Old' }) });
  update.link();
  const changed = await update.row();
  assert.deepEqual([changed.action, changed.target, changed.changes], ['UPDATE', '5', [{ field: 'subject', current: 'Old', proposed: 'Summary of P-1' }]]);

  const same = fixture(t, {}, {}, { getTicket: async () => freshTicket(5, { subject: 'Summary of P-1' }) });
  same.link();
  const unchanged = await same.row();
  assert.deepEqual([unchanged.action, unchanged.changes, unchanged.target], ['NO_CHANGE', [], '5']);

  const skipped = await fixture(t, { direction: 'FRESH_TO_JIRA' }).row();
  assert.deepEqual([skipped.action, skipped.changes, skipped.reasons, skipped.requests],
    ['SKIP', [], ['Rule direction is one-way Freshworks to Jira'], { jira: 1, fresh: 0 }]);
});

test('a comment header is not read for a bulk row, and is by the single preview', async t => {
  let comments = 0;
  const f = fixture(t, {}, { getComments: async () => { comments++; return []; } });
  await f.row();
  assert.equal(comments, 0);
  await previewRule(f.db, f.clients, f.integration, { jiraKey: 'P-1' });
  assert.equal(comments, 1);
});

test('a value over the limit is cut and the row says so', async t => {
  const long = 'x'.repeat(BULK_VALUE_MAX + 1);
  const exact = 'y'.repeat(BULK_VALUE_MAX);
  const cut = await fixture(t, {}, { getIssue: async () => jiraIssue('P-1', { summary: long }) }).row();
  assert.equal(cut.valuesShortened, true);
  assert.equal(cut.changes[0].proposed, `${'x'.repeat(BULK_VALUE_MAX)}…`);
  const whole = await fixture(t, {}, { getIssue: async () => jiraIssue('P-1', { summary: exact }) }).row();
  assert.deepEqual([whole.valuesShortened, whole.changes[0].proposed], [false, exact]);
});

test('missing mappings: a status and a priority the rows do not cover', async t => {
  const rows = { statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }], priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }] };
  assert.deepEqual((await fixture(t, rows).row()).missingMappings, [
    { field: 'status', value: 'Open', effect: 'written as 2 by the built-in rules' },
    { field: 'priority', value: 'Medium', effect: 'written as 2 by the built-in rules' }
  ]);
  const linked = fixture(t, rows);
  linked.link();
  assert.deepEqual((await linked.row()).missingMappings[0], { field: 'status', value: 'Open', effect: 'left unchanged' });
  assert.deepEqual((await fixture(t, rows, {}, { getTicket: async () => freshTicket(5, { status: 6 }) }).row('FRESH_TO_JIRA')).missingMappings, [
    { field: 'status', value: '6', effect: 'left unchanged' },
    { field: 'priority', value: '2', effect: 'written as Medium by the built-in rules' }
  ]);
});

test('no missing mapping without rows, for a creation default, or when a field mapping owns the target', async t => {
  assert.deepEqual((await fixture(t).row()).missingMappings, []);
  assert.deepEqual((await fixture(t, { statusMappings: [{ jiraStatus: 'Done', freshStatus: 4, isCreationDefault: true }] }).row()).missingMappings, []);
  const owned = fixture(t, {
    statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }], priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'customfield_2', freshField: 'priority', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'customfield_3', freshField: 'responder_id', direction: 'JIRA_TO_FRESH' }]
  }, { getIssue: async () => jiraIssue('P-1', { assignee: { accountId: 'a1', displayName: 'Ann' } }) });
  assert.deepEqual((await owned.row()).missingMappings, []);
});

test('an unknown priority code is reported also without rows', async t => {
  const row = await fixture(t, {}, {}, { getTicket: async () => freshTicket(5, { priority: 9 }) }).row('FRESH_TO_JIRA');
  assert.deepEqual(row.missingMappings, [{ field: 'priority', value: '9', effect: 'written as Medium by the built-in rules' }]);
});

test('a Jira status or priority the built-in rules do not know is reported without rows, one their default stands for is not', async t => {
  const missing = async (status: object, priority: string) =>
    (await fixture(t, {}, { getIssue: async () => jiraIssue('P-1', { status, priority: { name: priority } }) }).row()).missingMappings;
  assert.deepEqual(await missing({ name: 'Awaiting vendor', statusCategory: { key: 'indeterminate' } }, 'P1'), [
    { field: 'status', value: 'Awaiting vendor', effect: 'written as 2 by the built-in rules' },
    { field: 'priority', value: 'P1', effect: 'written as 2 by the built-in rules' }
  ]);
  assert.deepEqual(await missing({ name: 'Backlog', statusCategory: { key: 'new' } }, 'Medium'), []);
  assert.deepEqual(await missing({ name: 'In review', statusCategory: { key: 'indeterminate' } }, 'Highest'), []);
});

test('missing mappings: a user that only the fallback covers, and an unmatched agent of a mapped assignee', async t => {
  const assignee = { getIssue: async () => jiraIssue('P-1', { assignee: { accountId: 'a1', displayName: 'Ann' } }) };
  const responder = { getTicket: async () => freshTicket(5, { responder_id: 12 }) };
  const userSync = { autoMapByEmail: false, userMappings: [], fallbackFreshUserId: 99, fallbackJiraAccountId: 'fb' };
  assert.deepEqual((await fixture(t, { userSync }, assignee).row()).missingMappings,
    [{ field: 'responder_id', value: 'Ann', effect: 'no matching user: written as the fallback user 99' }]);
  assert.deepEqual((await fixture(t, { userSync }, {}, responder).row('FRESH_TO_JIRA')).missingMappings,
    [{ field: 'assignee', value: '12', effect: 'no matching user: written as the fallback user fb' }]);
  const mapped = { ...userSync, userMappings: [{ jiraAccountId: 'a1', freshUserId: 99 }] };
  assert.deepEqual((await fixture(t, { userSync: mapped }, assignee).row()).missingMappings, []);

  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'assignee', freshField: 'responder_id', direction: 'BIDIRECTIONAL' }];
  assert.deepEqual((await fixture(t, { fieldMappings }, {}, responder).row('FRESH_TO_JIRA')).missingMappings,
    [{ field: 'assignee', value: '12', effect: 'no matching user: sent as it is' }]);
  const known = { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'a1', freshUserId: 12 }] };
  assert.deepEqual((await fixture(t, { fieldMappings, userSync: known }, {}, responder).row('FRESH_TO_JIRA')).missingMappings, []);
});

test('missing mappings: a user nobody matches, on both sides, unset on create and unchanged on update', async t => {
  const assignee = { getIssue: async () => jiraIssue('P-1', { assignee: { accountId: 'a1', displayName: 'Ann' } }) };
  assert.deepEqual((await fixture(t, {}, assignee).row()).missingMappings, [{ field: 'responder_id', value: 'Ann', effect: 'no matching user: left unset' }]);
  const linked = fixture(t, {}, assignee);
  linked.link();
  assert.deepEqual((await linked.row()).missingMappings, [{ field: 'responder_id', value: 'Ann', effect: 'no matching user: left unchanged' }]);
  const responder = { getTicket: async () => freshTicket(5, { responder_id: 12 }) };
  assert.deepEqual((await fixture(t, {}, {}, responder).row('FRESH_TO_JIRA')).missingMappings,
    [{ field: 'assignee', value: '12', effect: 'no matching user: left unset' }]);
  const mapped = { userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'a1', freshUserId: 12 }] } };
  assert.deepEqual((await fixture(t, mapped, assignee).row()).missingMappings, []);
});

test('missing mappings: a value the field\'s value mapping does not list, per list item, and none for an empty or listed one', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [
    { jiraField: 'customfield_1', freshField: 'custom_fields.cf_site', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Kyiv', to: 'KV' }] },
    { jiraField: 'customfield_2', freshField: 'custom_fields.cf_tools', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'a', to: '1' }] },
    { jiraField: 'customfield_3', freshField: 'custom_fields.cf_empty', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'a', to: '1' }],
      defaultValueOnCreate: 'zz' }
  ];
  const row = await fixture(t, { fieldMappings }, { getIssue: async () => jiraIssue('P-1', { customfield_1: 'Lviv', customfield_2: ['a', 'b'] }) }).row();
  assert.deepEqual(row.missingMappings, [
    { field: 'custom_fields.cf_site', value: 'Lviv', effect: 'sent as it is' },
    { field: 'custom_fields.cf_tools', value: 'b', effect: 'sent as it is' }
  ]);
  const listed = fixture(t, { fieldMappings }, { getIssue: async () => jiraIssue('P-1', { customfield_1: 'Kyiv' }) });
  assert.deepEqual((await listed.row()).missingMappings, []);
  const back = await fixture(t, { fieldMappings }, {}, { getTicket: async () => freshTicket(5, { custom_fields: { cf_site: 'LV' } }) }).row('FRESH_TO_JIRA');
  assert.deepEqual(back.missingMappings, [{ field: 'customfield_1', value: 'LV', effect: 'sent as it is' }]);
});

test('missing mappings: a mapped field the sync cannot write', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_agent', direction: 'JIRA_TO_FRESH' }];
  const row = await fixture(t, { fieldMappings }, {
    getIssue: async () => jiraIssue('P-1', { customfield_1: { accountId: 'a9', displayName: 'Bob' } })
  }).row();
  assert.deepEqual(row.missingMappings, [{ field: 'custom_fields.cf_agent', value: 'Bob', effect: 'not written: no Freshworks agent is mapped to Jira user "Bob"' }]);
});

test('missing mappings: a value the Jira screen cannot take', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_site', direction: 'FRESH_TO_JIRA' }];
  const row = await fixture(t, { fieldMappings },
    { getCreateFieldMeta: async () => ({ customfield_1: { fieldId: 'customfield_1', name: 'Site', schema: { type: 'number' } } }) },
    { getTicket: async () => freshTicket(5, { custom_fields: { cf_site: 'north' } }) }).row('FRESH_TO_JIRA');
  assert.equal(row.missingMappings.length, 1);
  assert.deepEqual([row.missingMappings[0].field, row.missingMappings[0].value], ['customfield_1', 'north']);
  assert.match(row.missingMappings[0].effect, /^not written: /);

  // Without an entry in the value mapping too: the screen's refusal is what happens, so it is the only line.
  const mapped: IntegrationRule['fieldMappings'] = [{ ...fieldMappings[0], valueMapping: [{ from: '1', to: 'one' }] }];
  const meta = async () => ({ customfield_1: { fieldId: 'customfield_1', name: 'Site', schema: { type: 'number' } } });
  const both = fixture(t, { fieldMappings: mapped }, { getCreateFieldMeta: meta, getEditMeta: meta },
    { getTicket: async () => freshTicket(5, { custom_fields: { cf_site: 'north' } }) });
  const effects = async () => (await both.row('FRESH_TO_JIRA')).missingMappings.map(miss => miss.effect.split(':')[0]);
  assert.deepEqual(await effects(), ['not written']);
  both.link();
  assert.deepEqual(await effects(), ['not written']);
});

test('a linked pair that only gets its link or resolve fields is an update that lists them', async t => {
  const statusMappings = [{ jiraStatus: 'Open', freshStatus: 2 }];
  const row = async (over: Partial<IntegrationRule>, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', ticket: Record<string, unknown> = {}) => {
    const f = fixture(t, { conflictResolution: direction === 'JIRA_TO_FRESH' ? 'JIRA_WINS' : 'FRESH_WINS', statusMappings, ...over }, {},
      { getTicket: async (id: number) => freshTicket(id, { subject: 'Summary of P-1', ...ticket }) });
    f.link();
    const { action, changes, conflict } = await f.row(direction);
    return [action, changes, conflict];
  };
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) assert.deepEqual(await row({}, direction), ['NO_CHANGE', [], null], direction);
  assert.deepEqual(await row({ freshCustomFieldForIssueKey: 'cf_key' }, 'JIRA_TO_FRESH'), ['UPDATE', [{ field: 'custom_fields.cf_key', proposed: 'P-1' }], null]);
  assert.deepEqual(await row({ freshCustomFieldForIssueKey: 'cf_key' }, 'JIRA_TO_FRESH', { custom_fields: { cf_key: 'P-1' } }), ['NO_CHANGE', [], null]);
  assert.deepEqual(await row({ jiraCustomFieldForTicketId: 'customfield_1' }, 'JIRA_TO_FRESH'), ['UPDATE', [{ field: 'Jira customfield_1', proposed: '5' }], null]);
  assert.deepEqual(await row({ freshCustomFieldForIssueKey: 'cf_key' }, 'FRESH_TO_JIRA'), ['UPDATE', [{ field: 'Freshworks custom_fields.cf_key', proposed: 'P-1' }], null]);
  assert.deepEqual(await row({ freshCustomFieldForIssueKey: 'cf_key' }, 'FRESH_TO_JIRA', { custom_fields: { cf_key: 'P-1' } }), ['NO_CHANGE', [], null]);

  const resolve = { statusMappings: [{ jiraStatus: 'Open', freshStatus: 5 }], freshResolveFields: [{ field: 'resolution_notes', value: 'Done in {{jiraKey}}' }] };
  assert.deepEqual(await row(resolve, 'JIRA_TO_FRESH', { status: 5 }), ['UPDATE', [{ field: 'resolution_notes', proposed: 'Done in P-1' }], null]);
  assert.deepEqual(await row(resolve, 'JIRA_TO_FRESH', { status: 5, resolution_notes: 'Fixed' }), ['NO_CHANGE', [], null]);
  assert.deepEqual(await row({ freshResolveFields: resolve.freshResolveFields }, 'JIRA_TO_FRESH'), ['NO_CHANGE', [], null], 'the ticket stays open');
});

test('an update the handler would fail is a row with its changes and that error', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [
    { jiraField: 'status.name', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Done', to: '4' }] }];
  const f = fixture(t, { fieldMappings });
  f.link();
  const row = await f.row();
  assert.deepEqual([row.action, row.changes.map(change => [change.field, change.proposed]), row.errors, row.missingMappings], ['UPDATE',
    [['subject', 'Summary of P-1'], ['status', 'Open']], ["Freshworks field 'status' requires a positive integer ID or code"],
    [{ field: 'status', value: 'Open', effect: 'sent as it is' }]]);

  // The client checks a resolve field for the agent as `responder_id`.
  const resolve = fixture(t, { statusMappings: [{ jiraStatus: 'Open', freshStatus: 4 }], freshResolveFields: [{ field: 'responder_id', value: 'Ann Smith' }] });
  resolve.link();
  assert.deepEqual((await resolve.row()).errors, ["Freshworks field 'responder_id' requires a positive integer ID or code"]);
});

test('the ticket type of a field mapping is no missing mapping on Freshservice, which never gets it', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'customfield_1', freshField: 'type', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Bug', to: 'Incident' }] }];
  assert.deepEqual((await fixture(t, { fieldMappings }, { getIssue: async () => jiraIssue('P-1', { customfield_1: 'Incident' }) }).row()).missingMappings, []);
});

test('a field that is not on the Jira edit screen is not written and says so', async t => {
  const f = fixture(t, { conflictResolution: 'FRESH_WINS', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], jiraCustomFieldForTicketId: 'customfield_1' },
    { getEditMeta: async () => ({ summary: {} }) }, { getTicket: async () => freshTicket(5, { subject: 'Summary of P-1' }) });
  f.link();
  const row = await f.row('FRESH_TO_JIRA');
  assert.deepEqual([row.action, row.changes, row.missingMappings], ['NO_CHANGE', [],
    [{ field: 'customfield_1', value: '5', effect: 'not written: not on the Jira edit screen' }]]);

  // Nothing is lost when both sides are empty or equal.
  for (const value of [null, 'same']) {
    const equal = fixture(t, { conflictResolution: 'FRESH_WINS', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }],
      fieldMappings: [{ jiraField: 'customfield_2', freshField: 'custom_fields.cf_note', direction: 'FRESH_TO_JIRA' }] },
    { getEditMeta: async () => ({ summary: {} }), getIssue: async () => jiraIssue('P-1', { customfield_2: value }) },
    { getTicket: async () => freshTicket(5, { subject: 'Summary of P-1', custom_fields: { cf_note: value } }) });
    equal.link();
    const kept = await equal.row('FRESH_TO_JIRA');
    assert.deepEqual([kept.action, kept.missingMappings], ['NO_CHANGE', []], String(value));
    assert.ok(kept.reasons.includes('Not written: customfield_2 (not on the Jira edit screen)'));
  }
});

test('a linked issue that moved to another key is found by its id', async t => {
  const f = fixture(t, {}, { getIssue: async () => ({ ...jiraIssue('Q-1'), id: '1' }) });
  f.link({ jiraIssueId: '1', jiraIssueKey: 'P-1' });
  const row = await f.row();
  assert.deepEqual([row.action, row.target], ['UPDATE', '5']);
});

// A target edited after the baseline, in the summary.
const before: EntityFieldSnapshot = { summary: 'Before', description: '', status: 2, priority: 2 };
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-02-01T00:00:00.000Z';

test('conflict: each policy keeps the side it names, Jira to Freshworks', async t => {
  for (const [conflictResolution, targetTime, keeps] of [['LAST_WINS', NEW, 'TARGET'], ['LAST_WINS', OLD, 'SOURCE'], ['FRESH_WINS', OLD, 'TARGET'],
    ['JIRA_WINS', NEW, 'SOURCE']] as const) {
    const f = fixture(t, { conflictResolution }, {}, { getTicket: async () => freshTicket(5, { subject: 'Edited', updated_at: targetTime }) });
    f.link({ metadata: { freshSnapshot: before } });
    assert.deepEqual((await f.row()).conflict, { field: 'summary', policy: conflictResolution, keeps }, `${conflictResolution} ${targetTime}`);
  }
});

test('conflict: each policy keeps the side it names, Freshworks to Jira', async t => {
  for (const [conflictResolution, targetTime, keeps] of [['LAST_WINS', NEW, 'TARGET'], ['LAST_WINS', OLD, 'SOURCE'], ['JIRA_WINS', OLD, 'TARGET'],
    ['FRESH_WINS', NEW, 'SOURCE']] as const) {
    const f = fixture(t, { conflictResolution }, { getIssue: async () => jiraIssue('P-1', { summary: 'Edited', updated: targetTime }) });
    f.link({ metadata: { jiraSnapshot: { summary: 'Before', description: '', status: 'Open', priority: 'Medium' } } });
    assert.deepEqual((await f.row('FRESH_TO_JIRA')).conflict, { field: 'summary', policy: conflictResolution, keeps }, `${conflictResolution} ${targetTime}`);
  }
});

test('no conflict without a baseline, without a target edit, or without a change to write', async t => {
  const edited = { getTicket: async () => freshTicket(5, { subject: 'Edited', updated_at: NEW }) };
  const none = fixture(t, {}, {}, edited);
  none.link();
  assert.equal((await none.row()).conflict, null);
  const unedited = fixture(t, {}, {}, { getTicket: async () => freshTicket(5, { subject: 'Before', updated_at: NEW }) });
  unedited.link({ metadata: { freshSnapshot: before } });
  assert.equal((await unedited.row()).conflict, null);
  const nothing = fixture(t, {}, {}, { getTicket: async () => freshTicket(5, { subject: 'Summary of P-1', updated_at: NEW }) });
  nothing.link({ metadata: { freshSnapshot: before } });
  const row = await nothing.row();
  assert.deepEqual([row.action, row.conflict], ['NO_CHANGE', null]);
});

test('a custom field without a baseline is a conflict only where the handlers count it: a newer ticket under LAST_WINS', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_env', direction: 'BIDIRECTIONAL' }];
  for (const [conflictResolution, targetTime, conflict] of [['JIRA_WINS', NEW, null], ['LAST_WINS', OLD, null],
    ['LAST_WINS', NEW, { field: 'customFields.custom_fields.cf_env', policy: 'LAST_WINS', keeps: 'TARGET' }]] as const) {
    const f = fixture(t, { conflictResolution, fieldMappings }, { getIssue: async () => jiraIssue('P-1', { customfield_1: 'A' }) },
      { getTicket: async () => freshTicket(5, { subject: 'Before', updated_at: targetTime, custom_fields: { cf_env: 'B' } }) });
    f.link({ metadata: { freshSnapshot: { ...before, customFields: {} } } });
    assert.deepEqual((await f.row()).conflict, conflict, `${conflictResolution} ${targetTime}`);
  }
});

test('a conflict that keeps the target also holds back the link field of the source record', async t => {
  for (const [targetTime, conflict] of [[NEW, { field: 'assignee', policy: 'LAST_WINS', keeps: 'TARGET' }], [OLD, null]] as const) {
    const f = fixture(t, { jiraCustomFieldForTicketId: 'customfield_1' }, {},
      { getTicket: async () => freshTicket(5, { subject: 'Summary of P-1', responder_id: 12, updated_at: targetTime }) });
    f.link({ metadata: { freshSnapshot: { ...before, summary: 'Summary of P-1' } } });
    const row = await f.row();
    assert.deepEqual([row.changes.map(change => change.field), row.conflict], [['Jira customfield_1'], conflict], targetTime);
  }
});

test('one bad record is a row and does not end the batch', async t => {
  const f = fixture(t, {}, { getIssue: async (key: string) => {
    if (key === 'P-2') throw Object.assign(new Error('nope'), { response: { status: 404 } });
    if (key === 'P-3') throw Object.assign(new Error('boom'), { response: { status: 500 } });
    return jiraIssue(key);
  } });
  const { rows, stopped } = await f.preview('JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3', 'P-4']);
  assert.equal(stopped, null);
  assert.deepEqual(rows.map(row => [row.id, row.action]), [['P-1', 'CREATE'], ['P-2', 'ERROR'], ['P-3', 'ERROR'], ['P-4', 'CREATE']]);
  assert.deepEqual(rows[1], {
    id: 'P-2', title: '', action: 'ERROR', target: null, changes: [], valuesShortened: false, conflict: null, missingMappings: [],
    reasons: [], errors: ['Jira issue P-2 not found'], requests: { jira: 0, fresh: 0 }
  });
  assert.match(rows[2].errors[0], /^HTTP 500/);
  const fresh = fixture(t, {}, {}, { getTicket: async () => { throw Object.assign(new Error('gone'), { response: { status: 404 } }); } });
  assert.deepEqual((await fresh.preview('FRESH_TO_JIRA', ['8'])).rows[0].errors, ['Freshworks ticket 8 not found']);

  // The record of the row exists; its linked one is gone.
  const gone = async () => { throw Object.assign(new Error('HTTP 404'), { response: { status: 404 } }); };
  const noTicket = fixture(t, {}, {}, { getTicket: gone });
  noTicket.link();
  assert.deepEqual((await noTicket.row()).errors, ['Linked Freshworks ticket 5 not found']);
  const noIssue = fixture(t, {}, { getIssue: gone });
  noIssue.link();
  assert.deepEqual((await noIssue.row('FRESH_TO_JIRA')).errors, ['Linked Jira issue P-1 not found']);
});

test('a 429 in the middle keeps the rows so far, pauses the site and does not report the record', async t => {
  const asked: string[] = [];
  const f = fixture(t, {}, { getIssue: async (key: string) => { asked.push(key); if (key === 'P-2') throw rateLimited(); return jiraIssue(key); } });
  const pause = new RateLimitPause(() => Date.parse('2026-05-01T10:00:00.000Z'));
  const { rows, stopped } = await f.preview('JIRA_TO_FRESH', ['P-1', 'P-2', 'P-3'], pause);
  assert.deepEqual(rows.map(row => row.id), ['P-1']);
  assert.deepEqual(stopped, {
    reason: 'The Jira and Freshworks sites are rate limited until 2026-05-01T10:02:00.000Z; try again after that',
    pausedUntil: '2026-05-01T10:02:00.000Z'
  });
  assert.deepEqual(asked, ['P-1', 'P-2']);
  assert.ok(pause.remainingMs(f.ids.jiraConnectionId) > 0);
});

// A 429 the preview would otherwise list among a record's errors (the create screen read) ends the batch too.
test('a 429 caught inside the preview stops the batch', async t => {
  const fieldMappings: IntegrationRule['fieldMappings'] = [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_site', direction: 'FRESH_TO_JIRA' }];
  const limited = () => Object.assign(rateLimited(), { connectionId: f.ids.jiraConnectionId });
  const f: ReturnType<typeof fixture> = fixture(t, { fieldMappings }, { getCreateFieldMeta: async () => { throw limited(); } });
  const pause = new RateLimitPause(() => Date.parse('2026-05-01T10:00:00.000Z'));
  const { rows, stopped } = await f.preview('FRESH_TO_JIRA', ['5', '6'], pause);
  assert.deepEqual(rows, []);
  assert.equal(stopped?.reason, 'The Jira site is rate limited until 2026-05-01T10:02:00.000Z; try again after that');
});

test('a site that is paused already is not asked', async t => {
  const f = fixture(t, {}, { getIssue: async () => { throw new Error('no request'); } });
  const pause = new RateLimitPause(() => Date.parse('2026-05-01T10:00:00.000Z'));
  pause.pause(f.ids.freshConnectionId, 30);
  assert.deepEqual(await f.preview('JIRA_TO_FRESH', ['P-1'], pause), { rows: [], stopped: {
    reason: 'The Freshworks site is rate limited until 2026-05-01T10:00:30.000Z; try again after that',
    pausedUntil: '2026-05-01T10:00:30.000Z'
  } });
});

test('a synced pair is no change when the ticket holds a value in another type or an empty one in another form', async t => {
  const mapping = (jiraField: string, freshField: string, to?: string) =>
    ({ jiraField, freshField, direction: 'JIRA_TO_FRESH', ...(to === undefined ? {} : { valueMapping: [{ from: 'x', to }] }) });
  const f = (issue: Record<string, unknown>, ticket: Record<string, unknown>) => {
    const pair = fixture(t, {
      statusMappings: [{ jiraStatus: 'Open', freshStatus: '2' }], priorityMappings: [{ jiraPriority: 'Medium', freshPriority: '2' }],
      fieldMappings: [mapping('customfield_1', 'group_id', 'Support (ID: 123)'), mapping('customfield_2', 'custom_fields.cf_floor'),
        mapping('customfield_3', 'custom_fields.cf_note'), mapping('customfield_4', 'custom_fields.cf_sites'), mapping('customfield_5', 'custom_fields.cf_day')]
    } as any, { getIssue: async () => jiraIssue('P-1', { customfield_1: 'x', customfield_2: '5', customfield_3: null, customfield_4: ['a', 'b'], customfield_5: '2026-12-17', ...issue }) },
    { dateTimezone: undefined, getTicket: async () => freshTicket(5, { subject: 'Summary of P-1', group_id: 123, custom_fields: { cf_floor: 5, cf_note: '', cf_sites: ['b', 'a'], cf_day: '2026-12-17T00:00:00Z' }, ...ticket }) });
    pair.link();
    return pair.row();
  };
  const same = await f({}, {});
  assert.deepEqual([same.action, same.changes], ['NO_CHANGE', []]);
  // The values themselves still count, and an emptied field is an empty value, not a dash.
  assert.deepEqual((await f({ customfield_5: '2026-12-18' }, {})).changes.map(change => change.field), ['custom_fields.cf_day']);
  const changed = await f({ customfield_2: null }, { group_id: 124 });
  assert.deepEqual(changed.changes, [{ field: 'custom_fields.cf_floor', current: '5', proposed: null }, { field: 'group_id', current: '124', proposed: 'Support (ID: 123)' }]);
});
