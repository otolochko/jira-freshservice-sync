import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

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
  const messages: string[] = [];
  app.notify = (message: string) => messages.push(message);
  app.fetchConnections = async () => {};
  return { app, context, messages };
}

const response = (data: unknown, ok = true) => ({ ok, json: async () => data });

function openJiraForm(app: any) {
  app.openConnectionModal('jira');
  Object.assign(app.connectionForm, { name: 'Jira A', baseUrl: 'https://example.com', email: 'nope', apiToken: 'SECRET-TOKEN' });
}

test('a 400 shows each config message under its own field and only the summary at the top', async () => {
  const { app, context } = dashboard();
  openJiraForm(app);
  context.apiRequest = async () => response({
    error: 'Invalid request body',
    details: { fields: { 'config.baseUrl': ['Jira URL must be an https://*.atlassian.net address', 'Invalid URL'], 'config.email': ['Invalid email address'], name: ['Too small'] } }
  }, false);
  await app.saveConnection();
  assert.deepEqual({ ...app.connectionFieldErrors }, {
    baseUrl: 'Jira URL must be an https://*.atlassian.net address Invalid URL',
    email: 'Invalid email address',
    name: 'Too small'
  });
  assert.equal(app.connectionFormError, 'Invalid request body');
  assert.equal(app.connectionModalOpen, true);
  assert.equal(app.connectionSaving, false);
  assert.equal(app.connectionForm.apiToken, '', 'the secret is cleared after a failed save');
  assert.doesNotMatch(JSON.stringify([app.connectionFieldErrors, app.connectionFormError]), /SECRET-TOKEN/);
});

test('paths without an input stay in the summary', async () => {
  const { app, context } = dashboard();
  openJiraForm(app);
  context.apiRequest = async () => response({ error: 'Invalid request body', details: { fields: { type: ['Invalid input'], _form: ['Bad body'], 'config.baseUrl': ['Invalid URL'] } } }, false);
  await app.saveConnection();
  assert.deepEqual({ ...app.connectionFieldErrors }, { baseUrl: 'Invalid URL' });
  assert.equal(app.connectionFormError, 'Invalid request body (type: Invalid input; Bad body)');
});

test('a response without details.fields falls back to the combined summary', async () => {
  const { app, context } = dashboard();
  openJiraForm(app);
  context.apiRequest = async () => response({ error: 'Invalid request body', details: { fieldErrors: { config: ['first', 'second'] } } }, false);
  await app.saveConnection();
  assert.deepEqual({ ...app.connectionFieldErrors }, {});
  assert.equal(app.connectionFormError, 'Invalid request body (config: first, second)');
});

test('field errors are cleared when the modal reopens and when a save succeeds', async () => {
  const { app, context, messages } = dashboard();
  openJiraForm(app);
  app.connectionFieldErrors = { baseUrl: 'old' };
  context.apiRequest = async () => response({ success: true }, true);
  await app.saveConnection();
  assert.deepEqual({ ...app.connectionFieldErrors }, {});
  assert.equal(app.connectionModalOpen, false);
  assert.equal(messages.length, 1);

  app.connectionFieldErrors = { email: 'old' };
  app.openConnectionModal('fresh');
  assert.deepEqual({ ...app.connectionFieldErrors }, {});
});

/** Saves the open form; the first request answers `first`, later ones succeed. Records requests, confirm texts and the whole questions. */
async function saveWith(app: any, context: any, first: { ok: boolean; status: number; data: unknown }, answer = true) {
  const requests: Array<{ url: string; method: string; body: any }> = [];
  const confirms: string[] = [];
  const asked: any[] = [];
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); asked.push(plain(request)); return answer; };
  context.apiRequest = async (url: string, options: { method: string; body: string }) => {
    requests.push({ url, method: options.method, body: JSON.parse(options.body) });
    const reply = requests.length === 1 ? first : { ok: true, status: 200, data: { success: true } };
    return { ok: reply.ok, status: reply.status, json: async () => reply.data };
  };
  await app.saveConnection();
  return { requests, confirms, asked };
}

const siteChange = { ok: false, status: 409, data: { error: 'The site changes', requiresConfirmation: true, usedBy: [{ id: 'i1', name: 'Service desk' }] } };

