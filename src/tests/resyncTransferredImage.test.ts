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
import { adfToHtml, adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import { freshDescriptionToWrite } from '../services/sync/descriptionImageSync.js';
import { InlineImageService, transferredDescriptionImages } from '../services/sync/inlineImageService.js';
import {
  descriptionAsWrittenToJira, embedInlineMedia, imagesAsPlaceholders, omittedImageKey, omittedImagesAsPlaceholders, restoreTransferredImages
} from '../services/sync/inlineMediaEmbedding.js';
import type { FreshConfig, TransferredDescriptionImage } from '../types/index.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/**
 * JFSHD-103: once a Freshworks description image has been transferred to Jira as a media node, a forced Resync from
 * Jira (RESYNC_LINK, forceFieldSync) with no Jira change must not write the Freshworks description or upload anything.
 * Real database, API routes, SyncEngine, QueueWorker and processFreshHtmlImagesForJira; only the provider clients are
 * fakes. Harness style copied from descriptionPlaceholderEcho.test.ts.
 */

type Platform = FreshConfig['platform'];
/** alt: alt text and data-id; plain: data-id, no alt; alt-src: alt, no data-id (matched by URL); bare: neither. */
type ImageKind = 'alt' | 'plain' | 'alt-src' | 'bare';

const TOKEN = 'resync-transferred-image-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
const JIRA_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x03]);
/** Bytes of a second Freshworks image (attachment 43), so the content hash does not take it for the first. */
const SECOND_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x04]);
const mediaUuid = (attachmentId: string) => `33333333-3333-4333-8333-${attachmentId.padStart(12, '0')}`;
const status = (name: string) => ({ name, id: name === 'Done' ? '3' : '1', statusCategory: { key: name === 'Done' ? 'done' : 'new' } });
const imageSrc = (platform: Platform) => `https://test.${platform}.com/helpdesk/attachments/42`;

/** Freshworks description HTML with one inline image; Freshdesk serialises paragraphs as divs. */
function ticketHtml(platform: Platform, kind: ImageKind): string {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const b = (inner: string) => `<${block}>${inner}</${block}>`;
  const src = imageSrc(platform);
  const img = {
    alt: `<img src="${src}" data-id="42" alt="error screen.png">`,
    plain: `<img src="${src}" data-id="42">`,
    'alt-src': `<img src="${src}" alt="error screen.png">`,
    bare: `<img src="${src}">`
  }[kind];
  return `${b('The app shows:')}${b(img)}${b('Please help.')}`;
}

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Waiting for customer', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false, syncAttachments: false,
    syncInlineImages: true, pairingCommentEnabled: false, workingOnWeekends: true, ...over };
}

/** Jira Cloud may rewrite media nodes on save (drop alt, add width); see docs/project-pitfalls.md §1. */
function rewriteMedia(doc: any): any {
  const visit = (node: any) => {
    if (node?.type === 'media' && node.attrs) { delete node.attrs.alt; node.attrs.width = 640; }
    for (const child of Array.isArray(node?.content) ? node.content : []) visit(child);
  };
  visit(doc);
  return doc;
}

interface WorldOptions {
  platform?: Platform;
  /** Freshworks-origin description; omitted for a Jira-origin pair. */
  html?: string;
  /** Provider attachment metadata of the ticket; defaults to the inline image's attachment 42. */
  attachments?: any[];
  over?: Record<string, unknown>;
  jiraDropsMediaAlt?: boolean;
  /** The pair starts as a Jira issue whose description holds a native Jira image. */
  jiraOrigin?: boolean;
  /** Description of the Jira-origin issue; defaults to a paragraph and the media node of attachment 801. */
  jiraDescription?: any;
  /** The first N Freshworks downloads fail with a network error (the creation's image transfer is retried). */
  failFreshDownloads?: number;
  /** The first N Jira status transitions fail with a network error (the creation's initial status is retried). */
  failTransitions?: number;
}

async function world(t: TestContext, options: WorldOptions) {
  const platform = options.platform ?? 'freshservice';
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

  let clock = Date.parse('2026-11-28T09:00:00.000Z');
  const stamp = () => new Date(clock += 60_000).toISOString();
  const counts = { jiraDescriptionWrites: 0, jiraUploads: 0, freshDescriptionWrites: 0, freshUploads: 0, freshDownloads: 0 };
  /** Every description HTML written to Freshworks, in order (field updates and image embedding alike). */
  const freshDescriptions: string[] = [];
  const conversations: any[] = [];
  const stored = (doc: any) => options.jiraDropsMediaAlt ? rewriteMedia(doc) : doc;
  let failFreshDownloads = options.failFreshDownloads ?? 0;
  let failTransitions = options.failTransitions ?? 0;

  let issue: any = options.jiraOrigin ? { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Login fails',
    description: options.jiraDescription ?? { type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Screen from Jira:' }] },
      { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: mediaUuid('801'), collection: '', alt: 'screenshot.png' } }] }
    ] },
    status: status('Open'), priority: { name: 'Medium' }, assignee: null, labels: [],
    attachment: [{ id: '801', filename: 'screenshot.png', size: JIRA_PNG.length, content: 'https://test.atlassian.net/attachments/801' }], updated: stamp() } } : null;
  let ticket: any = options.jiraOrigin ? null : { id: 7, subject: 'Login fails', description: options.html, description_text: '', status: 3, priority: 2,
    responder_id: 66, type: 'Incident', tags: [], custom_fields: {}, updated_at: stamp(),
    attachments: options.attachments ?? [{ id: 42, name: 'error_screen.png', content_type: 'image/png', size: PNG.length, attachment_url: imageSrc(platform) }] };

  const jiraClient: any = {
    createIssue: async (p: any) => {
      issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: p.summary,
        description: stored(descriptionToAdf(p.description)), status: status('Open'), priority: { name: p.priorityName ?? 'Medium' }, assignee: null,
        labels: [], attachment: [], updated: stamp() } };
      return { id: issue.id, key: issue.key };
    },
    findCreationMarker: async (marker: string) => issue && adfToText(issue.fields.description).includes(marker) ? [{ id: issue.id, key: issue.key }] : [],
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, name: string) => {
      if (failTransitions > 0) { failTransitions--; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
      if (issue.fields.status.name !== name) { issue.fields.status = status(name); issue.fields.updated = stamp(); }
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      Object.assign(issue.fields, structuredClone(fields));
      if (description !== undefined || fields?.description !== undefined) counts.jiraDescriptionWrites++;
      if (fields?.description !== undefined) issue.fields.description = stored(structuredClone(fields.description));
      if (description !== undefined) {
        issue.fields.description = stored(typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description));
      }
      issue.fields.updated = stamp();
    },
    addAttachment: async (_key: string, filename: string, bytes: Buffer) => {
      counts.jiraUploads++;
      const id = String(900 + counts.jiraUploads);
      const attachment = { id, filename, size: bytes.length, content: `https://test.atlassian.net/attachments/${id}` };
      issue.fields.attachment.push(attachment);
      issue.fields.updated = stamp();
      return [attachment];
    },
    getAttachmentMediaId: async (id: string) => mediaUuid(String(id)),
    downloadAttachment: async (url: string) => /\/(?:801|950)$/.test(url) ? JIRA_PNG : PNG,
    matchesIssueJql: async () => true,
    getComments: async () => [],
    addComment: async () => ({ id: '9000' })
  };
  const freshClient: any = {
    createTicket: async (p: any) => {
      ticket = { id: 7, subject: p.subject, description: p.description, description_text: '', status: p.status ?? 2, priority: p.priority ?? 2,
        responder_id: null, type: 'Incident', tags: [], custom_fields: {}, updated_at: stamp(), attachments: [] };
      return structuredClone(ticket);
    },
    getUpdatedTickets: async () => ticket ? [structuredClone(ticket)] : [],
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      if (payload.description !== undefined) { counts.freshDescriptionWrites++; freshDescriptions.push(String(payload.description)); }
      const { responderId, customFields, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest));
      if (responderId !== undefined) ticket.responder_id = responderId;
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...customFields };
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    },
    downloadAttachment: async (url: string) => {
      if (!url.startsWith(`https://test.${platform}.com/`)) throw new Error('Attachment host rejected');
      if (failFreshDownloads > 0) { failFreshDownloads--; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
      counts.freshDownloads++;
      return /\/43$|token=second/.test(url) ? SECOND_PNG : PNG;
    },
    getAttachmentPageUrl: (id: number) => `https://test.${platform}.com/helpdesk/attachments/${id}`,
    getTicketUrl: (id: number) => `https://test.${platform}.com/a/tickets/${id}`,
    getConversations: async () => structuredClone(conversations),
    addNote: async () => ({ id: 8000 }),
    addAttachmentAsNote: async (_id: number, filename: string, _bytes: Buffer, body: string) => {
      counts.freshUploads++;
      const note = { id: 8100 + counts.freshUploads, body, private: true, user_id: 77,
        attachments: [{ id: 500 + counts.freshUploads, name: filename.replaceAll(' ', '_') }] };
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
  /** Makes the retries the worker scheduled for later due now and runs them. */
  const runRetries = async () => {
    raw.prepare("UPDATE queue_jobs SET scheduled_at = datetime('now', '-1 minute') WHERE status = 'PENDING'").run();
    await drain();
  };
  const push = async (payload: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId: 'rule', ...payload }, maxAttempts: 5 });
    await drain();
    return db.getQueueJob(id)!;
  };
  const pollJira = () => push({ direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  const pollFresh = () => push({ direction: 'FRESH_TO_JIRA', freshTicketId: 7 });
  const manual = async (body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload: { integrationId: 'rule', ...body } });
    assert.equal(response.statusCode, 200, response.body);
    await drain();
    return db.getQueueJob(response.json().jobId)!;
  };
  const lastLogRowid = () => Number((raw.prepare('SELECT COALESCE(MAX(rowid), 0) AS id FROM sync_logs').get() as any).id);
  const logsSince = (rowid: number) => raw.prepare('SELECT status, message, trigger_source AS source FROM sync_logs WHERE rowid > ? ORDER BY rowid').all(rowid) as any[];
  /** A Jira user edits the issue: `edit` changes its fields, the updated time moves on. */
  const editJira = (edit: (fields: any) => void) => { edit(issue.fields); issue.fields.updated = stamp(); };
  /**
   * POST /api/integrations/rule/resync, then lets the worker run the RESYNC_LINK job. Under LAST_WINS a Jira label
   * edit (not mapped) first makes Jira the newer side, so the forced run goes Jira -> Freshworks; the test checks it did.
   */
  const resyncFromJira = async (options: { touchJira?: boolean } = {}) => {
    if (options.touchJira !== false) editJira(fields => { fields.labels = [...fields.labels, `touch-${fields.labels.length}`]; });
    const before = lastLogRowid();
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/resync', headers: admin });
    assert.equal(response.statusCode, 202, response.body);
    await drain();
    const logs = logsSince(before);
    assert.ok(logs.some(log => log.source === 'MANUAL' && /Freshworks ticket #7 from Jira P-1|No field changes for Freshworks ticket #7/.test(log.message)),
      `the Resync ran Jira -> Freshworks: ${JSON.stringify(logs)}`);
    return logs;
  };
  /** The same Resync while Freshworks is the newer side (a tag change), so the forced run goes Freshworks -> Jira. */
  const resyncFromFresh = async () => {
    Object.assign(ticket, { tags: [...ticket.tags, `touch-${ticket.tags.length}`], updated_at: stamp() });
    const before = lastLogRowid();
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/resync', headers: admin });
    assert.equal(response.statusCode, 202, response.body);
    await drain();
    const logs = logsSince(before);
    assert.ok(logs.some(log => log.source === 'MANUAL' && /Jira issue P-1 from Freshworks ticket #7|No field changes for Jira issue P-1/.test(log.message)),
      `the Resync ran Freshworks -> Jira: ${JSON.stringify(logs)}`);
    return logs;
  };
  const preview = async (body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/preview', headers: admin, payload: body });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const link = () => db.getSyncLinkByFreshId(ids.freshConnectionId, 7);
  const setRule = (over: Record<string, unknown>) => db.saveIntegration({ ...db.getIntegration('rule')!, ...over });
  /** The pair as a transfer before the JFSHD-103 fix left it: no recorded image list. */
  const forgetRecordedImages = () => {
    const current = link()!;
    db.saveSyncLink({ ...current, metadata: { ...current.metadata, transferredDescriptionImages: undefined } });
    assert.equal(link()!.metadata?.transferredDescriptionImages, undefined, 'precondition: no recorded image list');
  };
  /** The pair as a transfer before JFSHD-105 recorded it: key and Jira filename, without the copy's Jira attachment id. */
  const recordImagesWithoutJiraIds = () => {
    const current = link()!;
    const recorded = current.metadata?.transferredDescriptionImages;
    assert.ok(recorded?.length && recorded.every(entry => entry.length === 3), `precondition: the transfer recorded the Jira ids: ${JSON.stringify(recorded)}`);
    db.saveSyncLink({ ...current, metadata: { ...current.metadata, transferredDescriptionImages: recorded.map(([key, name]) => [key, name]) } });
  };

  /** Recovered Freshworks -> Jira creation without a snapshot: the pair is in review (copied from descriptionPlaceholderEcho). */
  const reviewPair = async () => {
    const intent = db.beginCreationIntent('FRESH_TO_JIRA', '7', 'rule', ids.freshConnectionId);
    issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: ticket.subject,
      description: descriptionToAdf(`${ticket.description}<p>${intent.marker}</p>`), status: status('Open'), priority: { name: 'Medium' },
      assignee: null, labels: [], attachment: [], updated: stamp() } };
    db.setCreationIntentResult('FRESH_TO_JIRA', '7', { id: '1001', key: 'P-1' }, ids.freshConnectionId);
    assert.equal((await pollFresh()).status, 'COMPLETED');
    await drain();
    assert.equal(link()?.metadata?.creationRecoveryNeedsReview, true, 'the pair is in review');
  };

  return { db, ids, engine, counts, freshDescriptions, conversations, drain, runRetries, pollJira, pollFresh, manual, resyncFromJira, resyncFromFresh,
    preview, link, setRule, forgetRecordedImages, recordImagesWithoutJiraIds, editJira, reviewPair, issue: () => issue, ticket: () => ticket };
}

