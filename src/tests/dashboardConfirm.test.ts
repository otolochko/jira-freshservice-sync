import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { builtAsset, dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The one confirmation dialog (src/web/parts/confirm.ts, <dialog id="confirm-dialog"> in public/index.html) and the
// impact details each confirmation shows. The exact questions and the order of guards, confirmation and request are
// pinned by the suites of each area (dashboardWriteSafety, dashboardLinkStatus, dashboardManualLink, ...).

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
  const requests: Array<{ method: string; url: string }> = [];
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url });
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  app.notify = () => {};
  return { app, context, requests };
}

/** A stand-in for the <dialog> element: showModal() and close() toggle `open`, like the browser's. */
function fakeDialog() {
  const calls: string[] = [];
  return {
    open: false,
    calls,
    showModal() { this.open = true; calls.push('showModal'); },
    close() { this.open = false; calls.push('close'); },
  };
}

function withDialog() {
  const d = dashboard();
  const dialog = fakeDialog();
  d.app.$refs = { confirmDialog: dialog };
  return { ...d, dialog };
}

const question = { title: 'Delete things', message: 'Delete them?\n\nThey are gone after this.', details: ['3 things'], confirmLabel: 'Delete', tone: 'danger' };

// --- askConfirm / answerConfirm ----------------------------------------------

test('askConfirm fills the dialog, opens it modal and resolves true on a yes', async () => {
  const { app, dialog } = withDialog();
  const answer = app.askConfirm(question);
  assert.deepEqual(plain(app.confirmDialog), { ...question, cancelLabel: 'Cancel' });
  assert.deepEqual(dialog.calls, ['showModal']);
  app.answerConfirm(true);
  assert.equal(await answer, true);
  assert.deepEqual(dialog.calls, ['showModal', 'close']);
  assert.equal(dialog.open, false);
});

test('answerConfirm(false) resolves false and closes the dialog', async () => {
  const { app, dialog } = withDialog();
  const answer = app.askConfirm(question);
  app.answerConfirm(false);
  assert.equal(await answer, false);
  assert.equal(dialog.open, false);
});

test('askConfirm fills defaults for the optional fields', () => {
  const { app } = withDialog();
  void app.askConfirm({ title: 'T', message: 'M' });
  assert.deepEqual(plain(app.confirmDialog), { title: 'T', message: 'M', details: [], confirmLabel: 'Confirm', cancelLabel: 'Cancel', tone: 'default' });
  app.answerConfirm(false);
});

test('a second question answers the first no and keeps the dialog open', async () => {
  const { app, dialog } = withDialog();
  const first = app.askConfirm(question);
  const second = app.askConfirm({ title: 'Second', message: 'Again?' });
  assert.equal(await first, false);
  assert.equal(app.confirmDialog.title, 'Second');
  assert.deepEqual(dialog.calls, ['showModal'], 'an open dialog is not opened twice');
  app.answerConfirm(true);
  assert.equal(await second, true);
});

test('without the dialog element the answer is no, so nothing that needs a yes happens', async () => {
  const { app, requests } = dashboard();
  assert.equal(await app.askConfirm(question), false, '$refs not set');
  app.$refs = {};
  assert.equal(await app.askConfirm(question), false, 'no confirmDialog ref');
  app.integrations = [{ id: 'i1', name: 'Rule', enabled: true }];
  await app.deleteIntegration('i1');
  assert.deepEqual(requests.filter(r => r.method !== 'GET'), []);
});

test('closing the dialog (Esc) answers no; answers after the first change nothing', async () => {
  const { app, dialog } = withDialog();
  const answer = app.askConfirm(question);
  dialog.open = false; // the browser closed it (Esc), then @close calls answerConfirm(false)
  app.answerConfirm(false);
  app.answerConfirm(true);
  assert.equal(await answer, false);
  assert.deepEqual(dialog.calls, ['showModal'], 'a closed dialog is not closed again');

  const next = app.askConfirm(question);
  app.answerConfirm(true);
  app.answerConfirm(false);
  assert.equal(await next, true);
  assert.deepEqual(dialog.calls, ['showModal', 'showModal', 'close']);
});

