import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/** JFSHD-114, Project Pitfalls §56: what a rule does with the copy of a comment that was deleted (`onCommentDelete`). */

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: {}, headers: {} } });

/** Stateful fake providers over a real in-memory database. */
function fixture(t: TestContext, over: Record<string, unknown> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncInlineImages: false, onCommentDelete: 'MARK_DELETED', ...over };
  Object.assign(rule, saveConnectedIntegration(db, rule));
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  /** `deletions`: the comment deletions in the history of the issue, `deletedAt` when they happened, `oldDeletions` the ones of 2020. `hidden`: comments the sync account may not see. */
  const state = { comments: [] as any[], conversations: [] as any[], hiddenFromList: new Set<string>(), hidden: new Set<string>(), deletions: 0, deletedAt: Infinity, oldDeletions: 0, jiraError: null as any, freshError: null as any };
  /** Every accepted remote write, in order. */
  const writes: any[] = [];
  const listed = (items: any[]) => items.filter(item => !state.hiddenFromList.has(String(item.id)) && !state.hidden.has(String(item.id)));
  const find = (items: any[], id: unknown) => { const item = items.find(entry => String(entry.id) === String(id)); if (!item) throw httpError(404); return item; };
  let seq = 0;
  const jira: any = {
    getComments: async () => structuredClone(listed(state.comments)),
    getComment: async (_key: string, id: string) => { if (state.jiraError) throw state.jiraError; return structuredClone(state.comments.find(item => item.id === id && !state.hidden.has(id)) ?? null); },
    countDeletedComments: async (_key: string, since: Date) => (since.getTime() <= state.deletedAt ? state.deletions : 0) + (since.getTime() < Date.parse('2021-01-01') ? state.oldDeletions : 0),
    addComment: async (_key: string, body: any, internal: boolean) => {
      const made = { id: `j${++seq}`, body, author: { accountId: 'jira-bot' }, properties: [{ key: 'sd.public.comment', value: { internal } }] };
      state.comments.push(made); writes.push({ add: made.id }); return made;
    },
    updateComment: async (_key: string, id: string, body: any) => { if (state.jiraError) throw state.jiraError; if (state.hidden.has(id)) throw httpError(404); find(state.comments, id).body = body; writes.push({ jira: id, text: adfToText(body) }); }
  };
  const fresh: any = {
    getConversations: async () => structuredClone(listed(state.conversations)),
    getUserDisplayName: async () => 'Agent',
    addNote: async (_id: number, body: string, isPrivate: boolean) => {
      const made = { id: 500 + ++seq, body, body_text: adfToText(textToAdf(body)), private: isPrivate, user_id: 77, attachments: [] };
      state.conversations.push(made); writes.push({ add: made.id }); return made;
    },
    updateNote: async (id: number, body: string) => { if (state.freshError) throw state.freshError; Object.assign(find(state.conversations, id), { body, body_text: adfToText(textToAdf(body)) }); writes.push({ fresh: id, body }); }
  };
  const engine: any = new SyncEngine(db);
  const rows = () => (db as any).db.prepare('SELECT jira_comment_id AS jira, fresh_note_id AS fresh, source FROM synced_comments ORDER BY id').all() as any[];
  const logs = () => (db as any).db.prepare("SELECT status, message FROM sync_logs WHERE message LIKE '%was deleted%' OR status = 'FAILED' ORDER BY rowid").all() as any[];
  return { db, rule, state, writes, rows, logs,
    toFresh: () => engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, rule),
    toJira: () => engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, rule),
    /** Deletes a comment; Jira records it in the history of the issue. */
    deleteComment: (id: string) => { state.deletions++; return state.comments.splice(state.comments.findIndex(item => item.id === id), 1); },
    deleteNote: (id: number) => state.conversations.splice(state.conversations.findIndex(item => item.id === id), 1) };
}

const humanJira = (id: string, text: string, internal = false) =>
  ({ id, body: textToAdf(text), author: { accountId: 'human', displayName: 'Human' }, properties: [{ key: 'sd.public.comment', value: { internal } }] });
const humanNote = (id: number, text: string, isPrivate = false) => ({ id, body: `<p>${text}</p>`, body_text: text, private: isPrivate, user_id: 5, attachments: [] });

