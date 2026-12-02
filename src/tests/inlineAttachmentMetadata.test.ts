import test from 'node:test';
import assert from 'node:assert/strict';
import { InlineImageService, type InlineImageRegistry } from '../services/sync/inlineImageService.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { AppDatabase } from '../db/database.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';

function fixture() {
  const records = new Map<string, string>();
  const downloads: string[] = [];
  const downloadCalls: Array<{ url: string; options?: { allowCredentialed?: boolean } }> = [];
  const uploads: string[] = [];
  let failUpload = false;
  const registry: InlineImageRegistry = { find: key => records.get(key), record: (key, filename) => { records.set(key, filename); } };
  const fresh: any = {
    downloadAttachment: async (url: string, options?: { allowCredentialed?: boolean }) => {
      downloads.push(url);
      downloadCalls.push({ url, options });
      return Buffer.from(url.includes('other') ? 'other' : 'image');
    }
  };
  const jira: any = { addAttachment: async (_: string, filename: string) => { if (failUpload) throw new Error('upload failed'); uploads.push(filename); return [{ id: uploads.length }]; } };
  const service = new InlineImageService();
  const process = (html: string, attachments?: any[]) => service.processFreshHtmlImagesForJira(html, 'P-1', jira, fresh, registry, attachments);
  return { records, downloads, downloadCalls, uploads, process, fail: (value: boolean) => { failUpload = value; } };
}

test('matching provider metadata replaces malicious src and supports images without src', async () => {
  for (const field of ['attachment_url', 'content_url', 'url']) {
    const f = fixture();
    const result = await f.process('<p>before<img data-id="77" src="http://169.254.169.254/secret"><img data-id="77">after</p>', [{ id: 77, [field]: 'https://files.freshservice.com/image' }]);
    assert.deepEqual(f.downloads, ['https://files.freshservice.com/image']);
    assert.equal(f.uploads.length, 1);
    assert.equal(result.downloadedCount, 2);
    assert.match(result.transformedText, /before\s*\[Image: inline_77_1\.png\]\s*\[Image: inline_77_1\.png\]\s*after/);
    assert.equal(f.records.get('inline:id:77'), f.uploads[0]);
  }
});

test('block HTML with an image yields plain transformedText without tags or wiki markup', async () => {
  const f = fixture();
  const result = await f.process('<div>Hello <b>there</b><img data-id="5" src="https://files.freshservice.com/i"></div><p>Bye</p>', [{ id: 5, attachment_url: 'https://files.freshservice.com/i' }]);
  assert.doesNotMatch(result.transformedText, /[<>!]/);
  assert.match(result.transformedText, /Hello there/);
  assert.match(result.transformedText, /\[Image: inline_5_1\.png\]/);
  assert.match(result.transformedText, /Bye/);
});

test('unmatched, missing, and invalid data-ids cannot read or poison data-id registry entries', async () => {
  for (const id of [undefined, '77', '7/7', '7_7', '0', '-77', '077', '77.0', ' 77', '77e0']) {
    const f = fixture();
    f.records.set('inline:id:77', 'spoofed.png');
    f.records.set('inline:id:7_7', 'collision.png');
    const before = new Map(f.records);
    const html = `<img ${id === undefined ? '' : `data-id="${id}"`} src="https://tenant.freshservice.com/fallback">`;
    const metadata = id === '77' || id === undefined ? [] : [{ id: 77, attachment_url: 'https://files.freshservice.com/image' }];
    const result = await f.process(html, metadata);
    assert.deepEqual(f.downloads, ['https://tenant.freshservice.com/fallback']);
    assert.doesNotMatch(result.transformedText, /spoofed|collision/);
    assert.deepEqual([...f.records].filter(([key]) => key.startsWith('inline:id:')), [...before]);
  }
});

test('matching metadata without a usable URL fails closed even with cached id and valid src', async () => {
  for (const attachment of [{ id: 77 }, { id: 77, url: '' }, { id: 77, attachment_url: 'javascript:alert(1)' }, { id: 77, url: 'https://user:secret@files.freshservice.com/image' }]) {
    const f = fixture();
    f.records.set('inline:id:77', 'cached.png');
    await assert.rejects(f.process('<img data-id="77" src="https://tenant.freshservice.com/fallback">', [attachment]), /metadata has no usable URL/);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.uploads, []);
  }
});

