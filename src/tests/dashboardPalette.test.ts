import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The command palette (JFSHD-122, src/web/parts/palette.ts): Ctrl+K or ⌘K opens one top-level <dialog> that searches
// the tabs, rules and connections already loaded and the synced pairs (GET /api/links?q=&limit=8). It opens only while
// no other dialog is open, closes before it acts and only navigates; Manual sync is a prefill of the form, never a send.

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

type Timer = { fn: () => void; ms: number; cleared: boolean };

function dashboard() {
  const timers: Timer[] = [];
  const requests: Array<{ method: string; url: string }> = [];
  const focused: string[] = [];
  const scrolled: string[] = [];
  const popover = { hidden: 0, hidePopover() { this.hidden++; } };
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      hidden: false,
      documentElement: { classList: { contains: () => false } },
      getElementById: (id: string) => (id === 'health-popover' ? popover : { scrollIntoView: () => scrolled.push(id), focus: () => focused.push(id) }),
    },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id?: number) => { if (id) timers[id - 1].cleared = true; },
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url });
    return jsonRes({ links: [] });
  };
  app.notify = () => {};
  const palette = fakeDialog();
  const confirm = fakeDialog();
  app.$refs = { manualSyncDialog: fakeDialog(), paletteDialog: palette, confirmDialog: confirm, manualSyncButton: { focus: () => focused.push('manualSyncButton') } };
  app.$nextTick = (fn?: () => void) => { fn?.(); return Promise.resolve(); };
  /** Runs the timers still pending (the search pause). */
  const runTimers = () => {
    for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn();
  };
  return { app, context, palette, confirm, popover, timers, runTimers, requests, focused, scrolled };
}

const jsonRes = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

/** A keydown event; `prevented` records preventDefault(). */
function key(name: string, modifiers: Record<string, boolean | string> = {}) {
  return { key: name, code: /^[a-z]$/i.test(name) ? 'Key' + name.toUpperCase() : name, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, ...modifiers, prevented: false, preventDefault() { this.prevented = true; } };
}

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'i1', name: 'Service desk', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'cj', freshConnectionId: 'cf', direction: 'BIDIRECTIONAL', ...over,
});
const jiraConnection = { id: 'cj', type: 'jira', name: 'Jira prod', createdAt: '', updatedAt: '', usedBy: [], config: { baseUrl: 'https://acme.atlassian.net' } };
const freshConnection = { id: 'cf', type: 'fresh', name: 'Helpdesk', createdAt: '', updatedAt: '', usedBy: [], config: { domain: 'acme.freshservice.com' } };
const pair = (over: Record<string, unknown> = {}) => ({
  id: 'l1', integrationId: 'i1', integrationName: 'Service desk', jiraIssueKey: 'SD-1', freshTicketId: 105, lastSyncedAt: '',
  jiraUrl: null, freshUrl: null, state: 'ACTIVE', pending: [], missingRemote: null, ...over,
});

/** The entries of the palette as [section, label, kind, target]. */
const entries = (app: any) => plain(app.paletteItems).map((item: any) => [item.section, item.label, item.kind, item.target]);

// --- Hotkey ------------------------------------------------------------------------

test('Ctrl+K and ⌘K open the palette once with showModal and prevent the browser shortcut; the hotkey closes it again', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    for (const name of ['k', 'K']) {
      const { app, palette, popover } = dashboard();
      const open = key(name, { [modifier]: true });
      app.onPaletteHotkey(open);
      assert.equal(open.prevented, true, `${modifier} ${name}`);
      assert.deepEqual(palette.calls, ['showModal']);
      assert.equal(popover.hidden, 1, 'the health popover is hidden first');

      app.paletteQuery = 'sd';
      const close = key(name, { [modifier]: true });
      app.onPaletteHotkey(close);
      assert.equal(close.prevented, true);
      assert.deepEqual(palette.calls, ['showModal', 'close']);
      assert.equal(app.paletteQuery, '', 'closing resets the palette');
    }
  }
});

