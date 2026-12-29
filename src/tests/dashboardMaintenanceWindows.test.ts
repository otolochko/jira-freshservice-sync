import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// JFSHD-186: planned maintenance windows in the dashboard: what holds sync (from the health report), the list and form of
// the Settings tab, and the texts and answers of actions that a window holds.

const ok = (data: unknown = {}, status = 200) => ({ ok: true, status, json: async () => data });
const refused = (status: number, data: unknown) => ({ ok: false, status, json: async () => data });
const WINDOWS = '/api/settings/maintenance/windows';

/** `zone`: what the browser reports as its time zone. */
function dashboard(zone = 'Asia/Tokyo') {
  const focused: string[] = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } }, body: {},
      getElementById: (id: string) => ({ focus: () => focused.push(id) }) },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    clearInterval: () => {},
    setTimeout: (fn: () => void) => { fn(); return 1; },
    clearTimeout: () => {},
  });
  context.Intl = Object.assign(Object.create(Intl), {
    DateTimeFormat: function (locale?: string, options?: Intl.DateTimeFormatOptions) {
      return options ? new Intl.DateTimeFormat(locale, options) : { resolvedOptions: () => ({ timeZone: zone }) };
    }
  });
  const app = loadSyncApp(context);
  app.timeZone = 'utc';
  app.$nextTick = (run: () => void) => { run(); return Promise.resolve(); };
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  const confirms: Array<Record<string, any>> = [];
  const answer = { value: true };
  app.askConfirm = async (request: Record<string, unknown>) => { confirms.push(request); return answer.value; };
  const requests: Array<{ method: string; url: string; body?: any }> = [];
  const respond = { value: (_url: string, _method: string): unknown => ok({ windows: [] }) };
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    return respond.value(url, method);
  };
  const reloads: string[] = [];
  app.fetchHealth = async () => { reloads.push('health'); };
  app.fetchInbox = async () => { reloads.push('inbox'); };
  app.fetchStats = async () => {};
  app.fetchLogs = async () => {};
  return { app, context, notices, confirms, answer, requests, respond, reloads, focused };
}

const rule = (id: string, name: string, enabled = true) => ({ id, name, enabled });
const jira = { id: 'j1', name: 'Acme', type: 'jira' };
const windowOf = (over: Record<string, unknown> = {}): any => ({
  id: 'w1', connection: null, startsAt: '2027-01-10T20:00:00.000Z', endsAt: '2027-01-10T22:00:00.000Z', timezone: 'Europe/Kyiv',
  startText: 'Sunday 2027-01-10 22:00 Europe/Kyiv (UTC+02:00)', endText: 'Monday 2027-01-11 00:00 Europe/Kyiv (UTC+02:00)',
  resumeMode: 'AUTO', reason: 'Jira upgrade', state: 'ACTIVE', endsSoon: false, rules: [rule('r1', 'Support')], ...over,
});
const report = (windows?: unknown[], paused = false) => ({
  status: 'ok', checkedAt: '', uptimeSeconds: 1, problems: [], database: { ok: true, sizeBytes: null, walBytes: null },
  queue: { pending: 0, processing: 0, failed: 0, oldestDueAgeSeconds: null, overdueSeconds: null }, rateLimits: [], polling: [],
  backups: { supported: true, enabled: false, lastBackupAt: null, lastError: null, overdue: false },
  maintenance: { paused, since: null, resumedAt: null }, ...(windows ? { maintenanceWindows: windows } : {}),
});
const fullRule = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: id, enabled: true, direction: 'BIDIRECTIONAL', jiraConnectionId: 'j1', freshConnectionId: 'f1', ...over });
const hold = { detail: 'The maintenance window for every rule holds sync until then: Jira upgrade', until: null };
const NOTE = 'It waits for maintenance: ' + hold.detail;

