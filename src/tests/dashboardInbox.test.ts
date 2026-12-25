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
  // Alpine's $nextTick; the VM has none. The callback runs at once.
  app.$nextTick = (callback?: () => void) => { callback?.(); return Promise.resolve(); };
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

test('entering the Notifications tab reloads the alert destinations, unless an alert action is running (JFSHD-142)', async () => {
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

test('entering the Notifications tab also reloads the rule list its routing checkboxes and summaries read (JFSHD-130)', async () => {
  const d = await initWithTab('dashboard');
  for (const key of Object.keys(d.calls)) delete d.calls[key];
  d.watchers.tab('alerts', 'inbox');
  assert.equal(d.calls.fetchIntegrations, 1);
  assert.equal(d.calls.fetchNotificationSettings, 1);
  // Leaving it loads neither again.
  d.watchers.tab('settings', 'alerts');
  assert.equal(d.calls.fetchIntegrations, 1);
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
    assert.deepEqual(plain(d.app.inboxResolve[J2F.marker]), { target: '105', busy: false, action: 'resolve', error: texts[i] });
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
  assert.equal(d.app.inboxResolve[J2F.marker].action, 'resolve');
  d.app.setInboxResolveTarget(J2F.marker, '106');
  assert.equal(d.app.inboxResolve[J2F.marker].busy, true);
  await d.app.resolveInboxIntent(J2F);
  assert.equal(d.requests.length, 1);
  release(jsonRes({ success: true, queued: true }));
  await first;
  assert.equal(d.app.inboxResolve[J2F.marker], undefined);
});

// --- Reject an uncertain creation ----------------------------------------------

const intentRow = (over: Record<string, unknown> = {}) => ({
  ...J2F, integrationName: 'Service desk', ruleEnabled: true, ruleDirection: 'BIDIRECTIONAL', sourceUrl: null, createdAt: '2026-11-30T10:00:00Z',
  failedJobs: 0, jobs: [], ...over,
});
const F2J_ROW = (over: Record<string, unknown> = {}) => intentRow({ ...F2J, ...over });

/** resolveSetup with every confirmation recorded and answered from `answers` (yes when they run out). */
function rejectSetup(reply: (n: number) => unknown, answers: boolean[] = []) {
  const d = resolveSetup();
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(plain(request)); return answers.length ? answers.shift()! : true; };
  let n = 0;
  d.context.apiRequest = async (url: string, init: any) => { d.requests.push({ url, init }); return reply(n++); };
  const bodies = () => d.requests.map(r => [r.url, r.init.method, r.init.headers['Content-Type'], JSON.parse(r.init.body)]);
  return { ...d, asked, bodies };
}

const REJECTED = () => jsonRes({ success: true, queued: true, markerSearch: 'none-found', failedJobsRemoved: 0 });

test('rejectInboxIntent asks once, as a danger question with the marker, source and rule, then posts the reject of each direction', async () => {
  const d = rejectSetup(REJECTED);
  await d.app.rejectInboxIntent(intentRow());
  await d.app.rejectInboxIntent(F2J_ROW({ integrationName: null, ruleEnabled: false, failedJobs: 2 }));
  assert.deepEqual(d.asked.map(r => [r.title, r.confirmLabel, r.tone]), [
    ['Reject uncertain creation', 'Reject and allow retry', 'danger'],
    ['Reject uncertain creation', 'Reject and allow retry', 'danger'],
  ]);
  assert.equal(d.asked[0].message, 'Reject the uncertain creation of Jira SD-1?\n\nThe server first searches the Freshworks tickets for the marker and refuses if one has it. '
    + 'A record that lost its marker or is not yet indexed is not found, and would be duplicated.');
  assert.match(d.asked[1].message, /^Reject the uncertain creation of Freshworks ticket #105\?\n\nThe server first searches the Jira issues for the marker/);
  // The server deletes every failed job of the record in the rule, so the line is there even when none is listed.
  assert.deepEqual(d.asked[0].details, ['Marker: syncintenta', 'Source: Jira SD-1', 'Rule: Service desk', 'The next sync creates the record again with the same marker',
    'Deleted: the failed sync jobs of this record']);
  assert.deepEqual(d.asked[1].details, ['Marker: syncintentb', 'Source: Freshworks ticket #105', 'Rule: i1',
    'Nothing is queued: the rule is disabled or does not sync this direction', 'Deleted: the failed sync jobs of this record (2 listed under it)']);
  // createdAt names the attempt the row shows, exactly as the Inbox listed it.
  assert.deepEqual(d.bodies(), [
    ['/api/integrations/i%201/creation-intents/reject', 'POST', 'application/json', { direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintenta', createdAt: '2026-11-30T10:00:00Z', noRecordContainsMarker: true }],
    ['/api/integrations/i1/creation-intents/reject', 'POST', 'application/json', { direction: 'FRESH_TO_JIRA', sourceId: '105', marker: 'syncintentb', createdAt: '2026-11-30T10:00:00Z', noRecordContainsMarker: true }],
  ]);
});

test('rejectInboxIntent says nothing is queued when the rule does not sync the direction of the intent', async () => {
  const d = rejectSetup(REJECTED, [false, false]);
  await d.app.rejectInboxIntent(intentRow({ ruleDirection: 'FRESH_TO_JIRA' }));
  await d.app.rejectInboxIntent(intentRow({ ruleDirection: 'JIRA_TO_FRESH', failedJobs: 1 }));
  assert.deepEqual(d.asked.map(r => r.details.slice(3)), [
    ['Nothing is queued: the rule is disabled or does not sync this direction', 'Deleted: the failed sync jobs of this record'],
    ['The next sync creates the record again with the same marker', 'Deleted: the failed sync jobs of this record (1 listed under it)'],
  ]);
});

test('rejectInboxIntent: a declined question, or a click while the row is busy, sends nothing and changes nothing', async () => {
  const d = rejectSetup(REJECTED, [false]);
  d.app.setInboxResolveTarget(J2F.marker, '105');
  const before = JSON.stringify(d.app.inboxResolve);
  await d.app.rejectInboxIntent(intentRow());
  assert.equal(d.asked.length, 1);
  assert.equal(d.requests.length, 0);
  assert.equal(JSON.stringify(d.app.inboxResolve), before);
  assert.deepEqual(d.notices, []);
  assert.deepEqual(plain(d.calls), {});

  const busy = rejectSetup(REJECTED);
  busy.app.inboxResolve = { [J2F.marker]: { target: '', busy: true, error: '' } };
  await busy.app.rejectInboxIntent(intentRow());
  assert.equal(busy.asked.length, 0);
  assert.equal(busy.requests.length, 0);
});

test('rejectInboxIntent and resolveInboxIntent never overlap on the same row', async () => {
  let release: (res: unknown) => void = () => {};
  const d = rejectSetup(() => new Promise(resolve => { release = resolve; }));
  const first = d.app.rejectInboxIntent(intentRow());
  await settle();
  assert.equal(d.app.inboxResolve[J2F.marker].busy, true);
  // The spinner of the Reject button, not of Resolve; typing a target keeps it.
  assert.equal(d.app.inboxResolve[J2F.marker].action, 'reject');
  d.app.setInboxResolveTarget(J2F.marker, '105');
  assert.equal(d.app.inboxResolve[J2F.marker].action, 'reject');
  await d.app.resolveInboxIntent(J2F);
  await d.app.rejectInboxIntent(intentRow());
  assert.equal(d.requests.length, 1);
  assert.equal(d.asked.length, 1);
  release(REJECTED());
  await first;
  assert.equal(d.app.inboxResolve[J2F.marker], undefined);
});

test('rejectInboxIntent: leaving the Inbox while the question is open sends nothing', async () => {
  const d = rejectSetup(REJECTED);
  let answer: (yes: boolean) => void = () => {};
  d.app.askConfirm = () => new Promise<boolean>(resolve => { answer = resolve; });
  const run = d.app.rejectInboxIntent(intentRow());
  await settle();
  d.app.leaveInboxPage();
  answer(true);
  await run;
  assert.equal(d.requests.length, 0);
  assert.equal(d.app.inboxResolve[J2F.marker], undefined);
});

test('rejectInboxIntent: a record with the marker is named under the row and prefills the resolve target; nothing reloads', async () => {
  for (const [row, found, text, target] of [
    [intentRow(), [{ freshTicketId: 105 }, { freshTicketId: 106 }], 'A record containing the marker exists: #105, #106; resolve the creation with it instead', '105'],
    [F2J_ROW(), [{ jiraKey: 'SD-101' }], 'A record containing the marker exists: SD-101; resolve the creation with it instead', 'SD-101'],
  ] as const) {
    const d = rejectSetup(() => jsonRes({ error: 'A record containing the creation marker exists; resolve the creation with it instead of rejecting', found }, false, 409));
    await d.app.rejectInboxIntent(row);
    assert.deepEqual(plain(d.app.inboxResolve[row.marker]), { target, busy: false, action: 'reject', error: text });
    assert.equal(d.requests.length, 1);
    assert.equal(d.asked.length, 1);
    assert.deepEqual(d.notices, []);
    assert.deepEqual(plain(d.calls), {});
  }
});

test('rejectInboxIntent: an incomplete search asks again and resends with markerSearchedManually only after a yes', async () => {
  const incomplete = jsonRes({ error: 'The marker search could not be completed: the Freshworks site is rate limited', searchIncomplete: true, pausedUntil: '2026-11-30T10:05:00.000Z' }, false, 409);
  const d = rejectSetup(n => (n === 0 ? incomplete : REJECTED()));
  await d.app.rejectInboxIntent(intentRow());
  assert.deepEqual(d.asked.map(r => [r.title, r.confirmLabel, r.tone]), [
    ['Reject uncertain creation', 'Reject and allow retry', 'danger'],
    ['Marker search incomplete', 'I searched; reject anyway', 'danger'],
  ]);
  assert.equal(d.asked[1].message, 'The marker search could not be completed: the Freshworks site is rate limited\n\n'
    + 'Reject anyway only if you searched for the marker yourself and no record contains it; otherwise a duplicate is created.');
  const base = { direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintenta', createdAt: '2026-11-30T10:00:00Z', noRecordContainsMarker: true };
  assert.deepEqual(d.bodies().map(b => b[3]), [base, { ...base, markerSearchedManually: true }]);
  assert.deepEqual(d.notices, [{ text: 'Rejected: the queued sync creates the record again', type: 'success' }]);
  assert.equal(d.app.inboxResolve[J2F.marker], undefined);
  assert.deepEqual(plain(d.calls), { fetchInbox: 1, fetchHealth: 1 });

  const declined = rejectSetup(() => incomplete, [true, false]);
  await declined.app.rejectInboxIntent(intentRow());
  assert.equal(declined.asked.length, 2);
  assert.equal(declined.requests.length, 1);
  assert.deepEqual(plain(declined.app.inboxResolve[J2F.marker]), { target: '', busy: false, action: 'reject', error: 'The marker search could not be completed: the Freshworks site is rate limited' });
  assert.deepEqual(plain(declined.calls), {});

  // Leaving the Inbox while the second question is open sends nothing more.
  const left = rejectSetup(() => incomplete);
  left.app.askConfirm = async (request: { title: string }) => { if (request.title === 'Marker search incomplete') left.app.leaveInboxPage(); return true; };
  await left.app.rejectInboxIntent(intentRow());
  assert.equal(left.requests.length, 1);

  // The resend is never asked about again.
  const again = rejectSetup(() => incomplete);
  await again.app.rejectInboxIntent(intentRow());
  assert.equal(again.asked.length, 2);
  assert.equal(again.requests.length, 2);
  assert.equal(again.app.inboxResolve[J2F.marker].error, 'The marker search could not be completed: the Freshworks site is rate limited');
});

test('rejectInboxIntent: other refusals, an empty error body and a network error are shown under the row', async () => {
  const replies = [
    jsonRes({ error: 'Creation intent is already resolved' }, false, 409),
    jsonRes({ error: 'The creation intent could not be rejected; inspect it before retrying' }, false, 502),
    jsonRes({}, false, 500),
    { ok: false, status: 500, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } },
  ];
  const texts = ['Creation intent is already resolved', 'The creation intent could not be rejected; inspect it before retrying', 'Reject failed (HTTP 500)', 'Reject failed (HTTP 500)'];
  for (let i = 0; i < replies.length; i++) {
    const d = rejectSetup(() => replies[i]);
    await d.app.rejectInboxIntent(intentRow());
    assert.deepEqual(plain(d.app.inboxResolve[J2F.marker]), { target: '', busy: false, action: 'reject', error: texts[i] });
    assert.equal(d.asked.length, 1);
    assert.deepEqual(d.notices, []);
    assert.deepEqual(plain(d.calls), {});
  }
  const d = rejectSetup(() => Promise.reject(new Error('network down')));
  await d.app.rejectInboxIntent(intentRow());
  assert.deepEqual(plain(d.app.inboxResolve[J2F.marker]), { target: '', busy: false, action: 'reject', error: 'network down' });
});

test('rejectInboxIntent: success says whether a sync was queued, clears the row and reloads the Inbox and health', async () => {
  for (const [queued, text, type] of [
    [true, 'Rejected: the queued sync creates the record again', 'success'],
    [false, 'Rejected; nothing was queued because the rule is disabled or does not sync this direction', 'info'],
  ] as const) {
    const d = rejectSetup(() => jsonRes({ success: true, queued, markerSearch: 'none-found', failedJobsRemoved: 1 }));
    d.app.setInboxResolveTarget(F2J.marker, 'SD-1');
    d.app.setInboxResolveTarget('other', '7');
    await d.app.rejectInboxIntent(F2J_ROW());
    assert.deepEqual(d.notices, [{ text, type }]);
    assert.deepEqual(Object.keys(d.app.inboxResolve), ['other']);
    assert.deepEqual(plain(d.calls), { fetchInbox: 1, fetchHealth: 1 });
  }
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
  assert.ok(html.includes('x-text="currentTabTitle"'));
  const app = loadSyncApp(vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
  }));
  app.tab = 'inbox';
  assert.equal(app.currentTabTitle, 'Inbox');
  assert.match(block, /<template x-if="inbox">/);
  assert.match(block, /Nothing needs attention/);
});

test('the sidebar and the mobile bar show the Inbox badge only above 0', () => {
  const nav = html.slice(html.indexOf('<template x-for="item in navItems"'), html.indexOf('</template>', html.indexOf('<template x-for="item in navItems"')));
  assert.match(nav, /<span x-show="item\.id === 'inbox' && inboxCount > 0"[^>]*x-text="inboxCount" aria-hidden="true">/);
  assert.match(nav, /:aria-label="item\.id === 'inbox' && inboxCount \? item\.title \+ ', ' \+ inboxCount/);
  const mobile = html.slice(html.indexOf('<nav aria-label="Mobile navigation"'), html.indexOf('</nav>', html.indexOf('<nav aria-label="Mobile navigation"')));
  assert.ok(mobile.includes('item in navItems.slice(0, 4)'));
  assert.match(mobile, /<span x-show="item\.id === 'inbox' && inboxCount > 0"[^>]*x-text="inboxCount" aria-hidden="true">/);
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
  for (const name of ['resolveInboxIntent', 'rejectInboxIntent', 'setInboxResolveTarget', 'pushLink', 'unlinkLink', 'retireLink', 'queueJobAction', 'openInboxRule', 'openInboxConnection', 'openInboxTab', 'createBackup', 'copyToClipboard', 'fetchInbox',
    'setInboxJobsView', 'onInboxGroupFilterChange', 'clearInboxGroupFilters', 'inboxGroupRuleOptions', 'inboxCategoryOptions', 'inboxCategoryLabel', 'inboxGroupCounts', 'inboxGroupRuleLabel',
    'inboxGroupHasHintAction', 'inboxGroupsPage', 'openInboxGroup', 'backToInboxGroups', 'fetchInboxGroup', 'inboxGroupJobsPage', 'applyInboxGroupRecord', 'clearInboxGroupRecord',
    'inboxJobLabel', 'inboxJobUrl', 'openInboxJobLogs', 'errorHintsFor', 'openErrorHint', 'directionLabel', 'queueDate']) {
    assert.ok(called.includes(name), name + ' is used');
  }
  for (const name of called) assert.equal(typeof app[name], 'function', `${name} is not a method of syncApp()`);
});

test('each uncertain creation offers Reject next to Resolve, disabled while the row is busy, with one alert for both', () => {
  const section = block.slice(block.indexOf('aria-labelledby="inbox-intents-heading"'), block.indexOf('</section>', block.indexOf('aria-labelledby="inbox-intents-heading"')));
  const form = section.slice(section.indexOf('<form @submit.prevent="resolveInboxIntent(intent)"'), section.indexOf('</form>'));
  assert.match(form, /<button type="button" @click="rejectInboxIntent\(intent\)" :disabled="!!inboxResolveBusy\(intent\.marker\)" class="[^"]*border-rose-500\/30 text-rose-300 hover:bg-rose-500\/10[^"]*">\s*<i x-show="inboxResolveSending\(intent\.marker, 'reject'\)" class="icon-loader-circle animate-spin" aria-hidden="true"><\/i>\s*<span>Reject and allow retry<\/span>\s*<\/button>/);
  assert.match(form, /<button type="submit" :disabled="!!inboxResolveBusy\(intent\.marker\)"[^>]*>\s*<i x-show="inboxResolveSending\(intent\.marker, 'resolve'\)" class="icon-loader-circle animate-spin" aria-hidden="true"><\/i>\s*<span>Resolve<\/span>/);
  assert.match(form, /:value="inboxResolveTarget\(intent\.marker\)" @input="setInboxResolveTarget\(intent\.marker, \$event\.target\.value\)" :disabled="!!inboxResolveBusy\(intent\.marker\)"/);
  // One spinner per button: a Reject never spins the Resolve button and the other way round.
  assert.equal((form.match(/icon-loader-circle/g) || []).length, 2);
  assert.match(section, /No second create is sent until you resolve it with the record that contains the marker, or reject it when no record does\./);
  assert.doesNotMatch(section, /until you name the record it created/);
  assert.match(form, /Reject only when no record contains the marker/);
  assert.equal((section.match(/role="alert"/g) || []).length, 1);
  assert.match(form, /<p x-show="inboxResolveError\(intent\.marker\)" role="alert"[^>]*x-text="inboxResolveError\(intent\.marker\)"><\/p>/);
});

test('the Resolve form reads its row through methods that give the bound values of a row never touched', () => {
  const { app } = dashboard();
  assert.equal(app.inboxResolveTarget('m'), '');
  assert.equal(app.inboxResolveBusy('m'), false);
  assert.equal(app.inboxResolveSending('m', 'resolve'), false);
  assert.equal(app.inboxResolveError('m'), '');
  app.inboxResolve = { m: { target: '105', busy: true, error: '', action: 'reject' } };
  assert.equal(app.inboxResolveTarget('m'), '105');
  assert.equal(app.inboxResolveBusy('m'), true);
  assert.equal(app.inboxResolveSending('m', 'reject'), true);
  assert.equal(app.inboxResolveSending('m', 'resolve'), false);
  app.inboxResolve = { m: { target: '', busy: false, error: 'boom', action: 'reject' } };
  assert.equal(app.inboxResolveSending('m', 'reject'), false, 'no spinner once the request ended');
  assert.equal(app.inboxResolveError('m'), 'boom');
});

test('the rules group names a rule whose configuration cannot be read and sends it to the Sync rules tab (JFSHD-140)', () => {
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
      texts: ['Bad', 'Configuration cannot be read · polling and sync skip it', 'Copy diagnostic summary', 'Open sync rules'],
      status: ['status-failed'],
      clicks: ["openDiagnostic('rule', rule)", 'openInboxRule(rule.integrationId)'],
    }, 'enabled: ' + enabled);
  }
  assert.deepEqual(render({ integrationId: 'i1', integrationName: 'Rule', enabled: true, missing: ['jira'], waitingJobs: 1 }), {
    texts: ['Rule', 'No Jira connection', '· Enabled: nothing is polled', '· 1 queued job waits for a connection', 'Copy diagnostic summary', 'Edit rule'],
    status: ['status-failed'],
    clicks: ["openDiagnostic('rule', rule)", 'openInboxRule(rule.integrationId)'],
  });
  assert.deepEqual(render({ integrationId: 'i2', integrationName: 'Draft', enabled: false, missing: ['jira', 'fresh'], waitingJobs: 2 }).status, ['status-skipped']);

  // An invalid row is not among the loaded rules, so the button opens the Sync rules tab, where it can be deleted.
  d.app.integrations = [rule];
  d.app.openInboxRule('bad');
  assert.equal(d.app.tab, 'integrations');
});

