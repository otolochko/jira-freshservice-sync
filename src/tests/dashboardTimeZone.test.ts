import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';

// A zone with a half-hour offset and no daylight saving time, so local and UTC output differ on every machine (CI runs
// in UTC). Node applies a runtime change of TZ to Date and Intl in this process and its vm contexts; each test file
// runs in its own process. Node reports the zone as Asia/Calcutta, so the name itself is never compared.
process.env.TZ = 'Asia/Kolkata';

// The Local/UTC display toggle (JFSHD-122): the stored choice, formatDate/queueDate, the schedule hint, the Poll Now
// refusal, the hourly chart labels and the markup that routes dates through the helpers.

type Storage = { getItem?: (key: string) => unknown; setItem?: (key: string, value: string) => void } | null;

function dashboard(storage: Storage = { getItem: () => null, setItem: () => {} }) {
  const context = vm.createContext({
    ...(storage ? { localStorage: storage } : {}),
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    console: { ...console, error: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  return { app, context };
}

const ISO = '2026-11-30T13:05:00.000Z';
const utcText = (iso: string) => new Date(iso).toLocaleString(undefined, { timeZone: 'UTC' }) + ' UTC';

test('the time zone defaults to local; only a stored "utc" selects UTC', () => {
  assert.equal(dashboard().app.timeZone, 'local');
  assert.equal(dashboard(null).app.timeZone, 'local', 'no localStorage at all');
  for (const stored of ['dashboard', 'connections', '', 'UTC', ' utc', 'local', '1']) {
    assert.equal(dashboard({ getItem: () => stored, setItem: () => {} }).app.timeZone, 'local', JSON.stringify(stored));
  }
  assert.equal(dashboard({ getItem: () => { throw new Error('denied'); } }).app.timeZone, 'local', 'a throwing getItem');
  assert.equal(dashboard({}).app.timeZone, 'local', 'a storage without getItem');
  const keys: string[] = [];
  assert.equal(dashboard({ getItem: (key: string) => { keys.push(key); return key === 'syncHub.timeZone' ? 'utc' : null; } }).app.timeZone, 'utc');
  assert.ok(keys.includes('syncHub.timeZone'));
});

test('setTimeZone stores a valid choice and ignores anything else', () => {
  const writes: Array<[string, string]> = [];
  const { app } = dashboard({ getItem: () => null, setItem: (key, value) => { writes.push([key, value]); } });
  app.setTimeZone('utc');
  assert.equal(app.timeZone, 'utc');
  for (const invalid of ['UTC', 'Local', '', 'Europe/Paris', undefined, null]) app.setTimeZone(invalid);
  assert.equal(app.timeZone, 'utc');
  app.setTimeZone('local');
  assert.equal(app.timeZone, 'local');
  assert.deepEqual(writes, [['syncHub.timeZone', 'utc'], ['syncHub.timeZone', 'local']]);

  const failing = dashboard({ getItem: () => null, setItem: () => { throw new Error('quota'); } }).app;
  failing.setTimeZone('utc');
  assert.equal(failing.timeZone, 'utc', 'an unavailable storage still switches the page');
});

test('formatDate and queueDate: local by default, UTC with a suffix after the switch', () => {
  const { app } = dashboard();
  const local = app.formatDate(ISO);
  assert.equal(local, new Date(ISO).toLocaleString());
  assert.equal(local, new Date(ISO).toLocaleString(undefined, { timeZone: 'Asia/Kolkata' }), 'local time is the process zone');
  assert.equal(app.queueDate('2026-11-30 13:05:00'), local, 'SQLite text is UTC');
  // The Audit logs, recent activity and Inbox pass sync_logs/creation_intents created_at text straight to formatDate.
  assert.equal(app.formatDate('2026-11-30 13:05:00'), local, 'formatDate reads SQLite text as UTC too');
  assert.equal(app.formatDate('2026-11-30 13:05:00.250'), new Date('2026-11-30T13:05:00.250Z').toLocaleString());

  app.setTimeZone('utc');
  assert.equal(app.formatDate('2026-11-30 13:05:00'), utcText(ISO), 'UTC mode labels the real UTC time');
  assert.equal(app.formatDate(ISO), utcText(ISO));
  assert.notEqual(app.formatDate(ISO), local);
  assert.equal(app.queueDate('2026-11-30 13:05:00'), utcText(ISO));
  assert.equal(app.queueDate(ISO), utcText(ISO));
  for (const empty of ['', null, undefined]) {
    assert.equal(app.formatDate(empty), '');
    assert.equal(app.queueDate(empty), '');
  }
  app.setTimeZone('local');
  assert.equal(app.formatDate(ISO), local);
});

test('the titles of the toggles name the browser zone for local time', () => {
  const { app } = dashboard();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(app.timeZoneName('utc'), 'UTC');
  assert.equal(app.timeZoneName('local'), 'local time (' + zone + ')');
  assert.equal(app.timeZoneToggleLabel, 'Dates in local time (' + zone + '); switch to UTC');
  app.setTimeZone('utc');
  assert.equal(app.timeZoneToggleLabel, 'Dates in UTC; switch to local time (' + zone + ')');
});

test('scheduleHint converts the operating hours of a UTC rule to local time with today\'s offset', () => {
  const { app } = dashboard();
  assert.equal(app.scheduleHint('09:00', '17:00'), '14:30–22:30 local time today (UTC+05:30)');
  assert.equal(app.scheduleHint('8:00', ' 17:00 '), '13:30–22:30 local time today (UTC+05:30)', 'one-digit hours and spaces, as the server reads them');
  assert.equal(app.scheduleHint('09:00', '21:00'), '14:30–02:30 (next day) local time today (UTC+05:30)');
  assert.equal(app.scheduleHint('20:00', '23:00'), '01:30–04:30 local time today (UTC+05:30)', 'both ends on the same local day');
  assert.equal(app.scheduleHint('22:00', '06:00'), '03:30–11:30 local time today (UTC+05:30)', 'an overnight UTC window');
  assert.equal(app.scheduleHint('15:00', '02:00'), '20:30–07:30 (next day) local time today (UTC+05:30)', 'an overnight UTC window');
  assert.equal(app.scheduleHint('08:00', '08:00'), 'No hour restriction');
  assert.equal(app.scheduleHint('8:00', '08:00'), 'No hour restriction');
  for (const [from, to] of [['', '17:00'], [undefined, '17:00'], ['08:00', null], ['24:00', '17:00'], ['08:60', '17:00'], ['8am', '17:00'], ['08:00', '5pm'], ['0800', '17:00']]) {
    assert.equal(app.scheduleHint(from, to), '', `${from} - ${to}`);
  }
});

test('scheduleHint reads the hours in the rule zone (JFSHD-112); an unknown zone is UTC, as on the server', () => {
  const { app } = dashboard();
  // Zones without daylight saving time, so the expectations hold on every date.
  assert.equal(app.scheduleHint('09:00', '17:00', 'Asia/Tokyo'), '05:30–13:30 local time today (UTC+05:30)');
  assert.equal(app.scheduleHint('09:00', '17:00', 'America/Bogota'), '19:30–03:30 (next day) local time today (UTC+05:30)');
  assert.equal(app.scheduleHint('22:00', '06:00', 'Asia/Tokyo'), '18:30–02:30 (next day) local time today (UTC+05:30)', 'an overnight window');
  assert.equal(app.scheduleHint('09:00', '17:00', 'UTC'), app.scheduleHint('09:00', '17:00'));
  for (const unknown of ['', null, undefined, 'Mars/Olympus']) {
    assert.equal(app.scheduleHint('09:00', '17:00', unknown), '14:30–22:30 local time today (UTC+05:30)', String(unknown));
  }
  assert.equal(app.scheduleHint('09:00', '17:00', 'Asia/Kolkata'), '', 'the same clock as the browser: nothing to convert');
  assert.equal(app.scheduleHint('09:00', '09:00', 'Asia/Tokyo'), 'No hour restriction');
});

test('scheduleHint writes a negative offset and the next day of a zone west of UTC', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'Pacific/Marquesas';
  try {
    const { app } = dashboard();
    assert.equal(app.scheduleHint('09:00', '17:00'), '23:30–07:30 (next day) local time today (UTC-09:30)');
    assert.equal(app.scheduleHint('12:00', '17:00'), '02:30–07:30 local time today (UTC-09:30)');
  } finally {
    process.env.TZ = previous;
  }
  assert.equal(dashboard().app.scheduleHint('09:00', '17:00'), '14:30–22:30 local time today (UTC+05:30)');
});

test('Poll Now outside the operating hours adds the next window as dates are shown; an unreadable one adds nothing', async () => {
  const { app, context } = dashboard();
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async () => true;
  const error = 'Outside the operating hours of this rule: Before working hours (paused until today 08:00 UTC)';
  let nextAvailable: unknown = '2026-12-07T08:00:00.000Z';
  context.apiRequest = async () => ({ ok: false, status: 409, json: async () => ({ error, reason: 'x', nextAvailable }) });
  const rule = { id: 'i1', name: 'Rule', enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'j', freshConnectionId: 'f' };

  await app.pollIntegrationNow(rule);
  assert.deepEqual(notices.pop(), { text: error + '. Next window: ' + new Date('2026-12-07T08:00:00.000Z').toLocaleString(), type: 'error' });
  app.setTimeZone('utc');
  await app.pollIntegrationNow(rule);
  assert.deepEqual(notices.pop(), { text: error + '. Next window: ' + utcText('2026-12-07T08:00:00.000Z'), type: 'error' });

  for (const unreadable of ['x', null, undefined, '']) {
    nextAvailable = unreadable;
    await app.pollIntegrationNow(rule);
    assert.deepEqual(notices.pop(), { text: error, type: 'error' }, String(unreadable));
  }
});

test('the hourly chart follows the toggle; daily charts stay UTC days', () => {
  const { context } = dashboard();
  const series = [{ key: 'completed', label: 'Completed', color: 'neutral' }];
  const HOURS = [{ date: '2026-11-30T13:00:00Z', completed: 4 }, { date: '2026-11-30T14:00:00Z', completed: 9 }];
  const c = context.lineChart({ id: 'q', title: 'Throughput', type: 'line', unit: 'hour', series });
  c.days = HOURS;
  assert.equal(c.zone, 'local');
  assert.equal(c.shortDate(HOURS[1].date), '19:30');
  assert.equal(c.longDate(1), 'Nov 30, 19:30');

  let draws = 0;
  c.$nextTick = (fn: () => void) => { fn(); return Promise.resolve(); };
  c.draw = () => { draws++; };
  c.setZone('utc');
  assert.equal(c.zone, 'utc');
  assert.equal(draws, 1, 'a change redraws the axis labels');
  c.setZone('utc');
  assert.equal(draws, 1, 'the same zone draws nothing');
  assert.equal(c.shortDate(HOURS[1].date), '14:00');
  assert.equal(c.longDate(1), 'Nov 30, 14:00');
  assert.equal(c.summary, 'Throughput. Line chart, 2 hours from Nov 30, 13:00 to Nov 30, 14:00. Completed total 13.');
  c.setZone('anything');
  assert.equal(c.zone, 'local');
  assert.equal(draws, 2);

  const daily = context.lineChart({ id: 'd', title: 'Runs', type: 'line', series });
  daily.days = [{ date: '2026-11-29', completed: 1 }];
  daily.zone = 'utc';
  assert.equal(daily.shortDate('2026-11-29'), '11/29');
  assert.equal(daily.longDate(0), 'Nov 29, 2026');
});

/** Every element of the dashboard markup with its attributes and the tag names (and ids) of its ancestors. */
function elements() {
  const found: Array<{ name: string; attrs: Record<string, string>; ancestors: string[] }> = [];
  const stack: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, ancestors: [...stack] });
      stack.push(name + (attrs.id ? '#' + attrs.id : ''));
    },
    onclosetag() { stack.pop(); },
  }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  return found;
}

