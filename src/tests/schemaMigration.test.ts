import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../db/database.js';

const LIST_INDEXES = ['idx_sync_links_recent', 'idx_sync_links_integration_recent', 'idx_sync_links_flagged', 'idx_sync_links_pending', 'idx_queue_status_type'];
const NEW_INDEXES = ['idx_sync_links_integration', 'idx_synced_tasks_link', 'idx_comments_link', 'idx_attachments_link_hash', 'idx_logs_status_created', ...LIST_INDEXES];
const DROPPED_INDEXES = ['idx_sync_links_jira_key', 'idx_sync_links_fresh_id', 'idx_queue_claim'];

function withTempDb(fn: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-migration-'));
  try { fn(path.join(dir, 'sync.db')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function indexNames(raw: Database.Database): string[] {
  return (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(r => r.name);
}

function userVersion(file: string): number {
  const raw = new Database(file);
  try { return raw.pragma('user_version', { simple: true }) as number; } finally { raw.close(); }
}

test('fresh database has schema version, new indexes, no duplicate indexes and busy_timeout', () => {
  const db = new AppDatabase(':memory:');
  const raw: Database.Database = (db as any).db;
  try {
    assert.equal(raw.pragma('user_version', { simple: true }), 3);
    assert.equal(raw.pragma('busy_timeout', { simple: true }), 5000);
    const names = indexNames(raw);
    for (const name of NEW_INDEXES) assert.ok(names.includes(name), `missing ${name}`);
    for (const name of DROPPED_INDEXES) assert.ok(!names.includes(name), `unexpected ${name}`);
  } finally { db.close(); }
});

test('upgrade restores a missing column, drops old indexes, sets version and keeps data', () => {
  withTempDb(file => {
    const first = new AppDatabase(file);
    first.setSetting('keep_me', 'yes');
    first.close();
    const raw = new Database(file);
    raw.pragma('user_version = 0');
    raw.exec('ALTER TABLE synced_tasks DROP COLUMN metadata');
    raw.exec('CREATE INDEX idx_sync_links_jira_key ON sync_links(jira_issue_key)');
    raw.close();

    const upgraded = new AppDatabase(file);
    try {
      const h: Database.Database = (upgraded as any).db;
      const cols = (h.prepare('PRAGMA table_info(synced_tasks)').all() as Array<{ name: string }>).map(c => c.name);
      assert.ok(cols.includes('metadata'));
      assert.ok(!indexNames(h).includes('idx_sync_links_jira_key'));
      assert.equal(h.pragma('user_version', { simple: true }), 3);
      assert.equal(upgraded.getSetting('keep_me'), 'yes');
    } finally { upgraded.close(); }
  });
});

test('an older database gets the indexes of the health report and the lists, filled from its rows, and loses idx_queue_claim (JFSHD-225)', () => {
  withTempDb(file => {
    const first = new AppDatabase(file);
    first.saveIntegration({ id: 'i', name: 'I', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    for (const [id, n] of [['plain', 1], ['review', 2]] as const) {
      first.saveSyncLink({ id, integrationId: 'i', jiraIssueId: String(n), jiraIssueKey: `P-${n}`, freshTicketId: n, lastSyncedAt: '', metadata: id === 'review' ? { creationRecoveryNeedsReview: true } : {} });
    }
    first.close();
    const raw = new Database(file);
    for (const name of LIST_INDEXES) raw.exec(`DROP INDEX ${name}`);
    raw.exec('CREATE INDEX idx_queue_claim ON queue_jobs(status, priority, scheduled_at)');
    raw.close();

    const upgraded = new AppDatabase(file);
    try {
      const h: Database.Database = (upgraded as any).db;
      for (const name of LIST_INDEXES) assert.ok(indexNames(h).includes(name), `missing ${name}`);
      assert.ok(!indexNames(h).includes('idx_queue_claim'));
      assert.equal(h.pragma('user_version', { simple: true }), 3);
      assert.deepEqual(upgraded.listFlaggedSyncLinks().map(link => link.id), ['review']);
      assert.equal(upgraded.listSyncLinks({ limit: 50, offset: 0, attention: () => true }).total, 1);
      assert.equal(upgraded.listSyncLinks({ limit: 50, offset: 0 }).links.length, 2);
    } finally { upgraded.close(); }
  });
});

test('schema steps keep the temporary data of SQLite in memory, so an upgrade needs no writable temporary directory (JFSHD-225)', t => {
  const exec = Database.prototype.exec, during = new Set<unknown>();
  t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
    during.add(this.pragma('temp_store', { simple: true }));
    return exec.call(this, sql);
  });
  withTempDb(file => {
    const db = new AppDatabase(file);
    try {
      assert.deepEqual([...during], [2], 'MEMORY during every step');
      // The default again afterwards: a sort of all links belongs in a file.
      assert.equal(((db as any).db as Database.Database).pragma('temp_store', { simple: true }), 0);
    } finally { db.close(); }
  });
});

test('reopening a current database is idempotent', () => {
  withTempDb(file => {
    new AppDatabase(file).close();
    const again = new AppDatabase(file);
    again.close();
    assert.equal(userVersion(file), 3);
  });
});

test('a v2 database is upgraded to v3: history tables, indexes, sync_logs.rule_version and one baseline per rule', () => {
  withTempDb(file => {
    const first = new AppDatabase(file);
    first.saveIntegration({ id: 'i', name: 'I', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    first.close();
    const raw = new Database(file);
    raw.exec('DROP TABLE integration_revisions; DROP TABLE admin_audit_logs; ALTER TABLE sync_logs DROP COLUMN rule_version');
    raw.pragma('user_version = 2');
    raw.close();

    for (let start = 0; start < 2; start++) {
      const upgraded = new AppDatabase(file);
      try {
        const h: Database.Database = (upgraded as any).db;
        assert.equal(h.pragma('user_version', { simple: true }), 3);
        const names = indexNames(h);
        for (const name of ['idx_admin_audit_action', 'idx_admin_audit_resource', 'idx_admin_audit_actor', 'idx_admin_audit_created']) assert.ok(names.includes(name), name);
        assert.ok((h.prepare('PRAGMA table_info(sync_logs)').all() as Array<{ name: string }>).some(c => c.name === 'rule_version'));
        // History must outlive the rule: no foreign key to integrations.
        assert.deepEqual(h.prepare('PRAGMA foreign_key_list(integration_revisions)').all(), []);
        assert.deepEqual((h.prepare('SELECT version, kind, actor FROM integration_revisions').all() as any[]).map(r => [r.version, r.kind, r.actor]), [[1, 'BASELINE', 'system']]);
      } finally { upgraded.close(); }
    }
  });
});

test('database with a newer schema version is refused and left untouched', () => {
  withTempDb(file => {
    new AppDatabase(file).close();
    const raw = new Database(file);
    raw.pragma('user_version = 99');
    raw.close();
    assert.throws(() => new AppDatabase(file), /newer than this build/);
    assert.equal(userVersion(file), 99);
  });
});

test('non-duplicate ALTER failure propagates and rolls back the whole schema step', () => {
  withTempDb(file => {
    new AppDatabase(file).close();
    const raw = new Database(file);
    raw.pragma('user_version = 0');
    // CREATE TABLE IF NOT EXISTS is a no-op for a view, so the first failure is the ensureColumn ALTER
    // on creation_intents ("Cannot add a column to a view"), not a duplicate column.
    raw.exec('DROP TABLE creation_intents');
    raw.exec('CREATE VIEW creation_intents AS SELECT 1 AS direction');
    raw.exec('DROP INDEX idx_sync_links_integration');
    raw.exec('CREATE INDEX idx_sync_links_jira_key ON sync_links(jira_issue_key)');
    raw.close();

    assert.throws(() => new AppDatabase(file), /Cannot add a column to a view/);
    assert.equal(userVersion(file), 0);
    const check = new Database(file);
    try {
      const names = indexNames(check);
      // Steps that ran before the failure (index created) were rolled back.
      assert.ok(!names.includes('idx_sync_links_integration'));
      assert.ok(names.includes('idx_sync_links_jira_key'));
    } finally { check.close(); }
  });
});

test('query planner uses the new indexes', () => {
  const db = new AppDatabase(':memory:');
  const raw: Database.Database = (db as any).db;
  try {
    const plan = (sql: string) => (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes('?') ? ['x'] : [])) as Array<{ detail: string }>).map(r => r.detail).join('\n');
    assert.match(plan("SELECT COUNT(*) FROM sync_logs WHERE status = 'FAILED'"), /idx_logs_status_created/);
    assert.match(plan('SELECT * FROM sync_links WHERE integration_id = ?'), /idx_sync_links_integration/);
  } finally { db.close(); }
});


test('unflagged comment visibility column is added to an old database and persists', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'legacy', name: 'Legacy', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE integrations DROP COLUMN jira_unflagged_comment_visibility');
    raw.close();
    const migrated = new AppDatabase(file);
    const legacy = migrated.getIntegration('legacy')!;
    assert.equal(legacy.jiraUnflaggedCommentVisibility, 'INTERNAL');
    migrated.saveIntegration({ ...legacy, jiraUnflaggedCommentVisibility: 'PUBLIC' });
    migrated.close();
    const reopened = new AppDatabase(file);
    try { assert.equal(reopened.getIntegration('legacy')!.jiraUnflaggedCommentVisibility, 'PUBLIC'); }
    finally { reopened.close(); }
  });
});

test('the deletion settings and synced_comments.source are added to an old database and read as absent (JFSHD-114)', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'i', name: 'I', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.saveSyncLink({ id: 'l', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
    initial.recordSyncedComment('l', 'c1', 5, 'h', true, 'JIRA');
    initial.close();
    const raw = new Database(file);
    for (const column of ['on_remote_delete', 'remote_delete_close', 'on_comment_delete']) raw.exec(`ALTER TABLE integrations DROP COLUMN ${column}`);
    raw.exec('ALTER TABLE synced_comments DROP COLUMN source');
    raw.close();
    const migrated = new AppDatabase(file);
    const legacy = migrated.getIntegration('i')!;
    assert.deepEqual([legacy.onRemoteDelete, legacy.remoteDeleteClose, legacy.onCommentDelete], [undefined, undefined, undefined]);
    assert.equal(migrated.getSyncedComment('l', 'c1')!.source, null);
    assert.equal(migrated.saveIntegration(legacy), null, 'saving the upgraded rule unchanged records no revision');
    const settings = { onRemoteDelete: 'CLOSE_COUNTERPART' as const, remoteDeleteClose: { jiraStatus: 'Done', freshStatus: 5, addNote: true }, onCommentDelete: 'MARK_DELETED' as const };
    migrated.saveIntegration({ ...legacy, ...settings });
    migrated.recordSyncedComment('l', 'c2', 6, 'h', false, 'FRESH');
    migrated.close();
    const reopened = new AppDatabase(file);
    try {
      const rule = reopened.getIntegration('i')!;
      assert.deepEqual([rule.onRemoteDelete, rule.remoteDeleteClose, rule.onCommentDelete], Object.values(settings));
      assert.equal(reopened.getSyncedComment('l', 'c2')!.source, 'FRESH');
    } finally { reopened.close(); }
  });
});

