import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { REMOTE_DELETION_DELAY_MS } from '../services/sync/remoteDeletion.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { PollingService } from '../services/polling/pollingService.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/**
 * JFSHD-114, Project Pitfalls §56: what a rule does with the surviving record of a pair whose other record was deleted.
 * Real database, SyncEngine, QueueWorker and PollingService over stateful provider fakes that count every write.
 */

const MIN = 60_000;
const DELAY = REMOTE_DELETION_DELAY_MS / MIN;
const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {}, headers } });
const CLOSE = { onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Done', freshStatus: 5 } };
const NOTE = { onRemoteDelete: 'ADD_INTERNAL_NOTE' };

function rule(over: Record<string, unknown> = {}): any {
  return { id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }], userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: true, syncInternalNotes: true, syncAttachments: false,
    syncInlineImages: false, pairingCommentEnabled: false, linkedSweep: { activeIntervalMinutes: 360, closedIntervalMinutes: 1440 }, ...over };
}

function world(t: TestContext, over: Record<string, unknown> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T10:00:00.000Z') });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const raw = (db as any).db;
  const ids = saveConnectedIntegration(db, rule(over));
  const alerts: Array<{ title: string }> = [];
  const alertService: any = { sendFailureAlert: async (a: any) => { alerts.push(a); return true; } };

  let seq = 0;
  const stamp = () => new Date(Date.now() + (++seq)).toISOString();
  const issue: any = { id: '1001', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject', description: null,
    status: { name: 'Open', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, assignee: null, labels: [], attachment: [], updated: stamp() } };
  const ticket: any = { id: 7, subject: 'subject', description: '', description_text: '', status: 2, priority: 2, responder_id: null, type: 'Incident',
    attachments: [], custom_fields: {}, updated_at: stamp() };
  const state = { jiraGone: false, freshGone: false, canBrowse: true, transitions: ['Done'] };
  const comments: any[] = [];
  const conversations: any[] = [];
  /** Every accepted remote write, in order. */
  const writes: any[] = [];
  /** Per method: what to do with its next calls (throw, or act and throw to lose the answer). */
  const hooks: Record<string, Array<(act: () => any) => any>> = {};
  const call = (name: string, gone: () => boolean, act: () => any) => async (...args: any[]) => {
    const run = () => { if (gone()) throw httpError(404); return structuredClone((act as any)(...args)); };
    const hook = hooks[name]?.shift();
    return hook ? hook(run) : run();
  };
  const jira = (name: string, act: (...args: any[]) => any) => call(name, () => state.jiraGone, act);
  const fresh = (name: string, act: (...args: any[]) => any) => call(name, () => state.freshGone, act);
  const move = (name: string) => { issue.fields.status = { name, statusCategory: { key: name === 'Done' ? 'done' : 'indeterminate' } }; issue.fields.updated = stamp(); writes.push({ jira: 'transition', name }); };
  const jiraClient: any = {
    getIssue: jira('getIssue', () => issue),
    getComments: jira('getComments', () => comments),
    addComment: jira('addComment', (_key: string, body: any, internal: boolean) => {
      const made = { id: `c${comments.length + 1}`, body, author: { accountId: 'someone' }, properties: [{ key: 'sd.public.comment', value: { internal } }] };
      comments.push(made); issue.fields.updated = stamp(); writes.push({ jira: 'comment', text: adfToText(body), internal }); return made;
    }),
    updateIssue: jira('updateIssue', (_key: string, fields: any) => { writes.push({ jira: 'update', fields }); }),
    transitionIssueToStatus: jira('transitionIssueToStatus', (_key: string, name: string) => state.transitions.includes(name) ? (move(name), true) : false),
    validateFieldsAgainstEditMeta: jira('validateFieldsAgainstEditMeta', (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] })),
    canBrowseProject: async (key: string) => { assert.equal(key, 'P'); return state.canBrowse; },
    searchIssues: async () => ({ issues: [], isLast: true })
  };
  const freshClient: any = {
    getTicket: fresh('getTicket', () => ticket),
    getConversations: fresh('getConversations', () => conversations),
    addNote: fresh('addNote', (_id: number, body: string, isPrivate: boolean) => {
      if (ticket.deleted) throw httpError(405);
      const made = { id: 500 + conversations.length, body, body_text: adfToText(textToAdf(body)), private: isPrivate, user_id: 1, attachments: [] };
      conversations.push(made); ticket.updated_at = stamp(); writes.push({ fresh: 'note', body, private: isPrivate }); return made;
    }),
    updateTicket: fresh('updateTicket', (_id: number, fields: any, options: any = {}) => {
      if (ticket.deleted) throw httpError(405);
      const { customFields, ...rest } = fields;
      Object.assign(ticket, rest, { updated_at: stamp() }); Object.assign(ticket.custom_fields, customFields);
      writes.push({ fresh: 'update', fields, bypass: options.bypassMandatory === true }); return ticket;
    }),
    getTicketUrl: (id: number) => `https://test.freshservice.com/a/tickets/${id}`,
    getUpdatedTickets: async () => []
  };

  const engine: any = new SyncEngine(db, alertService);
  engine.getClients = (id: string) => id === 'rule' ? { jiraClient, freshClient, ...ids } : null;
  const worker: any = new QueueWorker(db, engine, alertService);
  const polling = new PollingService(db, engine);

  const drain = async () => { for (let guard = 0; guard < 50 && await worker.processNext(); guard++); };
  const push = async (type: 'POLL_SYNC' | 'MANUAL_SYNC', payload: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    db.pushQueueJob({ id, type, payload: { integrationId: 'rule', ...payload }, maxAttempts: 3 });
    await drain();
    return db.getQueueJob(id)!.status;
  };
  const fromJira = (type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC') => push(type, { direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' });
  const fromFresh = (type: 'POLL_SYNC' | 'MANUAL_SYNC' = 'POLL_SYNC') => push(type, { direction: 'FRESH_TO_JIRA', freshTicketId: 7 });
  const wait = async (minutes: number) => { t.mock.timers.tick(minutes * MIN); await drain(); };
  const sweep = async (minutes = 361) => { t.mock.timers.tick(minutes * MIN); await polling.runOnce(); await drain(); };
  const deletionJobs = () => raw.prepare("SELECT status, attempts, scheduled_by, scheduled_at, last_error FROM queue_jobs WHERE type = 'REMOTE_DELETION' ORDER BY rowid").all() as any[];
  const link = () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!;
  const mark = () => link().metadata?.missingRemote ?? null;
  const logs = (like: string) => raw.prepare('SELECT status, message FROM sync_logs WHERE message LIKE ? ORDER BY rowid').all(like) as Array<{ status: string; message: string }>;
  const failures = () => (raw.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE status = 'FAILED'").get() as any).n as number;
  const save = (change: Record<string, unknown>) => db.saveIntegration({ ...db.getIntegration('rule')!, ...change } as any);

  /** Link P-1 <-> #7 with baselines, both directions run once without a write. */
  const pair = async () => {
    db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1001', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: '', metadata: {
      jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', customFields: {} },
      freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 2, assignee: null, customFields: {} } } } as any);
    assert.equal(await fromJira(), 'COMPLETED');
    assert.equal(await fromFresh(), 'COMPLETED');
    assert.deepEqual(writes, []);
  };
  /** The pair, then one record is deleted and the job that reads it marks the pair. */
  const deleted = async (side: 'jira' | 'fresh' | 'trash') => {
    await pair();
    if (side === 'jira') state.jiraGone = true; else if (side === 'fresh') state.freshGone = true; else ticket.deleted = true;
    assert.equal(await (side === 'jira' ? fromJira() : fromFresh()), 'FAILED');
    assert.ok(mark(), 'the pair is marked');
  };
  /** After the policy ran: the survivor's own changes are polled again and nothing is written, fails or alerts. */
  const quiet = async (side: 'jira' | 'fresh') => {
    const before = { writes: writes.length, failures: failures(), alerts: alerts.length };
    for (let round = 0; round < 3; round++) { assert.equal(await (side === 'jira' ? fromJira() : fromFresh()), 'COMPLETED'); await sweep(); }
    assert.deepEqual({ writes: writes.length, failures: failures(), alerts: alerts.length }, before);
  };

  return { db, raw, state, issue, ticket, comments, conversations, writes, hooks, alerts, engine, fromJira, fromFresh, wait, sweep, drain, deletionJobs, link, mark, logs, failures, save, pair, deleted, quiet };
}

