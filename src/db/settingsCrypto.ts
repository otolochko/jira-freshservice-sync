import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const DECRYPT_ERROR = 'Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY';

/** Derives the 256-bit AES key from the operator-provided secret. */
export function deriveSettingsKey(secret: string): Buffer {
  return crypto.scryptSync(secret, 'jira-fresh-sync-hub/settings/v1', 32);
}

/** Encrypts with AES-256-GCM; returns `enc:v1:<iv>:<tag>:<ciphertext>` (base64 parts). */
export function encryptSetting(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}

/** Decrypts a value produced by encryptSetting; any failure throws one generic error. */
export function decryptSetting(stored: string, key: Buffer): string {
  try {
    const parts = stored.slice(PREFIX.length).split(':');
    if (!isEncryptedSetting(stored) || parts.length !== 3) throw new Error('malformed');
    const [iv, tag, data] = parts.map(p => Buffer.from(p, 'base64'));
    if (iv.length !== IV_LENGTH || tag.length !== AUTH_TAG_LENGTH) throw new Error('malformed');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(DECRYPT_ERROR);
  }
}

export function isEncryptedSetting(value: string): boolean {
  return value.startsWith(PREFIX);
}
