import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import type { FreshClient } from '../services/freshservice/freshClient.js';
import { adfToHtml, descriptionToAdf } from '../services/jira/adfHelper.js';
import type { JiraClient } from '../services/jira/jiraClient.js';
import { syncJiraAttachmentsToFresh } from '../services/sync/attachmentSync.js';
import { embedKnownFreshImages, jiraDescriptionDoc, syncJiraDescriptionImagesToFresh } from '../services/sync/descriptionImageSync.js';
import { buildJiraDescriptionAdf } from '../services/sync/inlineMediaEmbedding.js';
import { recordJiraWrite, storedJiraDescription } from '../services/sync/linkSnapshots.js';
import { effectIdentity } from '../services/sync/sideEffectHelpers.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { FreshAttachment, FreshConfig, FreshTicket, IntegrationRule, JiraAttachment, JiraIssue, SyncLink } from '../types/index.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';

const ORIGINAL_ID = '900';
const ORIGINAL_UUID = '11111111-1111-4111-8111-111111111111';
const NEW_UUID = '22222222-2222-4222-8222-222222222222';
const ORIGINAL_NAME = 'Original shot.png';
const ORIGINAL_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
const NEW_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]);
const ORIGINAL_FRESH_ID = 42;
const JIRA_KEY = 'P-1';
const TICKET_ID = 7;
const LINK_ID = 'pair';
const INITIAL_TIME = '2026-01-01T00:00:00.000Z';
const FRESH_ORIGIN = 'https://test.freshservice.com';
const NEW_IMAGE_URL = `${FRESH_ORIGIN}/uploads/new.png`;

const freshPage = (id: number, platform: FreshConfig['platform'] = 'freshservice') =>
  `https://test.${platform}.com/helpdesk/attachments/${id}`;
const placeholder = (filename: string) => `<p><em>[Image: ${filename}]</em></p>`;
const image = (src: string, alt: string) => `<p><img src="${src}" alt="${alt}"></p>`;

function mediaSingle(id: string, alt: string) {
  return {
    type: 'mediaSingle', attrs: { layout: 'center' },
    content: [{ type: 'media', attrs: { type: 'file', id, collection: '', alt } }]
  };
}

function jiraDescription(text: string) {
  return { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
    mediaSingle(ORIGINAL_UUID, ORIGINAL_NAME)
  ] };
}

function jiraAttachment(id: string, filename: string, bytes: Buffer = ORIGINAL_BYTES): JiraAttachment {
  return { id, filename, size: bytes.length, content: `https://test.atlassian.net/attachments/${id}` };
}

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

function ruleWith(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule', name: 'Description images', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings: [], issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: true,
    pairingCommentEnabled: false, workingOnWeekends: true, createdAt: INITIAL_TIME, updatedAt: INITIAL_TIME,
    ...overrides
  };
}

function newLink(): SyncLink {
  return { id: LINK_ID, integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: JIRA_KEY,
    freshTicketId: TICKET_ID, lastSyncedAt: INITIAL_TIME };
}

function fixture(t: TestContext, overrides: Partial<IntegrationRule> = {}, platform: FreshConfig['platform'] = 'freshservice') {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule = ruleWith(overrides);
  const ids = saveConnectedIntegration(db, rule, {
    jiraConnectionId: addJiraConnection(db),
    freshConnectionId: addFreshConnection(db, { config: { platform, domain: `test.${platform}.com` } })
  });
  const original = jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME);
  const jiraFields = {
    summary: 'Subject', description: jiraDescription('Original text') as unknown,
    project: { key: 'P' }, issuetype: { name: 'Task' }, status: { name: 'To Do' },
    priority: { name: 'Medium' }, assignee: null, attachment: [original], updated: INITIAL_TIME
  };
  const issue: JiraIssue = { id: '1', key: JIRA_KEY, fields: jiraFields };
  const ticket: FreshTicket = {
    id: TICKET_ID, subject: 'Subject', description: adfToHtml(jiraFields.description),
    status: 2, priority: 2, responder_id: null, attachments: [], updated_at: INITIAL_TIME
  };
  const conversations: Array<{ id: number; body: string; body_text?: string; private: boolean; attachments: FreshAttachment[] }> = [];
  const jiraComments: Awaited<ReturnType<JiraClient['getComments']>> = [];
  const jiraUpdates: Array<Parameters<JiraClient['updateIssue']>> = [];
  const freshUpdates: Array<{ payload: Parameters<FreshClient['updateTicket']>[1]; returned: FreshTicket }> = [];
  const jiraUploads: Array<{ attachment: JiraAttachment; bytes: Buffer }> = [];
  const freshUploads: Array<{ filename: string; bytes: Buffer }> = [];
  const freshDownloads: string[] = [];
  let clock = Date.parse(INITIAL_TIME);
  let token = 0;
  const nextTime = () => new Date(clock += 1000).toISOString();
  const freshReadback = () => ({
    ...structuredClone(ticket),
    description: ticket.description?.replace(/(<img\b[^>]*?\bsrc=")([^"]+)"/g, (_match, prefix: string, src: string) => {
      const url = new URL(src);
      url.searchParams.set('token', String(++token));
      return `${prefix}${url}"`;
    })
  });

  const jira = {
    findCreationMarker: async () => [],
    transitionIssueToStatus: async (_key, status) => { jiraFields.status.name = status; return true; },
    createIssue: async ({ description }) => {
      jiraFields.attachment.length = 0;
      jiraFields.description = descriptionToAdf(description ?? '');
      return { id: '1', key: JIRA_KEY };
    },
    getComments: async () => structuredClone(jiraComments),
    addComment: async (_key, body) => {
      const comment = { id: String(jiraComments.length + 1), body };
      jiraComments.push(comment);
      return comment;
    },
    getIssue: async (key: string) => {
      assert.equal(key, JIRA_KEY);
      return structuredClone(issue);
    },
    getAttachmentMediaId: async (id: string) => id === ORIGINAL_ID ? ORIGINAL_UUID
      : jiraUploads.some(upload => upload.attachment.id === id) ? NEW_UUID : undefined,
    downloadAttachment: async (url: string) => {
      assert.equal(url, original.content);
      return ORIGINAL_BYTES;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: Record<string, unknown>) =>
      ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (...args: Parameters<JiraClient['updateIssue']>) => {
      const [key, fields, description] = args;
      assert.equal(key, JIRA_KEY);
      jiraUpdates.push(structuredClone(args));
      Object.assign(jiraFields, fields);
      if (description !== undefined) {
        jiraFields.description = rewriteJiraMedia(typeof description === 'string' ? descriptionToAdf(description) : description);
      }
      jiraFields.updated = nextTime();
    },
    addAttachment: async (key: string, filename: string, bytes: Buffer) => {
      assert.equal(key, JIRA_KEY);
      const attachment = jiraAttachment(String(901 + jiraUploads.length), filename, bytes);
      jiraUploads.push({ attachment, bytes });
      jiraFields.attachment.push(attachment);
      jiraFields.updated = nextTime();
      return [attachment];
    }
  } satisfies Partial<JiraClient>;
  const fresh = {
    getTicket: async (id: number) => {
      assert.equal(id, TICKET_ID);
      return freshReadback();
    },
    getAttachmentPageUrl: (id: number) => freshPage(id, platform),
    createTicket: async (params: Parameters<FreshClient['createTicket']>[0]) => {
      Object.assign(ticket, { subject: params.subject, description: params.description,
        status: params.status ?? 2, priority: params.priority ?? 2, updated_at: nextTime() });
      return freshReadback();
    },
    updateTicket: async (id: number, payload: Parameters<FreshClient['updateTicket']>[1]) => {
      assert.equal(id, TICKET_ID);
      Object.assign(ticket, payload, { updated_at: nextTime() });
      const returned = freshReadback();
      freshUpdates.push({ payload: structuredClone(payload), returned: structuredClone(returned) });
      return returned;
    },
    getConversations: async () => structuredClone(conversations),
    addAttachmentAsNote: async (id: number, filename: string, bytes: Buffer, body: string) => {
      assert.equal(id, TICKET_ID);
      freshUploads.push({ filename, bytes });
      const note = { id: 100 + freshUploads.length, body, private: true,
        attachments: [{ id: ORIGINAL_FRESH_ID + freshUploads.length - 1, name: filename.replaceAll(' ', '_') }] };
      conversations.push(note);
      return { conversation: structuredClone(note) };
    },
    downloadAttachment: async (src: string) => {
      const url = new URL(src);
      freshDownloads.push(src);
      assert.ok(url.searchParams.has('token'), 'download uses the signed source returned by Freshworks');
      if (url.pathname === new URL(freshPage(ORIGINAL_FRESH_ID)).pathname) return ORIGINAL_BYTES;
      assert.equal(url.pathname, new URL(NEW_IMAGE_URL).pathname);
      return NEW_BYTES;
    }
  } satisfies Partial<FreshClient>;
  const jiraClient = jira as unknown as JiraClient;
  const freshClient = fresh as unknown as FreshClient;
  const engine = new SyncEngine(db);
  engine.getClients = () => ({ ...ids, jiraClient, freshClient });

  return {
    db, rule, jiraFields, original, ticket, conversations, jiraComments, jiraUpdates, freshUpdates, jiraUploads, freshUploads, freshDownloads, freshClient,
    editFreshDescription(description: string) {
      ticket.description = description;
      ticket.updated_at = nextTime();
    },
    editJiraDescription(text: string) {
      jiraFields.description = jiraDescription(text);
      jiraFields.updated = nextTime();
    },
    seedLink(withFreshId: boolean | null = null) {
      const link = newLink();
      link.metadata = { jiraSnapshot: { summary: jiraFields.summary, description: adfToHtml(jiraFields.description),
        status: jiraFields.status.name, priority: jiraFields.priority.name, updatedAt: jiraFields.updated } };
      db.saveSyncLink(link);
      if (withFreshId !== null) {
        db.recordSyncedAttachment(LINK_ID, original.id, withFreshId ? ORIGINAL_FRESH_ID : null, original.filename, original.size, null);
      }
    },
    link: () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, JIRA_KEY),
    transferAttachments: () => syncJiraAttachmentsToFresh(db, JIRA_KEY, TICKET_ID, LINK_ID, jiraClient, freshClient, rule),
    transferFreshAttachments: () => engine.syncFreshAttachmentsToJira(ticket, JIRA_KEY, LINK_ID, jiraClient, freshClient, rule),
    embedDescription: () => syncJiraDescriptionImagesToFresh(db, issue, JIRA_KEY, TICKET_ID, LINK_ID, jiraClient, freshClient, rule),
    pollJira: async () => engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: await jiraClient.getIssue(JIRA_KEY) }),
    pollFresh: async () => engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: await freshClient.getTicket(TICKET_ID) })
  };
}

