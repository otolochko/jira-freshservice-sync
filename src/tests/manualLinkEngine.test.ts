import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { QUEUE_PRIORITY } from '../db/database.js';
import { bulkLinkPairs } from '../services/sync/bulkLink.js';
import { ManualLinkError, ManualLinkService, type ManualLinkRequest } from '../services/sync/manualLinkService.js';
import { descriptionToAdf, textToAdf } from '../services/jira/adfHelper.js';
import type { FieldMapping, FreshConfig, FreshTicket, IntegrationRule } from '../types/index.js';
import { freshAnswer, freshdeskConversation, freshdeskHtml, freshdeskTicket } from './helpers/freshResponses.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';

/**
 * JFSHD-108 engine checks: a manual link of two existing records (initial direction NONE) is a no-op for every later
 * poll and sweep, whatever the conflict policy; only content added after the link travels, exactly once. Both products run
 * through the real FreshClient, each with its own response envelopes, ticket fields and stored note HTML (JFSHD-191).
 */

type Policy = IntegrationRule['conflictResolution'];
/** The underlying better-sqlite3 handle, for assertions on rows the AppDatabase API does not expose. */
const raw = (db: unknown) => (db as { db: { prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } } }).db;
const JIRA_BOT = 'jira-bot';
const FRESH_BOT = 77;
const HUMAN = { accountId: 'human', displayName: 'Human' };
const publicFlag = [{ key: 'sd.public.comment', value: { internal: false } }];
const internalFlag = [{ key: 'sd.public.comment', value: { internal: true } }];
const PLATFORMS = ['freshservice', 'freshdesk'] as const;

interface Options {
  /** The product of the Freshworks connection (default freshservice). */
  platform?: FreshConfig['platform'];
  policy?: Policy;
  rule?: Partial<IntegrationRule>;
  /** Freshworks stores a written description in its own serialization (a wrapping div). */
  freshRewritesDescription?: boolean;
  /** Jira stores a written description with extra ADF attributes. */
  jiraRewritesDescription?: boolean;
}

