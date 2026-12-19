import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, RuleFolderNameTakenError, RuleFolderNotFoundError } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import type { IntegrationListResponse, RuleFolder, RuleOrganization } from '../types/index.js';
import {
  FOLDER_NAME_MAX_LENGTH, MAX_RULE_TAGS, RULE_TAG_MAX_LENGTH, folderNameKey, folderNameProblem, normalizeFolderName, normalizeRuleTag,
  normalizeRuleTags, organizationChanges, ruleTagProblem
} from '../services/config/ruleOrganization.js';
import { addConnections } from './helpers/connections.js';

/**
 * Folders and tags of the Sync rules page (JFSHD-179): organization only. They sit beside a rule, never on it, and the
 * sync, the queue, polling, links and rule history never see them.
 */

const TOKEN = 'organization-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api${url}`, headers: admin, ...(payload === undefined ? {} : { payload: payload as any }) });
  return {
    app, db, call,
    raw: (db as any).db as Database.Database,
    save: (payload: Record<string, unknown>) => call('POST', '/integrations', payload),
    createFolder: async (name: string): Promise<RuleFolder> => {
      const response = await call('POST', '/rule-folders', { name });
      assert.equal(response.statusCode, 201, response.body);
      return response.json().folder;
    },
    organize: (id: string, folderId: string | null, tags: string[]) => call('PUT', `/integrations/${id}/organization`, { folderId, tags }),
    list: async () => (await call('GET', '/integrations')).json() as IntegrationListResponse & { invalid: Array<{ id: string }> },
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
type Fixture = Awaited<ReturnType<typeof fixture>>;

const base = { jiraProjectKey: 'TEST', jiraIssueType: 'Task', enabled: false };
const NONE: RuleOrganization = { folderId: null, tags: [] };

// --- a. normalization (unit) ---

test('folder names are trimmed, white space runs become one space, case is kept and the key is lower case', () => {
  assert.equal(normalizeFolderName('  Acme   Corp '), 'Acme Corp');
  assert.equal(normalizeFolderName('A\t\n B'), 'A B', 'tabs and line breaks are white space');
  assert.equal(normalizeFolderName('Cafe\u0301'), 'Caf\u00e9', 'Unicode NFC');
  assert.equal(normalizeFolderName('ACME'), 'ACME');
  assert.equal(folderNameKey(' ACME   corp '), 'acme corp');
  assert.equal(folderNameKey('Acme'), folderNameKey('aCME'));
  assert.notEqual(folderNameKey('Acme'), folderNameKey('Acme 2'));
  // Lower-casing can leave a decomposed form: T + combining diaeresis lower-cases to t + diaeresis, which composes to ẗ.
  assert.equal(folderNameKey('T\u0308est'), folderNameKey('\u1E97est'));
  assert.equal(folderNameKey('T\u0308est'), '\u1E97est');
  assert.equal(normalizeRuleTag('T\u0308'), '\u1E97');
});

test('folder name problems: blank, too long, control characters', () => {
  assert.equal(folderNameProblem('Acme'), null);
  assert.equal(folderNameProblem('x'.repeat(FOLDER_NAME_MAX_LENGTH)), null);
  assert.match(folderNameProblem('')!, /blank/);
  assert.match(folderNameProblem('x'.repeat(FOLDER_NAME_MAX_LENGTH + 1))!, /at most 64/);
  for (const bad of ['a\u0000b', 'a\u0001b', 'a\u001fb', 'a\u007fb']) assert.match(folderNameProblem(bad)!, /control characters/, JSON.stringify(bad));
  assert.equal(folderNameProblem(normalizeFolderName('   ')), 'Folder name must not be blank', 'white space alone normalizes to blank');
});

test('tags are trimmed, collapsed and lower case; problems: blank, too long, comma, control characters', () => {
  assert.equal(normalizeRuleTag('  Team   A '), 'team a');
  assert.equal(normalizeRuleTag('PROD'), 'prod');
  assert.equal(ruleTagProblem('prod'), null);
  assert.equal(ruleTagProblem('x'.repeat(RULE_TAG_MAX_LENGTH)), null);
  assert.match(ruleTagProblem('')!, /blank/);
  assert.match(ruleTagProblem('x'.repeat(RULE_TAG_MAX_LENGTH + 1))!, /at most 32/);
  assert.match(ruleTagProblem('a,b')!, /commas or control characters/);
  assert.match(ruleTagProblem('a\u0001b')!, /commas or control characters/);
  assert.match(ruleTagProblem('a\u007fb')!, /commas or control characters/);
});

test('a list of tags is deduped after normalization and sorted by code point', () => {
  assert.deepEqual(normalizeRuleTags(['Prod', ' prod ', 'Team  A']), ['prod', 'team a']);
  assert.deepEqual(normalizeRuleTags(['b', 'a', 'B', 'c', 'a']), ['a', 'b', 'c']);
  // Code point order, not locale order: digits before letters, and "Z" lowered is after "a".
  assert.deepEqual(normalizeRuleTags(['zeta', 'Alpha', '10', '9']), ['10', '9', 'alpha', 'zeta']);
  assert.deepEqual(normalizeRuleTags([]), []);
  assert.equal(MAX_RULE_TAGS, 20);
});

test('organizationChanges: a case-only folder difference is no change; tags report what was added and removed', () => {
  assert.deepEqual(organizationChanges({ folder: 'Acme', tags: ['a'] }, { folder: 'ACME', tags: ['a'] }), []);
  assert.deepEqual(organizationChanges({ folder: null, tags: [] }, { folder: null, tags: [] }), []);
  assert.deepEqual(organizationChanges({ folder: 'Acme', tags: [] }, { folder: 'Other', tags: [] }),
    [{ field: 'organization.folder', label: 'Folder', before: 'Acme', after: 'Other' }]);
  assert.deepEqual(organizationChanges({ folder: null, tags: [] }, { folder: 'Acme', tags: [] }),
    [{ field: 'organization.folder', label: 'Folder', before: null, after: 'Acme' }]);
  assert.deepEqual(organizationChanges({ folder: 'Acme', tags: [] }, { folder: null, tags: [] }),
    [{ field: 'organization.folder', label: 'Folder', before: 'Acme', after: null }]);
  assert.deepEqual(organizationChanges({ folder: null, tags: ['a', 'b'] }, { folder: null, tags: ['b', 'c'] }),
    [{ field: 'organization.tags', label: 'Rule tags', before: ['a', 'b'], after: ['b', 'c'], added: ['c'], removed: ['a'] }]);
  assert.deepEqual(organizationChanges({ folder: 'A', tags: ['x'] }, { folder: 'B', tags: [] }).map(change => change.field),
    ['organization.folder', 'organization.tags'], 'folder first, then tags');
});

// --- database layer ---

test('database: folders are unique without regard to case; renames, deletes and organization of a missing row answer null or false', () => {
  const db = new AppDatabase(':memory:');
  try {
    const acme = db.createRuleFolder('Acme');
    assert.throws(() => db.createRuleFolder('ACME'), (error: unknown) => error instanceof RuleFolderNameTakenError && error.existingName === 'Acme');
    assert.equal(db.findRuleFolderByName('aCmE')?.id, acme.id);
    assert.equal(db.ensureRuleFolder('acme').id, acme.id, 'ensure finds it');
    const other = db.ensureRuleFolder('Other');
    assert.deepEqual(db.listRuleFolders().map(folder => folder.name), ['Acme', 'Other']);
    assert.throws(() => db.renameRuleFolder(other.id, 'ACME'), RuleFolderNameTakenError);
    assert.equal(db.renameRuleFolder('missing', 'Whatever'), null);
    assert.equal(db.renameRuleFolder(acme.id, 'ACME')?.name, 'ACME', 'a case-only change is a rename');
    assert.equal(db.deleteRuleFolder('missing'), null);
    assert.equal(db.getRuleOrganization('missing'), null);
    assert.equal(db.setRuleOrganization('missing', NONE), false);
    assert.throws(() => db.setRuleOrganization('missing', { folderId: 'ghost', tags: [] }), RuleFolderNotFoundError);
  } finally { db.close(); }
});

test('database: a folder id that names no folder reads as none, and an unreadable tag column reads as no tags', () => {
  const db = new AppDatabase(':memory:');
  const raw: Database.Database = (db as any).db;
  try {
    db.saveIntegration({ id: 'r', name: 'R', enabled: false, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
    raw.prepare("UPDATE integrations SET folder_id = 'ghost', org_tags = '[not json' WHERE id = 'r'").run();
    assert.deepEqual(db.getRuleOrganization('r'), NONE);
    assert.deepEqual(db.listRuleOrganization().get('r'), NONE);
    raw.prepare("UPDATE integrations SET org_tags = '{\"a\":1}' WHERE id = 'r'").run();
    assert.deepEqual(db.getRuleOrganization('r'), NONE, 'not an array');
    raw.prepare("UPDATE integrations SET org_tags = '[\"ok\", 5, null]' WHERE id = 'r'").run();
    assert.deepEqual(db.getRuleOrganization('r')!.tags, ['ok'], 'non-strings are dropped');
  } finally { db.close(); }
});

// --- b. folder routes ---

test('POST /rule-folders normalizes the name, keeps its case, and answers 409 for a name that differs only in case', async () => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/rule-folders', { name: '  Acme   Corp ' });
    assert.equal(created.statusCode, 201, created.body);
    const body = created.json();
    assert.equal(body.success, true);
    assert.equal(body.folder.name, 'Acme Corp');
    assert.equal(typeof body.folder.id, 'string');
    assert.ok(body.folder.createdAt && body.folder.updatedAt);
    assert.deepEqual(f.db.listRuleFolders().map(folder => folder.name), ['Acme Corp']);

    for (const name of ['acme corp', 'ACME CORP', ' Acme    CORP  ']) {
      const duplicate = await f.call('POST', '/rule-folders', { name });
      assert.equal(duplicate.statusCode, 409, name);
      assert.equal(duplicate.json().error, 'A folder named "Acme Corp" already exists');
    }
    assert.equal(f.db.listRuleFolders().length, 1);
  } finally { await f.close(); }
});

test('POST /rule-folders refuses a blank name, 65 characters, a control character and an extra key with 400', async () => {
  const f = await fixture();
  try {
    const accepted = await f.call('POST', '/rule-folders', { name: 'x'.repeat(FOLDER_NAME_MAX_LENGTH) });
    assert.equal(accepted.statusCode, 201, '64 characters are allowed');
    const refused: Array<[string, unknown]> = [
      ['blank', { name: '   ' }], ['empty', { name: '' }], ['65 characters', { name: 'y'.repeat(FOLDER_NAME_MAX_LENGTH + 1) }],
      ['control character', { name: 'A\u0001B' }], ['delete character', { name: 'A\u007fB' }], ['extra key', { name: 'Fine', extra: true }],
      ['missing name', {}], ['not a string', { name: 5 }]
    ];
    for (const [label, payload] of refused) assert.equal((await f.call('POST', '/rule-folders', payload)).statusCode, 400, label);
    assert.equal(f.db.listRuleFolders().length, 1, 'only the accepted one');
  } finally { await f.close(); }
});

test('PUT /rule-folders/:id renames (a change of letter case only is valid), answers 409 for another folder\'s name and 404 for a missing folder', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    const ops = await f.createFolder('Ops');
    await f.save({ ...base, id: 'r1' });
    await f.organize('r1', acme.id, ['x']);

    const renamed = await f.call('PUT', `/rule-folders/${acme.id}`, { name: '  Acme   Group ' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual([renamed.json().success, renamed.json().folder.id, renamed.json().folder.name], [true, acme.id, 'Acme Group']);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['x'] }, 'its rules stay in it');

    const caseOnly = await f.call('PUT', `/rule-folders/${acme.id}`, { name: 'ACME GROUP' });
    assert.equal(caseOnly.statusCode, 200, caseOnly.body);
    assert.equal(caseOnly.json().folder.name, 'ACME GROUP');
    // The same name again is also fine.
    assert.equal((await f.call('PUT', `/rule-folders/${acme.id}`, { name: 'ACME GROUP' })).statusCode, 200);

    const taken = await f.call('PUT', `/rule-folders/${ops.id}`, { name: 'acme group' });
    assert.equal(taken.statusCode, 409);
    assert.equal(taken.json().error, 'A folder named "ACME GROUP" already exists');
    assert.equal(f.db.getRuleFolder(ops.id)!.name, 'Ops');

    const missing = await f.call('PUT', '/rule-folders/nope', { name: 'Anything' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, 'Folder not found');
    assert.equal((await f.call('PUT', `/rule-folders/${ops.id}`, { name: '' })).statusCode, 400);
    assert.equal((await f.call('PUT', `/rule-folders/${ops.id}`, { name: 'Ok', extra: 1 })).statusCode, 400);
  } finally { await f.close(); }
});

