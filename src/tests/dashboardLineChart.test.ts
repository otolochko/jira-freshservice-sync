import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp, plain } from './helpers/dashboardHarness.js';

/** A lineChart() object from the shipped bundle, with the days already set. */
function chart(type: 'line' | 'bar' | 'stacked', days: Array<Record<string, unknown>>, unit?: 'hour') {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
  });
  loadSyncApp(context);
  const series = [{ key: 'runs', label: 'All runs', color: 'blue' }, { key: 'failedRuns', label: 'Failed runs', color: 'critical' }];
  const c = context.lineChart({ id: 'runs', title: 'Runs', type, unit, series });
  c.days = days;
  return c;
}

const DAYS = [
  { date: '2026-11-27', runs: 10, failedRuns: 1 },
  { date: '2026-11-28', runs: 0, failedRuns: 0 },
  { date: '2026-11-29', runs: 37, failedRuns: 3 },
];

test('lineChart: data, scale and the accessible summary', () => {
  const c = chart('line', DAYS);
  assert.equal(c.kind, 'line');
  assert.equal(c.hasData, true);
  assert.deepEqual(plain(c.scale), { top: 40, ticks: [0, 10, 20, 30, 40] });
  assert.equal(c.summary, 'Runs. Line chart, 3 days from 2026-11-27 to 2026-11-29. All runs total 47, Failed runs total 4.');
  assert.equal(chart('line', [{ date: '2026-11-29', runs: 0, failedRuns: 0 }]).hasData, false);
  assert.equal(chart('line', []).summary, 'Runs');
});

test('lineChart: stacked totals, geometry and labels', () => {
  const c = chart('stacked', DAYS);
  assert.equal(c.totalAt(2), 40);
  assert.equal(c.totalText(2), '40');
  assert.equal(c.totalAt(5), 0);
  assert.deepEqual(plain(c.scale), { top: 40, ticks: [0, 10, 20, 30, 40] });
  assert.equal(c.plotWidth, 520 - 40 - 36);
  assert.equal(c.band, c.plotWidth / 3);
  assert.equal(c.x(0), 40 + c.band / 2);
  assert.equal(c.y(0), 12 + c.plotHeight);
  assert.equal(c.y(40), 12);
  assert.equal(c.shortDate('2026-11-29'), '11/29');
  assert.equal(c.longDate(2), 'Nov 29, 2026');
  assert.equal(c.valueAt({ key: 'failedRuns' }, 0), '1');
});

test('lineChart: hourly points are labelled in local time', () => {
  const HOURS = [
    { date: '2026-11-30T13:00:00Z', runs: 4, failedRuns: 0 },
    { date: '2026-11-30T14:00:00Z', runs: 9, failedRuns: 1 },
  ];
  const c = chart('line', HOURS, 'hour');
  const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const long = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  assert.equal(c.shortDate(HOURS[1].date), time(HOURS[1].date));
  assert.match(c.shortDate(HOURS[1].date), /^\d\d:\d\d$/);
  assert.equal(c.longDate(1), long(HOURS[1].date));
  assert.equal(c.summary, `Runs. Line chart, 2 hours from ${long(HOURS[0].date)} to ${long(HOURS[1].date)}. All runs total 13, Failed runs total 1.`);
});

test('lineChart: keyboard navigation announces the active day', () => {
  const c = chart('stacked', DAYS);
  let prevented = 0;
  const key = (name: string) => c.onKey({ key: name, preventDefault: () => { prevented++; } });
  key('ArrowLeft');
  assert.equal(c.active, 2, 'the first arrow starts at the latest day');
  key('ArrowLeft');
  assert.equal(c.active, 1);
  assert.equal(c.announcement, 'Nov 28, 2026: 0 All runs, 0 Failed runs, 0 total');
  key('Home');
  assert.equal(c.active, 0);
  key('ArrowLeft');
  assert.equal(c.active, 0, 'stays on the first day');
  key('End');
  assert.equal(c.active, 2);
  key('Tab');
  assert.equal(c.active, 2);
  assert.equal(prevented, 5);
  key('Escape');
  assert.equal(c.active, null);
  assert.equal(c.announcement, '');
});

test('lineChart: the tooltip sits beside the active point, away from the edge', () => {
  const c = chart('line', DAYS);
  assert.equal(c.tipStyle, '');
  c.active = 0;
  assert.equal(c.tipStyle, `left:${Math.round(c.x(0) + 12)}px`);
  c.active = 2;
  assert.equal(c.tipStyle, `right:${Math.round(c.width - c.x(2) + 12)}px`);
});
