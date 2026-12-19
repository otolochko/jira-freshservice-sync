import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// Folders and tags of the Sync rules page (JFSHD-179, src/web/parts/ruleOrganization.ts), through the built dashboard:
// the folder bar and its counts, the folder and tag filters, the folder dialog, the "Folder and tags" dialog, the tag
// editor and the rule editor's folder and tags. The server side is in ruleOrganization.test.ts.

type Sent = { method: string; url: string; body?: any };
type Answer = { status?: number; body?: unknown };

/** A stand-in for a <dialog>: showModal() and close() toggle `open`. */
const fakeDialog = () => ({ open: false, showModal() { this.open = true; }, close() { this.open = false; } });

function dashboard() {
  const sent: Sent[] = [];
  const notices: Array<[string, string | undefined]> = [];
  const asked: any[] = [];
  /** The answer for `METHOD url`; a request without one is answered with `{}`. */
  const answers: Record<string, Answer> = {};
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } }, getElementById: () => null },
    window: { location: { origin: 'http://localhost' }, addEventListener: () => {} },
    console, clearTimeout, Headers, URL,
    setTimeout: () => 0,
    setInterval: () => 0,
    apiRequest: async (url: string, init: { method?: string; body?: string } = {}) => {
      const method = init.method || 'GET';
      sent.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
      const answer = answers[`${method} ${url}`] ?? {};
      const status = answer.status ?? 200;
      return { ok: status < 400, status, json: async () => answer.body ?? {} };
    },
  });
  const app = loadSyncApp(context);
  app.$nextTick = (fn?: () => void) => { fn?.(); return Promise.resolve(); };
  app.$refs = { ruleFolderDialog: fakeDialog(), ruleOrganizeDialog: fakeDialog() };
  app.notify = (text: string, type?: string) => { notices.push([text, type]); };
  app.askConfirm = async (request: unknown) => { asked.push(request); return answers.confirm?.status !== 0; };
  const mutations = () => sent.filter(r => r.method !== 'GET');
  return { app, sent, mutations, notices, asked, answers };
}

const rule = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', jiraConnectionId: 'j1', freshConnectionId: 'f1', ...over,
});
const FOLDERS = [
  { id: 'fb', name: 'beta team', createdAt: '', updatedAt: '' },
  { id: 'fa', name: 'Alpha', createdAt: '', updatedAt: '' },
  { id: 'f10', name: 'Team 10', createdAt: '', updatedAt: '' },
  { id: 'f2', name: 'Team 2', createdAt: '', updatedAt: '' },
];
/** r1 Alpha+prod, r2 Alpha+prod+eu, r3 beta+eu, r4 no folder+prod, r5 nothing; ghost is unreadable and in Alpha. */
const RULES = [rule('r1', 'One'), rule('r2', 'Two', { enabled: false }), rule('r3', 'Three'), rule('r4', 'Four'), rule('r5', 'Five')];
const ORGANIZATION = {
  r1: { folderId: 'fa', tags: ['prod'] }, r2: { folderId: 'fa', tags: ['eu', 'prod'] }, r3: { folderId: 'fb', tags: ['eu'] },
  r4: { folderId: null, tags: ['prod'] }, r5: { folderId: null, tags: [] }, ghost: { folderId: 'fa', tags: ['prod'] },
};
const LIST = { integrations: RULES, summary: {}, invalid: [{ id: 'ghost', name: 'Ghost', enabled: true }], folders: FOLDERS, organization: ORGANIZATION };

async function loaded() {
  const d = dashboard();
  d.answers['GET /api/integrations'] = { body: LIST };
  d.app.connections = [];
  assert.equal(await d.app.fetchIntegrations(), true);
  d.sent.length = 0;
  return d;
}

const ids = (list: Array<{ id: string }>) => plain(list.map(r => r.id));
const tabs = (app: any) => plain(app.ruleFolderTabs.map((t: any) => [t.id, t.label, t.count]));

