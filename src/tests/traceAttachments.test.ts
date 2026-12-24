import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { syncFreshAttachmentsToJira, syncJiraAttachmentsToFresh, inlineImageRegistry } from '../services/sync/attachmentSync.js';
import { explainFreshDescriptionToWrite, freshDescriptionToWrite, jiraHoldsTransferredImages, jiraImagesHeldBy } from '../services/sync/descriptionImageSync.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import type { FreshTicket, IntegrationRule, JiraAttachment, JiraIssue, SyncLink, TraceLine } from '../types/index.js';

/** A sink that keeps what a traced execution wrote, so the lines can be asserted. */
function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const MB = 1024 * 1024;

function fixture(t: TestContext, ruleOverrides: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const baseRule: IntegrationRule = {
    id: 'rule-1', name: 'Rule', enabled: true, jiraProjectKey: 'PROJ', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncAttachments: true, syncInternalNotes: false, syncInlineImages: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...ruleOverrides
  };
  saveConnectedIntegration(db, baseRule);
  const rule = db.getIntegration(baseRule.id)!;
  const link: SyncLink = { id: 'link-1', integrationId: rule.id, jiraIssueId: '1001', jiraIssueKey: 'PROJ-1', freshTicketId: 42, lastSyncedAt: new Date().toISOString() };
  db.saveSyncLink(link);

  const issueAttachments: JiraAttachment[] = [];
  const calls = { addAttachmentAsNote: [] as string[], addAttachment: [] as string[], downloads: 0 };
  const jira: any = {
    getIssue: async () => ({ id: '1001', key: 'PROJ-1', fields: { attachment: issueAttachments } }),
    getComments: async () => [],
    downloadAttachment: async () => { calls.downloads++; return Buffer.from('jira-bytes'); },
    getAttachmentMediaId: async () => undefined,
    addAttachment: async (_key: string, filename: string) => { calls.addAttachment.push(filename); return [{ id: String(700 + calls.addAttachment.length), filename }]; }
  };
  let conversations: any[] = [];
  const fresh: any = {
    getConversations: async () => conversations,
    getAttachmentPageUrl: (id: number) => `https://fresh.example.invalid/attachments/${id}`,
    downloadAttachment: async () => { calls.downloads++; return Buffer.from('fresh-bytes'); },
    addAttachmentAsNote: async (_ticketId: number, filename: string) => {
      calls.addAttachmentAsNote.push(filename);
      return { conversation: { id: 900, attachments: [{ id: 500 + calls.addAttachmentAsNote.length, name: filename }] } };
    }
  };
  return { db, rule, link, issueAttachments, jira, fresh, calls, setConversations: (value: any[]) => { conversations = value; } };
}

const jiraAtt = (id: string, filename: string, size = 12): JiraAttachment => ({ id, filename, size, content: `https://jira.example.invalid/content/${id}` });
const infoLines = (trace: FinishedTrace, prefix: string) => linesOf(trace).filter(line => line.level === 'INFO' && line.msg.startsWith(prefix));

