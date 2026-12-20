import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient } from '../services/jira/jiraClient.js';
import type { AxiosInstance } from 'axios';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import type { FreshSyncEvent, FreshTicket, IntegrationRule, SyncLink, TraceLine } from '../types/index.js';

// Decision lines of the Freshworks -> Jira handler in a debug trace (JFSHD-212, Project Pitfalls §48).

const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const lineOf = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));
const dataOf = (line: TraceLine | undefined): any => line?.data;
const counters = (trace: FinishedTrace): Record<string, number> => dataOf(lineOf(trace, /^Summary: /)).counters;

const TICKET: FreshTicket = {
  id: 99, type: 'Incident', group_id: 23, subject: 'IT incident', description: '<p>Help</p>', status: 2, priority: 2,
  category: 'Software', responder_id: null, updated_at: '2026-01-01T00:00:00.000Z'
};

/**
 * The offline scenario with ticket #99, a Jira client without screen metadata (no request for it) whose transitions
 * move the issue, and the Jira updates it received.
 */
function scenario(rule: Partial<IntegrationRule> = {}) {
  const s = createSyncScenario('freshservice', 'Incident');
  if (Object.keys(rule).length) s.db.saveIntegration({ ...s.rule, ...s.ids, ...rule });
  const jira = s.engine.getClients(s.rule.id)!.jiraClient;
  Object.assign(jira, { getEditMeta: undefined, getCreateFieldMeta: undefined });
  jira.transitionIssueToStatus = async (_key, status) => { s.issue.fields.status = { name: status }; return true; };
  const updates: unknown[] = [];
  const update = jira.updateIssue;
  jira.updateIssue = async (key, fields, description) => {
    updates.push(structuredClone({ key, fields, description }));
    await update(key, fields, description);
  };
  s.ticket = structuredClone(TICKET);
  const event = (patch: Partial<FreshSyncEvent> = {}): FreshSyncEvent => ({ integrationId: s.rule.id, ticket: { id: 99 }, triggerSource: 'POLLING', ...patch });
  /** Runs the handler inside a trace session and returns its trace. */
  const traced = async (patch: Partial<FreshSyncEvent> = {}): Promise<FinishedTrace> => {
    const traces: FinishedTrace[] = [];
    const sink: TraceSink = { write: trace => { traces.push(trace); } };
    await runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () => s.engine.handleFreshEvent(event(patch)));
    assert.equal(traces.length, 1);
    return traces[0];
  };
  const untraced = (patch: Partial<FreshSyncEvent> = {}) => s.engine.handleFreshEvent(event(patch));
  const link = (): SyncLink => s.db.getSyncLinkByFreshId(s.ids.freshConnectionId, 99)!;
  const editTicket = (patch: Partial<FreshTicket>) => { s.ticket = { ...s.ticket, updated_at: '2026-01-03T00:00:00.000Z', ...patch }; };
  return { s, jira, updates, traced, untraced, link, editTicket };
}

test('a no-op sweep names the fields its checksum compares and keeps INFO lines only', async () => {
  const f = scenario();
  try {
    await f.untraced();
    const trace = await f.traced();
    assert.equal(trace.outcome, 'NO_CHANGE');
    const noop = lineOf(trace, 'Checksum unchanged: no field sync needed');
    assert.equal(noop?.level, 'INFO');
    assert.deepEqual(dataOf(noop).comparedFields, ['subject', 'description', 'status', 'priority', 'responder_id', 'category']);
    assert.match(dataOf(noop).note, /an edit to any other field is not synced/);
    assert.ok(linesOf(trace).every(line => line.level !== 'DEBUG'), 'the DEBUG lines of a run that changed nothing are dropped');
    assert.equal(lineOf(trace, /^Mapping configuration changed/), undefined);
  } finally { f.s.db.close(); }
});

test('a changed mapping names the changed signature keys before the run checks the fields', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.s.db.saveIntegration({ ...f.s.db.getIntegration(f.s.rule.id)!, ...f.s.ids, statusMappings: [{ jiraStatus: 'Done', freshStatus: 2, direction: 'BIDIRECTIONAL' }] });
    const trace = await f.traced();
    const changed = lineOf(trace, 'Mapping configuration changed since the last sync');
    assert.equal(changed?.level, 'INFO');
    assert.deepEqual(dataOf(changed).keys, ['@status']);
    const checks = lineOf(trace, 'Checksum unchanged: the fields are compared again');
    assert.equal(checks?.level, 'INFO');
    assert.equal(dataOf(checks).configChanged, true);
    assert.deepEqual(dataOf(checks).changedFields, []);
    assert.equal(dataOf(lineOf(trace, 'Change detection: status changed')).why, 'mapping changed');
    assert.ok(lineOf(trace, 'Jira transition to "Done": moved'));
    assert.equal(f.s.issue.fields.status?.name, 'Done');
  } finally { f.s.db.close(); }
});

