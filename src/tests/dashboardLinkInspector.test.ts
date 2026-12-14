import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The Link Inspector (JFSHD-122): the expanded row of the Synced issues page loads GET /api/links/:id/details.

function dashboard() {
  const errors: unknown[][] = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: (...args: unknown[]) => { errors.push(args); } },
    setInterval: () => {},
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  app.notify = () => {};
  app.fetchStats = async () => {};
  return { app, context, errors };
}

const jsonRes = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const pair = (over: Record<string, unknown> = {}) => ({
  id: 'l1', integrationId: 'i1', integrationName: 'Rule', jiraIssueKey: 'SD-1', freshTicketId: 105, lastSyncedAt: '',
  jiraUrl: null, freshUrl: null, state: 'ACTIVE', pending: [], missingRemote: null, ...over,
});
const side = (over: Record<string, unknown> = {}) => ({ status: null, statusCategory: null, priority: null, assignee: null, updatedAt: null, ...over });
const details = (over: Record<string, unknown> = {}) => ({ link: pair(), jira: side(), fresh: side(), runs: [], moreRuns: false, ...over });
const rule = (over: Record<string, unknown> = {}) => ({
  id: 'i1', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL',
  conflictResolution: 'LAST_WINS', userSync: { autoMapByEmail: false, userMappings: [] }, ...over,
});

test('expanding a pair sends one GET with the encoded id; collapsing it drops the details', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes(details({ link: pair({ id: 'a/b c' }) })); };
  app.toggleLink('a/b c');
  assert.equal(app.linkDetailsLoading, true);
  await settle();
  assert.deepEqual(urls, ['/api/links/a%2Fb%20c/details']);
  assert.equal(app.expandedLinkId, 'a/b c');
  assert.equal(app.linkDetails.link.id, 'a/b c');
  assert.equal(app.linkDetailsLoading, false);
  assert.equal(app.linkDetailsError, '');
  app.toggleLink('a/b c');
  assert.equal(app.expandedLinkId, null);
  assert.equal(app.linkDetails, null);
  assert.equal(urls.length, 1, 'collapsing sends nothing');
});

test('a late answer is dropped after collapsing, expanding another pair or leaving the page', async () => {
  for (const after of ['collapse', 'other', 'leave'] as const) {
    const { app, context } = dashboard();
    const answers: Record<string, ReturnType<typeof deferred<unknown>>> = {};
    context.apiRequest = (url: string) => { answers[url] = deferred(); return answers[url].promise; };
    app.toggleLink('l1');
    if (after === 'collapse') app.toggleLink('l1');
    if (after === 'other') app.toggleLink('l2');
    if (after === 'leave') app.leaveLinksPage();
    answers['/api/links/l1/details'].resolve(jsonRes(details()));
    await settle();
    if (after === 'other') {
      assert.equal(app.linkDetails, null, after);
      assert.equal(app.linkDetailsLoading, true, `${after}: still loading the other pair`);
      answers['/api/links/l2/details'].resolve(jsonRes(details({ link: pair({ id: 'l2' }) })));
      await settle();
      assert.equal(app.linkDetails.link.id, 'l2');
    } else {
      assert.equal(app.linkDetails, null, after);
      assert.equal(app.linkDetailsLoading, false, after);
      assert.equal(app.linkDetailsError, '', after);
    }
  }
});

test('404 says the pair no longer exists, another failure a short error, a 401 nothing; no rejection escapes', async () => {
  const { app, context, errors } = dashboard();
  context.apiRequest = async () => jsonRes({ error: 'Sync link not found' }, 404);
  await app.fetchLinkDetails('gone');
  assert.equal(app.linkDetailsError, 'This pair no longer exists');
  assert.equal(app.linkDetails, null);
  context.apiRequest = async () => jsonRes({ error: 'boom' }, 500);
  await app.fetchLinkDetails('l1');
  assert.equal(app.linkDetailsError, 'The details of this pair could not be loaded');
  assert.equal(app.linkDetailsLoading, false);
  context.apiRequest = async () => jsonRes({}, 401);
  await app.fetchLinkDetails('l1');
  assert.equal(app.linkDetailsError, '');
  assert.equal(app.linkDetails, null);
  assert.equal(app.linkDetailsLoading, false);
  assert.ok(errors.length >= 1);
  // Without a stub the real client runs and this context has no fetch: the error stays inside the loader.
  const real = dashboard();
  real.app.toggleLink('l1');
  await settle();
  assert.equal(real.app.linkDetailsError, 'The details of this pair could not be loaded');
  assert.ok(real.errors.length >= 1);
});

