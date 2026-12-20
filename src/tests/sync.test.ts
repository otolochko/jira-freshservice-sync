import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { calculateChecksum } from '../services/sync/linkSnapshots.js';
import { mapCustomFieldsFreshToJira } from '../services/sync/fieldMappers.js';
import { matchesTriggerFilters } from '../services/sync/triggerFilters.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { adfToHtml, descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';

function creationIntentFixture() {
  let intent: any;
  return {
    getCreationIntent: () => intent,
    beginCreationIntent: (direction: string, sourceId: string, integrationId: string) => (intent = { direction, sourceId, integrationId, marker: `syncintent${'a'.repeat(32)}`, createdAt: new Date().toISOString() }),
    setCreationIntentResult: (_direction: string, _sourceId: string, result: any) => { intent.remoteResult = result; },
    setCreationIntentRejected: (_direction: string, _sourceId: string, rejected: boolean) => { intent.rejected = rejected; }
  };
}

function descriptionLoopFixture(fieldMappings: any[] = []) {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const initialTime = tick();
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings, syncInlineImages: false };
  const issue: any = { key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject', description: descriptionToAdf('<p>body</p>'), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: initialTime } };
  const ticket: any = { id: 1, subject: 'subject', description: '<div>body</div>', description_text: 'body', status: 2, priority: 2, responder_id: null, updated_at: initialTime };
  let link: any = { id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {
    jiraSnapshot: { summary: 'subject', description: '<p>body</p>', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {}, updatedAt: initialTime },
    freshSnapshot: { summary: 'subject', description: '<div>body</div>', status: 2, priority: 2, assignee: null, customFields: {}, updatedAt: initialTime }
  } };
  const writes = { jira: 0, fresh: 0 };
  const logs: any[] = [];
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), getIntegration: () => rule,
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => structuredClone(link), getSyncLinkByFreshId: () => structuredClone(link),
    saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: (entry: any) => logs.push(entry) };
  const jira: any = {
    getIssue: async () => structuredClone(issue),
    transitionIssueToStatus: async (_: string, status: string) => {
      writes.jira++;
      issue.fields.status.name = status;
      issue.fields.updated = tick();
      return true;
    },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: string, fields: any, description?: string) => {
      assert.equal(Object.keys(fields).length, 0);
      assert.notEqual(description, undefined);
      writes.jira++;
      issue.fields.description = descriptionToAdf(description!);
      issue.fields.updated = tick();
    }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_: number, payload: any) => {
      assert.deepEqual(Object.keys(payload), ['description']);
      writes.fresh++;
      // Model provider HTML normalization without changing what the user sees.
      ticket.description = payload.description.replace(/<(\/?)(p|strong|em)>/g, (_: string, slash: string, tag: string) => `<${slash}${({ p: 'div', strong: 'b', em: 'i' } as any)[tag]}>`);
      ticket.updated_at = tick();
    }
  };
  // Construct a new engine for every poll: protection must survive a process restart.
  const poll = async (direction: 'jira' | 'fresh') => {
    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh });
    if (direction === 'jira') await engine.handleJiraEvent({ issue: structuredClone(issue) });
    else await engine.handleFreshEvent({ ticket: structuredClone(ticket) });
  };
  return { issue, ticket, tick, writes, logs, poll };
}