test('DELETE /rule-folders/:id moves its rules to no folder, keeps every tag and other folder, and answers 404 once it is gone', async () => {
  const f = await fixture();
  try {
    const doomed = await f.createFolder('Doomed');
    const kept = await f.createFolder('Kept');
    for (const id of ['r1', 'r2', 'r3', 'r4']) await f.save({ ...base, id });
    await f.organize('r1', doomed.id, ['a', 'b']);
    await f.organize('r2', doomed.id, []);
    await f.organize('r3', kept.id, ['c']);
    await f.organize('r4', null, ['d']);

    const response = await f.call('DELETE', `/rule-folders/${doomed.id}`);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { success: true, rulesMoved: 2 });
    const list = await f.list();
    assert.deepEqual(list.folders.map(folder => folder.name), ['Kept'], 'gone from the list');
    assert.deepEqual(list.organization.r1, { folderId: null, tags: ['a', 'b'] });
    assert.deepEqual(list.organization.r2, NONE);
    assert.deepEqual(list.organization.r3, { folderId: kept.id, tags: ['c'] });
    assert.deepEqual(list.organization.r4, { folderId: null, tags: ['d'] });
    assert.deepEqual(f.raw.prepare('SELECT COUNT(*) AS n FROM integrations WHERE folder_id = ?').get(doomed.id), { n: 0 }, 'the column is cleared, not left dangling');

    const again = await f.call('DELETE', `/rule-folders/${doomed.id}`);
    assert.equal(again.statusCode, 404);
    assert.equal(again.json().error, 'Folder not found');
    // An empty folder deletes with nothing moved.
    assert.deepEqual((await f.call('DELETE', `/rule-folders/${(await f.createFolder('Empty')).id}`)).json(), { success: true, rulesMoved: 0 });
  } finally { await f.close(); }
});