test('with a non-Latin layout the physical K key opens the palette; a Latin layout keeps its own letter', () => {
  for (const layoutKey of ['л', 'κ']) {
    const { app, palette } = dashboard();
    const event = key(layoutKey, { ctrlKey: true, code: 'KeyK' });
    app.onPaletteHotkey(event);
    assert.equal(event.prevented, true, layoutKey);
    assert.deepEqual(palette.calls, ['showModal'], layoutKey);
  }
  // Dvorak: the physical K key types 't', so Ctrl+T stays the browser's.
  const { app, palette } = dashboard();
  const dvorak = key('t', { ctrlKey: true, code: 'KeyK' });
  app.onPaletteHotkey(dvorak);
  assert.equal(dvorak.prevented, false);
  assert.deepEqual(palette.calls, []);
});

test('other keys, key repeat, IME composition, Shift and Alt are ignored and keep the browser default', () => {
  const { app, palette } = dashboard();
  for (const event of [
    key('k'), key('j', { ctrlKey: true }), key('k', { ctrlKey: true, repeat: true }), key('k', { metaKey: true, isComposing: true }),
    key('k', { ctrlKey: true, altKey: true }), key('Enter', { ctrlKey: true }),
    // Ctrl+Shift+K is Firefox's Web Console; Shift with a non-Latin layout too.
    key('K', { ctrlKey: true, shiftKey: true }), key('K', { metaKey: true, shiftKey: true }), key('Л', { ctrlKey: true, shiftKey: true, code: 'KeyK' }),
  ]) {
    app.onPaletteHotkey(event);
    assert.equal(event.prevented, false, JSON.stringify(event));
  }
  assert.deepEqual(palette.calls, []);
});