/** createSyncScenario with comments, conversations and attachments on both sides, and a log of every provider write. */
function manualLinkScenario(t: TestContext, options: Options = {}) {
  const platform = options.platform ?? 'freshservice';
  const desk = platform === 'freshdesk';
  const s = createSyncScenario(platform, desk ? 'Question' : 'Incident');
  t.after(() => s.db.close());
  const rule: IntegrationRule = {
    ...s.rule, conflictResolution: options.policy ?? 'LAST_WINS',
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: true, pairingCommentEnabled: true,
    issueLinking: { syncRemoteLinks: true },
    jiraCustomFieldForTicketId: 'customfield_300', freshCustomFieldForIssueKey: 'cf_jira_key',
    ...options.rule
  };
  s.db.saveIntegration({ ...rule, ...s.ids });
  const clients = s.engine.getClients(rule.id);
  assert.ok(clients);
  const { jiraClient: jira, freshClient: fresh } = clients;

  let clock = Date.parse('2026-11-01T10:00:00.000Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  const writes: string[] = [];
  const uploads: string[] = [];
  const downloads: string[] = [];

  // Jira: the helper's issue, with differing fields, an attachment and two human comments.
  const issue = s.issue;
  Object.assign(issue.fields, {
    summary: 'Jira subject', description: descriptionToAdf('<p>Jira body</p>'),
    status: { name: 'Open', statusCategory: { key: 'new' } }, priority: { name: 'Medium' },
    customfield_100: 'Hardware', customfield_101: '4',
    attachment: [{ id: '2001', filename: 'spec.pdf', size: 100, mimeType: 'application/pdf', content: 'https://jira.example.invalid/att/2001' }],
    updated: tick()
  });
  const jiraComments: any[] = [
    { id: '1001', body: textToAdf('Public Jira comment'), author: HUMAN, properties: publicFlag },
    { id: '1002', body: textToAdf('Internal Jira comment'), author: HUMAN, properties: internalFlag }
  ];
  let jiraIds = 9000;
  const helperUpdate = jira.updateIssue.bind(jira);
  const addLocalIds = (node: any): any => !node || typeof node !== 'object' ? node
    : { ...node, ...(node.type === 'paragraph' ? { attrs: { ...node.attrs, localId: 'abc' } } : {}),
      ...(Array.isArray(node.content) ? { content: node.content.map(addLocalIds) } : {}) };
  jira.updateIssue = async (key, fields, description) => {
    writes.push('jira.updateIssue ' + JSON.stringify({ fields, description: description !== undefined }));
    await helperUpdate(key, fields, description);
    if (description !== undefined && options.jiraRewritesDescription) issue.fields.description = addLocalIds(issue.fields.description);
    issue.fields.updated = tick();
  };
  jira.transitionIssueToStatus = async (_key, status) => {
    writes.push('jira.transition ' + status);
    issue.fields.status = { name: status, statusCategory: { key: 'indeterminate' } };
    issue.fields.updated = tick();
    return true;
  };
  jira.getComments = async () => structuredClone(jiraComments);
  jira.addComment = async (_key, body, isInternal = false) => {
    writes.push('jira.addComment');
    const comment = { id: String(++jiraIds), body: typeof body === 'string' ? textToAdf(body) : body,
      author: { accountId: JIRA_BOT, displayName: 'Sync bot' }, properties: isInternal ? internalFlag : publicFlag };
    jiraComments.push(comment);
    return structuredClone(comment);
  };
  jira.updateComment = async (_key, id) => { writes.push('jira.updateComment ' + id); return { id }; };
  jira.addAttachment = async (_key, filename) => { uploads.push('jira.addAttachment ' + filename); return [{ id: String(++jiraIds), filename }]; };
  const remoteLinks: unknown[] = [];
  jira.createRemoteLink = async (_key, url, _title, _summary, branding) => { writes.push('jira.createRemoteLink'); remoteLinks.push([url, branding?.applicationType]); return {}; };
  jira.downloadAttachment = async url => { downloads.push(url); return Buffer.from('jira:' + url); };
  jira.getAttachmentMediaId = async () => undefined;

  // Freshworks: a ticket with differing fields, a ticket attachment and two human conversations (one with a file).
  const attachments = [{ id: 3001, name: 'log.txt', size: 50, attachment_url: 'https://fresh.example.invalid/att/3001' }];
  s.ticket = desk ? freshdeskTicket({ status: 3, priority: 3, custom_fields: { cf_category: 'Software' }, attachments, updated_at: tick() }) : {
    id: 42, type: 'Incident', group_id: 23, subject: 'Fresh subject', description: '<div>Fresh body</div>', description_text: 'Fresh body',
    status: 3, priority: 3, responder_id: null, category: 'Software', workspace_id: 2, custom_fields: {},
    attachments,
    updated_at: tick()
  } as unknown as FreshTicket;
  /** The ticket's value of the field customfield_100 is mapped to: Freshdesk has no top-level category. */
  const ticketCategory = () => desk ? s.ticket.custom_fields?.cf_category : s.ticket.category;
  const replyFiles = [{ id: 3002, name: 'screen.png', size: 70, attachment_url: 'https://fresh.example.invalid/att/3002' }];
  const conversations: any[] = desk ? [
    freshdeskConversation('Public reply', { id: 5001, private: false, incoming: true, user_id: 9, from_email: 'rita@example.com', attachments: replyFiles }),
    freshdeskConversation('Private note', { id: 5002, user_id: 9 })
  ] : [
    { id: 5001, body: '<div>Public reply</div>', body_text: 'Public reply', private: false, incoming: true, user_id: 9, attachments: replyFiles },
    { id: 5002, body: '<div>Private note</div>', body_text: 'Private note', private: true, incoming: false, user_id: 9, attachments: [] }
  ];
  let freshIds = 8000;
  const readback = () => freshAnswer(platform, 'ticket', s.ticket);
  Object.assign(fresh, { client: {
    get: async (url: string) => {
      if (url === '/api/v2/tickets/' + s.ticket.id) return readback();
      if (url === '/api/v2/tickets/' + s.ticket.id + '/conversations') return freshAnswer(platform, 'conversations', conversations);
      throw Object.assign(new Error('unexpected GET ' + url), { response: { status: 404 } });
    },
    put: async (url: string, body: any) => {
      assert.equal(url, '/api/v2/tickets/' + s.ticket.id);
      writes.push('fresh.updateTicket ' + JSON.stringify(body));
      const { custom_fields: customFields, ...rest } = body;
      Object.assign(s.ticket, rest);
      if (customFields) s.ticket.custom_fields = { ...s.ticket.custom_fields, ...customFields };
      if (rest.description !== undefined && desk) s.ticket.description = freshdeskHtml(rest.description);
      if (rest.description !== undefined && options.freshRewritesDescription) s.ticket.description = '<div>' + s.ticket.description + '</div>';
      s.ticket.updated_at = tick();
      return readback();
    },
    post: async (url: string, body: { body: string; private: boolean }) => {
      if (url !== '/api/v2/tickets/' + s.ticket.id + '/notes') throw new Error('unexpected POST ' + url);
      writes.push('fresh.addNote');
      return freshAnswer(platform, 'conversation', note(body.body, body.private));
    }
  } });
  const note = (body: string, isPrivate: boolean, files: Array<{ filename: string }> = []) => {
    const over = { id: ++freshIds, private: isPrivate, user_id: FRESH_BOT,
      attachments: files.map(file => ({ id: ++freshIds, name: file.filename, size: 1, attachment_url: 'https://fresh.example.invalid/att/' + freshIds })) };
    const conv = desk ? freshdeskConversation(body, over) : { body, body_text: body.replace(/<[^>]+>/g, ' ').trim(), incoming: false, ...over };
    conversations.push(conv);
    return structuredClone(conv);
  };
  fresh.addAttachmentAsNote = async (_id, filename, _buffer, body) => { uploads.push('fresh.addAttachmentAsNote ' + filename); return note(body ?? '', true, [{ filename }]); };
  fresh.updateNote = async (id, _body, files = []) => { (files.length ? uploads : writes).push('fresh.updateNote ' + id); return conversations.find(c => c.id === id); };
  fresh.downloadAttachment = async url => { downloads.push(url); return Buffer.from('fresh:' + url); };
  fresh.getUserDisplayName = async () => 'Agent';
  // Freshdesk has no tasks: a task call there keeps the client's own refusal.
  if (!desk) {
    fresh.getTasks = async () => [];
    fresh.createTask = async () => { writes.push('fresh.createTask'); return {}; };
  }

  const service = new ManualLinkService(s.db, s.engine);
  const alerts = { sendFailureAlert: async () => true };
  const worker = new QueueWorker(s.db, s.engine, alerts as any);
  const runQueue = async () => { let n = 0; while (await (worker as any).processNext()) n++; return n; };
  const link = (request: Partial<ManualLinkRequest> = {}) => service.link(rule.id,
    { jiraKey: 'P-1', freshTicketId: 42, initialDirection: 'NONE', pairingArtifacts: true, allowSubtaskMirroring: false, ...request }, 'bearer');
  const pollJira = () => s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: rule.id, issue: { key: issue.key } });
  const pollFresh = () => s.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: rule.id, ticket: { id: s.ticket.id } });
  /** The linked-record sweep: background POLL_SYNC jobs for both records, processed by the real queue worker. */
  const sweep = async () => {
    s.db.enqueuePollingEntities(rule.id, 'JIRA_TO_FRESH', [issue.key], { priority: QUEUE_PRIORITY.SWEEP });
    s.db.enqueuePollingEntities(rule.id, 'FRESH_TO_JIRA', [s.ticket.id], { priority: QUEUE_PRIORITY.SWEEP });
    return runQueue();
  };
  const reset = () => { writes.length = 0; uploads.length = 0; downloads.length = 0; };
  const failures = () => (raw(s.db).prepare("SELECT status, message FROM sync_logs WHERE status NOT IN ('SUCCESS', 'SKIPPED')").all() as any[])
    .filter(row => !/already in sync/i.test(row.message ?? ''));
  const failedJobs = () => raw(s.db).prepare("SELECT type, last_error FROM queue_jobs WHERE status = 'FAILED'").all();
  const skipped = () => raw(s.db).prepare("SELECT message FROM sync_logs WHERE status = 'SKIPPED'").all() as Array<{ message: string }>;
  return { s, rule, jira, fresh, issue, ticketCategory, jiraComments, conversations, writes, remoteLinks, uploads, downloads, tick, service, link, runQueue,
    pollJira, pollFresh, sweep, reset, failures, failedJobs, skipped };
}

