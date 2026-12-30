import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { estimateSyncRequests } from '../services/sync/bulkPreview.js';
import { previewRule, type PreviewRecords } from '../services/sync/rulePreview.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssue, SyncLinkMetadata } from '../types/index.js';

/**
 * The request estimate of the bulk preview against the requests the real handlers send (JFSHD-157): a preview of a
 * record, then a polling run of the same record over real clients whose transport is a counting provider in memory.
 */

const OLDER = '2026-01-01T00:00:00.000Z';
const NEWER = '2026-02-01T00:00:00.000Z';

const rule = (over: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'i', name: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [], statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, pairingCommentEnabled: false,
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: true, createdAt: OLDER, updatedAt: OLDER, ...over
});

/** Every link artifact a create can write. */
const ALL_ARTIFACTS: Partial<IntegrationRule> = {
  jiraCustomFieldForTicketId: 'customfield_1', freshCustomFieldForIssueKey: 'cf_key', pairingCommentEnabled: true,
  issueLinking: { syncRemoteLinks: true, freshCustomFieldForJiraLink: 'cf_link' }
};

interface Remote {
  issue: JiraIssue;
  ticket: FreshTicket;
  transitions: Array<{ id: string; name: string; to: { id: string; name: string } }>;
  jqlMatches: boolean;
  agents: Array<{ id: number; email: string }>;
}

const issue = (fields: Record<string, unknown> = {}): JiraIssue => ({ id: '10', key: 'P-1', fields: {
  project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Jira subject', description: descriptionToAdf('<p>Jira body</p>'),
  status: { id: '1', name: 'Open' }, priority: { id: '3', name: 'Medium' }, assignee: null, updated: OLDER, subtasks: [], attachment: [], ...fields
} });

const ticket = (over: Partial<FreshTicket> = {}): FreshTicket => ({
  id: 42, subject: 'Fresh subject', description: '<p>Fresh body</p>', status: 2, priority: 2, responder_id: undefined, type: 'Incident',
  updated_at: OLDER, custom_fields: {}, tags: [], ...over
});

/** The provider: answers the calls a sync and a preview make and records each one. */
function provider(remote: Remote) {
  const calls = { jira: [] as string[], fresh: [] as string[] };
  let current = structuredClone(remote.issue);
  let saved = structuredClone(remote.ticket);
  const jira = (method: string, url: string, body: any): unknown => {
    if (url.startsWith('/rest/api/3/issue/createmeta/')) {
      return url.endsWith('/issuetypes') ? { issueTypes: [{ id: '1', name: 'Task' }], isLast: true }
        : { fields: [{ fieldId: 'customfield_1', name: 'Ticket', schema: { type: 'string' } }], isLast: true };
    }
    calls.jira.push(`${method} ${url}`);
    if (url === '/rest/api/3/jql/match') return { matches: [{ matchedIssues: remote.jqlMatches ? [10] : [], errors: [] }] };
    if (url === '/rest/api/3/issue') {
      current = issue({ ...body.fields, status: { id: '1', name: 'Open' }, updated: NEWER });
      return { id: '10', key: 'P-1' };
    }
    if (url.endsWith('/transitions')) {
      if (method === 'post') current.fields!.status = remote.transitions.find(t => t.id === body.transition.id)!.to;
      return { transitions: remote.transitions };
    }
    if (url.endsWith('/editmeta')) {
      return { fields: { summary: {}, priority: {}, assignee: {}, customfield_1: { name: 'Ticket', schema: { type: 'string' } } } };
    }
    if (url.endsWith('/comment')) return { id: '900' };
    if (url.endsWith('/remotelink')) return { id: 1 };
    if (method === 'put') Object.assign(current.fields!, body.fields);
    return structuredClone(current);
  };
  const fresh = (method: string, url: string, body: any, params: any): unknown => {
    // Ticket field definitions are metadata every record shares; the clients cache them.
    if (url.includes('_fields')) return { ticket_fields: [] };
    calls.fresh.push(`${method} ${url}`);
    if (url === '/api/v2/agents') return { agents: remote.agents.filter(agent => agent.email === params.email) };
    if (url.endsWith('/notes')) return { conversation: { id: 800 } };
    if (url === '/api/v2/tickets') saved = { ...body, id: 42, type: 'Incident', updated_at: NEWER };
    else if (method === 'put') saved = { ...saved, ...body, custom_fields: { ...saved.custom_fields, ...body.custom_fields } };
    // Freshservice returns impact and urgency only from a GET (JFSHD-222).
    const { impact, urgency, ...answer } = structuredClone(saved);
    return { ticket: method === 'get' ? { ...answer, impact: impact ?? 1, urgency: urgency ?? 1 } : answer };
  };
  return { calls, jira, fresh };
}

