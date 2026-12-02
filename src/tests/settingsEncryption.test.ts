import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../db/database.js';
import { decryptSetting, deriveSettingsKey, encryptSetting, isEncryptedSetting } from '../db/settingsCrypto.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const DECRYPT_ERROR = /could not be decrypted; check SETTINGS_ENCRYPTION_KEY/;
const REQUIRED_ERROR = /SETTINGS_ENCRYPTION_KEY is required to read stored credentials/;
const KEY = 'test-key-for-settings-encryption';
const JIRA = { baseUrl: 'https://fake.atlassian.net', email: 'fake@example.com', apiToken: 'FAKE-JIRA-TOKEN-1234567890', serviceAccountId: 'acc-1' };
const FRESH = { platform: 'freshservice', domain: 'fake', apiKey: 'FAKE-FRESH-KEY-0987654321', serviceAgentId: 5 };
const NOTIFY = { enabled: true, channel: 'slack', webhookUrl: 'https://hooks.example.com/FAKE-WEBHOOK-SECRET', notifyOnFailure: true, notifyOnPermanentFailOnly: false };

function withTempDb(fn: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-encryption-'));
  try { fn(path.join(dir, 'sync.db')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function rawValue(file: string, key: string): string | undefined {
  const raw = new Database(file, { readonly: true });
  try { return (raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value; } finally { raw.close(); }
}

function rawConnection(file: string, id: string): string | undefined {
  const raw = new Database(file, { readonly: true });
  try { return (raw.prepare('SELECT config FROM connections WHERE id = ?').get(id) as { config: string } | undefined)?.config; } finally { raw.close(); }
}

/** Connections hold the credentials; the legacy settings rows are no longer read but must stay protected. */
function saveAll(db: AppDatabase): void {
  addJiraConnection(db, { id: 'conn-jira', config: JIRA });
  addFreshConnection(db, { id: 'conn-fresh', config: FRESH as any });
  db.setSetting('jira_config', JIRA);
  db.setSetting('fresh_config', FRESH);
  db.setNotificationConfig(NOTIFY as any);
}

function assertAllReadable(db: AppDatabase): void {
  assert.deepEqual(db.getJiraConnectionConfig('conn-jira'), JIRA);
  assert.deepEqual(db.getFreshConnectionConfig('conn-fresh'), FRESH);
  assert.deepEqual(db.getNotificationConfig(), NOTIFY);
}

test('crypto helpers round trip, use a random IV and reject tampering or a wrong key', () => {
  const key = deriveSettingsKey(KEY);
  const a = encryptSetting('secret value', key);
  const b = encryptSetting('secret value', key);
  assert.ok(isEncryptedSetting(a));
  assert.ok(!isEncryptedSetting('{"a":1}'));
  assert.notEqual(a, b);
  assert.equal(decryptSetting(a, key), 'secret value');
  assert.throws(() => decryptSetting(a, deriveSettingsKey('other')), DECRYPT_ERROR);
  const parts = a.split(':');
  const data = Buffer.from(parts[4], 'base64');
  data[0] ^= 1;
  parts[4] = data.toString('base64');
  assert.throws(() => decryptSetting(parts.join(':'), key), DECRYPT_ERROR);
  assert.throws(() => decryptSetting('enc:v1:garbage', key), DECRYPT_ERROR);
});

test('decryptSetting rejects truncated auth tags and non-12-byte IVs with DECRYPT_ERROR', () => {
  const key = deriveSettingsKey(KEY);
  const valid = encryptSetting('secret value', key);
  const [, , validIvB64, validTagB64, validDataB64] = valid.split(':');
  const validTag = Buffer.from(validTagB64, 'base64');

  for (const tagLen of [4, 8, 12]) {
    // Truncated tag from existing ciphertext
    const truncated = `enc:v1:${validIvB64}:${validTag.subarray(0, tagLen).toString('base64')}:${validDataB64}`;
    assert.throws(() => decryptSetting(truncated, key), DECRYPT_ERROR);

    // Valid GCM ciphertext encrypted with a shorter authTagLength must still be rejected
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLen });
    const data = Buffer.concat([cipher.update('secret value', 'utf8'), cipher.final()]);
    const forged = `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
    assert.throws(() => decryptSetting(forged, key), DECRYPT_ERROR);
  }

  for (const ivLen of [8, 16]) {
    // Non-12-byte IV substituted into existing ciphertext
    const badIv = crypto.randomBytes(ivLen);
    const modified = `enc:v1:${badIv.toString('base64')}:${validTagB64}:${validDataB64}`;
    assert.throws(() => decryptSetting(modified, key), DECRYPT_ERROR);

    // Valid GCM ciphertext encrypted with a non-12-byte IV must still be rejected
    const cipher = crypto.createCipheriv('aes-256-gcm', key, badIv, { authTagLength: 16 });
    const data = Buffer.concat([cipher.update('secret value', 'utf8'), cipher.final()]);
    const forged = `enc:v1:${badIv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
    assert.throws(() => decryptSetting(forged, key), DECRYPT_ERROR);
  }
});

test('with a key, secret settings are stored encrypted and others stay plaintext', () => {
  withTempDb(file => {
    const db = new AppDatabase(file, { encryptionKey: KEY });
    try {
      addJiraConnection(db, { id: 'conn-jira', config: JIRA });
      db.setSetting('some_other_setting', { visible: 'plain-value' });
      const stored = rawConnection(file, 'conn-jira')!;
      assert.ok(stored.startsWith('enc:v1:'));
      assert.ok(!stored.includes(JIRA.apiToken));
      assert.deepEqual(db.getJiraConnectionConfig('conn-jira'), JIRA);
      assert.ok(rawValue(file, 'some_other_setting')!.includes('plain-value'));
      assert.deepEqual(db.getSetting('some_other_setting'), { visible: 'plain-value' });
    } finally { db.close(); }
  });
});

test('startup migration encrypts existing plaintext, is idempotent and removes plaintext from the file', () => {
  withTempDb(file => {
    const plain = new AppDatabase(file);
    saveAll(plain);
    plain.close();
    for (const k of ['jira_config', 'fresh_config', 'notification_config']) assert.ok(!rawValue(file, k)!.startsWith('enc:v1:'));
    for (const id of ['conn-jira', 'conn-fresh']) assert.ok(!rawConnection(file, id)!.startsWith('enc:v1:'));

    for (let i = 0; i < 2; i++) {
      const db = new AppDatabase(file, { encryptionKey: KEY });
      try { assertAllReadable(db); } finally { db.close(); }
      for (const k of ['jira_config', 'fresh_config', 'notification_config']) assert.ok(rawValue(file, k)!.startsWith('enc:v1:'));
      for (const id of ['conn-jira', 'conn-fresh']) assert.ok(rawConnection(file, id)!.startsWith('enc:v1:'));
    }

    const bytes = fs.readFileSync(file);
    for (const secret of [JIRA.apiToken, FRESH.apiKey, 'FAKE-WEBHOOK-SECRET']) assert.ok(!bytes.includes(secret), `${secret} left in database file`);
  });
});

test('wrong key fails startup; missing key opens but cannot read credentials', () => {
  withTempDb(file => {
    const db = new AppDatabase(file, { encryptionKey: KEY });
    saveAll(db);
    db.close();

    assert.throws(() => new AppDatabase(file, { encryptionKey: 'a-different-key' }), DECRYPT_ERROR);

    const noKey = new AppDatabase(file);
    try {
      assert.ok(rawValue(file, 'jira_config')!.startsWith('enc:v1:'));
      assert.ok(rawConnection(file, 'conn-jira')!.startsWith('enc:v1:'));
      assert.throws(() => noKey.getJiraConnectionConfig('conn-jira'), REQUIRED_ERROR);
    } finally { noKey.close(); }
  });
});

test('after a lost key, a new key starts once every row that is read was replaced or discarded; unread legacy rows do not block it (JFSHD-142)', () => {
  withTempDb(file => {
    const db = new AppDatabase(file, { encryptionKey: KEY });
    saveAll(db);
    db.close();
    const legacyJira = rawValue(file, 'jira_config')!;

    // The key is lost: without it, the operator replaces the connections and discards the alert destinations.
    const noKey = new AppDatabase(file);
    try {
      noKey.saveConnection({ ...noKey.listConnections().find(c => c.id === 'conn-jira')!, config: JIRA } as any);
      assert.equal(noKey.discardUnreadableNotifications(), true);
    } finally { noKey.close(); }
    // conn-fresh still holds a value encrypted with the lost key, which is read: a new key is refused.
    assert.throws(() => new AppDatabase(file, { encryptionKey: 'a-new-key' }), DECRYPT_ERROR);

    const again = new AppDatabase(file);
    try { again.saveConnection({ ...again.listConnections().find(c => c.id === 'conn-fresh')!, config: FRESH } as any); } finally { again.close(); }
    const renewed = new AppDatabase(file, { encryptionKey: 'a-new-key' });
    try {
      assert.deepEqual(renewed.getJiraConnectionConfig('conn-jira'), JIRA);
      assert.deepEqual(renewed.getFreshConnectionConfig('conn-fresh'), FRESH);
      assert.deepEqual(renewed.getNotifications(), []);
      assert.ok(rawConnection(file, 'conn-jira')!.startsWith('enc:v1:'));
      // Nothing reads the legacy rows: they keep the value encrypted with the lost key.
      assert.equal(rawValue(file, 'jira_config'), legacyJira);
    } finally { renewed.close(); }
  });
});

test('without a key everything stays plaintext', () => {
  withTempDb(file => {
    const db = new AppDatabase(file, { encryptionKey: '   ' });
    try {
      saveAll(db);
      assert.ok(rawValue(file, 'jira_config')!.includes(JIRA.apiToken));
      assert.ok(rawConnection(file, 'conn-jira')!.includes(JIRA.apiToken));
      assertAllReadable(db);
    } finally { db.close(); }
  });
});