type Scenario = ReturnType<typeof manualLinkScenario>;

/** Two rounds of polls in both directions and one sweep. */
async function quietRounds(x: Scenario) {
  for (let round = 0; round < 2; round++) {
    await x.pollJira();
    await x.pollFresh();
  }
  assert.ok(await x.sweep() >= 2, 'both sweep jobs ran');
}

function assertNoTraffic(x: Scenario, label: string) {
  assert.deepEqual(x.writes, [], label + ': provider writes');
  assert.deepEqual(x.uploads, [], label + ': uploads');
  assert.deepEqual(x.downloads, [], label + ': downloads');
  assert.deepEqual(x.failures(), [], label + ': failed log entries');
  assert.deepEqual(x.failedJobs(), [], label + ': failed queue jobs');
}

for (const platform of PLATFORMS) {
  for (const policy of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    test(platform + ', ' + policy + ': a NONE manual link of differing records is silent for two poll rounds and a sweep', async (t) => {
      const x = manualLinkScenario(t, { platform, policy });
      const result = await x.link();
      assert.deepEqual(result.seeded, { comments: 2, notes: 2, jiraAttachments: 1, freshAttachments: 2, tasks: 0 });
      assert.deepEqual(result.warnings, []);
      assert.equal(result.jobId, undefined);
      // The linking artifacts are the only writes: ID fields, remote link, pairing comment and note.
      assert.equal(x.issue.fields.customfield_300, '42');
      assert.equal(x.s.ticket.custom_fields?.cf_jira_key, 'P-1');
      assert.equal(x.writes.filter(w => w === 'jira.addComment' || w === 'fresh.addNote' || w === 'jira.createRemoteLink').length, 3);
      assert.deepEqual(x.remoteLinks, [platform === 'freshdesk' ? ['https://fresh.example.invalid/a/tickets/42', 'com.freshworks.freshdesk']
        : ['https://fresh.example.invalid/helpdesk/tickets/42', 'com.freshworks.freshservice']]);
      assert.deepEqual(x.uploads, []);
      x.reset();

      await quietRounds(x);
      assertNoTraffic(x, policy);
      // Both records keep their own values.
      assert.equal(x.issue.fields.summary, 'Jira subject');
      assert.equal(x.issue.fields.customfield_100, 'Hardware');
      assert.equal(x.s.ticket.subject, 'Fresh subject');
      assert.equal(x.ticketCategory(), 'Software');
      assert.equal(x.s.ticket.priority, 3);
      assert.equal(x.jiraComments.length, 3, 'only the pairing comment was added');
      assert.equal(x.conversations.length, 3, 'only the pairing note was added');
    });
  }
}