test('default: a deleted record only marks the pair, whichever way it was deleted', async t => {
  for (const side of ['jira', 'fresh', 'trash'] as const) {
    await t.test(side, async t => {
      const w = world(t);
      await w.deleted(side);
      await w.sweep(); await w.sweep();
      assert.equal(w.writes.length, 0);
      assert.deepEqual(w.deletionJobs(), []);
      assert.equal(w.mark()!.policy, undefined);
      assert.equal(w.logs('%was not found%').length, 1);
    });
  }
});

test('a ticket in the trash marks the pair like a 404, and its restore clears the mark', async t => {
  const w = world(t);
  await w.deleted('trash');
  assert.match(w.mark()!.error, /ticket #7 is in the trash/);
  assert.equal(w.alerts.length, 1);
  await w.sweep();
  assert.equal(w.alerts.length, 1, 'sweeps skip the pair');
  delete w.ticket.deleted;
  assert.equal(await w.fromFresh(), 'COMPLETED');
  assert.equal(w.mark(), null);
});

test('a ticket in the trash that has no pair is read as before', async t => {
  const w = world(t);
  w.ticket.deleted = true;
  w.save({ enabled: false });
  assert.equal(await w.fromFresh(), 'COMPLETED');
});

test('ADD_INTERNAL_NOTE: one private note on the ticket of a deleted issue, after the second look only', async t => {
  const w = world(t, NOTE);
  await w.deleted('jira');
  assert.equal(w.mark()!.policy, 'PENDING');
  assert.match(w.logs('%was not found%')[0].message, /deletion policy runs in 15 minutes/);
  await w.wait(DELAY - 1);
  assert.equal(w.writes.length, 0);
  await w.wait(2);
  assert.equal(w.writes.length, 1);
  assert.equal(w.writes[0].private, true);
  assert.match(w.writes[0].body, /^Jira issue P-1 was deleted, or the sync account can no longer see it\. This ticket is no longer synchronized\.<br\/><br\/>\[###jira-sync-hub:effect\|REMOTE_DELETED_NOTE/);
  assert.equal(w.mark()!.policy, 'DONE');
  assert.equal(w.ticket.status, 2, 'the status stays');
  await w.quiet('fresh');
  // A push meets the 404 again: the policy ran for this deletion already.
  assert.equal(await w.fromJira('MANUAL_SYNC'), 'FAILED');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 1);
  assert.equal(w.deletionJobs().length, 1);
  assert.deepEqual(w.db.getLinkIdsWithSideEffectIntents('rule').size, 0, 'no reservation is left');
});

test('ADD_INTERNAL_NOTE: one internal comment on the issue of a trashed or removed ticket', async t => {
  for (const [side, text] of [['trash', /^Freshservice ticket #7 was deleted \(it is in the trash\)\. This issue is no longer synchronized\./], ['fresh', /^Freshservice ticket #7 was deleted\. This issue/]] as const) {
    await t.test(side, async t => {
      const w = world(t, NOTE);
      await w.deleted(side);
      await w.wait(DELAY + 1);
      assert.equal(w.writes.length, 1);
      assert.equal(w.writes[0].internal, true);
      assert.match(w.writes[0].text, text);
      await w.quiet('jira');
    });
  }
});

test('CLOSE_COUNTERPART: the ticket of a deleted issue is closed once, with the resolve fields, and its poll stays quiet', async t => {
  const w = world(t, { ...CLOSE, freshResolveFields: [{ field: 'resolution_notes', value: 'Closed with {{jiraKey}}' }], freshBypassMandatoryOnResolve: true });
  await w.deleted('jira');
  await w.wait(DELAY + 1);
  assert.deepEqual(w.writes, [{ fresh: 'update', fields: { status: 5, resolution_notes: 'Closed with P-1' }, bypass: true }]);
  assert.equal(w.link().metadata!.freshSnapshot!.status, 5);
  assert.equal(w.logs('Moved Freshworks #7 to status 5%')[0].status, 'SUCCESS');
  await w.quiet('fresh');
});

test('CLOSE_COUNTERPART: the issue of a deleted ticket is moved to the configured status once, and its poll stays quiet', async t => {
  for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS']) {
    await t.test(conflictResolution, async t => {
      const w = world(t, { ...CLOSE, conflictResolution });
      await w.deleted('trash');
      await w.wait(DELAY + 1);
      assert.deepEqual(w.writes, [{ jira: 'transition', name: 'Done' }]);
      assert.equal(w.link().metadata!.jiraSnapshot!.status, 'Done');
      await w.quiet('jira');
    });
  }
});

test('fields the close itself changed are no undelivered edit: the next poll stays quiet', async t => {
  await t.test('a resolution set by the transition, mapped to the ticket', async t => {
    const w = world(t, { ...CLOSE, fieldMappings: [{ jiraField: 'resolution.name', freshField: 'custom_fields.res', direction: 'JIRA_TO_FRESH' }] });
    await w.deleted('fresh');
    w.hooks.transitionIssueToStatus = [act => { w.issue.fields.resolution = { name: 'Fixed' }; w.issue.fields.assignee = { accountId: 'closer' }; return act(); }];
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes, [{ jira: 'transition', name: 'Done' }]);
    await w.quiet('jira');
  });
  await t.test('an agent set by a helpdesk automation', async t => {
    const w = world(t, CLOSE);
    await w.deleted('jira');
    w.hooks.updateTicket = [act => { w.ticket.responder_id = 42; return act(); }];
    await w.wait(DELAY + 1);
    await w.quiet('fresh');
  });
});

test('CLOSE_COUNTERPART with a note writes the note before the status', async t => {
  const w = world(t, { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } });
  await w.deleted('jira');
  await w.wait(DELAY + 1);
  assert.deepEqual(w.writes.map(write => write.fresh), ['note', 'update']);
});

test('a closed record that the note reopens is closed again, and nothing the automation did counts as an edit', async t => {
  const both = { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } };
  await t.test('ticket', async t => {
    const w = world(t, both);
    await w.deleted('jira');
    w.ticket.status = 4;
    w.hooks.addNote = [act => { const made = act(); w.ticket.status = 2; w.ticket.responder_id = 42; return made; }];
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note', 'update']);
    assert.equal(w.ticket.status, 5);
    assert.equal(w.logs('%is already closed%').length, 0);
    await w.quiet('fresh');
  });
  await t.test('issue', async t => {
    const w = world(t, both);
    await w.deleted('fresh');
    w.issue.fields.status = { name: 'Done', statusCategory: { key: 'done' } };
    w.hooks.addComment = [act => { const made = act(); w.issue.fields.status = { name: 'Open', statusCategory: { key: 'new' } }; return made; }];
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes.map(write => write.jira), ['comment', 'transition']);
    assert.equal(w.issue.fields.status.name, 'Done');
    await w.quiet('jira');
  });
  await t.test('a note that changes nothing leaves it closed', async t => {
    const w = world(t, both);
    await w.deleted('jira');
    w.ticket.status = 4;
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note']);
    assert.equal(w.logs('Freshworks #7 is already closed%').length, 1);
    await w.quiet('fresh');
  });
});

