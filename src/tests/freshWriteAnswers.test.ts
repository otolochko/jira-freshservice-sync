import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { recordFreshWrite } from '../services/sync/linkSnapshots.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { FieldMapping, IntegrationRule, SyncLink } from '../types/index.js';
import { addConnections } from './helpers/connections.js';

/**
 * Freshservice leaves `impact` and `urgency` out of its answer to a create or an update (JFSHD-222, Project Pitfalls §1).
 * The real client runs over a fake HTTP side that behaves as seen live on 2026-12-30: only a GET returns the two fields, a
 * ticket gets 1 (Low) for one that was not sent, and `null` sets it back to 1.
 */

const J2F = 'JIRA_TO_FRESH' as const;
const F2J = 'FRESH_TO_JIRA' as const;
const FIELDS = ['impact', 'urgency'];
/** Two Jira options share one code, so a value that comes back changes the Jira field. */
const LEVELS = [{ from: 'Gold', to: 'High (ID: 3)' }, { from: 'Silver', to: 'High (ID: 3)' }, { from: 'Bronze', to: 'Low (ID: 1)' }];
const row = (freshField: string, over: Partial<FieldMapping> = {}): FieldMapping =>
  ({ jiraField: 'customfield_1', freshField, direction: 'BIDIRECTIONAL', valueMapping: LEVELS, ...over });

function pair(t: TestContext, fieldMappings: FieldMapping[], level: string | null, over: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  db.saveIntegration({
    id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: '', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings, statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, pairingCommentEnabled: false,
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over, ...ids
  } as IntegrationRule);
  const engine = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const clients = engine.getClients('r')!;
  let minute = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 10, minute++)).toISOString();
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'S', description: null,
    status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, customfield_1: level, updated: now() } };
  const ticket: any = {};
  const requests: string[] = [];
  const state = { failReads: false, onRead: () => {} };
  /** What the ticket stores: a level that is empty or was never sent is the default. */
  const store = (body: any) => {
    Object.assign(ticket, body, { custom_fields: { ...ticket.custom_fields, ...body.custom_fields }, updated_at: now() });
    for (const field of FIELDS) ticket[field] ??= 1;
    if (ticket.custom_fields.cf_note) ticket.custom_fields.cf_note = ticket.custom_fields.cf_note.trim();
  };
  (clients.freshClient as any).client.defaults.adapter = async (config: any) => {
    const method = config.method.toUpperCase();
    if (config.url.includes('_fields')) return { data: { ticket_fields: [] }, status: 200, statusText: 'OK', headers: {}, config };
    const body = config.data ? JSON.parse(config.data) : undefined;
    requests.push(method);
    if (method === 'GET') state.onRead();
    if (method === 'GET' && state.failReads) throw Object.assign(new Error('unavailable'), { response: { status: 400, data: {}, headers: {} } });
    if (method !== 'GET') store(method === 'POST' ? { id: 30, responder_id: null, tags: [], ...body } : body);
    const answer = structuredClone(ticket);
    if (method !== 'GET') for (const field of FIELDS) delete answer[field];
    return { data: { ticket: answer }, status: method === 'POST' ? 201 : 200, statusText: 'OK', headers: {}, config };
  };
  const written: any[] = [];
  Object.assign(clients.jiraClient, {
    getIssue: async () => structuredClone(issue),
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any) => { written.push(fields); Object.assign(issue.fields, structuredClone(fields), { updated: now() }); },
    transitionIssueToStatus: async () => false
  });
  engine.getClients = () => clients;
  return {
    db, issue, ticket, state, link: (): SyncLink => db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!,
    /** A poll of the Jira side; returns the requests it sent to Freshservice. */
    async fromJira(event: Record<string, unknown> = {}) {
      requests.length = 0;
      await engine.handleJiraEvent({ integrationId: 'r', triggerSource: 'POLLING', issue: structuredClone(issue), ...event } as any);
      return requests.splice(0);
    },
    /** A poll of the Freshworks side; returns the fields it wrote to Jira. */
    async fromFresh() {
      await engine.handleFreshEvent({ integrationId: 'r', triggerSource: 'POLLING', ticket: { id: 30 } } as any);
      return written.splice(0);
    },
    editJira(value: string | null) { Object.assign(issue.fields, { customfield_1: value, updated: now() }); },
    editFresh(fields: Record<string, unknown>) { store(fields); },
    /** Two rounds of polls write nothing to either side. */
    async assertSettled(message: string) {
      for (let round = 1; round <= 2; round++) {
        assert.deepEqual(await this.fromFresh(), [], `${message}: Freshworks poll ${round}`);
        assert.ok(!(await this.fromJira()).includes('PUT'), `${message}: Jira poll ${round}`);
      }
    }
  };
}

