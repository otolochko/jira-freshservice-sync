import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import { inlineImageRegistry } from '../services/sync/attachmentSync.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { textToAdf } from '../services/jira/adfHelper.js';
import { deliverSideEffect, recoveryAttachmentFilename, runSideEffects, sideEffectKey, throwSideEffectFailures } from '../services/sync/sideEffectRecovery.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { saveConnectedIntegration } from './helpers/connections.js';

const identity = { kind: 'COMMENT_JIRA_TO_FRESH', integrationId: 'i', linkId: 'pair', sourceId: '101', marker: '[###jira-sync-hub:test|101]' };
const httpError = (status: number, headers: Record<string, string> = {}) => Object.assign(new Error(`Provider rejected ${status}`), { response: { status, headers } });
const pending = (db: AppDatabase) => ((db as any).db.prepare('SELECT COUNT(*) n FROM side_effect_intents').get() as any).n;

function fixture(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = { id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    fieldMappings: [], syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false, subtaskSync: { enabled: true } };
  Object.assign(rule, saveConnectedIntegration(db, rule));
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
  db.getFreshConnectionConfig = () => ({}) as any;
  db.getJiraConnectionConfig = () => ({}) as any;
  const jiraComments: any[] = [];
  const conversations: any[] = [];
  const jiraAttachments: any[] = [];
  const freshTasks: any[] = [];
  const jiraTasks: any[] = [];
  const calls = { notes: 0, comments: 0, freshAttachments: 0, jiraAttachments: 0, freshTasks: 0, jiraTasks: 0 };
  const jira: any = {
    getComments: async () => jiraComments,
    getIssue: async (key: string) => key === 'P-1' ? { fields: { attachment: jiraAttachments, subtasks: jiraTasks } }
      : jiraTasks.find(task => task.key === key),
    addComment: async (_key: string, body: any) => { calls.comments++; const comment = { id: `c${calls.comments}`, body: typeof body === 'string' ? textToAdf(body) : body }; jiraComments.push(comment); return comment; },
    addAttachment: async (_key: string, filename: string) => { calls.jiraAttachments++; const file = { id: `a${calls.jiraAttachments}`, filename }; jiraAttachments.push(file); return [file]; },
    downloadAttachment: async () => Buffer.from('file'),
    createIssue: async (payload: any) => { calls.jiraTasks++; const task = { key: `P-${calls.jiraTasks + 1}`, fields: { summary: payload.summary, description: textToAdf(payload.description), status: { name: 'To Do' } } }; jiraTasks.push(task); return { key: task.key }; }
  };
  const fresh: any = {
    getConversations: async () => conversations, getTasks: async () => freshTasks,
    addNote: async (_id: number, body: string, isPrivate: boolean, files: any[] = []) => { calls.notes++; const note = { id: 100 + calls.notes, body, private: isPrivate, attachments: files.map((file, i) => ({ id: calls.notes * 1000 + i, name: file.filename })) }; conversations.push(note); return note; },
    updateNote: async (id: number, body: string) => { const note = conversations.find(item => item.id === id); assert.ok(note); note.body = body; },
    getAttachmentPageUrl: (id: number) => `https://acme.freshdesk.com/helpdesk/attachments/${id}`,
    downloadAttachment: async () => Buffer.from('file'),
    addAttachmentAsNote: async (_id: number, _name: string, _buffer: Buffer, body: string) => { calls.freshAttachments++; const note = { id: 200 + calls.freshAttachments, body }; conversations.push(note); return note; },
    createTask: async (_id: number, payload: any) => { calls.freshTasks++; const task = { id: 300 + calls.freshTasks, ...payload }; freshTasks.push(task); return task; }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  return { db, engine, rule, jira, fresh, jiraComments, conversations, jiraAttachments, freshTasks, jiraTasks, calls };
}

function failOnce(db: AppDatabase, method: 'recordSyncedComment' | 'recordSyncedAttachment' | 'saveSyncedTask' | 'setSideEffectIntentResult' | 'completeSideEffectIntent') {
  const original = (db as any)[method].bind(db);
  let fail = true;
  (db as any)[method] = (...args: any[]) => { if (fail) { fail = false; throw new Error('local ledger unavailable'); } return original(...args); };
}

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']) {
  test(`${direction} comment accepted before ledger failure is recovered without another POST`, async t => {
    const f = fixture(t);
    if (direction === 'JIRA_TO_FRESH') f.jiraComments.push({ id: '101', body: textToAdf('human'), properties: [{ key: 'sd.public.comment', value: { internal: false } }] });
    else f.conversations.push({ id: 101, body_text: 'human', private: false });
    const deliver = () => direction === 'JIRA_TO_FRESH'
      ? f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule)
      : f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule);
    failOnce(f.db, 'recordSyncedComment');
    await assert.rejects(deliver(), /local ledger unavailable/);
    assert.equal(pending(f.db), 1);
    await deliver();
    assert.equal(direction === 'JIRA_TO_FRESH' ? f.calls.notes : f.calls.comments, 1);
    assert.equal(pending(f.db), 0);
  });

  test(`${direction} attachment accepted before ledger failure is recovered without another upload`, async t => {
    const f = fixture(t);
    f.jiraAttachments.push({ id: 'source-jira', filename: 'report.pdf', size: 4, content: 'https://jira.invalid/file' });
    const ticket = { id: 1, attachments: [{ id: 101, name: 'report.pdf', size: 4, attachment_url: 'https://fresh.invalid/file' }] };
    const deliver = () => direction === 'JIRA_TO_FRESH'
      ? f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule)
      : f.engine.syncFreshAttachmentsToJira(ticket, 'P-1', 'pair', f.jira, f.fresh, f.rule);
    failOnce(f.db, 'recordSyncedAttachment');
    await assert.rejects(deliver(), /local ledger unavailable/);
    await deliver();
    assert.equal(direction === 'JIRA_TO_FRESH' ? f.calls.freshAttachments : f.calls.jiraAttachments, 1);
    assert.equal(pending(f.db), 0);
    if (direction === 'FRESH_TO_JIRA') assert.match(f.jiraAttachments[1].filename, /^report\.sync-[a-f0-9]{24}\.pdf$/);
  });

  test(`${direction} task recovery retains the original source baseline after a later source edit`, async t => {
    const f = fixture(t);
    const sub = { key: 'P-2', fields: { summary: 'Original', description: null, status: { name: 'Done' } } };
    const source = { id: 101, title: 'Original', status: 3 };
    if (direction === 'FRESH_TO_JIRA') f.freshTasks.push(source);
    const deliver = () => direction === 'JIRA_TO_FRESH'
      ? f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [sub] } }, 1, 'pair', f.fresh, f.rule, f.jira)
      : f.engine.syncFreshTasksToJira(1, 'P-1', 'pair', f.rule, f.jira, f.fresh);
    failOnce(f.db, 'saveSyncedTask');
    await assert.rejects(deliver(), /local ledger unavailable/);
    sub.fields.summary = 'Later edit'; source.title = 'Later edit';
    await deliver();
    assert.equal(direction === 'JIRA_TO_FRESH' ? f.calls.freshTasks : f.calls.jiraTasks, 1);
    const pair = f.db.getSyncedTaskByJiraKey('P-2', f.rule.jiraConnectionId)!;
    assert.equal(direction === 'JIRA_TO_FRESH' ? pair.metadata!.jiraSnapshot!.title : pair.metadata!.freshSnapshot!.title, 'Original');
    assert.equal(pending(f.db), 0);
  });
}

