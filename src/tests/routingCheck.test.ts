import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { checkRouting, type RoutingCheckInput } from '../services/sync/routingCheck.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import type { IntegrationRule, RoutingCheckResult, RoutingCheckRule, SyncLink } from '../types/index.js';

/** The routing check of one record against every rule on its site (JFSHD-168). */

const JIRA = 'jira-a';
const JIRA_B = 'jira-b';
const FRESH = 'fresh-a';

function baseRule(id: string, over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id, name: `Rule ${id}`, enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraConnectionId: JIRA, freshConnectionId: FRESH, statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, createdAt: '', updatedAt: '',
    ...over
  };
}

const jiraIssue = (over: Record<string, unknown> = {}, key = 'P-1', id = '10'): any => ({ id, key, fields: {
  project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Printer broken', description: null, status: { name: 'Open' },
  priority: { name: 'High' }, assignee: null, labels: ['vip'], ...over
} });
const freshTicket = (over: Record<string, unknown> = {}): any => ({ id: 42, subject: 'VPN down', description: '<p>Help</p>', status: 2, priority: 2,
  type: 'Incident', group_id: 23, department_id: 5, ...over });
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

type Reads = Record<string, (...args: any[]) => any>;

/** A real database and engine; the clients are read-only fakes per connection id, and any other method counts as a write. */
function setup(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  addJiraConnection(db, { id: JIRA, name: 'Jira A' });
  addFreshConnection(db, { id: FRESH, name: 'Fresh A' });
  const engine = new SyncEngine(db);
  const rateLimitPause = new RateLimitPause();
  const calls: string[] = [];
  const writes: string[] = [];
  const reads = {
    jira: {} as Record<string, Reads>,
    fresh: {} as Record<string, Reads>,
    issue: jiraIssue(),
    ticket: freshTicket()
  };
  const defaultJira: Reads = { getIssue: async () => structuredClone(reads.issue), matchIssueJqls: async (_id: string, jqls: string[]) => jqls.map(() => true) };
  const defaultFresh: Reads = { getTicket: async () => structuredClone(reads.ticket), getWorkspaces: async () => ({ items: [], truncated: false }) };
  const client = (connectionId: string, methods: Reads): any => new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const method = methods[prop];
      return (...args: unknown[]) => {
        if (!method) {
          writes.push(`${connectionId}.${prop}`);
          throw new Error(`Routing check attempted a write: ${prop}`);
        }
        calls.push([connectionId, prop, ...args].join(' '));
        return method(...args);
      };
    }
  });
  t.mock.method(engine, 'jiraClientFor', (id: string) => client(id, { ...defaultJira, ...reads.jira[id] }));
  t.mock.method(engine, 'freshClientFor', (id: string) => client(id, { ...defaultFresh, ...reads.fresh[id] }));

  const check = async (input: Omit<RoutingCheckInput, 'connectionId'> & { connectionId?: string }, now?: Date): Promise<RoutingCheckResult> => {
    const connectionId = input.connectionId ?? (input.jiraKey ? JIRA : FRESH);
    const result = await checkRouting({ db, syncEngine: engine, rateLimitPause, now }, { ...input, connectionId });
    // A write would otherwise hide as a rule that "could not be checked".
    assert.deepEqual(writes, [], 'no write client is called');
    return result;
  };
  const save = (id: string, over: Partial<IntegrationRule> = {}) => db.saveIntegration(baseRule(id, over));
  const link = (integrationId: string, over: Partial<SyncLink> = {}) => db.saveSyncLink({ id: `link-${integrationId}`, integrationId,
    jiraConnectionId: JIRA, freshConnectionId: FRESH, jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, lastSyncedAt: '', ...over } as SyncLink);
  const sql = (statement: string, ...params: unknown[]) => (db as any).db.prepare(statement).run(...params);
  const ignore = (integrationId: string, provider: 'JIRA' | 'FRESH', recordId: string, jiraIssueId: string | null = null) => sql(
    'INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id) VALUES (?, ?, ?, ?, ?, ?)',
    `ignored-${integrationId}`, integrationId, provider, provider === 'JIRA' ? JIRA : FRESH, recordId, jiraIssueId);
  const addSibling = () => addJiraConnection(db, { id: JIRA_B, name: 'Jira B' });
  return { db, engine, rateLimitPause, reads, calls, check, save, link, sql, ignore, addSibling };
}

const rowOf = (result: RoutingCheckResult, id: string): RoutingCheckRule => {
  const rows = result.rules.filter(rule => rule.integrationId === id);
  assert.equal(rows.length, 1, `one row for ${id}`);
  return rows[0];
};
const stepOf = (row: RoutingCheckRule, check: string) => row.steps.find(step => step.check === check);
/** The parts of a row every case states: outcome and enabled. */
const verdict = (result: RoutingCheckResult) => result.rules.map(rule => [rule.integrationId, rule.outcome, rule.enabled]);

const SIDES = [
  { side: 'Jira issue', input: { jiraKey: 'P-1' }, other: { jiraProjectKey: 'OTHER' }, reason: /^Project 'P' does not match rule project 'OTHER'$/, matched: 'Matches project P, type Task' },
  { side: 'Freshworks ticket', input: { freshTicketId: 42 }, other: { freshTicketType: 'Question' }, reason: /^Ticket type 'Incident' does not match rule ticket type 'Question'$/, matched: 'Matches every new ticket' }
];

