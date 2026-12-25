import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../db/database.js';
import { stampRunRuleVersion, withLogRun } from '../db/logRun.js';
import { diffRuleSnapshots, revisionSummary, RULE_FIELD_LABELS } from '../services/config/ruleRevisions.js';
import type { IntegrationRule } from '../types/index.js';
import { addConnections } from './helpers/connections.js';
import { createSyncScenario } from './helpers/jiraFreshworks.js';

const rule = (overrides: Partial<IntegrationRule> = {}): IntegrationRule => ({
  id: 'rule-1', name: 'Rule', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
  conflictResolution: 'LAST_WINS', syncComments: true, syncAttachments: true, syncInternalNotes: true, syncInlineImages: true,
  statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], priorityMappings: [], fieldMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: true }, subtaskSync: { enabled: false },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides
});

const raw = (db: AppDatabase): Database.Database => (db as any).db;
const revisionRows = (db: AppDatabase, id = 'rule-1') =>
  raw(db).prepare('SELECT * FROM integration_revisions WHERE integration_id = ? ORDER BY version').all(id) as any[];

function withTempDb(fn: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-revisions-'));
  try { fn(path.join(dir, 'sync.db')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a create, an update, a no-op save and a toggle record the expected revisions', () => {
  const db = new AppDatabase(':memory:');
  try {
    const ids = addConnections(db);
    const created = db.saveIntegration(rule(ids));
    assert.deepEqual(created, { version: 1, kind: 'CREATE', changes: [] });
    const [first] = revisionRows(db);
    assert.equal(first.actor, 'system');
    assert.equal(first.summary, 'Created');
    const snapshot = JSON.parse(first.snapshot_json);
    assert.equal(snapshot.createdAt, undefined, 'timestamps are not part of a snapshot');
    assert.equal(snapshot.updatedAt, undefined);
    assert.equal(snapshot.jiraConnectionId, ids.jiraConnectionId, 'connection ids are kept');
    // The snapshot is the stored form (read after the write), not the incoming object.
    assert.deepEqual(snapshot.triggerFilters, { jiraFilters: [], freshFilters: [] });

    const updated = db.saveIntegration(rule({ ...ids, name: 'Renamed', priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }] }),
      { actor: 'session:abcdef12', note: '  rename  ' });
    assert.equal(updated?.version, 2);
    assert.equal(updated?.kind, 'UPDATE');
    assert.deepEqual(updated?.changes.map(change => change.field), ['name', 'priorityMappings']);
    const second = revisionRows(db)[1];
    assert.deepEqual([second.actor, second.summary, second.note], ['session:abcdef12', 'Changed: Rule name, Priority mappings', 'rename']);

    // Saving the same configuration again records nothing, whatever the timestamps say.
    assert.equal(db.saveIntegration(rule({ ...ids, name: 'Renamed', priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }], updatedAt: '2030-01-01' })), null);
    assert.equal(revisionRows(db).length, 2);

    db.saveIntegration(rule({ ...ids, name: 'Renamed', priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }], enabled: true }), { actor: 'management-token', note: '   ' });
    db.saveIntegration(rule({ ...ids, name: 'Renamed', priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }], enabled: false }));
    const rows = revisionRows(db);
    assert.deepEqual(rows.map(row => [row.version, row.kind, row.summary]), [
      [1, 'CREATE', 'Created'], [2, 'UPDATE', 'Changed: Rule name, Priority mappings'], [3, 'UPDATE', 'Enabled'], [4, 'UPDATE', 'Disabled']
    ]);
    assert.equal(rows[2].note, null, 'a blank note is no note');
    assert.equal(db.currentRuleVersion('rule-1'), 4);
    assert.equal(db.currentRuleVersion('unknown'), null);
    assert.deepEqual([...db.currentRuleVersions()], [['rule-1', 4]]);
  } finally { db.close(); }
});

test('a change of the Freshservice workspace is named in the revision (JFSHD-190)', () => {
  const db = new AppDatabase(':memory:');
  try {
    const ids = addConnections(db);
    db.saveIntegration(rule(ids));
    const set = db.saveIntegration(rule({ ...ids, freshWorkspaceId: 3 }));
    assert.deepEqual(set?.changes.map(change => [change.field, change.label, change.before, change.after]), [['freshWorkspaceId', 'Freshservice workspace', null, 3]]);
    assert.equal(revisionRows(db)[1].summary, 'Changed: Freshservice workspace');
    assert.equal(JSON.parse(revisionRows(db)[1].snapshot_json).freshWorkspaceId, 3);
    const cleared = db.saveIntegration(rule({ ...ids, freshWorkspaceId: undefined }));
    assert.deepEqual(cleared?.changes.map(change => [change.label, change.before, change.after]), [['Freshservice workspace', 3, null]]);
  } finally { db.close(); }
});