for (const source of ['jira', 'fresh'] as const) {
  test(`${source} formatting edits synchronize once and do not echo over repeated bidirectional polls`, async () => {
    const f = descriptionLoopFixture([{ jiraField: 'summary', freshField: 'subject' }, { jiraField: 'description', freshField: 'description' }]);
    if (source === 'fresh') {
      f.ticket.description = '<div><b><i>body</i></b></div>';
      f.ticket.updated_at = f.tick();
    } else {
      f.issue.fields.description = descriptionToAdf('<p><strong><em>body</em></strong></p>');
      f.issue.fields.updated = f.tick();
    }
    await f.poll(source);
    for (let i = 0; i < 6; i++) {
      await f.poll('jira');
      await f.poll('fresh');
    }
    assert.deepEqual(f.writes, source === 'fresh' ? { jira: 1, fresh: 0 } : { jira: 0, fresh: 1 });
    const success = f.logs.filter(log => log.status === 'SUCCESS');
    assert.equal(success.length, 1);
    assert.deepEqual(success[0].payload, { remoteWrite: true, updatedFields: ['description'] });
    assert.match(adfToHtml(f.issue.fields.description), /<(strong|em)>/);
    // Removing formatting is a real edit and must not be hidden by echo protection.
    if (source === 'fresh') {
      f.ticket.description = '<div>body</div>';
      f.ticket.updated_at = f.tick();
    } else {
      f.issue.fields.description = descriptionToAdf('<p>body</p>');
      f.issue.fields.updated = f.tick();
    }
    await f.poll(source);
    for (let i = 0; i < 3; i++) { await f.poll('jira'); await f.poll('fresh'); }
    assert.deepEqual(f.writes, source === 'fresh' ? { jira: 2, fresh: 0 } : { jira: 0, fresh: 2 });
  });
}

test('equal current target descriptions are not rewritten even with old source snapshots', async () => {
  const f = descriptionLoopFixture();
  f.issue.fields.description = descriptionToAdf('<p><strong>same</strong></p>');
  f.ticket.description = '<div><b>same</b></div>';
  f.issue.fields.updated = f.ticket.updated_at = f.tick();
  await f.poll('jira');
  await f.poll('fresh');
  assert.deepEqual(f.writes, { jira: 0, fresh: 0 });
  assert.equal(f.logs.length, 2);
  for (const log of f.logs) {
    assert.equal(log.status, 'SKIPPED');
    assert.deepEqual(log.payload, { remoteWrite: false, updatedFields: [] });
    assert.doesNotMatch(log.message, /^Updated /);
  }
});

test('mapped descriptions ignore Freshworks link attributes and Jira local IDs in checksums', async () => {
  const f = descriptionLoopFixture([{ jiraField: 'summary', freshField: 'subject' }, { jiraField: 'description', freshField: 'description' }]);
  f.ticket.description = '<p><a href="https://example.com/docs" rel="noreferrer">docs</a></p>';
  f.issue.fields.description = descriptionToAdf('<p><a href="https://example.com/docs">docs</a></p>');
  f.issue.fields.updated = f.ticket.updated_at = f.tick();
  await f.poll('jira');
  await f.poll('fresh');
  const logCount = f.logs.length;
  f.ticket.description = f.ticket.description.replace('noreferrer', 'noreferrer noopener');
  f.issue.fields.description.content[0].attrs = { localId: 'new-editor-node-id' };
  f.issue.fields.updated = f.ticket.updated_at = f.tick();
  await f.poll('jira');
  await f.poll('fresh');
  assert.deepEqual(f.writes, { jira: 0, fresh: 0 });
  assert.equal(f.logs.length, logCount, 'equivalent mapped descriptions should hit the unchanged checksum path');
});

test('a Jira status transition is logged as a real update without an empty issue PUT', async () => {
  const f = descriptionLoopFixture();
  f.ticket.status = 3;
  f.ticket.updated_at = f.tick();
  await f.poll('fresh');
  assert.deepEqual(f.writes, { jira: 1, fresh: 0 });
  assert.equal(f.logs[0].status, 'SUCCESS');
  assert.deepEqual(f.logs[0].payload, { remoteWrite: true, updatedFields: ['status'] });
});

test('lossy image conversion is recorded as our own Jira write and does not erase source images', async () => {
  const f = descriptionLoopFixture();
  f.ticket.description = '<div>body<img src="https://example.com/image.png?token=old"></div>';
  f.ticket.updated_at = f.tick();
  await f.poll('fresh');
  for (let i = 0; i < 4; i++) { await f.poll('jira'); await f.poll('fresh'); }
  f.ticket.description = f.ticket.description.replace('token=old', 'token=new');
  f.ticket.updated_at = f.tick();
  await f.poll('fresh');
  assert.deepEqual(f.writes, { jira: 1, fresh: 0 });
  assert.match(f.ticket.description, /<img/);
});

