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
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import type { FreshConfig } from '../types/index.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/**
 * JFSHD-100: a Freshworks -> Jira creation writes every `<img>` of the ticket description to Jira as unmarked
 * "[Image: <alt or attached>]" text. When the step that replaces it with real media is skipped (recovered creation)
 * or suppressed, a later Jira -> Freshworks description write must recognise that text as the engine's own lossy
 * rendering of the `<img>` still held by Freshworks and must not write it over the image.
 * Real database, API routes, SyncEngine and QueueWorker; only the provider clients are fakes.
 */

type Platform = FreshConfig['platform'];
type ImageKind = 'alt' | 'link' | 'plain';

const TOKEN = 'placeholder-echo-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const MEDIA_UUID = '33333333-3333-4333-8333-333333333333';
const status = (name: string) => ({ name, id: name === 'Done' ? '3' : '1', statusCategory: { key: name === 'Done' ? 'done' : 'new' } });

const imageSrc = (platform: Platform) => `https://test.${platform}.com/helpdesk/attachments/42`;

/** Freshworks description HTML with one inline image; Freshdesk serialises paragraphs as divs. */
function ticketHtml(platform: Platform, kind: ImageKind): string {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const b = (inner: string) => `<${block}>${inner}</${block}>`;
  const src = imageSrc(platform);
  if (kind === 'alt') return `${b('The app shows:')}${b(`<img src="${src}" data-id="42" alt="error screen.png">`)}${b('Please help.')}`;
  if (kind === 'link') return b(`See <a href="https://reports.example.com/r/1"><img src="${src}" data-id="42" alt="report"></a> for details.`);
  return `${b('Broken:')}${b(`<img src="${src}" data-id="42">`)}`;
}

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Waiting for customer', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false, syncAttachments: false,
    syncInlineImages: true, pairingCommentEnabled: false, workingOnWeekends: true, ...over };
}