test('the palette is refused while another dialog is open, after a login redirect and while logging out', () => {
  for (const blocker of ['wizardOpen', 'connectionModalOpen', 'fieldSettingsModalOpen', 'importModalOpen', 'csvLinkOpen', 'previewModalOpen', 'routingModalOpen', 'migrationDetailsModalOpen', 'ruleHistory', 'diagnostic', 'ruleFolder', 'ruleOrganize', 'confirm', 'loggingOut']) {
    const { app, palette, confirm, popover } = dashboard();
    if (blocker === 'confirm') confirm.open = true;
    else if (blocker === 'ruleHistory') app.$refs.ruleHistoryDialog = { open: true };
    else if (blocker === 'diagnostic') app.$refs.diagnosticDialog = { open: true };
    else if (blocker === 'ruleFolder') app.$refs.ruleFolderDialog = { open: true };
    else if (blocker === 'ruleOrganize') app.$refs.ruleOrganizeDialog = { open: true };
    else app[blocker] = true;
    const event = key('k', { ctrlKey: true });
    app.onPaletteHotkey(event);
    assert.equal(event.prevented, false, blocker);
    assert.equal(app.openPalette(), false, blocker);
    assert.deepEqual(palette.calls, [], blocker);
    assert.equal(popover.hidden, 0, blocker);
  }

  const { context } = dashboard();
  const redirected = context.syncApp({ request: async () => jsonRes({}), redirectToLogin: () => {}, redirecting: true });
  const palette = fakeDialog();
  redirected.$refs = { paletteDialog: palette };
  const event = key('k', { ctrlKey: true });
  redirected.onPaletteHotkey(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(palette.calls, []);

  // Without the dialog element nothing opens.
  const bare = dashboard();
  bare.app.$refs = {};
  const missing = key('k', { metaKey: true });
  bare.app.onPaletteHotkey(missing);
  assert.equal(missing.prevented, false);
  assert.equal(bare.app.openPalette(), false);
});

test('a close event after the palette was opened again keeps the new search', () => {
  const { app, palette } = dashboard();
  app.openPalette();
  app.paletteQuery = 'sd';
  app.onPaletteClosed();
  assert.equal(app.paletteQuery, 'sd');
  palette.open = false; // Esc or the backdrop closed it
  app.onPaletteClosed();
  assert.equal(app.paletteQuery, '');
});

// --- Entries ---------------------------------------------------------------------------

test('entries come in groups (pages, rules, connections, pairs, actions) and every search term filters them', () => {
  const { app } = dashboard();
  app.integrations = [rule(), rule({ id: 'i2', name: 'Operations', jiraProjectKey: 'OPS', enabled: false })];
  app.invalidIntegrations = [{ id: 'bad', name: 'Broken', enabled: true }];
  app.connections = [jiraConnection, freshConnection];

  const all = plain(app.paletteItems);
  assert.deepEqual(all.map((item: any) => item.index), all.map((_: unknown, i: number) => i), 'indexes follow the order');
  assert.deepEqual(plain(app.paletteGroups).map((g: any) => [g.label, g.items.length]), [['Pages', 10], ['Rules', 3], ['Connections', 2]]);
  assert.deepEqual(entries(app).slice(10), [
    ['Rules', 'Service desk', 'rule', 'i1'],
    ['Rules', 'Operations', 'rule', 'i2'],
    ['Rules', 'Broken', 'page', 'integrations'],
    ['Connections', 'Jira prod (acme.atlassian.net)', 'connection', 'cj'],
    ['Connections', 'Helpdesk (acme.freshservice.com)', 'connection', 'cf'],
  ]);
  assert.deepEqual(all.slice(10).map((item: any) => item.detail), ['SD', 'OPS · Disabled', 'Configuration cannot be read', 'Jira', 'Freshworks']);

  for (const query of ['  Audit LOGS ', 'Activity logs']) {
    app.paletteQuery = query;
    assert.deepEqual(entries(app), [['Pages', 'Activity logs', 'page', 'logs']]);
  }
  app.paletteQuery = 'manual sync';
  assert.deepEqual(entries(app), [['Actions', 'Manual sync', 'manualSync', '']]);
  app.paletteQuery = 'ops';
  assert.deepEqual(entries(app), [['Rules', 'Operations', 'rule', 'i2']], 'by project key');
  app.paletteQuery = 'broken';
  assert.deepEqual(entries(app), [['Rules', 'Broken', 'page', 'integrations']], 'an invalid rule only opens the Integrations tab');
  app.paletteQuery = 'freshworks';
  assert.deepEqual(entries(app), [['Connections', 'Helpdesk (acme.freshservice.com)', 'connection', 'cf']], 'by connection type');
  app.paletteQuery = 'links';
  assert.deepEqual(entries(app), [['Pages', 'Synced issues', 'page', 'links']], 'by tab id');
  app.paletteQuery = 'nothing here';
  assert.deepEqual(entries(app), []);
  assert.deepEqual(plain(app.paletteGroups), []);
});

test('a Jira key or a Freshworks ID offers Manual sync after the pairs the search found', () => {
  const { app } = dashboard();
  app.paletteQuery = 'sd-101';
  assert.deepEqual(entries(app), [['Actions', 'Manual sync SD-101', 'manualSync', 'SD-101']]);
  app.paletteQuery = '#42';
  assert.deepEqual(entries(app), [['Actions', 'Manual sync #42', 'manualSync', '42']]);
  app.paletteQuery = '42';
  assert.deepEqual(entries(app), [['Actions', 'Manual sync #42', 'manualSync', '42']]);
  app.paletteLinks = [pair({ jiraIssueKey: 'SD-42' }), pair({ id: 'l2', integrationName: null, jiraIssueKey: 'OPS-7', freshTicketId: 42, state: 'NEEDS_REVIEW' })];
  assert.deepEqual(entries(app), [
    ['Synced pairs', 'SD-42 ⟷ #105', 'pair', 'l1'],
    ['Synced pairs', 'OPS-7 ⟷ #42', 'pair', 'l2'],
    ['Actions', 'Manual sync #42', 'manualSync', '42'],
  ]);
  assert.deepEqual(plain(app.paletteItems).map((item: any) => item.detail).slice(0, 2), ['Service desk · Active', 'Needs review']);
  for (const query of ['SD', 'SD-', '#0', '0', 'SD-1 x', '#4 2']) {
    app.paletteLinks = [];
    app.paletteQuery = query;
    assert.equal(plain(app.paletteItems).some((item: any) => item.kind === 'manualSync'), false, query);
  }
});

// --- Pair search -----------------------------------------------------------------------

test('the pair search waits for a pause, sends one encoded GET with limit=8 and lists the answer', async () => {
  const { app, context, timers, runTimers, requests } = dashboard();
  app.openPalette();
  app.paletteQuery = 'S';
  app.onPaletteInput();
  assert.equal(timers.length, 0, 'one character sends nothing');
  assert.equal(app.paletteLinksLoading, false);
  app.paletteQuery = 'sd-1';
  app.onPaletteInput();
  app.paletteQuery = ' SD-1 & #2/' + 'x'.repeat(120) + ' ';
  app.onPaletteInput();
  assert.deepEqual(timers.map(t => [t.ms, t.cleared]), [[300, true], [300, false]], 'typing restarts the pause');
  assert.equal(app.paletteLinksLoading, true);
  assert.equal(requests.length, 0);

  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url });
    return jsonRes({ links: [pair(), pair({ id: 'l2' })], total: 2 });
  };
  runTimers();
  await settle();
  const q = ('SD-1 & #2/' + 'x'.repeat(120)).slice(0, 100);
  assert.deepEqual(requests, [{ method: 'GET', url: '/api/links?q=' + encodeURIComponent(q) + '&limit=8' }]);
  assert.equal(q.length, 100);
  assert.deepEqual(plain(app.paletteLinks).map((row: any) => row.id), ['l1', 'l2']);
  assert.equal(app.paletteLinksLoading, false);

  // A new query drops the old pairs at once; a query shorter than two characters searches nothing.
  app.paletteQuery = 'a';
  app.onPaletteInput();
  assert.deepEqual(plain(app.paletteLinks), []);
  assert.equal(app.paletteLinksLoading, false);
  runTimers();
  await settle();
  assert.equal(requests.length, 1);
});