test('what holds sync comes from the health report: nothing without the field, the pause, a window for every rule or for one connection', () => {
  const { app } = dashboard();
  assert.deepEqual([plain(app.maintenanceWindowsInEffect), app.syncHeld, app.maintenanceActive], [[], false, false]);
  app.health = report();
  assert.deepEqual([plain(app.maintenanceWindowsInEffect), app.syncHeld, app.maintenanceActive, app.healthLabel], [[], false, false, 'All systems normal']);
  assert.equal(app.healthDotClass, 'bg-emerald-400');

  app.health = report([], true);
  assert.deepEqual([app.syncHeld, app.maintenanceActive, app.ruleHeld('r1'), app.healthLabel, app.healthDotClass], [true, true, true, 'Paused for maintenance', 'bg-amber-400']);

  app.health = report([windowOf()]);
  assert.deepEqual([app.syncHeld, app.healthLabel], [true, 'Paused for maintenance']);

  const one = windowOf({ id: 'a', connection: jira, rules: [rule('r1', 'Support'), rule('r2', 'Old', false)] });
  app.health = report([one]);
  assert.deepEqual([app.syncHeld, app.maintenanceActive, app.ruleHeld('r1'), app.ruleHeld('r9')], [false, true, true, false]);
  assert.deepEqual([app.ruleWindows('r1').length, app.ruleWindows('r9').length], [1, 0]);
  assert.deepEqual([app.healthLabel, app.healthDotClass], ['Maintenance: 1 rule waits', 'bg-amber-400']);

  app.health = report([one, windowOf({ id: 'b', connection: { id: 'f1', name: 'Help', type: 'fresh' }, rules: [rule('r1', 'Support'), rule('r3', 'HR'), rule('r4', 'IT')] })]);
  assert.deepEqual(plain(app.ruleWindows('r1').map((w: any) => w.id)), ['a', 'b'], 'every window that holds it');
  assert.equal(app.healthLabel, 'Maintenance: 3 rules wait', 'each enabled rule once');

  app.health = report([windowOf({ connection: jira, rules: [rule('r2', 'Old', false)] })]);
  assert.deepEqual([app.maintenanceActive, app.healthLabel], [false, 'All systems normal'], 'only a disabled rule is held');
});

test('the texts of a window in each state', () => {
  const { app } = dashboard();
  assert.equal(app.windowTitle(windowOf()), 'Maintenance window for every rule');
  assert.equal(app.windowTitle(windowOf({ connection: jira })), 'Maintenance window for Jira connection "Acme"');
  assert.equal(app.windowTitle(windowOf({ connection: { id: 'f', name: 'Help', type: 'fresh' } })), 'Maintenance window for Freshworks connection "Help"');
  assert.deepEqual(['UPCOMING', 'ACTIVE', 'AWAITING_RESUME'].map(state => app.windowStateLabel(windowOf({ state }))), ['Planned', 'In effect', 'Waiting for you to resume']);
  assert.deepEqual(['UPCOMING', 'ACTIVE', 'AWAITING_RESUME'].map(state => app.windowStateTone(windowOf({ state })).split(' ')[1]), ['text-slate-300', 'text-amber-400', 'text-rose-400']);
  assert.deepEqual(['UPCOMING', 'ACTIVE', 'AWAITING_RESUME'].map(state => app.windowEndLabel(windowOf({ state }))), ['Cancel window', 'End now', 'Resume sync']);
  assert.equal(app.windowTimeText(windowOf()), 'Sunday 2027-01-10 22:00 Europe/Kyiv (UTC+02:00) to Monday 2027-01-11 00:00 Europe/Kyiv (UTC+02:00)');

  const soon = new Date(Date.now() + 11.5 * 60_000).toISOString();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{}, 'Ends by itself'],
    [{ resumeMode: 'MANUAL' }, 'After the planned end sync stays held until you resume it'],
    [{ endsSoon: true, endsAt: soon }, 'Ends by itself in 12 min'],
    [{ endsSoon: true, endsAt: soon, resumeMode: 'MANUAL' }, 'The planned end is in 12 min; sync stays held until you resume it'],
    [{ state: 'AWAITING_RESUME', resumeMode: 'MANUAL' }, 'The planned end has passed: sync waits for you to resume it'],
    [{ state: 'UPCOMING' }, 'Ends by itself'],
    [{ state: 'UPCOMING', resumeMode: 'MANUAL' }, 'Waits for you to resume it after the planned end'],
  ];
  for (const [over, text] of cases) assert.equal(app.windowEndText(windowOf(over)), text);
  assert.equal(app.windowMinutesLeft(windowOf({ endsAt: new Date(Date.now() - 1000).toISOString() })), 1, 'at least one minute');

  assert.equal(app.windowRulesText([rule('1', 'A'), rule('2', 'B'), rule('3', 'C', false)], false), 'Holds 3 rules: A, B, C (off)');
  assert.equal(app.windowRulesText([rule('1', 'A')], true), 'Holds 1 rule: A');
  assert.equal(app.windowRulesText([], false), 'No rule uses this connection');
  assert.equal(app.windowRulesText([], true), 'No rule is set up yet');
  assert.equal(app.windowWaitingText(windowOf()), '1 rule waits');
  assert.equal(app.windowWaitingText(windowOf({ rules: [rule('1', 'A'), rule('2', 'B'), rule('3', 'C', false)] })), '2 rules wait');
  assert.equal(app.windowWaitingText(windowOf({ rules: [] })), 'No rule waits');
  assert.deepEqual([150, 45, 120].map(minutes => app.windowDurationText(minutes)), ['2 h 30 min', '45 min', '2 h']);
});