async function world(t: TestContext, options: { platform?: Platform; html: string; over?: Record<string, unknown>; loseJiraCreate?: boolean }) {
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
  const counts = { jiraDescriptionWrites: 0, jiraUploads: 0, freshDescriptionWrites: 0, freshDownloads: 0 };
  const freshPayloads: any[] = [];
  const state = { loseJiraCreate: options.loseJiraCreate === true, failDownloads: 0 };

  let issue: any = null;
  const ticket: any = { id: 7, subject: 'Login fails', description: options.html, description_text: '', status: 3, priority: 2, responder_id: 66,
    type: 'Incident', tags: [], custom_fields: {}, updated_at: stamp(),
    attachments: [{ id: 42, name: 'error_screen.png', content_type: 'image/png', size: PNG.length, attachment_url: imageSrc(platform) }] };

  const jiraClient: any = {
    createIssue: async (p: any) => {
      issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: p.summary,
        description: descriptionToAdf(p.description), status: status('Open'), priority: { name: p.priorityName ?? 'Medium' }, assignee: null,
        labels: [], attachment: [], updated: stamp() } };
      if (state.loseJiraCreate) { state.loseJiraCreate = false; throw new Error('socket hang up'); }
      return { id: issue.id, key: issue.key };
    },
    findCreationMarker: async (marker: string) => issue && adfToText(issue.fields.description).includes(marker) ? [{ id: issue.id, key: issue.key }] : [],
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, name: string) => {
      if (issue.fields.status.name !== name) { issue.fields.status = status(name); issue.fields.updated = stamp(); }
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      Object.assign(issue.fields, structuredClone(fields));
      // The description arrives as the third argument or, from the creation-marker cleanup, as an ADF field.
      if (description !== undefined || fields?.description !== undefined) counts.jiraDescriptionWrites++;
      if (description !== undefined) {
        issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
      }
      issue.fields.updated = stamp();
    },
    addAttachment: async (_key: string, filename: string, bytes: Buffer) => {
      counts.jiraUploads++;
      const attachment = { id: String(900 + counts.jiraUploads), filename, size: bytes.length, content: `https://test.atlassian.net/attachments/${900 + counts.jiraUploads}` };
      issue.fields.attachment.push(attachment);
      issue.fields.updated = stamp();
      return [attachment];
    },
    getAttachmentMediaId: async () => MEDIA_UUID,
    downloadAttachment: async () => PNG,
    matchesIssueJql: async () => true,
    getComments: async () => [],
    addComment: async () => ({ id: '9000' })
  };
  const freshClient: any = {
    createTicket: async () => { throw new Error('unexpected Freshworks creation'); },
    getUpdatedTickets: async () => [structuredClone(ticket)],
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      freshPayloads.push(structuredClone(payload));
      if (payload.description !== undefined) counts.freshDescriptionWrites++;
      const { responderId, customFields, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest));
      if (responderId !== undefined) ticket.responder_id = responderId;
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...customFields };
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    },
    downloadAttachment: async (url: string) => {
      // The download policy rejects hosts other than the Freshworks domain (e.g. an email-signature logo) unfetched.
      if (!url.startsWith(`https://test.${platform}.com/`)) throw new Error('Attachment host rejected');
      counts.freshDownloads++;
      if (state.failDownloads > 0) { state.failDownloads--; throw Object.assign(new Error('download timed out'), { code: 'ETIMEDOUT' }); }
      return PNG;
    },
    getAttachmentPageUrl: (id: number) => `https://test.${platform}.com/helpdesk/attachments/${id}`,
    getTicketUrl: (id: number) => `https://test.${platform}.com/a/tickets/${id}`,
    getConversations: async () => [],
    addNote: async () => ({ id: 8000 }),
    addAttachmentAsNote: async () => { throw new Error('unexpected Freshworks attachment upload'); }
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
  const pollJira = () => push({ direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  const pollFresh = () => push({ direction: 'FRESH_TO_JIRA', freshTicketId: 7 });
  /** POST /api/sync/manual, then lets the worker run the queued job. */
  const manual = async (body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/sync/manual', headers: admin, payload: { integrationId: 'rule', ...body } });
    assert.equal(response.statusCode, 200, response.body);
    await drain();
    return db.getQueueJob(response.json().jobId)!;
  };
  /** POST /api/integrations/rule/resync (one RESYNC_LINK job per link), then lets the worker run it. */
  const resync = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/resync', headers: admin });
    assert.equal(response.statusCode, 202, response.body);
    await drain();
  };
  const preview = async (body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/integrations/rule/preview', headers: admin, payload: body });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const link = () => db.getSyncLinkByFreshId(ids.freshConnectionId, 7);
  const logs = (pattern: string) => (raw.prepare('SELECT status, message FROM sync_logs WHERE message LIKE ? ORDER BY rowid').all(`%${pattern}%`) as any[]);
  /** A Jira user edits the issue: `edit` changes its fields, the updated time moves on. */
  const editJira = (edit: (fields: any) => void) => { edit(issue.fields); issue.fields.updated = stamp(); };
  /** The Freshworks -> Jira creation run, called directly like the poller's first attempt and its retry. */
  const createFromFresh = () => engine.handleFreshEvent({ integrationId: 'rule', triggerSource: 'POLLING', ticket: { id: 7 } });

  /**
   * A Freshworks -> Jira creation recovered without a saved snapshot (legacy intent, or one purged by retention):
   * the Jira issue holds what the creation request sent, i.e. the ticket description with `[Image: ...]` text and the
   * creation marker. The pair is then in review (NEEDS_REVIEW).
   */
  const reviewPair = async () => {
    const intent = db.beginCreationIntent('FRESH_TO_JIRA', '7', 'rule', ids.freshConnectionId);
    issue = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: ticket.subject,
      description: descriptionToAdf(`${ticket.description}<p>${intent.marker}</p>`), status: status('Open'), priority: { name: 'Medium' },
      assignee: null, labels: [], attachment: [], updated: stamp() } };
    db.setCreationIntentResult('FRESH_TO_JIRA', '7', { id: '1001', key: 'P-1' }, ids.freshConnectionId);
    assert.equal((await pollFresh()).status, 'COMPLETED');
    await drain();
    const pair = link()!;
    assert.ok(pair, 'the recovery saved the pair');
    assert.equal(pair.metadata?.creationRecoveryNeedsReview, true, 'the pair is in review');
    assert.match(adfToText(issue.fields.description), /\[Image: /, 'precondition: Jira holds the unmarked placeholder text');
    return pair;
  };

  return { db, ids, engine, counts, freshPayloads, state, drain, pollJira, pollFresh, manual, resync, preview, link, logs, editJira, createFromFresh,
    reviewPair, issue: () => issue, ticket: () => ticket };
}

