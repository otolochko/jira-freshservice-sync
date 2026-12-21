import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { currentTrace, runTraced, type FinishedTrace, type TraceMeta, type TraceSink } from '../services/trace/traceContext.js';
import { TracePass, tracePass } from '../services/trace/tracePass.js';
import type { TraceLine } from '../types/index.js';

const RUN: TraceMeta = { kind: 'RUN', runId: 'job-1' };
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];

/** Runs `fn` in a trace session that ends with `outcome` and returns the finished trace. */
async function traceOf(fn: () => Promise<void>, outcome: 'NO_CHANGE' | 'SUCCESS'): Promise<FinishedTrace> {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  await runTraced(sink, RUN, async session => { await fn(); session?.end(outcome); });
  assert.equal(traces.length, 1);
  return traces[0];
}

const passLine = (trace: FinishedTrace, label: string) => linesOf(trace).find(line => line.msg.startsWith(`${label}:`));
const messages = (trace: FinishedTrace, level?: string) => linesOf(trace).filter(line => !level || line.level === level).map(line => line.msg);
const JF = 'Comments (Jira → Freshworks)';
const FJ = 'Comments (Freshworks → Jira)';

/** Stateful fake providers over a real in-memory database, as in commentEdits.test.ts. */
function fixture(t: TestContext, options: { serviceAccountId?: string; serviceAgentId?: number } = { serviceAccountId: 'jira-bot', serviceAgentId: 77 }) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncInlineImages: false, technicalSignaturesEnabled: true };
  Object.assign(rule, saveConnectedIntegration(db, rule));
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  db.getJiraConnectionConfig = () => ({ serviceAccountId: options.serviceAccountId }) as any;
  db.getFreshConnectionConfig = () => ({ serviceAgentId: options.serviceAgentId }) as any;
  const jiraComments: any[] = [];
  const conversations: any[] = [];
  const calls = { jiraUpdates: [] as any[], freshUpdates: [] as any[], jiraAdds: 0, freshAdds: 0 };
  const jira: any = {
    getComments: async () => jiraComments,
    addComment: async (_k: string, body: any, isPrivate: boolean) => {
      calls.jiraAdds++;
      const c = { id: `j${calls.jiraAdds}`, body, author: { accountId: 'jira-bot' }, properties: [{ key: 'sd.public.comment', value: { internal: isPrivate } }] };
      jiraComments.push(c); return c;
    },
    updateComment: async (_k: string, id: string, body: any) => { calls.jiraUpdates.push({ id, body }); jiraComments.find(c => c.id === id).body = body; }
  };
  const fresh: any = {
    getConversations: async () => conversations,
    addNote: async (_t: number, body: string, isPrivate: boolean) => {
      calls.freshAdds++;
      const n = { id: 500 + calls.freshAdds, body, body_text: adfToText(textToAdf(body)), private: isPrivate, user_id: 77 };
      conversations.push(n); return n;
    },
    updateNote: async (id: number, body: string) => { calls.freshUpdates.push({ id, body }); conversations.find(c => c.id === id).body = body; }
  };
  const engine: any = new SyncEngine(db);
  return { db, rule, jira, fresh, jiraComments, conversations, calls,
    toFresh: () => engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, rule),
    toJira: () => engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, rule),
    both: async () => { await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, rule); await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, rule); } };
}
type Fixture = ReturnType<typeof fixture>;

const human = (id: string, text: string, extra: object = {}) => ({ id, body: textToAdf(text), author: { accountId: 'human', displayName: 'Human' },
  properties: [{ key: 'sd.public.comment', value: { internal: false } }], ...extra });
const humanNote = (id: number, text: string, isPrivate = false) => ({ id, body: `<p>${text}</p>`, body_text: text, private: isPrivate, from_email: 'h@x.invalid', user_id: 5 });
const dbRows = (f: Fixture, sql: string) => (f.db as any).db.prepare(sql).all() as any[];

