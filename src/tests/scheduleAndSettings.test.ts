import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { isWithinSchedule, ScheduleDeferredError } from '../services/sync/scheduleHelper.js';
import { AppDatabase } from '../db/database.js';
import { QueueWorker } from '../services/queue/queueWorker.js';
import { importExternalConfig } from '../services/migration/externalConfigImporter.js';
import { IntegrationRule } from '../types/index.js';

test('isWithinSchedule correctly enforces weekend and working hours restrictions', () => {
  const rule: any = {
    id: 'test-sched',
    enabled: true,
    workingOnWeekends: false,
    workingHoursFrom: '09:00',
    workingHoursTo: '18:00'
  };

  // 1. Saturday (2026-11-07 12:00 UTC) -> should be postponed to Monday 09:00 UTC
  const saturday = new Date('2026-11-07T12:00:00.000Z');
  const satResult = isWithinSchedule(rule, saturday);
  assert.equal(satResult.allowed, false);
  assert.ok(satResult.nextAvailable);
  assert.equal(satResult.nextAvailable.toISOString(), '2026-11-09T09:00:00.000Z');

  // 2. Sunday (2026-11-08 12:00 UTC) -> should be postponed to Monday 09:00 UTC
  const sunday = new Date('2026-11-08T12:00:00.000Z');
  const sunResult = isWithinSchedule(rule, sunday);
  assert.equal(sunResult.allowed, false);
  assert.equal(sunResult.nextAvailable?.toISOString(), '2026-11-09T09:00:00.000Z');

  // 3. Weekend allowed
  const weekendRule = { ...rule, workingOnWeekends: true };
  const satAllowedResult = isWithinSchedule(weekendRule, saturday);
  assert.equal(satAllowedResult.allowed, true);

  // 4. Monday morning before working hours (2026-11-09 07:30 UTC) -> postponed to 09:00 UTC
  const mondayEarly = new Date('2026-11-09T07:30:00.000Z');
  const earlyResult = isWithinSchedule(rule, mondayEarly);
  assert.equal(earlyResult.allowed, false);
  assert.equal(earlyResult.nextAvailable?.toISOString(), '2026-11-09T09:00:00.000Z');

  // 5. Monday within working hours (2026-11-09 14:00 UTC) -> allowed
  const mondayMidday = new Date('2026-11-09T14:00:00.000Z');
  const midResult = isWithinSchedule(rule, mondayMidday);
  assert.equal(midResult.allowed, true);

  // 6. Monday evening after working hours (2026-11-09 19:30 UTC) -> postponed to Tuesday 09:00 UTC
  const mondayLate = new Date('2026-11-09T19:30:00.000Z');
  const lateResult = isWithinSchedule(rule, mondayLate);
  assert.equal(lateResult.allowed, false);
  assert.equal(lateResult.nextAvailable?.toISOString(), '2026-11-10T09:00:00.000Z');

  // 7. Friday evening after working hours (2026-11-13 19:30 UTC) when weekends disabled -> postponed to Monday 09:00 UTC
  const fridayLate = new Date('2026-11-13T19:30:00.000Z');
  const friLateResult = isWithinSchedule(rule, fridayLate);
  assert.equal(friLateResult.allowed, false);
  assert.equal(friLateResult.nextAvailable?.toISOString(), '2026-11-16T09:00:00.000Z');
});

test('QueueWorker postpones scheduled jobs without consuming retry attempts', async () => {
  let postponedAt: string | null = null;
  let postponedReason: string | null = null;

  const db: any = {
    claimNextJob: () => ({
      id: 'job-123',
      type: 'POLL_SYNC',
      payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'PROJ-10' },
      attempts: 1,
      maxAttempts: 5
    }),
    completeJob: () => { throw new Error('Should not complete'); },
    failJob: () => { throw new Error('Should not fail retry'); },
    postponeJob: (id: string, runAt: Date, reason: string) => {
      postponedAt = runAt.toISOString();
      postponedReason = reason;
    }
  };

  const nextDate = new Date('2026-11-09T09:00:00.000Z');
  const syncEngine: any = {
    handleJiraEvent: async () => {
      throw new ScheduleDeferredError('Outside working hours', nextDate);
    }
  };
  const alerts: any = { sendFailureAlert: async () => {} };

  const worker = new QueueWorker(db, syncEngine, alerts);
  const processed = await (worker as any).processNext();

  assert.equal(processed, false);
  assert.equal(postponedAt, nextDate.toISOString());
  assert.equal(postponedReason, 'Outside working hours');
});

