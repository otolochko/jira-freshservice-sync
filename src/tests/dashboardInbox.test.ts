import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

/** The vm harness of the other dashboard suites; setInterval callbacks are kept so a test can run the poll. */
function dashboard(overrides: Record<string, unknown> = {}) {
  const confirms: string[] = [];
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null },
    window: {
      location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} },
      addEventListener: () => {},
    },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    ...overrides,
  });
  const app = loadSyncApp(context);
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); return true; };
  app.linkPushDelay = async () => {};
  return { app, context, notices, confirms, intervals };
}

const jsonRes = (data: unknown, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => data });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** Replaces every fetch* loader with a counter. */
function countLoaders(app: any) {
  const calls: Record<string, number> = {};
  for (const name of Object.keys(app)) {
    if (/^fetch[A-Z]/.test(name) && typeof app[name] === 'function') app[name] = async () => { calls[name] = (calls[name] || 0) + 1; return true; };
  }
  return calls;
}

const counts = { system: 0, rules: 0, polling: 0, intents: 1, links: 0, jobs: 2 };
const details = (over: Record<string, unknown> = {}) => ({
  total: 3, counts, unavailable: [], checkedAt: '2026-11-30T10:00:00.000Z',
  items: { system: [], rules: [], polling: [], intents: [], links: [], jobs: [] },
  ...over,
});

// --- Badge -------------------------------------------------------------------

test('inboxCount reads the Inbox counts of the health report and is 0 without them', () => {
  const { app } = dashboard();
  assert.equal(app.inboxCount, 0);
  app.health = { status: 'ok', problems: [] };
  assert.equal(app.inboxCount, 0);
  app.health = { status: 'ok', problems: [], inbox: null };
  assert.equal(app.inboxCount, 0);
  app.health = { status: 'degraded', problems: [], inbox: { total: 7, counts, unavailable: [] } };
  assert.equal(app.inboxCount, 7);
});

// --- Navigation and refresh ----------------------------------------------------

/** Runs init() with counted loaders and captures the Alpine watchers it registers. */
async function initWithTab(savedTab: string) {
  const d = dashboard({ localStorage: { getItem: (key: string) => (key === 'syncHub.activeTab' ? savedTab : null), setItem: () => {} } });
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  d.app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  d.app.$refs = {};
  const calls = countLoaders(d.app);
  const pages: string[] = [];
  for (const name of ['openInboxPage', 'leaveInboxPage', 'openLinksPage', 'leaveLinksPage', 'openQueuePage', 'leaveQueuePage']) {
    d.app[name] = () => { pages.push(name); };
  }
  await d.app.init();
  return { ...d, watchers, calls, pages };
}

test('init restores a saved inbox tab and loads the Inbox once', async () => {
  const d = await initWithTab('inbox');
  assert.equal(d.app.tab, 'inbox');
  assert.equal(d.calls.fetchInbox, 1);
  assert.deepEqual(d.pages, []);
  assert.deepEqual(d.intervals.map(i => i.ms), [4000]);
  const other = await initWithTab('dashboard');
  assert.equal(other.calls.fetchInbox, undefined);
});

test('the Inbox reloads with the health report every fourth tick, and only while it is shown', async () => {
  for (const [tab, inbox] of [['inbox', 1], ['dashboard', 0], ['links', 0], ['queue', 0]] as const) {
    const d = await initWithTab(tab);
    for (const key of Object.keys(d.calls)) delete d.calls[key];
    for (let tick = 0; tick < 3; tick++) d.intervals[0].fn();
    assert.equal(d.calls.fetchInbox, undefined, tab + ': nothing before the fourth tick');
    assert.equal(d.calls.fetchHealth, undefined);
    d.intervals[0].fn();
    assert.equal(d.calls.fetchHealth, 1, tab);
    assert.equal(d.calls.fetchInbox || 0, inbox, tab);
  }
});