test('crash before recording acceptance recovers by marker after database restart; stored result excludes provider bodies', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'side-effects-'));
  const dbPath = path.join(directory, 'sync.db');
  let db = new AppDatabase(dbPath);
  let posts = 0;
  const remote: any[] = [];
  const options = () => ({ db, identity, find: async () => remote, create: async () => { posts++; const result = { id: 9, body: 'sensitive body', url: 'https://private/?token=secret' }; remote.push(result); return result; } });
  try {
    db.setSideEffectIntentResult = () => { throw new Error('crash before acceptance write'); };
    await assert.rejects(deliverSideEffect(options()), /crash/);
    db.close(); db = new AppDatabase(dbPath);
    assert.equal((await deliverSideEffect(options())).id, 9);
    assert.equal(posts, 1);
    assert.deepEqual(db.getSideEffectIntent(sideEffectKey(identity))!.remoteResult, { result: { id: 9 } });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an uncertain POST with no visible marker is never repeated, including after an empty listing', async t => {
  const f = fixture(t);
  let posts = 0;
  const options = { db: f.db, identity, find: async () => [], create: async () => { posts++; throw Object.assign(new Error('timeout of upload'), { code: 'ETIMEDOUT' }); } };
  await assert.rejects(deliverSideEffect(options), /timeout/);
  await assert.rejects(deliverSideEffect(options), /outcome unknown.*inspect provider/);
  assert.equal(posts, 1);
  assert.equal(pending(f.db), 1);
});

test('preflight lookup failure propagates and cannot authorize a POST', async t => {
  const f = fixture(t);
  let posts = 0;
  const rateLimit = httpError(429, { 'retry-after': '173' });
  await assert.rejects(deliverSideEffect({ db: f.db, identity,
    find: async () => { throw rateLimit; }, create: async () => { posts++; return {}; } }), error => error === rateLimit);
  assert.equal(posts, 0);
  assert.equal(pending(f.db), 0);
});

for (const status of [400, 401, 403, 404, 405, 413, 422, 429]) {
  test(`proven HTTP ${status} rejection permits corrected retry`, async t => {
    const f = fixture(t);
    const options = { db: f.db, identity, find: async () => [], create: async () => { throw httpError(status); } };
    await assert.rejects(deliverSideEffect(options));
    assert.equal(pending(f.db), 0);
    await deliverSideEffect({ ...options, create: async () => ({ id: 7 }) });
    assert.equal(pending(f.db), 1);
  });
}

