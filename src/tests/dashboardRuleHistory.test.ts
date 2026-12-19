import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The rule history dialog (JFSHD-127, src/web/parts/ruleHistory.ts): revisions newest first, older pages, late answers,
// Restore behind a confirmation, and the rule editor's change note, which is sent beside the rule and never stored in it.

type Answer = { ok?: boolean; status?: number; data?: unknown };
type Handler = (url: string, init: { method?: string; body?: string }) => Answer | Promise<Answer>;

/** A stand-in for a <dialog>: showModal() and close() toggle `open`, like the browser's. */
function fakeDialog() {
  const calls: string[] = [];
  return {
    open: false,
    calls,
    showModal() { this.open = true; calls.push('showModal'); },
    close() { this.open = false; calls.push('close'); },
  };
}

function dashboard(handler: Handler = () => ({ data: {} })) {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    const { ok = true, status, data = {} } = await handler(url, init);
    return { ok, status: status ?? (ok ? 200 : 400), json: async () => data };
  };
  const notices: Array<[string, string?]> = [];
  const asked: Array<{ title: string; message: string; details: string[] }> = [];
  const answer = { value: true };
  const loaded: string[] = [];
  app.notify = (text: string, type?: string) => { notices.push([text, type]); };
  app.askConfirm = async (request: { title: string; message: string; details: string[] }) => { asked.push(request); return answer.value; };
  const dialog = fakeDialog();
  app.$refs = { ruleHistoryDialog: dialog };
  for (const name of ['fetchIntegrations', 'fetchConnections', 'fetchStats']) app[name] = async () => { loaded.push(name); return true; };
  return { app, context, requests, notices, asked, answer, loaded, dialog };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const rule = { id: 'i 1', name: 'Service desk', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL' };
const other = { ...rule, id: 'i2', name: 'Other' };
const revision = (version: number, overrides: Record<string, unknown> = {}) => ({
  version, kind: 'UPDATE', actor: 'session:abcd1234', summary: 'Changed: Field mappings', note: null, restoredVersion: null,
  createdAt: '2026-12-01 10:00:00', changes: [{ field: 'fieldMappings', label: 'Field mappings', before: [], after: [{ jiraField: 'summary' }], added: [{ jiraField: 'summary' }], removed: [] }],
  restorable: true, ...overrides,
});
const page = (versions: number[], nextBefore: number | null, currentVersion = 5) => ({
  integrationId: 'i 1', currentVersion, nextBefore,
  revisions: versions.map(v => revision(v, v === currentVersion ? { restorable: false } : {})),
});

test('History opens the dialog modal and loads the newest revisions of the rule', async () => {
  const d = dashboard(() => ({ data: page([5, 4, 3], 3) }));
  d.app.openRuleHistory(rule);
  assert.deepEqual(d.dialog.calls, ['showModal']);
  assert.equal(d.app.ruleHistoryLoading, true);
  await flush();
  assert.deepEqual(d.requests, [{ method: 'GET', url: '/api/integrations/i%201/revisions?limit=20' }]);
  assert.deepEqual(d.app.ruleHistoryRevisions.map((r: { version: number }) => r.version), [5, 4, 3]);
  assert.equal(d.app.ruleHistoryCurrentVersion, 5);
  assert.equal(d.app.ruleHistoryBefore, 3);
  assert.equal(d.app.ruleHistoryLoading, false);
  assert.equal(d.app.ruleHistoryError, '');
  assert.equal(d.app.revisionKindLabel('ROLLBACK'), 'Restore');
  assert.equal(d.app.revisionKindLabel('APPLY'), 'Apply');
  assert.equal(d.app.revisionMeta(revision(6, { restoredVersion: 2 })), 'session:abcd1234 · ' + d.app.formatDate('2026-12-01 10:00:00') + ' · restored v2');
  d.app.toggleRevision(4);
  assert.equal(d.app.ruleHistoryExpanded[4], true);
});

test('"Load older" continues below the last version, appends without duplicates and stops at the end', async () => {
  const d = dashboard(url => (url.includes('before=3') ? { data: page([3, 2, 1], null) } : { data: page([5, 4, 3], 3) }));
  d.app.openRuleHistory(rule);
  await flush();
  await d.app.loadOlderRuleHistory();
  assert.equal(d.requests[1].url, '/api/integrations/i%201/revisions?limit=20&before=3');
  assert.deepEqual(d.app.ruleHistoryRevisions.map((r: { version: number }) => r.version), [5, 4, 3, 2, 1]);
  assert.equal(d.app.ruleHistoryBefore, null);
  await d.app.loadOlderRuleHistory();
  assert.equal(d.requests.length, 2, 'nothing older to load');
});

test('a late answer for a closed dialog or another rule is dropped', async () => {
  const first = deferred<Answer>();
  const d = dashboard(url => (url.startsWith('/api/integrations/i%201/') ? first.promise : { data: { ...page([7], null, 7), integrationId: 'i2' } }));
  d.app.openRuleHistory(rule);
  d.app.closeRuleHistory();
  assert.deepEqual(d.dialog.calls, ['showModal', 'close']);
  assert.equal(d.app.ruleHistoryRule, null);
  d.app.openRuleHistory(other);
  await flush();
  first.resolve({ data: page([5, 4], 4) });
  await flush();
  assert.equal(d.app.ruleHistoryRule.id, 'i2');
  assert.deepEqual(d.app.ruleHistoryRevisions.map((r: { version: number }) => r.version), [7]);
  assert.equal(d.app.ruleHistoryCurrentVersion, 7);

  // An older page that arrives after the dialog closed changes nothing either.
  const older = deferred<Answer>();
  const e = dashboard(url => (url.includes('before=') ? older.promise : { data: page([5, 4], 4) }));
  e.app.openRuleHistory(rule);
  await flush();
  const loading = e.app.loadOlderRuleHistory();
  e.dialog.close();
  e.app.onRuleHistoryClosed();
  older.resolve({ data: page([3], null) });
  await loading;
  assert.deepEqual(plain(e.app.ruleHistoryRevisions), []);
  assert.equal(e.app.ruleHistoryLoadingOlder, false);
});

test('a failed load says why instead of an empty history', async () => {
  const d = dashboard(() => ({ ok: false, status: 404, data: { error: 'Integration not found' } }));
  d.app.openRuleHistory(rule);
  await flush();
  assert.equal(d.app.ruleHistoryError, 'The history could not be loaded: Integration not found.');
  assert.deepEqual(plain(d.app.ruleHistoryRevisions), []);
  assert.equal(d.app.ruleHistoryLoading, false);
});

test('Restore asks first, sends the change note, then reloads the rules and the history', async () => {
  let restored = false;
  const d = dashboard((url, init) => {
    if (init.method === 'POST') { restored = true; return { data: { success: true, version: 6 } }; }
    return { data: restored ? page([6, 5, 4], null, 6) : page([5, 4], null) };
  });
  d.app.openRuleHistory(rule);
  await flush();
  d.app.integrations = [{ ...rule, name: 'Service desk (renamed)' }];
  d.app.ruleHistoryNote = '  Undo the priority change  ';
  await d.app.restoreRevision(d.app.ruleHistoryRevisions[1]);
  assert.equal(d.asked.length, 1);
  assert.equal(d.asked[0].message, 'Restore version 4 of Service desk?');
  assert.ok(d.asked[0].details.includes('Writes nothing to Jira or Freshworks and does not undo changes already made there'));
  assert.ok(d.asked[0].details.includes('Keeps the current connections, config slug, folder and tags, and on/off state (enabled)'));
  assert.ok(d.asked[0].details.includes('Saved as a new version (v6); the history is kept'));
  assert.deepEqual(plain(d.requests.filter(r => r.method === 'POST')), [
    { method: 'POST', url: '/api/integrations/i%201/revisions/4/rollback', body: { changeNote: 'Undo the priority change' } },
  ]);
  assert.deepEqual(d.notices, [['Restored v4 of Service desk as v6', undefined]]);
  assert.deepEqual(d.loaded, ['fetchIntegrations', 'fetchConnections', 'fetchStats']);
  assert.equal(d.app.ruleHistoryNote, '');
  assert.equal(d.app.ruleHistoryRestoring, false);
  assert.equal(d.app.ruleHistoryRule.name, 'Service desk (renamed)', 'the dialog follows the rule as now stored');
  assert.deepEqual(d.app.ruleHistoryRevisions.map((r: { version: number }) => r.version), [6, 5, 4]);
  assert.equal(d.app.ruleHistoryCurrentVersion, 6);
});

test('Restore stays disabled until the history is reloaded after a restore', async () => {
  const reload = deferred<Answer>();
  let gets = 0;
  const d = dashboard((_url, init) => {
    if (init.method === 'POST') return { data: { success: true, version: 6 } };
    return ++gets === 1 ? { data: page([5, 4], null) } : reload.promise;
  });
  d.app.openRuleHistory(rule);
  await flush();
  const restoring = d.app.restoreRevision(d.app.ruleHistoryRevisions[1]);
  await flush();
  // The history reload is still pending: the stale list must not offer another restore.
  assert.equal(d.app.ruleHistoryRestoring, true);
  await d.app.restoreRevision(d.app.ruleHistoryRevisions[1]);
  assert.equal(d.asked.length, 1, 'a second restore is not even asked while the list is stale');
  reload.resolve({ data: page([6, 5, 4], null, 6) });
  await restoring;
  assert.equal(d.app.ruleHistoryRestoring, false);
  assert.equal(d.app.ruleHistoryCurrentVersion, 6);
  assert.equal(d.requests.filter(r => r.method === 'POST').length, 1);
});

test('a refused restore says why and keeps the note; a revision that is not restorable sends nothing', async () => {
  const d = dashboard((_url, init) => (init.method === 'POST'
    ? { ok: false, status: 409, data: { error: 'Revision 4 matches the current configuration' } }
    : { data: page([5, 4], null) }));
  d.app.openRuleHistory(rule);
  await flush();
  d.app.ruleHistoryNote = 'note';
  await d.app.restoreRevision(d.app.ruleHistoryRevisions[1]);
  assert.deepEqual(d.notices, [['Revision 4 matches the current configuration', 'error']]);
  assert.equal(d.app.ruleHistoryNote, 'note');
  await d.app.restoreRevision(d.app.ruleHistoryRevisions[0]);
  assert.equal(d.asked.length, 1, 'the current version is not restorable: not even asked');
  assert.equal(d.requests.filter(r => r.method === 'POST').length, 1);
});

test('a declined restore, or one whose dialog closed while asking, sends nothing', async () => {
  const d = dashboard(() => ({ data: page([5, 4], null) }));
  d.app.openRuleHistory(rule);
  await flush();
  d.answer.value = false;
  await d.app.restoreRevision(d.app.ruleHistoryRevisions[1]);
  assert.equal(d.asked.length, 1);
  assert.deepEqual(d.requests.filter(r => r.method !== 'GET'), []);
  assert.deepEqual(d.loaded, []);
  assert.equal(d.app.ruleHistoryRestoring, false);

  const e = dashboard(() => ({ data: page([5, 4], null) }));
  e.app.openRuleHistory(rule);
  await flush();
  const question = deferred<boolean>();
  e.app.askConfirm = () => question.promise;
  const restoring = e.app.restoreRevision(e.app.ruleHistoryRevisions[1]);
  e.app.closeRuleHistory();
  question.resolve(true);
  await restoring;
  assert.deepEqual(e.requests.filter(r => r.method !== 'GET'), []);
});

// --- The rule editor's change note -------------------------------------------------------------------

test('the change note is sent with the save beside the rule, never in the form, and is reset on open and after a save', async () => {
  const d = dashboard(() => ({ data: { success: true } }));
  for (const name of Object.keys(d.app)) {
    if (/^fetch[A-Z]|^load[A-Z]/.test(name) && typeof d.app[name] === 'function') d.app[name] = async () => true;
  }
  d.app.$nextTick = (fn?: () => void) => { fn?.(); return Promise.resolve(); };
  d.app.wizardChangeNote = 'left over';
  d.app.openWizardEdit({ ...rule, jiraProjectKey: 'SD', jiraIssueType: 'Task' });
  assert.equal(d.app.wizardChangeNote, '', 'opening the editor clears it');
  d.app.wizardChangeNote = '  Add the priority mapping  ';
  assert.equal(d.app.isWizardDirty(), false, 'a note alone is not an unsaved change');
  assert.equal('changeNote' in d.app.wizardForm, false);
  assert.equal('changeNote' in d.app.wizardPayload(), false, 'the draft preview and the unsaved-changes check never see it');
  await d.app.saveWizardIntegration();
  const saved = d.requests.find(r => r.method === 'POST')!;
  assert.equal(saved.url, '/api/integrations');
  assert.equal((saved.body as { changeNote: string }).changeNote, 'Add the priority mapping');
  assert.equal((saved.body as { id: string }).id, 'i 1');
  assert.equal(d.app.wizardChangeNote, '', 'cleared after the save');
  assert.equal(d.app.wizardOpen, false);

  d.app.wizardChangeNote = 'typed in a copy';
  d.app.openWizardDuplicate({ ...rule, jiraProjectKey: 'SD', jiraIssueType: 'Task' });
  assert.equal(d.app.wizardChangeNote, '');
  d.app.wizardChangeNote = 'typed in a new rule';
  d.app.openWizardNew();
  assert.equal(d.app.wizardChangeNote, '');
});

test('a refused save keeps the change note for the next try', async () => {
  const d = dashboard(() => ({ ok: false, status: 400, data: { error: 'Invalid request body' } }));
  d.app.wizardForm = { name: 'R', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {} };
  d.app.wizardChangeNote = 'why';
  await d.app.saveWizardIntegration();
  assert.equal(d.app.wizardChangeNote, 'why');
});

// --- Markup ----------------------------------------------------------------------------------------

interface Tag { name: string; attrs: Record<string, string>; dialog: string | null; dialogDepth: number }

function tags(): Tag[] {
  const found: Tag[] = [];
  const dialogs: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, dialog: dialogs.at(-1) ?? null, dialogDepth: dialogs.length });
      if (name === 'dialog') dialogs.push(attrs.id);
    },
    onclosetag(name) { if (name === 'dialog') dialogs.pop(); },
  });
  parser.write(html);
  parser.end();
  return found;
}