test('the tab watcher enters and leaves the Inbox', async () => {
  const d = await initWithTab('dashboard');
  const watch = d.watchers.tab;
  watch('inbox', 'dashboard');
  assert.deepEqual(d.pages, ['openInboxPage']);
  d.pages.length = 0;
  watch('links', 'inbox');
  assert.deepEqual(d.pages, ['openLinksPage', 'leaveInboxPage']);
  d.pages.length = 0;
  watch('inbox', 'queue');
  assert.deepEqual(d.pages, ['leaveQueuePage', 'openInboxPage']);
});

test('entering the Alerts tab reloads the alert destinations, unless an alert action is running (JFSHD-142)', async () => {
  const d = await initWithTab('dashboard');
  for (const key of Object.keys(d.calls)) delete d.calls[key];
  d.watchers.tab('alerts', 'inbox');
  assert.equal(d.calls.fetchNotificationSettings, 1);
  d.app.notificationSaving = true;
  d.watchers.tab('alerts', 'dashboard');
  assert.equal(d.calls.fetchNotificationSettings, 1);
  d.app.notificationSaving = false;
  d.watchers.tab('settings', 'alerts');
  assert.equal(d.calls.fetchNotificationSettings, 1);
});

test('openInboxPage starts fresh and loads the rules and the Inbox; leaving stops loads and push tracking', () => {
  const { app } = dashboard();
  const calls = countLoaders(app);
  app.inbox = details();
  app.inboxResolve = { m: { target: '1', busy: false, error: 'x' } };
  app.linkPushes = { l1: { busy: false, tone: 'success', text: 'y' } };
  app.linkLastPush = { label: 'x', tone: 'success', text: 'y' };
  app.unlinkSuppress = { l1: false };
  app.openInboxPage();
  assert.equal(app.inbox, null);
  assert.deepEqual(plain(app.inboxResolve), {});
  assert.deepEqual(plain(app.linkPushes), {});
  assert.equal(app.linkLastPush, null);
  assert.deepEqual(plain(app.unlinkSuppress), {});
  assert.deepEqual(plain(calls), { fetchIntegrations: 1, fetchInbox: 1 });

  const inboxSeq = app.inboxSeq;
  const pushSeq = app.linkPushSeq;
  app.inboxLoading = true;
  app.leaveInboxPage();
  assert.equal(app.inboxSeq, inboxSeq + 1);
  assert.equal(app.linkPushSeq, pushSeq + 1);
  assert.equal(app.inboxLoading, false);
});

// --- Loading -------------------------------------------------------------------

test('fetchInbox stores the answer and keeps the last result when a reload fails', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  let reply: unknown = jsonRes(details());
  context.apiRequest = async (url: string) => { urls.push(url); return reply; };
  await app.fetchInbox();
  assert.deepEqual(urls, ['/api/inbox']);
  assert.equal(app.inbox.total, 3);
  assert.equal(app.inboxError, false);
  assert.equal(app.inboxLoading, false);

  for (const failed of [jsonRes({ error: 'Database is not responding' }, false, 503), jsonRes({}), Promise.reject(new Error('network down'))]) {
    reply = failed;
    await app.fetchInbox();
    assert.equal(app.inbox.total, 3);
    assert.equal(app.inboxError, true);
    assert.equal(app.inboxLoading, false);
  }
  reply = jsonRes(details({ total: 0 }));
  await app.fetchInbox();
  assert.equal(app.inbox.total, 0);
  assert.equal(app.inboxError, false);
});

test('fetchInbox ignores a 401 and a superseded answer', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => jsonRes({}, false, 401);
  await app.fetchInbox();
  assert.equal(app.inbox, null);
  assert.equal(app.inboxError, false);

  const pending: Array<(res: unknown) => void> = [];
  context.apiRequest = () => new Promise(resolve => pending.push(resolve));
  const first = app.fetchInbox();
  const second = app.fetchInbox();
  pending[1](jsonRes(details({ total: 2 })));
  await second;
  pending[0](jsonRes(details({ total: 9 })));
  await first;
  assert.equal(app.inbox.total, 2);
  assert.equal(app.inboxLoading, false);

  const third = app.fetchInbox();
  app.leaveInboxPage();
  pending[2](jsonRes(details({ total: 5 })));
  await third;
  assert.equal(app.inbox.total, 2);
});