test('one rejected Jira attachment does not block later attachments or tasks; retry uploads only failed item', async t => {
  const f = fixture(t);
  f.rule.syncComments = false; f.rule.syncInternalNotes = false;
  f.jiraAttachments.push({ id: 'bad', filename: 'bad.pdf', size: 1, content: 'x' }, { id: 'good', filename: 'good.pdf', size: 1, content: 'y' });
  const original = f.fresh.addAttachmentAsNote;
  let reject = true;
  f.fresh.addAttachmentAsNote = async (...args: any[]) => { if (args[1] === 'bad.pdf' && reject) throw httpError(422); return original(...args); };
  const parent = { fields: { subtasks: [{ key: 'P-2', fields: { summary: 'Task', description: null, status: { name: 'Done' } } }] } };
  const deliver = () => f.engine.syncJiraResources(parent, 'P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  await assert.rejects(deliver(), error => (error as any).response.status === 422);
  assert.equal(f.calls.freshAttachments, 1);
  assert.equal(f.calls.freshTasks, 1);
  reject = false;
  await deliver();
  assert.equal(f.calls.freshAttachments, 2);
  assert.equal(f.calls.freshTasks, 1);
});

test('one rejected Fresh attachment does not block later attachments or tasks', async t => {
  const f = fixture(t);
  f.rule.syncComments = false; f.rule.syncInternalNotes = false;
  f.freshTasks.push({ id: 101, title: 'Task', status: 3 });
  const original = f.jira.addAttachment;
  f.jira.addAttachment = async (...args: any[]) => { if (args[1].startsWith('bad.')) throw httpError(400); return original(...args); };
  const ticket = { id: 1, attachments: [{ id: 1, name: 'bad.pdf', attachment_url: 'x' }, { id: 2, name: 'good.pdf', attachment_url: 'y' }] };
  await assert.rejects(f.engine.syncFreshResources(ticket, 'P-1', 'pair', f.jira, f.fresh, f.rule));
  assert.equal(f.calls.jiraAttachments, 1);
  assert.equal(f.calls.jiraTasks, 1);
});

const OVER_CAP = 25 * 1024 * 1024 + 1;
const invalidSize = httpError(400);
(invalidSize as any).response.data = { description: 'Validation failed', errors: [{ field: 'attachments', message: 'Total attachment(s) size is 41 MB, it should not exceed 40 MB', code: 'invalid_size' }] };
const otherBadRequest = httpError(400);
(otherBadRequest as any).response.data = { description: 'Validation failed', errors: [{ field: 'attachments', message: 'is invalid', code: 'invalid_value' }] };

/** Standalone attachment pass of one direction: a big file and a normal file, with counters for every request. */
function attachmentPass(t: TestContext, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', bigSize = OVER_CAP) {
  const f = fixture(t);
  f.rule.syncComments = false; f.rule.syncInternalNotes = false;
  const downloads: string[] = [];
  const uploads: string[] = [];
  const toJira = direction === 'FRESH_TO_JIRA';
  const ticket = { id: 1, attachments: [{ id: 11, name: 'big.zip', size: bigSize, attachment_url: 'https://fresh.invalid/big' },
    { id: 12, name: 'ok.pdf', size: 4, attachment_url: 'https://fresh.invalid/ok' }] };
  if (!toJira) f.jiraAttachments.push({ id: 'big', filename: 'big.zip', size: bigSize, content: 'https://jira.invalid/big' },
    { id: 'ok', filename: 'ok.pdf', size: 4, content: 'https://jira.invalid/ok' });
  f.jira.downloadAttachment = async (url: string) => { downloads.push(url); return Buffer.from('file'); };
  f.fresh.downloadAttachment = async (url: string) => { downloads.push(url); return Buffer.from('file'); };
  const refuse: { error?: unknown } = {};
  const upload = (original: (...args: any[]) => Promise<any>) => async (...args: any[]) => {
    const name = String(args[1]);
    uploads.push(name);
    if (name.startsWith('big') && refuse.error) throw refuse.error;
    return original(...args);
  };
  f.jira.addAttachment = upload(f.jira.addAttachment);
  f.fresh.addAttachmentAsNote = upload(f.fresh.addAttachmentAsNote);
  const run = () => toJira ? f.engine.syncFreshAttachmentsToJira(ticket, 'P-1', 'pair', f.jira, f.fresh, f.rule)
    : f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  const logs = (status: string) => f.db.getLogs(100, 0, status).filter(log => log.action === 'SYNC_ATTACHMENTS');
  const delivered = () => toJira ? f.calls.jiraAttachments : f.calls.freshAttachments;
  return { f, run, downloads, uploads, refuse, logs, delivered, toJira, key: toJira ? 'oversize:fresh:11' : 'oversize:jira:big' };
}

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  test(`${direction} attachment over the download cap by metadata is skipped once and does not fail the pass`, async t => {
    const p = attachmentPass(t, direction);
    await p.run();
    assert.deepEqual(p.downloads, [p.toJira ? 'https://fresh.invalid/ok' : 'https://jira.invalid/ok'], 'the big file is never downloaded');
    assert.equal(p.uploads.length, 1, 'the big file is never uploaded');
    assert.equal(p.delivered(), 1, 'the normal file of the same pass is delivered');
    assert.equal(p.logs('SKIPPED').length, 1);
    assert.match(p.logs('SKIPPED')[0].message, /big\.zip.*Attachment exceeds size limit \(25 MB\)/);
    assert.equal(p.logs('FAILED').length, 0);
    assert.equal(pending(p.f.db), 0);
    assert.equal(p.f.db.isAttachmentSynced('pair', 'big.zip', OVER_CAP, p.key), true, 'one-sided ledger row');

    await p.run();
    assert.equal(p.downloads.length, 1);
    assert.equal(p.uploads.length, 1);
    assert.equal(p.logs('SKIPPED').length, 1, 'a later pass logs nothing again');
    assert.equal(p.logs('FAILED').length, 0);
  });
}

