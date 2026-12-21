import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import { recordJiraWrite } from '../services/sync/linkSnapshots.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import type { FieldMapping, SyncLink, TraceLine } from '../types/index.js';

/** Decision detail of the Jira → Freshworks handler and the write baselines in a debug trace (Project Pitfalls §48). */

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}

const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];
const lineOf = (trace: FinishedTrace, msg: string | RegExp): TraceLine | undefined =>
  linesOf(trace).find(line => typeof msg === 'string' ? line.msg === msg : msg.test(line.msg));
const dataOf = (line: TraceLine | undefined): any => line?.data;
const summaryOf = (trace: FinishedTrace): any => dataOf(linesOf(trace).at(-1));

type Scenario = ReturnType<typeof createSyncScenario>;

/** A scenario with its first create done untraced, so the next run is an update of the linked pair. */
async function linkedScenario(fieldMappings?: (mappings: FieldMapping[]) => FieldMapping[]): Promise<Scenario> {
  const s = createSyncScenario('freshservice', 'Incident');
  if (fieldMappings) s.db.saveIntegration({ ...s.rule, ...s.ids, fieldMappings: fieldMappings(s.rule.fieldMappings) });
  await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue });
  return s;
}

const run = (s: Scenario, sink: TraceSink, issue = s.issue) =>
  runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue }));

test('a sweep that finds only an unmapped field edited is a NO_CHANGE run that names the compared fields and keeps INFO lines only', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.issue.fields.customfield_999 = 'edited, but not mapped';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const trace = traces[0];
    assert.equal(trace.outcome, 'NO_CHANGE');
    const noop = lineOf(trace, 'Checksum unchanged: no field sync needed');
    assert.equal(noop?.level, 'INFO');
    assert.deepEqual(dataOf(noop).comparedFields, ['summary', 'description', 'status', 'priority', 'assignee', 'customfield_100', 'customfield_101']);
    assert.equal(dataOf(noop).note, 'an edit to any other field is not synced');
    assert.equal(linesOf(trace).filter(line => line.level === 'DEBUG').length, 0, 'the quiet rule drops the DEBUG lines');
    assert.equal(lineOf(trace, /^Mapping configuration changed/), undefined);
    assert.match(linesOf(trace).at(-1)!.msg, /^Summary: /);
  } finally { s.db.close(); }
});

test('a mapping change names the changed signature keys, and the change detection says why each field is compared again', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: [{ jiraStatus: 'Open', freshStatus: 3 }] });
    await run(s, sink);
    const trace = traces[0];
    const changed = lineOf(trace, 'Mapping configuration changed since the last sync');
    assert.equal(changed?.level, 'INFO');
    assert.deepEqual(dataOf(changed).keys, ['@status']);
    const again = lineOf(trace, 'Checksum unchanged: the fields are compared again');
    assert.equal(dataOf(again).configChanged, true);
    const status = lineOf(trace, 'Change detection: status changed');
    assert.equal(status?.level, 'DEBUG');
    assert.equal(dataOf(status).why, 'mapping changed');
    assert.deepEqual([dataOf(status).previous, dataOf(status).current], ['Open', 'Open']);
    const decision = lineOf(trace, /^Field update decision: /);
    assert.equal(decision?.level, 'INFO');
    assert.deepEqual(dataOf(decision).write, ['status']);
    assert.ok(dataOf(decision).unchanged.includes('subject'));
    assert.equal(s.ticket.status, 3);
  } finally { s.db.close(); }
});

