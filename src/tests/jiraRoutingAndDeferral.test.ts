import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { ScheduleDeferredError } from '../services/sync/scheduleHelper.js';

function creationIntentFixture() {
  let intent: any;
  return {
    getCreationIntent: () => intent,
    beginCreationIntent: (direction: string, sourceId: string, integrationId: string) => (intent = { direction, sourceId, integrationId, marker: `syncintent${'a'.repeat(32)}`, createdAt: new Date().toISOString() }),
    setCreationIntentResult: (_d: string, _s: string, result: any) => { intent.remoteResult = result; },
    setCreationIntentRejected: (_d: string, _s: string, rejected: boolean) => { intent.rejected = rejected; }
  };
}

function build(rulePatch: any = {}) {
  const logs: any[] = [];
  const alerts: string[] = [];
  const rule: any = { id: 'i', enabled: true, jiraProjectKey: 'P', direction: 'BIDIRECTIONAL', fieldMappings: [], ...rulePatch };
  const db: any = {
    ...creationIntentFixture(),
    getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}),
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => null, getSyncLinkByFreshId: () => null,
    getIntegration: () => rule, isRecordIgnored: () => false, getAllIntegrations: () => [rule],
    addLog: (entry: any) => logs.push(entry)
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => { alerts.push('alert'); } } as any);
  let creates = 0;
  const marker = new Error('stop after create');
  engine.getClients = () => ({
    jiraClient: { createIssue: async () => { throw new Error('unexpected Jira create'); } },
    freshClient: { createTicket: async () => { creates++; throw marker; } }
  });
  return { engine, logs, alerts, rule, creates: () => creates, marker };
}

function issue(subtask: boolean, parent?: string): any {
  return { key: 'P-2', id: '2', fields: { project: { key: 'P' }, issuetype: { name: subtask ? 'Sub-task' : 'Story', subtask },
    summary: 's', description: null, status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null,
    ...(parent ? { parent: { key: parent } } : {}) } };
}

/** An operating window two hours ahead of now (UTC) so the integration is always outside its schedule. */
function closedSchedule() {
  const h = (new Date().getUTCHours() + 2) % 24;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { workingOnWeekends: true, workingHoursFrom: `${pad(h)}:00`, workingHoursTo: `${pad(h)}:30` };
}

test('epic child (subtask=false with parent) creates its own Freshworks ticket', async () => {
  const f = build();
  await assert.rejects(f.engine.handleJiraEvent({ issue: issue(false, 'P-1') }), (e: any) => e === f.marker);
  assert.equal(f.creates(), 1);
});

test('real subtask is routed to subtask handling and creates no standalone ticket', async () => {
  const f = build();
  assert.equal(await f.engine.handleJiraEvent({ issue: issue(true, 'P-1') }), false);
  assert.equal(f.creates(), 0);
});

test('Jira event outside schedule is deferred, not logged or alerted as failure', async () => {
  const f = build(closedSchedule());
  await assert.rejects(f.engine.handleJiraEvent({ issue: issue(false), triggerSource: 'POLLING' }), ScheduleDeferredError);
  assert.equal(f.logs.some(l => l.status === 'FAILED'), false);
  assert.deepEqual(f.alerts, []);
  assert.equal(f.engine.activeLocks.size, 0);
});

test('Freshworks event outside schedule is deferred, not logged or alerted as failure', async () => {
  const f = build(closedSchedule());
  const ticket = { id: 7, subject: 't', description: '<p>b</p>', status: 2, priority: 2, responder_id: null };
  const diagnostics: any[] = [];
  await assert.rejects(f.engine.handleFreshEvent({ ticket, triggerSource: 'POLLING', onDiagnostic: (d: any) => diagnostics.push(d) }), ScheduleDeferredError);
  assert.equal(f.logs.some(l => l.status === 'FAILED'), false);
  assert.equal(diagnostics.some(d => d.status === 'FAILED'), false);
  assert.deepEqual(f.alerts, []);
  assert.equal(f.engine.activeLocks.size, 0);
});

test('a time-zone schedule defers both handlers to the end of a DST gap (JFSHD-112)', async t => {
  // Sunday 2026-03-08 06:30Z is 01:30 EST in New York; the 02:30 window start does not exist that day (02:00 -> 03:00 EDT).
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-08T06:30:00Z') });
  const f = build({ scheduleTimezone: 'America/New_York', workingHoursFrom: '02:30', workingHoursTo: '10:00', workingDays: [0, 1, 2, 3, 4, 5, 6] });
  const ticket = { id: 7, subject: 't', description: '<p>b</p>', status: 2, priority: 2, responder_id: null };
  for (const run of [() => f.engine.handleJiraEvent({ issue: issue(false), triggerSource: 'POLLING' }),
    () => f.engine.handleFreshEvent({ ticket, triggerSource: 'POLLING' })]) {
    await assert.rejects(run(), (e: any) => e instanceof ScheduleDeferredError &&
      e.nextAvailable.toISOString() === '2026-03-08T07:00:00.000Z' &&
      e.message === 'Before working hours (paused until Sunday 2026-03-08 03:00 America/New_York)');
  }
  assert.equal(f.logs.some(l => l.status === 'FAILED'), false);
  assert.deepEqual(f.alerts, []);
  assert.equal(f.engine.activeLocks.size, 0);
  // A holiday in the rule's zone defers too, to the next day's window start (2026-03-09 02:30 EDT = 06:30Z).
  f.rule.holidayDates = ['2026-03-08'];
  t.mock.timers.setTime(Date.parse('2026-03-08T15:00:00Z'));
  await assert.rejects(f.engine.handleJiraEvent({ issue: issue(false), triggerSource: 'POLLING' }), (e: any) =>
    e instanceof ScheduleDeferredError && e.nextAvailable.toISOString() === '2026-03-09T06:30:00.000Z' && /^Holiday 2026-03-08 /.test(e.message));
});
