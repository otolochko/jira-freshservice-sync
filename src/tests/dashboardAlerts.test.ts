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
  const parser = new Parser({
    onopentag(_name, attrs) {
      const page = attrs['x-show']?.match(/^tab === '(alerts|settings)'$/)?.[1];
      stack.push(page || stack.at(-1) || '');
    },
    ontext(text) {
      const page = stack.at(-1);
      if (page) pages[page] = (pages[page] || '') + text;
    },
    onclosetag() { stack.pop(); },
  });
  parser.write(html);
  parser.end();
  const { app } = dashboard();
  assert.ok(html.includes('item in navItems.slice(4)'));
  assert.deepEqual(Array.from(app.navItems.slice(4), (item: {id: string}) => item.id), ['queue', 'migration', 'logs', 'alerts', 'connections', 'settings']);
  const navLabels = Object.fromEntries(app.navItems.map((item: { id: string; label: string }) => [item.id, item.label]));
  assert.equal(navLabels.alerts, 'Notifications');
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

const record = { id: 'one', name: 'Operations', enabled: true, channel: 'DISCORD', webhookUrl: '', webhookConfigured: true, webhookUrlMasked: 'https://discord.com/***', notifyOnFailure: true, notifyOnPermanentFailOnly: false, integrationIds: [] as string[], includeSystemAlerts: true, signingSecretConfigured: false };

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
  // The rule list is read again too: the routing lines of the remaining destinations name deleted rules by it.
  assert.deepEqual(calls, ['/api/notifications/one', '/api/integrations', '/api/notifications']);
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

const UNREADABLE = 'Alert destinations cannot be read, so no failure alert is sent: their stored configuration is not valid; discard them on the Notifications tab, or restore the database from a backup';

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