test('LAST_WINS suppression names the first differing Freshworks field, a description by hashes and offset', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.ticket = { ...s.ticket, description: '<p>Jira body, edited by an agent</p>', updated_at: '2026-01-03T00:00:00.000Z' };
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const trace = traces[0];
    assert.equal(trace.outcome, 'NO_CHANGE');
    const suppressed = lineOf(trace, /^Field sync suppressed by LAST_WINS: the Freshworks ticket changed/);
    assert.equal(suppressed?.level, 'INFO');
    assert.equal(dataOf(suppressed).sourceTime, '2026-01-02T00:00:00.000Z');
    assert.equal(dataOf(suppressed).targetTime, '2026-01-03T00:00:00.000Z');
    const first = dataOf(suppressed).firstDifference;
    assert.equal(first.field, 'description');
    assert.equal(first.difference.equal, false);
    assert.equal(typeof first.difference.offset, 'number');
    assert.match(first.difference.previous.hash, /^[0-9a-f]{16}$/);
    assert.notEqual(first.difference.previous.hash, first.difference.current.hash);
    assert.equal(first.previous, undefined, 'no bodies');
    assert.equal(lineOf(trace, /^LAST_WINS: no conflict/), undefined);
  } finally { s.db.close(); }
});

test('LAST_WINS suppression names a plain field by its compact values', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.ticket = { ...s.ticket, subject: 'Agent subject', updated_at: '2026-01-03T00:00:00.000Z' };
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const first = dataOf(lineOf(traces[0], /^Field sync suppressed by LAST_WINS/)).firstDifference;
    assert.deepEqual(first, { field: 'summary', previous: 'Jira subject', current: 'Agent subject' });
  } finally { s.db.close(); }
});

test('LAST_WINS without a conflict says why, both when the ticket is older and when it is newer with no field change', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const older = lineOf(traces[0], 'LAST_WINS: no conflict: the Freshworks ticket is not newer');
    assert.equal(older?.level, 'INFO');
    assert.equal(dataOf(older).sourceTime, '2026-01-02T00:00:00.000Z');
    assert.equal(dataOf(older).targetTime, '2026-01-01T00:00:01.000Z');

    s.ticket = { ...s.ticket, updated_at: '2026-01-05T00:00:00.000Z' };
    s.issue.fields.summary = 'Changed again';
    s.issue.fields.updated = '2026-01-04T00:00:00.000Z';
    await run(s, sink);
    assert.ok(lineOf(traces[1], 'LAST_WINS: no conflict: the Freshworks ticket is newer but its synced fields did not change since the last sync'));
    assert.equal(s.ticket.subject, 'Changed again');
  } finally { s.db.close(); }
});

test('an update traces its change detection, the field decision, the counts and its phases in order, with the Summary line last', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.customfield_100 = 'Software';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    const checksum = lineOf(trace, 'Checksum changed');
    assert.equal(checksum?.level, 'INFO');
    assert.deepEqual(dataOf(checksum).changedFields, ['summary', 'customFields.customfield_100']);
    assert.notEqual(dataOf(checksum).storedChecksum, dataOf(checksum).currentChecksum);

    const summary = lineOf(trace, 'Change detection: summary changed');
    assert.equal(summary?.level, 'DEBUG');
    assert.deepEqual(dataOf(summary), { field: 'summary', previous: 'Jira subject', current: 'Changed subject', why: 'value changed' });
    const custom = lineOf(trace, 'Change detection: customfield_100 changed');
    assert.deepEqual(dataOf(custom), { freshField: 'category', jiraField: 'customfield_100', previous: 'Hardware', current: 'Software', why: 'value changed', rule: 'equal' });
    assert.equal(lineOf(trace, 'Change detection: customfield_101 changed'), undefined);

    const decision = lineOf(trace, /^Field update decision: /);
    assert.equal(decision?.level, 'INFO');
    assert.deepEqual(dataOf(decision).write, ['subject', 'category']);
    assert.deepEqual(dataOf(decision).unchanged, ['description', 'status', 'priority', 'responderId', 'workspace_id']);
    assert.deepEqual(dataOf(decision).excluded, []);
    assert.equal(decision!.msg, 'Field update decision: write [subject, category], unchanged [description, status, priority, responderId, workspace_id], excluded []');
    const updating = lineOf(trace, 'Updating Freshworks ticket #42');
    assert.ok(decision!.seq < updating!.seq);

    const phases = linesOf(trace).filter(line => line.msg.startsWith('Phase: ')).map(line => line.msg.slice('Phase: '.length));
    assert.deepEqual(phases, ['read', 'rule', 'filters', 'baseline', 'mapping', 'write', 'link']);
    const last = linesOf(trace).at(-1)!;
    assert.match(last.msg, /^Summary: /);
    assert.equal(summaryOf(trace).counters['fields.written'], 2);
    assert.equal(summaryOf(trace).counters['fields.unchanged'], 5);
    assert.equal(summaryOf(trace).counters['fields.skipped'], 0);
    assert.deepEqual(Object.keys(summaryOf(trace).phasesMs), phases);
  } finally { s.db.close(); }
});