/** A pair that has synced two Jira comments and one note, plus a bot, a marker and an internal comment that are never copied. */
async function syncedPair(t: TestContext, options?: { serviceAccountId?: string; serviceAgentId?: number }) {
  const f = fixture(t, options);
  f.rule.syncInternalNotes = false;
  f.jiraComments.push(human('h1', 'first'), human('h2', 'second'),
    human('b', 'by the bot', { author: { accountId: 'jira-bot' } }),
    human('m', 'echo [###jira-sync-hub:comment|x] of a copy'),
    human('i', 'internal', { properties: [{ key: 'sd.public.comment', value: { internal: true } }] }));
  f.conversations.push(humanNote(900, 'from the customer'));
  await f.both();
  return f;
}

test('a no-op sweep keeps one INFO line per comments pass with the counts and no per-comment INFO line', async t => {
  const f = await syncedPair(t);
  const writes = { jiraAdds: f.calls.jiraAdds, freshAdds: f.calls.freshAdds };
  const trace = await traceOf(() => f.both(), 'NO_CHANGE');
  assert.deepEqual({ jiraAdds: f.calls.jiraAdds, freshAdds: f.calls.freshAdds }, writes, 'the sweep wrote nothing');

  const info = messages(trace, 'INFO').filter(msg => !/DEBUG lines omitted/.test(msg));
  assert.equal(info.length, 2, info.join('\n'));
  assert.ok(linesOf(trace).every(line => line.level === 'INFO'), 'DEBUG lines are dropped from a no-op');

  const toFresh = passLine(trace, JF)!;
  assert.equal(toFresh.level, 'INFO');
  assert.deepEqual((toFresh.data as any).counts, {
    'already copied': 2, 'skipped (bot author)': 2, 'skipped (pairing or effect marker)': 1, 'skipped (visibility: internal notes off)': 1
  });
  assert.equal((toFresh.data as any).total, 6);
  assert.equal((toFresh.data as any).serviceAccountId, 'configured');
  assert.match(toFresh.msg, /^Comments \(Jira → Freshworks\): 2 already copied, 2 skipped \(bot author\), 1 skipped \(pairing or effect marker\), 1 skipped \(visibility: internal notes off\)$/);

  const toJira = passLine(trace, FJ)!;
  assert.deepEqual((toJira.data as any).counts, { 'already copied': 1, 'skipped (bot author)': 2 });
  assert.equal((toJira.data as any).serviceAgentId, 'configured');
});

test('50 unchanged comments produce one INFO pass line, not 50', async t => {
  const f = fixture(t);
  for (let i = 0; i < 50; i++) f.jiraComments.push(human(`c${i}`, `text ${i}`));
  await f.toFresh();
  assert.equal(f.calls.freshAdds, 50);
  const trace = await traceOf(() => f.toFresh(), 'NO_CHANGE');
  assert.equal(linesOf(trace).length, 1);
  assert.equal(linesOf(trace)[0].msg, `${JF}: 50 already copied`);
});

