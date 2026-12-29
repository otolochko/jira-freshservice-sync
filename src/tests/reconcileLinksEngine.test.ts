import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { QUEUE_PRIORITY } from '../db/database.js';
import { MigrationEngine } from '../services/migration/migrationEngine.js';
import { ManualLinkService } from '../services/sync/manualLinkService.js';
import { descriptionToAdf, textToAdf } from '../services/jira/adfHelper.js';
import type { FreshConfig, FreshTicket, IntegrationRule, MigrationTask } from '../types/index.js';
import { freshAnswer, freshdeskConversation, freshdeskListed, freshdeskTicket } from './helpers/freshResponses.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';

/**
 * JFSHD-134 "done when": a pair whose link was lost in a restore is reconciled from the evidence its first link left on
 * both records; enabling the rule afterwards runs both handlers, polling and the sweep without creating or copying
 * anything. The control shows the same harness creates a duplicate when the link is not reconciled. Both products run through
 * the real FreshClient, each with its own response envelopes, ticket fields and stored note HTML (JFSHD-191).
 */

const raw = (db: unknown) => (db as { db: { prepare(sql: string): { get(...a: unknown[]): any; all(...a: unknown[]): any[]; run(...a: unknown[]): any } } }).db;
const JIRA_BOT = 'jira-bot';
const FRESH_BOT = 77;
const HUMAN = { accountId: 'human', displayName: 'Human' };
const PLATFORMS = ['freshservice', 'freshdesk'] as const;

