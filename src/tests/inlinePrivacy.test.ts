import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { AppDatabase } from '../db/database.js';

const image = '<IMG src="https://example.invalid/private.png" data-id="1">';

async function conversation(privateNote: boolean, flags: Record<string, boolean>) {
  const calls = { downloads: 0, uploads: 0, comments: [] as any[] };
  const intents = new AppDatabase(':memory:');
  const db: any = { addLog: () => {},
    getSideEffectIntent: intents.getSideEffectIntent.bind(intents), beginSideEffectIntent: intents.beginSideEffectIntent.bind(intents),
    setSideEffectIntentResult: intents.setSideEffectIntentResult.bind(intents), deleteUnacceptedSideEffectIntent: intents.deleteUnacceptedSideEffectIntent.bind(intents),
    completeSideEffectIntent: intents.completeSideEffectIntent.bind(intents), getFreshConnectionConfig: () => ({}), isCommentSynced: () => false, getSyncedComment: () => undefined, recordSyncedComment: () => {}, isAttachmentSynced: () => false, getSyncedAttachmentName: () => undefined,
    findPendingFreshAttachmentId: intents.findPendingFreshAttachmentId.bind(intents), findSyncedRegularAttachment: intents.findSyncedRegularAttachment.bind(intents),
    recordSyncedAttachment: () => {} };
  const engine: any = new SyncEngine(db);
  const fresh: any = { getConversations: async () => [{ id: 1, private: privateNote, body: `<p>hello ${image}</p>`, body_text: `hello ${image}` }],
    downloadAttachment: async () => { calls.downloads++; return Buffer.from('image'); } };
  const jira: any = { getComments: async () => [], getIssue: async () => ({ fields: { attachment: [] } }), addAttachment: async () => { calls.uploads++; return [{ id: 'inline' }]; }, addComment: async (...args: any[]) => { calls.comments.push(args); return { id: 'c' }; } };
  try { await engine.syncFreshConversationsToJira(1, 'P-1', 'link', jira, fresh, { id: 'i', syncComments: true, syncInternalNotes: true, syncInlineImages: true, ...flags }); }
  finally { intents.close(); }
  return calls;
}

test('private note permission is checked before any media transfer', async () => {
  const result = await conversation(true, { syncInternalNotes: false });
  assert.deepEqual(result, { downloads: 0, uploads: 0, comments: [] });
});

test('private note images are uploaded and embedded in an internal Jira comment', async () => {
  const result = await conversation(true, {});
  assert.equal(result.downloads, 1);
  assert.equal(result.uploads, 1);
  assert.doesNotMatch(adfToText(result.comments[0][1]), /Image omitted/);
  assert.equal(result.comments[0][2], true);
});

test('private note inline images honor the inline image flag', async () => {
  const result = await conversation(true, { syncInlineImages: false });
  assert.equal(result.downloads, 0);
  assert.equal(result.uploads, 0);
  assert.match(adfToText(result.comments[0][1]), /hello \[Image omitted\]/);
  assert.equal(result.comments[0][2], true);
});

test('public inline images honor the inline image flag independently of attachments', async () => {
  const enabled = await conversation(false, { syncAttachments: false });
  assert.equal(enabled.downloads, 1);
  assert.equal(enabled.uploads, 1);
  const disabled = await conversation(false, { syncInlineImages: false });
  assert.equal(disabled.downloads, 0);
  assert.equal(disabled.uploads, 0);
  assert.match(adfToText(disabled.comments[0][1]), /hello \[Image omitted\]/);
  const noPublicComments = await conversation(false, { syncComments: false });
  assert.equal(noPublicComments.downloads, 0);
  assert.equal(noPublicComments.uploads, 0);
});

async function description(create: boolean, inline: boolean) {
  const calls = { downloads: 0, uploads: 0 };
  const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', fieldMappings: [], pairingCommentEnabled: false, syncInlineImages: inline, syncAttachments: false };
  const link: any = create ? null : { id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: { freshSnapshot: { summary: 'subject', description: '<p>old</p>', status: 2, priority: 2, assignee: null, customFields: {} } } };
  const intents = new AppDatabase(':memory:');
  const ids = saveConnectedIntegration(intents, { jiraProjectKey: 'P', jiraIssueType: 'Task', conflictResolution: 'LAST_WINS', ...rule, name: 'Rule' });
  const db: any = { getSideEffectIntent: intents.getSideEffectIntent.bind(intents), beginSideEffectIntent: intents.beginSideEffectIntent.bind(intents), setSideEffectIntentResult: intents.setSideEffectIntentResult.bind(intents), deleteUnacceptedSideEffectIntent: intents.deleteUnacceptedSideEffectIntent.bind(intents), completeSideEffectIntent: intents.completeSideEffectIntent.bind(intents), getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents), setCreationIntentResult: intents.setCreationIntentResult.bind(intents), getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), getSyncLinkByFreshId: () => link, getIntegration: () => rule, isRecordIgnored: () => false, getAllIntegrations: () => [rule], saveSyncLink: () => {}, addLog: () => {}, isAttachmentSynced: () => false, getSyncedAttachmentName: () => undefined,
    findPendingFreshAttachmentId: intents.findPendingFreshAttachmentId.bind(intents), findSyncedRegularAttachment: intents.findSyncedRegularAttachment.bind(intents),
    recordSyncedAttachment: () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const fresh: any = { downloadAttachment: async () => { calls.downloads++; return Buffer.from('image'); } };
  const jira: any = { createIssue: async () => ({ id: '1', key: 'P-1' }), transitionIssueToStatus: async () => true, getIssue: async () => ({ fields: { description: descriptionToAdf('<p>old</p>'), attachment: [] } }),
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }), updateIssue: async () => {},
    addAttachment: async () => { calls.uploads++; return [{ id: 'inline' }]; } };
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  try { await engine.handleFreshEvent({ ticket: { id: 1, subject: 'subject', description: `<p>new ${image}</p>`, status: 2, priority: 2, responder_id: null } }); }
  finally { intents.close(); }
  return calls;
}

test('description image transfers honor the inline flag on creation and update', async () => {
  for (const create of [true, false]) {
    assert.deepEqual(await description(create, false), { downloads: 0, uploads: 0 });
    assert.deepEqual(await description(create, true), { downloads: 1, uploads: 1 });
  }
});
