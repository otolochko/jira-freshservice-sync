import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { IntegrationRevisionsPage } from '../types/index.js';
import { INTEGRATION_EXPORT_FORMAT, INTEGRATION_EXPORT_VERSION } from '../services/migration/integrationTransfer.js';
import { addConnections } from './helpers/connections.js';

const TOKEN = 'revisions-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  const save = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
  const history = async (id: string, query = '') => {
    const response = await app.inject({ url: `/api/integrations/${id}/revisions${query}`, headers: admin });
    return { status: response.statusCode, body: response.json() as IntegrationRevisionsPage & { error?: string } };
  };
  const rollback = (id: string, version: number | string, payload?: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/integrations/${id}/revisions/${version}/rollback`, headers: admin, ...(payload && { payload }) });
  return {
    app, db, save, history, rollback,
    raw: (db as any).db as Database.Database,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

test('a change note is stored on the revision only, and GET /integrations reports the current version beside the rule', async () => {
  const f = await fixture();
  try {
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
    const created = await f.save({ ...base, changeNote: '  first version  ' });
    assert.equal(created.statusCode, 200);
    assert.equal('changeNote' in created.json().integration, false);
    assert.equal('changeNote' in f.db.getIntegration('r1')!, false);
    assert.equal(f.db.getIntegrationRevision('r1', 1)?.note, 'first version');
    assert.equal(f.db.getIntegrationRevision('r1', 1)?.actor, 'management-token');

    assert.equal((await f.save({ ...base, changeNote: 'x'.repeat(501) })).statusCode, 400);
    assert.equal((await f.save({ ...base, changeNote: 5 })).statusCode, 400);
    assert.equal((await f.save({ ...base, name: 'Two', changeNote: null })).statusCode, 200);
    assert.equal(f.db.getIntegrationRevision('r1', 2)?.note, null);
    // An export file never carries a note, and importing one is not refused because of it.
    const imported = await f.app.inject({ method: 'POST', url: '/api/integrations/import', headers: admin,
      payload: { format: INTEGRATION_EXPORT_FORMAT, version: INTEGRATION_EXPORT_VERSION, integrations: [{ jiraProjectKey: 'IMP', jiraIssueType: 'Task', changeNote: 'ignored' }] } });
    assert.equal(imported.statusCode, 200, imported.body);
    const importedId = imported.json().integrations[0].id;
    assert.deepEqual([f.db.getIntegrationRevision(importedId, 1)?.kind, f.db.getIntegrationRevision(importedId, 1)?.note], ['IMPORT', null]);

    const list = (await f.app.inject({ url: '/api/integrations', headers: admin })).json();
    assert.equal(list.summary.r1.currentVersion, 2);
    assert.equal(list.summary[importedId].currentVersion, 1);
    assert.ok(list.integrations.every((rule: Record<string, unknown>) => !('currentVersion' in rule)), 'never on the rule a client posts back');
  } finally { await f.close(); }
});

test('the history lists diffs against the previous revision, pages with nextBefore and validates its query', async () => {
  const f = await fixture();
  try {
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
    await f.save(base);
    await f.save({ ...base, name: 'Renamed', titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}' } });
    await f.save({ ...base, name: 'Renamed', titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}' }, enabled: false }); // no change
    await f.save({ ...base, name: 'Renamed', enabled: false, syncComments: false, changeNote: 'quiet' });

    const full = await f.history('r1');
    assert.equal(full.status, 200);
    assert.equal(full.body.integrationId, 'r1');
    assert.equal(full.body.currentVersion, 3);
    assert.equal(full.body.nextBefore, null);
    assert.deepEqual(full.body.revisions.map(r => [r.version, r.kind, r.summary, r.restorable]), [
      [3, 'UPDATE', 'Changed: Sync comments', false],
      [2, 'UPDATE', 'Changed: Rule name, Title templates', true],
      [1, 'CREATE', 'Created', true]
    ]);
    assert.equal(full.body.revisions[0].note, 'quiet');
    assert.equal(full.body.revisions[0].actor, 'management-token');
    assert.deepEqual(full.body.revisions[0].changes, [{ field: 'syncComments', label: 'Sync comments', before: true, after: false }]);
    assert.deepEqual(full.body.revisions[1].changes.map(c => [c.field, c.before, c.after]),
      [['name', 'TEST ⟷ Freshworks', 'Renamed'], ['titleTemplates', null, { freshSubject: '[{{jiraKey}}] {{summary}}' }]]);
    assert.deepEqual(full.body.revisions[2].changes, []);

    const first = await f.history('r1', '?limit=1');
    assert.deepEqual([first.body.revisions.map(r => r.version), first.body.nextBefore], [[3], 3]);
    // The oldest revision of a page is still compared with the revision before it, on the next page.
    assert.deepEqual(first.body.revisions[0].changes.map(c => c.field), ['syncComments']);
    const second = await f.history('r1', '?limit=2&before=3');
    assert.deepEqual([second.body.revisions.map(r => r.version), second.body.nextBefore], [[2, 1], null]);
    assert.deepEqual(second.body.revisions[0].changes.map(c => c.field), ['name', 'titleTemplates']);
    assert.equal((await f.history('r1', '?limit=&before=')).body.revisions.length, 3, 'blank parameters are absent');

    for (const query of ['?limit=0', '?limit=101', '?before=0', '?before=x', '?other=1']) assert.equal((await f.history('r1', query)).status, 400, query);
    assert.equal((await f.history('nope')).status, 404);
  } finally { await f.close(); }
});

test('a rollback restores the complete configuration, keeps connections and on/off state, and records a new revision', async () => {
  const f = await fixture();
  try {
    const first = addConnections(f.db);
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, ...first };
    await f.save({ ...base, name: 'Original', direction: 'JIRA_TO_FRESH' });
    // v2 sets optional settings that are absent from v1: a rollback must clear them, not keep them.
    const second = addConnections(f.db);
    await f.save({ ...base, ...second, enabled: true, name: 'Changed', direction: 'BIDIRECTIONAL', titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}' },
      commentHeaderTemplates: { freshNote: false }, labelTagFilter: { mode: 'ALLOW', patterns: ['x'] }, workingHoursFrom: '08:00', workingHoursTo: '18:00',
      scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 2, 3], holidayDates: ['2026-12-25'],
      triggerFilters: { jiraFilters: { all: [{ field: 'summary', operator: 'CONTAINS', value: 'urgent' }] } },
      linkedSweep: { activeIntervalMinutes: 5 } });
    const before = f.db.getIntegration('r1')!;
    assert.equal(before.workingHoursFrom, '08:00');

    const response = await f.rollback('r1', 1, { changeNote: 'back to the original' });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().success, true);
    assert.equal(response.json().version, 3);
    const restored = f.db.getIntegration('r1')!;
    assert.deepEqual([restored.name, restored.direction], ['Original', 'JIRA_TO_FRESH']);
    for (const key of ['titleTemplates', 'commentHeaderTemplates', 'labelTagFilter', 'workingHoursFrom', 'workingHoursTo', 'scheduleTimezone', 'workingDays', 'holidayDates'] as const) {
      assert.equal(restored[key], undefined, key);
    }
    const v1 = f.db.getIntegrationRevision('r1', 1)!.snapshot!;
    assert.deepEqual([restored.triggerFilters, restored.linkedSweep], [v1.triggerFilters, v1.linkedSweep]);
    // Instance state stays as it is now.
    assert.deepEqual([restored.jiraConnectionId, restored.freshConnectionId, restored.enabled], [second.jiraConnectionId, second.freshConnectionId, true]);
    assert.equal(restored.createdAt, before.createdAt);
    const revision = f.db.getIntegrationRevision('r1', 3)!;
    assert.deepEqual([revision.kind, revision.summary, revision.restoredVersion, revision.note, revision.actor],
      ['ROLLBACK', 'Rolled back to v1', 1, 'back to the original', 'management-token']);
    assert.equal(response.json().integration.name, 'Original');

    const listed = await f.history('r1');
    assert.equal(listed.body.currentVersion, 3);
    assert.deepEqual(listed.body.revisions.map(r => r.restorable), [false, true, true]);
    assert.equal(listed.body.revisions[0].restoredVersion, 1);

    // Nothing would change: refused, and no revision is recorded.
    const again = await f.rollback('r1', 1);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error, 'Revision 1 matches the current configuration');
    assert.equal(f.db.currentRuleVersion('r1'), 3);
  } finally { await f.close(); }
});

test('a rollback keeps the rule\'s current slug, like its connections (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const base = { jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
    // Created without a slug, given one later: the rollback to v1 keeps it.
    assert.equal((await f.save({ ...base, id: 'r1' })).statusCode, 200);
    assert.equal((await f.save({ ...base, id: 'r1', slug: 'desk', name: 'Renamed' })).statusCode, 200);
    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().integration.slug, 'desk');
    const restored = f.db.getIntegration('r1')!;
    assert.deepEqual([restored.name, restored.slug], ['TEST ⟷ Freshworks', 'desk']);
    const history = await f.history('r1', '?limit=1');
    assert.deepEqual(history.body.revisions[0].changes.map(change => change.field), ['name'], 'the rollback does not touch the slug');
    assert.equal(history.body.revisions[0].summary, 'Rolled back to v1');

    // Changed since the revision: the current slug stays, never the revision's.
    await f.save({ ...base, id: 'r2', slug: 'old', name: 'Old' });
    await f.save({ ...base, id: 'r2', slug: 'new', name: 'New' });
    assert.equal((await f.rollback('r2', 1)).statusCode, 200);
    assert.deepEqual([f.db.getIntegration('r2')!.name, f.db.getIntegration('r2')!.slug], ['Old', 'new']);
    assert.equal(f.db.findIntegrationBySlug('old'), null);

    // Removed since the revision: it stays removed.
    await f.save({ ...base, id: 'r3', slug: 'gone', name: 'Kept' });
    await f.save({ ...base, id: 'r3', slug: null, name: 'Cleared' });
    assert.equal((await f.rollback('r3', 1)).statusCode, 200);
    assert.deepEqual([f.db.getIntegration('r3')!.name, f.db.getIntegration('r3')!.slug], ['Kept', undefined]);

    // A revision that differs from the current rule only in the slug matches the current configuration.
    await f.save({ ...base, id: 'r4' });
    await f.save({ ...base, id: 'r4', slug: 'only' });
    const same = await f.rollback('r4', 1);
    assert.equal(same.statusCode, 409);
    assert.equal(same.json().error, 'Revision 1 matches the current configuration');
    assert.deepEqual([f.db.getIntegration('r4')!.slug, f.db.currentRuleVersion('r4')], ['only', 2]);
  } finally { await f.close(); }
});

test('a rollback to a revision recorded without a setting gives it the default, never the value stored now', async () => {
  const f = await fixture();
  try {
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Rule' });
    // A BASELINE of a rule from before trigger filters and linked sweeps: its row had neither, so the snapshot has neither.
    const v1 = f.db.getIntegrationRevision('r1', 1)!.snapshot as unknown as Record<string, unknown>;
    const { triggerFilters: _filters, linkedSweep: _sweep, ...legacy } = v1;
    f.raw.prepare('UPDATE integration_revisions SET snapshot_json = ? WHERE integration_id = ? AND version = 1').run(JSON.stringify(legacy), 'r1');
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Filtered',
      triggerFilters: { jiraFilters: [{ field: 'summary', operator: 'CONTAINS', value: 'urgent' }] }, linkedSweep: { activeIntervalMinutes: 5 } });

    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 200, response.body);
    const restored = f.db.getIntegration('r1')!;
    assert.equal(restored.name, 'Rule');
    assert.deepEqual(restored.triggerFilters, { jiraFilters: [], freshFilters: [] });
    assert.deepEqual(restored.linkedSweep, v1.linkedSweep);
  } finally { await f.close(); }
});

test('a rollback whose revision differs from the current rule only before normalisation answers 409 and saves nothing', async () => {
  const f = await fixture();
  try {
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Rule' });
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Renamed' });
    // A v1 written before linked sweeps existed: without the setting, a save gives it the defaults the rule has now.
    const v1 = f.db.getIntegrationRevision('r1', 1)!.snapshot as unknown as Record<string, unknown>;
    const legacy: Record<string, unknown> = { ...v1, name: 'Renamed' };
    delete legacy.linkedSweep;
    f.raw.prepare('UPDATE integration_revisions SET snapshot_json = ? WHERE integration_id = ? AND version = 1').run(JSON.stringify(legacy), 'r1');
    const updatedAt = f.db.getIntegration('r1')!.updatedAt;

    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error, 'Revision 1 matches the current configuration');
    assert.equal(f.db.currentRuleVersion('r1'), 2);
    assert.equal(f.db.getIntegration('r1')!.updatedAt, updatedAt);
  } finally { await f.close(); }
});

test('a rollback of a legacy snapshot omitting triggerFilters (or with blank optional text) onto a matching rule answers 409 and saves nothing', async () => {
  const f = await fixture();
  try {
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Rule' });
    await f.save({ id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false, name: 'Renamed' });
    assert.deepEqual(f.db.getIntegration('r1')!.triggerFilters, { jiraFilters: [], freshFilters: [] });
    // Sentinel timestamp so an accidental upsert within the same second would still change updatedAt.
    f.raw.prepare("UPDATE integrations SET updated_at = '2020-01-01 00:00:00' WHERE id = 'r1'").run();
    const updatedAt = f.db.getIntegration('r1')!.updatedAt;

    // A legacy snapshot omitting triggerFilters matches a current rule that has the default empty triggerFilters.
    const v1 = f.db.getIntegrationRevision('r1', 1)!.snapshot as unknown as Record<string, unknown>;
    const legacyNoFilters: Record<string, unknown> = { ...v1, name: 'Renamed' };
    delete legacyNoFilters.triggerFilters;
    f.raw.prepare('UPDATE integration_revisions SET snapshot_json = ? WHERE integration_id = ? AND version = 1').run(JSON.stringify(legacyNoFilters), 'r1');

    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error, 'Revision 1 matches the current configuration');
    assert.equal(f.db.currentRuleVersion('r1'), 2);
    assert.equal(f.db.getIntegration('r1')!.updatedAt, updatedAt);

    // Blank optional text fields that upsertIntegration stores as NULL also match an unset current rule.
    const legacyBlankText: Record<string, unknown> = {
      ...legacyNoFilters, freshTicketType: '', jiraCustomFieldForTicketId: '', freshCustomFieldForIssueKey: '',
      filterJiraJql: '', workingHoursFrom: '', workingHoursTo: ''
    };
    f.raw.prepare('UPDATE integration_revisions SET snapshot_json = ? WHERE integration_id = ? AND version = 1').run(JSON.stringify(legacyBlankText), 'r1');

    const blankResponse = await f.rollback('r1', 1);
    assert.equal(blankResponse.statusCode, 409, blankResponse.body);
    assert.equal(blankResponse.json().error, 'Revision 1 matches the current configuration');
    assert.equal(f.db.currentRuleVersion('r1'), 2);
    assert.equal(f.db.getIntegration('r1')!.updatedAt, updatedAt);
  } finally { await f.close(); }
});

test('a rollback answers 404, 409 and 400 on the paths it cannot take', async () => {
  const f = await fixture();
  try {
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
    await f.save(base);
    await f.save({ ...base, name: 'Two' });
    assert.equal((await f.rollback('missing', 1)).statusCode, 404);
    assert.equal((await f.rollback('r1', 9)).statusCode, 404);
    assert.equal((await f.rollback('r1', 'abc')).statusCode, 400);
    assert.equal((await f.rollback('r1', 1, { changeNote: 'x'.repeat(501) })).statusCode, 400);
    assert.equal((await f.rollback('r1', 1, { other: true })).statusCode, 400);

    // A revision without a configuration, and one that does not validate any more.
    f.raw.prepare("UPDATE integration_revisions SET snapshot_json = NULL WHERE integration_id = 'r1' AND version = 1").run();
    const noSnapshot = await f.rollback('r1', 1);
    assert.equal(noSnapshot.statusCode, 409);
    assert.match(noSnapshot.json().error, /Revision 1 has no stored configuration/);
    const snapshot = { ...f.db.getIntegrationRevision('r1', 2)!.snapshot, statusMappings: [{ jiraStatus: '', freshStatus: 2 }] };
    f.raw.prepare("UPDATE integration_revisions SET snapshot_json = ? WHERE integration_id = 'r1' AND version = 1").run(JSON.stringify(snapshot));
    const invalid = await f.rollback('r1', 1);
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.json().error, /^Revision 1 cannot be restored: /);
    assert.ok(invalid.json().details.fields['statusMappings.0.jiraStatus']);
    assert.equal(f.db.currentRuleVersion('r1'), 2);

    // A rule row that cannot be read: fixed text, never the stored one.
    f.raw.prepare("UPDATE integrations SET field_mappings = '[SECRET-ROW-TEXT' WHERE id = 'r1'").run();
    const unreadable = await f.rollback('r1', 2);
    assert.equal(unreadable.statusCode, 409);
    assert.doesNotMatch(unreadable.body, /SECRET-ROW-TEXT/);
    // Its history stays readable (diffs come from the stored revisions).
    assert.equal((await f.history('r1')).status, 200);

    // A deleted rule: history kept, nothing restorable, rollback 404.
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/integrations/r1', headers: admin })).statusCode, 200);
    const deleted = await f.history('r1');
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.currentVersion, null);
    assert.deepEqual(deleted.body.revisions.map(r => [r.version, r.kind, r.restorable]), [[3, 'DELETE', false], [2, 'UPDATE', false], [1, 'CREATE', false]]);
    assert.equal((await f.rollback('r1', 2)).statusCode, 404);

    // Created again under the same id: the DELETE revision cannot be restored.
    await f.save(base);
    const deletion = await f.rollback('r1', 3);
    assert.equal(deletion.statusCode, 409);
    assert.match(deletion.json().error, /records a deletion/);
  } finally { await f.close(); }
});

test('a rollback goes through the save guards and captures the mapping baselines of the stored rule before it changes', async () => {
  const f = await fixture();
  try {
    const ids = addConnections(f.db);
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', ...ids };
    await f.save(base);
    const v1 = f.db.getIntegration('r1')!;
    const replacement = { ...v1.fieldMappings.find(mapping => mapping.freshField === 'subject')!, jiraField: 'customfield_10001' };
    await f.save({ ...base, fieldMappings: [replacement] });
    const v2Mapping = f.db.getIntegration('r1')!.fieldMappings[0];
    // A legacy pair without signatures, created after v2.
    f.db.saveSyncLink({ id: 'pair', integrationId: 'r1', jiraIssueId: '1', jiraIssueKey: 'TEST-1', freshTicketId: 1,
      jiraChecksum: 'j', freshChecksum: 'f', lastSyncedAt: new Date().toISOString() });

    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 200, response.body);
    const checksum = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const metadata = f.db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'TEST-1')!.metadata!;
    // The baseline is the configuration the pair was written under (v2), so the restored mapping is replayed.
    assert.equal(metadata.jiraMappingSignatures!.subject, checksum([v2Mapping]));
    assert.equal(f.db.getIntegration('r1')!.fieldMappings.find(mapping => mapping.freshField === 'subject')!.jiraField, 'summary');

    // The connection guards apply: with links, a revision is restored over the current connections only.
    f.raw.prepare("UPDATE integration_revisions SET snapshot_json = json_set(snapshot_json, '$.jiraConnectionId', 'other') WHERE integration_id = 'r1' AND version = 2").run();
    assert.equal((await f.rollback('r1', 2)).statusCode, 200, 'the snapshot connection id is ignored');
    assert.equal(f.db.getIntegration('r1')!.jiraConnectionId, ids.jiraConnectionId);
    // An enabled rule whose connection cannot be read is refused, like an ordinary save.
    f.raw.prepare('UPDATE connections SET config = ? WHERE id = ?').run('{broken', ids.freshConnectionId);
    const refused = await f.rollback('r1', 1);
    assert.equal(refused.statusCode, 409);
    assert.match(refused.json().error, /^The rule cannot be saved enabled: /);
  } finally { await f.close(); }
});

test('revisions never hold a rule\'s folder or tags, organizing records none, and a rollback leaves them as they are (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const folderA = f.db.createRuleFolder('Folder A');
    const folderB = f.db.createRuleFolder('Folder B');
    const base = { id: 'r1', jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
    const organize = (folderId: string | null, tags: string[]) =>
      f.app.inject({ method: 'PUT', url: '/api/integrations/r1/organization', headers: admin, payload: { folderId, tags } });
    assert.equal((await f.save({ ...base, name: 'Original', organization: { folderId: folderA.id, tags: ['Alpha'] } })).statusCode, 200);
    assert.equal((await f.save({ ...base, name: 'Changed', organization: { folderId: folderA.id, tags: ['alpha', 'beta'] } })).statusCode, 200);
    assert.equal(f.db.currentRuleVersion('r1'), 2);

    // Organizing alone adds no revision.
    assert.equal((await organize(folderB.id, ['gamma'])).statusCode, 200);
    assert.equal(f.db.currentRuleVersion('r1'), 2);

    // Neither a stored snapshot nor the history's diffs mention folder or tags.
    const stored = f.raw.prepare('SELECT snapshot_json, summary FROM integration_revisions WHERE integration_id = ?').all('r1') as Array<{ snapshot_json: string; summary: string }>;
    assert.equal(stored.length, 2);
    for (const row of stored) assert.doesNotMatch(`${row.snapshot_json} ${row.summary}`, /organization|folder|tags|alpha|beta|gamma/i);
    for (const version of [1, 2]) assert.equal('organization' in f.db.getIntegrationRevision('r1', version)!.snapshot!, false, `v${version}`);
    const history = await f.history('r1');
    assert.deepEqual(history.body.revisions.map(r => [r.version, r.summary]), [[2, 'Changed: Rule name'], [1, 'Created']]);
    assert.ok(history.body.revisions.every(r => r.changes.every(change => !change.field.startsWith('organization'))));

    // A rollback restores the settings and leaves the folder and tags as they are now.
    const response = await f.rollback('r1', 1);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(f.db.getIntegration('r1')!.name, 'Original');
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: folderB.id, tags: ['gamma'] });
    assert.equal('organization' in response.json().integration, false);
    const rollback = (await f.history('r1', '?limit=1')).body.revisions[0];
    assert.deepEqual([rollback.kind, rollback.summary, rollback.changes.map(change => change.field)], ['ROLLBACK', 'Rolled back to v1', ['name']]);
    assert.doesNotMatch(JSON.stringify(f.db.getIntegrationRevision('r1', 3)), /organization|folder|gamma/i);

    // Also when nothing is organized now: the rolled-back revision never brings folder or tags back.
    assert.equal((await organize(null, [])).statusCode, 200);
    assert.equal((await f.save({ ...base, name: 'Third' })).statusCode, 200);
    assert.equal((await f.rollback('r1', 1)).statusCode, 200);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: null, tags: [] });
  } finally { await f.close(); }
});