type World = Awaited<ReturnType<typeof world>>;

/** The Freshworks description still holds the original `<img>` and none of our placeholder text. */
function assertImageKept(w: World, original: string, context: string) {
  const description = String(w.ticket().description);
  assert.doesNotMatch(description, /\[Image:/, `${context}: placeholder text written to Freshworks: ${description}`);
  assert.match(description, /<img\b[^>]*data-id="42"/, `${context}: <img> lost: ${description}`);
  assert.equal(description, original, `${context}: Freshworks description rewritten`);
}

// --- Variant (a): explicit resume from Jira of a recovered Freshworks creation in review ---

for (const platform of ['freshservice', 'freshdesk'] as const) {
  for (const syncInlineImages of [true, false]) {
    for (const kind of ['alt', 'link'] as const) {
      test(`(a) resume from Jira keeps the Freshworks <img> (${platform}, syncInlineImages ${syncInlineImages ? 'on' : 'off'}, image ${kind === 'alt' ? 'with alt text' : 'inside a link'})`, async t => {
        const html = ticketHtml(platform, kind);
        const w = await world(t, { platform, html, over: { syncInlineImages } });
        const pair = await w.reviewPair();
        const atReview = { ...w.counts };

        const job = await w.manual({ jiraKey: 'P-1', resumeCreationRecovery: true });
        assert.equal(job.status, 'COMPLETED');
        const resumed = w.link()!;
        assert.equal(resumed.id, pair.id);
        assert.equal(resumed.metadata?.creationRecoveryNeedsReview, undefined, 'the resume finished the review');
        assert.equal(resumed.metadata?.pendingCreationRecovery, undefined);
        assertImageKept(w, html, 'after the resume');
        // The resume itself writes the Jira description only to remove the creation marker.
        assert.equal(w.counts.jiraDescriptionWrites - atReview.jiraDescriptionWrites, 1, 'creation-marker cleanup only');
        assert.equal(w.counts.jiraUploads, atReview.jiraUploads);
        const before = { ...w.counts };

        // Echo: Freshworks poll, Jira poll, Freshworks poll. The resume left no Freshworks description baseline, so
        // with syncInlineImages the first Freshworks poll may transfer the image to Jira once (one upload, one write).
        for (const poll of [w.pollFresh, w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
        assertImageKept(w, html, 'after the polls');
        const jiraWrites = w.counts.jiraDescriptionWrites - before.jiraDescriptionWrites;
        const uploads = w.counts.jiraUploads - before.jiraUploads;
        assert.ok(jiraWrites <= 1, `Jira description writes: ${jiraWrites}`);
        assert.ok(uploads <= 1, `Jira uploads: ${uploads}`);
        assert.equal(jiraWrites, uploads, 'a Jira description write only comes with the image transfer');
        assert.equal(w.counts.freshDescriptionWrites - before.freshDescriptionWrites, 0, 'no Freshworks description write');
      });
    }
  }
}

test('(a) resume from Jira keeps an image without alt text ("[Image: attached]")', async t => {
  const html = ticketHtml('freshservice', 'plain');
  const w = await world(t, { html });
  await w.reviewPair();
  assert.match(adfToText(w.issue().fields.description), /\[Image: attached\]/);
  assert.equal((await w.manual({ jiraKey: 'P-1', resumeCreationRecovery: true })).status, 'COMPLETED');
  assertImageKept(w, html, 'after the resume');
  assert.ok(w.freshPayloads.every(payload => payload.description === undefined), 'no Freshworks description in any update');
});

test('(a) resume from Jira under FRESH_WINS keeps the <img> as well (MANUAL bypasses the policy)', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html, over: { conflictResolution: 'FRESH_WINS' } });
  await w.reviewPair();
  assert.equal((await w.manual({ jiraKey: 'P-1', resumeCreationRecovery: true })).status, 'COMPLETED');
  assertImageKept(w, html, 'after the resume');
});

test('(a) rule preview from Jira of the pair in review agrees with the sync: the description does not change', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html });
  await w.reviewPair();
  const result = await w.preview({ jiraKey: 'P-1' });
  const description = result.fields.find((field: any) => field.field === 'description');
  assert.ok(description, 'the preview lists the description');
  assert.equal(description.changes, false, `preview proposes ${JSON.stringify(description.proposed)} over ${JSON.stringify(description.current)}`);
});

