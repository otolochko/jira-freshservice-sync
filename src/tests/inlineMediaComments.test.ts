import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToText } from '../services/jira/adfHelper.js';

const UUID_A = '0bbbcebc-9722-4bc3-921c-01a166201dda';
const UUID_B = '11111111-2222-4333-8444-555555555555';

/** Real in-memory database with fake providers; every uploaded image gets a distinct Jira attachment id. */
function fixture(t: TestContext, mediaLookup: (attachmentId: string) => Promise<string | undefined>, download?: (url: string) => Promise<Buffer>) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncInlineImages: true, technicalSignaturesEnabled: true };
  db.saveIntegration(rule);
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  db.getJiraConnectionConfig = () => ({ serviceAccountId: 'jira-bot' }) as any;
  db.getFreshConnectionConfig = () => ({ serviceAgentId: 77 }) as any;
  const jiraComments: any[] = [];
  const visibility: Array<[string, any, boolean]> = [];
  const conversations: any[] = [];
  const attachments: any[] = [];
  const calls = { updates: [] as any[], lookups: [] as string[], uploads: 0 };
  const jira: any = {
    getComments: async () => jiraComments,
    getIssue: async () => ({ fields: { attachment: attachments } }),
    addAttachment: async (_k: string, filename: string) => {
      calls.uploads++;
      const a = { id: String(100 + calls.uploads), filename }; attachments.push(a); return [a];
    },
    getAttachmentMediaId: async (id: string) => { calls.lookups.push(id); return mediaLookup(id); },
    addComment: async (_k: string, body: any, internal?: boolean) => { visibility.push(['P-1', body, Boolean(internal)]); const c = { id: `j${jiraComments.length + 1}`, body, author: { accountId: 'jira-bot' } }; jiraComments.push(c); return c; },
    updateComment: async (_k: string, id: string, body: any) => { calls.updates.push({ id, body }); jiraComments.find(c => c.id === id).body = body; }
  };
  let downloads = 0;
  const fresh: any = {
    getConversations: async () => conversations,
    // Distinct bytes per URL so each image gets its own hash and attachment.
    downloadAttachment: async (url: string) => { downloads++; return download ? download(url) : Buffer.from(`bytes:${url}`); }
  };
  const engine: any = new SyncEngine(db);
  return { db, jira, fresh, rule, engine, jiraComments, visibility, conversations, calls, downloads: () => downloads,
    toJira: () => engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, rule) };
}

const note = (body: string, extra: Record<string, unknown> = {}) =>
  ({ id: 900, body, body_text: 'hello', private: false, from_email: 'h@x.invalid', user_id: 5, ...extra });
const img = (n: number) => `<img src="https://example.invalid/img${n}.png">`;
const mediaNodes = (adf: any) => (adf.content as any[]).filter(n => n.type === 'mediaSingle');
const paragraphTexts = (adf: any) => (adf.content as any[]).filter(n => n.type === 'paragraph').map(n => adfToText(n));

test('a transferred inline image becomes an inline mediaSingle with the resolved id and alt', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note(`<p>hello</p>${img(1)}`));
  await f.toJira();
  const body = f.jiraComments[0].body;
  const media = mediaNodes(body);
  assert.equal(media.length, 1);
  assert.deepEqual(f.calls.lookups, ['101']);
  const attrs = media[0].content[0].attrs;
  assert.equal(attrs.id, UUID_A);
  assert.equal(attrs.type, 'file');
  assert.match(attrs.alt, /^inline_image\..*\.png$/);
  assert.ok(!paragraphTexts(body).some(text => text.includes('[Image:')));
  // The recovery/anti-loop lookups read the comment through adfToText and must still see the marker.
  assert.match(adfToText(body), /jira-sync-hub:comment/);
});

test('an image without a media id keeps its placeholder while another is embedded', async t => {
  const f = fixture(t, async id => (id === '101' ? UUID_A : undefined));
  f.conversations.push(note(`<p>hello</p>${img(1)}${img(2)}`));
  await f.toJira();
  const body = f.jiraComments[0].body;
  assert.equal(mediaNodes(body).length, 1);
  assert.equal(mediaNodes(body)[0].content[0].attrs.id, UUID_A);
  assert.equal(paragraphTexts(body).filter(text => text.includes('[Image:')).length, 1);
});

