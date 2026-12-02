import test, { type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { adfToText, htmlToAdf, textToAdf } from '../services/jira/adfHelper.js';

function fixture(t: TestContext) {
  const intents = new AppDatabase(':memory:');
  t.after(() => intents.close());
  const jiraComments: any[] = [];
  const freshConversations: any[] = [];
  const notes: any[] = [];
  const jiraPosts: any[] = [];
  const recorded: any[] = [];
  const jiraIds = new Set<string>();
  const freshIds = new Set<string>();
  const db: any = { addLog: () => {},
    getSideEffectIntent: intents.getSideEffectIntent.bind(intents), beginSideEffectIntent: intents.beginSideEffectIntent.bind(intents),
    setSideEffectIntentResult: intents.setSideEffectIntentResult.bind(intents), deleteUnacceptedSideEffectIntent: intents.deleteUnacceptedSideEffectIntent.bind(intents),
    completeSideEffectIntent: intents.completeSideEffectIntent.bind(intents),
    getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}),
    isCommentSynced: (_link: string, jiraId?: string, freshId?: string | number) =>
      jiraId != null ? jiraIds.has(String(jiraId)) : freshIds.has(String(freshId)),
    getSyncedComment: (_link: string, jiraId?: string, freshId?: string | number) => {
      const row = recorded.find(r => jiraId != null ? String(r.jiraId) === String(jiraId) : String(r.freshId) === String(freshId));
      return row ? { id: recorded.indexOf(row), jiraCommentId: row.jiraId, freshNoteId: row.freshId, contentHash: row.hash } : undefined;
    },
    updateSyncedCommentHash: (id: number, hash: string) => { recorded[id].hash = hash; },
    recordSyncedComment: (link: string, jiraId: string | null, freshId: string | number | null, hash: string) => {
      recorded.push({ link, jiraId, freshId, hash });
      if (jiraId != null) jiraIds.add(String(jiraId));
      if (freshId != null) freshIds.add(String(freshId));
    }
  };
  const jira = new JiraClient({ baseUrl: 'https://jira.invalid', email: 'test', apiToken: 'test' });
  // Exercise the real Jira comment serialization; omit the remote response ID.
  (jira as any).client = { post: async (_url: string, body: any) => { jiraPosts.push(body); return { data: {} }; } };
  jira.getComments = async () => jiraComments;
  const fresh: any = {
    getConversations: async () => freshConversations,
    addNote: async (_ticket: number, body: string, privateNote: boolean) => {
      notes.push({ body, private: privateNote });
      return undefined;
    }
  };
  const engine: any = new SyncEngine(db);
  const rule: any = { id: 'integration', syncComments: true, syncInternalNotes: true, syncInlineImages: false };
  return { jiraComments, freshConversations, notes, jiraPosts, recorded,
    toFresh: () => engine.syncJiraCommentsToFresh('P-1', 1, 'link', jira, fresh, rule),
    toJira: () => engine.syncFreshConversationsToJira(1, 'P-1', 'link', jira, fresh, rule) };
}

function jiraComment(id: string, text = 'Same human comment') {
  return { id, body: textToAdf(text), author: { displayName: 'Human' }, properties: [{ key: 'sd.public.comment', value: { internal: false } }] };
}

function freshConversation(id: number, text = 'Same human comment') {
  return { id, body: `<p>${text}</p>`, body_text: text, private: false, from_email: 'human@example.invalid' };
}

test('Jira comment marker survives Fresh HTML and prevents its echo with no bot or returned note ID', async (t) => {
  const f = fixture(t);
  f.jiraComments.push(jiraComment('101'));
  await f.toFresh();
  assert.equal(f.notes.length, 1);
  const marker = InlineImageService.createCommentMarker('JIRA', 'integration', 'link', '101');
  assert.ok(f.notes[0].body.includes(marker));
  assert.ok(adfToText(htmlToAdf(f.notes[0].body)).includes(marker));
  assert.equal(f.notes[0].private, false);
  assert.equal(f.recorded[0].freshId, null);
  // Fresh may return a plain-text projection without the footer; raw HTML still carries it.
  f.freshConversations.push({ id: 900, body: f.notes[0].body, body_text: 'Same human comment', private: false });
  await f.toJira();
  await f.toFresh();
  assert.equal(f.jiraPosts.length, 0);
  assert.equal(f.notes.length, 1);
});

test('Fresh conversation marker survives Jira ADF and prevents its echo with no bot or returned comment ID', async (t) => {
  const f = fixture(t);
  f.freshConversations.push(freshConversation(201));
  await f.toJira();
  assert.equal(f.jiraPosts.length, 1);
  const marker = InlineImageService.createCommentMarker('FRESH', 'integration', 'link', 201);
  assert.ok(adfToText(f.jiraPosts[0].body).includes(marker));
  assert.equal(f.recorded[0].jiraId, null);
  f.jiraComments.push({ ...jiraComment('remote-comment'), body: f.jiraPosts[0].body });
  await f.toFresh();
  await f.toJira();
  assert.equal(f.notes.length, 0);
  assert.equal(f.jiraPosts.length, 1);
});

test('identical Jira human comments remain distinct by source ID, with per-ID dedup retained', async (t) => {
  const f = fixture(t);
  f.jiraComments.push(jiraComment('101'), jiraComment('102'));
  await f.toFresh();
  await f.toFresh();
  assert.equal(f.notes.length, 2);
  assert.notEqual(f.notes[0].body, f.notes[1].body);
  assert.ok(f.notes[0].body.includes(InlineImageService.createCommentMarker('JIRA', 'integration', 'link', '101')));
  assert.ok(f.notes[1].body.includes(InlineImageService.createCommentMarker('JIRA', 'integration', 'link', '102')));
  assert.equal(f.recorded[0].hash, f.recorded[1].hash);
});

test('identical Fresh human conversations remain distinct by source ID, with per-ID dedup retained', async (t) => {
  const f = fixture(t);
  f.freshConversations.push(freshConversation(201), freshConversation(202));
  await f.toJira();
  await f.toJira();
  assert.equal(f.jiraPosts.length, 2);
  assert.notEqual(adfToText(f.jiraPosts[0].body), adfToText(f.jiraPosts[1].body));
  assert.equal(f.recorded[0].hash, f.recorded[1].hash);
});

test('marker identity is deterministic, direction-specific and safely delimited', () => {
  const marker = InlineImageService.createCommentMarker('JIRA', 'integration|other', 'link]', '101');
  assert.equal(marker, InlineImageService.createCommentMarker('JIRA', 'integration|other', 'link]', 101));
  assert.match(marker, /integration%7Cother\|link%5D\|JIRA\|101/);
  assert.notEqual(marker, InlineImageService.createCommentMarker('FRESH', 'integration|other', 'link]', '101'));
  assert.ok(InlineImageService.isPairingComment(marker));
  assert.throws(() => InlineImageService.createCommentMarker('JIRA', 'integration', 'link', ''), /source comment or conversation ID/);
});