test('LAST_WINS names the first field Jira changed when it suppresses the field sync', async () => {
  const f = scenario();
  try {
    await f.untraced();
    Object.assign(f.s.issue.fields, { summary: 'Edited in Jira', updated: '2026-01-05T00:00:00.000Z' });
    f.editTicket({ subject: 'Edited in Freshworks', updated_at: '2026-01-04T00:00:00.000Z' });
    const trace = await f.traced();
    const suppressed = lineOf(trace, /^Field sync suppressed by LAST_WINS: the Jira issue changed/);
    assert.equal(suppressed?.level, 'INFO');
    assert.deepEqual(dataOf(suppressed).firstDifference, { field: 'summary', previous: 'IT incident', current: 'Edited in Jira' });
    assert.equal(dataOf(suppressed).sourceTime, '2026-01-04T00:00:00.000Z');
    assert.equal(dataOf(suppressed).targetTime, '2026-01-05T00:00:00.000Z');
    assert.equal(dataOf(suppressed).wasCreationRecovery, false);
    assert.equal(lineOf(trace, 'LAST_WINS: no conflict'), undefined);
    const checksum = lineOf(trace, 'Checksum changed');
    assert.deepEqual(dataOf(checksum).changedFields, [{ field: 'summary', previous: 'IT incident', current: 'Edited in Freshworks' }]);
    assert.equal(f.s.issue.fields.summary, 'Edited in Jira');
  } finally { f.s.db.close(); }
});

test('LAST_WINS says why there is no conflict: Jira not newer, or newer without a change of its synced fields', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.editTicket({ subject: 'First edit' });
    const older = lineOf(await f.traced(), 'LAST_WINS: no conflict');
    assert.equal(older?.level, 'INFO');
    assert.equal(dataOf(older).reason, 'the Jira issue is not newer');

    f.s.issue.fields.updated = '2026-01-09T00:00:00.000Z';
    f.editTicket({ subject: 'Second edit', updated_at: '2026-01-08T00:00:00.000Z' });
    const newer = lineOf(await f.traced(), 'LAST_WINS: no conflict');
    assert.equal(dataOf(newer).reason, 'the Jira issue is newer but its synced fields did not change since the last sync');
    assert.equal(f.s.issue.fields.summary, 'Second edit');
  } finally { f.s.db.close(); }
});

test('an update traces each changed field, the field update decision and the summary counters', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.editTicket({ subject: 'Changed subject', category: 'Hardware' });
    const trace = await f.traced();
    assert.equal(trace.outcome, 'SUCCESS');
    const summary = lineOf(trace, 'Change detection: summary changed');
    assert.equal(summary?.level, 'DEBUG');
    assert.deepEqual(dataOf(summary), { previous: 'IT incident', current: 'Changed subject', why: 'value changed' });
    const custom = lineOf(trace, 'Change detection: customfield_100 changed');
    assert.deepEqual(dataOf(custom), { freshField: 'category', previous: 'Software', current: 'Hardware', why: 'value changed', rule: 'JSON equality' });
    assert.equal(lineOf(trace, 'Change detection: priority changed'), undefined);
    const decision = lineOf(trace, /^Field update decision: /);
    assert.equal(decision?.level, 'INFO');
    assert.equal(decision!.msg, 'Field update decision: write [summary, customfield_100], unchanged [description, priority, assignee], excluded []');
    assert.ok(decision!.seq < lineOf(trace, /^Updating Jira issue/)!.seq, 'the decision comes before the write');
    assert.equal(counters(trace)['fields.written'], 2);
    assert.equal(counters(trace)['fields.unchanged'], 3);
    assert.equal(counters(trace)['fields.skipped'], undefined);
    assert.ok(lineOf(trace, 'No Jira transition: the Freshworks status did not change since the last sync'));
    for (const phase of ['read', 'rule', 'filters', 'baseline', 'mapping', 'write', 'link']) assert.ok(lineOf(trace, `Phase: ${phase}`), phase);
  } finally { f.s.db.close(); }
});

test('a forced run names the reason of every field it writes', async () => {
  const f = scenario();
  try {
    await f.untraced();
    const trace = await f.traced({ triggerSource: 'MANUAL', forceFieldSync: true });
    assert.equal(dataOf(lineOf(trace, 'Change detection: summary changed')).why, 'forced');
    assert.equal(dataOf(lineOf(trace, 'Change detection: customfield_100 changed')).why, 'forced');
    assert.equal(dataOf(lineOf(trace, 'Change detection: status changed')).why, 'forced');
  } finally { f.s.db.close(); }
});