test('a late answer is dropped after closing the palette or a newer query', async () => {
  for (const after of ['close', 'escape', 'type'] as const) {
    const { app, palette, context, runTimers } = dashboard();
    const answers: Array<ReturnType<typeof deferred<unknown>>> = [];
    context.apiRequest = () => { answers.push(deferred()); return answers.at(-1)!.promise; };
    app.openPalette();
    app.paletteQuery = 'SD-1';
    app.onPaletteInput();
    runTimers();
    assert.equal(answers.length, 1, after);
    if (after === 'close') app.closePalette();
    if (after === 'escape') { palette.open = false; app.onPaletteClosed(); }
    if (after === 'type') { app.paletteQuery = 'SD-2'; app.onPaletteInput(); }
    answers[0].resolve(jsonRes({ links: [pair()] }));
    await settle();
    assert.deepEqual(plain(app.paletteLinks), [], after);
    assert.equal(app.paletteLinksError, '', after);
    assert.equal(app.paletteLinksLoading, after === 'type', `${after}: the newer search is still waiting`);
  }

  // A pause still running when the palette closes sends nothing.
  const { app, runTimers, requests } = dashboard();
  app.openPalette();
  app.paletteQuery = 'SD-1';
  app.onPaletteInput();
  app.closePalette();
  runTimers();
  await settle();
  assert.deepEqual(requests, []);
});

test('a failed search shows a short text, a 401 nothing; no rejection escapes', async () => {
  for (const [answer, error] of [[jsonRes({ error: 'x' }, 500), 'Synced pairs could not be searched'], [jsonRes({}, 401), ''], ['throw', 'Synced pairs could not be searched']] as const) {
    const { app, context, runTimers } = dashboard();
    context.apiRequest = async () => { if (answer === 'throw') throw new Error('offline'); return answer; };
    app.openPalette();
    app.paletteQuery = 'SD-1';
    app.onPaletteInput();
    runTimers();
    await settle();
    assert.equal(app.paletteLinksError, error);
    assert.equal(app.paletteLinksLoading, false);
    assert.deepEqual(plain(app.paletteLinks), []);
  }
});

