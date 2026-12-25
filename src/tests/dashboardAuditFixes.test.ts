import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard(overrides: Record<string, unknown> = {}) {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const locationRedirects: Array<{ kind: 'assign' | 'replace'; url: string }> = [];
  const context = vm.createContext({
    localStorage: { getItem: () => 'dashboard', setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: {
      location: {
        origin: 'http://127.0.0.1:3000',
        assign: (url: string) => locationRedirects.push({ kind: 'assign', url }),
        replace: (url: string) => locationRedirects.push({ kind: 'replace', url }),
      },
      addEventListener: (name: string, fn: (event: any) => void) => {
        (listeners[name] ??= []).push(fn);
      },
      dispatchEvent: (event: { type: string; detail?: any }) => {
        for (const fn of listeners[event.type] || []) fn(event);
      },
    },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    ...overrides,
  });
  const app = loadSyncApp(context);
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async () => true;
  return { app, context, notices, locationRedirects, listeners };
}

const jsonRes = (data: unknown, ok = true, status = ok ? 200 : 400) => ({
  ok,
  status,
  json: async () => data,
});

test('Migration Jobs History table has a properly wrapped 7-column thead matching tbody', () => {
  const start = html.indexOf('aria-label="Migration jobs history"');
  const end = html.indexOf('</table>', start);
  assert.ok(start >= 0 && end > start);
  const tableHtml = html.slice(start, end + '</table>'.length);

  let inThead = false;
  let inTr = false;
  let thCount = 0;
  let theadTrCount = 0;
  let inTbody = false;
  let templateDepth = 0;
  let inTaskTemplate = false;
  let taskTdCount = 0;
  let emptyColspan = '';
  const headers: string[] = [];
  let currentTh = '';

  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'thead') inThead = true;
      else if (inThead && name === 'tr') { inTr = true; theadTrCount++; }
      else if (inThead && inTr && name === 'th') { thCount++; currentTh = ''; }
      else if (name === 'tbody') inTbody = true;
      else if (inTbody && name === 'template') {
        templateDepth++;
        if (attrs['x-for'] === 'task in migrationTasks') inTaskTemplate = true;
      }
      else if (inTbody && inTaskTemplate && name === 'td') taskTdCount++;
      else if (inTbody && !inTaskTemplate && name === 'td' && attrs.colspan) emptyColspan = attrs.colspan;
    },
    ontext(text) {
      if (inThead && inTr) currentTh += text;
    },
    onclosetag(name) {
      if (name === 'th' && inThead && inTr) headers.push(currentTh.trim());
      else if (name === 'tr' && inThead) inTr = false;
      else if (name === 'thead') inThead = false;
      else if (inTbody && name === 'template') {
        templateDepth--;
        if (templateDepth === 0) inTaskTemplate = false;
      }
      else if (name === 'tbody') inTbody = false;
    },
  });
  parser.write(tableHtml);
  parser.end();

  assert.equal(theadTrCount, 1);
  assert.equal(thCount, 7);
  assert.equal(taskTdCount, 7);
  assert.equal(emptyColspan, '7');
  assert.equal(headers[0], 'Integration / Task');
});

test('background fetchDailyStats keeps chartsLoading false and avoids reassigning unchanged chartDays', async () => {
  const { app, context } = dashboard();
  const days = [{ date: '2026-11-22', runs: 3, failedRuns: 0, syncedItems: 2, syncs: 5, failedSyncs: 0, jiraToFresh: 2, freshToJira: 1 }];
  context.apiRequest = async () => jsonRes({ days });

  await app.fetchDailyStats();
  assert.equal(app.chartsLoading, false);
  const initialRef = app.chartDays;
  assert.equal(initialRef.length, 1);

  await app.fetchDailyStats({ background: true });
  assert.equal(app.chartsLoading, false);
  assert.equal(app.chartDays, initialRef, 'unchanged data keeps the exact array reference');

  const updatedDays = [{ ...days[0], runs: 4 }];
  context.apiRequest = async () => jsonRes({ days: updatedDays });
  await app.fetchDailyStats({ background: true });
  assert.equal(app.chartsLoading, false);
  assert.notEqual(app.chartDays, initialRef);
  assert.equal(app.chartDays[0].runs, 4);
});