/** createSyncScenario with comments, notes and listings on both sides; every provider write and create is recorded. */
function restoreScenario(t: TestContext, platform: FreshConfig['platform'] = 'freshservice') {
  const desk = platform === 'freshdesk';
  const s = createSyncScenario(platform, desk ? 'Question' : 'Incident');
  t.after(() => s.db.close());
  const rule: IntegrationRule = {
    ...s.rule, syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false, pairingCommentEnabled: true,
    issueLinking: { syncRemoteLinks: true }, jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key'
  };
  s.db.saveIntegration({ ...rule, ...s.ids });
  const { jiraClient: jira, freshClient: fresh } = s.engine.getClients(rule.id)!;
  let clock = Date.now() - 30 * 60_000;
  const tick = () => new Date(clock += 1000).toISOString();
  const writes: string[] = [];

  const issue = s.issue;
  Object.assign(issue.fields, { attachment: [{ id: '2001', filename: 'spec.pdf', size: 100, content: 'https://jira.example.invalid/att/2001' }], updated: tick() });
  const jiraComments: any[] = [{ id: '1001', body: textToAdf('Public Jira comment'), author: HUMAN, properties: [{ key: 'sd.public.comment', value: { internal: false } }] }];
  let ids = 9000;
  const helperUpdate = jira.updateIssue.bind(jira);
  jira.updateIssue = async (key, fields, description) => { writes.push('jira.updateIssue ' + JSON.stringify(fields)); await helperUpdate(key, fields, description); issue.fields.updated = tick(); };
  jira.getComments = async () => structuredClone(jiraComments);
  jira.addComment = async (_key, body, isInternal = false) => {
    writes.push('jira.addComment');
    const comment = { id: String(++ids), body: typeof body === 'string' ? textToAdf(body) : body, author: { accountId: JIRA_BOT },
      properties: [{ key: 'sd.public.comment', value: { internal: isInternal } }] };
    jiraComments.push(comment);
    return structuredClone(comment);
  };
  jira.updateComment = async (_key, id) => { writes.push('jira.updateComment ' + id); return { id }; };
  jira.addAttachment = async (_key, filename) => { writes.push('jira.addAttachment ' + filename); return [{ id: String(++ids), filename }]; };
  jira.createRemoteLink = async () => { writes.push('jira.createRemoteLink'); return {}; };
  jira.downloadAttachment = async url => { writes.push('jira.download ' + url); return Buffer.from(url); };
  jira.getAttachmentMediaId = async () => undefined;
  const searches: string[] = [];
  jira.searchIssues = async (jql, _startAt, _max, fields = []) => {
    searches.push(jql);
    return { total: 1, isLast: true, issues: [{ id: issue.id, key: issue.key, fields: Object.fromEntries(fields.map(field => [field, structuredClone(issue.fields[field])])) }] };
  };

  const attachments = [{ id: 3001, name: 'log.txt', size: 50, attachment_url: 'https://fresh.example.invalid/att/3001' }];
  s.ticket = desk ? freshdeskTicket({ custom_fields: { cf_category: 'Hardware' }, attachments, updated_at: tick() }) : {
    id: 42, type: 'Incident', group_id: 23, subject: 'Fresh subject', description: '<div>Fresh body</div>', description_text: 'Fresh body',
    status: 2, priority: 2, responder_id: null, category: 'Hardware', workspace_id: 4, custom_fields: {},
    attachments, updated_at: tick()
  } as unknown as FreshTicket;
  const conversations: any[] = [desk ? freshdeskConversation('Public reply', { id: 5001, private: false, incoming: true, user_id: 9, from_email: 'rita@example.com' })
    : { id: 5001, body: '<div>Public reply</div>', body_text: 'Public reply', private: false, incoming: true, user_id: 9, attachments: [] }];
  const readback = () => freshAnswer(platform, 'ticket', s.ticket);
  const listings: string[] = [];
  const listingParams: Array<Record<string, unknown> | undefined> = [];
  Object.assign(fresh, { client: {
    get: async (url: string, options?: { params?: Record<string, unknown> }) => {
      if (url === '/api/v2/tickets') {
        listings.push(String(options?.params?.updated_since));
        listingParams.push(options?.params);
        return freshAnswer(platform, 'tickets', Number(options?.params?.page) === 1 ? [desk ? freshdeskListed(s.ticket) : s.ticket] : []);
      }
      if (url === '/api/v2/tickets/' + s.ticket.id) return readback();
      if (url === '/api/v2/tickets/' + s.ticket.id + '/conversations') return freshAnswer(platform, 'conversations', conversations);
      throw Object.assign(new Error('unexpected GET ' + url), { response: { status: 404 } });
    },
    put: async (url: string, body: any) => {
      writes.push('fresh.updateTicket ' + JSON.stringify(body));
      const { custom_fields: customFields, ...rest } = body;
      Object.assign(s.ticket, rest);
      if (customFields) s.ticket.custom_fields = { ...s.ticket.custom_fields, ...customFields };
      s.ticket.updated_at = tick();
      return readback();
    },
    post: async (url: string, note: { body: string; private: boolean }) => {
      if (url !== '/api/v2/tickets/' + s.ticket.id + '/notes') { writes.push('fresh.post ' + url); throw new Error('unexpected POST ' + url); }
      writes.push('fresh.addNote');
      const conv = desk ? freshdeskConversation(note.body, { id: ++ids, private: note.private, user_id: FRESH_BOT })
        : { id: ++ids, body: note.body, body_text: note.body.replace(/<br\/>/g, '\n').replace(/<[^>]+>/g, ''), private: note.private, incoming: false, user_id: FRESH_BOT, attachments: [] };
      conversations.push(conv);
      return freshAnswer(platform, 'conversation', conv);
    }
  } });
  fresh.addAttachmentAsNote = async (_id, filename) => { writes.push('fresh.addAttachmentAsNote ' + filename); return { id: ++ids }; };
  fresh.updateNote = async id => { writes.push('fresh.updateNote ' + id); return conversations.find(c => c.id === id); };
  fresh.downloadAttachment = async url => { writes.push('fresh.download ' + url); return Buffer.from(url); };
  fresh.getUserDisplayName = async () => 'Agent';
  // Freshdesk has no tasks: a task read there keeps the client's own refusal.
  if (!desk) fresh.getTasks = async () => [];

  const worker = new QueueWorker(s.db, s.engine, { sendFailureAlert: async () => true } as any);
  const setEnabled = (enabled: boolean) => s.db.saveIntegration({ ...rule, ...s.ids, enabled });
  /** Discovery of both records by polling, twice per direction, and the linked-record sweep through the real queue worker. */
  const enableAndPoll = async () => {
    setEnabled(true);
    for (let round = 0; round < 2; round++) {
      await s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: rule.id, issue: { key: issue.key } });
      await s.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: rule.id, ticket: { id: s.ticket.id } });
    }
    s.db.enqueuePollingEntities(rule.id, 'JIRA_TO_FRESH', [issue.key], { priority: QUEUE_PRIORITY.SWEEP });
    s.db.enqueuePollingEntities(rule.id, 'FRESH_TO_JIRA', [s.ticket.id], { priority: QUEUE_PRIORITY.SWEEP });
    while (await (worker as any).processNext()) { /* drain */ }
  };
  return { s, rule, issue, jiraComments, conversations, writes, searches, listings, listingParams, setEnabled, enableAndPoll };
}

/** The first link, with its pairing comment, pairing note and cross-reference fields; then the restore loses it. */
async function linkThenLoseIt(x: ReturnType<typeof restoreScenario>) {
  await new ManualLinkService(x.s.db, x.s.engine).link(x.rule.id,
    { jiraKey: 'P-1', freshTicketId: 42, initialDirection: 'NONE', pairingArtifacts: true, allowSubtaskMirroring: false });
  assert.equal(x.issue.fields.customfield_300, '42');
  assert.equal(x.s.ticket.custom_fields?.cf_jira_key, 'P-1');
  assert.equal(x.jiraComments.length, 2, 'the pairing comment');
  assert.equal(x.conversations.length, 2, 'the pairing note');
  // The restored database predates the link (its comment and attachment rows go with it).
  raw(x.s.db).prepare('DELETE FROM sync_links').run();
  raw(x.s.db).prepare('DELETE FROM sync_logs').run();
  x.setEnabled(false);
  x.writes.length = 0;
}