test('metadata URL field precedence and strict metadata ids avoid malformed matching', async () => {
  const f = fixture();
  await f.process('<img data-id="77">', [{ id: '77', attachment_url: '', content_url: 'https://files.freshservice.com/preferred', url: 'https://files.freshservice.com/other' }]);
  assert.deepEqual(f.downloads, ['https://files.freshservice.com/preferred']);
  for (const id of ['077', '77.0', ' 77', Number.MAX_SAFE_INTEGER + 1]) {
    const other = fixture();
    await other.process('<img data-id="77" src="https://tenant.freshservice.com/fallback">', [{ id, url: 'https://files.freshservice.com/other' }]);
    assert.deepEqual(other.downloads, ['https://tenant.freshservice.com/fallback']);
  }
});

test('failed uploads do not seed registry; retry and changed signed URLs reuse verified attachments', async () => {
  const f = fixture();
  f.fail(true);
  await assert.rejects(f.process('<img data-id="77">', [{ id: 77, url: 'https://files.freshservice.com/image?sig=1' }]), /upload failed/);
  assert.equal(f.records.size, 0);
  f.fail(false);
  await f.process('<img data-id="77">', [{ id: 77, url: 'https://files.freshservice.com/image?sig=2' }]);
  await f.process('<img data-id="77" src="https://evil.invalid/other">', [{ id: 77, url: 'https://files.freshservice.com/image?sig=3' }]);
  await f.process('<img data-id="99" src="https://tenant.freshservice.com/image">');
  assert.equal(f.uploads.length, 1);
  assert.equal(f.downloads.length, 3);
  assert.equal(f.records.has('inline:id:99'), false);
});

test('conversation processing passes each conversation its own attachment metadata', async t => {
  const metadata = [{ id: 77, url: 'https://files.freshservice.com/public' }];
  const conversations = [
    { id: 1, body: '<img data-id="77">', private: false, attachments: metadata },
    { id: 2, body: '<img data-id="78">', private: true, attachments: [{ id: 78, url: 'https://files.freshservice.com/private' }] }
  ];
  const db: any = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.getFreshConnectionConfig = () => ({}); db.isCommentSynced = () => false; db.getSyncedComment = () => undefined; db.recordSyncedComment = () => {};
  const engine: any = new SyncEngine(db, {} as any);
  const calls: any[][] = [];
  const comments: any[][] = [];
  engine.inlineImageService.processFreshHtmlImagesForJira = async (...args: any[]) => { calls.push(args); return { transformedHtml: '<p>public image</p>', transformedText: 'public image', downloadedCount: 1, media: [], omitted: [] }; };
  await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', { getComments: async () => [], addComment: async (...args: any[]) => { comments.push(args); return {}; } }, { getConversations: async () => conversations }, { id: 'i', jiraConnectionId: 'jira', freshConnectionId: 'fresh', syncComments: true, syncInternalNotes: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][5], metadata);
  assert.equal(calls[1][5], conversations[1].attachments);
  assert.equal(comments.length, 2);
  assert.doesNotMatch(adfToText(comments[1][1]), /Image omitted/);
  assert.equal(comments[1][2], true);
});