test('fetchIntegrations, fetchMigrationTasks, and fetchLogs preserve data on non-OK responses and clearMigrationHistory reports errors', async () => {
  const { app, context, notices } = dashboard();
  app.integrations = [{ id: 'int-1', name: 'Rule 1' }];
  app.migrationTasks = [{ id: 'mig-1', status: 'COMPLETED' }];
  app.logRuns = [{ id: 'run-1' }];

  context.apiRequest = async () => jsonRes({ error: 'Server error' }, false, 500);
  await app.fetchIntegrations();
  await app.fetchMigrationTasks();
  await app.fetchLogs();

  assert.equal(app.integrations.length, 1);
  assert.equal(app.migrationTasks.length, 1);
  assert.equal(app.logRuns.length, 1);

  await app.clearMigrationHistory();
  assert.deepEqual(notices[0], { text: 'Server error', type: 'error' });
});

test('fetchIntegrations resets stale migrationForm.integrationId when deleted', async () => {
  const { app, context } = dashboard();
  app.migrationForm.integrationId = 'deleted-id';
  context.apiRequest = async () => jsonRes({ integrations: [{ id: 'rule-2', name: 'Rule 2' }] });
  await app.fetchIntegrations();
  assert.equal(app.migrationForm.integrationId, 'rule-2');

  context.apiRequest = async () => jsonRes({ integrations: [] });
  await app.fetchIntegrations();
  assert.equal(app.migrationForm.integrationId, '');
});

test('the migration form names the Freshdesk limits only when it reads a Freshdesk rule (JFSHD-196)', () => {
  const { app } = dashboard();
  app.connections = [{ id: 'desk', config: { platform: 'freshdesk' } }, { id: 'service', config: { platform: 'freshservice' } }];
  app.integrations = [{ id: 'd', freshConnectionId: 'desk' }, { id: 's', freshConnectionId: 'service' }, { id: 'none' }];
  const shown = (integrationId: string, direction: string) => {
    Object.assign(app.migrationForm, { integrationId, direction });
    return app.migrationReadsFreshdesk;
  };
  assert.equal(shown('d', 'FRESH_TO_JIRA'), true);
  assert.equal(shown('d', 'JIRA_TO_FRESH'), false);
  for (const id of ['s', 'none', '']) assert.equal(shown(id, 'FRESH_TO_JIRA'), false, id);
  assert.ok(html.includes('class="text-[11px] text-slate-500 mt-1">Freshdesk limits: a query other than company_id:N can match at most 300 tickets; for more, run one query per created_at range.</p>'));
  assert.match(html, /x-show="migrationReadsFreshdesk"[^>]*>Freshdesk limits: /);
  // The example must be a query the filter endpoint takes: it answers HTTP 400 to `updated_since=...`.
  assert.ok(!html.includes('updated_since='));
});

test('saveWizardIntegration validates jiraIssueType and surfaces Zod field/formErrors details', async () => {
  const { app, context, notices } = dashboard();
  app.openWizardNew();
  app.wizardForm.jiraProjectKey = 'TEST';
  app.wizardForm.jiraIssueType = '   ';
  app.wizardForm.jiraConnectionId = 'j1';
  app.wizardForm.freshConnectionId = 'f1';

  let called = false;
  context.apiRequest = async () => { called = true; return jsonRes({}); };
  await app.saveWizardIntegration();
  assert.equal(called, false);
  assert.deepEqual(notices[0], { text: 'Please specify Jira Issue Type', type: 'error' });

  app.wizardForm.jiraIssueType = 'Task';
  context.apiRequest = async () => jsonRes({
    error: 'Invalid request body',
    details: {
      fields: { 'userSync.userMappings.0.jiraAccountId': ['Required'], _form: ['Bad mapping'] },
      formErrors: ['Bad mapping', 'Extra form error'],
    },
  }, false, 400);

  await app.saveWizardIntegration();
  assert.equal(notices[1].type, 'error');
  assert.match(notices[1].text, /userSync\.userMappings\.0\.jiraAccountId: Required/);
  assert.match(notices[1].text, /Bad mapping/);
  assert.match(notices[1].text, /Extra form error/);
});

