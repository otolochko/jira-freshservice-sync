import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// "Check access" of a connection row (JFSHD-187): the panel of src/web/parts/connectionDiagnostics.ts.

const UPDATED = '2026-12-01T10:00:00.000Z';
const connection = (over: Record<string, unknown> = {}): any => ({
  id: 'c-j', name: 'Jira A', type: 'jira', createdAt: UPDATED, updatedAt: UPDATED,
  usedBy: [{ id: 'r1', name: 'Service desk' }, { id: 'r2', name: 'HR' }],
  config: { baseUrl: 'https://jira.invalid' }, ...over,
});
const freshdesk = () => connection({ id: 'c-f', name: 'Desk', type: 'fresh', usedBy: [], config: { platform: 'freshdesk', domain: 'desk.invalid' } });

const check = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, title: 'Title ' + id, kind: 'read', status, httpStatus: null, explanation: 'Explanation ' + id, nextAction: null,
  durationMs: 320, checkedAt: UPDATED, ...over,
});
const diagnostics = (over: Record<string, unknown> = {}): any => ({
  connectionId: 'c-j', connectionUpdatedAt: UPDATED, provider: 'jira', apiGateway: false,
  context: { integrationId: 'r1', integrationName: 'Service desk', projectKey: 'SD', issueType: 'Task', workspaceId: null },
  startedAt: UPDATED, finishedAt: UPDATED, requests: 2, pausedUntil: null,
  checks: [check('auth', 'CONFIRMED'), check('project', 'DENIED'), check('write.comments', 'UNCONFIRMED', { kind: 'write', durationMs: null, checkedAt: null })],
  ...over,
});

const answer = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data });

function dashboard(connections: any[] = [connection()]) {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => { throw new Error('nothing is stored'); } },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  app.connections = connections;
  app.fetchConnections = async () => {};
  const requests: Array<{ url: string; method: string; body: any }> = [];
  /** Answers each request when the test says so, in the order sent. */
  const pending: Array<(reply: unknown) => void> = [];
  context.apiRequest = (url: string, options: { method: string; body: string }) => {
    requests.push({ url, method: options.method, body: JSON.parse(options.body) });
    return new Promise(resolve => pending.push(resolve));
  };
  return { app, context, requests, pending, c: app.connections[0] };
}

/** Opens the panel of `c`, runs it and answers with `reply`. */
async function run(d: ReturnType<typeof dashboard>, reply: unknown, c = d.c) {
  if (!d.app.diagnosticsIsOpen(c.id)) d.app.toggleDiagnostics(c);
  const running = d.app.runDiagnostics(c);
  d.pending.at(-1)!(reply);
  await running;
}

test('opening the panel sends nothing; the default scope is the first rule, else the connection only', () => {
  const d = dashboard([connection(), freshdesk()]);
  d.app.toggleDiagnostics(d.c);
  assert.equal(d.app.diagnosticsIsOpen('c-j'), true);
  assert.equal(d.app.diagnosticsScope(d.c), 'rule:r1');
  assert.equal(d.app.diagnosticsScope(d.app.connections[1]), '');
  assert.equal(d.requests.length, 0);
  d.app.toggleDiagnostics(d.c);
  assert.equal(d.app.diagnosticsIsOpen('c-j'), false);
  assert.equal(d.requests.length, 0);
});

test('a run posts the body of its scope: rule, connection only, or a trimmed upper-case project key', async () => {
  const d = dashboard();
  await run(d, answer(diagnostics()));
  d.app.setDiagnosticsScope(d.c, 'rule:r2');
  await run(d, answer(diagnostics()));
  d.app.setDiagnosticsScope(d.c, '');
  await run(d, answer(diagnostics()));
  d.app.setDiagnosticsScope(d.c, 'project');
  assert.equal(d.app.diagnosticsRunBlocked(d.c), true, 'no project key yet');
  d.app.setDiagnosticsProject(d.c, '   ');
  await d.app.runDiagnostics(d.c);
  d.app.setDiagnosticsProject(d.c, ' ops ');
  await run(d, answer(diagnostics()));
  assert.deepEqual(plain(d.requests), [{ integrationId: 'r1' }, { integrationId: 'r2' }, {}, { projectKey: 'OPS' }]
    .map(body => ({ url: '/api/connections/c-j/diagnostics', method: 'POST', body })));
});