test('a run that writes names a bot author, a marker and a visibility skip, and the copied comment', async t => {
  const f = await syncedPair(t);
  f.jiraComments.push(human('h3', 'third'));
  const trace = await traceOf(() => f.toFresh(), 'SUCCESS');
  const debug = messages(trace, 'DEBUG');
  assert.ok(debug.includes('Jira comment b not copied: bot author (author accountId jira-bot = service account)'), debug.join('\n'));
  assert.ok(debug.some(msg => /^Jira comment m not copied: pairing or effect marker \(/.test(msg)), debug.join('\n'));
  assert.ok(debug.some(msg => /^Jira comment i not copied: visibility: internal notes off \(internal comment: sd\.public\.comment flag \(internal\); syncInternalNotes is off\)$/.test(msg)), debug.join('\n'));
  assert.ok(debug.some(msg => /^Jira comment h3: copied \(Freshworks note 5\d\d\)$/.test(msg)), debug.join('\n'));
  assert.ok(debug.includes('Jira comment h3: header from default template'));
  assert.deepEqual((passLine(trace, JF)!.data as any).counts, {
    'already copied': 2, 'skipped (bot author)': 2, 'copied': 1, 'skipped (pairing or effect marker)': 1, 'skipped (visibility: internal notes off)': 1
  });

  f.rule.syncComments = false;
  f.jiraComments.push(human('p', 'public'));
  const off = await traceOf(() => f.toFresh(), 'SUCCESS');
  assert.ok(messages(off, 'DEBUG').some(msg => /^Jira comment p not copied: visibility: comments off \(public comment: sd\.public\.comment flag \(internal=false\); syncComments is off\)$/.test(msg)));

  const fromFresh = await traceOf(async () => { f.conversations.push(humanNote(901, 'private', true)); await f.toJira(); }, 'SUCCESS');
  assert.ok(messages(fromFresh, 'DEBUG').some(msg => /^Freshworks conversation 901 not copied: visibility: internal notes off \(private note; syncInternalNotes is off\)$/.test(msg)));
  assert.ok(messages(fromFresh, 'DEBUG').some(msg => /^Freshworks conversation 501 not copied: bot author \(user_id 77 = service agent\)$/.test(msg)));
});

test('the header template source is traced: rule template, default, or none', async t => {
  const f = fixture(t);
  f.jiraComments.push(human('h1', 'one'), human('h2', 'two'), human('h3', 'three'));
  f.rule.commentHeaderTemplates = { freshNote: '[{{author}} on Jira]' };
  const withRule = await traceOf(() => f.toFresh(), 'SUCCESS');
  assert.ok(messages(withRule, 'DEBUG').includes('Jira comment h1: header from rule template'));
  const line = linesOf(withRule).find(l => l.msg === 'Jira comment h1: header from rule template')!;
  assert.equal((line.data as any).header, '[Human on Jira]');

  const g = fixture(t);
  g.rule.commentHeaderTemplates = { freshNote: false, jiraComment: false };
  g.jiraComments.push(human('h1', 'one'));
  g.conversations.push(humanNote(900, 'from the customer'));
  const none = await traceOf(() => g.both(), 'SUCCESS');
  assert.ok(messages(none, 'DEBUG').includes('Jira comment h1: header from none (commentHeaderTemplates is false)'));
  assert.ok(messages(none, 'DEBUG').includes('Freshworks conversation 900: header from none (commentHeaderTemplates is false)'));
});

test('without a configured bot id the pass says own copies are recognised only by their markers', async t => {
  const f = fixture(t, {});
  f.jiraComments.push(human('h1', 'one'));
  f.conversations.push(humanNote(900, 'two'));
  const trace = await traceOf(() => f.both(), 'NO_CHANGE');
  const toFresh = passLine(trace, JF)!;
  assert.equal((toFresh.data as any).serviceAccountId, 'not configured');
  assert.match(toFresh.msg, /own copies are recognised only by their markers/);
  const toJira = passLine(trace, FJ)!;
  assert.equal((toJira.data as any).serviceAgentId, 'not configured');
  assert.match(toJira.msg, /own copies are recognised only by their markers/);
});

test('edits, deleted targets and tightened visibility are named in both directions', async t => {
  const f = fixture(t);
  f.jiraComments.push(human('h1', 'first'));
  f.conversations.push(humanNote(900, 'customer'));
  await f.both();

  // An edit propagates, with the hashes of the old and the new text.
  f.jiraComments[0].body = textToAdf('first, edited');
  f.conversations[0].body = '<p>customer, edited</p>'; f.conversations[0].body_text = 'customer, edited';
  const edit = await traceOf(() => f.both(), 'SUCCESS');
  assert.deepEqual((passLine(edit, JF)!.data as any).counts, { 'edit propagated': 1, 'skipped (bot author)': 1 });
  const edited = linesOf(edit).find(l => /^Jira comment h1: edit propagated/.test(l.msg))!;
  assert.equal(edited.level, 'DEBUG');
  assert.notEqual((edited.data as any).previousHash, (edited.data as any).hash);
  assert.ok((passLine(edit, FJ)!.data as any).counts['edit propagated']);

  // The Freshworks note was deleted: not recreated. Every sweep that still sees a changed source finds it again: DEBUG.
  const noteId = f.db.getSyncedComment('pair', 'h1')!.freshNoteId;
  f.conversations.splice(f.conversations.findIndex(c => c.id === noteId), 1);
  f.jiraComments[0].body = textToAdf('first, edited again');
  const adds = f.calls.freshAdds;
  for (let sweep = 0; sweep < 2; sweep++) {
    const trace = await traceOf(() => f.toFresh(), 'SUCCESS');
    assert.ok(messages(trace, 'DEBUG').includes(`Jira comment h1: Freshworks note ${noteId} not found on the ticket; not recreated`));
    assert.equal((passLine(trace, JF)!.data as any).counts['target note deleted'], 1);
    assert.equal(messages(trace, 'INFO').filter(msg => msg.includes('not recreated')).length, 0);
  }
  assert.equal(f.calls.freshAdds, adds, 'nothing was recreated');

  // The note is gone on update (404): recorded once, so a no-op may explain it at INFO.
  const g = fixture(t);
  g.jiraComments.push(human('h1', 'first'));
  g.conversations.push(humanNote(900, 'customer'));
  await g.both();
  g.jiraComments[0].body = textToAdf('changed');
  g.fresh.updateNote = async () => { throw Object.assign(new Error('nf'), { response: { status: 404 } }); };
  g.conversations[0].body = '<p>customer</p>';
  const gone = await traceOf(() => g.toFresh(), 'NO_CHANGE');
  assert.match(messages(gone, 'INFO').join('\n'), /Jira comment h1: Freshworks note 501 no longer exists; not recreated, edit not propagated/);
  g.conversations[1].body = '<p>changed</p>'; g.conversations[1].body_text = 'changed';
  g.conversations[0].body_text = 'customer edited'; g.conversations[0].body = '<p>customer edited</p>';
  g.jira.updateComment = async () => { throw Object.assign(new Error('nf'), { response: { status: 404 } }); };
  const goneJira = await traceOf(() => g.toJira(), 'NO_CHANGE');
  assert.match(messages(goneJira, 'INFO').join('\n'), /Freshworks conversation 900: Jira comment j1 no longer exists; not recreated, edit not propagated/);
  assert.deepEqual((passLine(goneJira, FJ)!.data as any).counts, { 'skipped (bot author)': 1, 'target comment deleted': 1 });

  // Visibility tightened: the copy was public, the source is internal now.
  const h = fixture(t);
  h.jiraComments.push(human('h1', 'first'));
  h.conversations.push(humanNote(900, 'customer'));
  await h.both();
  h.jiraComments[0] = human('h1', 'first, secret', { properties: [{ key: 'sd.public.comment', value: { internal: true } }] });
  h.conversations[0] = { ...h.conversations[0], private: true, body: '<p>secret</p>', body_text: 'secret' };
  const tight = await traceOf(() => h.both(), 'SUCCESS');
  assert.ok(messages(tight, 'DEBUG').includes('Jira comment h1: internal now, but its Freshworks copy is public; edit not propagated'));
  assert.ok(messages(tight, 'DEBUG').includes('Freshworks conversation 900: private now, but its Jira copy is public; edit not propagated'));
  assert.equal((passLine(tight, JF)!.data as any).counts['visibility tightened'], 1);
  assert.equal((passLine(tight, FJ)!.data as any).counts['visibility tightened'], 1);
});

test('a manual link\'s seen-without-a-copy rows are counted, not delivered', async t => {
  const f = fixture(t);
  f.jiraComments.push(human('h1', 'old comment'));
  f.conversations.push(humanNote(900, 'old note'));
  f.db.recordSyncedComment('pair', 'h1', null, 'stale-hash', false);
  f.db.recordSyncedComment('pair', null, 900, 'stale-hash', false);
  const trace = await traceOf(() => f.both(), 'SUCCESS');
  assert.equal((passLine(trace, JF)!.data as any).counts['seen without a copy'], 1);
  assert.equal((passLine(trace, FJ)!.data as any).counts['seen without a copy'], 1);
  assert.equal(f.calls.freshAdds + f.calls.jiraAdds, 0);
});

/** A Jira comment with one image, the Freshworks note it is copied to, and a recorded image delivery. */
function imageFixture(t: TestContext) {
  const f = fixture(t);
  f.rule.syncInlineImages = true;
  const imageComment = (text: string) => ({ ...human('10', text), body: { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: 'uuid-1', alt: 'Shot 1.png' } }] }] } });
  f.jiraComments.push(imageComment('with image'));
  f.jira.getIssue = async () => ({ fields: { attachment: [{ id: '900', filename: 'Shot 1.png', size: 3, content: 'https://jira/att/900' }] } });
  f.jira.downloadAttachment = async () => Buffer.from('png');
  f.fresh.addNote = async (_t: number, body: string, isPrivate: boolean, files: any[]) => {
    const n = { id: 501, body, private: isPrivate, user_id: 77, attachments: files.map((file, i) => ({ id: 60 + i, name: file.filename.replace(/ /g, '_') })) };
    f.conversations.push(n); return n;
  };
  f.fresh.getAttachmentPageUrl = (id: number) => `https://acme.freshservice.com/helpdesk/attachments/${id}`;
  return f;
}