test('an unreadable alert destinations item in the Service group opens the Notifications tab (JFSHD-142)', () => {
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

  const message = 'Alert destinations cannot be read, so no failure alert is sent: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or discard them on the Notifications tab';
  const alerts = { kind: 'ALERTS_UNREADABLE', severity: 'error', message };
  const summary = { text: 'Copy diagnostic summary', click: "openDiagnostic('system', item)" };
  assert.deepEqual(render(alerts), { texts: [message], status: ['status-failed'], buttons: [summary, { text: 'Open notifications', click: "openInboxTab('alerts')" }] });
  // The other Service items keep their own actions and never offer the Notifications tab.
  assert.deepEqual(render({ kind: 'QUEUE_STALE', severity: 'warning', message: 'Waiting' }).buttons.map(b => b.text), [summary.text, 'Open queue']);
  assert.deepEqual(render({ kind: 'BACKUP_FAILED', severity: 'error', message: 'Failed' }).buttons.map(b => b.text), [summary.text, 'Back up now', 'Backup settings']);
  assert.deepEqual(render({ kind: 'ENCRYPTION_KEY_MISSING', severity: 'warning', message: 'No key' }).buttons, [summary]);

  d.app.tab = 'inbox';
  run(render(alerts).buttons[1].click, alerts);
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
    platform: 'freshservice', domain: '', apiKey: '', serviceAgentId: '', dateTimezone: '',
  });
});

