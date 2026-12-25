import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import { freshdeskConversation, freshdeskTicket } from './helpers/freshResponses.js';
import type { IntegrationRule } from '../types/index.js';

/** Read-only rule preview: mapping output, scope/filter skips, link diffs, and proof that nothing is written. */

const rule = (over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }, { jiraStatus: 'In Progress', freshStatus: 3 }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'Low', freshPriority: 1 }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, createdAt: '', updatedAt: '', ...over
});

const jiraIssue = (over: any = {}): any => ({ id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Printer broken',
  description: null, assignee: null, status: { name: 'In Progress' }, priority: { name: 'High' }, ...over } });

const freshTicket = (over: any = {}): any => ({ id: 5, subject: 'VPN down', description: '<p>cannot connect</p>', status: 3, priority: 3, responder_id: null,
  type: 'Incident', ...over });

/** A client whose reads come from `reads`; any other method is a write and throws. */
function readOnlyClient(reads: Record<string, (...args: any[]) => any>): any {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in reads) return reads[prop];
      return () => { throw new Error(`Preview attempted a write: ${prop}`); };
    }
  });
}

const TABLES = ['sync_links', 'sync_logs', 'creation_intents', 'side_effect_intents', 'queue_jobs'];
const counts = (db: AppDatabase) => Object.fromEntries(TABLES.map(table =>
  [table, ((db as any).db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]));

function fixture(t: TestContext, ruleOver: Partial<IntegrationRule> = {}, remote: { issue?: any; ticket?: any; jql?: boolean; editMeta?: any; editMetaError?: Error; createMeta?: any; comments?: any[]; conversations?: any[]; dateTimezone?: string; freshdesk?: boolean } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, rule(ruleOver), remote.freshdesk
    ? { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db, { config: { platform: 'freshdesk', domain: 'test.freshdesk.com' } }) }
    : undefined);
  const integration = db.getIntegration('i')!;
  const jiraClient = readOnlyClient({ getIssue: async () => remote.issue ?? jiraIssue(), matchesIssueJql: async () => remote.jql ?? true,
    getEditMeta: async () => { if (remote.editMetaError) throw remote.editMetaError; return remote.editMeta ?? {}; }, getCreateFieldMeta: async () => remote.createMeta,
    getComments: async () => remote.comments ?? [] });
  const freshClient = readOnlyClient({ getTicket: async () => remote.ticket ?? freshTicket(), getConversations: async () => remote.conversations ?? [],
    dateTimezone: remote.dateTimezone as any, getTimedDateFields: async () => new Set(['due']) });
  const clients = { jiraClient, freshClient, ...ids };
  const link = (over: any = {}) => db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, ...over, ...ids } as any);
  const run = async (input: { jiraKey?: string; freshTicketId?: number }) => {
    const before = counts(db);
    const result = await previewRule(db, clients, integration, input);
    assert.deepEqual(counts(db), before, 'preview must not change any table');
    return result;
  };
  return { db, run, link, ids };
}

const field = (result: { fields: any[] }, name: string) => result.fields.find(f => f.field === name);

test('J->F create maps summary, status, priority and custom fields without writing', async t => {
  const f = fixture(t, {
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'custom_fields.cf_site', direction: 'JIRA_TO_FRESH' }],
    freshDepartmentId: 9, freshCustomFieldForIssueKey: 'cf_jira_key'
  }, { issue: jiraIssue({ customfield_1: 'Kyiv' }) });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.equal(result.direction, 'JIRA_TO_FRESH');
  assert.deepEqual(result.source, { system: 'jira', id: 'P-1', title: 'Printer broken' });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notPreviewed, ['comments', 'attachments', 'inline images', 'subtasks']);
  assert.equal(field(result, 'subject').proposed, 'Printer broken');
  assert.equal(field(result, 'status').proposed, 3);
  assert.equal(field(result, 'priority').proposed, 3);
  assert.equal(field(result, 'department_id').proposed, 9);
  assert.equal(field(result, 'custom_fields.cf_site').proposed, 'Kyiv');
  assert.equal(field(result, 'custom_fields.cf_jira_key').proposed, 'P-1');
  assert.ok(result.fields.every(x => x.changes && x.current === undefined));
});

test('J->F create lists no department, group, product or workspace the rule does not set', async t => {
  const result = await fixture(t).run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.deepEqual(result.fields.map(row => row.field), ['subject', 'description', 'status', 'priority']);
});

test('J->F create proposes the product of the rule and never its company, which Freshdesk takes from the requester (JFSHD-199)', async t => {
  const f = fixture(t, { freshCompanyId: 5, freshProductId: 6 });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.equal(field(result, 'product_id').proposed, 6);
  assert.equal(field(result, 'company_id'), undefined);
});

test('J->F create proposes the workspace of the rule among the create fields (JFSHD-190)', async t => {
  const f = fixture(t, { freshWorkspaceId: 3 });
  assert.equal(field(await f.run({ jiraKey: 'P-1' }), 'workspace_id').proposed, 3);
  const none = fixture(t, {});
  assert.equal(field(await none.run({ jiraKey: 'P-1' }), 'workspace_id'), undefined);
});