test('formatting-only Freshworks description changes update Jira with or without a mapping', async () => {
  for (const fieldMappings of [[], [{ jiraField: 'description', freshField: 'description' }]]) {
    const updates: any[] = [];
    const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', fieldMappings };
    const snapshot = { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} };
    const link: any = { id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: { freshSnapshot: snapshot } };
    const db: any = { getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), getSyncLinkByFreshId: () => link, getIntegration: () => rule, saveSyncLink: () => {}, addLog: () => {} };
    const engine: any = new SyncEngine(db);
    link.freshChecksum = calculateChecksum({ subject: 'subject', desc: snapshot.description, status: 2, priority: 2, assignee: null, customFields: {} });
    engine.getClients = () => ({ freshClient: {}, jiraClient: { getIssue: async () => ({ fields: { description: descriptionToAdf('<p>body</p>') } }), validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }), updateIssue: async (...args: any[]) => updates.push(args) } });
    await engine.handleFreshEvent({ ticket: { id: 1, subject: 'subject', description: '<p><strong>body</strong></p>', description_text: 'body', status: 2, priority: 2, responder_id: null } });
    assert.equal(updates[0][2], '<p><strong>body</strong></p>');
    assert.equal(link.metadata.freshSnapshot.description, '<p><strong>body</strong></p>');
  }
});

test('Freshworks description mapping falls back to text and respects update controls', () => {
  const rule: any = { fieldMappings: [{ jiraField: 'description', freshField: 'description' }] };
  assert.equal(mapCustomFieldsFreshToJira(rule, { description_text: 'text only' }).description, 'text only');
  rule.fieldMappings[0].syncOnUpdate = false;
  assert.equal(mapCustomFieldsFreshToJira(rule, { description: '<p>disabled</p>' }).description, undefined);
});

test('Freshworks issue creation prefers HTML and inline-image follow-up retains formatting', async () => {
  const creates: any[] = [];
  const updates: any[] = [];
  const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', fieldMappings: [], pairingCommentEnabled: false };
  const db: any = { ...creationIntentFixture(), getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), getSyncLinkByFreshId: () => null, isRecordIgnored: () => false, getAllIntegrations: () => [rule], saveSyncLink: () => {}, addLog: () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ freshClient: {}, jiraClient: {
    createIssue: async (params: any) => { creates.push(params); return { id: '1', key: 'P-1' }; },
    transitionIssueToStatus: async () => true,
    updateIssue: async (...args: any[]) => updates.push(args)
  } });
  engine.inlineImageService.processFreshHtmlImagesForJira = async (html: string) => {
    assert.match(html, /<strong>body<\/strong>/);
    return { downloadedCount: 1, transformedHtml: '<p><strong>body</strong> [Image: attached]</p>', transformedText: '<p><strong>body</strong> !attached!</p>', omitted: [] };
  };
  await engine.handleFreshEvent({ ticket: { id: 1, subject: 'subject', description: '<p><strong>body</strong><img src="https://example.invalid/image"></p>', description_text: 'body', status: 2, priority: 2, responder_id: null } });
  assert.match(creates[0].description, /<strong>body<\/strong>/);
  assert.equal(updates[0][2], '<p><strong>body</strong> [Image: attached]</p>');
});

function fixture(createStatus = 429) {
  const events: string[] = [];
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', fieldMappings: [] };
  const issue = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, summary: 'test' } };
  let link: any = null;
  const db: any = {
    ...creationIntentFixture(),
    getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}),
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getIntegration: () => rule, isRecordIgnored: () => false, getAllIntegrations: () => [rule],
    addLog: (entry: any) => events.push(entry.status),
    claimNextJob: () => ({ id: 1, type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: issue.key }, attempts: 0, maxAttempts: 3 }),
    completeJob: () => events.push('COMPLETED'), failJob: () => events.push('RETRY'),
    postponeJob: (_id: unknown, _at: unknown, _reason: unknown, kind: string) => events.push(`POSTPONED:${kind}`)
  };
  const alerts: any = { sendFailureAlert: async () => { events.push('ALERT'); } };
  const engine: any = new SyncEngine(db, alerts);
  engine.getClients = () => ({ jiraClient: { getIssue: async () => issue }, freshClient: {
    createTicket: async () => { const e: any = new Error(createStatus === 429 ? 'rate limited' : 'unavailable'); e.response = { status: createStatus }; throw e; }
  } });
  return { events, rule, issue, engine, worker: new QueueWorker(db, engine, alerts), setLink: (value: any) => { link = value; } };
}