test('Fresh description ADF embeds uploaded media and an exact filename shown in the current Jira description', async () => {
  const attachments = [
    jiraAttachment('existing', 'Existing.png'),
    jiraAttachment('duplicate-1', 'Duplicate.png'),
    jiraAttachment('duplicate-2', 'Duplicate.png')
  ];
  const mediaLookups: string[] = [];
  const jira = {
    getIssue: async (key: string): Promise<JiraIssue> => {
      assert.equal(key, JIRA_KEY);
      return { key, fields: {
        attachment: attachments,
        description: { type: 'doc', version: 1, content: [mediaSingle(ORIGINAL_UUID, 'Existing.png')] }
      } };
    },
    getAttachmentMediaId: async (id: string) => {
      mediaLookups.push(id);
      return id === 'uploaded' ? NEW_UUID : ORIGINAL_UUID;
    }
  };
  const literalHtml = placeholder('Duplicate.png') + placeholder('Unknown.png') + placeholder('existing.png')
    + '<p>See <em>[Image: Existing.png]</em> for details</p>';
  const adf = await buildJiraDescriptionAdf(placeholder('Uploaded.png') + placeholder('Existing.png') + literalHtml,
    [{ filename: 'Uploaded.png', jiraAttachmentId: 'uploaded' }], JIRA_KEY, jira);

  assert.deepEqual(adf.content.slice(0, 2), [
    mediaSingle(NEW_UUID, 'Uploaded.png'), mediaSingle(ORIGINAL_UUID, 'Existing.png')
  ]);
  assert.equal(adfToHtml({ ...adf, content: adf.content.slice(2) }), literalHtml);
  assert.deepEqual(mediaLookups.sort(), ['existing', 'uploaded']);
});

test('a typed Fresh placeholder for an attachment outside the current Jira description stays text', async () => {
  const privateAttachment = jiraAttachment('901', 'Private.png');
  const mediaLookups: string[] = [];
  const jira = {
    getIssue: async (): Promise<JiraIssue> => ({ key: JIRA_KEY, fields: {
      description: jiraDescription('Current text'),
      attachment: [jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME), privateAttachment]
    } }),
    getAttachmentMediaId: async (id: string) => {
      mediaLookups.push(id);
      return id === ORIGINAL_ID ? ORIGINAL_UUID : NEW_UUID;
    }
  };
  const html = placeholder(privateAttachment.filename);

  assert.deepEqual(await buildJiraDescriptionAdf(html, undefined, JIRA_KEY, jira), descriptionToAdf(html));
  assert.deepEqual(mediaLookups, []);
});

test('a placeholder can match the media label of an attachment shown in the current Jira description', async () => {
  const label = 'Screenshot';
  const jira = {
    getIssue: async (): Promise<JiraIssue> => ({ key: JIRA_KEY, fields: {
      description: { type: 'doc', version: 1, content: [mediaSingle(ORIGINAL_ID, label)] },
      attachment: [jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME)]
    } }),
    getAttachmentMediaId: async (id: string) => {
      assert.equal(id, ORIGINAL_ID);
      return ORIGINAL_UUID;
    }
  };

  const adf = await buildJiraDescriptionAdf(placeholder(label), undefined, JIRA_KEY, jira);
  assert.deepEqual(adf.content, [mediaSingle(ORIGINAL_UUID, label)]);
});