/** A Freshworks client error of status 400, as axios rejects it. */
const http400 = () => Object.assign(new Error('Request failed with status code 400'), { isAxiosError: true, response: { status: 400, data: { description: 'Validation failed' } } });

test('an update or a creation Freshworks rejects reports no written fields in the summary', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.fresh.updateTicket = async () => { throw http400(); };
    s.issue.fields.summary = 'Rejected subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await assert.rejects(run(s, sink), /status code 400/);
    const trace = traces[0];
    assert.deepEqual(dataOf(lineOf(trace, /^Field update decision: /)).write, ['subject']);
    assert.doesNotMatch(linesOf(trace).at(-1)!.msg, /fields written/);
    assert.equal(summaryOf(trace).counters['fields.written'], undefined);
    assert.equal(summaryOf(trace).counters['fields.unchanged'], 6);
  } finally { s.db.close(); }

  const created = createSyncScenario('freshservice', 'Incident');
  const second = collector();
  try {
    created.fresh.createTicket = async () => { throw http400(); };
    await assert.rejects(run(created, second.sink), /status code 400/);
    const trace = second.traces[0];
    assert.ok(lineOf(trace, 'Creating Freshworks ticket'));
    assert.doesNotMatch(linesOf(trace).at(-1)!.msg, /fields written/);
    assert.equal(summaryOf(trace).counters['fields.written'], undefined);
  } finally { created.db.close(); }
});

test('a Jira field mapped into a credential-named Freshworks field shows its values as [redacted] in the decision and baseline lines', async () => {
  const s = await linkedScenario(mappings => [...mappings, { jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'JIRA_TO_FRESH' }]);
  const { traces, sink } = collector();
  try {
    s.issue.fields.customfield_200 = 'Hunter2-SuperSecret!';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const trace = traces[0];
    assert.equal(s.ticket.custom_fields?.cf_temporary_password, 'Hunter2-SuperSecret!', 'the value itself is synced');
    assert.deepEqual(dataOf(lineOf(trace, 'Change detection: customfield_200 changed')),
      { freshField: 'cf_temporary_password', jiraField: 'customfield_200', current: '[redacted]', why: 'value changed', rule: 'empty baseline' });
    assert.equal(lineOf(trace, 'Field customfield_200 → cf_temporary_password: written "[redacted]"')?.level, 'DEBUG');
    assert.deepEqual(dataOf(lineOf(trace, 'Baseline after the Freshworks write')).fields.cf_temporary_password, { value: '[redacted]', from: 'readback' });
    // The source dump too: the value of a Jira field id mapped from a credential-named field is registered as secret
    // before the dump (TraceSession.addSecretValues), although the key-based redaction cannot see its name.
    const leaking = linesOf(trace).filter(line => /hunter2/i.test(JSON.stringify(line))).map(line => line.msg);
    assert.deepEqual(leaking, []);
  } finally { s.db.close(); }
});

test('a forced run names forced as the reason of each field it compares again', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    await runTraced(sink, { kind: 'RUN', runId: 'forced' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, forceFieldSync: true }));
    const trace = traces[0];
    assert.equal(dataOf(lineOf(trace, 'Change detection: summary changed')).why, 'forced');
    assert.equal(dataOf(lineOf(trace, 'Change detection: description changed')).why, 'forced');
    assert.equal(dataOf(lineOf(trace, 'Change detection: description changed')).difference.equal, true, 'a description by its hashes');
    assert.equal(dataOf(lineOf(trace, 'Change detection: customfield_100 changed')).why, 'forced');
    assert.equal(dataOf(lineOf(trace, 'Checksum unchanged: the fields are compared again')).forceFieldSync, true);
  } finally { s.db.close(); }
});