for (const { side, input, other, reason, matched } of SIDES) {
  test(`routing check of a ${side}: no, one and two matching rules, and the list order decides nothing`, async t => {
    const s = setup(t);
    const none = await s.check(input);
    assert.deepEqual([none.rules, none.holders, none.overlap, none.maintenancePaused], [[], [], false, false]);

    s.save('x', other);
    const zero = await s.check(input);
    assert.deepEqual(verdict(zero), [['x', 'NO_MATCH', true]]);
    assert.match(stepOf(rowOf(zero, 'x'), 'ROUTING')!.text, reason);
    assert.equal(zero.overlap, false);

    s.save('one');
    const single = await s.check(input);
    assert.deepEqual(verdict(single), [['one', 'MATCH', true], ['x', 'NO_MATCH', true]]);
    assert.deepEqual(rowOf(single, 'one').steps, [{ check: 'ROUTING', result: 'PASSED', text: matched }]);
    assert.equal(single.overlap, false);

    s.save('two');
    const stamp = (id: string, at: string) => s.sql('UPDATE integrations SET created_at = ? WHERE id = ?', at, id);
    stamp('one', '2030-01-01 00:00:00');
    stamp('two', '2030-01-02 00:00:00');
    stamp('x', '2030-01-03 00:00:00');
    const order = s.db.getAllIntegrations().map(rule => rule.id);
    const both = await s.check(input);
    assert.deepEqual(verdict(both), [['one', 'MATCH', true], ['two', 'MATCH', true], ['x', 'NO_MATCH', true]]);
    assert.equal(both.overlap, true);
    for (const id of ['one', 'two']) {
      const row = rowOf(both, id);
      assert.deepEqual([row.steps, row.hold, row.blockers], [[{ check: 'ROUTING', result: 'PASSED', text: matched }], null, []]);
    }
    assert.doesNotMatch(JSON.stringify(both), /\b(wins?|winner|first|precedence|instead)\b/i, 'no text predicts which rule takes the record');

    stamp('one', '2030-01-02 00:00:00');
    stamp('two', '2030-01-01 00:00:00');
    stamp('x', '2029-01-01 00:00:00');
    assert.notDeepEqual(s.db.getAllIntegrations().map(rule => rule.id), order, 'the rule list order did change');
    assert.deepEqual(await s.check(input), both);

    s.save('two', { enabled: false });
    const disabled = await s.check(input);
    assert.deepEqual(verdict(disabled), [['one', 'MATCH', true], ['two', 'MATCH', false], ['x', 'NO_MATCH', true]]);
    assert.equal(disabled.overlap, false);
  });
}

test('routing check names why a rule rejects a record: project, issue type, direction and the Freshworks routing', async t => {
  const jira: Array<[string, Partial<IntegrationRule>, RegExp]> = [
    ['project', { jiraProjectKey: 'OPS' }, /^Project 'P' does not match rule project 'OPS'$/],
    ['issue-type', { jiraIssueType: 'Bug' }, /^Issue type 'Task' does not match rule configured type 'Bug'$/],
    ['one-way', { direction: 'FRESH_TO_JIRA' }, /^Rule direction is one-way Freshworks ⟶ Jira$/]
  ];
  const fresh: Array<[string, Partial<IntegrationRule>, RegExp]> = [
    ['ticket-type', { freshTicketType: 'Question' }, /^Ticket type 'Incident' does not match rule ticket type 'Question'$/],
    ['department', { freshDepartmentId: 6 }, /^Ticket department ID '5' does not match rule department ID '6'$/],
    ['group', { freshGroupId: 24 }, /^Ticket group ID '23' does not match rule group ID '24'$/],
    ['workspace', { freshWorkspaceId: 4 }, /^Ticket workspace ID '2' does not match rule workspace ID '4'$/],
    ['one-way', { direction: 'JIRA_TO_FRESH' }, /^Rule direction is one-way Jira ⟶ Freshworks$/]
  ];
  for (const [input, cases] of [[{ jiraKey: 'P-1' }, jira], [{ freshTicketId: 42 }, fresh]] as const) {
    for (const [name, over, reason] of cases) {
      await t.test(`${'jiraKey' in input ? 'Jira' : 'ticket'} ${name}`, async t => {
        const s = setup(t);
        s.reads.ticket = freshTicket({ workspace_id: 2 });
        s.save('rule', over);
        const result = await s.check(input);
        assert.deepEqual(verdict(result), [['rule', 'NO_MATCH', true]]);
        const step = stepOf(rowOf(result, 'rule'), 'ROUTING')!;
        assert.equal(step.result, 'FAILED');
        assert.match(step.text, reason);
        assert.equal(result.overlap, false);
      });
    }
  }
});

test('routing check explains a nested filter group line by line and applies the scope of an unlinked or a linked record', async t => {
  const s = setup(t);
  s.save('rule', { triggerFilters: {
    jiraFilters: {
      all: [],
      newItems: [{ match: 'ALL', conditions: [
        { field: 'summary', operator: 'CONTAINS', value: 'printer' },
        { match: 'ANY', conditions: [
          { field: 'priority', operator: 'EQUALS', value: 'Low' },
          { field: 'status', operator: 'EQUALS', value: 'Closed' }
        ] }
      ] }],
      synced: [{ field: 'priority', operator: 'EQUALS', value: 'High' }]
    },
    freshFilters: []
  } });

  const unlinked = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(unlinked), [['rule', 'NO_MATCH', true]]);
  const filters = stepOf(rowOf(unlinked, 'rule'), 'FILTERS')!;
  assert.equal(filters.result, 'FAILED');
  assert.equal(filters.text, 'Does not match the trigger filters for new records');
  assert.deepEqual(filters.filters, [
    { kind: 'GROUP', depth: 0, text: 'All of', result: false },
    { kind: 'CONDITION', depth: 1, text: 'summary CONTAINS "printer"', result: true, values: '["printer broken"]' },
    { kind: 'GROUP', depth: 1, text: 'Any of', result: false },
    { kind: 'CONDITION', depth: 2, text: 'priority EQUALS "Low"', result: false, values: '["high"]' },
    { kind: 'CONDITION', depth: 2, text: 'status EQUALS "Closed"', result: false, values: '["open"]' }
  ]);
  assert.equal(unlinked.overlap, false);

  s.link('rule');
  const linked = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(linked), [['rule', 'LINKED', true]]);
  const synced = stepOf(rowOf(linked, 'rule'), 'FILTERS')!;
  assert.deepEqual([synced.result, synced.text], ['PASSED', 'Matches the trigger filters for synced records']);
  assert.deepEqual(synced.filters, [{ kind: 'CONDITION', depth: 0, text: 'priority EQUALS "High"', result: true, values: '["high"]' }]);
  assert.equal(stepOf(rowOf(linked, 'rule'), 'ROUTING')!.text, 'A linked record stays with its rule whatever its project, type or group');
  assert.equal(linked.overlap, false);
});

