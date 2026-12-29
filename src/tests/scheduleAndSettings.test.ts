import test from 'node:test';
import fs from 'node:fs';
import Fastify from 'fastify';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { isWithinSchedule, ScheduleDeferredError, isValidTimeZone, isValidDateKey, effectiveWorkingDays, effectiveTimeZone,
  MAX_HOLIDAY_DATES, startOfLocalDay, localInstants, utcOffset, type ScheduleRule } from '../services/sync/scheduleHelper.js';
import { assertWithinSchedule } from '../services/sync/handlerSteps.js';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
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

// ---------------------------------------------------------------------------------------------------------------------
// JFSHD-112: IANA time zone, working days and holiday dates in the operating schedule.
// Every instant below is fixed; nothing reads the real clock.
// ---------------------------------------------------------------------------------------------------------------------

const MIN = 60_000;
const DAY = 86_400_000;
const at = (iso: string) => new Date(iso);

/**
 * The implementation before JFSHD-112 (copied verbatim from `git show HEAD:src/services/sync/scheduleHelper.ts`, only
 * renamed and typed loosely), kept as the reference for the backwards compatibility proof of UTC rules.
 */
function legacyIsWithinSchedule(rule: ScheduleRule, now: Date): { allowed: boolean; nextAvailable?: Date; reason?: string } {
  const legacyPad = (n: number) => n < 10 ? `0${n}` : String(n);
  const parseTime = (timeStr: string | undefined, defaultH: number, defaultM: number): [number, number] => {
    if (!timeStr || !timeStr.includes(':')) return [defaultH, defaultM];
    const parts = timeStr.trim().split(':');
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(m) && m >= 0 && m <= 59) return [h, m];
    return [defaultH, defaultM];
  };
  const currentUtcDay = now.getUTCDay();
  const isWeekend = currentUtcDay === 0 || currentUtcDay === 6;
  if (rule.workingOnWeekends === false && isWeekend) {
    const daysUntilMonday = currentUtcDay === 6 ? 2 : 1;
    const nextMonday = new Date(now.getTime());
    nextMonday.setUTCDate(nextMonday.getUTCDate() + daysUntilMonday);
    const [fromH, fromM] = parseTime(rule.workingHoursFrom, 0, 0);
    nextMonday.setUTCHours(fromH, fromM, 0, 0);
    return { allowed: false, nextAvailable: nextMonday, reason: `Weekend execution disabled (paused until Monday ${legacyPad(fromH)}:${legacyPad(fromM)} UTC)` };
  }
  if (rule.workingHoursFrom && rule.workingHoursTo) {
    const [fromH, fromM] = parseTime(rule.workingHoursFrom, 0, 0);
    const [toH, toM] = parseTime(rule.workingHoursTo, 23, 59);
    const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const fromMinutes = fromH * 60 + fromM;
    const toMinutes = toH * 60 + toM;
    if (fromMinutes === toMinutes) {
      // no hour restriction
    } else if (fromMinutes < toMinutes) {
      if (nowMinutes < fromMinutes) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCHours(fromH, fromM, 0, 0);
        return { allowed: false, nextAvailable: nextTime, reason: 'Before working hours' };
      }
      if (nowMinutes >= toMinutes) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCDate(nextTime.getUTCDate() + 1);
        nextTime.setUTCHours(fromH, fromM, 0, 0);
        const nextDayOfWeek = nextTime.getUTCDay();
        if (rule.workingOnWeekends === false && (nextDayOfWeek === 0 || nextDayOfWeek === 6)) {
          nextTime.setUTCDate(nextTime.getUTCDate() + (nextDayOfWeek === 6 ? 2 : 1));
        }
        return { allowed: false, nextAvailable: nextTime, reason: 'After working hours' };
      }
    } else {
      const isAllowed = nowMinutes >= fromMinutes || nowMinutes < toMinutes;
      if (!isAllowed) {
        const nextTime = new Date(now.getTime());
        nextTime.setUTCHours(fromH, fromM, 0, 0);
        return { allowed: false, nextAvailable: nextTime, reason: 'Outside overnight working hours' };
      }
    }
  }
  return { allowed: true };
}

function instants(fromIso: string, toIso: string, stepMinutes: number): Date[] {
  const out: Date[] = [];
  for (let t = Date.parse(fromIso); t < Date.parse(toIso); t += stepMinutes * MIN) out.push(new Date(t));
  return out;
}