test('an attachment skipped as oversize on run 1 is explained on run 2 by its ledger row, and a no-op sweep keeps one INFO line', async t => {
  const s = fixture(t);
  s.issueAttachments.push(jiraAtt('9', 'huge.bin', 30 * MB), jiraAtt('10', 'small.txt'));
  const first = collector();
  await runTraced(first.sink, { kind: 'RUN', runId: 'r1' }, () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule));
  const run1 = linesOf(first.traces[0]);
  const pass1 = infoLines(first.traces[0], 'Attachments (Jira → Freshworks)');
  assert.equal(pass1.length, 1);
  assert.match(pass1[0].msg, /1 copied/);
  assert.match(pass1[0].msg, /1 skipped \(over size limit\)/);
  assert.ok(run1.some(line => line.level === 'DEBUG' && /huge\.bin.*over a size limit, recorded as oversize:jira:9/.test(line.msg)));
  assert.deepEqual(s.calls.addAttachmentAsNote, ['small.txt']);

  // Run 2 in full: both files are in the ledger; the oversize one says so.
  const second = collector();
  await runTraced(second.sink, { kind: 'RUN', runId: 'r2' }, () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule));
  const run2 = linesOf(second.traces[0]);
  assert.ok(run2.some(line => line.level === 'DEBUG' && line.msg === 'Attachment 9 "huge.bin" not copied: in ledger as oversize:jira:9'));
  assert.ok(!run2.some(line => /small\.txt/.test(line.msg)), 'a file already copied is counted, without a line of its own');
  assert.ok(run2.some(line => line.level === 'INFO' && /^Attachments \(Jira → Freshworks\): .*1 already copied/.test(line.msg)));
  assert.deepEqual(s.calls.addAttachmentAsNote, ['small.txt'], 'nothing is copied again');

  // Run 3 as a no-op sweep: DEBUG lines are dropped, the one INFO line still names the ledger row.
  const third = collector();
  await runTraced(third.sink, { kind: 'RUN', runId: 'r3' }, async session => {
    session?.hint('NO_CHANGE');
    await syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule);
  });
  const run3 = linesOf(third.traces[0]);
  assert.equal(run3.filter(line => line.level === 'DEBUG').length, 0);
  const pass3 = infoLines(third.traces[0], 'Attachments (Jira → Freshworks)');
  assert.equal(pass3.length, 1);
  assert.match(pass3[0].msg, /1 already copied, 1 skipped \(over size limit, in ledger\)/);
  assert.deepEqual((pass3[0].data as any).oversizeInLedger, ['oversize:jira:9']);
});

test('an attachment pass writes its INFO line before the failures are thrown, and names a policy rejection', async t => {
  const s = fixture(t);
  s.issueAttachments.push(jiraAtt('11', 'a.txt'));
  s.jira.downloadAttachment = async () => { throw new Error('Attachment URL rejected'); };
  const { traces, sink } = collector();
  await assert.rejects(runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule)));
  const pass = infoLines(traces[0], 'Attachments (Jira → Freshworks)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /1 failed \(download policy rejected the URL\)/);
  assert.ok(linesOf(traces[0]).some(line => line.level === 'WARN' && /Attachment 11 "a\.txt" not copied: /.test(line.msg)));
});

test('Jira internal-comment media and own uploads are counted with their reason', async t => {
  const s = fixture(t, { syncOnlyPublicAttachments: true });
  s.issueAttachments.push(jiraAtt('20', 'secret.png'), jiraAtt('21', 'public.png'));
  s.jira.getComments = async () => [{ id: 'c1', jsdPublic: false, body: descriptionToAdf('<p>see secret.png</p>') }];
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule));
  const lines = linesOf(traces[0]);
  const pass = infoLines(traces[0], 'Attachments (Jira → Freshworks)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /1 copied, 1 skipped \(referenced by an internal comment\)/);
  assert.equal((pass[0].data as any).syncOnlyPublicAttachments, true);
  assert.ok(lines.some(line => /Attachment 20 "secret\.png" not copied: a Jira internal comment names its file name/.test(line.msg)));
  assert.deepEqual(s.calls.addAttachmentAsNote, ['public.png']);
});

test('files held for an unmatched internal comment file are counted with their reason', async t => {
  const s = fixture(t, { syncOnlyPublicAttachments: true });
  s.issueAttachments.push(jiraAtt('20', 'first.png'), jiraAtt('21', 'second.png'));
  const node = { type: 'media', attrs: { type: 'file', id: '0bbbcebc-9722-4bc3-921c-01a166201dda' } };
  s.jira.getComments = async () => [{ id: 'c1', jsdPublic: false, body: { type: 'doc', version: 1, content: [{ type: 'mediaSingle', content: [node] }] } }];
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule));
  const pass = infoLines(traces[0], 'Attachments (Jira → Freshworks)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /2 skipped \(an internal comment embeds an unmatched file\), 1 internal comment media unresolved/);
  assert.ok(linesOf(traces[0]).some(line => /Jira attachment 20 "first\.png" not copied.*internal comment c1 of PROJ-1/.test(line.msg)));
  assert.deepEqual(s.calls.addAttachmentAsNote, []);
});