test('an image comment names the delivery, and a destination edit that recovery does not overwrite', async t => {
  const f = imageFixture(t);
  const created = await traceOf(() => f.toFresh(), 'SUCCESS');
  assert.equal((passLine(created, JF)!.data as any).counts.copied, 1);
  const copiedLine = linesOf(created).find(l => /^Jira comment 10: copied/.test(l.msg))!;
  assert.equal((copiedLine.data as any).images, 1);

  // The images are not complete and an agent edited the note: recovery leaves it alone, without a SKIPPED log.
  const row = f.db.getSyncedComment('pair', '10')!;
  f.db.setSyncedCommentInlineMediaComplete(row.id, false);
  f.conversations[0].body = '<p>an agent rewrote this</p>';
  const skippedBefore = dbRows(f, "SELECT id FROM sync_logs WHERE status = 'SKIPPED'").length;
  for (let sweep = 0; sweep < 2; sweep++) {
    const trace = await traceOf(() => f.toFresh(), 'NO_CHANGE');
    assert.deepEqual(messages(trace, 'INFO').filter(msg => !/DEBUG lines omitted/.test(msg)), [passLine(trace, JF)!.msg], 'a no-op keeps only the pass line');
    assert.match(passLine(trace, JF)!.msg, /1 target note edited/);
    const detailed = await traceOf(() => f.toFresh(), 'SUCCESS');
    assert.ok(messages(detailed, 'DEBUG').some(msg => /^Jira comment 10: Freshworks note 501 was edited after delivery; recovery does not overwrite it, so images not on it stay out \(no SKIPPED log\)$/.test(msg)));
  }
  assert.equal(dbRows(f, "SELECT id FROM sync_logs WHERE status = 'SKIPPED'").length, skippedBefore);

  // Images disabled: the acted-on comment says why they are not embedded.
  const g = imageFixture(t);
  g.rule.syncInlineImages = false;
  const off = await traceOf(() => g.toFresh(), 'SUCCESS');
  assert.ok(messages(off, 'DEBUG').includes('Jira comment 10: inline images not embedded: syncInlineImages is off'));
  const h = imageFixture(t);
  h.rule.syncOnlyPublicAttachments = true;
  h.jiraComments[0].properties = [{ key: 'sd.public.comment', value: { internal: true } }];
  const internal = await traceOf(() => h.toFresh(), 'SUCCESS');
  assert.ok(messages(internal, 'DEBUG').includes('Jira comment 10: inline images not embedded: internal comment and syncOnlyPublicAttachments is on'));
});

