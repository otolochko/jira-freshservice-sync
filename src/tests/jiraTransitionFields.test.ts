import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { isClosedLink, linkState, pendingWork } from '../services/sync/linkSnapshots.js';
import { JiraTransitionUnavailableError, shapeTransitionFields, transitionJiraIssue } from '../services/sync/jiraTransitions.js';
import type { IntegrationRule, JiraTransitionField, SyncLink } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

// Live shapes (sandbox, 2026-12-03): GET /issue/{key}/transitions?expand=transitions.fields.
const RESOLUTION = { required: true, schema: { type: 'resolution', system: 'resolution' }, operations: ['set'],
  allowedValues: [{ id: '10000', name: 'Done' }, { id: '10005', name: 'As Design' }] };
const CATEGORY: Record<string, string> = { 'To Do': 'new', 'In Progress': 'indeterminate', Review: 'indeterminate', Done: 'done', Completed: 'done' };
const status = (name: string) => ({ name, statusCategory: { key: CATEGORY[name] ?? 'indeterminate' } });
const to = (name: string) => ({ id: name, name, statusCategory: { key: CATEGORY[name] ?? 'indeterminate' } });

type Transition = { id: string; name: string; to: ReturnType<typeof to>; hasScreen?: boolean; fields?: Record<string, any> };

/**
 * A Jira workflow in memory: `workflow[status]` lists the transitions offered from that status. Records every call;
 * `fail(hop, id)` may throw before a transition is made; `postFunction` runs after one.
 */
function fakeJira(workflow: Record<string, Transition[]>, start: string, opts: {
  fail?: (hop: number, id: string) => unknown; postFunction?: (t: Transition, fields: Record<string, any>) => void; fields?: Record<string, any>;
  tick?: () => string;
} = {}) {
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, summary: 'subject', description: null, status: status(start),
    priority: { name: 'Low' }, assignee: null, resolution: null, updated: opts.tick?.() ?? '2026-12-01T00:00:00.000Z', ...opts.fields } };
  const calls = { getTransitions: [] as unknown[], transitionIssue: [] as Array<{ id: string; fields?: Record<string, unknown> }>, legacy: [] as string[], getIssue: 0 };
  let hop = 0;
  const client: any = {
    getIssue: async () => { calls.getIssue++; return structuredClone(issue); },
    getTransitions: async (_key: string, options?: { expandFields?: boolean }) => {
      calls.getTransitions.push(options);
      return (workflow[issue.fields.status.name] ?? []).map(t => {
        const copy = structuredClone(t);
        if (!options?.expandFields) delete copy.fields;
        return copy;
      });
    },
    transitionIssue: async (_key: string, id: string, fields?: Record<string, any>) => {
      const failure = opts.fail?.(++hop, id);
      if (failure) throw failure;
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.id === id);
      if (!t) throw Object.assign(new Error('Transition not valid'), { response: { status: 400 } });
      calls.transitionIssue.push(fields && Object.keys(fields).length ? { id, fields } : { id });
      for (const [key, value] of Object.entries(fields ?? {})) {
        const allowed = t.fields?.[key]?.allowedValues?.find((option: any) => option.id === (value as any)?.id);
        issue.fields[key] = allowed ? structuredClone(allowed) : structuredClone(value);
      }
      issue.fields.status = status(t.to.name);
      opts.postFunction?.(t, issue.fields);
      if (opts.tick) issue.fields.updated = opts.tick();
    },
    transitionIssueToStatus: async (_key: string, name: string) => {
      calls.legacy.push(name);
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.to.name.toLowerCase() === name.toLowerCase());
      if (!t) return false;
      issue.fields.status = status(t.to.name);
      if (opts.tick) issue.fields.updated = opts.tick();
      return true;
    }
  };
  return { client, issue, calls };
}

const CHAIN: Record<string, Transition[]> = {
  'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
  'In Progress': [{ id: '21', name: 'Finish', to: to('Done'), hasScreen: true, fields: { resolution: RESOLUTION } }, { id: '22', name: 'Stop', to: to('To Do') }],
  Done: [{ id: '31', name: 'Reopen', to: to('To Do') }]
};
const DONE_PATH = [{ jiraStatus: 'Done', via: ['In Progress'] }];

// --- Field shaping ---