for (const platform of PLATFORMS) {
  test(`done when (${platform}): a pair lost in a restore is reconciled, and enabling the rule then creates and copies nothing`, async (t) => {
    const x = restoreScenario(t, platform);
    await linkThenLoseIt(x);

    const migration = new MigrationEngine(x.s.db, x.s.engine);
    const started = migration.startReconcile(x.rule.id, { since: new Date(Date.now() - 60 * 60_000).toISOString(), actor: 'bearer' });
    await Promise.all((migration as any).activeTasks.values());
    const task = x.s.db.getMigrationTask(started.id) as MigrationTask;
    assert.deepEqual([task.status, task.successItems, task.failedItems], ['COMPLETED', 1, 0], JSON.stringify(task));
    assert.deepEqual(x.writes, [], 'the reconcile wrote nothing remote');
    assert.equal(x.searches.length, 1);
    assert.equal(x.listings.length, 1);
    const links = x.s.db.getSyncLinksByIntegration(x.rule.id);
    assert.deepEqual(links.map(link => [link.jiraIssueKey, link.freshTicketId]), [['P-1', 42]]);
    // The stored note was recognised: a note in an unknown form would leave the pair to its fields or to a review.
    const linkLog = raw(x.s.db).prepare("SELECT payload FROM sync_logs WHERE action = 'LINK'").get();
    assert.equal(JSON.parse(linkLog.payload).evidence, 'pairingToken');

    await x.enableAndPoll();
    assert.deepEqual(x.s.jiraCreates, [], 'no Jira issue was created');
    assert.deepEqual(x.writes, [], 'no ticket was created and nothing was copied');
    const failures = raw(x.s.db).prepare("SELECT status, message FROM sync_logs WHERE status NOT IN ('SUCCESS', 'SKIPPED')").all();
    assert.deepEqual(failures, []);
    assert.deepEqual(raw(x.s.db).prepare("SELECT type, last_error FROM queue_jobs WHERE status = 'FAILED'").all(), []);
    assert.equal(x.jiraComments.length, 2);
    assert.equal(x.conversations.length, 2);
    await migration.stop();
  });

  test(`control (${platform}): without the reconcile, enabling the rule after the restore creates a counterpart`, async (t) => {
    const x = restoreScenario(t, platform);
    await linkThenLoseIt(x);
    x.setEnabled(true);
    await x.s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: x.rule.id, issue: { key: x.issue.key } }).catch(() => undefined);
    assert.ok(x.writes.includes('fresh.post /api/v2/tickets'), x.writes.join('\n'));
    x.writes.length = 0;
    await x.s.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: x.rule.id, ticket: { id: x.s.ticket.id } }).catch(() => undefined);
    assert.equal(x.s.jiraCreates.length, 1, 'the ticket got a second Jira issue');
  });
}

test('a Jira -> Freshworks rule is reconciled from the Jira listing alone and writes nothing', async (t) => {
  const x = restoreScenario(t);
  await linkThenLoseIt(x);
  x.s.db.saveIntegration({ ...x.rule, ...x.s.ids, enabled: false, direction: 'JIRA_TO_FRESH' });
  const migration = new MigrationEngine(x.s.db, x.s.engine);
  const started = migration.startReconcile(x.rule.id, { since: new Date(Date.now() - 60 * 60_000).toISOString() });
  await Promise.all((migration as any).activeTasks.values());
  assert.equal(x.s.db.getMigrationTask(started.id)!.successItems, 1);
  assert.equal(x.listings.length, 0, 'no Freshworks listing for a Jira -> Freshworks rule');
  assert.deepEqual(x.issue.fields.description, descriptionToAdf('<p>Jira body</p>'));
  assert.deepEqual(x.writes, []);
  await migration.stop();
});