test('JFSHD-112 backwards compatibility: UTC rules allow exactly what the previous implementation allowed', () => {
  // Every 7 minutes over three weeks (Monday 2026-11-02 to Monday 2026-11-23), seconds zero like the previous tests.
  const sweep = instants('2026-11-02T00:00:00Z', '2026-11-23T00:00:00Z', 7);
  const shapes: Array<{ rule: ScheduleRule; sameNext: boolean }> = [
    { rule: {}, sameNext: true },
    { rule: { workingOnWeekends: true }, sameNext: true },
    { rule: { workingOnWeekends: false }, sameNext: true },
    { rule: { workingOnWeekends: true, workingHoursFrom: '08:00', workingHoursTo: '18:00' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00' }, sameNext: true },
    { rule: { workingHoursFrom: '09:15', workingHoursTo: '17:45' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: '00:00', workingHoursTo: '23:59' }, sameNext: true },
    { rule: { workingOnWeekends: true, workingHoursFrom: '22:00', workingHoursTo: '06:00' }, sameNext: false },
    { rule: { workingOnWeekends: false, workingHoursFrom: '22:00', workingHoursTo: '06:00' }, sameNext: false },
    { rule: { workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '09:00' }, sameNext: false },
    { rule: { workingOnWeekends: true, workingHoursFrom: '09:00', workingHoursTo: '09:00' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: '08:00' }, sameNext: false },
    { rule: { workingOnWeekends: false, workingHoursTo: '18:00' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: '25:00', workingHoursTo: '18:00' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '25:00' }, sameNext: true },
    { rule: { workingOnWeekends: false, workingHoursFrom: 'abc', workingHoursTo: '8' }, sameNext: true },
    { rule: { workingOnWeekends: true, workingHoursFrom: '18:00', workingHoursTo: '08:00' }, sameNext: false },
    { rule: { workingOnWeekends: false, workingHoursFrom: '', workingHoursTo: '' }, sameNext: true }
  ];
  // Intended differences of nextAvailable (allowed never differs): the new implementation returns the first allowed
  // instant, so it can be earlier than the previous one: for an overnight window after a non-working day (Monday 00:00,
  // the morning part of the window, instead of Monday 22:00), for a lone `workingHoursFrom` and for equal from/to with
  // weekends off (no hour restriction, so Monday 00:00 instead of Monday at the `from` time). `sameNext: false` marks them.
  const failures: string[] = [];
  for (const { rule, sameNext } of shapes) {
    for (const now of sweep) {
      const legacy = legacyIsWithinSchedule(rule, now);
      const current = isWithinSchedule(rule, now);
      const label = `${JSON.stringify(rule)} @ ${now.toISOString()}`;
      if (legacy.allowed !== current.allowed) { failures.push(`${label}: allowed legacy=${legacy.allowed} new=${current.allowed}`); continue; }
      if (current.allowed) continue;
      const l = legacy.nextAvailable!.getTime();
      const n = current.nextAvailable?.getTime();
      if (n === undefined) failures.push(`${label}: no nextAvailable`);
      else if (sameNext ? n !== l : n > l) {
        failures.push(`${label}: nextAvailable legacy=${new Date(l).toISOString()} new=${new Date(n).toISOString()}`);
      }
    }
  }
  assert.deepEqual(failures.slice(0, 10), []);
});

test('JFSHD-112 backwards compatibility: the weekend reason keeps its wording and names the date', () => {
  const rule: ScheduleRule = { workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00' };
  const result = isWithinSchedule(rule, at('2026-12-05T12:00:00Z'));
  assert.equal(result.reason, 'Weekend execution disabled (paused until Monday 2026-12-07 08:00 UTC)');
  assert.equal(result.nextAvailable?.toISOString(), '2026-12-07T08:00:00.000Z');
  assert.match(isWithinSchedule(rule, at('2026-12-07T06:00:00Z')).reason!, /^Before working hours \(paused until Monday 2026-12-07 08:00 UTC\)$/);
  assert.match(isWithinSchedule(rule, at('2026-12-04T19:00:00Z')).reason!, /^After working hours \(paused until Monday 2026-12-07 08:00 UTC\)$/);
  assert.match(isWithinSchedule({ workingHoursFrom: '22:00', workingHoursTo: '06:00' }, at('2026-12-07T12:00:00Z')).reason!,
    /^Outside overnight working hours \(paused until Monday 2026-12-07 22:00 UTC\)$/);
});

/**
 * Brute-force oracle: samples `rule` every `stepMinutes` across [from, to) and checks every blocked sample against the spec
 * (nextAvailable exists, is strictly later, is allowed, the minute before it is not allowed unless it is not after now,
 * and it is the first allowed sample when that sample lies inside the range). Window edges, midnights and DST transitions
 * of the zones and shapes used fall on multiples of 15 minutes in UTC, so a 15-minute oracle is exact.
 */
function scheduleFailures(rule: ScheduleRule, fromIso: string, toIso: string, stepMinutes = 15): string[] {
  const samples = instants(fromIso, toIso, stepMinutes);
  const results = samples.map(now => isWithinSchedule(rule, now));
  const firstAllowedAfter: Array<number | null> = new Array(samples.length).fill(null);
  let nextAllowed: number | null = null;
  for (let i = samples.length - 1; i >= 0; i--) {
    firstAllowedAfter[i] = nextAllowed;
    if (results[i].allowed) nextAllowed = samples[i].getTime();
  }
  const failures: string[] = [];
  const end = Date.parse(toIso);
  for (let i = 0; i < samples.length; i++) {
    const now = samples[i];
    const r = results[i];
    if (r.allowed) continue;
    const label = `${JSON.stringify(rule)} @ ${now.toISOString()}`;
    const next = r.nextAvailable;
    if (!next || Number.isNaN(next.getTime())) { failures.push(`${label}: no nextAvailable`); continue; }
    if (!r.reason) failures.push(`${label}: no reason`);
    if (next.getTime() <= now.getTime()) { failures.push(`${label}: nextAvailable ${next.toISOString()} is not after now`); continue; }
    if (!isWithinSchedule(rule, next).allowed) { failures.push(`${label}: nextAvailable ${next.toISOString()} is not allowed`); continue; }
    const minuteBefore = new Date(next.getTime() - MIN);
    if (minuteBefore.getTime() > now.getTime() && isWithinSchedule(rule, minuteBefore).allowed) {
      failures.push(`${label}: ${minuteBefore.toISOString()} is already allowed (nextAvailable ${next.toISOString()})`);
      continue;
    }
    const expected = firstAllowedAfter[i];
    if (expected !== null && next.getTime() !== expected) {
      failures.push(`${label}: nextAvailable ${next.toISOString()}, first allowed instant ${new Date(expected).toISOString()}`);
    } else if (expected === null && next.getTime() < end) {
      failures.push(`${label}: nextAvailable ${next.toISOString()} inside the range where no sample is allowed`);
    }
  }
  return failures;
}

/** Shapes every zone is swept with; `day` is the local date of the DST transition (a holiday on it and its neighbours). */
function commonShapes(zone: string, day: string): ScheduleRule[] {
  const prev = new Date(Date.parse(`${day}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
  return [
    { scheduleTimezone: zone, workingOnWeekends: false },
    { scheduleTimezone: zone, workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '17:00' },
    { scheduleTimezone: zone, workingDays: [1, 2, 3, 4, 5], workingHoursFrom: '22:00', workingHoursTo: '06:00' },
    { scheduleTimezone: zone, workingHoursFrom: '02:00', workingHoursTo: '03:00' },
    { scheduleTimezone: zone, workingHoursFrom: '23:00', workingHoursTo: '01:00' },
    { scheduleTimezone: zone, workingDays: [0], workingHoursFrom: '01:30', workingHoursTo: '03:30' },
    { scheduleTimezone: zone, holidayDates: [prev, day] },
    { scheduleTimezone: zone, workingDays: [0, 6], holidayDates: [day], workingHoursFrom: '08:00', workingHoursTo: '20:00' }
  ];
}

/** Sweeps one DST transition: from a day and a half before to two and a half days after its local date. */
function sweepTransition(zone: string, day: string, extra: ScheduleRule[]): string[] {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - 1.5 * DAY).toISOString();
  const to = new Date(Date.parse(`${day}T00:00:00Z`) + 2.5 * DAY).toISOString();
  return [...commonShapes(zone, day), ...extra].flatMap(rule => scheduleFailures(rule, from, to, 15));
}

const zoneTransitions: Array<{ zone: string; days: string[]; extra: ScheduleRule[] }> = [
  // Spring forward 2026-03-08 02:00 EST -> 03:00 EDT; fall back 2026-11-01 02:00 EDT -> 01:00 EST.
  { zone: 'America/New_York', days: ['2026-03-08', '2026-11-01'], extra: [
    { workingHoursFrom: '02:30', workingHoursTo: '02:45' }, { workingHoursFrom: '01:30', workingHoursTo: '01:45' },
    { workingHoursFrom: '02:15', workingHoursTo: '10:00' }, { workingHoursFrom: '01:00', workingHoursTo: '02:30' }] },
  // Spring forward 2026-03-29 03:00 EET -> 04:00 EEST; fall back 2026-10-25 04:00 EEST -> 03:00 EET.
  { zone: 'Europe/Kyiv', days: ['2026-03-29', '2026-10-25'], extra: [
    { workingHoursFrom: '03:15', workingHoursTo: '03:45' }, { workingHoursFrom: '03:30', workingHoursTo: '04:30' },
    { workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '18:00' }] },
  // 30-minute DST: 2026-10-04 02:00 -> 02:30 (+10:30 -> +11); 2026-04-05 02:00 -> 01:30.
  { zone: 'Australia/Lord_Howe', days: ['2026-10-04', '2026-04-05'], extra: [
    { workingHoursFrom: '02:00', workingHoursTo: '02:15' }, { workingHoursFrom: '01:30', workingHoursTo: '01:45' },
    { workingHoursFrom: '01:45', workingHoursTo: '02:45' }, { workingHoursFrom: '02:15', workingHoursTo: '05:00' }] },
  // Midnight skipped: 2026-09-06 00:00 -> 01:00 (-04 -> -03); fall back 2026-04-05 00:00 -> 2026-04-04 23:00.
  { zone: 'America/Santiago', days: ['2026-09-06', '2026-04-05'], extra: [
    { workingDays: [0] }, { workingHoursFrom: '00:00', workingHoursTo: '00:30' }, { workingHoursFrom: '23:15', workingHoursTo: '23:45' },
    { workingDays: [0, 6], holidayDates: ['2026-09-05'] }, { workingDays: [0], holidayDates: ['2026-04-04'] }] },
  // No DST, +05:30.
  { zone: 'Asia/Kolkata', days: ['2026-03-08'], extra: [{ workingHoursFrom: '09:30', workingHoursTo: '18:30' }] },
  // +12:45 / +13:45: 2026-09-27 02:45 -> 03:45; 2026-04-05 03:45 -> 02:45.
  { zone: 'Pacific/Chatham', days: ['2026-09-27', '2026-04-05'], extra: [
    { workingHoursFrom: '02:45', workingHoursTo: '03:45' }, { workingHoursFrom: '03:00', workingHoursTo: '03:30' },
    { workingHoursFrom: '03:30', workingHoursTo: '04:00' }] }
];

for (const { zone, days, extra } of zoneTransitions) {
  test(`JFSHD-112 schedule invariants across the DST transitions of ${zone}`, () => {
    const failures = days.flatMap(day => sweepTransition(zone, day, extra.map(rule => ({ ...rule, scheduleTimezone: zone }))));
    assert.deepEqual(failures.slice(0, 10), []);
  });
}

test('JFSHD-112 fall back: an hour repeated by the clock re-enters a window without passing its start (first allowed instant)', () => {
  // America/New_York 00:30-01:30 every day. At 05:30Z on 2026-11-01 the wall clock reads 01:30 EDT (after the window);
  // at 06:00Z it falls back to 01:00 EST, which is inside the window again. The first allowed instant is 06:00Z.
  const ny: ScheduleRule = { scheduleTimezone: 'America/New_York', workingHoursFrom: '00:30', workingHoursTo: '01:30' };
  assert.equal(isWithinSchedule(ny, at('2026-11-01T05:30:00Z')).allowed, false);
  assert.equal(isWithinSchedule(ny, at('2026-11-01T06:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(ny, at('2026-11-01T05:30:00Z')).nextAvailable?.toISOString(), '2026-11-01T06:00:00.000Z');
  // Europe/Kyiv 02:30-03:30: at 00:30Z on 2026-10-25 it is 03:30 EEST (after); at 01:00Z it reads 03:00 EET (inside).
  const kyiv: ScheduleRule = { scheduleTimezone: 'Europe/Kyiv', workingHoursFrom: '02:30', workingHoursTo: '03:30' };
  assert.equal(isWithinSchedule(kyiv, at('2026-10-25T01:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(kyiv, at('2026-10-25T00:30:00Z')).nextAvailable?.toISOString(), '2026-10-25T01:00:00.000Z');
  // Pacific/Chatham 02:00-03:00: at 13:15Z on 2026-04-04 it is 03:00 +13:45 (after); at 14:00Z it reads 02:45 +12:45.
  const chatham: ScheduleRule = { scheduleTimezone: 'Pacific/Chatham', workingHoursFrom: '02:00', workingHoursTo: '03:00' };
  assert.equal(isWithinSchedule(chatham, at('2026-04-04T14:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(chatham, at('2026-04-04T13:15:00Z')).nextAvailable?.toISOString(), '2026-04-04T14:00:00.000Z');
});

test('JFSHD-112 spring forward: a window start inside the skipped hour moves to the end of the gap', () => {
  // 2026-03-08 New York: 02:00 EST jumps to 03:00 EDT (07:00Z). A window from 02:30 starts at the end of the gap.
  const rule: ScheduleRule = { scheduleTimezone: 'America/New_York', workingHoursFrom: '02:30', workingHoursTo: '10:00' };
  const before = isWithinSchedule(rule, at('2026-03-08T06:30:00Z')); // 01:30 EST
  assert.equal(before.allowed, false);
  assert.equal(before.nextAvailable?.toISOString(), '2026-03-08T07:00:00.000Z');
  assert.match(before.reason!, /^Before working hours \(paused until Sunday 2026-03-08 03:00 America\/New_York\)$/);
  assert.equal(isWithinSchedule(rule, at('2026-03-08T07:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(rule, at('2026-03-08T06:59:00Z')).allowed, false);
  // The next day the window starts at 02:30 EDT again.
  assert.equal(isWithinSchedule(rule, at('2026-03-08T15:00:00Z')).nextAvailable?.toISOString(), '2026-03-09T06:30:00.000Z');
});

test('JFSHD-112 spring forward: a window entirely inside the skipped hour waits for the next day', () => {
  const rule: ScheduleRule = { scheduleTimezone: 'America/New_York', workingHoursFrom: '02:30', workingHoursTo: '02:45' };
  for (const iso of ['2026-03-08T06:00:00Z', '2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-03-08T07:30:00Z']) {
    const result = isWithinSchedule(rule, at(iso));
    assert.equal(result.allowed, false, iso);
    assert.equal(result.nextAvailable?.toISOString(), '2026-03-09T06:30:00.000Z', iso); // Monday 02:30 EDT
  }
  // The day before, the window still exists at 02:30 EST.
  assert.equal(isWithinSchedule(rule, at('2026-03-07T03:00:00Z')).nextAvailable?.toISOString(), '2026-03-07T07:30:00.000Z');
});

test('JFSHD-112 fall back: a window in the repeated hour opens at both occurrences', () => {
  // 2026-11-01 New York: 01:00-02:00 happens twice, at 05:00Z (EDT) and 06:00Z (EST).
  const rule: ScheduleRule = { scheduleTimezone: 'America/New_York', workingHoursFrom: '01:30', workingHoursTo: '01:45' };
  assert.equal(isWithinSchedule(rule, at('2026-11-01T05:00:00Z')).nextAvailable?.toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(isWithinSchedule(rule, at('2026-11-01T05:35:00Z')).allowed, true);
  const between = isWithinSchedule(rule, at('2026-11-01T05:50:00Z')); // 01:50 EDT
  assert.equal(between.allowed, false);
  assert.equal(between.nextAvailable?.toISOString(), '2026-11-01T06:30:00.000Z'); // 01:30 EST
  assert.equal(isWithinSchedule(rule, at('2026-11-01T06:40:00Z')).allowed, true);
  assert.equal(isWithinSchedule(rule, at('2026-11-01T06:45:00Z')).nextAvailable?.toISOString(), '2026-11-02T06:30:00.000Z');
});

test('JFSHD-112 Europe/Kyiv 09:00-18:00 across the 2026-03-29 offset change (+02:00 -> +03:00)', () => {
  const rule: ScheduleRule = { scheduleTimezone: 'Europe/Kyiv', workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '18:00' };
  // Friday 2026-03-27 (EET): the window starts at 07:00Z and ends at 16:00Z.
  assert.equal(isWithinSchedule(rule, at('2026-03-27T06:00:00Z')).nextAvailable?.toISOString(), '2026-03-27T07:00:00.000Z');
  assert.equal(isWithinSchedule(rule, at('2026-03-27T07:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(rule, at('2026-03-27T15:59:00Z')).allowed, true);
  const friday = isWithinSchedule(rule, at('2026-03-27T16:00:00Z'));
  assert.equal(friday.allowed, false);
  // Monday 2026-03-30 (EEST): 09:00 local is 06:00Z.
  assert.equal(friday.nextAvailable?.toISOString(), '2026-03-30T06:00:00.000Z');
  assert.equal(friday.reason, 'After working hours (paused until Monday 2026-03-30 09:00 Europe/Kyiv)');
  const sunday = isWithinSchedule(rule, at('2026-03-29T12:00:00Z'));
  assert.equal(sunday.reason, 'Weekend execution disabled (paused until Monday 2026-03-30 09:00 Europe/Kyiv)');
  assert.equal(isWithinSchedule(rule, at('2026-03-30T05:59:00Z')).allowed, false);
  assert.equal(isWithinSchedule(rule, at('2026-03-30T14:59:00Z')).allowed, true);
  assert.equal(isWithinSchedule(rule, at('2026-03-30T15:00:00Z')).allowed, false);
  // The same rule in UTC would have been inside its window at 07:30Z on Monday... and is not here (10:30 local is).
  assert.equal(isWithinSchedule(rule, at('2026-03-30T07:30:00Z')).allowed, true);
  assert.equal(isWithinSchedule({ ...rule, scheduleTimezone: undefined }, at('2026-03-30T07:30:00Z')).allowed, false);
});

test('JFSHD-112 America/Santiago: the skipped local midnight of Sunday 2026-09-06 starts the day at 01:00', () => {
  // Saturday 23:59 -04 (03:59Z) is followed by Sunday 01:00 -03 (04:00Z).
  const sundayOnly: ScheduleRule = { scheduleTimezone: 'America/Santiago', workingDays: [0] };
  const saturday = isWithinSchedule(sundayOnly, at('2026-09-05T12:00:00Z'));
  assert.equal(saturday.allowed, false);
  assert.equal(saturday.nextAvailable?.toISOString(), '2026-09-06T04:00:00.000Z');
  assert.equal(saturday.reason, 'Not a working day (Saturday) (paused until Sunday 2026-09-06 01:00 America/Santiago)');
  assert.equal(isWithinSchedule(sundayOnly, at('2026-09-06T03:59:00Z')).allowed, false);
  assert.equal(isWithinSchedule(sundayOnly, at('2026-09-06T04:00:00Z')).allowed, true);
  // A window that lies entirely in the skipped hour opens the next day at 00:00 -03.
  const midnight: ScheduleRule = { scheduleTimezone: 'America/Santiago', workingHoursFrom: '00:00', workingHoursTo: '00:30' };
  assert.equal(isWithinSchedule(midnight, at('2026-09-06T03:00:00Z')).nextAvailable?.toISOString(), '2026-09-07T03:00:00.000Z');
});

test('JFSHD-112 DST deferrals are always positive and never loop', () => {
  // Re-checking at nextAvailable, as the queue does, must be allowed immediately; a chain of deferrals moves strictly forward.
  const rules: ScheduleRule[] = [
    { scheduleTimezone: 'America/New_York', workingHoursFrom: '02:30', workingHoursTo: '02:45' },
    { scheduleTimezone: 'America/Santiago', workingHoursFrom: '00:00', workingHoursTo: '00:30', workingDays: [0] },
    { scheduleTimezone: 'Australia/Lord_Howe', workingHoursFrom: '02:00', workingHoursTo: '02:20', workingDays: [0] }
  ];
  for (const rule of rules) {
    let now = at('2026-03-01T00:00:00Z');
    for (let hop = 0; hop < 30; hop++) {
      const result = isWithinSchedule(rule, now);
      if (result.allowed) { now = new Date(now.getTime() + 61 * MIN); continue; }
      assert.ok(result.nextAvailable && result.nextAvailable.getTime() > now.getTime(), `${JSON.stringify(rule)} @ ${now.toISOString()}`);
      assert.ok(result.nextAvailable.getTime() - now.getTime() <= 8 * DAY, `${JSON.stringify(rule)} @ ${now.toISOString()}`);
      assert.equal(isWithinSchedule(rule, result.nextAvailable).allowed, true);
      now = result.nextAvailable;
    }
  }
});

test('JFSHD-112 workingDays: a Friday/Saturday weekend (Asia/Jerusalem)', () => {
  const rule: ScheduleRule = { scheduleTimezone: 'Asia/Jerusalem', workingDays: [0, 1, 2, 3, 4] };
  const friday = isWithinSchedule(rule, at('2026-12-04T10:00:00Z')); // Friday 12:00 +02
  assert.equal(friday.allowed, false);
  assert.equal(friday.reason, 'Not a working day (Friday) (paused until Sunday 2026-12-06 00:00 Asia/Jerusalem)');
  assert.equal(friday.nextAvailable?.toISOString(), '2026-12-05T22:00:00.000Z');
  assert.match(isWithinSchedule(rule, at('2026-12-05T10:00:00Z')).reason!, /^Not a working day \(Saturday\) /);
  assert.equal(isWithinSchedule(rule, at('2026-12-06T08:00:00Z')).allowed, true); // Sunday
  // Saturday 22:30Z is already Sunday 00:30 in Jerusalem, and Thursday 22:30Z is already Friday.
  assert.equal(isWithinSchedule(rule, at('2026-12-05T22:30:00Z')).allowed, true);
  assert.equal(isWithinSchedule(rule, at('2026-12-03T22:30:00Z')).allowed, false);
  // Asia/Riyadh with working hours: Thursday after hours waits for Sunday 08:00 +03 (05:00Z).
  const riyadh: ScheduleRule = { scheduleTimezone: 'Asia/Riyadh', workingDays: [4, 3, 2, 1, 0], workingHoursFrom: '08:00', workingHoursTo: '16:00' };
  const thursday = isWithinSchedule(riyadh, at('2026-12-03T14:00:00Z'));
  assert.equal(thursday.reason, 'After working hours (paused until Sunday 2026-12-06 08:00 Asia/Riyadh)');
  assert.equal(thursday.nextAvailable?.toISOString(), '2026-12-06T05:00:00.000Z');
});

test('JFSHD-112 workingDays overrides workingOnWeekends both ways; empty or invalid lists fall back to it', () => {
  const saturday = at('2026-12-05T12:00:00Z');
  const monday = at('2026-12-07T12:00:00Z');
  assert.equal(isWithinSchedule({ workingOnWeekends: false, workingDays: [6] }, saturday).allowed, true);
  assert.equal(isWithinSchedule({ workingOnWeekends: false, workingDays: [6] }, monday).allowed, false);
  assert.equal(isWithinSchedule({ workingOnWeekends: true, workingDays: [1] }, saturday).allowed, false);
  assert.equal(isWithinSchedule({ workingOnWeekends: true, workingDays: [1] }, monday).allowed, true);
  assert.equal(isWithinSchedule({ workingDays: [1, 2, 3, 4, 5] }, saturday).allowed, false);

  assert.deepEqual(effectiveWorkingDays({ workingOnWeekends: false }), [1, 2, 3, 4, 5]);
  assert.deepEqual(effectiveWorkingDays({}), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(effectiveWorkingDays({ workingOnWeekends: true }), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(effectiveWorkingDays({ workingOnWeekends: false, workingDays: [] }), [1, 2, 3, 4, 5]);
  assert.deepEqual(effectiveWorkingDays({ workingOnWeekends: false, workingDays: [7, -1, 1.5, NaN] }), [1, 2, 3, 4, 5]);
  assert.deepEqual(effectiveWorkingDays({ workingOnWeekends: true, workingDays: [9] }), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(effectiveWorkingDays({ workingDays: [5, 5, 3, 9] }), [3, 5]);

  // An empty list behaves exactly like no list (including the legacy weekend wording).
  assert.deepEqual(isWithinSchedule({ workingOnWeekends: false, workingDays: [] }, saturday), isWithinSchedule({ workingOnWeekends: false }, saturday));
  assert.equal(isWithinSchedule({ workingOnWeekends: false, workingDays: [7, -1] }, saturday).allowed, false);
  assert.equal(isWithinSchedule({ workingOnWeekends: false, workingDays: [7, -1] }, monday).allowed, true);
});

test('JFSHD-112 holidayDates are local dates in the rule time zone', () => {
  const auckland: ScheduleRule = { scheduleTimezone: 'Pacific/Auckland', holidayDates: ['2026-12-25'] };
  // 2026-12-24T12:00Z is Friday 2026-12-25 01:00 in Auckland (+13).
  const christmas = isWithinSchedule(auckland, at('2026-12-24T12:00:00Z'));
  assert.equal(christmas.allowed, false);
  assert.equal(christmas.reason, 'Holiday 2026-12-25 (paused until Saturday 2026-12-26 00:00 Pacific/Auckland)');
  assert.equal(christmas.nextAvailable?.toISOString(), '2026-12-25T11:00:00.000Z');
  assert.equal(isWithinSchedule(auckland, at('2026-12-24T10:59:00Z')).allowed, true); // 2026-12-24 23:59 local
  assert.equal(isWithinSchedule(auckland, at('2026-12-25T12:00:00Z')).allowed, true); // UTC date 25th, local 26th
  // The same date in UTC is the UTC day.
  const utc: ScheduleRule = { holidayDates: ['2026-12-25'] };
  assert.equal(isWithinSchedule(utc, at('2026-12-24T12:00:00Z')).allowed, true);
  assert.equal(isWithinSchedule(utc, at('2026-12-25T12:00:00Z')).allowed, false);
  assert.equal(isWithinSchedule(utc, at('2026-12-25T12:00:00Z')).nextAvailable?.toISOString(), '2026-12-26T00:00:00.000Z');
});

test('JFSHD-112 consecutive holidays and a weekend are skipped to the next working window', () => {
  const rule: ScheduleRule = { workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '17:00',
    holidayDates: ['2026-12-24', '2026-12-25', '2026-12-28'] }; // Thursday, Friday and the following Monday
  const wednesday = isWithinSchedule(rule, at('2026-12-23T18:00:00Z'));
  assert.equal(wednesday.reason, 'After working hours (paused until Tuesday 2026-12-29 09:00 UTC)');
  assert.equal(wednesday.nextAvailable?.toISOString(), '2026-12-29T09:00:00.000Z');
  const holiday = isWithinSchedule(rule, at('2026-12-24T10:00:00Z'));
  assert.equal(holiday.reason, 'Holiday 2026-12-24 (paused until Tuesday 2026-12-29 09:00 UTC)');
  // A holiday on a non-working day reports the holiday.
  assert.match(isWithinSchedule({ ...rule, holidayDates: ['2026-12-26'] }, at('2026-12-26T10:00:00Z')).reason!, /^Holiday 2026-12-26 /);
  // Invalid entries are ignored.
  assert.equal(isWithinSchedule({ holidayDates: ['2026-02-30', 'tomorrow', '2026-12-5'] }, at('2026-12-05T10:00:00Z')).allowed, true);
});

test('JFSHD-112 a full year of holidays still finds the next window quickly', () => {
  const dates: string[] = [];
  for (let t = Date.parse('2027-01-01T00:00:00Z'); dates.length < MAX_HOLIDAY_DATES; t += DAY) dates.push(new Date(t).toISOString().slice(0, 10));
  assert.equal(dates.at(-1), '2028-01-01');
  for (const zone of [undefined, 'Europe/Kyiv']) {
    const rule: ScheduleRule = { scheduleTimezone: zone, workingOnWeekends: false, workingHoursFrom: '09:00', workingHoursTo: '17:00', holidayDates: dates };
    const started = performance.now();
    const result = isWithinSchedule(rule, at('2026-12-31T18:00:00Z'));
    const elapsed = performance.now() - started;
    assert.equal(result.allowed, false);
    // 2028-01-01 is a Saturday: the first working day is Monday 2028-01-03.
    assert.equal(result.nextAvailable?.toISOString(), zone ? '2028-01-03T07:00:00.000Z' : '2028-01-03T09:00:00.000Z');
    assert.ok(elapsed < 200, `${zone ?? 'UTC'}: ${elapsed} ms`);
  }
  // Wednesday only, with a holiday on each of the next 52 Wednesdays: the 53rd Wednesday is found.
  const wednesdays: string[] = [];
  for (let t = Date.parse('2027-01-06T00:00:00Z'); wednesdays.length < 52; t += 7 * DAY) wednesdays.push(new Date(t).toISOString().slice(0, 10));
  const result = isWithinSchedule({ workingDays: [3], holidayDates: wednesdays }, at('2027-01-01T00:00:00Z'));
  assert.equal(result.nextAvailable?.toISOString(), '2028-01-05T00:00:00.000Z');
});

test('JFSHD-112 an unknown stored time zone behaves as UTC and never throws', () => {
  for (const scheduleTimezone of ['Bogus/Zone', '+02:00', '', '   ', 'UTC+2']) {
    const rule = { scheduleTimezone, workingOnWeekends: false, workingHoursFrom: '08:00', workingHoursTo: '18:00' } as ScheduleRule;
    assert.equal(effectiveTimeZone(rule), 'UTC', scheduleTimezone);
    for (const iso of ['2026-12-05T12:00:00Z', '2026-12-07T07:00:00Z', '2026-12-07T12:00:00Z', '2026-12-07T19:00:00Z']) {
      const { scheduleTimezone: _z, ...utc } = rule;
      assert.deepEqual(isWithinSchedule(rule, at(iso)), isWithinSchedule(utc, at(iso)), `${scheduleTimezone} @ ${iso}`);
    }
  }
  assert.equal(effectiveTimeZone({ scheduleTimezone: 123 } as unknown as ScheduleRule), 'UTC');
  assert.equal(effectiveTimeZone({ scheduleTimezone: ' Europe/Kyiv ' }), 'Europe/Kyiv');
});

test('JFSHD-112 isValidTimeZone accepts IANA names only; isValidDateKey accepts real YYYY-MM-DD dates only', () => {
  for (const zone of ['UTC', 'Europe/Kyiv', 'Europe/Kiev', 'America/New_York', 'America/Argentina/Buenos_Aires', 'Etc/GMT+3', 'Asia/Kolkata']) {
    assert.equal(isValidTimeZone(zone), true, zone);
  }
  for (const zone of ['', ' ', '+02:00', '-0500', 'UTC+2', 'Not/AZone', 'Bogus/Zone', ' Europe/Kyiv', 'Europe/', '../etc/passwd', null, undefined, 3]) {
    assert.equal(isValidTimeZone(zone), false, String(zone));
  }
  for (const date of ['2026-12-25', '2028-02-29', '2026-01-01']) assert.equal(isValidDateKey(date), true, date);
  for (const date of ['2026-02-30', '2027-02-29', '2026-2-3', '2026-13-01', '2026-00-10', '26-12-25', '2026-12-25T00:00', '', null, 20261225]) {
    assert.equal(isValidDateKey(date), false, String(date));
  }
});

function scheduleRule(overrides: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule-zone', name: 'Zone', enabled: true, jiraProjectKey: 'TEST', jiraIssueType: 'Bug', direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: true, userMappings: [] },
    issueLinking: { syncRemoteLinks: true }, subtaskSync: { enabled: false }, fieldMappings: [], syncComments: true,
    syncAttachments: true, syncInternalNotes: true, syncInlineImages: true,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides
  };
}

test('JFSHD-112 Database round-trips scheduleTimezone, workingDays and holidayDates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-sched-zone-'));
  const file = path.join(dir, 'sync.db');
  let db = new AppDatabase(file);
  try {
    db.saveIntegration(scheduleRule({ scheduleTimezone: 'Europe/Kyiv', workingDays: [0, 1, 2, 3, 4], holidayDates: ['2026-12-25', '2027-01-01'] }));
    db.saveIntegration(scheduleRule({ id: 'plain', name: 'Plain' }));
    db.saveIntegration(scheduleRule({ id: 'empty', name: 'Empty', scheduleTimezone: '', workingDays: [], holidayDates: [] }));
    db.close();
    db = new AppDatabase(file); // reopen: the columns exist and are read back after a restart
    const loaded = db.getIntegration('rule-zone')!;
    assert.equal(loaded.scheduleTimezone, 'Europe/Kyiv');
    assert.deepEqual(loaded.workingDays, [0, 1, 2, 3, 4]);
    assert.deepEqual(loaded.holidayDates, ['2026-12-25', '2027-01-01']);
    for (const id of ['plain', 'empty']) {
      const rule = db.getIntegration(id)!;
      assert.equal(rule.scheduleTimezone, undefined, id);
      assert.equal(rule.workingDays, undefined, id);
      assert.equal(rule.holidayDates, undefined, id);
    }
    // Removing the settings clears them.
    db.saveIntegration({ ...loaded, scheduleTimezone: undefined, workingDays: undefined, holidayDates: undefined });
    const cleared = db.getIntegration('rule-zone')!;
    assert.equal(cleared.scheduleTimezone, undefined);
    assert.equal(cleared.workingDays, undefined);
    assert.equal(cleared.holidayDates, undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JFSHD-112 QueueWorker postpones a time-zone deferral on the spring-forward day to a future run without using an attempt', async t => {
  // Sunday 2026-03-08 06:30Z is 01:30 EST in New York; the rule's window starts at 02:30, which that day does not exist,
  // so the job waits for the end of the gap (03:00 EDT = 07:00Z).
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-08T06:30:00Z') });
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(scheduleRule({ id: 'ny', scheduleTimezone: 'America/New_York', workingHoursFrom: '02:30', workingHoursTo: '10:00' }));
    db.pushQueueJob({ id: 'job-ny', type: 'POLL_SYNC', payload: { direction: 'JIRA_TO_FRESH', jiraKey: 'TEST-1', integrationId: 'ny' },
      maxAttempts: 5, scheduledAt: '2026-03-08T06:00:00.000Z' });
    let runs = 0;
    const syncEngine = {
      getClients: () => ({}),
      handleJiraEvent: async () => { runs++; assertWithinSchedule(db.getIntegration('ny')!, 'POLLING'); }
    };
    const worker = new QueueWorker(db, syncEngine as unknown as SyncEngine, { sendFailureAlert: async () => {} } as unknown as AlertService);
    assert.equal(await (worker as any).processNext(), false);
    const deferred = db.getQueueJob('job-ny')!;
    assert.equal(deferred.status, 'PENDING');
    assert.equal(deferred.attempts, 0);
    assert.equal(deferred.scheduledAt, '2026-03-08T07:00:00.000Z');
    assert.ok(Date.parse(deferred.scheduledAt) > Date.now());
    const stored = (db as any).db.prepare("SELECT last_error, deferral_reason, scheduled_by, deferred_at FROM queue_jobs WHERE id = 'job-ny'").get();
    assert.equal(stored.deferral_reason, 'Before working hours (paused until Sunday 2026-03-08 03:00 America/New_York)');
    assert.equal(stored.scheduled_by, 'SCHEDULE');
    assert.equal(stored.deferred_at, '2026-03-08T06:30:00.000Z');
    assert.equal(stored.last_error, null, 'a deferral is not an error');
    assert.equal(deferred.lastError, null);
    // Not due before the gap ends.
    t.mock.timers.setTime(Date.parse('2026-03-08T06:59:00Z'));
    assert.equal(await (worker as any).processNext(), false);
    assert.equal(runs, 1);
    // At the end of the gap the job runs and completes.
    t.mock.timers.setTime(Date.parse('2026-03-08T07:00:00Z'));
    assert.equal(await (worker as any).processNext(), true);
    assert.equal(runs, 2);
    assert.equal(db.getQueueJob('job-ny')!.status, 'COMPLETED');
    assert.equal(db.getQueueJob('job-ny')!.attempts, 1);
  } finally { db.close(); }
});

test('JFSHD-112 manual and migration runs bypass a time-zone schedule', () => {
  const rule = scheduleRule({ scheduleTimezone: 'Asia/Tokyo', workingDays: [3], holidayDates: ['2026-12-09'] });
  for (const source of ['MANUAL', 'MIGRATION']) assert.doesNotThrow(() => assertWithinSchedule(rule, source));
});

const API_TOKEN = 'schedule-management-token';
const adminHeaders = { authorization: `Bearer ${API_TOKEN}` };

async function scheduleApi() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = API_TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: {} as AlertService, syncEngine: {} as SyncEngine });
  await app.ready();
  const save = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/integrations', headers: adminHeaders,
    payload: { name: 'Zone rule', enabled: false, jiraProjectKey: 'ZN', jiraIssueType: 'Task', ...payload } });
  return {
    app, db, save,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
}

test('JFSHD-112 POST /api/integrations validates and normalizes the schedule settings', async () => {
  const f = await scheduleApi();
  try {
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ scheduleTimezone: 'Mars/Olympus_Mons' }, 'scheduleTimezone'],
      [{ scheduleTimezone: '+02:00' }, 'scheduleTimezone'],
      [{ scheduleTimezone: 5 }, 'scheduleTimezone'],
      [{ workingDays: [] }, 'workingDays'],
      [{ workingDays: [7] }, 'workingDays.0'],
      [{ workingDays: [-1] }, 'workingDays.0'],
      [{ workingDays: [1.5] }, 'workingDays.0'],
      [{ workingDays: ['1'] }, 'workingDays.0'],
      [{ workingDays: 'mon' }, 'workingDays'],
      [{ holidayDates: ['2026-02-30'] }, 'holidayDates.0'],
      [{ holidayDates: ['2026-12-25', '25.12.2026'] }, 'holidayDates.1'],
      [{ holidayDates: Array.from({ length: MAX_HOLIDAY_DATES + 1 }, (_, i) => new Date(Date.parse('2027-01-01T00:00:00Z') + i * DAY).toISOString().slice(0, 10)) }, 'holidayDates']
    ];
    for (const [payload, field] of invalid) {
      const res = await f.save(payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
      assert.ok(res.json().details.fields[field], `${JSON.stringify(payload).slice(0, 80)}: ${res.body.slice(0, 300)}`);
    }
    assert.equal(f.db.getAllIntegrations().length, 0);

    const year = Array.from({ length: MAX_HOLIDAY_DATES }, (_, i) => new Date(Date.parse('2027-01-01T00:00:00Z') + i * DAY).toISOString().slice(0, 10));
    const fullYear = await f.save({ holidayDates: year });
    assert.equal(fullYear.statusCode, 200, fullYear.body);

    const res = await f.save({ scheduleTimezone: ' America/New_York ', workingDays: [5, 1, 1, 3, 0], holidayDates: ['2026-12-25', '2026-01-01', '2026-12-25'] });
    assert.equal(res.statusCode, 200, res.body);
    const { integration } = res.json();
    assert.equal(integration.scheduleTimezone, 'America/New_York');
    assert.deepEqual(integration.workingDays, [0, 1, 3, 5]);
    assert.deepEqual(integration.holidayDates, ['2026-01-01', '2026-12-25']);
    const stored = f.db.getIntegration(integration.id)!;
    assert.equal(stored.scheduleTimezone, 'America/New_York');
    assert.deepEqual(stored.workingDays, [0, 1, 3, 5]);
    assert.deepEqual(stored.holidayDates, ['2026-01-01', '2026-12-25']);
    for (const zone of ['UTC', 'Europe/Kyiv', 'Europe/Kiev']) assert.equal((await f.save({ scheduleTimezone: zone })).json().integration.scheduleTimezone, zone);
    // A name that differs from the runtime's only in letter case is stored in the runtime's case.
    for (const [typed, stored] of [['utc', 'UTC'], ['america/new_york', 'America/New_York'], ['europe/kiev', 'Europe/Kiev']]) {
      assert.equal((await f.save({ scheduleTimezone: typed })).json().integration.scheduleTimezone, stored, typed);
    }
    // Repeated days do not count against the seven days of a week.
    const repeated = await f.save({ workingDays: [1, 1, 2, 2, 3, 3, 4, 4, 5] });
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.deepEqual(repeated.json().integration.workingDays, [1, 2, 3, 4, 5]);
  } finally { await f.close(); }
});

test('JFSHD-112 POST /api/integrations keeps absent schedule settings and removes them with null, "" or []', async () => {
  const f = await scheduleApi();
  try {
    const created = await f.save({ scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 2], holidayDates: ['2026-12-25'] });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().integration.id;
    const read = () => f.db.getIntegration(id)!;

    // Absent keeps the stored values (an unrelated change).
    assert.equal((await f.save({ id, name: 'Renamed' })).statusCode, 200);
    assert.equal(read().name, 'Renamed');
    assert.equal(read().scheduleTimezone, 'Europe/Kyiv');
    assert.deepEqual(read().workingDays, [1, 2]);
    assert.deepEqual(read().holidayDates, ['2026-12-25']);

    // An invalid update is refused and changes nothing.
    assert.equal((await f.save({ id, scheduleTimezone: 'Nowhere/Land' })).statusCode, 400);
    assert.equal(read().scheduleTimezone, 'Europe/Kyiv');

    assert.equal((await f.save({ id, scheduleTimezone: null })).statusCode, 200);
    assert.equal(read().scheduleTimezone, undefined);
    assert.deepEqual(read().workingDays, [1, 2]);

    assert.equal((await f.save({ id, scheduleTimezone: 'Asia/Tokyo' })).statusCode, 200);
    assert.equal(read().scheduleTimezone, 'Asia/Tokyo');
    const cleared = await f.save({ id, scheduleTimezone: '' });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(read().scheduleTimezone, undefined);

    assert.equal((await f.save({ id, workingDays: null })).statusCode, 200);
    assert.equal(read().workingDays, undefined);
    assert.deepEqual(read().holidayDates, ['2026-12-25']);

    assert.equal((await f.save({ id, holidayDates: [] })).statusCode, 200);
    assert.equal(read().holidayDates, undefined);
    assert.equal((await f.save({ id, holidayDates: ['2027-01-01'] })).statusCode, 200);
    assert.equal((await f.save({ id, holidayDates: null })).statusCode, 200);
    assert.equal(read().holidayDates, undefined);
  } finally { await f.close(); }
});

test('JFSHD-112 the rule preview draft validates the schedule settings like a save', async () => {
  const f = await scheduleApi();
  try {
    const res = await f.app.inject({ method: 'POST', url: '/api/integrations/preview-draft', headers: adminHeaders,
      payload: { jiraKey: 'ZN-1', rule: { name: 'Draft', jiraProjectKey: 'ZN', jiraIssueType: 'Task', scheduleTimezone: 'Bogus/Zone' } } });
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().details.fields['rule.scheduleTimezone'], res.body);
  } finally { await f.close(); }
});

test('startOfLocalDay is local midnight, also when daylight saving time moves or skips it (JFSHD-206)', () => {
  const start = (day: string, zone: string) => startOfLocalDay(day, zone).toISOString();
  assert.equal(start('2026-12-20', 'UTC'), '2026-12-20T00:00:00.000Z');
  assert.equal(start('2026-12-20', 'Europe/Copenhagen'), '2026-12-19T23:00:00.000Z');
  assert.equal(start('2026-07-01', 'Europe/Copenhagen'), '2026-06-30T22:00:00.000Z');
  assert.equal(start('2026-12-17', 'America/New_York'), '2026-12-17T05:00:00.000Z');
  // The day of a clock change starts before the change.
  assert.equal(start('2026-03-29', 'Europe/Copenhagen'), '2026-03-28T23:00:00.000Z');
  // Cairo skips midnight on 2026-04-24: the day starts at 01:00 local time.
  assert.equal(start('2026-04-24', 'Africa/Cairo'), '2026-04-23T22:00:00.000Z');
});

// --- JFSHD-186: local times of a planned maintenance window ---

const readings = (value: string, zone: string) => localInstants(value, zone)?.map(({ at, offset }) => [at.toISOString(), offset]) ?? null;

test('JFSHD-186 localInstants: one instant normally, two in the repeated hour, none in the skipped one', () => {
  assert.deepEqual(readings('2027-01-15T09:30', 'Europe/Kyiv'), [['2027-01-15T07:30:00.000Z', '+02:00']]);
  // The clock goes from 03:00 to 04:00 on 2027-03-28.
  assert.deepEqual(readings('2027-03-28T02:59', 'Europe/Kyiv'), [['2027-03-28T00:59:00.000Z', '+02:00']]);
  assert.deepEqual(readings('2027-03-28T03:00', 'Europe/Kyiv'), []);
  assert.deepEqual(readings('2027-03-28T03:30', 'Europe/Kyiv'), []);
  assert.deepEqual(readings('2027-03-28T04:00', 'Europe/Kyiv'), [['2027-03-28T01:00:00.000Z', '+03:00']]);
  // It goes back from 04:00 to 03:00 on 2027-10-31; the earlier reading comes first.
  assert.deepEqual(readings('2027-10-31T03:00', 'Europe/Kyiv'), [['2027-10-31T00:00:00.000Z', '+03:00'], ['2027-10-31T01:00:00.000Z', '+02:00']]);
  assert.deepEqual(readings('2027-10-31T03:30', 'Europe/Kyiv'), [['2027-10-31T00:30:00.000Z', '+03:00'], ['2027-10-31T01:30:00.000Z', '+02:00']]);
  assert.deepEqual(readings('2027-10-31T04:00', 'Europe/Kyiv'), [['2027-10-31T02:00:00.000Z', '+02:00']]);
  // Lord Howe changes by half an hour (02:00 -> 01:30 on 2027-04-04).
  assert.deepEqual(readings('2027-04-04T01:45', 'Australia/Lord_Howe'), [['2027-04-03T14:45:00.000Z', '+11:00'], ['2027-04-03T15:15:00.000Z', '+10:30']]);
});

test('JFSHD-186 localInstants and utcOffset: impossible texts, UTC and offsets of 30 and 45 minutes', () => {
  for (const value of ['2027-02-29T10:00', '2027-02-30T10:00', '2027-13-01T10:00', '2027-01-15T24:00', '2027-01-15T10:60',
    '2027-01-15 10:00', '2027-01-15T10:00:00', '2027-01-15T10:00Z', '']) {
    assert.equal(localInstants(value, 'UTC'), null, value);
  }
  assert.deepEqual(readings('2028-02-29T10:00', 'UTC'), [['2028-02-29T10:00:00.000Z', '+00:00']]);
  assert.deepEqual(readings('2027-01-15T10:00', 'Asia/Kolkata'), [['2027-01-15T04:30:00.000Z', '+05:30']]);
  assert.deepEqual(readings('2027-01-15T10:00', 'Asia/Kathmandu'), [['2027-01-15T04:15:00.000Z', '+05:45']]);
  assert.deepEqual(readings('2027-01-15T10:00', 'America/St_Johns'), [['2027-01-15T13:30:00.000Z', '-03:30']]);
  const summer = new Date('2027-07-01T00:00:00Z');
  assert.deepEqual(['UTC', 'Europe/Kyiv', 'America/St_Johns', 'Asia/Kathmandu', 'America/Santiago'].map(zone => utcOffset(summer, zone)),
    ['+00:00', '+03:00', '-02:30', '+05:45', '-04:00']);
});