test('routing check redacts the values of a field mapped to a credential-named field', async t => {
  const s = setup(t);
  s.reads.issue = jiraIssue({ customfield_200: 'hunter2-value' });
  s.save('rule', {
    fieldMappings: [{ jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'BIDIRECTIONAL' }],
    triggerFilters: { jiraFilters: [{ field: 'customfield_200', operator: 'IS_NOT_EMPTY', value: '' }], freshFilters: [] }
  });
  const result = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(result), [['rule', 'MATCH', true]]);
  assert.deepEqual(stepOf(rowOf(result, 'rule'), 'FILTERS')!.filters,
    [{ kind: 'CONDITION', depth: 0, text: 'customfield_200 IS_NOT_EMPTY', result: true, values: '[redacted]' }]);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
  assert.equal(result.overlap, false);
});

test('routing check asks Jira for the JQL filter only when the other checks pass; an error leaves only its rule unknown', async t => {
  const s = setup(t);
  s.reads.jira[JIRA] = { matchIssueJqls: async (_id: string, jqls: string[]) => jqls.map(jql =>
    jql === 'boom' ? new Error('JQL evaluation failed: bad field') : jql === 'yes') };
  s.save('match', { filterJiraJql: 'yes' });
  s.save('no-match', { filterJiraJql: 'nope' });
  s.save('error', { filterJiraJql: 'boom' });
  s.save('rejected', { jiraProjectKey: 'OPS', filterJiraJql: 'never-routing' });
  s.save('filtered', { filterJiraJql: 'never-filtered',
    triggerFilters: { jiraFilters: [{ field: 'priority', operator: 'EQUALS', value: 'Low' }], freshFilters: [] } });

  const result = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(result), [['match', 'MATCH', true], ['error', 'UNKNOWN', true], ['filtered', 'NO_MATCH', true],
    ['no-match', 'NO_MATCH', true], ['rejected', 'NO_MATCH', true]]);
  const jql = (id: string) => stepOf(rowOf(result, id), 'JQL')!;
  assert.deepEqual(jql('match'), { check: 'JQL', result: 'PASSED', text: 'Matches the JQL filter: yes' });
  assert.deepEqual(jql('no-match'), { check: 'JQL', result: 'FAILED', text: "Does not match the JQL filter, or the JQL is not valid (Jira answers both alike; the rule editor's JQL test tells them apart): nope" });
  assert.equal(jql('error').result, 'UNKNOWN');
  assert.match(jql('error').text, /^The JQL filter could not be checked: .*bad field/);
  assert.deepEqual(jql('rejected'), { check: 'JQL', result: 'NOT_RUN', text: 'Not checked, the record is already rejected: never-routing' });
  assert.deepEqual(jql('filtered'), { check: 'JQL', result: 'NOT_RUN', text: 'Not checked, the record is already rejected: never-filtered' });
  const [asked, ...more] = s.calls.filter(call => call.includes('matchIssueJqls'));
  assert.deepEqual([asked.split(' ')[2], asked.split(' ')[3].split(',').sort(), more], ['10', ['boom', 'nope', 'yes'], []], 'one request, by the issue id');
  assert.equal(result.overlap, false);
});

test('many JQL rules share one read of the issue and as few JQL requests as Jira allows', async t => {
  const s = setup(t);
  for (let i = 0; i < 30; i++) s.save(`r${i}`, { filterJiraJql: `labels = l${i % 25}` });
  const batches: number[] = [];
  s.reads.jira[JIRA] = { matchIssueJqls: async (_id: string, jqls: string[]) => {
    batches.push(jqls.length);
    return jqls.map(jql => jql !== 'labels = l3');
  } };
  const result = await s.check({ jiraKey: 'P-1' });
  assert.equal(s.calls.filter(call => call.includes('getIssue')).length, 1);
  assert.deepEqual(batches, [10, 10, 5], 'each query once, ten at a time');
  assert.deepEqual(result.rules.filter(rule => rule.outcome === 'NO_MATCH').map(rule => rule.integrationId).sort(), ['r28', 'r3'], 'each rule gets the answer of its own query');
  assert.equal(result.rules.filter(rule => rule.outcome === 'MATCH').length, 28);
});

test('a JQL request Jira refuses as a whole is asked query by query, so one rule does not hide the others', async t => {
  const s = setup(t);
  s.save('good', { filterJiraJql: 'good' });
  s.save('bad', { filterJiraJql: 'bad' });
  s.reads.jira[JIRA] = { matchIssueJqls: async (_id: string, jqls: string[]) => {
    if (jqls.includes('bad')) throw httpError(400);
    return jqls.map(() => true);
  } };
  assert.deepEqual(verdict(await s.check({ jiraKey: 'P-1' })), [['good', 'MATCH', true], ['bad', 'UNKNOWN', true]]);
});

