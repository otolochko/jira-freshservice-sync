import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';

test('Jira to Freshdesk creates a configured ticket type and persists the connection-scoped link', async () => {
  const s = createSyncScenario('freshdesk', 'Question');
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].type, 'Question');
    assert.equal(s.posts[0].subject, 'Jira subject');
    assert.deepEqual(s.posts[0].custom_fields, { cf_category: 'Hardware' });
    assert.equal('category' in s.posts[0], false);
    assert.equal(s.posts[0].group_id, 23);
    assert.equal(s.posts[0].status, 2);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42);
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraUpdates, 0);
    assert.equal(s.posts.length, 1);
  } finally { s.db.close(); }
});

test('Freshdesk routes a Question to Jira and skips a different ticket type', async () => {
  const s = createSyncScenario('freshdesk', 'Question');
  try {
    s.ticket = { id: 99, type: 'Problem', group_id: 23, subject: 'Customer question', description: '<p>Help</p>', status: 2, priority: 2, custom_fields: { cf_category: 'Software' }, updated_at: '2026-01-01T00:00:00.000Z' };
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraCreates.length, 0);
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99), null);
    s.ticket.type = 'Question';
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraCreates.length, 1);
    assert.equal(s.jiraCreates[0].summary, 'Customer question');
    assert.equal(s.jiraCreates[0].customFields?.customfield_100, 'Software');
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)?.jiraIssueKey, 'P-50');
  } finally { s.db.close(); }
});

test('a Jira issue creates a Freshdesk ticket with the product of the rule but not its company, and the pair then syncs back (JFSHD-199)', async () => {
  const s = createSyncScenario('freshdesk', 'Question');
  try {
    s.db.saveIntegration({ ...s.db.getIntegration(s.rule.id)!, freshCompanyId: 5, freshProductId: 6 });
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].product_id, 6);
    // Freshdesk refuses a company the requester does not belong to; it sets the requester's own.
    assert.equal('company_id' in s.posts[0], false);
    // The linked ticket has no company, so it would not match the rule as a new one; it still syncs.
    s.ticket.subject = 'Changed in Freshdesk';
    s.ticket.updated_at = '2026-01-02T00:00:00.000Z';
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id } });
    assert.equal(s.jiraUpdates, 1);
    assert.equal(s.jiraCreates.length, 0);
  } finally { s.db.close(); }
});

test('Freshdesk reads configurable ticket types from its ticket fields endpoint', async () => {
  const s = createSyncScenario('freshdesk', 'Question');
  try {
    const paths: string[] = [];
    Object.assign(s.fresh, { client: { get: async (path: string) => {
      paths.push(path);
      return { data: [{ name: 'type', label: 'Type', field_type: 'default_type', choices: ['Question', 'Custom request'] }] };
    } } });
    const fields = await s.fresh.getTicketFields();
    assert.deepEqual(paths, ['/api/v2/ticket_fields']);
    assert.deepEqual(fields[0].choices, ['Question', 'Custom request']);
    assert.equal(fields[0].type, 'default_type');
  } finally { s.db.close(); }
});