test('a reload keeps the folders sorted for display and the organization of every row', async () => {
  const { app } = await loaded();
  assert.deepEqual(plain(app.ruleFolders.map((f: any) => f.name)), ['Alpha', 'beta team', 'Team 2', 'Team 10'], 'by name, letter case ignored, numbers as numbers');
  assert.deepEqual(plain(app.ruleOrganizationOf('r3')), { folderId: 'fb', tags: ['eu'] });
  assert.deepEqual(plain(app.ruleOrganizationOf('ghost')), { folderId: 'fa', tags: ['prod'] }, 'an unreadable row is listed too');
  assert.deepEqual(plain(app.ruleOrganizationOf('nobody')), { folderId: null, tags: [] });
  assert.equal(app.ruleFolderLabel(app.integrations[0]), 'Alpha');
  assert.equal(app.ruleFolderLabel(app.integrations[3]), '');
  // An answer from an older server has neither key.
  const old = dashboard();
  old.answers['GET /api/integrations'] = { body: { integrations: RULES, summary: {}, invalid: [] } };
  await old.app.fetchIntegrations();
  assert.deepEqual(plain(old.app.ruleFolders), []);
  assert.deepEqual(tabs(old.app), [['', 'All rules', 5], ['none', 'No folder', 5]]);
});

test('the folder bar counts every readable rule, whatever the other filters say', async () => {
  const { app } = await loaded();
  const expected = [['', 'All rules', 5], ['none', 'No folder', 2], ['fa', 'Alpha', 2], ['fb', 'beta team', 1], ['f2', 'Team 2', 0], ['f10', 'Team 10', 0]];
  assert.deepEqual(tabs(app), expected, 'the unreadable row is in no count');
  app.ruleSearch = 'one';
  app.ruleStateFilter = 'enabled';
  app.ruleTagFilter = 'eu';
  app.ruleFolderFilter = 'fb';
  assert.deepEqual(tabs(app), expected);
});

test('the folder, tag and name filters combine, and No folder keeps the rules without one', async () => {
  const { app } = await loaded();
  assert.equal(app.ruleFiltersActive, false);
  assert.deepEqual(ids(app.filteredIntegrations), ['r1', 'r2', 'r3', 'r4', 'r5']);

  app.ruleFolderFilter = 'fa';
  assert.deepEqual(ids(app.filteredIntegrations), ['r1', 'r2']);
  assert.equal(app.ruleFiltersActive, true);
  app.ruleFolderFilter = 'none';
  assert.deepEqual(ids(app.filteredIntegrations), ['r4', 'r5']);
  app.ruleFolderFilter = '';
  app.ruleTagFilter = 'eu';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r3']);
  app.ruleFolderFilter = 'fa';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2'], 'folder and tag');
  app.ruleSearch = 'one';
  assert.deepEqual(ids(app.filteredIntegrations), [], 'folder, tag and name');
  app.ruleSearch = ' TWO ';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2']);
  app.ruleStateFilter = 'enabled';
  assert.deepEqual(ids(app.filteredIntegrations), [], 'and the state');
  assert.deepEqual(plain(app.invalidIntegrations.map((r: any) => r.id)), ['ghost'], 'unreadable rows are not filtered');
});

test('the search also matches folder names and rule tags', async () => {
  const { app } = await loaded();
  app.ruleSearch = 'BETA';
  assert.deepEqual(ids(app.filteredIntegrations), ['r3'], 'the folder name, letter case ignored');
  app.ruleSearch = 'eu';
  assert.deepEqual(ids(app.filteredIntegrations), ['r2', 'r3'], 'a tag');
  app.ruleSearch = 'pro';
  assert.deepEqual(ids(app.filteredIntegrations), ['r1', 'r2', 'r4'], 'part of a tag');
  app.ruleSearch = 'team';
  assert.deepEqual(ids(app.filteredIntegrations), ['r3'], 'a folder without rules matches none');
});