test('markup: History sits between Edit and Duplicate; the dialog is top-level before the palette and the confirmation', () => {
  const all = tags();
  const rowActions = all.filter(t => t.name === 'button' && /^(openWizardEdit|openRuleHistory|openWizardDuplicate)\(item\)$/.test(t.attrs['@click'] || ''));
  assert.deepEqual(rowActions.map(t => t.attrs['@click']), ['openWizardEdit(item)', 'openRuleHistory(item)', 'openWizardDuplicate(item)']);

  const dialogs = all.filter(t => t.name === 'dialog');
  const history = dialogs.find(t => t.attrs['x-ref'] === 'ruleHistoryDialog')!;
  assert.equal(history.attrs.id, 'rule-history-dialog');
  assert.equal(history.dialogDepth, 0, 'never nested');
  assert.equal(dialogs.indexOf(history), dialogs.length - 3, 'right before the palette and the confirmation');
  assert.equal(history.attrs['@close'], 'onRuleHistoryClosed()');
  assert.equal(history.attrs['@click.self'], 'closeRuleHistory()', 'a click on the backdrop, never inside the panel, closes it');
  assert.equal(history.attrs['@click'], undefined);
  const inside = all.filter(t => t.dialog === 'rule-history-dialog');
  const restore = inside.find(t => t.attrs['@click'] === 'restoreRevision(revision)')!;
  assert.equal(restore.attrs['x-show'], 'revision.restorable');
  assert.equal(restore.attrs[':disabled'], '!!ruleHistoryRestoring');
  assert.equal(inside.find(t => t.attrs.id === 'rule-history-note')?.attrs['x-model'], 'ruleHistoryNote');
  assert.ok(inside.some(t => t.attrs['@click'] === 'loadOlderRuleHistory()'));
  assert.ok(inside.some(t => t.attrs['x-text'] === 'previewValue(change.before)') && inside.some(t => t.attrs['x-text'] === 'previewValue(change.after)'));

  const note = all.find(t => t.attrs.id === 'wizard-change-note')!;
  assert.equal(note.dialog, 'wizard-dialog');
  assert.equal(note.attrs['x-model'], 'wizardChangeNote');
  assert.equal(note.attrs.maxlength, '500');
});

