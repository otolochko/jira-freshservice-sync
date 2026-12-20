import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';

function fixture(failure: () => unknown = () => new Error('download failed with secret token')) {
  const intents = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], pairingCommentEnabled: false, syncInlineImages: true };
  const ticket: any = { id: 7, subject: 'subject', description: '<p>body<img src="https://files.invalid/image?secret=token"></p>', status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00Z' };
  const ids = saveConnectedIntegration(intents, { ...rule, name: 'Rule' });
  let link: any = null;
  let issue: any;
  let shouldFail = true;
  let transfers = 0;
  let posts = 0;
  const updates: any[] = [];
  const logs: any[] = [];
  const queued: any[] = [];
  const db: any = { getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents), setCreationIntentResult: intents.setCreationIntentResult.bind(intents), setCreationIntentRejected: intents.setCreationIntentRejected.bind(intents), getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
    getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), isRecordIgnored: () => false, getAllIntegrations: () => [rule], getIntegration: () => rule,
    getSyncLinkByFreshId: () => link && structuredClone(link), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link && structuredClone(link),
    saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: (entry: any) => logs.push(entry), enqueuePollingEntities: (...args: any[]) => queued.push(args) };
  const jira: any = { createIssue: async (params: any) => { posts++; issue = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: params.summary, description: descriptionToAdf(params.description), status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-02T00:00:00Z' } }; return { id: '1', key: 'P-1' }; },
    getIssue: async () => structuredClone(issue), transitionIssueToStatus: async () => true,
    updateIssue: async (_: string, fields: any, description?: string) => { updates.push({ fields, description }); if (description !== undefined) issue.fields.description = descriptionToAdf(description); } };
  const fresh: any = { getTicket: async () => structuredClone(ticket) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  engine.inlineImageService.processFreshHtmlImagesForJira = async () => { transfers++; if (shouldFail) throw failure(); return { downloadedCount: 1, transformedHtml: '<p>body [Image: attached]</p>', transformedText: 'body', omitted: [] }; };
  return { intents, rule, ticket, engine, logs, updates, queued, link: () => link, issue: () => issue, posts: () => posts, transfers: () => transfers,
    succeed: () => { shouldFail = false; }, poll: () => engine.handleFreshEvent({ ticket: structuredClone(ticket) }) };
}

test('JFSHD-210 a rate limit during the description image transfer is rethrown as is: postponed, not failed', async () => {
  const limited = Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } } });
  const f = fixture(() => limited);
  try {
    // At creation, and again when the pending description is repaired, the queue worker sees the 429 itself.
    await assert.rejects(f.poll(), actual => actual === limited);
    assert.ok(f.link().metadata.pendingJiraDescription);
    await assert.rejects(f.poll(), actual => actual === limited);
    assert.deepEqual(f.logs.filter(log => log.status === 'FAILED'), []);
    f.succeed();
    await f.poll();
    assert.equal(f.posts(), 1);
    assert.equal(f.link().metadata.pendingJiraDescription, undefined);
  } finally {
    f.intents.close();
  }
});

test('failed creation media remains pending and retries description only despite Jira creation timestamp', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.poll(), error => { assert.match(String(error), /Failed to transfer Freshworks description images/); assert.doesNotMatch(String(error), /secret/); assert.match(String((error as any).cause), /download failed with secret token/); return true; });
    assert.ok(f.link().metadata.pendingJiraDescription);
    f.succeed();
    await f.poll();
    assert.equal(f.posts(), 1);
    assert.equal(f.transfers(), 2);
    assert.deepEqual(f.updates, [{ fields: {}, description: '<p>body [Image: attached]</p>' }]);
    assert.equal(f.link().metadata.pendingJiraDescription, undefined);
    await f.poll();
    assert.equal(f.transfers(), 2);
  } finally { f.intents.close(); }
});

test('recovery preserves a Jira description edited after creation and records the conflict', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.poll());
    f.issue().fields.description = descriptionToAdf('<p>human edit</p>');
    f.succeed();
    await f.poll();
    assert.equal(f.updates.length, 0);
    assert.equal(f.link().metadata.pendingJiraDescription, undefined);
    assert.ok(f.logs.some((entry: any) => /description changed after creation/.test(entry.message)));
  } finally { f.intents.close(); }
});

test('recovery defers reverse sync and queues unrelated source changes without writing them', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.poll());
    await assert.rejects(f.engine.handleJiraEvent({ issue: structuredClone(f.issue()) }), /awaiting Jira description image recovery/);
    f.ticket.subject = 'new subject';
    f.succeed();
    await f.poll();
    assert.deepEqual(f.updates, [{ fields: {}, description: '<p>body [Image: attached]</p>' }]);
    assert.equal(f.queued.length, 1);
  } finally { f.intents.close(); }
});