/** One comment of each side copied to the other, nothing pending. */
async function copied(f: ReturnType<typeof fixture>, isPrivate = false) {
  f.state.comments.push(humanJira('10', 'from Jira', isPrivate));
  f.state.conversations.push(humanNote(20, 'from Fresh', isPrivate));
  await f.toFresh(); await f.toJira(); await f.toFresh(); await f.toJira();
  const [note, comment] = f.writes.map(write => write.add);
  assert.equal(f.writes.length, 2);
  f.writes.length = 0;
  return { note: note as number, comment: comment as string };
}

test('a deleted Jira comment: its note says so once, stays as private as it was and never flows back', async t => {
  for (const isPrivate of [false, true]) {
    await t.test(isPrivate ? 'internal' : 'public', async t => {
      const f = fixture(t);
      const { note } = await copied(f, isPrivate);
      f.deleteComment('10');
      await f.toFresh();
      assert.equal(f.writes.length, 1);
      assert.equal(f.writes[0].fresh, note);
      assert.match(f.writes[0].body, /^\[Original comment deleted\]<br\/><br\/>\[###jira-sync-hub:effect\|COMMENT_DELETED\|/);
      assert.doesNotMatch(f.writes[0].body, /from Jira|Human/, 'neither text nor author is left');
      assert.equal(f.state.conversations.find(item => item.id === note).private, isPrivate);
      assert.deepEqual(f.logs(), [{ status: 'SUCCESS', message: `Jira comment 10 was deleted; its copy, Freshworks note ${note}, now says so` }]);
      await f.toFresh(); await f.toJira(); await f.toFresh();
      assert.equal(f.writes.length, 1);
    });
  }
});

test('a deleted Freshworks note: its Jira comment says so once and never flows back', async t => {
  const f = fixture(t);
  const { comment } = await copied(f, true);
  f.deleteNote(20);
  await f.toJira();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].jira, comment);
  assert.match(f.writes[0].text, /^\[Original comment deleted\]\s+\[###jira-sync-hub:effect\|COMMENT_DELETED\|/);
  await f.toJira(); await f.toFresh(); await f.toJira();
  assert.equal(f.writes.length, 1);
});

test('default: the copy of a deleted comment stays', async t => {
  const f = fixture(t, { onCommentDelete: undefined });
  await copied(f);
  f.deleteComment('10'); f.deleteNote(20);
  await f.toFresh(); await f.toJira();
  assert.deepEqual(f.writes, []);
});

test('deleting a copy never touches the original', async t => {
  const f = fixture(t);
  const { note, comment } = await copied(f);
  f.deleteNote(note); f.deleteComment(comment);
  await f.toFresh(); await f.toJira(); await f.toFresh(); await f.toJira();
  assert.deepEqual(f.writes, []);
  assert.equal(adfToText(f.state.comments[0].body), 'from Jira');
  assert.equal(f.state.conversations[0].body_text, 'from Fresh');
});

test('a comment that is only missing from the listing is not deleted', async t => {
  const f = fixture(t);
  await copied(f);
  f.state.hiddenFromList.add('10');
  f.state.deletions = 1;
  await f.toFresh();
  // Freshworks is asked by a second listing: a page boundary moved during the first one.
  let lists = 0;
  const seen = f.state.hiddenFromList;
  f.state.hiddenFromList = { has: (id: string) => id === '20' && lists++ === 0 } as any;
  await f.toJira();
  f.state.hiddenFromList = seen;
  assert.equal(lists, 2, 'listed again before anything is written');
  assert.deepEqual(f.writes, []);
});

test('an unclear answer fails the pass and writes nothing; the next pass marks the copy', async t => {
  const f = fixture(t);
  await copied(f);
  f.deleteComment('10');
  f.state.jiraError = httpError(503);
  await assert.rejects(f.toFresh(), /503/);
  assert.deepEqual(f.writes, []);
  f.state.jiraError = null;
  f.state.freshError = httpError(503);
  await assert.rejects(f.toFresh(), /503/);
  f.state.freshError = null;
  await f.toFresh();
  assert.equal(f.writes.length, 1);
});

test('deleted on both sides: settled without a write or an entry', async t => {
  const f = fixture(t);
  const { note } = await copied(f);
  f.deleteComment('10'); f.deleteNote(note);
  await f.toFresh(); await f.toFresh();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.logs(), []);
  assert.equal(f.rows()[0].jira, null, 'the row forgot the original');
});

test('a visibility the rule no longer syncs keeps its copies', async t => {
  const f = fixture(t);
  await copied(f, true);
  f.rule.syncInternalNotes = false;
  f.deleteComment('10'); f.deleteNote(20);
  await f.toFresh(); await f.toJira();
  assert.deepEqual(f.writes, []);
  f.rule.syncInternalNotes = true;
  await f.toFresh(); await f.toJira();
  assert.equal(f.writes.length, 2);
});

test('a comment the account may no longer see keeps its copy, with one entry; a real deletion beside it changes nothing', async t => {
  const f = fixture(t);
  for (const id of ['1', '2', '3']) f.state.comments.push(humanJira(id, `text ${id}`, true));
  await f.toFresh();
  f.writes.length = 0;
  for (const id of ['1', '2']) f.state.hidden.add(id);
  await f.toFresh(); await f.toFresh();
  assert.deepEqual(f.writes, []);
  assert.equal((f.db as any).db.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE message LIKE '%no longer visible%'").get().n, 2);
  // One deletion for three missing comments: nobody knows which one it was.
  f.deleteComment('3');
  await f.toFresh();
  assert.deepEqual(f.writes, []);
  f.state.hidden.clear();
  await f.toFresh();
  assert.equal(f.writes.length, 1, 'visible again, the deleted one is the only one missing');
  assert.equal(f.state.conversations.filter(note => /text [12]/.test(note.body)).length, 2);
  // That deletion is settled: it does not stand for the next comment that is hidden.
  f.state.hidden.add('1');
  await f.toFresh();
  assert.equal(f.writes.length, 1);
});

test('a comment deleted while its copy was being delivered counts as deleted', async t => {
  const f = fixture(t);
  const { note } = await copied(f);
  f.deleteComment('10');
  f.state.deletedAt = Date.now() - 2 * 60_000; // the row was recorded after the deletion
  await f.toFresh();
  assert.deepEqual(f.writes.map(write => write.fresh), [note]);
});

test('a deletion from before the pair had comments does not stand for a hidden one, on either side of the copy', async t => {
  const f = fixture(t);
  const { comment } = await copied(f, true);
  f.state.oldDeletions = 5;
  f.state.hidden.add('10'); f.state.hidden.add(comment);
  f.deleteNote(20);
  await f.toFresh(); await f.toJira(); await f.toFresh();
  assert.equal(f.writes.length, 0);
  f.state.hidden.clear();
  await f.toFresh(); await f.toJira();
  assert.deepEqual(f.writes.map(write => write.jira), [comment], 'only the copy of the deleted note');
});

test('a row from before the upgrade is marked only when the copy carries our marker of that comment', async t => {
  const forget = (f: ReturnType<typeof fixture>) => (f.db as any).db.exec('UPDATE synced_comments SET source = NULL');
  await t.test('original deleted', async t => {
    const f = fixture(t);
    await copied(f);
    forget(f);
    f.deleteComment('10'); f.deleteNote(20);
    await f.toFresh(); await f.toJira(); await f.toFresh();
    assert.equal(f.writes.length, 2);
  });
  await t.test('copy deleted: the original stays, and is not looked at again', async t => {
    const f = fixture(t);
    const { note, comment } = await copied(f);
    forget(f);
    f.deleteNote(note); f.deleteComment(comment);
    await f.toFresh(); await f.toJira(); await f.toFresh(); await f.toJira();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.rows().map(row => row.source), ['UNKNOWN', 'UNKNOWN']);
    assert.equal(f.state.conversations[0].body_text, 'from Fresh');
  });
  await t.test('copy deleted while the original is missing from the listing: the original stays', async t => {
    const f = fixture(t);
    const { comment } = await copied(f);
    forget(f);
    f.deleteComment(comment);
    f.state.hiddenFromList.add('20');
    await f.toFresh();
    f.state.hiddenFromList.clear();
    await f.toFresh(); await f.toJira();
    assert.deepEqual(f.writes, []);
    assert.equal(f.state.conversations.find(note => note.id === 20).body_text, 'from Fresh');
  });
  await t.test('markerless copy of a comment that was only hidden, and is deleted later: the original stays', async t => {
    const f = fixture(t, { technicalSignaturesEnabled: false });
    const { note } = await copied(f);
    forget(f);
    f.state.hidden.add('10'); f.state.deletions = 1; // another comment of the issue was deleted
    await f.toFresh();
    f.state.hidden.clear();
    f.deleteNote(note);
    await f.toJira(); await f.toFresh(); await f.toJira();
    assert.deepEqual(f.writes, []);
    assert.equal(adfToText(f.state.comments.find(item => item.id === '10').body), 'from Jira');
  });
  await t.test('markerless copy of an earlier sync account', async t => {
    const f = fixture(t, { technicalSignaturesEnabled: false, commentHeaderTemplates: { freshNote: false, jiraComment: false } });
    const { comment } = await copied(f);
    forget(f);
    f.rule.technicalSignaturesEnabled = true;
    f.state.comments.find(item => item.id === comment).author = { accountId: 'old-bot' };
    await f.toFresh(); await f.toJira();
    f.deleteComment(comment);
    await f.toFresh(); await f.toJira();
    assert.deepEqual(f.writes, [], 'the note a person wrote is not taken for a copy');
  });
});

test('without technical signatures the copy gets no marker, and an old row is left alone', async t => {
  const f = fixture(t, { technicalSignaturesEnabled: false });
  const { note } = await copied(f);
  f.deleteComment('10');
  await f.toFresh();
  assert.deepEqual(f.writes, [{ fresh: note, body: '[Original comment deleted]' }]);
  await f.toJira(); await f.toFresh();
  assert.equal(f.writes.length, 1);
  (f.db as any).db.exec('UPDATE synced_comments SET source = NULL');
  f.deleteNote(20);
  await f.toJira(); await f.toJira();
  assert.equal(f.writes.length, 1);
});

test('a Jira copy that is hidden when its original is deleted says so once it is visible again', async t => {
  for (const known of [true, false]) {
    await t.test(known ? 'side recorded' : 'row from before the upgrade', async t => {
      const f = fixture(t);
      const { comment } = await copied(f, true);
      if (!known) (f.db as any).db.exec('UPDATE synced_comments SET source = NULL');
      f.state.hidden.add(comment);
      f.deleteNote(20);
      await f.toJira(); await f.toJira();
      assert.equal(f.writes.length, 0);
      assert.deepEqual(f.logs().map(log => log.status), known ? ['SKIPPED'] : [], 'one entry for all passes, none while the side is unknown');
      f.state.hidden.clear();
      await f.toJira(); await f.toJira(); await f.toFresh();
      assert.deepEqual(f.writes.map(write => write.jira), [comment]);
      assert.match(f.writes[0].text, /^\[Original comment deleted\]/);
    });
  }
});

test('a settled comment takes its unfinished deliveries along, and only its own', async t => {
  const f = fixture(t);
  await copied(f);
  for (const [kind, id] of [['COMMENT_JIRA_TO_FRESH', '10'], ['COMMENT_INLINE_JIRA_TO_FRESH', '10:77'], ['COMMENT_INLINE_JIRA_TO_FRESH', '100:77'], ['COMMENT_FRESH_TO_JIRA', '10']]) {
    f.db.beginSideEffectIntent(JSON.stringify([kind, 'i', 'pair', id]), { kind, integrationId: 'i', linkId: 'pair', sourceId: id, marker: `${kind}${id}` } as any);
  }
  f.deleteComment('10');
  await f.toFresh();
  assert.equal(f.writes.length, 1);
  assert.deepEqual((f.db as any).db.prepare('SELECT kind, source_id AS id FROM side_effect_intents ORDER BY rowid').all().map((row: any) => `${row.kind} ${row.id}`),
    ['COMMENT_INLINE_JIRA_TO_FRESH 100:77', 'COMMENT_FRESH_TO_JIRA 10']);
});

test('a comment that becomes visible again is delivered as a new note', async t => {
  const f = fixture(t);
  await copied(f);
  const [comment] = f.deleteComment('10');
  await f.toFresh();
  f.state.comments.push(comment);
  await f.toFresh(); await f.toFresh();
  assert.deepEqual(f.writes.map(write => Object.keys(write)[0]), ['fresh', 'add']);
  assert.match(f.state.conversations.at(-1).body, /from Jira/);
});