test('a held Jira status is excluded from a forced update with the cause of the hold', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: [{ jiraStatus: 'Open', freshStatus: 3 }] });
    const link = s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')!;
    s.db.saveSyncLink({ ...link, metadata: { ...link.metadata, pendingJiraTransition: 'Done' } });
    const statusBefore = s.ticket.status;
    await runTraced(sink, { kind: 'RUN', runId: 'held' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, forceFieldSync: true }));
    const trace = traces[0];
    assert.equal(lineOf(trace, 'Change detection: status changed'), undefined);
    const excluded = lineOf(trace, 'Excluded from the update: status');
    assert.match(dataOf(excluded).reason, /^the Jira status is held .*pendingJiraTransition/);
    assert.ok(dataOf(lineOf(trace, /^Field update decision: /)).excluded.some((entry: { field: string }) => entry.field === 'status'));
    assert.equal(s.ticket.status, statusBefore, 'the held status is not written');
  } finally { s.db.close(); }
});

test('a held Jira status is not reported as held back by a status row edit that keeps its mapping (JFSHD-215)', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    // Open was recorded as the keyword guess 2; the new rows map it to 2 as well, so the edit re-sends nothing to hold back.
    s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 4 }] });
    const link = s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')!;
    s.db.saveSyncLink({ ...link, metadata: { ...link.metadata, pendingJiraTransition: 'Done' } });
    await run(s, sink);
    const trace = traces[0];
    assert.equal(lineOf(trace, 'Excluded from the update: status'), undefined);
    assert.ok(dataOf(lineOf(trace, /^Field update decision: /)).unchanged.includes('status'));
  } finally { s.db.close(); }
});

test('a held Jira status that changed is traced as held, without the status rows comparison (JFSHD-215)', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    // The rows now map the recorded Open differently, and the issue moved: the hold, not the rows, decides. Review has a row,
    // so the status is written and the run keeps its DEBUG lines (with rows, a status without one is left alone, JFSHD-214).
    s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: [{ jiraStatus: 'Open', freshStatus: 3 }, { jiraStatus: 'Review', freshStatus: 4 }] });
    const link = s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1')!;
    s.db.saveSyncLink({ ...link, metadata: { ...link.metadata, pendingJiraTransition: 'Done' } });
    s.issue.fields.status = { name: 'Review' };
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const status = dataOf(lineOf(traces[0], 'Change detection: status changed'));
    assert.equal(status.why, 'held status');
    assert.equal(status.statusRows, undefined);
    assert.equal(status.recordedMapping, undefined);
  } finally { s.db.close(); }
});

test('an explicit standard status mapping excludes the default status field with its reason', async () => {
  const s = await linkedScenario(mappings => [...mappings, { jiraField: 'priority', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'Medium', to: '3' }] }]);
  const { traces, sink } = collector();
  try {
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const trace = traces[0];
    const excluded = lineOf(trace, 'Excluded from the update: status');
    assert.equal(excluded?.level, 'DEBUG');
    assert.equal(dataOf(excluded).reason, 'an explicit standard field mapping owns status');
    const decision = dataOf(lineOf(trace, /^Field update decision: /));
    assert.deepEqual(decision.excluded, [{ field: 'status', reason: 'an explicit standard field mapping owns status' }]);
    assert.equal(summaryOf(trace).counters['fields.skipped'], 1);
  } finally { s.db.close(); }
});

