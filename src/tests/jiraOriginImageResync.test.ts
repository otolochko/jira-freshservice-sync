import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { downloadAttachment } from '../services/http/attachmentDownloader.js';
import { adfToHtml, adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import type { FreshConfig } from '../types/index.js';
import { registryTiedCopy } from '../services/sync/descriptionImageSync.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/**
 * A Jira-origin pair whose native Jira description image was embedded in the Freshworks description by the Jira ->
 * Freshworks description image transfer (found live on the Freshdesk sandbox, 2026-12-06: FS-630 / #652). Freshworks
 * holds the image as `<img src="<origin>/helpdesk/attachments/<note attachment id>" alt="<Jira filename>">` (no
 * `data-id`), and the note attachment is not among the ticket's attachments. A forced Freshworks -> Jira resync with no
 * Freshworks change must not write the Jira description, and a genuine Freshworks edit must keep the source's media
 * node. Real database, API routes, SyncEngine, QueueWorker and the real attachment download policy (§6); only the
 * provider clients (and the network behind the downloader) are fakes. Harness modelled on resyncTransferredImage.test.ts.
 */

type Platform = FreshConfig['platform'];

const TOKEN = 'jira-origin-image-resync-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const JIRA_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x05]);
const JIRA_KEY = 'FS-630';
const TICKET_ID = 652;
const JIRA_ATTACHMENT = '10493';
/** Note attachment ids as the platforms issue them (Freshdesk: the live id). */
const NOTE_ATTACHMENT: Record<Platform, number> = { freshdesk: 10005303458, freshservice: 21004567890 };
const mediaUuid = (attachmentId: string) => `44444444-4444-4444-8444-${attachmentId.padStart(12, '0')}`;
const status = (name: string) => ({ name, id: name === 'Done' ? '3' : '1', statusCategory: { key: name === 'Done' ? 'done' : 'new' } });

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'FS', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false, syncAttachments: false,
    syncInlineImages: true, pairingCommentEnabled: false, workingOnWeekends: true, ...over };
}

/** The live FS-630 description: a paragraph and the media node of the issue's own attachment. */
const sourceDescription = () => ({ type: 'doc', version: 1, content: [
  { type: 'paragraph', content: [{ type: 'text', text: 'marker' }] },
  { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: mediaUuid(JIRA_ATTACHMENT), collection: '', alt: 'X.png' } }] }
] });

/**
 * How the platform stores description HTML. Freshdesk serialises paragraphs as `<div>` blocks separated by a newline
 * (live: `<div>marker</div>\n<div><img src="…" alt="X.png"></div>`); Freshservice keeps the markup.
 */
function storedHtml(platform: Platform, html: string): string {
  if (platform !== 'freshdesk') return html;
  return html.replace(/<p>/g, '<div>').replace(/<\/p>/g, '</div>\n').replace(/\n$/, '');
}