test('import and rollback kinds, reads, and paging of the history', () => {
  const db = new AppDatabase(':memory:');
  try {
    assert.equal(db.saveIntegration(rule(), { actor: 'insecure-local', kind: 'IMPORT' })?.kind, 'IMPORT');
    db.saveIntegration(rule({ name: 'Second' }));
    db.saveIntegration(rule({ name: 'Rule' }), { actor: 'session:12345678', kind: 'ROLLBACK', restoredVersion: 1, note: 'undo' });
    const rows = revisionRows(db);
    assert.deepEqual(rows.map(row => [row.kind, row.summary, row.restored_version]), [
      ['IMPORT', 'Imported', null], ['UPDATE', 'Changed: Rule name', null], ['ROLLBACK', 'Rolled back to v1', 1]
    ]);
    const newest = db.listIntegrationRevisions('rule-1', { limit: 2 });
    assert.deepEqual(newest.map(row => row.version), [3, 2]);
    assert.deepEqual(db.listIntegrationRevisions('rule-1', { limit: 2, before: 2 }).map(row => row.version), [1]);
    const rollback = db.getIntegrationRevision('rule-1', 3)!;
    assert.deepEqual([rollback.actor, rollback.note, rollback.restoredVersion, rollback.snapshot?.name], ['session:12345678', 'undo', 1, 'Rule']);
    assert.equal(db.getIntegrationRevision('rule-1', 9), null);
    assert.equal(db.previousRevisionSnapshot('rule-1', 3)?.name, 'Second');
    assert.equal(db.previousRevisionSnapshot('rule-1', 1), null);
  } finally { db.close(); }
});

test('APPLY revisions summarise as Applied, naming the settings an update changed (JFSHD-165)', () => {
  assert.equal(RULE_FIELD_LABELS.slug, 'Config slug');
  assert.equal(revisionSummary('APPLY', null), 'Applied');
  assert.equal(revisionSummary('APPLY', []), 'Applied');
  assert.equal(revisionSummary('APPLY', diffRuleSnapshots(rule(), rule({ name: 'Renamed', slug: 'desk' }))), 'Applied: Rule name, Config slug');
  const db = new AppDatabase(':memory:');
  try {
    const context = { actor: 'management-token', kind: 'APPLY' as const };
    assert.deepEqual(db.saveIntegration(rule({ slug: 'desk' }), context), { version: 1, kind: 'APPLY', changes: [] });
    assert.equal(db.saveIntegration(rule({ slug: 'desk' }), context), null, 'an apply that changes nothing records nothing');
    const updated = db.saveIntegration(rule({ slug: 'desk', syncComments: false }), context);
    assert.deepEqual(updated?.changes.map(change => change.label), ['Sync comments']);
    const rows = revisionRows(db);
    assert.deepEqual(rows.map(row => [row.version, row.kind, row.actor, row.summary]), [
      [1, 'APPLY', 'management-token', 'Applied'], [2, 'APPLY', 'management-token', 'Applied: Sync comments']
    ]);
    assert.equal(JSON.parse(rows[0].snapshot_json).slug, 'desk', 'the snapshot holds the slug');
  } finally { db.close(); }
});

test('a delete records a DELETE revision and the history survives the deleted rule', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    // A running job makes the delete refuse: no revision then.
    db.pushQueueJob({ id: 'job', type: 'POLL_SYNC', payload: { integrationId: 'rule-1' }, maxAttempts: 3 });
    raw(db).prepare("UPDATE queue_jobs SET status = 'PROCESSING'").run();
    assert.equal(db.deleteIntegration('rule-1', { actor: 'management-token' }).status, 'busy');
    assert.equal(revisionRows(db).length, 1);
    raw(db).prepare("UPDATE queue_jobs SET status = 'COMPLETED'").run();

    assert.equal(db.deleteIntegration('rule-1', { actor: 'management-token' }).status, 'removed');
    assert.equal(db.getIntegration('rule-1'), null);
    const rows = revisionRows(db);
    assert.deepEqual(rows.map(row => [row.version, row.kind, row.actor, row.summary]), [[1, 'CREATE', 'system', 'Created'], [2, 'DELETE', 'management-token', 'Deleted']]);
    assert.equal(JSON.parse(rows[1].snapshot_json).name, 'Rule');
    // Deleting an id that has no row records nothing.
    db.deleteIntegration('missing');
    assert.equal(revisionRows(db, 'missing').length, 0);

    // A rule created again under the same id continues the history, even with the same configuration.
    assert.deepEqual(db.saveIntegration(rule())?.kind, 'CREATE');
    assert.equal(db.currentRuleVersion('rule-1'), 3);
  } finally { db.close(); }
});

