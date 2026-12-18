import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { addJiraConnection } from './helpers/connections.js';
import type { IntegrationRule } from '../types/index.js';

test('Jira to Freshservice creates an incident with ITSM routing and persists the link', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal('type' in s.posts[0], false);
    assert.equal(s.posts[0].subject, 'Jira subject');
    assert.equal(s.posts[0].category, 'Hardware');
    assert.equal(s.posts[0].group_id, 23);
    assert.equal(s.posts[0].workspace_id, 4);
    assert.equal(s.posts[0].status, 2);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42);
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraUpdates, 0);
    assert.equal(s.posts.length, 1);
  } finally { s.db.close(); }
});

test('Freshservice routes an Incident to Jira and skips a Service Request under an Incident rule', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    s.ticket = { id: 99, type: 'Service Request', group_id: 23, subject: 'IT incident', description: '<p>Help</p>', status: 2, priority: 2, category: 'Software', updated_at: '2026-01-01T00:00:00.000Z' };
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraCreates.length, 0);
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99), null);
    s.ticket.type = 'Incident';
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraCreates.length, 1);
    assert.equal(s.jiraCreates[0].summary, 'IT incident');
    assert.equal(s.jiraCreates[0].customFields?.customfield_100, 'Software');
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)?.jiraIssueKey, 'P-50');
  } finally { s.db.close(); }
});

test('Freshservice rejects service request creation before a provider call', async () => {
  const s = createSyncScenario('freshservice', 'Service Request');
  try {
    await assert.rejects(s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue }), /catalog item/);
    assert.equal(s.posts.length, 0);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1'), null);
    assert.equal(s.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', s.ids.jiraConnectionId), null);
  } finally { s.db.close(); }
});

test('Freshservice reads ITSM field metadata from its ticket form fields endpoint', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    const paths: string[] = [];
    Object.assign(s.fresh, { client: { get: async (path: string) => {
      paths.push(path);
      return { data: { ticket_fields: [{ name: 'category', label: 'Category', field_type: 'dropdown' }] } };
    } } });
    const fields = await s.fresh.getTicketFields();
    assert.deepEqual(paths, ['/api/v2/ticket_form_fields']);
    assert.equal(fields[0].name, 'category');
    assert.equal(fields[0].type, 'dropdown');
  } finally { s.db.close(); }
});

test('another Jira connection that cannot be read does not block creations (JFSHD-139)', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    const other = addJiraConnection(s.db, { name: 'Broken Jira', config: { baseUrl: 'https://other.example.invalid' } });
    (s.db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(other);
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42);
    assert.equal((s.db as any).db.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE status = 'FAILED'").get().n, 0);
  } finally { s.db.close(); }
});

test('a corrupt row of another rule does not block creations in either direction (JFSHD-140)', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    const raw = (s.db as any).db;
    raw.prepare(`INSERT INTO integrations (id, name, jira_project_key, jira_issue_type, direction, field_mappings)
      VALUES ('bad', 'Bad', 'P', 'Task', 'BIDIRECTIONAL', '{')`).run();
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42);
    s.ticket = { id: 99, type: 'Incident', group_id: 23, subject: 'IT incident', description: '<p>Help</p>', status: 2, priority: 2, category: 'Software', updated_at: '2026-01-01T00:00:00.000Z' };
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraCreates.length, 1);
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)?.jiraIssueKey, 'P-50');
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sync_logs WHERE status = 'FAILED'").get().n, 0);
  } finally { s.db.close(); }
});

/** A create whose response is lost, then retried: the requests of the create and of the scan that recovers it. */
async function lostCreate(rule: Partial<IntegrationRule>, mapWorkspace: boolean) {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    s.db.saveIntegration({ ...s.rule, ...s.ids, ...rule, fieldMappings: s.rule.fieldMappings.filter(mapping => mapWorkspace || mapping.freshField !== 'workspace_id') });
    const posts: any[] = [];
    const listings: any[] = [];
    let created: any;
    Object.assign(s.fresh, { client: {
      post: async (_url: string, body: any) => {
        posts.push(structuredClone(body));
        created = { ...body, id: 42, type: 'Incident', updated_at: '2026-01-01T00:00:01.000Z' };
        if (posts.length === 1) throw new Error('lost response');
        return { data: { ticket: created } };
      },
      get: async (url: string, options: any) => {
        if (url === '/api/v2/tickets') { listings.push(options.params); return { data: { tickets: options.params.page === 1 ? [structuredClone(created)] : [] } }; }
        assert.equal(url, '/api/v2/tickets/42');
        return { data: { ticket: structuredClone(created) } };
      },
      put: async (_url: string, body: any) => { Object.assign(created, body); return { data: { ticket: structuredClone(created) } }; }
    } });
    await assert.rejects(s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue }), /lost response/);
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42, 'the retry found the ticket instead of creating another');
    return { posts, listings };
  } finally { s.db.close(); }
}

test('a ticket created from Jira goes to the workspace of the rule, and the scan after a lost response lists that workspace (JFSHD-190)', async () => {
  const { posts, listings } = await lostCreate({ freshWorkspaceId: 3 }, false);
  assert.deepEqual(posts.map(post => post.workspace_id), [3]);
  assert.ok(listings.length > 0);
  assert.ok(listings.every(params => params.workspace_id === 3));
});

test('a field mapping into workspace_id wins over the workspace of the rule, in the create and in the scan (JFSHD-190)', async () => {
  const { posts, listings } = await lostCreate({ freshWorkspaceId: 3 }, true);
  assert.deepEqual(posts.map(post => post.workspace_id), [4]);
  assert.ok(listings.length > 0);
  assert.ok(listings.every(params => params.workspace_id === 4));
});

test('a mapping into workspace_id alone sends the recovery scan to the mapped workspace as well (JFSHD-190)', async () => {
  const { posts, listings } = await lostCreate({}, true);
  assert.deepEqual(posts.map(post => post.workspace_id), [4]);
  assert.ok(listings.length > 0);
  assert.ok(listings.every(params => params.workspace_id === 4));
});

test('an update of a linked ticket never sends the workspace of the rule (JFSHD-190)', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    s.db.saveIntegration({ ...s.rule, ...s.ids, freshWorkspaceId: 3, fieldMappings: s.rule.fieldMappings.filter(mapping => mapping.freshField !== 'workspace_id') });
    let ticket: any;
    const puts: any[] = [];
    Object.assign(s.fresh, { client: {
      post: async (_url: string, body: any) => { ticket = { ...body, id: 42, type: 'Incident', updated_at: '2026-01-01T00:00:01.000Z' }; return { data: { ticket: structuredClone(ticket) } }; },
      get: async () => ({ data: { ticket: structuredClone(ticket) } }),
      put: async (_url: string, body: any) => { puts.push(structuredClone(body)); Object.assign(ticket, body); return { data: { ticket: structuredClone(ticket) } }; }
    } });
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    puts.length = 0; // the removal of the creation marker
    Object.assign(s.issue.fields, { summary: 'Edited in Jira', updated: '2026-01-02T00:00:00.000Z' });
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, triggerSource: 'MANUAL', issue: structuredClone(s.issue) });
    assert.ok(puts.some(body => body.subject === 'Edited in Jira'));
    assert.ok(puts.every(body => !('workspace_id' in body)));
  } finally { s.db.close(); }
});

test('a rule without a workspace creates and scans with none (JFSHD-190)', async () => {
  const { posts, listings } = await lostCreate({}, false);
  assert.equal('workspace_id' in posts[0], false);
  assert.ok(listings.length > 0);
  assert.ok(listings.every(params => !('workspace_id' in params)));
});
