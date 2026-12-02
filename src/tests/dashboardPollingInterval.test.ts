import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, dashboardSource, loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => 'connections', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  app.fetchConnections = async () => {};
  return app;
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const presets = [
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes (default)' },
  { value: 300, label: '5 minutes' },
  { value: 600, label: '10 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 1800, label: '30 minutes' },
  { value: 3600, label: '1 hour' },
  { value: 7200, label: '2 hours' },
  { value: 21600, label: '6 hours' },
  { value: 43200, label: '12 hours' },
  { value: 86400, label: '24 hours' },
];

test('formatPollingInterval formats non-zero units with the correct plurals', () => {
  const app = dashboard();
  const cases: Array<[number, string]> = [
    [30, '30 seconds'],
    [60, '1 minute'],
    [120, '2 minutes'],
    [90, '1 minute 30 seconds'],
    [3600, '1 hour'],
    [3661, '1 hour 1 minute 1 second'],
    [5400, '1 hour 30 minutes'],
    [86400, '24 hours'],
  ];
  for (const [seconds, expected] of cases) {
    assert.equal(app.formatPollingInterval(seconds), expected, String(seconds));
  }
});

test('pollingIntervalOptions includes a valid custom interval in ascending order', () => {
  const app = dashboard();
  const expected = [
    ...presets.slice(0, 2),
    { value: 90, label: '1 minute 30 seconds (custom)' },
    ...presets.slice(2),
  ];

  for (const saved of [90, '90']) {
    app.wizardForm.pollingIntervalSeconds = saved;
    assert.deepEqual(plain(app.pollingIntervalOptions), expected, `saved value ${JSON.stringify(saved)}`);
  }
});

test('pollingIntervalOptions returns just the presets for preset, invalid and missing intervals', () => {
  const app = dashboard();
  for (const saved of [...presets.map(({ value }) => value), '120', undefined, NaN, 45.5, 10, 100000]) {
    app.wizardForm.pollingIntervalSeconds = saved;
    assert.deepEqual(plain(app.pollingIntervalOptions), presets, `saved value ${String(saved)}`);
  }

  delete app.wizardForm.pollingIntervalSeconds;
  assert.deepEqual(plain(app.pollingIntervalOptions), presets);
});

test('the dashboard uses a numeric polling interval select and omits the integration group label', () => {
  assert.match(html, /<select\b[^>]*\sx-model\.number\s*=\s*(["'])wizardForm\.pollingIntervalSeconds\1/i);
  assert.doesNotMatch(html, /<input\b(?=[^>]*\stype\s*=\s*(?:"number"|'number'|number(?=[\s/>])))[^>]*\bwizardForm\.pollingIntervalSeconds\b/i);
  assert.doesNotMatch(dashboardSource, /Check for changes every \(seconds\)|Group \/ Category/);
  assert.doesNotMatch(html, /\sx-model\s*=\s*(["'])wizardForm\.group\1/);
  assert.doesNotMatch(dashboardSource, /\bitem\.group\b/);
});

test('a new integration starts with a 120-second polling interval and no group label', () => {
  const app = dashboard();
  app.openWizardNew();

  assert.equal(app.wizardForm.pollingIntervalSeconds, 120);
  assert.equal('group' in app.wizardForm, false);
});

test('editing a legacy integration defaults a missing polling interval and drops its group label', () => {
  const app = dashboard();
  app.openWizardEdit({ id: 'legacy', name: 'Legacy rule', jiraProjectKey: 'LEGACY', jiraIssueType: 'Task', group: '/X' });

  assert.equal(app.wizardForm.pollingIntervalSeconds, 120);
  assert.equal('group' in app.wizardForm, false);
});

test('a new integration re-checks active tickets every 15 minutes and closed tickets daily', () => {
  const app = dashboard();
  app.openWizardNew();

  assert.deepEqual(plain(app.wizardForm.linkedSweep), { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 });
  assert.equal(app.activeSweepChoice, 15);
  assert.deepEqual(plain(app.activeSweepOptions.map((o: any) => o.label)),
    ['Every check', '15 minutes (default)', '30 minutes', '1 hour', '2 hours', '6 hours', '12 hours', '24 hours']);
  assert.deepEqual(plain(app.closedSweepOptions.map((o: any) => o.label)),
    ['15 minutes', '1 hour', '6 hours', '12 hours', '24 hours (default)', '3 days', '7 days']);
});

test('"Every check" maps to resyncChecks and keeps the stored active interval', () => {
  const app = dashboard();
  app.openWizardNew();

  app.activeSweepChoice = 0;
  assert.equal(app.wizardForm.resyncChecks, true);
  assert.equal(app.wizardForm.linkedSweep.activeIntervalMinutes, 15);
  assert.equal(app.activeSweepChoice, 0);

  app.activeSweepChoice = 60;
  assert.equal(app.wizardForm.resyncChecks, false);
  assert.equal(app.wizardForm.linkedSweep.activeIntervalMinutes, 60);
});

test('editing fills a missing sweep setting and lists a custom interval in order', () => {
  const app = dashboard();
  app.openWizardEdit({ id: 'legacy', name: 'Legacy rule', jiraProjectKey: 'LEGACY', jiraIssueType: 'Task', resyncChecks: true });
  assert.deepEqual(plain(app.wizardForm.linkedSweep), { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 });
  assert.equal(app.activeSweepChoice, 0);

  app.openWizardEdit({ id: 'custom', name: 'Custom rule', jiraProjectKey: 'C', jiraIssueType: 'Task',
    linkedSweep: { activeEnabled: false, activeIntervalMinutes: 45, closedEnabled: true, closedIntervalMinutes: 2880 } });
  assert.equal(app.wizardForm.linkedSweep.activeEnabled, false);
  assert.deepEqual(plain(app.activeSweepOptions.map((o: any) => o.label)).slice(0, 4), ['Every check', '15 minutes (default)', '30 minutes', '45 minutes (custom)']);
  assert.deepEqual(plain(app.closedSweepOptions.map((o: any) => o.label)).slice(4), ['24 hours (default)', '2 days (custom)', '3 days', '7 days']);
});