// --- Keyboard and actions ----------------------------------------------------------------

test('arrows (wrapping), Home and End move the highlight; Enter runs the highlighted entry', () => {
  const { app, palette, scrolled } = dashboard();
  app.openPalette();
  app.paletteQuery = 'a'; // several matching tabs by id or name
  const count = app.paletteItems.length;
  assert.ok(count > 3);
  const press = (name: string, modifiers: Record<string, boolean> = {}) => { const event = key(name, modifiers); app.onPaletteKeydown(event); return event.prevented; };
  assert.equal(press('ArrowDown'), true);
  assert.equal(app.paletteActive, 1);
  assert.deepEqual(scrolled, ['palette-option-1'], 'the highlighted option is scrolled into view');
  assert.equal(press('End'), true);
  assert.equal(app.paletteActive, count - 1);
  press('ArrowDown');
  assert.equal(app.paletteActive, 0, 'wraps to the first');
  press('ArrowUp');
  assert.equal(app.paletteActive, count - 1, 'wraps to the last');
  press('Home');
  assert.equal(app.paletteActive, 0);
  assert.equal(press('a'), false, 'other keys type');
  assert.equal(press('Enter', { isComposing: true }), false, 'Enter that ends a composition');
  assert.equal(palette.open, true);

  press('ArrowDown');
  const target = app.paletteItems[1];
  assert.equal(press('Enter'), true);
  assert.equal(palette.open, false);
  assert.equal(app.tab, target.target);
  assert.equal(app.paletteQuery, '');
  assert.equal(app.paletteActive, 0);

  // Typing returns the highlight to the first entry; with nothing listed Enter does nothing.
  app.openPalette();
  app.paletteActive = 3;
  app.paletteQuery = 'nothing here';
  app.onPaletteInput();
  assert.equal(app.paletteActive, 0);
  assert.equal(press('Enter'), false);
  assert.equal(palette.open, true);
});

test('every entry closes the palette first, then calls the existing helper', () => {
  const { app, palette } = dashboard();
  const calls: unknown[][] = [];
  const spy = (name: string) => { app[name] = (...args: unknown[]) => calls.push([name, palette.open, ...plain(args)]); };
  for (const name of ['openInboxRule', 'openInboxConnection', 'openLinksForPair', 'prefillManualSync', 'triggerManualSync']) spy(name);
  app.integrations = [rule()];
  app.invalidIntegrations = [{ id: 'bad', name: 'Broken', enabled: true }];
  app.connections = [jiraConnection];
  const run = (query: string, kind: string) => {
    app.openPalette();
    app.paletteQuery = query;
    if (kind === 'pair') app.paletteLinks = [pair()];
    const item = app.paletteItems.find((entry: any) => entry.kind === kind);
    assert.ok(item, `${query} ${kind}`);
    app.runPaletteItem(item);
    assert.equal(palette.open, false);
  };
  app.tab = 'dashboard';
  run('queue', 'page');
  assert.equal(app.tab, 'queue');
  run('broken', 'page');
  assert.equal(app.tab, 'integrations');
  run('service', 'rule');
  run('jira prod', 'connection');
  run('SD-1', 'pair');
  run('#42', 'manualSync');
  assert.deepEqual(calls, [
    ['openInboxRule', false, 'i1'],
    ['openInboxConnection', false, 'cj'],
    ['openLinksForPair', false, pair()],
    ['prefillManualSync', false, '42'],
  ]);
});