type World = Awaited<ReturnType<typeof world>>;

/** Runs `step` and returns what it wrote: count deltas and the Freshworks description HTML written. */
async function measure(w: World, step: () => Promise<unknown>) {
  const before = { ...w.counts };
  const written = w.freshDescriptions.length;
  await step();
  const delta = Object.fromEntries(Object.entries(w.counts).map(([key, value]) => [key, value - (before as any)[key]])) as typeof before;
  return { ...delta, descriptions: w.freshDescriptions.slice(written) };
}

/** Nothing reached Freshworks' description and nothing was uploaded in either direction. */
function assertQuiet(result: Awaited<ReturnType<typeof measure>>, context: string) {
  assert.deepEqual(
    { freshDescriptionWrites: result.freshDescriptionWrites, freshUploads: result.freshUploads, jiraUploads: result.jiraUploads, jiraDescriptionWrites: result.jiraDescriptionWrites },
    { freshDescriptionWrites: 0, freshUploads: 0, jiraUploads: 0, jiraDescriptionWrites: 0 },
    `${context}: Freshworks description written: ${JSON.stringify(result.descriptions)}`);
}

/** Freshworks poll, Jira poll, Freshworks poll: no echo. */
async function assertNoEcho(w: World, context: string) {
  const result = await measure(w, async () => {
    for (const poll of [w.pollFresh, w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
  });
  assertQuiet(result, `${context}, echo polls`);
}

/** Freshworks -> Jira creation through the poller with the image transferred, then settled by three polls. */
async function transferredPair(w: World) {
  assert.equal((await w.pollFresh()).status, 'COMPLETED');
  await w.drain();
  assert.ok(w.link(), 'the creation saved the pair');
  assert.equal(w.counts.jiraUploads, 1, 'precondition: the image was transferred at creation');
  assert.ok(JSON.stringify(w.issue().fields.description).includes('"mediaSingle"'), 'precondition: Jira holds a media node');
  assert.equal(w.counts.freshDescriptionWrites, 0, 'precondition: the creation wrote no Freshworks description');
  await assertNoEcho(w, 'after the creation');
}

/** Two forced Resyncs from Jira with no Jira description change: no Freshworks description write, no upload. */
async function assertTwoQuietResyncs(w: World, original: string, resync = () => w.resyncFromJira()) {
  for (const round of [1, 2]) {
    assertQuiet(await measure(w, resync), `Resync ${round}`);
    assert.equal(String(w.ticket().description), original, `Resync ${round}: the Freshworks description is unchanged`);
    await assertNoEcho(w, `after Resync ${round}`);
  }
}

/** Every `<img>` tag of the Freshworks description `html` is in `description` as Freshworks stored it, and no image became text. */
function assertOriginalTags(description: string, html: string) {
  for (const tag of html.match(/<img\b[^>]*>/g) ?? []) assert.ok(description.includes(tag), `the original tag ${tag} is kept: ${description}`);
  assert.doesNotMatch(description, /\[Image:/, `no image became text: ${description}`);
}

// --- Ordinary pair created Freshworks -> Jira, image transferred, two forced Resyncs from Jira ---

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const kind of ['alt', 'plain', 'alt-src', 'bare'] as const) {
    test(`ordinary pair: forced Resyncs from Jira after the image transfer write nothing (${platform}, image ${kind})`, async t => {
      const html = ticketHtml(platform, kind);
      const w = await world(t, { platform, html });
      await transferredPair(w);
      await assertTwoQuietResyncs(w, html);
    });
  }
}

test('ordinary pair under JIRA_WINS: forced Resyncs (no Jira edit at all) write nothing', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, over: { conflictResolution: 'JIRA_WINS' } });
  await transferredPair(w);
  await assertTwoQuietResyncs(w, html, () => w.resyncFromJira({ touchJira: false }));
});

test('ordinary pair, Jira drops the media alt on save: forced Resyncs write nothing', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, jiraDropsMediaAlt: true });
  await transferredPair(w);
  assert.doesNotMatch(JSON.stringify(w.issue().fields.description), /"alt"/, 'precondition: Jira stored the media node without alt');
  await assertTwoQuietResyncs(w, html);
});

for (const kind of ['alt', 'plain'] as const) {
  test(`rule preview from Jira of an ordinary pair with a transferred image agrees: the description does not change (image ${kind})`, async t => {
    const html = ticketHtml('freshservice', kind);
    const w = await world(t, { html });
    await transferredPair(w);
    const description = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
    assert.ok(description, 'the preview lists the description');
    assert.equal(description.changes, false, `preview proposes ${JSON.stringify(description.proposed)} over ${JSON.stringify(description.current)}`);
  });
}

// --- syncInlineImages switched off after the transfer ---

for (const kind of ['alt', 'plain'] as const) {
  test(`image transferred while syncInlineImages was on, then switched off: forced Resyncs keep the <img> and write nothing (image ${kind})`, async t => {
    const html = ticketHtml('freshservice', kind);
    const w = await world(t, { html });
    await transferredPair(w);
    w.setRule({ syncInlineImages: false });
    await assertTwoQuietResyncs(w, html);
  });
}

// --- Resume from Jira, image transferred by the next Freshworks poll, then Resyncs ---

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const kind of ['alt', 'plain'] as const) {
    test(`resume from Jira, image transferred by the next Freshworks poll, then forced Resyncs write nothing (${platform}, image ${kind})`, async t => {
      const html = ticketHtml(platform, kind);
      const w = await world(t, { platform, html });
      await w.reviewPair();
      assert.equal((await w.manual({ jiraKey: 'P-1', resumeCreationRecovery: true })).status, 'COMPLETED');
      assert.equal(w.link()!.metadata?.creationRecoveryNeedsReview, undefined, 'the resume finished the review');
      assert.equal(String(w.ticket().description), html, 'the resume kept the <img>');
      assert.equal((await w.pollFresh()).status, 'COMPLETED');
      assert.equal(w.counts.jiraUploads, 1, 'precondition: the Freshworks poll transferred the image');
      assert.ok(JSON.stringify(w.issue().fields.description).includes('"mediaSingle"'), 'precondition: Jira holds a media node');
      await assertNoEcho(w, 'after the transfer');
      await assertTwoQuietResyncs(w, html);
    });
  }
}

// --- No provider attachment metadata for the inline image (matched by content hash only) ---

for (const kind of ['alt', 'plain', 'alt-src'] as const) {
  test(`no provider attachment metadata: forced Resyncs write nothing and upload nothing (freshservice, image ${kind})`, async t => {
    const html = ticketHtml('freshservice', kind);
    const w = await world(t, { html, attachments: [] });
    await transferredPair(w);
    await assertTwoQuietResyncs(w, html);
  });
}

// --- Pair with provider metadata transferred before the fix (no recorded list): the registry ties the image ---

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const kind of ['alt', 'plain', 'alt-src'] as const) {
    const via = kind === 'alt-src' ? 'attachment URL' : 'data-id';
    test(`pair transferred before the fix (provider metadata, nothing recorded): forced Resyncs write nothing, tied by ${via} (${platform}, image ${kind})`, async t => {
      const html = ticketHtml(platform, kind);
      const w = await world(t, { platform, html });
      await transferredPair(w);
      w.forgetRecordedImages();
      await assertTwoQuietResyncs(w, html);
    });
  }
}

// --- Images without data-id tied through the ticket's attachment URLs (PR #90 review) ---

/**
 * Two Freshdesk inline images whose src is a ?token= URL: without the token both have the same omittedImageKey. The alt
 * text keeps buildFreshAltLookup's URL match out of play, so only the transferred tie can make them compare equal.
 */
const tokenImages = {
  html: '<div>The app shows:</div><div><img src="https://test.freshdesk.com/inline/attachment?token=first" alt="first screen.png"></div>' +
    '<div><img src="https://test.freshdesk.com/inline/attachment?token=second" alt="second screen.png"></div><div>Please help.</div>',
  attachments: [
    { id: 42, name: 'first.png', content_type: 'image/png', size: PNG.length, attachment_url: 'https://test.freshdesk.com/inline/attachment?token=first' },
    { id: 43, name: 'second.png', content_type: 'image/png', size: SECOND_PNG.length, attachment_url: 'https://test.freshdesk.com/inline/attachment?token=second' }
  ]
};

for (const variant of ['recorded image list', 'transferred before the fix'] as const) {
  for (const images of ['on', 'switched off after the transfer'] as const) {
  test(`two Freshdesk ?token= images without data-id: forced Resyncs write nothing (${variant}, syncInlineImages ${images})`, async t => {
    const w = await world(t, { platform: 'freshdesk', ...tokenImages });
    assert.equal((await w.pollFresh()).status, 'COMPLETED');
    await w.drain();
    assert.equal(w.counts.jiraUploads, 2, 'precondition: both images were transferred');
    const keys = (w.link()!.metadata?.transferredDescriptionImages ?? []).map(([key]) => key);
    assert.equal(new Set(keys).size, 1, 'precondition: the recorded keys collide, so only the attachment URLs tell the images apart');
    await assertNoEcho(w, 'after the creation');
    if (variant === 'transferred before the fix') w.forgetRecordedImages();
    if (images !== 'on') w.setRule({ syncInlineImages: false });
    await assertTwoQuietResyncs(w, tokenImages.html);
  });
  }
}

for (const images of ['on', 'switched off after the transfer'] as const) {
test(`pair transferred before the fix: an image without data-id whose CDN URL carries no attachment id is tied through the ticket attachments (syncInlineImages ${images})`, async t => {
  const src = 'https://test.freshdesk.com/helpdesk/attachments/production/42/error_screen.png?X-Amz-Signature=abc';
  const html = `<div>The app shows:</div><div><img src="${src}" alt="error screen.png"></div><div>Please help.</div>`;
  const w = await world(t, { platform: 'freshdesk', html,
    attachments: [{ id: 42, name: 'error_screen.png', content_type: 'image/png', size: PNG.length, attachment_url: src }] });
  await transferredPair(w);
  w.forgetRecordedImages();
  if (images !== 'on') w.setRule({ syncInlineImages: false });
  await assertTwoQuietResyncs(w, html);
});
}

// --- Guards ---