test('a site that is rate limited is not asked, and a 429 of the check pauses it and parks its jobs', async t => {
  await t.test('paused before the check', async t => {
    for (const input of [{ jiraKey: 'P-1' }, { freshTicketId: 42 }]) {
      const s = setup(t);
      s.save('rule');
      s.rateLimitPause.pause(input.jiraKey ? JIRA : FRESH, 60);
      await assert.rejects(s.check(input), (error: any) => error.statusCode === 409 && Date.parse(error.pausedUntil) > Date.now()
        && /^The (Jira|Freshworks) site is rate limited until .+, so it was not asked/.test(error.message));
      assert.deepEqual(s.calls, []);
    }
  });

  const limited = () => Object.assign(new Error('HTTP 429'), { response: { status: 429, headers: { 'retry-after': '120' } } });
  const queued = (s: ReturnType<typeof setup>) => {
    s.db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { integrationId: 'r0', direction: 'JIRA_TO_FRESH', jiraKey: 'P-9' }, maxAttempts: 5 });
    return () => (s.db as any).db.prepare("SELECT status, attempts, scheduled_by FROM queue_jobs WHERE id = 'job'").get();
  };

  await t.test('a 429 while the record is read', async t => {
    const s = setup(t);
    s.save('r0');
    const job = queued(s);
    s.reads.jira[JIRA] = { getIssue: async () => { throw limited(); } };
    await assert.rejects(s.check({ jiraKey: 'P-1' }), (error: any) => error.statusCode === 500 && /429/.test(error.message));
    assert.ok(s.rateLimitPause.remainingMs(JIRA) > 100_000, 'paused for Retry-After');
    assert.deepEqual({ ...job() }, { status: 'PENDING', attempts: 0, scheduled_by: 'RATE_LIMIT' });
  });

  await t.test('a 429 of a JQL request stops the later ones; rules without JQL keep their result', async t => {
    const s = setup(t);
    for (let i = 0; i < 25; i++) s.save(`r${i}`, { filterJiraJql: `labels = l${i}` });
    s.save('plain');
    const job = queued(s);
    let requests = 0;
    s.reads.jira[JIRA] = { matchIssueJqls: async () => { requests++; throw limited(); } };
    const result = await s.check({ jiraKey: 'P-1' });
    assert.equal(requests, 1);
    assert.equal(rowOf(result, 'plain').outcome, 'MATCH');
    assert.equal(result.rules.filter(rule => rule.outcome === 'UNKNOWN').length, 25);
    assert.deepEqual(rowOf(result, 'plain').blockers, ["The provider rate limit pauses connection 'Jira A'"], 'the new pause shows');
    assert.ok(result.rules.some(rule => /site is rate limited until/.test(stepOf(rule, 'JQL')?.text ?? '')));
    assert.equal(job().scheduled_by, 'RATE_LIMIT');
    assert.equal(s.rateLimitPause.remainingMs(FRESH), 0, 'only the site that answered 429');
  });

  await t.test('a 429 of the workspace list', async t => {
    const s = setup(t);
    s.save('rule');
    s.reads.ticket = freshTicket({ workspace_id: 3 });
    s.reads.fresh[FRESH] = { getWorkspaces: async () => { throw limited(); } };
    const result = await s.check({ freshTicketId: 42 });
    assert.equal(stepOf(rowOf(result, 'rule'), 'DISCOVERY')!.result, 'UNKNOWN');
    assert.ok(s.rateLimitPause.remainingMs(FRESH) > 0);
  });
});

test('a linked record belongs to its rule; another matching rule is held and names it', async t => {
  for (const { input, held, counterpart, connection } of [
    { input: { jiraKey: 'P-1' }, held: "Already linked to Freshworks ticket #42 by rule 'Rule owner'", counterpart: '#42', connection: { id: JIRA, name: 'Jira A' } },
    { input: { freshTicketId: 42 }, held: "Already linked to Jira issue P-1 by rule 'Rule owner'", counterpart: 'P-1', connection: { id: FRESH, name: 'Fresh A' } }
  ]) {
    await t.test(connection.name, async t => {
      const s = setup(t);
      s.save('owner');
      s.save('second');
      s.link('owner');
      const result = await s.check(input);
      assert.deepEqual(verdict(result), [['owner', 'LINKED', true], ['second', 'HELD', true]]);
      assert.equal(rowOf(result, 'owner').hold, null);
      assert.equal(rowOf(result, 'second').hold, held);
      assert.deepEqual(result.holders, [{ kind: 'LINK', integrationId: 'owner', integrationName: 'Rule owner', connection, counterpart }]);
      assert.equal(result.overlap, false);
    });
  }

  await t.test('a one-way owner keeps the pair but does not send its changes', async t => {
    const s = setup(t);
    s.save('owner', { direction: 'FRESH_TO_JIRA' });
    s.link('owner');
    const result = await s.check({ jiraKey: 'P-1' });
    assert.deepEqual(verdict(result), [['owner', 'LINKED', true]]);
    assert.deepEqual(stepOf(rowOf(result, 'owner'), 'ROUTING'),
      { check: 'ROUTING', result: 'FAILED', text: 'Rule direction is one-way Freshworks ⟶ Jira: changes of this record are not sent' });
  });
});

test('a moved Jira issue is still linked through its id, and the stored key is left as it was', async t => {
  const s = setup(t);
  s.save('owner');
  s.save('second');
  s.link('owner', { jiraIssueKey: 'OLD-1' });
  const result = await s.check({ jiraKey: 'OLD-1' });
  assert.deepEqual([result.record.requestedId, result.record.id], ['OLD-1', 'P-1']);
  assert.deepEqual(verdict(result), [['owner', 'LINKED', true], ['second', 'HELD', true]]);
  assert.equal(rowOf(result, 'second').hold, "Already linked to Freshworks ticket #42 by rule 'Rule owner'");
  assert.deepEqual(result.holders.map(holder => [holder.kind, holder.integrationId, holder.counterpart]), [['LINK', 'owner', '#42']]);
  assert.equal(result.overlap, false);
  assert.equal(s.db.getSyncLinkByJiraKey(JIRA, 'OLD-1')?.id, 'link-owner', 'the check does not rekey the link');
});