test('a media label shared by two distinct attachments in the current Jira description stays text', async () => {
  const label = 'Screenshot';
  const jira = {
    getIssue: async (): Promise<JiraIssue> => ({ key: JIRA_KEY, fields: {
      description: { type: 'doc', version: 1, content: [
        mediaSingle(ORIGINAL_ID, label), mediaSingle('901', label)
      ] },
      attachment: [jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME), jiraAttachment('901', 'Second.png')]
    } }),
    getAttachmentMediaId: async (id: string) => id === ORIGINAL_ID ? ORIGINAL_UUID : NEW_UUID
  };
  const html = placeholder(label);

  assert.deepEqual(await buildJiraDescriptionAdf(html, undefined, JIRA_KEY, jira), descriptionToAdf(html));
});

test('ambiguous current Jira media leaves all existing attachment placeholders as text', async () => {
  const jira = {
    getIssue: async (): Promise<JiraIssue> => ({ key: JIRA_KEY, fields: {
      description: { type: 'doc', version: 1, content: [
        mediaSingle(ORIGINAL_UUID, ORIGINAL_NAME), mediaSingle(NEW_UUID, 'Duplicate.png')
      ] },
      attachment: [jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME),
        jiraAttachment('901', 'Duplicate.png'), jiraAttachment('902', 'Duplicate.png')]
    } }),
    getAttachmentMediaId: async (id: string) => id === ORIGINAL_ID ? ORIGINAL_UUID : NEW_UUID
  };
  const html = placeholder(ORIGINAL_NAME) + placeholder('Duplicate.png');

  assert.deepEqual(await buildJiraDescriptionAdf(html, undefined, JIRA_KEY, jira), descriptionToAdf(html));
});

test('transient Jira media lookup errors propagate when resolving the current description', async () => {
  for (const details of [{ response: { status: 429 } }, { response: { status: 503 } }, { code: 'ECONNRESET' }]) {
    const error = Object.assign(new Error('Jira media lookup failed'), details);
    const jira = {
      getIssue: async (): Promise<JiraIssue> => ({ key: JIRA_KEY, fields: {
        description: rewriteJiraMedia(jiraDescription('Current text')),
        attachment: [jiraAttachment(ORIGINAL_ID, ORIGINAL_NAME)]
      } }),
      getAttachmentMediaId: async () => { throw error; }
    };

    await assert.rejects(buildJiraDescriptionAdf(placeholder(ORIGINAL_NAME), undefined, JIRA_KEY, jira),
      actual => actual === error);
  }
});

test('Jira description snapshots accept provider media rewrites and preserve a concurrent text edit for the next poll', () => {
  const written = jiraDescription('Written text');
  const stored = rewriteJiraMedia(written);
  const concurrentEdit = rewriteJiraMedia(jiraDescription('Concurrent human edit'));
  assert.notEqual(adfToHtml(written), adfToHtml(stored));

  const cases = [
    { label: 'media attributes rewritten', observed: { key: JIRA_KEY, fields: { description: stored } }, expected: stored },
    { label: 'different text', observed: { key: JIRA_KEY, fields: { description: concurrentEdit } }, expected: written },
    { label: 'no readback', observed: undefined, expected: written }
  ];
  for (const { label, observed, expected } of cases) {
    const link = newLink();
    assert.deepEqual(storedJiraDescription(written, observed), expected, label);
    recordJiraWrite(link, ruleWith(), {}, written, undefined, observed);
    assert.equal(link.metadata?.jiraSnapshot?.description, adfToHtml(expected), label);
  }
});

test('Jira attachment sync records the returned Fresh attachment ID and the inline content hash', async t => {
  const f = fixture(t);
  f.seedLink();
  await f.transferAttachments();
  assert.deepEqual(f.freshUploads, [{ filename: ORIGINAL_NAME, bytes: ORIGINAL_BYTES }]);
  assert.deepEqual(f.db.getSyncedFreshAttachmentIds(LINK_ID), new Map([[ORIGINAL_ID, ORIGINAL_FRESH_ID]]));
  const hash = `inline:sha:${createHash('sha256').update(ORIGINAL_BYTES).digest('hex')}`;
  assert.equal(f.db.getSyncedAttachmentJiraId(LINK_ID, hash), ORIGINAL_ID);
  assert.equal(f.db.getSyncedAttachmentName(LINK_ID, hash), ORIGINAL_NAME);
});