test('shapeTransitionFields shapes each value by the screen schema', () => {
  const screen = {
    resolution: RESOLUTION,
    priority: { schema: { type: 'priority', system: 'priority' } },
    security: { schema: { type: 'securitylevel', system: 'security' }, allowedValues: [{ id: '7', name: 'Internal' }] },
    customfield_1: { schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select', customId: 1 },
      allowedValues: [{ id: '501', value: 'Hardware' }] },
    customfield_2: { schema: { type: 'option', custom: 'x:select' } },
    customfield_3: { schema: { type: 'array', items: 'option', custom: 'x:multicheckboxes' }, allowedValues: [{ id: '601', value: 'One' }] },
    customfield_4: { schema: { type: 'array', items: 'option', custom: 'x:multiselect' } },
    labels: { schema: { type: 'array', items: 'string', system: 'labels' } },
    components: { schema: { type: 'array', items: 'component', system: 'components' } },
    fixVersions: { schema: { type: 'array', items: 'version', system: 'fixVersions' }, allowedValues: [{ id: '900', name: '1.0' }] },
    assignee: { schema: { type: 'user', system: 'assignee' } },
    customfield_5: { schema: { type: 'number', custom: 'x:float' } },
    customfield_6: { schema: { type: 'number', custom: 'x:float' } },
    customfield_7: { schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
    environment: { schema: { type: 'string', system: 'environment' } },
    customfield_8: { schema: { type: 'string', custom: 'x:textfield' } },
    customfield_9: { schema: { type: 'any', custom: 'x:other' } },
    customfield_10: { schema: { type: 'option-with-child', custom: 'x:cascadingselect' } }
  };
  const rows: JiraTransitionField[] = [
    ['resolution', 'as design'], ['priority', 'High'], ['security', 'internal'], ['customfield_1', 'hardware'], ['customfield_2', 'Free'],
    ['customfield_3', 'one'], ['customfield_4', 'Two'], ['labels', 'synced'], ['components', 'API'], ['fixVersions', '900'],
    ['assignee', ' 5b10ac8d82e05b22cc7d4ef5 '], ['customfield_5', '2.5'], ['customfield_6', 'n/a'], ['customfield_7', 'Line 1\nLine 2'],
    ['environment', 'prod'], ['customfield_8', 'Ticket #{{freshId}}'], ['customfield_9', 'plain'], ['customfield_10', 'Parent']
  ].map(([field, value]) => ({ jiraStatus: 'Done', field, value }));
  const { fields, skippedFields, unmatchedFields } = shapeTransitionFields({ id: '1', fields: screen }, rows, {}, 42);
  assert.deepEqual(fields, {
    resolution: { id: '10005' }, priority: { name: 'High' }, security: { id: '7' }, customfield_1: { id: '501' }, customfield_2: { value: 'Free' },
    customfield_3: [{ id: '601' }], customfield_4: [{ value: 'Two' }], labels: ['synced'], components: [{ name: 'API' }], fixVersions: [{ id: '900' }],
    assignee: { accountId: '5b10ac8d82e05b22cc7d4ef5' }, customfield_5: 2.5, customfield_6: 'n/a',
    customfield_7: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Line 1' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Line 2' }] }] },
    environment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'prod' }] }] },
    customfield_8: 'Ticket #42', customfield_9: 'plain', customfield_10: { value: 'Parent' }
  });
  assert.deepEqual([skippedFields, unmatchedFields], [[], []]);
});

test('shapeTransitionFields sends JSON as is, skips fields off the screen, filled fields and values the screen does not allow', () => {
  const screen = { resolution: RESOLUTION, customfield_1: { schema: { type: 'option', custom: 'x:select' } }, customfield_2: { schema: { type: 'string' } },
    assignee: { schema: { type: 'user', system: 'assignee' } } };
  const rows: JiraTransitionField[] = [
    { jiraStatus: 'Done', field: 'customfield_1', value: ' {"id": "{{freshId}}"} ' },
    { jiraStatus: 'Done', field: 'customfield_2', value: '{not json' },
    { jiraStatus: 'Done', field: 'resolution', value: 'Wontfix' },
    { jiraStatus: 'Done', field: 'assignee', value: 'abc' },
    { jiraStatus: 'Done', field: 'customfield_99', value: 'x' }
  ];
  const shaped = shapeTransitionFields({ fields: screen }, rows, { assignee: { accountId: 'someone' }, customfield_2: '' }, 7);
  assert.deepEqual(shaped.fields, { customfield_1: { id: '7' }, customfield_2: '{not json' });
  assert.deepEqual(shaped.skippedFields, ['customfield_99'], 'not on the transition screen');
  assert.deepEqual(shaped.unmatchedFields, ['resolution'], 'no allowed value matches: never sent');
  // The assignee already has a value: never overwritten, and not reported.
});

// --- Transition selection and paths ---

test('without transition fields or a path for the status, only the original transitionIssueToStatus runs', async () => {
  for (const options of [undefined, {}, { fields: [{ jiraStatus: 'Review', field: 'resolution', value: 'Done' }], paths: [{ jiraStatus: 'Review', via: ['In Progress'] }] }]) {
    const jira = fakeJira(CHAIN, 'In Progress');
    assert.deepEqual(await transitionJiraIssue(jira.client, 'P-1', 'Done', options), { moved: true, skippedFields: [], unmatchedFields: [] });
    assert.deepEqual([jira.calls.legacy, jira.calls.getTransitions, jira.calls.transitionIssue, jira.calls.getIssue], [['Done'], [], [], 0]);
  }
  const stuck = fakeJira(CHAIN, 'To Do');
  await assert.rejects(transitionJiraIssue(stuck.client, 'P-1', 'Done'), (error: any) =>
    error instanceof JiraTransitionUnavailableError && error.message === 'No Jira transition to status Done for P-1' && error.currentStatus === 'To Do');
  assert.deepEqual([stuck.calls.getTransitions, stuck.calls.transitionIssue], [[], []]);
});