test('closing taken back while the note is written: the note stays, the record is not closed', async t => {
  const both = { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } };
  await t.test('only mark the pair', async t => {
    const w = world(t, both);
    await w.deleted('jira');
    w.hooks.addNote = [act => { w.save({ onRemoteDelete: undefined, remoteDeleteClose: undefined }); return act(); }];
    await w.wait(DELAY + 1); await w.sweep();
    assert.deepEqual(w.writes.map(write => write.fresh), ['note']);
    assert.equal(w.mark()!.policy, undefined);
  });
  await t.test('only the note', async t => {
    const w = world(t, both);
    await w.deleted('fresh');
    w.hooks.addComment = [act => { w.save({ onRemoteDelete: 'ADD_INTERNAL_NOTE', remoteDeleteClose: undefined }); return act(); }];
    await w.wait(DELAY + 1); await w.sweep();
    assert.deepEqual(w.writes.map(write => write.jira), ['comment']);
    assert.equal(w.mark()!.policy, 'DONE');
  });
  await t.test('switched off: closed once it is on again, without a second note', async t => {
    const w = world(t, both);
    await w.deleted('jira');
    w.hooks.addNote = [act => { w.save({ enabled: false }); return act(); }];
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note']);
    assert.equal(w.mark()!.policy, 'PENDING');
    w.save({ enabled: true });
    await w.sweep();
    assert.deepEqual(w.writes.map(write => write.fresh), ['note', 'update']);
  });
});