async function world(t: TestContext, options: { platform: Platform; over?: Record<string, unknown> }) {
  const { platform } = options;
  const origin = `https://test.${platform}.com`;
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(':memory:');
  const raw = (db as any).db;
  const ids = saveConnectedIntegration(db, rule(options.over), {
    jiraConnectionId: addJiraConnection(db),
    freshConnectionId: addFreshConnection(db, { config: { platform, domain: `test.${platform}.com` } })
  });
  const alertService: any = { sendFailureAlert: async () => true };

  let clock = Date.parse('2026-12-06T09:00:00.000Z');
  const stamp = () => new Date(clock += 60_000).toISOString();
  const counts = { jiraDescriptionWrites: 0, jiraUploads: 0, jiraComments: 0, freshDescriptionWrites: 0, freshUploads: 0, freshNotes: 0 };
  /** Every description written to Jira (ADF or HTML as sent), and every URL the downloader let through to the network. */
  const jiraDescriptions: any[] = [];
  const requested: string[] = [];
  const conversations: any[] = [];

  const issue: any = { id: '20630', key: JIRA_KEY, fields: { project: { key: 'FS' }, issuetype: { name: 'Task' }, summary: 'Image marker',
    description: sourceDescription(), status: status('Open'), priority: { name: 'Medium' }, assignee: null, labels: [],
    attachment: [{ id: JIRA_ATTACHMENT, filename: 'X.png', size: JIRA_PNG.length, content: `https://test.atlassian.net/rest/api/3/attachment/content/${JIRA_ATTACHMENT}` }],
    updated: stamp() } };
  let ticket: any = null;

  const jiraClient: any = {
    createIssue: async () => { throw new Error('no Jira issue is created in this scenario'); },
    findCreationMarker: async () => [],
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, name: string) => {
      if (issue.fields.status.name !== name) { issue.fields.status = status(name); issue.fields.updated = stamp(); }
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      Object.assign(issue.fields, structuredClone(fields));
      if (description !== undefined) {
        counts.jiraDescriptionWrites++;
        jiraDescriptions.push(structuredClone(description));
        issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
      }
      issue.fields.updated = stamp();
    },
    addAttachment: async (_key: string, filename: string, bytes: Buffer) => {
      counts.jiraUploads++;
      const id = String(10600 + counts.jiraUploads);
      const attachment = { id, filename, size: bytes.length, content: `https://test.atlassian.net/rest/api/3/attachment/content/${id}` };
      issue.fields.attachment.push(attachment);
      issue.fields.updated = stamp();
      return [attachment];
    },
    getAttachmentMediaId: async (id: string) => mediaUuid(String(id)),
    downloadAttachment: async () => JIRA_PNG,
    matchesIssueJql: async () => true,
    getComments: async () => [],
    addComment: async () => { counts.jiraComments++; return { id: '9000' }; }
  };
  const freshClient: any = {
    createTicket: async (p: any) => {
      ticket = { id: TICKET_ID, subject: p.subject, description: storedHtml(platform, String(p.description ?? '')), description_text: '', status: p.status ?? 2,
        priority: p.priority ?? 2, responder_id: null, type: 'Incident', tags: [], custom_fields: {}, updated_at: stamp(), attachments: [] };
      return structuredClone(ticket);
    },
    getUpdatedTickets: async () => ticket ? [structuredClone(ticket)] : [],
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      const { responderId, customFields, description, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest));
      if (description !== undefined) { counts.freshDescriptionWrites++; ticket.description = storedHtml(platform, String(description)); }
      if (responderId !== undefined) ticket.responder_id = responderId;
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...customFields };
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    },
    // The real download policy decides (§6); an accepted URL is answered by a fake network, a rejected one never reaches it.
    downloadAttachment: async (url: string, opts?: { allowCredentialed?: boolean }) => downloadAttachment({
      url, baseUrl: origin, provider: 'fresh', freshPlatform: platform, authorization: 'Basic secret', allowCredentialed: opts?.allowCredentialed,
      dependencies: {
        resolve: async () => [{ address: '93.184.216.34', family: 4 as const }],
        request: async (target: URL) => { requested.push(target.hostname + target.pathname); return { status: 200, headers: {}, body: JIRA_PNG }; }
      } as never
    }),
    getAttachmentPageUrl: (id: number) => `${origin}/helpdesk/attachments/${id}`,
    getTicketUrl: (id: number) => `${origin}/a/tickets/${id}`,
    getConversations: async () => structuredClone(conversations),
    addNote: async () => { counts.freshNotes++; return { id: 8000 }; },
    // A private note whose attachment is served from the regional attachment host; it never appears in ticket.attachments.
    addAttachmentAsNote: async (_id: number, filename: string, _bytes: Buffer, body: string) => {
      counts.freshUploads++;
      const attachmentId = NOTE_ATTACHMENT[platform] + counts.freshUploads - 1;
      const note = { id: 8100 + counts.freshUploads, body, private: true, user_id: 77, attachments: [{ id: attachmentId, name: filename.replaceAll(' ', '_'),
        content_type: 'image/png', size: JIRA_PNG.length,
        attachment_url: `https://test.attachments-euc.${platform}.com/data/helpdesk/attachments/production/${attachmentId}/original/${filename}?X-Amz-Signature=abc` }] };
      conversations.push(note);
      ticket.updated_at = stamp();
      return { conversation: structuredClone(note) };
    }
  };

  const engine: any = new SyncEngine(db, alertService);
  engine.getClients = (integrationId: string) => integrationId === 'rule' ? { jiraClient, freshClient, ...ids } : null;
  const worker: any = new QueueWorker(db, engine, alertService);
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService, syncEngine: engine });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const drain = async () => { for (let guard = 0; guard < 50 && await worker.processNext(); guard++); };
  const push = async (payload: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'rule', ...payload }, maxAttempts: 5 });
    await drain();
    return db.getQueueJob(id)!;
  };
  const pollJira = () => push({ direction: 'JIRA_TO_FRESH', jiraKey: JIRA_KEY });
  const pollFresh = () => push({ direction: 'FRESH_TO_JIRA', freshTicketId: TICKET_ID });
  const link = () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, JIRA_KEY);
  const setRule = (over: Record<string, unknown>) => db.saveIntegration({ ...db.getIntegration('rule')!, ...over });
  const lastLogRowid = () => Number((raw.prepare('SELECT COALESCE(MAX(rowid), 0) AS id FROM sync_logs').get() as any).id);
  const logsSince = (rowid: number) => raw.prepare('SELECT status, action, message, payload, trigger_source AS source FROM sync_logs WHERE rowid > ? ORDER BY rowid')
    .all(rowid) as any[];
  /** POST /api/integrations/rule/links/:linkId/resync with direction FRESH_TO_JIRA (JFSHD-104), then the RESYNC_LINK job. */
  const resyncLinkFromFresh = async () => {
    const response = await app.inject({ method: 'POST', url: `/api/integrations/rule/links/${link()!.id}/resync`, headers: admin,
      payload: { direction: 'FRESH_TO_JIRA' } });
    assert.equal(response.statusCode, 202, response.body);
    await drain();
    assert.equal(db.getQueueJob(response.json().jobId)?.status, 'COMPLETED', 'the resync job completed');
  };
  /** POST /api/integrations/rule/resync under FRESH_WINS: every link runs Freshworks -> Jira, forced. */
  const resyncRule = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/resync', headers: admin });
    assert.equal(response.statusCode, 202, response.body);
    await drain();
  };
  const preview = async (body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/preview', headers: admin, payload: body });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const registry = () => raw.prepare('SELECT jira_attachment_id AS jira, fresh_attachment_id AS fresh, file_name AS name, file_hash AS hash FROM synced_attachments WHERE sync_link_id = ?')
    .all(link()!.id) as any[];

  return { db, ids, counts, jiraDescriptions, requested, conversations, origin, drain, pollJira, pollFresh, link, setRule, lastLogRowid, logsSince,
    resyncLinkFromFresh, resyncRule, preview, registry, issue: () => issue, ticket: () => ticket };
}

