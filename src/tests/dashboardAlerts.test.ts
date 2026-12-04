import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

function dashboard() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => 'alerts', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const messages: string[] = [];
  app.notify = (message: string) => messages.push(message);
  app.$refs = { notificationName: { focus: () => {} } };
  app.$nextTick = (callback: () => void) => callback();
  return { app, context, messages };
}

function response(data: unknown, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => data };
}

test('Alerts and Settings have distinct page containers and sidebar/mobile navigation', () => {
  const stack: string[] = [];
  const pages: Record<string, string> = {};
  const navigation = { alerts: 0, settings: 0 };
  const parser = new Parser({
    onopentag(name, attrs) {
      const page = attrs['x-show']?.match(/^tab === '(alerts|settings)'$/)?.[1];
      stack.push(page || stack.at(-1) || '');
      if (name === 'button') {
        if (attrs['@click'] === "tab = 'alerts'") navigation.alerts++;
        if (attrs['@click'] === "tab = 'settings'") navigation.settings++;
      }
    },
    ontext(text) {
      const page = stack.at(-1);
      if (page) pages[page] = (pages[page] || '') + text;
    },
    onclosetag() { stack.pop(); },
  });
  parser.write(html);
  parser.end();
  // The mobile bar has literal buttons; the desktop sidebar renders its items from `navItems`.
  assert.equal(navigation.alerts, 1);
  assert.equal(navigation.settings, 1);
  const { app } = dashboard();
  const navLabels = Object.fromEntries(app.navItems.map((item: { id: string; label: string }) => [item.id, item.label]));
  assert.equal(navLabels.alerts, 'Alerts');
  assert.equal(navLabels.settings, 'Settings');
  assert.match(pages.alerts, /Failure alerts/);
  assert.match(pages.alerts, /Discord \(Incoming Webhook\)/);
  assert.doesNotMatch(pages.alerts, /Atlassian Jira Connection/);
  // Provider credentials moved from Settings to the Connections page.
  assert.equal(navLabels.connections, 'Connections');
  assert.doesNotMatch(pages.settings, /Atlassian Jira/);
  assert.match(pages.settings, /Scheduled sync/);
  assert.doesNotMatch(pages.settings, /Failure alerts/);
});

test('the Alerts page is restored from saved navigation', async () => {
  const { app } = dashboard();
  app.$watch = () => {};
  for (const name of ['fetchStats', 'fetchConnections', 'fetchNotificationSettings', 'fetchIntegrations', 'fetchLogs', 'fetchMigrationTasks', 'fetchPollingStatus']) {
    app[name] = async () => {};
  }
  await app.init();
  assert.equal(app.tab, 'alerts');
});

const record = { id: 'one', name: 'Operations', enabled: true, channel: 'DISCORD', webhookUrl: '', webhookConfigured: true, webhookUrlMasked: 'https://discord.com/***', notifyOnFailure: true, notifyOnPermanentFailOnly: false };

test('loads all saved destinations and reports load errors', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => response({ notifications: [record, { ...record, id: 'two', name: 'Support' }] });
  assert.equal(await app.fetchNotificationSettings(), true);
  assert.equal(app.notificationRecords.length, 2);
  context.apiRequest = async () => response({}, false);
  assert.equal(await app.fetchNotificationSettings(), false);
  assert.match(app.notificationLoadError, /Failed to load/);
});

test('creates a destination with false severity and reloads the list', async () => {
  const { app, context } = dashboard();
  app.addNotification();
  Object.assign(app.notificationForm, { name: 'Operations', channel: 'DISCORD', webhookUrl: 'https://discord.com/api/webhooks/a/b', notifyOnPermanentFailOnly: false });
  assert.match(app.notificationWebhookHint, /Channel Settings/);
  const calls: Array<{ url: string; options?: { method?: string; body?: string } }> = [];
  context.apiRequest = async (url: string, options?: { method?: string; body?: string }) => {
    calls.push({ url, options });
    return options ? response(record) : response({ notifications: [record] });
  };
  await app.saveNotificationSettings();
  assert.equal(calls[0].url, '/api/notifications');
  assert.equal(calls[0].options!.method, 'POST');
  const payload = JSON.parse(calls[0].options!.body!);
  assert.equal(payload.notifyOnPermanentFailOnly, false);
  assert.equal('webhookUrlMasked' in payload, false);
  assert.equal(app.notificationRecords.length, 1);
  assert.equal(app.notificationEditorOpen, false);
});