// --- Failed jobs by cause (JFSHD-172) -----------------------------------------------

const cause = (over: Record<string, unknown> = {}) => ({
  id: 'g1', integrationId: 'i1', integrationName: 'Rule', direction: 'JIRA_TO_FRESH', category: 'VALIDATION', cause: 'Freshservice rejected <issue>',
  jobs: 342, records: 341, firstFailedAt: '2026-11-29 10:00:00', lastFailedAt: '2026-11-30 09:00:00', ...over,
});
const jobGroups = (items: unknown[], over: Record<string, unknown> = {}) => ({ total: items.length, jobs: 344, limit: 50, offset: 0, items, ...over });
const failedJob = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'SYNC_ISSUE', attempts: 3, maxAttempts: 3, retryBudget: null, lastError: 'boom', updatedAt: '2026-11-30 09:00:00', integrationId: 'i1', integrationName: 'Rule',
  direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshTicketId: null, jiraUrl: null, freshUrl: null, retryable: true, note: null, ...over,
});
const groupPage = (over: Record<string, unknown> = {}) => ({
  checkedAt: '2026-11-30T10:00:00.000Z', group: cause(), total: 2, limit: 50, offset: 0, jobs: [failedJob('j1'), failedJob('j2')], ...over,
});

/** A dashboard on the Inbox whose requests are recorded and answered by `reply(url)`. */
function groupsDashboard(reply: (url: string) => unknown, view: 'list' | 'groups' = 'groups') {
  const d = dashboard({ localStorage: { getItem: (key: string) => (key === 'syncHub.inboxJobsView' ? view : null), setItem: () => {} } });
  const urls: string[] = [];
  d.context.apiRequest = async (url: string) => { urls.push(url); return reply(url); };
  d.app.tab = 'inbox';
  return { ...d, urls };
}

test('attempts are shown against the limit the retries used: 12 for an outage, never "12/5"', () => {
  const { app } = dashboard();
  assert.equal(app.queueAttemptLimit(failedJob('outage', { attempts: 12, maxAttempts: 5, retryBudget: 12 })), 12);
  assert.equal(app.queueAttemptLimit(failedJob('first', { attempts: 1, maxAttempts: 5 })), 5);
  assert.equal(html.split(`x-text="'Attempts ' + job.attempts + '/' + queueAttemptLimit(job)"`).length - 1, 3, 'creations, pairs and standalone jobs');
  assert.doesNotMatch(html, /job\.maxAttempts/);
});