// --- c. PUT /integrations/:id/organization ---

test('PUT organization sets folder and tags (tags normalized), changes nothing else, and null clears the folder', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1', name: 'One' });
    f.raw.prepare("UPDATE integrations SET updated_at = '2020-01-01 00:00:00' WHERE id = 'r1'").run();
    const before = f.db.getIntegration('r1')!;
    assert.equal(before.updatedAt, '2020-01-01 00:00:00');

    const response = await f.organize('r1', acme.id, ['Prod', ' prod ', 'Team  A']);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { success: true, organization: { folderId: acme.id, tags: ['prod', 'team a'] } });
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['prod', 'team a'] });
    assert.deepEqual(f.db.getIntegration('r1'), before, 'the rule is exactly as it was, updated_at included');
    assert.equal(f.db.currentRuleVersion('r1'), 1, 'no revision');
    assert.equal('organization' in f.db.getIntegration('r1')!, false);

    const cleared = await f.organize('r1', null, []);
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(cleared.json().organization, NONE);
    assert.equal((f.raw.prepare("SELECT org_tags FROM integrations WHERE id = 'r1'").get() as any).org_tags, null, 'no tags is stored as NULL');
    assert.deepEqual(f.db.getIntegration('r1'), before);
    assert.deepEqual(f.db.listRuleFolders().map(folder => folder.name), ['Acme'], 'clearing the folder keeps the folder');
  } finally { await f.close(); }
});