test('Clear filters clears the folder and tag filters with the others', async () => {
  const { app } = await loaded();
  app.ruleFolderFilter = 'fa';
  assert.equal(app.ruleFiltersActive, true);
  app.clearRuleFilters();
  assert.equal(app.ruleFiltersActive, false);
  app.ruleTagFilter = 'eu';
  assert.equal(app.ruleFiltersActive, true, 'the tag filter alone counts');
  app.ruleSearch = 'x';
  app.ruleStateFilter = 'disabled';
  app.ruleDirectionFilter = 'JIRA_TO_FRESH';
  app.ruleConnectionFilter = 'j1';
  app.ruleFolderFilter = 'none';
  app.clearRuleFilters();
  assert.deepEqual(plain([app.ruleSearch, app.ruleStateFilter, app.ruleDirectionFilter, app.ruleConnectionFilter, app.ruleFolderFilter, app.ruleTagFilter]), ['', 'all', '', '', '', '']);
  assert.equal(app.ruleFiltersActive, false);
});

test('a reload resets a folder filter whose folder is gone and a tag filter no rule has any more', async () => {
  const d = await loaded();
  const { app } = d;
  app.ruleFolderFilter = 'fb';
  app.ruleTagFilter = 'eu';
  d.answers['GET /api/integrations'] = { body: { ...LIST, folders: FOLDERS.filter(f => f.id !== 'fb'), organization: { ...ORGANIZATION, r3: { folderId: null, tags: [] } } } };
  await app.fetchIntegrations();
  assert.equal(app.ruleFolderFilter, '');
  assert.equal(app.ruleTagFilter, 'eu', 'r2 still has it');
  d.answers['GET /api/integrations'] = { body: { ...LIST, organization: { r1: { folderId: 'fa', tags: [] } } } };
  await app.fetchIntegrations();
  assert.equal(app.ruleTagFilter, '');
  app.ruleFolderFilter = 'none';
  await app.fetchIntegrations();
  assert.equal(app.ruleFolderFilter, 'none', 'No folder is not a folder id');
  // A failed reload keeps the lists and the filters.
  app.ruleFolderFilter = 'fa';
  d.answers['GET /api/integrations'] = { status: 500 };
  assert.equal(await app.fetchIntegrations(), false);
  assert.equal(app.ruleFolderFilter, 'fa');
});

test('a reload without the folder chosen in the open editor or dialog makes it No folder, as their selects then show', async () => {
  const d = await loaded();
  const { app } = d;
  app.wizardFolderId = 'fb';
  app.organizeFolderId = 'fb';
  d.answers['GET /api/integrations'] = { body: { ...LIST, folders: FOLDERS.filter(f => f.id !== 'fb') } };
  await app.fetchIntegrations();
  assert.equal(app.wizardFolderId, '');
  assert.equal(app.organizeFolderId, '');
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: null, tags: [] }, 'the next save sends no folder, never the deleted id');
  // A folder that still exists stays chosen.
  app.wizardFolderId = 'fa';
  app.organizeFolderId = 'f2';
  await app.fetchIntegrations();
  assert.equal(app.wizardFolderId, 'fa');
  assert.equal(app.organizeFolderId, 'f2');
});

test('the tag choices list every tag in use with its rule count', async () => {
  const { app } = await loaded();
  assert.deepEqual(plain(app.ruleTagChoices), [{ tag: 'eu', count: 2 }, { tag: 'prod', count: 3 }], 'readable rules only, by tag');
  assert.deepEqual(plain(dashboard().app.ruleTagChoices), []);
});