const refusals: Array<[string, 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', unknown]> = [
  ['HTTP 413', 'JIRA_TO_FRESH', httpError(413)], ['HTTP 400 invalid_size', 'JIRA_TO_FRESH', invalidSize],
  ['HTTP 413', 'FRESH_TO_JIRA', httpError(413)]
];
for (const [label, direction, error] of refusals) {
  test(`${direction} attachment refused by the provider with ${label} is skipped once, never retried and does not fail the pass`, async t => {
    const p = attachmentPass(t, direction, 1000);
    p.refuse.error = error;
    await p.run();
    assert.equal(p.uploads.filter(name => name.startsWith('big')).length, 1);
    assert.equal(p.delivered(), 1, 'the normal file of the same pass is delivered');
    assert.equal(p.logs('SKIPPED').length, 1);
    assert.match(p.logs('SKIPPED')[0].message, /big\.zip/);
    assert.equal(p.logs('FAILED').length, 0);
    assert.equal(pending(p.f.db), 0);
    assert.equal(p.f.db.isAttachmentSynced('pair', 'big.zip', 1000, p.key), true);

    await p.run();
    assert.equal(p.uploads.filter(name => name.startsWith('big')).length, 1, 'one upload attempt over two passes');
    assert.equal(p.uploads.length, 2);
    assert.equal(p.logs('SKIPPED').length, 1);
    assert.equal(p.logs('FAILED').length, 0);
  });
}

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  test(`${direction} attachment refused with HTTP 400 and another error code still fails the pass`, async t => {
    const p = attachmentPass(t, direction, 1000);
    p.refuse.error = otherBadRequest;
    await assert.rejects(p.run(), error => (error as any).response.status === 400);
    assert.equal(p.delivered(), 1, 'the normal file is still delivered');
    assert.equal(p.logs('FAILED').length, 1);
    assert.equal(p.logs('SKIPPED').length, 0);
    assert.equal(p.f.db.isAttachmentSynced('pair', 'big.zip', 1000, p.key), false);
    await assert.rejects(p.run());
    assert.equal(p.uploads.filter(name => name.startsWith('big')).length, 2, 'the next pass tries again');
  });
}

test('aggregated failures preserve 429 Retry-After and authentication classification', async () => {
  const rateLimit = httpError(429, { 'retry-after': '173' });
  await assert.rejects(runSideEffects([async () => { throw httpError(400); }, async () => { throw rateLimit; }]), error => {
    const classified = classifySyncError(error);
    assert.equal(classified.category, 'RATE_LIMIT'); assert.equal(classified.retryDelaySec, 173); return true;
  });
  await assert.rejects(runSideEffects([async () => { throw httpError(400); }, async () => { throw httpError(401); }]), error => classifySyncError(error).category === 'AUTH');
});

test('getTasks propagates provider and malformed-list failures instead of returning no tasks', async () => {
  const client = new FreshClient({ domain: 'fresh.invalid', apiKey: 'test', platform: 'freshservice' });
  (client as any).client = { get: async () => { throw httpError(503); } };
  await assert.rejects(client.getTasks(1), error => (error as any).response.status === 503);
  (client as any).client = { get: async () => ({ data: { taskz: [] } }) };
  await assert.rejects(client.getTasks(1), /Invalid Freshworks task listing/);
});

test('attachment recovery filename distinguishes identical names from separate source IDs', () => {
  assert.notEqual(recoveryAttachmentFilename('report.pdf', identity), recoveryAttachmentFilename('report.pdf', { ...identity, sourceId: '102' }));
});

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']) {
  test(`${direction} attachment download failure creates no intent and a corrected download retries safely`, async t => {
    const f = fixture(t);
    f.jiraAttachments.push({ id: 'source', filename: 'report.pdf', size: 4, content: 'https://jira.invalid/file' });
    const ticket = { attachments: [{ id: 101, name: 'report.pdf', size: 4, attachment_url: 'https://fresh.invalid/file' }] };
    const downloader = direction === 'JIRA_TO_FRESH' ? f.jira : f.fresh;
    downloader.downloadAttachment = async () => { throw Object.assign(new Error('download denied token=secret'), { status: 400 }); };
    const deliver = () => direction === 'JIRA_TO_FRESH'
      ? f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule)
      : f.engine.syncFreshAttachmentsToJira(ticket, 'P-1', 'pair', f.jira, f.fresh, f.rule);
    await assert.rejects(deliver(), /download denied/);
    assert.equal(pending(f.db), 0);
    assert.ok(f.db.getLogs().every(log => !log.error?.includes('secret')));
    downloader.downloadAttachment = async () => Buffer.from('file');
    await deliver();
    assert.equal(direction === 'JIRA_TO_FRESH' ? f.calls.freshAttachments : f.calls.jiraAttachments, 1);
  });

  test(`${direction} remotely accepted task is not echoed by opposite discovery before ledger recovery`, async t => {
    const f = fixture(t);
    const sub = { key: 'P-2', fields: { summary: 'Task', description: null, status: { name: 'Done' } } };
    if (direction === 'FRESH_TO_JIRA') f.freshTasks.push({ id: 101, title: 'Task', status: 3 });
    failOnce(f.db, 'saveSyncedTask');
    if (direction === 'JIRA_TO_FRESH') {
      await assert.rejects(f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [sub] } }, 1, 'pair', f.fresh, f.rule, f.jira));
      await f.engine.syncFreshTasksToJira(1, 'P-1', 'pair', f.rule, f.jira, f.fresh);
      assert.equal(f.calls.jiraTasks, 0);
    } else {
      await assert.rejects(f.engine.syncFreshTasksToJira(1, 'P-1', 'pair', f.rule, f.jira, f.fresh));
      await f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: f.jiraTasks.map(task => ({ key: task.key, fields: { summary: task.fields.summary, status: task.fields.status } })) } }, 1, 'pair', f.fresh, f.rule, f.jira);
      assert.equal(f.calls.freshTasks, 0);
    }
  });
}