test('Jira description embedding writes one image and snapshots the ticket returned by Freshworks', async t => {
  const f = fixture(t);
  f.seedLink(true);
  await f.embedDescription();
  await f.embedDescription();

  assert.equal(f.freshUpdates.length, 1);
  const [{ payload, returned }] = f.freshUpdates;
  assert.deepEqual(payload, { description: '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME) });
  assert.match(returned.description ?? '', /attachments\/42\?token=\d+/);
  assert.equal(f.link()?.metadata?.freshSnapshot?.description, returned.description);
  assert.equal(f.freshUploads.length, 0);
  assert.ok(f.db.getLogs().some(log => log.action === 'UPDATE_TICKET' && log.status === 'SUCCESS'
    && log.message.startsWith('Embedded 1 inline image(s)')));
});

test('Jira description embedding leaves a Fresh description without placeholders alone', async t => {
  const f = fixture(t);
  f.seedLink();
  f.editFreshDescription('<p>Plain description</p>');
  await f.embedDescription();
  assert.equal(f.freshUpdates.length, 0);
  assert.equal(f.freshUploads.length, 0);
});

test('Jira description embedding transfers a missing attachment only once across two runs', async t => {
  const f = fixture(t);
  f.seedLink();
  await f.embedDescription();
  assert.equal(f.freshUpdates[0]?.payload.description, '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));
  assert.deepEqual(f.freshUploads, [{ filename: ORIGINAL_NAME, bytes: ORIGINAL_BYTES }]);

  // A placeholder can reappear after a later description edit. The recorded attachment still qualifies.
  f.editFreshDescription('<p>Edited text</p>' + placeholder(ORIGINAL_NAME));
  await f.embedDescription();
  assert.equal(f.freshUpdates.length, 2);
  assert.equal(f.freshUpdates[1].payload.description, '<p>Edited text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));
  assert.equal(f.freshUploads.length, 1);
});

test('a legacy attachment row ignores a same-named file in an unmarked requester reply and transfers once', async t => {
  const f = fixture(t);
  f.seedLink(false);
  f.conversations.push({
    id: 101, body: 'Requester reply', private: false, attachments: [{ id: 41, name: 'Original_shot.png' }]
  });
  await f.embedDescription();

  assert.equal(f.ticket.description, '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));
  assert.doesNotMatch(f.ticket.description ?? '', /attachments\/41\b/);
  assert.equal(f.freshUpdates.length, 1);
  assert.equal(f.freshUploads.length, 1);

  await f.embedDescription();
  assert.equal(f.freshUpdates.length, 1);
  assert.equal(f.freshUploads.length, 1);
});

test('a legacy attachment row selects the renamed file in the note marked for this transfer', async t => {
  const f = fixture(t);
  f.seedLink(false);
  const marker = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', f.rule.id, LINK_ID, ORIGINAL_ID).marker;
  const otherMarker = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', f.rule.id, LINK_ID, '901').marker;
  f.conversations.push(
    { id: 101, body: 'Requester reply', private: false, attachments: [{ id: 41, name: 'Original_shot.png' }] },
    { id: 102, body: otherMarker, private: true, attachments: [{ id: 43, name: 'Original_shot.png' }] },
    { id: 103, body: `<p>${marker}</p>`, private: true,
      attachments: [{ id: 44, name: 'Another_shot.png' }, { id: ORIGINAL_FRESH_ID, name: 'Original_shot.png' }] }
  );
  await f.embedDescription();

  assert.deepEqual(f.freshUpdates.map(update => update.payload.description), [
    '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME)
  ]);
  assert.equal(f.freshUploads.length, 0);
});

test('a legacy attachment row uses the only attachment in a note marked in body_text', async t => {
  const f = fixture(t);
  f.seedLink(false);
  const marker = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', f.rule.id, LINK_ID, ORIGINAL_ID).marker;
  f.conversations.push({
    id: 101, body: 'Legacy note', body_text: marker, private: true,
    attachments: [{ id: ORIGINAL_FRESH_ID, name: 'Renamed.png' }]
  });
  await f.embedDescription();

  assert.deepEqual(f.freshUpdates.map(update => update.payload.description), [
    '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME)
  ]);
  assert.equal(f.freshUploads.length, 0);
});

test('Jira description embedding uploads the image to Freshdesk and snapshots the stored description', async t => {
  const f = fixture(t, {}, 'freshdesk');
  f.seedLink();
  const link = f.link();
  assert.ok(link);
  // The linked ticket already has a baseline for fields outside the description.
  link.metadata = {
    ...link.metadata,
    freshSnapshot: {
      summary: f.ticket.subject, description: f.ticket.description ?? '',
      status: f.ticket.status, priority: f.ticket.priority, assignee: f.ticket.responder_id
    }
  };
  f.db.saveSyncLink(link);

  await f.embedDescription();

  assert.equal(f.freshUpdates.length, 1);
  const [{ payload, returned }] = f.freshUpdates;
  assert.deepEqual(payload, { description: '<p>Original text</p>'
    + image('https://test.freshdesk.com/helpdesk/attachments/42', ORIGINAL_NAME) });
  assert.match(returned.description ?? '', /attachments\/42\?token=\d+/);
  assert.equal(f.link()?.metadata?.freshSnapshot?.description, returned.description);
  assert.deepEqual(f.freshUploads, [{ filename: ORIGINAL_NAME, bytes: ORIGINAL_BYTES }]);

  assert.equal(await f.pollFresh(), true);
  assert.equal(await f.pollJira(), true);
  assert.equal(f.jiraUpdates.length, 0);
  assert.equal(f.jiraUploads.length, 0);
  assert.equal(f.freshUpdates.length, 1);
  assert.equal(f.freshUploads.length, 1);
});

test('Jira description embedding is a no-op when inline image sync is disabled', async t => {
  const f = fixture(t, { syncInlineImages: false });
  f.seedLink();
  await f.embedDescription();
  assert.equal(f.freshUpdates.length, 0);
  assert.equal(f.freshUploads.length, 0);
  assert.equal(f.ticket.description, '<p>Original text</p>' + placeholder(ORIGINAL_NAME));
});

for (const platform of ['freshservice', 'freshdesk'] as const) {
  test(`a Jira description text edit keeps the image already embedded in ${platform}`, async t => {
    const f = fixture(t, {}, platform);
    f.seedLink(true);
    const embedded = image(freshPage(ORIGINAL_FRESH_ID, platform), ORIGINAL_NAME);
    f.editFreshDescription('<p>Original text</p>' + embedded);
    f.editJiraDescription('Jira edited the text');
    await f.pollJira();

    assert.deepEqual(f.freshUpdates.map(update => update.payload), [
      { description: '<p>Jira edited the text</p>' + embedded }
    ]);
    assert.equal(f.freshUploads.length, 0);
  });

  test(`Jira-to-${platform} polling skips a description write when only the image representation differs`, async t => {
    const f = fixture(t, {}, platform);
    f.seedLink(true);
    f.editFreshDescription('<p>Same new text</p>' + image(freshPage(ORIGINAL_FRESH_ID, platform), ORIGINAL_NAME));
    f.editJiraDescription('Same new text');

    assert.equal(await f.pollJira(), true);
    assert.equal(f.freshUpdates.length, 0);
    assert.equal(f.freshUploads.length, 0);
    assert.equal(f.link()?.metadata?.jiraSnapshot?.description, '<p>Same new text</p>' + placeholder(ORIGINAL_NAME));
  });
}

// Size limits (JFSHD-192): a Jira description image Freshworks cannot take keeps its placeholder, once and without failing.
const OVER_CAP = 25 * 1024 * 1024 + 1;
const refused = (status: number, data: unknown) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
const invalidSize = { description: 'Validation failed', errors: [{ field: 'attachments', code: 'invalid_size', message: 'Total attachment(s) size is 41 MB, it should not exceed 40 MB' }] };

for (const platform of ['freshservice', 'freshdesk'] as const) {
  const skipped = (f: ReturnType<typeof fixture>) => f.db.getLogs(100, 0, 'SKIPPED').filter(log => log.action === 'SYNC_ATTACHMENTS');
  const assertPlaceholderStays = async (f: ReturnType<typeof fixture>) => {
    assert.equal(f.freshUpdates.length, 0);
    assert.equal(f.ticket.description, '<p>Original text</p>' + placeholder(ORIGINAL_NAME), 'the placeholder stays in Freshworks');
    assert.equal(skipped(f).length, 1);
    assert.match(skipped(f)[0].message, new RegExp(`Jira attachment ${ORIGINAL_ID} "${ORIGINAL_NAME}" not copied to Freshworks #${TICKET_ID}`));
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
    assert.equal(f.db.isAttachmentSynced(LINK_ID, ORIGINAL_NAME, 0, undefined, ORIGINAL_ID), true, 'a one-sided ledger row');
    assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).has(ORIGINAL_ID), false, 'which does not count as a delivered attachment');
    // The standalone attachment pass finds the ledger row and does not try the file again either.
    await f.transferAttachments();
    assert.equal(skipped(f).length, 1);
  };

  test(`${platform}: a Jira description image over the download cap keeps its placeholder, logged once over two passes`, async t => {
    const f = fixture(t, {}, platform);
    f.seedLink();
    f.original.size = OVER_CAP;
    await f.embedDescription();
    await f.embedDescription();
    assert.equal(f.freshUploads.length, 0, 'never uploaded');
    await assertPlaceholderStays(f);
    assert.equal(f.freshUploads.length, 0);
  });

  for (const [label, error] of [['HTTP 413', refused(413, '<html>413 Request Entity Too Large</html>')], ['HTTP 400 invalid_size', refused(400, invalidSize)]] as const) {
    test(`${platform}: a Jira description image Freshworks refuses with ${label} keeps its placeholder after one upload attempt`, async t => {
      const f = fixture(t, {}, platform);
      f.seedLink();
      let attempts = 0;
      (f.freshClient as unknown as { addAttachmentAsNote: () => Promise<never> }).addAttachmentAsNote = async () => { attempts++; throw error; };
      await f.embedDescription();
      await f.embedDescription();
      assert.equal(attempts, 1);
      await assertPlaceholderStays(f);
      assert.equal(attempts, 1);
    });
  }

  test(`${platform}: a Jira description image refused with another HTTP 400 still fails the pass`, async t => {
    const f = fixture(t, {}, platform);
    f.seedLink();
    (f.freshClient as unknown as { addAttachmentAsNote: () => Promise<never> }).addAttachmentAsNote = async () => { throw refused(400, { errors: [{ code: 'invalid_value' }] }); };
    await assert.rejects(f.embedDescription(), /HTTP 400/);
    assert.equal(skipped(f).length, 0);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 1);
  });
}

test('description images round-trip through provider rewrites without echoing writes or uploads', async t => {
  const f = fixture(t, { syncAttachments: true });
  const counts = () => ({
    updateIssue: f.jiraUpdates.length,
    updateTicket: f.freshUpdates.length,
    addAttachment: f.jiraUploads.length,
    addAttachmentAsNote: f.freshUploads.length
  });

  assert.equal(await f.pollJira(), true);
  // The create flow embeds the image, then removes its creation marker in a separate write.
  const afterCreate = { updateIssue: 0, updateTicket: 2, addAttachment: 0, addAttachmentAsNote: 1 };
  assert.deepEqual(counts(), afterCreate, 'after Jira creates the Freshworks ticket');
  assert.match(f.ticket.description ?? '',
    /^<p>Original text<\/p><p><img src="https:\/\/test\.freshservice\.com\/helpdesk\/attachments\/42\?token=\d+" alt="Original shot\.png"><\/p>$/);
  assert.ok(f.link());

  assert.equal(await f.pollFresh(), true);
  assert.deepEqual(counts(), afterCreate, 'after the first Freshworks poll');

  f.editFreshDescription('<p>Freshworks edited the text</p>'
    + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME) + image(NEW_IMAGE_URL, 'New shot.png'));
  assert.equal(await f.pollFresh(), true);
  const afterEdit = { ...afterCreate, updateIssue: 1, addAttachment: 1 };
  assert.deepEqual(counts(), afterEdit, 'after the Freshworks user adds an image');
  assert.deepEqual(f.jiraUploads[0].bytes, NEW_BYTES);
  assert.deepEqual(f.freshDownloads.map(src => new URL(src).pathname), [
    '/helpdesk/attachments/42', '/uploads/new.png'
  ]);
  const [key, fields, description] = f.jiraUpdates[0];
  assert.equal(key, JIRA_KEY);
  assert.deepEqual(fields, {});
  assert.deepEqual(description, { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Freshworks edited the text' }] },
    mediaSingle(ORIGINAL_UUID, ORIGINAL_NAME),
    mediaSingle(NEW_UUID, f.jiraUploads[0].attachment.filename)
  ] });
  assert.match(adfToHtml(f.jiraFields.description), new RegExp(ORIGINAL_UUID));
  assert.equal(f.link()?.metadata?.jiraSnapshot?.description, adfToHtml(f.jiraFields.description));

  assert.equal(await f.pollJira(), true);
  assert.deepEqual(counts(), afterEdit, 'after polling Jira’s rewritten ADF');

  assert.equal(await f.pollFresh(), true);
  assert.deepEqual(counts(), afterEdit, 'after Freshworks rotates the signed URLs again');
});