test('a push, link or unlink that ends reloads the details of the pair still expanded on the Synced issues tab', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes(details()); };
  app.fetchLinks = async () => true;
  app.fetchInbox = async () => {};
  app.fetchHealth = async () => {};
  app.tab = 'links';
  app.expandedLinkId = 'l1';
  app.linkPushFinished('l1', 'SD-1 / #105', { tone: 'success', text: 'Pushed' });
  app.linkPushFinished('l2', 'SD-2 / #106', { tone: 'success', text: 'Pushed' });
  app.tab = 'inbox';
  app.linkPushFinished('l1', 'SD-1 / #105', { tone: 'success', text: 'Pushed' });
  await settle();
  assert.deepEqual(urls, ['/api/links/l1/details']);
  assert.equal(app.linkDetails.link.id, 'l1');
});

test('an unlink or retire of the expanded pair collapses it and asks for no details of the removed pair', async () => {
  for (const action of ['unlinkLink', 'retireLink'] as const) {
    const { app, context } = dashboard();
    const urls: string[] = [];
    context.apiRequest = async (url: string, init?: { method?: string }) => {
      urls.push((init?.method || 'GET') + ' ' + url);
      if (url.startsWith('/api/links?')) return jsonRes({ links: [], total: 0 });
      if (url.endsWith('/details')) return jsonRes({ error: 'Sync link not found' }, 404);
      return jsonRes({ success: true });
    };
    app.askConfirm = async () => true;
    app.tab = 'links';
    app.expandedLinkId = 'l1';
    app.linkDetails = details();
    await app[action](pair({ state: 'MISSING_REMOTE' }));
    await settle();
    assert.equal(urls.some(url => url.endsWith('/details')), false, `${action}: ${urls.join(', ')}`);
    assert.ok(urls.includes('GET /api/links?limit=50&offset=0'), `${action} reloads the list`);
    assert.equal(app.expandedLinkId, null, action);
    assert.equal(app.linkDetails, null, action);
    assert.equal(app.linkDetailsError, '', action);
    assert.equal(app.linkLastPush.tone, 'success', action);
  }
});

test('a refused unlink keeps the pair expanded and reloads its details', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string, init?: { method?: string }) => {
    urls.push((init?.method || 'GET') + ' ' + url);
    if (url.startsWith('/api/links?')) return jsonRes({ links: [pair()], total: 1 });
    if (url.endsWith('/details')) return jsonRes(details());
    return jsonRes({ error: 'The pair changed' }, 409);
  };
  app.askConfirm = async () => true;
  app.tab = 'links';
  app.expandedLinkId = 'l1';
  await app.unlinkLink(pair());
  await settle();
  assert.ok(urls.includes('GET /api/links/l1/details'), urls.join(', '));
  assert.equal(app.expandedLinkId, 'l1');
  assert.equal(app.linkLastPush.tone, 'failed');
});

test('a failed load after openLinksForPair uses the request up: a later load does not expand the pair', async () => {
  const { app, context, errors } = dashboard();
  const urls: string[] = [];
  let fail = true;
  context.apiRequest = async (url: string) => {
    urls.push(url);
    if (url.startsWith('/api/links?')) return fail ? jsonRes({ error: 'boom' }, 500) : jsonRes({ links: [pair()], total: 1 });
    return jsonRes(details());
  };
  app.tab = 'links';
  app.openLinksForPair(pair());
  await settle();
  assert.equal(app.linksError, true);
  assert.equal(app.linksOpenPairId, '');
  assert.equal(app.expandedLinkId, null);
  assert.ok(errors.length >= 1);
  fail = false;
  urls.length = 0;
  await app.fetchLinks();
  await settle();
  assert.deepEqual(urls, ['/api/links?limit=50&offset=0&q=SD-1&integrationId=i1']);
  assert.equal(app.expandedLinkId, null);
  assert.equal(app.linkDetails, null);
});

test('openLinksForPair from another tab expands the pair once the entered page lists it', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return url.startsWith('/api/links?') ? jsonRes({ links: [pair({ id: 'l0', jiraIssueKey: 'SD-10' }), pair()], total: 2 }) : jsonRes(details());
  };
  app.fetchIntegrations = async () => {};
  app.tab = 'dashboard';
  app.openLinksForPair(pair());
  assert.equal(app.tab, 'links');
  assert.equal(app.expandedLinkId, null);
  app.openLinksPage(); // what the tab watcher runs
  await settle();
  assert.deepEqual(urls, ['/api/links?limit=50&offset=0&q=SD-1&integrationId=i1', '/api/links/l1/details']);
  assert.equal(app.expandedLinkId, 'l1');
  assert.equal(app.linksOpenPairId, '');
  assert.equal(app.linkDetails.link.id, 'l1');
});

