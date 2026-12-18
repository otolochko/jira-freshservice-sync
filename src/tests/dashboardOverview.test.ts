import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp, plain } from './helpers/dashboardHarness.js';

function overview() {
  const app = loadSyncApp(vm.createContext({
    document: { documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://localhost' } }, clearTimeout, Headers, URL
  }));
  app.health = {
    checkedAt: '2026-12-10T12:00:00Z', status: 'ok', polling: [], rateLimits: [],
    inbox: { total: 3, counts: { links: 1, jobs: 2 } }
  };
  return app;
}

const rule = { id: 'a', name: 'Support', enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'j', freshConnectionId: 'f' };

test('Overview uses Inbox counts and puts failed rules before healthy ones, limited to six', () => {
  const app = overview();
  assert.deepEqual(plain(app.attentionGroups), ['1 affected pair', '2 failed jobs']);
  app.integrations = [...Array.from({ length: 10 }, (_, n) => ({ ...rule, id: String(n), enabled: false })), rule];
  app.invalidIntegrations = [{ id: 'invalid', name: 'Broken' }];
  app.integrationSummary.a = { failedJobs: 1 };
  assert.equal(app.enabledRules, 1);
  assert.equal(app.overviewRules.length, 6);
  assert.deepEqual(plain(app.overviewRules.slice(0, 3).map((r: any) => r.status)), ['Invalid configuration', 'Failed jobs', 'Disabled']);
});

test('Overview checks both polling directions and distinguishes intentional pauses from failures', () => {
  const app = overview();
  app.integrations = [{ ...rule }];
  const status = () => app.overviewRules[0].status;
  const poll = { integrationId: 'a', direction: 'JIRA_TO_FRESH', lastCompletedAt: app.health.checkedAt };
  app.health.polling = [poll];
  assert.equal(status(), 'Awaiting poll');
  app.health.polling.push({ ...poll, direction: 'FRESH_TO_JIRA' });
  assert.equal(status(), 'Healthy');
  app.health.rateLimits = [{ connectionId: 'j', pausedUntil: '2026-12-10T12:02:00Z' }];
  assert.equal(status(), 'Rate limited');
  app.health.polling[1].lastError = 'Error';
  assert.equal(status(), 'Poll failed');
  app.integrations[0].holidayDates = ['2026-12-10'];
  assert.equal(status(), 'Outside schedule');
  app.health.maintenance = { paused: true };
  assert.equal(status(), 'Maintenance');
});

test('Overview shows Catching up for a partial direction, below Poll failed and Rate limited and above Awaiting poll', () => {
  const app = overview();
  app.integrations = [{ ...rule }];
  const status = () => app.overviewRules[0];
  const poll = { integrationId: 'a', direction: 'JIRA_TO_FRESH', lastCompletedAt: app.health.checkedAt, coverage: 'CURRENT' };
  app.health.polling = [poll, { ...poll, direction: 'FRESH_TO_JIRA', coverage: 'CATCHING_UP' }];
  assert.deepEqual([status().status, status().priority], ['Catching up', 2], 'one catching-up direction of a bidirectional rule is enough');
  app.health.polling = [{ ...poll, lastCompletedAt: null, coverage: 'CATCHING_UP' }];
  assert.equal(status().status, 'Catching up', 'ahead of Awaiting poll');
  app.health.polling = [poll, { ...poll, direction: 'FRESH_TO_JIRA', coverage: 'CATCHING_UP' }];
  app.health.rateLimits = [{ connectionId: 'f', pausedUntil: '2026-12-10T12:02:00Z' }];
  assert.equal(status().status, 'Rate limited');
  app.health.rateLimits = [];
  app.health.polling[1].lastError = 'Error';
  assert.equal(status().status, 'Poll failed');
});

test('Direction shows the percentage split for the whole period and omits it when no direction was recorded', () => {
  const app = overview();
  assert.deepEqual(plain(app.directionShare), {});
  app.chartDays = [{ jiraToFresh: 1, freshToJira: 1 }, { freshToJira: 1 }];
  assert.deepEqual(plain(app.directionShare), { jiraToFresh: '33.3%', freshToJira: '66.7%' });
});

test('Overview opens the same UTC period in Activity logs without stale filters', () => {
  const app = overview();
  app.chartDays = [{ date: '2026-12-10' }, { date: '2026-12-11' }];
  app.logIntegrationId = 'previous';
  app.openActivityLogs(true);
  assert.equal(app.tab, 'logs');
  assert.equal(app.logIntegrationId, '');
  assert.equal(app.logFilter, 'FAILED');
  assert.equal(app.logFrom, '2026-12-10');
  assert.equal(app.logTo, '2026-12-11');
  app.openActivityLogs();
  assert.equal(app.logFilter, 'ALL');
});

test('View all logs clears the Activity logs filters before it opens the tab', () => {
  const app = overview();
  app.logIntegrationId = 'previous';
  app.logFilter = 'FAILED';
  const order: string[] = [];
  const clear = app.clearLogFilters;
  app.clearLogFilters = function (this: unknown) { order.push('clear:' + app.tab); return clear.call(this); };
  app.viewAllLogs();
  assert.deepEqual(order, ['clear:dashboard']);
  assert.equal(app.tab, 'logs');
  assert.equal(app.logIntegrationId, '');
  assert.equal(app.logFilter, 'ALL');
});

test('Overview figures, the heading, the More button and the Activity charts keep their old values', () => {
  const app = overview();
  app.stats = { syncLinksCount: 12345 };
  assert.equal(app.syncLinksFigure, (12345).toLocaleString());
  app.stats = { syncLinksCount: 0 };
  assert.equal(app.syncLinksFigure, '0');
  app.stats = {};
  assert.equal(app.syncLinksFigure, '—');
  app.stats = { syncLinksCount: null };
  assert.equal(app.syncLinksFigure, '—');

  app.tab = 'queue';
  assert.equal(app.currentTabTitle, 'Queue');
  assert.equal(app.moreNavActive, true);
  app.tab = 'links';
  assert.equal(app.moreNavActive, false);
  app.tab = 'unknown';
  assert.equal(app.currentTabTitle, '');
  assert.equal(app.moreNavActive, false);

  assert.deepEqual(plain(app.visibleChartCards.map((c: { id: string }) => c.id)), ['chart-items', 'chart-direction']);
  app.activityMetric = 'chart-runs';
  assert.deepEqual(plain(app.visibleChartCards.map((c: { id: string }) => c.id)), ['chart-runs', 'chart-direction']);
});

test('Overview Sync rules start collapsed and remember the choice', () => {
  const stored: Record<string, string> = {};
  const storage = { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value; } };
  const load = () => loadSyncApp(vm.createContext({
    document: { documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://localhost' } }, localStorage: storage, clearTimeout, Headers, URL
  }));
  const app = load();
  assert.equal(app.overviewRulesOpen, false);
  app.toggleOverviewRules();
  assert.equal(app.overviewRulesOpen, true);
  assert.equal(load().overviewRulesOpen, true);
  app.toggleOverviewRules();
  assert.equal(load().overviewRulesOpen, false);
});