test('CLOSE_COUNTERPART leaves a record that is already closed, and its later poll does not reach the deleted one', async t => {
  await t.test('ticket Resolved', async t => {
    const w = world(t, CLOSE);
    await w.deleted('jira');
    w.ticket.status = 4;
    await w.wait(DELAY + 1);
    assert.equal(w.writes.length, 0);
    assert.equal(w.logs('Freshworks #7 is already closed%').length, 1);
    await w.quiet('fresh');
  });
  await t.test('ticket in a custom closed status', async t => {
    const w = world(t, { ...CLOSE, freshClosedStatuses: [9] });
    await w.deleted('jira');
    w.ticket.status = 9;
    await w.wait(DELAY + 1);
    assert.equal(w.writes.length, 0);
  });
  await t.test('issue in a Done status', async t => {
    const w = world(t, CLOSE);
    await w.deleted('fresh');
    w.issue.fields.status = { name: 'Rejected', statusCategory: { key: 'done' } };
    await w.wait(DELAY + 1);
    assert.equal(w.writes.length, 0);
    await w.quiet('jira');
  });
});

test('a transition the workflow does not offer is one SKIPPED entry, never a failed or repeated job', async t => {
  const w = world(t, CLOSE);
  w.state.transitions = [];
  await w.deleted('fresh');
  const failed = w.failures();
  await w.wait(DELAY + 1);
  assert.equal(w.logs('Jira P-1 was not closed: No Jira transition to status Done%')[0].status, 'SKIPPED');
  assert.equal(w.mark()!.policy, 'DONE');
  await w.sweep();
  assert.equal(w.failures(), failed);
  assert.equal(w.deletionJobs().length, 1);
});

test('a 404 of something else than the record writes nothing; the mark is cleared by the next ordinary job, as without a policy', async t => {
  const w = world(t, CLOSE);
  await w.pair();
  w.hooks.getConversations = [() => { throw httpError(404); }];
  assert.equal(await w.fromFresh(), 'FAILED');
  assert.equal(w.mark()!.policy, 'PENDING');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'FOUND');
  assert.equal(await w.fromFresh(), 'COMPLETED');
  assert.equal(w.mark(), null);
});