test('of several transitions into a status, the one whose screen has the configured fields is used', async () => {
  // Live case: global "Completed" (no screen) and "Resolve" (screen with a required resolution) both lead to Completed.
  const workflow: Record<string, Transition[]> = { 'In Progress': [
    { id: '3', name: 'Completed', to: to('Completed'), hasScreen: false, fields: {} },
    { id: '111', name: 'Resolve', to: to('Completed'), hasScreen: true, fields: { resolution: RESOLUTION, assignee: { schema: { type: 'user', system: 'assignee' } } } }
  ] };
  const jira = fakeJira(workflow, 'In Progress');
  const result = await transitionJiraIssue(jira.client, 'P-1', 'completed', { fields: [{ jiraStatus: 'Completed', field: 'resolution', value: 'As Design' }], freshId: 5 });
  assert.deepEqual(result, { moved: true, skippedFields: [], unmatchedFields: [] });
  assert.deepEqual(jira.calls.transitionIssue, [{ id: '111', fields: { resolution: { id: '10005' } } }]);
  assert.deepEqual(jira.calls.getTransitions, [{ expandFields: true }]);
  assert.equal(jira.issue.fields.resolution.name, 'As Design');
});

test('a transition with a required screen field that stays empty is avoided; fields off the screen are reported', async () => {
  const workflow: Record<string, Transition[]> = { 'In Progress': [
    { id: '111', name: 'Resolve', to: to('Completed'), hasScreen: true, fields: { resolution: RESOLUTION } },
    { id: '3', name: 'Completed', to: to('Completed'), hasScreen: false, fields: {} }
  ] };
  const jira = fakeJira(workflow, 'In Progress');
  const result = await transitionJiraIssue(jira.client, 'P-1', 'Completed', { fields: [{ jiraStatus: 'Completed', field: 'customfield_1', value: 'x' }] });
  assert.deepEqual(jira.calls.transitionIssue, [{ id: '3' }], 'Resolve would be rejected: its required resolution is not sent');
  assert.deepEqual(result.skippedFields, ['customfield_1']);

  // A resolution the issue already has is not overwritten, and Resolve stays usable.
  const filled = fakeJira(workflow, 'In Progress', { fields: { resolution: { id: '10000', name: 'Done' } } });
  await transitionJiraIssue(filled.client, 'P-1', 'Completed', { fields: [{ jiraStatus: 'Completed', field: 'resolution', value: 'As Design' }] });
  assert.deepEqual(filled.calls.transitionIssue, [{ id: '111' }], 'more configured fields on the screen, none sent');
  assert.equal(filled.issue.fields.resolution.name, 'Done');
});

test('a path walks the intermediate status when there is no direct transition', async () => {
  const jira = fakeJira(CHAIN, 'To Do');
  const result = await transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: DONE_PATH, fields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }] });
  assert.deepEqual(result, { moved: true, skippedFields: [], unmatchedFields: [] });
  assert.deepEqual(jira.calls.transitionIssue, [{ id: '11' }, { id: '21', fields: { resolution: { id: '10000' } } }]);
  assert.equal(jira.issue.fields.status.name, 'Done');
  assert.equal(jira.calls.getIssue, 2, 'read at the start, and again before the second screen, which has a configured field');

  // Already at the intermediate status: one transition.
  const halfway = fakeJira(CHAIN, 'In Progress');
  await transitionJiraIssue(halfway.client, 'P-1', 'Done', { paths: DONE_PATH });
  assert.deepEqual(halfway.calls.transitionIssue, [{ id: '21' }]);
  assert.deepEqual(halfway.calls.legacy, []);

  // Already in the target status: nothing is sent.
  const done = fakeJira(CHAIN, 'Done');
  assert.equal((await transitionJiraIssue(done.client, 'P-1', 'Done', { paths: DONE_PATH })).moved, false);
  assert.deepEqual([done.calls.transitionIssue, done.calls.getTransitions], [[], []]);
});

test('a path re-reads the issue after a hop only when a later screen has configured fields', async () => {
  const jira = fakeJira(CHAIN, 'To Do', { postFunction: (t, fields) => { if (t.id === '11') fields.resolution = { id: '10000', name: 'Done' }; } });
  await transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: DONE_PATH, fields: [{ jiraStatus: 'Done', field: 'resolution', value: 'As Design' }] });
  assert.equal(jira.calls.getIssue, 2);
  assert.deepEqual(jira.calls.transitionIssue, [{ id: '11' }, { id: '21' }], 'the resolution a post-function set is not overwritten');
});

test('a path takes the furthest intermediate status reachable, and never matches an intermediate status by transition name', async () => {
  const workflow: Record<string, Transition[]> = {
    'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }, { id: '12', name: 'Fast track', to: to('Review') }],
    'In Progress': [{ id: '21', name: 'Submit', to: to('Review') }],
    Review: [{ id: '31', name: 'Approve', to: to('Done') }]
  };
  const jira = fakeJira(workflow, 'To Do');
  await transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: [{ jiraStatus: 'Done', via: ['In Progress', 'Review'] }] });
  assert.deepEqual(jira.calls.transitionIssue, [{ id: '12' }, { id: '31' }]);

  const byName = fakeJira({ 'To Do': [{ id: '14', name: 'In Progress', to: to('Blocked') }] }, 'To Do');
  await assert.rejects(transitionJiraIssue(byName.client, 'P-1', 'Done', { paths: DONE_PATH }), (error: any) =>
    error instanceof JiraTransitionUnavailableError && error.message === 'No Jira transition to status Done for P-1' &&
    error.currentStatus === 'To Do' && error.jiraTransitionHops === undefined);
  assert.deepEqual(byName.calls.transitionIssue, []);
});