test('synced_comments.target_private is added to an old database and stays NULL for old rows', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'i', name: 'I', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.saveSyncLink({ id: 'l', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1 } as any);
    initial.recordSyncedComment('l', 'c1', 5, 'h', true);
    initial.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE synced_comments DROP COLUMN target_private');
    raw.close();
    const migrated = new AppDatabase(file);
    try {
      assert.equal(migrated.getSyncedComment('l', 'c1')!.targetPrivate, null);
      migrated.recordSyncedComment('l', 'c2', 6, 'h', false);
      assert.equal(migrated.getSyncedComment('l', 'c2')!.targetPrivate, false);
    } finally { migrated.close(); }
  });
});

test('ignored_records is created on an existing database without a schema version change', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'i', name: 'I', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    const raw = new Database(file);
    raw.exec('DROP TABLE ignored_records');
    raw.close();

    const migrated = new AppDatabase(file);
    try {
      const h: Database.Database = (migrated as any).db;
      assert.equal(h.pragma('user_version', { simple: true }), 3);
      const columns = (h.prepare('PRAGMA table_info(ignored_records)').all() as Array<{ name: string }>).map(c => c.name);
      assert.deepEqual(columns, ['id', 'integration_id', 'provider', 'connection_id', 'record_id', 'jira_issue_id', 'counterpart', 'reason', 'created_at']);
      assert.deepEqual(migrated.listIgnoredRecords('i'), []);
      h.prepare("INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id) VALUES ('r', 'i', 'JIRA', 'c', 'P-1', '10')").run();
      assert.equal(migrated.isRecordIgnored('i', 'JIRA', 'P-9', '10'), true, 'a moved issue matches by issue id');
      assert.throws(() => h.prepare("INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id) VALUES ('r2', 'i', 'JIRA', 'c', 'P-1')").run(), /UNIQUE/);
      assert.throws(() => h.prepare("INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id) VALUES ('r3', 'i', 'OTHER', 'c', 'P-2')").run(), /CHECK/);
    } finally { migrated.close(); }

    const reopened = new AppDatabase(file);
    try { assert.equal(reopened.listIgnoredRecords('i').length, 1, 'reopening keeps the rows'); } finally { reopened.close(); }
  });
});

