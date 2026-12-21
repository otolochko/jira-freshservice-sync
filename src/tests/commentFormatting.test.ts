import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToHtml, adfToText } from '../services/jira/adfHelper.js';
import { freshNoteHash, jiraCommentHash } from '../services/sync/commentSync.js';

const rule: any = { id: 'i', jiraConnectionId: 'jira', freshConnectionId: 'fresh', syncComments: true, syncInternalNotes: true };
const doc = (...content: any[]) => ({ type: 'doc', version: 1, content });
const text = (t: string, marks?: any[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });

function engineFixture(t: any) {
  const db: any = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.getJiraConnectionConfig = () => ({ serviceAccountId: 'bot' }); db.getFreshConnectionConfig = () => ({}); db.isCommentSynced = () => false; db.getSyncedComment = () => undefined; db.recordSyncedComment = () => {};
  return { db, engine: new SyncEngine(db, {} as any) as any };
}

async function jiraToFresh(t: any, body: any, config: any = rule) {
  const { engine } = engineFixture(t);
  const notes: any[] = [];
  const jira: any = { getComments: async () => [{ id: 'c', author: { displayName: 'Ann' }, body, properties: [{ key: 'sd.public.comment', value: { internal: false } }] }] };
  const fresh: any = { getConversations: async () => [], addNote: async (...a: any[]) => { notes.push(a); return { id: 1 }; } };
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, config);
  return notes[0][1] as string;
}

async function freshToJira(t: any, conv: any, config: any = rule, freshExtra: any = {}) {
  const { engine } = engineFixture(t);
  const comments: any[] = [];
  const jira: any = { getComments: async () => [], addComment: async (...a: any[]) => { comments.push(a); return { id: 'j' }; } };
  const fresh: any = { getConversations: async () => [{ id: 7, private: true, ...conv }], ...freshExtra };
  await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, config);
  return comments[0][1];
}

test('Jira comment formatting reaches Freshworks as HTML', async t => {
  const body = doc(
    { type: 'paragraph', content: [text('b', [{ type: 'strong' }]), text(' '), text('i', [{ type: 'em' }]), text(' '), text('c', [{ type: 'code' }]),
      text(' '), text('link', [{ type: 'link', attrs: { href: 'https://example.com/x?a=1&b=2' } }])] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('one')] }] }] });
  const html = await jiraToFresh(t, body);
  assert.match(html, /<strong>b<\/strong>/);
  assert.match(html, /<em>i<\/em>/);
  assert.match(html, /<code>c<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/x\?a=1&amp;b=2">link<\/a>/);
  assert.match(html, /<ul><li><p>one<\/p><\/li><\/ul>/);
  assert.match(html, /<strong>\[Jira \| Ann\]:<\/strong>/);
  assert.match(html, /\[###jira-sync-hub:/);
});

test('Jira comment unsafe links, markup and media are neutralized', async t => {
  const body = doc(
    { type: 'paragraph', content: [text('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]), text('<script>alert(1)</script>')] },
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'abc', type: 'file', alt: 'a"><img src=x>.png' } }] });
  const html = await jiraToFresh(t, body, { ...rule, syncInlineImages: false });
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /<script|<img|<a /);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /\[Image: a&quot;&gt;&lt;img src=x&gt;\.png\]/);
  assert.equal(adfToHtml(body).includes('<img'), false);
});