test('Database round-trips working hours, weekends and resync settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-sched-'));
  const file = path.join(dir, 'sync.db');
  const db = new AppDatabase(file);

  try {
    const rule: IntegrationRule = {
      id: 'rule-sched-test',
      name: 'Schedule Test Integration',
      enabled: true,
      jiraProjectKey: 'TEST',
      jiraIssueType: 'Bug',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      workingOnWeekends: false,
      workingHoursFrom: '08:30',
      workingHoursTo: '17:30',
      resyncChecks: true,
      linkedSweep: { activeEnabled: false, activeIntervalMinutes: 30, closedEnabled: true, closedIntervalMinutes: 10080 },
      statusMappings: [],
      priorityMappings: [],
      userSync: { autoMapByEmail: true, userMappings: [] },
      issueLinking: { syncRemoteLinks: true },
      subtaskSync: { enabled: false },
      fieldMappings: [],
      syncComments: true,
      syncAttachments: true,
      syncInternalNotes: true,
      syncInlineImages: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    db.saveIntegration(rule);

    const loaded = db.getIntegration('rule-sched-test');
    assert.ok(loaded);
    assert.equal('group' in loaded, false);
    assert.equal(loaded.workingOnWeekends, false);
    assert.equal(loaded.workingHoursFrom, '08:30');
    assert.equal(loaded.workingHoursTo, '17:30');
    assert.equal(loaded.resyncChecks, true);
    assert.deepEqual(loaded.linkedSweep, { activeEnabled: false, activeIntervalMinutes: 30, closedEnabled: true, closedIntervalMinutes: 10080 });

    const raw = new Database(file, { readonly: true });
    try {
      const columns = raw.prepare('PRAGMA table_info(integrations)').all() as Array<{ name: string }>;
      assert.equal(columns.some(column => column.name === 'group_name'), false);
    } finally {
      raw.close();
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('External Config Importer parses schedule, resync checks and update strategy', () => {
  const externalConfig = {
    settings: {
      group: '/ITSM',
      workingOnWeekends: false,
      workingHours: { from: '08:00', to: '16:00' },
      resyncChecks: true,
      updateStrategy: 'Merge changes - both artifacts will be updated',
      valuePreference: 'Prefer value from left app'
    },
    triggers: {
      left: { configuration: { project: { key: 'PROJ' } } }
    },
    types: [
      {
        left: { name: 'Bug' },
        right: { name: 'Incident' },
        direction: 'Both',
        status: 'Active'
      }
    ]
  };

  const rules = importExternalConfig(externalConfig);
  assert.equal(rules.length, 1);
  const r = rules[0];
  assert.equal('group' in r, false);
  assert.equal(r.workingOnWeekends, false);
  assert.equal(r.workingHoursFrom, '08:00');
  assert.equal(r.workingHoursTo, '16:00');
  assert.equal(r.resyncChecks, true);
  assert.equal(r.conflictResolution, 'JIRA_WINS');
});

test('isWithinSchedule treats equal working hours as no hour restriction', () => {
  const rule: any = { workingHoursFrom: '09:00', workingHoursTo: '09:00', workingOnWeekends: false };
  for (const t of ['2026-03-04T00:00:00Z', '2026-03-04T09:00:00Z', '2026-03-04T15:30:00Z', '2026-03-04T23:59:00Z']) {
    assert.equal(isWithinSchedule(rule, new Date(t)).allowed, true, t);
  }
  assert.equal(isWithinSchedule(rule, new Date('2026-03-07T12:00:00Z')).allowed, false);
  assert.equal(isWithinSchedule({ ...rule, workingOnWeekends: true }, new Date('2026-03-07T12:00:00Z')).allowed, true);
});