test('integrations.slug and its partial unique index are added to an existing database without a schema version change (JFSHD-165)', () => {
  const fresh = new AppDatabase(':memory:');
  try { assert.ok(indexNames((fresh as any).db).includes('idx_integrations_slug'), 'a new database has the index'); } finally { fresh.close(); }

  withTempDb(file => {
    const initial = new AppDatabase(file);
    for (const id of ['a', 'b', 'c']) {
      initial.saveIntegration({ id, name: id.toUpperCase(), enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    }
    initial.close();
    // A database from before slugs: no column, no index.
    const raw = new Database(file);
    raw.exec('DROP INDEX idx_integrations_slug');
    raw.exec('ALTER TABLE integrations DROP COLUMN slug');
    raw.close();

    const migrated = new AppDatabase(file);
    try {
      const h: Database.Database = (migrated as any).db;
      assert.equal(h.pragma('user_version', { simple: true }), 3);
      assert.ok((h.prepare('PRAGMA table_info(integrations)').all() as Array<{ name: string }>).some(c => c.name === 'slug'));
      const index = (h.prepare('PRAGMA index_list(integrations)').all() as Array<{ name: string; unique: number; partial: number }>)
        .find(entry => entry.name === 'idx_integrations_slug');
      assert.deepEqual([index?.unique, index?.partial], [1, 1], 'unique and partial');
      assert.deepEqual((h.prepare('PRAGMA index_info(idx_integrations_slug)').all() as Array<{ name: string }>).map(c => c.name), ['slug']);
      // Rows without a slug (every old row) never collide.
      assert.deepEqual(h.prepare('SELECT COUNT(*) AS n FROM integrations WHERE slug IS NULL').get(), { n: 3 });
      assert.equal(migrated.getIntegration('a')!.slug, undefined);
      assert.equal(migrated.findIntegrationBySlug('desk'), null);

      migrated.saveIntegration({ ...migrated.getIntegration('a')!, slug: 'desk' });
      migrated.saveIntegration({ ...migrated.getIntegration('b')!, slug: 'ops' });
      assert.deepEqual(migrated.findIntegrationBySlug('desk'), { id: 'a', name: 'A' });
      // Two rows with the same slug violate the index, through the query layer and in raw SQL.
      assert.throws(() => migrated.saveIntegration({ ...migrated.getIntegration('c')!, slug: 'desk' }), /UNIQUE constraint failed/);
      assert.throws(() => h.prepare("UPDATE integrations SET slug = 'desk' WHERE id = 'b'").run(), /UNIQUE constraint failed/);
      assert.deepEqual([migrated.getIntegration('b')!.slug, migrated.getIntegration('c')!.slug], ['ops', undefined]);
      h.prepare("UPDATE integrations SET slug = NULL WHERE id = 'b'").run();
      assert.deepEqual(h.prepare('SELECT COUNT(*) AS n FROM integrations WHERE slug IS NULL').get(), { n: 2 });
    } finally { migrated.close(); }

    const reopened = new AppDatabase(file);
    try {
      assert.equal(reopened.getIntegration('a')!.slug, 'desk', 'reopening keeps the slug');
      assert.ok(indexNames((reopened as any).db).includes('idx_integrations_slug'));
    } finally { reopened.close(); }
    assert.equal(userVersion(file), 3);
  });
});

test('rule_folders and the integrations folder and tag columns are added to an existing database without a schema version change (JFSHD-179)', () => {
  const columns = (raw: Database.Database, table: string) => (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name);
  const fresh = new AppDatabase(':memory:');
  try {
    assert.deepEqual(columns((fresh as any).db, 'rule_folders'), ['id', 'name', 'name_key', 'created_at', 'updated_at']);
    assert.ok(['folder_id', 'org_tags'].every(name => columns((fresh as any).db, 'integrations').includes(name)), 'a new database has the columns');
    assert.equal((fresh as any).db.pragma('user_version', { simple: true }), 3);
  } finally { fresh.close(); }

  withTempDb(file => {
    const initial = new AppDatabase(file);
    for (const id of ['a', 'b']) {
      initial.saveIntegration({ id, name: id.toUpperCase(), enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    }
    initial.close();
    // A database from before folders: no table, no columns.
    const raw = new Database(file);
    raw.exec('DROP TABLE rule_folders');
    raw.exec('ALTER TABLE integrations DROP COLUMN folder_id');
    raw.exec('ALTER TABLE integrations DROP COLUMN org_tags');
    assert.ok(!columns(raw, 'integrations').includes('folder_id') && !columns(raw, 'integrations').includes('org_tags'));
    raw.close();
    assert.equal(userVersion(file), 3);

    const migrated = new AppDatabase(file);
    try {
      const h: Database.Database = (migrated as any).db;
      assert.equal(h.pragma('user_version', { simple: true }), 3, 'the schema version does not change');
      assert.deepEqual(columns(h, 'rule_folders'), ['id', 'name', 'name_key', 'created_at', 'updated_at']);
      assert.ok(columns(h, 'integrations').includes('folder_id') && columns(h, 'integrations').includes('org_tags'));
      // Existing rules have no folder and no tags, and read as they did.
      assert.deepEqual(migrated.listRuleFolders(), []);
      assert.deepEqual([...migrated.listRuleOrganization()], [['a', { folderId: null, tags: [] }], ['b', { folderId: null, tags: [] }]]);
      assert.deepEqual(h.prepare('SELECT COUNT(*) AS n FROM integrations WHERE folder_id IS NULL AND org_tags IS NULL').get(), { n: 2 });
      assert.equal(migrated.getIntegration('a')!.name, 'A');
      // name_key is unique.
      const folder = migrated.createRuleFolder('Acme');
      assert.throws(() => h.prepare("INSERT INTO rule_folders (id, name, name_key) VALUES ('x', 'ACME', 'acme')").run(), /UNIQUE/);
      migrated.setRuleOrganization('a', { folderId: folder.id, tags: ['t'] });
    } finally { migrated.close(); }

    // A rerun is idempotent: nothing is added twice, nothing is lost, the version stays.
    for (let run = 0; run < 2; run++) {
      const reopened = new AppDatabase(file);
      try {
        assert.deepEqual(reopened.listRuleFolders().map(folder => folder.name), ['Acme']);
        assert.deepEqual(reopened.getRuleOrganization('a'), { folderId: reopened.findRuleFolderByName('Acme')!.id, tags: ['t'] });
        assert.deepEqual(reopened.getRuleOrganization('b'), { folderId: null, tags: [] });
        const names = columns((reopened as any).db, 'integrations');
        assert.equal(names.filter(name => name === 'folder_id').length, 1);
        assert.equal(names.filter(name => name === 'org_tags').length, 1);
      } finally { reopened.close(); }
      assert.equal(userVersion(file), 3);
    }
  });
});

test('integrations.fresh_workspace_id is added to an existing database and its rules read as having no workspace (JFSHD-190)', () => {
  const columns = (db: AppDatabase) => ((db as any).db.prepare('PRAGMA table_info(integrations)').all() as Array<{ name: string }>).map(c => c.name);
  const fresh = new AppDatabase(':memory:');
  try { assert.ok(columns(fresh).includes('fresh_workspace_id'), 'a new database has the column'); } finally { fresh.close(); }

  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'a', name: 'A', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    // A database from before workspaces: no column.
    const raw = new Database(file);
    raw.exec('ALTER TABLE integrations DROP COLUMN fresh_workspace_id');
    raw.close();

    const migrated = new AppDatabase(file);
    try {
      assert.ok(columns(migrated).includes('fresh_workspace_id'));
      assert.equal(migrated.getIntegration('a')!.freshWorkspaceId, undefined, 'an old rule has no workspace');
      assert.equal('freshWorkspaceId' in migrated.getIntegration('a')!, true);
      migrated.saveIntegration({ ...migrated.getIntegration('a')!, freshWorkspaceId: 3 });
      assert.equal(migrated.getIntegration('a')!.freshWorkspaceId, 3);
    } finally { migrated.close(); }

    const reopened = new AppDatabase(file);
    try {
      assert.equal(reopened.getIntegration('a')!.freshWorkspaceId, 3, 'reopening keeps the workspace');
      reopened.saveIntegration({ ...reopened.getIntegration('a')!, freshWorkspaceId: undefined });
      assert.equal(reopened.getIntegration('a')!.freshWorkspaceId, undefined, 'a save without one clears it');
    } finally { reopened.close(); }
    assert.equal(userVersion(file), 3);
  });
});

test('queue_jobs gains the deferral columns on an existing database and its old rows read NULL in them (JFSHD-175)', () => {
  const columns = (db: AppDatabase) => ((db as any).db.prepare('PRAGMA table_info(queue_jobs)').all() as Array<{ name: string }>).map(c => c.name);
  const added = ['scheduled_by', 'deferral_reason', 'deferred_at'];
  const fresh = new AppDatabase(':memory:');
  try { for (const name of added) assert.ok(columns(fresh).includes(name), `a new database has ${name}`); } finally { fresh.close(); }

  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.pushQueueJob({ id: 'old', type: 'POLL_SYNC', payload: { integrationId: 'r', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5,
      scheduledAt: '2099-01-01T00:00:00.000Z' });
    initial.close();
    // A database from before the deferral columns.
    const raw = new Database(file);
    for (const name of added) raw.exec(`ALTER TABLE queue_jobs DROP COLUMN ${name}`);
    raw.close();

    const migrated = new AppDatabase(file);
    try {
      for (const name of added) assert.ok(columns(migrated).includes(name), `${name} is added on open`);
      const old = (migrated as any).db.prepare('SELECT status, scheduled_by, deferral_reason, deferred_at FROM queue_jobs WHERE id = ?').get('old');
      assert.deepEqual(old, { status: 'PENDING', scheduled_by: null, deferral_reason: null, deferred_at: null });
      assert.equal(migrated.getQueueJob('old')!.status, 'PENDING');
    } finally { migrated.close(); }
    assert.equal(userVersion(file), 3, 'the schema version does not change');

    const reopened = new AppDatabase(file);
    try { for (const name of added) assert.ok(columns(reopened).includes(name)); } finally { reopened.close(); }
    assert.equal(userVersion(file), 3);
  });
});

test('technical signature setting migrates legacy rules and persists disabled values', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'legacy', name: 'Legacy', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE integrations DROP COLUMN technical_signatures_enabled');
    raw.close();
    const migrated = new AppDatabase(file);
    const legacy = migrated.getIntegration('legacy')!;
    assert.equal(legacy.technicalSignaturesEnabled, true);
    migrated.saveIntegration({ ...legacy, technicalSignaturesEnabled: false });
    migrated.close();
    const reopened = new AppDatabase(file);
    try { assert.equal(reopened.getIntegration('legacy')!.technicalSignaturesEnabled, false); }
    finally { reopened.close(); }
  });
});