test('Add destination does nothing while the saved destinations cannot be read (JFSHD-142)', () => {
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

test('markup: unreadable destinations show the reason with a discard, disable Add destination and hide the empty state (JFSHD-142)', () => {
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
    { text: 'Add destination', click: 'addNotification()', disabled: true },
    { text: 'Discard saved destinations', click: 'discardNotifications()', disabled: false },
  ]);
  assert.ok(unreadable.texts.includes(UNREADABLE));
  assert.equal(unreadable.texts.includes('No alerts configured yet'), false);

  app.notificationDeleting = true;
  assert.deepEqual(render().buttons.map(b => b.disabled), [true, true], 'both wait while a discard runs');
  app.notificationDeleting = false;

  app.notificationsUnreadable = '';
  const readable = render();
  assert.deepEqual(readable.buttons, [{ text: 'Add destination', click: 'addNotification()', disabled: false }]);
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

const opsgenie = { id: 'og', name: 'On-call', enabled: true, channel: 'OPSGENIE', webhookUrl: '', webhookConfigured: false, webhookUrlMasked: '', apiKeyConfigured: true, apiKeyMasked: '…a1b2', opsgenieRegion: 'EU', notifyOnFailure: true, notifyOnPermanentFailOnly: true, integrationIds: [] as string[], includeSystemAlerts: true, signingSecretConfigured: false };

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

// --- Routing by sync rule and signed generic webhooks (JFSHD-130) -------------

const rules = [{ id: 'r1', name: 'Payments' }, { id: 'r2', name: 'Support desk' }];
const unreadableRule = { id: 'bad', name: 'Broken rule', error: 'Rule configuration cannot be read' };
/** A signed generic webhook that receives the failures of two rules and no system alerts. */
const routed = { id: 'hook', name: 'Payments team', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: '', webhookConfigured: true, webhookUrlMasked: 'https://hooks.example/***', notifyOnFailure: true, notifyOnPermanentFailOnly: true, integrationIds: ['r1', 'r2'], includeSystemAlerts: false, signingSecretConfigured: true };
const SECRET = 'whsec_0123456789abcdef';

/** Saves the editor's form and returns the JSON body of the one save request. */
async function saveBody(app: any, context: vm.Context): Promise<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  context.apiRequest = async (_url: string, options?: { body?: string }) => {
    if (options?.body) bodies.push(JSON.parse(options.body));
    return options ? response({}) : response({ notifications: [] });
  };
  await app.saveNotificationSettings();
  assert.equal(bodies.length, 1);
  return bodies[0];
}

/** A dashboard whose rule list has loaded: two readable rules and one whose configuration cannot be read. */
function routingDashboard() {
  const d = dashboard();
  d.app.integrations = rules.map(rule => ({ ...rule }));
  d.app.invalidIntegrations = [{ ...unreadableRule }];
  d.app.integrationsLoaded = true;
  return d;
}

test('a new generic webhook is saved with its ticked rules, the system-alert choice and the signing secret (JFSHD-130)', async () => {
  const { app, context } = dashboard();
  app.addNotification();
  Object.assign(app.notificationForm, { name: 'Payments team', channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.example/alerts', integrationIds: ['r1', 'r2'], includeSystemAlerts: false, signingSecret: SECRET });
  const body = await saveBody(app, context);
  assert.deepEqual(body.integrationIds, ['r1', 'r2']);
  assert.equal(body.includeSystemAlerts, false);
  assert.equal(body.signingSecret, SECRET);
  assert.equal(body.webhookUrl, 'https://hooks.example/alerts');
});

test('every other provider sends its routing but never a signing secret typed before the provider was switched (JFSHD-130)', async () => {
  for (const channel of ['SLACK', 'DISCORD', 'TEAMS', 'TEAMS_WORKFLOW', 'OPSGENIE']) {
    const { app, context } = dashboard();
    app.addNotification();
    Object.assign(app.notificationForm, { name: 'Team', channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.example/alerts', apiKey: 'abc-123', integrationIds: ['r2'], includeSystemAlerts: false, signingSecret: SECRET });
    app.notificationForm.channel = channel;
    const body = await saveBody(app, context);
    assert.equal('signingSecret' in body, false, channel);
    assert.equal(JSON.stringify(body).includes(SECRET), false, channel + ': the typed secret is in no field');
    assert.deepEqual(body.integrationIds, ['r2'], channel);
    assert.equal(body.includeSystemAlerts, false, channel);
  }
});

test('the routing is always sent: an untouched destination as every rule with system alerts, an edit that unticks every rule as an empty list (JFSHD-130)', async () => {
  const fresh = dashboard();
  fresh.app.addNotification();
  Object.assign(fresh.app.notificationForm, { name: 'Operations', webhookUrl: 'https://hooks.slack.com/services/a' });
  const created = await saveBody(fresh.app, fresh.context);
  assert.deepEqual(created.integrationIds, []);
  assert.equal(created.includeSystemAlerts, true);

  // PUT keeps the stored routing when the fields are omitted, so widening a destination needs them in the body.
  const { app, context } = dashboard();
  app.editNotification(routed);
  app.notificationForm.integrationIds = [];
  app.notificationForm.includeSystemAlerts = true;
  const edited = await saveBody(app, context);
  assert.deepEqual(edited.integrationIds, []);
  assert.equal(edited.includeSystemAlerts, true);
  // A blank secret is what keeps the saved one.
  assert.equal(edited.signingSecret, '');
});

test('editing copies the routing of the record, never shows its secret, and cancel or Add destination start clean (JFSHD-130)', () => {
  const { app } = dashboard();
  const saved = { ...routed, integrationIds: [...routed.integrationIds] };
  app.editNotification(saved);
  assert.deepEqual(plain(app.notificationForm.integrationIds), ['r1', 'r2']);
  assert.equal(app.notificationForm.includeSystemAlerts, false);
  assert.equal(app.notificationForm.signingSecret, '');
  assert.equal(app.notificationSettingsDirty, false);

  // The checkboxes write into the form's own list: the saved destination keeps its rules until the save.
  app.notificationForm.integrationIds.push('r3');
  assert.deepEqual(saved.integrationIds, ['r1', 'r2']);
  assert.equal(app.notificationSettingsDirty, true);

  app.notificationForm.signingSecret = SECRET;
  app.cancelNotification();
  assert.deepEqual(plain(app.notificationForm.integrationIds), []);
  assert.equal(app.notificationForm.includeSystemAlerts, true);
  assert.equal(app.notificationForm.signingSecret, '');
  assert.equal(app.notificationSettingsDirty, false);

  app.editNotification(saved);
  app.notificationForm.signingSecret = SECRET;
  app.addNotification();
  assert.equal(app.notificationEditingId, null);
  assert.deepEqual(plain(app.notificationForm.integrationIds), []);
  assert.equal(app.notificationForm.includeSystemAlerts, true);
  assert.equal(app.notificationForm.signingSecret, '');
  assert.equal(app.notificationSettingsDirty, false);
});

test('the rule checkboxes list every rule, mark unreadable ones, and offer ticked ids of deleted rules for unticking (JFSHD-130)', () => {
  const { app } = routingDashboard();
  app.addNotification();
  const listed = [
    { id: 'r1', label: 'Payments' },
    { id: 'r2', label: 'Support desk' },
    { id: 'bad', label: 'Broken rule (configuration cannot be read)' },
  ];
  assert.deepEqual(plain(app.notificationRuleOptions), listed, 'nothing ticked');

  app.notificationForm.integrationIds = ['r2', 'gone'];
  assert.deepEqual(plain(app.notificationRuleOptions), [...listed, { id: 'gone', label: 'Deleted rule' }]);

  // Until the rule list has loaded an id without a rule is not known to be deleted.
  app.integrationsLoaded = false;
  assert.deepEqual(plain(app.notificationRuleOptions), listed);
  app.integrations = [];
  app.invalidIntegrations = [];
  assert.deepEqual(plain(app.notificationRuleOptions), []);

  // A rule that exists but cannot be read is listed once, under its name.
  const unreadable = routingDashboard();
  unreadable.app.notificationForm.integrationIds = ['bad'];
  assert.deepEqual(plain(unreadable.app.notificationRuleOptions), listed);
  assert.equal(unreadable.app.notificationRuleExists('bad'), true);
  assert.equal(unreadable.app.notificationRuleExists('r1'), true);
  assert.equal(unreadable.app.notificationRuleExists('gone'), false);
});

test('the line under the rule checkboxes says that no tick means every rule (JFSHD-130)', () => {
  const { app } = routingDashboard();
  assert.equal(app.notificationRoutingHint, 'No rule ticked: failures of every sync rule are sent');
  app.notificationForm.integrationIds = ['r1'];
  assert.equal(app.notificationRoutingHint, 'Only failures of the 1 ticked rule are sent');
  app.notificationForm.integrationIds = ['r1', 'r2', 'bad'];
  assert.equal(app.notificationRoutingHint, 'Only failures of the 3 ticked rules are sent');
});

test('a saved destination shows which rules and whether system alerts reach it, without counting deleted rules (JFSHD-130)', () => {
  const { app } = routingDashboard();
  const summary = (integrationIds: string[], includeSystemAlerts = true) => app.notificationRoutingSummary({ ...record, integrationIds, includeSystemAlerts });
  assert.equal(summary([]), 'Every sync rule · system alerts');
  assert.equal(summary([], false), 'Every sync rule · no system alerts');
  assert.equal(summary(['r1']), '1 sync rule · system alerts');
  assert.equal(summary(['r1', 'r2'], false), '2 sync rules · no system alerts');
  assert.equal(summary(['r1', 'bad']), '2 sync rules · system alerts', 'an unreadable rule still exists');
  assert.equal(summary(['r1', 'gone']), '1 sync rule · system alerts');
  assert.equal(summary(['gone', 'gone-too']), 'No existing sync rule (its rules were deleted) · system alerts');
  assert.equal(summary(['gone'], false), 'No existing sync rule (its rules were deleted) · no system alerts');

  // Before the rule list has loaded no id is known to be deleted, so none is dropped from the count.
  app.integrationsLoaded = false;
  assert.equal(summary(['r1', 'gone']), '2 sync rules · system alerts');
  assert.equal(summary(['gone']), '1 sync rule · system alerts');
  assert.equal(summary([]), 'Every sync rule · system alerts');
});

test('a refused signing secret or routing names the field and never repeats the typed secret (JFSHD-130)', async () => {
  const { app, context, messages } = dashboard();
  const typed = 'too short';
  app.addNotification();
  Object.assign(app.notificationForm, { name: 'Hook', channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.example/alerts', signingSecret: typed });
  context.apiRequest = async () => response({ error: 'Validation failed', details: { fieldErrors: { signingSecret: [typed] } } }, false);
  await app.saveNotificationSettings();
  assert.equal(messages[0], 'Enter a signing secret of 16 to 256 printable ASCII characters without spaces');
  assert.doesNotMatch(messages[0], /too short/);
  assert.equal(app.notificationEditorOpen, true);
  assert.equal(app.notificationSaving, false);

  context.apiRequest = async () => response({ error: 'Validation failed', details: { fieldErrors: { integrationIds: [typed], includeSystemAlerts: [typed], signingSecret: [typed] } } }, false);
  await app.saveNotificationSettings();
  assert.equal(messages[1], 'Select valid sync rules. System alerts setting must be true or false. Enter a signing secret of 16 to 256 printable ASCII characters without spaces');
  assert.equal(messages.length, 2);
});

interface AlertsElement { name: string; attrs: Record<string, string>; parent: AlertsElement | null; shows: string[]; loops: string[]; text: string }

/** Every element of the Notifications tab with its own text and the x-show and x-for expressions that enclose it. */
function alertsElements(): AlertsElement[] {
  const start = html.indexOf('TAB 4: ALERT NOTIFICATIONS');
  const end = html.indexOf('TAB 5: SETTINGS');
  assert.ok(start > 0 && end > start);
  const elements: AlertsElement[] = [];
  const stack: AlertsElement[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      const parent = stack.at(-1) ?? null;
      const element = {
        name, attrs, parent, text: '',
        shows: [...(parent?.shows ?? []), ...(attrs['x-show'] === undefined ? [] : [attrs['x-show']])],
        loops: [...(parent?.loops ?? []), ...(attrs['x-for'] === undefined ? [] : [attrs['x-for']])],
      };
      elements.push(element);
      stack.push(element);
    },
    ontext(text) { const top = stack.at(-1); if (top) top.text += text; },
    onclosetag() { stack.pop(); },
  });
  parser.write(html.slice(start, end));
  parser.end();
  return elements;
}

test('markup: the signing secret is a password field of the generic webhook only, and a saved one shows only that it is saved (JFSHD-130)', () => {
  const input = alertsElements().find(element => element.attrs.id === 'notification-signing-secret');
  assert.ok(input);
  assert.equal(input.name, 'input');
  assert.equal(input.attrs.type, 'password');
  assert.equal(input.attrs.autocomplete, 'off');
  assert.equal(input.attrs['x-model'], 'notificationForm.signingSecret');
  assert.equal(input.attrs[':disabled'], 'notificationBusy');

  const { app, context } = dashboard();
  context.app = app;
  const run = (expression: string) => vm.runInContext(`with (app) { (${expression}) }`, context);
  const shown = () => input.shows.every(expression => Boolean(run(expression)));
  app.tab = 'alerts';
  app.addNotification();
  assert.ok(input.shows.includes('notificationEditorOpen'));
  for (const channel of ['SLACK', 'DISCORD', 'TEAMS', 'TEAMS_WORKFLOW', 'OPSGENIE']) {
    app.notificationForm.channel = channel;
    assert.equal(shown(), false, channel);
  }
  app.notificationForm.channel = 'GENERIC_WEBHOOK';
  assert.equal(shown(), true);

  // The field never holds or hints the saved secret: only whether one is saved.
  assert.equal(run(input.attrs[':placeholder']), '16 to 256 characters, no spaces');
  app.notificationRecords = [routed, { ...routed, id: 'plain', signingSecretConfigured: false }];
  app.editNotification(routed);
  assert.equal(run(input.attrs[':placeholder']), 'Saved — leave empty to keep');
  app.editNotification(app.notificationRecords[1]);
  assert.equal(run(input.attrs[':placeholder']), '16 to 256 characters, no spaces');
});

test('markup: the webhook URL shows the masked saved URL only while the edited destination keeps its provider', () => {
  const input = alertsElements().find(element => element.attrs.id === 'notification-webhook');
  assert.ok(input);
  const { app, context } = dashboard();
  context.app = app;
  const run = (expression: string) => vm.runInContext(`with (app) { (${expression}) }`, context);
  app.addNotification();
  assert.equal(run(input.attrs[':placeholder']), 'https://hooks.slack.com/services/...');
  app.notificationRecords = [routed];
  app.editNotification(routed);
  assert.equal(run(input.attrs[':placeholder']), 'https://hooks.example/*** (saved — leave empty to keep)');
  app.notificationForm.channel = 'DISCORD';
  assert.equal(run(input.attrs[':placeholder']), 'https://discord.com/api/webhooks/...', 'another provider needs a new URL');
  app.notificationForm.channel = 'GENERIC_WEBHOOK';
  app.notificationRecords = [];
  assert.equal(run(input.attrs[':placeholder']), 'https://example.com/alerts', 'a destination no longer listed shows no saved URL');
});

test('markup: the editor has one checkbox per rule option, the routing line and the system-alerts checkbox, for every provider (JFSHD-130)', () => {
  const elements = alertsElements();
  const editor = ["tab === 'alerts'", 'notificationEditorOpen'];

  const rule = elements.find(element => element.attrs['x-model'] === 'notificationForm.integrationIds');
  assert.ok(rule);
  assert.equal(rule.name, 'input');
  assert.equal(rule.attrs.type, 'checkbox');
  assert.equal(rule.attrs[':value'], 'option.id');
  assert.equal(rule.attrs[':disabled'], 'notificationBusy');
  assert.deepEqual(rule.loops, ['option in notificationRuleOptions']);
  // Not inside a block that follows the provider: Opsgenie and chat destinations are routed too.
  assert.deepEqual(rule.shows, editor);
  const label = elements.find(element => element.attrs['x-text'] === 'option.label');
  assert.ok(label);
  assert.equal(label.parent, rule.parent, 'the rule name labels its checkbox');
  assert.equal(elements.find(element => element.attrs['x-for'] === 'option in notificationRuleOptions')?.attrs[':key'], 'option.id');

  const hint = elements.find(element => element.attrs['x-text'] === 'notificationRoutingHint');
  assert.ok(hint);
  assert.deepEqual(hint.shows, editor);
  assert.deepEqual(hint.loops, []);

  const system = elements.find(element => element.attrs['x-model'] === 'notificationForm.includeSystemAlerts');
  assert.ok(system);
  assert.equal(system.name, 'input');
  assert.equal(system.attrs.type, 'checkbox');
  assert.equal(system.attrs[':disabled'], 'notificationBusy');
  assert.deepEqual(system.shows, editor);
  assert.ok(elements.some(element => element.parent === system.parent && element.text.trim() === 'System alerts (server crash, failed database backup)'));

  // Rule names are operator text: rendered as text only.
  assert.equal(elements.some(element => element.attrs['x-html'] !== undefined), false);
});

test('markup: each saved destination shows its routing line and a signed marker only when a secret is saved (JFSHD-130)', () => {
  const elements = alertsElements();
  const summary = elements.find(element => element.attrs['x-text'] === 'notificationRoutingSummary(record)');
  assert.ok(summary);
  assert.deepEqual(summary.loops, ['record in notificationRecords']);
  assert.deepEqual(summary.shows, ["tab === 'alerts'"]);
  const signed = elements.find(element => element.attrs['x-show'] === 'record.signingSecretConfigured');
  assert.ok(signed);
  assert.equal(signed.text.trim(), '· signed');
  assert.equal(signed.parent, summary.parent, 'the marker ends the routing line');
  assert.deepEqual(signed.loops, ['record in notificationRecords']);
});