test('a path stops after at most via.length + 1 transitions with the reached status in the error', async () => {
  const workflow: Record<string, Transition[]> = {
    'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
    'In Progress': [{ id: '21', name: 'Submit', to: to('Review') }],
    Review: [{ id: '31', name: 'Back', to: to('To Do') }]
  };
  const jira = fakeJira(workflow, 'To Do');
  await assert.rejects(transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: [{ jiraStatus: 'Done', via: ['In Progress', 'Review'] }] }), (error: any) => {
    assert.ok(error instanceof JiraTransitionUnavailableError);
    assert.ok(error.message.startsWith('No Jira transition to status Done for P-1'));
    assert.equal(error.message, 'No Jira transition to status Done for P-1 (stopped at "Review" after 2 transitions)');
    assert.equal(error.currentStatus, 'Review');
    assert.deepEqual(error.jiraTransitionHops, ['In Progress', 'Review']);
    return true;
  });
  assert.equal(jira.calls.transitionIssue.length, 2);

  // Transition fields without a path and without a transition: the original error text.
  const none = fakeJira(CHAIN, 'To Do');
  await assert.rejects(transitionJiraIssue(none.client, 'P-1', 'Done', { fields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }] }),
    (error: any) => error instanceof JiraTransitionUnavailableError && error.message === 'No Jira transition to status Done for P-1' && error.currentStatus === 'To Do');
});

test('after a hop the issue is read again before a required screen field decides between several transitions', async () => {
  const REQUIRED_TEAM = { required: true, schema: { type: 'string', custom: 'x:textfield' }, operations: ['set'] };
  const workflow: Record<string, Transition[]> = {
    'To Do': [{ id: '11', name: 'Start', to: to('In Progress'), hasScreen: true, fields: { resolution: RESOLUTION } }],
    // Jira's order puts the screen transition first; it needs a team, which the first hop's post-function sets.
    'In Progress': [{ id: '21', name: 'Finish with team', to: to('Done'), hasScreen: true, fields: { customfield_team: REQUIRED_TEAM } },
      { id: '22', name: 'Finish', to: to('Done') }]
  };
  const jira = fakeJira(workflow, 'To Do', { postFunction: (transition, fields) => { if (transition.id === '11') fields.customfield_team = 'Ops'; } });
  const result = await transitionJiraIssue(jira.client, 'P-1', 'Done', {
    paths: [{ jiraStatus: 'Done', via: ['In Progress'] }],
    fields: [{ jiraStatus: 'In Progress', field: 'resolution', value: 'Done' }]
  });
  assert.equal(result.moved, true);
  assert.deepEqual(jira.calls.transitionIssue.map(call => call.id), ['11', '21'], 'the team set by the first hop no longer blocks the first transition');
  assert.equal(jira.calls.getIssue, 2);
});

test('an error after a hop keeps its identity and carries the statuses reached', async () => {
  const limited = Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } }, connectionId: 'jira-1' });
  const jira = fakeJira(CHAIN, 'To Do', { fail: hop => hop === 2 ? limited : undefined });
  await assert.rejects(transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: DONE_PATH }), (error: any) => {
    assert.deepEqual([error.response.status, error.connectionId, error.jiraTransitionHops], [429, 'jira-1', ['In Progress']]);
    assert.equal(error, limited, 'never wrapped (Project Pitfalls §20)');
    return true;
  });
  const first = Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });
  const early = fakeJira(CHAIN, 'To Do', { fail: hop => hop === 1 ? first : undefined });
  await assert.rejects(transitionJiraIssue(early.client, 'P-1', 'Done', { paths: DONE_PATH }), (error: any) => error === first && !('jiraTransitionHops' in error));
});

// --- Handler: partial chains, resume, creation and echo ---