test('Freshworks attachment exclusions name the conversation reason: private, bot-authored and pairing notes', async t => {
  const s = fixture(t);
  const file = (id: number, name: string, extra: Record<string, unknown> = {}) => ({ id, name, size: 5, attachment_url: `https://files.example.invalid/${id}?token=SECRET-TOKEN`, ...extra });
  s.setConversations([
    { id: 1, private: true, user_id: 5, body: 'private', attachments: [file(1, 'private.txt')] },
    { id: 2, private: false, user_id: 77, body: 'by the bot', attachments: [file(2, 'bot.txt')] },
    { id: 3, private: false, user_id: 5, body: 'Paired with PROJ-9\n\n[###jira-sync-hub:rule-1|link-1]', attachments: [file(3, 'pairing.txt')] },
    { id: 4, private: false, user_id: 5, body: 'public reply', attachments: [file(4, 'public.txt')] }
  ]);
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => syncFreshAttachmentsToJira(s.db, { id: 42 } as FreshTicket, 'PROJ-1', 'link-1', s.jira, s.fresh, s.rule));
  const pass = infoLines(traces[0], 'Attachments (Freshworks → Jira)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /1 copied/);
  assert.match(pass[0].msg, /1 skipped \(private note, syncInternalNotes off\)/);
  assert.match(pass[0].msg, /1 skipped \(bot-authored note\)/);
  assert.match(pass[0].msg, /1 skipped \(pairing note\)/);
  const messages = linesOf(traces[0]).map(line => line.msg);
  assert.ok(messages.includes('Attachment 1 "private.txt" not copied: it belongs to a private note'));
  assert.ok(messages.includes('Attachment 2 "bot.txt" not copied: it belongs to a bot-authored note'));
  assert.ok(messages.includes('Attachment 3 "pairing.txt" not copied: it belongs to a pairing note'));
  assert.deepEqual(s.calls.addAttachment.length, 1);
  assert.equal(JSON.stringify(linesOf(traces[0])).includes('SECRET-TOKEN'), false, 'a download URL never reaches the trace');
});

test('a Freshworks attachment over the size limit is skipped once and explained by its ledger row afterwards', async t => {
  const s = fixture(t);
  s.setConversations([{ id: 1, private: false, user_id: 5, body: 'x', attachments: [{ id: 30, name: 'big.zip', size: 30 * MB, attachment_url: 'https://files.example.invalid/30' }] }]);
  const run = () => collector();
  const first = run();
  await runTraced(first.sink, { kind: 'RUN', runId: 'r1' }, () => syncFreshAttachmentsToJira(s.db, { id: 42 } as FreshTicket, 'PROJ-1', 'link-1', s.jira, s.fresh, s.rule));
  assert.match(infoLines(first.traces[0], 'Attachments (Freshworks → Jira)')[0].msg, /1 skipped \(over size limit\)/);
  const second = run();
  await runTraced(second.sink, { kind: 'RUN', runId: 'r2' }, () => syncFreshAttachmentsToJira(s.db, { id: 42 } as FreshTicket, 'PROJ-1', 'link-1', s.jira, s.fresh, s.rule));
  assert.ok(linesOf(second.traces[0]).some(line => line.msg === 'Attachment 30 "big.zip" not copied: in ledger as oversize:fresh:30'));
  assert.match(infoLines(second.traces[0], 'Attachments (Freshworks → Jira)')[0].msg, /1 skipped \(over size limit, in ledger\)/);
});

