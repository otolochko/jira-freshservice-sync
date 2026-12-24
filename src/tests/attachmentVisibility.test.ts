import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { syncJiraAttachmentsToFresh } from '../services/sync/attachmentSync.js';
import { textToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule, JiraAttachment } from '../types/index.js';

function createFixture(t: TestContext, ruleOverrides: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const baseRule: IntegrationRule = {
    id: 'rule-vis',
    name: 'Visibility Rule',
    enabled: true,
    jiraProjectKey: 'PROJ',
    jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [],
    priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings: [],
    issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false },
    syncComments: true,
    syncAttachments: true,
    syncOnlyPublicAttachments: true,
    syncInternalNotes: true,
    syncInlineImages: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...ruleOverrides
  };
  const ids = saveConnectedIntegration(db, baseRule);
  const rule = db.getIntegration(baseRule.id)!;
  db.saveSyncLink({
    id: 'link-1',
    integrationId: rule.id,
    jiraIssueId: '1001',
    jiraIssueKey: 'PROJ-1',
    freshTicketId: 42,
    lastSyncedAt: new Date().toISOString()
  });

  const issueAttachments: JiraAttachment[] = [];
  const comments: any[] = [];
  const mediaIdMap = new Map<string, string>();
  const mediaLookups: string[] = [];
  const uploadedFiles: Array<{ ticketId: number; filename: string }> = [];
  const issueFields: { attachment: JiraAttachment[]; description?: unknown } = { attachment: issueAttachments };

  const jiraClient: any = {
    getIssue: async () => ({ id: '1001', key: 'PROJ-1', fields: issueFields }),
    getComments: async () => comments,
    downloadAttachment: async (url: string) => Buffer.from(`bytes:${url}`),
    getAttachmentMediaId: async (id: string) => {
      mediaLookups.push(id);
      return mediaIdMap.get(id);
    }
  };

  let nextFreshAttachmentId = 500;
  const freshClient: any = {
    getConversations: async () => [],
    addAttachmentAsNote: async (ticketId: number, filename: string) => {
      uploadedFiles.push({ ticketId, filename });
      return { conversation: { id: 900 + uploadedFiles.length, attachments: [{ id: ++nextFreshAttachmentId, name: filename }] } };
    }
  };

  const run = () => syncJiraAttachmentsToFresh(db, 'PROJ-1', 42, 'link-1', jiraClient, freshClient, rule);

  return { db, rule, ids, issueAttachments, issueFields, comments, mediaIdMap, mediaLookups, uploadedFiles, jiraClient, freshClient, run };
}

const att = (id: string, filename: string): JiraAttachment => ({
  id,
  filename,
  size: 12,
  content: `https://test.atlassian.net/rest/api/3/attachment/content/${id}`
});

const mediaParagraph = (attrs: Record<string, unknown>) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'mediaSingle', content: [{ type: 'media', attrs }] }]
});

const NODE_TYPES = ['media', 'mediaInline'] as const;

/** A file in a block of its own (`media`) or inside a line of text (`mediaInline`). */
const fileNode = (type: typeof NODE_TYPES[number], attrs: Record<string, unknown>) => type === 'media'
  ? { type: 'mediaSingle', content: [{ type, attrs }] }
  : { type: 'paragraph', content: [{ type, attrs }] };

const adfDoc = (...content: object[]) => ({ type: 'doc', version: 1, content });

const INTERNAL_FLAG = { properties: [{ key: 'sd.public.comment', value: { internal: true } }] };
const PUBLIC_FLAG = { properties: [{ key: 'sd.public.comment', value: { internal: false } }] };

/** A media UUID that no attachment of the fixture has unless a test maps one to it. */
const UUID = '0bbbcebc-9722-4bc3-921c-01a166201dda';

const uploadedNames = (f: ReturnType<typeof createFixture>) => f.uploadedFiles.map(u => u.filename);
const skippedLogs = (f: ReturnType<typeof createFixture>) =>
  f.db.getLogs().filter(log => log.action === 'SYNC_ATTACHMENTS' && log.status === 'SKIPPED').map(log => log.message).sort();

