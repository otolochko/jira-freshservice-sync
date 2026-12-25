import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { parseDocument } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// A zone with a half-hour offset, so a Since value read as local time and one read as UTC differ on every machine (CI
// runs in UTC). Each test file runs in its own process; Node applies a runtime change of TZ to Date in its vm contexts.
process.env.TZ = 'Asia/Kolkata';

// Reconcile links after a restore on the Bulk migration tab (JFSHD-134, src/web/parts/migration.ts): the card, its
// confirmation and request, and how reconcile tasks read in the task list, the details dialog and the delete question.
// Below them, resumable migrations (JFSHD-164): pause, resume and retry, and the record list of a task in the dialog.
// The requests themselves are also pinned in dashboardWriteSafety.

type Answer = { ok?: boolean; status?: number; data?: unknown };

function dashboard(handler: (url: string) => Answer = () => ({ data: { success: true } })) {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {}, scrollTo: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  context.app = app;
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  const confirms: Array<{ title: string; message: string; details?: string[]; confirmLabel?: string; tone?: string }> = [];
  const answer = { value: true };
  app.askConfirm = async (request: (typeof confirms)[number]) => { confirms.push(request); return answer.value; };
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const respond = { value: handler };
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    requests.push({ method: init.method || 'GET', url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    const { ok = true, status = 200, data } = respond.value(url);
    return { ok, status, json: async () => { if (data === undefined) throw new Error('not json'); return data; } };
  };
  return { app, context, notices, confirms, answer, requests, respond };
}

const rule = { id: 'i1', name: 'Service desk', enabled: false, jiraProjectKey: 'SD', jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL' };
const enabledRule = { ...rule, id: 'i2', name: 'Live rule', enabled: true };

// --- Markup -------------------------------------------------------------------

type Node = { type: string; name?: string; attribs?: Record<string, string>; children?: Node[]; data?: string };
const documentRoot = parseDocument(html) as unknown as Node;

function findAll(node: Node, match: (el: Node) => boolean, found: Node[] = []): Node[] {
  if (node.type === 'tag' && match(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, match, found);
  return found;
}

function find(match: (attrs: Record<string, string>, el: Node) => boolean): Node {
  const found = findAll(documentRoot, el => match(el.attribs ?? {}, el));
  assert.equal(found.length, 1, 'exactly one element matches');
  return found[0];
}

function evaluate(context: vm.Context, expression: string, scope: Record<string, unknown> = {}): unknown {
  context.scope = scope;
  return vm.runInContext(`with (app) { with (scope) { (${expression}) } }`, context);
}

/**
 * The text a subtree shows for the current state, as Alpine renders it: elements whose `x-show` or `x-if` is false are
 * left out, `x-for` repeats its content per item, `x-text` replaces the content.
 */
function visibleText(context: vm.Context, node: Node, scope: Record<string, unknown> = {}): string[] {
  if (node.type === 'text') return node.data!.trim() ? [node.data!.trim()] : [];
  if (node.type !== 'tag') return [];
  const attrs = node.attribs ?? {};
  if (attrs['x-show'] && !evaluate(context, attrs['x-show'], scope)) return [];
  if (attrs['x-if'] && !evaluate(context, attrs['x-if'], scope)) return [];
  const children = (inner: Record<string, unknown>) => (node.children ?? []).flatMap(child => visibleText(context, child, inner));
  if (attrs['x-for']) {
    const loop = /^\(?\s*(\w+)(?:\s*,\s*(\w+))?\s*\)?\s+in\s+(.+)$/.exec(attrs['x-for'])!;
    const items = evaluate(context, loop[3], scope) as unknown[];
    return items.flatMap((item, index) => children({ ...scope, [loop[1]]: item, ...(loop[2] ? { [loop[2]]: index } : {}) }));
  }
  if (attrs['x-text'] !== undefined) return [String(evaluate(context, attrs['x-text'], scope))];
  return children(scope);
}

test('the card lists every rule and disables the action for an enabled rule with the hint "Disable the rule first"', () => {
  const { app, context } = dashboard();
  app.integrations = [rule, enabledRule];
  assert.equal(app.reconcileBlocked, 'Select a rule', 'no rule is chosen by default');
  app.reconcileForm.integrationId = 'i2';
  assert.equal(app.reconcileBlocked, 'Disable the rule first');
  app.reconcileForm.integrationId = 'i1';
  assert.equal(app.reconcileBlocked, '');
  app.reconcileForm.integrationId = 'gone';
  assert.equal(app.reconcileBlocked, 'Select a rule', 'a rule deleted meanwhile');

  // Every rule is offered, an enabled one marked as such.
  const select = find(a => a['x-model'] === 'reconcileForm.integrationId');
  assert.equal(select.name, 'select');
  const loop = findAll(select, el => el.name === 'template')[0];
  assert.equal(loop.attribs!['x-for'], 'item in integrations', 'not filtered: enabled rules are listed too');
  app.reconcileForm.integrationId = 'i1';
  assert.deepEqual(visibleText(context, select), ['Select a rule', 'Service desk', 'Live rule (enabled)']);
  const option = findAll(loop, el => el.name === 'option')[0];
  assert.equal(option.attribs![':selected'], 'item.id === reconcileForm.integrationId');

  // The button and its hint.
  const button = find(a => a['@click'] === 'startReconcile()');
  const hint = find(a => a['x-text'] === 'reconcileBlocked');
  assert.equal(button.attribs![':disabled'], '!!reconcileBlocked || isReconciling');
  assert.equal(button.attribs![':title'], 'reconcileBlocked');
  assert.equal(evaluate(context, button.attribs![':disabled']), false);
  assert.deepEqual(visibleText(context, hint), []);
  assert.deepEqual(visibleText(context, button), ['Reconcile links']);
  app.reconcileForm.integrationId = 'i2';
  assert.equal(evaluate(context, button.attribs![':disabled']), true);
  assert.deepEqual(visibleText(context, hint), ['Disable the rule first']);
  app.reconcileForm.integrationId = 'i1';
  app.isReconciling = true;
  assert.equal(evaluate(context, button.attribs![':disabled']), true, 'while the request runs');
  app.isReconciling = false;

  // Since: a datetime-local read in the zone the dashboard shows dates in, and its hint.
  const since = find(a => a['x-model'] === 'reconcileForm.since');
  assert.equal(since.attribs!.type, 'datetime-local');
  const label = find((a, el) => el.name === 'label' && a.for === 'reconcile-since');
  assert.equal(since.attribs!.id, 'reconcile-since');
  assert.deepEqual(visibleText(context, label), ['Since', '(local time, optional)']);
  app.setTimeZone('utc');
  assert.deepEqual(visibleText(context, label), ['Since', '(UTC, optional)']);
  assert.ok(html.includes('>The time of the backup (backup file names are in UTC); required when the rule was never polled in this database<'));
});

test('startReconcile on an enabled or missing rule asks nothing and sends nothing', async () => {
  const d = dashboard();
  d.app.integrations = [rule, enabledRule];
  d.app.reconcileForm.integrationId = 'i2';
  await d.app.startReconcile();
  d.app.reconcileForm.integrationId = '';
  await d.app.startReconcile();
  d.app.reconcileForm.integrationId = 'i1';
  d.app.reconcileForm.since = 'yesterday';
  await d.app.startReconcile();
  assert.deepEqual(d.confirms, []);
  assert.deepEqual(d.requests, []);
  assert.deepEqual(d.notices, [
    { text: 'Disable the rule first', type: 'error' },
    { text: 'Select a rule', type: 'error' },
    { text: 'Since must be a date and time', type: 'error' },
  ]);
});

test('startReconcile asks with what it does, then posts the window start read in the dashboard zone and reloads the task list', async () => {
  const d = dashboard(url => ({ status: url.endsWith('/reconcile-links') ? 202 : 200, data: url === '/api/migration/tasks' ? { tasks: [] } : { success: true, task: { id: 't1' } } }));
  d.app.integrations = [rule, enabledRule];
  d.app.reconcileForm.integrationId = 'i1';

  // Without Since the server starts 5 minutes before the rule's oldest polling checkpoint: the body is empty.
  await d.app.startReconcile();
  assert.deepEqual(plain(d.confirms[0]), {
    title: 'Reconcile links',
    message: 'Reconcile the links of Service desk?',
    details: [
      'Links only the pairs proven on both records, by the pairing comments or by the cross-reference fields',
      'Writes nothing to Jira or Freshworks: what both records hold now is recorded as synced, nothing is copied',
      'Checks the records updated since 5 minutes before the rule\'s oldest polling checkpoint',
      'Results per record go to Activity logs; the rule cannot be enabled until the task ends',
    ],
    confirmLabel: 'Reconcile links',
  });
  assert.equal(d.confirms[0].tone, undefined, 'the default tone: nothing is deleted');
  assert.deepEqual(d.requests, [
    { method: 'POST', url: '/api/integrations/i1/reconcile-links', body: {} },
    { method: 'GET', url: '/api/migration/tasks' },
  ]);
  assert.deepEqual(d.notices, [{ text: 'Link reconcile started for Service desk; results go to Activity logs', type: 'success' }]);
  assert.equal(d.app.isReconciling, false);

  // Local time (Asia/Kolkata, UTC+05:30) and UTC give different instants for the same wall clock.
  d.requests.length = 0;
  d.app.reconcileForm.since = '2026-12-01T10:30';
  await d.app.startReconcile();
  assert.deepEqual(d.requests[0].body, { since: '2026-12-01T05:00:00.000Z' });
  // The exact instant sent follows the formatted date, to compare with a backup file name (UTC).
  assert.equal(d.confirms[1].details![2], 'Checks the records updated since ' + d.app.formatDate('2026-12-01T05:00:00.000Z') + ' (2026-12-01T05:00:00.000Z)');
  d.app.setTimeZone('utc');
  d.app.reconcileForm.since = '2026-12-01T10:30:15';
  await d.app.startReconcile();
  assert.deepEqual(d.requests[2].body, { since: '2026-12-01T10:30:15.000Z' });
  assert.match(d.confirms[2].details![2], / UTC \(2026-12-01T10:30:15\.000Z\)$/, 'shown in the zone it was read in, then as sent');
});

test('a declined question sends nothing and leaves the button idle', async () => {
  const d = dashboard();
  d.answer.value = false;
  d.app.integrations = [rule];
  d.app.reconcileForm.integrationId = 'i1';
  await d.app.startReconcile();
  assert.equal(d.confirms.length, 1);
  assert.deepEqual(d.requests, []);
  assert.deepEqual(d.notices, []);
  assert.equal(d.app.isReconciling, false);
});

test('a refusal shows the server text and does not reload the task list', async () => {
  const d = dashboard();
  d.app.integrations = [rule];
  d.app.reconcileForm.integrationId = 'i1';
  for (const [status, error] of [
    [409, 'Disable the rule before reconciling its links'],
    [400, 'since is required: this rule has no polling checkpoint in this database; use the time of the backup'],
    [409, 'A historical migration or link reconcile is already running for this rule'],
  ] as const) {
    d.respond.value = () => ({ ok: false, status, data: { error } });
    await d.app.startReconcile();
    assert.deepEqual(d.notices.at(-1), { text: error, type: 'error' });
  }
  d.respond.value = () => ({ ok: false, status: 502 });
  await d.app.startReconcile();
  assert.deepEqual(d.notices.at(-1), { text: 'Failed to start the link reconcile', type: 'error' });
  assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), Array(4).fill('POST /api/integrations/i1/reconcile-links'));
  assert.equal(d.app.isReconciling, false);
});

// --- Reconcile tasks in the list, the details and the delete question --------------------------------------------

const createdAt = '2026-12-01 10:00:00';
const reconcileTask = {
  id: 'rec-0001-aaaa-bbbb', integrationId: 'i1', kind: 'RECONCILE', direction: 'BIDIRECTIONAL', query: '2026-12-01T05:00:00.000Z',
  status: 'COMPLETED', totalItems: 9, processedItems: 9, successItems: 4, failedItems: 2, errors: [], createdAt, updatedAt: createdAt,
  diagnostics: [
    { itemKey: 'SD-1 ↔ #12', status: 'SYNCED', reason: 'Linked by pairing token', timestamp: '2026-12-01T10:00:00Z' },
    { itemKey: 'SD-2', status: 'SKIPPED', reason: 'No pairing evidence', timestamp: '2026-12-01T10:00:00Z' },
    { itemKey: '#13', status: 'FAILED', reason: 'One-sided evidence (names SD-9)', timestamp: '2026-12-01T10:00:00Z' },
  ],
};
const migrationTask = {
  ...reconcileTask, id: 'mig-0001-aaaa-bbbb', kind: 'MIGRATION', direction: 'JIRA_TO_FRESH', query: 'project = SD',
  diagnostics: [{ itemKey: 'SD-1', status: 'SYNCED', reason: 'Created #12', timestamp: '2026-12-01T10:00:00Z' }],
};

test('the task list shows a reconcile task as Reconcile links with its direction, window start and linked / need review counts', () => {
  const { app, context } = dashboard();
  app.integrations = [rule];
  const rows = find(a => a['x-for'] === 'task in migrationTasks');

  app.migrationTasks = [reconcileTask];
  const reconcile = visibleText(context, rows);
  for (const text of ['Service desk', 'Reconcile links', 'Bidirectional', 'From ' + app.formatDate(reconcileTask.query), '4 linked', '3 skip', '2 need review']) {
    assert.ok(reconcile.includes(text), text);
  }
  assert.ok(!reconcile.some(text => /\bok\b|\berr\b|Default filter scope/.test(text)), reconcile.join(' | '));
  app.migrationTasks = [{ ...reconcileTask, successItems: 0, failedItems: 0, processedItems: 0 }];
  const empty = visibleText(context, rows);
  assert.ok(empty.includes('0 linked') && empty.includes('0 need review'), empty.join(' | '));
  // Task errors (an incomplete listing, an unknown bot id) are no records to review: they read as errors.
  const listingFailed = ['Freshworks listing failed: HTTP 500', 'Freshworks listing incomplete at 2026-12-01T05:00:00.000Z; run reconcile again'];
  app.migrationTasks = [{ ...reconcileTask, status: 'FAILED', failedItems: 0, errors: listingFailed }];
  const errorsOnly = visibleText(context, rows);
  assert.ok(errorsOnly.includes('2 err') && !errorsOnly.some(text => /need review/.test(text)), errorsOnly.join(' | '));
  app.migrationTasks = [{ ...reconcileTask, failedItems: 1, errors: listingFailed }];
  const both = visibleText(context, rows);
  assert.ok(both.includes('1 need review') && !both.includes('2 err'), both.join(' | '));

  // A migration task reads as before.
  app.migrationTasks = [migrationTask, { ...migrationTask, id: 'legacy-row', kind: undefined, successItems: 0, failedItems: 0 }];
  const migration = visibleText(context, rows);
  for (const text of ['Jira ⟶ Freshworks', 'project = SD', '4 ok', '2 err', '0 ok', '0 err']) assert.ok(migration.includes(text), text);
  assert.ok(!migration.includes('Reconcile links'));
});

test('the details dialog of a reconcile task words its counts as linked / need review and offers no rerun', () => {
  const { app, context } = dashboard();
  app.integrations = [rule];
  const dialog = find(a => a.id === 'migration-details-dialog');

  app.openMigrationDetails(reconcileTask);
  const reconcile = visibleText(context, dialog);
  for (const text of ['Reconcile links:', 'Bidirectional', 'Records updated', 'From ' + app.formatDate(reconcileTask.query), 'Linked', 'Need review',
    'Needs review', 'Skipped', 'Link reconcile finished. The result of each record is in Activity logs.', 'Delete Task']) {
    assert.ok(reconcile.includes(text), text);
  }
  for (const text of ['Synced OK', 'Synced', 'SYNCED', 'Failed', 'Load into Form / Rerun', 'Copy Query', 'Migration task:']) {
    assert.ok(!reconcile.includes(text), text);
  }
  app.selectedMigrationTask = { ...reconcileTask, status: 'CANCELLED' };
  assert.ok(visibleText(context, dialog).includes('Link reconcile was cancelled. The links it made are kept.'));
  app.selectedMigrationTask = { ...reconcileTask, status: 'FAILED' };
  assert.ok(visibleText(context, dialog).includes('Link reconcile failed. The links it made are kept; see Activity logs.'));
  // A cancel waits for the record being checked (JFSHD-152): the dialog says so and offers no delete.
  app.selectedMigrationTask = { ...reconcileTask, status: 'CANCELLING' };
  const cancelling = visibleText(context, dialog);
  assert.ok(cancelling.includes('CANCELLING'));
  assert.ok(cancelling.includes('Cancelling. The record being checked finishes first; the rule cannot be enabled until the task shows CANCELLED.'));
  assert.ok(!cancelling.includes('Delete Task'));
  app.selectedMigrationTask = { ...reconcileTask, kind: 'MIGRATION', status: 'CANCELLING' };
  assert.ok(visibleText(context, dialog).includes('Cancelling. The item being synchronized finishes first; the rule cannot be deleted or moved to other connections until the task shows CANCELLED.'));
  app.selectedMigrationTask = { ...reconcileTask, status: 'FAILED' };

  // The review KPI counts records only; task errors alone read as errors.
  const kpi = find((a, el) => el.name === 'div' && a['@click'] === "showMigrationItems('FAILED')");
  assert.deepEqual(visibleText(context, kpi), ['Need review', '2']);
  app.selectedMigrationTask = { ...reconcileTask, status: 'FAILED', failedItems: 0, errors: ['Freshworks listing failed: HTTP 500', 'Freshworks listing incomplete'] };
  assert.deepEqual(visibleText(context, kpi), ['Errors', '2']);
  app.selectedMigrationTask = { ...reconcileTask, failedItems: 0, errors: [] };
  assert.deepEqual(visibleText(context, kpi), ['Need review', '0']);
  app.selectedMigrationTask = { ...migrationTask, failedItems: 0, errors: ['HTTP 500'] };
  assert.deepEqual(visibleText(context, kpi), ['Failed', '1'], 'a migration task as before');

  // A migration task reads as before.
  app.openMigrationDetails(migrationTask);
  const migration = visibleText(context, dialog);
  for (const text of ['Migration task:', 'Jira ⟶ Freshworks', 'Executed JQL Query', 'project = SD', 'Synced OK', 'Failed', 'Synced', 'SYNCED',
    'Load into Form / Rerun', 'Copy Query', 'Migration completed successfully! No errors or unhandled exceptions occurred.']) {
    assert.ok(migration.includes(text), text);
  }
  assert.ok(!migration.includes('Linked') && !migration.includes('Need review'));
});

test('the task list and the details dialog read progress, skipped counts, diagnostics and errors through the migration part', () => {
  const { app, context } = dashboard();
  app.integrations = [rule];
  const dialog = find(a => a.id === 'migration-details-dialog');

  // Before any task is chosen the dialog still renders, and its counters read 0.
  assert.equal(app.selectedMigrationTask, null);
  assert.deepEqual(plain(app.migrationTask), {});
  assert.deepEqual(plain(app.migrationTaskErrors), []);
  assert.deepEqual(plain(app.migrationTaskDiagnostics), []);
  visibleText(context, dialog);
  const counter = (title: string) => visibleText(context, find((a, el) => el.name === 'div' && a.title === title));
  assert.deepEqual(counter('Click to view all items'), ['Total scope', '0']);
  assert.deepEqual(counter('Click to view all processed items'), ['Processed', '0']);
  assert.deepEqual(counter('Click to view skipped items & exact reasons'), ['Skipped', '0']);
  assert.deepEqual(visibleText(context, find((a, el) => el.name === 'div' && a['@click'] === "showMigrationItems('FAILED')")), ['Failed', '0']);

  // The progress bar: processed of total, capped at 100; with no total, full once any item ran.
  const bar = find(a => a[':style'] === "{ width: migrationProgress(task) + '%' }");
  const width = (task: object) => plain(evaluate(context, bar.attribs![':style'], { task }));
  assert.deepEqual(width({ totalItems: 4, processedItems: 1 }), { width: '25%' });
  assert.deepEqual(width({ totalItems: 2, processedItems: 5 }), { width: '100%' });
  assert.deepEqual(width({ totalItems: 0, processedItems: 3 }), { width: '100%' });
  assert.deepEqual(width({ totalItems: 0, processedItems: 0 }), { width: '0%' });

  // Skipped items never go below 0; a missing count reads as 0.
  assert.equal(app.migrationSkippedItems({ processedItems: 9, successItems: 4, failedItems: 2 }), 3);
  assert.equal(app.migrationSkippedItems({ processedItems: 1, successItems: 4, failedItems: 2 }), 0);
  assert.equal(app.migrationSkippedItems({}), 0);

  // Clear Finished shows once a task is completed, failed or cancelled (what POST /api/migration/clear removes).
  app.migrationTasks = [];
  assert.equal(app.hasFinishedMigrationTasks, false);
  app.migrationTasks = [{ ...migrationTask, status: 'RUNNING' }];
  assert.equal(app.hasFinishedMigrationTasks, false);
  app.migrationTasks = [{ ...migrationTask, status: 'RUNNING' }, { ...migrationTask, status: 'COMPLETED' }];
  assert.equal(app.hasFinishedMigrationTasks, true);

  // Diagnostics per status, their JSON copy, and the error filter (case-insensitive, untrimmed).
  app.openMigrationDetails({ ...reconcileTask, errors: ['Freshworks listing failed: HTTP 500', 'Jira search timed out'] });
  assert.deepEqual(['SYNCED', 'SKIPPED', 'FAILED'].map(status => app.migrationDiagnosticCount(status)), [1, 1, 1]);
  const copies: Array<[unknown, string]> = [];
  app.copyToClipboard = (text: unknown, message: string) => { copies.push([text, message]); };
  app.copyMigrationDiagnostics();
  assert.deepEqual(copies, [[JSON.stringify(reconcileTask.diagnostics, null, 2), 'Item diagnostics copied!']]);
  const errors = find(a => a['x-for'] === '(err, idx) in filteredMigrationErrors()');
  assert.deepEqual(visibleText(context, errors), ['Freshworks listing failed: HTTP 500', 'Jira search timed out']);
  app.migrationErrorSearch = 'http';
  assert.deepEqual(visibleText(context, errors), ['Freshworks listing failed: HTTP 500']);
  app.migrationErrorSearch = 'timed out ';
  assert.deepEqual(visibleText(context, errors), [], 'the filter text is not trimmed');
});

test('the task actions follow the server: Cancel for a running or pausing task, Delete for every stopped one, Clear Finished for what the clear removes', () => {
  // The server cancels only a task this process runs, RUNNING or PAUSING (404 otherwise, also for a CANCELLING one), deletes
  // every task but a RUNNING, PAUSING or CANCELLING one (409) and clears COMPLETED, FAILED and CANCELLED, never PAUSED. No
  // code writes QUEUED (tasks start RUNNING); a stored QUEUED row can only be deleted (JFSHD-166). A CANCELLING task offers
  // neither (JFSHD-152).
  const { app, context } = dashboard();
  app.integrations = [rule];
  const cancel = find(a => a['@click'] === 'cancelMigration(task.id)');
  const remove = find(a => a['@click'] === 'deleteMigrationTask(task.id)');
  const removeInDetails = find(a => a['@click'] === 'deleteMigrationTask(migrationTask.id)');
  const clear = find(a => a['@click'] === 'clearMigrationHistory()');
  const shown = (button: Node, scope: Record<string, unknown> = {}) => Boolean(evaluate(context, button.attribs!['x-show'], scope));

  const expected: Record<string, { cancel: boolean; deletable: boolean; finished: boolean }> = {
    RUNNING: { cancel: true, deletable: false, finished: false },
    PAUSING: { cancel: true, deletable: false, finished: false },
    PAUSED: { cancel: false, deletable: true, finished: false },
    CANCELLING: { cancel: false, deletable: false, finished: false },
    QUEUED: { cancel: false, deletable: true, finished: false },
    COMPLETED: { cancel: false, deletable: true, finished: true },
    FAILED: { cancel: false, deletable: true, finished: true },
    CANCELLED: { cancel: false, deletable: true, finished: true },
  };
  for (const [status, { cancel: cancellable, deletable, finished }] of Object.entries(expected)) {
    for (const kind of ['MIGRATION', 'RECONCILE']) {
      const task = { ...(kind === 'RECONCILE' ? reconcileTask : migrationTask), status };
      const label = `${kind} ${status}`;
      assert.equal(shown(cancel, { task }), cancellable, `${label}: Cancel in the list`);
      assert.equal(shown(remove, { task }), deletable, `${label}: Delete in the list`);
      app.openMigrationDetails(task);
      assert.equal(shown(removeInDetails), deletable, `${label}: Delete Task in the details dialog`);
      app.migrationTasks = [task];
      assert.equal(app.hasFinishedMigrationTasks, finished, `${label}: hasFinishedMigrationTasks`);
      assert.equal(shown(clear), finished, `${label}: Clear Finished`);
    }
  }
  app.migrationTasks = [{ ...migrationTask, status: 'QUEUED' }, { ...migrationTask, status: 'RUNNING' }, { ...migrationTask, status: 'CANCELLING' }];
  assert.equal(shown(clear), false, 'queued, running and cancelling tasks are kept by the clear');
});

test('a reconcile task never loads into the migration form, and deleting it says the links it made stay', async () => {
  const d = dashboard();
  d.app.integrations = [rule];
  d.app.openMigrationDetails(reconcileTask);
  const form = plain(d.app.migrationForm);
  d.app.loadMigrationTaskIntoForm(reconcileTask);
  assert.deepEqual(plain(d.app.migrationForm), form);
  assert.equal(d.app.migrationDetailsModalOpen, true);
  assert.deepEqual(d.notices, []);

  d.answer.value = false;
  d.app.migrationTasks = [reconcileTask];
  await d.app.deleteMigrationTask(reconcileTask.id);
  assert.deepEqual(plain(d.confirms[0]), {
    title: 'Delete reconcile task',
    message: 'Are you sure you want to delete this link reconcile task from history?',
    details: [
      'Service desk · Bidirectional · Completed',
      '9 records examined: 4 linked, 2 need review',
      'Only the history entry is removed; the links it made and its Activity log entries stay',
    ],
    confirmLabel: 'Delete task',
    tone: 'danger',
  });
  assert.equal(d.requests.length, 0, 'a no sends nothing');

  d.answer.value = true;
  d.respond.value = url => ({ data: url === '/api/migration/tasks' ? { tasks: [] } : { success: true } });
  await d.app.deleteMigrationTask(reconcileTask.id);
  assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), ['DELETE /api/migration/tasks/' + reconcileTask.id, 'GET /api/migration/tasks']);
  assert.deepEqual(d.notices, [{ text: 'Reconcile task removed from history', type: 'success' }]);
  assert.equal(d.app.migrationDetailsModalOpen, false);
});