test('transient sync errors reach the queue for retry', async () => {
  const f = fixture(503);
  await (f.worker as any).processNext();
  assert.deepEqual(f.events, ['FAILED', 'ALERT', 'RETRY']);
});

test('JFSHD-210 a rate limit inside a run reaches the queue as a deferral, with no FAILED entry or alert', async () => {
  const f = fixture(429);
  await (f.worker as any).processNext();
  assert.deepEqual(f.events, ['POSTPONED:RATE_LIMIT']);
});

test('linked issues respect disabled integration, direction and explicit scope', async () => {
  const f = fixture();
  f.setLink({ integrationId: 'i' });
  f.rule.enabled = false;
  assert.equal(await f.engine.handleJiraEvent({ issue: f.issue }), false);
  f.rule.enabled = true;
  f.rule.direction = 'FRESH_TO_JIRA';
  assert.equal(await f.engine.handleJiraEvent({ issue: f.issue }), false);
  f.rule.direction = 'BIDIRECTIONAL';
  assert.equal(await f.engine.handleJiraEvent({ issue: f.issue, integrationId: 'different' }), false);
  assert.deepEqual(f.events, []);
});

test('manual sync fetches the full Jira issue', async () => {
  const f = fixture();
  await assert.rejects(f.engine.handleJiraEvent({ triggerSource: 'MANUAL', issue: { key: 'P-1' } }), /rate limited/);
});

test('partial Jira events load the full issue', async () => {
  const f = fixture();
  await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1' } }), /rate limited/);
});

const fullFields = { project: { key: 'P' }, summary: 'test', status: { name: 'Open' }, priority: { name: 'Medium' }, description: null, assignee: null };

test('a creation event without the Jira issue id loads it before the remote create', async () => {
  const f = fixture();
  let fetches = 0;
  const clients = f.engine.getClients();
  f.engine.getClients = () => ({ ...clients, jiraClient: { getIssue: async () => { fetches++; return f.issue; } } });
  // The event carries every field, so only the missing id makes the handler read the issue.
  await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: fullFields } }), /rate limited/);
  assert.equal(fetches, 1);
});

test('a Jira issue without an id is rejected before the Freshworks ticket is created', async () => {
  const f = fixture();
  let creates = 0;
  f.engine.getClients = () => ({ jiraClient: { getIssue: async () => ({ key: 'P-1', fields: fullFields }) }, freshClient: { createTicket: async () => { creates++; } } });
  await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1', fields: fullFields } }), /has no id; the Freshworks ticket was not created/);
  assert.equal(creates, 0);
});

test('a Jira issue returned without fields is rejected', async () => {
  const f = fixture();
  f.engine.getClients = () => ({ jiraClient: { getIssue: async () => ({ id: '1', key: 'P-1' }) }, freshClient: {} });
  await assert.rejects(f.engine.handleJiraEvent({ issue: { key: 'P-1' } }), /Jira issue P-1 has no fields/);
});

test('a Freshworks event without a ticket is ignored, also when a bare ticket is passed in its place', async () => {
  const f = fixture();
  // The fixture's Freshworks client cannot read tickets, so any attempt to process these would throw.
  assert.equal(await f.engine.handleFreshEvent({}), false);
  assert.equal(await f.engine.handleFreshEvent({ id: 5, subject: 'bare ticket' } as any), false);
  assert.deepEqual(f.events, []);
});

test('linked directions share a lock and contention requests retry', async () => {
  const f = fixture();
  f.setLink({ id: 'pair', integrationId: 'i' });
  f.engine.activeLocks.add('link:pair');
  await assert.rejects(f.engine.handleJiraEvent({ issue: f.issue }), /Sync already in progress/);
});