for (const platform of ['freshservice', 'freshdesk'] as const) {
  test(`guard: a pair created Jira -> Freshworks (native Jira image) stays quiet under forced Resyncs (${platform})`, async t => {
    const w = await world(t, { platform, jiraOrigin: true });
    assert.equal((await w.pollJira()).status, 'COMPLETED');
    await w.drain();
    assert.ok(w.link(), 'the creation saved the pair');
    assert.equal(w.counts.freshUploads, 1, 'precondition: the Jira image was uploaded to Freshworks once');
    const created = String(w.ticket().description);
    assert.match(created, /<img\b[^>]*helpdesk\/attachments\/501/, `precondition: the image is embedded: ${created}`);
    await assertNoEcho(w, 'after the creation');
    await assertTwoQuietResyncs(w, created);
  });

  // The registry ties the image embedded from Jira to its source too, so it is put back like a Freshworks image.
  test(`a pair created Jira -> Freshworks keeps its embedded image on a Jira text edit with syncInlineImages switched off (${platform})`, async t => {
    const w = await world(t, { platform, jiraOrigin: true });
    assert.equal((await w.pollJira()).status, 'COMPLETED');
    await w.drain();
    const created = String(w.ticket().description);
    assert.match(created, /<img\b[^>]*helpdesk\/attachments\/501/, `precondition: the image is embedded: ${created}`);
    await assertNoEcho(w, 'after the creation');
    w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    const description = String(w.ticket().description);
    assert.match(description, /Added in Jira\./);
    assertOriginalTags(description, created);
    await assertNoEcho(w, 'after the edit');
  });
}

for (const kind of ['alt', 'plain'] as const) {
  test(`guard: after the Resyncs a genuine Jira description edit next to the media node reaches Freshworks and keeps the <img> (image ${kind})`, async t => {
    const html = ticketHtml('freshservice', kind);
    const w = await world(t, { html });
    await transferredPair(w);
    await w.resyncFromJira();
    await w.resyncFromJira();

    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const edit = await measure(w, w.pollJira);
    assert.equal(edit.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(edit.freshUploads + edit.jiraUploads, 0, 'the edit uploads nothing');
    const description = String(w.ticket().description);
    assert.match(description, /Added in Jira\./);
    assertOriginalTags(description, html);
    await assertNoEcho(w, 'after the edit');
  });
}

// --- The image list recorded by the other Freshworks -> Jira description writes ---

test('no provider attachment metadata: a Freshworks text edit rewrites the Jira description and keeps the image tied to its copy', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, attachments: [] });
  await transferredPair(w);
  const edited = html.replace('Please help.', 'Please help, urgent.');
  Object.assign(w.ticket(), { description: edited, updated_at: new Date(Date.parse(w.ticket().updated_at) + 60_000).toISOString() });
  const edit = await measure(w, w.pollFresh);
  assert.equal(edit.jiraDescriptionWrites, 1, 'the Freshworks edit reached Jira');
  assert.equal(edit.jiraUploads, 0, 'the image is recognised by its content hash, not uploaded again');
  assert.ok(w.link()!.metadata?.transferredDescriptionImages?.length, 'the update recorded the transferred image');
  await assertNoEcho(w, 'after the Freshworks edit');
  await assertTwoQuietResyncs(w, edited);
});

test('no provider attachment metadata: an image transfer retried through pendingJiraDescription records the image too', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, attachments: [], failFreshDownloads: 1 });
  assert.notEqual((await w.pollFresh()).status, 'COMPLETED', 'precondition: the creation\'s image transfer failed');
  assert.ok(w.link()?.metadata?.pendingJiraDescription, 'precondition: the description repair is pending');
  assert.equal((await w.pollFresh()).status, 'COMPLETED');
  assert.equal(w.link()!.metadata?.pendingJiraDescription, undefined, 'the repair ran');
  assert.equal(w.counts.jiraUploads, 1, 'precondition: the repair transferred the image');
  assert.ok(w.link()!.metadata?.transferredDescriptionImages?.length, 'the repair recorded the transferred image');
  await assertNoEcho(w, 'after the repair');
  await assertTwoQuietResyncs(w, html);
});

test('no provider attachment metadata: a Freshworks edit that adds an image records the new list, and forced Resyncs write nothing', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, attachments: [] });
  await transferredPair(w);
  const before = w.link()!.metadata?.transferredDescriptionImages;
  assert.equal(before?.length, 1, 'precondition: the creation recorded one image');
  const second = '<p><img src="https://test.freshservice.com/helpdesk/attachments/43" data-id="43" alt="second.png"></p>';
  const edited = html + second;
  Object.assign(w.ticket(), { description: edited, updated_at: new Date(Date.parse(w.ticket().updated_at) + 60_000).toISOString() });
  const edit = await measure(w, w.pollFresh);
  assert.equal(edit.jiraDescriptionWrites, 1, 'the Freshworks edit reached Jira');
  assert.equal(edit.jiraUploads, 1, 'only the new image is uploaded to Jira');
  const recorded = w.link()!.metadata?.transferredDescriptionImages;
  assert.equal(recorded?.length, 2, `the update recorded the new list: ${JSON.stringify(recorded)}`);
  assert.ok(recorded!.some(([key]) => key === omittedImageKey({ 'data-id': '43' })), 'the new image\'s key is recorded');
  await assertNoEcho(w, 'after the Freshworks edit');
  await assertTwoQuietResyncs(w, edited);
});

test('no provider attachment metadata: a creation whose initial Jira status transition is retried keeps the recorded image', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, attachments: [], failTransitions: 1 });
  assert.equal((await w.pollFresh()).status, 'PENDING', 'precondition: the initial status transition failed and is retried');
  assert.equal(w.counts.jiraUploads, 1, 'precondition: the image was transferred before the transition');
  assert.ok(w.link()?.metadata?.transferredDescriptionImages?.length, 'the save before the transition recorded the image');
  await w.runRetries();
  assert.equal(w.issue().fields.status.name, 'Waiting for customer', 'the retry applied the initial status');
  assert.ok(w.link()!.metadata?.transferredDescriptionImages?.length, 'the retry kept the recorded image');
  assert.equal(w.counts.jiraUploads, 1, 'the retry uploaded nothing');
  await assertNoEcho(w, 'after the retry');
  await assertTwoQuietResyncs(w, html);
});

// --- Genuine Jira image changes still reach Freshworks ---

for (const metadata of [true, false]) {
  const variant = metadata ? 'with provider attachment metadata' : 'no provider attachment metadata';

  test(`guard: removing the transferred image in Jira removes it from Freshworks (${variant})`, async t => {
    const w = await world(t, { html: ticketHtml('freshservice', 'alt'), attachments: metadata ? undefined : [] });
    await transferredPair(w);
    w.editJira(fields => { fields.description.content = fields.description.content.filter((node: any) => node.type !== 'mediaSingle'); });
    const edit = await measure(w, w.pollJira);
    assert.equal(edit.freshDescriptionWrites, 1, 'the removal is written once');
    assert.equal(edit.freshUploads + edit.jiraUploads, 0, 'the removal uploads nothing');
    assert.doesNotMatch(String(w.ticket().description), /<img\b|\[Image:/);
    await assertNoEcho(w, 'after the removal');
  });

  test(`guard: replacing the transferred image in Jira sends the new image to Freshworks once (${variant})`, async t => {
    const w = await world(t, { html: ticketHtml('freshservice', 'alt'), attachments: metadata ? undefined : [] });
    await transferredPair(w);
    w.editJira(fields => {
      fields.attachment.push({ id: '950', filename: 'new screen.png', size: JIRA_PNG.length, content: 'https://test.atlassian.net/attachments/950' });
      for (const node of fields.description.content) {
        if (node.type === 'mediaSingle') node.content[0].attrs = { type: 'file', id: mediaUuid('950'), collection: '', alt: 'new screen.png' };
      }
    });
    const edit = await measure(w, w.pollJira);
    assert.equal(edit.freshUploads, 1, 'the new image is uploaded to Freshworks once');
    assert.ok(edit.freshDescriptionWrites >= 1, 'the replacement is written');
    const description = String(w.ticket().description);
    assert.match(description, /<img\b[^>]*helpdesk\/attachments\/501/, `the new image is embedded: ${description}`);
    assert.doesNotMatch(description, /attachments\/42|\[Image:/);
    await assertNoEcho(w, 'after the replacement');
  });
}

// No Freshworks id is known for the image, so before JFSHD-105 the edit kept the placeholder, transferred the Jira copy
// as a private note and embedded it (with images on), or wrote the placeholder text (with images off). An image list
// recorded before JFSHD-105 has no Jira attachment ids; the copy's registry row without a Freshworks id names it then.
for (const images of ['on', 'switched off after the transfer'] as const) {
  for (const recorded of ['the copy\'s Jira id recorded', 'recorded without Jira ids'] as const) {
    test(`no provider attachment metadata: a genuine Jira text edit keeps the original <img> and adds no private-note copy (syncInlineImages ${images}, ${recorded})`, async t => {
      const html = ticketHtml('freshservice', 'alt');
      const w = await world(t, { html, attachments: [] });
      await transferredPair(w);
      if (recorded === 'recorded without Jira ids') w.recordImagesWithoutJiraIds();
      if (images !== 'on') w.setRule({ syncInlineImages: false });
      w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
      const edit = await measure(w, w.pollJira);
      assert.equal(edit.freshDescriptionWrites, 1, 'the edit is written once');
      assert.equal(edit.freshUploads + edit.jiraUploads, 0, 'the edit uploads nothing');
      assert.equal(w.conversations.length, 0, 'no private-note copy');
      const description = String(w.ticket().description);
      assert.match(description, /Added in Jira\./);
      assertOriginalTags(description, html);
      await assertNoEcho(w, 'after the edit');
      await assertTwoQuietResyncs(w, description);
    });
  }
}

// --- An image next to text in one block (JFSHD-105) ---

type InlinePosition = 'first' | 'middle' | 'last';

/**
 * The Freshworks editor's shape for an image inside a sentence. processFreshHtmlImagesForJira gives the image a block
 * of its own, so Jira holds the text before it, the media node and the text after it as separate blocks.
 */
function inlineHtml(platform: Platform, position: InlinePosition = 'middle'): string {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const img = `<img src="${imageSrc(platform)}" data-id="42" alt="error screen.png">`;
  const inner = { first: `${img} The app shows this.`, middle: `The app shows: ${img} Please help.`, last: `The app shows: ${img}` }[position];
  return `<${block}>${inner}</${block}>`;
}

/** The Jira description holds the block split around the media node: a top-level mediaSingle next to the text. */
function assertSplitInJira(w: World) {
  const types = (w.issue().fields.description.content as any[]).map(node => node.type);
  assert.ok(types.includes('mediaSingle') && types.includes('paragraph'), `precondition: Jira holds the split block: ${JSON.stringify(types)}`);
}

/** The rule preview from Jira proposes no description change. */
async function assertPreviewQuiet(w: World) {
  const description = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
  assert.ok(description, 'the preview lists the description');
  assert.equal(description.changes, false, `preview proposes ${JSON.stringify(description.proposed)} over ${JSON.stringify(description.current)}`);
}

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const position of ['first', 'middle', 'last'] as const) {
    for (const images of ['on', 'switched off after the transfer'] as const) {
      test(`image next to text in one block: the preview agrees and forced Resyncs from Jira write nothing (${platform}, image ${position}, syncInlineImages ${images})`, async t => {
        const html = inlineHtml(platform, position);
        const w = await world(t, { platform, html });
        await transferredPair(w);
        assertSplitInJira(w);
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        await assertPreviewQuiet(w);
        await assertTwoQuietResyncs(w, html);
      });
    }
  }
}

test('an image next to text in one block, Jira drops the media alt on save: forced Resyncs write nothing', async t => {
  const html = inlineHtml('freshservice');
  const w = await world(t, { html, jiraDropsMediaAlt: true });
  await transferredPair(w);
  assert.doesNotMatch(JSON.stringify(w.issue().fields.description), /"alt"/, 'precondition: Jira stored the media node without alt');
  await assertTwoQuietResyncs(w, html);
});