test('saving a connection retries a site change only after the user confirms the 409', async () => {
  const { app, context, messages } = dashboard();
  openJiraForm(app);
  app.connectionForm.id = 'conn 1';
  const { requests, confirms } = await saveWith(app, context, siteChange, true);
  assert.deepEqual(confirms, ['The site changes\n\nChange the site anyway?']);
  assert.deepEqual(requests.map(r => [r.method, r.url, r.body.confirmSiteChange]), [
    ['PUT', '/api/connections/conn%201', undefined],
    ['PUT', '/api/connections/conn%201', true],
  ]);
  assert.equal('confirmSiteChange' in requests[0].body, false);
  assert.equal(requests[1].body.config.baseUrl, 'https://example.com');
  assert.equal(app.connectionModalOpen, false);
  assert.deepEqual(messages, ['Connection updated']);
});

test('declining the site-change confirmation sends nothing more and keeps the modal open', async () => {
  const { app, context, messages } = dashboard();
  openJiraForm(app);
  app.connectionForm.id = 'conn-1';
  const { requests, confirms } = await saveWith(app, context, siteChange, false);
  assert.equal(confirms.length, 1);
  assert.equal(requests.length, 1);
  assert.equal('confirmSiteChange' in requests[0].body, false);
  assert.equal(app.connectionFormError, 'The site changes');
  assert.equal(app.connectionModalOpen, true);
  assert.deepEqual(messages, []);
});

test('creating a connection never asks for or sends a site-change confirmation', async () => {
  const { app, context } = dashboard();
  openJiraForm(app);
  const { requests, confirms } = await saveWith(app, context, { ok: true, status: 200, data: { success: true } });
  assert.deepEqual(confirms, []);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [['POST', '/api/connections']]);
  assert.equal(requests[0].body.type, 'jira');
  assert.equal('confirmSiteChange' in requests[0].body, false);
});

test('every modal input has an error slot wired to aria-invalid and cleared on input', () => {
  const { app } = dashboard();
  for (const key of app.connectionFieldKeys) {
    assert.match(html, new RegExp(`x-text="connectionFieldErrors\\.${key}"`), `${key} shows its error`);
    assert.match(html, new RegExp(`:aria-invalid="connectionFieldErrors\\.${key} \\?`), `${key} sets aria-invalid`);
    assert.match(html, new RegExp(`@input="connectionFieldErrors\\.${key} = ''"`), `${key} clears its error on input`);
  }
});

test('the Freshworks platform error follows the platform select', () => {
  const selectStart = html.indexOf('id="fresh-platform"');
  const selectEnd = html.indexOf('</select>', selectStart);
  const error = html.indexOf('id="fresh-platform-error"');
  assert.ok(selectStart >= 0 && selectEnd > selectStart, 'the platform select has a closing tag');
  assert.ok(error > selectEnd, 'the error slot is after the closing select tag');
});

test('the manual sync integration selector has an enabled Auto option', () => {
  const select = html.match(/<select\b[^>]*\bx-model="manualSyncIntegrationId"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(select, 'the manual sync integration select exists');
  const option = select[0].match(/<option\b[^>]*\svalue=""[^>]*>[\s\S]*?<\/option>/);
  assert.ok(option, 'the select offers an empty integration value');
  assert.doesNotMatch(option[0], /\s(?::|x-bind:)?disabled(?=[\s=>])/);
  assert.match(option[0], /Auto \(match by project \/ existing link\)/);
});

test('manual sync sends the integration id only when a rule is selected', async () => {
  const { app, context } = dashboard();
  const requests: unknown[] = [];
  context.setTimeout = () => {};
  context.apiRequest = async (url: string, options: { method: string; body: string }) => {
    requests.push({ url, method: options.method, payload: JSON.parse(options.body) });
    return response({ success: true });
  };

  for (const integrationId of ['', 'chosen-rule']) {
    app.manualSyncIntegrationId = integrationId;
    for (const key of ['AAA-1', '42']) {
      app.manualSyncSource = key === '42' ? 'fresh' : 'jira';
      app.manualSyncKey = key;
      await app.triggerManualSync();
    }
  }

  assert.deepEqual(requests, [
    { url: '/api/sync/manual', method: 'POST', payload: { jiraKey: 'AAA-1' } },
    { url: '/api/sync/manual', method: 'POST', payload: { freshTicketId: 42 } },
    { url: '/api/sync/manual', method: 'POST', payload: { jiraKey: 'AAA-1', integrationId: 'chosen-rule' } },
    { url: '/api/sync/manual', method: 'POST', payload: { freshTicketId: 42, integrationId: 'chosen-rule' } },
  ]);
});

test('background updates never switch a selected rule to Auto in an open dialog', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => response({ integrations: [] });
  app.manualSyncIntegrationId = 'removed';
  app.$refs = { manualSyncDialog: { open: true } };
  await app.fetchIntegrations();
  assert.equal(app.manualSyncIntegrationId, 'removed');
  assert.match(app.manualSyncError, /no longer available/);
  app.$refs.manualSyncDialog.open = false;
  await app.fetchIntegrations();
  assert.equal(app.manualSyncIntegrationId, '');
});

