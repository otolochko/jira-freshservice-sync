import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';

type Strategy = 'JIRA_WINS' | 'FRESH_WINS';

/**
 * Linked pair whose stored snapshots say: summary "old", Open/status 2, Medium/priority 2.
 * Both sides have since been edited (summary, status and priority differ from the snapshots).
 */
function fixture(t: TestContext, conflictResolution: Strategy) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, { id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution, fieldMappings: [], syncComments: true, syncInternalNotes: true, syncAttachments: false, syncInlineImages: false } as any);
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {
    jiraSnapshot: { summary: 'old', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'old', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} }
  } } as any);
  db.getJiraConnectionConfig = () => ({}) as any;
  db.getFreshConnectionConfig = () => ({}) as any;

  const freshNotes: any[] = [], freshUpdates: any[] = [], jiraUpdates: any[] = [], transitions: string[] = [], notes: any[] = [], jiraComments: any[] = [];
  const freshConversations: any[] = [];
  const freshTicket: any = { id: 1, subject: 'fresh new', description: '<p>body</p>', status: 3, priority: 3, responder_id: null };
  const jiraIssue: any = { key: 'P-1', fields: { project: { key: 'P' }, summary: 'jira new', description: null, assignee: null,
    status: { name: 'In Progress' }, priority: { name: 'High' } } };
  const jira: any = {
    getIssue: async () => structuredClone(jiraIssue),
    getComments: async () => jiraComments,
    addComment: async (_key: string, body: any, isPrivate: boolean) => { const c = { id: `c${jiraComments.length + 1}`, body: typeof body === 'string' ? textToAdf(body) : body }; jiraComments.push(c); notes.push({ body: typeof body === 'string' ? body : adfToText(body), isPrivate }); return c; },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: string, fields: any, description?: string) => { jiraUpdates.push({ fields, description }); },
    transitionIssueToStatus: async (_: string, status: string) => { transitions.push(status); return true; }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(freshTicket),
    getConversations: async () => freshConversations,
    addNote: async (_: number, body: string, isPrivate: boolean) => { freshNotes.push({ body, isPrivate }); return { id: 1 }; },
    updateTicket: async (_: number, payload: any) => { freshUpdates.push(payload); return { id: 1, ...freshTicket, ...payload }; }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  const fromJira = (triggerSource: string) => engine.handleJiraEvent({ issue: structuredClone(jiraIssue), triggerSource });
  const fromFresh = (triggerSource: string) => engine.handleFreshEvent({ ticket: structuredClone(freshTicket), triggerSource });
  return { db, fromJira, fromFresh, freshNotes, freshUpdates, jiraUpdates, transitions, notes, freshConversations, jiraComments, jiraIssue, freshTicket };
}

const humanJiraComment = (id: string) => ({ id, body: textToAdf('human comment from Jira'), author: { displayName: 'Human' },
  properties: [{ key: 'sd.public.comment', value: { internal: false } }] });
const humanFreshNote = (id: number) => ({ id, body: '<p>human note from Freshworks</p>', body_text: 'human note from Freshworks', private: false, from_email: 'human@example.invalid' });

test('JIRA_WINS: a polling Jira event writes the Jira values to Freshworks', async t => {
  const f = fixture(t, 'JIRA_WINS');
  await f.fromJira('POLLING');
  assert.equal(f.freshUpdates.length, 1);
  assert.deepEqual(f.freshUpdates[0], { subject: 'jira new', status: 3, priority: 3 });
});

test('JIRA_WINS: a polling Freshworks event writes no Jira fields', async t => {
  const f = fixture(t, 'JIRA_WINS');
  await f.fromFresh('POLLING');
  assert.deepEqual(f.jiraUpdates, []);
  assert.deepEqual(f.transitions, []);
});

test('FRESH_WINS: a polling Freshworks event writes the Freshworks values to Jira', async t => {
  const f = fixture(t, 'FRESH_WINS');
  await f.fromFresh('POLLING');
  assert.equal(f.jiraUpdates.length, 1);
  assert.deepEqual(f.jiraUpdates[0].fields, { summary: 'fresh new', priority: { name: 'High' } });
  assert.deepEqual(f.transitions, ['In Progress']);
});

test('FRESH_WINS: a polling Jira event writes no Freshworks fields', async t => {
  const f = fixture(t, 'FRESH_WINS');
  await f.fromJira('POLLING');
  assert.deepEqual(f.freshUpdates, []);
});

test('JIRA_WINS: a Freshworks note on the losing side still reaches Jira while its fields are suppressed', async t => {
  const f = fixture(t, 'JIRA_WINS');
  f.freshConversations.push(humanFreshNote(501));
  assert.equal(await f.fromFresh('POLLING'), true);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].body, /human note from Freshworks/);
  assert.deepEqual(f.jiraUpdates, []);
});

test('FRESH_WINS: a Jira comment on the losing side still reaches Freshworks while its fields are suppressed', async t => {
  const f = fixture(t, 'FRESH_WINS');
  f.jiraComments.push(humanJiraComment('601'));
  assert.equal(await f.fromJira('POLLING'), true);
  assert.equal(f.freshNotes.length, 1);
  assert.match(f.freshNotes[0].body, /human comment from Jira/);
  assert.deepEqual(f.freshUpdates, []);
});

test('JIRA_WINS: a MANUAL Freshworks event on the losing side writes its fields to Jira', async t => {
  const f = fixture(t, 'JIRA_WINS');
  await f.fromFresh('MANUAL');
  assert.equal(f.jiraUpdates.length, 1);
  assert.deepEqual(f.jiraUpdates[0].fields, { summary: 'fresh new', priority: { name: 'High' } });
  assert.deepEqual(f.transitions, ['In Progress']);
});

test('FRESH_WINS: a MANUAL Jira event on the losing side writes its fields to Freshworks', async t => {
  const f = fixture(t, 'FRESH_WINS');
  await f.fromJira('MANUAL');
  assert.equal(f.freshUpdates.length, 1);
  assert.deepEqual(f.freshUpdates[0], { subject: 'jira new', status: 3, priority: 3 });
});