test('role-restricted comment hides its attachment even when jiraUnflaggedCommentVisibility is PUBLIC', async t => {
  const f = createFixture(t, { jiraUnflaggedCommentVisibility: 'PUBLIC' });
  f.issueAttachments.push(att('101', 'secret-role.pdf'), att('102', 'public-note.pdf'));
  f.comments.push(
    {
      id: 'c1',
      visibility: { type: 'role', value: 'Service Desk Team' },
      body: mediaParagraph({ id: '101', alt: 'secret-role.pdf', type: 'file' })
    },
    {
      id: 'c2',
      properties: [{ key: 'sd.public.comment', value: { internal: false } }],
      body: mediaParagraph({ id: '102', alt: 'public-note.pdf', type: 'file' })
    }
  );

  await f.run();
  assert.deepEqual(f.uploadedFiles.map(u => u.filename), ['public-note.pdf']);
});

test('unflagged comment hides attachment by default (INTERNAL) and allows it when jiraUnflaggedCommentVisibility is PUBLIC', async t => {
  const internalDefault = createFixture(t);
  internalDefault.issueAttachments.push(att('101', 'unflagged.pdf'));
  internalDefault.comments.push({
    id: 'c1',
    body: mediaParagraph({ id: '101', alt: 'unflagged.pdf', type: 'file' })
  });
  await internalDefault.run();
  assert.deepEqual(internalDefault.uploadedFiles, []);

  const publicRule = createFixture(t, { jiraUnflaggedCommentVisibility: 'PUBLIC' });
  publicRule.issueAttachments.push(att('101', 'unflagged.pdf'));
  publicRule.comments.push({
    id: 'c1',
    body: mediaParagraph({ id: '101', alt: 'unflagged.pdf', type: 'file' })
  });
  await publicRule.run();
  assert.deepEqual(publicRule.uploadedFiles.map(u => u.filename), ['unflagged.pdf']);
});

test('sd.public.comment without explicit internal: false is treated as internal', async t => {
  const f = createFixture(t, { jiraUnflaggedCommentVisibility: 'PUBLIC' });
  f.issueAttachments.push(att('101', 'malformed-flag.pdf'));
  f.comments.push({
    id: 'c1',
    properties: [{ key: 'sd.public.comment', value: {} }],
    body: mediaParagraph({ id: '101', alt: 'malformed-flag.pdf', type: 'file' })
  });

  await f.run();
  assert.deepEqual(f.uploadedFiles, []);
});

test('Jira Cloud ADF media UUID node without alt or REST id hides attachment via getAttachmentMediaId and caches lookups across comments', async t => {
  const uuidInternal = '0bbbcebc-9722-4bc3-921c-01a166201dda';
  const uuidSecond = '11111111-2222-4333-8444-555555555555';
  const uuidPublic = '22222222-3333-4444-8555-666666666666';

  const f = createFixture(t);
  f.issueAttachments.push(
    att('1001', 'internal-cloud.png'),
    att('1002', 'second-internal.png'),
    att('1003', 'public-cloud.png')
  );
  f.mediaIdMap.set('1001', uuidInternal);
  f.mediaIdMap.set('1002', uuidSecond);
  f.mediaIdMap.set('1003', uuidPublic);

  f.comments.push(
    {
      id: 'c1',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: {
        type: 'doc',
        version: 1,
        content: [
          { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: uuidInternal, collection: 'jira-1001-comment-1' } }] },
          { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'external', url: 'https://example.invalid/logo.png' } }] }
        ]
      }
    },
    {
      id: 'c2',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: mediaParagraph({ type: 'file', id: uuidSecond, collection: 'jira-1001-comment-2' })
    },
    {
      id: 'c3',
      properties: [{ key: 'sd.public.comment', value: { internal: false } }],
      body: mediaParagraph({ type: 'file', id: uuidPublic, collection: 'jira-1001-comment-3' })
    }
  );

  await f.run();
  assert.deepEqual(f.uploadedFiles.map(u => u.filename), ['public-cloud.png']);
  // Each attachment's media UUID should be resolved at most once across internal comments on the issue.
  assert.deepEqual(f.mediaLookups.sort(), ['1001', '1002', '1003']);
});

test('public comment attachment is synced normally while internal comment attachments are withheld', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('201', 'internal.txt'), att('202', 'public.txt'), att('203', 'issue-level.txt'));
  f.comments.push(
    {
      id: 'c1',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: textToAdf('Please review internal.txt before sharing.')
    },
    {
      id: 'c2',
      properties: [{ key: 'sd.public.comment', value: { internal: false } }],
      body: textToAdf('Shared public.txt with customer.')
    }
  );

  await f.run();
  assert.deepEqual(f.uploadedFiles.map(u => u.filename), ['public.txt', 'issue-level.txt']);
});