test('the create counts the fields it sent', async () => {
  const f = scenario();
  try {
    const trace = await f.traced();
    assert.ok(lineOf(trace, 'Created Jira issue P-50'));
    // summary, description, priorityName and customfield_100.
    assert.equal(counters(trace)['fields.written'], 4);
    assert.ok(lineOf(trace, 'Phase: write')!.seq < lineOf(trace, 'Creating Jira issue')!.seq);
    assert.ok(lineOf(trace, 'Created Jira issue P-50')!.seq < lineOf(trace, 'Phase: link')!.seq);
  } finally { f.s.db.close(); }
});

test('a Freshworks status without a Jira status names the missing mapping', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.editTicket({ status: 7 });
    const trace = await f.traced();
    const line = lineOf(trace, 'No Jira transition: no Jira status is mapped for Freshworks status 7');
    assert.equal(line?.level, 'INFO');
    assert.deepEqual(dataOf(line), { freshStatus: 7 });
    assert.equal(f.s.issue.fields.status?.name, 'To Do');
  } finally { f.s.db.close(); }
});

test('a transition the update attempts names its result', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.editTicket({ status: 4 });
    const trace = await f.traced();
    assert.deepEqual(dataOf(lineOf(trace, 'Change detection: status changed')), { previous: 2, current: 4, why: 'value changed' });
    const moved = lineOf(trace, 'Jira transition to "Done": moved');
    assert.equal(moved?.level, 'INFO');
    assert.equal(lineOf(trace, /^No Jira transition/), undefined);
    assert.equal(f.s.issue.fields.status?.name, 'Done');
  } finally { f.s.db.close(); }
});

test('an unfinished transition path names its decision: finish it, or let the Jira move win under LAST_WINS', async () => {
  const f = scenario();
  try {
    await f.untraced();
    const mark = () => { const link = f.link(); link.metadata = { ...link.metadata, pendingJiraTransition: 'Done' }; f.s.db.saveSyncLink(link); };
    mark();
    f.editTicket({ status: 4 });
    let trace = await f.traced();
    let path = lineOf(trace, 'Unfinished Jira transition path to "Done"');
    assert.equal(path?.level, 'INFO');
    assert.equal(dataOf(path).decision, 'finish the path to "Done"');
    assert.equal(dataOf(path).movedInJira, false);
    assert.equal(dataOf(path).targetJiraStatus, 'Done');
    assert.ok(lineOf(trace, 'Jira transition to "Done": moved'));
    assert.equal(f.s.issue.fields.status?.name, 'Done');

    // Someone moved the issue away from the status the path reached; the ticket still maps to the path's target.
    mark();
    f.s.issue.fields.status = { name: 'In Progress' };
    f.editTicket({ subject: 'Later edit', updated_at: '2026-01-06T00:00:00.000Z' });
    trace = await f.traced();
    path = lineOf(trace, 'Unfinished Jira transition path to "Done"');
    assert.equal(dataOf(path).decision, 'LAST_WINS: the Jira move wins, no transition back');
    assert.deepEqual([dataOf(path).reached, dataOf(path).currentStatus, dataOf(path).movedInJira], ['Done', 'In Progress', true]);
    assert.ok(lineOf(trace, 'No Jira transition: the Freshworks status did not change since the last sync'));
    assert.equal(f.s.issue.fields.status?.name, 'In Progress');
  } finally { f.s.db.close(); }
});