for (const platform of PLATFORMS) {
  for (const policy of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    test(platform + ', ' + policy + ': a pair linked from a CSV copies nothing on the next polls; only later changes sync, once (JFSHD-185)', async (t) => {
      const x = manualLinkScenario(t, { platform, policy });
      const pairs = [{ jiraKey: 'P-1', freshTicketId: 42 }];
      const deps = { db: x.s.db, manualLinks: x.service };
      const { basis, rows } = await bulkLinkPairs(deps, x.rule.id, pairs);
      assert.equal(rows[0].status, 'READY');
      assert.deepEqual(x.s.db.getSyncLinksByIntegration(x.rule.id), [], 'the check links nothing');
      assert.equal((await bulkLinkPairs(deps, x.rule.id, pairs, { basis })).rows[0].status, 'LINKED');
      await quietRounds(x);
      assertNoTraffic(x, 'the link and the next polls, although the rule configures every pairing artifact');

      // Of the comments, replies and files, only the new ones travel.
      x.jiraComments.push({ id: '1003', body: textToAdf('New Jira comment'), author: HUMAN, properties: publicFlag });
      x.issue.fields.attachment!.push({ id: '2002', filename: 'new.pdf', size: 7, mimeType: 'application/pdf', content: 'https://jira.example.invalid/att/2002' });
      x.issue.fields.updated = x.tick();
      await x.pollJira();
      assert.deepEqual([x.writes, x.uploads], [['fresh.addNote'], ['fresh.addAttachmentAsNote new.pdf']]);
      x.reset();
      const files = [{ id: 3009, name: 'reply.png', size: 9, attachment_url: 'https://fresh.example.invalid/att/3009' }];
      x.conversations.push(platform === 'freshdesk' ? freshdeskConversation('New reply', { id: 5003, private: false, incoming: true, user_id: 9, from_email: 'rita@example.com', attachments: files })
        : { id: 5003, body: '<div>New reply</div>', body_text: 'New reply', private: false, incoming: true, user_id: 9, attachments: files });
      x.s.ticket.updated_at = x.tick();
      await x.pollFresh();
      assert.deepEqual(x.writes, ['jira.addComment']);
      assert.equal(x.uploads.length, 1);
      assert.match(x.uploads[0], /^jira\.addAttachment reply\..*png$/);
      x.reset();

      // Of the differing fields, only an edited one travels, where the policy lets it; the rule's ID fields go along.
      x.issue.fields.summary = 'Edited in Jira';
      x.issue.fields.updated = x.tick();
      await x.pollJira();
      assert.deepEqual(x.writes, policy === 'FRESH_WINS' ? [] : ['fresh.updateTicket {"subject":"Edited in Jira","custom_fields":{"cf_jira_key":"P-1"}}',
        'jira.updateIssue {"fields":{"customfield_300":"42"},"description":false}']);
      x.reset();
      x.s.ticket.subject = 'Edited in Freshworks';
      x.s.ticket.updated_at = x.tick();
      await x.pollFresh();
      assert.deepEqual(x.writes, {
        LAST_WINS: ['jira.updateIssue {"fields":{"summary":"Edited in Freshworks"},"description":false}'],
        JIRA_WINS: [],
        FRESH_WINS: ['jira.updateIssue {"fields":{"summary":"Edited in Freshworks","customfield_300":"42"},"description":false}',
          'fresh.updateTicket {"custom_fields":{"cf_jira_key":"P-1"}}']
      }[policy]);
      x.reset();
      await quietRounds(x);
      assertNoTraffic(x, 'after the changes');
      assert.equal(x.issue.fields.customfield_100, 'Hardware');
      assert.equal(x.ticketCategory(), 'Software');
    });
  }
}