type World = Awaited<ReturnType<typeof world>>;

/** Jira-origin creation through the poller; the description image is embedded in Freshworks. Returns the stored description. */
async function createdPair(w: World, platform: Platform): Promise<string> {
  assert.equal((await w.pollJira()).status, 'COMPLETED');
  await w.drain();
  assert.ok(w.link(), 'the creation saved the pair');
  assert.equal(w.counts.freshUploads, 1, 'precondition: the Jira image was uploaded to Freshworks once');
  const stored = String(w.ticket().description);
  const imgTag = `<img src="${w.origin}/helpdesk/attachments/${NOTE_ATTACHMENT[platform]}" alt="X.png">`;
  const expected = platform === 'freshdesk' ? `<div>marker</div>\n<div>${imgTag}</div>` : `<p>marker</p><p>${imgTag}</p>`;
  assert.equal(stored, expected, 'precondition: Freshworks holds the description as stored live (page URL, no data-id)');
  return stored;
}

/** Runs `step` and returns the count deltas plus the Jira descriptions written meanwhile. */
async function measure(w: World, step: () => Promise<unknown>) {
  const before = { ...w.counts, requests: w.requested.length, conversations: w.conversations.length, jiraAttachments: w.issue().fields.attachment.length };
  const written = w.jiraDescriptions.length;
  const logFrom = w.lastLogRowid();
  await step();
  const after = { ...w.counts, requests: w.requested.length, conversations: w.conversations.length, jiraAttachments: w.issue().fields.attachment.length };
  const delta = Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - (before as any)[key]])) as typeof after;
  const updatedFields = w.logsSince(logFrom).flatMap(log => {
    try { return JSON.parse(log.payload ?? 'null')?.updatedFields ?? []; } catch { return []; }
  });
  return { ...delta, updatedFields, written: w.jiraDescriptions.slice(written).map(doc => typeof doc === 'string' ? doc : adfToHtml(doc)) };
}