test('the Failed jobs view is read from and written to syncHub.inboxJobsView; only "groups" selects the groups', async () => {
  for (const [stored, expected] of [[null, 'list'], ['', 'list'], ['list', 'list'], ['Groups', 'list'], ['groups', 'groups']] as const) {
    const { app } = dashboard({ localStorage: { getItem: (key: string) => (key === 'syncHub.inboxJobsView' ? stored : null), setItem: () => {} } });
    assert.equal(app.inboxJobsView, expected, String(stored));
  }
  const { app } = dashboard({ localStorage: { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } } });
  assert.equal(app.inboxJobsView, 'list');

  const writes: Array<[string, string]> = [];
  const d = groupsDashboard(() => jsonRes(details({ jobGroups: jobGroups([cause()]) })), 'list');
  d.context.localStorage.setItem = (key: string, value: string) => { writes.push([key, value]); };
  d.app.inboxGroupsOffset = 100;
  d.app.setInboxJobsView('list');
  await settle();
  assert.deepEqual(d.urls, [], 'the same view changes nothing');
  d.app.setInboxJobsView('groups');
  await settle();
  assert.deepEqual(writes, [['syncHub.inboxJobsView', 'groups']]);
  assert.deepEqual(d.urls, ['/api/inbox?view=groups&limit=50&offset=0']);
  d.app.setInboxJobsView('list');
  await settle();
  assert.deepEqual(d.urls.at(-1), '/api/inbox');
  assert.deepEqual(writes.at(-1), ['syncHub.inboxJobsView', 'list']);
  // A storage that refuses writes does not stop the switch.
  d.context.localStorage.setItem = () => { throw new Error('denied'); };
  d.app.setInboxJobsView('groups');
  assert.equal(d.app.inboxJobsView, 'groups');
});

test('switching the view closes the open group and starts at the first page', async () => {
  const d = groupsDashboard(() => jsonRes(details({ jobGroups: jobGroups([cause()]) })), 'list');
  d.app.inboxGroupId = 'g1';
  d.app.inboxGroupPage = groupPage();
  d.app.inboxGroupsOffset = 50;
  d.app.setInboxJobsView('groups');
  assert.equal(d.app.inboxGroupId, null);
  assert.equal(d.app.inboxGroupPage, null);
  assert.equal(d.app.inboxGroupsOffset, 0);
});

test('the groups request carries limit and offset and only the filters that are set, encoded', async () => {
  const d = groupsDashboard(() => jsonRes(details({ jobGroups: jobGroups([cause()]) })));
  await d.app.fetchInbox();
  assert.deepEqual(d.urls, ['/api/inbox?view=groups&limit=50&offset=0']);
  d.app.inboxGroupRule = 'rule 1/a';
  d.app.inboxGroupCategory = 'NOT_FOUND';
  d.app.inboxGroupsOffset = 100;
  await d.app.fetchInbox();
  assert.equal(d.urls.at(-1), '/api/inbox?view=groups&limit=50&offset=100&integrationId=rule%201%2Fa&category=NOT_FOUND');
  d.app.inboxGroupDirection = 'FRESH_TO_JIRA';
  await d.app.fetchInbox();
  assert.equal(d.urls.at(-1), '/api/inbox?view=groups&limit=50&offset=100&integrationId=rule%201%2Fa&direction=FRESH_TO_JIRA&category=NOT_FOUND');
  assert.equal(d.app.inboxGroupFiltersActive, true);
  d.app.inboxJobsView = 'list';
  await d.app.fetchInbox();
  assert.equal(d.urls.at(-1), '/api/inbox', 'the list view sends no query');
});

test('a group filter change resets the offset and closes the open group; Clear filters empties them', async () => {
  const d = groupsDashboard(() => jsonRes(details({ jobGroups: jobGroups([cause()]) })));
  d.app.inboxGroupsOffset = 50;
  d.app.inboxGroupId = 'g1';
  d.app.inboxGroupPage = groupPage();
  d.app.inboxGroupDirection = 'JIRA_TO_FRESH';
  d.app.onInboxGroupFilterChange();
  await settle();
  assert.equal(d.app.inboxGroupsOffset, 0);
  assert.equal(d.app.inboxGroupId, null);
  assert.equal(d.urls.at(-1), '/api/inbox?view=groups&limit=50&offset=0&direction=JIRA_TO_FRESH');
  d.app.inboxGroupRule = 'i1';
  d.app.inboxGroupCategory = 'AUTH';
  d.app.clearInboxGroupFilters();
  await settle();
  assert.equal(d.app.inboxGroupFiltersActive, false);
  assert.equal(d.urls.at(-1), '/api/inbox?view=groups&limit=50&offset=0');
});

test('the group list pages through the groups and clamps a page the groups moved away from, once', async () => {
  let total = 120;
  const d = groupsDashboard(url => {
    const offset = Number(/offset=(\d+)/.exec(url)![1]);
    return jsonRes(details({ jobGroups: jobGroups(offset < total ? [cause()] : [], { total, offset }) }));
  });
  await d.app.fetchInbox();
  assert.equal(d.app.inboxGroupsRangeLabel, '1–50 of 120');
  assert.equal(d.app.inboxGroupsAtEnd, false);
  d.app.inboxGroupsPage(-1);
  assert.equal(d.app.inboxGroupsOffset, 0, 'no page before the first');
  d.app.inboxGroupsPage(1);
  d.app.inboxGroupsPage(1);
  await settle();
  assert.equal(d.app.inboxGroupsOffset, 100);
  assert.equal(d.app.inboxGroupsRangeLabel, '101–120 of 120');
  assert.equal(d.app.inboxGroupsAtEnd, true);
  const before = d.urls.length;
  d.app.inboxGroupsPage(1);
  assert.equal(d.urls.length, before, 'no page after the last');

  total = 60;
  await d.app.fetchInbox();
  assert.deepEqual(d.urls.slice(before), ['/api/inbox?view=groups&limit=50&offset=100', '/api/inbox?view=groups&limit=50&offset=50']);
  assert.equal(d.app.inboxGroupsOffset, 50);
  assert.equal(d.app.inboxGroups.length, 1);

  // An answer that stays empty is not requested again and again.
  total = 0;
  d.app.inboxGroupsOffset = 50;
  const empty = d.urls.length;
  await d.app.fetchInbox();
  assert.equal(d.urls.length, empty + 1, 'no groups at all: nothing to clamp to');
  assert.equal(d.app.inboxGroupsRangeLabel, '');
});

test('the groups state tells loading, unavailable and ready apart, and the summary and counts use singular forms', () => {
  const { app } = dashboard();
  assert.equal(app.inboxGroupsState, 'loading');
  assert.equal(app.inboxGroupsSummary, '');
  app.inbox = details();
  assert.equal(app.inboxGroupsState, 'loading', 'a list-view answer still shown while the groups load');
  app.inbox = details({ jobGroups: null });
  assert.equal(app.inboxGroupsState, 'unavailable');
  assert.deepEqual(plain(app.inboxGroups), []);
  app.inbox = details({ jobGroups: jobGroups([cause()], { total: 2, jobs: 344 }) });
  assert.equal(app.inboxGroupsState, 'ready');
  assert.equal(app.inboxGroupsSummary, '344 failed jobs in 2 groups');
  app.inbox = details({ jobGroups: jobGroups([cause()], { total: 1, jobs: 1 }) });
  assert.equal(app.inboxGroupsSummary, '1 failed job in 1 group');
  assert.equal(app.inboxGroupCounts(cause()), '342 jobs · 341 records');
  assert.equal(app.inboxGroupCounts(cause({ jobs: 1, records: 1 })), '1 job · 1 record');
  assert.equal(app.inboxGroupCounts(cause({ jobs: 2, records: 1 })), '2 jobs · 1 record');
});

test('inboxCategoryLabel names all eight categories and the filter offers them', () => {
  const { app } = dashboard();
  const labels = { VALIDATION: 'Validation', AUTH: 'Authentication', NOT_FOUND: 'Not found', RATE_LIMIT: 'Rate limit', UPSTREAM_OUTAGE: 'Provider outage', NETWORK_ERROR: 'Network', CONFLICT: 'Conflict', UNKNOWN: 'Other' };
  for (const [category, label] of Object.entries(labels)) assert.equal(app.inboxCategoryLabel(category), label);
  assert.deepEqual(plain(app.inboxCategoryOptions()).map((o: any) => [o.id, o.label]), Object.entries(labels));
});

