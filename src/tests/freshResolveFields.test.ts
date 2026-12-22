import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { addFreshResolveFields, closesFreshTicket, leavesFreshTicketClosed } from '../services/sync/freshResolveFields.js';

/** Fields a rule adds when Jira moves a ticket to Resolved/Closed or updates one that is there: helper, Jira→Fresh handler and client. */

// ---- helper ----

test('closesFreshTicket is true only for status 4 or 5, also as a string or labelled option', () => {
  assert.equal(closesFreshTicket({ status: 4 }), true);
  assert.equal(closesFreshTicket({ status: 5 }), true);
  assert.equal(closesFreshTicket({ status: '4' }), true);
  assert.equal(closesFreshTicket({ status: 'Resolved (ID: 4)' }), true);
  assert.equal(closesFreshTicket({ status: 2 }), false);
  assert.equal(closesFreshTicket({ status: 3 }), false);
  assert.equal(closesFreshTicket({}), false);
});

test('leavesFreshTicketClosed: the status of the update decides, without a read; an update without one takes the status of the ticket (JFSHD-218)', async () => {
  let reads = 0;
  const ticketIn = (status: unknown) => async () => { reads++; return { status } as any; };
  assert.equal(await leavesFreshTicketClosed({ status: 4 }, ticketIn(2)), true);
  assert.equal(await leavesFreshTicketClosed({ status: 3 }, ticketIn(4)), false, 'the update reopens the ticket');
  assert.equal(reads, 0);
  assert.equal(await leavesFreshTicketClosed({}, ticketIn(4)), true);
  assert.equal(await leavesFreshTicketClosed({}, ticketIn(5)), true);
  assert.equal(await leavesFreshTicketClosed({}, ticketIn(2)), false);
  assert.equal(await leavesFreshTicketClosed({}, ticketIn(6)), false);
  assert.equal(reads, 4);
});

test('addFreshResolveFields substitutes {{jiraKey}} everywhere and returns the added names', () => {
  const update: any = { status: 4 };
  const added = addFreshResolveFields(update, [{ field: 'resolution_notes', value: '{{jiraKey}} done, see {{jiraKey}}' }], {}, 'P-7');
  assert.deepEqual(added, ['resolution_notes']);
  assert.equal(update.resolution_notes, 'P-7 done, see P-7');
});

test('addFreshResolveFields puts standard fields top-level and custom ones in customFields, keeping existing custom fields', () => {
  const update: any = { status: 4, customFields: { keep: 'me' } };
  const added = addFreshResolveFields(update, [
    { field: 'resolution_notes', value: 'a' }, { field: 'custom_fields.x', value: 'b' }, { field: 'bare_unknown', value: 'c' }
  ], {}, 'P-1');
  assert.deepEqual(added, ['resolution_notes', 'custom_fields.x', 'bare_unknown']);
  assert.equal(update.resolution_notes, 'a');
  assert.deepEqual(update.customFields, { keep: 'me', x: 'b', bare_unknown: 'c' });
});

test('addFreshResolveFields keeps a value already in the ticket, top-level or in custom_fields', () => {
  const update: any = { status: 5 };
  const added = addFreshResolveFields(update, [{ field: 'resolution_notes', value: 'a' }, { field: 'custom_fields.x', value: 'b' }], { resolution_notes: 'agent text', custom_fields: { x: 'set' } } as any, 'P-1');
  assert.deepEqual(added, []);
  assert.deepEqual(update, { status: 5 });
});

test('addFreshResolveFields keeps a value already set by the update', () => {
  const update: any = { status: 4, resolution_notes: 'mapped', customFields: { x: 'mapped' } };
  const added = addFreshResolveFields(update, [{ field: 'resolution_notes', value: 'a' }, { field: 'x', value: 'b' }], {}, 'P-1');
  assert.deepEqual(added, []);
  assert.deepEqual(update, { status: 4, resolution_notes: 'mapped', customFields: { x: 'mapped' } });
});

test('addFreshResolveFields writes the responder under the key the handler uses, and yields to a mapped assignee', () => {
  const unassigned: any = { status: 4 };
  assert.deepEqual(addFreshResolveFields(unassigned, [{ field: 'responder_id', value: '7' }], { responder_id: null }, 'P-1'), ['responder_id']);
  assert.deepEqual(unassigned, { status: 4, responderId: '7' });
  const mapped: any = { status: 4, responderId: 3 };
  assert.deepEqual(addFreshResolveFields(mapped, [{ field: 'responder_id', value: '7' }], { responder_id: null }, 'P-1'), []);
  assert.deepEqual(mapped, { status: 4, responderId: 3 });
  const mappedSnake: any = { status: 4, responder_id: 8 };
  assert.deepEqual(addFreshResolveFields(mappedSnake, [{ field: 'responder_id', value: '7' }], { responder_id: null }, 'P-1'), []);
  assert.deepEqual(mappedSnake, { status: 4, responder_id: 8 });
});

// ---- handler ----

const rule = (over: any = {}): any => ({ id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'JIRA_WINS',
  fieldMappings: [], statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }, { jiraStatus: 'Closed', freshStatus: 5 }, { jiraStatus: 'Working', freshStatus: 3 }], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, ...over });

