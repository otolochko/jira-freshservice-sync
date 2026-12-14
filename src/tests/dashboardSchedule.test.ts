import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The operating schedule card of the rule editor and the schedule summary of the rule list (JFSHD-112): time zone,
// weekday toggles, holidays and the live preview, which calls the server's own isWithinSchedule (scheduleHelper.ts).

function metadata(url: string): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } }] };
  }
  return { success: true };
}

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  const requests: Array<{ method: string; url: string; body?: any }> = [];
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    return { ok: true, status: 200, json: async () => metadata(url) };
  };
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => { notices.push({ text, type }); };
  app.askConfirm = async () => true;
  app.$refs = {};
  return { app, requests, notices };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A rule as GET /api/integrations returns it, saved before JFSHD-112 (no time zone, days or holidays). */
const savedRule = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: false, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [], fieldMappings: [],
  workingHoursFrom: '08:00', workingHoursTo: '18:00', ...extra,
});

const saveBody = async (app: any, requests: Array<{ method: string; url: string; body?: any }>) => {
  await app.saveWizardIntegration();
  await flush();
  return requests.filter(r => r.method === 'POST' && r.url === '/api/integrations').map(r => r.body);
};

test('a new rule starts on every day in UTC; the weekday toggles set workingDays and derive workingOnWeekends', async () => {
  const { app, requests } = dashboard();
  app.openWizardNew();
  assert.equal(app.wizardForm.scheduleTimezone, '');
  assert.deepEqual(plain(app.wizardForm.workingDays), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(plain(app.wizardForm.holidayDates), []);
  assert.deepEqual(plain(app.scheduleWeekdays.map((d: any) => d.short)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

  app.toggleWorkingDay(6);
  app.toggleWorkingDay(0);
  assert.equal(app.isWorkingDay(6), false);
  assert.equal(app.isWorkingDay(1), true);
  let payload = app.wizardPayload();
  assert.equal(payload.workingDays, null, 'Monday–Friday is what workingOnWeekends: false gives, so no list is stored');
  assert.equal(payload.workingOnWeekends, false);
  assert.equal(payload.scheduleTimezone, null, 'empty is UTC: null removes a stored zone');
  assert.deepEqual(plain(payload.holidayDates), []);

  // A Sunday–Thursday week still runs on a weekend day.
  app.toggleWorkingDay(5);
  app.toggleWorkingDay(0);
  payload = app.wizardPayload();
  assert.deepEqual(plain(payload.workingDays), [0, 1, 2, 3, 4]);
  assert.equal(payload.workingOnWeekends, true);

  // The last working day cannot be switched off.
  for (const d of [0, 1, 2, 3]) app.toggleWorkingDay(d);
  assert.deepEqual(plain(app.wizardForm.workingDays), [4]);
  app.toggleWorkingDay(4);
  assert.deepEqual(plain(app.wizardForm.workingDays), [4]);

  app.wizardForm.jiraProjectKey = 'SD';
  app.wizardForm.enabled = false;
  const [body] = await saveBody(app, requests);
  assert.deepEqual(body.workingDays, [4]);
  assert.equal(body.workingOnWeekends, false);
});

test('an old rule opens with the days workingOnWeekends gives it and is not a change', () => {
  const { app } = dashboard();
  app.openWizardEdit(savedRule({ workingOnWeekends: false }));
  assert.deepEqual(plain(app.wizardForm.workingDays), [1, 2, 3, 4, 5], 'workingOnWeekends: false is Monday–Friday');
  assert.equal(app.isWorkingDay(0), false);
  assert.equal(app.isWorkingDay(6), false);
  assert.equal(app.wizardForm.scheduleTimezone, '');
  assert.equal(app.isWizardDirty(), false);
  const payload = app.wizardPayload();
  assert.equal(payload.workingOnWeekends, false);
  assert.equal(payload.workingDays, null, 'unchanged default days store no list');

  app.openWizardEdit(savedRule());
  assert.deepEqual(plain(app.wizardForm.workingDays), [0, 1, 2, 3, 4, 5, 6], 'no flag: every day');
  app.openWizardEdit(savedRule({ workingOnWeekends: true, workingDays: [0, 1, 2, 3, 4], scheduleTimezone: 'Asia/Jerusalem', holidayDates: ['2026-12-25', '2026-10-02'] }));
  assert.deepEqual(plain(app.wizardForm.workingDays), [0, 1, 2, 3, 4]);
  assert.equal(app.wizardForm.scheduleTimezone, 'Asia/Jerusalem');
  assert.deepEqual(plain(app.wizardForm.holidayDates), ['2026-10-02', '2026-12-25']);
  assert.equal(app.isWizardDirty(), false);
});

test('the schedule settings count as General changes, reach Duplicate and the draft preview', async () => {
  const { app, requests } = dashboard();
  const asked: any[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(plain(request)); return false; };
  app.openWizardEdit(savedRule({ scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 2, 3, 4, 5], holidayDates: ['2026-12-25'] }));
  app.wizardForm.scheduleTimezone = 'Europe/Berlin';
  assert.equal(app.isWizardDirty(), true);
  await app.requestCloseWizard();
  assert.deepEqual(asked[0].details, ['Changed: General & direction']);
  app.wizardForm.scheduleTimezone = 'Europe/Kyiv';
  app.removeHolidayDate('2026-12-25');
  assert.equal(app.isWizardDirty(), true, 'removing a holiday is a change');

  app.openWizardDuplicate(savedRule({ scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 2, 3, 4, 5], holidayDates: ['2026-12-25'] }));
  assert.equal(app.isWizardDirty(), false);
  const [copy] = await saveBody(app, requests);
  assert.equal(copy.id, undefined);
  assert.equal(copy.scheduleTimezone, 'Europe/Kyiv');
  assert.equal(copy.workingDays, null);
  assert.equal(copy.workingOnWeekends, false);
  assert.deepEqual(copy.holidayDates, ['2026-12-25']);

  app.openWizardEdit(savedRule({ scheduleTimezone: 'Europe/Kyiv', holidayDates: ['2026-12-25'] }));
  app.openDraftPreview();
  assert.equal(app.previewDraft.scheduleTimezone, 'Europe/Kyiv');
  assert.deepEqual(plain(app.previewDraft.holidayDates), ['2026-12-25']);
});

test('a time zone that is not an IANA name shows an error and blocks the save and the draft preview', async () => {
  const { app, requests, notices } = dashboard();
  app.openWizardEdit(savedRule());
  for (const zone of ['', '  ', 'UTC', 'Europe/Kyiv', 'America/New_York', ' Asia/Tokyo ']) {
    app.wizardForm.scheduleTimezone = zone;
    assert.equal(app.scheduleTimeZoneError, '', JSON.stringify(zone));
  }
  for (const zone of ['Mars/Olympus', '+02:00', 'GMT+2 ', 'Europe/', 'kyiv']) {
    app.wizardForm.scheduleTimezone = zone;
    assert.match(app.scheduleTimeZoneError, /is not a time zone: use an IANA name/, JSON.stringify(zone));
    assert.equal(app.schedulePreview, null, 'no preview for a zone the server would refuse');
    assert.deepEqual(plain(app.schedulePreviewShown), { now: '', active: false, status: '', reason: '', nextShown: '' }, 'the hidden card binds blank lines');
  }

  app.wizardForm.scheduleTimezone = 'Mars/Olympus';
  app.wizardTab = 'fields';
  assert.deepEqual(await saveBody(app, requests), []);
  assert.equal(app.wizardTab, 'general');
  assert.match(notices.pop()!.text, /"Mars\/Olympus" is not a time zone/);
  app.wizardTab = 'fields';
  app.openDraftPreview();
  assert.equal(app.previewModalOpen, false);
  assert.equal(app.wizardTab, 'general');

  app.wizardForm.scheduleTimezone = ' Europe/Kyiv ';
  const [body] = await saveBody(app, requests);
  assert.equal(body.scheduleTimezone, 'Europe/Kyiv', 'sent trimmed');
  app.openWizardEdit(savedRule({ scheduleTimezone: 'Europe/Kyiv' }));
  app.wizardForm.scheduleTimezone = '';
  const cleared = (await saveBody(app, requests)).at(-1);
  assert.equal(cleared.scheduleTimezone, null, 'cleared: null removes the stored zone (UTC)');

  // A 400 that names a schedule setting opens the General stage.
  for (const path of ['scheduleTimezone', 'workingDays', 'holidayDates.0']) {
    app.wizardTab = 'fields';
    app.wizardRequestError({ error: 'Invalid request body', details: { fields: { [path]: ['Invalid'] } } }, 'x');
    assert.equal(app.wizardTab, 'general', path);
  }
});

test('holidays are added from the date input sorted and without duplicates, removed one by one, capped at 366', () => {
  const { app, notices } = dashboard();
  app.openWizardNew();
  for (const date of ['2026-12-25', '2026-01-01', '2026-12-25', ' 2026-05-09 ']) {
    app.holidayDateInput = date;
    app.addHolidayDate();
  }
  assert.deepEqual(plain(app.wizardForm.holidayDates), ['2026-01-01', '2026-05-09', '2026-12-25']);
  assert.equal(app.holidayDateInput, '', 'the input is cleared after an add');
  assert.equal(notices.length, 0);

  for (const invalid of ['', '2026-02-30', '25.12.2026']) {
    app.holidayDateInput = invalid;
    app.addHolidayDate();
    assert.equal(notices.pop()?.type, 'error', invalid);
  }
  assert.equal(app.wizardForm.holidayDates.length, 3);

  app.removeHolidayDate('2026-05-09');
  assert.deepEqual(plain(app.wizardForm.holidayDates), ['2026-01-01', '2026-12-25']);
  assert.deepEqual(plain(app.wizardPayload().holidayDates), ['2026-01-01', '2026-12-25']);
  app.removeHolidayDate('2026-01-01');
  app.removeHolidayDate('2026-12-25');
  assert.deepEqual(plain(app.wizardPayload().holidayDates), [], 'none left: [] removes the stored dates');

  const start = Date.UTC(2027, 0, 1);
  app.wizardForm.holidayDates = Array.from({ length: 366 }, (_, i) => new Date(start + i * 86400000).toISOString().slice(0, 10));
  app.holidayDateInput = '2026-12-31';
  app.addHolidayDate();
  assert.equal(app.wizardForm.holidayDates.length, 366);
  assert.match(notices.pop()!.text, /at most 366 holidays/);
  app.holidayDateInput = '2027-01-01';
  app.addHolidayDate();
  assert.equal(app.wizardForm.holidayDates.length, 366, 'a date already listed is no error at the cap');
});

test('the preview shows the wall clock in the rule zone and the status from isWithinSchedule for a fixed clock', () => {
  const { app } = dashboard();
  app.openWizardNew();
  Object.assign(app.wizardForm, { scheduleTimezone: 'Europe/Kyiv', workingHoursFrom: '09:00', workingHoursTo: '18:00', workingDays: [1, 2, 3, 4, 5] });

  // Sunday 2026-12-06 10:00 UTC is 12:00 in Kyiv (UTC+2 in winter).
  app.scheduleClock = Date.parse('2026-12-06T10:00:00Z');
  assert.deepEqual(plain(app.schedulePreview), {
    now: 'Sunday 2026-12-06 12:00 Europe/Kyiv', active: false, status: 'Paused until Monday 2026-12-07 09:00 Europe/Kyiv',
    reason: 'Weekend execution disabled', nextShown: new Date('2026-12-07T07:00:00Z').toLocaleString(),
  });
  // Monday–Friday is saved as workingDays: null, so the preview gives the reason the server will give once saved.
  const saved = { ...app.wizardForm, ...app.wizardPayload() };
  assert.equal(saved.workingDays, null);
  // A day list the flag cannot express keeps it and its own reason.
  app.wizardForm.workingDays = [1, 2, 3, 4];
  assert.equal(app.schedulePreview.reason, 'Not a working day (Sunday)');
  app.wizardForm.workingDays = [1, 2, 3, 4, 5];
  app.setTimeZone('utc');
  assert.equal(app.schedulePreview.nextShown, new Date('2026-12-07T07:00:00Z').toLocaleString(undefined, { timeZone: 'UTC' }) + ' UTC', 'follows the Local/UTC switch');

  app.scheduleClock = Date.parse('2026-12-07T08:00:00Z');
  assert.deepEqual(plain(app.schedulePreview), { now: 'Monday 2026-12-07 10:00 Europe/Kyiv', active: true, status: 'Active', reason: '', nextShown: '' });
  assert.deepEqual(plain(app.schedulePreviewShown), plain(app.schedulePreview), 'the card binds the preview while there is one');

  // A holiday on Monday moves the next window to Tuesday.
  app.wizardForm.holidayDates = ['2026-12-07'];
  assert.equal(app.schedulePreview.status, 'Paused until Tuesday 2026-12-08 09:00 Europe/Kyiv');
  assert.equal(app.schedulePreview.reason, 'Holiday 2026-12-07');

  // After hours on Friday: next Monday. The empty zone is UTC.
  app.wizardForm.holidayDates = [];
  app.wizardForm.scheduleTimezone = '';
  app.scheduleClock = Date.parse('2026-12-11T19:30:00Z');
  assert.equal(app.schedulePreview.now, 'Friday 2026-12-11 19:30 UTC');
  assert.equal(app.schedulePreview.status, 'Paused until Monday 2026-12-14 09:00 UTC');
  assert.equal(app.schedulePreview.reason, 'After working hours');

  // Spring forward in Kyiv (2027-03-28, 03:00 → 04:00): a 03:30 start that does not exist that day opens at 04:00.
  Object.assign(app.wizardForm, { scheduleTimezone: 'Europe/Kyiv', workingHoursFrom: '03:30', workingHoursTo: '05:00', workingDays: [0, 1, 2, 3, 4, 5, 6] });
  app.scheduleClock = Date.parse('2027-03-28T00:30:00Z');
  assert.equal(app.schedulePreview.now, 'Sunday 2027-03-28 02:30 Europe/Kyiv');
  assert.equal(app.schedulePreview.status, 'Paused until Sunday 2027-03-28 04:00 Europe/Kyiv');
  assert.equal(app.schedulePreview.reason, 'Before working hours');
});

test('the 4-second poll tick moves the preview clock only while the editor is open', () => {
  const { app } = dashboard();
  app.scheduleClock = 0;
  app.wizardOpen = false;
  app.pollTick();
  assert.equal(app.scheduleClock, 0);
  app.wizardOpen = true;
  app.pollTick();
  assert.ok(app.scheduleClock > 0);
});

test('the rule list summary: hours with the zone, days unless all seven, holidays', () => {
  const { app } = dashboard();
  const summary = (item: Record<string, unknown>) => app.scheduleSummary(item);
  assert.equal(summary({}), '', 'no restriction');
  assert.equal(summary({ workingOnWeekends: true }), '');
  assert.equal(summary({ workingHoursFrom: '08:00' }), '', 'one end alone is ignored by the server');
  assert.equal(summary({ workingHoursFrom: '08:00', workingHoursTo: '18:00' }), '08:00-18:00 UTC');
  assert.equal(summary({ workingHoursFrom: '08:00', workingHoursTo: '18:00', workingOnWeekends: false }), '08:00-18:00 UTC · Mon–Fri');
  assert.equal(summary({ workingOnWeekends: false }), 'Mon–Fri');
  assert.equal(summary({ workingHoursFrom: '09:00', workingHoursTo: '18:00', scheduleTimezone: 'Europe/Kyiv', workingDays: [1, 2, 3, 4, 5], holidayDates: ['2026-12-25', '2027-01-01'] }),
    '09:00-18:00 Europe/Kyiv · Mon–Fri · +2 holidays');
  assert.equal(summary({ workingDays: [0, 1, 2, 3, 4], scheduleTimezone: 'Asia/Jerusalem' }), 'Sun–Thu · Asia/Jerusalem', 'a run across the week end; the zone of the days');
  assert.equal(summary({ workingDays: [0, 1, 2] }), 'Sun–Tue');
  assert.equal(summary({ workingDays: [1, 3, 5] }), 'Mon,Wed,Fri');
  assert.equal(summary({ workingDays: [6, 0] }), 'Sat,Sun');
  assert.equal(summary({ workingDays: [0, 1, 2, 3, 4, 5, 6], holidayDates: ['2026-12-25'] }), '+1 holiday');
  assert.equal(summary({ workingDays: [1, 2, 4, 5, 6] }), 'Mon,Tue,Thu–Sat');
});

/** Every element of the dashboard markup with its attributes. */
function elements() {
  const found: Array<{ name: string; attrs: Record<string, string> }> = [];
  const parser = new Parser({ onopentag(name, attrs) { found.push({ name, attrs }); } }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  return found;
}

test('the schedule card markup: a labelled zone input with suggestions, pressed weekday buttons, a date input and the preview', () => {
  const all = elements();
  assert.ok(!html.includes('Operating schedule (UTC)') && !html.includes('Run on weekends') && !html.includes('Working hours from (UTC)'));
  assert.ok(!html.includes('x-model="wizardForm.workingOnWeekends"'), 'the weekday toggles replace the weekend checkbox');

  const zone = all.find(el => el.attrs.id === 'wizard-schedule-timezone')!;
  assert.equal(zone.attrs['x-model'], 'wizardForm.scheduleTimezone');
  assert.equal(zone.attrs.list, 'wizard-time-zones');
  assert.equal(zone.attrs[':aria-invalid'], "scheduleTimeZoneError ? 'true' : 'false'");
  assert.ok(all.some(el => el.name === 'label' && el.attrs.for === 'wizard-schedule-timezone'));
  assert.equal(html.split('<datalist id="wizard-time-zones">').length, 2);
  const help = all.find(el => el.attrs.id === zone.attrs['aria-describedby'])!;
  assert.match(help.attrs['x-text'], /^scheduleTimeZoneError \|\|/);

  const day = all.find(el => el.attrs['@click'] === 'toggleWorkingDay(d.day)')!;
  assert.equal(day.name, 'button');
  assert.equal(day.attrs.type, 'button');
  assert.equal(day.attrs[':aria-pressed'], "isWorkingDay(d.day) ? 'true' : 'false'");
  assert.equal(day.attrs[':aria-label'], 'd.label');
  assert.ok(all.some(el => el.attrs.role === 'group' && el.attrs['aria-labelledby'] === 'wizard-working-days-label'));

  const date = all.find(el => el.attrs.id === 'wizard-holiday-date')!;
  assert.equal(date.attrs.type, 'date');
  assert.equal(date.attrs['x-model'], 'holidayDateInput');
  assert.ok(all.some(el => el.attrs['@click'] === 'addHolidayDate()'));
  const remove = all.find(el => el.attrs['@click'] === 'removeHolidayDate(date)')!;
  assert.equal(remove.attrs[':aria-label'], "'Remove holiday ' + date");

  for (const id of ['wizard-working-hours-from', 'wizard-working-hours-to']) {
    assert.ok(all.some(el => el.name === 'label' && el.attrs.for === id), id);
  }
  assert.ok(all.some(el => el.attrs['x-show'] === 'schedulePreview'), 'the card is shown only while there is a preview');
  assert.ok(all.some(el => el.attrs['x-text'] === 'schedulePreviewShown.status'));
  assert.ok(all.some(el => el.attrs['x-text'] === 'schedulePreviewShown.now'));
});