function handlerFixture(t: TestContext, overrides: Partial<IntegrationRule> = {}, jiraOpts: Parameters<typeof fakeJira>[2] = {}, options: { linked?: boolean; ticketStatus?: number } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, { id: 'rule', name: 'Transitions', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [],
    // Review has a Jira -> Freshworks row: with status rows, a Jira status without one is left alone (JFSHD-214).
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2 }, { jiraStatus: 'In Progress', freshStatus: 3 }, { jiraStatus: 'Done', freshStatus: 5 },
      { jiraStatus: 'Review', freshStatus: 3, direction: 'JIRA_TO_FRESH' }],
    priorityMappings: [{ jiraPriority: 'Low', freshPriority: 1 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, syncComments: false, syncAttachments: false,
    syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false, jiraTransitionPaths: DONE_PATH, ...overrides } as any);
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  const jira = fakeJira(CHAIN, 'To Do', { tick, ...jiraOpts });
  const ticket: any = { id: 1, subject: 'subject', description: '', status: options.ticketStatus ?? 2, priority: 1, responder_id: null, custom_fields: {}, updated_at: tick() };
  if (options.linked !== false) {
    db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
      metadata: {
        jiraSnapshot: { summary: 'subject', description: '', status: 'To Do', priority: 'Low', customFields: {} },
        freshSnapshot: { summary: 'subject', description: '', status: 2, priority: 1, assignee: null, customFields: {} }
      } } as any);
  }
  const writes = { jira: () => jira.calls.transitionIssue.length + jira.calls.legacy.length + updates.jira, fresh: [] as any[] };
  const updates = { jira: 0 };
  jira.client.validateFieldsAgainstEditMeta = async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] });
  jira.client.updateIssue = async (_: string, fields: any) => { updates.jira++; Object.assign(jira.issue.fields, structuredClone(fields), { updated: tick() }); };
  jira.client.createIssue = async () => ({ id: '1', key: 'P-1' });
  jira.client.findCreationMarker = async () => [];
  jira.client.createRemoteLink = async () => null;
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    getTicketUrl: (id: number) => `https://fresh.invalid/${id}`,
    getRemoteLinkBranding: () => ({ applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' }),
    updateTicket: async (_: number, payload: any) => {
      fresh.writes.push(structuredClone(payload));
      const { customFields, responderId, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest), { updated_at: tick() });
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...structuredClone(customFields) };
      if (responderId !== undefined) ticket.responder_id = responderId;
      return structuredClone(ticket);
    },
    writes: writes.fresh
  };
  const engine = () => {
    const instance: any = new SyncEngine(db);
    instance.getClients = () => ({ jiraClient: jira.client, freshClient: fresh, ...ids });
    return instance;
  };
  const poll = async (side: 'jira' | 'fresh') => side === 'jira'
    ? engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'POLLING' })
    : engine().handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'POLLING' });
  const stored = (): SyncLink => db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!;
  const editFresh = (status: number) => Object.assign(ticket, { status, updated_at: tick() });
  const moveJira = (name: string) => Object.assign(jira.issue.fields, { status: status(name), updated: tick() });
  return { db, jira, ticket, writes, engine, poll, stored, editFresh, moveJira };
}

const unavailable = () => Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });

/** A rule whose Done path stopped after its first transition: Jira in In Progress, the ticket Closed (5). */
async function partialChain(t: TestContext) {
  const control = { failing: true };
  const f = handlerFixture(t, {}, { fail: hop => control.failing && hop === 2 ? unavailable() : undefined });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');
  return { f, control };
}

test('a rule resync after a partial chain finishes it from Freshworks instead of copying the intermediate status (LAST_WINS)', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  // The hop made Jira the newer side; without the flag a LAST_WINS resync would push Jira to Freshworks.
  assert.equal(await f.engine().resyncLink('rule', 'link'), true);
  assert.equal(f.jira.issue.fields.status.name, 'Done');
  assert.deepEqual(f.writes.fresh, []);
  assert.equal(f.ticket.status, 5);
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
});

test('a rule resync during an unfinished chain forces nothing else: a newer Jira edit stays (LAST_WINS)', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  Object.assign(f.jira.issue.fields, { summary: 'edited in Jira', updated: new Date(Date.parse(f.jira.issue.fields.updated) + 60_000).toISOString() });
  await f.engine().resyncLink('rule', 'link');
  assert.equal(f.jira.issue.fields.status.name, 'Done', 'the chain is finished');
  assert.equal(f.jira.issue.fields.summary, 'edited in Jira', 'the Freshworks subject is not forced over the newer Jira edit');
  assert.deepEqual(f.writes.fresh, []);
});

test('a rule resync during an unfinished chain does not override a Jira user who moved the issue (LAST_WINS)', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  f.moveJira('Review');
  CHAIN.Review = [{ id: '41', name: 'Approve', to: to('Done') }];
  t.after(() => { delete CHAIN.Review; });
  await f.engine().resyncLink('rule', 'link');
  assert.equal(f.jira.issue.fields.status.name, 'Review');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
});

test('a status mapped by a field mapping is held back too while a chain is unfinished', async t => {
  const control = { failing: true };
  const f = handlerFixture(t, {
    statusMappings: [],
    fieldMappings: [{ jiraField: 'status', freshField: 'status', direction: 'BIDIRECTIONAL',
      valueMapping: [{ from: 'To Do', to: '2' }, { from: 'In Progress', to: '3' }, { from: 'Done', to: '5' }] }]
  } as any, { fail: hop => control.failing && hop === 2 ? unavailable() : undefined });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');
  await f.engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL', forceFieldSync: true });
  assert.ok(f.writes.fresh.every(payload => payload.status === undefined), JSON.stringify(f.writes.fresh));
  assert.equal(f.ticket.status, 5);
});

test('a creation whose initial path stopped part way is not reverted by a forced Jira run or a resync', async t => {
  const control = { failing: true };
  const f = handlerFixture(t, {}, { fail: hop => control.failing && hop === 2 ? unavailable() : undefined }, { linked: false, ticketStatus: 5 });
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  assert.equal(f.stored().metadata!.pendingPostCreate, true);
  await f.engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL', forceFieldSync: true });
  assert.ok(f.writes.fresh.every(payload => payload.status === undefined), JSON.stringify(f.writes.fresh));
  control.failing = false;
  // Jira is the newer side (as after a hop with a later timestamp): a LAST_WINS resync would otherwise pick it.
  f.jira.issue.fields.updated = new Date(Date.parse(f.ticket.updated_at) + 3_600_000).toISOString();
  await f.engine().resyncLink('rule', f.stored().id);
  assert.deepEqual([f.jira.issue.fields.status.name, f.ticket.status], ['Done', 5]);
  assert.equal(f.stored().metadata!.pendingPostCreate, undefined);
});