test('a note delivered as text first counts both visits', async t => {
  const f = imageFixture(t);
  // Freshworks refuses the note with files (HTTP 413), so the text goes alone and the image follows.
  const addNote = f.fresh.addNote;
  f.fresh.addNote = async (tid: number, body: string, isPrivate: boolean, files: any[]) => {
    if (files.length) throw Object.assign(new Error('too large'), { response: { status: 413 } });
    return addNote(tid, body, isPrivate, files);
  };
  f.fresh.updateNote = async (id: number, body: string, files: any[] = []) => {
    const note = f.conversations.find(c => c.id === id);
    note.body = body;
    if (files.length) { note.attachments = [...(note.attachments || []), ...files.map((file, i) => ({ id: 70 + i, name: file.filename.replace(/ /g, '_') }))]; return { ...note }; }
  };
  const trace = await traceOf(() => f.toFresh(), 'SUCCESS');
  const counts = (passLine(trace, JF)!.data as any).counts;
  assert.equal(counts['delivered text first, images follow'], 1);
  assert.equal(counts['images delivered after text'], 1);
  assert.equal((passLine(trace, JF)!.data as any).total, 2);
  assert.ok(messages(trace, 'DEBUG').some(msg => /^Jira comment 10: copied to Freshworks note 501 as text; 1 image\(s\) follow one by one$/.test(msg)));
});