test('tag input: normalized, split on a comma, duplicates ignored, limits enforced with the server\'s texts', () => {
  const { app } = dashboard();
  const editor = () => app.ruleTagEditors.organize;
  app.resetRuleTagEditor('organize', []);

  editor().input = '  Prod   EU ';
  assert.equal(app.commitRuleTagInput('organize'), true);
  assert.deepEqual(plain(editor().tags), ['prod eu']);
  assert.equal(editor().input, '', 'the input is cleared');

  assert.equal(app.addRuleTags('organize', 'b, A,, a ,PROD EU'), true);
  assert.deepEqual(plain(editor().tags), ['a', 'b', 'prod eu'], 'comma split, lower case, each once, sorted by code point');

  editor().input = '   ';
  assert.equal(app.commitRuleTagInput('organize'), true, 'blank input adds nothing and is no error');
  assert.equal(editor().error, '');

  // A comma in the input adds what came before the last one and keeps the rest.
  editor().input = 'x,y,z';
  app.onRuleTagInput('organize');
  assert.deepEqual(plain(editor().tags), ['a', 'b', 'prod eu', 'x', 'y']);
  assert.equal(editor().input, 'z');
  editor().input = 'q,';
  app.onRuleTagInput('organize');
  assert.equal(editor().input, '');
  assert.deepEqual(plain(editor().tags), ['a', 'b', 'prod eu', 'q', 'x', 'y']);

  app.removeRuleTag('organize', 'q');
  assert.deepEqual(plain(editor().tags), ['a', 'b', 'prod eu', 'x', 'y']);

  // Too long: refused with the server's text, nothing added (all or nothing), the input stays for editing.
  editor().input = 'fine, ' + 'x'.repeat(33);
  assert.equal(app.commitRuleTagInput('organize'), false);
  assert.equal(editor().error, 'Rule tags must be at most 32 characters');
  assert.deepEqual(plain(editor().tags), ['a', 'b', 'prod eu', 'x', 'y']);
  assert.equal(editor().input, 'fine, ' + 'x'.repeat(33));
  app.onRuleTagInput('organize');
  assert.equal(editor().error, '', 'typing clears the error');
  assert.equal(app.addRuleTags('organize', 'a\u0007b'), false);
  assert.equal(editor().error, 'Rule tags must not contain commas or control characters');
  assert.equal(app.addRuleTags('organize', 'x'.repeat(32)), true, '32 characters are allowed');
  assert.equal(editor().error, '');

  // At most 20 tags; a tag already there is no new one.
  app.resetRuleTagEditor('organize', Array.from({ length: 20 }, (_, i) => 'tag' + String(i).padStart(2, '0')));
  assert.equal(editor().tags.length, 20);
  assert.equal(app.addRuleTags('organize', 'tag00, TAG19'), true, 'duplicates at the limit are fine');
  assert.equal(app.addRuleTags('organize', 'extra'), false);
  assert.equal(editor().error, 'A rule can have at most 20 tags');
  assert.equal(editor().tags.length, 20);

  // The two editors are independent.
  app.resetRuleTagEditor('wizard', ['w']);
  app.removeRuleTag('organize', 'tag00');
  assert.deepEqual(plain(app.ruleTagEditors.wizard.tags), ['w']);
});

test('"Folder and tags" opens on the rule\'s folder and tags and saves them with PUT, adding a tag still being typed', async () => {
  const d = await loaded();
  const { app } = d;
  app.openRuleOrganize(app.integrations[1]);
  assert.equal(app.$refs.ruleOrganizeDialog.open, true);
  assert.equal(app.organizeFolderId, 'fa');
  assert.deepEqual(plain(app.ruleTagEditors.organize.tags), ['eu', 'prod']);

  app.organizeFolderId = 'fb';
  app.ruleTagEditors.organize.input = ' New Tag ';
  app.removeRuleTag('organize', 'eu');
  d.answers['PUT /api/integrations/r2/organization'] = { body: { success: true } };
  await app.saveRuleOrganization();
  assert.deepEqual(d.mutations(), [{ method: 'PUT', url: '/api/integrations/r2/organization', body: { folderId: 'fb', tags: ['new tag', 'prod'] } }]);
  assert.equal(app.$refs.ruleOrganizeDialog.open, false);
  assert.deepEqual(d.sent.filter(r => r.method === 'GET').map(r => r.url), ['/api/integrations'], 'the list is reloaded');
  assert.deepEqual(d.notices, [['Folder and tags saved for Two', undefined]]);
  assert.equal(app.organizeBusy, false);

  // No folder is sent as null; a rule without organization opens empty.
  app.openRuleOrganize(app.integrations[4]);
  assert.equal(app.organizeFolderId, '');
  d.sent.length = 0;
  await app.saveRuleOrganization();
  assert.deepEqual(d.mutations()[0].body, { folderId: null, tags: [] });
});