/** An engine whose clients talk to a provider of their own, so that neither run finds the other's cached metadata. */
function engineFor(db: AppDatabase, remote: Remote) {
  const engine = new SyncEngine(db);
  const clients = engine.getClients('i')!;
  const server = provider(remote);
  for (const [client, answer] of [[clients.jiraClient, server.jira], [clients.freshClient, server.fresh]] as const) {
    (client as any).client.defaults.adapter = async (config: any) => ({
      data: answer(config.method, config.url, typeof config.data === 'string' ? JSON.parse(config.data) : config.data, config.params),
      status: 200, statusText: 'OK', headers: {}, config
    });
  }
  return { engine, clients, calls: server.calls };
}

interface Case {
  rule?: Partial<IntegrationRule>;
  remote?: Partial<Remote>;
  /** Saves the pair before both runs. */
  linked?: boolean | { metadata: SyncLinkMetadata };
  /** The run ends with this error, which the preview lists. */
  fails?: string;
  /** Runs the handler as a forced full sync (Resync). */
  forced?: boolean;
}

/** Previews one record, runs the polling handler on it and asserts that both providers got the estimated number of requests. */
async function assertEstimate(t: TestContext, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', options: Case = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, rule(options.rule), {
    jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db)
  });
  if (options.linked) {
    db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, lastSyncedAt: OLDER, ...ids,
      ...(typeof options.linked === 'object' ? { metadata: options.linked.metadata } : {}) });
  }
  const remote: Remote = { issue: issue(), ticket: ticket(), transitions: [], jqlMatches: true, agents: [], ...options.remote };
  const toFresh = direction === 'JIRA_TO_FRESH';

  const preview = engineFor(db, remote);
  const integration = db.getIntegration('i')!;
  const records: PreviewRecords = {};
  const result = await previewRule(db, preview.clients, integration, toFresh ? { jiraKey: 'P-1' } : { freshTicketId: 42 }, { commentHeader: false, records });
  const estimate = estimateSyncRequests(integration, result, { ...records, freshPlatform: 'freshservice' });

  const run = engineFor(db, remote);
  const handled = toFresh ? run.engine.handleJiraEvent({ triggerSource: 'POLLING', forceFieldSync: options.forced, integrationId: 'i', issue: { key: 'P-1' } })
    : run.engine.handleFreshEvent({ triggerSource: 'POLLING', forceFieldSync: options.forced, integrationId: 'i', ticket: { id: 42 } });
  if (options.fails) await assert.rejects(handled, { message: options.fails });
  else await handled;
  assert.deepEqual(result.errors, options.fails ? [options.fails] : []);

  assert.deepEqual({ jira: estimate.jira.length, fresh: estimate.fresh.length }, { jira: run.calls.jira.length, fresh: run.calls.fresh.length },
    `estimated ${JSON.stringify(estimate, null, 1)}\nsent ${JSON.stringify(run.calls, null, 1)}`);
  return { result, estimate, calls: run.calls };
}

const transition = (id: string, status: string) => ({ id, name: status, to: { id, name: status } });
const IN_PROGRESS: Partial<IntegrationRule> = { statusMappings: [{ jiraStatus: 'In Progress', freshStatus: 3 }] };

test('J->F create', async t => {
  const { result, estimate } = await assertEstimate(t, 'JIRA_TO_FRESH');
  assert.equal(result.action, 'CREATE');
  assert.deepEqual(estimate, { jira: ['source read'], fresh: ['create ticket', 'marker cleanup: read', 'marker cleanup: write'] });
});