test('unknown Jira comment visibility is private and comment HTML is escaped', async t => {
  const notes: any[] = [];
  const db: any = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.getJiraConnectionConfig = () => ({}); db.isCommentSynced = () => false; db.getSyncedComment = () => undefined; db.recordSyncedComment = () => {};
  const engine: any = new SyncEngine(db, {} as any);
  const jira: any = { getComments: async () => [{ id: 'c', author: { displayName: '<script>' }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '<img src=x>' }] }] } }] };
  const fresh: any = { getConversations: async () => [], addNote: async (...args: any[]) => { notes.push(args); return { id: 1 }; } };
  await engine.syncJiraCommentsToFresh('P-1', 1, 'pair', jira, fresh, { id: 'i', syncComments: true, syncInternalNotes: true });
  assert.equal(notes[0][2], true);
  assert.match(notes[0][1], /&lt;script&gt;/);
  assert.match(notes[0][1], /&lt;img src=x&gt;/);
});

test('Freshworks assignee-only changes are not skipped by the checksum', async () => {
  const updates: any[] = [];
  const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', fieldMappings: [], userSync: { userMappings: [{ freshUserId: 2, jiraAccountId: 'new-user' }] } };
  const link: any = { id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: { freshSnapshot: { summary: 'subject', description: 'body', status: 2, priority: 2, assignee: 1, customFields: {} } } };
  const db: any = { getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), getSyncLinkByFreshId: () => link, getIntegration: () => rule, saveSyncLink: () => {}, addLog: () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  link.freshChecksum = calculateChecksum({ subject: 'subject', desc: 'body', status: 2, priority: 2, assignee: 1, customFields: {} });
  engine.getClients = () => ({ freshClient: {}, jiraClient: { validateFieldsAgainstEditMeta: async (_: any, fields: any) => ({ validFields: fields, droppedFields: [] }), updateIssue: async (_: any, fields: any) => updates.push(fields) } });
  await engine.handleFreshEvent({ ticket: { id: 1, subject: 'subject', description: 'body', status: 2, priority: 2, responder_id: 2 } });
  assert.deepEqual(updates[0].assignee, { accountId: 'new-user' });
});

