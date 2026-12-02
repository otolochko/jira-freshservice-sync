import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { isJiraCommentInternal } from '../services/sync/commentSync.js';

/** Stateful fake providers over a real in-memory database. */
function fixture(t: TestContext, signatures: boolean) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncInlineImages: false, technicalSignaturesEnabled: signatures };
  Object.assign(rule, saveConnectedIntegration(db, rule));
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  db.getJiraConnectionConfig = () => ({ serviceAccountId: 'jira-bot' }) as any;
  db.getFreshConnectionConfig = () => ({ serviceAgentId: 77 }) as any;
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
  return { db, rule, jiraComments, conversations, calls,
    toFresh: () => engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, rule),
    toJira: () => engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira, fresh, rule) };
}

const humanJira = (id: string, text: string) => ({ id, body: textToAdf(text), author: { accountId: 'human', displayName: 'Human' }, properties: [{ key: 'sd.public.comment', value: { internal: false } }] });

for (const signatures of [true, false]) {
  const label = signatures ? 'with markers' : 'without markers (bot ids)';

  test(`Jira comment edit updates the Freshworks note once, without ping-pong, ${label}`, async t => {
    const f = fixture(t, signatures);
    f.jiraComments.push(humanJira('1', 'first'));
    await f.toFresh();
    assert.equal(f.calls.freshAdds, 1);
    assert.ok(f.db.getSyncedComment('pair', '1'));
    // Unedited: nothing happens, and our note never flows back.
    await f.toJira(); await f.toFresh();
    assert.equal(f.calls.jiraAdds, 0); assert.equal(f.calls.freshUpdates.length, 0);
    f.jiraComments[0].body = textToAdf('second');
    await f.toFresh();
    assert.equal(f.calls.freshUpdates.length, 1);
    assert.equal(f.calls.freshUpdates[0].id, 501);
    assert.match(f.calls.freshUpdates[0].body, /second/);
    assert.equal(/jira-sync-hub/.test(f.calls.freshUpdates[0].body), signatures);
    await f.toJira(); await f.toFresh();
    assert.equal(f.calls.jiraUpdates.length, 0); assert.equal(f.calls.jiraAdds, 0); assert.equal(f.calls.freshUpdates.length, 1);
  });

  test(`Freshworks note edit updates the Jira comment once, without ping-pong, ${label}`, async t => {
    const f = fixture(t, signatures);
    f.conversations.push({ id: 900, body: '<p>first</p>', body_text: 'first', private: false, from_email: 'h@x.invalid', user_id: 5 });
    await f.toJira();
    assert.equal(f.calls.jiraAdds, 1);
    await f.toFresh(); await f.toJira();
    assert.equal(f.calls.freshAdds, 0); assert.equal(f.calls.jiraUpdates.length, 0);
    f.conversations[0].body = '<p><b>second</b></p>'; f.conversations[0].body_text = 'second';
    await f.toJira();
    assert.equal(f.calls.jiraUpdates.length, 1);
    assert.equal(f.calls.jiraUpdates[0].id, 'j1');
    assert.match(adfToText(f.calls.jiraUpdates[0].body), /second/);
    assert.equal(/jira-sync-hub/.test(adfToText(f.calls.jiraUpdates[0].body)), signatures);
    await f.toFresh(); await f.toJira();
    assert.equal(f.calls.freshUpdates.length, 0); assert.equal(f.calls.freshAdds, 0); assert.equal(f.calls.jiraUpdates.length, 1);
  });
}

test('edits are gated by the sync flags and a missing target (404) records the hash without recreating', async t => {
  const f = fixture(t, true);
  f.jiraComments.push(humanJira('1', 'first'));
  await f.toFresh();
  const initial = f.db.getSyncedComment('pair', '1')!;
  f.jiraComments[0].body = textToAdf('second');
  f.rule.syncComments = false;
  await f.toFresh();
  assert.equal(f.calls.freshUpdates.length, 0);
  assert.equal(f.db.getSyncedComment('pair', '1')!.contentHash, initial.contentHash);
  f.rule.syncComments = true;
  const original = f.conversations;
  const updates: number[] = [];
  let creates = 0;
  const fresh404: any = { getConversations: async () => original,
    updateNote: async (id: number) => { updates.push(id); throw Object.assign(new Error('nf'), { response: { status: 404 } }); },
    addNote: async () => { creates++; } };
  const engine: any = new SyncEngine(f.db);
  const jira: any = { getComments: async () => f.jiraComments };
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh404, f.rule);
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh404, f.rule);
  const updated = f.db.getSyncedComment('pair', '1')!;
  assert.notEqual(updated.contentHash, initial.contentHash);
  assert.equal(updated.freshNoteId, initial.freshNoteId);
  assert.deepEqual(updates, [initial.freshNoteId]);
  assert.equal(creates, 0);
  assert.equal(skipped(f).length, 1);
  assert.match(skipped(f)[0].message, /no longer exists/);
});