for (const named of ['P-1', 'P-900']) {
  test(`an issue that moves to P-900 while its ticket is being created is not paired a second time (listed as ${named}, JFSHD-185)`, async (t) => {
    const s = createSyncScenario('freshservice', 'Incident');
    t.after(() => s.db.close());
    const { jiraClient, freshClient } = s.engine.getClients(s.rule.id)!;
    jiraClient.getComments = async () => [];
    freshClient.getConversations = async () => [];
    // The ticket the list names; the one the rule creates is #42.
    s.ticket = { id: 7, subject: 'Listed', description: '<div>Listed</div>', status: 2, priority: 2, custom_fields: {}, attachments: [] } as unknown as FreshTicket;
    const http = (freshClient as unknown as { client: { post(url: string, body: Partial<FreshTicket>): Promise<unknown> } }).client;
    const { post } = http;
    let answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const posting = new Promise<void>(resolve => { http.post = async (url, body) => { resolve(); await answered; return post(url, body); }; });
    const creation = s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: s.rule.id, issue: { key: 'P-1' } });
    await posting;

    s.issue.key = 'P-900';
    const deps = { db: s.db, manualLinks: new ManualLinkService(s.db, s.engine) };
    const pairs = [{ jiraKey: named, freshTicketId: 7 }];
    const { basis } = await bulkLinkPairs(deps, s.rule.id, pairs);
    assert.equal((await bulkLinkPairs(deps, s.rule.id, pairs, { basis })).rows[0].status, 'BUSY');
    answer();
    await creation;
    assert.deepEqual(s.db.getSyncLinksByIntegration(s.rule.id).map(link => [link.jiraIssueId, link.freshTicketId]), [['10', 42]]);
    s.ticket = { ...s.ticket, id: 7 };
    assert.equal((await bulkLinkPairs(deps, s.rule.id, pairs, { basis })).rows[0].status, 'CONFLICT');
  });
}