test('Manual sync markup: "Unavailable rule" only for a chosen rule that is not eligible; a source change clears the key and the error', () => {
  const { app, context } = dashboard();
  const unavailable = html.match(/<template x-if="([^"]*)">\s*<option :value="manualSyncIntegrationId" selected disabled>Unavailable rule<\/option>/)![1];
  const sourceChange = html.match(/<fieldset @change="([^"]*)"[^>]*>\s*<legend[^>]*>Source<\/legend>/)![1];
  const run = (expression: string) => {
    context.app = app;
    context.scope = {};
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };
  app.integrations = [{ id: 'r1', name: 'Rule', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f' }, { id: 'r2', name: 'Off', enabled: false, jiraConnectionId: 'j', freshConnectionId: 'f' }];
  for (const [id, shown] of [['', false], ['r1', false], ['r2', true], ['gone', true]] as const) {
    app.manualSyncIntegrationId = id;
    assert.equal(Boolean(run(unavailable)), shown, id);
  }
  app.manualSyncKey = 'SD-1';
  app.manualSyncError = 'Enter a Jira issue key, such as SD-42.';
  app.manualSyncSource = 'fresh';
  run(sourceChange);
  assert.equal(app.manualSyncKey, '');
  assert.equal(app.manualSyncError, '');
  assert.equal(app.manualSyncSource, 'fresh');
});

test('Manual sync validates the source, blocks repeat submits and keeps the dialog open on error', async () => {
  const { app, context } = dashboard();
  context.setTimeout = () => {};
  let calls = 0;
  context.apiRequest = async () => ++calls === 1 ? response({ error: 'Select a rule' }, false) : response({});
  const dialog = { open: true, close() { this.open = false; } };
  app.$refs = { manualSyncDialog: dialog };
  for (const [source, key] of [['fresh', 'SD-1'], ['fresh', '9007199254740993'], ['jira', '42']]) {
    app.manualSyncSource = source;
    app.manualSyncKey = key;
    await app.triggerManualSync();
    assert.ok(app.manualSyncError);
  }
  assert.equal(calls, 0);
  app.manualSyncKey = 'SD-1';
  await Promise.all([app.triggerManualSync(), app.triggerManualSync()]);
  assert.equal(calls, 1);
  assert.equal(dialog.open, true);
  assert.equal(app.manualSyncError, 'Select a rule');
  assert.equal(app.manualSyncKey, 'SD-1');
  await app.triggerManualSync();
  assert.equal(calls, 2);
  assert.equal(dialog.open, false);
  assert.equal(app.manualSyncError, '');
  assert.equal(app.manualSyncKey, '');
});

// --- Connections whose stored configuration cannot be read (JFSHD-142) ----------