// --- Resumable migrations (JFSHD-164) -----------------------------------------------------------------------------

/** A historical migration with an item list, as GET /api/migration/tasks returns it. */
const stored = {
  id: 'run-0001-aaaa-bbbb', integrationId: 'i1', kind: 'MIGRATION', direction: 'JIRA_TO_FRESH', query: 'project = SD',
  status: 'RUNNING', totalItems: 250, processedItems: 30, successItems: 20, failedItems: 4, errors: [], diagnostics: [],
  itemsStored: true, listed: true, resumable: false, retryableItems: 0, createdAt, updatedAt: createdAt,
};

const item = (id: number, status = 'SYNCED', reason: string | null = 'Synced') =>
  ({ id, itemKey: 'SD-' + id, status, reason, timestamp: status === 'PENDING' ? null : '2026-12-01T10:00:00.000Z' });

/** Lets every settled answer reach the dashboard. */
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

const itemsUrl = (query = '', id = stored.id) => '/api/migration/tasks/' + id + '/items?limit=100' + query;

/** A dashboard whose record list answers come from `page`, one call per request. */
function withItems(page: (url: string) => Answer = () => ({ data: { items: [item(1)], nextAfter: null } })) {
  const d = dashboard();
  d.respond.value = page;
  d.app.integrations = [rule];
  return d;
}