test('the group rule filter lists the rules and keeps a deleted rule selected', () => {
  const { app } = dashboard();
  app.integrations = [{ id: 'i1', name: 'Rule' }];
  app.invalidIntegrations = [{ id: 'i2', name: '' }];
  assert.deepEqual(plain(app.inboxGroupRuleOptions()), [{ id: 'i1', name: 'Rule' }, { id: 'i2', name: 'Unnamed rule' }]);
  app.inboxGroupRule = 'gone';
  assert.deepEqual(plain(app.inboxGroupRuleOptions()).at(-1), { id: 'gone', name: 'Deleted rule' });
  assert.equal(app.inboxGroupRuleLabel(cause()), 'Rule');
  assert.equal(app.inboxGroupRuleLabel(cause({ integrationName: null })), 'Rule no longer exists');
  assert.equal(app.inboxGroupRuleLabel(cause({ integrationName: null, integrationId: null })), 'No rule');
});

test('openInboxGroup requests the first page of the group, with the record only when one is applied', async () => {
  const d = groupsDashboard(() => jsonRes(groupPage()));
  d.app.openInboxGroup('g 1/x');
  await settle();
  assert.deepEqual(d.urls, ['/api/inbox/job-groups/g%201%2Fx?limit=50&offset=0']);
  assert.equal(d.app.inboxGroupId, 'g 1/x');
  assert.equal(d.app.inboxGroupPage.total, 2);
  assert.equal(d.app.inboxGroupLoading, false);
  assert.equal(d.app.inboxGroupError, false);

  d.app.inboxGroupRecord = '  SD-1 ';
  d.app.inboxGroupJobsOffset = 50;
  d.app.applyInboxGroupRecord();
  await settle();
  assert.equal(d.app.inboxGroupRecord, 'SD-1');
  assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g%201%2Fx?limit=50&offset=0&record=SD-1');
  d.app.inboxGroupRecord = '#105';
  d.app.applyInboxGroupRecord();
  await settle();
  assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g%201%2Fx?limit=50&offset=0&record=%23105');
  d.app.clearInboxGroupRecord();
  await settle();
  assert.equal(d.app.inboxGroupRecord, '');
  assert.equal(d.app.inboxGroupRecordApplied, '');
  assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g%201%2Fx?limit=50&offset=0');
  // Another group starts clean.
  d.app.inboxGroupRecord = 'SD-9';
  d.app.applyInboxGroupRecord();
  d.app.openInboxGroup('g2');
  assert.equal(d.app.inboxGroupRecordApplied, '');
  assert.equal(d.app.inboxGroupPage, null);
});

test('the drill-down pages through the jobs and clamps an empty page once', async () => {
  let total = 120;
  const d = groupsDashboard(url => {
    const offset = Number(/offset=(\d+)/.exec(url)![1]);
    return jsonRes(groupPage({ total, offset, jobs: offset < total ? [failedJob('j' + offset)] : [] }));
  });
  d.app.openInboxGroup('g1');
  await settle();
  assert.equal(d.app.inboxGroupJobsRangeLabel, '1–50 of 120');
  assert.equal(d.app.inboxGroupJobsAtEnd, false);
  d.app.inboxGroupJobsPage(-1);
  assert.equal(d.app.inboxGroupJobsOffset, 0);
  d.app.inboxGroupJobsPage(1);
  d.app.inboxGroupJobsPage(1);
  await settle();
  assert.equal(d.app.inboxGroupJobsOffset, 100);
  assert.equal(d.app.inboxGroupJobsRangeLabel, '101–120 of 120');
  assert.equal(d.app.inboxGroupJobsAtEnd, true);
  const before = d.urls.length;
  d.app.inboxGroupJobsPage(1);
  assert.equal(d.urls.length, before);

  total = 60;
  await d.app.fetchInboxGroup();
  assert.deepEqual(d.urls.slice(before), ['/api/inbox/job-groups/g1?limit=50&offset=100', '/api/inbox/job-groups/g1?limit=50&offset=50']);
  assert.equal(d.app.inboxGroupJobsOffset, 50);
  assert.equal(d.app.inboxGroupJobsRangeLabel, '51–60 of 60');
});

test('a group answer that is superseded, from a closed group, after leaving the page or a 401 is ignored', async () => {
  const d = groupsDashboard(() => jsonRes({}));
  const pending: Array<(res: unknown) => void> = [];
  d.context.apiRequest = () => new Promise(resolve => pending.push(resolve));
  d.app.inboxGroupId = 'g1';
  const first = d.app.fetchInboxGroup();
  const second = d.app.fetchInboxGroup();
  pending[1](jsonRes(groupPage({ total: 2 })));
  await second;
  pending[0](jsonRes(groupPage({ total: 9 })));
  await first;
  assert.equal(d.app.inboxGroupPage.total, 2);
  assert.equal(d.app.inboxGroupLoading, false);

  const third = d.app.fetchInboxGroup();
  d.app.closeInboxGroup();
  pending[2](jsonRes(groupPage({ total: 5 })));
  await third;
  assert.equal(d.app.inboxGroupPage, null);
  assert.equal(d.app.inboxGroupLoading, false);

  d.app.inboxGroupId = 'g1';
  const fourth = d.app.fetchInboxGroup();
  assert.equal(d.app.inboxGroupLoading, true);
  d.app.leaveInboxPage();
  assert.equal(d.app.inboxGroupLoading, false);
  pending[3](jsonRes(groupPage({ total: 7 })));
  await fourth;
  assert.equal(d.app.inboxGroupPage, null, 'leaving the Inbox drops the answer in flight');

  const fifth = d.app.fetchInboxGroup();
  pending[4](jsonRes({}, false, 401));
  await fifth;
  assert.equal(d.app.inboxGroupPage, null);
  assert.equal(d.app.inboxGroupError, false);
  assert.equal(d.app.inboxGroupLoading, false);
});

test('a failed group load keeps the last page and sets the error; a later success clears it', async () => {
  let reply: unknown = jsonRes(groupPage({ total: 2 }));
  const d = groupsDashboard(() => reply);
  d.app.openInboxGroup('g1');
  await settle();
  for (const failed of [jsonRes({ error: 'Invalid group' }, false, 400), jsonRes({}), Promise.reject(new Error('network down'))]) {
    reply = failed;
    await d.app.fetchInboxGroup();
    assert.equal(d.app.inboxGroupPage.total, 2);
    assert.equal(d.app.inboxGroupError, true);
    assert.equal(d.app.inboxGroupLoading, false);
  }
  reply = jsonRes(groupPage({ total: 3 }));
  await d.app.fetchInboxGroup();
  assert.equal(d.app.inboxGroupPage.total, 3);
  assert.equal(d.app.inboxGroupError, false);
});

test('a successful Inbox load in the By cause view refreshes the open group, and the list view and a closed group do not', async () => {
  const d = groupsDashboard(url => (url.startsWith('/api/inbox/job-groups/') ? jsonRes(groupPage()) : jsonRes(details({ jobGroups: jobGroups([cause()]) }))));
  await d.app.fetchInbox();
  assert.deepEqual(d.urls, ['/api/inbox?view=groups&limit=50&offset=0'], 'no open group');
  d.app.inboxGroupId = 'g1';
  await d.app.fetchInbox();
  await settle();
  assert.deepEqual(d.urls.slice(1), ['/api/inbox?view=groups&limit=50&offset=0', '/api/inbox/job-groups/g1?limit=50&offset=0']);
  assert.equal(d.app.inboxGroupPage.total, 2);

  d.app.inboxJobsView = 'list';
  d.urls.length = 0;
  await d.app.fetchInbox();
  await settle();
  assert.deepEqual(d.urls, ['/api/inbox']);

  // A failed Inbox load leaves the open group alone.
  d.app.inboxJobsView = 'groups';
  d.context.apiRequest = async (url: string) => { d.urls.push(url); return jsonRes({}, false, 503); };
  d.urls.length = 0;
  await d.app.fetchInbox();
  await settle();
  assert.deepEqual(d.urls, ['/api/inbox?view=groups&limit=50&offset=0']);
});