test('a JQL filter traces whether it matched', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    s.db.saveIntegration({ ...s.rule, ...s.ids, filterJiraJql: 'labels = sync' });
    const jira = s.engine.getClients(s.rule.id)!.jiraClient;
    jira.matchesIssueJql = async () => false;
    await run(s, sink);
    const notMatched = lineOf(traces[0], 'JQL filter not matched');
    assert.equal(notMatched?.level, 'INFO');
    assert.deepEqual(dataOf(notMatched), { jql: 'labels = sync' });
    assert.equal(traces[0].outcome, 'SKIPPED');
    assert.equal(s.posts.length, 0);

    jira.matchesIssueJql = async () => true;
    await run(s, sink);
    assert.ok(lineOf(traces[1], 'JQL filter matched'));
    assert.equal(s.posts.length, 1);
  } finally { s.db.close(); }
});

test('a moved Jira issue traces the read that returned its new key, the link found by id and the re-key', async () => {
  const s = await linkedScenario();
  const { traces, sink } = collector();
  try {
    const jira = s.engine.getClients(s.rule.id)!.jiraClient;
    jira.getIssue = async () => ({ ...structuredClone(s.issue), key: 'P-7' });
    await runTraced(sink, { kind: 'RUN', runId: 'moved' }, () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: { id: '10', key: 'P-1' } }));
    const trace = traces[0];
    const returned = lineOf(trace, 'Jira returned P-7 for requested P-1');
    assert.equal(returned?.level, 'INFO');
    const byId = lineOf(trace, 'Link found by the Jira issue id 10, not by key P-7');
    assert.equal(dataOf(byId).storedKey, 'P-1');
    const moved = lineOf(trace, 'Jira issue moved: P-1 is now P-7 (id 10); its link follows it');
    assert.equal(moved?.level, 'INFO');
    assert.equal(dataOf(moved).freshTicketId, 42);
    assert.equal(dataOf(moved).linkId, dataOf(byId).linkId);
    assert.equal(s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-7')?.freshTicketId, 42);
  } finally { s.db.close(); }
});

test('the Freshworks write baseline names the origin of each recorded value and the mirrors whose old baseline stays', async () => {
  const s = await linkedScenario(mappings => [...mappings, { jiraField: 'customfield_300', freshField: 'subject', direction: 'FRESH_TO_JIRA' }]);
  const { traces, sink } = collector();
  try {
    s.issue.fields.summary = 'Changed subject';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    const baseline = lineOf(traces[0], 'Baseline after the Freshworks write');
    assert.equal(baseline?.level, 'DEBUG');
    assert.deepEqual(dataOf(baseline).fields, { summary: { value: 'Changed subject', from: 'readback' } });
    assert.deepEqual(dataOf(baseline).mirrorsKept, ['customfield_300 → subject']);
    assert.equal(dataOf(baseline).checksumCleared, true);
    const updated = lineOf(traces[0], 'Updated Freshworks ticket #42');
    assert.ok(updated!.seq < baseline!.seq);
  } finally { s.db.close(); }
});

test('the Jira write baseline names readback and written values, the status category and the stored description', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    const rule = { ...s.rule, fieldMappings: [...s.rule.fieldMappings, { jiraField: 'customfield_400', freshField: 'urgency', direction: 'JIRA_TO_FRESH' } as FieldMapping] };
    const link: SyncLink = { id: 'l1', integrationId: rule.id, jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 42, jiraChecksum: 'old', lastSyncedAt: '2026-01-01T00:00:00.000Z', metadata: {} };
    const observed = { key: 'P-1', fields: {
      summary: 'Typed summary', priority: { name: 'High', id: '2' }, status: { name: 'Done', statusCategory: { key: 'done' } },
      description: descriptionToAdf('<p>Body</p>'), customfield_100: { value: 'Other' }
    } };
    await runTraced(sink, { kind: 'RUN', runId: 'jira-write' }, async () => {
      recordJiraWrite(link, rule, { summary: 'Typed summary', priority: { name: 'High' }, customfield_100: 'Hardware' }, '<p>Body</p>', 'Done', observed, true);
    });
    const baseline = lineOf(traces[0], 'Baseline after the Jira write');
    assert.equal(baseline?.level, 'DEBUG');
    const fields = dataOf(baseline).fields;
    assert.equal(fields.summary.from, 'readback');
    assert.deepEqual(fields.priority, { value: 'High', from: 'readback' });
    assert.deepEqual(fields.status, { value: 'Done', from: 'readback', written: 'Done', statusCategory: 'done' });
    assert.equal(fields.description.writtenVsStored, 'stored equals written');
    assert.deepEqual(fields.customfield_100, { value: 'Hardware', from: 'written' }, 'a concurrent edit keeps the written value');
    assert.equal(dataOf(baseline).checksumCleared, true);
    assert.equal(link.jiraChecksum, undefined);
    assert.equal(link.metadata?.jiraSnapshot?.statusCategory, 'done');
  } finally { s.db.close(); }
});