test('a level sent by a creation or an update is not copied back, and costs no extra request', async t => {
  for (const field of [...FIELDS, 'Impact']) {
    const s = pair(t, [row(field)], 'Silver');
    const plain = pair(t, [row('cf_level')], 'Silver');
    assert.deepEqual(await s.fromJira(), await plain.fromJira(), `${field}: the creation`);
    assert.equal(s.ticket[field.toLowerCase()], 3);
    await s.assertSettled(`${field} created`);
    s.editJira('Bronze');
    assert.ok((await s.fromJira()).includes('PUT'));
    await s.assertSettled(`${field} set to Bronze`);
    s.editJira('Silver');
    plain.editJira('Bronze');
    assert.deepEqual(await s.fromJira(), await plain.fromJira(), `${field}: the update`);
    assert.deepEqual(s.link().metadata?.freshSnapshot?.customFields, { [field]: 3 }, 'the code, as a GET returns it');
    await s.assertSettled(`${field} set to Silver`);
    assert.equal(s.issue.fields.customfield_1, 'Silver');
    // An agent's edit still goes to Jira, also one made right after the write.
    s.editJira('Bronze');
    await s.fromJira();
    s.editFresh({ [field.toLowerCase()]: 3 });
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'Gold' }], field);
  }
});

test('the default Freshservice gives a field the creation did not send is not copied to Jira', async t => {
  const bug = { jiraFilters: [{ field: 'issuetype', operator: 'EQUALS' as const, value: 'Bug' }] };
  for (const [name, over, level] of [['create switch off', { syncOnCreate: false }, 'Gold'], ['condition not met', { condition: bug }, 'Gold'], ['empty Jira field', {}, null]] as const) {
    const s = pair(t, [row('impact', over)], level);
    const sent = await s.fromJira();
    assert.deepEqual([sent[0], sent[1]], ['POST', 'GET'], `${name}: read back right after the creation`);
    assert.equal(s.ticket.impact, 1);
    await s.assertSettled(name);
    assert.equal(s.issue.fields.customfield_1, level, name);
    s.editFresh({ impact: 3 });
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'Gold' }], `${name}: an agent's edit`);
  }
});

test('clearing the Jira field does not bring the Freshservice default back', async t => {
  const s = pair(t, [row('impact'), { jiraField: 'customfield_2', freshField: 'cf_note', direction: 'BIDIRECTIONAL' }], 'Gold');
  await s.fromJira();
  await s.fromFresh();
  s.issue.fields.customfield_2 = 'note  '; // Stored trimmed: the other fields keep the values of the answer.
  s.editJira(null);
  const sent = await s.fromJira();
  assert.deepEqual(sent.slice(sent.indexOf('PUT')), ['PUT', 'GET']);
  assert.equal(s.ticket.impact, 1);
  assert.deepEqual(s.link().metadata?.freshSnapshot?.customFields, { impact: 1, cf_note: 'note' });
  await s.assertSettled('cleared');
  assert.equal(s.issue.fields.customfield_1, null);
});

test('only the standard fields are read back, and a ticket that holds them is taken as it is', async t => {
  const custom = pair(t, [row('custom_fields.impact', { syncOnCreate: false })], 'Gold');
  assert.deepEqual(await custom.fromJira(), await pair(t, [], 'Gold').fromJira());
  // A custom field of the same name, which the answer does contain, is not taken for the standard one.
  const both = pair(t, [row('impact'), { jiraField: 'customfield_2', freshField: 'custom_fields.impact', direction: 'BIDIRECTIONAL' }], 'Bronze');
  both.issue.fields.customfield_2 = 'Some text';
  await both.fromJira();
  await both.fromFresh();
  both.issue.fields.customfield_2 = 'Other text';
  both.editJira('Silver');
  await both.fromJira();
  assert.deepEqual(both.link().metadata?.freshSnapshot?.customFields, { impact: 3, 'custom_fields.impact': 'Other text' });
  await both.assertSettled('beside a custom field');
  assert.equal(both.issue.fields.customfield_1, 'Silver');
});

