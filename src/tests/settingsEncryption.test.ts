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
// Anchored: the single-key text is a prefix of the rotation text, and each start must give its own.
const SINGLE_KEY_DECRYPT_ERROR = /could not be decrypted; check SETTINGS_ENCRYPTION_KEY$/;
const ROTATION_DECRYPT_ERROR = /could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS$/;
const PREVIOUS_KEY_ALONE_ERROR = /SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both$/;
const KEY = 'test-key-for-settings-encryption';
const OLD_KEY = 'old-key-before-the-rotation';
const NEW_KEY = 'new-key-after-the-rotation';
const LOST_KEY = 'a-third-key-nobody-has';
const ROTATION = { encryptionKey: NEW_KEY, previousEncryptionKey: OLD_KEY };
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

/** Every stored secret exactly as it is in the file: the three settings rows, then the two connections. */
function rawSecrets(file: string): Record<string, string | undefined> {
  return {
    jira_config: rawValue(file, 'jira_config'), fresh_config: rawValue(file, 'fresh_config'), notification_config: rawValue(file, 'notification_config'),
    'conn-jira': rawConnection(file, 'conn-jira'), 'conn-fresh': rawConnection(file, 'conn-fresh')
  };
}

/** Replaces one stored secret (a settings key or a `conn-` connection id) while the service is down. */
function writeRaw(file: string, name: string, value: string): void {
  const raw = new Database(file);
  try {
    const statement = name.startsWith('conn-') ? 'UPDATE connections SET config = ? WHERE id = ?' : 'UPDATE settings SET value = ? WHERE key = ?';
    assert.equal(raw.prepare(statement).run(value, name).changes, 1);
  } finally { raw.close(); }
}

/** Starts and stops on `file`; returns what the start reports about the key rotation. */
function rotatedAtStart(file: string, options: { encryptionKey?: string; previousEncryptionKey?: string }): number | null {
  const db = new AppDatabase(file, options);
  try { return db.rotatedSecrets; } finally { db.close(); }
}