const fixtureAttachment = (id: number): FreshAttachment => ({
  id, name: 'upload.png', size: NEW_BYTES.length, attachment_url: NEW_IMAGE_URL + '?token=source'
});

test('Fresh note files are copied once; private note files follow syncInternalNotes even when listed on the ticket', async t => {
  for (const internal of [true, false]) {
    const f = fixture(t, { syncComments: true, syncInternalNotes: internal, syncAttachments: true });
    f.seedLink();
    const publicFile = fixtureAttachment(91);
    const privateFile = fixtureAttachment(92);
    f.ticket.attachments = [privateFile];
    f.conversations.push(
      { id: 1, body: '<p>Public note</p>', private: false, attachments: [publicFile] },
      { id: 2, body: '<p>Private note</p>', private: true, attachments: [privateFile] }
    );
    await f.pollFresh();
    await f.pollFresh();
    assert.equal(f.jiraComments.length, internal ? 2 : 1);
    assert.equal(f.jiraUploads.length, internal ? 2 : 1);
    assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, publicFile.id), true);
    assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, privateFile.id), internal);
  }
});

test('Fresh bot and pairing note files stay excluded even with syncInternalNotes', async t => {
  const f = fixture(t, { syncComments: true, syncInternalNotes: true, syncAttachments: true });
  f.seedLink();
  f.db.getFreshConnectionConfig = () => ({ serviceAgentId: 77 }) as any;
  const botFile = fixtureAttachment(94);
  const pairingFile = fixtureAttachment(95);
  f.ticket.attachments = [botFile, pairingFile];
  f.conversations.push(
    { id: 1, body: '<p>Bot note</p>', private: true, user_id: 77, attachments: [botFile] } as any,
    { id: 2, body: '<p>[###jira-sync-hub:comment:x]</p>', private: true, attachments: [pairingFile] }
  );
  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 0);
  assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, botFile.id), false);
  assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, pairingFile.id), false);
});

test('Fresh description creation preserves inline ADF without re-uploading the ticket attachment', async t => {
  const f = fixture(t, { syncAttachments: true });
  const file = fixtureAttachment(91);
  f.ticket.attachments = [file];
  f.editFreshDescription(`<p>Screenshot</p><p><img src="${file.attachment_url}" data-id="${file.id}"></p>`);
  await f.pollFresh();
  await f.pollJira();
  await f.pollFresh();
  assert.deepEqual(f.jiraUploads.map(upload => upload.bytes), [NEW_BYTES]);
  assert.equal(f.freshUploads.length, 0);
  assert.equal(f.db.getSyncLinksByIntegration(f.rule.id).length, 1);
  assert.match(JSON.stringify(f.jiraFields.description), /"type":"mediaSingle"/);
  assert.match(JSON.stringify(f.jiraFields.description), new RegExp(NEW_UUID));
});

test('Fresh regular attachment delivery recognizes a legacy inline ID row', async t => {
  const f = fixture(t, { syncAttachments: true });
  f.seedLink();
  const file = fixtureAttachment(91);
  f.ticket.attachments = [file];
  f.db.recordSyncedAttachment(LINK_ID, ORIGINAL_ID, null, ORIGINAL_NAME, NEW_BYTES.length, `inline:id:${file.id}`);
  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 0);
});