test('a creation counts its written fields and keeps its phases', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    await run(s, sink);
    const trace = traces[0];
    assert.equal(trace.outcome, 'SUCCESS');
    const input = dataOf(lineOf(trace, 'Creating Freshworks ticket'));
    const { standardFields, customFields, ...topLevel } = input;
    const expected = Object.keys(topLevel).length + Object.keys(standardFields ?? {}).length + Object.keys(customFields ?? {}).length;
    assert.ok(expected >= 5);
    assert.equal(summaryOf(trace).counters['fields.written'], expected);
    const phases = linesOf(trace).filter(line => line.msg.startsWith('Phase: ')).map(line => line.msg.slice('Phase: '.length));
    assert.deepEqual(phases, ['read', 'rule', 'filters', 'baseline', 'mapping', 'write', 'link']);
  } finally { s.db.close(); }
});

/** The observable result of a scenario, without ids, times and creation markers, which differ between scenarios. */
function observableState(s: Scenario, puts: unknown[]): string {
  const link = s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-1') ?? s.db.getSyncLinkByJiraKey(s.ids.jiraConnectionId, 'P-7');
  const { id: _id, lastSyncedAt: _at, ...linkRow } = link ?? ({} as SyncLink);
  const logs = s.db.getLogs(100).map(log => `${log.action} ${log.status} ${log.message}`).sort();
  let json = JSON.stringify({ posts: s.posts, puts, link: linkRow, logs });
  const marker = s.db.getCreationIntent('JIRA_TO_FRESH', 'P-1', s.ids.jiraConnectionId)?.marker;
  if (marker) json = json.split(marker).join('MARKER');
  for (const [name, value] of Object.entries(s.ids)) json = json.split(value).join(name);
  return json;
}

/** Records the bodies of the Freshworks updates of a scenario. */
function recordPuts(s: Scenario): unknown[] {
  const puts: unknown[] = [];
  const transport = (s.fresh as unknown as { client: { put: (url: string, body: unknown) => Promise<unknown> } }).client;
  const put = transport.put;
  transport.put = async (url, body) => { puts.push(structuredClone(body)); return put(url, body); };
  return puts;
}

test('tracing changes nothing: the same create and update with and without a session write the same payloads, link and logs', async () => {
  const traced = createSyncScenario('freshservice', 'Incident');
  const plain = createSyncScenario('freshservice', 'Incident');
  const { traces, sink } = collector();
  try {
    const tracedPuts = recordPuts(traced);
    const plainPuts = recordPuts(plain);
    const mappings = (s: Scenario) => s.db.saveIntegration({ ...s.rule, ...s.ids, freshCustomFieldForIssueKey: 'jira_key',
      fieldMappings: [...s.rule.fieldMappings, { jiraField: 'customfield_300', freshField: 'subject', direction: 'FRESH_TO_JIRA' }] });
    mappings(traced);
    mappings(plain);
    await run(traced, sink);
    await plain.engine.handleJiraEvent({ integrationId: plain.rule.id, issue: plain.issue });
    assert.equal(observableState(traced, tracedPuts), observableState(plain, plainPuts));

    for (const s of [traced, plain]) {
      s.issue.fields.summary = 'Changed subject';
      s.issue.fields.customfield_100 = 'Software';
      s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    }
    await run(traced, sink);
    await plain.engine.handleJiraEvent({ integrationId: plain.rule.id, issue: plain.issue });
    assert.ok(tracedPuts.length > 0);
    assert.equal(observableState(traced, tracedPuts), observableState(plain, plainPuts));

    // A no-op sweep and a forced run.
    await run(traced, sink);
    await plain.engine.handleJiraEvent({ integrationId: plain.rule.id, issue: plain.issue });
    await runTraced(sink, { kind: 'RUN', runId: 'forced' }, () => traced.engine.handleJiraEvent({ integrationId: traced.rule.id, issue: traced.issue, forceFieldSync: true }));
    await plain.engine.handleJiraEvent({ integrationId: plain.rule.id, issue: plain.issue, forceFieldSync: true });
    assert.equal(observableState(traced, tracedPuts), observableState(plain, plainPuts));
    assert.equal(traces.length, 4);
    assert.ok(lineOf(traces[1], /^Field update decision: /));
  } finally {
    traced.db.close();
    plain.db.close();
  }
});

