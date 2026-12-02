import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import type { FreshSyncEvent, SyncLink } from '../types/index.js';

function fixture(mappings: any[]) {
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS', fieldMappings: mappings };
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'original', description: descriptionToAdf('<p>body</p>'), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, customfield_1: { value: 'alpha' }, updated: '2026-01-02T00:00:00Z' } };
  const ticket: any = { id: 7, subject: 'original', description: '<p>body</p>', status: 2, priority: 2, responder_id: null, custom_fields: { cf: 'alpha' }, updated_at: '2026-01-01T00:00:00Z' };
  let link: any = { id: 'link', integrationId: rule.id, jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 7, metadata: {
    jiraSnapshot: { summary: 'original', description: '<p>body</p>', status: 'Open', priority: 'Medium', customFields: { 'customfield_1.value': 'alpha' } },
    freshSnapshot: { summary: 'original', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: { 'custom_fields.cf': 'alpha' } }
  } };
  const freshWrites: any[] = [];
  const jiraWrites: any[] = [];
  let drop = false;
  const db = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({ platform: 'freshdesk' }), getIntegration: (id: string) => id === rule.id ? rule : null,
    getAllIntegrations: () => [rule], getSyncLinksByIntegration: (_id: string) => [structuredClone(link)],
    getSyncLinkById: (_integrationId: string, _linkId: string) => structuredClone(link),
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => structuredClone(link), getSyncLinkByFreshId: () => structuredClone(link),
    saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: (_log: Parameters<AppDatabase['addLog']>[0]) => {} };
  const jira: any = { getIssue: async (_key: string) => structuredClone(issue), updateIssue: async (_: string, fields: any, description?: string) => { jiraWrites.push({ fields, description }); },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => { const valid = { ...fields }; const droppedFields: string[] = []; if (drop && 'customfield_2' in valid) { delete valid.customfield_2; droppedFields.push('customfield_2'); } return { validFields: valid, droppedFields }; },
    transitionIssueToStatus: async () => false };
  const fresh: any = { getTicket: async (_id: number) => structuredClone(ticket), updateTicket: async (_: number, payload: any) => { freshWrites.push(payload); } };
  const engine = new SyncEngine(db as unknown as AppDatabase, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, jiraConnectionId: 'jira', freshConnectionId: 'fresh' });
  engine.initializeMappingSignatures('rule');
  return { rule, issue, ticket, db, jira, fresh, engine, freshWrites, jiraWrites, link: () => link, drop: (value: boolean) => { drop = value; },
    jiraPoll: () => engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) }),
    freshPoll: () => engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) }) };
}

test('Jira nested mapped source changes subject and config edits replay only the mapped destination', async () => {
  const f = fixture([{ jiraField: 'customfield_1.value', freshField: 'subject', direction: 'JIRA_TO_FRESH' }]);
  await f.jiraPoll();
  f.issue.fields.customfield_1.value = 'beta';
  await f.jiraPoll();
  assert.deepEqual(f.freshWrites, [{ subject: 'beta' }]);
  f.rule.fieldMappings[0].valueMapping = [{ from: 'beta', to: 'mapped' }];
  await f.jiraPoll();
  assert.deepEqual(f.freshWrites.at(-1), { subject: 'mapped' });
  await f.jiraPoll();
  assert.equal(f.freshWrites.length, 2);
});

test('Fresh mapping config changes replay only the affected Jira field', async () => {
  const f = fixture([
    { freshField: 'custom_fields.cf', jiraField: 'customfield_2', direction: 'FRESH_TO_JIRA' },
    { freshField: 'custom_fields.cf', jiraField: 'customfield_3', direction: 'FRESH_TO_JIRA' }
  ]);
  f.rule.conflictResolution = 'FRESH_WINS';
  await f.freshPoll();
  f.rule.fieldMappings[0].valueMapping = [{ from: 'jira-value', to: 'alpha' }];
  await f.freshPoll();
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_2: 'jira-value' });
  await f.freshPoll();
  assert.equal(f.jiraWrites.length, 1);
});

