import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AppDatabase } from '../db/database.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { embedFreshInlineImages } from '../services/sync/commentSync.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';

const fresh = { getAttachmentPageUrl: (id: number) => `https://acme.freshservice.com/helpdesk/attachments/${id}` };
const body = '<strong>[Jira | A]:</strong><br/><p>Hi</p><p><em>[Image: Screenshot 2026-11-05 1.png]</em></p>';

test('embeds a renamed upload of the note as an img pointing at the attachment page', () => {
  const out = embedFreshInlineImages(body, [{ id: 42, name: 'Screenshot_2026-11-05_1.png' }], new Map(), fresh);
  assert.equal(out, '<strong>[Jira | A]:</strong><br/><p>Hi</p><p><img src="https://acme.freshservice.com/helpdesk/attachments/42" alt="Screenshot 2026-11-05 1.png"></p>');
});

test('keeps the placeholder for unmatched, ambiguous, unsupported or absent attachments', () => {
  assert.equal(embedFreshInlineImages(body, [{ id: 1, name: 'other.png' }], new Map(), fresh), null);
  assert.equal(embedFreshInlineImages(body, [{ id: 1, name: 'Screenshot_2026-11-05_1.png' }, { id: 2, name: 'Screenshot 2026-11-05 1.png' }], new Map(), fresh), null);
  assert.equal(embedFreshInlineImages(body, [{ id: 1, name: 'Screenshot_2026-11-05_1.png' }], new Map(), { getAttachmentPageUrl: () => null }), null);
  assert.equal(embedFreshInlineImages(body, undefined, new Map(), fresh), null);
  assert.equal(embedFreshInlineImages('<p>plain</p>', [{ id: 1, name: 'a.png' }], new Map(), fresh), null);
});

test('resolves media-id labels through the filename map and escapes attributes', () => {
  const uuid = '0f0e0d0c-0b0a-4908-8706-050403020100';
  const out = embedFreshInlineImages(`<p><em>[Image: ${uuid}]</em></p><p><em>[Image: a&amp;b&quot;.png]</em></p>`,
    [{ id: 7, name: 'x.png' }, { id: 8, name: 'a_b_.png' }], new Map([[uuid, 'x.png']]), fresh);
  assert.equal(out, '<p><img src="https://acme.freshservice.com/helpdesk/attachments/7" alt="x.png"></p>'
    + '<p><img src="https://acme.freshservice.com/helpdesk/attachments/8" alt="a&amp;b&quot;.png"></p>');
});

function fixture(t: TestContext, platform: 'freshservice' | 'freshdesk' = 'freshservice', filename = 'Shot 1.png') {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncInlineImages: true };
  db.saveIntegration(rule);
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  db.getJiraConnectionConfig = () => ({ serviceAccountId: 'jira-bot' }) as any;
  db.getFreshConnectionConfig = () => ({ serviceAgentId: 77 }) as any;
  const comment = (text: string) => ({ id: '10', author: { accountId: 'human', displayName: 'Human' },
    properties: [{ key: 'sd.public.comment', value: { internal: false } }],
    body: { type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: 'uuid-1', alt: filename } }] }] } });
  const plain = (text: string) => ({ ...comment(text), body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } });
  const jiraComments = [comment('first')];
  const conversations: any[] = [];
  const updates: Array<{ id: number; body: string }> = [];
  const created: string[] = [];
  const uploaded: string[] = [];
  const attached: Array<{ id: number; body: string; files: string[] }> = [];
  let failUpdate = 0;
  let failFilesOnly = false;
  let multipartAttempts = 0;
  let listing = async () => conversations;
  let stored = (name: string) => name.replace(/ /g, '_');
  let bareResponse = false;
  const jira: any = {
    getComments: async () => jiraComments,
    getIssue: async () => ({ fields: { attachment: [{ id: '900', filename, size: 3, content: 'https://jira/att/900' }] } }),
    downloadAttachment: async () => Buffer.from('png')
  };
  const attachmentClient = new FreshClient({ platform, domain: `acme.${platform}.com`, apiKey: 'test-key' });
  const freshClient: any = {
    getConversations: () => listing(),
    addNote: async (_t: number, noteBody: string, isPrivate: boolean, files: any[]) => {
      uploaded.push(...files.map(f => f.filename));
      const n = { id: 501 + conversations.length, body: noteBody, private: isPrivate, user_id: 77, attachments: files.map((f, i) => ({ id: 60 + uploaded.length - files.length + i, name: f.filename.replace(/ /g, '_') })) };
      created.push(noteBody); conversations.push(n); return n;
    },
    updateNote: async (id: number, noteBody: string, files: any[] = []) => {
      if (files.length) multipartAttempts++;
      if (failUpdate && (files.length || !failFilesOnly)) throw Object.assign(new Error('boom'), { response: { status: failUpdate } });
      const n = conversations.find(c => c.id === id);
      if (!files.length) { updates.push({ id, body: noteBody }); n.body = noteBody; return; }
      // Freshdesk appends the files of a multipart update to the note and returns the whole conversation.
      n.attachments.push(...files.map((f, i) => ({ id: 60 + uploaded.length + i, name: stored(f.filename) })));
      uploaded.push(...files.map(f => f.filename));
      attached.push({ id, body: noteBody, files: files.map(f => f.filename) }); n.body = noteBody;
      return bareResponse ? { id } : { ...n, attachments: [...n.attachments] };
    },
    getAttachmentPageUrl: (id: number) => attachmentClient.getAttachmentPageUrl(id)
  };
  const engine: any = new SyncEngine(db);
  return { db, rule, jiraComments, conversations, updates, attached, created, uploaded, comment, plain, setFailUpdate: (v: boolean, status = 500, filesOnly = false) => { failUpdate = v ? status : 0; failFilesOnly = filesOnly; },
    multipartAttempts: () => multipartAttempts,
    setListing: (v?: () => Promise<any[]>) => { listing = v ?? (async () => conversations); },
    intents: () => (db as any).db.prepare('SELECT COUNT(*) AS n FROM side_effect_intents').get().n as number,
    ageIntents: (minutes: number) => { (db as any).db.prepare("UPDATE side_effect_intents SET created_at = datetime('now', ?)").run(`-${minutes} minutes`); },
    setStoredName: (v: (name: string) => string) => { stored = v; },
    setBareResponse: (v: boolean) => { bareResponse = v; },
    run: () => engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, freshClient, rule) };
}