const unreadableJira = {
  id: 'c-j', name: 'Jira A', type: 'jira', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', usedBy: [],
  unreadable: true,
  error: 'Jira connection "Jira A" (c-j) cannot be read: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab',
};
const unreadableFresh = {
  id: 'c-f', name: 'Fresh A', type: 'fresh', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  usedBy: [{ id: 'i1', name: 'Service desk' }, { id: 'i2', name: 'HR' }],
  unreadable: true,
  error: 'Freshworks connection "Fresh A" (c-f) cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup',
};
const readableJira = {
  id: 'c-r', name: 'Jira B', type: 'jira', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', usedBy: [{ id: 'i1', name: 'Service desk' }],
  config: { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.test', serviceAccountId: '557058:abc', cloudId: 'cloud-1' },
};
const readableFresh = {
  id: 'c-s', name: 'Fresh B', type: 'fresh', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', usedBy: [],
  config: { platform: 'freshdesk', domain: 'acme.freshdesk.com', serviceAgentId: 42 },
};

const cardStart = html.indexOf('<template x-for="c in connectionsOf(section.type)" :key="c.id">');
// The card up to its Check access panel, which dashboardConnectionDiagnostics.test.ts covers.
const card = html.slice(html.indexOf('>', cardStart) + 1, html.indexOf('<!-- Check access', cardStart));

/**
 * One connection card as Alpine renders it: every x-show, x-text and bound attribute is evaluated (Alpine evaluates
 * the hidden ones too, so none may throw), then the visible texts, :title values and buttons are collected.
 */
function renderCard(c: Record<string, any>) {
  const { app, context } = dashboard();
  app.connections = [c];
  context.app = app;
  context.scope = { c, section: app.connectionSections.find((s: { type: string }) => s.type === c.type) };
  const run = (attr: string, expression: string) => {
    try { return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context); }
    catch (e) { throw new Error(`${attr}="${expression}" throws for ${c.id}: ${(e as Error).message}`); }
  };
  type Button = { click: string; label: string; disabled: boolean; text: string[] };
  const texts: string[] = [];
  const titles: string[] = [];
  const buttons: Button[] = [];
  const stack: Array<{ shown: boolean; ownText: boolean; button: Button | null }> = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      const parent = stack.at(-1) ?? { shown: true, ownText: false, button: null };
      const values: Record<string, unknown> = {};
      for (const [attr, expression] of Object.entries(attrs)) if (/^(x-show|x-text|:)/.test(attr)) values[attr] = run(attr, expression);
      const shown = parent.shown && (attrs['x-show'] === undefined || Boolean(values['x-show']));
      let button = parent.button;
      if (shown && name === 'button') {
        button = { click: attrs['@click'], label: String(values[':aria-label']), disabled: Boolean(values[':disabled']), text: [] };
        buttons.push(button);
      }
      if (shown && attrs['x-text'] !== undefined) (button ? button.text : texts).push(String(values['x-text']).trim());
      if (shown && attrs[':title'] !== undefined) titles.push(String(values[':title']));
      stack.push({ shown, ownText: parent.ownText || attrs['x-text'] !== undefined, button });
    },
    ontext(text) {
      const top = stack.at(-1);
      if (top && top.shown && !top.ownText && text.trim()) (top.button ? top.button.text : texts).push(text.trim());
    },
    onclosetag() { stack.pop(); },
  });
  parser.write(card);
  parser.end();
  return { texts, titles, buttons: buttons.map(b => ({ ...b, text: b.text.join(' ') })) };
}

/** The "Used by" button: named by its text, so it has no aria-label. */
const usedByButton = (text: string) => ({ click: 'toggleDependencies(c.id)', label: 'undefined', disabled: false, text });
const usedByTitle = (name: string) => 'Rules, synced pairs and queue jobs of connection ' + name;
const deleteButton = (name: string) => ({ click: 'deleteConnection(c)', label: 'Delete connection ' + name, disabled: false, text: 'Delete' });

test('a connection card without configuration shows the fixed reason, hides Test and offers Replace configuration (JFSHD-142)', () => {
  assert.ok(cardStart > 0, 'the connection card template exists');
  assert.equal(card.includes('x-html'), false, 'the card renders text only');

  assert.deepEqual(renderCard(unreadableJira), {
    texts: ['Jira A', 'Configuration cannot be read', unreadableJira.error],
    titles: [usedByTitle('Jira A')],
    buttons: [
      usedByButton('Not used by any integration'),
      { click: 'openConnectionModal(c.type, c)', label: 'Replace the configuration of connection Jira A', disabled: false, text: 'Replace configuration' },
      deleteButton('Jira A'),
    ],
  });
  assert.deepEqual(renderCard(unreadableFresh), {
    texts: ['Fresh A', 'Configuration cannot be read', unreadableFresh.error],
    titles: [usedByTitle('Fresh A')],
    buttons: [
      usedByButton('Used by 2 integrations : Service desk, HR'),
      { click: 'openConnectionModal(c.type, c)', label: 'Replace the configuration of connection Fresh A', disabled: false, text: 'Replace configuration' },
      deleteButton('Fresh A'),
    ],
  });
  assert.match(card, /<span x-show="c\.unreadable" class="status-label status-failed">Configuration cannot be read<\/span>/);
});