test('a user-typed [Image: ...] paragraph that is not a transferred image is untouched', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note(`<p>hello</p>${img(1)}<p><em>[Image: other.png]</em></p>`));
  await f.toJira();
  const body = f.jiraComments[0].body;
  assert.equal(mediaNodes(body).length, 1);
  assert.ok(paragraphTexts(body).some(text => text.includes('[Image: other.png]')));
});

test('registry reuse resolves the stored attachment id without uploading again', async t => {
  const f = fixture(t, async () => UUID_B);
  f.conversations.push(note(`<p>one</p>${img(1)}`));
  await f.toJira();
  assert.equal(f.calls.uploads, 1);
  // A second note carrying the same image bytes reuses the registered attachment.
  f.conversations.push(note(`<p>two</p>${img(1)}`, { id: 901 }));
  await f.toJira();
  assert.equal(f.calls.uploads, 1);
  assert.deepEqual(f.calls.lookups, ['101', '101']);
  const second = mediaNodes(f.jiraComments[1].body);
  assert.equal(second.length, 1);
  assert.equal(second[0].content[0].attrs.id, UUID_B);
});

test('a rate limit while resolving the media id propagates and creates no comment', async t => {
  const f = fixture(t, async () => { throw Object.assign(new Error('Too many'), { response: { status: 429, headers: {} } }); });
  f.conversations.push(note(`<p>hello</p>${img(1)}`));
  await assert.rejects(f.toJira());
  assert.equal(f.jiraComments.length, 0);
});

test('a non-transient lookup error keeps the placeholder', async t => {
  const f = fixture(t, async () => { throw Object.assign(new Error('Forbidden thing'), { response: { status: 404, headers: {} } }); });
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  f.conversations.push(note(`<p>hello</p>${img(1)}`));
  await f.toJira();
  assert.equal(mediaNodes(f.jiraComments[0].body).length, 0);
  assert.ok(paragraphTexts(f.jiraComments[0].body).some(text => text.includes('[Image:')));
});

test('private notes upload and embed images like public ones', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note(`<p>hello</p>${img(1)}`, { private: true }));
  await f.toJira();
  assert.equal(f.calls.uploads, 1);
  assert.equal(f.downloads(), 1);
  assert.deepEqual(f.calls.lookups, ['101']);
  const media = mediaNodes(f.jiraComments[0].body);
  assert.equal(media.length, 1);
  assert.equal(media[0].content[0].attrs.id, UUID_A);
  assert.doesNotMatch(adfToText(f.jiraComments[0].body), /Image omitted/);
});

test('a private Freshdesk note with a data-id image and no conversation attachments becomes an internal comment with media', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note('<p>secret</p><img src="https://eucattachment.freshdesk.com/inline/attachment?token=abc" data-id="55">', { private: true }));
  await f.toJira();
  assert.equal(f.jiraComments.length, 1);
  assert.equal(mediaNodes(f.jiraComments[0].body).length, 1);
  assert.doesNotMatch(adfToText(f.jiraComments[0].body), /Image omitted/);
  assert.deepEqual(f.visibility.map(v => v[2]), [true]);
});

test('an edit re-render embeds the media as well', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note(`<p>first</p>${img(1)}`, { body_text: 'first' }));
  await f.toJira();
  f.conversations[0].body = `<p>second</p>${img(1)}`; f.conversations[0].body_text = 'second';
  await f.toJira();
  assert.equal(f.calls.updates.length, 1);
  const media = mediaNodes(f.calls.updates[0].body);
  assert.equal(media.length, 1);
  assert.equal(media[0].content[0].attrs.id, UUID_A);
  assert.equal(f.calls.uploads, 1);
});

test('a native-editor Freshdesk token image with no conversation attachments is embedded', async t => {
  const f = fixture(t, async () => UUID_A);
  f.conversations.push(note('<p>hello</p><img src="https://eucattachment.freshdesk.com/inline/attachment?token=t" data-id="55">', { attachments: [] }));
  await f.toJira();
  assert.equal(f.downloads(), 1);
  assert.equal(mediaNodes(f.jiraComments[0].body).length, 1);
  assert.doesNotMatch(JSON.stringify(f.jiraComments[0].body), /token=/);
});

