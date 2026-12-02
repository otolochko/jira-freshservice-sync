import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../db/database.js';
import { BackupService, BackupInProgressError } from '../db/backup.js';

function setup(now?: () => Date) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
  const db = new AppDatabase(path.join(dir, 'sync.db'));
  const service = new BackupService(db, { now });
  return { dir, db, service, backups: path.join(dir, 'backups'), cleanup() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const fakeName = (n: number) => `sync-2026112${n}T000000Z.db`;

test('a backup is a readable 0600 copy that includes rows still in the WAL', async () => {
  const t = setup();
  try {
    t.db.setSetting('marker', { value: 42 });
    const entry = await t.service.create();
    assert.match(entry.name, /^sync-\d{8}T\d{6}Z\.db$/);
    const file = path.join(t.backups, entry.name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const copy = new Database(file, { readonly: true });
    try {
      assert.equal((copy.prepare("SELECT value FROM settings WHERE key = 'marker'").get() as any).value, '{"value":42}');
    } finally { copy.close(); }
    assert.deepEqual(t.service.list().map(b => b.name), [entry.name]);
    assert.equal(t.service.lastError, null);
    assert.deepEqual(fs.readdirSync(t.backups).filter(n => n.endsWith('.tmp')), []);
  } finally { t.cleanup(); }
});

test('rotation keeps the newest N matching files and ignores everything else', () => {
  const t = setup();
  try {
    fs.mkdirSync(t.backups);
    for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(t.backups, fakeName(i)), 'x');
    for (const other of ['sync-before-x.db', 'notes.txt', 'sync-before-x.db-wal']) fs.writeFileSync(path.join(t.backups, other), 'keep');
    t.service.saveConfig({ enabled: true, intervalHours: 24, keep: 2 });
    assert.deepEqual(t.service.list().map(b => b.name), [fakeName(4), fakeName(3)]);
    assert.deepEqual(fs.readdirSync(t.backups).sort(), [fakeName(3), fakeName(4), 'notes.txt', 'sync-before-x.db', 'sync-before-x.db-wal'].sort());
  } finally { t.cleanup(); }
});

test('create names backups by UTC time and rotates after writing', async () => {
  let n = 0;
  const t = setup(() => new Date(Date.UTC(2026, 10, 27, 14, 30, 5 + n++)));
  try {
    t.service.saveConfig({ enabled: true, intervalHours: 24, keep: 2 });
    const names = [];
    for (let i = 0; i < 3; i++) names.push((await t.service.create()).name);
    assert.equal(names[0], 'sync-20261127T143005Z.db');
    assert.deepEqual(t.service.list().map(b => b.name), [names[2], names[1]]);
  } finally { t.cleanup(); }
});

test('a concurrent second create is rejected', async () => {
  const t = setup();
  try {
    const first = t.service.create();
    assert.equal(t.service.running, true);
    await assert.rejects(t.service.create(), BackupInProgressError);
    await first;
    await t.service.idle();
    assert.equal(t.service.running, false);
  } finally { t.cleanup(); }
});

test('isDue honours enabled, an empty directory and the file age', () => {
  const t = setup();
  try {
    assert.equal(t.service.isDue(), true);
    t.service.saveConfig({ enabled: false, intervalHours: 24, keep: 7 });
    assert.equal(t.service.isDue(), false);
    t.service.saveConfig({ enabled: true, intervalHours: 2, keep: 7 });
    fs.mkdirSync(t.backups);
    const file = path.join(t.backups, fakeName(1));
    fs.writeFileSync(file, 'x');
    assert.equal(t.service.isDue(), false);
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(file, old, old);
    assert.equal(t.service.isDue(), true);
  } finally { t.cleanup(); }
});

test('cleanupTemp removes only leftover temp files', () => {
  const t = setup();
  try {
    t.service.cleanupTemp(); // no directory yet
    fs.mkdirSync(t.backups);
    const temp = '.sync-20261127T143005Z.db.tmp';
    for (const name of [temp, fakeName(1), 'notes.txt']) fs.writeFileSync(path.join(t.backups, name), 'x');
    t.service.cleanupTemp();
    assert.deepEqual(fs.readdirSync(t.backups).sort(), ['notes.txt', fakeName(1)]);
  } finally { t.cleanup(); }
});

test('resolve only returns existing files with a backup name', () => {
  const t = setup();
  try {
    fs.mkdirSync(t.backups);
    fs.writeFileSync(path.join(t.backups, fakeName(1)), 'x');
    assert.equal(t.service.resolve(fakeName(1)), path.join(t.backups, fakeName(1)));
    for (const name of ['../sync.db', 'sync.db', `${fakeName(1)}/../x`, fakeName(2), 'sync-before-x.db']) {
      assert.equal(t.service.resolve(name), null, name);
    }
  } finally { t.cleanup(); }
});

test('invalid stored settings fall back to defaults field by field', () => {
  const t = setup();
  try {
    assert.deepEqual(t.service.getConfig(), { enabled: true, intervalHours: 24, keep: 7 });
    t.db.setSetting('backup_config', { enabled: false, intervalHours: 500, keep: 'many' });
    assert.deepEqual(t.service.getConfig(), { enabled: false, intervalHours: 24, keep: 7 });
    t.db.setSetting('backup_config', { enabled: 'yes', intervalHours: 6, keep: 0 });
    assert.deepEqual(t.service.getConfig(), { enabled: true, intervalHours: 6, keep: 7 });
  } finally { t.cleanup(); }
});

test('an in-memory database is not supported', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const service = new BackupService(db);
    assert.equal(service.supported, false);
    assert.deepEqual(service.list(), []);
    assert.equal(service.isDue(), false);
    await assert.rejects(service.create(), /not supported/);
  } finally { db.close(); }
});
