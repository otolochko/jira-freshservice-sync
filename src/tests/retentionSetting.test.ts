import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { logRetention, retentionOptions } from '../db/retention.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';

/** Test access to the underlying SQLite handle. */
const raw = (db: AppDatabase): any => (db as any).db;
const D = 24 * 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().slice(0, 19).replace('T', ' ');

/** Runs `fn` with RETENTION_LOGS_DAYS set (or removed) and restores the prior value. */
async function withEnv<T>(value: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const prior = process.env.RETENTION_LOGS_DAYS;
  if (value === undefined) delete process.env.RETENTION_LOGS_DAYS;
  else process.env.RETENTION_LOGS_DAYS = value;
  try { return await fn(); } finally {
    if (prior === undefined) delete process.env.RETENTION_LOGS_DAYS;
    else process.env.RETENTION_LOGS_DAYS = prior;
  }
}

test('logRetention defaults to 30 days', () => withEnv(undefined, () => {
  const db = new AppDatabase(':memory:');
  try { assert.deepEqual(logRetention(db), { logsDays: 30, source: 'default' }); } finally { db.close(); }
}));

test('logRetention uses RETENTION_LOGS_DAYS when no setting is stored', () => withEnv('7', () => {
  const db = new AppDatabase(':memory:');
  try { assert.deepEqual(logRetention(db), { logsDays: 7, source: 'environment' }); } finally { db.close(); }
}));

test('a stored setting wins over the environment', () => withEnv('7', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.setSetting('retention_config', { logsDays: 14 });
    assert.deepEqual(logRetention(db), { logsDays: 14, source: 'settings' });
  } finally { db.close(); }
}));

test('an invalid stored value falls back to the environment, then the default', async () => {
  const db = new AppDatabase(':memory:');
  try {
    for (const bad of [0, 366, 1.5, '14']) {
      db.setSetting('retention_config', { logsDays: bad });
      assert.deepEqual(await withEnv('7', () => logRetention(db)), { logsDays: 7, source: 'environment' });
      assert.deepEqual(await withEnv(undefined, () => logRetention(db)), { logsDays: 30, source: 'default' });
    }
  } finally { db.close(); }
});

test('a setting saved later applies to the next purge without a restart', () => withEnv(undefined, () => {
  const db = new AppDatabase(':memory:');
  try {
    const insert = raw(db).prepare("INSERT INTO sync_logs (id, trigger_source, action, status, message, created_at) VALUES (?, 'TEST', 'TEST', 'SUCCESS', 'm', ?)");
    insert.run('old', ago(10 * D));
    insert.run('recent', ago(2 * D));
    assert.equal(retentionOptions(db).logsDays, 30);
    db.setSetting('retention_config', { logsDays: 5 });
    assert.equal(retentionOptions(db).logsDays, 5);
    assert.equal(db.purgeExpired(retentionOptions(db)).logs, 1);
    assert.deepEqual((raw(db).prepare('SELECT id FROM sync_logs').all() as { id: string }[]).map(r => r.id), ['recent']);
  } finally { db.close(); }
}));

async function fixture() {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  return {
    app,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}
const admin = { authorization: 'Bearer test-management' };

test('retention API stores and returns the setting', () => withEnv(undefined, async () => {
  const f = await fixture();
  try {
    const initial = await f.app.inject({ method: 'GET', url: '/api/settings/retention', headers: admin });
    assert.equal(initial.statusCode, 200);
    assert.deepEqual(initial.json(), { logsDays: 30, source: 'default' });
    const saved = await f.app.inject({ method: 'POST', url: '/api/settings/retention', headers: admin, payload: { logsDays: 14 } });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json(), { success: true, logsDays: 14, source: 'settings' });
    const after = await f.app.inject({ method: 'GET', url: '/api/settings/retention', headers: admin });
    assert.deepEqual(after.json(), { logsDays: 14, source: 'settings' });
  } finally { await f.close(); }
}));

test('retention API rejects invalid bodies', async () => {
  const f = await fixture();
  try {
    for (const payload of [{ logsDays: 0 }, { logsDays: 366 }, { logsDays: 1.5 }, { logsDays: '14' }, {}]) {
      const res = await f.app.inject({ method: 'POST', url: '/api/settings/retention', headers: admin, payload });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(res.json().error, 'Invalid request body');
    }
  } finally { await f.close(); }
});

test('retention API requires the management token', async () => {
  const f = await fixture();
  try {
    const res = await f.app.inject({ method: 'GET', url: '/api/settings/retention' });
    assert.equal(res.statusCode, 401);
  } finally { await f.close(); }
});