test('standard Freshworks fields are sent at top level while explicit custom fields are nested', async () => {
  const f = fixture([
    { jiraField: 'customfield_1.value', freshField: 'category', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_1.value', freshField: 'custom_fields.category', direction: 'JIRA_TO_FRESH' }
  ]);
  await f.jiraPoll();
  f.issue.fields.customfield_1.value = 'beta';
  await f.jiraPoll();
  assert.deepEqual(f.freshWrites.at(-1), { customFields: { category: 'beta' }, category: 'beta' });
});

test('Fresh mapped custom source updates Jira summary including empty clearing', async () => {
  const f = fixture([{ freshField: 'custom_fields.cf', jiraField: 'summary', direction: 'FRESH_TO_JIRA' }]);
  f.rule.conflictResolution = 'FRESH_WINS';
  await f.freshPoll();
  f.ticket.custom_fields.cf = '';
  await f.freshPoll();
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { summary: '' });
});

test('description mappings track their actual nested source in both directions', async () => {
  const jiraSource = fixture([{ jiraField: 'customfield_1.value', freshField: 'description', direction: 'JIRA_TO_FRESH' }]);
  await jiraSource.jiraPoll();
  jiraSource.issue.fields.customfield_1.value = 'new description';
  await jiraSource.jiraPoll();
  assert.deepEqual(jiraSource.freshWrites.at(-1), { description: 'new description' });

  const freshSource = fixture([{ freshField: 'custom_fields.cf', jiraField: 'description', direction: 'FRESH_TO_JIRA' }]);
  freshSource.rule.conflictResolution = 'FRESH_WINS';
  await freshSource.freshPoll();
  freshSource.ticket.custom_fields.cf = 'new description';
  await freshSource.freshPoll();
  assert.equal(freshSource.jiraWrites.at(-1)?.description, 'new description');
});

test('mapped custom fields can be cleared with null', async () => {
  const f = fixture([{ freshField: 'custom_fields.cf', jiraField: 'customfield_2', direction: 'FRESH_TO_JIRA' }]);
  f.rule.conflictResolution = 'FRESH_WINS';
  await f.freshPoll();
  f.ticket.custom_fields.cf = null;
  await f.freshPoll();
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_2: null });
});

test('Jira editmeta omissions remain pending and are retried after edit screen is fixed', async () => {
  const f = fixture([
    { freshField: 'custom_fields.cf', jiraField: 'customfield_2', direction: 'FRESH_TO_JIRA' },
    { freshField: 'custom_fields.cf', jiraField: 'customfield_3', direction: 'FRESH_TO_JIRA' }
  ]);
  f.rule.conflictResolution = 'FRESH_WINS';
  await f.freshPoll();
  f.drop(true);
  f.ticket.custom_fields.cf = 'beta';
  await f.freshPoll();
  assert.deepEqual(f.link().metadata.pendingJiraFields, ['customfield_2']);
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_3: 'beta' });
  f.drop(false);
  await f.freshPoll();
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_2: 'beta' });
  assert.deepEqual(f.link().metadata.pendingJiraFields, []);
  await f.freshPoll();
  assert.equal(f.jiraWrites.length, 2);
});

test('pendingJiraFields preserves dropped fields configured with a fields. prefix', async () => {
  const f = fixture([
    { freshField: 'custom_fields.cf', jiraField: 'fields.customfield_2', direction: 'FRESH_TO_JIRA' },
    { freshField: 'custom_fields.cf', jiraField: 'fields.customfield_3', direction: 'FRESH_TO_JIRA' }
  ]);
  f.rule.conflictResolution = 'FRESH_WINS';
  await f.freshPoll();
  f.drop(true);
  f.ticket.custom_fields.cf = 'gamma';
  await f.freshPoll();
  assert.deepEqual(f.link().metadata.pendingJiraFields, ['customfield_2']);
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_3: 'gamma' });
  f.drop(false);
  await f.freshPoll();
  assert.deepEqual(f.jiraWrites.at(-1)?.fields, { customfield_2: 'gamma' });
  assert.deepEqual(f.link().metadata.pendingJiraFields, []);
});