test('a readable connection card keeps its site, account, bot ID, Test and Edit (JFSHD-142)', () => {
  assert.deepEqual(renderCard(readableJira), {
    texts: ['Jira B', 'Scoped token', 'https://acme.atlassian.net', 'Account:', 'bot@acme.test', 'Bot ID:', '557058:abc'],
    titles: ['Requests go through api.atlassian.com, cloud ID cloud-1', usedByTitle('Jira B')],
    buttons: [
      usedByButton('Used by 1 integration : Service desk'),
      { click: 'testConnectionById(c)', label: 'Test connection Jira B', disabled: false, text: 'Test' },
      { click: 'toggleDiagnostics(c)', label: 'Check access of connection Jira B', disabled: false, text: 'Check access' },
      { click: 'openConnectionModal(c.type, c)', label: 'Edit connection Jira B', disabled: false, text: 'Edit' },
      deleteButton('Jira B'),
    ],
  });
  assert.deepEqual(renderCard(readableFresh), {
    texts: ['Fresh B', 'Freshdesk', 'acme.freshdesk.com', 'Bot ID:', '42', 'Dates in:', 'UTC'],
    titles: [usedByTitle('Fresh B')],
    buttons: [
      usedByButton('Not used by any integration'),
      { click: 'testConnectionById(c)', label: 'Test connection Fresh B', disabled: false, text: 'Test' },
      { click: 'toggleDiagnostics(c)', label: 'Check access of connection Fresh B', disabled: false, text: 'Check access' },
      { click: 'openConnectionModal(c.type, c)', label: 'Edit connection Fresh B', disabled: false, text: 'Edit' },
      deleteButton('Fresh B'),
    ],
  });
});

test('a Freshworks connection shows its time zone of dates and keeps it in the dialog (JFSHD-206)', () => {
  const zoned = { ...readableFresh, config: { ...readableFresh.config, dateTimezone: 'Europe/Copenhagen' } };
  assert.ok(renderCard(zoned).texts.join(' ').includes('Dates in: Europe/Copenhagen'));
  const { app } = dashboard();
  app.openConnectionModal('fresh', zoned);
  assert.equal(app.connectionForm.dateTimezone, 'Europe/Copenhagen');
  app.openConnectionModal('fresh', readableFresh);
  assert.equal(app.connectionForm.dateTimezone, '');
  assert.ok(app.connectionFieldKeys.includes('dateTimezone'), 'a refused zone is shown under its input');
});

test('the notice of a connection card: an alert for an error, a status otherwise, empty without a notice', () => {
  let notice: Record<string, string> | undefined;
  const parser = new Parser({ onopentag(_name, attrs) { if (attrs['x-show'] === 'connectionNotices[c.id]') notice = attrs; } });
  parser.write(card);
  parser.end();
  assert.ok(notice, 'the card has a notice line');
  const { app, context } = dashboard();
  context.app = app;
  context.scope = { c: readableJira };
  const run = (attr: string) => vm.runInContext(`with (app) { with (scope) { (${notice![attr]}) } }`, context);
  const read = () => ({ shown: Boolean(run('x-show')), role: run(':role'), error: /\btext-rose-300\b/.test(run(':class')), text: run('x-text') });
  assert.deepEqual(read(), { shown: false, role: 'status', error: false, text: '' });
  app.connectionNotices = { 'c-r': { kind: 'error', text: 'Authentication failed' } };
  assert.deepEqual(read(), { shown: true, role: 'alert', error: true, text: 'Authentication failed' });
  app.connectionNotices = { 'c-r': { kind: 'ok', text: 'Connection works.' } };
  assert.deepEqual(read(), { shown: true, role: 'status', error: false, text: 'Connection works.' });
});

const dialogStart = html.indexOf('id="connection-dialog"');
const dialog = html.slice(html.lastIndexOf('<dialog', dialogStart), html.indexOf('</dialog>', dialogStart));