test('a rule row that cannot be read is deleted with a revision without a snapshot', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    raw(db).prepare("UPDATE integrations SET status_mappings = '{not json SECRET-TEXT' WHERE id = 'rule-1'").run();
    assert.equal(db.deleteIntegration('rule-1').status, 'removed');
    const [, deleted] = revisionRows(db);
    assert.equal(deleted.kind, 'DELETE');
    assert.equal(deleted.snapshot_json, null);
    assert.ok(!JSON.stringify(revisionRows(db)).includes('SECRET-TEXT'), 'the stored text is never copied');
    // A stored snapshot that cannot be parsed reads as none, and never quotes its text.
    raw(db).prepare("UPDATE integration_revisions SET snapshot_json = '{broken' WHERE version = 1").run();
    assert.equal(db.getIntegrationRevision('rule-1', 1)?.snapshot, null);
  } finally { db.close(); }
});

test('the upgrade to schema v3 records a baseline for every rule, once', () => {
  withTempDb(file => {
    const first = new AppDatabase(file);
    first.saveIntegration(rule());
    first.saveIntegration(rule({ id: 'rule-2', name: 'Two' }));
    first.saveIntegration(rule({ id: 'broken', name: 'Broken' }));
    first.close();
    // A v2 database: no history yet, and one row that cannot be read.
    const v2 = new Database(file);
    v2.exec('DROP TABLE integration_revisions');
    v2.exec("UPDATE integrations SET field_mappings = '[oops' WHERE id = 'broken'");
    v2.pragma('user_version = 2');
    v2.close();

    const upgraded = new AppDatabase(file);
    try {
      assert.equal(raw(upgraded).pragma('user_version', { simple: true }), 3);
      for (const id of ['rule-1', 'rule-2', 'broken']) {
        const rows = revisionRows(upgraded, id);
        assert.deepEqual(rows.map(row => [row.version, row.kind, row.actor, row.summary]), [[1, 'BASELINE', 'system', 'Recorded at upgrade']], id);
      }
      assert.equal(JSON.parse(revisionRows(upgraded, 'rule-2')[0].snapshot_json).name, 'Two');
      assert.equal(revisionRows(upgraded, 'broken')[0].snapshot_json, null);
      // The first change after the upgrade is compared with the baseline.
      assert.equal(upgraded.saveIntegration(rule({ name: 'After' }))?.version, 2);
      assert.equal(revisionRows(upgraded)[1].summary, 'Changed: Rule name');
    } finally { upgraded.close(); }

    // Rerunning the step (an operator set user_version back) adds nothing to rules that have a history.
    const again = new Database(file);
    again.pragma('user_version = 2');
    again.close();
    const reopened = new AppDatabase(file);
    try {
      assert.deepEqual(revisionRows(reopened).map(row => row.kind), ['BASELINE', 'UPDATE']);
      assert.equal(revisionRows(reopened, 'rule-2').length, 1);
    } finally { reopened.close(); }
  });
});

test('diffRuleSnapshots ignores identity and timestamps, treats a missing value as null and lists added and removed items', () => {
  const before = { id: 'a', createdAt: 'x', updatedAt: 'y', name: 'R', filterJiraJql: null, linkedSweep: { activeEnabled: true, closedEnabled: false },
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 4 }] } as any;
  const after = { id: 'b', createdAt: 'z', name: 'R', linkedSweep: { closedEnabled: false, activeEnabled: true },
    statusMappings: [{ freshStatus: 2, jiraStatus: 'Open' }, { jiraStatus: 'Closed', freshStatus: 5 }], titleTemplates: undefined } as any;
  const changes = diffRuleSnapshots(before, after);
  assert.deepEqual(changes, [{
    field: 'statusMappings', label: 'Status mappings', before: before.statusMappings, after: after.statusMappings,
    added: [{ jiraStatus: 'Closed', freshStatus: 5 }], removed: [{ jiraStatus: 'Done', freshStatus: 4 }]
  }]);
  assert.deepEqual(diffRuleSnapshots({ name: 'R' } as any, { name: 'R' } as any), []);
  assert.deepEqual(diffRuleSnapshots(null, { syncComments: true } as any).map(change => [change.label, change.before, change.after]), [['Sync comments', null, true]]);
  // Every rule setting has a readable label.
  assert.ok(Object.values(RULE_FIELD_LABELS).every(label => label.trim().length > 0));
  assert.equal(revisionSummary('UPDATE', null), 'Updated');
  assert.equal(revisionSummary('UPDATE', [{ field: 'enabled', label: 'Enabled', before: true, after: false }]), 'Disabled');
});

