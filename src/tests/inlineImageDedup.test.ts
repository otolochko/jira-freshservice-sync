import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { inlineImageRegistry } from '../services/sync/attachmentSync.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]);

function setup() {
  const db = new AppDatabase(':memory:');
  db.saveIntegration({ id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', fieldMappings: [] } as any);
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {} } as any);
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const uploads: string[] = [];
  let downloads = 0;
  const files: Record<string, Buffer> = { 'https://f/a?token=1': PNG, 'https://f/a?token=2': PNG, 'https://f/b': JPG };
  const fresh: any = { downloadAttachment: async (url: string) => { downloads++; return files[url]; } };
  const jira: any = { getIssue: async () => ({ fields: { attachment: [] } }), addAttachment: async (_: string, filename: string) => { uploads.push(filename); return [{ id: `att-${uploads.length}` }]; } };
  return { db, engine, uploads, fresh, jira, downloads: () => downloads, service: new InlineImageService() };
}

test('repeated description edits upload each inline image to Jira once', async () => {
  const f = setup();
  const registry = inlineImageRegistry(f.db, 'pair', 'i', { freshId: 1, triggerSource: 'POLLING' });
  const first = await f.service.processFreshHtmlImagesForJira('<p>v1<img src="https://f/a?token=1" data-id="77"><img src="https://f/b"></p>', 'P-1', f.jira, f.fresh, registry, [{ id: 77, attachment_url: 'https://f/a?token=1' }]);
  assert.match(f.uploads[0], /^inline_image\.sync-[a-f0-9]{24}\.png$/);
  assert.match(f.uploads[1], /^inline_image\.sync-[a-f0-9]{24}\.jpg$/);

  // Same images after an edit: the signed URL changed, the data-id and the content did not.
  const second = await f.service.processFreshHtmlImagesForJira('<p>v2<img src="https://f/a?token=2" data-id="77"><img src="https://f/b"></p>', 'P-1', f.jira, f.fresh, registry, [{ id: 77, attachment_url: 'https://f/a?token=2' }]);
  assert.equal(f.uploads.length, 2);
  assert.equal(f.downloads(), 3); // the data-id image is not even downloaded again
  assert.equal(second.downloadedCount, 2);
  assert.equal(second.transformedHtml, first.transformedHtml.replace('v1', 'v2'));
});

test('inline images uploaded to Jira are not echoed back to Freshworks as attachments', async () => {
  const f = setup();
  await f.service.processFreshHtmlImagesForJira('<img src="https://f/b">', 'P-1', f.jira, f.fresh, inlineImageRegistry(f.db, 'pair', 'i', { freshId: 1, triggerSource: 'POLLING' }));
  const notes: string[] = [];
  const jira: any = { getIssue: async () => ({ fields: { attachment: [{ id: 'att-1', filename: f.uploads[0], size: 5, content: 'x' }, { id: 'user-file', filename: 'report.pdf', size: 9, content: 'y' }] } }), downloadAttachment: async () => Buffer.from('z') };
  const fresh: any = { getConversations: async () => [], addAttachmentAsNote: async (_: number, filename: string) => { notes.push(filename); } };
  await f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', jira, fresh, { id: 'i' });
  assert.deepEqual(notes, ['report.pdf']);
});

test('without a registry every image is still transferred', async () => {
  const f = setup();
  await f.service.processFreshHtmlImagesForJira('<img src="https://f/b">', 'P-1', f.jira, f.fresh);
  await f.service.processFreshHtmlImagesForJira('<img src="https://f/b">', 'P-1', f.jira, f.fresh);
  assert.equal(f.uploads.length, 2);
});