test('PUT organization refuses more than 20 distinct tags, a comma, a blank tag, 33 characters and a malformed body with 400', async () => {
  const f = await fixture();
  try {
    await f.save({ ...base, id: 'r1' });
    const tags = (count: number) => Array.from({ length: count }, (_, index) => `tag${String(index).padStart(2, '0')}`);
    assert.equal((await f.organize('r1', null, tags(MAX_RULE_TAGS))).statusCode, 200, 'exactly 20 are allowed');
    assert.equal((await f.organize('r1', null, tags(MAX_RULE_TAGS + 1))).statusCode, 400);
    // Tags that are the same after normalization count once.
    const duplicates = [...tags(MAX_RULE_TAGS), ...tags(MAX_RULE_TAGS).map(tag => tag.toUpperCase())];
    assert.equal((await f.organize('r1', null, duplicates)).statusCode, 200);
    assert.equal(f.db.getRuleOrganization('r1')!.tags.length, MAX_RULE_TAGS);
    const stored = f.db.getRuleOrganization('r1')!;

    for (const [label, payload] of [
      ['comma', { folderId: null, tags: ['a,b'] }], ['blank tag', { folderId: null, tags: ['   '] }],
      ['33 characters', { folderId: null, tags: ['x'.repeat(RULE_TAG_MAX_LENGTH + 1)] }], ['control character', { folderId: null, tags: ['a\u0001'] }],
      ['tags missing', { folderId: null }], ['folderId missing', { tags: [] }], ['extra key', { folderId: null, tags: [], note: 'x' }],
      ['tags not an array', { folderId: null, tags: 'a' }], ['non-string tag', { folderId: null, tags: [5] }], ['blank folder id', { folderId: '  ', tags: [] }]
    ] as Array<[string, unknown]>) {
      assert.equal((await f.call('PUT', '/integrations/r1/organization', payload)).statusCode, 400, label);
    }
    assert.equal((await f.organize('r1', null, ['x'.repeat(RULE_TAG_MAX_LENGTH)])).statusCode, 200, '32 characters are allowed');
    assert.notDeepEqual(f.db.getRuleOrganization('r1'), stored);
  } finally { await f.close(); }
});