// --- Jumps ---------------------------------------------------------------------

test('rule and connection jumps open the wizard or the dialog, or fall back to their tab', () => {
  const { app } = dashboard();
  const opened: unknown[] = [];
  app.openWizardEdit = (rule: unknown) => opened.push(['wizard', rule]);
  app.openConnectionModal = (type: string, connection: unknown) => opened.push(['connection', type, connection]);
  const rule = { id: 'i1', name: 'Rule' };
  const connection = { id: 'c1', type: 'fresh', name: 'Fresh' };
  app.integrations = [rule];
  app.connections = [connection];
  app.tab = 'inbox';
  app.openInboxRule('i1');
  app.openInboxConnection('c1');
  assert.deepEqual(opened, [['wizard', rule], ['connection', 'fresh', connection]]);
  assert.equal(app.tab, 'inbox');
  app.openInboxRule('gone');
  assert.equal(app.tab, 'integrations');
  app.openInboxConnection('gone');
  assert.equal(app.tab, 'connections');
  assert.equal(opened.length, 2);
});

test('openInboxTab switches the tab and selects a queue status when given', () => {
  const { app } = dashboard();
  app.queueStatus = 'COMPLETED';
  app.openInboxTab('settings');
  assert.equal(app.tab, 'settings');
  assert.equal(app.queueStatus, 'COMPLETED');
  app.openInboxTab('queue', 'PENDING');
  assert.equal(app.tab, 'queue');
  assert.equal(app.queueStatus, 'PENDING');
});

// --- Resolve an uncertain creation ---------------------------------------------

