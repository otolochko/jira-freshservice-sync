import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { tracePurgeConfig, traceRetention } from '../db/retention.js';

const ENV = ['TRACE_RETENTION_HOURS', 'TRACE_FAILED_RETENTION_DAYS', 'TRACE_MAX_MB'] as const;

/** Runs `fn` with exactly the given trace retention variables set and restores the prior values. */
function withEnv<T>(values: Partial<Record<typeof ENV[number], string>>, fn: () => T): T {
  const prior = ENV.map(name => [name, process.env[name]] as const);
  for (const name of ENV) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try { return fn(); } finally {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function withDb<T>(fn: (db: AppDatabase) => T): T {
  const db = new AppDatabase(':memory:');
  try { return fn(db); } finally { db.close(); }
}

test('trace retention defaults to 24 hours, 7 days and 1024 MB', () => withEnv({}, () => withDb(db => {
  assert.deepEqual(traceRetention(db), {
    traceHours: 24, failedTraceDays: 7, maxMb: 1024,
    sources: { traceHours: 'default', failedTraceDays: 'default', maxMb: 'default' }
  });
  assert.deepEqual(tracePurgeConfig(db), { traceHours: 24, failedTraceDays: 7, maxMb: 1024 });
})));

test('the environment applies per value when no setting is stored', () => withEnv({ TRACE_RETENTION_HOURS: '48', TRACE_MAX_MB: ' 2048 ' }, () => withDb(db => {
  assert.deepEqual(traceRetention(db), {
    traceHours: 48, failedTraceDays: 7, maxMb: 2048,
    sources: { traceHours: 'environment', failedTraceDays: 'default', maxMb: 'environment' }
  });
})));

test('a stored setting wins over the environment, value by value', () => withEnv({ TRACE_RETENTION_HOURS: '48', TRACE_FAILED_RETENTION_DAYS: '3', TRACE_MAX_MB: '500' }, () => withDb(db => {
  db.setSetting('trace_retention', { traceHours: 12, maxMb: 100 });
  assert.deepEqual(traceRetention(db), {
    traceHours: 12, failedTraceDays: 3, maxMb: 100,
    sources: { traceHours: 'settings', failedTraceDays: 'environment', maxMb: 'settings' }
  });
  assert.deepEqual(tracePurgeConfig(db), { traceHours: 12, failedTraceDays: 3, maxMb: 100 });
})));

test('the range limits are inclusive', () => withEnv({}, () => withDb(db => {
  db.setSetting('trace_retention', { traceHours: 168, failedTraceDays: 30, maxMb: 102400 });
  assert.deepEqual(tracePurgeConfig(db), { traceHours: 168, failedTraceDays: 30, maxMb: 102400 });
  db.setSetting('trace_retention', { traceHours: 1, failedTraceDays: 1, maxMb: 100 });
  assert.deepEqual(tracePurgeConfig(db), { traceHours: 1, failedTraceDays: 1, maxMb: 100 });
})));

test('stored values out of range or not integers fall back to the environment, then the default', () => withEnv({ TRACE_FAILED_RETENTION_DAYS: '5' }, () => withDb(db => {
  db.setSetting('trace_retention', { traceHours: 169, failedTraceDays: 0, maxMb: 99.5 });
  assert.deepEqual(traceRetention(db), {
    traceHours: 24, failedTraceDays: 5, maxMb: 1024,
    sources: { traceHours: 'default', failedTraceDays: 'environment', maxMb: 'default' }
  });
  db.setSetting('trace_retention', { traceHours: '12', failedTraceDays: null, maxMb: 1.5e3 });
  assert.deepEqual(traceRetention(db).sources, { traceHours: 'default', failedTraceDays: 'environment', maxMb: 'settings' });
  db.setSetting('trace_retention', 'not an object');
  assert.deepEqual(traceRetention(db).sources, { traceHours: 'default', failedTraceDays: 'environment', maxMb: 'default' });
})));

test('environment values out of range, fractional or not numbers are ignored', () => {
  for (const values of [
    { TRACE_RETENTION_HOURS: '0', TRACE_FAILED_RETENTION_DAYS: '31', TRACE_MAX_MB: '99' },
    { TRACE_RETENTION_HOURS: '169', TRACE_FAILED_RETENTION_DAYS: '2.5', TRACE_MAX_MB: '102401' },
    { TRACE_RETENTION_HOURS: 'abc', TRACE_FAILED_RETENTION_DAYS: '', TRACE_MAX_MB: '-500' }
  ]) {
    withEnv(values, () => withDb(db => {
      assert.deepEqual(traceRetention(db), {
        traceHours: 24, failedTraceDays: 7, maxMb: 1024,
        sources: { traceHours: 'default', failedTraceDays: 'default', maxMb: 'default' }
      });
    }));
  }
});

test('the trace setting leaves the log retention setting alone', () => withEnv({}, () => withDb(db => {
  db.setSetting('retention_config', { logsDays: 14 });
  assert.equal(traceRetention(db).sources.traceHours, 'default');
})));