test('editing sends a blank webhook and tests only saved records', async () => {
  const { app, context } = dashboard();
  app.editNotification(record);
  assert.equal(app.notificationForm.webhookUrl, '');
  app.notificationForm.name = 'New name';
  const calls: Array<{ url: string; options?: { method?: string; body?: string } }> = [];
  context.apiRequest = async (url: string, options?: { method?: string; body?: string }) => {
    calls.push({ url, options });
    return options ? response({ success: true }) : response({ notifications: [record] });
  };
  await app.testNotification(record);
  assert.equal(calls.length, 0);
  await app.saveNotificationSettings();
  assert.equal(calls[0].url, '/api/notifications/one');
  assert.equal(calls[0].options!.method, 'PUT');
  assert.equal(JSON.parse(calls[0].options!.body!).webhookUrl, '');
  await app.testNotification(record);
  assert.equal(calls.at(-1)!.url, '/api/notifications/one/test');
});

test('deletion confirms the name and refreshes the collection', async () => {
  const { app, context } = dashboard();
  let question = '';
  app.askConfirm = async (request: { message: string }) => { question = request.message; return true; };
  const calls: string[] = [];
  context.apiRequest = async (url: string, options?: { method?: string }) => { calls.push(url); return options ? response({ success: true }) : response({ notifications: [] }); };
  await app.deleteNotification(record);
  assert.match(question, /Operations/);
  assert.deepEqual(calls, ['/api/notifications/one', '/api/notifications']);
  assert.equal(app.notificationRecords.length, 0);
});

test('save errors keep the editor open and identify fields without exposing secrets', async () => {
  const { app, context, messages } = dashboard();
  app.addNotification();
  context.apiRequest = async () => response({ details: { fieldErrors: { name: ['secret-token'], webhookUrl: ['secret-token'] } } }, false);
  await app.saveNotificationSettings();
  assert.match(messages[0], /name/);
  assert.match(messages[0], /webhook URL/);
  assert.doesNotMatch(messages[0], /secret-token/);
  assert.equal(app.notificationEditorOpen, true);
  assert.equal(app.notificationSaving, false);
});

test('create reports the required webhook error', async () => {
  const { app, context, messages } = dashboard();
  app.addNotification();
  context.apiRequest = async () => response({ error: 'Webhook URL is required' }, false);
  await app.saveNotificationSettings();
  assert.equal(messages[0], 'Webhook URL is required');
  assert.equal(app.notificationEditorOpen, true);
});

// --- Saved destinations that cannot be read (JFSHD-142) ------------------------

const UNREADABLE = 'Alert destinations cannot be read, so no failure alert is sent: their stored configuration is not valid; discard them on the Alerts tab, or restore the database from a backup';

test('an unreadable answer shows its fixed reason, and a readable one clears it (JFSHD-142)', async () => {
  const { app, context } = dashboard();
  assert.equal(app.notificationsUnreadable, '');
  context.apiRequest = async () => response({ notifications: [], unreadable: true, error: UNREADABLE });
  assert.equal(await app.fetchNotificationSettings(), true);
  assert.equal(app.notificationsUnreadable, UNREADABLE);
  assert.deepEqual(plain(app.notificationRecords), []);
  assert.equal(app.notificationLoadError, '');

  context.apiRequest = async () => response({ notifications: [], unreadable: true });
  await app.fetchNotificationSettings();
  assert.equal(app.notificationsUnreadable, 'Alert destinations cannot be read', 'a missing reason falls back to a fixed text');

  context.apiRequest = async () => response({ notifications: [record] });
  assert.equal(await app.fetchNotificationSettings(), true);
  assert.equal(app.notificationsUnreadable, '');
  assert.equal(app.notificationRecords.length, 1);
});

test('Add alert does nothing while the saved destinations cannot be read (JFSHD-142)', () => {
  const { app } = dashboard();
  app.notificationsUnreadable = UNREADABLE;
  app.addNotification();
  assert.equal(app.notificationEditorOpen, false);
  app.notificationsUnreadable = '';
  app.addNotification();
  assert.equal(app.notificationEditorOpen, true);
});

