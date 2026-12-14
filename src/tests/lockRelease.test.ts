import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { SyncEngine } from '../services/sync/syncEngine.js';

/** A promise the test resolves or rejects by hand, plus a flag promise that says the gated call began. */
function gate() {
  let release!: () => void, fail!: (error: Error) => void, started!: () => void;
  const open = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  const begun = new Promise<void>(resolve => { started = resolve; });
  return { open, begun, release, fail, started };
}
const rejection = (status = 400) => Object.assign(new Error(`Provider rejected ${status}`), { status, response: { status } });

function fixture(t: TestContext, linked: boolean) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false };
  const ids = saveConnectedIntegration(db, rule);
  Object.assign(rule, ids);
  if (linked) db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} } } } as any);
  db.getJiraConnectionConfig = () => ({}) as any;
  db.getFreshConnectionConfig = () => ({}) as any;

  // Behaviour hooks: each call to the write method awaits the next queued behaviour, or succeeds immediately.
  const hooks = { createTicket: [] as Array<() => Promise<void>>, updateTicket: [] as Array<() => Promise<void>>,
    createIssue: [] as Array<() => Promise<void>>, updateIssue: [] as Array<() => Promise<void>> };
  const calls = { createTicket: 0, updateTicket: 0, createIssue: 0, updateIssue: 0 };
  const run = async (name: keyof typeof hooks) => { calls[name]++; await hooks[name].shift()?.(); };
  const jira: any = {
    getIssue: async () => ({ key: 'P-1', fields: { description: null, status: { name: 'Open' } } }),
    createIssue: async () => { await run('createIssue'); return { id: '1', key: 'P-1' }; },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async () => { await run('updateIssue'); },
    transitionIssueToStatus: async () => true,
    createRemoteLink: async () => ({}), addComment: async () => ({ id: 'c' })
  };
  const fresh: any = {
    addNote: async () => ({ id: 1 }),
    getTicketUrl: () => 'https://fresh.invalid/tickets/1',
    getRemoteLinkBranding: () => ({ applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' }),
    getTicket: async () => ({ id: 1, subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null }),
    createTicket: async () => { await run('createTicket'); return { id: 1, subject: 'subject', status: 2, priority: 2 }; },
    updateTicket: async (_: number, payload: any) => { await run('updateTicket'); return { id: 1, ...payload }; }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const clientIntegrationIds: string[] = [];
  engine.getClients = (integrationId: string) => {
    clientIntegrationIds.push(integrationId);
    return { jiraClient: jira, freshClient: fresh, ...ids };
  };
  t.after(() => assert.deepEqual([...new Set(clientIntegrationIds)], ['i']));
  // The edited side wins, so the linked cases reach the remote write without a LAST_WINS timestamp comparison.
  const jiraEvent = (summary = 'subject') => { db.saveIntegration({ ...rule, conflictResolution: 'JIRA_WINS' });
    return engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: rule.id, issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary,
      description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' } } } }); };
  const freshEvent = (subject = 'subject') => { db.saveIntegration({ ...rule, conflictResolution: 'FRESH_WINS' });
    return engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: rule.id, ticket: { id: 1, subject, description: '<p>body</p>', status: 2, priority: 2, responder_id: null } }); };
  return { engine, db, hooks, calls, jiraEvent, freshEvent };
}

test('new Jira record: a second event for the same unlinked issue is rejected while the create is in flight', async t => {
  const f = fixture(t, false);
  const g = gate();
  f.hooks.createTicket.push(async () => { g.started(); await g.open; });
  const first = f.jiraEvent();
  await g.begun;
  await assert.rejects(f.jiraEvent(), /Sync already in progress for jira:[^:]+:P-1/);
  assert.equal(f.calls.createTicket, 1);
  g.release();
  assert.equal(await first, true);
  assert.equal(f.engine.activeLocks.size, 0);
});

test('new Freshworks record: a second event for the same unlinked ticket is rejected while the create is in flight', async t => {
  const f = fixture(t, false);
  const g = gate();
  f.hooks.createIssue.push(async () => { g.started(); await g.open; });
  const first = f.freshEvent();
  await g.begun;
  await assert.rejects(f.freshEvent(), /Sync already in progress for fresh:[^:]+:1/);
  assert.equal(f.calls.createIssue, 1);
  g.release();
  assert.equal(await first, true);
  assert.equal(f.engine.activeLocks.size, 0);
});

test('linked record: an in-flight Jira update blocks a Freshworks event for the same pair, and withLinkLock, until it finishes', async t => {
  const f = fixture(t, true);
  const g = gate();
  f.hooks.updateTicket.push(async () => { g.started(); await g.open; });
  const first = f.jiraEvent('edited in Jira');
  await g.begun;
  await assert.rejects(f.freshEvent('edited in Fresh'), /Sync already in progress for link:pair/);
  assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'ran'), { acquired: false });
  g.release();
  await first;
  assert.deepEqual(await f.engine.withLinkLock('pair', async () => 'ran'), { acquired: true, value: 'ran' });
  assert.equal(f.engine.activeLocks.size, 0);
});