test('LAST_WINS skips older field updates but still transfers comments', async () => {
  let comments = 0;
  let updates = 0;
  const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], syncComments: true };
  const link: any = { id: 'pair', integrationId: 'i', freshTicketId: 1, jiraIssueKey: 'P-1', metadata: {} };
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getIntegration: () => rule, addLog: () => {} };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.syncJiraCommentsToFresh = async () => { comments++; };
  engine.getClients = () => ({ jiraClient: {}, freshClient: { getTicket: async () => ({ updated_at: '2025-02-01T00:00:00Z' }), updateTicket: async () => { updates++; } } });
  await engine.handleJiraEvent({ issue: { key: 'P-1', fields: { project: { key: 'P' }, summary: 'old', description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' }, updated: '2025-01-01T00:00:00Z' } } });
  assert.equal(updates, 0);
  assert.equal(comments, 1);
});

test('LAST_WINS does not write fields when freshness is unknown', async () => {
  let updates = 0;
  const logs: any[] = [];
  const rule: any = { id: 'i', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] };
  const link: any = { id: 'pair', integrationId: 'i', freshTicketId: 1, jiraIssueKey: 'P-1', metadata: {} };
  const db: any = { getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getIntegration: () => rule, addLog: (log: any) => logs.push(log) };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: {}, freshClient: { getTicket: async () => ({}), updateTicket: async () => { updates++; } } });
  const result = await engine.handleJiraEvent({ issue: { key: 'P-1', fields: { project: { key: 'P' }, summary: 'test', description: null, assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' } } } });
  assert.equal(result, false);
  assert.equal(updates, 0);
  assert.match(logs[0].message, /timestamp is missing or invalid/);
});

test('scoped trigger filters: ALL filters apply to both new and synced, newItems only to unlinked, synced only to linked', () => {

  const jiraRule: any = {
    triggerFilters: {
      jiraFilters: {
        all: [{ field: 'labels', operator: 'CONTAINS', value: 'freshservice-integration' }],
        newItems: [{ field: 'status', operator: 'EQUALS', value: 'Open' }],
        synced: []
      }
    }
  };

  const freshRule: any = {
    triggerFilters: {
      freshFilters: {
        all: [],
        newItems: [
          { field: 'status', operator: 'CONTAINS', value: 'Pending Third-Party' },
          { field: 'thirdparty_vendor', operator: 'CONTAINS', value: 'Acme Vendor' }
        ],
        synced: [
          { field: 'thirdparty_vendor', operator: 'CONTAINS', value: 'Acme Vendor' }
        ]
      }
    }
  };

  // 1. Jira: unlinked issue without label -> fail
  const jiraUnlinkedNoLabel = { fields: { labels: ['backend', 'bug'], status: { name: 'Open' } } };
  assert.equal(matchesTriggerFilters(jiraUnlinkedNoLabel, jiraRule.triggerFilters.jiraFilters, jiraRule, false), false);

  // 2. Jira: unlinked issue with label and status Open -> pass
  const jiraUnlinkedWithLabel = { fields: { labels: ['freshservice-integration'], status: { name: 'Open' } } };
  assert.equal(matchesTriggerFilters(jiraUnlinkedWithLabel, jiraRule.triggerFilters.jiraFilters, jiraRule, false), true);

  // 3. Jira: linked issue with label and status In Progress -> pass (newItems status Open ignored on linked)
  const jiraLinkedInProgress = { fields: { labels: ['freshservice-integration'], status: { name: 'In Progress' } } };
  assert.equal(matchesTriggerFilters(jiraLinkedInProgress, jiraRule.triggerFilters.jiraFilters, jiraRule, true), true);

  // 4. Jira: linked issue with label removed -> fail (all filter still enforced)
  const jiraLinkedNoLabel = { fields: { labels: ['backend'], status: { name: 'In Progress' } } };
  assert.equal(matchesTriggerFilters(jiraLinkedNoLabel, jiraRule.triggerFilters.jiraFilters, jiraRule, true), false);

  // 5. Freshworks: unlinked ticket without Pending Third-Party -> fail
  const freshUnlinkedOpen = { status: 2, custom_fields: { thirdparty_vendor: 'Acme Vendor' } };
  assert.equal(matchesTriggerFilters(freshUnlinkedOpen, freshRule.triggerFilters.freshFilters, freshRule, false), false);

  // 6. Freshworks: unlinked ticket with Pending Third-Party and correct vendor -> pass
  const freshUnlinkedPending = { status: 'Pending Third-Party', custom_fields: { thirdparty_vendor: 'Acme Vendor' } };
  assert.equal(matchesTriggerFilters(freshUnlinkedPending, freshRule.triggerFilters.freshFilters, freshRule, false), true);

  // 7. Freshworks: linked ticket updated to Resolved with same vendor -> pass (newItems status not required on synced)
  const freshLinkedResolved = { status: 4, custom_fields: { thirdparty_vendor: 'Acme Vendor' } };
  assert.equal(matchesTriggerFilters(freshLinkedResolved, freshRule.triggerFilters.freshFilters, freshRule, true), true);

  // 8. Freshworks: linked ticket with vendor changed to Other -> fail (synced filter requires vendor)
  const freshLinkedOtherVendor = { status: 4, custom_fields: { thirdparty_vendor: 'Other Vendor' } };
  assert.equal(matchesTriggerFilters(freshLinkedOtherVendor, freshRule.triggerFilters.freshFilters, freshRule, true), false);
});

test('Freshservice ticket type check is case-insensitive on updates', async () => {
  const rule: any = {
    id: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
    fieldMappings: [{ jiraField: 'customfield_type', freshField: 'type', direction: 'JIRA_TO_FRESH' }],
    syncInlineImages: false
  };
  const link: any = {
    id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1,
    metadata: { jiraSnapshot: { summary: 'S', description: '', status: 'Open', priority: 'Medium', customFields: { customfield_type: 'Service Request' } } }
  };
  const updates: any[] = [];
  const db: any = {
    getJiraConnectionConfig: () => ({}),
    getFreshConnectionConfig: () => ({ platform: 'freshservice' }),
    rekeyMovedJiraIssue: () => null,
    getSyncLinkByJiraKey: () => link,
    getIntegration: () => rule,
    saveSyncLink: () => {},
    addLog: () => {}
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    jiraClient: {},
    freshClient: {
      getTicket: async () => ({ id: 1, type: 'Incident', subject: 'S', description: '', status: 2, priority: 2 }),
      updateTicket: async (_: number, payload: any) => { updates.push(payload); return { id: 1, ...payload }; }
    }
  });

  await engine.handleJiraEvent({
    issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, customfield_type: 'incident' } }
  });
  assert.deepEqual(updates, []);
});