test('F->J: a ticket of another workspace is outside the rule scope, and a linked one is not (JFSHD-190)', async t => {
  for (const [ticket, action] of [[{ workspace_id: 3 }, 'CREATE'], [{ workspace_id: 4 }, 'SKIP'], [{ workspace_id: null }, 'SKIP'], [{}, 'SKIP']] as const) {
    const f = fixture(t, { freshWorkspaceId: 3 }, { ticket: freshTicket(ticket) });
    const result = await f.run({ freshTicketId: 5 });
    assert.equal(result.action, action, JSON.stringify(ticket));
    if (action === 'SKIP') assert.match(result.reasons.join(), /outside the rule scope \(ticket type, department, group, company, product or workspace does not match\)/);
  }
  const linked = fixture(t, { freshWorkspaceId: 3 }, { ticket: freshTicket({ workspace_id: 4 }) });
  linked.link();
  assert.notEqual((await linked.run({ freshTicketId: 5 })).action, 'SKIP');
});

test('F->J: a ticket of another company or product is outside the rule scope', async t => {
  for (const [ticket, action] of [[{ company_id: 5, product_id: 6 }, 'CREATE'], [{ company_id: 7, product_id: 6 }, 'SKIP'], [{ company_id: 5, product_id: 7 }, 'SKIP']] as const) {
    const f = fixture(t, { freshCompanyId: 5, freshProductId: 6 }, { ticket: freshTicket(ticket) });
    const result = await f.run({ freshTicketId: 5 });
    assert.equal(result.action, action, JSON.stringify(ticket));
    if (action === 'SKIP') assert.match(result.reasons.join(), /outside the rule scope \(ticket type, department, group, company, product or workspace does not match\)/);
  }
});

test('J->F linked shows a diff against the current ticket and marks equal fields as unchanged', async t => {
  const f = fixture(t, {}, { issue: jiraIssue(), ticket: freshTicket({ id: 5, subject: 'Old subject', description: '', status: 3, priority: 1 }) });
  f.link();
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'UPDATE');
  assert.deepEqual(result.target, { id: '5' });
  assert.ok(result.reasons.some(r => r.includes('full sync')));
  assert.equal(field(result, 'subject').changes, true);
  assert.equal(field(result, 'subject').current, 'Old subject');
  assert.equal(field(result, 'status').changes, false);
  assert.equal(field(result, 'priority').changes, true);
  assert.equal(field(result, 'priority').current, 1);
});

test('J->F linked: Jira holding only our "[Image: X]" text for a Freshworks image is no description change (JFSHD-100)', async t => {
  const html = '<p>The app shows:</p><p><img src="https://test.freshservice.com/helpdesk/attachments/42" data-id="42" alt="error screen.png"></p>';
  const lossyIssue = (text: string) => jiraIssue({ description: { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'The app shows:' }] },
    { type: 'paragraph', content: [{ type: 'text', text }] }
  ] } });
  const f = fixture(t, {}, { issue: lossyIssue('[Image: error screen.png]'), ticket: freshTicket({ description: html }) });
  f.link();
  const description = field(await f.run({ jiraKey: 'P-1' }), 'description');
  assert.equal(description.current, html);
  assert.equal(description.changes, false, `preview proposes ${description.proposed}`);

  // A genuine Jira edit of the placeholder is still a change.
  const edited = fixture(t, {}, { issue: lossyIssue('[Image: error screen.png] and more'), ticket: freshTicket({ description: html }) });
  edited.link();
  assert.equal(field(await edited.run({ jiraKey: 'P-1' }), 'description').changes, true);
});

test('J->F ticket type: the preview reports the Freshservice refusal of a type change and lists the type a create sends (JFSHD-204)', async t => {
  const typeMapping: Partial<IntegrationRule> = { fieldMappings: [{ jiraField: 'customfield_type', freshField: 'type', direction: 'JIRA_TO_FRESH' }] };
  const refusal = 'Freshservice ticket type cannot be changed by a field mapping; verify the target record type';
  // Freshservice, linked: a differing type fails the whole update, an equal one (ignoring case) is not written.
  const differs = fixture(t, typeMapping, { issue: jiraIssue({ customfield_type: 'Service Request' }) });
  differs.link();
  const refused = await differs.run({ jiraKey: 'P-1' });
  assert.equal(refused.action, 'UPDATE');
  assert.deepEqual(refused.errors, [refusal]);
  assert.deepEqual(field(refused, 'type'), { field: 'type', current: 'Incident', proposed: 'Service Request', changes: true });
  const equal = fixture(t, typeMapping, { issue: jiraIssue({ customfield_type: 'incident' }) });
  equal.link();
  const kept = await equal.run({ jiraKey: 'P-1' });
  assert.deepEqual(kept.errors, []);
  assert.equal(field(kept, 'type').changes, false);
  const untyped = fixture(t, typeMapping, { issue: jiraIssue({ customfield_type: 'Incident' }), ticket: freshTicket({ type: null }) });
  untyped.link();
  assert.deepEqual((await untyped.run({ jiraKey: 'P-1' })).errors, [refusal]);
  // Freshservice, create: createTicket sends no type, neither the rule's nor the mapped one.
  const created = await fixture(t, { ...typeMapping, freshTicketType: 'Incident' }, { issue: jiraIssue({ customfield_type: 'incident' }) }).run({ jiraKey: 'P-1' });
  assert.equal(created.action, 'CREATE');
  assert.deepEqual(created.errors, []);
  assert.equal(field(created, 'type'), undefined);
  // Freshdesk: an update writes the mapped type; a create sends the rule's type, else the mapped one.
  const desk = fixture(t, typeMapping, { issue: jiraIssue({ customfield_type: 'Problem' }), freshdesk: true });
  desk.link();
  const deskUpdate = await desk.run({ jiraKey: 'P-1' });
  assert.deepEqual(deskUpdate.errors, []);
  assert.deepEqual(field(deskUpdate, 'type'), { field: 'type', current: 'Incident', proposed: 'Problem', changes: true });
  const deskMapped = await fixture(t, typeMapping, { issue: jiraIssue({ customfield_type: 'Problem' }), freshdesk: true }).run({ jiraKey: 'P-1' });
  assert.equal(field(deskMapped, 'type').proposed, 'Problem');
  const deskRule = await fixture(t, { ...typeMapping, freshTicketType: 'Question' }, { issue: jiraIssue({ customfield_type: 'question' }), freshdesk: true }).run({ jiraKey: 'P-1' });
  assert.deepEqual(deskRule.errors, []);
  assert.equal(field(deskRule, 'type').proposed, 'Question');
});