test('a lasting 404 of a file or a list fails once and stays quiet, like on the default policy', async t => {
  const w = world(t, CLOSE);
  await w.pair();
  w.hooks.getConversations = Array.from({ length: 50 }, () => () => { throw httpError(404); });
  assert.equal(await w.fromFresh(), 'FAILED');
  const alerts = w.alerts.length;
  for (let round = 0; round < 6; round++) await w.sweep();
  assert.deepEqual([w.failures(), w.alerts.length, w.writes.length], [1, alerts, 0]);
  assert.ok(w.deletionJobs().every(job => job.status === 'COMPLETED'));
});

test('a record restored before the second look is left alone', async t => {
  const w = world(t, CLOSE);
  await w.deleted('trash');
  delete w.ticket.deleted;
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'FOUND');
  assert.equal(await w.fromFresh(), 'COMPLETED');
  assert.equal(w.mark(), null);
});

test('a pair marked by mistake stays watched: a later deletion gets its own second look, then the policy', async t => {
  for (const side of ['jiraGone', 'freshGone'] as const) {
    await t.test(side, async t => {
      const w = world(t, CLOSE);
      await w.pair();
      w.hooks.getConversations = [() => { throw httpError(404); }];
      assert.equal(await w.fromFresh(), 'FAILED');
      await w.wait(DELAY + 1);
      await w.sweep();
      w.state[side] = true;
      await w.sweep();
      assert.equal(w.writes.length, 0, 'the first look only starts the delay');
      assert.equal(w.mark()!.policy, 'PENDING');
      await w.wait(DELAY + 1);
      assert.equal(w.writes.length, 1);
      assert.equal(w.mark()!.policy, 'DONE');
    });
  }
});

test('a job that was queued before the policy started waits for the second look, too', async t => {
  /** A pair watched after a false 404 (policy FOUND). */
  const watched = async (t: TestContext) => {
    const w = world(t, CLOSE);
    await w.pair();
    w.hooks.getConversations = [() => { throw httpError(404); }];
    assert.equal(await w.fromFresh(), 'FAILED');
    await w.wait(DELAY + 1);
    assert.equal(w.mark()!.policy, 'FOUND');
    w.state.jiraGone = true;
    return w;
  };
  const waits = async (w: Awaited<ReturnType<typeof watched>>) => {
    assert.equal(w.mark()!.policy, 'PENDING');
    await w.wait(DELAY - 1);
    assert.equal(w.writes.length, 0, 'not before the delay is over');
    await w.wait(2);
    assert.deepEqual(w.writes.map(write => write.fields), [{ status: 5 }]);
    assert.equal(w.deletionJobs().filter(job => job.status === 'PENDING').length, 0);
  };
  await t.test('queued while the first look runs', async t => {
    const w = await watched(t);
    w.hooks.getTicket = [act => { w.db.enqueueRemoteDeletion(w.link(), new Date()); return act(); }];
    w.db.enqueueRemoteDeletion(w.link(), new Date());
    await w.drain();
    await waits(w);
  });
  await t.test('waiting while another job meets the 404', async t => {
    const w = await watched(t);
    w.db.enqueueRemoteDeletion(w.link(), new Date());
    assert.equal(await w.fromJira(), 'FAILED');
    await waits(w);
  });
  await t.test('left from a mark that was cleared', async t => {
    const w = world(t, CLOSE);
    await w.deleted('trash');
    await w.wait(10);
    delete w.ticket.deleted;
    assert.equal(await w.fromFresh(), 'COMPLETED');
    assert.equal(w.mark(), null);
    w.state.jiraGone = true;
    assert.equal(await w.fromJira(), 'FAILED');
    await waits(w);
  });
});

test('another 404 during the delay does not extend it', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  await w.wait(10);
  assert.equal(await w.fromJira(), 'FAILED');
  await w.wait(DELAY - 9);
  assert.equal(w.writes.length, 1);
});

test('an edit of the survivor that could not be delivered is still delivered when the record comes back, also after a close', async t => {
  await t.test('issue', async t => {
    const w = world(t, CLOSE);
    await w.deleted('trash');
    w.issue.fields.summary = 'edited'; w.issue.fields.updated = new Date(Date.now() + 5000).toISOString();
    assert.equal(await w.fromJira(), 'FAILED');
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes, [{ jira: 'transition', name: 'Done' }]);
    delete w.ticket.deleted;
    assert.equal(await w.fromFresh(), 'COMPLETED');
    assert.equal(await w.fromJira(), 'COMPLETED');
    assert.equal(w.ticket.subject, 'edited');
    assert.equal(w.ticket.status, 2, 'the status the policy set is not an edit');
  });
  await t.test('ticket', async t => {
    const w = world(t, CLOSE);
    await w.deleted('jira');
    w.ticket.subject = 'edited'; w.ticket.updated_at = new Date(Date.now() + 5000).toISOString();
    assert.equal(await w.fromFresh(), 'FAILED');
    await w.wait(DELAY + 1);
    assert.equal(w.ticket.status, 5);
    w.state.jiraGone = false;
    assert.equal(await w.fromFresh(), 'COMPLETED');
    assert.deepEqual(w.writes.at(-1), { jira: 'update', fields: { summary: 'edited' } });
  });
});