// --- Variant (b): lost creation response, Jira retitle suppresses the reconciliation, then a rule Resync ---

for (const syncInlineImages of [true, false]) {
  test(`(b) lost creation response + Jira retitle under LAST_WINS, then Resync with Jira newer keeps the <img> (syncInlineImages ${syncInlineImages ? 'on' : 'off'})`, async t => {
    const html = ticketHtml('freshservice', 'alt');
    const w = await world(t, { html, loseJiraCreate: true, over: { syncInlineImages } });
    await assert.rejects(w.createFromFresh(), /socket hang up/);
    await w.createFromFresh();
    assert.equal(w.link()!.metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA', 'recovered with a snapshot, follow-up pending');
    assert.equal(w.link()!.metadata?.creationRecoveryNeedsReview, undefined);

    w.editJira(fields => { fields.summary = 'Login fails on Safari'; });
    await w.drain();
    assert.equal(w.link()!.metadata?.pendingCreationRecovery, undefined, 'the follow-up completed the recovery');
    assert.equal(w.issue().fields.summary, 'Login fails on Safari', 'LAST_WINS kept the newer Jira title');
    assert.equal(w.counts.jiraUploads, 0, 'precondition: the image never reached Jira');
    assert.match(adfToText(w.issue().fields.description), /\[Image: error screen\.png\]/, 'precondition: Jira holds the placeholder text');

    for (const poll of [w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
    assert.equal(w.ticket().subject, 'Login fails on Safari', 'the Jira title reached Freshworks');
    assertImageKept(w, html, 'after the polls');

    // Any later Jira activity makes Jira the newer side; the rule Resync then forces a Jira -> Freshworks write.
    w.editJira(fields => { fields.labels = ['triaged']; });
    await w.resync();
    assertImageKept(w, html, 'after the Resync');
    assert.ok(w.freshPayloads.every(payload => payload.description === undefined), 'no Freshworks description in any update');
  });
}

test('(b) mixed description: an omitted image and an untransferred one; a forced Resync keeps both <img> tags', async t => {
  // The first image has no src, so the creation leaves it untransferred ("[Image: error screen.png]" text in Jira);
  // the download policy rejects the logo ("[Image omitted]", key in omittedDescriptionImages). Only after
  // restoreOmittedImages put the logo tag back does the Jira text equal the lossy rendering of the ticket.
  const html = '<p>See:</p><p><img alt="error screen.png"></p><p><img src="https://logo.example.com/sig.png" alt="logo"></p>';
  const w = await world(t, { html });
  await w.createFromFresh();
  await w.drain();
  assert.equal(w.link()!.metadata?.omittedDescriptionImages?.length, 1, 'precondition: the logo was omitted');
  const jiraText = adfToText(w.issue().fields.description);
  assert.match(jiraText, /\[Image: error screen\.png\]/, 'precondition: Jira holds the placeholder text');
  assert.match(jiraText, /\[Image omitted\]/, 'precondition: Jira holds the omitted-image text');
  assert.equal(w.counts.jiraUploads, 0);
  for (const poll of [w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');

  w.editJira(fields => { fields.labels = ['triaged']; });
  await w.resync();
  assert.equal(String(w.ticket().description), html, 'both <img> tags stay');
  assert.ok(w.freshPayloads.every(payload => payload.description === undefined), 'no Freshworks description in any update');
});

// --- Guards: genuine Jira edits and descriptions without images ---

test('guard: a genuine Jira description edit on a pair without images still reaches Freshworks', async t => {
  const w = await world(t, { html: '<p>Body text.</p>' });
  await w.createFromFresh();
  await w.drain();
  for (const poll of [w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 0, 'precondition: no echo after the creation');

  w.editJira(fields => { fields.description = descriptionToAdf('<p>Body text.</p><p>Added in Jira.</p>'); });
  assert.equal((await w.pollJira()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 1);
  assert.match(String(w.ticket().description), /Added in Jira\./);
  for (const poll of [w.pollFresh, w.pollJira]) assert.equal((await poll()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 1, 'no echo after the edit');
});

test('guard: descriptions without <img> are compared as before (forced Resync writes nothing when equal, literal "[Image: ...]" text is an edit)', async t => {
  const w = await world(t, { html: '<p>Body text.</p>' });
  await w.createFromFresh();
  await w.drain();

  // Forced Jira -> Freshworks write with equal descriptions: nothing to write.
  w.editJira(fields => { fields.labels = ['triaged']; });
  await w.resync();
  assert.equal(w.counts.freshDescriptionWrites, 0, 'an equal description is not written');

  // The Freshworks description has no <img>, so text that looks like our placeholder is the user's own content.
  w.editJira(fields => { fields.description = descriptionToAdf('<p>Body text. [Image: attached]</p>'); });
  assert.equal((await w.pollJira()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 1);
  assert.match(String(w.ticket().description), /Body text\. \[Image: attached\]/);
});

test('guard: a genuine Jira edit of a description whose transferred image is a Jira media node keeps the Freshworks <img>', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html });
  await w.createFromFresh();
  await w.drain();
  assert.equal(w.counts.jiraUploads, 1, 'precondition: the image was transferred at creation');
  assert.ok(JSON.stringify(w.issue().fields.description).includes('"mediaSingle"'), 'precondition: Jira holds a media node');
  for (const poll of [w.pollJira, w.pollFresh]) assert.equal((await poll()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 0, 'precondition: no echo after the creation');

  w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
  assert.equal((await w.pollJira()).status, 'COMPLETED');
  assert.equal(w.counts.freshDescriptionWrites, 1);
  const description = String(w.ticket().description);
  assert.match(description, /Added in Jira\./);
  assert.match(description, /<img\b/, `the transferred image stays an image: ${description}`);
  assert.doesNotMatch(description, /\[Image:/);
});

/**
 * Known remainder: the predicate compares whole descriptions, so it only matches while neither side changed since
 * the creation. A Freshworks agent edit during review (Freshworks polls do not reach Jira then) makes the Jira text
 * differ, and a resume from Jira writes it: the placeholder text replaces the <img> (the agent edit is overwritten,
 * as a resume from Jira means). Same with JIRA_WINS and a later Resync. This test pins that current behaviour.
 */
test('known remainder: a Freshworks description edit during review, then a resume from Jira, replaces the <img>', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html });
  await w.reviewPair();
  w.ticket().description = html.replace('Please help.', 'Please help ASAP.');
  w.ticket().updated_at = new Date(Date.parse(w.ticket().updated_at) + 1000).toISOString();

  const description = (await w.preview({ jiraKey: 'P-1' })).fields.find((field: any) => field.field === 'description');
  assert.equal(description.changes, true, 'the preview agrees: the description would be written');
  assert.equal((await w.manual({ jiraKey: 'P-1', resumeCreationRecovery: true })).status, 'COMPLETED');
  // Current (lossy) behaviour, documented as a known remainder:
  assert.equal(String(w.ticket().description), '<p>The app shows:</p><p>[Image: error screen.png]</p><p>Please help.</p>');
});

/**
 * Variant (c), out of scope for JFSHD-100 (known remainder): the image transfer failed at creation
 * (`pendingJiraDescription`), a Jira user then edits the description, so the Jira text holds the placeholder AND a
 * real edit. The edit is genuine and must reach Freshworks; restoring the original tag for the placeholder would need
 * positional matching (docs/project-pitfalls.md §3, §6). Today the placeholder text replaces the <img>. This test pins
 * that current behaviour; change it together with a decision on that remainder.
 */
test('known remainder (c): a genuine Jira edit next to the placeholder is delivered and the placeholder replaces the <img>', async t => {
  const html = ticketHtml('freshservice', 'alt');
  const w = await world(t, { html });
  w.state.failDownloads = 1;
  await assert.rejects(w.createFromFresh(), /Failed to transfer Freshworks description images/);
  assert.ok(w.link()!.metadata?.pendingJiraDescription, 'precondition: description image recovery pending');

  w.editJira(fields => { fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] }); });
  assert.equal((await w.pollFresh()).status, 'COMPLETED');
  assert.equal(w.logs('Skipped description image recovery because the Jira description changed after creation').length, 1);
  assert.equal(w.counts.jiraUploads, 0);
  assert.equal((await w.pollJira()).status, 'COMPLETED');

  const description = String(w.ticket().description);
  assert.match(description, /Added in Jira\./, 'the genuine edit reached Freshworks');
  // Current (lossy) behaviour, documented as out of scope:
  assert.match(description, /\[Image: error screen\.png\]/);
  assert.doesNotMatch(description, /<img\b/);
});