/** The attributes of the connection dialog's elements by id. */
function dialogElements() {
  const byId: Record<string, Record<string, string>> = {};
  const parser = new Parser({ onopentag(_name, attrs) { if (attrs.id) byId[attrs.id] = attrs; } });
  parser.write(dialog);
  parser.end();
  return byId;
}

test('the dialog of a connection that cannot be read starts blank and requires the secret (JFSHD-142)', () => {
  const { app, context } = dashboard();
  const elements = dialogElements();
  context.app = app;
  const evaluate = (expression: string) => vm.runInContext(`with (app) { (${expression}) }`, context);
  const notice = dialog.match(/<p x-show="(connectionForm\.unreadable)"[^>]*>([\s\S]*?)<\/p>/);
  assert.ok(notice, 'the dialog explains a replacement');
  assert.match(notice[2], /Enter all of it again, the secret included/);
  /** What the dialog shows for the open form: title, notice, and the secret input's required flag, placeholder and keep-hint. */
  const view = (secret: string) => ({
    title: evaluate(elements['connection-modal-title']['x-text']),
    notice: Boolean(evaluate(notice[1])),
    required: evaluate(elements[secret][':required']),
    placeholder: evaluate(elements[secret][':placeholder']),
    keepHint: Boolean(evaluate(elements[secret + '-hint']['x-show'])),
  });

  app.openConnectionModal('jira', unreadableJira);
  assert.deepEqual(plain(app.connectionForm), {
    id: 'c-j', unreadable: true, type: 'jira', name: 'Jira A', baseUrl: '', email: '', apiToken: '', serviceAccountId: '', apiGateway: false,
    platform: 'freshservice', domain: '', apiKey: '', serviceAgentId: '', dateTimezone: '',
  });
  assert.deepEqual(view('jira-api-token'), { title: 'Replace configuration of Jira connection', notice: true, required: true, placeholder: 'Atlassian API Token', keepHint: false });

  app.openConnectionModal('fresh', unreadableFresh);
  assert.deepEqual(plain(app.connectionForm), {
    id: 'c-f', unreadable: true, type: 'fresh', name: 'Fresh A', baseUrl: '', email: '', apiToken: '', serviceAccountId: '', apiGateway: false,
    platform: 'freshservice', domain: '', apiKey: '', serviceAgentId: '', dateTimezone: '',
  });
  assert.deepEqual(view('fresh-api-key'), { title: 'Replace configuration of Freshworks connection', notice: true, required: true, placeholder: 'Freshworks API Key', keepHint: false });

  // A readable connection opened next is an ordinary edit again: an empty secret keeps the stored one.
  app.openConnectionModal('jira', readableJira);
  assert.equal(app.connectionForm.unreadable, false);
  assert.equal(app.connectionForm.baseUrl, 'https://acme.atlassian.net');
  assert.deepEqual(view('jira-api-token'), { title: 'Edit Jira connection', notice: false, required: false, placeholder: 'Leave empty to keep the stored token', keepHint: true });
  app.openConnectionModal('fresh', readableFresh);
  assert.deepEqual(view('fresh-api-key'), { title: 'Edit Freshworks connection', notice: false, required: false, placeholder: 'Leave empty to keep the stored key', keepHint: true });
  app.openConnectionModal('fresh');
  assert.deepEqual(view('fresh-api-key'), { title: 'Add Freshworks connection', notice: false, required: true, placeholder: 'Freshworks API Key', keepHint: false });
});

/** Opens the replacement dialog of `row` and fills it in, the secret included. */
function openReplacement(app: any, row: Record<string, any>) {
  app.connections = [row];
  app.openConnectionModal(row.type, row);
  if (row.type === 'jira') Object.assign(app.connectionForm, { baseUrl: ' https://acme.atlassian.net ', email: 'bot@acme.test', apiToken: ' SECRET-TOKEN-123 ' });
  else Object.assign(app.connectionForm, { domain: 'acme.freshservice.com', apiKey: ' SECRET-TOKEN-123 ' });
}

const ok = { ok: true, status: 200, data: { success: true } };
const unreadableSiteConflict = {
  ok: false, status: 409, data: {
    error: 'This connection has synchronized records, and its stored configuration cannot be read, so the new site cannot be compared with the old one. Confirm only if it is the site those records were synchronized with.',
    requiresConfirmation: true,
    usedBy: [{ id: 'i1', name: 'Service desk' }, { id: 'i2', name: 'HR' }],
  },
};