test('upload without a returned Jira attachment ID remains uncertain, recovers its remote ID and cannot echo', async t => {
  const f = fixture(t);
  const original = f.jira.addAttachment;
  f.jira.addAttachment = async (...args: any[]) => { await original(...args); return []; };
  const ticket = { attachments: [{ id: 101, name: 'report.pdf', attachment_url: 'x' }] };
  const deliver = () => f.engine.syncFreshAttachmentsToJira(ticket, 'P-1', 'pair', f.jira, f.fresh, f.rule);
  await assert.rejects(deliver(), /Invalid remote response/);
  assert.equal(pending(f.db), 1);
  await f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  assert.equal(f.calls.freshAttachments, 0);
  await deliver();
  assert.equal(f.calls.jiraAttachments, 1);
  assert.equal(pending(f.db), 0);
  assert.ok(f.db.isAttachmentSynced('pair', '', 0, undefined, 'a1'));
});

test('a crash after ledger persistence clears the accepted intent on the next ledger skip', async t => {
  const f = fixture(t);
  f.jiraComments.push({ id: '101', body: textToAdf('human') });
  failOnce(f.db, 'completeSideEffectIntent');
  const deliver = () => f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  await assert.rejects(deliver(), /local ledger unavailable/);
  assert.equal(pending(f.db), 1);
  assert.ok(f.db.isCommentSynced('pair', '101'));
  await deliver();
  assert.equal(pending(f.db), 0);
  assert.equal(f.calls.notes, 1);
});

test('inline upload accepted before registry record failure recovers the same attachment, then clears its intent', async t => {
  const f = fixture(t);
  const service = new InlineImageService();
  failOnce(f.db, 'recordSyncedAttachment');
  const deliver = () => service.processFreshHtmlImagesForJira('<p>Image <img src="https://fresh.invalid/image"></p>',
    'P-1', f.jira, f.fresh, inlineImageRegistry(f.db, 'pair', 'i', { freshId: 1, triggerSource: 'POLLING' }));
  await assert.rejects(deliver(), /local ledger unavailable/);
  assert.equal(pending(f.db), 1);
  await f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  assert.equal(f.calls.freshAttachments, 0);
  const result = await deliver();
  assert.match(result.transformedText, /inline_image\.sync-[a-f0-9]{24}\.png/);
  assert.equal(f.calls.jiraAttachments, 1);
  assert.equal(pending(f.db), 0);
});

for (const kind of ['COMMENT_JIRA_TO_FRESH', 'COMMENT_FRESH_TO_JIRA', 'ATTACHMENT_JIRA_TO_FRESH', 'ATTACHMENT_FRESH_TO_JIRA', 'TASK_JIRA_TO_FRESH', 'TASK_FRESH_TO_JIRA']) {
  test(`${kind} engine recovers by its provider marker after acceptance persistence fails`, async t => {
    const f = fixture(t);
    const sub = { key: 'P-2', fields: { summary: 'Task', description: null, status: { name: 'Done' } } };
    let deliver: () => Promise<void>;
    let posted: () => number;
    switch (kind) {
      case 'COMMENT_JIRA_TO_FRESH':
        f.jiraComments.push({ id: '101', body: textToAdf('human') });
        deliver = () => f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule); posted = () => f.calls.notes; break;
      case 'COMMENT_FRESH_TO_JIRA':
        f.conversations.push({ id: 101, body_text: 'human', private: false });
        deliver = () => f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule); posted = () => f.calls.comments; break;
      case 'ATTACHMENT_JIRA_TO_FRESH':
        f.jiraAttachments.push({ id: '101', filename: 'a.pdf', size: 4, content: 'x' });
        deliver = () => f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule); posted = () => f.calls.freshAttachments; break;
      case 'ATTACHMENT_FRESH_TO_JIRA':
        deliver = () => f.engine.syncFreshAttachmentsToJira({ attachments: [{ id: 101, name: 'a.pdf', size: 4, attachment_url: 'x' }] }, 'P-1', 'pair', f.jira, f.fresh, f.rule); posted = () => f.calls.jiraAttachments; break;
      case 'TASK_JIRA_TO_FRESH':
        deliver = () => f.engine.syncJiraSubtasksToFresh({ fields: { subtasks: [sub] } }, 1, 'pair', f.fresh, f.rule, f.jira); posted = () => f.calls.freshTasks; break;
      default:
        f.freshTasks.push({ id: 101, title: 'Task', status: 3 });
        deliver = () => f.engine.syncFreshTasksToJira(1, 'P-1', 'pair', f.rule, f.jira, f.fresh); posted = () => f.calls.jiraTasks;
    }
    failOnce(f.db, 'setSideEffectIntentResult');
    await assert.rejects(deliver(), /local ledger unavailable/);
    assert.equal(pending(f.db), 1);
    await deliver();
    assert.equal(posted(), 1);
    assert.equal(pending(f.db), 0);
  });
}

test('human Jira comment carries its image in the same private note and logs delivery once', async t => {
  const f = fixture(t);
  f.rule.syncInlineImages = true;
  f.db.getJiraConnectionConfig = () => ({ serviceAccountId: 'shared' }) as any;
  f.jiraAttachments.push({ id: '10130', filename: 'screen.png', size: 4, content: 'https://jira.invalid/file' });
  f.jiraComments.push({ id: '10668', author: { accountId: 'human' },
    properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    body: { type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'comment with picture' }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'cloud-uuid', alt: 'screen.png', type: 'file' } }] }
    ] } });
  const posts: any[] = [];
  const addNote = f.fresh.addNote;
  f.fresh.addNote = async (...args: any[]) => { posts.push(args); return addNote(...args); };
  const deliver = () => f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule, 'MANUAL');
  await deliver();
  await f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  await deliver();
  assert.equal(posts.length, 1);
  assert.match(posts[0][1], /comment with picture/);
  assert.equal(posts[0][2], true);
  assert.deepEqual(posts[0][3], [{ filename: 'screen.png', buffer: Buffer.from('file') }]);
  assert.equal(f.calls.freshAttachments, 0);
  const logs = f.db.getLogs().filter(log => log.action === 'SYNC_COMMENTS');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].jiraKey, 'P-1');
  assert.equal(logs[0].freshId, 1);
  assert.equal(logs[0].triggerSource, 'MANUAL');
  assert.equal(logs[0].status, 'SUCCESS');
});