test('a policy-rejected external image degrades to [Image omitted] and the note is still delivered once', async t => {
  const f = fixture(t, async () => UUID_A, async () => { throw new Error('Attachment host rejected'); });
  f.conversations.push(note('<p>Please advise</p><img src="https://www.acme-corp.com/logo.png">', { body_text: 'Please advise' }));
  await f.toJira();
  assert.equal(f.jiraComments.length, 1);
  const text = adfToText(f.jiraComments[0].body);
  assert.match(text, /Please advise/);
  assert.match(text, /\[Image omitted\]/);
  assert.equal(f.calls.uploads, 0);
  await f.toJira();
  assert.equal(f.jiraComments.length, 1);
  assert.equal(f.calls.uploads, 0);
});

// Size limits (JFSHD-192): an image over a limit becomes [Image omitted] instead of failing the comment.
const OVER_CAP = 25 * 1024 * 1024 + 1;
const sizeError = () => new Error('Attachment exceeds size limit (25 MB)');
const skipped = (f: ReturnType<typeof fixture>) => f.db.getLogs(100, 0, 'SKIPPED').filter(log => log.action === 'SYNC_ATTACHMENTS');
const BIG_URL = 'https://eucattachment.freshdesk.com/inline/attachment?token=t';
const bigNote = (size: number) => note(`<p>hello</p><img src="${BIG_URL}" data-id="55">`,
  { attachments: [{ id: 55, name: 'big.png', size, attachment_url: BIG_URL }] });

for (const source of ['metadata size over the cap', 'download error'] as const) {
  test(`an inline image over the limit (${source}) becomes [Image omitted], the note is delivered once and the standalone pass logs nothing more`, async t => {
    const f = fixture(t, async () => UUID_A, source === 'download error' ? async () => { throw sizeError(); } : undefined);
    f.rule.syncAttachments = true;
    f.conversations.push(bigNote(source === 'download error' ? 3 : OVER_CAP));
    await f.toJira();
    assert.equal(f.jiraComments.length, 1);
    const text = adfToText(f.jiraComments[0].body);
    assert.match(text, /hello/);
    assert.match(text, /\[Image omitted\]/);
    assert.equal(mediaNodes(f.jiraComments[0].body).length, 0);
    assert.equal(f.calls.uploads, 0);
    assert.equal(f.downloads(), source === 'download error' ? 1 : 0, 'an image over the cap by metadata is never downloaded');
    assert.equal(skipped(f).length, 1);
    assert.match(skipped(f)[0].message, /Freshworks inline image 55 not copied to Jira P-1.*Attachment exceeds size limit \(25 MB\)/);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
    assert.equal(((f.db as any).db.prepare('SELECT COUNT(*) n FROM side_effect_intents').get() as any).n, 0);

    const downloads = f.downloads();
    await f.engine.syncFreshAttachmentsToJira({ id: 1, attachments: [] }, 'P-1', 'pair', f.jira, f.fresh, f.rule);
    assert.equal(skipped(f).length, 1, 'the standalone pass does not log the same attachment again');
    assert.equal(f.downloads(), downloads);
    assert.equal(f.calls.uploads, 0);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
    await f.toJira();
    assert.equal(f.jiraComments.length, 1);
    assert.equal(skipped(f).length, 1);
  });
}

test('an inline image without metadata whose download is over the limit is omitted once, also when the note is edited', async t => {
  const f = fixture(t, async () => UUID_A, async () => { throw sizeError(); });
  f.conversations.push(note('<p>first</p><img src="https://example.invalid/big.png">', { body_text: 'first' }));
  await f.toJira();
  assert.match(adfToText(f.jiraComments[0].body), /\[Image omitted\]/);
  assert.equal(skipped(f).length, 1);
  assert.match(skipped(f)[0].message, /Freshworks inline image not copied to Jira P-1/);

  f.conversations[0].body = '<p>second</p><img src="https://example.invalid/big.png">'; f.conversations[0].body_text = 'second';
  await f.toJira();
  assert.equal(f.calls.updates.length, 1);
  assert.match(adfToText(f.calls.updates[0].body), /second[\s\S]*\[Image omitted\]/);
  assert.equal(skipped(f).length, 1, 'the same image is not logged again');
  assert.equal(f.downloads(), 1, 'nor downloaded again');
  assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
});