test('links, creation intents, ignored records and markers hold a second counterpart', async t => {
  /** Rule 'a' on connection A and rule 'b' on a second connection to the same Jira site. */
  const siblings = (t: TestContext) => {
    const s = setup(t);
    s.addSibling();
    s.save('a');
    s.save('b', { jiraConnectionId: JIRA_B });
    return s;
  };
  const sibling = { id: JIRA_B, name: 'Jira B' };

  await t.test('a link through the sibling connection', async t => {
    const s = siblings(t);
    s.link('b', { jiraConnectionId: JIRA_B });
    const result = await s.check({ jiraKey: 'P-1' });
    assert.deepEqual(verdict(result), [['b', 'LINKED', true], ['a', 'HELD', true]]);
    assert.match(rowOf(result, 'a').hold!, /^Not creating a duplicate: Jira issue P-1 is already linked to Freshworks ticket #42 by integration 'Rule b' \(b\) through connection 'Jira B' \(jira-b\)/);
    assert.deepEqual(result.holders, [{ kind: 'LINK', integrationId: 'b', integrationName: 'Rule b', connection: sibling, counterpart: '#42' }]);
    assert.equal(result.overlap, false);
  });

  for (const { name, resolved, hold, counterpart } of [
    { name: 'an open creation intent through the sibling connection', resolved: false, hold: /has a creation of unknown outcome \(intent syncintent[a-f0-9]{32}\) by integration 'Rule b'/, counterpart: null },
    { name: 'a resolved, unlinked creation intent through the sibling connection', resolved: true, hold: /already has a counterpart \(Freshworks ticket #55\) created by integration 'Rule b'.* that was never linked/, counterpart: '#55' }
  ]) {
    await t.test(name, async t => {
      const s = siblings(t);
      const intent = s.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'b', JIRA_B);
      if (resolved) s.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-1', { id: 55 }, JIRA_B);
      const result = await s.check({ jiraKey: 'P-1' });
      assert.deepEqual(verdict(result), [['b', 'CREATING', true], ['a', 'HELD', true]]);
      assert.equal(rowOf(result, 'b').hold, resolved
        ? `This rule already created the counterpart (intent ${intent.marker}); the next run whose checks pass links it and creates no second record`
        : `This rule started the creation and its outcome is unknown (intent ${intent.marker}); the next run whose checks pass searches for the created record, and if it finds none, the intent must be resolved or rejected`);
      assert.match(rowOf(result, 'a').hold!, hold);
      assert.deepEqual(result.holders, [{ kind: 'CREATION', integrationId: 'b', integrationName: 'Rule b', connection: sibling, counterpart }]);
      assert.equal(result.overlap, false);
    });
  }

  for (const rejected of [false, true]) {
    await t.test(`another rule's ${rejected ? 'rejected ' : ''}intent on the same connection`, async t => {
      const s = setup(t);
      s.save('a');
      s.save('c');
      const intent = s.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'c', JIRA);
      if (rejected) s.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', true, JIRA);
      const result = await s.check({ jiraKey: 'P-1' });
      assert.deepEqual(verdict(result), [['c', rejected ? 'MATCH' : 'CREATING', true], ['a', 'HELD', true]]);
      assert.equal(rowOf(result, 'a').hold, `Rule 'Rule c' has reserved the creation of the counterpart (intent ${intent.marker}); resolve it there first`);
      assert.deepEqual(result.holders.map(holder => holder.integrationId), rejected ? [] : ['c']);
      assert.equal(result.overlap, false);
    });
  }

  for (const { name, recordId, jiraIssueId, key } of [
    { name: 'an ignored record', recordId: 'P-1', jiraIssueId: null, key: 'P-1' },
    { name: 'an ignored record of a moved issue, by its id', recordId: 'OLD-1', jiraIssueId: '10', key: 'OLD-1' }
  ]) {
    await t.test(name, async t => {
      const s = setup(t);
      s.save('a');
      s.save('c');
      s.ignore('a', 'JIRA', recordId, jiraIssueId);
      const result = await s.check({ jiraKey: key });
      assert.deepEqual(verdict(result), [['c', 'MATCH', true], ['a', 'EXCLUDED', true]]);
      assert.equal(rowOf(result, 'a').hold, 'Unlinked with re-creation suppressed for this rule; Synced issues, Ignored records lifts it');
      assert.equal(result.overlap, false);
    });
  }

  await t.test('an ignored ticket', async t => {
    const s = setup(t);
    s.save('a');
    s.ignore('a', 'FRESH', '42');
    const result = await s.check({ freshTicketId: 42 });
    assert.deepEqual(verdict(result), [['a', 'EXCLUDED', true]]);
    assert.match(rowOf(result, 'a').hold!, /re-creation suppressed/);
    assert.equal(result.overlap, false);
  });

  for (const { side, direction, sourceId, input } of [
    { side: 'Jira description', direction: 'FRESH_TO_JIRA' as const, sourceId: '99', input: { jiraKey: 'P-1' } },
    { side: 'ticket description', direction: 'JIRA_TO_FRESH' as const, sourceId: 'P-9', input: { freshTicketId: 42 } }
  ]) {
    await t.test(`a ${side} with a creation marker of the opposite direction`, async t => {
      const s = setup(t);
      s.save('a');
      const { marker } = s.db.beginCreationIntent(direction, sourceId, 'a', direction === 'FRESH_TO_JIRA' ? FRESH : JIRA);
      s.reads.issue = jiraIssue({ description: descriptionToAdf(`<p>${marker}</p>`) });
      s.reads.ticket = freshTicket({ description: `<p>${marker}</p>` });
      const result = await s.check(input);
      assert.deepEqual(verdict(result), [['a', 'HELD', true]]);
      assert.equal(rowOf(result, 'a').hold, `Unlinked target carries creation intent ${marker}; recover ${direction} ${sourceId} before syncing this target`);
      assert.equal(result.overlap, false);
    });
  }
});

test('each rule is judged on what its own connection reads', async t => {
  const siblings = (t: TestContext, over: Partial<IntegrationRule> = {}) => {
    const s = setup(t);
    s.addSibling();
    s.save('a', over);
    s.save('b', { ...over, jiraConnectionId: JIRA_B });
    return s;
  };

  for (const status of [404, 403]) {
    await t.test(`the sibling connection gets HTTP ${status}`, async t => {
      const s = siblings(t);
      s.reads.jira[JIRA_B] = { getIssue: async () => { throw httpError(status); } };
      const result = await s.check({ jiraKey: 'P-1' });
      assert.deepEqual(verdict(result), [['a', 'MATCH', true], ['b', 'UNKNOWN', true]]);
      const [step, ...rest] = rowOf(result, 'b').steps;
      assert.deepEqual([step.check, step.result, rest.length], ['READ', 'UNKNOWN', 0]);
      assert.match(step.text, status === 404
        ? /^Connection 'Jira B' cannot read this record: Jira issue P-1 not found$/
        : /^Connection 'Jira B' cannot read this record: .+/);
      assert.equal(result.overlap, false);
    });
  }

  await t.test('the sibling connection sees other field values', async t => {
    const s = siblings(t, { triggerFilters: { jiraFilters: [{ field: 'priority', operator: 'EQUALS', value: 'High' }], freshFilters: [] } });
    s.reads.jira[JIRA_B] = { getIssue: async () => jiraIssue({ priority: { name: 'Low' } }) };
    const result = await s.check({ jiraKey: 'P-1' });
    assert.deepEqual(verdict(result), [['a', 'MATCH', true], ['b', 'NO_MATCH', true]]);
    assert.equal(stepOf(rowOf(result, 'b'), 'FILTERS')!.filters![0].values, '["low"]');
    assert.equal(result.overlap, false);
  });

  await t.test('the sibling connection cannot be read', async t => {
    const s = siblings(t);
    s.sql('UPDATE connections SET config = ? WHERE id = ?', 'SECRET-TOKEN-123', JIRA_B);
    const result = await s.check({ jiraKey: 'P-1' });
    assert.deepEqual(verdict(result), [['a', 'MATCH', true], ['b', 'UNKNOWN', true]]);
    assert.match(stepOf(rowOf(result, 'b'), 'READ')!.text, /^Connection 'Jira B' cannot read this record: Jira connection "Jira B" \(jira-b\) cannot be read/);
    assert.match(rowOf(result, 'b').blockers.join(), /cannot be read/);
    assert.deepEqual(rowOf(result, 'a').blockers, []);
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
    assert.equal(result.overlap, false);

    // A pair there blocks a second counterpart (fail closed), but may belong to another site's record.
    s.link('b', { jiraConnectionId: JIRA_B });
    const linked = await s.check({ jiraKey: 'P-1' });
    assert.deepEqual(verdict(linked), [['b', 'LINKED', true], ['a', 'HELD', true]]);
    assert.match(rowOf(linked, 'b').hold!, /^Connection 'Jira B' cannot be read, so it counts as the same site; the pair may belong to a record of another site$/);
    assert.deepEqual(linked.holders.map(holder => [holder.integrationId, holder.siteUnknown]), [['b', true]]);
  });
});

test('a rule that cannot be parsed stays listed on its site; rules of another site are not listed', async t => {
  const s = setup(t);
  addJiraConnection(s.db, { id: 'jira-far', name: 'Far Jira', config: { baseUrl: 'https://far.atlassian.net' } });
  s.save('good');
  s.save('bad');
  s.save('far', { jiraConnectionId: 'jira-far' });
  s.save('far-bad', { jiraConnectionId: 'jira-far' });
  s.sql("UPDATE integrations SET field_mappings = '[SECRET-ROW-TEXT' WHERE id IN ('bad', 'far-bad')");

  const result = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(result), [['good', 'MATCH', true], ['bad', 'UNKNOWN', true]]);
  assert.deepEqual(rowOf(result, 'bad'), { integrationId: 'bad', name: 'Rule bad', draft: false, enabled: true, direction: null,
    connection: { id: JIRA, name: 'Jira A' }, target: null, outcome: 'UNKNOWN',
    steps: [{ check: 'READ', result: 'UNKNOWN', text: 'The stored configuration of this rule cannot be read' }], hold: null, blockers: [] });
  assert.equal(result.overlap, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.equal(s.calls.some(call => call.startsWith('jira-far')), false);

  s.link('bad');
  const linked = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(linked), [['bad', 'LINKED', true], ['good', 'HELD', true]]);
  assert.equal(rowOf(linked, 'good').hold, "Already linked to Freshworks ticket #42 by rule 'Rule bad'");
  assert.equal(linked.overlap, false);
});