test('a NONE manual link stores both baselines, the mapping signatures, the seeds and a LINK log entry', async (t) => {
  const x = manualLinkScenario(t, { rule: { pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false },
    jiraCustomFieldForTicketId: undefined, freshCustomFieldForIssueKey: undefined } });
  const result = await x.link();
  assert.deepEqual(x.writes, [], 'nothing to write without artifacts configured');
  const stored = x.s.db.getSyncLinkById(x.rule.id, result.link.id)!;
  assert.equal(stored.jiraIssueId, '10');
  assert.ok(stored.jiraChecksum && stored.freshChecksum);
  assert.equal(stored.metadata?.jiraSnapshot?.summary, 'Jira subject');
  assert.equal(stored.metadata?.freshSnapshot?.summary, 'Fresh subject');
  assert.ok(stored.metadata?.jiraMappingSignatures && stored.metadata?.freshMappingSignatures);
  assert.equal(stored.metadata?.pendingPostCreate, undefined);
  const rows = raw(x.s.db);
  assert.equal((rows.prepare('SELECT COUNT(*) AS n FROM synced_comments WHERE sync_link_id = ?').get(stored.id) as any).n, 4);
  assert.equal((rows.prepare('SELECT COUNT(*) AS n FROM synced_attachments WHERE sync_link_id = ?').get(stored.id) as any).n, 3);
  const log = rows.prepare("SELECT payload FROM sync_logs WHERE action = 'LINK'").get() as { payload: string };
  assert.equal(JSON.parse(log.payload).actor, 'bearer');

  await quietRounds(x);
  assertNoTraffic(x, 'no artifacts');
});

test('control: a link stored without the seeds copies the existing comments and attachments', async (t) => {
  // Shows the harness detects duplicates: the same baselines as a manual link, but no "seen" rows.
  const x = manualLinkScenario(t, { rule: { pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false },
    jiraCustomFieldForTicketId: undefined, freshCustomFieldForIssueKey: undefined } });
  const result = await x.link();
  const stored = x.s.db.getSyncLinkById(x.rule.id, result.link.id)!;
  const rows = raw(x.s.db) as any;
  rows.prepare('DELETE FROM synced_comments WHERE sync_link_id = ?').run(stored.id);
  rows.prepare('DELETE FROM synced_attachments WHERE sync_link_id = ?').run(stored.id);
  await x.pollJira();
  await x.pollFresh();
  assert.ok(x.writes.includes('fresh.addNote') && x.writes.includes('jira.addComment'), x.writes.join('\n'));
  assert.ok(x.uploads.length >= 3, x.uploads.join('\n'));
});

