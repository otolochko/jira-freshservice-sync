import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import type { FreshClient } from '../services/freshservice/freshClient.js';
import { downloadAttachment } from '../services/http/attachmentDownloader.js';
import { adfToHtml, descriptionToAdf } from '../services/jira/adfHelper.js';
import type { JiraClient } from '../services/jira/jiraClient.js';
import { omittedImageKey, restoreOmittedImages } from '../services/sync/inlineMediaEmbedding.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { FreshConfig, FreshTicket, IntegrationRule, JiraAttachment, JiraIssue } from '../types/index.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

/**
 * Freshworks descriptions with images the download policy rejects (never fetched): they must not block the
 * Jira description, must not echo, and the customer's original <img> must survive in Freshworks.
 */

const JIRA_KEY = 'P-1';
const TICKET_ID = 7;
const MEDIA_UUID = '33333333-3333-4333-8333-333333333333';
const INITIAL_TIME = '2026-01-01T00:00:00.000Z';
const PNG = Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1');
const LOGO = '<img src="https://www.acme-corp.com/logo.png?utm=mail" alt="Acme Corp" width="120">';
const OMITTED = '<em>[Image omitted]</em>';

function ruleWith(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Rejected description images', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings: [], issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: true,
    pairingCommentEnabled: false, workingOnWeekends: true, createdAt: INITIAL_TIME, updatedAt: INITIAL_TIME,
    ...overrides
  };
}

/** Jira drops the media alt and adds a width on save. */
function rewriteJiraMedia(description: Record<string, unknown>) {
  const readback = structuredClone(description);
  function visit(node: { type?: string; attrs?: Record<string, unknown>; content?: unknown[] }) {
    if (node.type === 'media' && node.attrs) {
      delete node.attrs.alt;
      node.attrs.width = 640;
    }
    node.content?.forEach(child => visit(child as Parameters<typeof visit>[0]));
  }
  visit(readback);
  return readback;
}