test('401 responses redirect once to /login?expired=1 without showing red error banners', async () => {
  const { app, context, locationRedirects } = dashboard();
  const fetchCalls: Array<{ url: string; credentials?: string }> = [];
  context.fetch = async (url: string, opts: any) => {
    fetchCalls.push({ url, credentials: opts?.credentials });
    return jsonRes({ error: 'Unauthorized' }, false, 401);
  };
  app.$watch = () => {};
  app.$refs = {};

  await app.init();

  assert.ok(fetchCalls.length >= 2);
  assert.ok(fetchCalls.every(c => c.credentials === 'same-origin'));
  assert.deepEqual(locationRedirects, [{ kind: 'assign', url: '/login?expired=1' }]);
  assert.equal(app.connectionsError, false);
  assert.equal(app.connectionsLoaded, false);
  assert.equal(app.chartsError, false);
  assert.equal(app.notificationLoadError, '');
  // The 401 is the server's answer: the status never turns to Engine unreachable while the page leaves.
  assert.ok(fetchCalls.some(c => c.url.endsWith('/api/stats')));
  assert.equal(app.engineOnline, true);
  assert.notEqual(app.healthLabel, 'Engine unreachable');
});

test('logout posts to /api/logout and replaces location with /login', async () => {
  const { app, context, locationRedirects } = dashboard();
  const calls: Array<{ url: string; method?: string; credentials?: string }> = [];
  context.fetch = async (url: string, opts: any) => {
    calls.push({ url, method: opts?.method, credentials: opts?.credentials });
    return jsonRes({ ok: true });
  };

  await app.logout();

  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:3000/api/logout', method: 'POST', credentials: 'same-origin' }]);
  assert.deepEqual(locationRedirects, [{ kind: 'replace', url: '/login' }]);
});

test('dismissFailedJobs deletes one job or all failed jobs and confirms the bulk action', async () => {
  const confirms: string[] = [];
  const { app, context, notices } = dashboard();
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); return true; };
  const calls: Array<{ url: string; method?: string }> = [];
  context.apiRequest = async (url: string, opts?: { method?: string }) => {
    calls.push({ url, method: opts?.method });
    if (opts?.method === 'DELETE') return jsonRes({ deleted: url.endsWith('/failed') ? 2 : 1 });
    return jsonRes({ queueFailedCount: 0, jobs: [] });
  };
  app.stats.queueFailedCount = 2;

  await app.dismissFailedJobs('job 1');
  assert.deepEqual(calls[0], { url: '/api/queue/job%201', method: 'DELETE' });
  assert.equal(confirms.length, 0, 'single dismiss does not confirm');

  app.stats.queueFailedCount = 2;
  await app.dismissFailedJobs();
  assert.deepEqual(calls.find(c => c.url === '/api/queue/failed'), { url: '/api/queue/failed', method: 'DELETE' });
  assert.equal(confirms[0], 'Dismiss 2 failed jobs? They are deleted from the queue and will not be retried.');
  assert.deepEqual(notices.map(n => n.type), ['success', 'success']);
  assert.equal(app.failedJobsBusy, false);
});

test('runSuccess reports the Activity period, floors the percentage and handles empty data', () => {
  const { app } = dashboard();
  app.chartsLoading = true;
  assert.equal(app.runSuccess.figure, '—');
  app.chartsLoading = false;
  assert.equal(app.runSuccess.figure, '—');
  assert.match(app.runSuccess.line, /^No runs in the last 14 days$/);

  app.chartDays = [{ runs: 5000, failedRuns: 2 }];
  assert.equal(app.runSuccess.figure, '99.9%');
  assert.equal(app.runSuccess.line, '2 of 5,000 runs failed');
  assert.equal(app.runSuccess.failed, 2);

  app.chartDays = [{ runs: 3, failedRuns: 0 }];
  assert.equal(app.runSuccess.figure, '100%');
  assert.equal(app.runSuccess.line, '3 runs, none failed');
});