test('Manual sync fills in the form and focuses Sync now; it sends nothing and picks a rule only when that is unambiguous', async () => {
  const eligible = (id: string) => rule({ id, name: id });
  const cases: Array<[string, unknown[], string, string, string]> = [
    // [query, rules, chosen before, key after, rule after]
    ['#42', [eligible('r1'), rule({ id: 'off', enabled: false }), rule({ id: 'nofresh', freshConnectionId: null })], '', '42', 'r1'],
    [' sd-101 ', [eligible('r1'), eligible('r2')], '', 'SD-101', ''],
    ['42', [eligible('r1'), eligible('r2')], 'r2', '42', 'r2'],
    ['42', [eligible('r1'), eligible('r2')], 'gone', '42', ''],
    ['42', [], 'gone', '42', ''],
  ];
  for (const [query, rules, before, key, chosen] of cases) {
    const { app, focused, requests } = dashboard();
    let sent = 0;
    app.triggerManualSync = () => { sent++; };
    app.integrations = rules;
    app.manualSyncIntegrationId = before;
    app.tab = 'logs';
    app.prefillManualSync(query);
    assert.equal(app.manualSyncKey, key, query);
    assert.equal(app.manualSyncIntegrationId, chosen, `${query} ${before}`);
    assert.equal(app.tab, 'logs');
    assert.equal(app.$refs.manualSyncDialog.open, true);
    assert.equal(app.openPalette(), false, 'palette stays closed over Manual sync');
    assert.equal(app.manualSyncSource, key === '42' ? 'fresh' : 'jira');
    assert.deepEqual(focused, ['manualSyncButton']);
    await settle();
    assert.equal(sent, 0);
    assert.deepEqual(requests, []);
  }
});

test('a prefill while the Manual sync dialog is open fills in the form again and never calls showModal twice', () => {
  const { app, focused } = dashboard();
  const dialog = app.$refs.manualSyncDialog;
  // The browser's showModal() throws InvalidStateError on a dialog that is open without being modal (older ones on any open dialog).
  dialog.showModal = function () {
    if (this.open) throw new Error('InvalidStateError');
    this.open = true;
    this.calls.push('showModal');
  };
  app.prefillManualSync('SD-1');
  app.prefillManualSync('#42');
  assert.deepEqual(dialog.calls, ['showModal']);
  assert.equal(dialog.open, true);
  assert.equal(app.manualSyncKey, '42');
  assert.equal(app.manualSyncSource, 'fresh');
  assert.deepEqual(focused, ['manualSyncButton', 'manualSyncButton']);
});

test('the whole palette flow sends only GET requests', async () => {
  const { app, context, runTimers, requests } = dashboard();
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url });
    return jsonRes(url.startsWith('/api/links?') ? { links: [pair()], total: 1 } : {});
  };
  app.integrations = [rule()];
  app.connections = [jiraConnection, freshConnection];
  const hotkey = () => app.onPaletteHotkey(key('k', { ctrlKey: true }));
  const type = (query: string) => { app.paletteQuery = query; app.onPaletteInput(); runTimers(); };
  const enterOn = (kind: string) => {
    assert.ok(app.paletteItems.some((item: any) => item.kind === kind), kind);
    while (app.paletteItems[app.paletteActive].kind !== kind) app.onPaletteKeydown(key('ArrowDown'));
    app.onPaletteKeydown(key('Enter'));
  };

  hotkey();
  type('SD-1');
  await settle();
  enterOn('pair');
  assert.equal(app.tab, 'links');
  hotkey();
  type('#105');
  await settle();
  enterOn('manualSync');
  assert.equal(app.manualSyncKey, '105');
  app.$refs.manualSyncDialog.close();
  hotkey();
  type('jira');
  enterOn('connection');
  assert.equal(app.connectionModalOpen, true);
  app.connectionModalOpen = false;
  hotkey();
  type('service');
  enterOn('rule');
  assert.equal(app.wizardOpen, true);
  await settle();
  assert.ok(requests.some(r => r.url.startsWith('/api/links?q=')));
  assert.deepEqual(requests.filter(r => r.method !== 'GET'), []);
});