test('configured service accounts remain excluded from comment delivery in both directions', async t => {
  const f = fixture(t);
  f.db.getJiraConnectionConfig = () => ({ serviceAccountId: 'shared' }) as any;
  f.db.getFreshConnectionConfig = () => ({ serviceAgentId: 7 }) as any;
  f.jiraComments.push({ id: '101', author: { accountId: 'shared' }, body: textToAdf('bot comment') });
  f.conversations.push({ id: 101, user_id: 7, body_text: 'bot note', private: false });
  await f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule);
  await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  assert.equal(f.calls.comments, 0);
  assert.equal(f.calls.notes, 0);
  assert.equal(f.db.getLogs().length, 0);
});

test('comment attachment ledger failure recovers the whole note without another upload', async t => {
  const f = fixture(t);
  f.rule.syncInlineImages = true;
  f.jiraAttachments.push({ id: '42', filename: 'screen.png', size: 4, content: 'https://jira.invalid/file' });
  f.jiraComments.push({ id: '101', body: { type: 'doc', content: [
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'cloud', alt: 'screen.png' } }] }
  ] } });
  failOnce(f.db, 'recordSyncedAttachment');
  const deliver = () => f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  await assert.rejects(deliver(), /local ledger unavailable/);
  await deliver();
  assert.equal(f.calls.notes, 1);
  assert.equal(pending(f.db), 0);
  assert.ok(f.db.isAttachmentSynced('pair', 'screen.png', 4, undefined, '42'));
});

for (const flags of [
  { syncInlineImages: false },
  { syncInlineImages: true, syncOnlyPublicAttachments: true },
  { syncInlineImages: true, syncInternalNotes: false }
]) {
  test(`Jira private comment image respects transfer flags ${JSON.stringify(flags)}`, async t => {
    const f = fixture(t);
    Object.assign(f.rule, flags);
    f.jiraComments.push({ id: '101', body: { type: 'doc', content: [
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'cloud', alt: 'private.png' } }] }
    ] } });
    f.jira.downloadAttachment = async () => { assert.fail('Disallowed image must not be downloaded'); };
    const posts: any[] = [];
    f.fresh.addNote = async (...args: any[]) => { posts.push(args); return { id: 88 }; };
    await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
    assert.equal(posts.length, flags.syncInternalNotes === false ? 0 : 1);
    if (posts.length) {
      assert.equal(posts[0][2], true);
      assert.deepEqual(posts[0][3], []);
    }
  });
}

test('ambiguous Jira media filenames fail before posting a potentially incorrect attachment', async t => {
  const f = fixture(t);
  f.rule.syncInlineImages = true;
  f.jiraAttachments.push(...['41', '42'].map(id => ({ id, filename: 'screen.png', size: 4, content: 'https://jira.invalid/file' })));
  f.jiraComments.push({ id: '101', body: { type: 'doc', content: [
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'cloud', alt: 'screen.png' } }] }
  ] } });
  await assert.rejects(f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule), /unambiguously resolve/);
  assert.equal(f.calls.notes, 0);
  assert.equal(pending(f.db), 0);
});

for (const alreadyDelivered of [false, true]) {
  test(`Cloud UUID-only file comment preserves text and recovers exactly once (attachment already delivered: ${alreadyDelivered})`, async t => {
    const f = fixture(t);
    f.rule.syncInlineImages = true;
    const uuid = '12345678-1234-1234-1234-123456789abc';
    const filename = 'sync-hub-integration-test-int-2026-11-12.json';
    f.jiraAttachments.push(
      { id: '10135', filename: 'unrelated.json', size: 4, content: 'https://jira.invalid/other' },
      { id: '10136', filename, size: 4, mimeType: 'application/json', content: 'https://jira.invalid/file' }
    );
    f.jira.getAttachmentMediaId = async (id: string) => id === '10136' ? uuid : 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    f.jiraComments.push({ id: '10676', body: { type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'comment with file' }] },
      { type: 'mediaGroup', content: [{ type: 'media', attrs: { id: uuid, type: 'file', collection: '' } }] }
    ] } });
    if (alreadyDelivered) {
      f.db.recordSyncedAttachment('pair', '10136', 900, filename, 4, null);
      f.conversations.push({ id: 800, body: 'earlier private note', private: true, attachments: [{ id: 900, name: filename }] });
    }
    const posts: any[] = [];
    f.jira.downloadAttachment = async (url: string) => {
      assert.equal(alreadyDelivered, false);
      assert.equal(url, 'https://jira.invalid/file');
      return Buffer.from('file');
    };
    f.fresh.addNote = async (...args: any[]) => {
      posts.push(args);
      const note = { id: 88, body: args[1], private: args[2], attachments: args[3].map((file: any, i: number) => ({ id: 901 + i, name: file.filename })) };
      f.conversations.push(note);
      return note;
    };
    failOnce(f.db, 'recordSyncedComment');
    const deliver = () => f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
    await assert.rejects(deliver(), /local ledger unavailable/);
    await deliver();
    await deliver();
    assert.equal(posts.length, 1);
    assert.match(posts[0][1], /comment with file/);
    assert.equal(posts[0][2], true);
    assert.deepEqual(posts[0][3], alreadyDelivered ? [] : [{ filename, buffer: Buffer.from('file') }]);
    assert.ok(f.db.isCommentSynced('pair', '10676'));
    assert.ok(f.db.isAttachmentSynced('pair', filename, 4, undefined, '10136'));
    assert.equal(pending(f.db), 0);
    f.jira.downloadAttachment = async (url: string) => {
      assert.equal(url, 'https://jira.invalid/other');
      return Buffer.from('file');
    };
    await f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
    assert.equal(f.calls.freshAttachments, 1); // Only the unrelated file still needs delivery.
  });
}