function fixture(t: TestContext, over: any = {}, ticketOver: any = {}, timedDates?: string[]) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, rule(over));
  db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} } } } as any);
  db.getJiraConnectionConfig = () => ({}) as any;
  db.getFreshConnectionConfig = () => ({}) as any;
  const calls: { payload: any; args: any[] }[] = [];
  let getTicketCalls = 0;
  const jira: any = { getIssue: async () => ({ key: 'P-1', fields: { description: null, status: { name: 'Open' } } }), createRemoteLink: async () => ({}) };
  const timedDateReads: Array<number | undefined> = [];
  const fresh: any = {
    // Set only when a test asks for a timed date field: the field names it lists hold a time, in this time zone of dates.
    ...(timedDates ? { dateTimezone: 'Europe/Copenhagen', getTimedDateFields: async (workspaceId?: number) => { timedDateReads.push(workspaceId); return new Set(timedDates); } } : {}),
    getTicketUrl: () => 'https://fresh.invalid/tickets/1',
    getTicket: async () => { getTicketCalls++; return { id: 1, subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null, ...ticketOver }; },
    updateTicket: async (...args: any[]) => { calls.push({ payload: args[1], args }); return { id: 1, ...args[1] }; }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  const run = (status: string, fields: any = {}) => engine.handleJiraEvent({ triggerSource: 'POLLING', issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject',
    description: null, assignee: null, status: { name: status }, priority: { name: 'Medium' }, ...fields } } });
  return { calls, run, timedDateReads, getTicketCalls: () => getTicketCalls, engine, jira, ids };
}

const resolveFields = [{ field: 'resolution_notes', value: 'Resolved from Jira {{jiraKey}}' }];

for (const [status, id] of [['Done', 4], ['Closed', 5]] as const) {
  test(`handler: a change to a status mapped to ${id} sends the resolve field with the status in one update`, async t => {
    const f = fixture(t, { freshResolveFields: resolveFields });
    await f.run(status);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].payload.status, id);
    assert.equal(f.calls[0].payload.resolution_notes, 'Resolved from Jira P-1');
  });
}

test('handler: a date resolve field is stored as local midnight using the field catalogue of the workspace of the rule (JFSHD-190)', async t => {
  const dateField = [{ field: 'custom_fields.cf_closed_on', value: '2026-12-20' }];
  const f = fixture(t, { freshResolveFields: dateField, freshWorkspaceId: 3 }, {}, ['cf_closed_on']);
  await f.run('Done');
  assert.deepEqual(f.timedDateReads, [3]);
  assert.equal(f.calls[0].payload.customFields.cf_closed_on, '2026-12-19T23:00:00Z');
  const primary = fixture(t, { freshResolveFields: dateField }, {}, ['cf_closed_on']);
  await primary.run('Done');
  assert.deepEqual(primary.timedDateReads, [undefined]);
});

test('handler: a non-closing status change leaves the payload unchanged and fetches nothing', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields });
  await f.run('Working');
  assert.deepEqual(f.calls.map(c => c.payload), [{ status: 3 }]);
  assert.equal(f.getTicketCalls(), 0);
});

test('handler: a ticket that already has resolution_notes keeps them', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields }, { resolution_notes: 'agent text' });
  await f.run('Done');
  assert.deepEqual(f.calls.map(c => c.payload), [{ status: 4 }]);
});

test('handler: a rule without resolve fields behaves as before, with no extra getTicket', async t => {
  const f = fixture(t);
  await f.run('Done');
  assert.deepEqual(f.calls.map(c => c.payload), [{ status: 4 }]);
  assert.equal(f.calls[0].args.length, 2);
  assert.equal(f.getTicketCalls(), 0);
});

test('handler: the bypass switch adds { bypassMandatory: true } only to the closing update', async t => {
  const on = fixture(t, { freshBypassMandatoryOnResolve: true });
  await on.run('Done');
  assert.deepEqual(on.calls[0].args[2], { bypassMandatory: true });
  const nonClosing = fixture(t, { freshBypassMandatoryOnResolve: true });
  await nonClosing.run('Working');
  assert.equal(nonClosing.calls[0].args.length, 2);
  const off = fixture(t, { freshBypassMandatoryOnResolve: false, freshResolveFields: resolveFields });
  await off.run('Done');
  assert.equal(off.calls[0].args.length, 2);
});

// ---- handler: an update of a ticket that already is Resolved or Closed (JFSHD-218) ----

/** A Jira edit that changes the summary and leaves the status (`Open`, as in the baseline) alone. */
const renamed = { summary: 'renamed' };