test('PUT organization: an unknown folder is 409 and changes nothing; an unknown rule is 404', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1' });
    await f.organize('r1', acme.id, ['keep']);

    const unknownFolder = await f.organize('r1', 'no-such-folder', ['changed']);
    assert.equal(unknownFolder.statusCode, 409);
    assert.equal(unknownFolder.json().error, 'The selected folder no longer exists; reload the page and choose another folder');
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['keep'] }, 'neither the folder nor the tags changed');

    const unknownRule = await f.organize('nope', acme.id, []);
    assert.equal(unknownRule.statusCode, 404);
    assert.equal(unknownRule.json().error, 'Integration not found');
    // The rule check comes before the folder check.
    assert.equal((await f.organize('nope', 'no-such-folder', [])).statusCode, 404);
  } finally { await f.close(); }
});

test('PUT organization works on a rule row that cannot be read, which GET lists as invalid with its organization', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'bad', name: 'Broken' });
    await f.save({ ...base, id: 'good', name: 'Fine' });
    f.raw.prepare("UPDATE integrations SET field_mappings = '[SECRET-ROW-TEXT' WHERE id = 'bad'").run();
    assert.deepEqual(f.db.listIntegrations().invalid.map(row => row.id), ['bad']);

    const response = await f.organize('bad', acme.id, ['Legacy']);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().organization, { folderId: acme.id, tags: ['legacy'] });
    assert.doesNotMatch(response.body, /SECRET-ROW-TEXT/);

    const list = await f.list();
    assert.deepEqual(list.invalid.map(row => row.id), ['bad']);
    assert.deepEqual(list.integrations.map(rule => rule.id), ['good']);
    assert.deepEqual(list.organization.bad, { folderId: acme.id, tags: ['legacy'] });
    assert.deepEqual(list.organization.good, NONE);
    assert.equal(f.db.currentRuleVersion('bad'), 1, 'no revision for an unreadable rule either');
  } finally { await f.close(); }
});

// --- d. GET /integrations ---

test('GET /integrations lists folders ordered without regard to case and an organization entry for every row, invalid ones included', async () => {
  const f = await fixture();
  try {
    const empty = await f.list();
    assert.deepEqual([empty.folders, empty.organization], [[], {}]);

    for (const name of ['banana', 'Cherry', 'apple', 'Banana 2']) await f.createFolder(name);
    await f.save({ ...base, id: 'old' });
    await f.save({ ...base, id: 'organized' });
    await f.save({ ...base, id: 'broken' });
    f.raw.prepare("UPDATE integrations SET field_mappings = '[BAD' WHERE id = 'broken'").run();
    const apple = f.db.findRuleFolderByName('apple')!;
    await f.organize('organized', apple.id, ['t']);

    const list = await f.list();
    assert.deepEqual(list.folders.map(folder => folder.name), ['apple', 'banana', 'Banana 2', 'Cherry']);
    assert.ok(list.folders.every(folder => folder.id && folder.createdAt && folder.updatedAt));
    assert.deepEqual(Object.keys(list.organization).sort(), ['broken', 'old', 'organized']);
    assert.deepEqual(list.organization.old, NONE, 'never organized');
    assert.deepEqual(list.organization.broken, NONE, 'an unreadable row too');
    assert.deepEqual(list.organization.organized, { folderId: apple.id, tags: ['t'] });
    // Beside the rules, never on them: the dashboard posts a rule row back as it is.
    assert.ok(list.integrations.every(rule => !('organization' in rule) && !('folderId' in rule) && !('folder_id' in rule) && !('tags' in rule)));
  } finally { await f.close(); }
});

// --- e. POST /integrations with organization ---