test('explicit resync forces the configured authority while respecting update-disabled mappings', async () => {
  const f = fixture([{ jiraField: 'customfield_1.value', freshField: 'subject', direction: 'JIRA_TO_FRESH', syncOnUpdate: false }]);
  await f.jiraPoll();
  const writesBefore = f.freshWrites.length;
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.freshWrites.length, writesBefore + 1);
  assert.equal('subject' in f.freshWrites.at(-1), false);
});

test('resync reapplies mapped fields after target drift even when source checksum is unchanged', async () => {
  const f = fixture([{ jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' }]);
  await f.jiraPoll();
  f.ticket.subject = 'target drift';
  const writesBefore = f.freshWrites.length;
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.freshWrites.length, writesBefore + 1);
  assert.equal(f.freshWrites.at(-1)?.subject, 'original');
});

test('LAST_WINS explicit resync uses Jira on equal timestamps and repairs target drift', async () => {
  const f = fixture([{ jiraField: 'summary', freshField: 'subject', direction: 'JIRA_TO_FRESH' }]);
  f.rule.conflictResolution = 'LAST_WINS';
  f.ticket.updated_at = f.issue.fields.updated;
  await f.jiraPoll();
  f.ticket.subject = 'target drift';
  const writesBefore = f.freshWrites.length;
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.freshWrites.length, writesBefore + 1);
  assert.equal(f.jiraWrites.length, 0);
  assert.equal(f.freshWrites.at(-1)?.subject, 'original');
});

test('one-way resync uses its allowed direction over contradictory authority settings', async () => {
  const f = fixture([{ freshField: 'custom_fields.cf', jiraField: 'customfield_2', direction: 'FRESH_TO_JIRA' }]);
  f.rule.direction = 'FRESH_TO_JIRA';
  f.rule.statusMappings = [{ freshStatus: 2, jiraStatus: 'Open' }];
  assert.equal(await f.engine.resyncLink('rule', 'link'), true);
  assert.equal(f.freshWrites.length, 0);
  assert.equal(f.jiraWrites.at(-1)?.fields.customfield_2, 'alpha');
});

test('resyncLink propagates an unauthorized provider read error', async (t) => {
  const f = fixture([]);
  const error = { response: { status: 401 }, message: 'Unauthorized' };
  t.mock.method(f.jira, 'getIssue', async () => { throw error; });
  await assert.rejects(f.engine.resyncLink('rule', 'link'), (err: unknown) => err === error);
});

test('resyncLink returns false for a missing link without reading either provider', async (t) => {
  const f = fixture([]);
  const lookup = t.mock.method(f.db, 'getSyncLinkById', () => null);
  const getIssue = t.mock.method(f.jira, 'getIssue');
  const getTicket = t.mock.method(f.fresh, 'getTicket');

  assert.equal(await f.engine.resyncLink('rule', 'missing'), false);
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments), [['rule', 'missing']]);
  assert.equal(getIssue.mock.callCount(), 0);
  assert.equal(getTicket.mock.callCount(), 0);
});

test('LAST_WINS resyncLink passes the newer Freshworks ticket and run ID to the handler and returns its result', async (t) => {
  const f = fixture([]);
  f.rule.conflictResolution = 'LAST_WINS';
  f.ticket.updated_at = '2026-01-03T00:00:00Z';
  const handleFresh = t.mock.method(f.engine, 'handleFreshEvent', async (_event: FreshSyncEvent) => false);
  const handleJira = t.mock.method(f.engine, 'handleJiraEvent', async () => true);
  const getIssue = t.mock.method(f.jira, 'getIssue');
  const getTicket = t.mock.method(f.fresh, 'getTicket');

  assert.equal(await f.engine.resyncLink('rule', 'link', 'run'), false);
  assert.equal(getIssue.mock.callCount(), 1);
  assert.deepEqual(getIssue.mock.calls[0].arguments, ['P-1']);
  assert.equal(getTicket.mock.callCount(), 1);
  assert.deepEqual(getTicket.mock.calls[0].arguments, [7]);
  assert.equal(handleJira.mock.callCount(), 0);
  assert.deepEqual(handleFresh.mock.calls.map(call => call.arguments), [[{
    triggerSource: 'MANUAL', integrationId: 'rule', ticket: f.ticket, forceFieldSync: true, runId: 'run'
  }]]);
});