/** A creation whose response was lost, recovered by the next run: the link awaits the follow-up of its recovery. */
async function recoveredCreation() {
  const f = scenario();
  const create = f.jira.createIssue;
  f.jira.createIssue = async params => { await create(params); throw new Error('lost response'); };
  f.jira.findCreationMarker = async marker => JSON.stringify(f.s.issue.fields.description).includes(marker) ? [{ id: String(f.s.issue.id), key: f.s.issue.key }] : [];
  await assert.rejects(f.untraced(), /lost response/);
  await f.untraced();
  assert.equal(f.link().metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA');
  return f;
}

test('the creation recovery follow-up names its status history verdict and the evidence', async () => {
  const f = await recoveredCreation();
  try {
    f.jira.getCreationStatusHistory = async () => 'changed';
    const trace = await f.traced();
    const verdict = lineOf(trace, 'Creation recovery status history: changed');
    assert.equal(verdict?.level, 'INFO');
    assert.equal(dataOf(verdict).hasStatusHistory, true);
    assert.equal(dataOf(verdict).evidence.changelog, 'changed');
    assert.equal(dataOf(verdict).evidence.before.status, 'Open');
    assert.match(dataOf(verdict).evidence.after, /not read/);
    assert.match(dataOf(verdict).meaning, /Jira status is preserved/);
    assert.ok(lineOf(trace, 'No Jira transition: creation recovery preserves the Jira status'));
  } finally { f.s.db.close(); }
});

test('without a status history the creation recovery verdict is unknown', async () => {
  const f = await recoveredCreation();
  try {
    Object.assign(f.jira, { getCreationStatusHistory: undefined });
    const trace = await f.traced();
    const verdict = lineOf(trace, 'Creation recovery status history: unknown');
    assert.equal(dataOf(verdict).hasStatusHistory, false);
    assert.equal(dataOf(verdict).evidence, undefined);
    assert.match(dataOf(verdict).meaning, /snapshot takes the Jira status/);
  } finally { f.s.db.close(); }
});

test('fields the Jira edit screen drops are a WARN, listed as excluded and counted', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.jira.validateFieldsAgainstEditMeta = async (_key, fields) => {
      const validFields = { ...fields };
      delete validFields.customfield_100;
      return { validFields, droppedFields: ['customfield_100'] };
    };
    f.editTicket({ subject: 'Changed subject', category: 'Hardware' });
    const trace = await f.traced();
    const warn = lineOf(trace, 'Jira edit screen validation dropped fields not on the screen: [customfield_100]');
    assert.equal(warn?.level, 'WARN');
    assert.deepEqual(dataOf(warn), { dropped: ['customfield_100'], kept: ['summary'] });
    assert.match(lineOf(trace, /^Field update decision: /)!.msg, /write \[summary\], unchanged \[.*\], excluded \[customfield_100\]$/);
    assert.equal(counters(trace)['fields.skipped'], 1);
    assert.deepEqual(f.link().metadata?.pendingJiraFields, ['customfield_100']);
  } finally { f.s.db.close(); }
});

test('a field the edit screen keeps dropping is a WARN once, then INFO on every later sweep, which stays a quiet no-op', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.jira.validateFieldsAgainstEditMeta = async (_key, fields) => {
      const validFields = { ...fields };
      delete validFields.customfield_100;
      return { validFields, droppedFields: Object.hasOwn(fields, 'customfield_100') ? ['customfield_100'] : [] };
    };
    f.editTicket({ category: 'Hardware' });
    const first = await f.traced();
    const warn = lineOf(first, 'Jira edit screen validation dropped fields not on the screen: [customfield_100]');
    assert.equal(warn?.level, 'WARN');
    assert.deepEqual(dataOf(warn), { dropped: ['customfield_100'], kept: [] });
    assert.equal(lineOf(first, /still drops fields pending/), undefined);
    assert.deepEqual(f.link().metadata?.pendingJiraFields, ['customfield_100']);

    // Nothing changed: the pending field is sent again and dropped again.
    const sweep = await f.traced();
    assert.equal(sweep.outcome, 'NO_CHANGE');
    assert.equal(lineOf(sweep, /^Jira edit screen validation dropped/), undefined);
    const still = lineOf(sweep, 'Jira edit screen validation still drops fields pending from an earlier run: [customfield_100]');
    assert.equal(still?.level, 'INFO');
    assert.deepEqual(dataOf(still), { dropped: ['customfield_100'], kept: [] });
    assert.ok(linesOf(sweep).every(line => line.level !== 'WARN' && line.level !== 'DEBUG'), 'no WARN, and the DEBUG lines are dropped');
    const decision = lineOf(sweep, /^Field update decision: /);
    assert.deepEqual(dataOf(decision).excluded, [{ field: 'customfield_100', reason: 'still not on the Jira edit screen (pending from an earlier run)' }]);
  } finally { f.s.db.close(); }
});

test('a responder change to an unmapped agent ends NO_CHANGE and its decision line names the exclusion and its reason', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.editTicket({ responder_id: 777 });
    const trace = await f.traced();
    assert.equal(trace.outcome, 'NO_CHANGE');
    assert.equal(lineOf(trace, /^Excluded from the update/), undefined, 'the DEBUG lines of the no-op are dropped');
    const decision = lineOf(trace, /^Field update decision: /);
    assert.equal(decision?.level, 'INFO');
    assert.equal(decision!.msg, 'Field update decision: write [], unchanged [summary, description, priority, customfield_100], excluded [assignee]');
    assert.deepEqual(dataOf(decision), {
      baseline: true, write: [], unchanged: ['summary', 'description', 'priority', 'customfield_100'],
      excluded: [{ field: 'assignee', reason: 'changed, but no value is mapped for it' }]
    });
    assert.equal(counters(trace)['fields.written'], undefined);
  } finally { f.s.db.close(); }
});

