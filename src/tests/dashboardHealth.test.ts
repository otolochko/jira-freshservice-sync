import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => 'dashboard', setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    clearTimeout: () => {},
  });
  return loadSyncApp(context);
}

const report = (rateLimits: unknown[]) => ({
  status: 'ok', checkedAt: '', uptimeSeconds: 1, problems: [], database: { ok: true, sizeBytes: 1024, walBytes: null },
  queue: { pending: 0, processing: 0, failed: 0, oldestDueAgeSeconds: null }, rateLimits, polling: [],
  backups: { supported: true, enabled: false, lastBackupAt: null, lastError: null, overdue: false }
});

test('the version line shows the build, and marks a build without one as unknown', () => {
  const app = dashboard();
  assert.equal(app.appBuild, '', 'no report yet');
  app.health = { ...report([]), version: '2.0.0', build: 'v2.0.0-14-g4dfea75' };
  assert.equal(app.appBuild, 'v2.0.0-14-g4dfea75');
  app.health = { ...report([]), version: '2.0.0', build: null };
  assert.equal(app.appBuild, 'v2.0.0 (unknown build)');
});

test('the sidebar rate-limit metric shows paused connections and lists them in its tooltip', () => {
  const app = dashboard();
  app.health = report([]);
  assert.equal(app.healthMetrics.pause, 'none');
  assert.equal(app.healthMetrics.paused, false);
  assert.match(app.healthMetrics.pauseTitle, /only the integrations using that site wait/);

  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  app.health = report([{ connectionId: 'j', name: 'Jira Cloud', provider: 'jira', pausedUntil: at(45_000) }]);
  assert.equal(app.healthMetrics.pause, 'paused 45s');

  app.health = report([
    { connectionId: 'j', name: 'Jira Cloud', provider: 'jira', pausedUntil: at(45_000) },
    { connectionId: 'f', name: 'Freshdesk', provider: 'fresh', pausedUntil: at(250_000) },
    { connectionId: 'old', name: 'Expired', provider: 'fresh', pausedUntil: at(-5_000) }
  ]);
  const metrics = app.healthMetrics;
  assert.equal(metrics.pause, '2 paused · 4m 10s');
  assert.equal(metrics.paused, true);
  assert.deepEqual(metrics.pauseTitle.split('\n').slice(1), ['Jira "Jira Cloud": 45s', 'Freshworks "Freshdesk": 4m 10s']);
});

test('the maintenance pause: a report without it is not paused; while paused the status reads amber "Paused for maintenance"', () => {
  const app = dashboard();
  assert.equal(app.maintenancePaused, false, 'no report yet');
  app.health = report([]);
  assert.equal(app.maintenancePaused, false, 'a report without the field');
  assert.equal(app.maintenanceSince, '');
  assert.equal(app.healthLabel, 'All systems normal');
  assert.equal(app.healthDotClass, 'bg-emerald-400');

  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  app.health = { ...report([]), maintenance: { paused: true, since, resumedAt: null } };
  assert.equal(app.maintenancePaused, true);
  assert.equal(app.maintenanceSince, app.formatDate(since) + ' (5m ago)');
  assert.equal(app.healthLabel, 'Paused for maintenance');
  assert.equal(app.healthDotClass, 'bg-amber-400');

  // Real problems still win over the pause label.
  app.health = { ...report([]), status: 'degraded', problems: [{ area: 'queue', message: '1 failed queue job needs attention' }], maintenance: { paused: true, since: null, resumedAt: null } };
  assert.equal(app.healthLabel, '1 issue');
  assert.equal(app.maintenanceSince, '');

  app.health = { ...report([]), maintenance: { paused: false, since: null, resumedAt: since } };
  assert.equal(app.maintenancePaused, false);
  assert.equal(app.healthLabel, 'All systems normal');
});

test('markup: the maintenance banner opens <main> on every tab, and the green ping stops while paused', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const main = html.slice(html.indexOf('<main id="main-content"'));
  const banner = main.slice(0, main.indexOf('</div>') + 6);
  assert.match(banner, /<div x-show="maintenancePaused" x-cloak role="status" class="[^"]*border-amber-500\/30 bg-amber-500\/10[^"]*text-amber-200"/);
  assert.ok(!/tab ===/.test(banner), 'not limited to a tab');
  assert.match(banner, /<button type="button" @click="setMaintenancePaused\(false\)" :disabled="maintenanceBusy"/);
  assert.equal(main.indexOf('<div'), main.indexOf('<div x-show="maintenancePaused"'), 'first element of <main>');
  const pings = html.match(/<span x-show="[^"]*" class="absolute inset-0 rounded-full bg-emerald-400 opacity-60 motion-safe:animate-ping">/g) ?? [];
  assert.equal(pings.length, 2);
  for (const ping of pings) assert.ok(ping.includes(`x-show="healthState === 'ok' && !maintenancePaused"`), ping);
  assert.match(html, /@click="setMaintenancePaused\(!maintenancePaused\)" :disabled="maintenanceBusy"/, 'the Settings card toggles');
});