test('J->F: a field mapping whose condition the issue does not meet looks up no agent and holds nothing back', async t => {
  const person = { accountId: 'u9', emailAddress: 'u9@example.com', displayName: 'U9' };
  const mapping = { jiraField: 'customfield_9', freshField: 'cf_owner', direction: 'JIRA_TO_FRESH' as const };
  for (const value of ['Task', 'Bug']) {
    const condition = { jiraFilters: [{ field: 'issuetype', operator: 'EQUALS' as const, value }] };
    const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { rule: { userSync: { autoMapByEmail: true, userMappings: [] }, fieldMappings: [{ ...mapping, condition }] },
      remote: { issue: issue({ issuetype: { name: 'Task' }, customfield_9: person }), agents: [{ id: 6, email: 'u9@example.com' }] } });
    assert.equal(estimate.fresh.includes('agent lookup by e-mail'), value === 'Task', value);
  }
});

test('J->F: impact and urgency are read back only when the write sends no code', async t => {
  const levels = (freshField: string, over = {}) => ({ jiraField: 'customfield_9', freshField, direction: 'BIDIRECTIONAL' as const, valueMapping: [{ from: 'Gold', to: 'High (ID: 3)' }], ...over });
  const readsUrgency = { jiraField: 'customfield_8', freshField: 'cf_x', direction: 'FRESH_TO_JIRA' as const, condition: { freshFilters: [{ field: 'urgency', operator: 'EQUALS' as const, value: '1' }] } };
  const cases: Array<[string, unknown, FieldMapping[], boolean]> = [
    ['sent', 'Gold', [levels('impact'), levels('urgency')], false], ['empty', null, [levels('impact'), levels('urgency')], true],
    ['off for a create', 'Gold', [levels('urgency', { syncOnCreate: false })], true], ['read by a condition', 'Gold', [readsUrgency], true],
    ['Freshworks to Jira only', 'Gold', [levels('impact', { direction: 'FRESH_TO_JIRA' })], false]
  ];
  for (const [name, value, fieldMappings, reads] of cases) {
    const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { rule: { fieldMappings }, remote: { issue: issue({ customfield_9: value }) } });
    assert.equal(estimate.fresh.includes('read back after create'), reads, name);
  }
  for (const value of ['Gold', null]) {
    const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { linked: true, rule: { fieldMappings: [levels('impact')] }, remote: { issue: issue({ customfield_9: value }) } });
    assert.equal(estimate.fresh.includes('read back after update'), value === null, String(value));
  }
});

test('J->F create with every link artifact, a JQL filter and an agent lookup', async t => {
  const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', {
    rule: { ...ALL_ARTIFACTS, filterJiraJql: 'labels = sync', userSync: { autoMapByEmail: true, userMappings: [] } },
    remote: { issue: issue({ assignee: { accountId: 'a1', displayName: 'Ann', emailAddress: 'ann@example.com' } }), agents: [{ id: 7, email: 'ann@example.com' }] }
  });
  assert.deepEqual(estimate, {
    jira: ['source read', 'JQL filter: issue read', 'JQL filter: match', 'ticket id field', 'remote link', 'pairing comment'],
    fresh: ['agent lookup by e-mail', 'create ticket', 'Jira link field', 'pairing note', 'marker cleanup: read', 'marker cleanup: write']
  });
});

test('J->F update with a change', async t => {
  const { result, estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { linked: true, remote: { issue: issue({ updated: NEWER }) } });
  assert.equal(result.action, 'UPDATE');
  assert.ok(result.fields.some(field => field.changes));
  assert.deepEqual(estimate, { jira: ['source read'], fresh: ['target read (LAST_WINS)', 'update ticket'] });
});

// The full sync the preview describes: without a stored field baseline the handler writes every mapped field, so a pair
// with nothing to change (NO_CHANGE in the preview) still costs the write.
test('J->F update with nothing to change, without a baseline', async t => {
  const { result, estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', {
    linked: true, rule: { conflictResolution: 'JIRA_WINS' },
    remote: { ticket: ticket({ subject: 'Jira subject', description: '<p>Jira body</p>', status: 2, priority: 2 }) }
  });
  assert.deepEqual(result.fields.filter(field => field.changes), []);
  assert.deepEqual(estimate, { jira: ['source read'], fresh: ['target read', 'update ticket'] });
});