test('the list: loaded from the server, an older answer never replaces a newer one, a failure keeps the list and says so', async () => {
  const d = dashboard();
  const pending: Array<(value: unknown) => void> = [];
  d.respond.value = () => new Promise(resolve => pending.push(resolve));
  const older = d.app.fetchMaintenanceWindows();
  const newer = d.app.fetchMaintenanceWindows();
  pending[1](ok({ windows: [windowOf({ id: 'new' })] }));
  await newer;
  pending[0](ok({ windows: [windowOf({ id: 'old' })] }));
  await older;
  assert.deepEqual(plain(d.app.maintenanceWindowList.map((w: any) => w.id)), ['new']);
  assert.deepEqual([d.app.maintenanceWindowsLoaded, d.app.maintenanceWindowsError, d.requests[0].url], [true, '', WINDOWS]);

  d.respond.value = () => refused(500, {});
  await d.app.fetchMaintenanceWindows();
  assert.deepEqual([d.app.maintenanceWindowsError, d.app.maintenanceWindowList.length], ['Failed to load maintenance windows', 1]);
});

test('the pause card says what holds sync, and the texts of a window say which rules something else holds too', () => {
  const { app } = dashboard();
  assert.equal(app.maintenancePauseStatus, '');
  app.health = report();
  assert.equal(app.maintenancePauseStatus, 'Sync is running');
  const mine = windowOf({ id: 'mine', connection: jira, rules: [rule('r1', 'A'), rule('r2', 'B'), rule('r3', 'C', false)] });
  const other = windowOf({ id: 'other', connection: { id: 'f1', name: 'Help', type: 'fresh' }, resumeMode: 'MANUAL', rules: [rule('r1', 'A')] });
  app.health = report([mine]);
  assert.equal(app.maintenancePauseStatus, 'Not paused, but maintenance windows hold 2 rules');
  assert.equal(app.windowWaitingText(mine), '2 rules wait');
  app.health = report([mine, other]);
  assert.deepEqual([app.windowWaitingText(mine), app.windowWaitingText(other)],
    ['2 rules wait, 1 of them also held by the maintenance pause or another window', '1 rule waits, also held by the maintenance pause or another window']);
  assert.match(app.pollNowBlocked(fullRule('r1')), /^Maintenance window for Jira .*; Maintenance window for Freshworks connection "Help" until you resume sync/, 'every window is named');
  app.health = report([windowOf()]);
  assert.equal(app.maintenancePauseStatus, 'Not paused, but a maintenance window holds every rule');
  app.health = { ...report([mine], true) };
  assert.match(app.maintenancePauseStatus, /^Paused/);
  assert.equal(app.windowWaitingText(mine), '2 rules wait, 2 of them also held by the maintenance pause or another window');
});

test('a new window starts in the browser time zone; an edit fills the clock of the window and keeps the meaning of a repeated hour', () => {
  const { app } = dashboard('Asia/Tokyo');
  app.openWindowForm();
  let form = app.maintenanceWindowForm;
  assert.deepEqual([form.open, form.id, form.started, form.connectionId, form.start, form.end, form.resumeMode], [true, null, false, '', '', '', 'AUTO']);
  assert.equal(form.timezone, 'Asia/Tokyo');
  const odd = dashboard('Mars/Olympus');
  odd.app.openWindowForm();
  assert.equal(odd.app.maintenanceWindowForm.timezone, 'UTC', 'a zone nobody knows');

  // 03:30 occurs twice on 2027-10-31 in Kyiv: 00:30Z is the first (UTC+03:00), 01:30Z the second (UTC+02:00).
  app.openWindowForm(windowOf({ state: 'UPCOMING', connection: jira, startsAt: '2027-10-31T00:30:00.000Z', endsAt: '2027-10-31T01:30:00.000Z', resumeMode: 'MANUAL' }));
  form = app.maintenanceWindowForm;
  assert.deepEqual([form.id, form.started, form.connectionId, form.timezone, form.resumeMode, form.reason], ['w1', false, 'j1', 'Europe/Kyiv', 'MANUAL', 'Jira upgrade']);
  assert.deepEqual([form.start, form.startOffset, form.end, form.endOffset], ['2027-10-31T03:30', '+03:00', '2027-10-31T03:30', '+02:00']);
  assert.deepEqual(plain(app.windowRequestBody()), {
    connectionId: 'j1', start: '2027-10-31T03:30', startOffset: '+03:00', end: '2027-10-31T03:30', endOffset: '+02:00',
    timezone: 'Europe/Kyiv', resumeMode: 'MANUAL', reason: 'Jira upgrade',
  });
  app.connections = [{ id: 'f1', name: 'Help', type: 'fresh' }];
  assert.deepEqual(plain(app.windowConnectionOptions), [{ id: 'f1', label: 'Freshworks: Help' }, { id: 'j1', label: 'Unavailable connection' }], 'the chosen one stays listed');
});