test('POST /integrations with organization sets folder and tags on create and on update; the rule itself never holds them', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    const ops = await f.createFolder('Ops');
    const created = await f.save({ ...base, id: 'r1', organization: { folderId: acme.id, tags: ['Prod', 'prod', 'B'] } });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal('organization' in created.json().integration, false);
    assert.equal('organization' in f.db.getIntegration('r1')!, false);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['b', 'prod'] });

    const updated = await f.save({ ...base, id: 'r1', name: 'Renamed', organization: { folderId: ops.id, tags: [] } });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: ops.id, tags: [] });
    assert.equal(f.db.getIntegration('r1')!.name, 'Renamed');
    assert.equal(f.db.currentRuleVersion('r1'), 2);

    const cleared = await f.save({ ...base, id: 'r1', name: 'Renamed', organization: { folderId: null, tags: ['x'] } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: null, tags: ['x'] });

    // The same schema as the organization route: strict, tags checked.
    for (const organization of [{ folderId: null }, { tags: [] }, { folderId: null, tags: ['a,b'] }, { folderId: null, tags: [], extra: 1 }]) {
      assert.equal((await f.save({ ...base, id: 'r1', organization })).statusCode, 400, JSON.stringify(organization));
    }
  } finally { await f.close(); }
});

test('POST /integrations without organization (a row posted back, as a toggle does) keeps the stored folder and tags', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1', organization: { folderId: acme.id, tags: ['keep', 'me'] } });
    const row = (await f.list()).integrations.find(rule => rule.id === 'r1')!;
    const toggled = await f.save({ ...row, enabled: true, jiraConnectionId: null });
    // An enabled rule needs connections: the toggle is refused, and organization is unchanged either way.
    assert.equal(toggled.statusCode, 400);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['keep', 'me'] });

    const ids = addConnections(f.db);
    const toggledOn = await f.save({ ...row, ...ids, enabled: true });
    assert.equal(toggledOn.statusCode, 200, toggledOn.body);
    assert.equal(f.db.getIntegration('r1')!.enabled, true);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['keep', 'me'] });
    const renamed = await f.save({ ...f.db.getIntegration('r1')!, name: 'Renamed' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['keep', 'me'] });
  } finally { await f.close(); }
});

test('POST /integrations with an unknown folder id is 409 and saves nothing: no new rule, no revision, the stored rule unchanged', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1', name: 'Original', organization: { folderId: acme.id, tags: ['t'] } });
    const stored = f.db.getIntegration('r1')!;
    const revisions = () => f.raw.prepare('SELECT COUNT(*) AS n FROM integration_revisions').get();
    const revisionsBefore = revisions();

    const update = await f.save({ ...base, id: 'r1', name: 'Changed', organization: { folderId: 'gone', tags: ['x'] } });
    assert.equal(update.statusCode, 409);
    assert.equal(update.json().error, 'The selected folder no longer exists; reload the page and choose another folder');
    assert.deepEqual(f.db.getIntegration('r1'), stored);
    assert.equal(f.db.currentRuleVersion('r1'), 1);
    assert.deepEqual(revisions(), revisionsBefore);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['t'] });

    const create = await f.save({ ...base, id: 'fresh', organization: { folderId: 'gone', tags: [] } });
    assert.equal(create.statusCode, 409);
    assert.equal(f.db.getIntegration('fresh'), null, 'no rule');
    assert.equal(f.db.currentRuleVersion('fresh'), null);
    assert.deepEqual(revisions(), revisionsBefore);
  } finally { await f.close(); }
});

test('a rule save the guards refuse leaves the organization as it was', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    const ops = await f.createFolder('Ops');
    await f.save({ ...base, id: 'a', name: 'A', slug: 'taken' });
    await f.save({ ...base, id: 'b', name: 'B', organization: { folderId: acme.id, tags: ['before'] } });
    const stored = f.db.getIntegration('b')!;

    const refused = await f.save({ ...base, id: 'b', name: 'B', slug: 'taken', organization: { folderId: ops.id, tags: ['after'] } });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().error, /taken/);
    assert.deepEqual(f.db.getRuleOrganization('b'), { folderId: acme.id, tags: ['before'] });
    assert.deepEqual(f.db.getIntegration('b'), stored);
    assert.equal(f.db.currentRuleVersion('b'), 1);

    // An enabled rule without connections is refused the same way.
    const noConnections = await f.save({ ...base, id: 'b', enabled: true, organization: { folderId: ops.id, tags: ['after'] } });
    assert.equal(noConnections.statusCode, 400);
    assert.deepEqual(f.db.getRuleOrganization('b'), { folderId: acme.id, tags: ['before'] });
  } finally { await f.close(); }
});