test('J->F update the conflict policy blocks', async t => {
  const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { linked: true, rule: { conflictResolution: 'FRESH_WINS' } });
  assert.deepEqual(estimate, { jira: ['source read'], fresh: [] });
});

test('J->F update LAST_WINS keeps the newer ticket', async t => {
  const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', {
    linked: { metadata: { freshSnapshot: { summary: 'Before', description: '', status: 2, priority: 2 } } },
    remote: { ticket: ticket({ updated_at: NEWER }) }
  });
  assert.deepEqual(estimate, { jira: ['source read'], fresh: ['target read (LAST_WINS)'] });
});

test('J->F update of a pair with an unfinished marker cleanup and empty id and key fields', async t => {
  const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', {
    linked: { metadata: { pendingMarkerCleanup: { target: 'FRESH', marker: 'syncintent00000000000000000000000000000000' } } },
    rule: { conflictResolution: 'JIRA_WINS', jiraCustomFieldForTicketId: 'customfield_1', freshCustomFieldForIssueKey: 'cf_key' },
    remote: { ticket: ticket({ description: '<p>Fresh body</p><p>syncintent00000000000000000000000000000000</p>' }) }
  });
  assert.deepEqual(estimate, {
    jira: ['source read', 'ticket id field'],
    fresh: ['marker cleanup: read', 'marker cleanup: write', 'target read', 'update ticket']
  });
});

test('F->J create with a status transition', async t => {
  const { result, estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    rule: IN_PROGRESS, remote: { ticket: ticket({ status: 3 }), transitions: [transition('31', 'In Progress')] }
  });
  assert.equal(result.action, 'CREATE');
  assert.deepEqual(estimate, {
    jira: ['create issue', 'read back after create', 'transition list', 'transition', 'read back after transition',
      'marker cleanup: read', 'marker cleanup: write'],
    fresh: ['source read']
  });
});

test('F->J create with every link artifact and a configured transition field', async t => {
  const { estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    rule: { ...ALL_ARTIFACTS, ...IN_PROGRESS, jiraTransitionFields: [{ jiraStatus: 'In Progress', field: 'resolution', value: 'Done' }] },
    remote: { ticket: ticket({ status: 3 }), transitions: [transition('31', 'In Progress')] }
  });
  assert.deepEqual(estimate, {
    jira: ['create issue', 'read back after create', 'remote link', 'pairing comment', 'transition: issue read', 'transition list', 'transition',
      'read back after transition', 'marker cleanup: read', 'marker cleanup: write'],
    fresh: ['source read', 'issue key field', 'Jira link field', 'pairing note']
  });
});

test('F->J update of a field', async t => {
  const { result, estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    linked: true, rule: { statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }] },
    remote: { ticket: ticket({ updated_at: NEWER }), transitions: [transition('31', 'In Progress')] }
  });
  assert.equal(result.fields.find(field => field.field === 'status')?.changes, false);
  assert.deepEqual(estimate, {
    jira: ['target read (LAST_WINS)', 'edit screen metadata', 'update issue', 'read back after update', 'transition list', 'transition: issue read'],
    fresh: ['source read']
  });
});

test('F->J update of the status', async t => {
  const { result, estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    linked: true, rule: { ...IN_PROGRESS, jiraCustomFieldForTicketId: 'customfield_1', freshCustomFieldForIssueKey: 'cf_key' },
    remote: {
      issue: issue({ summary: 'Fresh subject', description: descriptionToAdf('<p>Fresh body</p>') }),
      ticket: ticket({ status: 3, updated_at: NEWER }), transitions: [transition('31', 'In Progress')]
    }
  });
  assert.equal(result.fields.find(field => field.field === 'status')?.changes, true);
  assert.deepEqual(estimate, {
    jira: ['target read (LAST_WINS)', 'edit screen metadata', 'update issue', 'read back after update', 'transition list', 'transition',
      'read back after transition'],
    fresh: ['source read', 'issue key field']
  });
});