/** A dashboard whose requests stay open until the test answers them, oldest first or by position. */
function held() {
  const d = dashboard();
  d.app.integrations = [rule];
  const pending: Array<{ url: string; answer: (data: unknown, status?: number) => Promise<void> }> = [];
  d.context.apiRequest = (url: string) => new Promise(resolve => pending.push({
    url,
    answer: async (data: unknown, status = 200) => {
      resolve({ ok: status < 300, status, json: async () => data });
      await settle();
    },
  }));
  return { ...d, pending };
}

const dialogNode = () => find(a => a.id === 'migration-details-dialog');
const notice = () => find(a => a['x-text'] === 'migrationItemsNotice');
const loadMore = () => find(a => a['@click'] === "fetchMigrationItems('more')");
/** The row around "Load more", shown while there is a next page. */
const loadMoreRow = () => find(a => a['x-show'] === 'migrationItemsNextAfter !== null');
const keys = (app: any) => plain(app.shownMigrationItems().map((i: { itemKey: string }) => i.itemKey));

test('the history offers Pause, Resume, Retry and Cancel as the server allows them, and words a paused or listing task', () => {
  const { app, context } = dashboard();
  app.integrations = [rule];
  const rows = find(a => a['x-for'] === 'task in migrationTasks');
  const text = (task: object) => { app.migrationTasks = [task]; return visibleText(context, rows); };
  const start = app.queueDate(createdAt);
  const head = ['Service desk', 'run-0001-aaaa', 'Jira ⟶ Freshworks', 'project = SD'];
  const counts = ['20 ok', '•', '6 skip', '•', '4 err'];

  assert.deepEqual(text(stored), [...head, '30 / 250', ...counts, 'RUNNING', start, 'Details', 'Cancel']);
  assert.deepEqual(text({ ...stored, status: 'PAUSING' }), [...head, '30 / 250', ...counts, 'PAUSING', start, 'Details', 'Cancel']);
  assert.deepEqual(text({ ...stored, status: 'PAUSED', pauseReason: 'OPERATOR', resumable: true }),
    [...head, '30 / 250', ...counts, 'PAUSED', start, 'Details']);
  assert.deepEqual(text({ ...stored, status: 'PAUSED', pauseReason: 'RESTART', resumable: true }),
    [...head, '30 / 250', ...counts, 'PAUSED', 'by a server restart', start, 'Details']);
  assert.deepEqual(text({ ...stored, status: 'PAUSED', pauseReason: 'RULE_CHANGED', resumable: true }),
    [...head, '30 / 250', ...counts, 'PAUSED', 'its rule was disabled or changed direction', start, 'Details']);
  assert.deepEqual(text({ ...stored, status: 'FAILED', resumable: true }), [...head, '30 / 250', ...counts, 'FAILED', start, 'Details']);
  assert.deepEqual(text({ ...stored, status: 'COMPLETED', retryableItems: 4 }), [...head, '30 / 250', ...counts, 'COMPLETED', start, 'Details', 'Retry 4 failed']);
  assert.deepEqual(text({ ...stored, status: 'CANCELLING' }), [...head, '30 / 250', ...counts, 'CANCELLING', start, 'Details']);

  // While the records are still listed there is no progress to draw, and the total is an estimate.
  const listing = { ...stored, listed: false, processedItems: 0, successItems: 0, failedItems: 0 };
  assert.deepEqual(text(listing), [...head, 'Listing records…', '0 / ~250', '0 ok', '•', '0 skip', '•', '0 err', 'RUNNING', start, 'Details', 'Cancel']);
  const bar = find(a => a['x-show'] === '!migrationListing(task)');
  assert.equal(evaluate(context, bar.attribs!['x-show'], { task: listing }), false);
  assert.equal(evaluate(context, bar.attribs!['x-show'], { task: stored }), true);
  assert.ok(!text({ ...listing, status: 'PAUSED', resumable: true }).includes('Listing records…'), 'only a running task is listing');
  // A task made before the item list has an exact total and no listing phase.
  const legacy = text({ ...listing, itemsStored: false });
  assert.ok(legacy.includes('0 / 250') && !legacy.includes('Listing records…'), legacy.join(' | '));
  // A link reconcile is cancelled, never paused.
  assert.deepEqual(text(reconcileTask).slice(-2), [app.queueDate(createdAt), 'Details']);
  assert.deepEqual(text({ ...reconcileTask, status: 'RUNNING' }).slice(-2), ['Details', 'Cancel']);

  // Pause and Resume are icon buttons named for assistive technology.
  const pause = find(a => a['@click'] === 'pauseMigration(task.id)');
  const resume = find(a => a['@click'] === 'resumeMigration(task.id)');
  assert.deepEqual([pause.attribs!['aria-label'], resume.attribs!['aria-label']], ['Pause migration', 'Resume migration']);
  const offered = (task: object) => [pause, resume].map(button => Boolean(evaluate(context, button.attribs!['x-show'], { task })));
  assert.deepEqual(offered(stored), [true, false]);
  assert.deepEqual(offered(reconcileTask), [false, false]);
  assert.deepEqual(offered({ ...reconcileTask, status: 'RUNNING' }), [false, false]);
  for (const status of ['PAUSING', 'CANCELLING', 'COMPLETED', 'CANCELLED']) assert.deepEqual(offered({ ...stored, status }), [false, false], status);
  for (const status of ['PAUSED', 'FAILED']) assert.deepEqual(offered({ ...stored, status, resumable: true }), [false, true], status);

  // PAUSING looks like CANCELLING, PAUSED like CANCELLED, in the list and in the dialog.
  const badges = [find(a => a['@click'] === 'openMigrationDetails(task)' && ':class' in a && a.class.includes('rounded-full')), find(a => a['x-text'] === 'migrationTask.status')];
  for (const [status, expected] of [['PAUSING', 'bg-amber-500/10 text-amber-400 border border-amber-500/20'], ['PAUSED', 'bg-slate-700 text-slate-300']]) {
    app.selectedMigrationTask = { ...stored, status };
    for (const badge of badges) {
      const classes = evaluate(context, badge.attribs![':class'], { task: { status } }) as Record<string, boolean>;
      assert.deepEqual(Object.keys(classes).filter(name => classes[name]), [expected], status);
    }
  }
});

