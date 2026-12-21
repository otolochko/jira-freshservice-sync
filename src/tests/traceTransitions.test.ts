import test from 'node:test';
import assert from 'node:assert/strict';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { applyInitialJiraStatus, JiraTransitionUnavailableError, transitionJiraIssue, type JiraTransitionOptions } from '../services/sync/jiraTransitions.js';
import type { TraceLine } from '../types/index.js';

// Decision lines of Jira transitions with fields and paths (Project Pitfalls §48): additive, the results never change.

const RESOLUTION = { required: true, schema: { type: 'resolution', system: 'resolution' }, operations: ['set'],
  allowedValues: [{ id: '10000', name: 'Done' }, { id: '10005', name: 'As Design' }] };
const to = (name: string) => ({ id: name, name });
const status = (name: string) => ({ name });

type Transition = { id: string; name: string; to: { id: string; name: string }; fields?: Record<string, any> };

/** A Jira workflow in memory: `workflow[status]` lists the transitions offered from that status. */
function fakeJira(workflow: Record<string, Transition[]>, start: string) {
  const issue: any = { fields: { summary: 's', status: status(start) } };
  const calls: string[] = [];
  const sent: Array<{ id: string; fields?: Record<string, unknown> }> = [];
  const client: any = {
    getIssue: async () => { calls.push('getIssue'); return structuredClone(issue); },
    getTransitions: async (_key: string, options?: { expandFields?: boolean }) => {
      calls.push(`getTransitions:${options?.expandFields ? 'fields' : 'plain'}`);
      return (workflow[issue.fields.status.name] ?? []).map(t => {
        const copy = structuredClone(t);
        if (!options?.expandFields) delete copy.fields;
        return copy;
      });
    },
    transitionIssue: async (_key: string, id: string, fields?: Record<string, unknown>) => {
      calls.push(`transitionIssue:${id}`);
      sent.push({ id, fields });
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.id === id)!;
      issue.fields.status = status(t.to.name);
    },
    transitionIssueToStatus: async (_key: string, name: string) => {
      calls.push(`legacy:${name}`);
      const t = (workflow[issue.fields.status.name] ?? []).find(candidate => candidate.to.name === name);
      if (!t) return false;
      issue.fields.status = status(t.to.name);
      return true;
    }
  };
  return { client, calls, sent };
}

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const find = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));

async function traced<T>(fn: () => Promise<T>): Promise<{ trace: FinishedTrace; result: T }> {
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r' }, fn);
  return { trace: traces[0], result };
}

const SCREEN_REQUIRED = { required: true, schema: { type: 'string', custom: 'x:textfield' } };
const DONE_ROWS = [{ jiraStatus: 'Done', field: 'resolution', value: 'as design' }, { jiraStatus: 'Done', field: 'customfield_99', value: 'x' }];

test('candidates, blocked transitions, the choice, skipped fields and the sent fields are traced; the result is the same untraced', async () => {
  const workflow = { 'In Progress': [
    { id: '21', name: 'Finish', to: to('Done'), fields: { resolution: RESOLUTION, customfield_5: SCREEN_REQUIRED } },
    { id: '22', name: 'Close', to: to('Done'), fields: { resolution: RESOLUTION } }
  ] };
  const options: JiraTransitionOptions = { fields: DONE_ROWS };
  const plain = fakeJira(workflow, 'In Progress');
  const expected = await transitionJiraIssue(plain.client, 'P-1', 'Done', options);

  const jira = fakeJira(workflow, 'In Progress');
  const { trace, result } = await traced(() => transitionJiraIssue(jira.client, 'P-1', 'Done', options));
  assert.deepEqual(result, expected);
  assert.deepEqual(result, { moved: true, skippedFields: ['customfield_99'], unmatchedFields: [] });
  assert.deepEqual(jira.calls, plain.calls, 'the same calls in the same order');
  assert.deepEqual(jira.sent, plain.sent);
  assert.deepEqual(jira.sent, [{ id: '22', fields: { resolution: { id: '10005' } } }]);

  const start = find(trace, 'Transition of P-1 to "Done" from "In Progress"');
  assert.equal(start?.level, 'INFO');
  assert.deepEqual(start?.data, { via: [], configuredFields: ['resolution (Done)', 'customfield_99 (Done)'] });
  const available = find(trace, 'Available transitions of P-1 (step 1)');
  assert.equal(available?.level, 'DEBUG');
  assert.deepEqual(available?.data, [
    { id: '21', name: 'Finish', to: 'Done', required: ['resolution', 'customfield_5'] },
    { id: '22', name: 'Close', to: 'Done', required: ['resolution'] }
  ]);
  const candidates = find(trace, 'Transition candidates to "Done" by destination status');
  assert.equal(candidates?.level, 'INFO');
  assert.deepEqual(candidates?.data, { ids: ['21', '22'] });
  const blocked = find(trace, /^Transitions blocked by required fields/);
  assert.equal(blocked?.level, 'INFO');
  assert.deepEqual(blocked?.data, [{ id: '21', name: 'Finish', fields: ['customfield_5'] }]);
  assert.doesNotMatch(blocked!.msg, /all were kept/);
  const chose = find(trace, 'Chose transition #22 "Close" → "Done" (1 configured fields on its screen)');
  assert.equal(chose?.level, 'INFO');
  const skipped = find(trace, 'Transition fields not on the screen of transition #22: [customfield_99]');
  assert.equal(skipped?.level, 'WARN');
  assert.equal(find(trace, /does not allow/), undefined);
  const sentFields = find(trace, 'Fields sent with transition #22');
  assert.equal(sentFields?.level, 'DEBUG');
  assert.deepEqual(sentFields?.data, { resolution: { id: '10005' } });
});