/**
 * Other shapes the write leaves in Jira in another block structure: the Freshdesk editor's own-block image (a media
 * node, while Freshworks keeps the <br> next to the image), two images in one block, an image next to text in a block
 * styled bold (the style marks the text, and on Freshdesk the placeholder too, which keeps it text in Jira), and an
 * image in a list item, a table cell or a blockquote (Jira holds placeholder text between split or blank paragraphs
 * there, never a media node).
 */
function otherShapes(platform: Platform): Record<string, { html: string; attachments?: any[] }> {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const img = (id: number, alt: string) => `<img src="https://test.${platform}.com/helpdesk/attachments/${id}" data-id="${id}" alt="${alt}">`;
  const attachment = (id: number, bytes: Buffer) =>
    ({ id, name: `screen_${id}.png`, content_type: 'image/png', size: bytes.length, attachment_url: `https://test.${platform}.com/helpdesk/attachments/${id}` });
  return {
    'Freshdesk editor image block': { html: `<div>The app shows:</div><div><span>${img(42, 'error screen.png')}</span><br>\n</div><div>Please help.</div>` },
    'image alone in a list item': { html: `<${block}>Steps:</${block}><ul><li><p>${img(42, 'error screen.png')}</p></li></ul>` },
    'image next to text in a list item': { html: `<ul><li>The app shows: ${img(42, 'error screen.png')} after login</li></ul>` },
    'image in a table cell': { html: `<${block}>Steps:</${block}><table><tbody><tr><td><p>${img(42, 'error screen.png')}</p></td></tr></tbody></table>` },
    'image next to text in a blockquote': { html: `<blockquote><${block}>The app shows: ${img(42, 'error screen.png')} Please help.</${block}></blockquote>` },
    'two images in one block': { html: `<${block}>First ${img(42, 'error screen.png')} then ${img(43, 'second.png')} end.</${block}>`,
      attachments: [attachment(42, PNG), attachment(43, SECOND_PNG)] },
    'image next to text in a bold block': { html: `<${block} style="font-weight: bold">The app shows: ${img(42, 'error screen.png')} Please help.</${block}>` }
  };
}

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const [shape, { html, attachments }] of Object.entries(otherShapes(platform))) {
    for (const images of ['on', 'switched off after the transfer'] as const) {
      test(`${shape}: the preview agrees and forced Resyncs from Jira write nothing (${platform}, syncInlineImages ${images})`, async t => {
        const w = await world(t, { platform, html, attachments });
        assert.equal((await w.pollFresh()).status, 'COMPLETED');
        await w.drain();
        assert.equal(w.counts.jiraUploads, attachments?.length ?? 1, 'precondition: the images were transferred at creation');
        await assertNoEcho(w, 'after the creation');
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        await assertPreviewQuiet(w);
        await assertTwoQuietResyncs(w, html);
      });
    }
  }

  for (const images of ['on', 'switched off'] as const) {
    test(`guard: a native Jira image in a list item stays quiet under forced Resyncs (${platform}, syncInlineImages ${images})`, async t => {
      // Jira keeps this media node where the Freshworks -> Jira write would leave text, so only the inline comparison
      // matches it; the comparison as written to Jira must not replace that one.
      const media = { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: mediaUuid('801'), collection: '', alt: 'screenshot.png' } }] };
      const jiraDescription = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steps:' }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Open the app' }] }, media] }] }] };
      const w = await world(t, { platform, jiraOrigin: true, jiraDescription });
      assert.equal((await w.pollJira()).status, 'COMPLETED');
      await w.drain();
      const created = String(w.ticket().description);
      assert.match(created, /<li>[\s\S]*<img\b[^>]*helpdesk\/attachments\/501/, `precondition: the image is embedded in the list item: ${created}`);
      await assertNoEcho(w, 'after the creation');
      if (images !== 'on') w.setRule({ syncInlineImages: false });
      await assertTwoQuietResyncs(w, created);
    });
  }
}

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const edit of ['a paragraph added after it', 'the text after it changed'] as const) {
    test(`guard: a genuine Jira edit next to an image inside a block is written once and keeps the <img> (${platform}, ${edit})`, async t => {
      const w = await world(t, { platform, html: inlineHtml(platform) });
      await transferredPair(w);
      await w.resyncFromJira();
      w.editJira(fields => {
        if (edit === 'a paragraph added after it') {
          fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] });
          return;
        }
        const after = fields.description.content.find((node: any) => node.type === 'paragraph' && /Please help/.test(node.content?.[0]?.text ?? ''));
        assert.ok(after, `precondition: Jira holds the text after the image: ${JSON.stringify(fields.description)}`);
        after.content[0].text = ' Please help, Added in Jira.';
      });
      const written = await measure(w, w.pollJira);
      assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
      assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
      const description = String(w.ticket().description);
      assert.match(description, /Added in Jira\./);
      assertOriginalTags(description, inlineHtml(platform));
      await assertNoEcho(w, 'after the edit');
    });
  }

  test(`guard: with syncInlineImages switched off a genuine Jira edit next to an image inside a block is still written (${platform})`, async t => {
    const w = await world(t, { platform, html: inlineHtml(platform) });
    await transferredPair(w);
    w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    const description = String(w.ticket().description);
    assert.match(description, /Added in Jira\./);
    assertOriginalTags(description, inlineHtml(platform));
    await assertNoEcho(w, 'after the edit');
  });

  for (const images of ['on', 'switched off after the transfer'] as const) {
    test(`guard: removing an image that sat inside a block in Jira removes it from Freshworks (${platform}, syncInlineImages ${images})`, async t => {
      const w = await world(t, { platform, html: inlineHtml(platform) });
      await transferredPair(w);
      if (images !== 'on') w.setRule({ syncInlineImages: false });
      w.editJira(fields => { fields.description.content = fields.description.content.filter((node: any) => node.type !== 'mediaSingle'); });
      const written = await measure(w, w.pollJira);
      assert.equal(written.freshDescriptionWrites, 1, 'the removal is written once');
      assert.equal(written.freshUploads + written.jiraUploads, 0, 'the removal uploads nothing');
      const description = String(w.ticket().description);
      assert.doesNotMatch(description, /<img\b|\[Image:/);
      assert.match(description, /The app shows:[\s\S]*Please help\./, `the text stays: ${description}`);
      await assertNoEcho(w, 'after the removal');
    });
  }

  test(`guard: replacing an image that sat inside a block in Jira sends the new image to Freshworks once (${platform})`, async t => {
    const w = await world(t, { platform, html: inlineHtml(platform) });
    await transferredPair(w);
    w.editJira(fields => {
      fields.attachment.push({ id: '950', filename: 'new screen.png', size: JIRA_PNG.length, content: 'https://test.atlassian.net/attachments/950' });
      for (const node of fields.description.content) {
        if (node.type === 'mediaSingle') node.content[0].attrs = { type: 'file', id: mediaUuid('950'), collection: '', alt: 'new screen.png' };
      }
    });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshUploads, 1, 'the new image is uploaded to Freshworks once');
    assert.ok(written.freshDescriptionWrites >= 1, 'the replacement is written');
    const description = String(w.ticket().description);
    assert.match(description, /<img\b[^>]*helpdesk\/attachments\/501/, `the new image is embedded: ${description}`);
    assert.doesNotMatch(description, /attachments\/42|\[Image:/);
    await assertNoEcho(w, 'after the replacement');
  });
}

// Only the Freshworks side is mapped through the write, so a Jira edit that only adds or removes a blank paragraph next
// to the split image is a genuine edit too (maintainer decision, 2026-12-01).
for (const [platform, edit] of [
  ['freshservice', 'a blank paragraph inserted between the text and the media node'],
  ['freshdesk', 'a blank paragraph inserted between the text and the media node'],
  ['freshservice', 'the trailing empty paragraph removed']
] as const) {
  test(`guard: a Jira edit of blank lines only next to an image inside a block is written once and keeps the <img> (${platform}, ${edit})`, async t => {
    const w = await world(t, { platform, html: inlineHtml(platform) });
    await transferredPair(w);
    await w.resyncFromJira();
    w.editJira(fields => {
      const content: any[] = fields.description.content;
      if (edit === 'the trailing empty paragraph removed') {
        assert.ok(content.at(-1)?.type === 'paragraph' && !content.at(-1).content?.length, `precondition: Jira ends with an empty paragraph: ${JSON.stringify(content)}`);
        content.pop();
      } else {
        content.splice(content.findIndex(node => node.type === 'mediaSingle'), 0, { type: 'paragraph', content: [] });
      }
    });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    assertOriginalTags(String(w.ticket().description), inlineHtml(platform));
    await assertNoEcho(w, 'after the edit');
  });
}

test('guard: an image inside a link (Jira holds linked placeholder text, no media node) stays quiet under forced Resyncs', async t => {
  const html = '<p>The app shows:</p><p><a href="https://example.com/"><img src="https://test.freshservice.com/helpdesk/attachments/42" data-id="42" alt="error screen.png"></a></p>';
  const w = await world(t, { html });
  assert.equal((await w.pollFresh()).status, 'COMPLETED');
  await w.drain();
  assert.match(JSON.stringify(w.issue().fields.description), /"type":"link"/, 'precondition: Jira holds the placeholder inside the link');
  await assertNoEcho(w, 'after the creation');
  await assertTwoQuietResyncs(w, html);
});

// --- A genuine Jira edit keeps the transferred images as the tags Freshworks holds (JFSHD-105) ---

/**
 * Every shape above, plus images Jira holds as placeholder text inside a block of text: inside a link, a span or bold
 * text, and in a heading. Before JFSHD-105 a genuine Jira edit wrote the placeholder text over each of them with
 * images off, and also with images on wherever Jira holds no media node.
 */
function editShapes(platform: Platform): Record<string, { html: string; attachments?: any[] }> {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const img = `<img src="${imageSrc(platform)}" data-id="42" alt="error screen.png">`;
  return {
    'image in its own block': { html: ticketHtml(platform, 'alt') },
    'image next to text in one block': { html: inlineHtml(platform) },
    ...otherShapes(platform),
    'image inside a link next to text': { html: `<${block}>See <a href="https://example.com/">${img}</a> here.</${block}>` },
    'image inside a span next to text': { html: `<${block}>The app shows: <span>${img}</span> Please help.</${block}>` },
    'image inside bold text': { html: `<${block}>The app shows: <strong>${img}</strong> Please help.</${block}>` },
    'image in a heading next to text': { html: `<h2>The app shows: ${img} Please help.</h2>` }
  };
}

/** Freshworks -> Jira creation with every image of `html` transferred, settled by three polls. */
async function createdWithImages(w: World, html: string, attachments?: any[]) {
  assert.equal((await w.pollFresh()).status, 'COMPLETED');
  await w.drain();
  assert.equal(w.counts.jiraUploads, attachments?.length ?? 1, `precondition: the images were transferred at creation: ${html}`);
  await assertNoEcho(w, 'after the creation');
}