test('a Jira comment image is embedded in the created Freshworks note and survives an edit', async t => {
  const f = fixture(t);
  await f.run();
  assert.equal(f.conversations.length, 1);
  assert.match(f.created[0], /<em>\[Image: Shot 1\.png\]<\/em>/, 'created with the placeholder');
  assert.equal(f.updates.length, 1);
  assert.match(f.updates[0].body, /<img src="https:\/\/acme\.freshservice\.com\/helpdesk\/attachments\/60" alt="Shot 1\.png">/);
  assert.doesNotMatch(f.updates[0].body, /\[Image:/);
  await f.run();
  assert.equal(f.updates.length, 1, 'no further writes without a source edit');
  f.jiraComments[0] = f.comment('second');
  await f.run();
  assert.equal(f.updates.length, 2);
  assert.match(f.updates[1].body, /second/);
  assert.match(f.updates[1].body, /helpdesk\/attachments\/60/);
});

test('a Jira comment image is embedded in the Freshdesk note after the upload is renamed', async t => {
  const f = fixture(t, 'freshdesk', 'Screenshot 2026-11-12 200950.png');
  await f.run();

  assert.equal(f.conversations.length, 1);
  const [note] = f.conversations;
  assert.deepEqual(note.attachments, [{ id: 60, name: 'Screenshot_2026-11-12_200950.png' }]);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].id, note.id);
  assert.match(note.body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60" alt="Screenshot 2026-11-12 200950\.png">/);
  assert.doesNotMatch(note.body, /\[Image:/);

  await f.run();
  assert.equal(f.conversations.length, 1);
  assert.equal(f.updates.length, 1);
});

test('a failed embed is retried on the same delivered note and then stays stable', async t => {
  const f = fixture(t, 'freshdesk');
  f.setFailUpdate(true);
  await assert.rejects(f.run());
  assert.equal(f.conversations.length, 1);
  assert.match(f.conversations[0].body, /\[Image: Shot 1\.png\]/);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  f.setFailUpdate(false);
  await f.run();
  assert.equal(f.conversations.length, 1, 'retry does not create another note');
  assert.deepEqual(f.uploaded, ['Shot 1.png'], 'retry does not upload another attachment');
  assert.match(f.conversations[0].body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60"/);
  assert.doesNotMatch(f.conversations[0].body, /\[Image:/);
  assert.equal(f.updates.length, 1);
  await f.run();
  assert.equal(f.conversations.length, 1);
  assert.equal(f.updates.length, 1, 'a completed embed is not repeated');
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
});

function freshdeskSerialize(body: string): string {
  return body.replace(/<p>/g, '<div>').replace(/<\/p>/g, '</div>')
    .replace(/<br\s*\/>/g, '<br>').replace(/<\/div>(?=<div>|<br>)/g, '</div>\n');
}

test('retry repairs an unchanged note normalized by the Freshdesk HTML serializer', async t => {
  const f = fixture(t, 'freshdesk');
  f.setFailUpdate(true);
  await assert.rejects(f.run());
  const note = f.conversations[0];
  note.body = freshdeskSerialize(note.body);
  assert.match(note.body, /<div>first<\/div>\n<div>/);
  assert.match(note.body, /<br>/);
  f.setFailUpdate(false);
  await f.run();
  assert.equal(f.conversations.length, 1);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.updates.length, 1);
  assert.match(note.body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60"/);
  await f.run();
  assert.equal(f.updates.length, 1);
});

test('retry preserves a user edit after Freshdesk normalizes the delivered note', async t => {
  const f = fixture(t, 'freshdesk');
  f.setFailUpdate(true);
  await assert.rejects(f.run());
  const note = f.conversations[0];
  note.body = freshdeskSerialize(note.body).replace('first', 'edited by agent');
  const edited = note.body;
  f.setFailUpdate(false);
  await f.run();
  assert.equal(note.body, edited);
  assert.equal(f.updates.length, 0);
  assert.equal(f.conversations.length, 1);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
});

test('a private Jira comment reuses the exact attachment from an earlier private note', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0].properties[0].value.internal = true;
  await f.run();
  const second = f.comment('second');
  second.id = '11';
  second.properties[0].value.internal = true;
  f.jiraComments.push(second);
  await f.run();
  assert.equal(f.conversations.length, 2);
  assert.equal(f.conversations[1].private, true);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.match(f.conversations[1].body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60"/);
  assert.doesNotMatch(f.conversations[1].body, /\[Image:/);
  await f.run();
  assert.equal(f.conversations.length, 2);
  assert.equal(f.updates.length, 2);
});

for (const visibility of ['private', 'unknown'] as const) {
  test(`a public Jira comment never references a prior ${visibility} attachment`, async t => {
    const f = fixture(t, 'freshdesk');
    if (visibility === 'private') {
      f.jiraComments[0].properties[0].value.internal = true;
      await f.run();
      f.jiraComments[0] = { ...f.comment('public'), id: '11' };
    } else {
      // Legacy rows predate attachment visibility tracking.
      f.db.recordSyncedAttachment('pair', '900', 99, 'Shot 1.png', 3, null);
    }
    await f.run();
    const note = f.conversations.at(-1)!;
    assert.equal(note.private, false, 'the source public visibility is preserved');
    assert.doesNotMatch(note.body, visibility === 'private' ? /helpdesk\/attachments\/60(?:["?]|$)/ : /helpdesk\/attachments\/99(?:["?]|$)/);
    assert.match(note.body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/\d+"/);
    assert.doesNotMatch(note.body, /\[Image:/);
    assert.equal(f.uploaded.length, visibility === 'private' ? 2 : 1);
  });
}

test('Jira comment attachment upload records Fresh attachment ID and inline:sha hash', async t => {
  const f = fixture(t);
  const expectedHash = `inline:sha:${createHash('sha256').update(Buffer.from('png')).digest('hex')}`;
  await f.run();

  const ids = f.db.getSyncedFreshAttachmentIds('pair');
  assert.equal(ids.get('900'), 60);
  assert.equal(f.db.getSyncedAttachmentJiraId('pair', expectedHash), '900');
  assert.equal(f.db.getSyncedAttachmentName('pair', expectedHash), 'Shot 1.png');

  // If addNote returns no attachments array, freshAttachmentId stays null while the SHA hash is still recorded.
  const fNoAtt = fixture(t);
  const noAttClient: any = {
    getConversations: async () => [],
    addNote: async (_t: number, body: string, isPrivate: boolean) => ({ id: 700, body, private: isPrivate }),
    updateNote: async () => {},
    getAttachmentPageUrl: fresh.getAttachmentPageUrl
  };
  await (new SyncEngine(fNoAtt.db) as any).syncJiraCommentsToFresh('P-1', 1, 'pair', {
    getComments: async () => fNoAtt.jiraComments,
    getIssue: async () => ({ fields: { attachment: [{ id: '900', filename: 'Shot 1.png', size: 3, content: 'https://jira/att/900' }] } }),
    downloadAttachment: async () => Buffer.from('png')
  }, noAttClient, { id: 'i', syncComments: true, syncInternalNotes: true, syncInlineImages: true });
  assert.equal(fNoAtt.db.getSyncedFreshAttachmentIds('pair').get('900'), null);
  assert.equal(fNoAtt.db.getSyncedAttachmentJiraId('pair', expectedHash), '900');
});

test('Cloud UUID-only Jira comment image without alt survives comment edit via resolveJiraMediaAttachments', async t => {
  const f = fixture(t);
  const uuid = '12345678-1234-4123-8123-123456789abc';
  let mediaLookups = 0;
  const uuidComment = (text: string) => ({
    id: '20',
    author: { accountId: 'human', displayName: 'Human' },
    properties: [{ key: 'sd.public.comment', value: { internal: false } }],
    body: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text }] },
        { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: uuid } }] }
      ]
    }
  });
  const comments: any[] = [uuidComment('first')];
  const jira: any = {
    getComments: async () => comments,
    getIssue: async () => ({ fields: { attachment: [{ id: '900', filename: 'Shot 1.png', size: 3, content: 'https://jira/att/900' }] } }),
    getAttachmentMediaId: async (id: string) => { mediaLookups++; return id === '900' ? uuid : undefined; },
    downloadAttachment: async () => Buffer.from('png')
  };
  const freshClient: any = {
    getConversations: async () => f.conversations,
    addNote: async (_t: number, noteBody: string, isPrivate: boolean, files: any[]) => {
      const n = { id: 502, body: noteBody, private: isPrivate, user_id: 77, attachments: files.map((file, idx) => ({ id: 70 + idx, name: file.filename.replace(/ /g, '_') })) };
      f.conversations.push(n);
      return n;
    },
    updateNote: async (id: number, noteBody: string) => {
      f.updates.push({ id, body: noteBody });
      f.conversations.find(c => c.id === id).body = noteBody;
    },
    getAttachmentPageUrl: fresh.getAttachmentPageUrl
  };
  const rule: any = { id: 'i', syncComments: true, syncInternalNotes: true, syncInlineImages: true };
  const engine: any = new SyncEngine(f.db);

  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, freshClient, rule);
  assert.equal(f.updates.length, 1);
  assert.match(f.updates[0].body, /<img src="https:\/\/acme\.freshservice\.com\/helpdesk\/attachments\/70" alt="Shot 1\.png">/);

  comments[0] = uuidComment('edited text');
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, freshClient, rule);
  assert.equal(f.updates.length, 2);
  assert.match(f.updates[1].body, /edited text/);
  assert.match(f.updates[1].body, /<img src="https:\/\/acme\.freshservice\.com\/helpdesk\/attachments\/70" alt="Shot 1\.png">/);
  assert.doesNotMatch(f.updates[1].body, /\[Image:/);
  assert.equal(mediaLookups, 2);
});