test('pause, resume and retry send their request, disable the task buttons until the list is reloaded and show a refusal as the server words it', async () => {
  const d = held();
  const { app, context, pending, notices } = d;
  const buttons = ['pauseMigration(task.id)', 'resumeMigration(task.id)', 'retryFailedMigration(task.id)', 'cancelMigration(task.id)']
    .map(click => find(a => a['@click'] === click));
  // The value itself: Alpine disables a button for an `undefined` one too, when the expression has a dot.
  const disabled = (id: string) => buttons.map(button => evaluate(context, button.attribs![':disabled'], { task: { id } }));
  const actions = [
    ['pauseMigration', 'pause', 'Migration pause requested', 'Failed to pause the migration'],
    ['resumeMigration', 'resume', 'Migration resumed', 'Failed to resume the migration'],
    ['retryFailedMigration', 'retry-failed', 'Retrying the failed records', 'Failed to retry the failed records'],
    ['cancelMigration', 'cancel', 'Migration job cancellation requested', 'Failed to cancel migration job'],
  ] as const;
  for (const [method, path, done, failed] of actions) {
    for (const [status, data, toast] of [
      [202, { success: true }, { text: done, type: 'success' }],
      [409, { error: 'A migration is already running for this integration' }, { text: 'A migration is already running for this integration', type: 'error' }],
      [502, {}, { text: failed, type: 'error' }],
    ] as const) {
      const run = app[method]('t1');
      assert.deepEqual(disabled('t1'), [true, true, true, true], method);
      assert.deepEqual(disabled('t2'), [false, false, false, false], 'another task stays usable');
      void app[method]('t1');
      assert.equal(pending.length, 1, 'a second click sends nothing');
      assert.equal(pending[0].url, '/api/migration/' + path + '/t1');
      await pending.shift()!.answer(data, status);
      assert.deepEqual(notices.at(-1), toast);
      assert.deepEqual(disabled('t1'), [true, true, true, true], 'until the list shows the outcome');
      assert.equal(pending[0].url, '/api/migration/tasks', 'every action reloads the list');
      await pending.shift()!.answer({ tasks: [] });
      await run;
      assert.deepEqual(disabled('t1'), [false, false, false, false]);
    }
  }
  assert.deepEqual(d.confirms, [], 'no action asks first');
});