test('Fresh note attachment retries recover a Jira POST before its local record', async t => {
  const f = fixture(t, { syncComments: true, syncAttachments: true });
  f.seedLink();
  const file = fixtureAttachment(91);
  f.conversations.push({ id: 1, body: '<p>File</p>', private: false, attachments: [file] });
  const storeResult = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = (key, result) => {
    if (JSON.parse(key)[0] === 'ATTACHMENT_FRESH_TO_JIRA') throw new Error('Interrupted after upload');
    storeResult(key, result);
  };
  await assert.rejects(f.pollFresh(), /Interrupted after upload/);
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, file.id), false);
  f.db.setSideEffectIntentResult = storeResult;
  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.jiraComments.length, 1);
  assert.equal(f.db.isAttachmentSynced(LINK_ID, '', 0, undefined, undefined, file.id), true);
});

const publicNoteImageCases = [
  { name: 'verified data-id', withDataId: true, onTicket: false, urlMatches: true },
  { name: 'matching metadata URL without data-id', withDataId: false, onTicket: false, urlMatches: true },
  { name: 'verified data-id also listed on the ticket', withDataId: true, onTicket: true, urlMatches: true },
  { name: 'unmatched URL without data-id', withDataId: false, onTicket: false, urlMatches: false }
];

for (const scenario of publicNoteImageCases) {
  test(`Freshservice public note inline image with ${scenario.name}`, async t => {
    const f = fixture(t, { syncComments: true, syncAttachments: true, jiraUnflaggedCommentVisibility: 'PUBLIC' });
    // Isolate note media from the fixture's existing Jira description and attachment.
    f.jiraFields.description = descriptionToAdf('<p>Original text</p>');
    f.jiraFields.attachment.length = 0;
    f.ticket.description = adfToHtml(f.jiraFields.description);
    f.seedLink();

    const file = fixtureAttachment(91);
    const src = scenario.urlMatches ? file.attachment_url : NEW_IMAGE_URL + '?token=different';
    const dataId = scenario.withDataId ? ` data-id="${file.id}"` : '';
    const originalNote = { id: 1, body: `<p><img src="${src}"${dataId}></p>`, private: false, attachments: [file] };
    f.conversations.push(originalNote);
    if (scenario.onTicket) f.ticket.attachments = [file];

    await f.pollFresh();
    assert.deepEqual(f.jiraUploads.map(upload => upload.bytes), [NEW_BYTES]);
    assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).get(f.jiraUploads[0].attachment.id), file.id);
    assert.equal(f.jiraComments.length, 1);
    assert.deepEqual(f.jiraComments[0].body.content.filter((node: { type: string }) => node.type === 'mediaSingle'),
      [mediaSingle(NEW_UUID, f.jiraUploads[0].attachment.filename)], 'Jira comment embeds the inline upload');

    await f.pollFresh();
    await f.pollJira();
    await f.pollFresh();
    assert.equal(f.jiraUploads.length, 1);
    assert.equal(f.jiraComments.length, 1);
    assert.equal(f.freshUploads.length, 0);
    assert.equal(f.freshUpdates.length, 0);
    assert.deepEqual(f.conversations, [originalNote]);
  });
}

test('Freshservice public note inline image reuses an earlier regular upload without a matching URL or data-id', async t => {
  const f = fixture(t, { syncComments: true, syncAttachments: true });
  f.seedLink();
  const file = fixtureAttachment(91);
  const note = { id: 1, body: `<p><img src="${NEW_IMAGE_URL}?token=different"></p>`, private: false, attachments: [file] };
  f.conversations.push(note);

  await f.transferFreshAttachments();
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.jiraComments.length, 0);
  await f.pollFresh();
  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.jiraComments.length, 1);
  assert.deepEqual(f.jiraComments[0].body.content.filter((node: { type: string }) => node.type === 'mediaSingle'),
    [mediaSingle(NEW_UUID, f.jiraUploads[0].attachment.filename)]);
});

test('Distinct Freshservice regular attachments with the same bytes and name upload independently', async t => {
  const f = fixture(t, { syncAttachments: true });
  f.seedLink();
  const files = [fixtureAttachment(91), fixtureAttachment(92)];
  f.conversations.push({ id: 1, body: '<p>Two files</p>', private: false, attachments: files });

  await f.pollFresh();
  await f.pollFresh();
  assert.deepEqual(f.jiraUploads.map(upload => upload.bytes), [NEW_BYTES, NEW_BYTES]);
  const ids = f.db.getSyncedFreshAttachmentIds(LINK_ID);
  assert.deepEqual(f.jiraUploads.map(upload => ids.get(upload.attachment.id)), files.map(file => file.id));
});

test('Anonymous inline media recovers an earlier regular Jira POST whose ledger write failed', async t => {
  const f = fixture(t, { syncComments: true, syncAttachments: true });
  f.seedLink();
  const file = fixtureAttachment(91);
  f.conversations.push({ id: 1, body: `<p><img src="${NEW_IMAGE_URL}?token=different"></p>`, private: false, attachments: [file] });

  const record = f.db.recordSyncedAttachment.bind(f.db);
  f.db.recordSyncedAttachment = () => { throw new Error('Interrupted before ledger write'); };
  await assert.rejects(f.transferFreshAttachments(), /Interrupted before ledger write/);
  assert.equal(f.jiraUploads.length, 1);
  f.db.recordSyncedAttachment = record;

  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.jiraComments.length, 1);
  assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).get(f.jiraUploads[0].attachment.id), file.id);
});

test('Regular attachment delivery recovers an earlier anonymous inline Jira POST whose intent result was lost', async t => {
  const f = fixture(t, { syncComments: true, syncAttachments: true });
  f.seedLink();
  const file = fixtureAttachment(91);
  f.conversations.push({ id: 1, body: `<p><img src="${NEW_IMAGE_URL}?token=different"></p>`, private: false, attachments: [file] });

  const saveResult = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = (key, result) => {
    if (JSON.parse(key)[0] === 'INLINE_FRESH_TO_JIRA') {
      f.db.setSideEffectIntentResult = saveResult;
      throw new Error('Interrupted after inline upload');
    }
    saveResult(key, result);
  };
  await assert.rejects(f.pollFresh(), /Interrupted after inline upload/);
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).get(f.jiraUploads[0].attachment.id), file.id);

  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 1);
  assert.equal(f.jiraComments.length, 1);
});

test('A claimed inline upload cannot absorb a second Freshservice file with identical bytes', async t => {
  const f = fixture(t, { syncComments: true, syncAttachments: true });
  f.seedLink();
  const files = [fixtureAttachment(91), fixtureAttachment(92)];
  f.conversations.push({
    id: 1, body: `<p><img src="${NEW_IMAGE_URL}?token=different"></p>`, private: false, attachments: files
  });

  await f.pollFresh();
  await f.pollFresh();
  assert.deepEqual(f.jiraUploads.map(upload => upload.bytes), [NEW_BYTES, NEW_BYTES]);
  const ids = f.db.getSyncedFreshAttachmentIds(LINK_ID);
  assert.deepEqual(f.jiraUploads.map(upload => ids.get(upload.attachment.id)), files.map(file => file.id));
});