test('short numeric att.id does not false-positive on unrelated numbers, keys, dates, or ADF version in internal comments', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(
    att('10', 'public-ten.png'),
    att('1', 'public-one.png'),
    att('9722', 'public-uuid-part.png'),
    att('20', 'secret-wiki.png'),
    att('30', 'embedded.png')
  );
  // The media node has to match an attachment: an unmatched one would hold every file back.
  f.mediaIdMap.set('30', '0bbbcebc-9722-4bc3-921c-01a166201dda');
  f.comments.push(
    {
      id: 'c1',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Saw 100 errors and 1024 timeouts on PROJ-10 around 2026-10-05; check !20|thumbnail!' }]
          },
          {
            type: 'mediaSingle',
            content: [{ type: 'media', attrs: { type: 'file', id: '0bbbcebc-9722-4bc3-921c-01a166201dda' } }]
          }
        ]
      }
    }
  );

  await f.run();
  assert.deepEqual(
    f.uploadedFiles.map(u => u.filename),
    ['public-ten.png', 'public-one.png', 'public-uuid-part.png']
  );
});

test('wiki markup, attachment URLs, and duplicate alt filenames in internal comments are still blocked', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(
    att('10', 'by-url.png'),
    att('11', 'dup.png'),
    att('12', 'dup.png'),
    att('13', 'wiki file.pdf'),
    att('14', 'data.png'),
    att('15', 'a.png')
  );
  f.comments.push(
    {
      id: 'c1',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: 'Internal wiki [^wiki file.pdf] and https://test.atlassian.net/secure/attachment/10/by-url.png plus a.png'
    },
    {
      id: 'c2',
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
      body: mediaParagraph({ id: 'missing-uuid', alt: 'dup.png', type: 'file' })
    }
  );

  await f.run();
  assert.deepEqual(f.uploadedFiles.map(u => u.filename), ['data.png']);
});

test('transient error from getAttachmentMediaId propagates instead of leaking an unverified attachment', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'maybe-internal.png'));
  f.comments.push({
    id: 'c1',
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: mediaParagraph({ type: 'file', id: '0bbbcebc-9722-4bc3-921c-01a166201dda' })
  });
  f.jiraClient.getAttachmentMediaId = async () => {
    throw Object.assign(new Error('Rate limited'), { response: { status: 429, headers: {} } });
  };

  await assert.rejects(f.run(), /Rate limited/);
  assert.deepEqual(f.uploadedFiles, []);
});

test('a non-transient 404 from getAttachmentMediaId leaves the node unmatched and holds the other files back', async t => {
  const f = createFixture(t);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  f.issueAttachments.push(att('101', 'fallback-secret.png'), att('102', 'other-public.png'));
  f.comments.push({
    id: 'c1',
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: mediaParagraph({ type: 'file', id: '0bbbcebc-9722-4bc3-921c-01a166201dda', alt: 'fallback-secret.png' })
  });
  // Without alt the second node can only be matched by the UUID lookup.
  f.comments.push({
    id: 'c2',
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: mediaParagraph({ type: 'file', id: '11111111-2222-4333-8444-555555555555' })
  });
  f.jiraClient.getAttachmentMediaId = async () => {
    throw Object.assign(new Error('Not Found'), { response: { status: 404, headers: {} } });
  };

  await f.run();
  assert.deepEqual(f.uploadedFiles, []);
  // The first file is tied by its alt; only the other one is held for the unmatched node.
  const logs = skippedLogs(f);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /attachment 102 "other-public\.png".*internal comment c2 of PROJ-1/);
});