function descriptionFixture() {
  const db = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], pairingCommentEnabled: false, issueLinking: { syncRemoteLinks: false }, syncInlineImages: true };
  const ids = saveConnectedIntegration(db, rule);
  const ticket: any = { id: 7, subject: 'subject', description: '<img data-id="77">', status: 2, priority: 2, updated_at: '2026-01-01T00:00:00Z', attachments: [{ id: 77, url: 'https://files.freshservice.com/image' }] };
  let issue: any;
  const jira: any = {
    createIssue: async (params: any) => { issue = { id: '1', key: 'P-1', fields: { summary: params.summary, description: descriptionToAdf(params.description), status: { name: 'Open' }, priority: { name: 'Medium' }, updated: '2026-01-02T00:00:00Z' } }; return { id: '1', key: 'P-1' }; },
    getIssue: async () => structuredClone(issue),
    transitionIssueToStatus: async () => true,
    updateIssue: async (_: string, _fields: any, description?: string) => { if (description !== undefined) issue.fields.description = descriptionToAdf(description); },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] })
  };
  const fresh: any = { getTicket: async () => ticket };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  const passed: any[] = [];
  let fail = false;
  engine.inlineImageService.processFreshHtmlImagesForJira = async (...args: any[]) => { passed.push(args[5]); if (fail) throw new Error('download failed'); return { transformedHtml: '<p>[Image: attached]</p>', downloadedCount: 1, media: [], omitted: [] }; };
  return { db, ticket, passed, fail: (value: boolean) => { fail = value; }, poll: () => engine.handleFreshEvent({ ticket }) };
}

test('description creation, pending recovery, and updates propagate current ticket metadata', async () => {
  const f = descriptionFixture();
  try {
    f.fail(true);
    await assert.rejects(f.poll(), /Failed to transfer Freshworks description images/);
    assert.deepEqual(f.passed, [f.ticket.attachments]);
    f.fail(false);
    f.ticket.attachments = [{ id: 77, url: 'https://files.freshservice.com/image?new' }];
    await f.poll();
    assert.deepEqual(f.passed, [f.passed[0], f.ticket.attachments]);
    f.ticket.description = '<p>edited<img data-id="88"></p>';
    f.ticket.updated_at = '2026-01-03T00:00:00Z';
    f.ticket.attachments = [{ id: 88, url: 'https://files.freshservice.com/other' }];
    await f.poll();
    assert.equal(f.passed.length, 3);
    assert.deepEqual(f.passed[2], f.ticket.attachments);
  } finally { f.db.close(); }
});

test('unverified Freshservice API attachment URLs are blocked while verified metadata retains credentialed access', async () => {
  for (const html of [
    '<img src="https://tenant.freshservice.com/api/v2/attachments/999">',
    '<img src="/api/v2/attachments/999">',
    '<img data-id="999" src="https://tenant.freshservice.com/api/v2/attachments/999">',
    '<img src="https://tenant.freshservice.com/x/../api/v2/attachments/999">',
    '<img src="https://tenant.freshservice.com/%61pi/v2/attachments/999">'
  ]) {
    const f = fixture();
    await assert.rejects(f.process(html, [{ id: 77, attachment_url: 'https://tenant.freshservice.com/api/v2/attachments/77' }]), /rejected/);
    assert.equal(f.downloads.length, 0);
    assert.equal(f.uploads.length, 0);
  }

  // Verified attachment URL from provider metadata omits allowCredentialed: false so credentialed download works.
  const verified = fixture();
  await verified.process('<img data-id="77" src="https://tenant.freshservice.com/api/v2/attachments/999">', [{ id: 77, attachment_url: 'https://tenant.freshservice.com/api/v2/attachments/77' }]);
  assert.deepEqual(verified.downloadCalls, [{ url: 'https://tenant.freshservice.com/api/v2/attachments/77', options: undefined }]);

  // Unverified external image passes allowCredentialed: false to FreshClient, blocking same-origin Freshworks URLs.
  const service = new InlineImageService();
  const realFresh = new FreshClient({ platform: 'freshservice', domain: 'tenant.freshservice.com', apiKey: 'secret' });
  const jira: any = { addAttachment: async () => { assert.fail('must not upload'); } };
  await assert.rejects(
    service.processFreshHtmlImagesForJira('<img src="https://tenant.freshservice.com/helpdesk/attachments/999">', 'P-1', jira, realFresh),
    /Attachment URL rejected/
  );
  const cdn = fixture();
  await cdn.process('<img src="https://eucattachment.freshservice.com/inline/attachment?token=xyz">');
  assert.deepEqual(cdn.downloadCalls, [{
    url: 'https://eucattachment.freshservice.com/inline/attachment?token=xyz',
    options: { allowCredentialed: false }
  }]);
});