test('openLinksForPair on the Synced issues tab searches the pair without the attention filter and expands it', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  let listed = [pair()];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return url.startsWith('/api/links?') ? jsonRes({ links: listed, total: listed.length }) : jsonRes(details());
  };
  app.tab = 'links';
  app.linksAttention = true;
  app.expandedLinkId = 'other';
  app.openLinksForPair(pair());
  await settle();
  assert.deepEqual(urls, ['/api/links?limit=50&offset=0&q=SD-1&integrationId=i1', '/api/links/l1/details']);
  assert.equal(app.expandedLinkId, 'l1');
  assert.equal(app.linksAttention, false);

  // A pair the search does not list is not expanded, and the request is used up.
  listed = [];
  urls.length = 0;
  app.openLinksForPair(pair({ id: 'l9', jiraIssueKey: 'SD-9' }));
  await settle();
  assert.deepEqual(urls, ['/api/links?limit=50&offset=0&q=SD-9&integrationId=i1']);
  assert.equal(app.expandedLinkId, null);
  assert.equal(app.linkDetails, null);
  assert.equal(app.linksOpenPairId, '');
});

test('leaving the page forgets a pair still waiting to be expanded; openLinksPage keeps it', () => {
  const { app } = dashboard();
  app.fetchIntegrations = async () => {};
  app.fetchLinks = async () => true;
  app.linksOpenPairId = 'l1';
  app.openLinksPage();
  assert.equal(app.linksOpenPairId, 'l1');
  app.leaveLinksPage();
  assert.equal(app.linksOpenPairId, '');
});

test('linkSideText: Freshworks codes by name, Jira status with its category, mapped assignees, missing values', () => {
  const { app } = dashboard();
  app.integrations = [rule({ userSync: { autoMapByEmail: false, userMappings: [
    { jiraAccountId: 'acc-1', jiraDisplayName: 'Ada Jira', freshUserId: 42, freshName: 'Ada Fresh' },
    { jiraAccountId: 'acc-2', freshUserId: 43 },
  ] } })];
  const text = (d: unknown, s: string, field: string) => app.linkSideText(d, s, field);
  const fresh = (values: Record<string, unknown>) => details({ fresh: side(values) });
  const jira = (values: Record<string, unknown>) => details({ jira: side(values) });
  assert.deepEqual([2, 3, 4, 5, 6, '4'].map(status => text(fresh({ status }), 'fresh', 'status')), ['Open', 'Pending', 'Resolved', 'Closed', 'Status 6', 'Resolved']);
  assert.deepEqual([1, 2, 3, 4, 9].map(priority => text(fresh({ priority }), 'fresh', 'priority')), ['Low', 'Medium', 'High', 'Urgent', 'Priority 9']);
  assert.equal(text(jira({ status: 'In Review', statusCategory: 'indeterminate' }), 'jira', 'status'), 'In Review (In Progress)');
  assert.equal(text(jira({ status: 'Done', statusCategory: 'done' }), 'jira', 'status'), 'Done (Done)');
  assert.equal(text(jira({ status: 'Open', statusCategory: 'new' }), 'jira', 'status'), 'Open (To Do)');
  assert.equal(text(jira({ status: 'Odd', statusCategory: 'custom' }), 'jira', 'status'), 'Odd (custom)');
  assert.equal(text(jira({ status: 'Open' }), 'jira', 'status'), 'Open');
  assert.equal(text(jira({ priority: 'High' }), 'jira', 'priority'), 'High');
  assert.equal(text(jira({ priority: '3' }), 'jira', 'priority'), '3', 'a Jira priority id stays an id');
  assert.equal(text(jira({ priority: '' }), 'jira', 'priority'), '—');
  assert.equal(text(jira({ assignee: 'acc-1' }), 'jira', 'assignee'), 'Ada Jira');
  assert.equal(text(jira({ assignee: 'acc-2' }), 'jira', 'assignee'), 'acc-2', 'a mapping without a name gives the id');
  assert.equal(text(jira({ assignee: 'acc-9' }), 'jira', 'assignee'), 'acc-9');
  assert.equal(text(fresh({ assignee: 42 }), 'fresh', 'assignee'), 'Ada Fresh');
  assert.equal(text(fresh({ assignee: 44 }), 'fresh', 'assignee'), '44');
  assert.equal(text(fresh({ assignee: null }), 'fresh', 'assignee'), 'Unassigned');
  assert.equal(text(details({ fresh: null }), 'fresh', 'assignee'), '—');
  assert.equal(text(details({ fresh: null }), 'fresh', 'status'), '—');
  assert.equal(text(null, 'jira', 'status'), '—');
  assert.equal(text(fresh({ status: null }), 'fresh', 'status'), '—');
  assert.equal(text(fresh({ updatedAt: null }), 'fresh', 'updatedAt'), '—');
  assert.equal(text(fresh({ updatedAt: '2026-11-30T10:00:00Z' }), 'fresh', 'updatedAt'), app.formatDate('2026-11-30T10:00:00Z'));
  app.integrations = [];
  assert.equal(text(jira({ assignee: 'acc-1' }), 'jira', 'assignee'), 'acc-1', 'without the rule the id is shown');
});