test('a scope the connection no longer offers falls back to the default', () => {
  const d = dashboard([freshdesk()]);
  d.app.toggleDiagnostics(d.c);
  d.app.setDiagnosticsScope(d.c, 'project');
  assert.equal(d.app.diagnosticsScope(d.c), '', 'a project belongs to Jira only');
  d.app.setDiagnosticsScope(d.c, 'rule:gone');
  assert.equal(d.app.diagnosticsScope(d.c), '');
});

test('a second run waits for the first', async () => {
  const d = dashboard();
  d.app.toggleDiagnostics(d.c);
  const first = d.app.runDiagnostics(d.c);
  assert.equal(d.app.diagnosticsRunBlocked(d.c), true);
  await d.app.runDiagnostics(d.c);
  assert.equal(d.requests.length, 1);
  d.pending[0](answer(diagnostics()));
  await first;
  assert.equal(d.app.diagnosticsRunBlocked(d.c), false);
});

test('a result is counted, grouped into reads and write rights, and named with its scope and time', async () => {
  const d = dashboard();
  await run(d, answer(diagnostics()));
  assert.equal(d.app.diagnosticsSummary(d.c), '1 confirmed, 1 access denied, 1 not confirmed');
  assert.equal(d.app.diagnosticsRunText(d.c), 'Rule Service desk (project SD, issue type Task) · ' + d.app.formatDate(UPDATED));
  assert.deepEqual(plain(d.app.diagnosticsGroups(d.c).map((g: any) => [g.title, g.note, g.checks.map((x: any) => x.id)])), [
    ['Reads', '', ['auth', 'project']],
    ['Write rights', 'Nothing was written to test these', ['write.comments']],
  ]);
  assert.equal(d.app.diagnosticsPausedText(d.c), '');

  const none = { integrationId: null, integrationName: null, projectKey: null, issueType: null, workspaceId: null };
  await run(d, answer(diagnostics({ context: none, pausedUntil: UPDATED, checks: [check('auth', 'TEMPORARY'), check('a', 'TEMPORARY'), check('b', 'NOT_RUN')] })));
  assert.equal(d.app.diagnosticsSummary(d.c), '2 temporary errors, 1 not checked');
  assert.equal(d.app.diagnosticsRunText(d.c), 'Connection only · ' + d.app.formatDate(UPDATED));
  assert.equal(d.app.diagnosticsPausedText(d.c), 'The site is rate limited until ' + d.app.formatDate(UPDATED) + '; the remaining checks did not run');
  assert.deepEqual(plain(d.app.diagnosticsGroups(d.c).map((g: any) => g.title)), ['Reads'], 'an empty group is left out');

  await run(d, answer(diagnostics({ context: { ...none, projectKey: 'OPS' } })));
  assert.equal(d.app.diagnosticsRunText(d.c), 'Project OPS · ' + d.app.formatDate(UPDATED));
});

test('every status has its own words and a dot; durations in ms and seconds', () => {
  const { app } = dashboard();
  const statuses = ['CONFIRMED', 'DENIED', 'UNSUPPORTED', 'TEMPORARY', 'UNEXPECTED', 'UNCONFIRMED', 'NOT_RUN'];
  assert.deepEqual(statuses.map(s => [app.diagnosticsStatusLabel(s), app.diagnosticsStatusClass(s)]), [
    ['Confirmed', 'status-success'], ['Access denied', 'status-failed'], ['Not supported', 'status-skipped'],
    ['Temporary error', 'status-failed'], ['Unexpected answer', 'status-failed'], ['Not confirmed', 'status-skipped'], ['Not checked', 'status-skipped'],
  ]);
  assert.deepEqual([null, 0, 320, 999, 1000, 1449].map(ms => app.diagnosticsDuration(ms)), ['', '0 ms', '320 ms', '999 ms', '1.0 s', '1.4 s']);
  assert.equal(app.diagnosticsMeta(check('auth', 'CONFIRMED')), '320 ms · ' + app.formatDate(UPDATED));
  assert.equal(app.diagnosticsMeta(check('w', 'NOT_RUN', { durationMs: null, checkedAt: null })), '');
});