test('a traced attachment pass behaves exactly like an untraced one', async t => {
  const outcome = async (traced: boolean) => {
    const s = fixture(t);
    s.issueAttachments.push(jiraAtt('9', 'huge.bin', 30 * MB), jiraAtt('10', 'small.txt'));
    const run = () => syncJiraAttachmentsToFresh(s.db, 'PROJ-1', 42, 'link-1', s.jira, s.fresh, s.rule);
    if (traced) await runTraced(collector().sink, { kind: 'RUN', runId: 'r' }, run); else await run();
    return { notes: s.calls.addAttachmentAsNote, downloads: s.calls.downloads, ids: [...s.db.getSyncedFreshAttachmentIds('link-1')] };
  };
  assert.deepEqual(await outcome(true), await outcome(false));
});

const baseTicket = (description: string): FreshTicket => ({ id: 42, description } as FreshTicket);
const baseIssue = (): JiraIssue => ({ id: '1001', key: 'PROJ-1', fields: { description: descriptionToAdf('<p>Same</p>'), attachment: [] } } as unknown as JiraIssue);

test('a Jira description that is not written to Freshworks names the predicate that held it back', async t => {
  const s = fixture(t);
  const args = (proposed: string, target: string) => [s.db, baseIssue(), 'PROJ-1', s.link, s.jira, s.fresh, s.rule, proposed, baseTicket(target)] as const;
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r1' }, async () => freshDescriptionToWrite(...args('<p>Same</p>', '<p>Same</p>')));
  assert.equal(result, undefined);
  const decision = linesOf(traces[0]).find(line => line.msg.startsWith('Description not written to Freshworks: '));
  assert.equal(decision?.level, 'DEBUG');
  assert.match(decision!.msg, /^Description not written to Freshworks: sameAsFresh: /);

  // Our own unmarked "[Image: X]" text for an image Freshworks still holds is the lossy rendering, not a Jira change.
  const lossy = collector();
  const lossyResult = await runTraced(lossy.sink, { kind: 'RUN', runId: 'r2' }, async () =>
    freshDescriptionToWrite(...args('<p>[Image: a.png]</p>', '<p><img alt="a.png" src="https://x.example.invalid/i.png" data-id="5"></p>')));
  assert.equal(lossyResult, undefined);
  const lossyLine = linesOf(lossy.traces[0]).find(line => line.msg.startsWith('Description not written to Freshworks: '));
  assert.match(lossyLine!.msg, /^Description not written to Freshworks: isLossyImageRendering: /);

  // A changed description is written and says nothing.
  const changed = collector();
  const written = await runTraced(changed.sink, { kind: 'RUN', runId: 'r3' }, async () => freshDescriptionToWrite(...args('<p>Different</p>', '<p>Same</p>')));
  assert.equal(written, '<p>Different</p>');
  assert.equal(linesOf(changed.traces[0]).some(line => line.msg.startsWith('Description not written')), false);

  // Without a session the same decision returns the same value and the reason is still available to the caller.
  assert.equal(await freshDescriptionToWrite(...args('<p>Same</p>', '<p>Same</p>')), undefined);
  assert.equal((await explainFreshDescriptionToWrite(...args('<p>Same</p>', '<p>Same</p>'))).reason?.startsWith('sameAsFresh'), true);
  assert.equal(await freshDescriptionToWrite(...args('<p>Different</p>', '<p>Same</p>')), '<p>Different</p>');
});

test('jiraHoldsTransferredImages delegates to the sibling that names the comparison', async t => {
  const s = fixture(t);
  const issue = baseIssue();
  assert.equal(jiraImagesHeldBy(s.db, s.link, issue, { attachments: [] }, '<p>no image</p>'), null);
  assert.equal(jiraHoldsTransferredImages(s.db, s.link, issue, { attachments: [] }, '<p>no image</p>'), false);
  const html = '<p><img alt="a.png" src="https://x.example.invalid/i.png"></p>';
  assert.equal(jiraHoldsTransferredImages(s.db, s.link, issue, { attachments: [] }, html), jiraImagesHeldBy(s.db, s.link, issue, { attachments: [] }, html) !== null);
});