test('linked record: an in-flight Freshworks update blocks a Jira event for the same pair', async t => {
  const f = fixture(t, true);
  const g = gate();
  f.hooks.updateIssue.push(async () => { g.started(); await g.open; });
  const first = f.freshEvent('edited in Fresh');
  await g.begun;
  await assert.rejects(f.jiraEvent('edited in Jira'), /Sync already in progress for link:pair/);
  g.release();
  await first;
  assert.equal(f.engine.activeLocks.size, 0);
});

test('Jira handler releases the new-record lock after a failed create', async t => {
  const f = fixture(t, false);
  f.hooks.createTicket.push(async () => { throw rejection(); });
  await assert.rejects(f.jiraEvent(), /Provider rejected 400/);
  assert.equal(f.engine.activeLocks.size, 0);
  assert.equal(await f.jiraEvent(), true);
  assert.equal(f.calls.createTicket, 2);
});

test('Jira handler releases the linked lock after a failed update', async t => {
  const f = fixture(t, true);
  f.hooks.updateTicket.push(async () => { throw rejection(); });
  await assert.rejects(f.jiraEvent('edited in Jira'), /Provider rejected 400/);
  assert.equal(f.engine.activeLocks.has('link:pair'), false);
  assert.equal(await f.jiraEvent('edited in Jira'), true);
  assert.equal(f.calls.updateTicket, 2);
});

test('Freshworks handler releases the new-record lock after a failed create', async t => {
  const f = fixture(t, false);
  f.hooks.createIssue.push(async () => { throw rejection(); });
  await assert.rejects(f.freshEvent(), /Provider rejected 400/);
  assert.equal(f.engine.activeLocks.size, 0);
  assert.equal(await f.freshEvent(), true);
  assert.equal(f.calls.createIssue, 2);
});

test('Freshworks handler releases the linked lock after a failed update', async t => {
  const f = fixture(t, true);
  f.hooks.updateIssue.push(async () => { throw rejection(); });
  await assert.rejects(f.freshEvent('edited in Fresh'), /Provider rejected 400/);
  assert.equal(f.engine.activeLocks.has('link:pair'), false);
  assert.equal(await f.freshEvent('edited in Fresh'), true);
  assert.equal(f.calls.updateIssue, 2);
});

test('creation holds link:<newLinkId> before saveSyncLink across post-create steps and releases both locks', async t => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const f = fixture(t, false);
    const g = gate();
    let savedLinkId: string | undefined;
    const origSave = f.db.saveSyncLink.bind(f.db);
    f.db.saveSyncLink = (link: any) => {
      savedLinkId = link.id;
      origSave(link);
    };
    const clients = f.engine.getClients('i');
    clients.jiraClient.createRemoteLink = async () => { g.started(); await g.open; };
    f.db.saveIntegration({ ...f.db.getIntegration('i')!, issueLinking: { syncRemoteLinks: true } });

    const inFlight = direction === 'JIRA_TO_FRESH' ? f.jiraEvent() : f.freshEvent();
    await g.begun;
    assert.ok(savedLinkId);
    assert.deepEqual(await f.engine.withLinkLock(savedLinkId, async () => 'ran'), { acquired: false });
    if (direction === 'JIRA_TO_FRESH') {
      await assert.rejects(f.freshEvent(), new RegExp(`Sync already in progress for link:${savedLinkId}`));
    } else {
      await assert.rejects(f.jiraEvent(), new RegExp(`Sync already in progress for link:${savedLinkId}`));
    }
    g.release();
    assert.equal(await inFlight, true);
    assert.equal(f.engine.activeLocks.size, 0);
  }
});