test('an unresolved Cloud media UUID keeps the comment pending without uploading a different issue file', async t => {
  const f = fixture(t);
  f.rule.syncInlineImages = true;
  f.jiraAttachments.push({ id: '10136', filename: 'unrelated.json', size: 4, content: 'https://jira.invalid/file' });
  f.jira.getAttachmentMediaId = async () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  f.jiraComments.push({ id: '101', body: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'comment with file' }] },
    { type: 'mediaGroup', content: [{ type: 'media', attrs: { id: '12345678-1234-1234-1234-123456789abc', type: 'file', collection: '' } }] }
  ] } });
  await assert.rejects(f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule), /unambiguously resolve/);
  assert.equal(f.calls.notes, 0);
  assert.equal(f.db.isCommentSynced('pair', '101'), false);
});

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA', 'ATTACHMENT_JIRA_TO_FRESH'] as const) {
  function optionalFixture(t: TestContext, signatures: boolean | undefined) {
    const f = fixture(t);
    f.rule.technicalSignaturesEnabled = signatures;
    f.db.getFreshConnectionConfig = () => ({ serviceAgentId: 90 }) as any;
    f.db.getJiraConnectionConfig = () => ({ serviceAccountId: 'jira-bot' }) as any;
    if (direction === 'JIRA_TO_FRESH') f.jiraComments.push({ id: '101', body: textToAdf('Human text'), author: { accountId: 'human' }, properties: [{ key: 'sd.public.comment', value: { internal: false } }] });
    if (direction === 'FRESH_TO_JIRA') f.conversations.push({ id: 101, body_text: 'Human text', user_id: 12, private: false });
    if (direction === 'ATTACHMENT_JIRA_TO_FRESH') f.jiraAttachments.push({ id: '101', filename: 'report.pdf', size: 4, content: 'https://jira.invalid/file' });
    const deliver = () => direction === 'JIRA_TO_FRESH'
      ? f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule)
      : direction === 'FRESH_TO_JIRA'
        ? f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule)
        : f.engine.syncJiraAttachmentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
    const posted = () => direction === 'FRESH_TO_JIRA' ? f.calls.comments : direction === 'JIRA_TO_FRESH' ? f.calls.notes : f.calls.freshAttachments;
    const target = () => direction === 'FRESH_TO_JIRA' ? f.jiraComments[0] : f.conversations[f.conversations.length - 1];
    return { ...f, deliver, posted, target };
  }

  for (const signatures of [undefined, true, false]) {
    test(`${direction} renders technical signatures ${String(signatures)} and replays without echo`, async t => {
      const f = optionalFixture(t, signatures);
      let sentPrivate: boolean | undefined;
      let sentFiles: any;
      if (direction === 'JIRA_TO_FRESH') {
        const original = f.fresh.addNote;
        f.fresh.addNote = async (...args: any[]) => { sentPrivate = args[2]; sentFiles = args[3]; const result = await original(...args); result.user_id = 90; return result; };
      } else if (direction === 'FRESH_TO_JIRA') {
        const original = f.jira.addComment;
        f.jira.addComment = async (...args: any[]) => { sentPrivate = args[2]; const result = await original(...args); result.author = { accountId: 'jira-bot' }; return result; };
      } else {
        const original = f.fresh.addAttachmentAsNote;
        f.fresh.addAttachmentAsNote = async (...args: any[]) => { sentFiles = { filename: args[1], buffer: args[2] }; const result = await original(...args); result.user_id = 90; return result; };
      }
      await f.deliver();
      const body = direction === 'FRESH_TO_JIRA' ? JSON.stringify(f.target().body) : f.target().body;
      assert.equal(body.includes('[###jira-sync-hub:'), signatures !== false);
      assert.match(body, direction === 'ATTACHMENT_JIRA_TO_FRESH' ? /report.pdf/ : /Human text/);
      if (direction !== 'ATTACHMENT_JIRA_TO_FRESH') assert.equal(sentPrivate, false);
      if (direction === 'JIRA_TO_FRESH') assert.deepEqual(sentFiles, []);
      if (direction === 'ATTACHMENT_JIRA_TO_FRESH') { assert.equal(sentFiles.filename, 'report.pdf'); assert.equal(sentFiles.buffer.toString(), 'file'); }
      await f.deliver();
      if (direction === 'FRESH_TO_JIRA') await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
      else await f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule);
      assert.equal(f.posted(), 1);
      assert.equal(direction === 'FRESH_TO_JIRA' ? f.calls.notes : f.calls.comments, 0);
    });
  }

  test(`${direction} markerless delivery requires target bot before reservation and POST`, async t => {
    const f = optionalFixture(t, false);
    f.db.getFreshConnectionConfig = () => ({}) as any;
    f.db.getJiraConnectionConfig = () => ({}) as any;
    await assert.rejects(f.deliver(), /Configure (Jira serviceAccountId|Freshworks serviceAgentId).*target bot/);
    assert.equal(f.posted(), 0);
    assert.equal(pending(f.db), 0);
  });

  test(`${direction} historic marked result recovers after disabling signatures without target bot`, async t => {
    const f = optionalFixture(t, true);
    failOnce(f.db, 'setSideEffectIntentResult');
    await assert.rejects(f.deliver(), /local ledger unavailable/);
    f.rule.technicalSignaturesEnabled = false;
    f.db.getFreshConnectionConfig = () => ({}) as any;
    f.db.getJiraConnectionConfig = () => ({}) as any;
    await f.deliver();
    assert.equal(f.posted(), 1);
    assert.equal(pending(f.db), 0);
  });

  test(`${direction} markerless stored acceptance survives ledger failure and missing target bot`, async t => {
    const f = optionalFixture(t, false);
    failOnce(f.db, direction === 'ATTACHMENT_JIRA_TO_FRESH' ? 'recordSyncedAttachment' : 'recordSyncedComment');
    await assert.rejects(f.deliver(), /local ledger unavailable/);
    const key = sideEffectKey({ kind: direction === 'ATTACHMENT_JIRA_TO_FRESH' ? direction : `COMMENT_${direction}`, integrationId: 'i', linkId: 'pair', sourceId: '101' });
    const intent = f.db.getSideEffectIntent(key)!;
    assert.match(intent.marker, /\[###jira-sync-hub:/);
    assert.ok(intent.remoteResult);
    f.db.getFreshConnectionConfig = () => ({}) as any;
    f.db.getJiraConnectionConfig = () => ({}) as any;
    await f.deliver();
    assert.equal(f.posted(), 1);
    assert.equal(pending(f.db), 0);
  });

  test(`${direction} markerless crash-window echo is filtered by the configured target bot`, async t => {
    const f = optionalFixture(t, false);
    failOnce(f.db, 'setSideEffectIntentResult');
    await assert.rejects(f.deliver(), /local ledger unavailable/);
    if (direction === 'FRESH_TO_JIRA') {
      f.target().author = { accountId: 'jira-bot' };
      await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
      assert.equal(f.calls.notes, 0);
    } else {
      f.target().user_id = 90;
      await f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule);
      assert.equal(f.calls.comments, 0);
    }
    assert.equal(pending(f.db), 1);
  });

  if (direction !== 'ATTACHMENT_JIRA_TO_FRESH') {
    test(`${direction} markerless comment preserves private visibility`, async t => {
      const f = optionalFixture(t, false);
      let sentPrivate: boolean | undefined;
      if (direction === 'JIRA_TO_FRESH') {
        f.jiraComments[0].properties[0].value.internal = true;
        const original = f.fresh.addNote;
        f.fresh.addNote = async (...args: any[]) => { sentPrivate = args[2]; return original(...args); };
      } else {
        f.conversations[0].private = true;
        const original = f.jira.addComment;
        f.jira.addComment = async (...args: any[]) => { sentPrivate = args[2]; return original(...args); };
      }
      await f.deliver();
      assert.equal(sentPrivate, true);
    });
  }

  for (const failure of ['response lost', 'acceptance ledger failure']) {
    test(`${direction} markerless ${failure} stays reserved after toggling signatures`, async t => {
      const f = optionalFixture(t, false);
      if (failure === 'response lost') {
        const method = direction === 'JIRA_TO_FRESH' ? 'addNote' : direction === 'FRESH_TO_JIRA' ? 'addComment' : 'addAttachmentAsNote';
        const client = direction === 'FRESH_TO_JIRA' ? f.jira : f.fresh;
        const original = client[method];
        client[method] = async (...args: any[]) => { await original(...args); throw Object.assign(new Error('response lost'), { code: 'ETIMEDOUT' }); };
      } else failOnce(f.db, 'setSideEffectIntentResult');
      await assert.rejects(f.deliver(), failure === 'response lost' ? /response lost/ : /local ledger unavailable/);
      assert.equal(pending(f.db), 1);
      await assert.rejects(f.deliver(), /outcome unknown/);
      f.rule.technicalSignaturesEnabled = true;
      await assert.rejects(f.deliver(), /outcome unknown/);
      assert.equal(f.posted(), 1);
    });
  }
}