test('a file an internal comment holds as media or mediaInline, with alt or only the UUID, is held back', async t => {
  const comments = [
    ['internal', 'INTERNAL', INTERNAL_FLAG, true],
    ['role-restricted', 'INTERNAL', { ...PUBLIC_FLAG, visibility: { type: 'role', value: 'Service Desk Team' } }, true],
    ['unflagged under INTERNAL', 'INTERNAL', {}, true],
    ['flagged public', 'INTERNAL', PUBLIC_FLAG, false],
    ['unflagged under PUBLIC', 'PUBLIC', {}, false]
  ] as const;
  for (const type of NODE_TYPES) {
    for (const alt of ['target.pdf', undefined]) {
      for (const [kind, jiraUnflaggedCommentVisibility, extra, internal] of comments) {
        const f = createFixture(t, { jiraUnflaggedCommentVisibility });
        f.issueAttachments.push(att('101', 'target.pdf'), att('102', 'other.pdf'));
        if (!alt) f.mediaIdMap.set('101', UUID);
        f.comments.push({ id: 'c1', ...extra, body: adfDoc(fileNode(type, { type: 'file', id: UUID, ...(alt ? { alt } : {}) })) });

        await f.run();
        assert.deepEqual(uploadedNames(f), internal ? ['other.pdf'] : ['target.pdf', 'other.pdf'], `${type}, ${alt ? 'alt' : 'UUID only'}, ${kind}`);
      }
    }
  }
});

test('an unmatched file in an internal comment holds back every file that neither a public comment nor the description embeds', async t => {
  for (const type of NODE_TYPES) {
    const f = createFixture(t);
    f.issueAttachments.push(att('101', 'loose.pdf'), att('102', 'in-public.pdf'), att('103', 'in-description.pdf'),
      att('104', 'named-in-public.pdf'), att('105', 'internal-and-public.pdf'));
    f.issueFields.description = adfDoc(fileNode(type, { type: 'file', id: '103' }));
    f.comments.push(
      { id: 'c1', ...INTERNAL_FLAG, body: adfDoc(fileNode(type, { type: 'file', id: UUID }), fileNode(type, { type: 'file', id: '105' })) },
      { id: 'c2', ...PUBLIC_FLAG, body: adfDoc(...textToAdf('see named-in-public.pdf').content!,
        fileNode(type, { type: 'file', id: '102' }), fileNode(type, { type: 'file', id: '105' })) }
    );

    await f.run();
    assert.deepEqual(uploadedNames(f), ['in-public.pdf', 'in-description.pdf'], type);
  }
});

test('a file held for an unmatched node is logged once, gets no ledger row and is copied once the node is gone', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'first.pdf'), att('102', 'second.pdf'));
  f.comments.push({ id: '90017', ...INTERNAL_FLAG, body: adfDoc(fileNode('media', { type: 'file', id: UUID })) });

  await f.run();
  await f.run();
  assert.deepEqual(f.uploadedFiles, []);
  const logs = skippedLogs(f);
  assert.equal(logs.length, 2);
  for (const [i, file] of [/101 "first\.pdf"/, /102 "second\.pdf"/].entries()) {
    assert.match(logs[i], file);
    assert.match(logs[i], /internal comment 90017 of PROJ-1/);
  }
  for (const a of f.issueAttachments) assert.equal(f.db.findSyncedAttachmentRow('link-1', a.filename, a.size, undefined, a.id), null, a.filename);

  f.comments[0].body = textToAdf('The broken file is removed.');
  await f.run();
  assert.deepEqual(uploadedNames(f), ['first.pdf', 'second.pdf']);
});

test('an external image in an internal comment holds back only the attachment its URL or alt names', async t => {
  for (const [url, alt, uploaded] of [
    ['https://test.atlassian.net/rest/api/3/attachment/content/101', undefined, ['other.pdf']],
    ['https://example.invalid/logo.png', 'target.pdf', ['other.pdf']],
    ['https://example.invalid/logo.png', 'logo', ['target.pdf', 'other.pdf']]
  ] as const) {
    const f = createFixture(t);
    f.issueAttachments.push(att('101', 'target.pdf'), att('102', 'other.pdf'));
    f.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'external', url, ...(alt ? { alt } : {}) }) });

    await f.run();
    assert.deepEqual(uploadedNames(f), uploaded, `${url} ${alt}`);
  }
});

test('an external image in a public comment does not release the file its alt names', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'loose.pdf'));
  f.comments.push(
    { id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID }) },
    { id: 'c2', ...PUBLIC_FLAG, body: mediaParagraph({ type: 'external', url: 'https://example.invalid/logo.png', alt: 'loose.pdf' }) }
  );

  await f.run();
  assert.deepEqual(f.uploadedFiles, []);
});

test('a 429 on the media id lookup for a public comment fails the pass and uploads nothing', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'loose.pdf'));
  f.comments.push(
    // Not a UUID, so the node is unmatched without any lookup: the only lookup is the public comment's.
    { id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: 'missing-uuid' }) },
    { id: 'c2', ...PUBLIC_FLAG, body: mediaParagraph({ type: 'file', id: UUID }) }
  );
  f.jiraClient.getAttachmentMediaId = async () => {
    throw Object.assign(new Error('Rate limited'), { response: { status: 429, headers: {} } });
  };

  await assert.rejects(f.run(), /Rate limited/);
  assert.deepEqual(f.uploadedFiles, []);
});