test('a failed item is counted and the pass line is written before the failure is thrown', async t => {
  const f = fixture(t);
  f.jiraComments.push(human('h1', 'one'));
  f.fresh.addNote = async () => { throw new Error('Freshworks said no'); };
  const traces: FinishedTrace[] = [];
  await assert.rejects(runTraced({ write: trace => { traces.push(trace); } }, RUN, async () => { await f.toFresh(); }), /Freshworks said no/);
  const trace = traces[0];
  assert.deepEqual((passLine(trace, JF)!.data as any).counts, { failed: 1 });
  assert.ok(messages(trace, 'DEBUG').includes('Jira comment h1: delivery failed: Freshworks said no'));
});

test('a traced run behaves exactly like an untraced one', async t => {
  const scenario = async (traced: boolean) => {
    const f = await syncedPair(t);
    const run = async () => {
      f.jiraComments.push(human('h3', 'third'));
      f.jiraComments[0].body = textToAdf('first, edited');
      f.conversations.push(humanNote(901, 'another'));
      await f.both();
      await f.both();
    };
    if (traced) await traceOf(run, 'SUCCESS'); else await run();
    return { calls: { ...f.calls, jiraUpdates: f.calls.jiraUpdates.length, freshUpdates: f.calls.freshUpdates.length },
      comments: f.jiraComments.map(c => [c.id, adfToText(c.body)]), notes: f.conversations.map(n => [n.id, n.body]),
      synced: dbRows(f, 'SELECT jira_comment_id, fresh_note_id, content_hash, target_private FROM synced_comments ORDER BY jira_comment_id, fresh_note_id'),
      logs: dbRows(f, 'SELECT status, message FROM sync_logs ORDER BY rowid').map(row => [row.status, row.message]) };
  };
  const untraced = await scenario(false);
  const traced = await scenario(true);
  assert.deepEqual(traced, untraced);
});

test('tracePass counts items per reason, most frequent first, and writes one INFO line', async () => {
  const trace = await traceOf(async () => {
    const pass = tracePass('Things')!;
    pass.item('b');
    pass.item('a');
    pass.item('a');
    pass.item('c');
    pass.item('c');
    pass.item('c', { msg: 'detail of c', data: { id: 1 } });
    pass.item('w', { msg: 'warned', level: 'WARN' });
    pass.item('i', { msg: 'informed', level: 'INFO' });
    pass.end({ extra: 'yes' }, 'a note');
    pass.end({ extra: 'again' });
    pass.item('late');
  }, 'SUCCESS');
  const lines = linesOf(trace);
  assert.deepEqual(lines.map(l => [l.level, l.msg]), [
    ['DEBUG', 'detail of c'], ['WARN', 'warned'], ['INFO', 'informed'],
    ['INFO', 'Things: 3 c, 2 a, 1 b, 1 i, 1 w — a note']
  ]);
  assert.deepEqual(lines[3].data, { total: 8, counts: { c: 3, a: 2, b: 1, i: 1, w: 1 }, extra: 'yes' });
});

test('tracePass says none for a pass that saw nothing', async () => {
  const trace = await traceOf(async () => { tracePass('Empty')!.end(); }, 'SUCCESS');
  assert.equal(linesOf(trace)[0].msg, 'Empty: none');
  assert.equal((linesOf(trace)[0].data as any).total, 0);
});

test('tracePass is undefined without a session and never throws', async () => {
  assert.equal(currentTrace(), undefined);
  assert.equal(tracePass('x'), undefined);
  const pass = tracePass('x');
  pass?.item('anything', { msg: 'never evaluated' });
  pass?.end();
  const broken = { info() { throw new Error('info'); }, debug() { throw new Error('debug'); }, warn() { throw new Error('warn'); } } as any;
  const failing = new TracePass(broken, 'Broken');
  assert.doesNotThrow(() => {
    failing.item('a');
    failing.item('b', { msg: 'd' });
    failing.item('c', { msg: 'i', level: 'INFO' });
    failing.item('d', { msg: 'w', level: 'WARN' });
    failing.end({ x: 1 }, 'note');
  });
});