test('F->J update the conflict policy blocks', async t => {
  const { estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', { linked: true, rule: { conflictResolution: 'JIRA_WINS' } });
  assert.deepEqual(estimate, { jira: [], fresh: ['source read'] });
});

test('a record skipped by the JQL filter costs its read and the filter', async t => {
  const { result, estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', { rule: { filterJiraJql: 'labels = sync' }, remote: { jqlMatches: false } });
  assert.equal(result.action, 'SKIP');
  assert.deepEqual(estimate, { jira: ['source read', 'JQL filter: issue read', 'JQL filter: match'], fresh: [] });
});

test('a record skipped by a trigger filter costs its read', async t => {
  const { result, estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    rule: { triggerFilters: { freshFilters: [{ field: 'subject', operator: 'CONTAINS', value: 'absent' }] } as IntegrationRule['triggerFilters'] }
  });
  assert.equal(result.action, 'SKIP');
  assert.deepEqual(estimate, { jira: [], fresh: ['source read'] });
});

// Labels and tags that already hold the merge, the Freshservice ticket type and a resolve field: all read the ticket once.
test('J->F update with tags that stay, a ticket type and a resolve field', async t => {
  const { estimate } = await assertEstimate(t, 'JIRA_TO_FRESH', {
    linked: true,
    rule: {
      conflictResolution: 'JIRA_WINS', statusMappings: [{ jiraStatus: 'Open', freshStatus: 4 }],
      freshResolveFields: [{ field: 'resolution_notes', value: 'Done in {{jiraKey}}' }],
      fieldMappings: [{ jiraField: 'labels', freshField: 'tags', direction: 'JIRA_TO_FRESH' },
        { jiraField: 'customfield_9', freshField: 'type', direction: 'JIRA_TO_FRESH' }]
    },
    remote: { issue: issue({ labels: ['vpn'], customfield_9: 'Incident' }), ticket: ticket({ tags: ['vpn'] }) }
  });
  assert.deepEqual(estimate, { jira: ['source read'], fresh: ['target read', 'update ticket'] });
});

test('J->F update that fails on its payload has read the ticket only when the rule needs it', async t => {
  const fails = "Freshworks field 'group_id' requires a positive integer ID or code";
  const group = { jiraField: 'customfield_9', freshField: 'group_id', direction: 'JIRA_TO_FRESH' } as const;
  const remote = { issue: issue({ customfield_9: 'Network' }) };
  const reads = await assertEstimate(t, 'JIRA_TO_FRESH', { linked: true, fails, remote, rule: { conflictResolution: 'JIRA_WINS', fieldMappings: [group] } });
  assert.deepEqual(reads.estimate, { jira: ['source read'], fresh: ['target read'] });
  const noDescription = { jiraField: 'description', freshField: 'description', direction: 'FRESH_TO_JIRA' } as const;
  const none = await assertEstimate(t, 'JIRA_TO_FRESH', { linked: true, fails, remote, rule: { conflictResolution: 'JIRA_WINS', fieldMappings: [group, noDescription] } });
  assert.deepEqual(none.estimate, { jira: ['source read'], fresh: [] });
});

/** A pair whose creation did not finish its initial Jira status, and whose issue was then moved to a status without a row. */
function fixtureWithPendingCreation(t: TestContext, rows: Partial<IntegrationRule>) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, rule(rows), { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) });
  const snapshot = { summary: 'Fresh subject', description: '', priority: 2 };
  db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, lastSyncedAt: OLDER, ...ids,
    metadata: { pendingPostCreate: true, unsyncedStatus: { side: 'JIRA', status: 'Blocked' }, jiraSnapshot: { ...snapshot, status: 'Blocked' }, freshSnapshot: { ...snapshot, status: 3 } } });
  const remote: Remote = { issue: issue({ status: { name: 'Blocked' } }), ticket: ticket({ status: 3 }), transitions: [transition('31', 'In Progress')], jqlMatches: true, agents: [] };
  return {
    preview: () => previewRule(db, engineFor(db, remote).clients, db.getIntegration('i')!, { freshTicketId: 42 }, { commentHeader: false }),
    run: async () => {
      const { engine, calls } = engineFor(db, remote);
      await engine.handleFreshEvent({ triggerSource: 'POLLING', integrationId: 'i', ticket: { id: 42 } });
      return calls.jira;
    }
  };
}