test('an update Jira rejects reports no written fields in the summary', async () => {
  const f = scenario();
  try {
    await f.untraced();
    f.jira.updateIssue = async () => {
      throw Object.assign(new Error('Request failed with status code 400'), { isAxiosError: true, response: { status: 400, data: { errors: { summary: 'invalid' } } } });
    };
    f.editTicket({ subject: 'Rejected subject' });
    const traces: FinishedTrace[] = [];
    const sink: TraceSink = { write: finished => { traces.push(finished); } };
    await assert.rejects(runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() },
      () => f.s.engine.handleFreshEvent({ integrationId: f.s.rule.id, ticket: { id: 99 }, triggerSource: 'POLLING' })), /status code 400/);
    assert.equal(traces.length, 1);
    const trace = traces[0];
    assert.ok(lineOf(trace, /^Field update decision: write \[summary\]/), 'the decision chose the field');
    const summary = lineOf(trace, /^Summary: /)!;
    assert.doesNotMatch(summary.msg, /fields written/);
    assert.equal(counters(trace)['fields.written'], undefined);
    assert.equal(counters(trace)['fields.unchanged'], 4);
  } finally { f.s.db.close(); }
});

test('a pending field that is no longer mapped is excluded with its reason', async () => {
  const f = scenario();
  try {
    await f.untraced();
    const link = f.link();
    link.metadata = { ...link.metadata, pendingJiraFields: ['customfield_999'] };
    f.s.db.saveSyncLink(link);
    f.editTicket({ subject: 'Changed subject' });
    const trace = await f.traced();
    const excluded = lineOf(trace, 'Excluded from the update: customfield_999');
    assert.equal(excluded?.level, 'DEBUG');
    assert.match(dataOf(excluded).reason, /no longer mapped/);
  } finally { f.s.db.close(); }
});

test('trigger filters leave the run unchanged and their lines name the condition', async () => {
  const matching = scenario({ triggerFilters: { freshFilters: [{ field: 'subject', operator: 'CONTAINS', value: 'incident' }] } });
  const other = scenario({ triggerFilters: { freshFilters: [{ field: 'subject', operator: 'CONTAINS', value: 'printer' }] } });
  try {
    const created = await matching.traced();
    assert.equal(created.outcome, 'SUCCESS');
    assert.equal(matching.s.jiraCreates.length, 1);
    const skipped = await other.traced();
    assert.equal(skipped.outcome, 'SKIPPED');
    assert.equal(other.s.jiraCreates.length, 0);
    // The filter lines come from traceTriggerFilters (triggerFilters.ts); the handler passes it the result it decided on.
    for (const [trace, matched] of [[created, true], [skipped, false]] as const) {
      assert.ok(lineOf(trace, 'Phase: filters'));
      const filters = lineOf(trace, /^Trigger filters /);
      if (filters) assert.equal(dataOf(filters).matched, matched);
      for (const line of linesOf(trace).filter(candidate => /^Condition /.test(candidate.msg))) assert.match(line.msg, /^Condition subject CONTAINS/);
    }
  } finally { matching.s.db.close(); other.s.db.close(); }
});