const J2F = { integrationId: 'i 1', direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintenta' };
const F2J = { integrationId: 'i1', direction: 'FRESH_TO_JIRA', sourceId: '105', marker: 'syncintentb' };

function resolveSetup(reply: () => unknown = () => jsonRes({ success: true, queued: true })) {
  const d = dashboard();
  const requests: Array<{ url: string; init: any }> = [];
  const calls = countLoaders(d.app);
  d.context.apiRequest = async (url: string, init: any) => { requests.push({ url, init }); return reply(); };
  return { ...d, requests, calls };
}

test('resolveInboxIntent sends the target in the shape of each direction', async () => {
  const d = resolveSetup();
  d.app.setInboxResolveTarget(J2F.marker, ' #105 ');
  await d.app.resolveInboxIntent(J2F);
  d.app.setInboxResolveTarget(F2J.marker, ' sd-1 ');
  await d.app.resolveInboxIntent(F2J);
  assert.deepEqual(d.requests.map(r => [r.url, r.init.method, r.init.headers['Content-Type'], JSON.parse(r.init.body)]), [
    ['/api/integrations/i%201/creation-intents/resolve', 'POST', 'application/json', { direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', freshTicketId: 105 }],
    ['/api/integrations/i1/creation-intents/resolve', 'POST', 'application/json', { direction: 'FRESH_TO_JIRA', sourceId: '105', jiraKey: 'SD-1' }],
  ]);
});

test('resolveInboxIntent: an invalid target sends nothing and explains the expected input', async () => {
  const d = resolveSetup();
  for (const target of ['', 'abc', '0', '#']) {
    d.app.setInboxResolveTarget(J2F.marker, target);
    await d.app.resolveInboxIntent(J2F);
    assert.equal(d.app.inboxResolve[J2F.marker].error, 'Enter the Freshworks ticket ID that contains the marker, such as 105');
  }
  for (const target of ['', '105', 'SD 1', 'SD-']) {
    d.app.setInboxResolveTarget(F2J.marker, target);
    await d.app.resolveInboxIntent(F2J);
    assert.equal(d.app.inboxResolve[F2J.marker].error, 'Enter the Jira issue key that contains the marker, such as SD-101');
  }
  await d.app.resolveInboxIntent({ ...J2F, marker: 'untouched' });
  assert.equal(d.app.inboxResolve.untouched.error, 'Enter the Freshworks ticket ID that contains the marker, such as 105');
  assert.equal(d.requests.length, 0);
  d.app.setInboxResolveTarget(F2J.marker, 'SD-2');
  assert.deepEqual(plain(d.app.inboxResolve[F2J.marker]), { target: 'SD-2', busy: false, error: '' });
});

test('resolveInboxIntent: a refusal of the server is shown under the form and nothing reloads', async () => {
  const replies = [
    jsonRes({ error: 'Freshworks ticket does not contain the creation marker' }, false, 409),
    jsonRes({ error: 'Recovery could not be completed; inspect the creation intent before retrying' }, false, 502),
    jsonRes({}, false, 500),
  ];
  const texts = ['Freshworks ticket does not contain the creation marker', 'Recovery could not be completed; inspect the creation intent before retrying', 'Resolve failed (HTTP 500)'];
  for (let i = 0; i < replies.length; i++) {
    const d = resolveSetup(() => replies[i]);
    d.app.setInboxResolveTarget(J2F.marker, '105');
    await d.app.resolveInboxIntent(J2F);
    assert.deepEqual(plain(d.app.inboxResolve[J2F.marker]), { target: '105', busy: false, error: texts[i] });
    assert.deepEqual(d.notices, []);
    assert.deepEqual(plain(d.calls), {});
  }
  const d = resolveSetup(() => Promise.reject(new Error('network down')));
  d.app.setInboxResolveTarget(J2F.marker, '105');
  await d.app.resolveInboxIntent(J2F);
  assert.equal(d.app.inboxResolve[J2F.marker].error, 'network down');
});

test('resolveInboxIntent: success says whether a sync was queued, clears the form and reloads the Inbox and health', async () => {
  for (const [queued, text, type] of [
    [true, 'Resolved: the queued sync links the pair', 'success'],
    [false, 'Resolved; nothing was queued because the rule is disabled or does not sync this direction', 'info'],
  ] as const) {
    const d = resolveSetup(() => jsonRes({ success: true, queued }));
    d.app.setInboxResolveTarget(F2J.marker, 'SD-1');
    d.app.setInboxResolveTarget('other', '7');
    await d.app.resolveInboxIntent(F2J);
    assert.deepEqual(d.notices, [{ text, type }]);
    assert.deepEqual(Object.keys(d.app.inboxResolve), ['other']);
    assert.deepEqual(plain(d.calls), { fetchInbox: 1, fetchHealth: 1 });
  }
});

test('resolveInboxIntent: a second click while the request runs sends nothing more', async () => {
  let release: (res: unknown) => void = () => {};
  const d = resolveSetup(() => new Promise(resolve => { release = resolve; }));
  d.app.setInboxResolveTarget(J2F.marker, '105');
  const first = d.app.resolveInboxIntent(J2F);
  await settle();
  assert.equal(d.app.inboxResolve[J2F.marker].busy, true);
  d.app.setInboxResolveTarget(J2F.marker, '106');
  assert.equal(d.app.inboxResolve[J2F.marker].busy, true);
  await d.app.resolveInboxIntent(J2F);
  assert.equal(d.requests.length, 1);
  release(jsonRes({ success: true, queued: true }));
  await first;
  assert.equal(d.app.inboxResolve[J2F.marker], undefined);
});

// --- Actions on the Inbox tab ----------------------------------------------------

test('a job retry or dismiss on the Inbox reloads the Inbox and health, not the queue', async () => {
  for (const action of ['retry', 'dismiss']) {
    const d = dashboard();
    const calls = countLoaders(d.app);
    const urls: string[] = [];
    d.context.apiRequest = async (url: string, init: any) => { urls.push(init.method + ' ' + url); return jsonRes({ requeued: 1, skipped: 0, deleted: 1 }); };
    d.app.tab = 'inbox';
    await d.app.queueJobAction(action, 'job 1');
    assert.deepEqual(urls, [action === 'retry' ? 'POST /api/queue/job%201/retry' : 'DELETE /api/queue/job%201']);
    assert.deepEqual(plain(calls), { fetchStats: 1, fetchInbox: 1, fetchHealth: 1 });
  }
});

test('Back up now on the Inbox reloads the Inbox and health after the backup', async () => {
  for (const ok of [true, false]) {
    const d = dashboard();
    const calls = countLoaders(d.app);
    const urls: string[] = [];
    d.context.apiRequest = async (url: string, init: any) => { urls.push(init.method + ' ' + url); return jsonRes(ok ? { backup: {} } : { error: 'Backup failed' }, ok, ok ? 201 : 500); };
    d.app.tab = 'inbox';
    await d.app.createBackup();
    assert.deepEqual(urls, ['POST /api/backups']);
    assert.deepEqual(plain(calls), ok ? { fetchBackupSettings: 1, fetchInbox: 1, fetchHealth: 1 } : { fetchInbox: 1, fetchHealth: 1 });
  }
});

const rule = { id: 'i1', name: 'Rule', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS' };
const link = (over: Record<string, unknown> = {}) => ({
  id: 'l1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105, state: 'ACTIVE', pending: [], missingRemote: null, failedJobs: 0, jobs: [], ...over,
});
const REVIEW = { state: 'NEEDS_REVIEW', pending: [{ kind: 'NEEDS_REVIEW' }] };
const MISSING = { state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } };

function pushOnInbox(pair: unknown) {
  const d = dashboard();
  const calls = countLoaders(d.app);
  const urls: string[] = [];
  d.app.tab = 'inbox';
  d.app.integrations = [rule];
  d.context.apiRequest = async (url: string) => {
    urls.push(url);
    if (url === '/api/sync/manual') return jsonRes({ success: true, jobId: 'job-1' });
    if (url.startsWith('/api/queue/jobs/')) return jsonRes({ job: { status: 'COMPLETED', attempts: 1 } });
    if (url.startsWith('/api/logs/runs')) return jsonRes({ runs: [{ status: 'SUCCESS', message: 'Updated', attempts: 1 }] });
    if (url === '/api/integrations/i1/links?freshTicketId=105') return jsonRes(pair);
    throw new Error('unexpected ' + url);
  };
  return { ...d, calls, urls };
}

test('a resume on the Inbox is judged by a read of the pair, and its end reloads the Inbox and health', async () => {
  const d = pushOnInbox({ link: { id: 'l1', state: 'NEEDS_REVIEW' } });
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'failed');
  assert.equal(d.app.linkPushes.l1.text, 'Resume not completed, the pair still needs review: Updated');
  assert.equal(d.calls.fetchLinks, undefined);
  assert.equal(d.calls.fetchInbox, 1);
  assert.equal(d.calls.fetchHealth, 1);
  assert.equal(d.urls.filter(u => u.includes('?freshTicketId=')).length, 1);

  const cleared = pushOnInbox({ link: { id: 'l1', state: 'ACTIVE' } });
  await cleared.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(cleared.app.linkPushes.l1.text, 'Success: Updated');
});

test('a push of a pair with a missing record on the Inbox reads the pair once and never the list', async () => {
  const d = pushOnInbox({ link: { id: 'l1', state: 'MISSING_REMOTE' } });
  d.context.apiRequest = (inner => async (url: string) => (url.startsWith('/api/logs/runs') ? jsonRes({ runs: [] }) : inner(url)))(d.context.apiRequest);
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged; a record is still missing');
  assert.equal(d.calls.fetchLinks, undefined);
  assert.deepEqual(plain(d.app.linkLastPush), { label: 'SD-1 / #105', tone: 'skipped', text: 'Completed: no changes were logged; a record is still missing' });
});

test('leaving the Inbox while a push is tracked stores nothing', async () => {
  const d = pushOnInbox({ link: null });
  let release: () => void = () => {};
  d.app.linkPushDelay = () => new Promise<void>(resolve => { release = resolve; });
  const run = d.app.pushLink(link(), 'jira');
  await settle();
  d.app.leaveInboxPage();
  const before = d.urls.length;
  release();
  await run;
  assert.equal(d.urls.length, before);
  assert.equal(d.app.linkPushes.l1.busy, true);
  assert.equal(d.app.linkLastPush, null);
  assert.deepEqual(d.notices, []);
});

test('unlink and retire on the Inbox reload the Inbox and health instead of the list', async () => {
  for (const run of [(app: any) => app.unlinkLink(link(MISSING)), (app: any) => app.retireLink(link(MISSING))]) {
    const d = dashboard();
    const calls = countLoaders(d.app);
    d.app.tab = 'inbox';
    d.context.apiRequest = async () => jsonRes({ success: true });
    await run(d.app);
    assert.equal(d.app.linkPushes.l1.tone, 'success');
    assert.deepEqual(plain(calls), { fetchInbox: 1, fetchHealth: 1, fetchStats: 1 });
  }
});

// --- Markup --------------------------------------------------------------------

const start = html.indexOf('<!-- TAB: INBOX');
const block = html.slice(start, html.indexOf('<!-- TAB: SYNCED ISSUES', start));

test('the Inbox page sits between the Dashboard view and Synced issues, with its heading', () => {
  assert.ok(start > html.indexOf("<div x-show=\"tab === 'dashboard'\""));
  assert.ok(start < html.indexOf('id="links-page"'));
  assert.match(block, /<div x-show="tab === 'inbox'" x-cloak id="inbox-page" class="space-y-4" aria-labelledby="inbox-heading">/);
  assert.match(block, /<h1 id="inbox-heading" class="text-xl font-semibold text-fg tracking-tight">Inbox<\/h1>/);
  assert.match(block, /<template x-if="inbox">/);
  assert.match(block, /Nothing needs attention/);
});

test('the sidebar and the mobile bar show the Inbox badge only above 0', () => {
  const nav = html.slice(html.indexOf('<template x-for="item in navItems"'), html.indexOf('</template>', html.indexOf('<template x-for="item in navItems"')));
  assert.match(nav, /<span x-show="item\.id === 'inbox' && inboxCount > 0"[^>]*x-text="inboxCount" aria-hidden="true">/);
  assert.match(nav, /:aria-label="item\.id === 'inbox' && inboxCount \? item\.title \+ ', ' \+ inboxCount/);
  const mobile = html.slice(html.indexOf('<nav aria-label="Mobile navigation"'), html.indexOf('</nav>', html.indexOf('<nav aria-label="Mobile navigation"')));
  const buttons = mobile.match(/<button @click="tab = '(\w+)'"/g) || [];
  assert.deepEqual(buttons.slice(0, 3).map(b => b.match(/'(\w+)'/)![1]), ['dashboard', 'inbox', 'links']);
  assert.match(mobile, /<span x-show="inboxCount > 0"[^>]*x-text="inboxCount" aria-hidden="true">/);
});

test('the Inbox markup renders text only, offers Retire for missing records only and calls existing methods', () => {
  assert.equal(block.includes('x-html'), false);
  // Alpine binds an undefined dotted expression as '', and an empty :disabled disables the control: bind booleans.
  for (const [, expression] of block.matchAll(/:disabled="([^"]*)"/g)) assert.ok(expression.startsWith('!!') || !expression.includes('.'), expression);
  assert.match(block, /<button type="button" x-show="link\.state === 'MISSING_REMOTE'" @click="retireLink\(link\)"/);
  assert.equal(/tab = '(settings|alerts|queue)'/.test(block), false, 'jumps go through openInboxTab');
  // Retry is offered only where the server allows it (never a MANUAL_SYNC or RESYNC_LINK replay, §22).
  const retries = [...block.matchAll(/<button[^>]*@click="queueJobAction\('retry', job\.id\)"[^>]*>/g)].map(m => m[0]);
  assert.ok(retries.length >= 1);
  for (const button of retries) assert.match(button, /x-show="job\.retryable"/);
  assert.match(block, /@click="queueJobAction\('dismiss', job\.id\)"/);
  const names = new Set<string>();
  const parser = new Parser({
    onopentag(_name, attrs) {
      for (const [attr, value] of Object.entries(attrs)) {
        if (!/^(x-|[:@])/.test(attr)) continue;
        const code = value.replace(/'(?:\\.|[^'\\])*'/g, "''");
        for (const m of code.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
      }
    },
  });
  parser.write(block);
  parser.end();
  const { app } = dashboard();
  const globals = new Set(['if', 'in', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Math', 'Date', 'JSON']);
  const called = [...names].filter(n => !globals.has(n));
  for (const name of ['resolveInboxIntent', 'setInboxResolveTarget', 'pushLink', 'unlinkLink', 'retireLink', 'queueJobAction', 'openInboxRule', 'openInboxConnection', 'openInboxTab', 'createBackup', 'copyToClipboard', 'fetchInbox']) {
    assert.ok(called.includes(name), name + ' is used');
  }
  for (const name of called) assert.equal(typeof app[name], 'function', `${name} is not a method of syncApp()`);
});

test('the rules group names a rule whose configuration cannot be read and sends it to the Integrations tab (JFSHD-140)', () => {
  const section = block.slice(block.indexOf('aria-labelledby="inbox-rules-heading"'), block.indexOf('</section>', block.indexOf('aria-labelledby="inbox-rules-heading"')));
  assert.match(section, /<h2 id="inbox-rules-heading" class="text-base font-semibold text-fg">Rules that cannot sync<\/h2>/);
  const rowStart = section.indexOf('<template x-for="rule in inbox.items.rules" :key="rule.integrationId">');
  assert.ok(rowStart > 0);
  const row = section.slice(rowStart, section.indexOf('</template>', rowStart));
  const d = dashboard();
  const run = (expression: string, rule: unknown) => {
    d.context.scope = { rule };
    d.context.app = d.app;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, d.context);
  };
  /** The texts the row shows for one item (x-show and x-text evaluated), its status dot class and its clicks. */
  const render = (rule: unknown) => {
    const texts: string[] = [];
    const status: string[] = [];
    const clicks: string[] = [];
    const stack: Array<{ shown: boolean; ownText: boolean }> = [];
    const parser = new Parser({
      onopentag(_name, attrs) {
        const parent = stack.at(-1) ?? { shown: true, ownText: false };
        const shown = parent.shown && (attrs['x-show'] === undefined || Boolean(run(attrs['x-show'], rule)));
        if (shown && attrs['x-text'] !== undefined) texts.push(String(run(attrs['x-text'], rule)).trim());
        if (shown && /\bstatus-label\b/.test(attrs.class || '')) status.push(String(run(attrs[':class'], rule)));
        if (shown && attrs['@click']) clicks.push(attrs['@click']);
        stack.push({ shown, ownText: parent.ownText || attrs['x-text'] !== undefined });
      },
      ontext(text) {
        const top = stack.at(-1);
        if (top && top.shown && !top.ownText && text.trim()) texts.push(text.trim());
      },
      onclosetag() { stack.pop(); },
    });
    parser.write(row);
    parser.end();
    return { texts, status, clicks };
  };

  for (const enabled of [true, false]) {
    assert.deepEqual(render({ integrationId: 'bad', integrationName: 'Bad', enabled, missing: [], waitingJobs: 2, invalid: true }), {
      texts: ['Bad', 'Configuration cannot be read · polling and sync skip it', 'Open integrations'],
      status: ['status-failed'],
      clicks: ['openInboxRule(rule.integrationId)'],
    }, 'enabled: ' + enabled);
  }
  assert.deepEqual(render({ integrationId: 'i1', integrationName: 'Rule', enabled: true, missing: ['jira'], waitingJobs: 1 }), {
    texts: ['Rule', 'No Jira connection', '· Enabled: nothing is polled', '· 1 queued job waits for a connection', 'Edit rule'],
    status: ['status-failed'],
    clicks: ['openInboxRule(rule.integrationId)'],
  });
  assert.deepEqual(render({ integrationId: 'i2', integrationName: 'Draft', enabled: false, missing: ['jira', 'fresh'], waitingJobs: 2 }).status, ['status-skipped']);

  // An invalid row is not among the loaded rules, so the button opens the Integrations tab, where it can be deleted.
  d.app.integrations = [rule];
  d.app.openInboxRule('bad');
  assert.equal(d.app.tab, 'integrations');
});

test('an unreadable alert destinations item in the Service group opens the Alerts tab (JFSHD-142)', () => {
  const section = block.slice(block.indexOf('aria-labelledby="inbox-system-heading"'), block.indexOf('</section>', block.indexOf('aria-labelledby="inbox-system-heading"')));
  const rowStart = section.indexOf('<template x-for="item in inbox.items.system" :key="item.kind">');
  assert.ok(rowStart > 0);
  const row = section.slice(rowStart, section.indexOf('</template>', rowStart));
  const d = dashboard();
  const run = (expression: string, item: unknown) => {
    d.context.scope = { item };
    d.context.app = d.app;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, d.context);
  };
  /** The texts the row shows for one item (x-show and x-text evaluated), its status class and its visible buttons. */
  const render = (item: unknown) => {
    const texts: string[] = [];
    const status: string[] = [];
    const buttons: Array<{ text: string; click: string }> = [];
    const stack: Array<{ shown: boolean; ownText: boolean; button: { text: string; click: string } | null }> = [];
    const parser = new Parser({
      onopentag(name, attrs) {
        const parent = stack.at(-1) ?? { shown: true, ownText: false, button: null };
        const shown = parent.shown && (attrs['x-show'] === undefined || Boolean(run(attrs['x-show'], item)));
        let button = parent.button;
        if (shown && name === 'button') { button = { text: '', click: attrs['@click'] }; buttons.push(button); }
        if (shown && attrs['x-text'] !== undefined) texts.push(String(run(attrs['x-text'], item)).trim());
        if (shown && /\bstatus-label\b/.test(attrs.class || '')) status.push(String(run(attrs[':class'], item)));
        stack.push({ shown, ownText: parent.ownText || attrs['x-text'] !== undefined, button });
      },
      ontext(text) {
        const top = stack.at(-1);
        if (!top || !top.shown || top.ownText || !text.trim()) return;
        if (top.button) top.button.text = (top.button.text + ' ' + text.trim()).trim();
        else texts.push(text.trim());
      },
      onclosetag() { stack.pop(); },
    });
    parser.write(row);
    parser.end();
    return { texts, status, buttons };
  };

  const message = 'Alert destinations cannot be read, so no failure alert is sent: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or discard them on the Alerts tab';
  const alerts = { kind: 'ALERTS_UNREADABLE', severity: 'error', message };
  assert.deepEqual(render(alerts), { texts: [message], status: ['status-failed'], buttons: [{ text: 'Open alerts', click: "openInboxTab('alerts')" }] });
  // The other Service items keep their own actions and never offer the Alerts tab.
  assert.deepEqual(render({ kind: 'QUEUE_STALE', severity: 'warning', message: 'Waiting' }).buttons.map(b => b.text), ['Open queue']);
  assert.deepEqual(render({ kind: 'BACKUP_FAILED', severity: 'error', message: 'Failed' }).buttons.map(b => b.text), ['Back up now', 'Backup settings']);
  assert.deepEqual(render({ kind: 'ENCRYPTION_KEY_MISSING', severity: 'warning', message: 'No key' }).buttons, []);

  d.app.tab = 'inbox';
  run(render(alerts).buttons[0].click, alerts);
  assert.equal(d.app.tab, 'alerts');
});

test('Edit connection on a polling item opens the replacement dialog of a connection that cannot be read (JFSHD-142)', () => {
  const { app } = dashboard();
  const connection = {
    id: 'c-j', name: 'Jira A', type: 'jira', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', usedBy: [{ id: 'i1', name: 'Rule' }],
    unreadable: true, error: 'Jira connection "Jira A" (c-j) cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup',
  };
  app.connections = [connection];
  app.tab = 'inbox';
  app.openInboxConnection('c-j');
  assert.equal(app.connectionModalOpen, true);
  assert.equal(app.tab, 'inbox');
  assert.deepEqual(plain(app.connectionForm), {
    id: 'c-j', unreadable: true, type: 'jira', name: 'Jira A', baseUrl: '', email: '', apiToken: '', serviceAccountId: '', apiGateway: false,
    platform: 'freshservice', domain: '', apiKey: '', serviceAgentId: '',
  });
});
