import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { addConnections } from './helpers/connections.js';
import { resolveFreshPriorityToJira, resolveFreshStatusToJira, resolveJiraPriorityToFresh, resolveJiraStatusToFresh } from '../services/sync/statusPriorityMapping.js';

/**
 * Status, priority and user resolution. Status/priority tables are asserted by calling the mapping
 * functions directly; creation defaults, user mapping and explicit-mapping precedence are
 * asserted end to end through handleJiraEvent/handleFreshEvent on the payload sent to the fake clients.
 */
const rule = (over: any = {}): any => ({ id: 'i', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, ...over });

test('Jira→Fresh status: explicit mappings match case-insensitively and win over the heuristic', () => {
  const r = rule({ statusMappings: [{ jiraStatus: 'In Progress', freshStatus: '5' }] });
  assert.equal(resolveJiraStatusToFresh('in PROGRESS', r, false), 5);
  assert.equal(resolveJiraStatusToFresh('In Progress', rule(), false), 3);
});

test('Jira→Fresh status: a FRESH_TO_JIRA mapping is ignored in this direction', () => {
  const r = rule({ statusMappings: [{ jiraStatus: 'Done', freshStatus: 5, direction: 'FRESH_TO_JIRA' }] });
  assert.equal(resolveJiraStatusToFresh('Done', r, false), 4);
});