test('Jira comment upload prevents stall on fresh_attachment_id=null and reuses attachment for description and round-trips', async t => {
  const f = fixture(t, { syncComments: true, syncInternalNotes: true, jiraUnflaggedCommentVisibility: 'PUBLIC' });
  const freshClient = f.freshClient as any;
  let noteAdds = 0;
  freshClient.addNote = async (_id: number, body: string, isPrivate: boolean, files: Array<{ filename: string; buffer: Buffer }>) => {
    noteAdds++;
    const attachments = files.map((file, idx) => ({ id: ORIGINAL_FRESH_ID + idx, name: file.filename.replaceAll(' ', '_') }));
    const note = { id: 200 + noteAdds, body, private: isPrivate, user_id: 77, attachments };
    f.conversations.push(note);
    return note;
  };
  freshClient.updateNote = async (id: number, body: string) => {
    const note = f.conversations.find(item => item.id === id);
    if (note) note.body = body;
  };
  f.jiraComments.push({
    id: 'c1',
    author: { accountId: 'human', displayName: 'Human' },
    properties: [{ key: 'sd.public.comment', value: { internal: false } }],
    body: jiraDescription('Comment image')
  });

  // Step 1: Jira comment sync uploads Original shot.png and records freshAttachmentId + inline:sha hash.
  f.seedLink();
  await f.pollJira();
  assert.equal(noteAdds, 1);
  assert.equal(f.freshUploads.length, 0);
  assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).get(ORIGINAL_ID), ORIGINAL_FRESH_ID);
  assert.equal(f.freshUpdates.length, 1);
  assert.equal(f.freshUpdates[0].payload.description, '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));

  // Step 2: Round-trip Fresh->Jira with that embedded image must not upload a duplicate copy to Jira.
  f.editFreshDescription('<p>Updated on Fresh</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));
  await f.pollFresh();
  assert.equal(f.jiraUploads.length, 0);
  assert.equal(f.jiraUpdates.length, 1);
  await f.pollJira();
  assert.equal(f.freshUpdates.length, 1);
});

test('Pending ATTACHMENT_JIRA_TO_FRESH intent recovers without duplicate upload when fresh_attachment_id is absent', async t => {
  const f = fixture(t);
  f.seedLink(false);
  const identity = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', f.rule.id, LINK_ID, ORIGINAL_ID);
  const note = {
    id: 301,
    body: `<p>${identity.marker}</p>`,
    private: true,
    attachments: [{ id: ORIGINAL_FRESH_ID, name: 'Original_shot.png' }]
  };
  f.db.beginSideEffectIntent(`["ATTACHMENT_JIRA_TO_FRESH","${f.rule.id}","${LINK_ID}","${ORIGINAL_ID}"]`, {
    kind: 'ATTACHMENT_JIRA_TO_FRESH',
    integrationId: f.rule.id,
    linkId: LINK_ID,
    sourceId: ORIGINAL_ID,
    marker: identity.marker
  });
  f.db.setSideEffectIntentResult(`["ATTACHMENT_JIRA_TO_FRESH","${f.rule.id}","${LINK_ID}","${ORIGINAL_ID}"]`, {
    result: { conversation: note }
  });
  f.conversations.push(note);

  await f.embedDescription();
  assert.equal(f.freshUploads.length, 0);
  assert.equal(f.freshUpdates.length, 1);
  assert.equal(f.ticket.description, '<p>Original text</p>' + image(freshPage(ORIGINAL_FRESH_ID), ORIGINAL_NAME));
  assert.equal(f.db.getSyncedFreshAttachmentIds(LINK_ID).get(ORIGINAL_ID), ORIGINAL_FRESH_ID);
});

test('Jira description image sync respects FRESH_WINS conflict suppression and description lifecycle flags', async t => {
  // 1. FRESH_WINS suppresses description image embedding on Jira updates (both changed and unchanged Jira checksums).
  const fw = fixture(t, { conflictResolution: 'FRESH_WINS' });
  fw.seedLink();
  fw.editFreshDescription('<p>Fresh won</p>' + placeholder(ORIGINAL_NAME));
  await fw.pollJira();
  assert.equal(fw.freshUploads.length, 0);
  assert.equal(fw.freshUpdates.length, 0);
  assert.equal(fw.ticket.description, '<p>Fresh won</p>' + placeholder(ORIGINAL_NAME));

  // 2. syncOnCreate: false blocks description image transfer on creation.
  const createOff = fixture(t, {
    fieldMappings: [{ jiraField: 'description', freshField: 'description', direction: 'JIRA_TO_FRESH', syncOnCreate: false, syncOnUpdate: true }]
  });
  await createOff.pollJira();
  assert.equal(createOff.freshUploads.length, 0);
  assert.equal(createOff.freshUpdates.length, 1); // only creation marker cleanup / empty description

  // 3. syncOnUpdate: false blocks description image transfer on updates and direct calls.
  const updateOff = fixture(t, {
    fieldMappings: [{ jiraField: 'description', freshField: 'description', direction: 'JIRA_TO_FRESH', syncOnCreate: true, syncOnUpdate: false }]
  });
  updateOff.seedLink();
  updateOff.editJiraDescription('Edited Jira text');
  await updateOff.pollJira();
  assert.equal(updateOff.freshUploads.length, 0);
  assert.equal(updateOff.freshUpdates.length, 0);

  assert.equal(jiraDescriptionDoc({ key: JIRA_KEY, fields: { description: jiraDescription('x') } }, updateOff.rule, false), undefined);
  assert.ok(jiraDescriptionDoc({ key: JIRA_KEY, fields: { description: jiraDescription('x') } }, updateOff.rule, true));
  await updateOff.embedDescription();
  assert.equal(updateOff.freshUploads.length, 0);
});