test('the palette adds no timer of its own beyond the search pause, and no watcher', () => {
  const source = readFileSync('src/web/parts/palette.ts', 'utf8');
  assert.doesNotMatch(source, /setInterval|\$watch/);
  assert.doesNotMatch(source, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
  assert.doesNotMatch(source, /triggerManualSync\(/);
});

// --- Markup ----------------------------------------------------------------------------------

interface Tag { name: string; attrs: Record<string, string>; dialog: string | null; dialogDepth: number; inside: string[] }

/** Open tags of public/index.html with the id of the innermost enclosing <dialog> and the ids or classes of their ancestors. */
function tags(): Tag[] {
  const found: Tag[] = [];
  const stack: Array<{ name: string; attrs: Record<string, string> }> = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      const dialogs = stack.filter(t => t.name === 'dialog');
      found.push({
        name, attrs, dialog: dialogs.at(-1)?.attrs.id ?? null, dialogDepth: dialogs.length,
        inside: stack.map(t => t.attrs.id || t.name),
      });
      stack.push({ name, attrs });
    },
    onclosetag() { stack.pop(); },
  }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  return found;
}

test('the palette is one top-level <dialog> before the confirmation, which stays the last', () => {
  const all = tags();
  const dialogs = all.filter(t => t.name === 'dialog');
  const palette = dialogs.filter(t => t.attrs['x-ref'] === 'paletteDialog');
  assert.equal(palette.length, 1);
  assert.equal(palette[0].attrs.id, 'palette-dialog');
  assert.equal(palette[0].dialogDepth, 0, 'never nested');
  assert.equal(palette[0].attrs['aria-label'], 'Search');
  const confirm = dialogs.find(t => t.attrs.id === 'confirm-dialog')!;
  assert.equal(dialogs.at(-1), confirm, 'the confirmation is still the last dialog');
  assert.equal(confirm.dialogDepth, 0);
  assert.equal(dialogs.indexOf(palette[0]), dialogs.length - 2, 'the palette sits right before it');
  assert.equal(all.filter(t => t.dialog === 'palette-dialog' && t.name === 'dialog').length, 0);
  assert.equal(palette[0].attrs['@keydown.window'], 'onPaletteHotkey($event)');
  assert.equal(palette[0].attrs['@close'], 'onPaletteClosed()');
  assert.equal(palette[0].attrs['@click.self'], 'closePalette()', 'a click on the backdrop, never inside the panel, closes it');
  assert.equal(palette[0].attrs['@click'], undefined);
  assert.equal(all.filter(t => '@keydown.window' in t.attrs).length, 1, 'one window key listener');
});

test('the search box is a combobox of a listbox with grouped options', () => {
  const inside = tags().filter(t => t.dialog === 'palette-dialog');
  const input = inside.find(t => t.name === 'input')!;
  assert.equal(input.attrs.role, 'combobox');
  assert.equal(input.attrs['aria-controls'], 'palette-results');
  assert.equal(input.attrs['aria-autocomplete'], 'list');
  assert.ok('autofocus' in input.attrs);
  assert.equal(input.attrs['x-model'], 'paletteQuery');
  assert.equal(input.attrs['@input'], 'onPaletteInput()');
  assert.equal(input.attrs['@keydown'], 'onPaletteKeydown($event)');
  const listbox = inside.find(t => t.attrs.id === 'palette-results')!;
  assert.equal(listbox.attrs.role, 'listbox');
  const groups = inside.find(t => t.name === 'template' && t.attrs['x-for'] === 'group in paletteGroups')!;
  assert.ok(groups.inside.includes('palette-results'));
  const group = inside.find(t => t.attrs.role === 'group')!;
  assert.equal(group.attrs[':aria-label'], 'group.label');
  const option = inside.find(t => t.attrs.role === 'option')!;
  assert.ok(option.inside.includes('palette-results'));
  assert.equal(option.attrs[':id'], "'palette-option-' + item.index");
  assert.equal(option.attrs[':aria-selected'], "paletteActive === item.index ? 'true' : 'false'");
  assert.equal(option.attrs['@click'], 'runPaletteItem(item)');
  for (const t of inside) if (t.attrs[':disabled']) assert.match(t.attrs[':disabled'], /^!!/);

  // The combobox bindings against the dashboard state.
  const { app, context } = dashboard();
  const evaluate = (expression: string) => { context.app = app; return vm.runInContext(`with (app) { (${expression}) }`, context); };
  app.paletteQuery = 'nothing here';
  assert.equal(evaluate(input.attrs[':aria-expanded']), 'false');
  assert.equal(evaluate(input.attrs[':aria-activedescendant']), null);
  app.paletteQuery = 'queue';
  assert.equal(evaluate(input.attrs[':aria-expanded']), 'true');
  assert.equal(evaluate(input.attrs[':aria-activedescendant']), 'palette-option-0');
});