function fixture(t: TestContext, platform: FreshConfig['platform'], description: string) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule = ruleWith();
  const origin = `https://test.${platform}.com`;
  const ids = saveConnectedIntegration(db, rule, {
    jiraConnectionId: addJiraConnection(db),
    freshConnectionId: addFreshConnection(db, { config: { platform, domain: `test.${platform}.com` } })
  });
  const jiraFields = {
    summary: '', description: null as unknown, project: { key: 'P' }, issuetype: { name: 'Task' },
    status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, attachment: [] as JiraAttachment[], updated: INITIAL_TIME
  };
  const issue: JiraIssue = { id: '1', key: JIRA_KEY, fields: jiraFields };
  const ticket: FreshTicket = {
    id: TICKET_ID, subject: 'Mail from a customer', description,
    status: 2, priority: 2, responder_id: null, attachments: [], updated_at: INITIAL_TIME
  };
  const jiraUpdates: Array<Parameters<JiraClient['updateIssue']>> = [];
  const freshUpdates: Array<Parameters<FreshClient['updateTicket']>[1]> = [];
  const jiraUploads: string[] = [];
  const requested: string[] = [];
  let downloadError: Error | undefined;
  let clock = Date.parse(INITIAL_TIME);
  let token = 0;
  const nextTime = () => new Date(clock += 1000).toISOString();
  /** Freshworks re-signs the URLs of its own hosts on every read; foreign URLs are returned as stored. */
  const freshReadback = () => ({
    ...structuredClone(ticket),
    description: ticket.description?.replace(/(<img\b[^>]*?\bsrc=")(https:[^"]+)"/g, (whole, prefix: string, src: string) => {
      const url = new URL(src);
      if (!url.hostname.endsWith(`.${platform}.com`) || !url.searchParams.has('token')) return whole;
      url.searchParams.set('token', `t${++token}`);
      return `${prefix}${url}"`;
    })
  });

  const jira = {
    findCreationMarker: async () => [],
    transitionIssueToStatus: async () => true,
    createIssue: async ({ summary, description: created }) => {
      jiraFields.summary = summary;
      jiraFields.description = descriptionToAdf(created ?? '');
      return { id: '1', key: JIRA_KEY };
    },
    getComments: async () => [],
    getIssue: async () => structuredClone(issue),
    getAttachmentMediaId: async () => MEDIA_UUID,
    validateFieldsAgainstEditMeta: async (_key: string, fields: Record<string, unknown>) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (...args: Parameters<JiraClient['updateIssue']>) => {
      const [, fields, updated] = args;
      jiraUpdates.push(structuredClone(args));
      Object.assign(jiraFields, fields);
      if (updated !== undefined) jiraFields.description = rewriteJiraMedia(typeof updated === 'string' ? descriptionToAdf(updated) : updated);
      jiraFields.updated = nextTime();
    },
    addAttachment: async (_key: string, filename: string, bytes: Buffer) => {
      const attachment = { id: String(901 + jiraUploads.length), filename, size: bytes.length, content: `https://test.atlassian.net/attachments/${filename}` };
      jiraUploads.push(filename);
      jiraFields.attachment.push(attachment);
      jiraFields.updated = nextTime();
      return [attachment];
    }
  } satisfies Partial<JiraClient>;
  const fresh = {
    getTicket: async () => freshReadback(),
    getAttachmentPageUrl: (id: number) => `${origin}/helpdesk/attachments/${id}`,
    updateTicket: async (_id: number, payload: Parameters<FreshClient['updateTicket']>[1]) => {
      Object.assign(ticket, payload, { updated_at: nextTime() });
      freshUpdates.push(structuredClone(payload));
      return freshReadback();
    },
    getConversations: async () => [],
    addAttachmentAsNote: async () => { throw new Error('no upload to Freshworks is expected'); },
    // The real download policy decides; an accepted URL is answered by a fake network, a rejected one never reaches it.
    downloadAttachment: async (url: string, options?: { allowCredentialed?: boolean }) => {
      if (downloadError) throw downloadError;
      return downloadAttachment({
        url, baseUrl: origin, provider: 'fresh', freshPlatform: platform, authorization: 'Basic secret',
        allowCredentialed: options?.allowCredentialed,
        dependencies: {
          resolve: async () => [{ address: '93.184.216.34', family: 4 as const }],
          request: async (target: URL) => { requested.push(target.hostname + target.pathname); return { status: 200, headers: {}, body: PNG }; }
        } as never
      });
    }
  } satisfies Partial<FreshClient>;
  const jiraClient = jira as unknown as JiraClient;
  const freshClient = fresh as unknown as FreshClient;
  const engine = new SyncEngine(db);
  engine.getClients = () => ({ ...ids, jiraClient, freshClient });

  const f = {
    db, ticket, jiraFields, jiraUpdates, freshUpdates, jiraUploads, requested, origin,
    failDownloads(error?: Error) { downloadError = error; },
    editFreshDescription(html: string) { ticket.description = html; ticket.updated_at = nextTime(); },
    editFreshSubject(subject: string) { ticket.subject = subject; ticket.updated_at = nextTime(); },
    editJiraDescription(edit: (html: string) => string) {
      jiraFields.description = descriptionToAdf(edit(adfToHtml(jiraFields.description)));
      jiraFields.updated = nextTime();
    },
    jiraHtml: () => adfToHtml(jiraFields.description),
    link: () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, JIRA_KEY),
    counts: () => ({ jira: jiraUpdates.length, fresh: freshUpdates.length, uploads: jiraUploads.length, requests: requested.length }),
    pollJira: async (force = false) => engine.handleJiraEvent({ integrationId: rule.id, triggerSource: force ? 'MANUAL' : 'POLLING',
      issue: await jiraClient.getIssue(JIRA_KEY), ...(force ? { forceFieldSync: true } : {}) }),
    pollFresh: async () => engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: await freshClient.getTicket(TICKET_ID) }),
    /** Pitfalls §1: after our write neither direction may write or upload again, and Freshworks keeps its markup. */
    async assertNoEcho(expectedFreshDescription: string) {
      const before = f.counts();
      for (let round = 0; round < 2; round++) {
        assert.equal(await f.pollJira(), true);
        assert.equal(await f.pollFresh(), true);
      }
      assert.deepEqual(f.counts(), before, 'no write, upload or download in either direction after the Jira write');
      assert.equal(ticket.description, expectedFreshDescription);
      assert.equal(f.link()?.metadata?.pendingJiraDescription, undefined);
    }
  };
  return f;
}