test('a rule switched to Jira -> Freshworks drops the mark of an unfinished chain', async t => {
  const { f } = await partialChain(t);
  f.db.saveIntegration({ ...f.db.getIntegration('rule')!, direction: 'JIRA_TO_FRESH' });
  await f.poll('jira');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
});

test('a Jira user moving the issue during an unfinished chain wins over a newer, unrelated Freshworks edit (LAST_WINS)', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  f.moveJira('Review');
  Object.assign(f.ticket, { subject: 'edited in Freshworks', updated_at: new Date(Date.parse(f.jira.issue.fields.updated) + 60_000).toISOString() });
  const transitions = f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length;
  await f.poll('fresh');
  assert.equal(f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length, transitions, 'the Jira move is not reverted');
  assert.deepEqual([f.jira.issue.fields.status.name, f.jira.issue.fields.summary], ['Review', 'edited in Freshworks']);
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  await f.poll('jira');
  assert.equal(f.ticket.status, 3, 'the Jira status is copied to Freshworks');
});

test('a Freshworks status changed after the Jira move still moves Jira (LAST_WINS), and FRESH_WINS keeps Freshworks', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  f.moveJira('Review');
  CHAIN.Review = [{ id: '41', name: 'Reopen', to: to('To Do') }];
  t.after(() => { delete CHAIN.Review; });
  f.editFresh(2);
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'To Do', 'the newer Freshworks status wins');

  const fresh = handlerFixture(t, { conflictResolution: 'FRESH_WINS' }, { fail: hop => hop === 2 ? unavailable() : undefined });
  fresh.editFresh(5);
  await assert.rejects(fresh.poll('fresh'), /Service Unavailable/);
  fresh.moveJira('Review');
  CHAIN.Review = [{ id: '41', name: 'Approve', to: to('Done') }];
  fresh.jira.client.transitionIssue = async (_key: string, id: string) => {
    const t2 = (CHAIN[fresh.jira.issue.fields.status.name] ?? []).find(candidate => candidate.id === id)!;
    fresh.jira.calls.transitionIssue.push({ id });
    fresh.jira.issue.fields.status = status(t2.to.name);
  };
  await fresh.poll('fresh');
  assert.equal(fresh.jira.issue.fields.status.name, 'Done', 'FRESH_WINS: Freshworks stays the source of truth');
});

test('a status mapped to a Freshworks custom field is held back too while a chain is unfinished', async t => {
  const control = { failing: true };
  const f = handlerFixture(t, {
    fieldMappings: [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' }]
  } as any, { fail: hop => control.failing && hop === 2 ? unavailable() : undefined });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  await f.engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL', forceFieldSync: true });
  assert.ok(f.writes.fresh.every(payload => payload.customFields?.cf_jira_status === undefined && payload.status === undefined), JSON.stringify(f.writes.fresh));
  f.moveJira('Review');
  await f.poll('jira');
  assert.equal(f.ticket.custom_fields.cf_jira_status, 'Review', 'a real Jira change is still copied');
});

test('a status mirror held while a chain is unfinished gets the final status once the chain finishes (JFSHD-144)', async t => {
  const control = { failing: true };
  const f = handlerFixture(t, {
    fieldMappings: [{ jiraField: 'status', freshField: 'custom_fields.cf_jira_status', direction: 'JIRA_TO_FRESH' }]
  } as any, { fail: hop => control.failing && hop === 2 ? unavailable() : undefined });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  await f.poll('jira');
  assert.equal(f.ticket.custom_fields.cf_jira_status, undefined, 'the intermediate status is held back');
  control.failing = false;
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'Done');
  const before = f.writes.fresh.length;
  await f.poll('jira');
  assert.deepEqual(f.writes.fresh.slice(before).map(payload => payload.customFields), [{ cf_jira_status: 'Done' }]);
  const settled = [f.writes.jira(), f.writes.fresh.length];
  await f.poll('fresh');
  await f.poll('jira');
  assert.deepEqual([f.writes.jira(), f.writes.fresh.length], settled, 'no echo');
});

test('a forced Jira -> Freshworks run during an unfinished chain does not copy the intermediate status', async t => {
  const { f } = await partialChain(t);
  await f.engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'MANUAL', forceFieldSync: true });
  assert.ok(f.writes.fresh.every(payload => payload.status === undefined), JSON.stringify(f.writes.fresh));
  assert.equal(f.ticket.status, 5);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done', 'the chain is still to be finished');
});

test('a Jira user moving the issue during an unfinished chain wins once Jira -> Freshworks copies it', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  f.moveJira('Review');
  await f.poll('jira');
  assert.deepEqual(f.writes.fresh.map(payload => payload.status), [3], 'the real Jira change is copied');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  const transitions = f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length;
  await f.poll('fresh');
  assert.equal(f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length, transitions, 'no echo of the copied status');
  assert.equal(f.jira.issue.fields.status.name, 'Review');
});

test('a Jira user moving the issue during an unfinished chain is not overridden by the resume (LAST_WINS)', async t => {
  const { f, control } = await partialChain(t);
  control.failing = false;
  f.moveJira('Review');
  const transitions = f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length;
  await f.poll('fresh');
  assert.equal(f.jira.calls.transitionIssue.length + f.jira.calls.legacy.length, transitions);
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  await f.poll('jira');
  assert.deepEqual([f.jira.issue.fields.status.name, f.ticket.status], ['Review', 3]);
});