/** The database file and its write-ahead log, as someone with a copy of the data directory would have them. */
function storedBytes(file: string): Buffer {
  return Buffer.concat([file, `${file}-wal`].filter(name => fs.existsSync(name)).map(name => fs.readFileSync(name)));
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

test('key rotation re-encrypts every stored secret with the new key once; later starts change nothing and the old key alone is refused', () => {
  withTempDb(file => {
    const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
    saveAll(old);
    old.close();
    const before = rawSecrets(file);
    const oldKey = deriveSettingsKey(OLD_KEY);
    const newKey = deriveSettingsKey(NEW_KEY);

    const rotated = new AppDatabase(file, ROTATION);
    try {
      assert.equal(rotated.rotatedSecrets, 5);
      assertAllReadable(rotated);
    } finally { rotated.close(); }
    const after = rawSecrets(file);
    for (const [name, value] of Object.entries(after)) {
      assert.notEqual(value, before[name], `${name} was not rewritten`);
      assert.equal(decryptSetting(value!, newKey), decryptSetting(before[name]!, oldKey), `${name} changed its content`);
      assert.throws(() => decryptSetting(value!, oldKey), DECRYPT_ERROR, `${name} still opens with the old key`);
    }

    // The previous key left in the environment: nothing is encrypted with it any more.
    assert.equal(rotatedAtStart(file, ROTATION), 0);
    assert.deepEqual(rawSecrets(file), after);
    assert.equal(rotatedAtStart(file, { encryptionKey: NEW_KEY }), null);
    assert.deepEqual(rawSecrets(file), after);
    assert.throws(() => new AppDatabase(file, { encryptionKey: OLD_KEY }), SINGLE_KEY_DECRYPT_ERROR);
  });
});

test('key rotation in a mixed state encrypts plaintext, leaves values of the new key and counts only what needed the previous key', () => {
  withTempDb(file => {
    const oldKey = deriveSettingsKey(OLD_KEY);
    const newKey = deriveSettingsKey(NEW_KEY);
    const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
    addFreshConnection(old, { id: 'conn-fresh', config: FRESH as any });
    old.setNotificationConfig(NOTIFY as any);
    old.close();
    // Written while the service ran without a key: plaintext.
    const noKey = new AppDatabase(file);
    addJiraConnection(noKey, { id: 'conn-jira', config: JIRA });
    noKey.close();
    assert.ok(rawConnection(file, 'conn-jira')!.includes(JIRA.apiToken));
    // Already under the new key, as after a rotation that a later restore or import only partly undid.
    const notifications = encryptSetting(decryptSetting(rawValue(file, 'notification_config')!, oldKey), newKey);
    writeRaw(file, 'notification_config', notifications);

    const db = new AppDatabase(file, ROTATION);
    try {
      assert.equal(db.rotatedSecrets, 1);
      assertAllReadable(db);
    } finally { db.close(); }
    assert.equal(rawValue(file, 'notification_config'), notifications);
    assert.deepEqual(JSON.parse(decryptSetting(rawConnection(file, 'conn-jira')!, newKey)), JIRA);
    assert.deepEqual(JSON.parse(decryptSetting(rawConnection(file, 'conn-fresh')!, newKey)), FRESH);
    assert.equal(rotatedAtStart(file, { encryptionKey: NEW_KEY }), null);
  });
});

test('key rotation is all or nothing: a value that is read and that neither key decrypts refuses the start and leaves every row as it was', () => {
  // Settings rows are processed in the order jira_config, fresh_config, notification_config, connections after them
  // (conn-jira was inserted first). Each victim therefore comes after rows the attempt had already rewritten: the two
  // legacy rows under the old key before notification_config; all three settings rows and the plaintext conn-jira
  // before conn-fresh.
  for (const victim of ['notification_config', 'conn-fresh']) {
    withTempDb(file => {
      const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
      saveAll(old);
      old.close();
      const noKey = new AppDatabase(file);
      noKey.saveConnection({ ...noKey.listConnections().find(c => c.id === 'conn-jira')!, config: JIRA } as any);
      noKey.close();
      writeRaw(file, victim, encryptSetting(JSON.stringify(FRESH), deriveSettingsKey(LOST_KEY)));
      const before = rawSecrets(file);
      assert.ok(before['conn-jira']!.includes(JIRA.apiToken));

      assert.throws(() => new AppDatabase(file, ROTATION), ROTATION_DECRYPT_ERROR, victim);
      assert.deepEqual(rawSecrets(file), before, `${victim}: a refused rotation changed stored values`);
    });
  }
});

test('key rotation is not stopped by a legacy row under a lost key, which keeps its value; a legacy row under the previous key is re-encrypted (JFSHD-142)', () => {
  withTempDb(file => {
    const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
    saveAll(old);
    old.close();
    const lostLegacy = encryptSetting(JSON.stringify(JIRA), deriveSettingsKey(LOST_KEY));
    writeRaw(file, 'jira_config', lostLegacy);
    const legacyFresh = rawValue(file, 'fresh_config')!;

    const db = new AppDatabase(file, ROTATION);
    try {
      assert.equal(db.rotatedSecrets, 4);
      assertAllReadable(db);
    } finally { db.close(); }
    assert.equal(rawValue(file, 'jira_config'), lostLegacy);
    assert.notEqual(rawValue(file, 'fresh_config'), legacyFresh);
    assert.deepEqual(JSON.parse(decryptSetting(rawValue(file, 'fresh_config')!, deriveSettingsKey(NEW_KEY))), FRESH);
  });
});

test('a previous key without a current key refuses the start before the database is created', () => {
  for (const encryptionKey of [undefined, '   ']) {
    withTempDb(file => {
      assert.throws(() => new AppDatabase(file, { encryptionKey, previousEncryptionKey: OLD_KEY }), PREVIOUS_KEY_ALONE_ERROR);
      assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
    });
  }
});

test('a blank previous key is no rotation, a padded one is trimmed, and the current key repeated as the previous one rewrites nothing', () => {
  withTempDb(file => {
    const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
    saveAll(old);
    old.close();
    const before = rawSecrets(file);

    assert.equal(rotatedAtStart(file, { encryptionKey: OLD_KEY, previousEncryptionKey: '   ' }), null);
    // Without a previous key the message must not send the operator to a variable that is not set.
    assert.throws(() => new AppDatabase(file, { encryptionKey: NEW_KEY, previousEncryptionKey: '   ' }), SINGLE_KEY_DECRYPT_ERROR);
    assert.equal(rotatedAtStart(file, { encryptionKey: OLD_KEY, previousEncryptionKey: OLD_KEY }), 0);
    assert.deepEqual(rawSecrets(file), before);

    assert.equal(rotatedAtStart(file, { encryptionKey: ` ${NEW_KEY}\n`, previousEncryptionKey: ` ${OLD_KEY}\n` }), 5);
    const db = new AppDatabase(file, { encryptionKey: NEW_KEY });
    try { assertAllReadable(db); } finally { db.close(); }
  });
});

test('key rotation leaves no value of the old key in the database file or its write-ahead log', () => {
  withTempDb(file => {
    const old = new AppDatabase(file, { encryptionKey: OLD_KEY });
    saveAll(old);
    old.close();
    // enc:v1:<iv>:<tag>:<ciphertext>
    const ciphertexts = Object.entries(rawSecrets(file)).map(([name, value]) => [name, value!.split(':')[4]]);
    for (const [name, ciphertext] of ciphertexts) assert.ok(fs.readFileSync(file).includes(ciphertext), `${name}: the check would not find an old value`);

    const db = new AppDatabase(file, ROTATION);
    try {
      assert.equal(db.rotatedSecrets, 5);
      // While the service runs, which is when a copy of the data directory is taken.
      for (const [name, ciphertext] of ciphertexts) assert.ok(!storedBytes(file).includes(ciphertext), `${name}: old-key value left while the service runs`);
    } finally { db.close(); }
    for (const [name, ciphertext] of ciphertexts) assert.ok(!storedBytes(file).includes(ciphertext), `${name}: old-key value left in the database file`);
  });
});