test('markup: the title names the open rule, and a changed list setting shows its counts only when it has any', () => {
  const inside = tags().filter(t => t.dialog === 'rule-history-dialog');
  const title = inside.find(t => t.attrs.id === 'rule-history-title')!;
  const counts = inside.find(t => t.attrs['x-text'] === 'ruleChangeCounts(change)')!;
  assert.equal(counts.attrs['x-show'], 'ruleChangeCounts(change)');
  const { app, context } = dashboard();
  const run = (expression: string, scope: Record<string, unknown> = {}) => {
    context.app = app;
    context.scope = scope;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };
  assert.equal(run(title.attrs['x-text']), 'History: ');
  app.ruleHistoryRule = rule;
  assert.equal(run(title.attrs['x-text']), 'History: Service desk');
  const change = (over: Record<string, unknown>) => ({ change: { field: 'f', label: 'F', before: null, after: null, ...over } });
  for (const [over, text] of [
    [{}, ''],
    [{ added: [], removed: [] }, ''],
    [{ added: [1, 2], removed: [] }, '+2 added'],
    [{ removed: [1] }, '1 removed'],
    [{ added: [1], removed: [1, 2, 3] }, '+1 added, 3 removed'],
  ] as const) {
    assert.equal(run(counts.attrs['x-text'], change(over)), text, JSON.stringify(over));
    assert.equal(Boolean(run(counts.attrs['x-show'], change(over))), text !== '', JSON.stringify(over));
  }
});