test('a started window sends no start, and a new time zone shows its bounds on the new clock, unless the end was typed over', () => {
  const { app } = dashboard();
  for (const state of ['ACTIVE', 'AWAITING_RESUME']) {
    app.openWindowForm(windowOf({ state }));
    assert.equal(app.maintenanceWindowForm.started, true, state);
    assert.deepEqual(Object.keys(app.windowRequestBody()).sort(), ['connectionId', 'end', 'endOffset', 'reason', 'resumeMode', 'timezone']);
  }
  app.maintenanceWindowForm.timezone = 'UTC';
  app.windowFieldChanged('timezone');
  const bounds = () => { const { start, end, endOffset } = app.maintenanceWindowForm; return [start, end, endOffset]; };
  assert.deepEqual(bounds(), ['2027-01-10T20:00', '2027-01-10T22:00', '+00:00'], 'the same instants');
  app.maintenanceWindowForm.end = '2027-01-10T23:00';
  app.windowFieldChanged('end');
  app.maintenanceWindowForm.timezone = 'Europe/Kyiv';
  app.windowFieldChanged('timezone');
  assert.deepEqual(bounds(), ['2027-01-10T22:00', '2027-01-10T23:00', ''], 'a typed end keeps its digits');
  // A space around the zone is no other zone, and a row listed before the start is a started window.
  app.openWindowForm(windowOf({ state: 'UPCOMING', startsAt: '2020-01-10T20:00:00.000Z' }));
  assert.equal(app.maintenanceWindowForm.started, true);
  app.maintenanceWindowForm.timezone = ' UTC ';
  app.windowFieldChanged('timezone');
  assert.deepEqual(bounds(), ['2020-01-10T20:00', '2027-01-10T22:00', '+00:00']);
  assert.deepEqual([app.windowRequestBody().timezone, app.windowRequestBody().start], ['UTC', undefined]);
  // The times of a window that has not started are the operator's: another zone keeps their digits.
  app.openWindowForm(windowOf({ state: 'UPCOMING' }));
  app.maintenanceWindowForm.timezone = 'UTC';
  app.windowFieldChanged('timezone');
  assert.deepEqual(bounds(), ['2027-01-10T22:00', '2027-01-11T00:00', '']);
});

/** A new window form filled in, ready to check. */
function filled(app: any) {
  app.openWindowForm();
  Object.assign(app.maintenanceWindowForm, { start: '2027-10-31T03:30', end: '2027-10-31T05:00', timezone: 'Europe/Kyiv', reason: ' Upgrade ' });
}
const preview = { startsAt: '', endsAt: '', timezone: 'Europe/Kyiv', startText: 'S', endText: 'E', durationMinutes: 150, rules: [rule('r1', 'Support'), rule('r2', 'Old', false)], sameSite: [{ id: 'x', name: 'Second' }] };