test('losing the Jira project closes nothing: one entry, and the policy runs once the project can be browsed again', async t => {
  const w = world(t, CLOSE);
  w.state.canBrowse = false;
  await w.deleted('jira');
  await w.wait(DELAY + 1);
  await w.sweep(); await w.sweep();
  assert.equal(w.writes.length, 0);
  assert.equal(w.logs('Deletion policy not applied%cannot browse the Jira project%').length, 1);
  assert.equal(w.mark()!.policy, 'PENDING');
  // Also with the ticket really gone: the issue is what the policy would have to close once it can be seen again.
  w.state.freshGone = true;
  await w.sweep();
  assert.equal(w.mark()!.policy, 'PENDING');
  w.state.freshGone = false;
  w.state.canBrowse = true;
  await w.sweep();
  assert.equal(w.writes.length, 1);
  assert.equal(w.mark()!.policy, 'DONE');
});

test('rejected credentials, an outage and a rate limit are never a deletion', async t => {
  for (const [name, error] of [['401', httpError(401)], ['503', httpError(503)], ['429', httpError(429, { 'retry-after': '30' })]] as const) {
    await t.test(name, async t => {
      const w = world(t, CLOSE);
      await w.deleted('jira');
      w.hooks.getIssue = [() => { throw error; }];
      await w.wait(DELAY + 1);
      assert.equal(w.writes.length, 0);
      assert.equal(w.mark()!.policy, 'PENDING');
      const [job] = w.deletionJobs();
      assert.equal(job.status, 'PENDING');
      assert.equal(job.attempts, name === '429' ? 0 : 1, 'a rate limit uses no attempt');
      await w.wait(6);
      assert.equal(w.writes.length, 1, 'the retry applies the policy');
    });
  }
});

test('the policy follows the sync direction', async t => {
  await t.test('a deleted source acts on the target', async t => {
    const w = world(t, { ...CLOSE, direction: 'JIRA_TO_FRESH' });
    w.db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1001', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: '' } as any);
    w.state.jiraGone = true;
    assert.equal(await w.fromJira(), 'FAILED');
    await w.wait(DELAY + 1);
    assert.equal(w.writes.length, 1);
  });
  await t.test('a deleted target leaves the source as it is', async t => {
    const w = world(t, { ...CLOSE, direction: 'JIRA_TO_FRESH' });
    w.db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1001', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: '' } as any);
    w.state.freshGone = true;
    assert.equal(await w.fromJira(), 'FAILED');
    await w.wait(DELAY + 1);
    await w.sweep();
    assert.equal(w.writes.length, 0);
    assert.equal(w.logs('%does not sync Freshworks → Jira; the other record is left as it is').length, 1);
    assert.equal(w.mark()!.policy, 'DONE');
  });
});

test('project access that comes back while the job runs closes nothing', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  w.state.canBrowse = false;
  await w.wait(DELAY + 1);
  w.hooks.getTicket = [async act => { await new Promise(resolve => setImmediate(resolve)); w.state.jiraGone = false; w.state.canBrowse = true; return act(); }];
  await w.sweep();
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'PENDING');
  await w.sweep();
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'FOUND');
});

test('a hidden project ends the policy of no rule, also not of one that never acts on a deleted issue', async t => {
  const w = world(t, { ...CLOSE, direction: 'FRESH_TO_JIRA' });
  w.db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1001', jiraIssueKey: 'P-1', freshTicketId: 7, lastSyncedAt: '' } as any);
  w.state.jiraGone = true; w.state.canBrowse = false;
  assert.equal(await w.fromFresh(), 'FAILED');
  await w.wait(DELAY + 1);
  assert.equal(w.mark()!.policy, 'PENDING');
  w.state.jiraGone = false; w.state.canBrowse = true; w.state.freshGone = true;
  await w.sweep();
  assert.deepEqual(w.writes, [{ jira: 'transition', name: 'Done' }]);
});

test('a close that keeps failing repeats neither the note nor its entry', async t => {
  const w = world(t, { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } });
  await w.deleted('jira');
  w.hooks.updateTicket = Array.from({ length: 20 }, () => () => { throw httpError(400); });
  await w.wait(DELAY + 1);
  for (let round = 0; round < 3; round++) await w.sweep();
  assert.deepEqual(w.writes.map(write => write.fresh), ['note']);
  assert.equal(w.logs('Added an internal note%').length, 1);
  assert.equal(w.mark()!.policy, 'PENDING');
});

test('both records deleted: nothing is written', async t => {
  const w = world(t, NOTE);
  await w.deleted('jira');
  w.state.freshGone = true;
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'DONE');
});