test('dates in the markup go through formatDate or queueDate', () => {
  assert.doesNotMatch(html, /substring\(0, 19\)|replace\('T', ' '\)/, 'no raw ISO or SQLite text is cut for display');
  assert.doesNotMatch(html, /x-text="job\.updatedAt"/);
  for (const binding of ['queueDate(job.updatedAt)', "queueDate(task.createdAt) || '-'", "queueDate(selectedMigrationTask?.createdAt) || '-'",
    "queueDate(selectedMigrationTask?.updatedAt) || '-'", 'formatDate(item.timestamp)']) {
    assert.ok(html.includes(`x-text="${binding}"`), binding);
  }
  assert.ok(html.includes('Days are in UTC'), 'the daily charts keep their UTC note');
  const chart = elements().find(el => el.attrs['x-data'] === 'lineChart(queueChart)');
  assert.equal(chart?.attrs['x-effect'], 'days = queueHours; setZone(timeZone)');
  assert.ok(html.includes(`x-text="zone === 'utc' ? 'Hours are in UTC' : 'Hours are in local time'"`));
});

test('the rule row shows the schedule summary, with the local hint in Local mode', () => {
  const { app, context } = dashboard();
  const all = elements();
  const box = all.find(el => el.attrs['x-show'] === 'scheduleSummary(item)')!;
  const summary = all.find(el => el.attrs['x-text'] === 'scheduleSummary(item)')!;
  const hint = all.find(el => el.attrs['x-text']?.includes('scheduleHint(item.workingHoursFrom, item.workingHoursTo, item.scheduleTimezone)'))!;
  assert.ok(box && summary && hint);
  assert.ok(!html.includes("' UTC' : ''"), 'the summary is a typed method, not an inline expression');
  context.app = app;
  const run = (expression: string, item: Record<string, unknown>) => {
    context.item = item;
    return vm.runInContext(`with (app) { with ({ item }) { (${expression}) } }`, context);
  };
  assert.equal(run(summary.attrs['x-text'], { workingHoursFrom: '08:00' }), '', 'never "08:00-undefined UTC"');
  assert.ok(!run(box.attrs['x-show'], { workingHoursFrom: '08:00' }), 'only a start is ignored by the server');
  assert.equal(run(summary.attrs['x-text'], { workingHoursFrom: '08:00', workingHoursTo: '18:00' }), '08:00-18:00 UTC');
  assert.equal(run(summary.attrs['x-text'], { workingOnWeekends: false }), 'Mon–Fri');

  const both = { workingHoursFrom: '09:00', workingHoursTo: '17:00' };
  assert.equal(run(hint.attrs['x-text'], both), '(14:30–22:30 local time today (UTC+05:30))');
  assert.ok(run(hint.attrs['x-show'], both));
  assert.equal(run(hint.attrs['x-text'], { ...both, scheduleTimezone: 'Asia/Tokyo' }), '(05:30–13:30 local time today (UTC+05:30))', 'hours in the rule zone');
  assert.ok(!run(hint.attrs['x-show'], { ...both, scheduleTimezone: 'Asia/Kolkata' }), 'no hint when the browser clock shows the same hours');
  assert.ok(!run(hint.attrs['x-show'], { workingHoursFrom: '09:00' }));
  app.setTimeZone('utc');
  assert.ok(!run(hint.attrs['x-show'], both), 'UTC mode shows the hours in the rule zone only');

  const wizard = all.find(el => el.attrs['x-text'] === 'scheduleHint(wizardForm.workingHoursFrom, wizardForm.workingHoursTo, wizardForm.scheduleTimezone)');
  assert.equal(wizard?.attrs['x-show'], 'scheduleHint(wizardForm.workingHoursFrom, wizardForm.workingHoursTo, wizardForm.scheduleTimezone)', 'the wizard shows the hint under its inputs');
});