test('a repeated hour offers both offsets; choosing one checks again with it', async () => {
  const d = dashboard();
  filled(d.app);
  d.respond.value = () => refused(400, { error: 'The start occurs twice', field: 'start', choices: [{ offset: '+03:00', at: 'a' }, { offset: '+02:00', at: 'b' }] });
  await d.app.checkWindow();
  const form = d.app.maintenanceWindowForm;
  assert.deepEqual([form.error, form.errorField, form.busy, form.preview], ['The start occurs twice', 'start', false, null]);
  assert.deepEqual(plain(form.choices.map((c: any) => c.offset)), ['+03:00', '+02:00']);

  d.respond.value = () => ok(preview);
  await d.app.chooseWindowOffset('+02:00');
  assert.deepEqual(d.requests.map(r => [r.method, r.url]), [['POST', WINDOWS + '/preview'], ['POST', WINDOWS + '/preview']]);
  assert.equal(d.requests[0].body.startOffset, undefined);
  assert.deepEqual(d.requests[1].body, { connectionId: null, start: '2027-10-31T03:30', startOffset: '+02:00', end: '2027-10-31T05:00', timezone: 'Europe/Kyiv', resumeMode: 'AUTO', reason: 'Upgrade' });
  assert.deepEqual([form.error, form.errorField, form.choices.length], ['', '', 0]);
  assert.deepEqual(plain(d.app.windowPreview), {
    starts: 'S', ends: 'E', duration: '2 h 30 min', rules: 'Holds 2 rules: Support, Old (off)',
    sameSite: 'Other connections to the same site are not held: Second. Their rules go on calling it.',
  });
});

test('an unknown time zone and a blank reason are named in the form before anything is sent; other refusals name their field', async () => {
  const d = dashboard();
  for (const [field, value, error] of [['timezone', 'Kyiv', 'Enter an IANA time zone name such as Europe/Kyiv or UTC'], ['reason', '   ', 'Enter a reason']]) {
    filled(d.app);
    d.app.maintenanceWindowForm[field] = value;
    d.focused.length = 0;
    await d.app.checkWindow();
    const form = d.app.maintenanceWindowForm;
    assert.deepEqual([form.error, form.errorField, form.busy, form.preview], [error, field, false, null]);
    assert.deepEqual(d.focused, ['maintenance-window-' + field]);
  }
  assert.equal(d.requests.length, 0);
  filled(d.app);
  d.respond.value = () => refused(400, { error: 'Invalid request body', details: { fields: { endOffset: ['must be a UTC offset such as +02:00'] } } });
  await d.app.checkWindow();
  assert.equal(d.app.maintenanceWindowForm.error, 'endOffset: must be a UTC offset such as +02:00');
});

test('the focus goes to the refused time, and to the plan button when the form closes', async () => {
  const d = dashboard();
  filled(d.app);
  d.focused.length = 0;
  d.respond.value = () => refused(400, { error: 'The end is in the past', field: 'end' });
  await d.app.checkWindow();
  assert.deepEqual(d.focused, ['maintenance-window-end']);
  d.app.closeWindowForm();
  assert.deepEqual(d.focused, ['maintenance-window-end', 'maintenance-window-plan']);
});

test('a change of a field drops the preview, the error and the choices, and the offset of the changed time', async () => {
  const { app, respond } = dashboard();
  for (const [field, offsets] of [['reason', ['+03:00', '+02:00']], ['start', ['', '+02:00']], ['end', ['+03:00', '']], ['timezone', ['', '']]] as const) {
    filled(app);
    respond.value = () => ok(preview);
    Object.assign(app.maintenanceWindowForm, { startOffset: '+03:00', endOffset: '+02:00' });
    await app.checkWindow();
    Object.assign(app.maintenanceWindowForm, { error: 'x', errorField: 'start', choices: [{ offset: '+03:00', at: 'a' }] });
    app.windowFieldChanged(field);
    const form = app.maintenanceWindowForm;
    assert.deepEqual([form.preview, form.error, form.errorField, form.choices.length], [null, '', '', 0], field);
    assert.deepEqual([form.startOffset, form.endOffset], offsets, field);
  }
});

test('an answer for a form that changed or closed meanwhile is dropped', async () => {
  const d = dashboard();
  filled(d.app);
  let release: (value: unknown) => void = () => {};
  d.respond.value = () => new Promise(resolve => { release = resolve; });
  const checking = d.app.checkWindow();
  d.app.windowFieldChanged('end');
  release(ok(preview));
  await checking;
  assert.equal(d.app.maintenanceWindowForm.preview, null);

  const again = d.app.checkWindow();
  d.app.closeWindowForm();
  release(refused(400, { error: 'x' }));
  await again;
  assert.deepEqual([d.app.maintenanceWindowForm.open, d.app.maintenanceWindowForm.error], [false, '']);
});