for (const [label, tag, attachments] of [
  ['with attachment metadata', `<img src="${BIG_URL}" data-id="55">`, [{ id: 55, name: 'big.png', size: 3, attachment_url: BIG_URL }]],
  ['with a data-id only', `<img src="${BIG_URL}" data-id="55">`, []]
] as const) {
  test(`an inline image Jira refused for its size (${label}) is neither downloaded nor uploaded again when the note is edited`, async t => {
    const f = fixture(t, async () => UUID_A);
    let attempts = 0;
    f.jira.addAttachment = async () => { attempts++; throw Object.assign(new Error('HTTP 413'), { response: { status: 413 } }); };
    f.conversations.push(note(`<p>first</p>${tag}`, { body_text: 'first', attachments }));
    await f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule, 'MANUAL');
    assert.deepEqual({ attempts, downloads: f.downloads() }, { attempts: 1, downloads: 1 });
    assert.deepEqual(skipped(f).map(log => [log.jiraKey, log.freshId, log.triggerSource]), [['P-1', 1, 'MANUAL']], 'the entry names the ticket and the trigger of the run');

    f.conversations[0].body = `<p>second</p>${tag}`; f.conversations[0].body_text = 'second';
    await f.toJira();
    assert.match(adfToText(f.calls.updates[0].body), /second[\s\S]*\[Image omitted\]/);
    assert.deepEqual({ attempts, downloads: f.downloads() }, { attempts: 1, downloads: 1 });
    assert.equal(skipped(f).length, 1);
  });
}

test('an oversized image does not hide another image whose URL differs only in the signature', async t => {
  const url = (token: string) => `https://eucattachment.freshdesk.com/inline/attachment?token=${token}`;
  const f = fixture(t, async () => UUID_A, async src => { if (src.endsWith('big')) throw sizeError(); return Buffer.from('small'); });
  const body = (text: string) => `<p>${text}</p><p><img src="${url('small')}"></p><p><img src="${url('big')}"></p>`;
  f.conversations.push(note(body('first'), { body_text: 'first' }));
  await f.toJira();
  assert.equal(mediaNodes(f.jiraComments[0].body).length, 1);
  f.conversations[0].body = body('second'); f.conversations[0].body_text = 'second';
  await f.toJira();
  assert.equal(mediaNodes(f.calls.updates[0].body).length, 1, 'the small image stays embedded');
  assert.match(adfToText(f.calls.updates[0].body), /\[Image omitted\]/);
});

for (const status of [413, 400]) {
  test(`an inline image Jira refuses with HTTP ${status}${status === 400 ? ' invalid_size' : ''} becomes [Image omitted]`, async t => {
    const f = fixture(t, async () => UUID_A);
    let attempts = 0;
    f.jira.addAttachment = async () => {
      attempts++;
      throw Object.assign(new Error(`HTTP ${status}`), { response: { status, data: status === 400 ? { errors: [{ code: 'invalid_size' }] } : '<html>413</html>' } });
    };
    f.conversations.push(note(`<p>hello</p>${img(1)}`));
    await f.toJira();
    assert.equal(f.jiraComments.length, 1);
    assert.match(adfToText(f.jiraComments[0].body), /\[Image omitted\]/);
    assert.equal(attempts, 1);
    assert.equal(skipped(f).length, 1);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
  });
}

test('only a size problem is omitted: another download failure still fails the note and creates no comment', async t => {
  const f = fixture(t, async () => UUID_A, async () => { throw new Error('socket hang up'); });
  f.conversations.push(bigNote(3));
  await assert.rejects(f.toJira(), /socket hang up/);
  assert.equal(f.jiraComments.length, 0);
  assert.equal(skipped(f).length, 0);
});

test('a file inside a line of a public Jira comment does not go out with its public note (JFSHD-219)', async t => {
  const f = fixture(t, async () => UUID_A);
  const attached = { id: '55', filename: 'inline.pdf', size: 5, content: 'https://jira.invalid/55' };
  f.jira.getIssue = async () => ({ fields: { attachment: [attached] } });
  f.jira.downloadAttachment = async () => { assert.fail('the comment pass reads media nodes only'); };
  f.jiraComments.push({ id: 'c1', author: { accountId: 'human', displayName: 'Human' }, properties: [{ key: 'sd.public.comment', value: { internal: false } }],
    body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'mediaInline', attrs: { type: 'file', id: UUID_A } }] }] } });
  const notes: any[] = [];
  f.fresh.addNote = async (_id: number, _body: string, isPrivate: boolean, files: any[]) => { notes.push([isPrivate, files]); return { id: 88 }; };
  await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  assert.deepEqual(notes, [[false, []]]);
});