test('"Folder and tags": a refusal stays in the dialog, and a tag the server would refuse sends nothing', async () => {
  const d = await loaded();
  const { app } = d;
  app.openRuleOrganize(app.integrations[0]);
  d.answers['PUT /api/integrations/r1/organization'] = { status: 409, body: { error: 'The selected folder no longer exists; reload the page and choose another folder' } };
  await app.saveRuleOrganization();
  assert.equal(app.organizeError, 'The selected folder no longer exists; reload the page and choose another folder');
  assert.equal(app.$refs.ruleOrganizeDialog.open, true);
  assert.deepEqual(d.notices, []);
  assert.equal(app.organizeBusy, false);

  d.sent.length = 0;
  app.ruleTagEditors.organize.input = 'a'.repeat(40);
  await app.saveRuleOrganization();
  assert.deepEqual(d.mutations(), []);
  assert.equal(app.ruleTagEditors.organize.error, 'Rule tags must be at most 32 characters');
  // Reopening starts clean.
  app.openRuleOrganize(app.integrations[0]);
  assert.equal(app.organizeError, '');
  assert.equal(app.ruleTagEditors.organize.error, '');
  assert.equal(app.ruleTagEditors.organize.input, '');
});

test('the folder dialog creates and renames: the name is normalized, the server\'s refusal stays inside, success closes, reloads and says so', async () => {
  const d = await loaded();
  const { app } = d;
  app.openRuleFolderDialog();
  assert.equal(app.$refs.ruleFolderDialog.open, true);
  assert.deepEqual(plain([app.ruleFolderMode, app.ruleFolderName]), ['create', '']);

  app.ruleFolderName = '   ';
  await app.saveRuleFolder();
  assert.equal(app.ruleFolderError, 'Folder name must not be blank');
  app.ruleFolderName = 'x'.repeat(65);
  await app.saveRuleFolder();
  assert.equal(app.ruleFolderError, 'Folder name must be at most 64 characters');
  assert.deepEqual(d.mutations(), []);

  app.ruleFolderName = '  alpha ';
  d.answers['POST /api/rule-folders'] = { status: 409, body: { error: 'A folder named "alpha" already exists' } };
  await app.saveRuleFolder();
  assert.deepEqual(d.mutations(), [{ method: 'POST', url: '/api/rule-folders', body: { name: 'alpha' } }]);
  assert.equal(app.ruleFolderError, 'A folder named "alpha" already exists');
  assert.equal(app.$refs.ruleFolderDialog.open, true);
  assert.equal(app.ruleFolderBusy, false);

  d.sent.length = 0;
  app.ruleFolderName = 'Ops   Desk';
  d.answers['POST /api/rule-folders'] = { status: 201, body: { success: true, folder: { id: 'new' } } };
  await app.saveRuleFolder();
  assert.deepEqual(d.mutations(), [{ method: 'POST', url: '/api/rule-folders', body: { name: 'Ops Desk' } }]);
  assert.equal(app.$refs.ruleFolderDialog.open, false);
  assert.deepEqual(d.notices, [['Folder "Ops Desk" created', undefined]]);
  assert.deepEqual(d.sent.filter(r => r.method === 'GET').map(r => r.url), ['/api/integrations']);
  assert.equal(app.ruleFolderFilter, '', 'the new folder is not selected');

  // Rename: opens on the folder's name; a change of letter case alone is sent.
  d.sent.length = 0;
  app.openRuleFolderDialog(FOLDERS[1]);
  assert.deepEqual(plain([app.ruleFolderMode, app.ruleFolderId, app.ruleFolderName, app.ruleFolderError]), ['rename', 'fa', 'Alpha', '']);
  app.ruleFolderName = 'ALPHA';
  d.answers['PUT /api/rule-folders/fa'] = { body: { success: true } };
  await app.saveRuleFolder();
  assert.deepEqual(d.mutations(), [{ method: 'PUT', url: '/api/rule-folders/fa', body: { name: 'ALPHA' } }]);
  assert.equal(d.notices.at(-1)![0], 'Folder renamed to "ALPHA"');
  assert.equal(app.$refs.ruleFolderDialog.open, false);
});