test('J->F linked under FRESH_WINS notes that polling writes are blocked', async t => {
  const f = fixture(t, { conflictResolution: 'FRESH_WINS' });
  f.link();
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'UPDATE');
  assert.ok(result.reasons.some(r => r.includes('FRESH_WINS') && r.includes('manual sync')));
});

test('F->J create maps the ticket to a Jira issue without writing', async t => {
  const f = fixture(t, { freshTicketType: 'Incident', jiraCustomFieldForTicketId: 'customfield_20' });
  const result = await f.run({ freshTicketId: 5 });
  assert.equal(result.action, 'CREATE');
  assert.equal(result.direction, 'FRESH_TO_JIRA');
  assert.deepEqual(result.source, { system: 'fresh', id: '5', title: 'VPN down' });
  assert.deepEqual(result.errors, []);
  assert.equal(field(result, 'summary').proposed, 'VPN down');
  assert.equal(field(result, 'status').proposed, 'In Progress');
  assert.equal(field(result, 'priority').proposed, 'High');
  assert.equal(field(result, 'customfield_20').proposed, '5');
});

test('F->J linked diffs against the current Jira issue', async t => {
  const f = fixture(t, {}, {
    ticket: freshTicket({ subject: 'VPN down', description: '' }),
    issue: jiraIssue({ summary: 'Different', status: { name: 'in progress' }, priority: { name: 'High' } })
  });
  f.link();
  const result = await f.run({ freshTicketId: 5 });
  assert.equal(result.action, 'UPDATE');
  assert.deepEqual(result.target, { id: 'P-1' });
  assert.equal(field(result, 'summary').changes, true);
  assert.equal(field(result, 'status').changes, false);
  assert.equal(field(result, 'priority').changes, false);
});

test('F->J linked: a rate limit on the edit screen is reported in errors, not thrown', async t => {
  const f = fixture(t, { fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_tier', direction: 'BIDIRECTIONAL' }] as any }, {
    ticket: freshTicket({ custom_fields: { cf_tier: 'Gold' } }),
    editMetaError: Object.assign(new Error('HTTP 429 Too Many Requests'), { response: { status: 429 } })
  });
  f.link();
  const result = await f.run({ freshTicketId: 5 });
  assert.equal(result.action, 'UPDATE');
  assert.ok(result.errors.some(error => error.includes('429')), JSON.stringify(result.errors));
  assert.equal(field(result, 'customfield_1').proposed, 'Gold', 'the value is shown as mapped');
});

test('F->J linked under JIRA_WINS notes that polling writes are blocked', async t => {
  const f = fixture(t, { conflictResolution: 'JIRA_WINS' });
  f.link();
  const result = await f.run({ freshTicketId: 5 });
  assert.ok(result.reasons.some(r => r.includes('JIRA_WINS') && r.includes('manual sync')));
});

test('a record failing the trigger filter is skipped with no fields', async t => {
  const f = fixture(t, { triggerFilters: { jiraFilters: { all: [{ field: 'summary', operator: 'CONTAINS', value: 'nomatch' }] } } as any });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'SKIP');
  assert.deepEqual(result.fields, []);
  assert.ok(result.reasons.some(r => r.includes('trigger filter')));
});

test('a grouped trigger filter skips the record and the reason describes the group', async t => {
  const f = fixture(t, { triggerFilters: { jiraFilters: [{ match: 'ANY', conditions: [
    { field: 'summary', operator: 'CONTAINS', value: 'nomatch' }, { field: 'description', operator: 'IS_NOT_EMPTY', value: '' }] }] } });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'SKIP');
  assert.ok(result.reasons.some(r => r.includes('(summary CONTAINS "nomatch" OR description IS_NOT_EMPTY)')));
});

test('a Jira JQL mismatch skips the record', async t => {
  const f = fixture(t, { filterJiraJql: 'labels = x' }, { jql: false });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'SKIP');
  assert.ok(result.reasons.some(r => r.includes('JQL')));
});

