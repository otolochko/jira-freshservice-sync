import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { currentTrace } from '../services/trace/traceContext.js';
import { handleJiraEvent } from '../services/sync/jiraToFresh.js';
import { handleFreshEvent } from '../services/sync/freshToJira.js';
import type { TraceLine } from '../types/index.js';

/** A sink that keeps what the handlers' trace holds, so the lines can be asserted. */
function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}

const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const lineOf = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));
const dataOf = (line: TraceLine | undefined): any => line?.data;

test('a Jira to Freshworks create traces the record, the source dump, the final payload and the created ticket', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, triggerSource: 'POLLING' }));
    assert.equal(traces.length, 1);
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    assert.equal(trace.jiraKey, 'P-1');
    assert.equal(trace.direction, 'JIRA_TO_FRESH');
    assert.equal(trace.triggerSource, 'POLLING');
    assert.equal(trace.integrationId, s.rule.id);

    const handling = lineOf(trace, 'Handling Jira issue P-1');
    assert.equal(handling?.level, 'INFO');
    assert.deepEqual(dataOf(handling), { triggerSource: 'POLLING', direction: 'JIRA_TO_FRESH' });

    const source = lineOf(trace, 'Source record as read');
    assert.equal(source?.level, 'DEBUG');
    assert.equal(dataOf(source).key, 'P-1');
    assert.equal(dataOf(source).fields.summary, 'Jira subject');
    assert.equal(dataOf(source).fields.customfield_100, 'Hardware');
    assert.equal('assignee' in dataOf(source).fields, false, 'an empty field is left out of the dump');

    const noLink = lineOf(trace, 'No link: the record was never synced');
    assert.equal(noLink?.level, 'INFO');

    const creating = lineOf(trace, 'Creating Freshworks ticket');
    assert.equal(creating?.level, 'INFO');
    assert.equal(dataOf(creating).subject, 'Jira subject');
    assert.equal(dataOf(creating).groupId, 23);
    const created = lineOf(trace, 'Created Freshworks ticket #42');
    assert.equal(created?.level, 'INFO');
    assert.ok(created!.seq > creating!.seq);

    assert.ok(trace.records.includes('#42'), 'the created counterpart is indexed');
    assert.equal(trace.freshId, 42, 'the trace names the created counterpart');
    assert.ok(trace.records.includes('P-1'));
  } finally { s.db.close(); }
});

test('a Freshworks to Jira create traces the ticket as read, the Jira payload and the created issue key', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.ticket = { id: 99, type: 'Incident', group_id: 23, subject: 'IT incident', description: '<p>Help</p>', status: 2, priority: 2, category: 'Software', updated_at: '2026-01-01T00:00:00.000Z',
      attachments: [{ id: 7, name: 'log.txt', size: 12, content_type: 'text/plain', attachment_url: 'https://files.example.invalid/log.txt?token=SECRET-VALUE' }] };
    await runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: 99 }, triggerSource: 'POLLING' }));
    assert.equal(traces.length, 1);
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    assert.equal(trace.freshId, 99);
    assert.equal(trace.direction, 'FRESH_TO_JIRA');

    assert.ok(lineOf(trace, 'Handling Freshworks ticket #99'));
    const source = lineOf(trace, 'Source record as read');
    assert.equal(dataOf(source).fetched, true, 'the partial event ticket was read from Freshworks');
    assert.equal(dataOf(source).ticket.subject, 'IT incident');
    assert.deepEqual(dataOf(source).ticket.attachments, [{ id: 7, name: 'log.txt', size: 12, content_type: 'text/plain' }]);
    assert.ok(!trace.body.includes('SECRET-VALUE'));

    assert.ok(lineOf(trace, 'No link: the record was never synced'));
    const creating = lineOf(trace, 'Creating Jira issue');
    assert.equal(dataOf(creating).summary, 'IT incident');
    assert.equal(dataOf(creating).projectKey, 'P');
    assert.ok(lineOf(trace, 'Created Jira issue P-50'));
    assert.ok(trace.records.includes('P-50'), 'the created counterpart is indexed');
    assert.ok(trace.records.includes('#99'));
  } finally { s.db.close(); }
});

test('an unchanged checksum ends the run as NO_CHANGE with the compared checksums', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    await runTraced(sink, { kind: 'RUN', runId: 'r2' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue }));
    const trace = traces[0];
    assert.equal(trace.outcome, 'NO_CHANGE');
    assert.equal(trace.reason, 'Checksum unchanged');
    const noop = lineOf(trace, /^Checksum unchanged/);
    assert.equal(noop?.level, 'INFO');
    assert.ok(dataOf(noop).storedChecksum);
    assert.equal(dataOf(noop).storedChecksum, dataOf(noop).currentChecksum);
    assert.equal(dataOf(noop).configChanged, false);
    assert.equal(dataOf(noop).forceFieldSync, false);
    assert.equal(lineOf(trace, /^Creating|^Updating/), undefined);
    assert.equal(lineOf(trace, 'Link'), undefined, 'the DEBUG lines of a run that changed nothing are dropped');
  } finally { s.db.close(); }
});