for (const platform of PLATFORMS) {
  test(platform + ': a comment and a conversation added after a manual link are each delivered exactly once', async (t) => {
    const x = manualLinkScenario(t, { platform });
    await x.link();
    await quietRounds(x);
    x.reset();

    x.jiraComments.push({ id: '1003', body: textToAdf('New Jira comment'), author: HUMAN, properties: publicFlag });
    x.issue.fields.updated = x.tick();
    await x.pollJira();
    assert.deepEqual(x.writes, ['fresh.addNote']);
    assert.match(x.conversations.at(-1).body, /New Jira comment/);
    assert.equal(x.conversations.at(-1).private, false);
    const copy = raw(x.s.db).prepare("SELECT fresh_note_id FROM synced_comments WHERE jira_comment_id = '1003'").get() as { fresh_note_id: number };
    assert.equal(copy.fresh_note_id, x.conversations.at(-1).id, 'the id in the answer to the note');

    x.conversations.push(platform === 'freshdesk' ? freshdeskConversation('New Fresh reply', { id: 5003, private: false, incoming: true, user_id: 9, from_email: 'rita@example.com' })
      : { id: 5003, body: '<div>New Fresh reply</div>', body_text: 'New Fresh reply', private: false, incoming: true, user_id: 9, attachments: [] });
    x.s.ticket.updated_at = x.tick();
    await x.pollFresh();
    assert.deepEqual(x.writes, ['fresh.addNote', 'jira.addComment']);
    assert.match(JSON.stringify(x.jiraComments.at(-1).body), /New Fresh reply/);

    x.reset();
    await quietRounds(x);
    assertNoTraffic(x, 'after delivery');
  });
}

test('editing a seeded comment or note writes nothing and logs no skip or warning', async (t) => {
  const x = manualLinkScenario(t);
  await x.link();
  await quietRounds(x);
  x.reset();
  const warn = t.mock.method(console, 'warn', () => {});
  const skippedBefore = x.skipped().length;

  x.jiraComments[0].body = textToAdf('Public Jira comment, edited');
  x.jiraComments[1].body = textToAdf('Internal Jira comment, edited');
  x.issue.fields.updated = x.tick();
  x.conversations[0].body = '<div>Public reply, edited</div>';
  x.conversations[0].body_text = 'Public reply, edited';
  x.conversations[1].body = '<div>Private note, edited</div>';
  x.conversations[1].body_text = 'Private note, edited';
  x.s.ticket.updated_at = x.tick();

  await quietRounds(x);
  assertNoTraffic(x, 'seeded edits');
  assert.deepEqual(x.skipped().slice(skippedBefore), []);
  assert.equal(warn.mock.callCount(), 0, warn.mock.calls.map(call => call.arguments.join(' ')).join('\n'));
});

for (const platform of PLATFORMS) {
  for (const [direction, rewrite] of [
    ['JIRA_TO_FRESH', { freshRewritesDescription: false }], ['JIRA_TO_FRESH', { freshRewritesDescription: true }],
    ['FRESH_TO_JIRA', { jiraRewritesDescription: false }], ['FRESH_TO_JIRA', { jiraRewritesDescription: true }]
  ] as const) {
    test(platform + ', ' + direction + ' initial sync (' + JSON.stringify(rewrite) + ') pushes once and the reverse poll stays silent', async (t) => {
      const x = manualLinkScenario(t, { platform, ...rewrite, rule: { pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false },
        jiraCustomFieldForTicketId: undefined, freshCustomFieldForIssueKey: undefined } });
      const result = await x.link({ initialDirection: direction });
      assert.ok(result.jobId);
      const job = raw(x.s.db).prepare('SELECT type, payload, priority FROM queue_jobs WHERE id = ?').get(result.jobId) as any;
      assert.equal(job.type, 'RESYNC_LINK');
      assert.equal(JSON.parse(job.payload).direction, direction);
      assert.equal(x.writes.length, 0, 'nothing is written before the job runs');

      assert.equal(await x.runQueue(), 1);
      assert.equal(x.s.db.getQueueJob(result.jobId)?.status, 'COMPLETED');
      if (direction === 'JIRA_TO_FRESH') {
        assert.equal(x.writes.length, 1, x.writes.join('\n'));
        assert.match(x.writes[0], /^fresh\.updateTicket /);
        assert.equal(x.s.ticket.subject, 'Jira subject');
        assert.equal(x.ticketCategory(), 'Hardware');
        assert.match(String(x.s.ticket.description), /Jira body/);
      } else {
        assert.deepEqual(x.writes.map(w => w.split(' ')[0]), ['jira.transition', 'jira.updateIssue'], x.writes.join('\n'));
        assert.equal(x.issue.fields.status?.name, 'In Progress');
        assert.equal(x.issue.fields.summary, 'Fresh subject');
        assert.equal(x.issue.fields.customfield_100, 'Software');
        assert.match(JSON.stringify(x.issue.fields.description), /Fresh body/);
      }
      assert.deepEqual(x.uploads, [], 'existing attachments are seeded, not transferred');
      x.reset();

      await quietRounds(x);
      assertNoTraffic(x, direction + ' reverse');
    });
  }
}