test('public comments and the description are not resolved while every internal node is matched by id or alt', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'by-id.pdf'), att('102', 'by-alt.pdf'), att('103', 'public.pdf'));
  f.mediaIdMap.set('102', UUID);
  f.comments.push(
    { id: 'c1', ...INTERNAL_FLAG, body: adfDoc(fileNode('media', { type: 'file', id: '101' }), fileNode('mediaInline', { type: 'file', id: UUID, alt: 'by-alt.pdf' })) },
    { id: 'c2', ...PUBLIC_FLAG, body: mediaParagraph({ type: 'file', id: '22222222-3333-4444-8555-666666666666' }) }
  );

  await f.run();
  assert.deepEqual(uploadedNames(f), ['public.pdf']);
  // Only the file the alt names is checked against the media id of the node.
  assert.deepEqual(f.mediaLookups, ['102']);
});

/** Media ids of three attachments, one of which carries the name another file's node shows. */
const OTHER_UUID = '11111111-2222-4333-8444-555555555555';

test('the media id of a node overrules an alt that names another file, for internal and for public comments', async t => {
  const internal = createFixture(t);
  internal.issueAttachments.push(att('101', 'report.pdf'), att('102', 'report (2).pdf'), att('103', 'other.pdf'));
  internal.mediaIdMap.set('101', OTHER_UUID).set('102', UUID);
  internal.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'report.pdf' }) });
  await internal.run();
  assert.deepEqual(uploadedNames(internal), ['other.pdf']);

  const shown = createFixture(t);
  shown.issueAttachments.push(att('101', 'loose.pdf'), att('102', 'screen.png'));
  shown.mediaIdMap.set('101', OTHER_UUID).set('102', UUID);
  shown.comments.push(
    { id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: '22222222-3333-4444-8555-666666666666' }) },
    { id: 'c2', ...PUBLIC_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'loose.pdf' }) }
  );
  await shown.run();
  assert.deepEqual(uploadedNames(shown), ['screen.png']);
});

test('a node whose alt names a file with another media id is unmatched when no attachment has its own', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'report.pdf'), att('102', 'other.pdf'));
  f.mediaIdMap.set('101', OTHER_UUID);
  f.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'report.pdf' }) });
  await f.run();
  assert.deepEqual(f.uploadedFiles, []);
  assert.match(skippedLogs(f).join(), /attachment 102 "other\.pdf"/);
});

test('an attachment whose media id Jira refuses does not make the nodes of the others unmatched', async t => {
  const f = createFixture(t);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  f.issueAttachments.push(att('100', 'lost.bin'), att('101', 'in-public.pdf'), att('102', 'internal.pdf'));
  const known = new Map([['101', OTHER_UUID], ['102', UUID]]);
  f.jiraClient.getAttachmentMediaId = async (id: string) => {
    if (id === '100') throw Object.assign(new Error('Not Found'), { response: { status: 404, headers: {} } });
    return known.get(id);
  };
  f.comments.push(
    { id: 'c1', ...INTERNAL_FLAG, body: adfDoc(fileNode('mediaInline', { type: 'file', id: UUID })) },
    { id: 'c2', ...PUBLIC_FLAG, body: adfDoc(fileNode('mediaInline', { type: 'file', id: OTHER_UUID })) }
  );
  await f.run();
  assert.deepEqual(uploadedNames(f), ['lost.bin', 'in-public.pdf']);

  // A node of the refused file itself stays unmatched; the publicly embedded file is still released.
  f.db.saveSyncLink({ id: 'link-2', integrationId: f.rule.id, jiraIssueId: '1002', jiraIssueKey: 'PROJ-2', freshTicketId: 43, lastSyncedAt: new Date().toISOString() });
  f.uploadedFiles.length = 0;
  f.comments.push({ id: 'c3', ...INTERNAL_FLAG, body: adfDoc(fileNode('media', { type: 'file', id: '22222222-3333-4444-8555-666666666666' })) });
  await syncJiraAttachmentsToFresh(f.db, 'PROJ-2', 43, 'link-2', f.jiraClient, f.freshClient, f.rule);
  assert.deepEqual(uploadedNames(f), ['in-public.pdf']);
});