test('values the screen does not allow are a WARN; when a required field blocks every candidate all are kept and the line says so', async () => {
  const workflow = { 'In Progress': [{ id: '21', name: 'Finish', to: to('Done'), fields: { resolution: RESOLUTION } }] };
  const jira = fakeJira(workflow, 'In Progress');
  const { trace, result } = await traced(() => transitionJiraIssue(jira.client, 'P-1', 'Done', { fields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Nonsense' }] }));
  assert.deepEqual(result, { moved: true, skippedFields: [], unmatchedFields: ['resolution'] });
  const unmatched = find(trace, 'Transition field values the screen of transition #21 does not allow: [resolution]');
  assert.equal(unmatched?.level, 'WARN');
  const blocked = find(trace, /^Transitions blocked by required fields/);
  assert.match(blocked!.msg, /all were kept/);
  assert.deepEqual(blocked?.data, [{ id: '21', name: 'Finish', fields: ['resolution'] }]);
  assert.ok(find(trace, /^Chose transition #21 "Finish"/));
  assert.equal(find(trace, /^Fields sent with transition/), undefined, 'nothing was sent');
});

test('a path walks an intermediate status: candidate rule, second lookup and the fields read again are traced', async () => {
  const workflow = {
    'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }],
    'In Progress': [{ id: '21', name: 'Finish', to: to('Done'), fields: { resolution: RESOLUTION } }]
  };
  const jira = fakeJira(workflow, 'To Do');
  const { trace, result } = await traced(() => transitionJiraIssue(jira.client, 'P-1', 'Done', {
    paths: [{ jiraStatus: 'Done', via: ['In Progress'] }], fields: [{ jiraStatus: 'Done', field: 'resolution', value: 'As Design' }] }));
  assert.equal(result.moved, true);
  assert.deepEqual(jira.calls, ['getIssue', 'getTransitions:fields', 'transitionIssue:11', 'getTransitions:fields', 'getIssue', 'transitionIssue:21']);
  const via = find(trace, 'Transition candidates to "Done" via the intermediate status "In Progress"');
  assert.deepEqual(via?.data, { ids: ['11'] });
  assert.ok(find(trace, 'Available transitions of P-1 (step 2)'));
  assert.equal(find(trace, /^Fields of P-1 read again before choosing the transition \(step 2\)/)?.level, 'DEBUG');
  assert.ok(find(trace, 'Transition candidates to "Done" by destination status'));
});

test('a transition found by its name is traced as such, and without configured fields the available list has no required ids', async () => {
  const workflow = { 'In Progress': [{ id: '31', name: 'Done', to: to('Closed') }] };
  const jira = fakeJira(workflow, 'In Progress');
  const { trace } = await traced(() => transitionJiraIssue(jira.client, 'P-1', 'Done', { paths: [{ jiraStatus: 'Done', via: [] }] }));
  assert.deepEqual(find(trace, 'Available transitions of P-1 (step 1)')?.data, [{ id: '31', name: 'Done', to: 'Closed' }]);
  assert.deepEqual(find(trace, 'Transition candidates to "Done" by transition name')?.data, { ids: ['31'] });
  assert.ok(find(trace, 'Chose transition #31 "Done" → "Closed" (0 configured fields on its screen)'));
  assert.equal(find(trace, /^Transitions blocked/), undefined);
});

test('already in the status: no transition, in the configured and the legacy branch', async () => {
  const configured = fakeJira({}, 'Done');
  const first = await traced(() => transitionJiraIssue(configured.client, 'P-1', 'done', { fields: DONE_ROWS }));
  assert.deepEqual(first.result, { moved: false, skippedFields: [], unmatchedFields: [] });
  assert.deepEqual(configured.calls, ['getIssue']);
  assert.equal(find(first.trace, 'P-1 is already in "done": no transition')?.level, 'INFO');

  const legacy = fakeJira({}, 'Done');
  const second = await traced(() => transitionJiraIssue(legacy.client, 'P-1', 'Done'));
  assert.deepEqual(second.result, { moved: false, skippedFields: [], unmatchedFields: [] });
  assert.deepEqual(legacy.calls, ['legacy:Done', 'getIssue']);
  assert.equal(find(second.trace, 'P-1 is already in "Done": no transition')?.level, 'INFO');
  assert.equal(find(second.trace, 'Transition of P-1 to "Done": no transition fields or path configured for it, the first transition leading there is used')?.level, 'DEBUG');
});

test('the legacy branch names its choice before the client call', async () => {
  const jira = fakeJira({ 'To Do': [{ id: '11', name: 'Start', to: to('Done') }] }, 'To Do');
  const { trace, result } = await traced(() => transitionJiraIssue(jira.client, 'P-1', 'Done'));
  assert.equal(result.moved, true);
  assert.deepEqual(jira.calls, ['legacy:Done']);
  assert.ok(find(trace, /no transition fields or path configured/));
});

test('a stopped path traces where it stopped; the thrown error and its hops are unchanged', async () => {
  const workflow = { 'To Do': [{ id: '11', name: 'Start', to: to('In Progress') }], 'In Progress': [{ id: '22', name: 'Stop', to: to('To Do') }] };
  const options: JiraTransitionOptions = { paths: [{ jiraStatus: 'Done', via: ['In Progress'] }] };
  const errorOf = async (run: <T>(fn: () => Promise<T>) => Promise<T>) => {
    const jira = fakeJira(workflow, 'To Do');
    try { await run(() => transitionJiraIssue(jira.client, 'P-1', 'Done', options)); } catch (error) { return { error, calls: jira.calls }; }
    return assert.fail('expected a throw');
  };
  const plain = await errorOf(fn => fn());
  const { traces, sink } = collector();
  const withTrace = await errorOf(fn => runTraced(sink, { kind: 'RUN' }, fn));
  assert.ok(withTrace.error instanceof JiraTransitionUnavailableError);
  assert.equal((withTrace.error as Error).message, (plain.error as Error).message);
  assert.deepEqual(withTrace.error, plain.error);
  assert.equal((withTrace.error as JiraTransitionUnavailableError).currentStatus, 'In Progress');
  assert.deepEqual((withTrace.error as JiraTransitionUnavailableError).jiraTransitionHops, ['In Progress']);
  assert.deepEqual(withTrace.calls, plain.calls);
  const stop = find(traces[0], 'No transition leads from "In Progress" to "Done" or an intermediate status');
  assert.equal(stop?.level, 'INFO');
  assert.deepEqual(stop?.data, { hops: ['In Progress'] });
});

test('applyInitialJiraStatus traces an unavailable transition and writes a SKIPPED log entry', async () => {
  const jira = fakeJira({ 'To Do': [{ id: '22', name: 'Stop', to: to('To Do') }] }, 'To Do');
  const logs: any[] = [];
  const db: any = { addLog: (entry: any) => { logs.push(entry); } };
  const rule: any = { id: 'rule', jiraTransitionFields: [], jiraTransitionPaths: [] };
  const { trace, result } = await traced(() => applyInitialJiraStatus(db, jira.client, rule, { triggerSource: 'POLLING' } as any, 'P-1', 7, 'Done'));
  assert.equal(result, 'To Do');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'SKIPPED');
  const line = find(trace, 'Initial status "Done" could not be applied: No Jira transition to status Done for P-1; the issue keeps "To Do"');
  assert.equal(line?.level, 'INFO');
});

test('without a trace session the same calls and results come out', async () => {
  const workflow = { 'In Progress': [{ id: '22', name: 'Close', to: to('Done'), fields: { resolution: RESOLUTION } }] };
  const jira = fakeJira(workflow, 'In Progress');
  assert.deepEqual(await transitionJiraIssue(jira.client, 'P-1', 'Done', { fields: DONE_ROWS }), { moved: true, skippedFields: ['customfield_99'], unmatchedFields: [] });
  assert.deepEqual(jira.calls, ['getIssue', 'getTransitions:fields', 'transitionIssue:22']);
});