test('Delete folder asks first, naming the folder and the rules that move, then deletes, resets its filter and reports', async () => {
  const d = await loaded();
  const { app } = d;
  app.ruleFolderFilter = 'fa';
  d.answers['DELETE /api/rule-folders/fa'] = { body: { success: true, rulesMoved: 3 } };
  await app.deleteRuleFolder(FOLDERS[1]);
  assert.equal(d.asked.length, 1);
  const question = d.asked[0];
  assert.equal(question.title, 'Delete folder "Alpha"');
  assert.equal(question.message, '3 rules in this folder will move to No folder.', 'the unreadable row moves too');
  assert.deepEqual(plain(question.details), [
    'Includes 1 unreadable rule, which the folder bar does not count',
    'Their settings, tags, links, history and on/off state stay as they are',
    'Nothing changes in Jira or Freshworks',
  ], 'the count differs from the folder bar\'s 2, and the question says why');
  assert.equal(question.confirmLabel, 'Delete folder');
  assert.equal(question.tone, 'danger');
  assert.deepEqual(d.mutations(), [{ method: 'DELETE', url: '/api/rule-folders/fa' }]);
  assert.equal(app.ruleFolderFilter, '');
  assert.deepEqual(d.notices, [['Folder "Alpha" deleted; 3 rules moved to No folder', undefined]]);
  assert.deepEqual(d.sent.filter(r => r.method === 'GET').map(r => r.url), ['/api/integrations', '/api/integrations'], 'reloaded before the question and after the delete');

  // A filter on another folder stays; one rule reads in the singular; an empty folder says so.
  app.ruleFolderFilter = 'f2';
  d.answers['DELETE /api/rule-folders/fb'] = { body: { success: true, rulesMoved: 1 } };
  await app.deleteRuleFolder(FOLDERS[0]);
  assert.equal(d.asked[1].message, '1 rule in this folder will move to No folder.');
  assert.equal(d.asked[1].details.length, 2, 'no unreadable rule, no extra line');
  assert.equal(app.ruleFolderFilter, 'f2', 'a filter on another folder stays');
  await app.deleteRuleFolder({ id: 'f2', name: 'Team 2' });
  assert.equal(d.asked[2].message, 'No rule is in this folder.');
});

test('declining Delete folder, and a folder another session deleted, send nothing', async () => {
  const d = await loaded();
  const { app } = d;
  d.answers.confirm = { status: 0 };
  await app.deleteRuleFolder(FOLDERS[1]);
  assert.equal(d.asked.length, 1);
  assert.deepEqual(d.mutations(), []);
  assert.deepEqual(d.notices, []);

  d.answers['GET /api/integrations'] = { body: { ...LIST, folders: [] } };
  await app.deleteRuleFolder(FOLDERS[1]);
  assert.equal(d.asked.length, 1, 'no question about a folder that is gone');
  assert.deepEqual(d.notices, [['Folder "Alpha" no longer exists', 'error']]);
  assert.deepEqual(d.mutations(), []);

  d.answers['GET /api/integrations'] = { body: LIST };
  d.answers.confirm = { status: 200 };
  d.answers['DELETE /api/rule-folders/fa'] = { status: 404, body: { error: 'Folder not found' } };
  await app.deleteRuleFolder(FOLDERS[1]);
  assert.deepEqual(d.notices.at(-1), ['Folder not found', 'error']);
});

test('the rule editor: a new rule starts in the selected folder, an edit and a copy take the rule\'s folder and tags', async () => {
  const { app } = await loaded();
  app.openWizardNew();
  assert.equal(app.wizardFolderId, '');
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: null, tags: [] });
  app.wizardOpen = false;

  app.ruleFolderFilter = 'none';
  app.openWizardNew();
  assert.equal(app.wizardFolderId, '', 'No folder is not a folder');
  app.ruleFolderFilter = 'gone';
  app.openWizardNew();
  assert.equal(app.wizardFolderId, '');
  app.ruleFolderFilter = 'fb';
  app.ruleTagFilter = 'eu';
  app.openWizardNew();
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: 'fb', tags: [] }, 'the tag filter is not copied');
  assert.equal(app.wizardForm.organization, undefined, 'never part of the form');
  assert.equal(app.isWizardDirty(), false);

  app.openWizardEdit(app.integrations[1]);
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: 'fa', tags: ['eu', 'prod'] });
  assert.equal(app.wizardForm.organization, undefined);
  assert.equal('folderId' in app.wizardForm || 'orgTags' in app.wizardForm, false);
  assert.equal(app.isWizardDirty(), false);

  app.openWizardDuplicate(app.integrations[2]);
  assert.equal(app.wizardDuplicate, true);
  assert.equal(app.wizardForm.id, undefined);
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: 'fb', tags: ['eu'] });
  assert.equal(app.isWizardDirty(), false, 'the copy opens clean');

  app.openWizardEdit(app.integrations[4]);
  assert.deepEqual(plain(app.wizardOrganization()), { folderId: null, tags: [] });
});