test('an update traces the link as read and the payload of the Freshworks update', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await runTraced(sink, { kind: 'RUN', runId: 'r3' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue }));
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    const link = lineOf(trace, 'Link');
    assert.equal(dataOf(link).freshTicketId, 42);
    assert.equal(dataOf(link).jiraIssueKey, 'P-1');
    assert.ok(dataOf(link).jiraChecksum);
    assert.ok(dataOf(link).metadataKeys.includes('jiraSnapshot'));
    assert.equal(trace.freshId, 42, 'the link names the counterpart in the trace identity');
    const updating = lineOf(trace, 'Updating Freshworks ticket #42');
    assert.equal(dataOf(updating).subject, 'Changed subject');
    assert.ok(lineOf(trace, 'Updated Freshworks ticket #42'));
  } finally { s.db.close(); }
});

test('a suppressed field sync names its policy and ends the run as NO_CHANGE', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    s.db.saveIntegration({ ...s.rule, ...s.ids, conflictResolution: 'FRESH_WINS' });
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await runTraced(sink, { kind: 'RUN', runId: 'r4' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue }));
    const trace = traces[0];
    assert.equal(trace.outcome, 'NO_CHANGE');
    const suppressed = lineOf(trace, /^Field sync suppressed by the conflict policy FRESH_WINS/);
    assert.equal(suppressed?.level, 'INFO');
    assert.equal(dataOf(suppressed).conflictResolution, 'FRESH_WINS');
    assert.equal(lineOf(trace, /^Updating Freshworks ticket/), undefined);
  } finally { s.db.close(); }
});

test('a local validation error is traced with its key and value before the run fails', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.issue.fields.customfield_101 = 'not-a-number';
    await assert.rejects(runTraced(sink, { kind: 'RUN', runId: 'r5' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue })), /workspace_id/);
    const trace = traces[0];
    assert.equal(trace.outcome, 'FAILED');
    assert.equal(trace.failed, true);
    const rejected = lineOf(trace, /^Freshworks payload rejected locally/);
    assert.equal(rejected?.level, 'ERROR');
    assert.deepEqual(dataOf(rejected), { key: 'workspace_id', value: 'not-a-number' });
    const failed = lineOf(trace, /^Run failed: /);
    assert.equal(failed?.level, 'ERROR');
    assert.equal(dataOf(failed).category, failed!.msg.replace('Run failed: ', ''));
    assert.match(dataOf(failed).sanitizedMessage, /workspace_id/);
    assert.equal(typeof dataOf(failed).isTransient, 'boolean');
    assert.equal(typeof dataOf(failed).isFatal, 'boolean');
    assert.ok(rejected!.seq < failed!.seq);
    assert.equal(lineOf(trace, /^Creating Freshworks ticket/), undefined, 'the preflight stops the run before the create');
  } finally { s.db.close(); }
});

test('an empty subject is traced by the create input before it throws', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.issue.fields.summary = '';
    await assert.rejects(runTraced(sink, { kind: 'RUN', runId: 'r6' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue })), /subject is required/);
    const rejected = lineOf(traces[0], /^Freshworks create input rejected locally/);
    assert.equal(rejected?.level, 'ERROR');
    assert.equal(dataOf(rejected).jiraKey, 'P-1');
  } finally { s.db.close(); }
});

test('an event without a record is a traced WARN, not a silent return', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    const ctx = (s.engine as any).handlerContext();
    assert.equal(await runTraced(sink, { kind: 'RUN', runId: 'r7' }, () => handleJiraEvent(ctx, { integrationId: s.rule.id })), false);
    assert.equal(await runTraced(sink, { kind: 'RUN', runId: 'r8' }, () => handleFreshEvent(ctx, { integrationId: s.rule.id })), false);
    assert.equal(await runTraced(sink, { kind: 'RUN', runId: 'r9' }, () => handleFreshEvent(ctx, { integrationId: s.rule.id, ticket: { id: 0 } })), false);
    assert.equal(traces.length, 3);
    for (const trace of traces) assert.equal(linesOf(trace).filter(line => line.level === 'WARN' && /^Nothing to sync/.test(line.msg)).length, 1);
    assert.match(lineOf(traces[0], /^Nothing to sync/)!.msg, /Jira issue/);
    assert.match(lineOf(traces[1], /^Nothing to sync/)!.msg, /no Freshworks ticket/);
    assert.match(lineOf(traces[2], /^Nothing to sync/)!.msg, /no id/);
  } finally { s.db.close(); }
});

test('the handlers write nothing without a trace session', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    assert.equal(currentTrace(), undefined);
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
    assert.equal(s.posts.length, 1);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')?.freshTicketId, 42);
  } finally { s.db.close(); }
});

test('a handler joining a running execution keeps its trigger (a RESYNC_LINK job calls the handlers as MANUAL)', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await runTraced(sink, { kind: 'RUN', runId: 'job-resync', triggerSource: 'RESYNC' },
      () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, triggerSource: 'MANUAL' }));
    assert.equal(traces.length, 1);
    assert.equal(traces[0].triggerSource, 'RESYNC');
    assert.deepEqual(dataOf(lineOf(traces[0], 'Handling Jira issue P-1')), { triggerSource: 'MANUAL', direction: 'JIRA_TO_FRESH' });
  } finally { s.db.close(); }
});