test('Jira→Fresh status: the creation default applies only on create and beats a matching mapping', () => {
  const r = rule({ statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Backlog', freshStatus: 9, isCreationDefault: true }] });
  assert.equal(resolveJiraStatusToFresh('Open', r, true), 9);
  assert.equal(resolveJiraStatusToFresh('Open', r, false), 2);
  // A FRESH_TO_JIRA creation default is not used on Jira→Fresh creation.
  const oneWay = rule({ statusMappings: [{ jiraStatus: 'x', freshStatus: 7, isCreationDefault: true, direction: 'FRESH_TO_JIRA' }] });
  assert.equal(resolveJiraStatusToFresh('Open', oneWay, true), 2);
});

test('Jira→Fresh status: built-in heuristic is progress/doing/review→3, done/resolved/closed→4, anything else→2', () => {
  for (const [name, expected] of [['In Progress', 3], ['Doing', 3], ['Code Review', 3], ['Done', 4], ['Resolved', 4], ['Closed', 4], ['Open', 2], ['Blocked', 2], ['', 2]] as const) {
    assert.equal(resolveJiraStatusToFresh(name, rule(), false), expected, name);
  }
});

test('Fresh→Jira status: mapping match, JIRA_TO_FRESH mapping ignored, mapping wins over defaults', () => {
  const r = rule({ statusMappings: [{ jiraStatus: 'Waiting', freshStatus: '3' }, { jiraStatus: 'Reopened', freshStatus: 2, direction: 'JIRA_TO_FRESH' }] });
  assert.equal(resolveFreshStatusToJira(3, r), 'Waiting');
  // With Freshworks -> Jira rows, an update leaves a code without its own row alone; a creation still falls back (JFSHD-214).
  assert.equal(resolveFreshStatusToJira(2, r), undefined);
  assert.equal(resolveFreshStatusToJira(2, r, true), 'To Do');
});

test('Fresh→Jira status: built-in 2→To Do, 3→In Progress, 4/5→Done, unknown→undefined', () => {
  for (const [id, expected] of [[2, 'To Do'], [3, 'In Progress'], [4, 'Done'], [5, 'Done'], [6, undefined], [1, undefined]] as const) {
    assert.equal(resolveFreshStatusToJira(id, rule()), expected, String(id));
  }
});

test('Jira→Fresh priority: mapping is case-insensitive, opposite direction ignored, heuristic fallbacks', () => {
  const r = rule({ priorityMappings: [{ jiraPriority: 'Major', freshPriority: '3' }, { jiraPriority: 'Minor', freshPriority: 4, direction: 'FRESH_TO_JIRA' }] });
  assert.equal(resolveJiraPriorityToFresh('MAJOR', r), 3);
  assert.equal(resolveJiraPriorityToFresh('Minor', r), 2);
  for (const [name, expected] of [['Highest', 4], ['Blocker', 4], ['Urgent', 4], ['High', 3], ['Critical', 3], ['Low', 1], ['Trivial', 1], ['Medium', 2], ['Whatever', 2]] as const) {
    assert.equal(resolveJiraPriorityToFresh(name, rule()), expected, name);
  }
});

test('Fresh→Jira priority: mapping match, opposite direction ignored, built-in 1/2/3/4 fallbacks', () => {
  const r = rule({ priorityMappings: [{ jiraPriority: 'Major', freshPriority: '3' }, { jiraPriority: 'Minor', freshPriority: 1, direction: 'JIRA_TO_FRESH' }] });
  assert.equal(resolveFreshPriorityToJira(3, r), 'Major');
  assert.equal(resolveFreshPriorityToJira(1, r), 'Low');
  for (const [id, expected] of [[1, 'Low'], [2, 'Medium'], [3, 'High'], [4, 'Highest'], [9, 'Medium']] as const) {
    assert.equal(resolveFreshPriorityToJira(id, rule()), expected, String(id));
  }
});

// ---------------------------------------------------------------------------------------------
// End-to-end through the handlers
// ---------------------------------------------------------------------------------------------

function fixture(t: TestContext, over: any = {}, linked = false) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  const r = rule({ name: 'rule', syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, ...ids, ...over });
  db.saveIntegration(r);
  if (linked) db.saveSyncLink({ id: 'pair', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, metadata: {
    jiraSnapshot: { summary: 'subject', description: '', status: 'Open', priority: 'Medium', assignee: undefined, customFields: {} },
    freshSnapshot: { summary: 'subject', description: '<p>body</p>', status: 2, priority: 2, assignee: null, customFields: {} } } } as any);
  db.getJiraConnectionConfig = () => ({}) as any;
  db.getFreshConnectionConfig = () => ({}) as any;
  const freshCreates: any[] = [], freshUpdates: any[] = [], jiraCreates: any[] = [], jiraUpdates: any[] = [], transitions: string[] = [], emailLookups: string[] = [];
  const jira: any = {
    getIssue: async () => ({ key: 'P-1', fields: { description: null, status: { name: 'Open' } } }),
    createIssue: async (params: any) => { jiraCreates.push(params); return { id: '1', key: 'P-1' }; },
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_: string, fields: any) => { jiraUpdates.push(fields); },
    transitionIssueToStatus: async (_: string, status: string) => { transitions.push(status); return true; },
    createRemoteLink: async () => ({}), addComment: async () => ({ id: 'c' })
  };
  const fresh: any = {
    addNote: async () => ({ id: 1 }),
    getTicketUrl: () => 'https://fresh.invalid/tickets/1',
    getRemoteLinkBranding: () => ({ applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' }),
    getTicket: async () => ({ id: 1, subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null }),
    createTicket: async (params: any) => { freshCreates.push(params); return { id: 1, subject: params.subject, status: params.status, priority: params.priority }; },
    updateTicket: async (_: number, payload: any) => { freshUpdates.push(payload); return { id: 1, ...payload }; },
    findAgentByEmail: async (email: string) => { emailLookups.push(email); return email === 'known@example.invalid' ? { id: 55 } : null; }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  const issue = (fields: any = {}) => ({ id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject', description: null,
    assignee: null, status: { name: 'Open' }, priority: { name: 'Medium' }, ...fields } });
  const ticket = (fields: any = {}) => ({ id: 1, subject: 'subject', description: '<p>body</p>', status: 2, priority: 2, responder_id: null, ...fields });
  return { engine, db, freshCreates, freshUpdates, jiraCreates, jiraUpdates, transitions, emailLookups, issue, ticket,
    // The winning side's policy keeps the LAST_WINS timestamp comparison (no timestamps in these fixtures) out of the way.
    jiraEvent: (fields?: any) => { db.saveIntegration({ ...r, conflictResolution: 'JIRA_WINS' }); return engine.handleJiraEvent({ issue: issue(fields), triggerSource: 'POLLING' }); },
    freshEvent: (fields?: any) => { db.saveIntegration({ ...r, conflictResolution: 'FRESH_WINS' }); return engine.handleFreshEvent({ ticket: ticket(fields), triggerSource: 'POLLING' }); } };
}

test('create Jira→Fresh: the creation-default status is sent, otherwise the heuristic result', async t => {
  const withDefault = fixture(t, { statusMappings: [{ jiraStatus: 'Backlog', freshStatus: 9, isCreationDefault: true }] });
  await withDefault.jiraEvent({ status: { name: 'In Progress' } });
  assert.equal(withDefault.freshCreates[0].status, 9);
  const without = fixture(t);
  await without.jiraEvent({ status: { name: 'In Progress' } });
  assert.equal(without.freshCreates[0].status, 3);
});

test('create Jira→Fresh: a FRESH_TO_JIRA creation-default mapping is not applied', async t => {
  const f = fixture(t, { statusMappings: [{ jiraStatus: 'Backlog', freshStatus: 9, isCreationDefault: true, direction: 'FRESH_TO_JIRA' }] });
  await f.jiraEvent({ status: { name: 'In Progress' } });
  assert.equal(f.freshCreates[0].status, 3);
});

test('update Jira→Fresh: a changed status and priority are sent through the explicit mappings', async t => {
  const f = fixture(t, { statusMappings: [{ jiraStatus: 'Done', freshStatus: 5 }], priorityMappings: [{ jiraPriority: 'High', freshPriority: 4 }] }, true);
  await f.jiraEvent({ status: { name: 'Done' }, priority: { name: 'High' } });
  assert.deepEqual(f.freshUpdates, [{ status: 5, priority: 4 }]);
});

test('update Fresh→Jira: mapped status transitions the issue; unknown status triggers no transition', async t => {
  const mapped = fixture(t, { statusMappings: [{ jiraStatus: 'Waiting', freshStatus: 3 }] }, true);
  await mapped.freshEvent({ status: 3 });
  assert.deepEqual(mapped.transitions, ['Waiting']);
  const unknown = fixture(t, {}, true);
  await unknown.freshEvent({ status: 17 });
  assert.deepEqual(unknown.transitions, []);
});

test('update Fresh→Jira: a changed priority is sent as the mapped Jira priority name', async t => {
  const f = fixture(t, { priorityMappings: [{ jiraPriority: 'Major', freshPriority: 3 }] }, true);
  await f.freshEvent({ priority: 3 });
  assert.deepEqual(f.jiraUpdates, [{ priority: { name: 'Major' } }]);
});

const assignee = { accountId: 'acc-1', emailAddress: 'known@example.invalid' };

test('Jira→Fresh assignee: an explicit userMappings entry wins and skips the email lookup', async t => {
  const f = fixture(t, { userSync: { autoMapByEmail: true, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] } }, true);
  await f.jiraEvent({ assignee });
  assert.deepEqual(f.freshUpdates, [{ responderId: 77 }]);
  assert.deepEqual(f.emailLookups, []);
});

test('Jira→Fresh assignee: a userMappings entry also matches by e-mail, case-insensitively', async t => {
  const f = fixture(t, { userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'other', jiraEmail: 'KNOWN@example.invalid', freshUserId: 78 }] } }, true);
  await f.jiraEvent({ assignee });
  assert.deepEqual(f.freshUpdates, [{ responderId: 78 }]);
});