for (const disable of ['inline', 'mapping'] as const) {
  test(`disabling ${disable} clears pending media without upload`, async () => {
    const f = fixture();
    try {
      await assert.rejects(f.poll());
      if (disable === 'inline') f.rule.syncInlineImages = false;
      else f.rule.fieldMappings = [{ freshField: 'description', jiraField: 'description', direction: 'FRESH_TO_JIRA', syncOnUpdate: false }];
      f.succeed();
      await f.poll();
      assert.equal(f.transfers(), 1);
      assert.equal(f.updates.length, 0);
      assert.equal(f.link().metadata.pendingJiraDescription, undefined);
    } finally { f.intents.close(); }
  });
}

test('a failed first image transfer still leaves the remote link and pairing comments created exactly once', async () => {
  const f = fixture();
  try {
    f.rule.pairingCommentEnabled = true;
    f.rule.issueLinking = { syncRemoteLinks: true };
    const calls = { remoteLinks: 0, jiraComments: 0, freshNotes: 0 };
    const { jiraClient, freshClient } = f.engine.getClients();
    jiraClient.createRemoteLink = async () => { calls.remoteLinks++; };
    jiraClient.addComment = async () => { calls.jiraComments++; return { id: 'c1' }; };
    freshClient.getTicketUrl = () => 'https://fresh.invalid/7';
    freshClient.getRemoteLinkBranding = () => ({ applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' });
    freshClient.addNote = async () => { calls.freshNotes++; return { id: 1 }; };
    f.engine.db.recordSyncedComment = () => {};

    await assert.rejects(f.poll(), /Failed to transfer Freshworks description images/);
    assert.deepEqual(calls, { remoteLinks: 1, jiraComments: 1, freshNotes: 1 });
    f.succeed();
    await f.poll();
    await f.poll();
    assert.deepEqual(calls, { remoteLinks: 1, jiraComments: 1, freshNotes: 1 });
    assert.equal(f.posts(), 1);
    assert.equal(f.link().metadata.pendingJiraDescription, undefined);
  } finally { f.intents.close(); }
});

test('a failing Freshworks custom-field write is logged as a warning and does not fail the sync', async () => {
  const f = fixture();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => { warnings.push(args.join(' ')); };
  try {
    f.succeed();
    f.rule.freshCustomFieldForIssueKey = 'cf_jira_key';
    f.engine.getClients().freshClient.updateTicket = async () => { throw { response: { status: 500 } }; };
    await f.poll();
    assert.ok(f.link());
    assert.ok(warnings.some(w => w.includes('Writing Jira key to Freshworks custom field') && w.includes('#7')), warnings.join('\n'));
  } finally { console.warn = originalWarn; f.intents.close(); }
});

test('transient status transition failure after description image upload does not leave stale pendingJiraDescription or trigger retryConflict', async () => {
  const f = fixture();
  let transitions = 0;
  let failTransition = true;
  const { jiraClient } = f.engine.getClients();
  jiraClient.transitionIssueToStatus = async (_key: string, status: string) => {
    transitions++;
    if (failTransition) throw Object.assign(new Error('transition unavailable'), { response: { status: 503 } });
    f.issue().fields.status.name = status;
    return true;
  };
  f.rule.statusMappings = [{ jiraStatus: 'In Progress', freshStatus: 3 }];
  f.ticket.status = 3;
  f.succeed();

  try {
    await assert.rejects(f.poll(), /transition unavailable/);
    assert.equal(f.posts(), 1);
    assert.equal(f.transfers(), 1);
    assert.equal(f.updates.length, 1);
    assert.equal(f.link().metadata.pendingJiraDescription, undefined);
    assert.equal(f.link().metadata.pendingPostCreate, true);
    assert.match(f.link().metadata.jiraSnapshot.description, /\[Image: attached\]/);

    failTransition = false;
    await f.poll();
    assert.equal(transitions, 2);
    assert.equal(f.transfers(), 1);
    assert.equal(f.updates.length, 1);
    assert.equal(f.link().metadata.pendingPostCreate, undefined);
    assert.equal(f.link().metadata.jiraSnapshot.status, 'In Progress');
    assert.equal(f.logs.some((entry: any) => /description changed after creation/.test(entry.message)), false);

    // Subsequent reverse and forward polls produce zero writes.
    await f.engine.handleJiraEvent({ issue: structuredClone(f.issue()) });
    await f.poll();
    assert.equal(f.updates.length, 1);
    assert.equal(transitions, 2);
  } finally { f.intents.close(); }
});