test('a result is hidden once the connection changed, and dropped with the scope or the project key', async () => {
  const d = dashboard();
  await run(d, answer(diagnostics()));
  assert.ok(d.app.diagnosticsResult(d.c));
  const edited = { ...d.c, updatedAt: '2026-12-02T00:00:00.000Z' };
  assert.equal(d.app.diagnosticsResult(edited), null);
  assert.equal(d.app.diagnosticsSummary(edited), '');
  assert.deepEqual(plain(d.app.diagnosticsGroups(edited)), []);

  d.app.setDiagnosticsScope(d.c, '');
  assert.equal(d.app.diagnosticsResult(d.c), null);
  d.app.setDiagnosticsScope(d.c, 'project');
  d.app.setDiagnosticsProject(d.c, 'SD');
  await run(d, answer(diagnostics()));
  d.app.setDiagnosticsProject(d.c, 'SDX');
  assert.equal(d.app.diagnosticsResult(d.c), null);
});

test('an answer for a newer configuration reloads the connections once and is shown when the row matches', async () => {
  const newer = '2026-12-02T00:00:00.000Z';
  const d = dashboard();
  let loads = 0;
  d.app.fetchConnections = async () => { loads++; d.app.connections = [connection({ updatedAt: newer })]; };
  await run(d, answer(diagnostics({ connectionUpdatedAt: newer })));
  assert.equal(loads, 1);
  assert.ok(d.app.diagnosticsResult(d.app.connections[0]));
  assert.equal(d.app.diagnosticsPanel('c-j').error, '');

  await run(d, answer(diagnostics()), d.app.connections[0]);
  assert.equal(loads, 2);
  assert.equal(d.app.diagnosticsPanel('c-j').result, null);
  assert.equal(d.app.diagnosticsError(d.app.connections[0]), 'The connection changed while the checks ran; run them again');
  assert.equal(d.app.diagnosticsRunning('c-j'), false);
});

test('a run whose scope was changed or panel closed blocks the next one until it is answered, and its answer is dropped', async () => {
  // The server goes on with such a run and refuses a second one for the connection with a 409.
  for (const leave of ['scope', 'project', 'close'] as const) {
    for (const reply of [answer(diagnostics()), answer({ error: 'late failure' }, 500)]) {
      const d = dashboard();
      d.app.toggleDiagnostics(d.c);
      const first = d.app.runDiagnostics(d.c);
      if (leave === 'close') { d.app.toggleDiagnostics(d.c); d.app.toggleDiagnostics(d.c); }
      else d.app.setDiagnosticsScope(d.c, leave === 'project' ? 'project' : '');
      if (leave === 'project') d.app.setDiagnosticsProject(d.c, 'OPS');
      assert.deepEqual([d.app.diagnosticsRunning('c-j'), d.app.diagnosticsRunBlocked(d.c)], [true, true], leave);
      await d.app.runDiagnostics(d.c);
      assert.equal(d.requests.length, 1, leave);

      d.pending[0](reply);
      await first;
      assert.deepEqual([d.app.diagnosticsResult(d.c), d.app.diagnosticsError(d.c), d.app.diagnosticsRunBlocked(d.c)], [null, '', false], leave);
      await run(d, answer(diagnostics()));
      assert.ok(d.app.diagnosticsResult(d.c), leave);
    }
  }
});

test('an error is hidden once the connection changed or the rule it was asked for is gone', async () => {
  const d = dashboard();
  await run(d, answer({ error: 'Jira connection "Jira A" (c-j) cannot be read' }, 409));
  assert.equal(d.app.diagnosticsError(d.c), 'Jira connection "Jira A" (c-j) cannot be read');
  assert.equal(d.app.diagnosticsError({ ...d.c, updatedAt: '2026-12-02T00:00:00.000Z' }), '');

  d.app.setDiagnosticsScope(d.c, 'rule:r2');
  await run(d, answer({ error: 'Integration not found' }, 404));
  assert.equal(d.app.diagnosticsError(d.c), 'Integration not found');
  assert.equal(d.app.diagnosticsError({ ...d.c, usedBy: d.c.usedBy.slice(0, 1) }), '');
});