test('the Local/UTC toggle is reachable in the expanded sidebar, the collapsed rail and the mobile header', () => {
  const all = elements();
  const group = all.find(el => el.attrs.role === 'group' && el.attrs['aria-label'] === 'Time zone of dates');
  assert.ok(group, 'a segmented control');
  assert.ok(group.ancestors.includes('aside#app-sidebar'));
  assert.equal(group.attrs['x-show'], '!sidebarCollapsed');
  for (const zone of ['local', 'utc']) {
    const button = all.find(el => el.attrs['@click'] === `setTimeZone('${zone}')`);
    assert.ok(button && button.ancestors.includes('aside#app-sidebar'), zone);
    assert.equal(button.attrs[':aria-pressed'], `timeZone === '${zone}' ? 'true' : 'false'`);
  }

  const toggles = all.filter(el => el.attrs['@click'] === "setTimeZone(timeZone === 'utc' ? 'local' : 'utc')");
  assert.equal(toggles.length, 2);
  const rail = toggles.find(el => el.ancestors.includes('aside#app-sidebar'));
  assert.equal(rail?.attrs['x-show'], 'sidebarCollapsed');
  const mobile = toggles.find(el => el.ancestors.some(a => a.startsWith('header')));
  assert.ok(mobile && mobile.attrs['x-show'] === undefined, 'always shown in the mobile header');
  for (const toggle of toggles) {
    assert.equal(toggle.attrs[':aria-label'], 'timeZoneToggleLabel');
    assert.equal(toggle.attrs[':title'], 'timeZoneToggleLabel');
  }

  const { app } = dashboard();
  const toggle = vm.runInContext(`(app) => { with (app) { ${toggles[0].attrs['@click']} } }`, vm.createContext({}));
  toggle(app);
  assert.equal(app.timeZone, 'utc');
  toggle(app);
  assert.equal(app.timeZone, 'local');
});