/** A dashboard whose saved destinations cannot be read; records the questions, requests and toasts with their type. */
function unreadableDashboard(discard: { data: unknown; ok: boolean; status?: number }, answer: boolean, list: { data: unknown; ok: boolean } = { data: { notifications: [] }, ok: true }) {
  const d = dashboard();
  d.app.notificationsUnreadable = UNREADABLE;
  const health = { fetches: 0 };
  d.app.fetchHealth = async () => { health.fetches++; };
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(plain(request)); return answer; };
  const toasts: Array<[string, string]> = [];
  d.app.notify = (message: string, type = 'success') => { toasts.push([message, type]); };
  const calls: Array<[string, string]> = [];
  d.context.apiRequest = async (url: string, options?: { method?: string }) => {
    calls.push([options?.method || 'GET', url]);
    const reply: { data: unknown; ok: boolean; status?: number } = url === '/api/notifications/discard' ? discard : list;
    return response(reply.data, reply.ok, reply.status);
  };
  return { ...d, asked, toasts, calls, health };
}

test('declining the discard sends nothing and keeps the reason (JFSHD-142)', async () => {
  const { app, asked, calls, toasts } = unreadableDashboard({ data: { success: true }, ok: true }, false);
  await app.discardNotifications();
  assert.deepEqual(asked, [{
    title: 'Discard alert destinations',
    message: 'Discard the saved alert destinations that cannot be read?',
    details: [
      'Their webhook URLs and API keys are lost; add the destinations again afterwards',
      'If the service only lacks the SETTINGS_ENCRYPTION_KEY they were saved with, start it with that key instead',
    ],
    confirmLabel: 'Discard destinations',
    tone: 'danger',
  }]);
  assert.deepEqual(calls, []);
  assert.deepEqual(toasts, []);
  assert.equal(app.notificationsUnreadable, UNREADABLE);
});

test('a confirmed discard posts it, reloads the list and lets alerts be added again (JFSHD-142)', async () => {
  const { app, asked, calls, toasts, health } = unreadableDashboard({ data: { success: true }, ok: true }, true);
  await app.discardNotifications();
  assert.equal(asked.length, 1);
  assert.deepEqual(calls, [['POST', '/api/notifications/discard'], ['GET', '/api/notifications']]);
  // The health problem and the Inbox badge drop at once, not at the next health tick.
  assert.equal(health.fetches, 1);
  assert.deepEqual(toasts, [['Alert destinations discarded. Add them again.', 'success']]);
  assert.equal(app.notificationsUnreadable, '');
  assert.equal(app.notificationDeleting, false);
  assert.equal(app.notificationBusy, false);
  app.addNotification();
  assert.equal(app.notificationEditorOpen, true);
});

test('a refused discard shows the server error and keeps the reason (JFSHD-142)', async () => {
  const { app, calls, toasts, health } = unreadableDashboard({ data: { error: 'Failed to discard' }, ok: false, status: 500 }, true);
  await app.discardNotifications();
  assert.deepEqual(calls, [['POST', '/api/notifications/discard']]);
  assert.deepEqual(toasts, [['Failed to discard', 'error']]);
  assert.equal(app.notificationsUnreadable, UNREADABLE);
  assert.equal(app.notificationDeleting, false);
  assert.equal(health.fetches, 0);

  // A 409: they can be read by now (the service was restarted with the key), so the list is reloaded and the reason goes.
  const readable = unreadableDashboard({ data: { error: 'Alert destinations can be read; delete them one at a time' }, ok: false, status: 409 }, true);
  await readable.app.discardNotifications();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(readable.calls, [['POST', '/api/notifications/discard'], ['GET', '/api/notifications']]);
  assert.deepEqual(readable.toasts, [['Alert destinations can be read; delete them one at a time', 'error']]);
  assert.equal(readable.app.notificationsUnreadable, '');

  // A discard that worked but whose list reload failed says so.
  const reload = unreadableDashboard({ data: { success: true }, ok: true }, true, { data: {}, ok: false });
  await reload.app.discardNotifications();
  assert.deepEqual(reload.calls, [['POST', '/api/notifications/discard'], ['GET', '/api/notifications']]);
  assert.deepEqual(reload.toasts, [['Alert destinations discarded, but could not reload the list. Retry loading.', 'error']]);
});