test('synced issues page encodes the search, resets the offset and ignores stale responses', async () => {
  const timers: Array<() => void> = [];
  const { app, context } = dashboard({ setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} });
  const urls: string[] = [];
  const pending: Array<(value: unknown) => void> = [];
  context.apiRequest = (url: string) => { urls.push(url); return new Promise(resolve => pending.push(resolve)); };

  app.linksTotal = 120;
  app.linksOffset = 50;
  app.linksQuery = ' sd 1&2 ';
  app.onLinksSearch();
  assert.equal(urls.length, 0, 'search is debounced');
  timers[timers.length - 1]();
  assert.equal(app.linksOffset, 0);
  assert.equal(urls[0], '/api/links?limit=50&offset=0&q=sd%201%262');

  app.linksQuery = '#105';
  app.linksOffset = 0;
  const second = app.fetchLinks();
  assert.equal(urls[1], '/api/links?limit=50&offset=0&q=%23105');
  pending[1](jsonRes({ links: [{ id: 'new', jiraIssueKey: 'SD-105', freshTicketId: '105' }], total: 1 }));
  await second;
  pending[0](jsonRes({ links: [{ id: 'old' }], total: 99 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.linksRows.map((r: { id: string }) => r.id), ['new']);
  assert.equal(app.linksTotal, 1);
  assert.equal(app.linksLoading, false);
});

test('queue page requests the selected status and clears its interval on leave', async () => {
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const cleared: unknown[] = [];
  const { app, context } = dashboard({
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: (id: unknown) => cleared.push(id),
  });
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return jsonRes({ jobs: [], total: url.includes('limit=1') ? 7 : 3 });
  };

  app.openQueuePage();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(urls.includes('/api/queue?status=PENDING&limit=50&offset=0'));
  assert.ok(urls.includes('/api/queue?status=FAILED&limit=1'));
  assert.deepEqual({ ...app.queueCounts }, { PENDING: 3, PROCESSING: 7, COMPLETED: 7, FAILED: 7 });
  assert.equal(intervals.at(-1)!.ms, 10000);

  app.setQueueStatus('FAILED');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(urls.includes('/api/queue?status=FAILED&limit=50&offset=0'));

  const before = urls.length;
  app.queueInFlight = true;
  intervals.at(-1)!.fn();
  assert.equal(urls.length, before, 'tick skipped while a request is in flight');

  const timer = app.queueTimer;
  app.leaveQueuePage();
  assert.ok(cleared.includes(timer));
  assert.equal(app.queueTimer, null);
});

test('queue page refresh skips its tick while logging out', async () => {
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const { app, context } = dashboard({
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
  });
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: 0 }); };
  app.openQueuePage();
  await new Promise(resolve => setImmediate(resolve));
  const before = urls.length;
  app.loggingOut = true;
  intervals.at(-1)!.fn();
  assert.equal(urls.length, before);
});

test('a job action on the Queue page reloads it and steps back from an emptied last page', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    if (url.startsWith('/api/queue/')) return jsonRes({ deleted: 1 });
    if (url.includes('offset=50')) return jsonRes({ jobs: [], total: 50 });
    if (url.includes('offset=0')) return jsonRes({ jobs: [{ id: 'j1' }], total: 50 });
    return jsonRes({ jobs: [], total: 0 });
  };
  app.tab = 'queue';
  app.queueStatus = 'FAILED';
  app.queueOffset = 50;
  await app.queueJobAction('dismiss', 'j9');
  assert.ok(urls.includes('/api/queue/j9'));
  assert.ok(urls.includes('/api/queue?status=FAILED&limit=50&offset=50'));
  assert.ok(urls.includes('/api/queue?status=FAILED&limit=50&offset=0'));
  assert.equal(app.queueOffset, 0);

  urls.length = 0;
  app.tab = 'dashboard';
  await app.queueJobAction('dismiss', 'j1');
  assert.equal(urls.some(url => url.includes('&offset=')), false, 'no queue page request outside the Queue page');
});

test('the health link of a queue problem selects Failed when there are failed jobs, otherwise Pending', async () => {
  const { app, context } = dashboard({
    document: { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null },
  });
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ jobs: [], total: 0 }); };
  app.health = { queue: { pending: 4, failed: 2 } };
  app.openHealthArea('queue');
  assert.equal(app.tab, 'queue');
  assert.equal(app.queueStatus, 'FAILED');

  app.health = { queue: { pending: 4, failed: 0 } };
  app.openHealthArea('queue');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.queueStatus, 'PENDING');
  assert.ok(urls.includes('/api/queue?status=PENDING&limit=50&offset=0'), 'already on the page: the new status is loaded');
});