// JFSHD-214: a status an earlier run left unsynced on purpose is not written over, also by a forced full sync.
test('a held status is no change and costs no transition, unless the source status moved since', async t => {
  const rows = { statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3 }] };
  const snapshot = { summary: 'Before', description: '', priority: 2 };
  const toFresh = async (jiraStatus: string) => assertEstimate(t, 'JIRA_TO_FRESH', {
    forced: true, rule: { ...rows, conflictResolution: 'JIRA_WINS' }, remote: { ticket: ticket({ status: 4 }) },
    linked: { metadata: { unsyncedStatus: { side: 'FRESH', status: 4 }, freshSnapshot: { ...snapshot, status: 4 }, jiraSnapshot: { ...snapshot, status: jiraStatus } } }
  });
  const kept = await toFresh('Open');
  assert.equal(kept.result.fields.find(field => field.field === 'status'), undefined);
  assert.ok(kept.result.reasons.includes('Not written: status (held: an earlier sync left Freshworks status 4 as it is; only a change of the Jira value is sent)'));
  assert.equal((await toFresh('Done')).result.fields.find(field => field.field === 'status')?.changes, true);

  const toJira = async (freshStatus: number) => assertEstimate(t, 'FRESH_TO_JIRA', {
    forced: true, rule: { ...rows, conflictResolution: 'FRESH_WINS' }, remote: { ticket: ticket({ status: 3 }), transitions: [transition('31', 'In Progress')] },
    linked: { metadata: { unsyncedStatus: { side: 'JIRA', status: 'Open' }, jiraSnapshot: { ...snapshot, status: 'Open' }, freshSnapshot: { ...snapshot, status: freshStatus } } }
  });
  const held = await toJira(3);
  assert.equal(held.result.fields.find(field => field.field === 'status'), undefined);
  assert.ok(held.result.reasons.includes('Not written: status (held: an earlier sync left Jira status "Open" as it is; only a change of the ticket\'s status moves the issue)'));
  assert.ok(!held.estimate.jira.some(request => request.startsWith('transition')));
  assert.ok((await toJira(2)).estimate.jira.includes('transition'));

  // The unfinished initial status of a creation is written whatever the hold says.
  const pending = fixtureWithPendingCreation(t, rows);
  assert.equal((await pending.preview()).fields.find(field => field.field === 'status')?.changes, true);
  assert.ok((await pending.run()).some(call => call.startsWith('post') && call.endsWith('/transitions')));
});

test('F->J update with tags merged into labels and the ticket id field', async t => {
  const { estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    linked: true,
    rule: {
      conflictResolution: 'FRESH_WINS', jiraCustomFieldForTicketId: 'customfield_1', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }],
      fieldMappings: [{ jiraField: 'labels', freshField: 'tags', direction: 'FRESH_TO_JIRA' }]
    },
    remote: { issue: issue({ labels: ['mine'] }), ticket: ticket({ tags: ['vpn'] }) }
  });
  assert.deepEqual(estimate, {
    jira: ['target read', 'edit screen metadata', 'update issue', 'read back after update', 'transition list', 'transition: issue read'],
    fresh: ['source read']
  });
});

test('F->J update of a status the issue already has, with a configured transition field', async t => {
  const { estimate } = await assertEstimate(t, 'FRESH_TO_JIRA', {
    linked: true,
    rule: {
      conflictResolution: 'FRESH_WINS', statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }],
      jiraTransitionFields: [{ jiraStatus: 'Open', field: 'resolution', value: 'Done' }]
    }
  });
  assert.deepEqual(estimate, {
    jira: ['target read', 'edit screen metadata', 'update issue', 'read back after update', 'transition: issue read'],
    fresh: ['source read']
  });
});