test('a rule that cannot be evaluated is one row and hides no other rule', async t => {
  const s = setup(t);
  s.save('good');
  s.save('odd');
  s.sql("UPDATE integrations SET trigger_filters = ? WHERE id = 'odd'", '{"jiraFilters":{"all":5}}');
  const result = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(result), [['good', 'MATCH', true], ['odd', 'UNKNOWN', true]]);
  assert.match(rowOf(result, 'odd').steps[0].text, /^This rule could not be checked/);
});

test('a Jira sub-task is never routed on its own', async t => {
  const s = setup(t);
  s.save('any', { jiraIssueType: '' });
  s.reads.issue = jiraIssue({ issuetype: { name: 'Sub-task', subtask: true }, parent: { key: 'P-0' } });
  const result = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(verdict(result), [['any', 'NO_MATCH', true]]);
  assert.deepEqual(rowOf(result, 'any').steps, [{ check: 'ROUTING', result: 'FAILED',
    text: 'Sub-tasks follow the pair of their parent and are never routed on their own; check P-0 instead' }]);
});

test('a ticket linked or being created through a second connection to the same Freshworks account', async t => {
  const FRESH_B = 'fresh-b';
  const siblings = (t: TestContext) => {
    const s = setup(t);
    addFreshConnection(s.db, { id: FRESH_B, name: 'Fresh B' });
    s.save('a', { direction: 'FRESH_TO_JIRA' });
    s.save('b', { freshConnectionId: FRESH_B });
    return s;
  };
  await t.test('a link', async t => {
    const s = siblings(t);
    s.link('b', { freshConnectionId: FRESH_B });
    const result = await s.check({ freshTicketId: 42 });
    assert.deepEqual(verdict(result), [['b', 'LINKED', true], ['a', 'HELD', true]]);
    assert.deepEqual(result.holders, [{ kind: 'LINK', integrationId: 'b', integrationName: 'Rule b', connection: { id: FRESH_B, name: 'Fresh B' }, counterpart: 'P-1' }]);
    assert.equal(rowOf(result, 'a').target, 'Jira A: project P, type Task');
  });
  await t.test('a created issue that was never linked', async t => {
    const s = siblings(t);
    s.db.beginCreationIntent('FRESH_TO_JIRA', '42', 'b', FRESH_B);
    s.db.setCreationIntentResult('FRESH_TO_JIRA', '42', { id: '77', key: 'P-77' }, FRESH_B);
    const result = await s.check({ freshTicketId: 42 });
    assert.deepEqual(verdict(result), [['b', 'CREATING', true], ['a', 'HELD', true]]);
    assert.deepEqual(result.holders.map(holder => [holder.kind, holder.counterpart]), [['CREATION', 'P-77']]);
  });
});