test('LAST_WINS resyncLink skips both handlers if a timestamp is invalid', async (t) => {
  const f = fixture([]);
  f.rule.conflictResolution = 'LAST_WINS';
  const handleJira = t.mock.method(f.engine, 'handleJiraEvent', async () => true);
  const handleFresh = t.mock.method(f.engine, 'handleFreshEvent', async () => true);

  f.issue.fields.updated = 'invalid';
  assert.equal(await f.engine.resyncLink('rule', 'link'), false);
  f.issue.fields.updated = '2026-01-02T00:00:00Z';
  f.ticket.updated_at = 'invalid';
  assert.equal(await f.engine.resyncLink('rule', 'link'), false);
  assert.equal(handleJira.mock.callCount(), 0);
  assert.equal(handleFresh.mock.callCount(), 0);
});

for (const provider of ['Jira', 'Freshworks'] as const) {
  test(`resyncLink skips both handlers when ${provider} returns no record`, async (t) => {
    const f = fixture([]);
    if (provider === 'Jira') t.mock.method(f.jira, 'getIssue', async () => null);
    else t.mock.method(f.fresh, 'getTicket', async () => null);
    const handleJira = t.mock.method(f.engine, 'handleJiraEvent', async () => true);
    const handleFresh = t.mock.method(f.engine, 'handleFreshEvent', async () => true);

    assert.equal(await f.engine.resyncLink('rule', 'link'), false);
    assert.equal(handleJira.mock.callCount(), 0);
    assert.equal(handleFresh.mock.callCount(), 0);
  });
}

test('enqueueResync throws for unknown integrations and integrations without usable connections', () => {
  const f = fixture([]);
  f.engine.getClients = () => null;
  assert.throws(() => f.engine.enqueueResync('missing'), { message: 'Integration missing not found' });
  assert.throws(() => f.engine.enqueueResync('rule'), { message: 'Jira and Freshworks connections are required for resync' });
});

test('enqueueResync queues all links and logs acceptance without reading either provider', (t) => {
  const f = fixture([]);
  const links = [f.link(), {
    ...f.link(), id: 'missing-remote', jiraIssueKey: 'P-2', freshTicketId: 8,
    metadata: { missingRemote: { since: '2026-01-02T00:00:00Z', error: 'Not found' } }
  }];
  const lookup = t.mock.method(f.db, 'getSyncLinksByIntegration', () => links);
  const enqueue = t.mock.fn((_id: string, _links: SyncLink[]) => ({ queued: 1, alreadyQueued: 1 }));
  Object.assign(f.db, { enqueueResyncLinks: enqueue });
  const addLog = t.mock.method(f.db, 'addLog');
  const getIssue = t.mock.method(f.jira, 'getIssue');
  const getTicket = t.mock.method(f.fresh, 'getTicket');

  assert.deepEqual(f.engine.enqueueResync('rule'), { total: 2, queued: 1, alreadyQueued: 1 });
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments), [['rule']]);
  assert.deepEqual(enqueue.mock.calls.map(call => call.arguments), [['rule', links]]);
  assert.equal(getIssue.mock.callCount(), 0);
  assert.equal(getTicket.mock.callCount(), 0);
  assert.deepEqual(addLog.mock.calls.map(({ arguments: [log] }) => ({
    triggerSource: log.triggerSource, action: log.action, status: log.status
  })), [{ triggerSource: 'RESYNC_CHECKS', action: 'RECONCILE', status: 'SUCCESS' }]);
});