test('a field with a credential name shows its value as [redacted] in every line of a create and an update', async () => {
  const f = scenario({
    fieldMappings: [
      { jiraField: 'customfield_100', freshField: 'category', direction: 'BIDIRECTIONAL' },
      { jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'BIDIRECTIONAL' }
    ],
    triggerFilters: { freshFilters: [{ field: 'custom_fields.cf_temporary_password', operator: 'CONTAINS', value: 'super' }] }
  });
  try {
    f.s.ticket = { ...f.s.ticket, custom_fields: { cf_temporary_password: 'Hunter2-SuperSecret!' } };
    const created = await f.traced();
    assert.equal(created.outcome, 'SUCCESS');
    assert.equal(f.s.issue.fields.customfield_200, 'Hunter2-SuperSecret!', 'the value itself is synced');
    f.editTicket({ custom_fields: { cf_temporary_password: 'Hunter2-SuperSecret-Changed!' } });
    const updated = await f.traced();
    assert.equal(updated.outcome, 'SUCCESS');
    assert.equal(f.s.issue.fields.customfield_200, 'Hunter2-SuperSecret-Changed!');
    for (const trace of [created, updated]) assert.doesNotMatch(trace.body, /hunter2/i);

    const mapping = lineOf(updated, /^Field cf_temporary_password → customfield_200: written/);
    assert.equal(mapping!.msg, 'Field cf_temporary_password → customfield_200: written "[redacted]"');
    assert.equal(dataOf(mapping).raw, '[redacted]');
    assert.equal(dataOf(mapping).value, '[redacted]');
    const condition = lineOf(updated, /^Condition custom_fields\.cf_temporary_password/);
    assert.deepEqual([dataOf(condition).actual, dataOf(condition).candidates, dataOf(condition).target], ['[redacted]', '[redacted]', '[redacted]']);
    assert.deepEqual(dataOf(lineOf(updated, 'Checksum changed')).changedFields,
      [{ field: 'customFields.cf_temporary_password', previous: '[redacted]', current: '[redacted]' }]);
    assert.deepEqual(dataOf(lineOf(updated, 'Change detection: customfield_200 changed')),
      { freshField: 'cf_temporary_password', previous: '[redacted]', current: '[redacted]', why: 'value changed', rule: 'JSON equality' });
    assert.deepEqual(dataOf(lineOf(updated, 'Baseline after the Jira write')).fields.customfield_200, { value: '[redacted]', from: 'readback' });

    // The edit screen takes only a number: the shaping skip names the refused value, withheld in the trace lines.
    Object.assign(f.jira, { getEditMeta: async () => ({ customfield_200: { schema: { type: 'number' } } }), getCreateFieldMeta: async () => ({}) });
    f.editTicket({ custom_fields: { cf_temporary_password: 'Hunter2-SuperSecret-Third!' } });
    const refused = await f.traced();
    assert.equal(f.s.issue.fields.customfield_200, 'Hunter2-SuperSecret-Changed!', 'nothing was written');
    assert.equal(refused.outcome, 'NO_CHANGE');
    assert.deepEqual(dataOf(lineOf(refused, /^Field update decision: /)).excluded,
      [{ field: 'customfield_200', reason: 'the Jira field does not accept the value ([redacted])' }]);
    // The Activity log entry keeps the reason as the handler records it; its [sync log] line redacts the value read
    // from the ticket (TraceSession.addSecretValues).
    assert.deepEqual(linesOf(refused).filter(line => /hunter2/i.test(JSON.stringify(line))).map(line => line.msg.slice(0, 12)), []);
    assert.match(lineOf(refused, /^\[sync log\] UPDATE_ISSUE SKIPPED/)!.msg, /\[redacted\]/);
  } finally { f.s.db.close(); }
});

test('a change inside a long signed URL of the description leaks no part of its signature into the trace', async () => {
  const f = scenario();
  try {
    const url = (middle: string) => `<p>Log: https://files.example.invalid/f.png?X-Amz-Signature=${'ab12'.repeat(150)}${middle}${'ef34'.repeat(150)}&amp;X-Amz-Expires=300</p>`;
    f.s.ticket = { ...f.s.ticket, description: url('CD') };
    await f.untraced();
    f.editTicket({ description: url('XY') });
    const updated = await f.traced();
    assert.equal(updated.outcome, 'SUCCESS');
    assert.ok(lineOf(updated, 'Checksum changed'));
    assert.ok(lineOf(updated, 'Change detection: description changed'));
    assert.doesNotMatch(updated.body, /ab12ab12|ef34ef34/);
  } finally { f.s.db.close(); }
});