test('historic pairing and comment markers remain recognized with technical signatures disabled', async t => {
  const f = fixture(t);
  f.rule.technicalSignaturesEnabled = false;
  const markers = [InlineImageService.createCommentMarker('JIRA', 'i', 'pair', 'old-jira'), InlineImageService.createCommentMarker('FRESH', 'i', 'pair', 'old-fresh'), '[###jira-sync-hub:pairing|legacy]'];
  for (const [index, marker] of markers.entries()) {
    f.jiraComments.push({ id: `old-${index}`, body: textToAdf(`Human visible ${marker}`) });
    f.conversations.push({ id: index + 50, body_text: `Human visible ${marker}` });
  }
  await f.engine.syncJiraCommentsToFresh('P-1', 1, 'pair', f.jira, f.fresh, f.rule);
  await f.engine.syncFreshConversationsToJira(1, 'P-1', 'pair', f.jira, f.fresh, f.rule);
  assert.equal(f.calls.comments + f.calls.notes, 0);
});

test('an aggregated side-effect failure keeps the connection its rate limit came from', () => {
  const limited = Object.assign(httpError(429, { 'retry-after': '9' }), { connectionId: 'fresh-1' });
  assert.throws(() => throwSideEffectFailures([httpError(500), limited]),
    (err: any) => err.connectionId === 'fresh-1' && classifySyncError(err).category === 'RATE_LIMIT');
});
