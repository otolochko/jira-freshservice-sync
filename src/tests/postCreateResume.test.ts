import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { adfToText, descriptionToAdf } from '../services/jira/adfHelper.js';

function fixture(opts: { conflictResolution?: string; transition: (attempt: number, status: string) => Promise<boolean>; issueStatus?: string }) {
  const intents = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: opts.conflictResolution ?? 'FRESH_WINS', fieldMappings: [] };
  const ticket: any = { id: 7, subject: 'ticket', description: '<p>body</p>', status: 2, priority: 2, responder_id: null, updated_at: '2026-01-02T00:00:00Z' };
  const ids = saveConnectedIntegration(intents, { ...rule, name: 'Rule' });
  let link: any = null;
  const logs: any[] = [], comments: any[] = [], notes: any[] = [];
  let creates = 0, attempts = 0;
  const db: any = { getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents),
    setCreationIntentResult: intents.setCreationIntentResult.bind(intents), setCreationIntentRejected: intents.setCreationIntentRejected.bind(intents),
    getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
    getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({ baseUrl: 'https://jira.invalid' }), isRecordIgnored: () => false, getAllIntegrations: () => [rule], getIntegration: () => rule,
    getSyncLinkByFreshId: () => link && structuredClone(link), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link && structuredClone(link),
    saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: (entry: any) => logs.push(entry), recordSyncedComment: () => {} };
  const jira: any = {
    createIssue: async () => { creates++; return { id: '1', key: 'P-1' }; },
    getIssue: async () => ({ fields: { description: descriptionToAdf('<p>body</p>'), status: { name: opts.issueStatus ?? 'Open' }, updated: '2026-02-01T00:00:00Z' } }),
    updateIssue: async () => {},
    transitionIssueToStatus: async (_: string, status: string) => opts.transition(++attempts, status),
    addComment: async (_k: string, body: any) => { comments.push(typeof body === 'string' ? body : adfToText(body)); return { id: `c${comments.length}` }; },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }) };
  const fresh: any = { getTicketUrl: (id: number) => `https://fresh.invalid/${id}`,
    addNote: async (_id: number, body: string) => { notes.push(body); return { id: notes.length }; }, updateTicket: async () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  return { intents, engine, logs, comments, notes, creates: () => creates, attempts: () => attempts, link: () => link,
    poll: () => engine.handleFreshEvent({ ticket: structuredClone(ticket) }) };
}

for (const conflictResolution of ['FRESH_WINS', 'LAST_WINS']) {
  test(`${conflictResolution}: transient status transition failure resumes without duplicating the issue or pairing comments`, async () => {
    const f = fixture({ conflictResolution, transition: async attempt => {
      if (attempt === 1) throw Object.assign(new Error('unavailable'), { response: { status: 503 } });
      return true;
    } });
    try {
      await assert.rejects(f.poll(), /unavailable/);
      assert.equal(f.creates(), 1);
      assert.equal(f.link().metadata.pendingPostCreate, true);

      await f.poll();
      assert.equal(f.creates(), 1);
      assert.equal(f.attempts(), 2);
      assert.equal(f.link().metadata.pendingPostCreate, undefined);
      assert.ok(f.link().metadata.jiraSnapshot);
      assert.equal(f.link().metadata.jiraSnapshot.status, 'To Do');
      assert.equal(f.comments.length, 1);
      assert.equal(f.notes.length, 1);
    } finally { f.intents.close(); }
  });
}

test('missing Jira transition does not fail creation and does not claim the unapplied status', async () => {
  const f = fixture({ transition: async () => false, issueStatus: 'Open' });
  try {
    assert.equal(await f.poll(), true);
    assert.equal(f.creates(), 1);
    assert.equal(f.comments.length, 1);
    assert.equal(f.notes.length, 1);
    assert.equal(f.link().metadata.pendingPostCreate, undefined);
    assert.ok(f.logs.some(l => l.status === 'SKIPPED' && /status transition/.test(l.message) && l.jiraKey === 'P-1' && l.freshId === 7));
    assert.equal(f.logs.some(l => l.status === 'FAILED'), false, 'a status the workflow does not allow is no failure (JFSHD-214)');
    assert.equal(f.link().metadata.jiraSnapshot.status, 'Open');
    await f.poll();
    assert.equal(f.attempts(), 1);
  } finally { f.intents.close(); }
});

test('successful creation leaves no pending post-create flag', async () => {
  const f = fixture({ transition: async () => true });
  try {
    await f.poll();
    assert.equal(f.link().metadata.pendingPostCreate, undefined);
    assert.equal(f.link().metadata.jiraSnapshot.status, 'To Do');
    assert.equal(f.attempts(), 1);
    assert.equal(f.comments.length, 1);
  } finally { f.intents.close(); }
});