/** Drops every image from a Jira description: media nodes and the placeholder text Jira holds for an image. */
function withoutImages(node: any): any {
  if (!Array.isArray(node?.content)) return node;
  const image = (child: any) => child?.type === 'mediaSingle' || (child?.type === 'text' && /\[Image: /.test(child.text ?? ''));
  return { ...node, content: node.content.filter((child: any) => !image(child)).map(withoutImages) };
}

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const [shape, { html, attachments }] of Object.entries(editShapes(platform))) {
    for (const images of ['on', 'switched off after the transfer'] as const) {
      test(`${shape}: a genuine Jira edit elsewhere is written once and keeps the original <img> (${platform}, syncInlineImages ${images})`, async t => {
        const w = await world(t, { platform, html, attachments });
        await createdWithImages(w, html, attachments);
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        await assertPreviewQuiet(w);
        w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
        const preview = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
        assert.equal(preview?.changes, true, 'the preview shows the edit');
        const written = await measure(w, w.pollJira);
        assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
        assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
        assert.equal(w.conversations.length, 0, 'no private-note copy');
        const description = String(w.ticket().description);
        assert.match(description, /Added in Jira\./);
        assertOriginalTags(description, html);
        await assertNoEcho(w, 'after the edit');
        await assertPreviewQuiet(w);
        await assertTwoQuietResyncs(w, description);
      });
    }
  }

  for (const shape of ['image next to text in a list item', 'image in a table cell', 'image inside a link next to text'] as const) {
    const { html } = editShapes(platform)[shape];
    for (const images of ['on', 'switched off after the transfer'] as const) {
      test(`guard: removing an image Jira holds as text removes it from Freshworks (${shape}, ${platform}, syncInlineImages ${images})`, async t => {
        const w = await world(t, { platform, html });
        await createdWithImages(w, html);
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        assert.match(adfToHtml(w.issue().fields.description), /\[Image: /, 'precondition: Jira holds the placeholder');
        w.editJira(fields => { fields.description = withoutImages(fields.description); });
        assert.doesNotMatch(adfToHtml(w.issue().fields.description), /\[Image: /, 'precondition: the edit removed the image');
        const written = await measure(w, w.pollJira);
        assert.equal(written.freshDescriptionWrites, 1, 'the removal is written once');
        assert.equal(written.freshUploads + written.jiraUploads, 0, 'the removal uploads nothing');
        assert.doesNotMatch(String(w.ticket().description), /<img\b|\[Image:/);
        await assertNoEcho(w, 'after the removal');
      });
    }
  }
}

for (const images of ['on', 'switched off after the transfer'] as const) {
  test(`the same Freshworks image twice (one Jira copy): a genuine Jira edit keeps both tags (syncInlineImages ${images})`, async t => {
    const img = `<img src="${imageSrc('freshservice')}" data-id="42" alt="error screen.png">`;
    const html = `<p>First:</p><p>${img}</p><p>Again:</p><p>${img}</p>`;
    const w = await world(t, { html });
    await createdWithImages(w, html);
    assert.equal(JSON.stringify(w.issue().fields.description).split('"mediaSingle"').length - 1, 2, 'precondition: Jira holds two media nodes of one copy');
    if (images !== 'on') w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    const description = String(w.ticket().description);
    assert.equal(description.split(img).length - 1, 2, `both tags are kept: ${description}`);
    assertOriginalTags(description, html);
    await assertNoEcho(w, 'after the edit');
  });

  // A ?token= URL may be signed for one read (§3), so an image whose attachment is verified gets its page URL, as an
  // image embedded from Jira does; the alt and the other attributes are kept.
  test(`two Freshdesk ?token= images with attachment metadata: a genuine Jira edit keeps them with their page URLs (syncInlineImages ${images})`, async t => {
    const w = await world(t, { platform: 'freshdesk', ...tokenImages });
    await createdWithImages(w, tokenImages.html, tokenImages.attachments);
    if (images !== 'on') w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    const description = String(w.ticket().description);
    assertOriginalTags(description, tokenImages.html.replace('inline/attachment?token=first', 'helpdesk/attachments/42')
      .replace('inline/attachment?token=second', 'helpdesk/attachments/43'));
    await assertNoEcho(w, 'after the edit');
    await assertTwoQuietResyncs(w, description);
  });

  // Without a verified attachment (the Freshdesk editor's own images have a data-id but no metadata) there is no page
  // URL to use, so the tag keeps the URL it was read with (not verified live: whether Freshworks re-signs it per read).
  test(`a Freshdesk editor ?token= image without attachment metadata: a genuine Jira edit keeps the tag as it was read (syncInlineImages ${images})`, async t => {
    const html = '<div>The app shows:</div><div><img src="https://test.freshdesk.com/inline/attachment?token=abc" data-id="77" alt="error screen.png"></div>';
    const w = await world(t, { platform: 'freshdesk', html, attachments: [] });
    await transferredPair(w);
    if (images !== 'on') w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    const written = await measure(w, w.pollJira);
    assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
    assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
    assert.equal(w.conversations.length, 0, 'no private-note copy');
    const description = String(w.ticket().description);
    assertOriginalTags(description, html);
    await assertNoEcho(w, 'after the edit');
    await assertTwoQuietResyncs(w, description);
  });
}

// The restored tags must not reach the JFSHD-100 check (isLossyImageRendering): images without alt, or with the same
// alt, render alike there, so a Jira reorder or replacement among transferred images looked like no change.
for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const alt of ['no alt', 'the same alt'] as const) {
    for (const change of ['swaps the two images', 'replaces the first image with a second copy of the other'] as const) {
      for (const images of ['on', 'switched off after the transfer'] as const) {
        test(`guard: a Jira edit that ${change} (${alt}) is written with the original tags (${platform}, syncInlineImages ${images})`, async t => {
          const block = platform === 'freshdesk' ? 'div' : 'p';
          const b = (inner: string) => `<${block}>${inner}</${block}>`;
          const url = (id: number) => `https://test.${platform}.com/helpdesk/attachments/${id}`;
          const img = (id: number) => `<img src="${url(id)}" data-id="${id}"${alt === 'no alt' ? '' : ' alt="screen.png"'}>`;
          const attachment = (id: number, bytes: Buffer) => ({ id, name: `screen_${id}.png`, content_type: 'image/png', size: bytes.length, attachment_url: url(id) });
          const html = `${b('Intro')}${b(img(42))}${b(img(43))}${b('End')}`;
          const attachments = [attachment(42, PNG), attachment(43, SECOND_PNG)];
          const w = await world(t, { platform, html, attachments });
          await createdWithImages(w, html, attachments);
          if (images !== 'on') w.setRule({ syncInlineImages: false });
          await assertPreviewQuiet(w);
          w.editJira(fields => {
            const content: any[] = fields.description.content;
            const [first, second] = content.flatMap((node, index) => node.type === 'mediaSingle' ? [index] : []);
            assert.ok(first !== undefined && second !== undefined, `precondition: Jira holds two media nodes: ${JSON.stringify(content)}`);
            if (change === 'swaps the two images') [content[first], content[second]] = [content[second], content[first]];
            else content[first] = structuredClone(content[second]);
          });
          const preview = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
          assert.equal(preview?.changes, true, 'the preview shows the edit');
          const written = await measure(w, w.pollJira);
          assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
          assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
          const description = String(w.ticket().description);
          const expected = change === 'swaps the two images' ? [img(43), img(42)] : [img(43), img(43)];
          assert.deepEqual(description.match(/<img\b[^>]*>/g), expected, `Freshworks follows Jira: ${description}`);
          assert.doesNotMatch(description, /\[Image:/);
          await assertNoEcho(w, 'after the edit');
        });
      }
    }
  }
}

// Only the copy the hub transferred for the tag stands for it. A new Jira attachment that took the copy's filename is
// another image, so a genuine edit must not put the old tag back in its place. With syncAttachments on, a poll between
// the upload and the description edit sends the new file to Freshworks and records it in the registry first. An image
// list recorded before JFSHD-105 (no Jira ids) names the copy through a registry row without a Freshworks id only.
for (const metadata of [true, false]) {
  const variant = metadata ? 'with provider attachment metadata' : 'no provider attachment metadata';
  for (const images of ['on', 'switched off after the transfer'] as const) {
    for (const [syncAttachments, polls, recorded] of [[false, 'one poll', 'ids'], [true, 'one poll', 'ids'], [true, 'a poll after the upload', 'ids'],
      [true, 'a poll after the upload', 'no ids']] as const) {
      test(`guard: a copy replaced in Jira by a new attachment of the same filename is not restored as the old image (${variant}, syncInlineImages ${images}, syncAttachments ${syncAttachments}, ${polls}${recorded === 'ids' ? '' : ', recorded without Jira ids'})`, async t => {
        const w = await world(t, { html: ticketHtml('freshservice', 'alt'), attachments: metadata ? undefined : [], over: { syncAttachments } });
        await transferredPair(w);
        if (recorded === 'no ids') w.recordImagesWithoutJiraIds();
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        const copy = w.issue().fields.attachment[0];
        const upload = (fields: any) => {
          fields.attachment = [{ id: '950', filename: copy.filename, size: JIRA_PNG.length, content: 'https://test.atlassian.net/attachments/950' }];
        };
        const edit = (fields: any) => {
          for (const node of fields.description.content) {
            if (node.type === 'mediaSingle') node.content[0].attrs = { type: 'file', id: mediaUuid('950'), collection: '', alt: copy.filename };
          }
          fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] });
        };
        const written = await measure(w, async () => {
          if (polls === 'one poll') {
            w.editJira(fields => { upload(fields); edit(fields); });
          } else {
            w.editJira(upload);
            assert.equal((await w.pollJira()).status, 'COMPLETED');
            assert.equal(w.db.getSyncedFreshAttachmentIds(w.link()!.id).get('950'), 501, 'precondition: the upload poll sent the new file to Freshworks');
            w.editJira(edit);
          }
          assert.equal((await w.pollJira()).status, 'COMPLETED');
        });
        const description = String(w.ticket().description);
        assert.match(description, /Added in Jira\./);
        assert.doesNotMatch(description, /data-id="42"/, `the old Freshworks image is not put back for the new Jira image: ${description}`);
        if (images === 'on') {
          assert.equal(written.freshUploads, 1, 'the new Jira image is sent to Freshworks once');
          assert.match(description, /<img\b[^>]*helpdesk\/attachments\/501/, `the new image is embedded: ${description}`);
        }
        await assertNoEcho(w, 'after the edit');
      });
    }
  }
}

// With images off a restored tag stays in Freshworks, which is then the side updated last, so a rule Resync runs
// Freshworks -> Jira (LAST_WINS). That run must take the tag for its Jira copy: written as `[Image: <alt>]` text it
// replaced the copy's media node (a native image of a Jira-origin pair too), and the next Jira edit wrote that text
// over the Freshworks image for good. The same holds for an image Jira holds as `[Image omitted]` (§6): an email
// signature logo on a foreign host, alone or next to a transferred image.
const LOGO = '<img src="https://www.acme-corp.com/logo.png?utm=mail" alt="Acme Corp">';

/** The images-off Freshworks -> Jira shapes: three of editShapes, and an `[Image omitted]` logo without and with a transferred image. */
function freshToJiraShapes(platform: Platform): Record<string, { html: string; attachments?: any[] }> {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const shapes = editShapes(platform);
  return {
    'image in its own block': shapes['image in its own block'],
    'image next to text in one block': shapes['image next to text in one block'],
    'image next to text in a list item': shapes['image next to text in a list item'],
    'an [Image omitted] logo alone': { html: `<${block}>Hello</${block}><${block}>${LOGO}</${block}>`, attachments: [] },
    'a transferred image and an [Image omitted] logo': { html: `${ticketHtml(platform, 'alt')}<${block}>Regards</${block}><${block}>${LOGO}</${block}>` },
    'a transferred image next to text and an [Image omitted] logo': { html: `${inlineHtml(platform)}<${block}>${LOGO}</${block}>` }
  };
}

