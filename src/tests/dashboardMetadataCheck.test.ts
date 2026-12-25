import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The "Check settings" dialog of a sync rule and the Inbox section "Settings to review" (JFSHD-161,
// src/web/parts/metadataCheck.ts): opening only reads the stored result, Check now runs one check per rule at a time,
// late answers are dropped, and a finding opens the rule editor at its stage.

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
  const dialog = fakeDialog();
  app.$refs = { metadataCheckDialog: dialog };
  const reloads: string[] = [];
  app.fetchHealth = async () => { reloads.push('health'); };
  app.fetchInbox = async () => { reloads.push('inbox'); };
  const opened: string[] = [];
  app.openWizardEdit = (item: { id: string }) => { opened.push('edit ' + item.id); app.wizardTab = 'general'; };
  app.openWizardFieldsStage = async () => { opened.push('fields stage'); app.wizardTab = 'fields'; };
  return { app, context, requests, dialog, reloads, opened };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const rule = { id: 'i 1', name: 'Service desk', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f' };
const other = { ...rule, id: 'i2', name: 'Other' };
const URL_1 = '/api/integrations/i%201/metadata-check';

const finding = (stage: string, setting = 'Status row 3 (Waiting ⟷ 6)') =>
  ({ catalogue: 'jiraStatuses', setting, message: 'Jira has no status "Waiting".', action: 'Choose another status', stage });
const catalogue = (status: string, extra: Record<string, unknown> = {}) =>
  ({ catalogue: 'jiraStatuses', title: 'Jira statuses', status, reason: null, readAt: '2026-12-24T08:00:00.000Z', ...extra });
const check = (findings: unknown[] = [], catalogues: unknown[] = [catalogue('CHECKED')]) =>
  ({ checkedAt: '2026-12-24T08:00:00.000Z', requests: 12, findings, catalogues });
const view = (stored: unknown, extra: Record<string, unknown> = {}) => ({ check: stored, current: stored !== null, running: false, ...extra });

test('opening the dialog only reads the stored result', async () => {
  const d = dashboard(() => ({ data: view(check([finding('statuses')])) }));
  d.app.openMetadataCheck(rule);
  assert.deepEqual(d.dialog.calls, ['showModal']);
  assert.equal(d.app.metadataCheckLoading, true);
  assert.equal(d.app.metadataCheckResult, null);
  await flush();
  assert.deepEqual(d.requests, [{ method: 'GET', url: URL_1 }]);
  assert.equal(d.app.metadataCheckLoading, false);
  assert.equal(d.app.metadataCheckResult.findings.length, 1);
  assert.equal(d.app.metadataCheckRunBlocked, false);
  assert.equal(d.app.metadataCheckStatusText, '');
  assert.deepEqual(d.reloads, []);
});

test('a rule never checked, and a failed load', async () => {
  const never = dashboard(() => ({ data: view(null) }));
  never.app.openMetadataCheck(rule);
  await flush();
  assert.equal(never.app.metadataCheckResult, null);
  assert.equal(never.app.metadataCheckView.current, false);

  const failed = dashboard(() => ({ ok: false, status: 404, data: { error: 'Integration not found' } }));
  failed.app.openMetadataCheck(rule);
  await flush();
  assert.equal(failed.app.metadataCheckError, 'The last check could not be loaded: Integration not found.');
  assert.equal(failed.app.metadataCheckView, null);
  assert.equal(failed.app.metadataCheckLoading, false);
});

test('the texts of the findings, the lists and their states', () => {
  const { app } = dashboard();
  const checked = catalogue('CHECKED');
  const partial = catalogue('PARTIAL', { reason: 'Only the first 20 pages were read.' });
  const refused = catalogue('NOT_CHECKED', { reason: 'Access was refused (HTTP 403).', readAt: null });
  const rejected = catalogue('NOT_CHECKED', { reason: 'The credentials were rejected (HTTP 401).' });

  assert.equal(app.metadataNoFindingsText(check([], [checked])), 'Every checked setting still exists in Jira and Freshworks');
  assert.equal(app.metadataNoFindingsText(check([], [checked, partial])), 'Nothing missing was found, but 1 list was not checked completely');
  assert.equal(app.metadataNoFindingsText(check([], [checked, partial, refused])), 'Nothing missing was found, but 2 lists were not checked completely');
  assert.deepEqual([checked, partial, refused].map(app.metadataStateLabel), ['Checked', 'Checked in part', 'Not checked']);
  assert.deepEqual([partial, refused, rejected, checked].map(app.metadataAccessRefused), [false, true, true, false]);

  app.healthAgo = (iso: string) => 'at ' + iso;
  assert.equal(app.metadataLastReadText(rejected), 'Last read at 2026-12-24T08:00:00.000Z; its findings are from then');
  assert.equal(app.metadataLastReadText(refused), '', 'never read');
  assert.equal(app.metadataLastReadText(partial), '', 'read now');
  assert.deepEqual(['general', 'features', 'filters', 'statuses', 'priorities', 'fields'].map(stage => app.metadataStageButton({ stage })),
    ['Open general settings', 'Open features', 'Open filters', 'Open status matrix', 'Open priority matrix', 'Open field mappings']);
});

test('Check now sends one POST, shows its result and reloads health, and the Inbox only when it is shown', async () => {
  const answer = deferred<Answer>();
  const d = dashboard((_url, init) => (init.method === 'POST' ? answer.promise : { data: view(null) }));
  d.app.openMetadataCheck(rule);
  await flush();
  const running = d.app.runMetadataCheck();
  assert.equal(d.app.metadataCheckRunning, true);
  assert.equal(d.app.metadataCheckRunBlocked, true);
  assert.match(d.app.metadataCheckStatusText, /^Checking…/);
  await d.app.runMetadataCheck();
  assert.equal(d.requests.filter(r => r.method === 'POST').length, 1, 'no second run of the same rule');
  answer.resolve({ data: view(check([finding('statuses')])) });
  await running;
  assert.deepEqual(d.requests, [{ method: 'GET', url: URL_1 }, { method: 'POST', url: URL_1 }]);
  assert.equal(d.app.metadataCheckResult.findings.length, 1);
  assert.equal(d.app.metadataCheckRunning, false);
  assert.deepEqual(d.reloads, ['health']);

  d.app.tab = 'inbox';
  await d.app.runMetadataCheck();
  assert.deepEqual(d.reloads, ['health', 'health', 'inbox']);
});

test('a failed run says why, keeps the stored result and reloads it', async () => {
  const d = dashboard((_url, init) => (init.method === 'POST'
    ? { ok: false, status: 409, data: { error: 'The rule or a connection changed during the check; run it again' } }
    : { data: view(check(), { current: false }) }));
  d.app.openMetadataCheck(rule);
  await flush();
  await d.app.runMetadataCheck();
  await flush();
  assert.equal(d.app.metadataCheckRunError, 'The check failed: The rule or a connection changed during the check; run it again.');
  assert.deepEqual(d.requests.map(r => r.method), ['GET', 'POST', 'GET']);
  assert.equal(d.app.metadataCheckResult.requests, 12);
  assert.equal(d.app.metadataCheckRunning, false);
  assert.deepEqual(d.reloads, ['health']);
  // Reopening starts without the old error.
  d.app.closeMetadataCheck();
  d.app.openMetadataCheck(rule);
  assert.equal(d.app.metadataCheckRunError, '');
});

test('a rule without both connections cannot be checked, and a check running on the server blocks the button', async () => {
  const d = dashboard(() => ({ data: view(null) }));
  d.app.openMetadataCheck({ ...rule, freshConnectionId: '' });
  await flush();
  assert.equal(d.app.metadataCheckRunBlocked, true);
  assert.equal(d.app.metadataCheckStatusText, 'The rule needs a Jira and a Freshworks connection');
  await d.app.runMetadataCheck();
  assert.deepEqual(d.requests.map(r => r.method), ['GET']);

  const busy = dashboard(() => ({ data: view(null, { running: true }) }));
  busy.app.openMetadataCheck(rule);
  await flush();
  assert.equal(busy.app.metadataCheckRunBlocked, true);
  assert.equal(busy.app.metadataCheckStatusText, 'A check of this rule is running. Open this dialog again to see its result.');
  await busy.app.runMetadataCheck();
  assert.deepEqual(busy.requests.map(r => r.method), ['GET']);
});

test('late answers of a closed or reopened dialog are dropped', async () => {
  const first = deferred<Answer>();
  const d = dashboard(url => (url === URL_1 ? first.promise : { data: view(null) }));
  d.app.openMetadataCheck(rule);
  d.app.closeMetadataCheck();
  assert.deepEqual(d.dialog.calls, ['showModal', 'close']);
  assert.equal(d.app.metadataCheckRule, null);
  d.app.openMetadataCheck(other);
  await flush();
  first.resolve({ data: view(check([finding('statuses')])) });
  await flush();
  assert.equal(d.app.metadataCheckRule.id, 'i2');
  assert.equal(d.app.metadataCheckResult, null);
});

test('a run goes on after its dialog is closed: the rule stays blocked, other rules do not, and its answer lands only on its own rule', async () => {
  const answers = [deferred<Answer>(), deferred<Answer>()];
  let posts = 0;
  const d = dashboard((_url, init) => (init.method === 'POST' ? answers[posts++].promise : { data: view(null) }));
  d.app.openMetadataCheck(rule);
  await flush();
  const running = d.app.runMetadataCheck();
  d.app.closeMetadataCheck();

  d.app.openMetadataCheck(other);
  await flush();
  assert.equal(d.app.metadataCheckRunBlocked, false, 'another rule can be checked');
  d.app.closeMetadataCheck();
  d.app.openMetadataCheck(rule);
  await flush();
  assert.equal(d.app.metadataCheckRunBlocked, true, 'the closed run still blocks its rule');
  await d.app.runMetadataCheck();
  assert.equal(posts, 1);

  answers[0].resolve({ data: view(check([finding('statuses')])) });
  await running;
  assert.equal(d.app.metadataCheckResult.findings.length, 1, 'the reopened dialog of the same rule gets the result');
  assert.equal(d.app.metadataCheckRunBlocked, false);
  assert.deepEqual(d.reloads, ['health']);

  // Answered while the dialog is closed: nothing is shown, health still reloads.
  const second = d.app.runMetadataCheck();
  d.app.closeMetadataCheck();
  answers[1].resolve({ ok: false, status: 409, data: { error: 'A settings check of this rule is already running' } });
  await second;
  assert.equal(d.app.metadataCheckRunError, '');
  assert.equal(d.app.metadataCheckView, null);
  assert.deepEqual(plain(d.app.metadataCheckRuns), {});
  assert.deepEqual(d.reloads, ['health', 'health']);
});

test('a finding button closes the dialog and opens the rule editor at its stage', async () => {
  const d = dashboard(() => ({ data: view(check([finding('statuses')])) }));
  d.app.integrations = [rule];
  for (const stage of ['general', 'features', 'filters', 'statuses', 'priorities', 'fields']) {
    d.app.openMetadataCheck(rule);
    d.opened.length = 0;
    d.app.openMetadataStage(rule.id, stage);
    assert.equal(d.dialog.open, false);
    assert.equal(d.app.metadataCheckRule, null);
    assert.equal(d.app.wizardTab, stage);
    assert.deepEqual(d.opened, stage === 'fields' ? ['edit i 1', 'fields stage'] : ['edit i 1']);
  }
  d.app.tab = 'inbox';
  d.opened.length = 0;
  d.app.openMetadataStage('gone', 'statuses');
  assert.equal(d.app.tab, 'integrations');
  assert.deepEqual(d.opened, []);
});

test('the real editor opens at the stage of the finding', () => {
  const d = dashboard();
  const app = loadSyncApp(d.context);
  app.$nextTick = async () => {};
  app.integrations = [{ ...rule, jiraProjectKey: 'SD', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [], fieldMappings: [] }];
  app.openMetadataStage(rule.id, 'priorities');
  assert.equal(app.wizardOpen, true);
  assert.equal(app.wizardTab, 'priorities');
  assert.equal(app.wizardForm.id, rule.id);
});

const item = (findings: unknown[], incomplete: unknown[] = []) =>
  ({ integrationId: rule.id, integrationName: rule.name, checkedAt: '2026-12-24T08:00:00.000Z', findings, incomplete });

test('an Inbox row shows five findings, the rest apart, and one line of the incomplete lists', () => {
  const { app } = dashboard();
  const seven = Array.from({ length: 7 }, (_, i) => finding('statuses', 'Status row ' + (i + 1)));
  assert.deepEqual(app.inboxMetadataFirst(item(seven)).map((f: { setting: string }) => f.setting), ['Status row 1', 'Status row 2', 'Status row 3', 'Status row 4', 'Status row 5']);
  assert.deepEqual(app.inboxMetadataRest(item(seven)).map((f: { setting: string }) => f.setting), ['Status row 6', 'Status row 7']);
  assert.equal(app.inboxMetadataRest(item(seven.slice(0, 5))).length, 0);
  assert.equal(app.inboxMetadataIncomplete(item(seven)), '');
  assert.equal(app.inboxMetadataIncomplete(item(seven, [catalogue('PARTIAL'), catalogue('NOT_CHECKED', { title: 'Freshworks agents' })])),
    'Not checked completely: Jira statuses, Freshworks agents');
});

test('Check settings of an Inbox row opens the dialog, or the rules tab when the rule is not loaded', async () => {
  const d = dashboard(() => ({ data: view(null) }));
  d.app.integrations = [rule];
  d.app.openInboxMetadataCheck(rule.id);
  await flush();
  assert.equal(d.dialog.open, true);
  assert.deepEqual(d.requests, [{ method: 'GET', url: URL_1 }]);
  d.app.closeMetadataCheck();
  d.app.tab = 'inbox';
  d.app.openInboxMetadataCheck('gone');
  assert.equal(d.app.tab, 'integrations');
  assert.equal(d.requests.length, 1);
});

test('the Overview and the health popover name the new group', () => {
  const { app } = dashboard();
  app.health = { inbox: { total: 2, counts: { system: 0, rules: 0, metadata: 2, polling: 0, intents: 0, links: 0, jobs: 0 } } };
  assert.deepEqual(plain(app.attentionGroups), ['2 outdated rules']);
  assert.equal(app.healthAreaTab('metadata'), 'inbox');
  assert.equal(app.healthAreaLabel('metadata'), 'Inbox');
});

test('other overlays and jumps treat the open dialog as one', () => {
  const { app } = dashboard();
  app.$refs = { metadataCheckDialog: { open: true } };
  assert.equal(app.queueOverlayOpen(), true);
  app.openErrorHint({ action: { kind: 'rule', stage: 'statuses' } }, rule.id);
  assert.equal(app.tab, 'dashboard');
  app.$refs.paletteDialog = fakeDialog();
  app.openPalette();
  assert.equal(app.$refs.paletteDialog.open, false);
});

// --- Markup ------------------------------------------------------------------

interface Tag { name: string; attrs: Record<string, string>; dialog: string | null; dialogDepth: number; inside: string[] }

function tags(): Tag[] {
  const found: Tag[] = [];
  const stack: Array<{ name: string; attrs: Record<string, string> }> = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      const dialogs = stack.filter(t => t.name === 'dialog');
      found.push({ name, attrs, dialog: dialogs.at(-1)?.attrs.id ?? null, dialogDepth: dialogs.length,
        inside: stack.map(t => t.attrs.id || t.attrs['aria-labelledby'] || t.name) });
      stack.push({ name, attrs });
    },
    onclosetag() { stack.pop(); },
  }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  return found;
}