test('save needs a preview of exactly the form, sends the checked body, reloads; a refusal is shown in the form', async () => {
  const d = dashboard();
  filled(d.app);
  await d.app.saveWindow();
  assert.equal(d.requests.length, 0, 'no preview');
  d.respond.value = () => ok(preview);
  await d.app.checkWindow();
  d.app.maintenanceWindowForm.end = '2027-10-31T06:00';
  await d.app.saveWindow();
  assert.equal(d.requests.length, 1, 'the form is not what was checked');
  assert.equal(d.app.maintenanceWindowForm.preview, null);

  await d.app.checkWindow();
  d.respond.value = (url, method) => method === 'GET' ? ok({ windows: [windowOf()] }) : ok({ success: true }, 201);
  await d.app.saveWindow();
  const post = d.requests.find(r => r.method === 'POST' && r.url === WINDOWS)!;
  assert.deepEqual(post.body, d.requests[1].body);
  assert.deepEqual(d.notices, [{ text: 'Maintenance window planned', type: 'success' }]);
  assert.deepEqual([d.app.maintenanceWindowForm.open, d.app.maintenanceWindowList.length, d.reloads], [false, 1, ['health']]);

  d.requests.length = 0;
  d.app.openWindowForm(windowOf({ state: 'ACTIVE' }));
  d.respond.value = () => ok(preview);
  await d.app.checkWindow();
  assert.equal(d.requests[0].body.id, 'w1');
  d.respond.value = (url, method) => method === 'PUT' ? refused(409, { error: 'The maintenance window has already ended' }) : ok();
  await d.app.saveWindow();
  assert.deepEqual([d.requests[1].method, d.requests[1].url, d.requests[1].body.id], ['PUT', WINDOWS + '/w1', undefined]);
  const form = d.app.maintenanceWindowForm;
  assert.deepEqual([form.open, form.error, form.busy, form.preview], [true, 'The maintenance window has already ended', false, null]);
});

test('ending a window asks first, with a label for its state, and reports what the server did', async () => {
  const d = dashboard();
  d.answer.value = false;
  await d.app.endWindow(windowOf());
  assert.equal(d.requests.length, 0, 'nothing is sent without a yes');
  d.answer.value = true;

  const cases = [['UPCOMING', 'Cancel window', 'CANCELLED', 'Maintenance window cancelled'], ['ACTIVE', 'End now', 'ENDED', 'Maintenance window ended'], ['AWAITING_RESUME', 'Resume sync', 'ENDED', 'Maintenance window ended']];
  for (const [state, label, result, text] of cases) {
    d.confirms.length = d.notices.length = d.requests.length = 0;
    d.respond.value = (_url, method) => method === 'POST' ? ok({ success: true, result }) : ok({ windows: [] });
    await d.app.endWindow(windowOf({ state, ...(state === 'UPCOMING' ? { startsAt: '2099-01-01T00:00:00.000Z' } : {}), rules: [rule('1', 'A'), rule('2', 'B'), rule('3', 'C', false)] }));
    assert.equal(d.confirms[0].confirmLabel, label, state);
    assert.equal(d.confirms[0].details[0], state === 'UPCOMING' ? 'This window will hold nothing' : '2 rules go on, each on its own operating schedule');
    assert.equal(d.confirms[0].details[1], 'The manual pause, other maintenance windows and provider rate limits stay as they are');
    assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), ['POST ' + WINDOWS + '/w1/end', 'GET ' + WINDOWS]);
    assert.deepEqual(d.notices, [{ text, type: 'success' }]);
  }

  // What the pause or another window holds does not go on, and a row older than the start does not call it a cancel.
  d.confirms.length = 0;
  const mine = windowOf({ connection: jira, state: 'UPCOMING', startsAt: '2020-01-01T00:00:00.000Z', rules: [rule('1', 'A'), rule('2', 'B')] });
  d.app.health = report([mine, windowOf({ id: 'w2', connection: { id: 'f1', name: 'Help', type: 'fresh' }, rules: [rule('1', 'A')] })]);
  await d.app.endWindow(mine);
  assert.equal(d.confirms[0].confirmLabel, 'End now');
  assert.equal(d.focused.at(-1), 'maintenance-window-plan', 'the row with the focused button is gone');
  assert.deepEqual(plain(d.confirms[0].details.slice(0, 2)), ['1 rule goes on, on its own operating schedule', '1 rule stays held by the maintenance pause or another window']);

  d.reloads.length = 0;
  d.app.tab = 'inbox';
  d.notices.length = 0;
  d.respond.value = (_url, method) => method === 'POST' ? refused(409, { error: 'The maintenance window has already ended' }) : ok({ windows: [] });
  await d.app.endWindow(windowOf());
  assert.deepEqual(d.notices, [{ text: 'The maintenance window has already ended', type: 'error' }]);
  assert.deepEqual(d.reloads, ['health', 'inbox']);
});