test('resolve field settings migrate legacy rules and round-trip', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'legacy', name: 'Legacy', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE integrations DROP COLUMN fresh_resolve_fields');
    raw.exec('ALTER TABLE integrations DROP COLUMN fresh_bypass_mandatory_on_resolve');
    raw.close();
    const migrated = new AppDatabase(file);
    const legacy = migrated.getIntegration('legacy')!;
    assert.deepEqual(legacy.freshResolveFields, []);
    assert.equal(legacy.freshBypassMandatoryOnResolve, false);
    const freshResolveFields = [{ field: 'resolution_notes', value: 'Done {{jiraKey}}' }];
    migrated.saveIntegration({ ...legacy, freshResolveFields, freshBypassMandatoryOnResolve: true });
    migrated.close();
    const reopened = new AppDatabase(file);
    try {
      assert.deepEqual(reopened.getIntegration('legacy')!.freshResolveFields, freshResolveFields);
      assert.equal(reopened.getIntegration('legacy')!.freshBypassMandatoryOnResolve, true);
    } finally { reopened.close(); }
  });
});

test('Jira transition settings and closed Freshworks statuses migrate legacy rules and round-trip', () => {
  withTempDb(file => {
    const initial = new AppDatabase(file);
    initial.saveIntegration({ id: 'legacy', name: 'Legacy', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    initial.close();
    const raw = new Database(file);
    for (const column of ['jira_transition_fields', 'jira_transition_paths', 'fresh_closed_statuses']) raw.exec(`ALTER TABLE integrations DROP COLUMN ${column}`);
    raw.close();
    const migrated = new AppDatabase(file);
    const legacy = migrated.getIntegration('legacy')!;
    assert.deepEqual([legacy.jiraTransitionFields, legacy.jiraTransitionPaths, legacy.freshClosedStatuses], [[], [], []]);
    const jiraTransitionFields = [{ jiraStatus: 'Completed', field: 'resolution', value: 'As Design' }];
    const jiraTransitionPaths = [{ jiraStatus: 'Done', via: ['In Progress', 'In Review'] }];
    migrated.saveIntegration({ ...legacy, jiraTransitionFields, jiraTransitionPaths, freshClosedStatuses: [6, 9000] });
    migrated.close();
    const reopened = new AppDatabase(file);
    try {
      const rule = reopened.getIntegration('legacy')!;
      assert.deepEqual([rule.jiraTransitionFields, rule.jiraTransitionPaths, rule.freshClosedStatuses], [jiraTransitionFields, jiraTransitionPaths, [6, 9000]]);
    } finally { reopened.close(); }
  });
});

// ---------------------------------------------------------------------------------------------
// Schema v2: connection-scoped identity
// ---------------------------------------------------------------------------------------------

/** The schema-v1 shape of the three tables whose uniqueness became connection-scoped. */
const v1Tables = (syncLinksForeignKey: boolean) => `
  DROP TABLE sync_links; DROP TABLE synced_tasks; DROP TABLE creation_intents;
  CREATE TABLE sync_links (
    id TEXT PRIMARY KEY,
    integration_id TEXT NOT NULL,
    jira_issue_id TEXT NOT NULL,
    jira_issue_key TEXT NOT NULL UNIQUE,
    fresh_ticket_id INTEGER NOT NULL UNIQUE,
    jira_checksum TEXT,
    fresh_checksum TEXT,
    last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    metadata TEXT
    ${syncLinksForeignKey ? ', FOREIGN KEY (integration_id) REFERENCES integrations(id) ON DELETE CASCADE' : ''}
  );
  CREATE TABLE synced_tasks (
    id TEXT PRIMARY KEY,
    sync_link_id TEXT NOT NULL,
    jira_subtask_key TEXT NOT NULL UNIQUE,
    fresh_task_id INTEGER NOT NULL,
    fresh_ticket_id INTEGER NOT NULL,
    status TEXT,
    metadata TEXT,
    last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (sync_link_id) REFERENCES sync_links(id) ON DELETE CASCADE
  );
  CREATE TABLE creation_intents (
    direction TEXT NOT NULL,
    source_id TEXT NOT NULL,
    integration_id TEXT NOT NULL,
    marker TEXT NOT NULL UNIQUE,
    remote_result TEXT,
    rejected INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (direction, source_id)
  );`;

/** Builds a schema-v1 database with one integration, a link, a comment, an attachment, a sub-task task and two intents. */
function buildV1Database(file: string, { syncLinksForeignKey = true } = {}): void {
  const first = new AppDatabase(file);
  first.saveIntegration({ id: 'rule', name: 'Rule', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
  first.close();
  const raw = new Database(file);
  raw.exec(v1Tables(syncLinksForeignKey));
  raw.exec(`
    INSERT INTO sync_links (id, integration_id, jira_issue_id, jira_issue_key, fresh_ticket_id, metadata) VALUES ('link', 'rule', '1', 'P-1', 7, '{"pendingPostCreate":true}');
    INSERT INTO synced_comments (sync_link_id, jira_comment_id, fresh_note_id, content_hash) VALUES ('link', 'c1', 5, 'hash');
    INSERT INTO synced_attachments (sync_link_id, jira_attachment_id, fresh_attachment_id, file_name, file_size) VALUES ('link', 'a1', 9, 'f.txt', 3);
    INSERT INTO synced_tasks (id, sync_link_id, jira_subtask_key, fresh_task_id, fresh_ticket_id, status) VALUES ('task', 'link', 'P-2', 11, 7, '1');
    INSERT INTO creation_intents (direction, source_id, integration_id, marker) VALUES ('JIRA_TO_FRESH', 'P-9', 'rule', 'syncintent1');
    INSERT INTO creation_intents (direction, source_id, integration_id, marker, remote_result, rejected) VALUES ('FRESH_TO_JIRA', '70', 'rule', 'syncintent2', '{"key":"P-70"}', 0);`);
  raw.pragma('user_version = 1');
  raw.close();
}

const rowCount = (raw: Database.Database, table: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

test('a v1 database is rebuilt to connection-scoped identity without losing child rows', () => {
  withTempDb(file => {
    buildV1Database(file);
    const db = new AppDatabase(file);
    try {
      const raw: Database.Database = (db as any).db;
      assert.equal(raw.pragma('user_version', { simple: true }), 3);
      assert.equal(raw.pragma('foreign_keys', { simple: true }), 1, 'foreign keys are back on');
      assert.deepEqual(raw.pragma('foreign_key_check'), []);

      // Child rows of the dropped-and-recreated parent survive: nothing was cascade-deleted.
      assert.equal(rowCount(raw, 'sync_links'), 1);
      assert.equal(rowCount(raw, 'synced_comments'), 1);
      assert.equal(rowCount(raw, 'synced_attachments'), 1);
      assert.equal(rowCount(raw, 'synced_tasks'), 1);
      assert.equal(rowCount(raw, 'creation_intents'), 2);

      // Rows keep their data and carry the '' legacy connection id.
      const link = db.getSyncLinkByJiraKey('', 'P-1')!;
      assert.deepEqual([link.id, link.integrationId, link.freshTicketId, link.jiraConnectionId, link.freshConnectionId], ['link', 'rule', 7, '', '']);
      assert.deepEqual(link.metadata, { pendingPostCreate: true });
      assert.equal(db.getSyncLinkByFreshId('', 7)!.id, 'link');
      assert.equal(db.getSyncedTaskByJiraKey('P-2', '')!.syncLinkId, 'link');
      assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-9', '')!.marker, 'syncintent1');
      assert.deepEqual(db.getCreationIntent('FRESH_TO_JIRA', '70', '')!.remoteResult, { key: 'P-70' });
      assert.ok(db.isCommentSynced('link', 'c1'));
      assert.ok(db.isAttachmentSynced('link', 'f.txt', 3, undefined, 'a1'));

      // The uniqueness is now per connection, and the children are attached to the rebuilt table.
      const tableSql = (name: string) => (raw.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string }).sql;
      assert.match(tableSql('sync_links'), /UNIQUE \(jira_connection_id, jira_issue_key\)/);
      assert.match(tableSql('sync_links'), /UNIQUE \(fresh_connection_id, fresh_ticket_id\)/);
      assert.match(tableSql('synced_tasks'), /UNIQUE \(jira_connection_id, jira_subtask_key\)/);
      assert.match(tableSql('creation_intents'), /PRIMARY KEY \(direction, source_connection_id, source_id\)/);
      assert.match(tableSql('synced_comments'), /REFERENCES sync_links\(id\)/);
      assert.ok(indexNames(raw).includes('idx_sync_links_integration'));
      assert.ok(indexNames(raw).includes('idx_synced_tasks_link'));
      assert.throws(() => raw.prepare("INSERT INTO sync_links (id, integration_id, jira_issue_id, jira_issue_key, fresh_ticket_id) VALUES ('dup', 'rule', '2', 'P-1', 8)").run(), /UNIQUE/);
      raw.prepare("INSERT INTO sync_links (id, integration_id, jira_connection_id, jira_issue_id, jira_issue_key, fresh_ticket_id) VALUES ('other', 'rule', 'jira-2', '2', 'P-1', 8)").run();

      // Deleting the integration still cascades to the rebuilt tables and their children.
      assert.equal(db.deleteIntegration('rule').status, 'removed');
      for (const table of ['sync_links', 'synced_comments', 'synced_attachments', 'synced_tasks', 'creation_intents']) assert.equal(rowCount(raw, table), 0, table);
    } finally { db.close(); }

    // Reopening does not rebuild again.
    const again = new AppDatabase(file);
    try { assert.equal((again as any).db.pragma('user_version', { simple: true }), 3); } finally { again.close(); }
  });
});

test('assigning connections to the integration of a v1 database backfills its links, sub-tasks and intents', () => {
  withTempDb(file => {
    buildV1Database(file);
    const db = new AppDatabase(file);
    try {
      const connections = { jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1' };
      const now = new Date().toISOString();
      db.saveConnection({ id: 'jira-1', type: 'jira', name: 'Jira', config: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 't' }, createdAt: now, updatedAt: now });
      db.saveConnection({ id: 'fresh-1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice', domain: 'x.freshservice.com', apiKey: 'k' }, createdAt: now, updatedAt: now });
      db.saveIntegration({ ...db.getIntegration('rule')!, ...connections });

      assert.equal(db.getSyncLinkByJiraKey('', 'P-1'), null);
      assert.equal(db.getSyncLinkByJiraKey('jira-1', 'P-1')!.id, 'link');
      assert.equal(db.getSyncLinkByFreshId('fresh-1', 7)!.id, 'link');
      assert.equal(db.getSyncedTaskByJiraKey('P-2', 'jira-1')!.id, 'task');
      assert.equal(db.getSyncedTaskByJiraKey('P-2', ''), null);
      // A Jira-sourced intent takes the Jira connection, a Freshworks-sourced one the Freshworks connection.
      assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-9', 'jira-1')!.marker, 'syncintent1');
      assert.equal(db.getCreationIntent('FRESH_TO_JIRA', '70', 'fresh-1')!.marker, 'syncintent2');
      assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-9', ''), null);
      // The link keeps its children.
      assert.ok(db.isCommentSynced('link', 'c1'));
    } finally { db.close(); }
  });
});

test('v2 migration preserves and warns about an orphan in synced_comments', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  withTempDb(file => {
    buildV1Database(file);
    const raw = new Database(file);
    const comment = "SELECT * FROM synced_comments WHERE jira_comment_id = 'c2'";
    let before;
    let violations;
    try {
      raw.pragma('foreign_keys = OFF');
      raw.exec("INSERT INTO synced_comments (sync_link_id, jira_comment_id, fresh_note_id, content_hash) VALUES ('ghost', 'c2', 6, 'hash')");
      before = raw.prepare(comment).get();
      violations = raw.pragma('foreign_key_check');
      assert.deepEqual(violations, [{ table: 'synced_comments', rowid: 2, parent: 'sync_links', fkid: 0 }]);
    } finally { raw.close(); }

    const db = new AppDatabase(file);
    try {
      const upgraded: Database.Database = (db as any).db;
      assert.equal(upgraded.pragma('user_version', { simple: true }), 3);
      assert.equal(upgraded.pragma('foreign_keys', { simple: true }), 1);
      assert.deepEqual(upgraded.prepare(comment).get(), before);
      assert.deepEqual(upgraded.pragma('foreign_key_check'), violations);
      assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
        ['Schema migration left 1 pre-existing foreign key violation(s) untouched'],
      ]);
    } finally { db.close(); }
  });
});

