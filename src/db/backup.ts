import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SECRET_SETTING_KEYS, type AppDatabase } from './database.js';
import { isEncryptedSetting } from './settingsCrypto.js';

export interface BackupConfig {
  enabled: boolean;
  intervalHours: number;
  keep: number;
}

export interface BackupEntry {
  name: string;
  size: number;
  /** ISO timestamp of the file's modification time. */
  createdAt: string;
}

/** Thrown by `create()` when another backup is still running. */
export class BackupInProgressError extends Error {
  constructor() {
    super('A backup is already running');
    this.name = 'BackupInProgressError';
  }
}

const NAME_PATTERN = /^sync-\d{8}T\d{6}Z\.db$/;
const TEMP_PATTERN = /^\.sync-\d{8}T\d{6}Z\.db\.tmp$/;
const DEFAULTS: BackupConfig = { enabled: true, intervalHours: 24, keep: 7 };
const HOUR_MS = 3600_000;

const validInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/**
 * Online SQLite backups next to the database file. Only files named `sync-<UTC timestamp>.db` in the
 * `backups` directory are ever listed, rotated or served; anything else there is left alone.
 */
export class BackupService {
  readonly supported: boolean;
  readonly directory: string;
  lastError: string | null = null;
  private inFlight: Promise<BackupEntry> | null = null;

  constructor(private db: AppDatabase, private options: { now?: () => Date } = {}) {
    this.supported = db.filePath !== '' && db.filePath !== ':memory:';
    this.directory = path.join(path.dirname(db.filePath), 'backups');
  }

  get running(): boolean {
    return this.inFlight !== null;
  }

  /** Stored settings; each invalid field falls back to its default. */
  getConfig(): BackupConfig {
    const stored = this.db.getSetting<Partial<Record<keyof BackupConfig, unknown>>>('backup_config');
    return {
      enabled: typeof stored?.enabled === 'boolean' ? stored.enabled : DEFAULTS.enabled,
      intervalHours: validInt(stored?.intervalHours, 1, 168) ? stored.intervalHours : DEFAULTS.intervalHours,
      keep: validInt(stored?.keep, 1, 90) ? stored.keep : DEFAULTS.keep
    };
  }

  /** Persists the settings and applies a smaller `keep` immediately. */
  saveConfig(config: BackupConfig): void {
    this.db.setSetting('backup_config', config);
    this.rotate();
  }

  /**
   * Writes a new backup. The file is built under a hidden temp name and renamed, so a copier of
   * `sync-*.db` never sees a partial file. Two backups within one second share a name; the later
   * rename replaces the earlier one, which is equivalent.
   */
  create(): Promise<BackupEntry> {
    if (!this.supported) return Promise.reject(new Error('Backups are not supported for an in-memory database'));
    if (this.inFlight) return Promise.reject(new BackupInProgressError());
    const run = this.write().finally(() => { this.inFlight = null; });
    this.inFlight = run;
    return run;
  }

  private async write(): Promise<BackupEntry> {
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const name = `sync-${stamp}.db`;
    const final = path.join(this.directory, name);
    const tmp = path.join(this.directory, `.${name}.tmp`);
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      // Created owner-only up front: SQLite keeps an existing file's mode, so the copy is never world-readable.
      fs.writeFileSync(tmp, '', { mode: 0o600 });
      await this.db.backupTo(tmp);
      fs.renameSync(tmp, final);
      fs.chmodSync(final, 0o600);
      this.rotate();
      this.lastError = null;
      return this.entry(name);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /** Deletes all but the `keep` newest backups. */
  rotate(): void {
    const { keep } = this.getConfig();
    for (const name of this.names().slice(keep)) fs.rmSync(path.join(this.directory, name), { force: true });
  }

  /** Backups, newest first. */
  list(): BackupEntry[] {
    return this.names().map(name => this.entry(name));
  }

  /** Absolute path of an existing backup, or null; this is the path-traversal guard. */
  resolve(name: string): string | null {
    if (!this.supported || !NAME_PATTERN.test(name)) return null;
    const file = path.join(this.directory, name);
    return fs.existsSync(file) ? file : null;
  }

  /**
   * True when every stored credential in the backup file is encrypted. The current key says nothing about
   * backups written before it was set, so the file itself is checked. Unreadable files count as plaintext.
   */
  secretsEncrypted(file: string): boolean {
    let copy: Database.Database | undefined;
    try {
      copy = new Database(file, { readonly: true, fileMustExist: true });
      const values = [
        ...(copy.prepare('SELECT config AS value FROM connections').all() as Array<{ value: string }>),
        ...(copy.prepare(`SELECT value FROM settings WHERE key IN (${SECRET_SETTING_KEYS.map(() => '?').join(', ')})`)
          .all(...SECRET_SETTING_KEYS) as Array<{ value: string }>)
      ];
      return values.every(row => isEncryptedSetting(row.value));
    } catch {
      return false;
    } finally {
      copy?.close();
    }
  }

  /** True when backups are enabled and the newest one is missing or older than the interval. */
  isDue(now: number = Date.now()): boolean {
    const config = this.getConfig();
    if (!this.supported || !config.enabled) return false;
    const newest = this.list()[0];
    return !newest || now - Date.parse(newest.createdAt) >= config.intervalHours * HOUR_MS;
  }

  /** Removes temp files left by a crash during a backup. */
  cleanupTemp(): void {
    if (!fs.existsSync(this.directory)) return;
    for (const name of fs.readdirSync(this.directory)) {
      if (TEMP_PATTERN.test(name)) fs.rmSync(path.join(this.directory, name), { force: true });
    }
  }

  /** Resolves once no backup is running. */
  async idle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  private names(): string[] {
    if (!this.supported || !fs.existsSync(this.directory)) return [];
    return fs.readdirSync(this.directory).filter(name => NAME_PATTERN.test(name)).sort().reverse();
  }

  private entry(name: string): BackupEntry {
    const stat = fs.statSync(path.join(this.directory, name));
    return { name, size: stat.size, createdAt: stat.mtime.toISOString() };
  }
}