const technicalMarker = /\[###jira-sync-hub:/g;

for (const platform of ['freshdesk', 'freshservice'] as const) for (const signatures of [true, false]) {
  test(`${platform}: an image added by a public comment edit is attached to the same note (signatures ${signatures ? 'on' : 'off'})`, async t => {
    const f = fixture(t, platform);
    f.rule.technicalSignaturesEnabled = signatures;
    f.rule.freshConnectionId = 'fresh-conn'; // markerless delivery requires the target bot identity
    f.jiraComments[0] = f.plain('first');
    await f.run();
    assert.equal(f.conversations.length, 1);
    assert.equal(f.conversations[0].private, false);
    assert.deepEqual(f.uploaded, []);

    f.jiraComments[0] = f.comment('first');
    await f.run();
    const [note] = f.conversations;
    assert.equal(f.created.length, 1, 'no marker-only note is posted');
    assert.equal(f.conversations.length, 1);
    assert.deepEqual(f.attached.map(put => [put.id, put.files]), [[note.id, ['Shot 1.png']]]);
    assert.deepEqual(note.attachments, [{ id: 60, name: 'Shot_1.png' }]);
    assert.equal(note.private, false);
    assert.ok(note.body.includes(`<img src="https://acme.${platform}.com/helpdesk/attachments/60" alt="Shot 1.png">`));
    assert.doesNotMatch(note.body, /\[Image:/);
    for (const text of [note.body, ...f.attached.map(put => put.body), ...f.updates.map(put => put.body)]) {
      assert.equal((text.match(technicalMarker) || []).length, signatures ? 1 : 0);
      assert.doesNotMatch(text, /inline/i);
    }
    assert.equal(f.updates.length, 1, 'one multipart upload and one embedding edit');
    assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
    const hash = `inline:sha:${createHash('sha256').update(Buffer.from('png')).digest('hex')}`;
    assert.equal(f.db.getSyncedAttachmentJiraId('pair', hash), '900');
    assert.equal((f.db as any).db.prepare('SELECT COUNT(*) AS n FROM side_effect_intents').get().n, 0);

    await f.run();
    assert.equal(f.created.length, 1);
    assert.equal(f.attached.length, 1, 'replay uploads nothing');
    assert.equal(f.updates.length, 1, 'replay edits nothing');
  });
}

for (const crash of ['recordSyncedAttachment', 'setSideEffectIntentResult'] as const) {
  test(`Freshdesk: a crash in ${crash} after the accepted note upload is recovered without a second upload`, async t => {
    const f = fixture(t, 'freshdesk');
    f.jiraComments[0] = f.plain('first');
    await f.run();
    f.jiraComments[0] = f.comment('second');
    const original = (f.db as any)[crash].bind(f.db);
    (f.db as any)[crash] = () => { (f.db as any)[crash] = original; throw new Error('process died'); };
    await assert.rejects(f.run(), /process died/);
    assert.deepEqual(f.uploaded, ['Shot 1.png'], 'the provider accepted the file');
    assert.equal(f.db.getSyncedFreshAttachmentIds('pair').size, 0, 'the ledger write was lost');

    await f.run();
    const [note] = f.conversations;
    assert.equal(f.conversations.length, 1);
    assert.deepEqual(f.uploaded, ['Shot 1.png'], 'retry does not upload again');
    assert.equal(f.attached.length, 1);
    assert.deepEqual(note.attachments, [{ id: 60, name: 'Shot_1.png' }]);
    assert.equal((note.body.match(/<img /g) || []).length, 1);
    assert.match(note.body, /second/);
    assert.match(note.body, /helpdesk\/attachments\/60"/);
    assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
    assert.equal((f.db as any).db.prepare('SELECT COUNT(*) AS n FROM side_effect_intents').get().n, 0);

    await f.run();
    assert.equal(f.attached.length, 1);
    assert.equal(f.updates.length, 1);
  });
}

test('Freshdesk: recovery never adopts a same-named file that was on the note before the upload', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.conversations[0].attachments.push({ id: 40, name: 'Shot_1.png' });
  f.jiraComments[0] = f.comment('second');
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  await f.run();
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
  assert.match(f.conversations[0].body, /helpdesk\/attachments\/60"/);
  assert.doesNotMatch(f.conversations[0].body, /helpdesk\/attachments\/40"/);
  assert.equal(f.conversations.length, 1);
  assert.equal(f.created.length, 1, 'no marker-only note is posted');
  assert.equal(f.attached.length, 1);
  assert.deepEqual(f.conversations[0].attachments.map((a: any) => a.id), [40, 60]);
});

// The outcome is known (fresh response, or a result stored on the reservation): the sole new file is the upload.
for (const crash of [false, true]) {
  test(`Freshdesk: an applied upload stored under another name is bound to the note and never uploaded again${crash ? ' (crash after the result is stored)' : ''}`, async t => {
    const f = fixture(t, 'freshdesk');
    f.setStoredName(() => 'renamed-by-provider.png');
    f.jiraComments[0] = f.plain('first');
    await f.run();
    f.jiraComments[0] = f.comment('second');
    if (crash) {
      const original = f.db.recordSyncedAttachment.bind(f.db);
      f.db.recordSyncedAttachment = () => { f.db.recordSyncedAttachment = original; throw new Error('process died'); };
      await assert.rejects(f.run(), /process died/);
      assert.equal(f.intents(), 1, 'the accepted result is stored on the reservation');
    }
    await f.run();
    const [note] = f.conversations;
    assert.deepEqual(note.attachments, [{ id: 60, name: 'renamed-by-provider.png' }]);
    assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
    assert.match(note.body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60" alt="Shot 1\.png">/);
    assert.doesNotMatch(note.body, /\[Image:/);
    assert.equal(f.intents(), 0);

    f.jiraComments[0] = f.comment('third');
    await f.run();
    assert.deepEqual(f.uploaded, ['Shot 1.png'], 'a later edit uploads nothing');
    assert.equal(f.attached.length, 1);
    assert.equal(f.conversations.length, 1);
    assert.match(note.body, /third/);
    assert.match(note.body, /helpdesk\/attachments\/60"/);
  });
}

// Formerly this crash variant adopted the renamed file. With an unknown outcome nothing proves that the sole new
// file is ours, so it is neither adopted nor (being a possible late upload) released for another upload.
test('Freshdesk: an upload of unknown outcome never adopts a sole new file stored under another name', async t => {
  const f = fixture(t, 'freshdesk');
  f.setStoredName(() => 'renamed-by-provider.png');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  for (const age of [0, 6]) {
    f.ageIntents(age);
    await assert.rejects(f.run(), /Side-effect outcome unknown for COMMENT_INLINE_JIRA_TO_FRESH 10:900/);
    assert.deepEqual(f.uploaded, ['Shot 1.png'], 'never uploaded again while an unexplained new file is on the note');
    assert.equal(f.db.getSyncedFreshAttachmentIds('pair').has('900'), false);
    assert.equal(f.updates.length, 0);
    assert.doesNotMatch(f.conversations[0].body, /helpdesk\/attachments/);
    assert.equal(f.intents(), 1);
  }
});

test('Freshdesk: an unknown upload that left no file is repeated once after the release delay', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  f.setFailUpdate(true);
  await assert.rejects(f.run(), /boom/);
  f.setFailUpdate(false);
  f.ageIntents(4);
  await assert.rejects(f.run(), /Side-effect outcome unknown/);
  assert.equal(f.multipartAttempts(), 1, 'a young reservation fails closed');
  assert.equal(f.intents(), 1);

  f.ageIntents(6);
  await f.run();
  const [note] = f.conversations;
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.multipartAttempts(), 2);
  assert.deepEqual(note.attachments, [{ id: 60, name: 'Shot_1.png' }]);
  assert.equal((note.body.match(/<img /g) || []).length, 1);
  assert.match(note.body, /second/);
  assert.equal(f.updates.length, 1);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
  assert.equal(f.intents(), 0);
  assert.equal(f.conversations.length, 1);

  await f.run();
  assert.equal(f.multipartAttempts(), 2, 'replay uploads nothing');
  assert.equal(f.updates.length, 1);
});

test('Freshdesk: an old reservation whose file is on the note adopts it without another upload', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.ageIntents(6);
  await f.run();
  assert.equal(f.multipartAttempts(), 1);
  assert.deepEqual(f.conversations[0].attachments, [{ id: 60, name: 'Shot_1.png' }]);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
  assert.match(f.conversations[0].body, /helpdesk\/attachments\/60"/);
  assert.equal(f.intents(), 0);
});

test('Freshdesk: a failed re-read of the note never releases an old reservation', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  f.setFailUpdate(true);
  await assert.rejects(f.run(), /boom/);
  f.setFailUpdate(false);
  f.ageIntents(6);
  // The first listing of the run succeeds; the re-read that would authorize the release fails.
  let calls = 0;
  f.setListing(async () => { if (++calls === 2) throw Object.assign(new Error('listing down'), { response: { status: 503 } }); return f.conversations; });
  await assert.rejects(f.run(), /listing down/);
  assert.equal(calls, 2);
  assert.equal(f.intents(), 1);
  assert.equal(f.multipartAttempts(), 1);
  // A listing without the target note releases the reservation but uploads nothing (deleted-note handling).
  calls = 0;
  f.setListing(async () => ++calls === 2 ? [] : f.conversations);
  await f.run();
  assert.equal(f.multipartAttempts(), 1);
  assert.equal(f.intents(), 0);
  assert.deepEqual(f.db.getLogs(100, 0, 'SKIPPED').map(log => log.message),
    ['Freshworks note 501 for Jira comment 10 no longer exists; edit not propagated']);
});

for (const status of [400, 413, 422]) {
  test(`Freshdesk: a note upload rejected with HTTP ${status} keeps the placeholder and still delivers the text edit`, async t => {
    const f = fixture(t, 'freshdesk');
    f.jiraComments[0] = f.plain('first');
    await f.run();
    f.jiraComments[0] = f.comment('second');
    f.setFailUpdate(true, status, true);
    await f.run();
    const [note] = f.conversations;
    assert.equal(f.multipartAttempts(), 1);
    assert.deepEqual(f.uploaded, []);
    assert.equal(f.updates.length, 1, 'the body edit still runs');
    assert.match(note.body, /second/);
    assert.match(note.body, /<em>\[Image: Shot 1\.png\]<\/em>/);
    assert.doesNotMatch(note.body, /<img /);
    assert.deepEqual(f.db.getLogs(100, 0, 'SKIPPED').map(log => log.message),
      [`Jira comment 10: Freshworks rejected inline image "Shot 1.png" (HTTP ${status}); text placeholder kept`]);
    assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
    assert.equal(f.intents(), 0);
    assert.equal(f.db.isAttachmentSynced('pair', 'Shot 1.png', 3, undefined, '900'), false, 'no ledger row claims the file was delivered');

    await f.run();
    assert.equal(f.multipartAttempts(), 1, 'replay does not retry the upload');
    assert.equal(f.updates.length, 1, 'replay edits nothing');
    assert.equal(f.conversations.length, 1);
    assert.equal(f.db.getLogs(100, 0, 'SKIPPED').length, 1);

    // A later edit of the comment may try again.
    f.setFailUpdate(false);
    f.jiraComments[0] = f.comment('third');
    await f.run();
    assert.deepEqual(f.uploaded, ['Shot 1.png']);
    assert.match(note.body, /third/);
    assert.match(note.body, /helpdesk\/attachments\/60"/);
  });
}

for (const status of [401, 403, 429]) {
  test(`Freshdesk: a note upload rejected with HTTP ${status} still fails the comment`, async t => {
    const f = fixture(t, 'freshdesk');
    f.jiraComments[0] = f.plain('first');
    await f.run();
    f.jiraComments[0] = f.comment('second');
    f.setFailUpdate(true, status, true);
    await assert.rejects(f.run(), /boom/);
    assert.equal(f.updates.length, 0);
    assert.doesNotMatch(f.conversations[0].body, /second/);
    assert.equal(f.db.getLogs(100, 0, 'SKIPPED').length, 0);
    assert.equal(f.intents(), 0);
  });
}

test('Freshdesk: an old reservation is not released when the re-read note carries no attachment list', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  // The upload was applied, but the process died before its result was stored.
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.ageIntents(6);
  let calls = 0;
  f.setListing(async () => ++calls === 2 ? f.conversations.map(({ attachments: _omitted, ...note }) => note) : f.conversations);
  await assert.rejects(f.run(), /Side-effect outcome unknown/);
  assert.equal(calls, 2);
  assert.equal(f.multipartAttempts(), 1, 'an unknown attachment list never authorizes a second upload');
  assert.deepEqual(f.conversations[0].attachments, [{ id: 60, name: 'Shot_1.png' }]);
  assert.equal(f.intents(), 1);
});

test('Freshdesk: a reservation with an unreadable timestamp is treated as young', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  f.setFailUpdate(true);
  await assert.rejects(f.run(), /boom/);
  f.setFailUpdate(false);
  (f.db as any).db.prepare("UPDATE side_effect_intents SET created_at = 'garbage'").run();
  await assert.rejects(f.run(), /Side-effect outcome unknown/);
  assert.equal(f.multipartAttempts(), 1);
  assert.equal(f.intents(), 1);
});

test('Freshdesk: next to a foreign new file, an applied upload is bound by its name', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.recordSyncedAttachment.bind(f.db);
  f.db.recordSyncedAttachment = () => { f.db.recordSyncedAttachment = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.conversations[0].attachments.push({ id: 61, name: 'agent_file.pdf' });
  await f.run();
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 60);
  assert.match(f.conversations[0].body, /helpdesk\/attachments\/60"/);
});

test('Freshdesk: recovery never adopts a new file of the note that is recorded for another Jira attachment', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.db.recordSyncedAttachment('pair', '901', 60, 'Shot 1.png', 3, null);
  assert.equal(f.db.isFreshAttachmentRecordedForOther('pair', 60, '900'), true);
  assert.equal(f.db.isFreshAttachmentRecordedForOther('pair', 60, '901'), false);
  assert.equal(f.db.isFreshAttachmentRecordedForOther('pair', 61, '900'), false);
  assert.equal(f.db.isFreshAttachmentRecordedForOther('other-link', 60, '900'), false);

  await assert.rejects(f.run(), /Side-effect outcome unknown/);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').has('900'), false);
  assert.equal(f.updates.length, 0);
  assert.doesNotMatch(f.conversations[0].body, /helpdesk\/attachments/);

  // With the real upload next to it, only the unrecorded file is adopted.
  f.conversations[0].attachments.push({ id: 61, name: 'Shot_1.png' });
  await f.run();
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').get('900'), 61);
  assert.match(f.conversations[0].body, /helpdesk\/attachments\/61"/);
  assert.doesNotMatch(f.conversations[0].body, /helpdesk\/attachments\/60"/);
});

test('Freshdesk: a second matching file after the stored upload result fails closed', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.recordSyncedAttachment.bind(f.db);
  f.db.recordSyncedAttachment = () => { f.db.recordSyncedAttachment = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.conversations[0].attachments.push({ id: 61, name: 'shot 1.png' });
  await assert.rejects(f.run(), /Multiple attachments of Freshworks note 501/);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.db.getSyncedFreshAttachmentIds('pair').size, 0);
  assert.equal(f.updates.length, 0);
  assert.doesNotMatch(f.conversations[0].body, /<img /);
});

test('Freshdesk: a markerless edit without a configured service agent uploads nothing', async t => {
  const f = fixture(t, 'freshdesk');
  f.rule.freshConnectionId = 'fresh-conn';
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.rule.technicalSignaturesEnabled = false;
  f.db.getFreshConnectionConfig = () => ({}) as any;
  f.jiraComments[0] = f.comment('first');
  await assert.rejects(f.run(), /Configure Freshworks serviceAgentId/);
  assert.deepEqual(f.attached, []);
  assert.deepEqual(f.uploaded, []);
  assert.equal(f.created.length, 1);
  assert.equal((f.db as any).db.prepare('SELECT COUNT(*) AS n FROM side_effect_intents').get().n, 0);
});

test('Freshdesk: a failed note upload with an unknown outcome names the note and file to inspect', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  f.setFailUpdate(true);
  await assert.rejects(f.run(), /boom/);
  f.setFailUpdate(false);
  await assert.rejects(f.run(), (error: any) => {
    assert.match(error.message, /Side-effect outcome unknown for COMMENT_INLINE_JIRA_TO_FRESH 10:900; inspect provider for attachment "Shot 1\.png" on Freshworks note 501 of ticket 1 /);
    assert.doesNotMatch(error.message, /###jira-sync-hub/);
    return true;
  });
  assert.deepEqual(f.uploaded, [], 'an uncertain upload is never repeated');
  assert.equal(f.updates.length, 0);
});

test('Freshdesk: a note deleted before the upload is skipped like a deleted note on a body edit', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  const deliveredHash = f.db.getSyncedComment('pair', '10')?.contentHash;
  f.jiraComments[0] = f.comment('second');
  f.setFailUpdate(true, 404);
  await f.run();
  assert.deepEqual(f.uploaded, []);
  assert.equal(f.conversations.length, 1);
  assert.equal(f.db.getLogs(100, 0, 'FAILED').length, 0);
  assert.deepEqual(f.db.getLogs(100, 0, 'SKIPPED').map(log => log.message),
    ['Freshworks note 501 for Jira comment 10 no longer exists; edit not propagated']);
  assert.notEqual(f.db.getSyncedComment('pair', '10')?.contentHash, deliveredHash, 'the new source hash is recorded');
  assert.equal((f.db as any).db.prepare('SELECT COUNT(*) AS n FROM side_effect_intents').get().n, 0);
});

test('Freshdesk: an uncertain note upload that left two matching files fails closed', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('second');
  const original = f.db.setSideEffectIntentResult.bind(f.db);
  f.db.setSideEffectIntentResult = () => { f.db.setSideEffectIntentResult = original; throw new Error('process died'); };
  await assert.rejects(f.run(), /process died/);
  f.conversations[0].attachments.push({ id: 61, name: 'shot 1.png' });
  await assert.rejects(f.run(), /Multiple remote items match/);
  assert.deepEqual(f.uploaded, ['Shot 1.png']);
  assert.equal(f.updates.length, 0);
  assert.doesNotMatch(f.conversations[0].body, /<img /);
});

test('Freshdesk: a pending marker-note upload of the earlier delivery is recovered by its marker note', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  const marker = InlineImageService.createCommentMarker('JIRA', 'i', 'pair', '10:inline:900');
  f.db.beginSideEffectIntent(JSON.stringify(['COMMENT_INLINE_JIRA_TO_FRESH', 'i', 'pair', '10:900']),
    { kind: 'COMMENT_INLINE_JIRA_TO_FRESH', integrationId: 'i', linkId: 'pair', sourceId: '10:900', marker });
  f.conversations.push({ id: 900, body: marker, private: false, user_id: 77, attachments: [{ id: 88, name: 'Shot_1.png' }] });
  f.jiraComments[0] = f.comment('second');
  await f.run();
  assert.deepEqual(f.uploaded, []);
  assert.equal(f.attached.length, 0);
  assert.equal(f.conversations.length, 2);
  assert.match(f.conversations[0].body, /helpdesk\/attachments\/88"/);
});

test('Freshdesk: a private comment edit keeps the note private and embeds the image', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  f.jiraComments[0].properties[0].value.internal = true;
  await f.run();
  f.jiraComments[0] = f.comment('first');
  f.jiraComments[0].properties[0].value.internal = true;
  f.setBareResponse(true); // the update response alone never proves visibility
  await f.run();
  const [note] = f.conversations;
  assert.equal(f.conversations.length, 1);
  assert.equal(note.private, true);
  assert.deepEqual(f.attached.map(put => put.id), [note.id]);
  assert.match(note.body, /<img src="https:\/\/acme\.freshdesk\.com\/helpdesk\/attachments\/60" alt="Shot 1\.png">/);
});