test('a summary and a description filled from fields with credential names show as [redacted] on create and update', async () => {
  const f = scenario({
    fieldMappings: [
      { jiraField: 'summary', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' },
      { jiraField: 'description', freshField: 'cf_api_secret', direction: 'FRESH_TO_JIRA' }
    ]
  });
  try {
    f.s.ticket = { ...f.s.ticket, custom_fields: { cf_temporary_password: 'Hunter2-Summary-Secret', cf_api_secret: 'Hunter2-Description-Secret' } };
    const created = await f.traced();
    assert.equal(created.outcome, 'SUCCESS');
    assert.equal(f.s.issue.fields.summary, 'Hunter2-Summary-Secret', 'the value itself is synced');
    f.editTicket({ custom_fields: { cf_temporary_password: 'Hunter2-Summary-Changed', cf_api_secret: 'Hunter2-Description-Changed' } });
    const updated = await f.traced();
    assert.equal(updated.outcome, 'SUCCESS');
    for (const trace of [created, updated]) {
      const leaks = linesOf(trace).filter(line => /hunter2/i.test(JSON.stringify(line))).map(line => line.msg);
      assert.deepEqual(leaks, [], `trace ${trace.outcome} leaks the secret`);
    }
    assert.equal(dataOf(lineOf(created, 'Creating Jira issue')).summary, '[redacted]');
    assert.equal(dataOf(lineOf(created, 'Creating Jira issue')).description, '[redacted]');
    assert.equal(dataOf(lineOf(updated, /^Updating Jira issue/)).description, '[redacted]');
  } finally { f.s.db.close(); }
});

test('a reordered multi-select is listed by the checksum line as the change detection sees it', async () => {
  const f = scenario({
    fieldMappings: [{ jiraField: 'customfield_200', freshField: 'cf_modules', direction: 'BIDIRECTIONAL' }]
  });
  try {
    f.s.ticket = { ...f.s.ticket, custom_fields: { cf_modules: ['a', 'b'] } };
    await f.untraced();
    f.editTicket({ custom_fields: { cf_modules: ['b', 'a'] } });
    const updated = await f.traced();
    const changed = dataOf(lineOf(updated, 'Checksum changed')).changedFields.map((change: { field: string }) => change.field);
    assert.deepEqual(changed, ['customFields.cf_modules']);
    assert.ok(lineOf(updated, 'Change detection: customfield_200 changed'), 'the run writes the reordered list');
  } finally { f.s.db.close(); }
});

for (const jiraField of ['title', 'fields.title', 'priority', 'assignee', 'status']) {
  test(`a credential-named field mapped into the Jira ${jiraField} leaks into no line of a create or an update`, async () => {
    const f = scenario({ fieldMappings: [{ jiraField, freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }] });
    try {
      f.s.ticket = { ...f.s.ticket, custom_fields: { cf_temporary_password: 'HiddenExample1' } };
      const created = await f.traced().catch(() => undefined);
      f.editTicket({ custom_fields: { cf_temporary_password: 'HiddenExample2' } });
      const updated = await f.traced().catch(() => undefined);
      const traces = [created, updated].filter((trace): trace is FinishedTrace => trace !== undefined);
      assert.ok(traces.length > 0);
      for (const trace of traces) {
        const leaks = linesOf(trace).filter(line => /hiddenexample/i.test(JSON.stringify(line))).map(line => line.msg);
        assert.deepEqual(leaks, [], `${jiraField}: ${trace.outcome}`);
        assert.doesNotMatch(trace.reason ?? '', /hiddenexample/i);
      }
    } finally { f.s.db.close(); }
  });
}

test('a traced run writes the same Jira payloads, link rows and sync log messages as an untraced one', async () => {
  const outcomes = [];
  for (const traced of [true, false]) {
    const f = scenario();
    try {
      const run = (patch: Partial<FreshSyncEvent> = {}) => traced ? f.traced(patch) : f.untraced(patch);
      await run();
      f.editTicket({ subject: 'Changed subject', category: 'Hardware', status: 4 });
      await run();
      f.editTicket({ priority: 4, updated_at: '2026-01-04T00:00:00.000Z' });
      await run({ triggerSource: 'MANUAL', forceFieldSync: true });
      const { id: _id, lastSyncedAt: _lastSyncedAt, jiraConnectionId: _jira, freshConnectionId: _fresh, ...link } = f.link();
      const logs = f.s.db.getLogs(100).map(log => `${log.action} ${log.status} ${log.message}`).sort();
      const normalized = JSON.stringify({ creates: f.s.jiraCreates, updates: f.updates, link, logs, issue: f.s.issue })
        .replace(/syncintent[0-9a-f]{32}/g, 'MARKER');
      outcomes.push(normalized);
    } finally { f.s.db.close(); }
  }
  assert.equal(outcomes[0], outcomes[1]);
});

test('a skipped Freshworks job masks fields of the link owner without changing the source ticket', async () => {
  const f = scenario({ fieldMappings: [{ jiraField: 'temporary_password', freshField: 'cf_private', direction: 'FRESH_TO_JIRA' }] });
  try {
    await f.untraced();
    const id = crypto.randomUUID();
    f.s.db.saveIntegration({ ...f.s.rule, ...f.s.ids, id, slug: 'other', fieldMappings: [] });
    const ticket = { ...f.s.ticket, custom_fields: { cf_private: 'HiddenOwner' } };
    const trace = await f.traced({ integrationId: id, ticket });
    assert.equal(trace.outcome, 'SKIPPED');
    assert.match(trace.reason!, /already linked/);
    assert.equal(dataOf(lineOf(trace, 'Source record as read')).ticket.custom_fields.cf_private, '[redacted]');
    assert.equal(ticket.custom_fields.cf_private, 'HiddenOwner');
  } finally { f.s.db.close(); }
});

test('a credential-named field mapped into the Jira summary hides neither the ticket subject nor an empty secret field', async () => {
  const f = scenario({ fieldMappings: [{ jiraField: 'summary', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }] });
  try {
    f.s.ticket = { ...f.s.ticket, subject: 'Printer broken', description: '<p>Help with the printer broken today</p>',
      custom_fields: { cf_temporary_password: 'Hunter2-pw-value', cf_empty_secret: null } };
    const trace = await f.traced();
    assert.equal(f.s.issue.fields.summary, 'Hunter2-pw-value', 'the value itself is synced');
    const dump = dataOf(lineOf(trace, 'Source record as read')).ticket;
    assert.equal(dump.subject, 'Printer broken', 'the subject is the Freshworks side, which no mapping fills from the secret');
    assert.equal(dump.description, '<p>Help with the printer broken today</p>');
    assert.equal(dump.custom_fields.cf_temporary_password, '[redacted]');
    assert.equal(dump.custom_fields.cf_empty_secret, null, 'an empty secret field stays visibly empty');
    assert.doesNotMatch(trace.body, /hunter2/i);
  } finally { f.s.db.close(); }
});

for (const [secret, template, expected] of [
  ['718543', '[FS-#{{freshId}}] {{subject}}', '[FS-#99] 718543'],
  ['Ab3x9', 'FS_{{subject}}', 'FS_Ab3x9']
]) {
  test(`the Jira HTTP trace masks the full mapped title with template ${template} without changing the request`, async () => {
    const f = scenario({
      fieldMappings: [{ jiraField: 'summary', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }],
      titleTemplates: { jiraSummary: template }
    });
    try {
      // Use the real request interceptor and JSON serializer, then let the scenario simulate the new issue.
      let sent: string | undefined;
      const client = (f.jira as unknown as { client: AxiosInstance }).client;
      client.defaults.adapter = async config => {
        sent = JSON.parse(config.data).fields.summary;
        return { config, status: 201, statusText: 'Created', headers: {}, data: { id: '50', key: 'P-50' } };
      };
      const create = f.jira.createIssue;
      f.jira.createIssue = async params => {
        await JiraClient.prototype.createIssue.call(f.jira, params);
        return create(params);
      };
      f.editTicket({ custom_fields: { cf_temporary_password: secret } });
      const trace = await f.traced();
      assert.equal(sent, expected);
      assert.equal(dataOf(lineOf(trace, 'HTTP jira → POST /rest/api/3/issue')).body.fields.summary, '[redacted]');
      assert.ok(!trace.body.includes(secret));
    } finally { f.s.db.close(); }
  });
}

for (const jiraField of ['assignee', 'status']) {
  test(`a numeric secret mapped to ${jiraField} is hidden in decision messages`, async () => {
    const f = scenario({ fieldMappings: [{ jiraField, freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }] });
    try {
      f.editTicket({ custom_fields: { cf_temporary_password: '718543' } });
      const trace = await f.traced();
      assert.ok(lineOf(trace, jiraField === 'status' ? /^Transition of / : /^Freshworks value /));
      assert.doesNotMatch(linesOf(trace).map(line => line.msg).join('\n'), /718543/);
      f.editTicket({ custom_fields: { cf_temporary_password: '718544' } });
      const update = await f.traced();
      assert.doesNotMatch(linesOf(update).map(line => line.msg).join('\n'), /71854[34]/);
    } finally { f.s.db.close(); }
  });
}

test('a secret mapped to the Jira summary leaves the Freshworks subject filter readable', async () => {
  const f = scenario({
    fieldMappings: [{ jiraField: 'summary', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }],
    triggerFilters: { freshFilters: [{ field: 'subject', operator: 'CONTAINS', value: 'IT' }] }
  });
  try {
    f.editTicket({ custom_fields: { cf_temporary_password: 'HiddenExample' } });
    const trace = await f.traced();
    const condition = lineOf(trace, /^Condition subject/);
    assert.deepEqual(dataOf(condition).candidates, ['it incident']);
    assert.equal(dataOf(condition).target, 'it');
    assert.equal(dataOf(condition).actual, 'IT incident');
    assert.doesNotMatch(trace.body, /HiddenExample/);
  } finally { f.s.db.close(); }
});

test('an unavailable transition keeps a mapped PIN out of the trace of the failure', async () => {
  const f = scenario({ fieldMappings: [{ jiraField: 'status', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' }] });
  try {
    f.jira.transitionIssueToStatus = async () => false;
    f.editTicket({ custom_fields: { cf_temporary_password: '718543' } });
    const trace = await f.traced();
    assert.ok(lineOf(trace, /^Initial status .* could not be applied/));
    assert.doesNotMatch(linesOf(trace).map(line => line.msg).join('\n'), /718543/);
  } finally { f.s.db.close(); }
});