test('each dashboard object has its own open question', async () => {
  const first = withDialog();
  const second = vm.runInContext('syncApp()', first.context);
  second.$refs = { confirmDialog: fakeDialog() };
  const answer = first.app.askConfirm(question);
  second.answerConfirm(true);
  first.app.answerConfirm(false);
  assert.equal(await answer, false);
});

// --- Markup ------------------------------------------------------------------

/** The open tags of public/index.html with their attributes, the number of enclosing <dialog>s and the id of the innermost one. */
function tags() {
  const found: Array<{ name: string; attrs: Record<string, string>; dialogDepth: number; inDialog: string | null }> = [];
  const dialogs: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, dialogDepth: dialogs.length, inDialog: dialogs.at(-1) ?? null });
      if (name === 'dialog') dialogs.push(attrs.id);
    },
    onclosetag(name) {
      if (name === 'dialog') dialogs.pop();
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

test('the confirmation is one top-level <dialog>, after the other dialogs, labelled and described', () => {
  const all = tags();
  const dialogs = all.filter(t => t.name === 'dialog');
  const confirmDialogs = dialogs.filter(t => t.attrs['x-ref'] === 'confirmDialog');
  assert.equal(confirmDialogs.length, 1);
  const dialog = confirmDialogs[0];
  assert.equal(dialog.attrs.id, 'confirm-dialog');
  assert.equal(dialog.dialogDepth, 0, 'never nested in another dialog');
  assert.equal(dialogs.at(-1), dialog, 'placed after the other dialogs');
  assert.ok(dialogs.length >= 7);
  assert.equal(dialog.attrs.role, 'alertdialog');
  const inside = all.filter(t => t.inDialog === 'confirm-dialog');
  const title = inside.find(t => t.attrs.id === dialog.attrs['aria-labelledby']);
  const message = inside.find(t => t.attrs.id === dialog.attrs['aria-describedby']);
  assert.equal(title?.attrs['x-text'], 'confirmDialog.title');
  assert.equal(message?.attrs['x-text'], 'confirmDialog.message');
  assert.match(message!.attrs.class, /\bwhitespace-pre-line\b/, 'blank lines of the question are kept');
  const list = inside.find(t => t.attrs['x-show'] === 'confirmDialog.details.length > 0');
  assert.ok(list, 'the impact list is shown only when there are details');
  assert.ok(inside.some(t => t.name === 'template' && /\bin confirmDialog\.details$/.test(t.attrs['x-for'] || '')));
  assert.equal(inside.some(t => /\btransition-all\b/.test(t.attrs.class || '')), false);
});

test('Esc, the backdrop and Cancel answer no; only the confirm button answers yes; Cancel has the focus', () => {
  const inside = tags().filter(t => t.inDialog === 'confirm-dialog');
  const dialog = tags().find(t => t.attrs.id === 'confirm-dialog')!;
  assert.equal(dialog.attrs['@close'], '$el.open || answerConfirm(false)');
  // The .self modifier: only a click on the dialog itself (its backdrop), never one inside the panel, answers no.
  assert.equal(dialog.attrs['@click.self'], 'answerConfirm(false)');
  assert.equal(dialog.attrs['@click'], undefined);
  const buttons = inside.filter(t => t.name === 'button');
  assert.deepEqual(buttons.map(b => [b.attrs['@click'], 'autofocus' in b.attrs, b.attrs['x-text']]), [
    ['answerConfirm(false)', true, 'confirmDialog.cancelLabel'],
    ['answerConfirm(true)', false, 'confirmDialog.confirmLabel'],
  ]);
  // Destructive is the secondary button in rose text, never a red fill; the default is the primary button.
  assert.equal(buttons[1].attrs[':class'], "confirmDialog.tone === 'danger' ? 'bg-card hover:bg-rose-500/10 text-rose-400 border border-slate-700' : 'bg-fg hover:bg-fg/90 text-canvas'");
});

test('the @close and backdrop expressions answer only the question that is open', async () => {
  const { app, context, dialog } = withDialog();
  const dialogTag = tags().find(t => t.attrs.id === 'confirm-dialog')!;
  const run = (expression: string, scope: Record<string, unknown>) => {
    context.app = app;
    context.scope = scope;
    return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
  };

  // A close event that arrives after a newer question reopened the dialog is ignored.
  const answer = app.askConfirm(question);
  run(dialogTag.attrs['@close'], { $el: dialog });
  dialog.open = false;
  run(dialogTag.attrs['@close'], { $el: dialog });
  assert.equal(await answer, false);

  // Alpine's .self modifier runs the handler only when the click's target is the dialog itself.
  const backdrop = (event: { target: unknown }) => { if (event.target === dialog) run(dialogTag.attrs['@click.self'], { $el: dialog }); };
  const again = app.askConfirm(question);
  backdrop({ target: {} });
  assert.equal(dialog.open, true, 'a click inside the panel keeps the dialog open');
  backdrop({ target: dialog });
  assert.equal(await again, false);
});

// --- No browser confirm() left -----------------------------------------------

const BROWSER_CONFIRM = /(?<![\w$])confirm\s*\(/;

test('no confirm() or window.confirm() remains in the dashboard code, the pages or the shipped bundle', () => {
  const files = (readdirSync('src/web', { recursive: true }) as string[])
    .filter(name => name.endsWith('.ts'))
    .map(name => path.join('src/web', name));
  assert.ok(files.length > 20);
  for (const name of [...files, 'public/index.html', 'public/login.html']) {
    assert.doesNotMatch(readFileSync(name, 'utf8'), BROWSER_CONFIRM, name);
  }
  assert.doesNotMatch(builtAsset('dashboard'), BROWSER_CONFIRM);
  assert.doesNotMatch(builtAsset('login'), BROWSER_CONFIRM);
});

// --- Impact details of each confirmation ---------------------------------------

/** Runs `action` with a recording askConfirm that answers no; returns the one question and the requests sent. */
async function ask(setup: (app: any) => void, action: (app: any) => Promise<unknown>) {
  const d = dashboard();
  for (const name of Object.keys(d.app)) {
    if (/^fetch[A-Z]/.test(name) && typeof d.app[name] === 'function') d.app[name] = async () => true;
  }
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  setup(d.app);
  await action(d.app);
  assert.equal(asked.length, 1, 'asked once');
  return { request: plain(asked[0]), requests: d.requests };
}

const rule = { id: 'i1', name: 'Service desk', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS' };
const pair = { id: 'l1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105, state: 'ACTIVE', pending: [], missingRemote: null };

test('deleting a rule names it and lists what is deleted and what stays', async () => {
  const { request, requests } = await ask(app => { app.integrations = [rule]; }, app => app.deleteIntegration('i1'));
  assert.deepEqual(requests, []);
  assert.deepEqual([request.title, request.confirmLabel, request.tone], ['Delete integration rule', 'Delete rule', 'danger']);
  assert.deepEqual(request.details, [
    'Rule: Service desk (enabled)',
    'Deleted: its synced pairs with their sub-task, comment and attachment records',
    'Deleted: its queued and failed sync jobs, creation intents, side-effect reservations and ignored records',
    'Deleted: its migration history and polling checkpoints',
    'Kept: the Jira issues and Freshworks tickets themselves, and the audit logs',
    'Kept: the rule\'s change history, with the deletion as its last revision',
  ]);
});

test('restoring a rule revision says what it keeps and that it does not undo writes in Jira or Freshworks (JFSHD-127)', async () => {
  const revision = { version: 2, kind: 'UPDATE', actor: 'system', summary: 'Changed: Field mappings', note: null, restoredVersion: null, createdAt: '2026-12-01 10:00:00', changes: [], restorable: true };
  const { request, requests } = await ask(app => { app.ruleHistoryRule = { ...rule, enabled: false }; app.ruleHistoryCurrentVersion = 4; }, app => app.restoreRevision(revision));
  assert.deepEqual(requests, []);
  assert.deepEqual([request.title, request.message, request.confirmLabel], ['Restore revision', 'Restore version 2 of Service desk?', 'Restore v2']);
  assert.equal(request.tone, undefined, 'the default tone: a restore is an ordinary save, nothing is deleted');
  assert.deepEqual(request.details, [
    'Restores the mappings, filters and options of v2',
    'Keeps the current connections, config slug, folder and tags, and on/off state (disabled)',
    'Writes nothing to Jira or Freshworks and does not undo changes already made there',
    'Synced pairs whose field, status, priority or user mappings differ are sent again when each is next synced; template and transition changes affect only later writes',
    'Saved as a new version (v5); the history is kept',
  ]);
});

test('clearing field mappings counts them and says nothing is saved yet', async () => {
  const { request } = await ask(app => { app.wizardForm = { fieldMappings: [{}, {}] }; }, app => app.clearFieldMappings());
  assert.deepEqual([request.title, request.confirmLabel, request.tone], ['Clear field mappings', 'Clear mappings', 'danger']);
  assert.deepEqual(request.details, ['Removed: 2 field mappings with their value mappings and settings', 'Nothing is saved until you save the rule']);
});

test('migration history: one task shows its rule, direction, status and items; clearing counts the finished tasks', async () => {
  const task = { id: 't1', integrationId: 'i1', direction: 'JIRA_TO_FRESH', status: 'COMPLETED', totalItems: 12, processedItems: 12, successItems: 10, failedItems: 2 };
  const one = await ask(app => { app.integrations = [rule]; app.migrationTasks = [task]; }, app => app.deleteMigrationTask('t1'));
  assert.deepEqual([one.request.title, one.request.confirmLabel, one.request.tone], ['Delete migration task', 'Delete task', 'danger']);
  assert.deepEqual(one.request.details, [
    'Service desk · Jira → Freshworks · Completed',
    '12 items: 10 succeeded, 2 failed',
    'Only the history entry is removed; the synced pairs and the records the migration created stay',
  ]);
  const fromDetails = await ask(app => { app.integrations = [rule]; app.selectedMigrationTask = { ...task, id: 't9', status: 'FAILED', totalItems: 1, successItems: 0, failedItems: 1 }; }, app => app.deleteMigrationTask('t9'));
  assert.deepEqual(fromDetails.request.details.slice(0, 2), ['Service desk · Jira → Freshworks · Failed', '1 item: 0 succeeded, 1 failed']);

  const statuses = ['COMPLETED', 'FAILED', 'CANCELLED', 'RUNNING', 'QUEUED'];
  const all = await ask(app => { app.migrationTasks = statuses.map((status, i) => ({ ...task, id: 't' + i, status })); }, app => app.clearMigrationHistory());
  assert.deepEqual([all.request.title, all.request.confirmLabel], ['Clear migration history', 'Clear history']);
  assert.deepEqual(all.request.details, [
    'Removed: 3 migration tasks (completed, failed or cancelled)',
    'Kept: queued, running, paused and cancelling tasks, the synced pairs and the records the migrations created',
  ]);
  const resumable = await ask(app => { app.migrationTasks = [{ ...task, retryableItems: 2 }, { ...task, id: 't2', status: 'FAILED', resumable: true }, { ...task, id: 't3', status: 'CANCELLED' }]; }, app => app.clearMigrationHistory());
  assert.deepEqual(resumable.request.details, [
    'Removed: 3 migration tasks (completed, failed or cancelled)',
    '2 of them can still be resumed or retried, but not after this',
    'Kept: queued, running, paused and cancelling tasks, the synced pairs and the records the migrations created',
  ]);

  // The list holds only the newest 50 tasks, while the clear removes every finished one: a full list gives a lower bound.
  const full = await ask(app => { app.migrationTasks = Array.from({ length: 50 }, (_, i) => ({ ...task, id: 't' + i, status: i < 2 ? 'RUNNING' : 'COMPLETED' })); },
    app => app.clearMigrationHistory());
  assert.equal(full.request.details[0], 'Removed: at least 48 migration tasks (completed, failed or cancelled)');
  const below = await ask(app => { app.migrationTasks = Array.from({ length: 49 }, (_, i) => ({ ...task, id: 't' + i })); }, app => app.clearMigrationHistory());
  assert.equal(below.request.details[0], 'Removed: 49 migration tasks (completed, failed or cancelled)');
});

test('deleting a notification names its channel and warns when it is the only enabled destination', async () => {
  const record = { id: 'n1', name: 'Ops', enabled: true, channel: 'SLACK', webhookConfigured: true, webhookUrlMasked: 'https://hooks.slack.com/…/abcd' };
  const last = await ask(app => { app.notificationRecords = [record, { ...record, id: 'n2', enabled: false }]; }, app => app.deleteNotification(record));
  assert.deepEqual([last.request.title, last.request.confirmLabel, last.request.tone], ['Delete notification', 'Delete notification', 'danger']);
  assert.deepEqual(last.request.details, [
    'Channel: Slack (https://hooks.slack.com/…/abcd)',
    'This is the only enabled alert destination: after deleting it, sync failures raise no alerts',
  ]);
  const another = await ask(app => { app.notificationRecords = [record, { ...record, id: 'n2' }]; }, app => app.deleteNotification(record));
  assert.deepEqual(another.request.details, ['Channel: Slack (https://hooks.slack.com/…/abcd)']);
});

test('dismissing all failed jobs counts them and points to Retry instead', async () => {
  const { request } = await ask(app => { app.stats.queueFailedCount = 1; }, app => app.dismissFailedJobs());
  assert.equal(request.message, 'Dismiss 1 failed job? They are deleted from the queue and will not be retried.');
  assert.deepEqual([request.title, request.confirmLabel, request.tone], ['Dismiss failed jobs', 'Dismiss jobs', 'danger']);
  assert.deepEqual(request.details, ['Deleted: 1 failed job of every rule', 'Kept: their audit log entries; Retry all failed requeues them instead']);
});

test('unlink and retire list the unfinished work and, on the Inbox, the failed jobs it lists among the jobs that are deleted', async () => {
  // The Inbox counts the pair's FAILED poll and resync jobs; the server also deletes its pending jobs and manual pushes.
  const inboxRow = { ...pair, pending: [{ kind: 'POST_CREATE' }], failedJobs: 2, jobs: [] };
  const unlink = await ask(app => { app.integrations = [rule]; }, app => app.unlinkLink(inboxRow));
  assert.deepEqual([unlink.request.title, unlink.request.confirmLabel, unlink.request.tone], ['Unlink pair', 'Unlink', 'danger']);
  assert.deepEqual(unlink.request.details, ['Dropped: The initial Jira status transition has not been applied yet',
    'Deleted: the pending and failed queue jobs of this pair, including 2 failed sync jobs listed in the Inbox']);
  const plainRow = await ask(() => {}, app => app.unlinkLink(pair));
  assert.deepEqual(plainRow.request.details, []);

  const retire = await ask(() => {}, app => app.retireLink({ ...pair, state: 'MISSING_REMOTE', failedJobs: 1, jobs: [] }));
  assert.deepEqual([retire.request.title, retire.request.confirmLabel, retire.request.tone], ['Retire pair', 'Retire pair', 'danger']);
  assert.deepEqual(retire.request.details, ['Deleted: the pending and failed queue jobs of this pair, including 1 failed sync job listed in the Inbox']);
});

test('linking pairs from a CSV file names the connections, what is left alone, the other rows and a rule that is on (JFSHD-185)', async () => {
  const row = (i: number, outcome: string) => ({ row: i + 2, jiraKey: 'SD-' + i, freshTicketId: String(100 + i), outcome, reason: '', fileProblem: false, jiraIssueId: '', jiraUrl: null, freshUrl: null });
  const { request, requests } = await ask(app => {
    app.integrations = [rule];
    app.connections = [
      { id: 'j', name: 'Acme Jira', type: 'jira', usedBy: [], config: { baseUrl: 'https://acme.atlassian.net/' } },
      { id: 'f', name: 'Acme Desk', type: 'fresh', usedBy: [], config: { domain: 'acme.freshservice.com' } },
    ];
    Object.assign(app.csvLink, { integrationId: 'i1', basis: 'b1', rows: [row(1, 'READY'), row(2, 'READY'), row(3, 'CONFLICT'), row(4, 'ALREADY_LINKED')] });
  }, app => app.confirmCsvLink());
  assert.deepEqual(requests, []);
  assert.deepEqual([request.title, request.confirmLabel, request.tone], ['Link 2 pairs', 'Link 2 pairs', undefined]);
  assert.equal(request.message, 'Sync Hub links 2 Jira issues with their Freshworks tickets under the rule "Service desk". Nothing is written to Jira or Freshworks.');
  assert.deepEqual(request.details, [
    'Jira: Acme Jira (acme.atlassian.net)',
    'Freshworks: Acme Desk (acme.freshservice.com)',
    'Existing comments, notes and attachments count as already synced and are not copied',
    'Differences between the two records stay as they are; later changes sync by the rule',
    'Sync Hub checked that the records exist, not that they belong together. There is no bulk undo: pairs are unlinked one by one',
    "The rule's JQL and trigger filters were not checked: later changes of a record that does not match them can be skipped",
    '2 other rows are left out',
    'This rule is on: a record that changes before its row is linked can get a new copy on the other side',
  ]);
});

test('rejecting an uncertain creation names the marker, source and rule, what the next sync does and the failed jobs it deletes', async () => {
  const intent = { integrationId: 'i1', integrationName: 'Service desk', ruleEnabled: true, ruleDirection: 'BIDIRECTIONAL', direction: 'JIRA_TO_FRESH',
    sourceId: 'SD-1', sourceUrl: null, marker: 'syncintenta', createdAt: '2026-11-30T10:00:00.000Z', failedJobs: 0, jobs: [] };
  const queued = await ask(() => {}, app => app.rejectInboxIntent(intent));
  assert.deepEqual(queued.requests, []);
  assert.deepEqual([queued.request.title, queued.request.confirmLabel, queued.request.tone], ['Reject uncertain creation', 'Reject and allow retry', 'danger']);
  // The server deletes every failed job of the record in the rule (also MANUAL_SYNC ones listed on their own).
  assert.deepEqual(queued.request.details, ['Marker: syncintenta', 'Source: Jira SD-1', 'Rule: Service desk', 'The next sync creates the record again with the same marker',
    'Deleted: the failed sync jobs of this record']);
  const idle = await ask(() => {}, app => app.rejectInboxIntent({ ...intent, direction: 'FRESH_TO_JIRA', sourceId: '105', ruleEnabled: false, failedJobs: 3 }));
  assert.deepEqual(idle.request.details, ['Marker: syncintenta', 'Source: Freshworks ticket #105', 'Rule: Service desk',
    'Nothing is queued: the rule is disabled or does not sync this direction', 'Deleted: the failed sync jobs of this record (3 listed under it)']);
});

test('connections: the site change names the rules using it; deleting names the rules that block it', async () => {
  const connection = { id: 'c1', name: 'Jira', type: 'jira', usedBy: [{ id: 'i1', name: 'Service desk' }, { id: 'i2', name: 'HR' }], config: { baseUrl: 'https://acme.atlassian.net' } };
  const d = dashboard();
  d.app.fetchConnections = async () => {};
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  d.app.connections = [{ ...connection }];
  d.app.openConnectionModal('jira', connection);
  d.context.apiRequest = async () => ({ ok: false, status: 409, json: async () => ({
    error: 'The site changes', requiresConfirmation: true, usedBy: [{ id: 'i1', name: 'Service desk' }, { id: 'i3', name: 'Facilities' }],
  }) });
  await d.app.saveConnection();
  assert.deepEqual(plain(asked.map(r => [r.title, r.message, r.confirmLabel, r.tone, r.details])), [[
    'Change connection site', 'The site changes\n\nChange the site anyway?', 'Change site', 'danger',
    ['Rules using this connection: Service desk, Facilities', 'These rules changed after this page was loaded',
      'Synced pairs of this connection then resolve the same Jira issue keys on the new site'],
  ]]);
  assert.equal(d.app.connectionFormError, 'The site changes');

  const used = await ask(() => {}, app => app.deleteConnection(connection));
  assert.deepEqual([used.request.title, used.request.confirmLabel, used.request.tone], ['Delete connection', 'Delete connection', 'danger']);
  assert.deepEqual(used.request.details, ['Used by: Service desk, HR', 'The server refuses to delete it until these rules use another connection']);
  const unused = await ask(() => {}, app => app.deleteConnection({ ...connection, usedBy: [] }));
  assert.deepEqual(unused.request.details, ['No integration rule uses it', 'Deleted: its stored credentials and any maintenance windows planned for it']);
});