test('Jira→Fresh assignee: autoMapByEmail resolves through the Freshworks findAgentByEmail lookup', async t => {
  const f = fixture(t, { userSync: { autoMapByEmail: true, userMappings: [] } }, true);
  await f.jiraEvent({ assignee });
  assert.deepEqual(f.emailLookups, ['known@example.invalid']);
  assert.deepEqual(f.freshUpdates, [{ responderId: 55 }]);
});

test('Jira→Fresh assignee: no match sends no responder; unassigned does not clear it; fallbackFreshUserId fills the gap', async t => {
  const miss = fixture(t, { userSync: { autoMapByEmail: true, userMappings: [] } }, true);
  await miss.jiraEvent({ assignee: { accountId: 'x', emailAddress: 'nobody@example.invalid' }, summary: 'changed' });
  assert.deepEqual(miss.emailLookups, ['nobody@example.invalid']);
  assert.deepEqual(miss.freshUpdates, [{ subject: 'changed' }]);

  const withFallback = fixture(t, { userSync: { autoMapByEmail: true, userMappings: [], fallbackFreshUserId: 90 } }, true);
  await withFallback.jiraEvent({ assignee: { accountId: 'x', emailAddress: 'nobody@example.invalid' } });
  assert.deepEqual(withFallback.freshUpdates, [{ responderId: 90 }]);

  const unassigned = fixture(t, { userSync: { autoMapByEmail: true, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] } }, true);
  await unassigned.jiraEvent({ assignee: null, summary: 'changed' });
  assert.deepEqual(unassigned.freshUpdates, [{ subject: 'changed' }]);
});