test('a linked pair says what is not settled about it, and a one-way owner of a ticket sends nothing back', async t => {
  const s = setup(t);
  s.save('owner', { direction: 'JIRA_TO_FRESH', freshTicketType: 'Incident', freshDepartmentId: 5, freshGroupId: 23 });
  s.link('owner', { metadata: { pendingCreationRecovery: 'JIRA_TO_FRESH' } });
  const pending = await s.check({ freshTicketId: 42 });
  assert.equal(rowOf(pending, 'owner').hold, 'The creation of this pair is not complete yet; the rule finishes it first');
  assert.equal(stepOf(rowOf(pending, 'owner'), 'ROUTING')!.text, 'Rule direction is one-way Jira ⟶ Freshworks: changes of this record are not sent');
  s.link('owner', { metadata: { pendingCreationRecovery: 'JIRA_TO_FRESH', creationRecoveryNeedsReview: true } });
  const review = await s.check({ jiraKey: 'P-1' });
  assert.match(rowOf(review, 'owner').hold!, /waits for operator review; its fields sync only after a manual resume$/);
  assert.equal(rowOf(review, 'owner').target, 'Fresh A: type Incident, department 5, group 23');
});

test('readiness problems are blockers and do not change whether a rule matches', async t => {
  const s = setup(t);
  s.save('weekdays', { workingOnWeekends: false });
  s.save('unassigned', { freshConnectionId: null });
  s.save('plain');
  const saturday = new Date('2026-12-19T12:00:00Z');

  const weekend = await s.check({ jiraKey: 'P-1' }, saturday);
  assert.deepEqual(verdict(weekend), [['plain', 'MATCH', true], ['unassigned', 'MATCH', true], ['weekdays', 'MATCH', true]]);
  assert.deepEqual(rowOf(weekend, 'plain').blockers, []);
  assert.match(rowOf(weekend, 'weekdays').blockers.join(), /^Weekend execution disabled \(paused until Monday/);
  assert.deepEqual(rowOf(weekend, 'unassigned').blockers, ['No Jira/Freshworks connection assigned']);
  assert.equal(rowOf(weekend, 'unassigned').target, 'no connection');
  assert.equal(rowOf(weekend, 'plain').target, 'Fresh A');
  assert.equal(weekend.overlap, true);
  assert.equal(weekend.maintenancePaused, false);
  const monday = await s.check({ jiraKey: 'P-1' }, new Date('2026-12-21T12:00:00Z'));
  assert.deepEqual(rowOf(monday, 'weekdays').blockers, []);

  s.rateLimitPause.pause(FRESH, 600);
  setMaintenancePaused(s.db, true);
  const held = await s.check({ jiraKey: 'P-1' });
  assert.deepEqual(held.rules.map(rule => rule.outcome), ['MATCH', 'MATCH', 'MATCH']);
  assert.deepEqual(rowOf(held, 'plain').blockers, ["The provider rate limit pauses connection 'Fresh A'"]);
  assert.equal(held.maintenancePaused, true);
});

test('a Freshservice ticket outside the primary workspace is not discovered by a rule without a workspace', async t => {
  const workspaces = { items: [{ id: 2, name: 'IT', primary: true }, { id: 3, name: 'HR', primary: false }], truncated: false };
  const cases = [
    { name: 'outside the primary workspace', workspaceId: 3, rule: {}, outcome: 'NO_MATCH', asked: 1 },
    { name: 'in the primary workspace', workspaceId: 2, rule: {}, outcome: 'MATCH', asked: 1 },
    { name: 'the workspaces cannot be read', workspaceId: 3, rule: {}, outcome: 'MATCH', asked: 1, failing: true },
    { name: 'the agent may not list the workspaces', workspaceId: 3, rule: {}, outcome: 'MATCH', asked: 1, failing: 'empty' as const },
    { name: 'the rule names a workspace', workspaceId: 3, rule: { freshWorkspaceId: 3 }, outcome: 'MATCH', asked: 0 },
    { name: 'the ticket has no workspace', workspaceId: undefined, rule: {}, outcome: 'MATCH', asked: 0 }
  ];
  for (const { name, workspaceId, rule, outcome, asked, failing } of cases) {
    await t.test(name, async t => {
      const s = setup(t);
      s.reads.ticket = freshTicket({ workspace_id: workspaceId });
      s.reads.fresh[FRESH] = { getWorkspaces: async () => { if (failing === 'empty') return { items: [], truncated: false }; if (failing) throw httpError(500); return workspaces; } };
      s.save('rule', rule);
      const result = await s.check({ freshTicketId: 42 });
      assert.deepEqual(verdict(result), [['rule', outcome, true]]);
      const discovery = stepOf(rowOf(result, 'rule'), 'DISCOVERY');
      if (failing) {
        assert.equal(discovery?.result, 'UNKNOWN', 'the open question is shown, and the match stays');
        assert.match(discovery.text, /the workspaces could not be listed, so it is not known whether that is workspace 3/);
      } else assert.deepEqual(discovery, outcome === 'NO_MATCH' ? { check: 'DISCOVERY', result: 'FAILED',
        text: 'The rule names no workspace, so polling lists only the primary one (IT); this ticket is in workspace 3. Only a manual sync would take it' } : undefined);
      assert.equal(s.calls.filter(call => call.includes('getWorkspaces')).length, asked);
      assert.equal(result.overlap, false);
    });
  }
});

type Scenario = ReturnType<typeof createSyncScenario>;
const scenarioTicket = { id: 99, type: 'Question', group_id: 23, subject: 'Customer question', description: '<p>Help</p>', status: 2, priority: 2,
  custom_fields: { cf_category: 'Software' }, updated_at: '2026-01-01T00:00:00.000Z' };

/** A change of the scenario's rule or state, and the row the check must then answer for rule 'rule'. */
const PARITY: Array<{ name: string; side: 'jira' | 'fresh'; outcome: RoutingCheckRule['outcome']; enabled?: false; arrange?: (s: Scenario, edit: (over: Partial<IntegrationRule>) => void) => void }> = [
  { name: 'a plain Jira match', side: 'jira', outcome: 'MATCH' },
  { name: 'another project', side: 'jira', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ jiraProjectKey: 'OPS' }) },
  { name: 'another issue type', side: 'jira', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ jiraIssueType: 'Bug' }) },
  { name: 'a failing trigger filter', side: 'jira', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ triggerFilters: { jiraFilters: [{ field: 'priority', operator: 'EQUALS', value: 'Low' }] } }) },
  { name: 'a passing filter group', side: 'jira', outcome: 'MATCH', arrange: (_s, edit) => edit({ triggerFilters: { jiraFilters: { newItems: [{ match: 'ANY', conditions: [
    { field: 'priority', operator: 'EQUALS', value: 'Low' }, { field: 'status', operator: 'EQUALS', value: 'Open' }] }] } } }) },
  { name: 'a passing JQL filter', side: 'jira', outcome: 'MATCH', arrange: (_s, edit) => edit({ filterJiraJql: 'matches' }) },
  { name: 'a failing JQL filter', side: 'jira', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ filterJiraJql: 'other' }) },
  { name: 'an ignored issue', side: 'jira', outcome: 'EXCLUDED', arrange: s => (s.db as any).db.prepare(
    "INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id) VALUES ('i', 'rule', 'JIRA', ?, 'P-1')").run(s.ids.jiraConnectionId) },
  { name: 'a link through a same-site connection', side: 'jira', outcome: 'HELD', arrange: s => {
    const jiraConnectionId = addJiraConnection(s.db, { name: 'Sibling', config: { baseUrl: 'https://jira.example.invalid' } });
    saveConnectedIntegration(s.db, { ...s.rule, id: 'other', name: 'Other' }, { ...s.ids, jiraConnectionId });
    s.db.saveSyncLink({ id: 'l', integrationId: 'other', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, jiraConnectionId, freshConnectionId: s.ids.freshConnectionId, lastSyncedAt: '' });
  } },
  { name: 'an ignored issue that a same-site connection links too', side: 'jira', outcome: 'EXCLUDED', arrange: s => {
    const jiraConnectionId = addJiraConnection(s.db, { name: 'Sibling', config: { baseUrl: 'https://jira.example.invalid' } });
    saveConnectedIntegration(s.db, { ...s.rule, id: 'other', name: 'Other' }, { ...s.ids, jiraConnectionId });
    s.db.saveSyncLink({ id: 'l', integrationId: 'other', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, jiraConnectionId, freshConnectionId: s.ids.freshConnectionId, lastSyncedAt: '' });
    (s.db as any).db.prepare("INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id) VALUES ('i', 'rule', 'JIRA', ?, 'P-1')").run(s.ids.jiraConnectionId);
  } },
  // The handler applies routing and filters to an unlinked record before it completes its own creation.
  { name: 'an own unfinished creation whose issue no longer matches', side: 'jira', outcome: 'NO_MATCH', arrange: (s, edit) => {
    s.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', s.ids.jiraConnectionId);
    edit({ triggerFilters: { jiraFilters: [{ field: 'priority', operator: 'EQUALS', value: 'Low' }] } });
  } },
  { name: 'an own link', side: 'jira', outcome: 'LINKED', arrange: s => {
    s.ticket = { ...scenarioTicket, id: 42 };
    s.db.saveSyncLink({ id: 'l', integrationId: 'rule', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, ...s.ids, lastSyncedAt: '' });
  } },
  { name: 'a disabled rule', side: 'jira', outcome: 'MATCH', enabled: false, arrange: (_s, edit) => edit({ enabled: false }) },
  { name: 'a one-way rule against the issue', side: 'jira', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ direction: 'FRESH_TO_JIRA' }) },
  { name: 'a plain ticket match', side: 'fresh', outcome: 'MATCH' },
  { name: 'another ticket type', side: 'fresh', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ freshTicketType: 'Problem' }) },
  { name: 'another group', side: 'fresh', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ freshGroupId: 24 }) },
  { name: 'a failing ticket filter', side: 'fresh', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ triggerFilters: { freshFilters: [{ field: 'priority', operator: 'EQUALS', value: '4' }] } }) },
  { name: 'an ignored ticket', side: 'fresh', outcome: 'EXCLUDED', arrange: s => (s.db as any).db.prepare(
    "INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id) VALUES ('i', 'rule', 'FRESH', ?, '99')").run(s.ids.freshConnectionId) },
  { name: 'a one-way rule against the ticket', side: 'fresh', outcome: 'NO_MATCH', arrange: (_s, edit) => edit({ direction: 'JIRA_TO_FRESH' }) }
];