/** The rule preview from Freshworks proposes no Jira description change, as the Freshworks -> Jira update writes none. */
async function assertFreshPreviewQuiet(w: World) {
  const description = (await w.preview({ freshTicketId: 7 })).fields.find((field: any) => field.field === 'description');
  assert.ok(description, 'the preview lists the description');
  assert.equal(description.changes, false, `preview proposes ${JSON.stringify(description.proposed)} over ${JSON.stringify(description.current)}`);
}

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const [shape, { html, attachments }] of Object.entries(freshToJiraShapes(platform))) {
    test(`with syncInlineImages switched off, a rule Resync from Freshworks after a Jira edit keeps the copy in Jira and the next edit keeps the <img> (${shape}, ${platform})`, async t => {
      const w = await world(t, { platform, html, attachments });
      await createdWithImages(w, html, attachments);
      w.setRule({ syncInlineImages: false });
      w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Edit one.' }] }); });
      assert.equal((await measure(w, w.pollJira)).freshDescriptionWrites, 1, 'precondition: the first edit is written');
      const restored = String(w.ticket().description);
      assertOriginalTags(restored, html);
      await assertNoEcho(w, 'after the first edit');
      const jira = JSON.stringify(w.issue().fields.description);
      await assertFreshPreviewQuiet(w);
      await assertTwoQuietResyncs(w, restored, () => w.resyncFromFresh());
      assert.equal(JSON.stringify(w.issue().fields.description), jira, 'the Jira description keeps the copy');
      w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Edit two.' }] }); });
      assert.equal((await measure(w, w.pollJira)).freshDescriptionWrites, 1, 'the second edit is written once');
      const description = String(w.ticket().description);
      assert.match(description, /Edit two\./);
      assertOriginalTags(description, html);
    });
  }

  // FRESH_WINS runs every rule Resync Freshworks -> Jira, also right after the creation, with no Jira edit before it.
  for (const shape of ['image in its own block', 'image next to text in one block', 'an [Image omitted] logo alone', 'a transferred image and an [Image omitted] logo',
    'a transferred image next to text and an [Image omitted] logo'] as const) {
    const { html, attachments } = freshToJiraShapes(platform)[shape];
    test(`with syncInlineImages switched off, rule Resyncs from Freshworks under FRESH_WINS write nothing to Jira (${shape}, ${platform})`, async t => {
      const w = await world(t, { platform, html, attachments, over: { conflictResolution: 'FRESH_WINS' } });
      await createdWithImages(w, html, attachments);
      w.setRule({ syncInlineImages: false });
      const jira = JSON.stringify(w.issue().fields.description);
      await assertFreshPreviewQuiet(w);
      await assertTwoQuietResyncs(w, html, () => w.resyncFromFresh());
      assert.equal(JSON.stringify(w.issue().fields.description), jira, 'the Jira description keeps the copy and the placeholder');
    });
  }

  // A genuine Freshworks change is still written to Jira with images off: a copy the registry ties stays its media node
  // (JFSHD-146), other images become `[Image: <alt>]` text (§3 Not covered (4)).
  for (const shape of ['a transferred image and an [Image omitted] logo', 'a transferred image next to text and an [Image omitted] logo'] as const) {
    for (const change of ['a text edit', 'the logo removed', 'the logo replaced', 'the images reordered', 'an image added', 'the logo added twice'] as const) {
      test(`guard: with syncInlineImages switched off, a Freshworks change next to an [Image omitted] logo is still written to Jira (${shape}, ${change}, ${platform})`, async t => {
        const { html } = freshToJiraShapes(platform)[shape];
        const w = await world(t, { platform, html, over: { conflictResolution: 'FRESH_WINS' } });
        await createdWithImages(w, html);
        w.setRule({ syncInlineImages: false });
        const block = platform === 'freshdesk' ? 'div' : 'p';
        const image = html.match(/<img\b[^>]*data-id="42"[^>]*>/)![0];
        const edited = {
          'a text edit': html.replace('Please help.', 'Please help, urgent.'),
          'the logo removed': html.replace(LOGO, ''),
          'the logo replaced': html.replace(LOGO, LOGO.replace('logo.png', 'logo-2026.png')),
          'the images reordered': html.replace(image, '#IMAGE#').replace(LOGO, image).replace('#IMAGE#', LOGO),
          'an image added': `${html}<${block}><img src="https://www.acme-corp.com/banner.png" alt="Banner"></${block}>`,
          'the logo added twice': `${html}<${block}>${LOGO}</${block}>`
        }[change];
        assert.notEqual(edited, html, 'precondition: the Freshworks description changed');
        Object.assign(w.ticket(), { description: edited });
        const preview = (await w.preview({ freshTicketId: 7 })).fields.find((field: any) => field.field === 'description');
        assert.equal(preview?.changes, true, 'the preview shows the change');
        assert.equal((await measure(w, () => w.resyncFromFresh())).jiraDescriptionWrites, 1, 'the Freshworks change is written to Jira');
        if (change === 'a text edit') {
          // JFSHD-146: the copy the registry ties stays its media node; the logo is still written as `[Image: <alt>]` text.
          const doc = JSON.stringify(w.issue().fields.description);
          assert.ok(doc.includes('"mediaSingle"') && !doc.includes('"text":"[Image: error screen.png]"'), `the transferred image stays a media node: ${doc}`);
          assert.ok(doc.includes('"text":"[Image: Acme Corp]"'), `the logo is written as text: ${doc}`);
        }
      });
    }
  }

  test(`a pair created Jira -> Freshworks: with syncInlineImages switched off, a rule Resync from Freshworks after a Jira edit keeps the native Jira image (${platform})`, async t => {
    const w = await world(t, { platform, jiraOrigin: true });
    assert.equal((await w.pollJira()).status, 'COMPLETED');
    await w.drain();
    const created = String(w.ticket().description);
    assert.match(created, /<img\b[^>]*helpdesk\/attachments\/501/, `precondition: the image is embedded: ${created}`);
    await assertNoEcho(w, 'after the creation');
    w.setRule({ syncInlineImages: false });
    w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
    assert.equal((await measure(w, w.pollJira)).freshDescriptionWrites, 1, 'precondition: the edit is written');
    const edited = String(w.ticket().description);
    assertOriginalTags(edited, created);
    await assertNoEcho(w, 'after the edit');
    const jira = JSON.stringify(w.issue().fields.description);
    await assertFreshPreviewQuiet(w);
    await assertTwoQuietResyncs(w, edited, () => w.resyncFromFresh());
    assert.equal(JSON.stringify(w.issue().fields.description), jira, 'the native Jira image stays in the Jira description');
  });
}

// A transferred image whose block the transfer split, and anywhere in the description an `[Image omitted]` logo. The
// comparison as written to Jira cannot carry an image that keeps no label (any logo with images off, a logo without
// alt with images on), so the first forced Resync from Jira wrote the description once, in Jira's split layout (on
// Freshdesk its <div> blocks as <p>). Restoring the logo is not enough: the Freshworks side is compared with it as its
// placeholder instead.
const LOGO_NO_ALT = LOGO.replace(' alt="Acme Corp"', '');

/** A transferred image split from its block in Jira and an `[Image omitted]` logo (`logo`) in another block or the same one. */
function splitImageAndLogoShapes(platform: Platform, logo: string): Record<string, string> {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const img = `<img src="${imageSrc(platform)}" data-id="42" alt="error screen.png">`;
  return {
    'an image next to text and a logo in a block of its own': `${inlineHtml(platform)}<${block}>${logo}</${block}>`,
    'an image next to text and a logo next to text': `${inlineHtml(platform)}<${block}>Regards, ${logo} Acme Corp</${block}>`,
    'an image next to text in a list item and a logo': `<ul><li>The app shows: ${img} after login</li></ul><${block}>${logo}</${block}>`,
    'an image and a logo in one block of text': `<${block}>The app shows: ${img} Regards, ${logo}</${block}>`
  };
}

const logoVariants = [[LOGO, 'switched off after the transfer'], [LOGO_NO_ALT, 'on'], [LOGO, 'on']] as const;
const logoLabel = (logo: string) => logo === LOGO ? 'logo with alt' : 'logo without alt';

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const [logo, images] of logoVariants) {
    for (const [shape, html] of Object.entries(splitImageAndLogoShapes(platform, logo))) {
      test(`${shape}: the preview agrees and forced Resyncs from Jira write nothing (${platform}, ${logoLabel(logo)}, syncInlineImages ${images})`, async t => {
        const w = await world(t, { platform, html });
        await createdWithImages(w, html);
        assert.match(adfToHtml(w.issue().fields.description), /\[Image omitted\]/, 'precondition: Jira holds the logo as [Image omitted]');
        if (images !== 'on') w.setRule({ syncInlineImages: false });
        await assertPreviewQuiet(w);
        await assertTwoQuietResyncs(w, html);
      });
    }
  }

  for (const [shape, html] of Object.entries(splitImageAndLogoShapes(platform, LOGO))) {
    test(`${shape}: with syncInlineImages switched off, rule Resyncs from Freshworks under FRESH_WINS write nothing to Jira (${platform})`, async t => {
      const w = await world(t, { platform, html, over: { conflictResolution: 'FRESH_WINS' } });
      await createdWithImages(w, html);
      w.setRule({ syncInlineImages: false });
      const jira = JSON.stringify(w.issue().fields.description);
      await assertFreshPreviewQuiet(w);
      await assertTwoQuietResyncs(w, html, () => w.resyncFromFresh());
      assert.equal(JSON.stringify(w.issue().fields.description), jira, 'the Jira description keeps the copy and the placeholder');
    });
  }

  // Only the Freshworks side is compared with the logo as its placeholder, so every Jira change next to it is written.
  for (const [logo, images] of logoVariants.slice(0, 2)) {
    for (const shape of ['an image next to text and a logo in a block of its own', 'an image and a logo in one block of text'] as const) {
      const html = splitImageAndLogoShapes(platform, logo)[shape];
      for (const edit of ['a blank paragraph inserted before the logo', 'text added after the logo', 'the logo moved to the top', 'the logo removed'] as const) {
        test(`guard: a Jira edit next to an [Image omitted] logo is written once (${shape}, ${edit}, ${platform}, ${logoLabel(logo)}, syncInlineImages ${images})`, async t => {
          const w = await world(t, { platform, html });
          await createdWithImages(w, html);
          if (images !== 'on') w.setRule({ syncInlineImages: false });
          w.editJira(fields => {
            const content: any[] = fields.description.content;
            const index = content.findIndex(node => node.content?.some((child: any) => child.text === '[Image omitted]'));
            assert.ok(index >= 0, `precondition: Jira holds the logo placeholder: ${JSON.stringify(content)}`);
            const children: any[] = content[index].content;
            const placeholder = children.findIndex(child => child.text === '[Image omitted]');
            if (edit === 'a blank paragraph inserted before the logo') content.splice(index, 0, { type: 'paragraph', content: [] });
            else if (edit === 'text added after the logo') children.splice(placeholder + 1, 0, { type: 'text', text: ' Thanks.' });
            else if (edit === 'the logo moved to the top') content.unshift({ type: 'paragraph', content: children.splice(placeholder, 1) });
            else children.splice(placeholder, 1);
          });
          const preview = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
          assert.equal(preview?.changes, true, 'the preview shows the edit');
          const written = await measure(w, w.pollJira);
          assert.equal(written.freshDescriptionWrites, 1, 'the edit is written once');
          assert.equal(written.freshUploads + written.jiraUploads, 0, 'the edit uploads nothing');
          const description = String(w.ticket().description);
          assertOriginalTags(description, html.replace(logo, ''));
          if (edit === 'the logo removed') assert.ok(!description.includes(logo) && !/\[Image omitted\]/.test(description), `the logo is removed: ${description}`);
          else assert.ok(description.includes(logo), `the logo is kept: ${description}`);
          if (edit === 'the logo moved to the top') assert.ok(description.indexOf(logo) < description.indexOf('data-id="42"'), `the logo moved: ${description}`);
          if (edit === 'text added after the logo') assert.match(description, /Thanks\./);
          await assertNoEcho(w, 'after the edit');
        });
      }
    }
  }
}

// --- Helpers ---

test('imagesAsPlaceholders: a transferred image takes the label of its Jira copy over its alt; transferredOnly leaves other images', () => {
  const html = '<p><img src="https://x/42" data-id="42" alt="error screen.png"></p><p><img src="https://x/43" data-id="43" alt="other.png"></p>';
  const transferred = (attribs: Record<string, string>) => attribs['data-id'] === '42' ? 'inline_image.sync-a.png' : undefined;
  assert.equal(imagesAsPlaceholders(html, { transferred }),
    '<p><em>[Image: inline_image.sync-a.png]</em></p><p><em>[Image: other.png]</em></p>');
  assert.equal(imagesAsPlaceholders(html, { transferred, byDataId: { '43': 'from-lookup.png' }, transferredOnly: true }),
    '<p><em>[Image: inline_image.sync-a.png]</em></p><p><img src="https://x/43" data-id="43" alt="other.png"></p>');
  assert.equal(imagesAsPlaceholders(html, { transferredOnly: true }), html, 'nothing transferred: nothing changes');
  assert.equal(imagesAsPlaceholders(html), '<p><em>[Image: error screen.png]</em></p><p><em>[Image: other.png]</em></p>', 'without a lookup: the alt');
});