/** Nothing written to either description, nothing uploaded, downloaded, commented or attached on either side. */
function assertQuiet(result: Awaited<ReturnType<typeof measure>>, context: string) {
  const { written, updatedFields, ...numbers } = result;
  assert.deepEqual(numbers, Object.fromEntries(Object.keys(numbers).map(key => [key, 0])),
    `${context}: Jira description written: ${JSON.stringify(written)}`);
  assert.ok(!updatedFields.includes('description'), `${context}: description is not in updatedFields: ${JSON.stringify(updatedFields)}`);
}

/** Freshworks poll, Jira poll, Freshworks poll: no echo. */
async function assertNoEcho(w: World, context: string) {
  const result = await measure(w, async () => {
    for (const poll of [w.pollFresh, w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
  });
  assertQuiet(result, `${context}, echo polls`);
}

/** The Jira description holds the source media node of attachment 10493, and no image became text. */
function assertSourceMedia(w: World, context: string) {
  const doc = w.issue().fields.description;
  const json = JSON.stringify(doc);
  assert.ok(json.includes(`"id":"${mediaUuid(JIRA_ATTACHMENT)}"`), `${context}: the media node of attachment ${JIRA_ATTACHMENT} is kept: ${adfToHtml(doc)}`);
  // adfToText/adfToHtml render a media node as `[Image: …]` too, so only real text nodes are checked.
  const texts: string[] = [];
  const visit = (node: any): void => {
    if (node?.type === 'text') texts.push(String(node.text ?? ''));
    for (const child of Array.isArray(node?.content) ? node.content : []) visit(child);
  };
  visit(doc);
  assert.ok(!texts.some(text => /\[Image omitted\]|\[Image: /.test(text)), `${context}: no image became text: ${JSON.stringify(texts)}`);
}

async function previewDescription(w: World) {
  const field = (await w.preview({ freshTicketId: TICKET_ID })).fields.find((item: any) => item.field === 'description');
  assert.ok(field, 'the preview lists the description');
  return field;
}

// --- The live scenario: registry and stored shape after the Jira -> Freshworks transfer ---

for (const platform of ['freshdesk', 'freshservice'] as const) {
  test(`Jira-origin pair: the transfer records the registry row that ties the Freshworks tag to Jira ${JIRA_ATTACHMENT} (${platform})`, async t => {
    const w = await world(t, { platform });
    await createdPair(w, platform);
    const rows = w.registry();
    assert.equal(rows.length, 1, `one registry row: ${JSON.stringify(rows)}`);
    assert.equal(String(rows[0].jira), JIRA_ATTACHMENT);
    assert.equal(Number(rows[0].fresh), NOTE_ATTACHMENT[platform]);
    assert.equal(w.ticket().attachments.length, 0, 'the note attachment is not a ticket attachment');
  });

  // (b) an ordinary Freshworks poll (and the polls after it) right after the creation stays quiet.
  test(`Jira-origin pair: ordinary polls after the creation write nothing (${platform})`, async t => {
    const w = await world(t, { platform });
    await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    assertSourceMedia(w, 'after the polls');
  });

  for (const images of ['on', 'off'] as const) {
    // (a) / (d) two forced Freshworks -> Jira resyncs of the pair with no Freshworks change.
    test(`Jira-origin pair: two forced Freshworks -> Jira resyncs of the pair write nothing (${platform}, syncInlineImages ${images})`, async t => {
      const w = await world(t, { platform });
      const stored = await createdPair(w, platform);
      await assertNoEcho(w, 'after the creation');
      if (images === 'off') w.setRule({ syncInlineImages: false });
      const jira = JSON.stringify(w.issue().fields.description);
      for (const round of [1, 2]) {
        assertQuiet(await measure(w, () => w.resyncLinkFromFresh()), `resync ${round}`);
        assert.equal(JSON.stringify(w.issue().fields.description), jira, `resync ${round}: the Jira description is unchanged`);
        assert.equal(String(w.ticket().description), stored, `resync ${round}: the Freshworks description is unchanged`);
        await assertNoEcho(w, `after resync ${round}`);
      }
      assertSourceMedia(w, 'after the resyncs');
    });

    // §10: the rule preview from Freshworks must agree with the forced run (no description change).
    test(`Jira-origin pair: the rule preview from Freshworks proposes no description change (${platform}, syncInlineImages ${images})`, async t => {
      const w = await world(t, { platform });
      await createdPair(w, platform);
      if (images === 'off') w.setRule({ syncInlineImages: false });
      const description = await previewDescription(w);
      assert.equal(description.changes, false, `preview proposes ${JSON.stringify(description.proposed)} over ${JSON.stringify(description.current)}`);
    });

    test(`Jira-origin pair under FRESH_WINS: two rule resyncs write nothing (${platform}, syncInlineImages ${images})`, async t => {
      const w = await world(t, { platform, over: { conflictResolution: 'FRESH_WINS' } });
      await createdPair(w, platform);
      if (images === 'off') w.setRule({ syncInlineImages: false });
      const jira = JSON.stringify(w.issue().fields.description);
      for (const round of [1, 2]) {
        assertQuiet(await measure(w, () => w.resyncRule()), `rule resync ${round}`);
        assert.equal(JSON.stringify(w.issue().fields.description), jira, `rule resync ${round}: the Jira description is unchanged`);
      }
    });
  }

  // (c) a genuine Freshworks edit next to the image reaches Jira and keeps the source media node.
  test(`Jira-origin pair: a Freshworks text edit next to the image is written to Jira and keeps the source media node (${platform}, syncInlineImages on)`, async t => {
    const w = await world(t, { platform });
    const stored = await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    const edited = stored.replace('marker', 'marker edited in Freshworks');
    Object.assign(w.ticket(), { description: edited, updated_at: '2026-12-06T12:00:00.000Z' });
    const description = await previewDescription(w);
    assert.equal(description.changes, true, 'the preview shows the Freshworks edit');
    const result = await measure(w, w.pollFresh);
    assert.equal(result.jiraDescriptionWrites, 1, 'the edit is written once');
    assert.ok(result.updatedFields.includes('description'), `description is in updatedFields: ${JSON.stringify(result.updatedFields)}`);
    assert.deepEqual({ jiraUploads: result.jiraUploads, freshUploads: result.freshUploads, requests: result.requests, jiraAttachments: result.jiraAttachments },
      { jiraUploads: 0, freshUploads: 0, requests: 0, jiraAttachments: 0 }, `nothing uploaded or downloaded: ${JSON.stringify(result.written)}`);
    assert.match(adfToText(w.issue().fields.description), /marker edited in Freshworks/);
    assertSourceMedia(w, 'after the edit');
    assert.equal(String(w.ticket().description), edited, 'Freshworks keeps its tag');
    await assertNoEcho(w, 'after the edit');
    assert.equal((await previewDescription(w)).changes, false, 'the preview is quiet after the edit');
  });

  // (c, §4) the tie never brings back a copy the Jira description no longer shows: the visibility guard of
  // buildJiraDescriptionAdf embeds a placeholder only for an attachment the current Jira description shows.
  test(`Jira-origin pair: a Freshworks edit after the image was removed in Jira does not embed the copy again (${platform}, syncInlineImages on)`, async t => {
    const w = await world(t, { platform });
    const stored = await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    // Jira drops the image (the attachment stays on the issue) before a Freshworks edit reaches it.
    w.issue().fields.description = descriptionToAdf('<p>marker</p>');
    const edited = stored.replace('marker', 'marker edited in Freshworks');
    Object.assign(w.ticket(), { description: edited, updated_at: '2026-12-07T12:00:00.000Z' });
    const result = await measure(w, w.pollFresh);
    assert.equal(result.jiraDescriptionWrites, 1, 'the edit is written once');
    assert.equal(result.jiraUploads + result.freshUploads + result.requests + result.jiraAttachments, 0, 'nothing uploaded or downloaded');
    const doc = w.issue().fields.description;
    assert.ok(!JSON.stringify(doc).includes(mediaUuid(JIRA_ATTACHMENT)), `the copy is not embedded again: ${adfToHtml(doc)}`);
    const text = adfToText(doc);
    assert.match(text, /marker edited in Freshworks/);
    assert.match(text, /\[Image: X\.png\]/, 'the image is written as its placeholder text');
    assert.doesNotMatch(text, /\[Image omitted\]/);
  });

  // (d) JFSHD-146: with images off a genuine Freshworks edit transfers nothing, but the image the registry ties to the
  // source attachment stays its media node (it was written as `[Image: X.png]` text before, the JFSHD-104 remainder).
  test(`Jira-origin pair: with images off a Freshworks text edit next to the image is written once and keeps the source media node (${platform})`, async t => {
    const w = await world(t, { platform });
    const stored = await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    w.setRule({ syncInlineImages: false });
    const edited = stored.replace('marker', 'marker edited in Freshworks');
    Object.assign(w.ticket(), { description: edited, updated_at: '2026-12-06T12:00:00.000Z' });
    assert.equal((await previewDescription(w)).changes, true, 'the preview shows the Freshworks edit');
    const result = await measure(w, w.pollFresh);
    assert.equal(result.jiraDescriptionWrites, 1, 'the edit is written once');
    assert.ok(result.updatedFields.includes('description'), `description is in updatedFields: ${JSON.stringify(result.updatedFields)}`);
    assert.deepEqual({ jiraUploads: result.jiraUploads, freshUploads: result.freshUploads, requests: result.requests, jiraAttachments: result.jiraAttachments },
      { jiraUploads: 0, freshUploads: 0, requests: 0, jiraAttachments: 0 }, `nothing uploaded or downloaded: ${JSON.stringify(result.written)}`);
    assert.match(adfToText(w.issue().fields.description), /marker edited in Freshworks/);
    assertSourceMedia(w, 'after the edit');
    assert.equal(String(w.ticket().description), edited, 'Freshworks keeps its tag');
    await assertNoEcho(w, 'after the edit');
    assert.equal((await previewDescription(w)).changes, false, 'the preview is quiet after the edit');
    for (const round of [1, 2]) {
      const jira = JSON.stringify(w.issue().fields.description);
      assertQuiet(await measure(w, () => w.resyncLinkFromFresh()), `forced resync ${round} after the edit`);
      assert.equal(JSON.stringify(w.issue().fields.description), jira, `forced resync ${round}: the Jira description is unchanged`);
    }
  });

  // (d, §4) images off never brings back a copy the Jira description no longer shows: it becomes the copy's placeholder text.
  test(`Jira-origin pair: with images off a Freshworks edit after the image was removed in Jira does not embed the copy again (${platform})`, async t => {
    const w = await world(t, { platform });
    const stored = await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    w.setRule({ syncInlineImages: false });
    w.issue().fields.description = descriptionToAdf('<p>marker</p>');
    const edited = stored.replace('marker', 'marker edited in Freshworks');
    Object.assign(w.ticket(), { description: edited, updated_at: '2026-12-07T12:00:00.000Z' });
    const result = await measure(w, w.pollFresh);
    assert.equal(result.jiraDescriptionWrites, 1, 'the edit is written once');
    assert.equal(result.jiraUploads + result.freshUploads + result.requests + result.jiraAttachments, 0, 'nothing uploaded or downloaded');
    const doc = w.issue().fields.description;
    assert.ok(!JSON.stringify(doc).includes(mediaUuid(JIRA_ATTACHMENT)), `the copy is not embedded again: ${adfToHtml(doc)}`);
    const text = adfToText(doc);
    assert.match(text, /marker edited in Freshworks/);
    assert.match(text, /\[Image: X\.png\]/, 'the image is written as its placeholder text');
  });

  // (d) an image the registry does not tie (a new image added in Freshworks) is still written as text with images off.
  test(`Jira-origin pair: with images off a Freshworks edit that adds an untied image keeps the source media node and writes the new one as text (${platform})`, async t => {
    const w = await world(t, { platform });
    const stored = await createdPair(w, platform);
    await assertNoEcho(w, 'after the creation');
    w.setRule({ syncInlineImages: false });
    const edited = `${stored}<p>new <img src="https://images.example.invalid/new.png" alt="new-image"></p>`;
    Object.assign(w.ticket(), { description: edited, updated_at: '2026-12-06T12:00:00.000Z' });
    const result = await measure(w, w.pollFresh);
    assert.equal(result.jiraDescriptionWrites, 1, 'the edit is written once');
    assert.equal(result.jiraUploads + result.freshUploads + result.requests + result.jiraAttachments, 0, 'nothing uploaded or downloaded');
    const doc = w.issue().fields.description;
    assert.ok(JSON.stringify(doc).includes(`"id":"${mediaUuid(JIRA_ATTACHMENT)}"`), `the source media node is kept: ${adfToHtml(doc)}`);
    assert.match(adfToText(doc), /\[Image: new-image\]/, 'the untied image is written as text');
  });
}

// registryTiedCopy ties a tag only through a registry row of its verified Freshworks id whose Jira copy is the one
// attachment of the issue with that filename; a key recorded at a transfer, an ambiguous filename or another copy do not.
test('registryTiedCopy ties only a verified Freshworks id to the one Jira attachment that is the copy of its registry row', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  saveConnectedIntegration(db, rule());
  const link: any = { id: 'tie-link', integrationId: rule().id, jiraIssueId: '1', jiraIssueKey: 'FS-1', freshTicketId: 5, lastSyncedAt: '2026-12-06T00:00:00.000Z' };
  db.saveSyncLink(link);
  db.recordSyncedAttachment(link.id, '10493', 900, 'X.png', 10, 'inline:sha:x');
  db.recordSyncedAttachment(link.id, '10494', null, 'Y.png', 10, 'inline:sha:y');
  const issue = (attachment: Array<{ id: string; filename: string }>) => ({ key: 'FS-1', fields: { attachment } }) as any;
  const tag = (src: string, extra: Record<string, string> = {}) => ({ src, alt: 'whatever', ...extra });
  const page = 'https://test.freshdesk.com/helpdesk/attachments/900';
  const one = registryTiedCopy(db, link, issue([{ id: '10493', filename: 'X.png' }, { id: '10494', filename: 'Y.png' }]), { attachments: [] });
  assert.equal(one(tag(page)), 'X.png', 'the page URL id ties');
  assert.equal(one(tag('https://elsewhere.invalid/x.png', { 'data-id': '900' })), 'X.png', 'a data-id ties');
  assert.equal(one(tag('https://test.freshdesk.com/helpdesk/attachments/901')), undefined, 'an id without a registry row');
  // A row without a Freshworks id never ties, even through a key recorded at the transfer.
  const keyed = { ...link, metadata: { transferredDescriptionImages: [['some-key', 'Y.png', '10494']] } };
  assert.equal(registryTiedCopy(db, keyed, issue([{ id: '10494', filename: 'Y.png' }]), { attachments: [] })(tag('https://x.invalid/y.png')), undefined);
  // Two attachments with the copy's filename, or the copy gone from the issue, tie nothing.
  assert.equal(registryTiedCopy(db, link, issue([{ id: '10493', filename: 'X.png' }, { id: '10500', filename: 'X.png' }]), { attachments: [] })(tag(page)), undefined);
  assert.equal(registryTiedCopy(db, link, issue([{ id: '10500', filename: 'X.png' }]), { attachments: [] })(tag(page)), undefined);
});