test('the rule editor saves the folder and tags beside the rule, and a pending tag is added first', async () => {
  const d = await loaded();
  const { app } = d;
  app.openWizardEdit(app.integrations[0]);
  app.wizardFolderId = 'fb';
  app.ruleTagEditors.wizard.input = 'Staging';
  d.answers['POST /api/integrations'] = { body: { success: true } };
  await app.saveWizardIntegration();
  const [post] = d.mutations();
  assert.equal(post.method, 'POST');
  assert.equal(post.url, '/api/integrations');
  assert.deepEqual(post.body.organization, { folderId: 'fb', tags: ['prod', 'staging'] });
  assert.equal(post.body.id, 'r1');
  assert.equal(app.wizardOpen, false);

  // A tag the server would refuse stops the save at the General stage.
  d.sent.length = 0;
  d.notices.length = 0;
  app.openWizardEdit(app.integrations[0]);
  app.wizardTab = 'statuses';
  app.ruleTagEditors.wizard.input = 'x'.repeat(33);
  await app.saveWizardIntegration();
  assert.deepEqual(d.mutations(), []);
  assert.equal(app.wizardTab, 'general');
  assert.deepEqual(d.notices, [['Rule tags must be at most 32 characters', 'error']]);
  assert.equal(app.wizardOpen, true);
});

test('a refused save that names the organization or the folder shows the General stage', async () => {
  const { app } = await loaded();
  app.wizardTab = 'fields';
  const text = app.wizardRequestError({ error: 'The selected folder no longer exists; reload the page and choose another folder' }, 'Failed');
  assert.match(text, /folder no longer exists/);
  assert.equal(app.wizardTab, 'general');
  app.wizardTab = 'fields';
  app.wizardRequestError({ error: 'Invalid request body', details: { fields: { 'organization.tags': ['Too many'] } } }, 'Failed');
  assert.equal(app.wizardTab, 'general');
});