test('restoreTransferredImages: the placeholders of tied copies become the exact Freshworks tags, wherever Jira holds them', () => {
  const tag = '<img src="https://x/42?token=a$1" data-id="42" alt="error screen.png" width="300">';
  const target = `<p>The app shows: ${tag} Please help.</p>`;
  const labels = (attribs: Record<string, string>) => attribs['data-id'] === '42' ? 'inline_image.sync-a&b.png' : undefined;
  const placeholder = '[Image: inline_image.sync-a&amp;b.png]';
  // A media node, italic text in a list item, and the marks of the image's position around it, in either order.
  assert.equal(restoreTransferredImages(`<p>Text</p><p><em>${placeholder}</em></p>`, target, labels), `<p>Text</p><p>${tag}</p>`);
  assert.equal(restoreTransferredImages(`<ul><li><p><em>${placeholder}</em> after</p></li></ul>`, target, labels), `<ul><li><p>${tag} after</p></li></ul>`);
  assert.equal(restoreTransferredImages(`<p>See <em><a href="https://e/">${placeholder}</a></em></p>`, target, labels), `<p>See <a href="https://e/">${tag}</a></p>`);
  assert.equal(restoreTransferredImages(`<p><strong><em>${placeholder}</em></strong></p>`, target, labels), `<p><strong>${tag}</strong></p>`);
  assert.equal(restoreTransferredImages(`<p><em>${placeholder}</em></p><p><em>${placeholder}</em></p>`, `${target}<p>${tag}</p>`, labels),
    `<p>${tag}</p><p>${tag}</p>`, 'the same tag twice: every placeholder of its copy');
  // What is left as it is.
  const html = `<p><em>${placeholder}</em></p>`;
  assert.equal(restoreTransferredImages(`<p><strong>${placeholder}</strong></p>`, target, labels), `<p><strong>${placeholder}</strong></p>`, 'not italic: not ours');
  assert.equal(restoreTransferredImages(`<p>${placeholder}</p>`, target, labels), `<p>${placeholder}</p>`, 'plain text: not ours');
  assert.equal(restoreTransferredImages('<p><em>[Image: other.png]</em></p>', target, labels), '<p><em>[Image: other.png]</em></p>', 'not tied');
  assert.equal(restoreTransferredImages(html, '<p>The image is gone</p>', labels), html, 'Freshworks no longer holds the tag');
  assert.equal(restoreTransferredImages(html, `${target}<p>${tag.replace('300', '200')}</p>`, labels), html,
    'two different tags tied to one copy: which one the placeholder shows is unknown');
  assert.equal(restoreTransferredImages(html, target, () => undefined), html, 'nothing tied');
  // A src signed for one read takes the page URL of a verified attachment; an unsigned one, or one without it, stays.
  const page = () => 'https://x/helpdesk/attachments/42';
  assert.equal(restoreTransferredImages(html, target, labels, page), `<p>${tag.replace('https://x/42?token=a$1', page())}</p>`);
  const unsigned = tag.replace('?token=a$1', '?b=1&amp;a=2');
  assert.equal(restoreTransferredImages(html, `<p>${unsigned}</p>`, labels, page), `<p>${unsigned}</p>`);
  assert.equal(restoreTransferredImages(html, target, labels, () => undefined), `<p>${tag}</p>`);
  assert.equal(restoreTransferredImages(html, `${target}<p>${tag.replace('token=a', 'token=b')}</p>`, labels, page),
    `<p>${tag.replace('https://x/42?token=a$1', page())}</p>`, 'the same image signed differently is one tag');
});

// The src is found by reading the attributes in order: ` src=` inside the quoted value of an earlier attribute (an alt
// text, a title) is that value, not the attribute, and every other byte of the tag stays as it was read.
test('restoreTransferredImages: the page URL replaces the src attribute, never text inside another attribute', () => {
  const page = () => 'https://x/helpdesk/attachments/42';
  const labels = (attribs: Record<string, string>) => attribs['data-id'] === '42' ? 'copy.png' : undefined;
  const html = '<p><em>[Image: copy.png]</em></p>';
  for (const [tag, expected] of [
    ['<img alt="shot src=here" src="https://x/inline/attachment?token=abc" data-id="42">', `<img alt="shot src=here" src="${page()}" data-id="42">`],
    ['<img title=\'see src = docs\' class="a src=b" src="https://x/inline/attachment?token=abc" data-id="42">',
      `<img title='see src = docs' class="a src=b" src="${page()}" data-id="42">`],
    ['<img alt=\'shot src="x"\' src=\'https://x/inline/attachment?token=abc\' data-id="42">', `<img alt='shot src="x"' src="${page()}" data-id="42">`],
    ['<img data-id="42" src=https://x/inline/attachment?token=abc alt="a">', `<img data-id="42" src="${page()}" alt="a">`],
    ['<IMG ALT="x src=y" SRC = "https://x/inline/attachment?token=abc" DATA-ID="42">', `<IMG ALT="x src=y" SRC = "${page()}" DATA-ID="42">`],
    ['<img/src="https://x/inline/attachment?token=abc"\ndata-src="https://x/a?token=b" data-id="42">', `<img/src="${page()}"\ndata-src="https://x/a?token=b" data-id="42">`],
    ['<img data-src="https://x/a?token=b" src="https://x/inline/attachment?token=abc" data-id="42">',
      `<img data-src="https://x/a?token=b" src="${page()}" data-id="42">`]
  ] as const) {
    assert.equal(restoreTransferredImages(html, `<p>${tag}</p>`, labels, page), `<p>${expected}</p>`, tag);
  }
});

test('omittedImagesAsPlaceholders: the recorded images become [Image omitted] only while Freshworks holds exactly them, in order', () => {
  const logo = '<img src="https://www.acme-corp.com/logo.png?utm=mail" alt="Acme Corp">';
  const banner = '<img src="https://www.acme-corp.com/banner.png" alt="Banner">';
  const tied = '<img src="https://x/helpdesk/attachments/42" data-id="42">';
  const key = (tag: string) => omittedImageKey({ src: /src="([^"]*)"/.exec(tag)![1] });
  const html = `<p>Hi ${tied} there</p><p><strong>${logo}</strong></p><p>${banner}</p>`;
  assert.equal(omittedImagesAsPlaceholders(html, [key(logo), key(banner)]),
    `<p>Hi ${tied} there</p><p><strong><em>[Image omitted]</em></strong></p><p><em>[Image omitted]</em></p>`, 'the write\'s placeholder, in place');
  assert.equal(omittedImagesAsPlaceholders(html, undefined), html, 'nothing recorded');
  assert.equal(omittedImagesAsPlaceholders(html, [key(banner), key(logo)]), html, 'Freshworks holds them in another order');
  assert.equal(omittedImagesAsPlaceholders(html, [key(logo)]), `<p>Hi ${tied} there</p><p><strong><em>[Image omitted]</em></strong></p><p>${banner}</p>`,
    'an image that is not recorded stays a tag');
  assert.equal(omittedImagesAsPlaceholders(`${html}<p>${logo}</p>`, [key(logo), key(banner)]), `${html}<p>${logo}</p>`, 'a recorded image added again');
  assert.equal(omittedImagesAsPlaceholders(`<p>${logo}</p>`, [key(logo), key(banner)]), `<p>${logo}</p>`, 'a recorded image is gone');
});

test('transferredDescriptionImages: key, Jira filename and Jira attachment id (when known); undefined when nothing has a key', () => {
  assert.deepEqual(transferredDescriptionImages([{ filename: 'a.png', jiraAttachmentId: '1', key: 'k1' }, { filename: 'b.png', jiraAttachmentId: null },
    { filename: 'c.png', jiraAttachmentId: null, key: 'k3' }]), [['k1', 'a.png', '1'], ['k3', 'c.png']]);
  assert.equal(transferredDescriptionImages([{ filename: 'b.png', jiraAttachmentId: null }]), undefined);
  assert.equal(transferredDescriptionImages(undefined), undefined);
});

test('processFreshHtmlImagesForJira: each transferred image carries the omittedImageKey of its tag', async () => {
  const fresh: any = { downloadAttachment: async () => PNG };
  const jira: any = { addAttachment: async (_key: string, filename: string) => [{ id: '901', filename }] };
  const result = await new InlineImageService().processFreshHtmlImagesForJira(
    '<p><img src="https://x.test/a.png?token=1" alt="a"></p><p><img src="https://x.test/b.png" data-id="7"></p>', 'P-1', jira, fresh);
  assert.deepEqual(result.media.map(item => item.key), [omittedImageKey({ src: 'https://x.test/a.png' }), omittedImageKey({ 'data-id': '7' })]);
});

test('descriptionAsWrittenToJira: equals what processFreshHtmlImagesForJira and the media embedding leave in Jira, rendered back', async () => {
  const fresh: any = { downloadAttachment: async (url: string) => url.endsWith('/43') ? SECOND_PNG : PNG };
  let uploads = 0;
  const jira: any = { addAttachment: async (_key: string, filename: string) => [{ id: String(901 + uploads++), filename }] };
  const img = '<img src="https://test.freshservice.com/helpdesk/attachments/42" data-id="42" alt="error screen.png">';
  const second = '<img src="https://test.freshservice.com/helpdesk/attachments/43" data-id="43" alt="second.png">';
  for (const html of [
    `<p>The app shows: ${img} Please help.</p>`, `<div>The app shows: ${img} Please help.</div>`, `<p>${img} first</p>`, `<p>last ${img}</p>`,
    `<p>The app shows:</p><p>${img}</p><p>Please help.</p>`, `<div><span>${img}</span><br>\n</div>`, `<ul><li><p>${img}</p></li></ul>`,
    `<p>See <a href="https://example.com/">${img}</a> here.</p>`, `<blockquote><p>The app shows: ${img} Please help.</p></blockquote>`,
    `<table><tbody><tr><td><p>${img}</p></td></tr></tbody></table>`, `<p style="font-weight: bold">The app shows: ${img} Please help.</p>`,
    `<div style="font-weight: bold">The app shows: ${img} Please help.</div>`, `<p>First ${img} then ${second} end.</p>`
  ]) {
    const write = await new InlineImageService().processFreshHtmlImagesForJira(html, 'P-1', jira, fresh);
    assert.equal(write.media.length, html.split('<img').length - 1, `precondition: every image was transferred: ${html}`);
    const labels = new Map(write.media.map(item => [item.key, item.filename]));
    const ids = new Map(write.media.map(item => [item.filename, mediaUuid(String(item.jiraAttachmentId))]));
    const stored = adfToHtml(embedInlineMedia(descriptionToAdf(write.transformedHtml), ids));
    assert.equal(descriptionAsWrittenToJira(html, { transferred: attribs => labels.get(omittedImageKey(attribs)) }), stored, html);
  }
  const html = `<p>The app shows: ${img} Please help.</p>`;
  const tied = (attribs: Record<string, string>) => attribs['data-id'] === '42' ? 'inline_image.sync-a.png' : undefined;
  assert.equal(descriptionAsWrittenToJira(html, { transferred: () => undefined }), undefined, 'nothing tied');
  assert.equal(descriptionAsWrittenToJira(html, () => 'error screen.png'), undefined, 'a function lookup ties nothing');
  assert.equal(descriptionAsWrittenToJira(`${html}<p><img src="https://x/43"></p>`, { transferred: tied }), undefined,
    'an image left without a label would lose its identity in the round trip');
  assert.equal(descriptionAsWrittenToJira(`${html}<p><img src="https://x/43" alt="b.png"></p>`, { transferred: tied, transferredOnly: true }), undefined,
    'images off: an untied image keeps no label');
  assert.match(String(descriptionAsWrittenToJira(`${html}<p><img src="https://x/43" alt="b.png"></p>`, { transferred: tied })), /<em>\[Image: b\.png\]<\/em>/,
    'an untied image with a label is a placeholder, as in imagesAsPlaceholders');
});

/** The Freshworks image of comparison(): attachment 42. */
const ORIGINAL_TAG = '<img src="https://test.freshservice.com/helpdesk/attachments/42" data-id="42" alt="error screen.png">';