test('a file embedded in the field that fills the ticket description counts as public', async t => {
  const f = createFixture(t, { fieldMappings: [{ jiraField: 'customfield_1', freshField: 'description', direction: 'JIRA_TO_FRESH' }] });
  f.issueAttachments.push(att('101', 'in-field.pdf'), att('102', 'loose.pdf'));
  Object.assign(f.issueFields, { customfield_1: adfDoc(fileNode('media', { type: 'file', id: '101' })) });
  f.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID }) });
  await f.run();
  assert.deepEqual(uploadedNames(f), ['in-field.pdf']);
  assert.equal(skippedLogs(f).length, 1);
});

test('an alt that names a file whose media id is refused does not outweigh the media id of the node', async t => {
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const refusedFirst = (f: ReturnType<typeof createFixture>) => {
    f.jiraClient.getAttachmentMediaId = async (id: string) => {
      if (id === '101') throw Object.assign(new Error('Not Found'), { response: { status: 404, headers: {} } });
      return id === '102' ? UUID : OTHER_UUID;
    };
  };
  const internal = createFixture(t);
  refusedFirst(internal);
  internal.issueAttachments.push(att('101', 'report.pdf'), att('102', 'report-2.pdf'), att('103', 'other.pdf'));
  internal.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'report.pdf' }) });
  await internal.run();
  assert.deepEqual(uploadedNames(internal), ['other.pdf']);

  const shown = createFixture(t);
  refusedFirst(shown);
  shown.issueAttachments.push(att('101', 'secret.pdf'), att('102', 'shown.png'));
  shown.comments.push(
    { id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: '22222222-3333-4444-8555-666666666666' }) },
    { id: 'c2', ...PUBLIC_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'secret.pdf' }) }
  );
  await shown.run();
  assert.deepEqual(uploadedNames(shown), ['shown.png']);
});

test('a media id lookup that fails without a definite refusal fails the pass', async t => {
  for (const error of [{ code: 'EHOSTUNREACH' }, { response: { status: 408, headers: {} } }, { response: { status: 403, headers: {} } }, { response: { status: 502, headers: {} } }]) {
    const f = createFixture(t);
    f.issueAttachments.push(att('101', 'internal.pdf'));
    f.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID }) });
    f.jiraClient.getAttachmentMediaId = async () => { throw Object.assign(new Error('lookup failed'), error); };
    await assert.rejects(f.run(), /lookup failed/, JSON.stringify(error));
    assert.deepEqual(f.uploadedFiles, []);
  }
});

test('comment media is looked up only while a file can still be copied, so a refused lookup does not fail a settled pair', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'internal.pdf'), att('102', 'public.pdf'));
  f.mediaIdMap.set('101', UUID);
  f.comments.push({ id: 'c1', ...INTERNAL_FLAG, body: mediaParagraph({ type: 'file', id: UUID, alt: 'internal.pdf' }) });
  await f.run();
  assert.deepEqual([uploadedNames(f), f.mediaLookups], [['public.pdf'], ['101']]);

  // The internal file never gets a ledger row; its name alone holds it back.
  const resolveMedia = f.jiraClient.getAttachmentMediaId;
  f.jiraClient.getAttachmentMediaId = async () => { throw Object.assign(new Error('Forbidden'), { response: { status: 403, headers: {} } }); };
  await f.run();
  assert.deepEqual(uploadedNames(f), ['public.pdf']);

  // A new file can be the one the comment embeds, so now the lookup decides, and its refusal fails the pass.
  f.issueAttachments.push(att('103', 'new.pdf'));
  await assert.rejects(f.run(), /Forbidden/);
  assert.deepEqual(uploadedNames(f), ['public.pdf']);
  f.jiraClient.getAttachmentMediaId = resolveMedia;
  await f.run();
  assert.deepEqual(uploadedNames(f), ['public.pdf', 'new.pdf']);
});

test('the comments are not read once every file of the issue is copied', async t => {
  const f = createFixture(t);
  f.issueAttachments.push(att('101', 'first.pdf'), att('102', 'second.pdf'));
  await f.run();
  f.jiraClient.getComments = async () => { throw new Error('comments were read'); };
  await f.run();
  assert.deepEqual(uploadedNames(f), ['first.pdf', 'second.pdf']);
});