test('openInboxPage resets the groups and keeps the view; leaveInboxPage drops a group request in flight', () => {
  const { app } = dashboard({ localStorage: { getItem: (key: string) => (key === 'syncHub.inboxJobsView' ? 'groups' : null), setItem: () => {} } });
  countLoaders(app);
  app.inboxGroupRule = 'i1';
  app.inboxGroupDirection = 'FRESH_TO_JIRA';
  app.inboxGroupCategory = 'AUTH';
  app.inboxGroupsOffset = 100;
  app.inboxGroupId = 'g1';
  app.inboxGroupPage = groupPage();
  app.inboxGroupJobsOffset = 50;
  app.inboxGroupRecordApplied = 'SD-1';
  app.openInboxPage();
  assert.equal(app.inboxJobsView, 'groups');
  assert.equal(app.inboxGroupRule, '');
  assert.equal(app.inboxGroupDirection, '');
  assert.equal(app.inboxGroupCategory, '');
  assert.equal(app.inboxGroupsOffset, 0);
  assert.equal(app.inboxGroupId, null);
  assert.equal(app.inboxGroupPage, null);
  assert.equal(app.inboxGroupJobsOffset, 0);
  assert.equal(app.inboxGroupRecordApplied, '');

  const seq = app.inboxGroupSeq;
  app.inboxGroupLoading = true;
  app.leaveInboxPage();
  assert.equal(app.inboxGroupSeq, seq + 1);
  assert.equal(app.inboxGroupLoading, false);
});

test('inboxJobRows is the newest jobs in the list view and the open group\'s page in the By cause view', () => {
  const { app } = dashboard();
  assert.deepEqual(plain(app.inboxJobRows), []);
  app.inbox = details({ items: { ...details().items, jobs: [failedJob('flat')] } });
  assert.deepEqual(plain(app.inboxJobRows).map((j: any) => j.id), ['flat']);
  app.inboxJobsView = 'groups';
  assert.deepEqual(plain(app.inboxJobRows), [], 'no open group');
  app.inboxGroupPage = groupPage();
  assert.deepEqual(plain(app.inboxJobRows).map((j: any) => j.id), ['j1', 'j2']);
  app.inboxJobsView = 'list';
  assert.deepEqual(plain(app.inboxJobRows).map((j: any) => j.id), ['flat']);
});

test('inboxOpenGroup is the group of the list before its page loads and the page\'s group after', () => {
  const { app } = dashboard();
  assert.equal(app.inboxOpenGroup, null);
  app.inbox = details({ jobGroups: jobGroups([cause(), cause({ id: 'g2', jobs: 2 })]) });
  app.inboxGroupId = 'g2';
  assert.equal(app.inboxOpenGroup.jobs, 2);
  assert.deepEqual(plain(app.inboxGroupRows).map((g: any) => g.id), ['g2']);
  app.inboxGroupPage = groupPage({ group: cause({ id: 'g2', jobs: 1 }) });
  assert.equal(app.inboxOpenGroup.jobs, 1);
  app.inboxGroupPage = groupPage({ group: null });
  assert.equal(app.inboxOpenGroup, null, 'the group has no failed job any more');
  assert.deepEqual(plain(app.inboxGroupRows), []);
  app.inboxGroupId = 'missing';
  app.inboxGroupPage = null;
  assert.equal(app.inboxOpenGroup, null);
  app.inboxGroupId = null;
  assert.deepEqual(plain(app.inboxGroupRows).map((g: any) => g.id), ['g1', 'g2']);
});