/** freshDescriptionToWrite with fake providers: one Freshworks image (data-id 42) and Jira holding its copy 901. */
function comparison(options: { registry?: Array<[string, number | null]>; recorded?: TransferredDescriptionImage[]; jiraAttachments?: Array<[string, string]>; images?: boolean; target?: string } = {}) {
  const synced = 'inline_image.sync-0123456789abcdef01234567.png';
  const target: any = { id: 7, description: options.target ?? `<p>The app shows:</p><p>${ORIGINAL_TAG}</p><p>Please help.</p>`, attachments: [] };
  const attachments = (options.jiraAttachments ?? [['901', synced]]).map(([id, filename]) => ({ id, filename, size: 9, content: `https://test.atlassian.net/attachments/${id}` }));
  const db: any = { getSyncedFreshAttachmentIds: () => new Map(options.registry ?? [['901', 42]]), getSyncedAttachmentName: () => undefined };
  const link: any = { id: 'link', metadata: { transferredDescriptionImages: options.recorded } };
  const integration: any = { syncInlineImages: options.images !== false, fieldMappings: [] };
  const jiraClient: any = { getAttachmentMediaId: async (id: string) => mediaUuid(id) };
  const freshClient: any = { getAttachmentPageUrl: (id: number) => `https://test.freshservice.com/helpdesk/attachments/${id}` };
  /** Jira description: the paragraphs around one media node (`media` = attachment id and alt, or none). */
  const jira = (media: [string, string] | undefined, extra?: string) => {
    const content: any[] = [{ type: 'paragraph', content: [{ type: 'text', text: 'The app shows:' }] }];
    if (media) content.push({ type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: mediaUuid(media[0]), collection: '', alt: media[1] } }] });
    content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Please help.' }] });
    if (extra) content.push({ type: 'paragraph', content: [{ type: 'text', text: extra }] });
    return { type: 'doc', version: 1, content };
  };
  const write = (description: any, proposed: any = adfToHtml(description)) => {
    const issue: any = { key: 'P-1', fields: { description, attachment: attachments } };
    return freshDescriptionToWrite(db, issue, 'P-1', link, jiraClient, freshClient, integration, proposed, target);
  };
  return { synced, jira, write };
}

test('freshDescriptionToWrite: the Freshworks image and the media node of its Jira copy are the same description', async () => {
  const c = comparison();
  assert.equal(await c.write(c.jira(['901', c.synced])), undefined, 'tied through the registry');
  assert.equal(await comparison({ images: false }).write(c.jira(['901', c.synced])), undefined, 'with syncInlineImages off too');
  const recorded = comparison({ registry: [['901', null]], recorded: [[omittedImageKey({ 'data-id': '42' }), c.synced]] });
  assert.equal(await recorded.write(c.jira(['901', c.synced])), undefined, 'no Freshworks id: tied through the recorded key');
});

test('freshDescriptionToWrite: false-positive guards (genuine Jira changes and unproven ties are written)', async () => {
  const c = comparison();
  const key = omittedImageKey({ 'data-id': '42' });
  const edit = await c.write(c.jira(['901', c.synced], 'Added in Jira.'));
  assert.match(String(edit), /Added in Jira\./, 'a text edit is written');
  assert.ok(String(edit).includes(ORIGINAL_TAG), `the text edit keeps the original tag: ${edit}`);
  assert.notEqual(await c.write(c.jira(undefined)), undefined, 'an image removal is written');
  const replaced = comparison({ jiraAttachments: [['901', c.synced], ['950', 'new.png']] });
  assert.match(String(await replaced.write(c.jira(['950', 'new.png']))), /\[Image: new\.png\]/, 'an image replacement is written');
  assert.notEqual(await comparison({ jiraAttachments: [] }).write(c.jira(['901', c.synced])), undefined, 'the Jira copy is gone: no tie');
  assert.notEqual(await comparison({ registry: [['901', null]] }).write(c.jira(['901', c.synced])), undefined, 'no Freshworks id and nothing recorded: no tie');
  // Both recording orders: a first-wins or last-wins map would tie the file recorded first or last.
  for (const recorded of [[[key, c.synced], [key, 'second.png']], [[key, 'second.png'], [key, c.synced]]] as Array<Array<[string, string]>>) {
    const ambiguous = comparison({ registry: [['901', null]], jiraAttachments: [['901', c.synced], ['902', 'second.png']], recorded });
    assert.notEqual(await ambiguous.write(c.jira(['901', c.synced])), undefined, `a key recorded for two files ties neither: ${JSON.stringify(recorded)}`);
  }
  const missing = comparison({ registry: [['901', null]], jiraAttachments: [['902', 'second.png']], recorded: [[key, c.synced]] });
  assert.notEqual(await missing.write(c.jira(['901', c.synced])), undefined, 'a recorded file Jira no longer holds ties nothing');
  // With images off only transferred images are compared as placeholders: an untransferred image is no alt match.
  const off = comparison({ images: false, registry: [], jiraAttachments: [['950', 'error screen.png']] });
  assert.notEqual(await off.write(c.jira(['950', 'error screen.png'])), undefined, 'images off: a Jira media node named like the alt is still written');
});

test('freshDescriptionToWrite: a Jira edit restores the original tag in both modes, only where the copy and the tag are unambiguous', async () => {
  const c = comparison();
  const edit = (setup: Parameters<typeof comparison>[0], media: [string, string] = ['901', c.synced]) =>
    comparison(setup).write(c.jira(media, 'Added in Jira.')).then(String);
  for (const images of [true, false]) {
    const at = `syncInlineImages ${images}`;
    const restored = await edit({ images });
    assert.ok(restored.includes(ORIGINAL_TAG) && !restored.includes('[Image:'), `${at}: the original tag: ${restored}`);
    const recorded = await edit({ images, registry: [['901', null]], recorded: [[omittedImageKey({ 'data-id': '42' }), c.synced]] });
    assert.ok(recorded.includes(ORIGINAL_TAG), `${at}: no Freshworks id, tied through the recorded key: ${recorded}`);
    // Left to the earlier behaviour: the tag cannot be told apart, or there is no tag to restore.
    const shared = await edit({ images, jiraAttachments: [['901', c.synced], ['902', c.synced]] });
    assert.ok(!shared.includes(ORIGINAL_TAG), `${at}: a filename two Jira attachments share does not tell which one the placeholder shows: ${shared}`);
    const replaced = await edit({ images, registry: [['901', null]], recorded: [[omittedImageKey({ 'data-id': '42' }), c.synced]],
      jiraAttachments: [['950', c.synced]] }, ['950', c.synced]);
    assert.ok(!replaced.includes(ORIGINAL_TAG), `${at}: a new Jira attachment that took the copy's filename is not the copy: ${replaced}`);
    // The recorded Jira id names the copy: a registry row of the new attachment does not make it the copy.
    const key = omittedImageKey({ 'data-id': '42' });
    const withId = await edit({ images, registry: [['901', null]], recorded: [[key, c.synced, '901']] });
    assert.ok(withId.includes(ORIGINAL_TAG), `${at}: tied through the recorded key and the copy's Jira id: ${withId}`);
    for (const registry of [[['901', 42], ['950', 501]], [['901', null], ['950', null]]] as Array<Array<[string, number | null]>>) {
      const sent = await edit({ images, registry, recorded: [[key, c.synced, '901']], jiraAttachments: [['950', c.synced]] }, ['950', c.synced]);
      assert.ok(!sent.includes(ORIGINAL_TAG), `${at}: a new attachment under the copy's filename, registered as ${JSON.stringify(registry)}, is not the copy: ${sent}`);
    }
    // Recorded before JFSHD-105 (no Jira id): only a registry row without a Freshworks id, as the transfer of an image
    // without provider metadata writes it, names the copy; a file sent to Freshworks carries its note attachment's id.
    const legacy = await edit({ images, registry: [['901', 42], ['950', 501]], recorded: [[key, c.synced]], jiraAttachments: [['950', c.synced]] }, ['950', c.synced]);
    assert.ok(!legacy.includes(ORIGINAL_TAG), `${at}: recorded without the Jira id, a new attachment sent to Freshworks is not the copy: ${legacy}`);
    const twoTags = await edit({ images, target: `<p>The app shows:</p><p>${ORIGINAL_TAG}</p><p>${ORIGINAL_TAG.replace('>', ' width="10">')}</p><p>Please help.</p>` });
    assert.ok(!twoTags.includes(ORIGINAL_TAG), `${at}: two different tags tied to one copy: ${twoTags}`);
    const gone = await edit({ images, target: '<p>The app shows:</p><p>Please help.</p>' });
    assert.doesNotMatch(gone, /data-id="42"/, `${at}: Freshworks no longer holds the tag: ${gone}`);
    assert.doesNotMatch(await edit({ images }, ['901', '']), /data-id="42"/,
      `${at}: Jira dropped the media alt, so the placeholder shows the media id and ties nothing (remainder (2))`);
  }
});

test('freshDescriptionToWrite: an image inside a block equals the blocks the Freshworks -> Jira write gave it, and edits around it are written', async () => {
  const img = '<img src="https://test.freshservice.com/helpdesk/attachments/42" data-id="42" alt="error screen.png">';
  const para = (text?: string) => ({ type: 'paragraph', content: text === undefined ? [] : [{ type: 'text', text }] });
  const media = (id: string, alt: string) =>
    ({ type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: mediaUuid(id), collection: '', alt } }] });
  const doc = (...content: any[]) => ({ type: 'doc', version: 1, content });
  const jiraAttachments: Array<[string, string]> = [['901', 'inline_image.sync-0123456789abcdef01234567.png'], ['950', 'new.png']];
  const copy = () => media('901', comparison().synced);
  // What the write stores in Jira: the block split around the media node and, on Freshservice, an empty paragraph
  // after text that followed the image (htmlparser2 closes the <p> at the placeholder's <p>; the stray </p> adds one).
  const shapes: Array<[string, string, any[]]> = [
    ['Freshservice, image in the middle', `<p>The app shows: ${img} Please help.</p>`, [para('The app shows: '), copy(), para(' Please help.'), para()]],
    ['Freshdesk, image in the middle', `<div>The app shows: ${img} Please help.</div>`, [para('The app shows: '), copy(), para(' Please help.')]],
    ['Freshservice, image first', `<p>${img} The app shows this.</p>`, [copy(), para(' The app shows this.'), para()]],
    ['Freshdesk, image first', `<div>${img} The app shows this.</div>`, [copy(), para(' The app shows this.')]],
    ['Freshservice, image last', `<p>The app shows: ${img}</p>`, [para('The app shows: '), copy()]],
    ['Freshdesk, image last', `<div>The app shows: ${img}</div>`, [para('The app shows: '), copy()]]
  ];
  // Jira changes to the stored middle shape (index 0 Freshservice, 1 Freshdesk) are written; blank lines count too.
  const changes: Array<[number, string, any[]]> = [
    [0, 'text edit', [para('The app shows: '), copy(), para(' Please help, urgent.'), para()]],
    [0, 'added paragraph', [para('The app shows: '), copy(), para(' Please help.'), para(), para('Added.')]],
    [0, 'image removed', [para('The app shows: '), para(' Please help.'), para()]],
    [0, 'image replaced', [para('The app shows: '), media('950', 'new.png'), para(' Please help.'), para()]],
    [0, 'blocks reordered', [para(' Please help.'), copy(), para('The app shows: '), para()]],
    [0, 'blank paragraph added next to the media node', [para('The app shows: '), para(), copy(), para(' Please help.'), para()]],
    [0, 'trailing empty paragraph removed', [para('The app shows: '), copy(), para(' Please help.')]],
    [0, 'blank paragraph added after the paragraph that follows the image', [para('The app shows: '), copy(), para(' Please help.'), para(), para()]],
    [1, 'blank paragraph added next to the media node', [para('The app shows: '), para(), copy(), para(' Please help.')]],
    [1, 'blank paragraph added after the paragraph that follows the image', [para('The app shows: '), copy(), para(' Please help.'), para()]]
  ];
  for (const images of [true, false]) {
    const at = `syncInlineImages ${images}`;
    for (const [shape, target, stored] of shapes) {
      assert.equal(await comparison({ images, target, jiraAttachments }).write(doc(...stored)), undefined, `${at}: ${shape}, as stored`);
    }
    for (const [index, change, content] of changes) {
      const [shape, target] = shapes[index];
      assert.notEqual(await comparison({ images, target, jiraAttachments }).write(doc(...content)), undefined, `${at}: ${shape}, ${change}`);
    }
    const untied = comparison({ images, target: shapes[0][1], registry: [] });
    assert.notEqual(await untied.write(doc(...shapes[0][2])), undefined, `${at}: no tie, no equality`);
  }
});

test('freshDescriptionToWrite: a non-string value from a custom mapping is compared as text, not thrown on', async () => {
  for (const images of [true, false]) {
    const c = comparison({ images });
    for (const value of [42, ['a', 'b'], null]) {
      assert.deepEqual(await c.write(c.jira(['901', c.synced]), value), value, `syncInlineImages ${images}, value ${JSON.stringify(value)}`);
    }
  }
});