function imageFixture(t: TestContext) {
  const s = fixture(t);
  const service = new InlineImageService();
  const uploads: string[] = [];
  const jira: any = { addAttachment: async (_key: string, filename: string) => { uploads.push(filename); return [{ id: '801', filename }]; }, getIssue: async () => ({ fields: { attachment: [] } }) };
  let downloads = 0;
  const fresh: any = { downloadAttachment: async () => { downloads++; return Buffer.from('image-bytes'); } };
  const registry = () => inlineImageRegistry(s.db, 'link-1', s.rule.id, { freshId: 42, triggerSource: 'POLLING' });
  return { ...s, service, jira, fresh, uploads, registry, get downloads() { return downloads; } };
}

test('an image over the size limit keeps its placeholder and the trace names the limit', async t => {
  const s = imageFixture(t);
  const html = '<p><img src="https://files.example.invalid/i.png?token=SECRET-TOKEN" data-id="31"></p>';
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.service.processFreshHtmlImagesForJira(
    html, 'PROJ-1', s.jira, s.fresh, s.registry(), [{ id: 31, size: 30 * MB, attachment_url: 'https://files.example.invalid/i.png?token=SECRET-TOKEN' }], { omitRejected: true }));
  assert.equal(result.omitted.length, 1);
  assert.equal(s.downloads, 0);
  const lines = linesOf(traces[0]);
  const line = lines.find(item => item.msg.startsWith('Image 1 of 1 not transferred'));
  assert.equal(line?.level, 'DEBUG');
  assert.match(line!.msg, /"\[Image omitted\]" kept: over a size limit .*§44/);
  const pass = infoLines(traces[0], 'Images (Freshworks → Jira)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /1 placeholder kept \(size limit\)/);
  assert.equal(JSON.stringify(lines).includes('SECRET-TOKEN'), false);
});

test('an image the download policy rejects keeps its placeholder and says so', async t => {
  const s = imageFixture(t);
  s.fresh.downloadAttachment = async () => { throw new Error('Attachment host rejected'); };
  const { traces, sink } = collector();
  await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.service.processFreshHtmlImagesForJira(
    '<p><img src="https://evil.example.invalid/i.png"></p>', 'PROJ-1', s.jira, s.fresh, s.registry(), [], { omitRejected: true }));
  const lines = linesOf(traces[0]);
  assert.ok(lines.some(line => /Image 1 of 1 not transferred, "\[Image omitted\]" kept: the download policy rejected the URL/.test(line.msg)));
  assert.match(infoLines(traces[0], 'Images (Freshworks → Jira)')[0].msg, /1 placeholder kept \(policy rejection\)/);
});

test('an image is transferred once and found by its Freshworks attachment id afterwards', async t => {
  const s = imageFixture(t);
  const html = '<p><img src="https://files.example.invalid/i.png" data-id="31"></p>';
  const attachments = [{ id: 31, size: 11, attachment_url: 'https://files.example.invalid/i.png' }];
  const first = collector();
  const result1 = await runTraced(first.sink, { kind: 'RUN', runId: 'r1' }, () => s.service.processFreshHtmlImagesForJira(html, 'PROJ-1', s.jira, s.fresh, s.registry(), attachments));
  assert.equal(result1.downloadedCount, 1);
  assert.equal(s.uploads.length, 1);
  const transferred = linesOf(first.traces[0]).find(line => line.msg.startsWith('Image 1 of 1 transferred to Jira PROJ-1 as '));
  assert.equal(transferred?.level, 'DEBUG');
  assert.match(infoLines(first.traces[0], 'Images (Freshworks → Jira)')[0].msg, /1 transferred/);

  const second = collector();
  const result2 = await runTraced(second.sink, { kind: 'RUN', runId: 'r2' }, () => s.service.processFreshHtmlImagesForJira(html, 'PROJ-1', s.jira, s.fresh, s.registry(), attachments));
  assert.equal(s.uploads.length, 1, 'no second upload');
  assert.equal(result2.media.length, 1);
  const hit = linesOf(second.traces[0]).find(line => line.msg.startsWith('Inline image registry hit: '));
  assert.equal(hit?.level, 'DEBUG');
  assert.equal((hit!.data as any).by, 'the Freshworks attachment id');
  assert.match(infoLines(second.traces[0], 'Images (Freshworks → Jira)')[0].msg, /1 already in Jira \(Freshworks attachment id\)/);

  // The untraced run returns the same result.
  const untraced = await s.service.processFreshHtmlImagesForJira(html, 'PROJ-1', s.jira, s.fresh, s.registry(), attachments);
  assert.deepEqual(untraced, result2);
});