for (const visibility of [true, undefined]) {
  test(`Freshdesk: a public comment edit attaches nothing to a note whose visibility is ${visibility ? 'private' : 'unknown'}`, async t => {
    const f = fixture(t, 'freshdesk');
    f.jiraComments[0] = f.plain('first');
    await f.run();
    f.conversations[0].private = visibility;
    const delivered = f.conversations[0].body;
    f.jiraComments[0] = f.comment('first');
    await f.run();
    assert.equal(f.conversations.length, 1);
    assert.deepEqual(f.uploaded, []);
    assert.equal(f.attached.length, 0);
    assert.equal(f.updates.length, 0);
    assert.equal(f.conversations[0].body, delivered);
    assert.doesNotMatch(f.conversations[0].body, /helpdesk\/attachments/);
  });
}

test('Freshdesk: an unverifiable note after the upload does not get the file referenced', async t => {
  const f = fixture(t, 'freshdesk');
  f.jiraComments[0] = f.plain('first');
  await f.run();
  f.jiraComments[0] = f.comment('first');
  f.setBareResponse(true);
  const note = f.conversations[0];
  // The listing verifies the note before the upload; the readback after it no longer reports its visibility.
  Object.defineProperty(note, 'private', { get: () => f.attached.length ? undefined : false, configurable: true });
  await assert.rejects(f.run(), /Cannot verify recovered comment image upload visibility/);
  assert.equal(f.updates.length, 0);
  assert.doesNotMatch(note.body, /helpdesk\/attachments/);
});