for (const [name, failure] of [
  ['HTTP 400', Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { errorMessages: ['Field resolution is required'] } } })],
  ['HTTP 429', Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } }, connectionId: 'jira' })]
] as const) {
  test(`a path that fails on its second transition (${name}) records the reached status and finishes on the next run`, async t => {
    let failing = true;
    const f = handlerFixture(t, {}, { fail: hop => failing && hop === 2 ? failure : undefined });
    f.editFresh(5);
    await assert.rejects(f.poll('fresh'), (error: any) => error === failure && JSON.stringify(error.jiraTransitionHops) === '["In Progress"]');
    assert.equal(f.jira.issue.fields.status.name, 'In Progress');
    const partial = f.stored();
    assert.deepEqual([partial.metadata!.jiraSnapshot!.status, partial.metadata!.jiraSnapshot!.statusCategory], ['In Progress', 'indeterminate']);
    assert.equal(partial.metadata!.pendingJiraTransition, 'Done');
    assert.equal(partial.metadata!.freshSnapshot!.status, 2, 'the Freshworks snapshot is not advanced');
    assert.deepEqual(pendingWork(partial.metadata), [{ kind: 'JIRA_TRANSITION' }]);
    assert.equal(linkState(partial), 'RECOVERY_PENDING');

    // The intermediate status is ours: a Jira -> Freshworks poll writes nothing to Freshworks.
    await f.poll('jira');
    assert.deepEqual(f.writes.fresh, []);
    assert.equal(f.ticket.status, 5);

    failing = false;
    await f.poll('fresh');
    assert.equal(f.jira.issue.fields.status.name, 'Done');
    assert.deepEqual(f.jira.calls.transitionIssue.map(call => call.id), ['11', '21']);
    const done = f.stored();
    assert.equal(done.metadata!.pendingJiraTransition, undefined);
    assert.deepEqual([done.metadata!.jiraSnapshot!.status, done.metadata!.jiraSnapshot!.statusCategory, done.metadata!.freshSnapshot!.status], ['Done', 'done', 5]);
    const before = f.writes.jira();
    for (let i = 0; i < 2; i++) { await f.poll('jira'); await f.poll('fresh'); }
    assert.deepEqual([f.writes.jira() - before, f.writes.fresh], [0, []], 'no echo');
    assert.equal(isClosedLink(f.stored()), true);
  });
}

test('when the readback after a partial chain fails, the last destination is recorded without a category', async t => {
  const f = handlerFixture(t, {}, { fail: hop => hop === 2 ? Object.assign(new Error('boom'), { response: { status: 503 } }) : undefined });
  f.editFresh(5);
  const getIssue = f.jira.client.getIssue;
  // Reads before the first transition succeed; the readback after the failed second one does not.
  f.jira.client.getIssue = async (key: string) => { if (f.jira.calls.transitionIssue.length) throw new Error('read failed'); return getIssue(key); };
  await assert.rejects(f.poll('fresh'), /boom/);
  assert.deepEqual([f.stored().metadata!.jiraSnapshot!.status, f.stored().metadata!.jiraSnapshot!.statusCategory], ['In Progress', undefined]);
  assert.equal(f.stored().metadata!.pendingJiraTransition, 'Done');
});

test('LAST_WINS: a retry after a partial chain finishes it although a post-function changed the assignee', async t => {
  let failing = true;
  const f = handlerFixture(t, {}, {
    fail: hop => failing && hop === 2 ? Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }) : undefined,
    postFunction: (transition, fields) => { if (transition.id === '11') fields.assignee = { accountId: 'workflow-bot' }; }
  });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  failing = false;
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'Done', 'the conflict policy suppresses field writes, not the unfinished chain');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'Done');
  const log = f.db.getLogs(50).find((entry: any) => entry.action === 'UPDATE_ISSUE' && entry.status === 'SUCCESS');
  assert.match(log?.message ?? '', /^Finished the Jira transition path of P-1 from Freshworks ticket #1 \(fields: status\); other field updates skipped/);
  await f.poll('jira');
  assert.deepEqual(f.writes.fresh, [], 'neither the reached status nor the post-function assignee is copied back');
});

test('a ticket moved while a chain was unfinished is resumed into its current status', async t => {
  let failing = true;
  const f = handlerFixture(t, {}, { fail: hop => failing && hop === 2 ? Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }) : undefined });
  f.editFresh(5);
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  failing = false;
  f.editFresh(2);
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'To Do');
  assert.deepEqual([f.jira.calls.transitionIssue.map(call => call.id), f.jira.calls.legacy], [['11'], ['To Do']], 'To Do has no path: the original transition');
  assert.equal(f.stored().metadata!.pendingJiraTransition, undefined);
  assert.equal(f.stored().metadata!.freshSnapshot!.status, 2);
});