test('out-of-scope records are skipped', async t => {
  const jira = fixture(t, {}, { issue: jiraIssue({ issuetype: { name: 'Bug' } }) });
  const a = await jira.run({ jiraKey: 'P-1' });
  assert.equal(a.action, 'SKIP');
  assert.ok(a.reasons.some(r => r.includes('Issue type')));
  const fresh = fixture(t, { freshTicketType: 'Service Request' });
  const b = await fresh.run({ freshTicketId: 5 });
  assert.equal(b.action, 'SKIP');
  assert.ok(b.reasons.some(r => r.includes('outside the rule scope')));
});

test('a disabled rule is still previewed with a note', async t => {
  const f = fixture(t, { enabled: false });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.ok(result.reasons.includes('Rule is disabled; automatic sync will not run'));
  assert.ok(result.fields.length > 0);
});

test('an empty subject is reported in errors instead of thrown', async t => {
  const f = fixture(t, {}, { issue: jiraIssue({ summary: '' }) });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.ok(result.errors.some(e => e.includes('subject is required')));
  const g = fixture(t, {}, { ticket: freshTicket({ subject: '' }) });
  const other = await g.run({ freshTicketId: 5 });
  assert.ok(other.errors.some(e => e.includes('summary is required')));
});

test('a record linked under another rule is skipped', async t => {
  const f = fixture(t);
  f.db.saveIntegration({ ...rule({ id: 'other', name: 'other' }), ...f.ids });
  f.link({ integrationId: 'other' });
  const jira = await f.run({ jiraKey: 'P-1' });
  assert.equal(jira.action, 'SKIP');
  assert.ok(jira.reasons.some(r => r.includes('another integration')));
  const fresh = await f.run({ freshTicketId: 5 });
  assert.equal(fresh.action, 'SKIP');
  assert.ok(fresh.reasons.some(r => r.includes('another integration')));
});

test('a record unlinked with re-creation suppressed is skipped, also under a moved Jira key (JFSHD-108)', async t => {
  const f = fixture(t);
  f.link();
  assert.equal(f.db.unlinkSyncLink('i', 'l1', 'P-1', 5, { suppressRediscovery: true, reason: 'test' }).status, 'removed');
  for (const [input, pattern] of [
    [{ jiraKey: 'P-1' }, /Jira issue P-1 was unlinked with re-creation suppressed/],
    [{ freshTicketId: 5 }, /Freshworks ticket #5 was unlinked with re-creation suppressed/]
  ] as const) {
    const result = await f.run(input);
    assert.equal(result.action, 'SKIP', JSON.stringify(input));
    assert.match(result.reasons.join(' '), pattern);
    assert.deepEqual(result.fields, []);
  }
});

test('a Jira issue moved after a suppressed unlink is skipped by its issue id', async t => {
  const f = fixture(t, {}, { issue: { ...jiraIssue(), key: 'P-9' } });
  f.link();
  f.db.unlinkSyncLink('i', 'l1', 'P-1', 5, { suppressRediscovery: true, reason: 'test' });
  const result = await f.run({ jiraKey: 'P-9' });
  assert.equal(result.action, 'SKIP');
  assert.match(result.reasons.join(' '), /P-9 was unlinked with re-creation suppressed/);
});

test('a record linked through another connection to the same site is previewed as SKIP', async t => {
  const f = fixture(t);
  // Default configs: the same Jira site and Freshworks account as the rule's own connections.
  f.db.saveIntegration({ ...rule({ id: 'old', name: 'old', enabled: false }), jiraConnectionId: addJiraConnection(f.db), freshConnectionId: addFreshConnection(f.db) });
  f.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, lastSyncedAt: '' });
  for (const input of [{ jiraKey: 'P-1' }, { freshTicketId: 5 }]) {
    const result = await f.run(input);
    assert.equal(result.action, 'SKIP');
    assert.deepEqual(result.fields, []);
    assert.ok(result.reasons.some(r => /Not creating a duplicate/.test(r)), JSON.stringify(result.reasons));
  }
});

test('another rule\'s creation intent on the same connections does not turn a same-site SKIP into CREATE', async t => {
  const f = fixture(t);
  f.db.saveIntegration({ ...rule({ id: 'old', name: 'old', enabled: false }), jiraConnectionId: addJiraConnection(f.db), freshConnectionId: addFreshConnection(f.db) });
  f.db.saveIntegration({ ...rule({ id: 'third', name: 'third', enabled: false }), jiraConnectionId: f.ids.jiraConnectionId, freshConnectionId: f.ids.freshConnectionId });
  f.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, lastSyncedAt: '' });
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'third', f.ids.jiraConnectionId);
  f.db.beginCreationIntent('FRESH_TO_JIRA', '5', 'third', f.ids.freshConnectionId);
  for (const input of [{ jiraKey: 'P-1' }, { freshTicketId: 5 }]) {
    const result = await f.run(input);
    assert.equal(result.action, 'SKIP', JSON.stringify(input));
    assert.deepEqual(result.fields, []);
    assert.ok(result.reasons.some(r => /Not creating a duplicate/.test(r)), JSON.stringify(result.reasons));
  }
});