test('resume and retry ask first when a typed query listed the records, because it is not evaluated again', async () => {
  const d = held();
  const { app, pending, confirms } = d;
  const query = 'project = P AND status = Open';
  app.migrationTasks = [{ ...stored, id: 't1', query }, { ...stored, id: 't2', query, listed: false }, { ...stored, id: 't3', query: undefined }];
  for (const [method, title, label] of [['resumeMigration', 'Resume migration', 'Resume'], ['retryFailedMigration', 'Retry failed records', 'Retry']] as const) {
    d.answer.value = false;
    await app[method]('t1');
    assert.equal(pending.length, 0, 'a refusal sends nothing');
    const { details, ...question } = plain(confirms.pop()) as any;
    assert.deepEqual(question, { title, message: 'Sync the records this migration listed earlier?', confirmLabel: label });
    assert.deepEqual(details[0], 'Query: ' + query);
    assert.match(details[1], /no longer matches the query is synced too/);
    for (const id of ['t2', 't3']) {
      const run = app[method](id);
      assert.deepEqual(confirms, [], 'nothing listed by a typed query');
      await pending.shift()!.answer({ success: true }, 202);
      await pending.shift()!.answer({ tasks: app.migrationTasks });
      await run;
    }
  }
});

test('the dialog of a task with an item list loads each tab from the server, with the counts of the task counters', async () => {
  const pages: Record<string, unknown> = {
    [itemsUrl()]: { items: [item(1), item(2, 'SKIPPED', 'Not in scope'), item(3, 'FAILED', 'HTTP 500'), item(4, 'PENDING', null)], nextAfter: null },
    [itemsUrl('&status=PENDING')]: { items: [item(4, 'PENDING', null)], nextAfter: null },
    [itemsUrl('&status=FAILED')]: { items: [item(3, 'FAILED', 'HTTP 500')], nextAfter: null },
  };
  const d = withItems(url => ({ data: pages[url] ?? { items: [], nextAfter: null } }));
  const { app, context } = d;
  app.openMigrationDetails(stored);
  await settle();
  const shown = visibleText(context, dialogNode());
  const from = shown.indexOf('Item execution diagnostics');
  const at = app.formatDate('2026-12-01T10:00:00.000Z');
  assert.deepEqual(shown.slice(from, shown.indexOf('Error logs & diagnostics')), ['Item execution diagnostics', 'Export CSV',
    'All', '250', 'Synced', '20', 'Skipped', '6', 'Failed', '4', 'Not synced yet', '220',
    'SD-1', 'SYNCED', at, 'Synced', 'SD-2', 'SKIPPED', at, 'Not in scope', 'SD-3', 'FAILED', at, 'HTTP 500', 'SD-4', 'NOT SYNCED YET', '']);
  assert.ok(!shown.some(text => /Copy Diagnostics|recorded$|legacy task/.test(text)), shown.join(' | '));
  assert.deepEqual(visibleText(context, find((a, el) => el.name === 'div' && a.title === 'Click to view all items')), ['Total scope', '250']);

  for (const click of ["showMigrationItems('PENDING')", "showMigrationItems('FAILED')"]) {
    for (const node of findAll(dialogNode(), el => el.attribs?.['@click'] === click)) evaluate(context, node.attribs!['@click']);
  }
  await settle();
  assert.deepEqual(d.requests.map(r => r.url), [itemsUrl(), itemsUrl('&status=PENDING'), itemsUrl('&status=FAILED'), itemsUrl('&status=FAILED')], 'the tab and, for Failed, the counter card');
  assert.deepEqual(keys(app), ['SD-3']);

  // Nothing is left: the tab goes away. A count of a task still listing is an estimate.
  const pendingTab = find(a => a['@click'] === "showMigrationItems('PENDING')");
  app.showMigrationItems('ALL');
  app.selectedMigrationTask = { ...stored, processedItems: 250 };
  assert.equal(evaluate(context, pendingTab.attribs!['x-show']), false);
  app.selectedMigrationTask = { ...stored, listed: false, processedItems: 0 };
  assert.deepEqual(['ALL', 'PENDING'].map(tab => app.migrationTabCount(tab)), ['~250', '~250']);
  assert.deepEqual(visibleText(context, find((a, el) => el.name === 'div' && a.title === 'Click to view all items')), ['Total scope', '~250']);
});