test('restoreOmittedImages restores only a complete, unambiguous set of placeholders', () => {
  const signed = (token: string) => `<img src="https://cdn.example.com/a.png?token=${token}" data-x="1">`;
  const target = `<p>${signed('new')}</p><p><img data-id="5" src="/helpdesk/attachments/5"></p>`;
  const omitted = [omittedImageKey({ src: 'https://cdn.example.com/a.png?token=old' }), omittedImageKey({ 'data-id': '5' })];
  const html = `<p>Text</p><p>${OMITTED}</p><p><a href="https://example.com/?a=1&amp;b=2"><em>[Image omitted]</em></a></p>`;

  assert.equal(restoreOmittedImages(html, target, omitted),
    `<p>Text</p><p>${signed('new')}</p><p><a href="https://example.com/?a=1&amp;b=2"><img data-id="5" src="/helpdesk/attachments/5"></a></p>`);
  assert.equal(restoreOmittedImages(html, target, undefined), html);
  assert.equal(restoreOmittedImages(html, target, [omitted[0]]), html, 'more placeholders than recorded images');
  assert.equal(restoreOmittedImages(html, target, [...omitted, omitted[1]]), html, 'fewer placeholders than recorded images');
  assert.equal(restoreOmittedImages(html, `<p>${signed('new')}</p>`, omitted), html, 'an image is gone from Freshworks');
  assert.equal(restoreOmittedImages(html.replace(OMITTED, `<strong>${OMITTED}</strong>`), target, omitted).includes('<strong><img'), true);
  // Marks inherited from the image's position are rendered around the placeholder in either order.
  for (const [open, close] of [['<em><strong>', '</strong></em>'], ['<u><em><del>', '</del></em></u>']]) {
    assert.equal(restoreOmittedImages(html.replace(OMITTED, `${open}[Image omitted]${close}`), target, omitted),
      restoreOmittedImages(html, target, omitted).replace(signed('new'), `${open.replace('<em>', '')}${signed('new')}${close.replace('</em>', '')}`));
  }
  assert.equal(restoreOmittedImages(html.replace(OMITTED, '<strong>[Image omitted]</strong>'), target, omitted), html.replace(OMITTED, '<strong>[Image omitted]</strong>'),
    'text without the italic mark is not our placeholder');
  assert.equal(restoreOmittedImages(`${html}<p><strong>[Image omitted]</strong></p>`, target, omitted).endsWith('</a></p><p><strong>[Image omitted]</strong></p>'), true);
});