test('Freshworks note formatting reaches Jira as ADF with a strong author and a marker paragraph', async t => {
  const adf = await freshToJira(t, { from_email: 'a@b.c', body: '<p><b>bold</b> <a href="https://example.com">site</a> <a href="javascript:alert(1)">bad</a></p><ul><li>one</li></ul>' });
  assert.equal(adf.type, 'doc');
  assert.deepEqual(adf.content[0], { type: 'paragraph', content: [{ type: 'text', text: '[Freshworks | a@b.c]:', marks: [{ type: 'strong' }] }] });
  const json = JSON.stringify(adf);
  assert.match(json, /"text":"bold","marks":\[\{"type":"strong"\}\]/);
  assert.match(json, /"type":"link","attrs":\{"href":"https:\/\/example\.com"\}/);
  assert.doesNotMatch(json, /javascript:/);
  assert.ok(adf.content.some((n: any) => n.type === 'bulletList'));
  const last = adf.content.at(-1);
  assert.equal(last.type, 'paragraph');
  assert.match(last.content[0].text, /^\[###jira-sync-hub:/);
  assert.match(adfToText(adf), /\[###jira-sync-hub:/);
});

test('Freshworks note without HTML falls back to plain text, images are omitted when inline image sync is off, signatures can be disabled', async t => {
  const adf = await freshToJira(t, { body: '', body_text: 'plain <text>' }, { ...rule, technicalSignaturesEnabled: false });
  assert.equal(adfToText(adf), '[Freshworks | Freshworks User]:\nplain <text>');
  const priv = await freshToJira(t, { body: '<p>hi <img src="https://x/y.png"></p>' }, { ...rule, syncInlineImages: false });
  assert.match(adfToText(priv), /hi \[Image omitted\]/);
});

const authorOf = (adf: any) => adf.content[0].content[0].text;

test('Freshworks note author: from_email wins, otherwise the user_id is resolved, and a failed lookup does not block delivery', async t => {
  let lookups = 0;
  const names: Record<number, string | null> = { 5: 'Ada Agent' };
  const extra = { getUserDisplayName: async (id: number) => { lookups++; if (id === 9) throw new Error('boom'); return names[id] ?? null; } };
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', from_email: 'a@b.c', user_id: 5 }, rule, extra)), '[Freshworks | a@b.c]:');
  assert.equal(lookups, 0);
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', from_email: null, user_id: 5 }, rule, extra)), '[Freshworks | Ada Agent]:');
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', from_email: null, user_id: 6 }, rule, extra)), '[Freshworks | Freshworks User]:');
  const warn = console.warn; console.warn = () => {};
  try { assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', from_email: null, user_id: 9 }, rule, extra)), '[Freshworks | Freshworks User]:'); }
  finally { console.warn = warn; }
});

test('an agent\'s conversation (incoming false) is named by its user, not by the helpdesk mailbox in from_email', async t => {
  const mailbox = 'support <support@acme.freshdesk.com>';
  const urls: number[] = [];
  const extra = { getUserDisplayName: async (id: number) => { urls.push(id); return id === 5 ? 'Ada Agent' : null; } };
  // Freshdesk agent notes, public and private, carry the mailbox (checked live on 2026-12-21).
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', incoming: false, from_email: mailbox, user_id: 5 }, rule, extra)), '[Freshworks | Ada Agent]:');
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', incoming: false, private: true, from_email: mailbox, user_id: 5 }, rule, extra)), '[Freshworks | Ada Agent]:');
  // No name for the user: the mailbox is still better than nothing.
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', incoming: false, from_email: mailbox, user_id: 6 }, rule, extra)), `[Freshworks | ${mailbox}]:`);
  // A requester's email names its author in from_email; no lookup.
  urls.length = 0;
  assert.equal(authorOf(await freshToJira(t, { body: '<p>x</p>', incoming: true, from_email: 'customer@x.test', user_id: 5 }, rule, extra)), '[Freshworks | customer@x.test]:');
  assert.deepEqual(urls, []);
});

test('the header trace line names where the Freshworks author came from, and a forbidden user lookup', async t => {
  const { runTraced } = await import('../services/trace/traceContext.js');
  const traced = async (conv: any, extra: any) => {
    const traces: any[] = [];
    await runTraced({ write: trace => { traces.push(trace); } }, { kind: 'RUN', runId: 'r' }, async session => { await freshToJira(t, conv, rule, extra); session?.end('SUCCESS'); });
    const line = (JSON.parse(traces[0].body) as any[]).find(item => item.msg.includes(': header from '));
    return line.data.author as string;
  };
  const forbidden = { getUserDisplayName: async () => null, userLookupForbidden: () => true };
  assert.equal(await traced({ id: 1, body: '<p>x</p>', incoming: false, from_email: null, user_id: 7 }, forbidden),
    'fallback (user 7 is not readable (HTTP 403): the connection\'s agent may not read agents or requesters)');
  assert.equal(await traced({ id: 1, body: '<p>x</p>', incoming: false, from_email: 'support <s@x.test>', user_id: 7 }, { getUserDisplayName: async () => null, userLookupForbidden: () => false }),
    'from_email (an agent\'s conversation; user 7 has no name)');
  assert.equal(await traced({ id: 1, body: '<p>x</p>', incoming: false, user_id: 5 }, { getUserDisplayName: async () => 'Ada' }), 'user 5');
  assert.equal(await traced({ id: 1, body: '<p>x</p>', from_email: 'a@b.c' }, {}), 'from_email');
});

/** Comment header templates (JFSHD-110): rendered with the source's author and time and the pair's ids, escaped, or left out. */
async function jiraToFreshNote(t: any, config: any, comment: any = {}) {
  const { engine } = engineFixture(t);
  const notes: any[] = [];
  const jira: any = { getComments: async () => [{ id: 'c', author: { displayName: 'Ann' }, created: '2024-03-05T07:08:09.000+0200',
    body: doc({ type: 'paragraph', content: [text('hello')] }), properties: [{ key: 'sd.public.comment', value: { internal: false } }], ...comment }] };
  const fresh: any = { getConversations: async () => [], addNote: async (...a: any[]) => { notes.push(a); return { id: 1 }; } };
  await engine.syncJiraCommentsToFresh('P-1', 42, 'pair', jira, fresh, config);
  // The body without its technical signature (signatures stay on: a markerless note needs a bot agent).
  return (notes[0][1] as string).split('<br/><br/>[###jira-sync-hub:')[0];
}

test('Jira -> Freshworks note header follows the rule template (timestamp in UTC, both ids), and false writes no header', async t => {
  const custom = await jiraToFreshNote(t, { ...rule,
    commentHeaderTemplates: { freshNote: '{{author}} on {{jiraKey}} -> #{{freshId}} at {{timestamp}}' } });
  assert.equal(custom, '<strong>Ann on P-1 -&gt; #42 at 2024-03-05 05:08 UTC</strong><br/><p>hello</p>');
  const none = await jiraToFreshNote(t, { ...rule, commentHeaderTemplates: { freshNote: false } });
  assert.equal(none, '<p>hello</p>');
  const missingTime = await jiraToFreshNote(t, { ...rule, commentHeaderTemplates: { freshNote: '[{{timestamp}}] {{author}}' } }, { created: 'soon' });
  assert.equal(missingTime, '<strong>[] Ann</strong><br/><p>hello</p>');
  const byDefault = await jiraToFreshNote(t, rule);
  assert.equal(byDefault, '<strong>[Jira | Ann]:</strong><br/><p>hello</p>');
});

test('Jira -> Freshworks note header escapes the template and the author, and never expands placeholders inside values', async t => {
  const html = await jiraToFreshNote(t, { ...rule, commentHeaderTemplates: { freshNote: '<i>{{author}}</i> & co' } },
    { author: { displayName: '<b>{{summary}} {{jiraKey}}</b>' } });
  assert.equal(html, '<strong>&lt;i&gt;&lt;b&gt;{{summary}} {{jiraKey}}&lt;/b&gt;&lt;/i&gt; &amp; co</strong><br/><p>hello</p>');
});

test('Freshworks -> Jira comment header follows the rule template, false writes no header paragraph, and values stay literal', async t => {
  const conv = { body: '<p>hi</p>', from_email: 'a@b.c', created_at: '2024-03-05T23:59:30Z' };
  const custom = await freshToJira(t, conv, { ...rule, technicalSignaturesEnabled: false,
    commentHeaderTemplates: { jiraComment: 'FS #{{freshId}} / {{jiraKey}} / {{author}} / {{timestamp}}' } });
  assert.deepEqual(custom.content[0], { type: 'paragraph', content: [{ type: 'text', text: 'FS #1 / P-1 / a@b.c / 2024-03-05 23:59 UTC', marks: [{ type: 'strong' }] }] });
  assert.equal(adfToText(custom), 'FS #1 / P-1 / a@b.c / 2024-03-05 23:59 UTC\nhi');
  const none = await freshToJira(t, conv, { ...rule, technicalSignaturesEnabled: false, commentHeaderTemplates: { jiraComment: false } });
  assert.deepEqual(none.content, [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }]);
  const literal = await freshToJira(t, { ...conv, from_email: '<b>{{summary}}</b>' }, { ...rule, commentHeaderTemplates: { jiraComment: '{{author}} said' } });
  assert.equal(authorOf(literal), '<b>{{summary}}</b> said');
  assert.match(literal.content.at(-1).content[0].text, /^\[###jira-sync-hub:/);
});

test('a changed header template does not edit existing copies: an unchanged source is not rewritten', async t => {
  const { db, engine } = engineFixture(t);
  const comment = { id: 'c', author: { displayName: 'Ann' }, body: doc({ type: 'paragraph', content: [text('hello')] }), properties: [{ key: 'sd.public.comment', value: { internal: false } }] };
  const conv = { id: 7, private: false, from_email: 'a@b.c', body: '<p>hi</p>' };
  const rows: Record<string, any> = { c: { id: 1, contentHash: jiraCommentHash(comment), freshNoteId: 1 }, 7: { id: 2, contentHash: freshNoteHash(conv), jiraCommentId: 'j' } };
  db.getSyncedComment = (_link: string, jiraId?: string, freshId?: number) => rows[jiraId ?? String(freshId)];
  const write = async () => { throw new Error('existing copy rewritten'); };
  const config = { ...rule, commentHeaderTemplates: { freshNote: 'New {{author}}', jiraComment: false } };
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', { getComments: async () => [comment] } as any,
    { getConversations: write, addNote: write, updateNote: write } as any, config);
  await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', { getComments: write, addComment: write, updateComment: write } as any,
    { getConversations: async () => [conv] } as any, config);
});