test('a creation whose initial path fails part way records the reached status and resumes it', async t => {
  let failing = true;
  const f = handlerFixture(t, {}, { fail: hop => failing && hop === 2 ? Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }) : undefined },
    { linked: false, ticketStatus: 5 });
  await assert.rejects(f.poll('fresh'), /Service Unavailable/);
  const created = f.stored();
  assert.equal(created.metadata!.pendingPostCreate, true);
  assert.equal(created.metadata!.pendingJiraTransition, undefined, 'pendingPostCreate already resumes the chain');
  assert.deepEqual([created.metadata!.jiraSnapshot!.status, created.metadata!.jiraSnapshot!.statusCategory], ['In Progress', 'indeterminate']);

  await f.poll('jira');
  assert.deepEqual(f.writes.fresh, [], 'the intermediate status is not copied to Freshworks');

  failing = false;
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'Done');
  assert.equal(f.stored().metadata!.pendingPostCreate, undefined);
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'Done');
  assert.equal(f.stored().metadata!.jiraSnapshot!.statusCategory, 'done', 'the category of the intermediate status is not kept');
  assert.equal(isClosedLink(f.stored()), true);
});

test('a creation whose path is unavailable part way logs the reached status and claims only it', async t => {
  const f = handlerFixture(t, { jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress', 'Review'] }] },
    {}, { linked: false, ticketStatus: 5 });
  f.jira.client.getTransitions = async () => f.jira.issue.fields.status.name === 'To Do' ? [{ id: '11', name: 'Start', to: to('In Progress') }] : [];
  assert.equal(await f.poll('fresh'), true);
  assert.equal(f.stored().metadata!.jiraSnapshot!.status, 'In Progress');
  // The creation succeeded: the status the workflow does not allow is a SKIPPED entry, not a failure (JFSHD-214).
  assert.equal(f.db.getLogs(50).some((entry: any) => entry.status === 'FAILED'), false);
  const log = f.db.getLogs(50).find((entry: any) => entry.status === 'SKIPPED' && /^Initial status transition/.test(entry.message));
  assert.equal(log?.message, 'Initial status transition to "Done" is not available in the Jira workflow for P-1; status stopped at "In Progress"');
});

test('a transition sets a Jira field mapped to Freshworks: one Freshworks write of that field, then no echo', async t => {
  const f = handlerFixture(t, {
    fieldMappings: [{ jiraField: 'resolution.name', freshField: 'custom_fields.cf_resolution', direction: 'JIRA_TO_FRESH' }],
    jiraTransitionFields: [{ jiraStatus: 'Done', field: 'resolution', value: 'As Design' }]
  } as any);
  await f.poll('jira');
  await f.poll('fresh');
  assert.deepEqual([f.writes.jira(), f.writes.fresh], [0, []], 'in sync before the edit');

  f.editFresh(5);
  await f.poll('fresh');
  assert.deepEqual(f.jira.calls.transitionIssue, [{ id: '11' }, { id: '21', fields: { resolution: { id: '10005' } } }]);
  const log = f.db.getLogs(50).find((entry: any) => entry.status === 'SUCCESS' && /Updated Jira issue/.test(entry.message));
  assert.match(log!.message, /\(fields: status\)$/);

  await f.poll('jira');
  assert.deepEqual(f.writes.fresh, [{ customFields: { cf_resolution: 'As Design' } }], 'the transition-written field propagates once; the status does not');
  const jiraWrites = f.writes.jira();
  for (let i = 0; i < 3; i++) { await f.poll('fresh'); await f.poll('jira'); }
  assert.deepEqual([f.writes.jira() - jiraWrites, f.writes.fresh.length], [0, 1], 'no further writes on either side');
});

test('the update log names transition fields that were not sent', async t => {
  const f = handlerFixture(t, { jiraTransitionPaths: [], jiraTransitionFields: [
    { jiraStatus: 'In Progress', field: 'customfield_1', value: 'x' }
  ] } as any);
  f.editFresh(3);
  await f.poll('fresh');
  assert.equal(f.jira.issue.fields.status.name, 'In Progress');
  const log = f.db.getLogs(50).find((entry: any) => entry.status === 'SUCCESS' && /Updated Jira issue/.test(entry.message));
  assert.match(log!.message, /\(fields: status\); transition fields not on the Jira transition screen: customfield_1$/);
});

// --- Closed linked sweep ---

test('custom Freshworks statuses count as closed only when configured, and only with Jira done', () => {
  const link = (freshStatus: unknown, category = 'done'): SyncLink => ({ id: 'l', integrationId: 'r', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, lastSyncedAt: '',
    metadata: { jiraSnapshot: { status: 'Done', statusCategory: category }, freshSnapshot: { status: freshStatus as number } } });
  assert.equal(isClosedLink(link(6)), false, 'not configured');
  assert.equal(isClosedLink(link(6), false, [6]), true);
  assert.equal(isClosedLink(link('6'), false, [6]), true, 'also as a string');
  assert.equal(isClosedLink(link(6, 'indeterminate'), false, [6]), false, 'Jira not done');
  assert.equal(isClosedLink(link(7), false, [6]), false);
  assert.equal(isClosedLink(link(6), true, [6]), false, 'reserved side effect');
  assert.equal(isClosedLink(link(4), false, [6]), true, 'Resolved stays closed');
  assert.equal(linkState(link(6), false, [6]), 'CLOSED');
  assert.equal(linkState(link(6)), 'ACTIVE');
  assert.equal(isClosedLink({ ...link(6), metadata: { ...link(6).metadata, pendingJiraTransition: 'Done' } }, false, [6]), false, 'unfinished chain');
});