test('the dialog is top level, closes like the history dialog and sends nothing from the markup but Check now', () => {
  const all = tags();
  const dialog = all.find(t => t.attrs['x-ref'] === 'metadataCheckDialog')!;
  assert.equal(dialog.dialogDepth, 0);
  assert.equal(dialog.attrs['@close'], 'onMetadataCheckClosed()');
  assert.equal(dialog.attrs['@click.self'], 'closeMetadataCheck()');
  assert.equal(dialog.attrs['aria-labelledby'], 'metadata-check-title');
  const inside = all.filter(t => t.dialog === 'metadata-check-dialog');
  assert.ok(inside.some(t => t.attrs.id === 'metadata-check-title'));
  assert.deepEqual(inside.filter(t => t.name === 'button').map(t => t.attrs['@click']),
    ['closeMetadataCheck()', 'openMetadataStage(metadataCheckRule.id, finding.stage)', 'closeMetadataCheck()', 'runMetadataCheck()']);
});

test('the rule row has Check settings, and the Inbox section follows the blocked rules', () => {
  const all = tags();
  const row = all.find(t => t.attrs['@click'] === 'openMetadataCheck(item)')!;
  assert.equal(row.attrs[':aria-label'], "'Check settings of ' + (item.name || item.jiraProjectKey)");

  const sections = all.filter(t => t.name === 'section' && t.inside.includes('inbox-page')).map(t => t.attrs['aria-labelledby']);
  assert.equal(sections.indexOf('inbox-metadata-heading'), sections.indexOf('inbox-rules-heading') + 1);
  const section = all.find(t => t.attrs['aria-labelledby'] === 'inbox-metadata-heading')!;
  assert.equal(section.attrs['x-show'], "inbox.counts.metadata > 0 || inbox.unavailable.includes('metadata')");
  const inside = all.filter(t => t.inside.includes('inbox-metadata-heading'));
  assert.ok(inside.some(t => t.attrs['x-show'] === "inbox.unavailable.includes('metadata')"));
  assert.deepEqual(inside.filter(t => t.name === 'button').map(t => t.attrs['@click']),
    ["openDiagnostic('metadata', item)", 'openInboxMetadataCheck(item.integrationId)', 'openMetadataStage(item.integrationId, item.findings[0].stage)']);
});