test('an editor save whose rule settings are unchanged but whose organization changes records no revision', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1', name: 'Same' });
    const stored = f.db.getIntegration('r1')!;
    assert.equal(f.db.currentRuleVersion('r1'), 1);

    const response = await f.save({ ...base, id: 'r1', name: 'Same', organization: { folderId: acme.id, tags: ['new'] } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['new'] });
    assert.equal(f.db.currentRuleVersion('r1'), 1, 'no revision');
    assert.equal(f.db.getIntegrationRevision('r1', 2), null);
    // A rule save, so `updatedAt` follows the save (organizing alone, PUT .../organization, never changes it).
    const { updatedAt: _storedAt, ...storedSettings } = stored;
    const { updatedAt: _savedAt, ...savedSettings } = f.db.getIntegration('r1')!;
    assert.deepEqual(savedSettings, storedSettings);
  } finally { await f.close(); }
});

// --- f. acceptance: organizing changes nothing else ---

/** Every integrations column except the two organization columns, plus rowid, and each table the sync reads. */
function syncSnapshot(f: Fixture) {
  const columns = (f.raw.prepare('PRAGMA table_info(integrations)').all() as Array<{ name: string }>).map(column => column.name)
    .filter(name => name !== 'folder_id' && name !== 'org_tags');
  assert.ok(columns.includes('updated_at') && columns.includes('enabled'));
  const rows = (sql: string) => f.raw.prepare(sql).all();
  return {
    integrations: rows(`SELECT rowid AS rowid_, ${columns.join(', ')} FROM integrations ORDER BY rowid`),
    queueJobs: rows('SELECT * FROM queue_jobs ORDER BY rowid'),
    pollingState: rows('SELECT * FROM polling_state ORDER BY rowid'),
    syncLinks: rows('SELECT * FROM sync_links ORDER BY rowid'),
    revisions: rows('SELECT * FROM integration_revisions ORDER BY rowid'),
    listOrder: f.db.listIntegrations().rules.map(rule => rule.id),
    allOrder: f.db.getAllIntegrations().map(rule => rule.id),
    rules: f.db.getAllIntegrations()
  };
}

test('organizing rules changes no setting, job, checkpoint, link, revision, timestamp or list order of two overlapping enabled rules', async () => {
  const f = await fixture();
  try {
    const ids = addConnections(f.db);
    // Same Jira project and issue type on the same connections: the rules overlap.
    for (const [id, name] of [['rule-a', 'Rule A'], ['rule-b', 'Rule B']]) {
      const created = await f.save({ id, name, jiraProjectKey: 'OVER', jiraIssueType: 'Task', enabled: true, ...ids });
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.json().integration.enabled, true);
      assert.equal((await f.save({ id, name: `${name} v2`, jiraProjectKey: 'OVER', jiraIssueType: 'Task', enabled: true, ...ids })).statusCode, 200);
    }
    // Pinned so the list order cannot depend on the second the rows were created in.
    f.raw.prepare("UPDATE integrations SET created_at = '2030-01-01 00:00:00' WHERE id = 'rule-b'").run();
    f.raw.prepare("UPDATE integrations SET created_at = '2029-01-01 00:00:00' WHERE id = 'rule-a'").run();
    for (const id of ['rule-a', 'rule-b']) {
      f.db.pushQueueJob({ id: `job-${id}`, type: 'POLL_SYNC', payload: { integrationId: id, direction: 'JIRA_TO_FRESH', jiraKey: `OVER-${id.length}` }, maxAttempts: 5 });
      f.db.getOrCreatePollingState(id, 'JIRA_TO_FRESH', '2026-01-01T00:00:00.000Z');
    }
    f.db.saveSyncLink({ id: 'pair', integrationId: 'rule-a', jiraIssueId: '1', jiraIssueKey: 'OVER-1', freshTicketId: 11, lastSyncedAt: '', ...ids } as any);

    // Organizing goes through the organization and folder routes only: the editor's save is a rule save (its own test above).
    const before = syncSnapshot(f);
    assert.deepEqual(before.listOrder, ['rule-b', 'rule-a']);
    assert.equal(before.queueJobs.length, 2);
    assert.equal(before.pollingState.length, 2);
    assert.equal(before.syncLinks.length, 1);
    assert.equal(before.revisions.length, 4);

    const customers = await f.createFolder('Customers');
    const internal = await f.createFolder('Internal');
    assert.equal((await f.organize('rule-a', customers.id, ['Prod', 'eu'])).statusCode, 200);
    assert.equal((await f.organize('rule-b', customers.id, ['prod'])).statusCode, 200);
    assert.equal((await f.call('PUT', `/rule-folders/${customers.id}`, { name: 'Customers EU' })).statusCode, 200);
    assert.equal((await f.organize('rule-b', internal.id, ['prod', 'beta', 'x'])).statusCode, 200);
    assert.equal((await f.organize('rule-b', internal.id, ['prod', 'beta'])).statusCode, 200, 'remove one tag');
    assert.equal((await f.organize('rule-a', internal.id, ['eu'])).statusCode, 200, 'move to another folder, drop a tag');
    const mid = await f.list();
    assert.deepEqual(mid.organization['rule-b'], { folderId: internal.id, tags: ['beta', 'prod'] });
    assert.equal((await f.call('DELETE', `/rule-folders/${internal.id}`)).json().rulesMoved, 2);
    assert.equal((await f.call('DELETE', `/rule-folders/${customers.id}`)).json().rulesMoved, 0);

    assert.deepEqual(syncSnapshot(f), before);
    assert.equal(f.db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'OVER-1')?.integrationId, 'rule-a', 'the link still belongs to its rule');
    const after = await f.list();
    assert.deepEqual(after.organization['rule-a'], { folderId: null, tags: ['eu'] });
    assert.deepEqual(after.organization['rule-b'], { folderId: null, tags: ['beta', 'prod'] });
  } finally { await f.close(); }
});