test('a save sends the time zone of dates: the kept one, a typed one trimmed, and an empty one to remove it (JFSHD-206)', async () => {
  const zoned = { ...readableFresh, config: { ...readableFresh.config, dateTimezone: 'Europe/Copenhagen' } };
  for (const [typed, sent] of [[null, 'Europe/Copenhagen'], [' Europe/Kyiv ', 'Europe/Kyiv'], ['', '']] as const) {
    const { app, context } = dashboard();
    app.connections = [zoned];
    app.openConnectionModal('fresh', zoned);
    if (typed !== null) app.connectionForm.dateTimezone = typed;
    const { requests } = await saveWith(app, context, ok);
    assert.equal((requests[0].body as any).config.dateTimezone, sent);
  }
});

test('replacing an unreadable connection sends the whole configuration and its secret in one PUT (JFSHD-142)', async () => {
  for (const [row, config] of [
    [unreadableJira, { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.test', serviceAccountId: '', apiGateway: false, apiToken: 'SECRET-TOKEN-123' }],
    [unreadableFresh, { platform: 'freshservice', domain: 'acme.freshservice.com', serviceAgentId: '', dateTimezone: '', apiKey: 'SECRET-TOKEN-123' }],
  ] as const) {
    const { app, context, messages } = dashboard();
    openReplacement(app, row);
    const { requests, confirms } = await saveWith(app, context, ok);
    assert.deepEqual(confirms, [], row.type);
    assert.deepEqual(requests, [{ url: '/api/connections/' + row.id, method: 'PUT', body: { name: row.name, config } }], row.type);
    assert.deepEqual(messages, ['Connection configuration replaced'], row.type);
    assert.equal(app.connectionModalOpen, false);
    assert.equal(app.connectionForm.apiToken + app.connectionForm.apiKey, '', 'the secret is cleared after the save');
  }
});

test('a 409 on a replacement asks to replace the configuration and resends with confirmSiteChange (JFSHD-142)', async () => {
  const { app, context, messages } = dashboard();
  openReplacement(app, unreadableFresh);
  const { requests, asked } = await saveWith(app, context, unreadableSiteConflict, true);
  assert.deepEqual(asked, [{
    title: 'Replace connection configuration',
    message: unreadableSiteConflict.data.error + '\n\nReplace the configuration anyway?',
    details: ['Rules using this connection: Service desk, HR', 'Synced pairs of this connection then resolve the same Freshworks ticket IDs on the site entered here'],
    confirmLabel: 'Replace configuration',
    tone: 'danger',
  }]);
  assert.deepEqual(requests.map(r => [r.method, r.url, r.body.confirmSiteChange, r.body.config.apiKey]), [
    ['PUT', '/api/connections/c-f', undefined, 'SECRET-TOKEN-123'],
    ['PUT', '/api/connections/c-f', true, 'SECRET-TOKEN-123'],
  ]);
  assert.equal('confirmSiteChange' in requests[0].body, false);
  assert.deepEqual(messages, ['Connection configuration replaced']);
  assert.equal(app.connectionModalOpen, false);
  assert.doesNotMatch(JSON.stringify([asked, messages, app.connectionFormError]), /SECRET/);
});

test('declining the replacement confirmation sends nothing more and keeps the dialog open (JFSHD-142)', async () => {
  const { app, context, messages } = dashboard();
  openReplacement(app, unreadableJira);
  // No rule uses this row, so the answer names none.
  const answer = { ...unreadableSiteConflict, data: { ...unreadableSiteConflict.data, usedBy: [] } };
  const { requests, asked } = await saveWith(app, context, answer, false);
  assert.deepEqual(asked.map(r => [r.title, r.confirmLabel]), [['Replace connection configuration', 'Replace configuration']]);
  assert.equal(requests.length, 1);
  assert.equal('confirmSiteChange' in requests[0].body, false);
  assert.equal(app.connectionFormError, unreadableSiteConflict.data.error);
  assert.equal(app.connectionModalOpen, true);
  assert.equal(app.connectionForm.unreadable, true);
  assert.equal(app.connectionForm.apiToken, '', 'the secret is cleared after a failed save');
  assert.deepEqual(messages, []);
});

test('a replacement without the secret shows the server message under the secret input (JFSHD-142)', async () => {
  for (const [row, field] of [[unreadableJira, 'apiToken'], [unreadableFresh, 'apiKey']] as const) {
    const { app, context, messages } = dashboard();
    openReplacement(app, row);
    app.connectionForm[field] = '   ';
    const message = `Enter the API ${row.type === 'jira' ? 'token' : 'key'}: the stored configuration of this connection cannot be read`;
    const { requests } = await saveWith(app, context, {
      ok: false, status: 400,
      data: { error: 'Invalid request body', details: { formErrors: [], fieldErrors: { config: [message] }, fields: { [`config.${field}`]: [message] } } },
    });
    assert.equal(field in requests[0].body.config, false, 'a blank secret is not sent');
    assert.deepEqual({ ...app.connectionFieldErrors }, { [field]: message });
    assert.equal(app.connectionFormError, 'Invalid request body');
    assert.equal(app.connectionModalOpen, true);
    assert.deepEqual(messages, []);
  }
});

test('pickers name an unreadable connection, disable it and never preselect it (JFSHD-142)', async () => {
  const { app, context } = dashboard();
  assert.equal(app.connectionLabel(unreadableJira), 'Jira A (cannot be read)');
  assert.equal(app.connectionLabel(unreadableFresh), 'Fresh A (cannot be read)');
  assert.equal(app.connectionLabel(readableJira), 'Jira B (acme.atlassian.net)');
  assert.equal(app.connectionLabel(readableFresh), 'Fresh B (acme.freshdesk.com)');

  context.app = app;
  for (const list of ['jiraConnections', 'freshConnections']) {
    const loop = html.indexOf(`<template x-for="c in ${list}" :key="c.id">`);
    assert.ok(loop > 0, list);
    const option = html.slice(loop, html.indexOf('</template>', loop)).match(/<option\b[^>]*>/);
    assert.ok(option, list);
    const disabled = option[0].match(/:disabled="([^"]*)"/);
    assert.ok(disabled, `${list}: the option binds :disabled`);
    assert.match(option[0], /x-text="connectionLabel\(c\)"/);
    for (const [c, expected] of [[unreadableJira, true], [readableJira, false], [unreadableFresh, true], [readableFresh, false]] as const) {
      context.scope = { c };
      assert.equal(vm.runInContext(`with (app) { with (scope) { (${disabled[1]}) } }`, context), expected, `${list}: ${c.id}`);
    }
  }

  // A new rule preselects the only connection of a kind, unless it cannot be read, and loads no metadata through it.
  const requests: string[] = [];
  context.apiRequest = async (url: string) => { requests.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  app.connections = [unreadableJira, readableFresh];
  app.openWizardNew();
  assert.deepEqual([app.wizardForm.jiraConnectionId, app.wizardForm.freshConnectionId], ['', 'c-s']);
  app.wizardOpen = false;
  app.connections = [readableJira, unreadableFresh];
  app.openWizardNew();
  assert.deepEqual([app.wizardForm.jiraConnectionId, app.wizardForm.freshConnectionId], ['c-r', '']);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(requests.length > 0, 'the editor loads its metadata');
  assert.equal(requests.some(url => /connectionId=c-[jf]\b/.test(url)), false, 'no request names an unreadable connection');
});

test('the connection test names the agent behind the key for Freshservice and Freshdesk', async () => {
  const cases: Array<[unknown, string]> = [
    [{ ok: true, agent: { id: 1, email: 'sync@example.com' } }, 'Connection works (authenticated as sync@example.com).'],
    [{ ok: true, agent: { id: 2, contact: { name: 'Sync Bot', email: 'bot@example.com' } } }, 'Connection works (authenticated as bot@example.com).'],
    [{ ok: true, agent: { id: 3, contact: { name: 'Sync Bot' } } }, 'Connection works (authenticated as Sync Bot).']
  ];
  for (const [body, text] of cases) {
    const { app, context } = dashboard();
    context.apiRequest = async () => response(body);
    await app.testConnectionById({ id: 'c1', name: 'C' });
    assert.equal(app.connectionNotices.c1.text, text);
  }
});