test('resuming the pause while a window is in effect says that sync is still held', async () => {
  const d = dashboard();
  d.respond.value = () => ok({ success: true, paused: false });
  d.app.fetchHealth = async () => { d.app.health = report([windowOf()]); };
  await d.app.setMaintenancePaused(false);
  d.app.fetchHealth = async () => { d.app.health = report([]); };
  await d.app.setMaintenancePaused(false);
  d.app.fetchHealth = async () => { d.app.health = report([windowOf({ connection: jira })]); };
  await d.app.setMaintenancePaused(false);
  d.app.health = report([], true);
  d.app.fetchHealth = async () => {}; // the report could not be read again
  await d.app.setMaintenancePaused(false);
  assert.deepEqual(d.notices, [{ text: 'The pause is lifted; a maintenance window still holds sync', type: 'info' }, { text: 'Sync resumed', type: 'success' },
    { text: 'The pause is lifted; maintenance windows still hold 1 rule', type: 'info' }, { text: 'Sync resumed', type: 'success' }]);
});

test('Poll Now, the rule state and the rule row name the window that holds a rule', () => {
  const { app } = dashboard();
  app.connectionsLoaded = false;
  const held = fullRule('r1');
  const other = fullRule('r2');
  const window = (over: Record<string, unknown>) => windowOf({ connection: jira, ...over });
  app.health = report([window({})]);
  assert.equal(app.pollNowBlocked(held), 'Maintenance window for Jira connection "Acme" until Monday 2027-01-11 00:00 Europe/Kyiv (UTC+02:00): Jira upgrade');
  assert.equal(app.pollNowBlocked(other), '');
  assert.equal(app.ruleStateOf(held).label, 'Maintenance');
  assert.notEqual(app.ruleStateOf(other).label, 'Maintenance');
  assert.equal(app.rulePolling(held).next, 'paused');
  assert.notEqual(app.rulePolling(other).next, 'paused');
  app.health = report([window({ resumeMode: 'MANUAL' })]);
  assert.match(app.pollNowBlocked(held), / until you resume sync \(planned end Monday .*\): Jira upgrade$/);
  app.health = report([window({ state: 'AWAITING_RESUME', resumeMode: 'MANUAL' })]);
  assert.equal(app.pollNowBlocked(held), 'Maintenance window for Jira connection "Acme" waits for you to resume sync: Jira upgrade');
  app.health = report([windowOf()]);
  assert.match(app.pollNowBlocked(fullRule('added-since')), /^Maintenance window for every rule until /);
  assert.equal(app.ruleStateOf(fullRule('added-since')).label, 'Maintenance');
});

test('the Queue hold names the window and when it ends', () => {
  const { app } = dashboard();
  const until = '2027-01-10T22:00:00.000Z';
  assert.equal(app.queueHoldLabel({ kind: 'MAINTENANCE', until: null }), 'Maintenance');
  assert.equal(app.queueHoldText({ kind: 'MAINTENANCE', until, detail: 'A window' }, {}), 'A window. Ends ' + app.queueDate(until));
  assert.equal(app.queueHoldText({ kind: 'MAINTENANCE', until: null, detail: 'A window' }, {}), 'A window. Waits until sync is resumed in Settings');
  assert.equal(app.queueHoldText({ kind: 'MAINTENANCE', until: null }, {}), 'Waits until sync is resumed in Settings');
});

test('a running migration that waits says why', () => {
  const { app } = dashboard();
  assert.equal(app.migrationWaitText({ status: 'RUNNING', maintenance: hold }), 'Waits for maintenance: ' + hold.detail);
  assert.equal(app.migrationWaitText({ status: 'PAUSED', maintenance: hold }), '');
  assert.equal(app.migrationWaitText({ status: 'RUNNING' }), '');
  assert.equal(app.migrationWaitText({}), '');
});