// --- g. deleting a rule ---

test('deleting a rule removes its folder and tags with it, while its folder stays, empty, in the list', async () => {
  const f = await fixture();
  try {
    const acme = await f.createFolder('Acme');
    await f.save({ ...base, id: 'r1' });
    await f.save({ ...base, id: 'r2' });
    await f.organize('r1', acme.id, ['gone']);
    await f.organize('r2', acme.id, ['stays']);

    assert.equal((await f.call('DELETE', '/integrations/r1')).statusCode, 200);
    assert.equal(f.db.getRuleOrganization('r1'), null);
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM integrations WHERE id = 'r1'").get() as any).n, 0);
    let list = await f.list();
    assert.equal('r1' in list.organization, false);
    assert.deepEqual(list.organization.r2, { folderId: acme.id, tags: ['stays'] });

    assert.equal((await f.call('DELETE', '/integrations/r2')).statusCode, 200);
    list = await f.list();
    assert.deepEqual([list.integrations, list.organization], [[], {}]);
    assert.deepEqual(list.folders.map(folder => folder.name), ['Acme'], 'an empty folder is still listed');
    assert.deepEqual((await f.call('DELETE', `/rule-folders/${acme.id}`)).json(), { success: true, rulesMoved: 0 });
  } finally { await f.close(); }
});

// --- h. removing one tag ---

test('removing one tag keeps the other tags, the folder, the links, the revisions and the enabled state', async () => {
  const f = await fixture();
  try {
    const ids = addConnections(f.db);
    const acme = await f.createFolder('Acme');
    assert.equal((await f.save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: true, ...ids, organization: { folderId: acme.id, tags: ['a', 'b', 'c'] } })).statusCode, 200);
    f.db.saveSyncLink({ id: 'pair', integrationId: 'r1', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, lastSyncedAt: '', ...ids } as any);
    const rule = f.db.getIntegration('r1')!;
    const revisions = f.raw.prepare('SELECT * FROM integration_revisions ORDER BY rowid').all();

    const response = await f.organize('r1', acme.id, ['a', 'c']);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().organization, { folderId: acme.id, tags: ['a', 'c'] });
    assert.deepEqual(f.db.getRuleOrganization('r1'), { folderId: acme.id, tags: ['a', 'c'] });
    assert.deepEqual(f.db.getIntegration('r1'), rule);
    assert.equal(f.db.getIntegration('r1')!.enabled, true);
    assert.equal(f.db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')?.integrationId, 'r1');
    assert.deepEqual(f.raw.prepare('SELECT * FROM integration_revisions ORDER BY rowid').all(), revisions);
    assert.deepEqual(f.db.listRuleFolders().map(folder => folder.name), ['Acme']);
  } finally { await f.close(); }
});