test('a mapped type change fails the update on Freshservice and is written on Freshdesk (JFSHD-204)', async () => {
  const run = async (platform: 'freshservice' | 'freshdesk') => {
    const rule: any = {
      id: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'JIRA_TO_FRESH', conflictResolution: 'JIRA_WINS',
      fieldMappings: [{ jiraField: 'customfield_type', freshField: 'type', direction: 'JIRA_TO_FRESH' }],
      syncInlineImages: false
    };
    const link: any = {
      id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1,
      metadata: { jiraSnapshot: { summary: 'S', description: '', status: 'Open', priority: 'Medium', customFields: { customfield_type: 'Incident' } } }
    };
    const updates: any[] = [];
    const db: any = {
      getJiraConnectionConfig: () => ({}),
      getFreshConnectionConfig: () => ({ platform }),
      rekeyMovedJiraIssue: () => null,
      getSyncLinkByJiraKey: () => link,
      getIntegration: () => rule,
      saveSyncLink: () => {},
      addLog: () => {}
    };
    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({
      jiraClient: {},
      freshClient: {
        getTicket: async () => ({ id: 1, type: 'Incident', subject: 'S', description: '', status: 2, priority: 2 }),
        updateTicket: async (_: number, payload: any) => { updates.push(payload); return { id: 1, ...payload }; }
      }
    });
    const outcome = await engine.handleJiraEvent({
      issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, customfield_type: 'Problem' } }
    }).then(() => undefined, (error: Error) => error.message);
    return { updates, outcome };
  };
  assert.deepEqual(await run('freshservice'), { updates: [], outcome: 'Freshservice ticket type cannot be changed by a field mapping; verify the target record type' });
  const desk = await run('freshdesk');
  assert.equal(desk.outcome, undefined);
  assert.equal(desk.updates.length, 1);
  assert.equal(desk.updates[0].type, 'Problem');
});

test('conflict suppression diagnostic uses integration.conflictResolution and failure alerts use event.triggerSource', async () => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const diagnostics: any[] = [];
    const alerts: any[] = [];
    const rule: any = {
      id: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
      conflictResolution: direction === 'JIRA_TO_FRESH' ? 'FRESH_WINS' : 'JIRA_WINS',
      fieldMappings: [], syncInlineImages: false
    };
    const link: any = { id: 'pair', integrationId: 'i', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {} };
    const db: any = {
      getJiraConnectionConfig: () => ({}),
      getFreshConnectionConfig: () => ({}),
      rekeyMovedJiraIssue: () => null,
      getSyncLinkByJiraKey: () => link,
      getSyncLinkByFreshId: () => link,
      getIntegration: () => rule,
      saveSyncLink: () => {},
      addLog: () => {}
    };
    const engine: any = new SyncEngine(db, { sendFailureAlert: async (a: any) => { alerts.push(a); } } as any);
    engine.getClients = () => ({
      jiraClient: {
        getIssue: async () => ({ id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null } }),
        validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
        updateIssue: async () => { throw new Error('jira boom'); }
      },
      freshClient: {
        getTicket: async () => ({ id: 1, subject: 'S', description: '', status: 2, priority: 2, responder_id: null }),
        updateTicket: async () => { throw new Error('fresh boom'); }
      }
    });

    if (direction === 'JIRA_TO_FRESH') {
      await engine.handleJiraEvent({
        triggerSource: 'POLLING',
        onDiagnostic: (d: any) => diagnostics.push(d),
        issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null } }
      });
      assert.match(diagnostics[0].reason, /\(FRESH_WINS\)$/);
      await assert.rejects(engine.handleJiraEvent({
        triggerSource: 'MANUAL',
        issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Edited', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null } }
      }));
    } else {
      await engine.handleFreshEvent({
        triggerSource: 'POLLING',
        onDiagnostic: (d: any) => diagnostics.push(d),
        ticket: { id: 1, subject: 'S', description: '', status: 2, priority: 2, responder_id: null }
      });
      assert.match(diagnostics[0].reason, /\(JIRA_WINS\)$/);
      await assert.rejects(engine.handleFreshEvent({
        triggerSource: 'MANUAL',
        ticket: { id: 1, subject: 'Edited', description: '', status: 2, priority: 2, responder_id: null }
      }));
    }
    assert.equal(alerts[0].triggerSource, 'MANUAL');
    // The event names no rule: the alert is routed by the rule of the pair's link (JFSHD-130).
    assert.equal(alerts[0].integrationId, 'i');
  }
});