test('Jira→Fresh assignee: an explicit responder_id field mapping takes precedence over the implicit resolver', async t => {
  const fieldMappings = [{ jiraField: 'customfield_1', freshField: 'responder_id', direction: 'JIRA_TO_FRESH' }];
  const f = fixture(t, { fieldMappings, userSync: { autoMapByEmail: true, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] } }, true);
  await f.jiraEvent({ assignee });
  assert.deepEqual(f.freshUpdates, []);
  assert.deepEqual(f.emailLookups, []);
});

test('Jira→Fresh assignee: on create the mapped responder is sent to createTicket', async t => {
  const f = fixture(t, { userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] } });
  await f.jiraEvent({ assignee });
  assert.equal(f.freshCreates[0].responderId, 77);
});

test('Fresh→Jira assignee: a userMappings hit sets the Jira assignee on update and on create', async t => {
  const userSync = { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] };
  const linked = fixture(t, { userSync }, true);
  await linked.freshEvent({ responder_id: 77 });
  assert.deepEqual(linked.jiraUpdates, [{ assignee: { accountId: 'acc-1' } }]);
  const created = fixture(t, { userSync });
  await created.freshEvent({ responder_id: 77 });
  assert.equal(created.jiraCreates[0].assigneeAccountId, 'acc-1');
});

test('Fresh→Jira assignee: a miss sends no assignee; fallbackJiraAccountId applies; autoMapByEmail has no effect in this direction', async t => {
  const userSync = { autoMapByEmail: true, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] };
  const miss = fixture(t, { userSync }, true);
  await miss.freshEvent({ responder_id: 99, subject: 'changed' });
  assert.deepEqual(miss.jiraUpdates, [{ summary: 'changed' }]);
  assert.deepEqual(miss.emailLookups, []);

  const withFallback = fixture(t, { userSync: { ...userSync, fallbackJiraAccountId: 'fallback' } }, true);
  await withFallback.freshEvent({ responder_id: 99 });
  assert.deepEqual(withFallback.jiraUpdates, [{ assignee: { accountId: 'fallback' } }]);
});

test('Fresh→Jira assignee: an explicit assignee field mapping takes precedence over userMappings', async t => {
  const fieldMappings = [{ jiraField: 'assignee', freshField: 'custom_fields.agent', direction: 'FRESH_TO_JIRA' }];
  const f = fixture(t, { fieldMappings, userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'acc-1', freshUserId: 77 }] } }, true);
  await f.freshEvent({ responder_id: 77 });
  assert.deepEqual(f.jiraUpdates, []);
});
