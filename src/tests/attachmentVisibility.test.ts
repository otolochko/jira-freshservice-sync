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

  const jiraClient: any = {
    getIssue: async () => ({ id: '1001', key: 'PROJ-1', fields: { attachment: issueAttachments } }),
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

  return { db, rule, ids, issueAttachments, comments, mediaIdMap, mediaLookups, uploadedFiles, jiraClient, freshClient, run };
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
    att('20', 'secret-wiki.png')
  );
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

test('non-transient 404 from getAttachmentMediaId falls back to alt filename without crashing', async t => {
  const f = createFixture(t);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  f.issueAttachments.push(att('101', 'fallback-secret.png'), att('102', 'other-public.png'));
  f.comments.push({
    id: 'c1',
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: mediaParagraph({ type: 'file', id: '0bbbcebc-9722-4bc3-921c-01a166201dda', alt: 'fallback-secret.png' })
  });
  // Simulate an issue where alt alone did not match if another attachment was deleted, or force UUID resolution path.
  f.comments.push({
    id: 'c2',
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: mediaParagraph({ type: 'file', id: '11111111-2222-4333-8444-555555555555' })
  });
  f.jiraClient.getAttachmentMediaId = async () => {
    throw Object.assign(new Error('Not Found'), { response: { status: 404, headers: {} } });
  };

  await f.run();
  assert.deepEqual(f.uploadedFiles.map(u => u.filename), ['other-public.png']);
});