for (const [when, read] of [['before', 1], ['while', 2]] as const) {
  test(`a pair proven on one site is not linked when its connection is pointed at another site ${when} it is linked (JFSHD-185)`, async (t) => {
    const x = restoreScenario(t);
    await linkThenLoseIt(x);
    // The other site answers with a record of the same key and id, so only the rule's connections tell them apart.
    const clients = x.s.engine.getClients(x.rule.id)!;
    t.mock.method(x.s.engine, 'getClients', () => clients);
    const connection = x.s.db.getConnection(x.s.ids.jiraConnectionId)!;
    const { client } = clients.freshClient as unknown as { client: { get: (url: string, options?: unknown) => Promise<unknown> } };
    const get = client.get;
    let reads = 0;
    // The conversations are read once for the proof and once for the link.
    client.get = async (url, options) => {
      const answer = await get(url, options);
      if (url.endsWith('/conversations') && ++reads === read) {
        x.s.db.updateConnection({ ...connection, config: { ...connection.config, baseUrl: 'https://other.example.invalid' } } as typeof connection);
      }
      return answer;
    };
    const migration = new MigrationEngine(x.s.db, x.s.engine);
    (migration as any).sleepForTask = async () => true; // the wait before a busy link is tried again
    const started = migration.startReconcile(x.rule.id, { since: new Date(Date.now() - 60 * 60_000).toISOString() });
    await Promise.all((migration as any).activeTasks.values());
    const task = x.s.db.getMigrationTask(started.id)!;
    assert.equal(reads, read, 'the pair was proven');
    assert.deepEqual([task.status, task.successItems, task.failedItems], ['COMPLETED', 0, 1], JSON.stringify(task));
    assert.match(task.diagnostics![0].reason, /The connections of the rule changed since this pair was found/);
    assert.deepEqual(x.s.db.getSyncLinksByIntegration(x.rule.id), []);
    await migration.stop();
  });
}

test('the Freshworks pass lists the workspace of the rule (JFSHD-190)', async (t) => {
  for (const workspaceId of [4, undefined]) {
    const x = restoreScenario(t);
    await linkThenLoseIt(x);
    x.s.db.saveIntegration({ ...x.rule, ...x.s.ids, enabled: false, freshWorkspaceId: workspaceId });
    const migration = new MigrationEngine(x.s.db, x.s.engine);
    const started = migration.startReconcile(x.rule.id, { since: new Date(Date.now() - 60 * 60_000).toISOString() });
    await Promise.all((migration as any).activeTasks.values());
    assert.equal(x.s.db.getMigrationTask(started.id)!.successItems, 1);
    assert.equal(x.listingParams.length, 1);
    assert.equal(x.listingParams[0]!.workspace_id, workspaceId);
    assert.equal('workspace_id' in x.listingParams[0]!, workspaceId !== undefined, 'a rule without a workspace sends no parameter');
    assert.deepEqual(x.writes, []);
    await migration.stop();
  }
});

test('the Freshworks pass of a Freshdesk rule proves a pair from a listing without descriptions, by its pairing note alone (JFSHD-191)', async (t) => {
  const x = restoreScenario(t, 'freshdesk');
  await linkThenLoseIt(x);
  // The issue is out of the Jira listing, and the rule no longer names the cross-reference fields.
  const { jiraClient: jira } = x.s.engine.getClients(x.rule.id)!;
  jira.searchIssues = async () => ({ total: 0, isLast: true, issues: [] });
  x.s.db.saveIntegration({ ...x.rule, ...x.s.ids, enabled: false, jiraCustomFieldForTicketId: undefined, freshCustomFieldForIssueKey: undefined });
  const since = new Date(Date.now() - 60 * 60_000).toISOString();
  const migration = new MigrationEngine(x.s.db, x.s.engine);
  const started = migration.startReconcile(x.rule.id, { since });
  await Promise.all((migration as any).activeTasks.values());
  const task = x.s.db.getMigrationTask(started.id)!;
  assert.deepEqual([task.status, task.successItems, task.failedItems], ['COMPLETED', 1, 0], JSON.stringify(task));
  assert.deepEqual(task.diagnostics!.map(diag => [diag.itemKey, diag.reason]), [['P-1 ↔ #42', 'Linked by pairing token']]);
  assert.deepEqual(x.listingParams, [{ updated_since: since, page: 1, per_page: 30, order_type: 'asc', order_by: 'updated_at' }]);
  assert.deepEqual(x.writes, []);
  await migration.stop();
});

test('an empty Jira page with a token and no isLast ends the reconcile as incomplete (JFSHD-188)', async (t) => {
  const x = restoreScenario(t);
  await linkThenLoseIt(x);
  const { jiraClient: jira } = x.s.engine.getClients(x.rule.id)!;
  delete (jira as any).searchIssues; // the real client reads the response
  (jira as any).client = { post: async () => ({ data: { issues: [], nextPageToken: 'second' } }) };

  const migration = new MigrationEngine(x.s.db, x.s.engine);
  const started = migration.startReconcile(x.rule.id, { since: new Date(Date.now() - 60 * 60_000).toISOString() });
  await Promise.all((migration as any).activeTasks.values());
  const task = x.s.db.getMigrationTask(started.id)!;
  assert.equal(task.status, 'FAILED', JSON.stringify(task));
  assert.match(task.errors!.at(-1)!, /an empty page was not the last/);
  assert.deepEqual(x.writes, []);
  await migration.stop();
});