test('a group offers the jump of its hint, otherwise Edit rule', () => {
  const { app } = dashboard();
  app.integrations = [{ id: 'i1', name: 'Rule', enabled: true, jiraProjectKey: 'SD', jiraConnectionId: 'cj', freshConnectionId: 'cf', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', freshBypassMandatoryOnResolve: false }];
  app.connections = [{ id: 'cj', type: 'jira', name: 'Jira', usedBy: [], config: { baseUrl: 'https://example.atlassian.net', email: 'sync@example.com' } }, { id: 'cf', type: 'fresh', name: 'Fresh', usedBy: [], config: { platform: 'freshservice', domain: 'example.freshservice.com' } }];
  const validation = 'HTTP 400 Field Validation Error: business_rules: Resolution Note is required; Validation failed';
  assert.ok(app.errorHintFor(validation, 'i1').action, 'the hint has a button');
  assert.equal(app.inboxGroupHasHintAction(cause({ cause: validation })), true);
  assert.equal(app.inboxGroupHasHintAction(cause({ cause: null })), false);
  assert.equal(app.inboxGroupHasHintAction(cause({ cause: 'Something nobody has a hint for' })), false);
});

test('openInboxJobLogs filters the Activity logs to the record of the job under its rule', () => {
  const { app } = dashboard();
  const filters: unknown[] = [];
  app.setLogFilters = (f: unknown) => filters.push(f);
  app.tab = 'inbox';
  app.openInboxJobLogs(failedJob('j1'));
  assert.equal(app.tab, 'logs');
  app.tab = 'inbox';
  app.openInboxJobLogs(failedJob('j2', { jiraKey: null, freshTicketId: 105, integrationId: null }));
  assert.equal(app.tab, 'logs');
  assert.deepEqual(plain(filters), [
    { status: 'ALL', search: 'SD-1', integrationId: 'i1', triggerSource: '', direction: '', from: '', to: '' },
    { status: 'ALL', search: '#105', integrationId: '', triggerSource: '', direction: '', from: '', to: '' },
  ]);
  // The real filter state follows.
  const real = dashboard().app;
  real.openInboxJobLogs(failedJob('j3'));
  assert.equal(real.logSearch, 'SD-1');
  assert.equal(real.logIntegrationId, 'i1');
});

test('a job names its record and links it only through an http(s) URL', () => {
  const { app } = dashboard();
  assert.equal(app.inboxJobLabel(failedJob('j1')), 'SD-1');
  assert.equal(app.inboxJobLabel(failedJob('j2', { jiraKey: null, freshTicketId: 105 })), '#105');
  assert.equal(app.inboxJobLabel(failedJob('j3', { jiraKey: null })), 'j3');
  assert.equal(app.inboxJobUrl(failedJob('j1')), '');
  assert.equal(app.inboxJobUrl(failedJob('j1', { jiraUrl: 'https://jira.example/browse/SD-1' })), 'https://jira.example/browse/SD-1');
  assert.equal(app.inboxJobUrl(failedJob('j2', { jiraKey: null, freshTicketId: 105, freshUrl: 'https://x.freshservice.com/a/tickets/105' })), 'https://x.freshservice.com/a/tickets/105');
  assert.equal(app.inboxJobUrl(failedJob('j2', { jiraKey: null, freshTicketId: 105, jiraUrl: 'https://jira.example/browse/SD-1' })), '', 'the URL of the record the label shows');
  assert.equal(app.inboxJobUrl(failedJob('j1', { jiraUrl: 'javascript:alert(1)' })), '');
});

test('Retry and Dismiss from an open group reload the Inbox, and through it the group, and health', async () => {
  for (const action of ['retry', 'dismiss']) {
    const d = groupsDashboard(url => (url.startsWith('/api/inbox/job-groups/') ? jsonRes(groupPage()) : url.startsWith('/api/inbox') ? jsonRes(details({ jobGroups: jobGroups([cause()]) })) : jsonRes({ requeued: 1, skipped: 0, deleted: 1 })));
    const calls = countLoaders(d.app);
    d.app.inboxGroupId = 'g1';
    await d.app.queueJobAction(action, 'j1');
    assert.deepEqual(plain(calls), { fetchStats: 1, fetchInbox: 1, fetchHealth: 1 });
  }
  // With the real loader the open group is requested again.
  const d = groupsDashboard(url => (url.startsWith('/api/queue') ? jsonRes({ requeued: 1, skipped: 0 }) : url.startsWith('/api/inbox/job-groups/') ? jsonRes(groupPage()) : jsonRes(details({ jobGroups: jobGroups([cause()]) }))));
  d.app.fetchStats = async () => {};
  d.app.fetchHealth = async () => {};
  d.app.inboxGroupId = 'g1';
  await d.app.queueJobAction('retry', 'j1');
  await settle();
  assert.deepEqual(d.urls, ['/api/queue/j1/retry', '/api/inbox?view=groups&limit=50&offset=0', '/api/inbox/job-groups/g1?limit=50&offset=0']);
});

// --- Failed jobs by cause: markup -------------------------------------------------------

const jobsSection = block.slice(block.indexOf('aria-labelledby="inbox-jobs-heading"'), block.indexOf('</section>', block.indexOf('aria-labelledby="inbox-jobs-heading"')));

test('the job rows are one list over inboxJobRows, with Retry only where the server allows it and no group-level action', () => {
  assert.equal((jobsSection.match(/<template x-for="job in /g) || []).length, 1);
  assert.equal((jobsSection.match(/<template x-for="job in inboxJobRows" :key="job\.id">/g) || []).length, 1);
  assert.doesNotMatch(jobsSection, /inbox\.items\.jobs\b(?!\.length)/, 'the flat list is read through inboxJobRows');
  const retries = [...jobsSection.matchAll(/<button[^>]*@click="queueJobAction\('retry'[^>]*>/g)].map(m => m[0]);
  assert.equal(retries.length, 1);
  assert.match(retries[0], /x-show="job\.retryable"/);
  const actions = [...jobsSection.matchAll(/queueJobAction\(([^)]*)\)/g)].map(m => m[1]);
  assert.deepEqual(actions, ["'retry', job.id", "'dismiss', job.id"], 'there is no retry or dismiss of a whole group');
  assert.equal(/group\.id[^"]*(retry|dismiss)|(retry|dismiss)[^"]*group\.id/i.test(jobsSection.replace(/openInboxGroup\(group\.id\)/g, '')), false);
  assert.equal(jobsSection.includes('x-html'), false);
});

test('the view toggle is a labelled group of two pressed buttons that call setInboxJobsView', () => {
  assert.match(jobsSection, /<div x-show="inbox\.counts\.jobs > 0" role="group" aria-label="Failed jobs view"/);
  assert.match(jobsSection, /<button type="button" @click="setInboxJobsView\('list'\)" :aria-pressed="inboxJobsView === 'list' \? 'true' : 'false'"/);
  assert.match(jobsSection, /<button type="button" @click="setInboxJobsView\('groups'\)" :aria-pressed="inboxJobsView === 'groups' \? 'true' : 'false'"/);
  assert.match(jobsSection, />List<\/button>/);
  assert.match(jobsSection, />By cause<\/button>/);
  assert.match(jobsSection, /<span class="text-slate-400 tabular-nums" x-text="inbox\.counts\.jobs"><\/span>/, 'the count does not depend on the view');
});

test('record links open in a new tab without an opener, and Log is offered only for a job that names a record', () => {
  const links = [...jobsSection.matchAll(/<a [^>]*>/g)].map(m => m[0]);
  assert.equal(links.length, 1);
  assert.match(links[0], /:href="inboxJobUrl\(job\)"/);
  assert.match(links[0], /target="_blank" rel="noopener noreferrer"/);
  assert.match(jobsSection, /<button type="button" x-show="job\.jiraKey \|\| job\.freshTicketId" @click="openInboxJobLogs\(job\)"[^>]*>Log<\/button>/);
  for (const tag of jobsSection.match(/<[^>]*target="_blank"[^>]*>/g) || []) assert.match(tag, /rel="noopener noreferrer"/);
});

test('the group rows and the drill-down use the texts of the design', () => {
  for (const text of ['Could not group the failed jobs; see the server log', 'No groups match the filters', 'No failed jobs are left in this group', 'No error text was stored', 'All groups', 'Show jobs', 'Edit rule', 'All directions', 'All categories', 'Clear filters']) {
    assert.ok(jobsSection.includes(text), text);
  }
  assert.match(jobsSection, /@click="backToInboxGroups\(\)"/);
  assert.match(jobsSection, /@click="openInboxGroup\(group\.id\)"/);
  assert.match(jobsSection, /<form [^>]*@submit\.prevent="applyInboxGroupRecord\(\)"/);
  assert.match(jobsSection, /x-model="inboxGroupRecord"/);
  assert.match(jobsSection, /@click="clearInboxGroupRecord\(\)"/);
  assert.match(jobsSection, /x-text="'Last ' \+ queueDate\(group\.lastFailedAt\)"/);
  assert.match(jobsSection, /x-text="'first ' \+ queueDate\(group\.firstFailedAt\)"/);
  assert.match(jobsSection, /errorHintsFor\(group\.cause, group\.integrationId\)/);
  assert.match(jobsSection, /openErrorHint\(hint, group\.integrationId\)/);
  assert.match(jobsSection, /x-show="group\.integrationId &amp;&amp; group\.integrationName &amp;&amp; !inboxGroupHasHintAction\(group\)" @click="openInboxRule\(group\.integrationId\)"/);
  assert.equal((jobsSection.match(/<template x-for="group in /g) || []).length, 1);
});

// --- Review corrections: record search, failed first load, offsets, clamp guard, focus ------------------------

test('the record search sends only a Jira key or a ticket id; anything else shows the message and changes nothing', async () => {
  const d = groupsDashboard(() => jsonRes(groupPage()));
  d.app.openInboxGroup('g1');
  await settle();
  d.app.inboxGroupRecord = 'SD-1';
  d.app.applyInboxGroupRecord();
  await settle();
  d.app.inboxGroupJobsOffset = 50;
  const before = d.urls.length;
  for (const bad of ['SD 1', 'SD-', '-1', '1-SD', '0', '#0', '##5', '105 106', 'SD-1; drop', 'a'.repeat(51) + '-1', 'SD-' + '1'.repeat(16), '1'.repeat(16)]) {
    d.app.inboxGroupRecord = bad;
    d.app.applyInboxGroupRecord();
    assert.equal(d.app.inboxGroupRecordError, 'Enter a Jira key such as SD-1 or a Freshworks ticket id such as 105', bad);
    assert.equal(d.app.inboxGroupRecordApplied, 'SD-1', bad);
    assert.equal(d.app.inboxGroupJobsOffset, 50, bad);
  }
  await settle();
  assert.equal(d.urls.length, before, 'nothing was sent');
  assert.equal(d.app.inboxGroupPage.total, 2, 'the rows stay');
  assert.equal(d.app.inboxGroupError, false);

  for (const [good, sent] of [['SD-1', 'SD-1'], ['  sd_x-12 ', 'sd_x-12'], ['#105', '%23105'], ['105', '105']]) {
    d.app.inboxGroupRecord = good;
    d.app.applyInboxGroupRecord();
    await settle();
    assert.equal(d.app.inboxGroupRecordError, '', good);
    assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g1?limit=50&offset=0&record=' + sent, good);
  }
  // The message goes with a valid search, Clear, and opening or closing a group.
  d.app.inboxGroupRecord = 'nope';
  d.app.applyInboxGroupRecord();
  d.app.inboxGroupRecord = '';
  d.app.applyInboxGroupRecord();
  assert.equal(d.app.inboxGroupRecordError, '', 'an empty input clears the search');
  assert.equal(d.app.inboxGroupRecordApplied, '');
  d.app.inboxGroupRecord = 'nope';
  d.app.applyInboxGroupRecord();
  d.app.clearInboxGroupRecord();
  assert.equal(d.app.inboxGroupRecordError, '');
  d.app.inboxGroupRecord = 'nope';
  d.app.applyInboxGroupRecord();
  d.app.openInboxGroup('g2');
  assert.equal(d.app.inboxGroupRecordError, '');
  d.app.inboxGroupRecord = 'nope';
  d.app.applyInboxGroupRecord();
  d.app.closeInboxGroup();
  assert.equal(d.app.inboxGroupRecordError, '');
});

test('a failed first groups load is "failed", not "loading", and Retry loads again', async () => {
  const { app, context } = dashboard();
  let reply: unknown = jsonRes({}, false, 503);
  context.apiRequest = async () => reply;
  app.inboxJobsView = 'groups';
  app.inbox = details();
  assert.equal(app.inboxGroupsState, 'loading');
  await app.fetchInbox();
  assert.equal(app.inboxError, true);
  assert.equal(app.inboxGroupsState, 'failed');
  app.inboxLoading = true;
  assert.equal(app.inboxGroupsState, 'loading', 'a retry in flight');
  app.inboxLoading = false;
  reply = jsonRes(details({ jobGroups: jobGroups([cause()]) }));
  await app.fetchInbox();
  assert.equal(app.inboxGroupsState, 'ready');
  // A failed reload after groups were shown keeps them.
  reply = jsonRes({}, false, 503);
  await app.fetchInbox();
  assert.equal(app.inboxGroupsState, 'ready');
  app.inbox = details({ jobGroups: null });
  assert.equal(app.inboxGroupsState, 'unavailable');
});

test('a failed page load keeps the offset of the rows on screen: the range label and the next request do not skip a page', async () => {
  let fail = false;
  const d = groupsDashboard(url => {
    if (fail) return jsonRes({}, false, 503);
    const offset = Number(/offset=(\d+)/.exec(url)![1]);
    return url.startsWith('/api/inbox/job-groups/')
      ? jsonRes(groupPage({ total: 120, offset, jobs: [failedJob('j' + offset)] }))
      : jsonRes(details({ jobGroups: jobGroups([cause()], { total: 120, offset }) }));
  });
  await d.app.fetchInbox();
  fail = true;
  d.app.inboxGroupsPage(1);
  await settle();
  assert.equal(d.app.inboxError, true);
  assert.equal(d.app.inboxGroupsOffset, 0);
  assert.equal(d.app.inboxGroupsRangeLabel, '1–50 of 120');
  fail = false;
  d.app.inboxGroupsPage(1);
  await settle();
  assert.equal(d.urls.at(-1), '/api/inbox?view=groups&limit=50&offset=50', 'the next page, not the one after');

  d.app.openInboxGroup('g1');
  await settle();
  fail = true;
  d.app.inboxGroupJobsPage(1);
  await settle();
  assert.equal(d.app.inboxGroupError, true);
  assert.equal(d.app.inboxGroupJobsOffset, 0);
  assert.equal(d.app.inboxGroupJobsRangeLabel, '1–50 of 120');
  fail = false;
  d.app.inboxGroupJobsPage(1);
  await settle();
  assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g1?limit=50&offset=50');
});

test('an answer that stays empty past the end is clamped once, never twice, in the list and the drill-down', async () => {
  const list = groupsDashboard(() => jsonRes(details({ jobGroups: jobGroups([], { total: 120, offset: 100 }) })));
  list.app.inboxGroupsOffset = 100;
  await list.app.fetchInbox();
  await settle();
  assert.deepEqual(list.urls, ['/api/inbox?view=groups&limit=50&offset=100', '/api/inbox?view=groups&limit=50&offset=100']);

  const drill = groupsDashboard(() => jsonRes(groupPage({ total: 120, offset: 100, jobs: [] })));
  drill.app.inboxGroupId = 'g1';
  drill.app.inboxGroupJobsOffset = 100;
  await drill.app.fetchInboxGroup();
  await settle();
  assert.deepEqual(drill.urls, ['/api/inbox/job-groups/g1?limit=50&offset=100', '/api/inbox/job-groups/g1?limit=50&offset=100']);
});

test('opening a group moves the focus to All groups; the All groups button moves it to the Show jobs button of that group', async () => {
  const focused: string[] = [];
  const element = (id: string) => ({ focus: () => focused.push(id) });
  const present = new Set(['inbox-groups-back', 'inbox-group-show-g1', 'inbox-group-rule']);
  const d = groupsDashboard(() => jsonRes(groupPage()));
  d.context.document.getElementById = (id: string) => (present.has(id) ? element(id) : null);
  d.context.document.querySelector = (selector: string) => (selector === '[id^="inbox-group-show-"]' ? element('first-show') : null);
  d.app.openInboxGroup('g1');
  await settle();
  assert.deepEqual(focused, ['inbox-groups-back']);
  focused.length = 0;
  d.app.backToInboxGroups();
  assert.equal(d.app.inboxGroupId, null);
  assert.deepEqual(focused, ['inbox-group-show-g1']);

  // The group is gone from the list: the first group control takes the focus; with no group, the rule filter.
  focused.length = 0;
  d.app.inboxGroupId = 'gone';
  d.app.backToInboxGroups();
  assert.deepEqual(focused, ['first-show']);
  focused.length = 0;
  d.context.document.querySelector = () => null;
  d.app.inboxGroupId = 'gone';
  d.app.backToInboxGroups();
  assert.deepEqual(focused, ['inbox-group-rule']);

  // Filters, view switches and page entry close a group without moving the focus.
  focused.length = 0;
  d.app.inboxGroupId = 'g1';
  d.app.onInboxGroupFilterChange();
  d.app.inboxGroupId = 'g1';
  d.app.setInboxJobsView('list');
  d.app.inboxGroupId = 'g1';
  countLoaders(d.app);
  d.app.openInboxPage();
  await settle();
  assert.deepEqual(focused, []);
});

test('the group controls the focus moves to exist, and the record message sits under the search form', () => {
  assert.match(jobsSection, /<button type="button" id="inbox-groups-back" @click="backToInboxGroups\(\)"/);
  assert.match(jobsSection, /<button type="button" :id="'inbox-group-show-' \+ group\.id" x-show="!inboxGroupId" @click="openInboxGroup\(group\.id\)"/);
  assert.match(jobsSection, /<select id="inbox-group-rule"/);
  assert.doesNotMatch(jobsSection, /@click="closeInboxGroup\(\)"/);
  assert.match(jobsSection, /<\/form>\s*<p x-show="inboxGroupRecordError" role="alert" class="text-rose-300 break-words" x-text="inboxGroupRecordError"><\/p>/);
  assert.match(jobsSection, /inboxGroupsState === 'failed'[^>]*role="alert"[^>]*>\s*<span>The failed job groups could not be loaded<\/span>\s*<button type="button" @click="fetchInbox\(\)"/);
});

test('while the Failed jobs group cannot be checked, the card shows only that message and the open group is not reloaded', async () => {
  const d = groupsDashboard(url => (url.startsWith('/api/inbox/job-groups/') ? jsonRes(groupPage())
    : jsonRes(details({ counts: { ...counts, jobs: 0 }, unavailable: ['jobs'], jobGroups: null }))));
  d.app.inboxGroupId = 'g1';
  await d.app.fetchInbox();
  await settle();
  assert.equal(d.app.inboxJobsChecked, false);
  assert.deepEqual(d.urls, ['/api/inbox?view=groups&limit=50&offset=0'], 'no group request');
  d.context.apiRequest = async (url: string) => { d.urls.push(url); return url.startsWith('/api/inbox/job-groups/') ? jsonRes(groupPage()) : jsonRes(details({ jobGroups: jobGroups([cause()]) })); };
  await d.app.fetchInbox();
  await settle();
  assert.equal(d.app.inboxJobsChecked, true);
  assert.equal(d.urls.at(-1), '/api/inbox/job-groups/g1?limit=50&offset=0', 'reloaded once it can be checked');

  // The By cause block, the job rows and the group pager all wait for the jobs group.
  assert.match(jobsSection, /<div x-show="inboxJobsView === 'groups' &amp;&amp; inboxJobsChecked"/);
  assert.match(jobsSection, /<ul x-show="inboxJobsChecked &amp;&amp; \(inboxJobsView === 'list' \|\| !!inboxGroupId\)"/);
  assert.match(jobsSection, /<div x-show="inboxJobsChecked &amp;&amp; !!inboxGroupId &amp;&amp; inboxGroupJobsRangeLabel"/);
});

test('Edit rule is offered only for a group whose rule still exists', () => {
  assert.match(jobsSection, /x-show="group\.integrationId &amp;&amp; group\.integrationName &amp;&amp; !inboxGroupHasHintAction\(group\)" @click="openInboxRule\(group\.integrationId\)"/);
});

test('a range label is empty while the shown offset is past a total that shrank, never inverted', async () => {
  const { app } = dashboard();
  app.inbox = details({ jobGroups: jobGroups([], { total: 40, offset: 50 }) });
  app.inboxGroupsOffset = 50;
  assert.equal(app.inboxGroupsRangeLabel, '');
  app.inboxGroupsOffset = 0;
  assert.equal(app.inboxGroupsRangeLabel, '1–40 of 40');
  app.inboxGroupPage = groupPage({ total: 40, offset: 50, jobs: [] });
  app.inboxGroupJobsOffset = 50;
  assert.equal(app.inboxGroupJobsRangeLabel, '');
  app.inboxGroupJobsOffset = 0;
  assert.equal(app.inboxGroupJobsRangeLabel, '1–40 of 40');
});

test('the groups empty state follows the total, not the page: no "nothing to group" while the offset is past a shrunken total', () => {
  assert.match(jobsSection, /<p x-show="!inboxGroupId &amp;&amp; inboxGroupsState === 'ready' &amp;&amp; inbox\.jobGroups\.total === 0" class="text-slate-400" x-text="inboxGroupFiltersActive \? 'No groups match the filters' : 'No failed jobs to group'"><\/p>/);
  assert.doesNotMatch(jobsSection, /inboxGroups\.length === 0/);
});
