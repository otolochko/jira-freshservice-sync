import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';

const TOKEN = 'backup-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture(encryptionKey?: string) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-backup-test-'));
  const db = new AppDatabase(path.join(dir, 'sync.db'), { encryptionKey });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  return {
    app, db, dir,
    async close() {
      await app.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

test('GET /settings/backup returns defaults', async () => {
  const f = await fixture();
  try {
    const res = await f.app.inject({ url: '/api/settings/backup', headers: admin });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      config: { enabled: true, intervalHours: 24, keep: 7 }, supported: true, downloadAllowed: false,
      directory: path.join(f.dir, 'backups'), running: false, lastError: null, backups: []
    });
  } finally { await f.close(); }
});

test('POST /settings/backup validates and persists', async () => {
  const f = await fixture();
  try {
    const ok = await f.app.inject({ method: 'POST', url: '/api/settings/backup', headers: admin, payload: { enabled: false, intervalHours: 6, keep: 3 } });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json().config, { enabled: false, intervalHours: 6, keep: 3 });
    assert.deepEqual((await f.app.inject({ url: '/api/settings/backup', headers: admin })).json().config, { enabled: false, intervalHours: 6, keep: 3 });
    for (const payload of [{ enabled: true, intervalHours: 6, keep: 0 }, { enabled: true, intervalHours: 200, keep: 3 }, { enabled: true, keep: 3 }]) {
      const bad = await f.app.inject({ method: 'POST', url: '/api/settings/backup', headers: admin, payload });
      assert.equal(bad.statusCode, 400);
    }
  } finally { await f.close(); }
});

test('POST /backups creates a file, with or without a body', async () => {
  const f = await fixture();
  try {
    const res = await f.app.inject({ method: 'POST', url: '/api/backups', headers: admin, payload: {} });
    assert.equal(res.statusCode, 201);
    const { backup } = res.json();
    assert.ok(fs.existsSync(path.join(f.dir, 'backups', backup.name)));
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/backups', headers: admin })).statusCode, 201);
    assert.equal((await f.app.inject({ url: '/api/settings/backup', headers: admin })).json().backups.length >= 1, true);
  } finally { await f.close(); }
});

test('POST /backups is a 400 for an in-memory database', async () => {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  const db = new AppDatabase(':memory:');
  const app = Fastify();
  try {
    await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
    const res = await app.inject({ method: 'POST', url: '/api/backups', headers: admin, payload: {} });
    assert.equal(res.statusCode, 400);
  } finally {
    await app.close();
    db.close();
    if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = prior;
  }
});

test('download is forbidden without an encryption key', async () => {
  const f = await fixture();
  try {
    const { backup } = (await f.app.inject({ method: 'POST', url: '/api/backups', headers: admin, payload: {} })).json();
    const res = await f.app.inject({ url: `/api/backups/${backup.name}/download`, headers: admin });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'Set SETTINGS_ENCRYPTION_KEY to allow backup downloads');
  } finally { await f.close(); }
});

test('download streams the file with an encryption key and rejects unknown names', async () => {
  const f = await fixture('x'.repeat(40));
  try {
    const { backup } = (await f.app.inject({ method: 'POST', url: '/api/backups', headers: admin, payload: {} })).json();
    const res = await f.app.inject({ url: `/api/backups/${backup.name}/download`, headers: admin });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-disposition'], `attachment; filename="${backup.name}"`);
    assert.ok(res.rawPayload.equals(fs.readFileSync(path.join(f.dir, 'backups', backup.name))));
    for (const name of ['..%2Fsync.db', 'nope.db']) {
      assert.equal((await f.app.inject({ url: `/api/backups/${name}/download`, headers: admin })).statusCode, 404, name);
    }
  } finally { await f.close(); }
});

test('download refuses a backup written before the encryption key was set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-backup-plain-'));
  const dbPath = path.join(dir, 'sync.db');
  const now = new Date().toISOString();
  const plain = new AppDatabase(dbPath);
  plain.saveConnection({ id: 'jira-1', type: 'jira', name: 'Jira', config: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 'secret-token' }, createdAt: now, updatedAt: now } as any);
  const { BackupService } = await import('../db/backup.js');
  const old = await new BackupService(plain, { now: () => new Date('2026-01-01T00:00:00Z') }).create();
  plain.close();
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  const db = new AppDatabase(dbPath, { encryptionKey: 'x'.repeat(40) });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  try {
    const { backup } = (await app.inject({ method: 'POST', url: '/api/backups', headers: admin, payload: {} })).json();
    const list = (await app.inject({ url: '/api/settings/backup', headers: admin })).json().backups;
    assert.deepEqual(list.map((b: any) => [b.name, b.downloadable]), [[backup.name, true], [old.name, false]]);
    const res = await app.inject({ url: `/api/backups/${old.name}/download`, headers: admin });
    assert.equal(res.statusCode, 403);
    assert.equal((await app.inject({ url: `/api/backups/${backup.name}/download`, headers: admin })).statusCode, 200);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = prior;
  }
});