test('Preview runs on the Jira key in the rule\'s project, else on the ticket, and is hidden when nothing can be previewed', () => {
  const { app } = dashboard();
  const opened: unknown[][] = [];
  app.openPreviewForRecord = (...args: unknown[]) => { opened.push(args); };
  app.integrations = [];
  assert.equal(app.linkPreviewRecord(pair()), null, 'rule not loaded');
  app.previewLink(pair());
  assert.deepEqual(opened, []);
  app.integrations = [rule()];
  assert.deepEqual(plain(app.linkPreviewRecord(pair())), { jiraKey: 'SD-1', freshId: 105 });
  assert.deepEqual(plain(app.linkPreviewRecord(pair({ jiraIssueKey: 'sd-1' }))), { jiraKey: 'sd-1', freshId: 105 });
  assert.deepEqual(plain(app.linkPreviewRecord(pair({ jiraIssueKey: 'NEW-7' }))), { freshId: 105 }, 'a moved issue');
  app.previewLink(pair({ jiraIssueKey: 'NEW-7' }));
  app.previewLink(pair());
  // A moved issue previews its ticket only (no Jira key: undefined, null after the copy).
  assert.deepEqual(plain(opened), [['i1', null, 105], ['i1', 'SD-1', 105]]);
  app.integrations = [rule({ direction: 'JIRA_TO_FRESH' })];
  assert.equal(app.linkPreviewRecord(pair({ jiraIssueKey: 'NEW-7' })), null, 'a moved issue on a one-way Jira rule');
  assert.deepEqual(plain(app.linkPreviewRecord(pair())), { jiraKey: 'SD-1', freshId: 105 });
  app.integrations = [rule({ direction: 'FRESH_TO_JIRA' })];
  assert.deepEqual(plain(app.linkPreviewRecord(pair({ jiraIssueKey: 'NEW-7' }))), { freshId: 105 });
});

test('Open in Audit logs shows the runs of the pair\'s ticket under its rule', () => {
  const { app } = dashboard();
  app.logFilter = 'FAILED';
  app.logDirection = 'JIRA_TO_FRESH';
  app.tab = 'links';
  app.openLinkLogs(pair());
  assert.equal(app.tab, 'logs');
  assert.equal(app.logSearch, '#105');
  assert.equal(app.logSearchApplied, '#105');
  assert.equal(app.logIntegrationId, 'i1');
  assert.equal(app.logFilter, 'ALL');
  assert.equal(app.logDirection, '');
  assert.equal(app.logQuery, 'q=%23105&integrationId=i1');
});

// --- Markup -----------------------------------------------------------------

/** The expanded row of a pair: the `<td colspan>` inside the `link in linksRows` template. */
function expandedCell(): string {
  const start = html.indexOf('id="links-page"');
  const template = html.indexOf('<template x-for="link in linksRows"', start);
  const td = html.indexOf('<td colspan="6"', template);
  const end = html.indexOf('</tbody>', td);
  assert.ok(start > 0 && template > start && td > template && end > td);
  return html.slice(td, html.lastIndexOf('</td>', end) + '</td>'.length);
}