for (const platform of ['freshservice', 'freshdesk'] as const) {
  const allowed = (tokenValue = 'a') => `<img src="https://eucattachment.${platform}.com/inline/attachment?token=${tokenValue}">`;

  test(`${platform}: a ticket whose description holds only rejected images creates the Jira issue with its description`, async t => {
    const description = '<p>Hello from email</p>'
      + `<p>${LOGO}</p>`
      + `<p><img src="https://test.${platform}.com/helpdesk/attachments/99"></p>`
      + `<p><img src="https://test.${platform}.com/api/v2/attachments/98"></p>`;
    const f = fixture(t, platform, description);

    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), `<p>Hello from email</p><p>${OMITTED}</p><p>${OMITTED}</p><p>${OMITTED}</p>`);
    assert.deepEqual({ uploads: f.jiraUploads.length, requests: f.requested.length, fresh: f.freshUpdates.length }, { uploads: 0, requests: 0, fresh: 0 });
    assert.doesNotMatch(JSON.stringify(f.jiraFields.description), /acme-corp|attachments\/9/, 'no rejected URL is stored in Jira');
    await f.assertNoEcho(description);
  });

  test(`${platform}: a linked ticket whose description gains a rejected image still updates the Jira description`, async t => {
    const f = fixture(t, platform, '<p>Plain text</p>');
    assert.equal(await f.pollFresh(), true);
    const description = `<p>Plain text, edited</p><p>${LOGO}</p>`;
    f.editFreshDescription(description);

    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), `<p>Plain text, edited</p><p>${OMITTED}</p>`);
    assert.equal(f.jiraUploads.length, 0);
    await f.assertNoEcho(description);
    const recorded = f.link()?.metadata?.omittedDescriptionImages;
    assert.equal(recorded?.length, 1);

    // An update that writes no description keeps the list, so a later Jira edit still restores the image.
    f.editFreshSubject('Mail from a customer, renamed');
    assert.equal(await f.pollFresh(), true);
    assert.deepEqual(f.link()?.metadata?.omittedDescriptionImages, recorded);
    f.editJiraDescription(html => html.replace('Plain text, edited', 'Edited in Jira'));
    assert.equal(await f.pollJira(), true);
    assert.deepEqual(f.freshUpdates, [{ description: `<p>Edited in Jira</p><p>${LOGO}</p>` }]);

    // A description written without rejected images clears the list.
    f.editFreshDescription('<p>No image any more</p>');
    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), '<p>No image any more</p>');
    assert.equal(f.link()?.metadata?.omittedDescriptionImages, undefined);
  });

  test(`${platform}: an allowed image is transferred and embedded next to a rejected one`, async t => {
    const description = `<p>Screenshot and signature</p><p>${allowed()}</p><p>${LOGO}</p>`;
    const f = fixture(t, platform, description);

    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraUploads.length, 1);
    assert.deepEqual(f.requested, [`eucattachment.${platform}.com/inline/attachment`]);
    const stored = JSON.stringify(f.jiraFields.description);
    assert.match(stored, new RegExp(`"type":"mediaSingle".*${MEDIA_UUID}`));
    assert.equal(f.jiraHtml().replace(/<p><em>\[Image: [^\]]+\]<\/em><\/p>/, '<MEDIA>'),
      `<p>Screenshot and signature</p><MEDIA><p>${OMITTED}</p>`);
    await f.assertNoEcho(description);
  });

  test(`${platform}: a link stuck on a description image is repaired once the image is omitted`, async t => {
    const description = `<p>Hello</p><p>${LOGO}</p>`;
    const f = fixture(t, platform, description);
    f.failDownloads(new Error('socket hang up'));
    await assert.rejects(f.pollFresh(), /Failed to transfer Freshworks description images/);
    assert.ok(f.link()?.metadata?.pendingJiraDescription);
    f.failDownloads();

    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), `<p>Hello</p><p>${OMITTED}</p>`);
    // The interrupted creation left no Jira status baseline, so the first Jira poll sends the status once; never the description.
    assert.equal(await f.pollJira(), true);
    assert.deepEqual(f.freshUpdates, [{ status: 2 }]);
    await f.assertNoEcho(description);

    f.editJiraDescription(html => html.replace('Hello', 'Hello, edited in Jira'));
    assert.equal(await f.pollJira(), true);
    assert.deepEqual(f.freshUpdates.at(-1), { description: `<p>Hello, edited in Jira</p><p>${LOGO}</p>` }, 'the repair recorded the omitted image');
  });

  test(`${platform}: a later Jira text edit reaches Freshworks with the customer's original image tags`, async t => {
    const description = `<p>Hello</p><p>${LOGO}</p><p><img src="https://test.${platform}.com/helpdesk/attachments/99"></p>`;
    const f = fixture(t, platform, description);
    assert.equal(await f.pollFresh(), true);
    const jiraWrites = f.jiraUpdates.length;

    f.editJiraDescription(html => html.replace('Hello', 'Hello, edited in Jira'));
    assert.equal(await f.pollJira(), true);
    const edited = description.replace('Hello', 'Hello, edited in Jira');
    assert.deepEqual(f.freshUpdates, [{ description: edited }]);
    assert.equal(f.jiraUpdates.length, jiraWrites);
    await f.assertNoEcho(edited);
    assert.equal(f.jiraHtml(), `<p>Hello, edited in Jira</p><p>${OMITTED}</p><p>${OMITTED}</p>`);
  });

  test(`${platform}: a forced Jira-to-Freshworks resync does not replace the original image with a placeholder`, async t => {
    // Signature logos are usually wrapped in a link.
    const description = `<p>Hello</p><p>${LOGO}</p><p><a href="https://www.acme-corp.com/">${LOGO.replace('logo', 'badge')}</a></p>`;
    const f = fixture(t, platform, description);
    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), `<p>Hello</p><p>${OMITTED}</p><p><em><a href="https://www.acme-corp.com/">[Image omitted]</a></em></p>`);

    assert.equal(await f.pollJira(true), true);
    assert.deepEqual(f.freshUpdates, [{ subject: 'Mail from a customer', status: 2, priority: 2 }], 'the forced sync writes no description');
    assert.equal(f.ticket.description, description);
  });

  test(`${platform}: with syncInlineImages switched off after the creation, a forced resync and a Jira text edit keep the original image`, async t => {
    const description = `<p>Hello</p><p>${LOGO}</p>`;
    const f = fixture(t, platform, description);
    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), `<p>Hello</p><p>${OMITTED}</p>`);
    f.db.saveIntegration({ ...f.db.getIntegration('rule')!, syncInlineImages: false });

    assert.equal(await f.pollJira(true), true);
    assert.deepEqual(f.freshUpdates, [{ subject: 'Mail from a customer', status: 2, priority: 2 }], 'the forced sync writes no description');
    assert.equal(f.ticket.description, description);

    f.editJiraDescription(html => html.replace('Hello', 'Hello, edited in Jira'));
    assert.equal(await f.pollJira(), true);
    const edited = description.replace('Hello', 'Hello, edited in Jira');
    assert.deepEqual(f.freshUpdates.at(-1), { description: edited });
    await f.assertNoEcho(edited);
  });

  test(`${platform}: removing a placeholder in Jira removes that image from Freshworks, the rest becomes text`, async t => {
    const second = `<img src="https://test.${platform}.com/helpdesk/attachments/99">`;
    const f = fixture(t, platform, `<p>Hello</p><p>${LOGO}</p><p>${second}</p>`);
    assert.equal(await f.pollFresh(), true);

    // Which of the two images the remaining placeholder stands for is unknowable, so nothing is restored.
    f.editJiraDescription(html => html.replace(`<p>${OMITTED}</p>`, ''));
    assert.equal(await f.pollJira(), true);
    assert.deepEqual(f.freshUpdates, [{ description: `<p>Hello</p><p>${OMITTED}</p>` }]);
    await f.assertNoEcho(`<p>Hello</p><p>${OMITTED}</p>`);
  });

  for (const [name, wrap] of [
    ['<b>', (img: string) => `<b>John Doe<br>${img}</b>`],
    ['<u>', (img: string) => `<u>John Doe<br>${img}</u>`],
    ['<s>', (img: string) => `<s>John Doe<br>${img}</s>`],
    ['<a><strong>', (img: string) => `<a href="https://www.acme-corp.com/"><strong>${img}</strong></a>`]
  ] as const) {
    test(`${platform}: a rejected image inside ${name} survives a forced resync and a Jira text edit`, async t => {
      const description = `<p>Hello</p><p>${wrap(LOGO)}</p>`;
      const f = fixture(t, platform, description);
      assert.equal(await f.pollFresh(), true);
      assert.match(f.jiraHtml(), /\[Image omitted\]/);

      assert.equal(await f.pollJira(true), true);
      assert.deepEqual(f.freshUpdates, [{ subject: 'Mail from a customer', status: 2, priority: 2 }], 'the forced sync writes no description');
      assert.equal(f.ticket.description, description);

      f.editJiraDescription(html => html.replace('Hello', 'Hello, edited in Jira'));
      assert.equal(await f.pollJira(), true);
      const written = f.ticket.description ?? '';
      assert.equal(f.freshUpdates.length, 2);
      assert.match(written, /Hello, edited in Jira/);
      assert.equal(written.includes(LOGO), true, 'the original tag is written back');
      assert.doesNotMatch(written, /\[Image omitted\]/);
      await f.assertNoEcho(written);
    });
  }

  test(`${platform}: a rejected image whose URL differs on every read causes no Jira write per poll`, async t => {
    const pixel = (n: number) => `<p>Hello</p><p><img src="https://track.mail.com/p.gif?cb=${n}" width="1"></p>`;
    const f = fixture(t, platform, pixel(0));
    assert.equal(await f.pollFresh(), true);
    const before = f.counts();
    for (let n = 1; n <= 3; n++) {
      f.ticket.description = pixel(n);
      assert.equal(await f.pollFresh(), true);
      assert.equal(await f.pollJira(), true);
    }
    assert.deepEqual(f.counts(), before);
    assert.equal(f.jiraHtml(), `<p>Hello</p><p>${OMITTED}</p>`);

    // The list follows the latest read, so an edit made while the URL is unchanged still restores the image.
    f.editJiraDescription(html => html.replace('Hello', 'Hello J'));
    assert.equal(await f.pollJira(), true);
    assert.deepEqual(f.freshUpdates, [{ description: pixel(3).replace('Hello', 'Hello J') }]);
  });

  test(`${platform}: the link metadata records omitted images without their URLs`, async t => {
    const f = fixture(t, platform, '<p>Hello</p><p><img src="https://files.example.com/a.png?sig=SECRETSIG&amp;access_token=SECRETTOK&amp;token=T1"></p>');
    assert.equal(await f.pollFresh(), true);
    const recorded = f.link()?.metadata?.omittedDescriptionImages;
    assert.equal(recorded?.length, 1);
    assert.match(recorded![0], /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(f.jiraFields.description) + JSON.stringify(f.db.getLogs(100, 0)), /SECRET|files\.example\.com/);
  });

  test(`${platform}: after a Jira text edit the rejected image is restored next to a transferred one (known gap: that one becomes text)`, async t => {
    const description = `<p>Hello</p><p>${allowed()}</p><p>${LOGO}</p>`;
    const f = fixture(t, platform, description);
    assert.equal(await f.pollFresh(), true);

    f.editJiraDescription(html => html.replace('Hello', 'Hello J'));
    assert.equal(await f.pollJira(), true);
    assert.equal(f.freshUpdates.length, 1);
    const written = f.freshUpdates[0].description ?? '';
    // Pitfalls §2/§3: with syncAttachments off a transferred image has no Freshworks copy to embed.
    assert.match(written, new RegExp(`^<p>Hello J</p><p><em>\\[Image: [^\\]]+\\]</em></p><p>${LOGO.replace(/[?.]/g, '\\$&')}</p>$`));
    await f.assertNoEcho(written);
  });
}