test('the search box asks the server after a pause, and Load more appends the next page', async () => {
  const d = withItems(url => ({ data: url.includes('after=') ? { items: [item(101)], nextAfter: null } : { items: [item(1)], nextAfter: 100 } }));
  const { app, context } = d;
  const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
  context.setTimeout = (run: () => void, ms: number) => timers.push({ run, ms, cleared: false });
  context.clearTimeout = (id?: number) => { if (id) timers[id - 1].cleared = true; };

  app.openMigrationDetails(stored, 'SKIPPED');
  await settle();
  assert.equal(evaluate(context, loadMoreRow().attribs!['x-show']), true);
  assert.deepEqual(visibleText(context, loadMore()), ['Load more']);
  assert.equal(find(a => a['x-model'] === 'migrationDiagnosticSearch').attribs!['@input'], 'searchMigrationItems()');

  app.migrationDiagnosticSearch = ' HTTP ';
  app.searchMigrationItems();
  app.migrationDiagnosticSearch = ' HTTP 500 & more ';
  app.searchMigrationItems();
  assert.deepEqual(timers.map(t => [t.ms, t.cleared]), [[300, true], [300, false]]);
  assert.equal(evaluate(context, loadMoreRow().attribs!['x-show']), false, 'the cursor belongs to the earlier text');
  assert.equal(d.requests.length, 1, 'nothing before the pause');
  timers[1].run();
  await settle();
  assert.equal(d.requests[1].url, itemsUrl('&status=SKIPPED&q=HTTP%20500%20%26%20more'));
  assert.deepEqual(keys(app), ['SD-1']);

  await app.fetchMigrationItems('more');
  assert.equal(d.requests[2].url, itemsUrl('&status=SKIPPED&q=HTTP%20500%20%26%20more&after=100'));
  assert.deepEqual(keys(app), ['SD-1', 'SD-101']);
  assert.equal(evaluate(context, loadMoreRow().attribs!['x-show']), false, 'the last page');
  await app.fetchMigrationItems('more');
  assert.equal(d.requests.length, 3, 'nothing left to load');
});