test('an image found by its content hash is counted once, as already in Jira, with no transferred line', async t => {
  const s = imageFixture(t);
  const html = (name: string) => `<p><img src="https://files.example.invalid/${name}.png"></p>`;
  await s.service.processFreshHtmlImagesForJira(html('a'), 'PROJ-1', s.jira, s.fresh, s.registry(), []);
  assert.equal(s.uploads.length, 1);

  // Another image without a Freshworks attachment id and with the same bytes: downloaded, matched by hash, not uploaded again.
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r2' }, () => s.service.processFreshHtmlImagesForJira(html('b'), 'PROJ-1', s.jira, s.fresh, s.registry(), []));
  assert.equal(s.uploads.length, 1, 'no second upload');
  assert.equal(result.media.length, 1);
  const lines = linesOf(traces[0]);
  assert.equal(lines.some(line => line.msg.includes('transferred to Jira')), false);
  const hit = lines.find(line => line.msg.startsWith('Image 1 of 1 already in Jira PROJ-1 as '));
  assert.equal(hit?.level, 'DEBUG');
  const pass = infoLines(traces[0], 'Images (Freshworks → Jira)');
  assert.equal(pass.length, 1);
  assert.match(pass[0].msg, /: 1 already in Jira \(same content\)$/);
  assert.equal((pass[0].data as any).total, 1);
});

test('a Freshworks description Jira already holds is not written, and the trace says so', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    const ticket: FreshTicket = { id: 99, type: 'Incident', group_id: 23, subject: 'IT incident', description: '<p>Help</p>', status: 2, priority: 2, category: 'Software', updated_at: '2026-01-01T00:00:00.000Z' };
    s.ticket = structuredClone(ticket);
    const event = { integrationId: s.rule.id, ticket: { id: 99 }, triggerSource: 'POLLING' as const };
    await s.engine.handleFreshEvent(event);
    // Both sides were edited to the same text: Freshworks reports a change, Jira already holds it. The subject change
    // makes the run a write, so its DEBUG lines are kept (a pure no-op keeps INFO lines only).
    s.issue.fields.description = descriptionToAdf('<p>Changed</p>');
    s.ticket = { ...structuredClone(ticket), description: '<p>Changed</p>', subject: 'IT incident 2', updated_at: '2026-01-03T00:00:00.000Z' };
    const updatesBefore = s.jiraUpdates;
    const { traces, sink } = collector();
    await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.engine.handleFreshEvent(event));
    const line = linesOf(traces[0]).find(item => item.msg.startsWith('Description not written to Jira'));
    assert.equal(line?.level, 'DEBUG');
    assert.equal(line!.msg, 'Description not written to Jira: Jira already holds the same description (equal after rendering)');
    assert.equal(s.jiraUpdates, updatesBefore + 1, 'only the summary is written');
    assert.equal(s.issue.fields.summary, 'IT incident 2');
  } finally { s.db.close(); }
});