test('a credential-named Jira field mapped into the Freshworks subject leaks into no line of a create or an update', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  s.db.saveIntegration({ ...s.rule, ...s.ids, fieldMappings: [...s.rule.fieldMappings, { jiraField: 'temporary_password', freshField: 'subject', direction: 'JIRA_TO_FRESH' }] });
  const { traces, sink } = collector();
  try {
    s.issue.fields.temporary_password = 'HiddenExample1';
    await run(s, sink);
    s.issue.fields.temporary_password = 'HiddenExample2';
    s.issue.fields.updated = '2026-01-02T00:00:00.000Z';
    await run(s, sink);
    assert.equal(traces.length, 2);
    assert.equal(s.ticket.subject, 'HiddenExample2', 'the value itself is synced');
    for (const trace of traces) {
      const leaks = linesOf(trace).filter(line => /hiddenexample/i.test(JSON.stringify(line))).map(line => line.msg);
      assert.deepEqual(leaks, [], trace.outcome);
    }
  } finally { s.db.close(); }
});

test('a mapped credential is masked as a whole in the source dump regardless of its Jira representation', async () => {
  const s = await linkedScenario(mappings => [...mappings, { jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'JIRA_TO_FRESH' }]);
  try {
    for (const value of [718543, descriptionToAdf('HiddenExample'), '123']) {
      const { traces, sink } = collector();
      s.issue.fields.customfield_200 = value;
      await run(s, sink);
      assert.equal(dataOf(lineOf(traces[0], 'Source record as read')).fields.customfield_200, '[redacted]');
      assert.deepEqual(s.issue.fields.customfield_200, value);
    }
  } finally { s.db.close(); }
});

for (const moved of [false, true]) {
  test(`a skipped overlapping rule masks both rules' source fields (moved: ${moved})`, async () => {
    const s = await linkedScenario(mappings => [...mappings, { jiraField: 'customfield_200', freshField: 'cf_temporary_password', direction: 'JIRA_TO_FRESH' }]);
    try {
      const id = crypto.randomUUID();
      s.db.saveIntegration({ ...s.rule, ...s.ids, id, slug: 'other', fieldMappings: [
        { jiraField: 'customfield_201', freshField: 'cf_api_secret', direction: 'JIRA_TO_FRESH' }
      ] });
      if (moved) s.issue.key = 'P-2';
      Object.assign(s.issue.fields, { customfield_200: 'HiddenOwner', customfield_201: 'HiddenEvent' });
      const { traces, sink } = collector();
      await runTraced(sink, { kind: 'RUN', runId: crypto.randomUUID() }, () =>
        s.engine.handleJiraEvent({ integrationId: id, triggerSource: 'POLLING', issue: { key: s.issue.key } }));
      assert.equal(traces[0].outcome, 'SKIPPED');
      assert.match(traces[0].reason!, /already linked/);
      const fields = dataOf(lineOf(traces[0], 'Source record as read')).fields;
      assert.deepEqual([fields.customfield_200, fields.customfield_201], ['[redacted]', '[redacted]']);
      assert.doesNotMatch(traces[0].body, /HiddenOwner|HiddenEvent/);
    } finally { s.db.close(); }
  });
}