test('v2 migration preserves an orphan in rebuilt sync_links when its rowid changes', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  withTempDb(file => {
    buildV1Database(file);
    const raw = new Database(file);
    try {
      raw.pragma('foreign_keys = OFF');
      raw.exec(`
        INSERT INTO sync_links (id, integration_id, jira_issue_id, jira_issue_key, fresh_ticket_id) VALUES
          ('temporary-1', 'rule', '2', 'P-2', 8),
          ('temporary-2', 'rule', '3', 'P-3', 9),
          ('orphan', 'ghost', '4', 'P-4', 10);
        DELETE FROM sync_links WHERE id IN ('temporary-1', 'temporary-2');
      `);
      assert.deepEqual(raw.pragma('foreign_key_check'), [{ table: 'sync_links', rowid: 4, parent: 'integrations', fkid: 0 }]);
    } finally { raw.close(); }

    const db = new AppDatabase(file);
    try {
      const upgraded: Database.Database = (db as any).db;
      assert.equal(upgraded.pragma('user_version', { simple: true }), 3);
      assert.equal(rowCount(upgraded, 'sync_links'), 2);
      const link = db.getSyncLinkByJiraKey('', 'P-4');
      assert.equal(link?.id, 'orphan');
      assert.equal(link?.integrationId, 'ghost');
      assert.equal(link?.jiraIssueId, '4');
      assert.equal(link?.freshTicketId, 10);
      assert.deepEqual(upgraded.pragma('foreign_key_check'), [{ table: 'sync_links', rowid: 2, parent: 'integrations', fkid: 0 }]);
      assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
        ['Schema migration left 1 pre-existing foreign key violation(s) untouched'],
      ]);
    } finally { db.close(); }
  });
});

test('a foreign key violation introduced by the v2 rebuild rolls back and leaves the database at v1', () => {
  withTempDb(file => {
    // The legacy table lacks the foreign key that the rebuilt table enforces.
    buildV1Database(file, { syncLinksForeignKey: false });
    const raw = new Database(file);
    try {
      raw.pragma('foreign_keys = OFF');
      raw.exec(`
        INSERT INTO sync_links (id, integration_id, jira_issue_id, jira_issue_key, fresh_ticket_id)
          VALUES ('orphan', 'ghost', '2', 'P-2', 8);
      `);
      assert.deepEqual(raw.pragma('foreign_key_check'), []);
    } finally { raw.close(); }

    assert.throws(() => new AppDatabase(file), {
      message: 'Schema migration introduced 1 foreign key violation(s): sync_links rowid 2 -> integrations',
    });
    assert.equal(userVersion(file), 1);
    const check = new Database(file, { readonly: true });
    try {
      const columns = (check.prepare('PRAGMA table_info(sync_links)').all() as Array<{ name: string }>).map(c => c.name);
      assert.ok(!columns.includes('jira_connection_id'), 'the old table is untouched');
      assert.equal(rowCount(check, 'sync_links'), 2);
    } finally { check.close(); }
  });
});