test('a missing Jira comment records the note edit without recreating or retrying', async t => {
  const f = fixture(t, true);
  f.conversations.push({ id: 900, body: '<p>first</p>', body_text: 'first', private: false, from_email: 'h@x.invalid', user_id: 5 });
  await f.toJira();
  const initial = f.db.getSyncedComment('pair', undefined, 900)!;
  f.conversations[0].body = '<p>second</p>'; f.conversations[0].body_text = 'second';
  const updates: string[] = [];
  let creates = 0;
  const jira404: any = { getComments: async () => f.jiraComments,
    updateComment: async (_key: string, id: string) => { updates.push(id); throw Object.assign(new Error('nf'), { response: { status: 404 } }); },
    addComment: async () => { creates++; } };
  const engine: any = new SyncEngine(f.db);
  const fresh: any = { getConversations: async () => f.conversations };
  await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira404, fresh, f.rule);
  await engine.syncFreshConversationsToJira(1, 'P-1', 'pair', jira404, fresh, f.rule);
  const updated = f.db.getSyncedComment('pair', undefined, 900)!;
  assert.notEqual(updated.contentHash, initial.contentHash);
  assert.equal(updated.jiraCommentId, initial.jiraCommentId);
  assert.deepEqual(updates, [initial.jiraCommentId]);
  assert.equal(creates, 0);
  assert.equal(skipped(f).length, 1);
  assert.match(skipped(f)[0].message, /no longer exists/);
});

test('unflagged Jira comment visibility follows the rule; restrictions and explicit flags always win', async t => {
  const unflagged = { id: 'u', body: textToAdf('x') };
  assert.equal(isJiraCommentInternal(unflagged, {} as any), true);
  assert.equal(isJiraCommentInternal(unflagged, { jiraUnflaggedCommentVisibility: 'INTERNAL' } as any), true);
  assert.equal(isJiraCommentInternal(unflagged, { jiraUnflaggedCommentVisibility: 'PUBLIC' } as any), false);
  assert.equal(isJiraCommentInternal({ ...unflagged, visibility: { type: 'role', value: 'Dev' } }, { jiraUnflaggedCommentVisibility: 'PUBLIC' } as any), true);
  const flag = (internal: boolean) => ({ ...unflagged, properties: [{ key: 'sd.public.comment', value: { internal } }] });
  assert.equal(isJiraCommentInternal(flag(true), { jiraUnflaggedCommentVisibility: 'PUBLIC' } as any), true);
  assert.equal(isJiraCommentInternal(flag(false), { jiraUnflaggedCommentVisibility: 'INTERNAL' } as any), false);

  for (const [visibility, expectPrivate] of [['PUBLIC', false], [undefined, true]] as const) {
    const f = fixture(t, true);
    f.rule.jiraUnflaggedCommentVisibility = visibility;
    f.jiraComments.push({ id: 'u', body: textToAdf('plain'), author: { accountId: 'h', displayName: 'H' } });
    await f.toFresh();
    assert.equal(f.conversations[0].private, expectPrivate);
  }
});

type Fixture = ReturnType<typeof fixture>;
const setTarget = (f: Fixture, value: number | null) => (f.db as any).db.prepare('UPDATE synced_comments SET target_private = ?').run(value);
const skipped = (f: Fixture) => (f.db as any).db.prepare("SELECT message FROM sync_logs WHERE status = 'SKIPPED'").all() as any[];

for (const [label, target, expectPut] of [['public copy', 0, false], ['private copy', 1, true], ['older row with unknown visibility', null, false]] as const) {
  test(`Jira comment tightened to internal and edited: ${label} ${expectPut ? 'is updated' : 'is not updated'}`, async t => {
    const f = fixture(t, true);
    f.jiraComments.push(humanJira('1', 'first'));
    await f.toFresh();
    assert.equal(f.db.getSyncedComment('pair', '1')!.targetPrivate, false);
    setTarget(f, target);
    f.jiraComments[0].properties = [{ key: 'sd.public.comment', value: { internal: true } }];
    f.jiraComments[0].body = textToAdf('secret edit');
    await f.toFresh(); await f.toFresh();
    assert.equal(f.calls.freshUpdates.length, expectPut ? 1 : 0);
    assert.equal(skipped(f).length, expectPut ? 0 : 1);
    if (!expectPut) assert.match(skipped(f)[0].message, /visibility tightened/);
  });

  test(`Freshworks note tightened to private and edited: ${label} ${expectPut ? 'is updated' : 'is not updated'}`, async t => {
    const f = fixture(t, true);
    f.conversations.push({ id: 900, body: '<p>first</p>', body_text: 'first', private: false, from_email: 'h@x.invalid', user_id: 5 });
    await f.toJira();
    assert.equal(f.db.getSyncedComment('pair', undefined, 900)!.targetPrivate, false);
    setTarget(f, target);
    f.conversations[0].private = true; f.conversations[0].body = '<p>secret edit</p>'; f.conversations[0].body_text = 'secret edit';
    await f.toJira(); await f.toJira();
    assert.equal(f.calls.jiraUpdates.length, expectPut ? 1 : 0);
    assert.equal(skipped(f).length, expectPut ? 0 : 1);
    if (!expectPut) assert.match(skipped(f)[0].message, /visibility tightened/);
  });
}

test('public source edit still reaches a private copy', async t => {
  const f = fixture(t, true);
  f.jiraComments.push({ ...humanJira('1', 'first'), properties: [{ key: 'sd.public.comment', value: { internal: true } }] });
  await f.toFresh();
  assert.equal(f.db.getSyncedComment('pair', '1')!.targetPrivate, true);
  f.jiraComments[0].properties = [{ key: 'sd.public.comment', value: { internal: false } }];
  f.jiraComments[0].body = textToAdf('now public');
  await f.toFresh();
  assert.equal(f.calls.freshUpdates.length, 1);
});