test('manual sync, rule resync and job retry say that the queued job waits', async () => {
  const d = dashboard();
  d.app.integrations = [fullRule('r1')];
  d.app.manualSyncKey = 'SD-1';
  d.respond.value = () => ok({ success: true, jobId: 'j', maintenance: hold });
  await d.app.triggerManualSync();
  assert.deepEqual(d.notices.pop(), { text: 'Manual sync job queued. ' + NOTE, type: 'info' });

  d.app.fetchIntegrations = async () => false;
  d.respond.value = () => ok({ success: true, queued: 2, alreadyQueued: 0, maintenance: hold });
  await d.app.resyncIntegration('r1');
  assert.deepEqual(d.notices.pop(), { text: 'Resync queued: 2 linked records. ' + NOTE, type: 'info' });

  d.respond.value = () => ok({ requeued: 1, skipped: 0, maintenance: hold });
  await d.app.retryFailedJobs('j1');
  assert.deepEqual(d.notices.pop(), { text: 'Requeued 1, skipped 0 (already pending). ' + NOTE, type: 'info' });
});

test('a push, a pair resync and the initial sync of a manual link that wait are not tracked', async () => {
  const d = dashboard();
  d.app.fetchLinks = async () => true;
  d.app.trackLinkJob = async () => { throw new Error('a held job is not tracked'); };
  d.app.integrations = [fullRule('r1', { conflictResolution: 'LAST_WINS' })];
  const link = { id: 'l1', integrationId: 'r1', jiraIssueKey: 'SD-1', freshTicketId: 5, state: 'ACTIVE', pending: [] };
  const queued = { busy: false, tone: 'pending', text: 'Queued. ' + NOTE };

  d.respond.value = () => ok({ success: true, jobId: 'j', maintenance: hold });
  await d.app.pushLink(link, 'jira');
  assert.deepEqual(plain(d.app.linkPushes.l1), queued);

  d.app.linkPushes = {};
  await d.app.resyncPair(link);
  assert.deepEqual(plain(d.app.linkPushes.l1), queued);

  Object.assign(d.app.linkForm, { integrationId: 'r1', jiraKey: 'SD-1', freshTicketId: '5', initialDirection: 'JIRA_TO_FRESH' });
  d.respond.value = () => ok({ link: { id: 'l2', jiraIssueKey: 'SD-1', freshTicketId: 5 }, jobId: 'j', maintenance: hold }, 201);
  await d.app.submitLinkForm();
  assert.deepEqual(plain(d.app.linkPushes.l2), queued);
});

test('resolving and rejecting an uncertain creation say that the queued sync waits', async () => {
  const d = dashboard();
  const intent = { marker: 'm', integrationId: 'r1', direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', createdAt: '', failedJobs: 0, ruleEnabled: true, ruleDirection: 'BIDIRECTIONAL' };
  d.respond.value = () => ok({ success: true, queued: true, maintenance: hold });
  d.app.inboxResolve = { m: { target: '5', busy: false, error: '' } };
  await d.app.resolveInboxIntent(intent);
  assert.deepEqual(d.notices.pop(), { text: 'Resolved: the queued sync links the pair. ' + NOTE, type: 'info' });
  await d.app.rejectInboxIntent(intent);
  assert.deepEqual(d.notices.pop(), { text: 'Rejected: the queued sync creates the record again. ' + NOTE, type: 'info' });
});

test('the list is loaded again beside the health refresh only while Settings is open with Auto-refresh on', () => {
  const { app } = dashboard();
  const calls: string[] = [];
  app.fetchMaintenanceWindows = async () => { calls.push(app.tab + ':' + app.autoRefresh); };
  app.refreshPage = () => {};
  for (const [tab, auto] of [['settings', true], ['settings', false], ['queue', true]] as const) {
    Object.assign(app, { tab, autoRefresh: auto, healthTick: 3 });
    app.pollTick();
    app.pollTick();
  }
  assert.deepEqual(calls, ['settings:true']);
});

test('markup: a strip per window in effect, the card after the pause card, labelled fields and no connection matching', () => {
  const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
  assert.match(main, /<template x-for="item in maintenanceWindowsInEffect" :key="item\.id">\s*<div role="status" class="[^"]*border-amber-500\/30 bg-amber-500\/10/);
  assert.ok(main.indexOf('<!-- Maintenance pause -->') < main.indexOf('<!-- Maintenance windows -->'));
  assert.ok(main.indexOf('<!-- Maintenance windows -->') < main.indexOf('<!-- Automatic polling status -->'));
  for (const id of ['connection', 'start', 'end', 'timezone', 'resume', 'reason']) {
    assert.ok(html.includes(`<label for="maintenance-window-${id}"`), id);
    assert.ok(html.includes(`id="maintenance-window-${id}"`), id);
  }
  assert.ok(html.includes('No maintenance window is planned.'));
  assert.ok(!/x-for="window /.test(html), 'window is the browser global');
});