test('a rule switched off meanwhile keeps the policy pending; the first sweep after it is on again applies it', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  w.save({ enabled: false });
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'PENDING');
  w.save({ enabled: true });
  await w.sweep();
  assert.equal(w.writes.length, 1);
  assert.equal(w.mark()!.policy, 'DONE');
});

test('going back to only marking pairs cancels the policies that wait: chosen again, a policy leaves the old deletions alone', async t => {
  const again = async (w: ReturnType<typeof world>) => {
    assert.ok(w.mark());
    assert.deepEqual([w.mark()!.policy, w.mark()!.notBefore], [undefined, undefined]);
    await w.sweep();
    w.save(CLOSE);
    await w.wait(DELAY + 1); await w.sweep(); await w.sweep();
    assert.equal(w.writes.length, 0);
    // Only a job that meets the 404 again starts it, with its own delay.
    assert.equal(await w.fromJira(), 'FAILED');
    await w.wait(DELAY - 1);
    assert.equal(w.writes.length, 0);
    await w.wait(2);
    assert.equal(w.writes.length, 1);
  };
  for (const enabled of [true, false]) {
    await t.test(enabled ? 'waiting' : 'waiting, and switched off in the same save', async t => {
      const w = world(t, CLOSE);
      await w.deleted('jira');
      w.save({ onRemoteDelete: 'MARK_MISSING', remoteDeleteClose: undefined, enabled });
      if (!enabled) { assert.equal(w.mark()!.policy, undefined); w.save({ enabled: true }); }
      await again(w);
    });
  }
  await t.test('watched after a false 404', async t => {
    const w = world(t, CLOSE);
    await w.pair();
    w.hooks.getConversations = [() => { throw httpError(404); }];
    await w.fromFresh();
    await w.wait(DELAY + 1);
    assert.equal(w.mark()!.policy, 'FOUND');
    w.save({ onRemoteDelete: undefined, remoteDeleteClose: undefined });
    w.state.jiraGone = true;
    await again(w);
  });
  for (const gone of [true, false]) {
    await t.test(`saved while the job reads the records (${gone ? 'one missing' : 'both there'})`, async t => {
      const w = world(t, CLOSE);
      await w.pair();
      w.hooks.getConversations = [() => { throw httpError(404); }];
      await w.fromFresh();
      await w.wait(DELAY + 1);
      w.state.jiraGone = gone;
      w.hooks.getTicket = [act => { w.save({ onRemoteDelete: undefined, remoteDeleteClose: undefined }); return act(); }];
      await w.sweep();
      w.state.jiraGone = true;
      await again(w);
    });
  }
  await t.test('a policy that ran stays done', async t => {
    const w = world(t, NOTE);
    await w.deleted('jira');
    await w.wait(DELAY + 1);
    w.save({ onRemoteDelete: undefined });
    w.save(NOTE);
    assert.equal(await w.fromJira(), 'FAILED');
    await w.wait(DELAY + 1);
    assert.equal(w.deletionJobs().length, 1, 'it does not start again');
    assert.equal(w.writes.length, 1);
  });
});

test('a rule switched off or changed while the records are read is applied as it is then', async t => {
  await t.test('switched off', async t => {
    const w = world(t, CLOSE);
    await w.deleted('jira');
    w.hooks.getTicket = [act => { w.save({ enabled: false }); return act(); }];
    await w.wait(DELAY + 1);
    assert.equal(w.writes.length, 0);
    assert.equal(w.mark()!.policy, 'PENDING');
  });
  await t.test('changed to the note', async t => {
    const w = world(t, CLOSE);
    await w.deleted('jira');
    w.hooks.getTicket = [act => { w.save(NOTE); return act(); }];
    await w.wait(DELAY + 1);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note']);
  });
});

test('outside the operating schedule the policy waits without an attempt', async t => {
  // 2026-12-29 is a Tuesday; the rule works 09:00-10:10 UTC.
  const w = world(t, { ...CLOSE, workingHoursFrom: '09:00', workingHoursTo: '10:10', scheduleTimezone: 'UTC' });
  await w.deleted('jira');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  const [job] = w.deletionJobs();
  assert.deepEqual([job.status, job.attempts, job.scheduled_by], ['PENDING', 0, 'SCHEDULE']);
  await w.wait(23 * 60);
  assert.equal(w.writes.length, 1);
});

test('a pair marked before the policy was chosen is left alone until a job meets the deletion again', async t => {
  const w = world(t);
  await w.deleted('jira');
  w.save(CLOSE);
  await w.sweep(); await w.sweep();
  assert.deepEqual(w.deletionJobs(), []);
  assert.equal(await w.fromJira('MANUAL_SYNC'), 'FAILED');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 1);
});