test('a project key the route would refuse is named without a request', async () => {
  const d = dashboard();
  d.app.toggleDiagnostics(d.c);
  d.app.setDiagnosticsScope(d.c, 'project');
  for (const key of ['SD-1', 'S D', '1SD']) {
    d.app.setDiagnosticsProject(d.c, key);
    await d.app.runDiagnostics(d.c);
    assert.equal(d.app.diagnosticsError(d.c), 'Enter a project key, for example PROJ', key);
    assert.equal(d.app.diagnosticsRunBlocked(d.c), false, key);
  }
  assert.equal(d.requests.length, 0);
  d.app.setDiagnosticsProject(d.c, 'SD');
  assert.equal(d.app.diagnosticsError(d.c), '');
});

test('a refused or failed run says why; a 401 is left to the session handling', async () => {
  const d = dashboard();
  for (const [reply, error] of [
    [answer({ error: 'Integration not found' }, 404), 'Integration not found'],
    [answer({}, 500), 'Access check failed'],
    [answer({}), 'Access check failed'],
    [answer({ error: 'Unauthorized' }, 401), ''],
  ] as const) {
    await run(d, reply);
    assert.deepEqual([d.app.diagnosticsError(d.c), d.app.diagnosticsRunning('c-j')], [error, false]);
  }
  d.context.apiRequest = async () => { throw new Error('Failed to fetch'); };
  await d.app.runDiagnostics(d.c);
  assert.equal(d.app.diagnosticsError(d.c), 'Failed to fetch');
});

test('two connections run independently', async () => {
  const d = dashboard([connection(), freshdesk()]);
  const [jira, desk] = d.app.connections;
  d.app.toggleDiagnostics(jira);
  d.app.toggleDiagnostics(desk);
  const first = d.app.runDiagnostics(jira);
  const second = d.app.runDiagnostics(desk);
  d.pending[1](answer(diagnostics({ connectionId: 'c-f', provider: 'freshdesk', checks: [check('auth', 'CONFIRMED')] })));
  await second;
  assert.equal(d.app.diagnosticsSummary(desk), '1 confirmed');
  assert.equal(d.app.diagnosticsRunning('c-j'), true);
  d.pending[0](answer(diagnostics()));
  await first;
  assert.equal(d.app.diagnosticsSummary(jira), '1 confirmed, 1 access denied, 1 not confirmed');
  assert.equal(d.app.diagnosticsSummary(desk), '1 confirmed');
  assert.equal(d.app.diagnosticsProvider(jira), 'Jira');
  assert.equal(d.app.diagnosticsProvider(desk), 'Freshdesk');
});

test('markup: a button a readable row only has, and a panel with a live summary and an alert', () => {
  const buttons: Array<Record<string, string>> = [];
  const roles: Record<string, string[]> = {};
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'button' && attrs['@click'] === 'toggleDiagnostics(c)') buttons.push(attrs);
      if (attrs.role && /diagnostics/.test(JSON.stringify(attrs))) roles[attrs.role] = [attrs['x-show'], attrs['x-text']];
    },
  });
  parser.write(html);
  parser.end();
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0]['x-show'], '!c.unreadable', 'a connection that cannot be read has no such button');
  assert.equal(buttons[0][':aria-controls'], "'connection-diagnostics-' + c.id");
  assert.deepEqual(Object.keys(roles).sort(), ['alert', 'group']);
  const panel = html.slice(html.indexOf('<!-- Check access'), html.indexOf('</li>', html.indexOf('<!-- Check access')));
  assert.match(panel, /<div role="status"[^>]*>\s*<p x-show="diagnosticsRunning\(c\.id\)"[^>]*>Checking…<\/p>\s*<p x-show="diagnosticsResult\(c\)"/);
  assert.match(panel, /<button type="submit" :aria-disabled=/, 'a run does not take the focus from the button');
  assert.equal(panel.includes('x-html'), false, 'the panel renders text only');
  assert.match(panel, /<template x-if="!c\.unreadable &amp;&amp; diagnosticsIsOpen\(c\.id\)">/);
});