test('the check and a manual sync of the real handlers agree on whether a counterpart is created', async t => {
  for (const { name, side, outcome, enabled, arrange } of PARITY) {
    await t.test(name, async t => {
      const s = createSyncScenario('freshdesk', 'Question');
      t.after(() => s.db.close());
      s.engine.getClients('rule')!.jiraClient.matchIssueJqls = async (_id, jqls) => jqls.map(jql => jql === 'matches');
      if (side === 'fresh') s.ticket = structuredClone(scenarioTicket);
      arrange?.(s, over => s.db.saveIntegration({ ...s.rule, ...s.ids, ...over }));

      const result = await checkRouting({ db: s.db, syncEngine: s.engine }, side === 'jira'
        ? { connectionId: s.ids.jiraConnectionId, jiraKey: 'P-1' } : { connectionId: s.ids.freshConnectionId, freshTicketId: 99 });
      const row = rowOf(result, 'rule');
      assert.deepEqual([row.outcome, row.enabled], [outcome, enabled ?? true], JSON.stringify(row));

      const common = { triggerSource: 'MANUAL' as const, integrationId: 'rule', runId: 'parity' };
      if (side === 'jira') await s.engine.handleJiraEvent({ ...common, issue: { key: 'P-1' } });
      else await s.engine.handleFreshEvent({ ...common, ticket: { id: 99 } });
      const [created, opposite] = side === 'jira' ? [s.posts.length, s.jiraCreates.length] : [s.jiraCreates.length, s.posts.length];
      assert.deepEqual([created, opposite], [row.enabled && row.outcome === 'MATCH' ? 1 : 0, 0]);
    });
  }
});