test('artifact writes to mapped ID fields do not echo on the next polls', async (t) => {
  const mappings = (category: string): FieldMapping[] => [
    { jiraField: 'customfield_100', freshField: category, direction: 'BIDIRECTIONAL' },
    { jiraField: 'customfield_300', freshField: 'custom_fields.cf_ticket_ref', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_301', freshField: 'cf_jira_key', direction: 'FRESH_TO_JIRA' }
  ];
  for (const [platform, policy] of PLATFORMS.flatMap(product => (['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const).map(value => [product, value] as const))) {
    await t.test(platform + ', ' + policy, async (st) => {
      const x = manualLinkScenario(st, { platform, policy, rule: { fieldMappings: mappings(platform === 'freshdesk' ? 'cf_category' : 'category') } });
      await x.link();
      assert.equal(x.issue.fields.customfield_300, '42');
      assert.equal(x.s.ticket.custom_fields?.cf_jira_key, 'P-1');
      x.reset();

      await quietRounds(x);
      assertNoTraffic(x, 'mapped ID fields');
      assert.equal(x.s.ticket.custom_fields?.cf_ticket_ref, undefined, 'the Jira ID field was not mirrored');
      assert.equal(x.issue.fields.customfield_301, undefined, 'the Freshworks ID field was not mirrored');
    });
  }
});

test('a re-link overwrites stale ID and link fields left by an earlier pairing', async (t) => {
  const x = manualLinkScenario(t, { rule: { issueLinking: { syncRemoteLinks: false, freshCustomFieldForJiraLink: 'cf_jira_url' } } });
  x.issue.fields.customfield_300 = '777';
  x.s.ticket.custom_fields = { cf_jira_key: 'P-OLD', cf_jira_url: 'https://jira.example.invalid/browse/P-OLD' };
  const result = await x.link();
  assert.deepEqual(result.warnings, []);
  assert.equal(x.issue.fields.customfield_300, '42');
  assert.equal(x.s.ticket.custom_fields?.cf_jira_key, 'P-1');
  assert.equal(x.s.ticket.custom_fields?.cf_jira_url, 'https://jira.example.invalid/browse/P-1');
  x.reset();
  await quietRounds(x);
  assertNoTraffic(x, 're-link');
});

test('ID fields that already hold the pair are not written again', async (t) => {
  const x = manualLinkScenario(t, { rule: { pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false } } });
  x.issue.fields.customfield_300 = '42';
  x.s.ticket.custom_fields = { cf_jira_key: 'P-1' };
  await x.link();
  assert.deepEqual(x.writes, []);
});

test('a crash after the link commit and before the artifacts leaves a link whose next polls are no-ops', async (t) => {
  const x = manualLinkScenario(t);
  const insert = x.s.db.insertManualSyncLink.bind(x.s.db);
  x.s.db.insertManualSyncLink = ((...args: Parameters<typeof insert>) => {
    insert(...args);
    throw new Error('process died');
  }) as typeof insert;
  await assert.rejects(x.link(), /process died/);
  x.s.db.insertManualSyncLink = insert;
  const stored = x.s.db.getSyncLinkByJiraKey(x.s.ids.jiraConnectionId, 'P-1');
  assert.equal(stored?.freshTicketId, 42);
  assert.deepEqual(x.writes, [], 'no artifact was written');

  await quietRounds(x);
  assertNoTraffic(x, 'after crash');
  // A repeated request is refused and names the stored link.
  await assert.rejects(x.link(), (error: unknown) =>
    error instanceof ManualLinkError && error.statusCode === 409 && error.details?.existingLinkId === stored!.id);
});