test('a record that came back and is deleted again is a new deletion', async t => {
  const w = world(t, NOTE);
  await w.deleted('trash');
  await w.wait(DELAY + 1);
  delete w.ticket.deleted;
  assert.equal(await w.fromFresh(), 'COMPLETED');
  assert.equal(w.mark(), null);
  assert.equal(w.writes.length, 1, 'our note is not copied to the restored ticket');
  w.ticket.deleted = true;
  assert.equal(await w.fromFresh(), 'FAILED');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 2);
});

test('an answer lost after the provider accepted the write never repeats it', async t => {
  const lose = (act: () => any) => { act(); throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  await t.test('note', async t => {
    const w = world(t, { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } });
    await w.deleted('jira');
    w.hooks.addNote = [lose];
    await w.wait(DELAY + 1);
    assert.equal(w.deletionJobs()[0].status, 'PENDING');
    await w.wait(6);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note', 'update']);
  });
  await t.test('close', async t => {
    const w = world(t, { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } });
    await w.deleted('jira');
    w.hooks.updateTicket = [lose];
    await w.wait(DELAY + 1);
    await w.wait(6);
    assert.deepEqual(w.writes.map(write => write.fresh), ['note', 'update']);
    await w.quiet('fresh');
  });
});

test('a 404 of the policy\'s own write fails that job once; only the next sweep tries again', async t => {
  const w = world(t, NOTE);
  await w.deleted('jira');
  w.hooks.addNote = [() => { throw httpError(404); }];
  await w.wait(DELAY + 1);
  assert.deepEqual(w.deletionJobs().map(job => job.status), ['FAILED']);
  await w.wait(3 * DELAY);
  assert.equal(w.deletionJobs().length, 1);
  await w.sweep();
  assert.equal(w.writes.length, 1);
  assert.equal(w.mark()!.policy, 'DONE');
});

test('a note without a clear answer is not posted again and does not hold up the close', async t => {
  const w = world(t, { ...CLOSE, remoteDeleteClose: { ...CLOSE.remoteDeleteClose, addNote: true } });
  await w.deleted('jira');
  w.hooks.addNote = [() => { throw httpError(502); }];
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  await w.wait(6);
  assert.deepEqual(w.writes.map(write => write.fresh), ['update']);
  assert.equal(w.logs('The internal note on Freshworks #7 got no clear answer%')[0].status, 'SKIPPED');
  assert.equal(w.mark()!.policy, 'DONE');
  assert.equal(w.db.getLinkIdsWithSideEffectIntents('rule').size, 0);
});

test('a record that comes back takes the unfinished note along, so the pair has no pending work', async t => {
  const w = world(t, NOTE);
  await w.deleted('trash');
  w.hooks.addComment = [() => { throw httpError(502); }];
  await w.wait(DELAY + 1);
  assert.equal(w.db.getLinkIdsWithSideEffectIntents('rule').size, 1);
  delete w.ticket.deleted;
  assert.equal(await w.fromFresh(), 'COMPLETED');
  assert.equal(w.mark(), null);
  assert.equal(w.db.getLinkIdsWithSideEffectIntents('rule').size, 0);
});

test('without technical signatures the note has no marker and needs the bot account', async t => {
  const w = world(t, { ...NOTE, technicalSignaturesEnabled: false });
  const real = w.db.getFreshConnectionConfig.bind(w.db);
  w.db.getFreshConnectionConfig = (id: string) => ({ ...real(id)!, serviceAgentId: undefined });
  await w.deleted('jira');
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.match(w.deletionJobs()[0].last_error, /Configure Freshworks serviceAgentId/);
  w.db.getFreshConnectionConfig = real;
  await w.wait(6);
  assert.equal(w.writes[0].body, 'Jira issue P-1 was deleted, or the sync account can no longer see it. This ticket is no longer synchronized.');
});

test('a pair that needs review is not written', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  const link = w.link();
  link.metadata = { ...link.metadata, creationRecoveryNeedsReview: true } as any;
  w.db.saveSyncLink(link);
  await w.wait(DELAY + 1);
  assert.equal(w.writes.length, 0);
  assert.equal(w.mark()!.policy, 'PENDING');
});

test('a run of the pair in another slot makes the policy wait without an attempt', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  await w.engine.withLinkLock('link', () => w.wait(DELAY + 1));
  assert.equal(w.writes.length, 0);
  const [job] = w.deletionJobs();
  assert.deepEqual([job.status, job.attempts, job.scheduled_by], ['PENDING', 0, 'RECORD_BUSY']);
  await w.wait(2);
  assert.equal(w.writes.length, 1);
});

test('unlinking a marked pair removes its waiting policy job', async t => {
  const w = world(t, CLOSE);
  await w.deleted('jira');
  assert.equal(w.deletionJobs().length, 1);
  assert.equal(w.db.unlinkSyncLink('rule', 'link', 'P-1', 7, { suppressRediscovery: false }).status, 'removed');
  assert.deepEqual(w.deletionJobs(), []);
});