test('the unsaved-changes check sees a folder or tag change and names the General stage', async () => {
  const { app } = await loaded();
  app.openWizardEdit(app.integrations[0]);
  assert.equal(app.isWizardDirty(), false);
  app.wizardFolderId = 'fb';
  assert.equal(app.isWizardDirty(), true);
  app.wizardFolderId = 'fa';
  assert.equal(app.isWizardDirty(), false);
  app.ruleTagEditors.wizard.tags = ['prod', 'more'];
  assert.equal(app.isWizardDirty(), true);

  const asked: any[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  await app.requestCloseWizard();
  assert.deepEqual(plain(asked[0].details), ['Changed: General & direction']);
  assert.equal(app.wizardOpen, true);
  app.removeRuleTag('wizard', 'more');
  assert.equal(app.isWizardDirty(), false);

  // A tag still being typed is a change, as Save would add it; blank input or a tag the rule has is none.
  app.ruleTagEditors.wizard.input = ' , ';
  assert.equal(app.isWizardDirty(), false, 'blank input');
  app.ruleTagEditors.wizard.input = ' PROD';
  assert.equal(app.isWizardDirty(), false, 'a tag the rule has');
  app.ruleTagEditors.wizard.input = 'Night Shift';
  assert.equal(app.isWizardDirty(), true, 'a new tag, not yet added');
  await app.requestCloseWizard();
  assert.deepEqual(plain(asked[1].details), ['Changed: General & direction']);
  assert.equal(app.wizardOpen, true);
  app.ruleTagEditors.wizard.input = 'x'.repeat(33);
  assert.equal(app.isWizardDirty(), true, 'text Save would refuse is unsaved input too');
});

test('a preview of the draft and a toggle never carry the folder or tags', async () => {
  const d = await loaded();
  const { app } = d;
  app.openWizardEdit(app.integrations[1]);
  assert.equal('organization' in app.wizardPayload(), false, 'the draft payload has none');

  d.answers['POST /api/integrations'] = { body: { success: true } };
  d.sent.length = 0;
  app.fetchStats = async () => true;
  await app.toggleIntegration(app.integrations[1]);
  const [post] = d.mutations();
  assert.equal(post.url, '/api/integrations');
  assert.equal(post.body.enabled, true);
  assert.equal('organization' in post.body, false);
  assert.deepEqual(Object.keys(post.body).sort(), Object.keys(RULES[1]).sort(), 'the rule row as it is');
});

test('the markup: folder bar, tag filter, rule card, dialogs and the editor fields', () => {
  const html = dashboardHtml;
  // The folder bar is one radio group; New folder is always there, Rename and Delete only for a real folder.
  assert.match(html, /role="radiogroup" aria-label="Folders"/);
  assert.match(html, /<template x-for="choice in ruleFolderTabs"/);
  assert.match(html, /:aria-checked="ruleFolderFilter === choice\.id \? 'true' : 'false'"/);
  assert.match(html, /@click="openRuleFolderDialog\(\)"[\s\S]*?New folder/);
  assert.match(html, /x-show="selectedRuleFolder"[^>]*@click="openRuleFolderDialog\(selectedRuleFolder\)"[\s\S]*?Rename folder/);
  assert.match(html, /x-show="selectedRuleFolder"[^>]*@click="deleteRuleFolder\(selectedRuleFolder\)"[\s\S]*?Delete folder/);
  // The tag filter.
  assert.match(html, /<label for="rules-tag"[^>]*>Rule tag<\/label>\s*<select id="rules-tag" x-model="ruleTagFilter"/);
  // The rule card: folder, tag chips that set the tag filter, and the action.
  assert.match(html, /<template x-for="tag in ruleOrganizationOf\(item\.id\)\.tags"[\s\S]*?@click="ruleTagFilter = tag"/);
  assert.match(html, /@click="openRuleOrganize\(item\)"[\s\S]*?Folder and tags/);
  assert.match(html, /x-text="ruleFolderLabel\(item\)"/);
  // Both dialogs are forms with their own submit, an autofocus-first field where there is a text field, an alert and Cancel.
  for (const [ref, submit] of [['ruleFolderDialog', 'saveRuleFolder()'], ['ruleOrganizeDialog', 'saveRuleOrganization()']]) {
    const start = html.indexOf(`<dialog x-ref="${ref}"`);
    assert.ok(start > 0, ref);
    const dialog = html.slice(start, html.indexOf('</dialog>', start));
    assert.ok(dialog.includes(`@submit.prevent="${submit}"`), ref);
    assert.match(dialog, /role="alert"/, ref);
    assert.match(dialog, /type="button" @click="\$refs\.\w+\.close\(\)"[^>]*>Cancel<\/button>/, ref);
    assert.match(dialog, /type="submit"/, ref);
  }
  assert.match(html, /<input id="rule-folder-name"[^>]*maxlength="64"[^>]*autofocus/);
  assert.match(html, /<input id="rule-organize-tags"[^>]*list="rule-tag-suggestions"[^>]*@keydown\.enter\.prevent="commitRuleTagInput\('organize'\)"/);
  assert.match(html, /<datalist id="rule-tag-suggestions">/);
  assert.match(html, /they are not sent to Jira or Freshworks and are not Jira labels or Freshworks tags/i);
  // The rule editor's General stage: its folder and tag editor.
  assert.match(html, /<select id="wizard-folder" x-model="wizardFolderId"/);
  assert.match(html, /<input id="wizard-tags"[^>]*list="rule-tag-suggestions"[^>]*@keydown\.enter\.prevent="commitRuleTagInput\('wizard'\)"/);
  assert.ok(html.indexOf('id="wizard-folder"') > html.indexOf('id="wizard-slug"'), 'below the config slug');
});