for (const status of [4, 5]) {
  test(`handler: an update of other fields of a ticket in ${status} sends the resolve field the ticket lacks, with one read`, async t => {
    const f = fixture(t, { freshResolveFields: resolveFields }, { status });
    await f.run('Open', renamed);
    assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed', resolution_notes: 'Resolved from Jira P-1' }]);
    assert.equal(f.calls[0].args.length, 2, 'no bypass unless the rule has it');
    assert.equal(f.getTicketCalls(), 1);
  });

  test(`handler: an update of a ticket in ${status} keeps the resolution notes it has`, async t => {
    const f = fixture(t, { freshResolveFields: resolveFields }, { status, resolution_notes: 'agent text' });
    await f.run('Open', renamed);
    assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed' }]);
  });

  test(`handler: an update of a ticket in ${status} bypasses mandatory fields when the rule does, also without resolve fields`, async t => {
    const f = fixture(t, { freshBypassMandatoryOnResolve: true }, { status });
    await f.run('Open', renamed);
    assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed' }]);
    assert.deepEqual(f.calls[0].args[2], { bypassMandatory: true });
  });
}

test('handler: an update of a ticket that is not Resolved or Closed stays as it is, also in a custom closed status', async t => {
  for (const status of [2, 6]) {
    const f = fixture(t, { freshResolveFields: resolveFields, freshBypassMandatoryOnResolve: true, freshClosedStatuses: [6] }, { status });
    await f.run('Open', renamed);
    assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed' }], String(status));
    assert.equal(f.calls[0].args.length, 2, String(status));
  }
});

test('handler: an update that reopens a resolved ticket adds nothing and reads nothing', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields, freshBypassMandatoryOnResolve: true }, { status: 4 });
  await f.run('Working', renamed);
  assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed', status: 3 }]);
  assert.equal(f.calls[0].args.length, 2);
  assert.equal(f.getTicketCalls(), 0);
});

test('handler: a run with nothing to write sends no resolve field on its own and reads nothing', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields, freshBypassMandatoryOnResolve: true }, { status: 4 });
  await f.run('Open');
  assert.deepEqual(f.calls, []);
  assert.equal(f.getTicketCalls(), 0);
});

test('handler: a label edit whose merge leaves the tags of a closed ticket as they are sends nothing', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields, fieldMappings: [{ jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' }] }, { status: 5, tags: ['vip'] });
  await f.run('Open', { labels: ['vip'] });
  assert.deepEqual(f.calls, []);
});

test('handler: the issue key field as the only write to a closed ticket gets the resolve field too', async t => {
  const f = fixture(t, { freshResolveFields: resolveFields, freshCustomFieldForIssueKey: 'cf_key' }, { status: 5, custom_fields: {} });
  await f.run('Open');
  assert.deepEqual(f.calls.map(c => c.payload), [{ customFields: { cf_key: 'P-1' }, resolution_notes: 'Resolved from Jira P-1' }]);
});

test('handler: a rule without resolve fields or bypass updates a resolved ticket as before, with no extra read', async t => {
  const f = fixture(t, {}, { status: 4 });
  await f.run('Open', renamed);
  assert.deepEqual(f.calls.map(c => c.payload), [{ subject: 'renamed' }]);
  assert.equal(f.calls[0].args.length, 2);
  assert.equal(f.getTicketCalls(), 0);
});

test('handler on Freshdesk: an update of a closed ticket sends the custom resolve field, and a stored bypass is not sent', async t => {
  const f = fixture(t, { freshResolveFields: [{ field: 'cf_resolution', value: 'Done in {{jiraKey}}' }], freshBypassMandatoryOnResolve: true });
  const { client, puts } = clientWith('freshdesk');
  (client as any).client.get = async () => ({ data: { id: 1, subject: 'subject', description: '<p>body</p>', status: 5, priority: 2, responder_id: null, custom_fields: { cf_resolution: null } } });
  f.engine.getClients = () => ({ jiraClient: f.jira, freshClient: client, ...f.ids });
  await f.run('Open', renamed);
  assert.deepEqual(puts, [['/api/v2/tickets/1', { subject: 'renamed', custom_fields: { cf_resolution: 'Done in P-1' } }]]);
});

// ---- client ----

function clientWith(platform: 'freshservice' | 'freshdesk') {
  const client = new FreshClient({ platform, domain: 'example.invalid', apiKey: 'dummy' });
  const puts: any[][] = [];
  (client as any).client = { put: async (...args: any[]) => { puts.push(args); return { data: { ticket: { id: 1 } } }; } };
  return { client, puts };
}

test('client: bypassMandatory on Freshservice sends bypass_mandatory=true', async () => {
  const { client, puts } = clientWith('freshservice');
  await client.updateTicket(1, { status: 4 }, { bypassMandatory: true });
  assert.deepEqual(puts, [['/api/v2/tickets/1', { status: 4 }, { params: { bypass_mandatory: true } }]]);
});

test('client: bypassMandatory is ignored on Freshdesk', async () => {
  const { client, puts } = clientWith('freshdesk');
  await client.updateTicket(1, { status: 4 }, { bypassMandatory: true });
  assert.deepEqual(puts, [['/api/v2/tickets/1', { status: 4 }]]);
});

test('client: without the option the PUT arguments are unchanged', async () => {
  const { client, puts } = clientWith('freshservice');
  await client.updateTicket(1, { status: 4 });
  assert.deepEqual(puts, [['/api/v2/tickets/1', { status: 4 }]]);
});