test('a record a same-site connection created and never linked is previewed as SKIP, not CREATE', async t => {
  const f = fixture(t);
  const oldJira = addJiraConnection(f.db);
  const oldFresh = addFreshConnection(f.db);
  f.db.saveIntegration({ ...rule({ id: 'old', name: 'old', enabled: false }), jiraConnectionId: oldJira, freshConnectionId: oldFresh });
  // P-1 was created from ticket #77 and ticket #5 from P-77, both through the old rule's sibling connections.
  f.db.beginCreationIntent('FRESH_TO_JIRA', '77', 'old', oldFresh);
  f.db.setCreationIntentResult('FRESH_TO_JIRA', '77', { id: '1', key: 'P-1' }, oldFresh);
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-77', 'old', oldJira);
  f.db.setCreationIntentResult('JIRA_TO_FRESH', 'P-77', { id: 5 }, oldJira);
  const cases: Array<[{ jiraKey?: string; freshTicketId?: number }, RegExp]> = [
    [{ jiraKey: 'P-1' }, /Jira issue P-1 was created from Freshworks ticket #77/],
    [{ freshTicketId: 5 }, /Freshworks ticket #5 was created from Jira issue P-77/]
  ];
  for (const [input, pattern] of cases) {
    const result = await f.run(input);
    assert.equal(result.action, 'SKIP', JSON.stringify(input));
    assert.deepEqual(result.fields, []);
    assert.ok(result.reasons.some(r => pattern.test(r)), JSON.stringify(result.reasons));
  }
});

test('title templates: CREATE shows the rendered title and UPDATE the title without this pair\'s creation affix (JFSHD-110)', async t => {
  const titleTemplates = { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' };
  // CREATE: the shared create builders render the template.
  const created = fixture(t, { titleTemplates });
  assert.equal(field(await created.run({ jiraKey: 'P-1' }), 'subject').proposed, '[P-1] Printer broken');
  assert.equal(field(await created.run({ freshTicketId: 5 }), 'summary').proposed, '[FS-#5] VPN down');

  // UPDATE J->F: the Jira summary loses the affix rendered with this pair's ticket id; equal to the ticket subject, so no change.
  const toFresh = fixture(t, { titleTemplates }, { issue: jiraIssue({ summary: '[FS-#5] VPN down' }), ticket: freshTicket({ subject: 'VPN down' }) });
  toFresh.link();
  const subject = field(await toFresh.run({ jiraKey: 'P-1' }), 'subject');
  assert.deepEqual([subject.proposed, subject.changes], ['VPN down', false]);

  // UPDATE F->J: the Freshworks subject loses the affix rendered with this pair's Jira key.
  const toJira = fixture(t, { titleTemplates }, { ticket: freshTicket({ subject: '[P-1] Printer broken', description: '' }), issue: jiraIssue({ summary: 'Old' }) });
  toJira.link();
  const summary = field(await toJira.run({ freshTicketId: 5 }), 'summary');
  assert.deepEqual([summary.proposed, summary.changes], ['Printer broken', true]);

  // Another record's affix is not stripped.
  const other = fixture(t, { titleTemplates }, { ticket: freshTicket({ subject: '[P-2] Printer broken', description: '' }) });
  other.link();
  assert.equal(field(await other.run({ freshTicketId: 5 }), 'summary').proposed, '[P-2] Printer broken');
});

test('labels <-> tags: CREATE shows the filtered list and UPDATE the full-sync union, unchanged when the set is equal (JFSHD-110)', async t => {
  const labelTagFilter = { mode: 'DENY' as const, patterns: ['*-escalation'] };
  const fieldMappings = [{ jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' as const }];
  // CREATE: the filter keeps the routing label or tag out.
  const created = fixture(t, { fieldMappings, labelTagFilter }, { issue: jiraIssue({ labels: ['a', 'jira-escalation'] }), ticket: freshTicket({ tags: ['b', 'freshworks-escalation'] }) });
  assert.deepEqual(field(await created.run({ jiraKey: 'P-1' }), 'tags').proposed, ['a']);
  assert.deepEqual(field(await created.run({ freshTicketId: 5 }), 'labels').proposed, ['b']);

  /** A linked pair; its baseline does not matter, since the UPDATE preview shows a full sync. */
  const linked = (remote: { issue: any; ticket: any }) => {
    const f = fixture(t, { fieldMappings, labelTagFilter }, remote);
    f.link({ metadata: { jiraSnapshot: { customFields: { labels: ['a'] } }, freshSnapshot: { customFields: { tags: ['a', 'b'] } } } });
    return f;
  };

  // J->F: like a forced sync, the managed labels are added to the ticket's own tags; nothing is removed.
  const toFresh = linked({ issue: jiraIssue({ labels: ['a', 'b', 'jira-escalation'] }), ticket: freshTicket({ tags: ['a', 'x', 'freshworks-escalation'] }) });
  const tags = field(await toFresh.run({ jiraKey: 'P-1' }), 'tags');
  assert.deepEqual([tags.current, tags.proposed, tags.changes], [['a', 'x', 'freshworks-escalation'], ['a', 'x', 'freshworks-escalation', 'b'], true]);

  // F->J: tag "c" is added; label "b", gone from the ticket since the baseline, is not removed by a full sync.
  const toJira = linked({ ticket: freshTicket({ tags: ['a', 'c'] }), issue: jiraIssue({ labels: ['a', 'b', 'jira-escalation'] }) });
  const labels = field(await toJira.run({ freshTicketId: 5 }), 'labels');
  assert.deepEqual([labels.proposed, labels.changes], [['a', 'b', 'jira-escalation', 'c'], true]);

  // Only the order differs: no change.
  const reordered = linked({ issue: jiraIssue({ labels: ['b', 'a'] }), ticket: freshTicket({ tags: ['a', 'b'] }) });
  assert.equal(field(await reordered.run({ jiraKey: 'P-1' }), 'tags').changes, false);
  assert.equal(field(await reordered.run({ freshTicketId: 5 }), 'labels').changes, false);
});

test('comment header row: rendered for the newest comment the rule copies, bot and pairing comments skipped, absent when comments are off', async t => {
  const adf = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const publicFlag = [{ key: 'sd.public.comment', value: { internal: false } }];
  const comments = [
    { id: '1', author: { accountId: 'u1', displayName: 'Ann' }, created: '2024-03-05T07:08:00.000+0000', body: adf('first'), properties: publicFlag },
    { id: '2', author: { accountId: 'u2', displayName: 'Bob' }, created: '2024-03-06T07:08:00.000+0000', body: adf('internal') },
    { id: '3', author: { accountId: 'jira-bot', displayName: 'Bot' }, created: '2024-03-07T07:08:00.000+0000', body: adf('copy'), properties: publicFlag },
    { id: '4', author: { accountId: 'u3', displayName: 'Cy' }, created: '2024-03-08T07:08:00.000+0000', body: adf('x [###jira-sync-hub:abc]'), properties: publicFlag }
  ];
  const conversations = [
    { id: 10, private: false, from_email: 'a@b.c', created_at: '2024-03-05T10:00:00Z', body: '<p>note</p>' },
    { id: 11, private: false, user_id: 77, created_at: '2024-03-06T10:00:00Z', body: '<p>bot copy</p>' },
    { id: 12, private: false, from_email: 'z@b.c', created_at: '2024-03-07T10:00:00Z', body: '<p>[###jira-sync-hub:def]</p>' }
  ];
  const headers = { freshNote: '{{author}} ({{jiraKey}} / #{{freshId}}) {{timestamp}}', jiraComment: '{{author}} #{{freshId}} {{jiraKey}} {{timestamp}}' };
  const remote = { comments, conversations };

  // Public comments only: the internal comment 2 is skipped like the bot's 3 and the pairing 4.
  const create = fixture(t, { syncComments: true, commentHeaderTemplates: headers }, remote);
  const jiraCreate = await create.run({ jiraKey: 'P-1' });
  assert.deepEqual(field(jiraCreate, 'comment header'), { field: 'comment header', proposed: 'Ann (P-1 / #{{freshId}}) 2024-03-05 07:08 UTC', changes: true });
  assert.deepEqual(jiraCreate.notPreviewed, ['comments', 'attachments', 'inline images', 'subtasks']);
  const freshCreate = await create.run({ freshTicketId: 5 });
  assert.equal(field(freshCreate, 'comment header').proposed, 'a@b.c #5 {{jiraKey}} 2024-03-05 10:00 UTC');

  const linked = fixture(t, { syncComments: true, syncInternalNotes: true, commentHeaderTemplates: headers }, remote);
  linked.link();
  assert.equal(field(await linked.run({ jiraKey: 'P-1' }), 'comment header').proposed, 'Bob (P-1 / #5) 2024-03-06 07:08 UTC');
  assert.equal(field(await linked.run({ freshTicketId: 5 }), 'comment header').proposed, 'a@b.c #5 P-1 2024-03-05 10:00 UTC');

  const defaults = fixture(t, { syncComments: true }, remote);
  assert.equal(field(await defaults.run({ jiraKey: 'P-1' }), 'comment header').proposed, '[Jira | Ann]:');
  assert.equal(field(await defaults.run({ freshTicketId: 5 }), 'comment header').proposed, '[Freshworks | a@b.c]:');

  const none = fixture(t, { syncComments: true, commentHeaderTemplates: { freshNote: false, jiraComment: false } }, remote);
  assert.equal(field(await none.run({ jiraKey: 'P-1' }), 'comment header').proposed, '(no header)');
  assert.equal(field(await none.run({ freshTicketId: 5 }), 'comment header').proposed, '(no header)');

  // Comments off, or nothing the rule would copy: no row.
  const off = fixture(t, { commentHeaderTemplates: headers }, remote);
  assert.equal(field(await off.run({ jiraKey: 'P-1' }), 'comment header'), undefined);
  assert.equal(field(await off.run({ freshTicketId: 5 }), 'comment header'), undefined);
  const onlyOwn = fixture(t, { syncComments: true }, { comments: comments.slice(1), conversations: conversations.slice(1) });
  const ownJira = await onlyOwn.run({ jiraKey: 'P-1' });
  assert.equal(field(ownJira, 'comment header'), undefined);
  assert.deepEqual(ownJira.errors, []);
  assert.equal(field(await onlyOwn.run({ freshTicketId: 5 }), 'comment header'), undefined);
});

test('the preview reads and writes dates in the time zone of the Freshworks connection, as the sync does (JFSHD-206)', async t => {
  const mapping = { fieldMappings: [{ jiraField: 'customfield_1', freshField: 'due', direction: 'BIDIRECTIONAL' as const }] };
  const remote = (dateTimezone?: string) => ({ dateTimezone, issue: jiraIssue({ customfield_1: '2026-12-17' }),
    ticket: freshTicket({ custom_fields: { due: '2026-12-16T23:00:00Z' } }), editMeta: { customfield_1: { name: 'Due', schema: { type: 'date' } } } });
  const rows = async (dateTimezone?: string) => {
    const f = fixture(t, mapping, remote(dateTimezone));
    f.link();
    return [field(await f.run({ freshTicketId: 5 }), 'customfield_1'), field(await f.run({ jiraKey: 'P-1' }), 'custom_fields.due')];
  };
  assert.deepEqual((await rows('Europe/Copenhagen')).map(row => [row.proposed, row.changes]), [['2026-12-17', false], ['2026-12-16T23:00:00Z', false]]);
  assert.deepEqual((await rows()).map(row => [row.proposed, row.changes]), [['2026-12-16', true], ['2026-12-17', true]]);
});

/** The real FreshClient on a Freshdesk connection; only its HTTP client is replaced, so URLs, parameters and bare answers are read for real. */
function freshdeskFixture(t: TestContext, ruleOver: Partial<IntegrationRule> = {},
  remote: { issue?: any; ticket?: any; conversations?: any[]; agents?: Record<number, object>; contacts?: Record<number, object> } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const config = { platform: 'freshdesk', domain: 'test.freshdesk.com' } as const;
  const ids = saveConnectedIntegration(db, rule(ruleOver), { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db, { config }) });
  const integration = db.getIntegration('i')!;
  const jiraClient = readOnlyClient({ getIssue: async () => remote.issue ?? jiraIssue(), getCreateFieldMeta: async () => undefined, getEditMeta: async () => ({}) });
  const freshClient = new FreshClient({ ...config, apiKey: 'k', serviceAgentId: 77 });
  const requests: Array<{ url: string; params: unknown }> = [];
  const writes: string[] = [];
  const answers = new Map<string, unknown>();
  if (remote.ticket) {
    answers.set(`/api/v2/tickets/${remote.ticket.id}`, remote.ticket);
    answers.set(`/api/v2/tickets/${remote.ticket.id}/conversations`, remote.conversations ?? []);
  }
  for (const [path, records] of [['agents', remote.agents], ['contacts', remote.contacts]] as const) {
    for (const [id, record] of Object.entries(records ?? {})) answers.set(`/api/v2/${path}/${id}`, record);
  }
  const write = (method: string) => async (url: string) => { writes.push(`${method} ${url}`); throw new Error(`Preview attempted a write: ${method} ${url}`); };
  Object.assign(freshClient, { client: {
    get: async (url: string, options?: { params?: unknown }) => {
      requests.push({ url, params: options?.params });
      if (!answers.has(url)) throw Object.assign(new Error('unexpected GET ' + url), { response: { status: 404 } });
      return { data: structuredClone(answers.get(url)) };
    },
    post: write('POST'), put: write('PUT')
  } });
  const clients = { jiraClient, freshClient, ...ids };
  const link = () => db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, ...ids } as any);
  const run = async (input: { jiraKey?: string; freshTicketId?: number }) => {
    const before = counts(db);
    const result = await previewRule(db, clients, integration, input);
    assert.deepEqual(counts(db), before, 'preview must not change any table');
    assert.deepEqual(writes, [], 'preview must not write to Freshdesk');
    return result;
  };
  return { run, link, requests };
}

const TICKET_READ = { url: '/api/v2/tickets/5', params: { include: 'conversations' } };

test('F->J create maps a bare Freshdesk ticket answer to a Jira issue (JFSHD-191)', async t => {
  const f = freshdeskFixture(t, {
    freshTicketType: 'Question', freshCompanyId: 8, jiraCustomFieldForTicketId: 'customfield_20',
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_site', direction: 'FRESH_TO_JIRA' }]
  }, { ticket: freshdeskTicket({ id: 5, subject: 'VPN down', description: '<div>cannot connect</div>', status: 3, priority: 3, company_id: 8, custom_fields: { cf_site: 'Kyiv' } }) });
  const result = await f.run({ freshTicketId: 5 });
  assert.equal(result.action, 'CREATE');
  assert.deepEqual(result.source, { system: 'fresh', id: '5', title: 'VPN down' });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(['summary', 'description', 'status', 'priority', 'customfield_1', 'customfield_20'].map(name => field(result, name)?.proposed),
    ['VPN down', '<div>cannot connect</div>', 'In Progress', 'High', 'Kyiv', '5']);
  assert.deepEqual(f.requests, [TICKET_READ]);
});

test('F->J: a Freshdesk ticket of no company or another type is outside the rule scope, and a linked one is not (JFSHD-191)', async t => {
  const scope = { freshTicketType: 'Question', freshCompanyId: 8 };
  // Freshdesk returns company_id on every ticket, as null without a company.
  for (const over of [{ company_id: null }, { company_id: 8, type: 'Problem' }]) {
    const f = freshdeskFixture(t, scope, { ticket: freshdeskTicket({ id: 5, ...over }) });
    const result = await f.run({ freshTicketId: 5 });
    assert.equal(result.action, 'SKIP', JSON.stringify(over));
    assert.deepEqual(result.reasons, ['Ticket #5 is outside the rule scope (ticket type, department, group, company, product or workspace does not match)']);
    assert.deepEqual(result.fields, []);
    assert.deepEqual(f.requests, [TICKET_READ]);
  }
  const linked = freshdeskFixture(t, scope, { ticket: freshdeskTicket({ id: 5, company_id: null }) });
  linked.link();
  const result = await linked.run({ freshTicketId: 5 });
  assert.equal(result.action, 'UPDATE');
  assert.deepEqual(result.target, { id: 'P-1' });
  assert.deepEqual(linked.requests, [TICKET_READ]);
});

test('F->J comment header names a Freshdesk agent or contact and passes over the pairing note (JFSHD-191)', async t => {
  const ticket = freshdeskTicket({ id: 5 });
  // Freshdesk fills from_email of an agent's note with the helpdesk mailbox, so the author comes from user_id.
  const note = (id: number, userId: number, createdAt: string, html = '<p>looking into it</p>') => freshdeskConversation(html,
    { id, user_id: userId, incoming: false, private: true, from_email: 'support <support@test.freshdesk.com>', created_at: createdAt });
  const human = note(1, 601, '2026-01-01T10:00:00Z');
  const agents = {
    601: { id: 601, contact: { name: 'Ada Agent', email: 'ada@example.com' } },
    603: { id: 603, contact: { name: 'Paula Pairer', email: 'paula@example.com' } }
  };
  const pairing = note(2, 603, '2026-01-01T11:00:00Z',
    'Paired with P-1 - https://test.atlassian.net/browse/P-1<br/><br/>[###jira-sync-hub:i|11111111-2222-4333-8444-555555555555]');
  const reads = [TICKET_READ, { url: '/api/v2/tickets/5/conversations', params: { page: 1, per_page: 30 } }];
  const cases = [
    { conversations: [human], header: '[Freshworks | Ada Agent]:', users: ['/api/v2/agents/601'] },
    { conversations: [note(3, 602, '2026-01-01T10:00:00Z')], header: '[Freshworks | Rita Requester]:', users: ['/api/v2/agents/602', '/api/v2/contacts/602'] },
    { conversations: [human, pairing], header: '[Freshworks | Ada Agent]:', users: ['/api/v2/agents/601'] }
  ];
  for (const { conversations, header, users } of cases) {
    const f = freshdeskFixture(t, { syncInternalNotes: true },
      { ticket, conversations, agents, contacts: { 602: { id: 602, name: 'Rita Requester', email: 'rita@example.com' } } });
    const result = await f.run({ freshTicketId: 5 });
    assert.deepEqual(result.errors, []);
    assert.equal(field(result, 'comment header')?.proposed, header);
    assert.deepEqual(f.requests, [...reads, ...users.map(url => ({ url, params: undefined }))]);
  }
});

test('J->F linked diffs against a Freshdesk ticket, whose <div> paragraph is no description change (JFSHD-191)', async t => {
  const f = freshdeskFixture(t, { fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_site', direction: 'JIRA_TO_FRESH' }] }, {
    issue: jiraIssue({ customfield_1: 'Kyiv', description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'cannot connect' }] }] } }),
    ticket: freshdeskTicket({ id: 5, subject: 'Old subject', description: '<div>cannot connect</div>', status: 3, priority: 3, custom_fields: { cf_site: 'Kyiv' } })
  });
  f.link();
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'UPDATE');
  assert.deepEqual(result.target, { id: '5' });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(field(result, 'subject'), { field: 'subject', current: 'Old subject', proposed: 'Printer broken', changes: true });
  assert.deepEqual(field(result, 'description'), { field: 'description', current: '<div>cannot connect</div>', proposed: '<p>cannot connect</p>', changes: false });
  assert.deepEqual(field(result, 'custom_fields.cf_site'), { field: 'custom_fields.cf_site', current: 'Kyiv', proposed: 'Kyiv', changes: false });
  assert.deepEqual(['status', 'priority'].map(name => field(result, name)?.changes), [false, false]);
  assert.deepEqual(f.requests, [TICKET_READ]);
});

test('J->F create on Freshdesk proposes type, product and group, no Freshservice field, and asks Freshdesk nothing (JFSHD-191)', async t => {
  const f = freshdeskFixture(t, {
    freshTicketType: 'Question', freshProductId: 6, freshGroupId: 23,
    fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_site', direction: 'JIRA_TO_FRESH' }]
  }, { issue: jiraIssue({ customfield_1: 'Kyiv' }) });
  const result = await f.run({ jiraKey: 'P-1' });
  assert.equal(result.action, 'CREATE');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(['type', 'product_id', 'group_id', 'custom_fields.cf_site'].map(name => field(result, name)?.proposed), ['Question', 6, 23, 'Kyiv']);
  assert.deepEqual(result.fields.filter(x => ['department_id', 'workspace_id', 'company_id', 'category'].includes(x.field)), []);
  assert.deepEqual(f.requests, []);
});