// Size limits (JFSHD-192): an image over a limit is omitted like a policy-rejected one, never blocking the pair.
const OVER_CAP = 25 * 1024 * 1024 + 1;
const sizeError = () => new Error('Attachment exceeds size limit (25 MB)');

for (const platform of ['freshservice', 'freshdesk'] as const) for (const source of ['metadata size over the cap', 'download error'] as const) {
  const url = `https://eucattachment.${platform}.com/inline/attachment?token=big`;
  const big = `<img src="${url}" data-id="55">`;
  /** Registers the image as the ticket's attachment (its size is what the provider reports) and, for a download error, makes every download fail. */
  const prepare = (f: ReturnType<typeof fixture>) => {
    f.ticket.attachments = [{ id: 55, name: 'big.png', size: source === 'download error' ? 3 : OVER_CAP, attachment_url: url }];
    if (source === 'download error') f.failDownloads(sizeError());
  };
  const skipped = (f: ReturnType<typeof fixture>) => f.db.getLogs(100, 0, 'SKIPPED').filter(log => log.action === 'SYNC_ATTACHMENTS');
  /** The Jira description is written with the placeholder, nothing is left pending, and a Jira text edit gives the customer's tag back. */
  const assertOmitted = async (f: ReturnType<typeof fixture>, description: string) => {
    assert.equal(f.jiraHtml(), '<p>Hello</p><p><em>[Image omitted]</em></p>');
    assert.equal(f.link()?.metadata?.pendingJiraDescription, undefined);
    assert.equal(f.link()?.metadata?.omittedDescriptionImages?.length, 1);
    assert.deepEqual({ uploads: f.jiraUploads.length, requests: f.requested.length }, { uploads: 0, requests: 0 });
    assert.equal(skipped(f).length, 1);
    assert.equal(skipped(f)[0].freshId, f.ticket.id, 'the entry is found by the ticket');
    assert.match(skipped(f)[0].message, /Freshworks inline image 55 not copied to Jira P-1.*Attachment exceeds size limit \(25 MB\)/);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);

    f.editJiraDescription(html => html.replace('Hello', 'Hello, edited in Jira'));
    assert.equal(await f.pollJira(), true);
    const edited = description.replace('Hello', 'Hello, edited in Jira');
    // The signed URL of one read can expire, so the ticket's own attachment comes back with its page URL (Pitfalls §3).
    assert.deepEqual(f.freshUpdates.map(update => update.description),
      [edited.replace(url, `https://test.${platform}.com/helpdesk/attachments/55`)], 'the original <img> tag is written back');
    await f.assertNoEcho(f.ticket.description ?? '');
    assert.equal(skipped(f).length, 1, 'no further log in later passes');
  };

  test(`${platform}: a ticket created with a description image over the limit (${source}) is written with [Image omitted]`, async t => {
    const description = `<p>Hello</p><p>${big}</p>`;
    const f = fixture(t, platform, description);
    prepare(f);
    assert.equal(await f.pollFresh(), true);
    await assertOmitted(f, description);
  });

  test(`${platform}: a description update adding an image over the limit (${source}) is written with [Image omitted]`, async t => {
    const f = fixture(t, platform, '<p>Plain</p>');
    prepare(f);
    assert.equal(await f.pollFresh(), true);
    const description = `<p>Hello</p><p>${big}</p>`;
    f.editFreshDescription(description);
    assert.equal(await f.pollFresh(), true);
    await assertOmitted(f, description);
  });

  // The third call site of the description images: the repair of a creation left pending by a transient error.
  if (source === 'download error') test(`${platform}: a link stuck on a transient download error is repaired when the image turns out to be over the limit`, async t => {
    const f = fixture(t, platform, `<p>Hello</p><p>${big}</p>`);
    prepare(f);
    f.failDownloads(new Error('socket hang up'));
    await assert.rejects(f.pollFresh(), /Failed to transfer Freshworks description images/);
    assert.ok(f.link()?.metadata?.pendingJiraDescription);
    assert.equal(skipped(f).length, 0);
    f.failDownloads(sizeError());
    assert.equal(await f.pollFresh(), true);
    assert.equal(f.jiraHtml(), '<p>Hello</p><p><em>[Image omitted]</em></p>');
    assert.equal(f.link()?.metadata?.pendingJiraDescription, undefined);
    assert.equal(skipped(f).length, 1);
    assert.equal(await f.pollFresh(), true);
    assert.equal(skipped(f).length, 1);
  });
}

test('a description image that fails to download for another reason still blocks the pair', async t => {
  const f = fixture(t, 'freshservice', `<p>Hello</p><p><img src="https://eucattachment.freshservice.com/inline/attachment?token=a"></p>`);
  f.failDownloads(new Error('socket hang up'));
  await assert.rejects(f.pollFresh(), /Failed to transfer Freshworks description images/);
  assert.ok(f.link()?.metadata?.pendingJiraDescription);
  assert.equal(f.db.getLogs(100, 0, 'SKIPPED').filter(log => log.action === 'SYNC_ATTACHMENTS').length, 0);
});