test('MIGRATION partial objects re-fetch full ticket/subtasks before syncing', async (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: any = {
    id: 'i', name: 'mig', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: 'FRESH_WINS', fieldMappings: [], statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    subtaskSync: { enabled: true },
    syncComments: false, syncAttachments: true, syncInternalNotes: false, syncInlineImages: false
  };
  const ids = saveConnectedIntegration(db, rule);
  db.saveSyncLink({
    id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      jiraSnapshot: { summary: 'S', description: '', status: 'Open', priority: 'Medium', customFields: {} },
      freshSnapshot: { summary: 'S', description: '', status: 2, priority: 2, assignee: null, customFields: {} }
    }
  });
  let ticketReads = 0;
  let issueReads = 0;
  const freshTasks: any[] = [];
  const jiraUploads: any[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({
    ...ids,
    jiraClient: {
      getIssue: async (key: string) => {
        if (key === 'P-1') {
          issueReads++;
          return {
            id: '1', key: 'P-1',
            fields: {
              project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null,
              status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, attachment: [],
              subtasks: [{ key: 'P-2', fields: { summary: 'Sub', description: null, status: { name: 'Open' } } }]
            }
          };
        }
        return { key, fields: { summary: 'Sub', description: null, status: { name: 'Open' } } };
      },
      validateFieldsAgainstEditMeta: async (_k: string, f: any) => ({ validFields: f, droppedFields: [] }),
      updateIssue: async () => {},
      addAttachment: async (_k: string, filename: string) => { jiraUploads.push(filename); return [{ id: 'ja-1', filename }]; }
    },
    freshClient: {
      getTicket: async () => {
        ticketReads++;
        return {
          id: 1, subject: 'S', description: '', status: 2, priority: 2, responder_id: null,
          attachments: [{ id: 91, name: 'spec.txt', size: 3, attachment_url: 'https://fresh.invalid/91' }],
          tags: ['t1']
        };
      },
      getConversations: async () => [],
      downloadAttachment: async () => Buffer.from('abc'),
      getTasks: async () => freshTasks,
      createTask: async (_id: number, payload: any) => { const task = { id: 55, ...payload }; freshTasks.push(task); return task; }
    }
  });

  // Freshworks list/filter item has core fields but omits attachments/tags -> MIGRATION re-fetches via getTicket.
  await engine.handleFreshEvent({
    triggerSource: 'MIGRATION',
    integrationId: 'i',
    ticket: { id: 1, subject: 'S', description: '', status: 2, priority: 2, responder_id: null }
  });
  assert.equal(ticketReads, 1);
  assert.equal(jiraUploads.length, 1);
  assert.match(jiraUploads[0], /^spec\.sync-[a-f0-9]{24}\.txt$/);

  // Jira migration search issue has core fields but omits subtasks -> MIGRATION re-fetches via getIssue.
  db.saveIntegration({ ...rule, ...ids, syncAttachments: false });
  issueReads = 0;
  await engine.handleJiraEvent({
    triggerSource: 'MIGRATION',
    integrationId: 'i',
    issue: {
      id: '1', key: 'P-1',
      fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null }
    }
  });
  assert.equal(issueReads, 1);
  assert.equal(freshTasks.length, 1);
});