test('the inspector sits in the expanded row of a pair, which keeps one cell spanning the six columns', () => {
  const cell = expandedCell();
  let cells = 0;
  let depth = 0;
  const parser = new Parser({
    onopentag(name) { if (name === 'td') { if (depth === 0) cells++; depth++; } },
    onclosetag(name) { if (name === 'td') depth--; },
  });
  parser.write(cell);
  parser.end();
  assert.equal(cells, 1);
  for (const part of ['<template x-if="linkDetailsShown(link.id)">', "linkSideText(linkDetails, side, row[0])", 'Last synced state in Jira',
    'Last synced state in Freshworks', 'not read live from Jira or Freshworks', 'Recent syncs', '<template x-for="run in linkDetailsRuns()" :key="run.runId">',
    'logStatusClass(run.status)', 'statusLabel(run.status)', 'queueDate(run.endedAt)', 'x-text="linkRunMeta(run)"', 'x-text="run.message"', 'x-text="run.error"', 'x-show="linkDetailsMoreRuns()"',
    'x-show="!linkDetailsSide(side)"', 'x-show="linkDetailsSide(side)"', 'linkDetailsLoading &amp;&amp; !linkDetailsShown(link.id)',
    '@click="openLinkLogs(link)"', 'x-show="linkPreviewRecord(link)" @click="previewLink(link)"', 'x-text="linkDetailsError"', '@click="fetchLinkDetails(link.id)"',
    'Loading details']) {
    assert.ok(cell.includes(part), part);
  }
  assert.match(cell, /grid-cols-1 sm:grid-cols-2/, 'the two sides stack on small screens');
  for (const absent of ['payload', 'entries', 'Snapshot', 'formatDate(run', 'x-html']) assert.ok(!cell.includes(absent), absent);
  // Alpine can run the bindings inside the x-if once more after linkDetails is reset, before the x-if removes them.
  assert.doesNotMatch(cell, /linkDetails(?:\.|\[)/, 'every read of linkDetails is null-safe');
});

test('the inspector bindings call methods that exist on syncApp()', () => {
  const names = new Set<string>();
  const parser = new Parser({
    onopentag(_name, attrs) {
      for (const [attr, value] of Object.entries(attrs)) {
        if (!/^(x-|[:@])/.test(attr)) continue;
        for (const m of value.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
      }
    },
  });
  parser.write(expandedCell());
  parser.end();
  const { app } = dashboard();
  for (const name of ['linkSideText', 'logStatusClass', 'statusLabel', 'queueDate', 'linkRunMeta', 'openLinkLogs', 'linkPreviewRecord', 'previewLink', 'fetchLinkDetails',
    'linkDetailsShown', 'linkDetailsSide', 'linkDetailsRuns', 'linkDetailsMoreRuns']) {
    assert.ok(names.has(name), `${name} is not bound in the expanded row`);
  }
  for (const name of [...names].filter(n => n !== 'in')) assert.equal(typeof app[name], 'function', `${name} is not a method of syncApp()`);
});

test('the inspector reads linkDetails through methods that stay null-safe after a reset', () => {
  const { app } = dashboard();
  app.linkDetails = null;
  assert.equal(app.linkDetailsShown('l1'), false);
  assert.equal(app.linkDetailsSide('jira'), null);
  assert.deepEqual(plain(app.linkDetailsRuns()), []);
  assert.equal(app.linkDetailsMoreRuns(), false);
  const run = { runId: 'r1', status: 'SUCCESS', message: 'Updated' };
  app.linkDetails = { link: pair(), jira: side({ status: 'Done' }), fresh: null, runs: [run], moreRuns: true };
  assert.equal(app.linkDetailsShown('l1'), true);
  assert.equal(app.linkDetailsShown('l2'), false);
  assert.equal(plain(app.linkDetailsSide('jira')).status, 'Done');
  assert.equal(app.linkDetailsSide('fresh'), null);
  assert.deepEqual(plain(app.linkDetailsRuns()), [run]);
  assert.equal(app.linkDetailsMoreRuns(), true);
});

test('linkRunMeta joins the recorded action, trigger, direction label and rule version', () => {
  const { app } = dashboard();
  assert.equal(app.linkRunMeta({ action: 'UPDATE', triggerSource: 'POLLING', direction: 'JIRA_TO_FRESH', ruleVersion: 3 }),
    ['UPDATE', 'POLLING', app.directionLabel('JIRA_TO_FRESH'), 'rule v3'].join(' · '));
  assert.equal(app.linkRunMeta({ action: 'UPDATE', triggerSource: '', direction: undefined, ruleVersion: undefined }), 'UPDATE');
  assert.equal(app.linkRunMeta({}), '');
});
