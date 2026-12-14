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
// The request itself is also pinned in dashboardWriteSafety.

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
  const kpi = find((a, el) => el.name === 'div' && a['@click'] === "migrationDiagnosticTab = 'FAILED'");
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
  assert.deepEqual(visibleText(context, find((a, el) => el.name === 'div' && a['@click'] === "migrationDiagnosticTab = 'FAILED'")), ['Failed', '0']);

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

test('the task actions follow the server: Cancel only for a running task, Delete for every stopped one, Clear Finished for what the clear removes', () => {
  // The server cancels only a task this process runs (404 otherwise, also for a CANCELLING one), deletes every task but a
  // RUNNING or CANCELLING one (409) and clears COMPLETED, FAILED and CANCELLED. No code writes QUEUED (tasks start
  // RUNNING); a stored QUEUED row can only be deleted (JFSHD-166). A CANCELLING task offers neither (JFSHD-152).
  const { app, context } = dashboard();
  app.integrations = [rule];
  const cancel = find(a => a['@click'] === 'cancelMigration(task.id)');
  const remove = find(a => a['@click'] === 'deleteMigrationTask(task.id)');
  const removeInDetails = find(a => a['@click'] === 'deleteMigrationTask(migrationTask.id)');
  const clear = find(a => a['@click'] === 'clearMigrationHistory()');
  const shown = (button: Node, scope: Record<string, unknown> = {}) => Boolean(evaluate(context, button.attribs!['x-show'], scope));

  const expected: Record<string, { cancel: boolean; deletable: boolean; finished: boolean }> = {
    RUNNING: { cancel: true, deletable: false, finished: false },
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