test('an answer that holds the field is taken as it is', t => {
  const s = pair(t, [row('impact')], null);
  const link = { metadata: {} } as SyncLink;
  recordFreshWrite(link, s.db.getIntegration('r')!, { impact: 'High (ID: 3)' }, { id: 30, impact: 2 });
  assert.deepEqual(link.metadata?.freshSnapshot?.customFields, { impact: 2 });
});

test('the pair is saved before the ticket is read back', async t => {
  const s = pair(t, [row('impact')], null);
  const linked: boolean[] = [];
  s.state.onRead = () => linked.push(Boolean(s.link()));
  await s.fromJira();
  assert.equal(linked[0], true, 'a poll of the new ticket finds the link, and so does a restart');
});

test('a creation that a later run finishes keeps the code that was sent', async t => {
  const s = pair(t, [row('impact'), row('urgency', { jiraField: 'customfield_2' })], 'Silver');
  const save = s.db.saveSyncLink.bind(s.db);
  s.db.saveSyncLink = () => { throw new Error('stopped'); };
  await assert.rejects(s.fromJira(), /stopped/);
  s.db.saveSyncLink = save;
  s.editJira('Bronze'); // Before the pair is linked: the ticket still holds the code of Silver.
  await s.fromJira();
  assert.deepEqual(s.link().metadata?.freshSnapshot?.customFields, { impact: 3, urgency: 1 });
  await s.fromJira();
  await s.assertSettled('recovered');
  assert.deepEqual([s.issue.fields.customfield_1, s.ticket.impact], ['Bronze', 1]);
});

test('a ticket that changed otherwise after the creation does not hold back a Jira edit (LAST_WINS)', async t => {
  const s = pair(t, [row('impact')], 'Gold');
  await s.fromJira();
  s.editJira('Bronze');
  s.editFresh({}); // A note or an attachment: only the update time moves.
  assert.ok((await s.fromJira()).includes('PUT'));
  assert.equal(s.ticket.impact, 1);
});

test('a field that only Freshworks -> Jira maps still reaches Jira with the first poll', async t => {
  for (const condition of [undefined, { freshFilters: [{ field: 'impact', operator: 'IS_NOT_EMPTY' as const, value: '' }] }]) {
    const s = pair(t, [row('impact', { direction: F2J, condition })], null);
    await s.fromJira();
    assert.deepEqual(await s.fromFresh(), [{ customfield_1: 'Bronze' }]);
    await s.assertSettled('mirrored');
  }
});

test('one-way rows of both directions into one pair of fields do not send the value back', async t => {
  const s = pair(t, [row('impact', { direction: J2F }), row('impact', { direction: F2J })], 'Silver');
  await s.fromJira();
  await s.assertSettled('created');
  s.editJira('Bronze');
  await s.fromJira();
  s.editJira('Silver');
  await s.fromJira();
  await s.assertSettled('updated');
  assert.equal(s.issue.fields.customfield_1, 'Silver');
});

test('a read back that fails does not fail the creation or the update', async t => {
  const s = pair(t, [row('impact')], null);
  s.state.failReads = true;
  assert.ok((await s.fromJira()).includes('POST'));
  assert.equal(s.link().freshTicketId, 30, 'the pair is linked');
  s.state.failReads = false;
  s.editJira('Gold');
  await s.fromJira();
  assert.equal(s.ticket.impact, 3);
  // MANUAL: a LAST_WINS poll would need the read of the ticket that fails here.
  s.state.failReads = true;
  s.editJira(null);
  assert.ok((await s.fromJira({ triggerSource: 'MANUAL' })).includes('PUT'));
  assert.equal(s.ticket.impact, 1);
  assert.equal(s.link().metadata?.jiraSnapshot?.customFields?.customfield_1, null, 'the run is recorded as done');
});