test('embedKnownFreshImages handles no-ops, rethrows transient errors, and swallows non-transient errors cleanly', async t => {
  const f = fixture(t);
  f.seedLink(true);
  const html = `<p>Body</p>${placeholder(ORIGINAL_NAME)}`;
  const issue: JiraIssue = { id: '1', key: JIRA_KEY, fields: { ...f.jiraFields } };
  let getIssueCalls = 0;
  const jiraStub: any = {
    getIssue: async () => { getIssueCalls++; return structuredClone(issue); },
    getAttachmentMediaId: async () => ORIGINAL_UUID
  };

  // Early no-ops
  assert.equal(await embedKnownFreshImages(f.db, issue, JIRA_KEY, LINK_ID, jiraStub, f.freshClient, { ...f.rule, syncInlineImages: false }, html), html);
  assert.equal(await embedKnownFreshImages(f.db, issue, JIRA_KEY, LINK_ID, jiraStub, f.freshClient, f.rule, '<p>No placeholder</p>'), '<p>No placeholder</p>');
  assert.equal(await embedKnownFreshImages(f.db, { id: '1', key: JIRA_KEY, fields: { description: descriptionToAdf('<p>Text</p>') } }, JIRA_KEY, LINK_ID, jiraStub, f.freshClient, f.rule, html), html);
  assert.equal(getIssueCalls, 0);

  // Without an attachment page URL, Jira issue hydration is unnecessary.
  const clientWithoutPageUrl = { getAttachmentPageUrl: () => null } as unknown as FreshClient;
  const issueWithoutAttachments: JiraIssue = { id: '1', key: JIRA_KEY, fields: { description: jiraDescription('Text') } };
  assert.equal(await embedKnownFreshImages(f.db, issueWithoutAttachments, JIRA_KEY, LINK_ID, jiraStub, clientWithoutPageUrl, f.rule, html), html);
  assert.equal(getIssueCalls, 0);

  // When all known fresh IDs are null on Freshservice, skips cleanly
  const fNull = fixture(t);
  fNull.seedLink(false);
  assert.equal(await embedKnownFreshImages(fNull.db, issue, JIRA_KEY, LINK_ID, jiraStub, fNull.freshClient, fNull.rule, html), html);

  // Transient error when hydrating issue or resolving media UUID rethrows
  for (const details of [{ response: { status: 429 } }, { response: { status: 503 } }, { code: 'ECONNRESET' }]) {
    const err = Object.assign(new Error('Transient failure'), details);
    const failingJira: any = {
      getIssue: async () => { throw err; },
      getAttachmentMediaId: async () => ORIGINAL_UUID
    };
    await assert.rejects(
      embedKnownFreshImages(f.db, issueWithoutAttachments, JIRA_KEY, LINK_ID, failingJira, f.freshClient, f.rule, html),
      actual => actual === err
    );
  }

  // Non-transient error (e.g. 404 or AmbiguousMediaError) logs sanitized warning and returns original html
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const fatalJira: any = {
      getIssue: async () => { throw Object.assign(new Error('Bearer secret-token'), { response: { status: 404 } }); },
      getAttachmentMediaId: async () => ORIGINAL_UUID
    };
    const result = await embedKnownFreshImages(f.db, issueWithoutAttachments, JIRA_KEY, LINK_ID, fatalJira, f.freshClient, f.rule, html);
    assert.equal(result, html);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Could not embed known images for Jira P-1/);
    assert.doesNotMatch(warnings[0], /secret-token/);
  } finally {
    console.warn = origWarn;
  }
});

test('syncJiraDescriptionImagesToFresh skips the ticket read when no attachment page URL is available', async t => {
  const f = fixture(t);
  f.seedLink(true);
  f.freshClient.getAttachmentPageUrl = () => null;
  f.freshClient.getTicket = async () => assert.fail('should skip the Freshworks ticket read');

  await f.embedDescription();
  assert.equal(f.freshUpdates.length, 0);
  assert.equal(f.freshUploads.length, 0);
});

test('syncJiraDescriptionImagesToFresh handles resolution errors and updateTicket error/readback branches', async t => {
  // Jira media resolution transient errors rethrow; non-transient errors warn.
  const f = fixture(t);
  f.seedLink(true);
  const issue: JiraIssue = { id: '1', key: JIRA_KEY, fields: f.jiraFields };
  const transientErr = Object.assign(new Error('Rate limited'), { response: { status: 429 } });
  await assert.rejects(
    syncJiraDescriptionImagesToFresh(f.db, issue, JIRA_KEY, TICKET_ID, LINK_ID, {
      getIssue: async () => { throw transientErr; }
    } as any, f.freshClient, f.rule),
    actual => actual === transientErr
  );

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    await syncJiraDescriptionImagesToFresh(f.db, issue, JIRA_KEY, TICKET_ID, LINK_ID, {
      getIssue: async () => { throw Object.assign(new Error('Bearer leak-secret'), { response: { status: 400 } }); }
    } as any, f.freshClient, f.rule);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Could not resolve description images of Jira P-1/);
    assert.doesNotMatch(warnings[0], /leak-secret/);
    assert.equal(f.freshUpdates.length, 0);

    // updateTicket transient error rethrows; non-transient error warns and skips success log
    const jiraOk = {
      getIssue: async () => structuredClone(issue),
      getAttachmentMediaId: async () => ORIGINAL_UUID
    } as unknown as JiraClient;
    const updateTransient = Object.assign(new Error('Bad gateway'), { response: { status: 503 } });
    await assert.rejects(
      syncJiraDescriptionImagesToFresh(f.db, issue, JIRA_KEY, TICKET_ID, LINK_ID, jiraOk, {
        ...f.freshClient,
        updateTicket: async () => { throw updateTransient; }
      } as unknown as FreshClient, f.rule),
      actual => actual === updateTransient
    );

    warnings.length = 0;
    await syncJiraDescriptionImagesToFresh(f.db, issue, JIRA_KEY, TICKET_ID, LINK_ID, jiraOk, {
      ...f.freshClient,
      updateTicket: async () => { throw Object.assign(new Error('Invalid HTML'), { response: { status: 422 } }); }
    } as unknown as FreshClient, f.rule);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Embedding Jira images in the Freshworks description/);
    assert.equal(f.db.getLogs().filter(l => l.action === 'UPDATE_TICKET').length, 0);

    // updateTicket omitting description triggers readback; readback failure warns but still logs success
    warnings.length = 0;
    let ticketGets = 0;
    await syncJiraDescriptionImagesToFresh(f.db, issue, JIRA_KEY, TICKET_ID, LINK_ID, jiraOk, {
      ...f.freshClient,
      getTicket: async () => {
        ticketGets++;
        if (ticketGets === 1) return structuredClone(f.ticket);
        throw new Error('readback failed');
      },
      updateTicket: async () => ({ id: TICKET_ID } as FreshTicket)
    } as unknown as FreshClient, f.rule);
    assert.equal(ticketGets, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Reading back Freshworks ticket after update/);
    assert.equal(f.db.getLogs().filter(l => l.action === 'UPDATE_TICKET' && l.status === 'SUCCESS').length, 1);
  } finally {
    console.warn = origWarn;
  }

  // Attachment transfer failure records SYNC_ATTACHMENTS FAILED log and throws via throwSideEffectFailures
  const fFail = fixture(t);
  fFail.seedLink();
  await assert.rejects(
    syncJiraDescriptionImagesToFresh(fFail.db, { id: '1', key: JIRA_KEY, fields: fFail.jiraFields }, JIRA_KEY, TICKET_ID, LINK_ID, {
      getIssue: async () => ({ id: '1', key: JIRA_KEY, fields: fFail.jiraFields }),
      getAttachmentMediaId: async () => ORIGINAL_UUID,
      downloadAttachment: async () => { throw new Error('download broken'); }
    } as unknown as JiraClient, fFail.freshClient, fFail.rule),
    /download broken/
  );
  assert.ok(fFail.db.getLogs().some(l => l.action === 'SYNC_ATTACHMENTS' && l.status === 'FAILED'));
});