test('a run is stamped with the rule revision it used', async () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    db.saveIntegration(rule({ name: 'Two' }));
    await withLogRun({ runId: 'run-1' }, async () => {
      stampRunRuleVersion(db, 'rule-1');
      db.addLog({ id: 'l1', integrationId: 'rule-1', triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'ok' });
    });
    db.addLog({ id: 'l2', triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'outside a run' });
    assert.equal((raw(db).prepare("SELECT rule_version FROM sync_logs WHERE id = 'l1'").get() as any).rule_version, 2);
    assert.equal((raw(db).prepare("SELECT rule_version FROM sync_logs WHERE id = 'l2'").get() as any).rule_version, null);
    const run = db.getLogRun('run-1')!;
    assert.equal(run.ruleVersion, 2);
    assert.equal(run.entries[0].ruleVersion, 2);
  } finally { db.close(); }
});

test('a run retried after a rule change reports the revision of its latest attempt, as its status and message do', async () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    await withLogRun({ runId: 'run-1' }, async () => {
      stampRunRuleVersion(db, 'rule-1');
      db.addLog({ id: 'a1', integrationId: 'rule-1', triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'FAILED', message: 'first try', error: 'boom' });
    });
    db.saveIntegration(rule({ name: 'Fixed' }));
    await withLogRun({ runId: 'run-1' }, async () => {
      stampRunRuleVersion(db, 'rule-1');
      db.addLog({ id: 'a2', integrationId: 'rule-1', triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'SUCCESS', message: 'second try' });
    });
    const run = db.getLogRun('run-1')!;
    assert.deepEqual([run.attempts, run.status, run.message, run.ruleVersion], [2, 'SUCCESS', 'second try', 2]);
    assert.deepEqual(run.entries.map(entry => entry.ruleVersion), [1, 2]);
    // An attempt that ends before it resolves the rule has no version: the newest one an earlier attempt used is shown.
    db.saveIntegration(rule({ name: 'Three' }));
    await withLogRun({ runId: 'run-1' }, async () => {
      db.addLog({ id: 'a3', integrationId: 'rule-1', triggerSource: 'POLLING', action: 'UPDATE_TICKET', status: 'FAILED', message: 'third try', error: 'no connection' });
    });
    const retried = db.getLogRun('run-1')!;
    assert.deepEqual([retried.attempts, retried.message, retried.ruleVersion], [3, 'third try', 2]);
  } finally { db.close(); }
});

test('the sync handlers stamp their runs with the revision of the rule they resolved', async () => {
  const s = createSyncScenario('freshservice', 'Incident');
  try {
    await s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: s.issue, runId: 'jira-run' });
    const versionOf = (runId: string) => (raw(s.db).prepare('SELECT DISTINCT rule_version AS v FROM sync_logs WHERE run_id = ?').all(runId) as any[]).map(row => row.v);
    assert.deepEqual(versionOf('jira-run'), [1]);
    s.db.saveIntegration({ ...s.db.getIntegration(s.rule.id)!, name: 'Renamed' }, { actor: 'management-token' });
    s.ticket = { ...s.ticket, subject: 'Edited in Freshworks', updated_at: '2026-01-02T00:00:00.000Z' };
    await s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: s.ticket.id }, runId: 'fresh-run' });
    assert.deepEqual(versionOf('fresh-run'), [2]);
    assert.equal(s.db.getLogRun('fresh-run')?.ruleVersion, 2);
  } finally { s.db.close(); }
});

test('retention never purges rule revisions or admin audit entries', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.saveIntegration(rule());
    db.addAdminAudit({ actor: 'management-token', authMode: 'bearer', action: 'integration.save', outcome: 200 });
    raw(db).exec("UPDATE integration_revisions SET created_at = '2000-01-01 00:00:00'; UPDATE admin_audit_logs SET created_at = '2000-01-01 00:00:00'");
    const result = db.purgeExpired({ completedJobsHours: 1, failedJobsDays: 1, logsDays: 1 });
    assert.deepEqual(result, { completedJobs: 0, failedJobs: 0, logs: 0, creationIntents: 0, migrationItems: 0 });
    assert.equal(revisionRows(db).length, 1);
    assert.equal((raw(db).prepare('SELECT COUNT(*) AS n FROM admin_audit_logs').get() as any).n, 1);
  } finally { db.close(); }
});