test('markup: unreadable destinations show the reason with a discard, disable Add alert and hide the empty state (JFSHD-142)', () => {
  const start = html.indexOf('<h2 class="text-base font-semibold text-fg">Failure alerts</h2>');
  assert.ok(start > 0);
  const header = html.slice(html.lastIndexOf('<div class="flex flex-wrap items-center justify-between gap-4">', start), html.indexOf('<div class="space-y-3">', start));
  assert.equal(header.includes('x-html'), false);
  assert.match(header, /<div x-show="notificationsUnreadable" x-cloak role="alert"/);
  const { app, context } = dashboard();
  context.app = app;
  /** The visible texts and buttons of the Alerts header for the current state. */
  const render = () => {
    const texts: string[] = [];
    const buttons: Array<{ text: string; click: string; disabled: boolean }> = [];
    const stack: Array<{ shown: boolean; ownText: boolean; button: { text: string; click: string; disabled: boolean } | null }> = [];
    const run = (expression: string) => vm.runInContext(`with (app) { (${expression}) }`, context);
    const parser = new Parser({
      onopentag(name, attrs) {
        const parent = stack.at(-1) ?? { shown: true, ownText: false, button: null };
        const shown = parent.shown && (attrs['x-show'] === undefined || Boolean(run(attrs['x-show'])));
        let button = parent.button;
        if (shown && name === 'button') {
          button = { text: '', click: attrs['@click'], disabled: attrs[':disabled'] === undefined ? false : Boolean(run(attrs[':disabled'])) };
          buttons.push(button);
        }
        if (shown && attrs['x-text'] !== undefined) texts.push(String(run(attrs['x-text'])).trim());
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
    parser.write(header);
    parser.end();
    return { texts, buttons };
  };

  app.notificationsUnreadable = UNREADABLE;
  const unreadable = render();
  assert.deepEqual(unreadable.buttons, [
    { text: 'Add alert', click: 'addNotification()', disabled: true },
    { text: 'Discard saved destinations', click: 'discardNotifications()', disabled: false },
  ]);
  assert.ok(unreadable.texts.includes(UNREADABLE));
  assert.equal(unreadable.texts.includes('No alerts configured yet'), false);

  app.notificationDeleting = true;
  assert.deepEqual(render().buttons.map(b => b.disabled), [true, true], 'both wait while a discard runs');
  app.notificationDeleting = false;

  app.notificationsUnreadable = '';
  const readable = render();
  assert.deepEqual(readable.buttons, [{ text: 'Add alert', click: 'addNotification()', disabled: false }]);
  assert.equal(readable.texts.includes(UNREADABLE), false);
  assert.ok(readable.texts.includes('No alerts configured yet'));
});

test('a save refused with 409 shows the server reason; other failures keep the generic text (JFSHD-142)', async () => {
  for (const [status, error, shown] of [
    [409, UNREADABLE, UNREADABLE],
    [500, 'Internal server error', 'Failed to save notification'],
  ] as const) {
    const { app, context } = dashboard();
    const toasts: Array<[string, string]> = [];
    app.notify = (message: string, type = 'success') => { toasts.push([message, type]); };
    context.apiRequest = async () => response({ error }, false, status);
    Object.assign(app.notificationForm, { name: 'Ops', enabled: true, channel: 'SLACK', webhookUrl: 'https://hooks.example/x' });
    await app.saveNotificationSettings();
    assert.deepEqual(toasts, [[shown, 'error']], String(status));
  }
});

// --- Opsgenie and Teams Workflows (JFSHD-113) ---------------------------------

const opsgenie = { id: 'og', name: 'On-call', enabled: true, channel: 'OPSGENIE', webhookUrl: '', webhookConfigured: false, webhookUrlMasked: '', apiKeyConfigured: true, apiKeyMasked: '…a1b2', opsgenieRegion: 'EU', notifyOnFailure: true, notifyOnPermanentFailOnly: true };

test('an Opsgenie destination is saved with its key and region and no webhook URL', async () => {
  const { app, context } = dashboard();
  app.addNotification();
  Object.assign(app.notificationForm, { name: 'On-call', channel: 'OPSGENIE', webhookUrl: 'https://leak.example/x', apiKey: 'abc-123', opsgenieRegion: 'JSM' });
  const calls: Array<{ url: string; options?: { method?: string; body?: string } }> = [];
  context.apiRequest = async (url: string, options?: { method?: string; body?: string }) => {
    calls.push({ url, options });
    return options ? response(opsgenie) : response({ notifications: [opsgenie] });
  };
  await app.saveNotificationSettings();
  const payload = JSON.parse(calls[0].options!.body!);
  assert.equal(payload.webhookUrl, '');
  assert.equal(payload.apiKey, 'abc-123');
  assert.equal(payload.opsgenieRegion, 'JSM');
  assert.equal('apiKeyMasked' in payload, false);
});

test('editing an Opsgenie record sends a blank key to keep it, and other channels send no key', async () => {
  const { app, context } = dashboard();
  app.editNotification(opsgenie);
  assert.equal(app.notificationForm.apiKey, '');
  assert.equal(app.notificationForm.apiKeyMasked, '…a1b2');
  assert.equal(app.notificationForm.opsgenieRegion, 'EU');
  const bodies: Array<Record<string, unknown>> = [];
  context.apiRequest = async (_url: string, options?: { body?: string }) => {
    if (options?.body) bodies.push(JSON.parse(options.body));
    return options ? response({}) : response({ notifications: [opsgenie] });
  };
  await app.saveNotificationSettings();
  assert.equal(bodies[0].apiKey, '');
  assert.equal(bodies[0].opsgenieRegion, 'EU');
  app.editNotification(record);
  await app.saveNotificationSettings();
  assert.equal('apiKey' in bodies[1], false);
  assert.equal('opsgenieRegion' in bodies[1], false);
});

test('Opsgenie key errors are shown and the Opsgenie test is allowed with a saved key only', async () => {
  const { app, context, messages } = dashboard();
  app.addNotification();
  app.notificationForm.channel = 'OPSGENIE';
  context.apiRequest = async () => response({ error: 'Opsgenie API key is required' }, false);
  await app.saveNotificationSettings();
  assert.equal(messages[0], 'Opsgenie API key is required');
  context.apiRequest = async () => response({ details: { fieldErrors: { apiKey: ['x'], opsgenieRegion: ['x'] } } }, false);
  await app.saveNotificationSettings();
  assert.match(messages[1], /Opsgenie API integration/);
  assert.match(messages[1], /Opsgenie region/);

  const calls: string[] = [];
  context.apiRequest = async (url: string) => { calls.push(url); return response({ success: true }); };
  await app.testNotification({ ...opsgenie, apiKeyConfigured: false });
  assert.deepEqual(calls, []);
  await app.testNotification(opsgenie);
  assert.deepEqual(calls, ['/api/notifications/og/test']);
  assert.equal(messages.at(-1), 'Test alert sent to Opsgenie. Close it there after checking.');
});

test('labels and hints cover Teams Workflows, the deprecated connector and Opsgenie regions', () => {
  const { app } = dashboard();
  assert.equal(app.notificationChannelLabel('TEAMS_WORKFLOW'), 'Microsoft Teams (Workflows)');
  assert.match(app.notificationChannelLabel('TEAMS'), /deprecated/);
  assert.equal(app.notificationChannelLabel('OPSGENIE'), 'Opsgenie');
  assert.deepEqual(['US', 'EU', 'JSM'].map(r => app.notificationRegionLabel(r)), ['Opsgenie (US)', 'Opsgenie (EU)', 'Jira Service Management Operations']);
  app.notificationForm.channel = 'TEAMS_WORKFLOW';
  assert.match(app.notificationWebhookPlaceholder, /logic\.azure\.com/);
  assert.match(app.notificationWebhookHint, /Send webhook alerts to a channel/);
  app.notificationForm.channel = 'TEAMS';
  assert.match(app.notificationWebhookHint, /retiring/);
});

test('markup: the provider list has Teams Workflows and Opsgenie, and the fields follow the channel', () => {
  assert.match(html, /<option value="TEAMS_WORKFLOW">Microsoft Teams \(Workflows\)<\/option>/);
  assert.match(html, /<option value="OPSGENIE">/);
  assert.match(html, /x-show="notificationForm\.channel !== 'OPSGENIE'"/);
  assert.match(html, /x-show="notificationForm\.channel === 'OPSGENIE'"/);
  assert.match(html, /id="notification-api-key" name="notificationApiKey" x-model="notificationForm\.apiKey"/);
  assert.match(html, /id="notification-opsgenie-region"[^>]*x-model="notificationForm\.opsgenieRegion"/);
  assert.match(html, /!\(record\.webhookConfigured \|\| record\.apiKeyConfigured\)/);
  assert.match(html, /type="password" id="notification-api-key"/);
});