test('Search opens the palette from the sidebar (and its rail) and the mobile header; Sync now has its x-ref', () => {
  const all = tags();
  const triggers = all.filter(t => t.attrs['@click'] === 'openPalette()');
  assert.equal(triggers.length, 2);
  assert.ok(triggers[0].inside.includes('app-sidebar'), 'the sidebar button, also shown in the rail');
  assert.ok(triggers[1].inside.includes('header'), 'the mobile header');
  for (const trigger of triggers) {
    assert.equal(trigger.attrs['aria-label'], 'Search');
    assert.equal(trigger.attrs['aria-haspopup'], 'dialog');
    assert.equal(trigger.attrs['aria-keyshortcuts'], 'Control+K Meta+K');
  }
  const sync = all.filter(t => t.attrs['x-ref'] === 'manualSyncButton');
  assert.equal(sync.length, 1);
  assert.equal(sync[0].attrs.type, 'submit');
  const form = all.find(t => t.attrs['@submit.prevent'] === 'triggerManualSync()')!;
  assert.ok(form);
  assert.equal(all.indexOf(form) < all.indexOf(sync[0]), true);

  const { app } = dashboard();
  assert.match(app.paletteShortcut, /^(⌘K|Ctrl\+K)$/);
});

test('every dialog closes on a backdrop click; Manual sync keeps the backdrop and Esc from closing it during its request', () => {
  const dialogs = tags().filter(t => t.name === 'dialog');
  assert.equal(dialogs.length, 16);
  // The .self modifier: only a click on the dialog itself (its backdrop), never one inside the panel, runs the handler.
  for (const dialog of dialogs) {
    assert.match(dialog.attrs['@click.self'] ?? '', /\S/, dialog.attrs['x-ref']);
    assert.equal(dialog.attrs['@click'], undefined, dialog.attrs['x-ref']);
  }

  const tag = dialogs.find(t => t.attrs['x-ref'] === 'manualSyncDialog')!;
  const { app, context } = dashboard();
  const dialog = app.$refs.manualSyncDialog;
  const run = (expression: string, scope: Record<string, unknown>) => {
    context.app = app;
    context.scope = scope;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };
  // Alpine's .self modifier runs the handler only when the click's target is the dialog itself.
  const backdrop = (event: { target: unknown }) => { if (event.target === dialog) run(tag.attrs['@click.self'], { $el: dialog }); };
  /** The dialog's cancel event (Esc); true when the handler prevented the close. */
  const esc = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    run(tag.attrs['@cancel'], { $event: event });
    return event.prevented;
  };

  dialog.showModal();
  backdrop({ target: {} });
  assert.equal(dialog.open, true, 'a click inside the form keeps the dialog open');
  app.isManualSyncing = true;
  backdrop({ target: dialog });
  assert.equal(dialog.open, true, 'the backdrop keeps it open while the request is sent');
  assert.equal(esc(), true, 'and so does Esc');
  app.isManualSyncing = false;
  assert.equal(esc(), false, 'Esc closes it otherwise');
  backdrop({ target: dialog });
  assert.equal(dialog.open, false);
});