test('a late record list answer is dropped after another tab, search, task or a closed dialog', async () => {
  const other = { ...stored, id: 'run-0002-aaaa-bbbb' };
  const changes: Record<string, (app: any) => void> = {
    tab: app => app.showMigrationItems('FAILED'),
    search: app => { app.migrationDiagnosticSearch = 'SD-9'; app.searchMigrationItems(); },
    task: app => app.openMigrationDetails(other),
    'closed dialog': app => { app.migrationDetailsModalOpen = false; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { app, pending } = held();
    app.openMigrationDetails(stored);
    change(app);
    await pending[0].answer({ items: [item(1)], nextAfter: 100 });
    assert.deepEqual([keys(app), app.migrationItemsNextAfter], [[], null], name);

    // So is a late "Load more", which would append to the new list.
    app.openMigrationDetails(stored);
    await pending.at(-1)!.answer({ items: [item(2)], nextAfter: 100 });
    void app.fetchMigrationItems('more');
    const late = pending.at(-1)!;
    change(app);
    await late.answer({ items: [item(3)], nextAfter: null });
    assert.ok(!keys(app).includes('SD-3'), name);
  }
});

test('the poll reloads the first page of a running task and leaves loaded pages alone', async () => {
  let task: Record<string, unknown> = stored;
  let first = [item(1, 'PENDING', null)];
  const d = withItems(url => ({
    data: url === '/api/migration/tasks' ? { tasks: [task] } : url.includes('after=') ? { items: [item(101)], nextAfter: null } : { items: first, nextAfter: 100 },
  }));
  const { app } = d;
  const itemRequests = () => d.requests.filter(r => r.url.includes('/items?')).length;
  const poll = async () => { await app.fetchMigrationTasks(); await settle(); };

  app.openMigrationDetails(stored);
  await settle();
  first = [item(1)];
  task = { ...stored, processedItems: 31 };
  await poll();
  assert.equal(itemRequests(), 2);
  assert.deepEqual(plain(app.shownMigrationItems().map((i: { status: string }) => i.status)), ['SYNCED']);
  assert.equal(app.migrationTask.processedItems, 31);

  await app.fetchMigrationItems('more');
  await poll();
  assert.equal(itemRequests(), 3, 'more pages are loaded: only the counters are refreshed');
  assert.deepEqual(keys(app), ['SD-1', 'SD-101']);

  // A tab starts over. The run ending is news once; after that nothing changes.
  app.showMigrationItems('ALL');
  await settle();
  task = { ...stored, status: 'COMPLETED' };
  await poll();
  await poll();
  assert.equal(itemRequests(), 5);
  app.migrationDetailsModalOpen = false;
  task = stored;
  await poll();
  assert.equal(itemRequests(), 5, 'a closed dialog');
});

test('the end of a run replaces the record list also after Load more and while a reload is on its way', async () => {
  const done = { ...stored, status: 'COMPLETED' };
  const { app, pending } = held();
  const ends = async () => { const run = app.fetchMigrationTasks(); await pending.pop()!.answer({ tasks: [done] }); await run; };
  app.openMigrationDetails(stored);
  await pending.shift()!.answer({ items: [item(1)], nextAfter: 100 });
  void app.fetchMigrationItems('more');
  await pending.shift()!.answer({ items: [item(101, 'PENDING', null)], nextAfter: null });
  await ends();
  assert.deepEqual(pending.map(request => request.url), [itemsUrl()]);
  await pending.shift()!.answer({ items: [item(1), item(101)], nextAfter: null });
  assert.deepEqual(plain(app.shownMigrationItems().map((i: { status: string }) => i.status)), ['SYNCED', 'SYNCED']);

  app.openMigrationDetails(stored);
  await pending.shift()!.answer({ items: [item(1, 'PENDING', null)], nextAfter: null });
  void app.fetchMigrationItems('refresh');
  const late = pending.shift()!;
  await ends();
  await pending.shift()!.answer({ items: [item(1)], nextAfter: null });
  await late.answer({ items: [item(1, 'PENDING', null)], nextAfter: null });
  assert.deepEqual(plain(app.shownMigrationItems().map((i: { status: string }) => i.status)), ['SYNCED']);
});

test('a background reload keeps the list while it waits and when it fails', async () => {
  const { app, context, pending, notices } = held();
  app.openMigrationDetails(stored);
  await pending.shift()!.answer({ items: [item(1)], nextAfter: null });
  void app.fetchMigrationItems('refresh');
  void app.fetchMigrationItems('refresh');
  assert.equal(pending.length, 1, 'one at a time');
  assert.deepEqual(keys(app), ['SD-1']);
  assert.deepEqual(visibleText(context, notice()), []);
  await pending.shift()!.answer({ error: 'Database is busy' }, 500);
  assert.deepEqual(keys(app), ['SD-1']);
  assert.deepEqual(visibleText(context, notice()), []);
  assert.deepEqual(notices, []);
});

test('the record list says when it loads, finds nothing, fails or was removed by retention', async () => {
  const { app, context, pending } = held();
  const none = ['No items match the current tab or search criteria.'];
  const removed = ['The record list was removed by log retention; the counters stay.'];
  const open = async (task: object, tab = 'ALL', items: unknown[] = []) => {
    app.openMigrationDetails(task, tab);
    assert.deepEqual(visibleText(context, notice()), ['Loading records…']);
    await pending.shift()!.answer({ items, nextAfter: null });
    return visibleText(context, notice());
  };
  const completed = { ...stored, status: 'COMPLETED', processedItems: 250, successItems: 250, failedItems: 0 };
  assert.deepEqual(await open(completed), removed);
  assert.deepEqual(await open(completed, 'SYNCED'), removed);
  assert.deepEqual(await open(completed, 'FAILED'), none, 'the counters say there are none');
  assert.deepEqual(await open({ ...completed, status: 'CANCELLED', processedItems: 0, successItems: 0 }), removed);
  assert.deepEqual(await open({ ...completed, totalItems: 0, processedItems: 0, successItems: 0 }), none, 'nothing matched the query');
  // A listing that failed or was cancelled before it stored a page has no records to remove.
  assert.deepEqual(await open({ ...completed, status: 'FAILED', listed: false, processedItems: 0, successItems: 0 }), none);
  assert.deepEqual(await open(stored), none, 'retention leaves a task that runs');
  assert.deepEqual(await open({ ...stored, status: 'PAUSED' }), none);
  assert.deepEqual(await open(completed, 'ALL', [item(1)]), []);

  app.openMigrationDetails(completed);
  await pending.shift()!.answer({ items: [], nextAfter: null });
  app.migrationDiagnosticSearch = 'SD-9';
  assert.deepEqual(visibleText(context, notice()), none, 'a search that finds nothing is not retention');

  app.openMigrationDetails(stored);
  await pending.shift()!.answer({ error: 'Invalid migration items query' }, 400);
  assert.deepEqual(visibleText(context, notice()), ['Invalid migration items query']);
  app.showMigrationItems('ALL');
  await pending.shift()!.answer({}, 502);
  assert.deepEqual(visibleText(context, notice()), ['Failed to load the records']);

  // A failed "Load more" keeps what is shown and can be tried again.
  app.showMigrationItems('ALL');
  await pending.shift()!.answer({ items: [item(1)], nextAfter: 100 });
  void app.fetchMigrationItems('more');
  assert.equal(evaluate(context, loadMore().attribs![':aria-disabled']), 'true');
  await pending.shift()!.answer({ error: 'Database is busy' }, 500);
  assert.deepEqual([keys(app), visibleText(context, notice()), app.migrationItemsNextAfter], [['SD-1'], ['Database is busy'], 100]);
  assert.equal(evaluate(context, loadMore().attribs![':aria-disabled']), 'false');
});

test('a task without an item list keeps its diagnostics, filtered in place, and asks the server for nothing', async () => {
  const d = withItems();
  const { app, context } = d;
  app.openMigrationDetails(migrationTask);
  app.migrationDiagnosticSearch = 'sd-1';
  app.searchMigrationItems();
  app.showMigrationItems('SYNCED');
  await settle();
  assert.deepEqual(d.requests, []);
  assert.deepEqual(keys(app), ['SD-1']);
  const shown = visibleText(context, dialogNode());
  assert.ok(shown.includes('Copy Diagnostics') && shown.includes('1 recorded'), shown.join(' | '));
  assert.ok(!shown.includes('Export CSV') && !shown.includes('Load more') && !shown.includes('Not synced yet'), shown.join(' | '));
  app.showMigrationItems('FAILED');
  assert.deepEqual(visibleText(context, notice()), ['No items match the current tab or search criteria.']);
});

test('Export CSV downloads every record of the task and shows why it cannot', async () => {
  const d = withItems();
  const { app, context, notices } = d;
  const downloads: Array<{ href: string; download: string }> = [];
  context.URL = { createObjectURL: () => 'blob:csv', revokeObjectURL: () => {} };
  context.document.createElement = () => {
    const link = { href: '', download: '', click: () => { downloads.push({ href: link.href, download: link.download }); }, remove: () => {} };
    return link;
  };
  context.document.body = { appendChild: () => {} };
  app.openMigrationDetails(stored);
  await settle();
  const button = find(a => a['@click'] === 'exportMigrationItems()');
  let answer: { ok: boolean; body: unknown } = { ok: true, body: null };
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    assert.equal(evaluate(context, button.attribs![':disabled']), true);
    return { ok: answer.ok, json: async () => answer.body, blob: async () => ({}) };
  };
  await app.exportMigrationItems();
  assert.deepEqual(urls, ['/api/migration/tasks/' + stored.id + '/export']);
  assert.deepEqual(downloads, [{ href: 'blob:csv', download: 'migration-' + stored.id + '.csv' }]);
  assert.equal(evaluate(context, button.attribs![':disabled']), false);

  answer = { ok: false, body: { error: 'This task keeps no item list to export' } };
  await app.exportMigrationItems();
  assert.deepEqual(notices.at(-1), { text: 'This task keeps no item list to export', type: 'error' });
  assert.equal(downloads.length, 1);
});

test('deleting a paused task says it cannot go on afterwards, with its total still an estimate', async () => {
  const d = dashboard();
  d.answer.value = false;
  d.app.integrations = [rule];
  d.app.migrationTasks = [{ ...stored, status: 'PAUSED', listed: false, resumable: true, processedItems: 0, successItems: 0, failedItems: 0 }];
  await d.app.deleteMigrationTask(stored.id);
  assert.deepEqual(plain(d.confirms[0].details), [
    'Service desk · Jira → Freshworks · Paused',
    '~250 items: 0 succeeded, 0 failed',
    'Only the history entry is removed; the synced pairs and the records the migration created stay',
    'It can no longer be resumed or retried',
  ]);
  assert.ok(html.includes('>Sync records that existed before the integration was deployed; preview matches with a dry run first. A run can be paused and resumed, also after a restart</p>'));
});
