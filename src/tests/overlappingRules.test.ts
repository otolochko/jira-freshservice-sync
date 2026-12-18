import test from 'node:test';
import assert from 'node:assert/strict';
import { RecordBusyError } from '../services/sync/handlerSteps.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/**
 * A scenario with a second rule, 'other', of the same scope on the same connections. 'other' is listed first
 * (newest `created_at`), so a test that runs the job of 'rule' first shows that the list order decides nothing.
 */
function overlappingRules() {
  const s = createSyncScenario('freshdesk', 'Question');
  saveConnectedIntegration(s.db, { ...s.rule, id: 'other', name: 'Other' }, s.ids);
  (s.db as any).db.prepare("UPDATE integrations SET created_at = '2030-01-01 00:00:00' WHERE id = 'other'").run();
  assert.deepEqual(s.db.getAllIntegrations().map(rule => rule.id), ['other', 'rule']);
  // The skips of a whole record ("SKIPPED: …"), not the notes a run writes with that status.
  const skips = (integrationId: string) => (s.db as any).db.prepare(
    "SELECT trigger_source AS source, message FROM sync_logs WHERE integration_id = ? AND status = 'SKIPPED' AND message LIKE 'SKIPPED: %' ORDER BY rowid"
  ).all(integrationId) as Array<{ source: string; message: string }>;
  // Object.assign, not a spread: the scenario's `ticket` is an accessor of the stubbed provider.
  return Object.assign(s, { skips });
}

test('two rules match one new Jira issue: the job that runs first creates and links it, the other rule skips it', async () => {
  const s = overlappingRules();
  try {
    await s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'rule', runId: 'r1', issue: { key: 'P-1' } });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.integrationId, 'rule');

    // The other rule's own poll queued a job for the same issue: it creates nothing and moves no link.
    await s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: 'other', runId: 'r2', issue: { key: 'P-1' } });
    await s.engine.handleJiraEvent({ triggerSource: 'MANUAL', integrationId: 'other', runId: 'r3', issue: { key: 'P-1' } });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.integrationId, 'rule');
    // A polling skip writes no log entry; a manual one names the rule that holds the record.
    assert.deepEqual(s.skips('rule'), [{ source: 'MANUAL', message: 'SKIPPED: Jira issue P-1: Issue P-1 is already linked under another integration (rule)' }]);
    assert.deepEqual(s.skips('other'), []);
  } finally { s.db.close(); }
});

test('two rules match one new Freshworks ticket: the job that runs first creates and links it, the other rule skips it', async () => {
  const s = overlappingRules();
  try {
    s.ticket = { id: 99, type: 'Question', group_id: 23, subject: 'Customer question', description: '<p>Help</p>', status: 2, priority: 2, custom_fields: { cf_category: 'Software' }, updated_at: '2026-01-01T00:00:00.000Z' };
    await s.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: 'rule', runId: 'r1', ticket: { id: 99 } });
    assert.equal(s.jiraCreates.length, 1);
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)?.integrationId, 'rule');

    await s.engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: 'other', runId: 'r2', ticket: { id: 99 } });
    await s.engine.handleFreshEvent({ triggerSource: 'MANUAL', integrationId: 'other', runId: 'r3', ticket: { id: 99 } });
    assert.equal(s.jiraCreates.length, 1);
    assert.equal(s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)?.integrationId, 'rule');
    assert.deepEqual(s.skips('rule'), [{ source: 'MANUAL', message: 'SKIPPED: Freshworks ticket #99: Ticket #99 is already linked under another integration (rule)' }]);
    assert.deepEqual(s.skips('other'), []);
  } finally { s.db.close(); }
});

test('two rules run the same new Jira issue at once: one creates it, the other is postponed and then skips it', async () => {
  const s = overlappingRules();
  try {
    const runs = await Promise.allSettled(['rule', 'other'].map(integrationId =>
      s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId, runId: `run-${integrationId}`, issue: { key: 'P-1' } })));
    const busy = runs.findIndex(run => run.status === 'rejected');
    assert.ok(busy >= 0 && runs[1 - busy].status === 'fulfilled', 'exactly one run is postponed');
    assert.ok((runs[busy] as PromiseRejectedResult).reason instanceof RecordBusyError);
    assert.equal(s.posts.length, 1);
    const winner = ['rule', 'other'][1 - busy];
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.integrationId, winner);

    // The queue runs the postponed job again with a fresh read: it finds the link and creates nothing.
    await s.engine.handleJiraEvent({ triggerSource: 'POLLING', integrationId: ['rule', 'other'][busy], runId: 'again', issue: { key: 'P-1' } });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.integrationId, winner);
  } finally { s.db.close(); }
});

test('rules are listed newest first; rules created in the same second keep their creation order', async () => {
  const s = createSyncScenario('freshdesk', 'Question');
  try {
    for (const id of ['b', 'c', 'd']) saveConnectedIntegration(s.db, { ...s.rule, id, name: id }, s.ids);
    const stamp = (s.db as any).db.prepare('UPDATE integrations SET created_at = ? WHERE id = ?');
    stamp.run('2030-01-01 00:00:00', 'rule');
    for (const id of ['b', 'c', 'd']) stamp.run('2030-01-02 00:00:00', id);
    assert.deepEqual(s.db.getAllIntegrations().map(rule => rule.id), ['b', 'c', 'd', 'rule']);
    assert.deepEqual(s.db.listIntegrations().rules.map(rule => rule.id), ['b', 'c', 'd', 'rule']);
    // A connection lists the rules that use it in the same order.
    assert.deepEqual(s.db.getIntegrationsUsingConnection(s.ids.jiraConnectionId).map(rule => rule.id), ['b', 'c', 'd', 'rule']);
  } finally { s.db.close(); }
});
