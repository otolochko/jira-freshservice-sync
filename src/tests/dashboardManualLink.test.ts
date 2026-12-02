import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';

/** Same vm harness as dashboardLinkStatus.test.ts; the confirmation (askConfirm) answers with \`answer\`. */
function dashboard(answer = true) {
  const confirms: string[] = [];
  const context = vm.createContext({
    localStorage: { getItem: () => 'dashboard', setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: {
      location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} },
      addEventListener: () => {},
    },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); return answer; };
  app.fetchStats = async () => {};
  app.linkPushDelay = async () => {};
  return { app, context, notices, confirms };
}

const jsonRes = (data: unknown, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => data });
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'i1', name: 'Service desk', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f',
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', ...over,
});
const link = (over: Record<string, unknown> = {}) => ({
  id: 'l1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105, state: 'ACTIVE', pending: [], missingRemote: null, ...over,
});

type Reply = { ok: boolean; status?: number; body: unknown };

/**
 * A dashboard whose apiRequest answers the link, unlink, queue and log-run routes.
 * \`links\` and \`unlink\` are consumed in order; the last reply repeats.
 */
function setup(opts: { links?: Reply[]; unlink?: Reply[]; retire?: Reply[]; jobs?: unknown[]; runs?: unknown; rules?: unknown[]; answer?: boolean } = {}) {
  const d = dashboard(opts.answer ?? true);
  const requests: Array<{ url: string; init?: any }> = [];
  let linkIdx = 0;
  let unlinkIdx = 0;
  let retireIdx = 0;
  let jobIdx = 0;
  d.app.integrations = opts.rules ?? [rule()];
  d.app.fetchLinks = async () => { requests.push({ url: 'fetchLinks' }); return true; };
  d.context.apiRequest = async (url: string, init?: any) => {
    requests.push({ url, init });
    if (/^\/api\/integrations\/[^/]+\/links$/.test(url)) {
      const list = opts.links || [{ ok: true, status: 201, body: { link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 }, seeded: {}, artifacts: true, warnings: [] } }];
      const r = list[Math.min(linkIdx++, list.length - 1)];
      return jsonRes(r.body, r.ok, r.status);
    }
    if (/^\/api\/integrations\/[^/]+\/links\/[^/]+\/unlink$/.test(url)) {
      const list = opts.unlink || [{ ok: true, body: { success: true } }];
      const r = list[Math.min(unlinkIdx++, list.length - 1)];
      return jsonRes(r.body, r.ok, r.status);
    }
    if (/^\/api\/integrations\/[^/]+\/links\/[^/]+$/.test(url) && init?.method === 'DELETE') {
      const list = opts.retire || [{ ok: true, body: { success: true, removed: true, pendingJobsRemoved: 0 } }];
      const r = list[Math.min(retireIdx++, list.length - 1)];
      return jsonRes(r.body, r.ok, r.status);
    }
    if (url.startsWith('/api/queue/jobs/')) {
      const jobs = opts.jobs || [{ status: 'COMPLETED', attempts: 1 }];
      return jsonRes({ job: jobs[Math.min(jobIdx++, jobs.length - 1)] });
    }
    if (url.startsWith('/api/logs/runs')) return jsonRes({ runs: opts.runs ?? [] });
    throw new Error('unexpected ' + url);
  };
  const posts = (pattern: RegExp) => requests.filter(r => pattern.test(r.url) && r.init?.method === 'POST');
  const linkPosts = () => posts(/\/links$/);
  const unlinkPosts = () => posts(/\/unlink$/);
  return { ...d, requests, linkPosts, unlinkPosts };
}

/** Opens the form and fills it like a user would. */
function fill(app: any, fields: Record<string, unknown>) {
  app.openLinkForm();
  Object.assign(app.linkForm, fields);
}

// --- Form: rules and directions ---------------------------------------------

test('linkFormRules lists only rules with both connections, disabled rules included', () => {
  const { app } = dashboard();
  app.integrations = [
    rule({ id: 'a' }),
    rule({ id: 'b', enabled: false }),
    rule({ id: 'c', jiraConnectionId: '' }),
    rule({ id: 'd', freshConnectionId: null }),
  ];
  assert.deepEqual(plain(app.linkFormRules.map((r: any) => r.id)), ['a', 'b']);
  app.integrations = undefined;
  assert.deepEqual(plain(app.linkFormRules), []);
});

const directionCases: Array<[string, Record<string, unknown> | null, string[]]> = [
  ['bidirectional rule offers both directions', rule(), ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']],
  ['JIRA_TO_FRESH rule', rule({ direction: 'JIRA_TO_FRESH' }), ['JIRA_TO_FRESH']],
  ['FRESH_TO_JIRA rule', rule({ direction: 'FRESH_TO_JIRA' }), ['FRESH_TO_JIRA']],
  ['disabled rule offers no direction', rule({ enabled: false }), []],
  ['rule without a connection offers no direction', rule({ freshConnectionId: '' }), []],
  ['no rule selected', null, []],
];
for (const [name, r, expected] of directionCases) {
  test(`linkFormDirections: ${name}`, () => {
    const { app } = dashboard();
    app.integrations = r ? [r] : [rule({ id: 'other' })];
    app.linkForm.integrationId = 'i1';
    const options = app.linkFormDirections();
    assert.deepEqual(plain(options.map((o: any) => o.value)), expected);
    for (const o of options) assert.ok(o.label.length > 0);
  });
}

test('linkFormDirections: JIRA_WINS and FRESH_WINS do not restrict the initial direction', () => {
  const { app } = dashboard();
  for (const conflictResolution of ['JIRA_WINS', 'FRESH_WINS']) {
    app.integrations = [rule({ conflictResolution })];
    app.linkForm.integrationId = 'i1';
    assert.deepEqual(plain(app.linkFormDirections().map((o: any) => o.value)), ['JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
  }
});

test('openLinkForm resets the form and preselects the only eligible rule', () => {
  const { app } = dashboard();
  app.integrations = [rule(), rule({ id: 'x', jiraConnectionId: '' })];
  app.linkForm = { integrationId: 'stale', jiraKey: 'OLD-1', freshTicketId: '9', initialDirection: 'FRESH_TO_JIRA', pairingArtifacts: false, busy: false, error: 'old', subtasks: { subtasks: 1 } };
  app.openLinkForm();
  assert.equal(app.linkFormOpen, true);
  assert.deepEqual(plain(app.linkForm), { integrationId: 'i1', jiraKey: '', freshTicketId: '', initialDirection: 'NONE', pairingArtifacts: true, busy: false, error: '', subtasks: null });
  app.integrations = [rule(), rule({ id: 'i2' })];
  app.openLinkForm();
  assert.equal(app.linkForm.integrationId, '');
  assert.equal(app.linkForm.initialDirection, 'NONE');
});

test('closeLinkForm is ignored while a request is in flight', () => {
  const { app } = dashboard();
  app.openLinkForm();
  app.linkForm.busy = true;
  app.closeLinkForm();
  assert.equal(app.linkFormOpen, true);
  app.linkForm.busy = false;
  app.closeLinkForm();
  assert.equal(app.linkFormOpen, false);
});

test('onLinkFormRuleChange drops a direction the new rule does not allow and a pending sub-task confirmation', () => {
  const { app } = dashboard();
  app.integrations = [rule(), rule({ id: 'i2', direction: 'JIRA_TO_FRESH' }), rule({ id: 'i3', enabled: false })];
  fill(app, { integrationId: 'i1', initialDirection: 'FRESH_TO_JIRA', subtasks: { subtasks: 1, tasks: 0 } });
  app.linkForm.integrationId = 'i2';
  app.onLinkFormRuleChange();
  assert.equal(app.linkForm.initialDirection, 'NONE');
  assert.equal(app.linkForm.subtasks, null);
  app.linkForm.initialDirection = 'JIRA_TO_FRESH';
  app.linkForm.integrationId = 'i1';
  app.onLinkFormRuleChange();
  assert.equal(app.linkForm.initialDirection, 'JIRA_TO_FRESH');
  app.linkForm.integrationId = 'i3';
  app.onLinkFormRuleChange();
  assert.equal(app.linkForm.initialDirection, 'NONE');
});

// --- Form: submit ------------------------------------------------------------

const invalidCases: Array<[string, Record<string, unknown>, string]> = [
  ['no rule', { integrationId: '', jiraKey: 'SD-7', freshTicketId: '205' }, 'Select an integration rule'],
  ['bad key', { integrationId: 'i1', jiraKey: 'SD 7', freshTicketId: '205' }, 'Enter a Jira issue key such as SD-101'],
  ['empty key', { integrationId: 'i1', jiraKey: '  ', freshTicketId: '205' }, 'Enter a Jira issue key such as SD-101'],
  ['non-numeric ticket', { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: 'abc' }, 'Enter a Freshworks ticket ID such as 105'],
  ['zero ticket', { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '0' }, 'Enter a Freshworks ticket ID such as 105'],
];
for (const [name, fields, error] of invalidCases) {
  test(`submitLinkForm: ${name} is refused in the browser and sends nothing`, async () => {
    const d = setup();
    fill(d.app, fields);
    await d.app.submitLinkForm();
    assert.equal(d.requests.length, 0);
    assert.equal(d.app.linkForm.error, error);
    assert.equal(d.app.linkForm.busy, false);
    assert.equal(d.app.linkFormOpen, true);
  });
}

test('submitLinkForm: NONE sends the normalized body, closes the form and reports a link without a copy', async () => {
  const d = setup();
  fill(d.app, { integrationId: 'i1', jiraKey: ' sd-7 ', freshTicketId: '#205' });
  await d.app.submitLinkForm();
  const posts = d.linkPosts();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/integrations/i1/links');
  assert.equal(posts[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(posts[0].init.body), { jiraKey: 'SD-7', freshTicketId: 205, initialDirection: 'NONE', pairingArtifacts: true });
  assert.equal(d.app.linkFormOpen, false);
  assert.equal(d.app.linkForm.busy, false);
  assert.deepEqual(plain(d.app.linkPushes.new1), { busy: false, tone: 'success', text: 'Linked; nothing was copied' });
  assert.deepEqual(plain(d.app.linkLastPush), { label: 'SD-7 / #205', tone: 'success', text: 'Linked; nothing was copied' });
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
  assert.ok(!d.requests.some(r => r.url.startsWith('/api/queue/jobs/')));
});

test('submitLinkForm: the integration id in the URL is encoded and pairingArtifacts can be switched off', async () => {
  const d = setup({ rules: [rule({ id: 'a/b' })] });
  fill(d.app, { integrationId: 'a/b', jiraKey: 'SD-7', freshTicketId: '205', pairingArtifacts: false });
  await d.app.submitLinkForm();
  const posts = d.requests.filter(r => r.init?.method === 'POST');
  assert.equal(posts[0].url, '/api/integrations/a%2Fb/links');
  assert.equal(JSON.parse(posts[0].init.body).pairingArtifacts, false);
});

test('submitLinkForm: a directed link tracks the returned job like a push', async () => {
  const d = setup({
    links: [{ ok: true, status: 201, body: { link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 }, jobId: 'job-9', warnings: [] } }],
    jobs: [{ status: 'PENDING', attempts: 0 }, { status: 'COMPLETED', attempts: 1 }],
    runs: [{ status: 'SUCCESS', message: 'Updated', attempts: 1 }],
  });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205', initialDirection: 'JIRA_TO_FRESH' });
  await d.app.submitLinkForm();
  assert.equal(JSON.parse(d.linkPosts()[0].init.body).initialDirection, 'JIRA_TO_FRESH');
  assert.deepEqual(d.requests.filter(r => r.url.startsWith('/api/queue/jobs/')).map(r => r.url), ['/api/queue/jobs/job-9', '/api/queue/jobs/job-9']);
  assert.ok(d.requests.some(r => r.url === '/api/logs/runs?runId=job-9'));
  assert.deepEqual(plain(d.app.linkPushes.new1), { busy: false, tone: 'success', text: 'Success: Updated' });
  assert.equal(d.app.linkLastPush.label, 'SD-7 / #205');
});

test('submitLinkForm: the pair row is busy while the initial sync is tracked', async () => {
  const d = setup({ links: [{ ok: true, status: 201, body: { link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 }, jobId: 'job-9' } }] });
  let release: () => void = () => {};
  d.app.linkPushDelay = () => new Promise<void>(resolve => { release = resolve; });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205', initialDirection: 'FRESH_TO_JIRA' });
  const run = d.app.submitLinkForm();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.app.linkPushes.new1.busy, true);
  assert.equal(d.app.linkLastPush.tone, 'pending');
  // A push or an unlink of that row waits for the tracking to end.
  d.app.unlinkLink(link({ id: 'new1' }));
  assert.equal(d.unlinkPosts().length, 0);
  release();
  await run;
  assert.equal(d.app.linkPushes.new1.busy, false);
});

test('submitLinkForm: warnings of a created link are shown as an error toast', async () => {
  const d = setup({ links: [{ ok: true, status: 201, body: { link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 }, warnings: ['remote link failed', 'pairing note failed'] } }] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  const warning = d.notices.find(n => n.text.includes('warnings'));
  assert.deepEqual(warning, { text: 'SD-7 / #205: linked with warnings: remote link failed; pairing note failed', type: 'error' });
  assert.equal(d.app.linkPushes.new1.tone, 'success');
});

test('submitLinkForm: a refusal keeps the form open with the server message', async () => {
  const d = setup({ links: [{ ok: false, status: 409, body: { error: 'SD-7 is already linked', existingLinkId: 'l9' } }] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  assert.equal(d.app.linkFormOpen, true);
  assert.equal(d.app.linkForm.error, 'SD-7 is already linked');
  assert.equal(d.app.linkForm.subtasks, null);
  assert.equal(d.app.linkForm.busy, false);
  assert.deepEqual(plain(d.app.linkPushes), {});
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 0);
});

test('submitLinkForm: a refusal without a body names the HTTP status', async () => {
  const d = setup({ links: [{ ok: false, status: 502, body: {} }] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  assert.equal(d.app.linkForm.error, 'Linking failed (HTTP 502)');
});

test('submitLinkForm: a network error is shown in the form', async () => {
  const d = setup();
  d.context.apiRequest = async () => { throw new Error('network down'); };
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  assert.equal(d.app.linkForm.error, 'network down');
  assert.equal(d.app.linkForm.busy, false);
  assert.equal(d.app.linkFormOpen, true);
});

test('submitLinkForm: a second submit while the first is in flight sends nothing', async () => {
  const d = setup();
  let resolve: (v: unknown) => void = () => {};
  const base = d.context.apiRequest;
  d.context.apiRequest = (url: string, init?: any) => {
    d.requests.push({ url, init });
    return new Promise(r => { resolve = r; });
  };
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  const first = d.app.submitLinkForm();
  assert.equal(d.app.linkForm.busy, true);
  await d.app.submitLinkForm();
  await d.app.submitLinkForm(true);
  assert.equal(d.requests.length, 1);
  d.context.apiRequest = base;
  resolve(jsonRes({ link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 } }, true, 201));
  await first;
  assert.equal(d.app.linkFormOpen, false);
});

test('submitLinkForm: leaving the page while the POST is in flight stores nothing', async () => {
  const d = setup();
  let resolve: (v: unknown) => void = () => {};
  d.context.apiRequest = () => new Promise(r => { resolve = r; });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  const run = d.app.submitLinkForm();
  d.app.leaveLinksPage();
  resolve(jsonRes({ link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 } }, true, 201));
  await run;
  assert.deepEqual(plain(d.app.linkPushes), {});
  assert.equal(d.app.linkLastPush, null);
  assert.equal(d.notices.length, 0);
});

// --- Form: sub-task confirmation --------------------------------------------

const SUBTASK_409: Reply = { ok: false, status: 409, body: { error: 'Sub-tasks would be mirrored', subtasks: 2, tasks: 1 } };
const CREATED: Reply = { ok: true, status: 201, body: { link: { id: 'new1', jiraIssueKey: 'SD-7', freshTicketId: 205 }, warnings: [] } };

test('sub-task 409 shows the counts and the confirmation resends the counted request', async () => {
  const d = setup({ links: [SUBTASK_409, CREATED] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'sd-7', freshTicketId: '205', initialDirection: 'JIRA_TO_FRESH', pairingArtifacts: false });
  await d.app.submitLinkForm();
  assert.equal(d.app.linkFormOpen, true);
  assert.equal(d.app.linkForm.error, '');
  assert.ok(d.app.linkForm.subtasks);
  assert.equal(d.app.linkSubtaskText(), 'SD-7 / #205 has 2 Jira sub-tasks and 1 Freshworks task without a mirror. Sub-task sync of this rule copies them to the other side after linking.');
  assert.equal(d.app.linkSubtaskButton(), 'Link and mirror 3 sub-tasks');

  // The counted pair and rule stay; the direction and artifacts option follow the form.
  d.app.linkForm.jiraKey = 'SD-8';
  d.app.linkForm.freshTicketId = '999';
  d.app.linkForm.integrationId = 'other';
  d.app.linkForm.initialDirection = 'NONE';
  d.app.linkForm.pairingArtifacts = true;
  await d.app.submitLinkForm(true);
  const bodies = d.linkPosts().map(r => JSON.parse(r.init.body));
  assert.deepEqual(bodies, [
    { jiraKey: 'SD-7', freshTicketId: 205, initialDirection: 'JIRA_TO_FRESH', pairingArtifacts: false },
    { jiraKey: 'SD-7', freshTicketId: 205, initialDirection: 'NONE', pairingArtifacts: true, allowSubtaskMirroring: true },
  ]);
  assert.deepEqual(d.linkPosts().map(r => r.url), ['/api/integrations/i1/links', '/api/integrations/i1/links']);
  assert.equal(d.app.linkForm.subtasks, null);
  assert.equal(d.app.linkFormOpen, false);
  assert.equal(d.app.linkPushes.new1.tone, 'success');
});

test('sub-task texts use the singular and leave out a zero count', () => {
  const { app } = dashboard();
  const request = { jiraKey: 'SD-7', freshTicketId: 205 };
  app.linkForm.subtasks = { subtasks: 1, tasks: 0, integrationId: 'i1', request };
  assert.equal(app.linkSubtaskText(), 'SD-7 / #205 has 1 Jira sub-task without a mirror. Sub-task sync of this rule copies them to the other side after linking.');
  assert.equal(app.linkSubtaskButton(), 'Link and mirror 1 sub-task');
  app.linkForm.subtasks = { subtasks: 0, tasks: 2, integrationId: 'i1', request };
  assert.equal(app.linkSubtaskText(), 'SD-7 / #205 has 2 Freshworks tasks without a mirror. Sub-task sync of this rule copies them to the other side after linking.');
  app.linkForm.subtasks = null;
  assert.equal(app.linkSubtaskText(), '');
});

test('the sub-task confirmation without a pending 409 sends nothing', async () => {
  const d = setup();
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm(true);
  assert.equal(d.requests.length, 0);
});

test('a second 409 after the confirmation is shown as an error, not as another confirmation', async () => {
  const d = setup({ links: [SUBTASK_409, { ...SUBTASK_409, body: { error: 'Link is busy', subtasks: 2, tasks: 1 } }] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  await d.app.submitLinkForm(true);
  assert.equal(d.app.linkForm.subtasks, null);
  assert.equal(d.app.linkForm.error, 'Link is busy');
});

test('a new submit after a sub-task 409 drops the stored confirmation', async () => {
  const d = setup({ links: [SUBTASK_409] });
  fill(d.app, { integrationId: 'i1', jiraKey: 'SD-7', freshTicketId: '205' });
  await d.app.submitLinkForm();
  assert.ok(d.app.linkForm.subtasks);
  d.app.linkForm.jiraKey = 'bad key';
  await d.app.submitLinkForm();
  assert.equal(d.app.linkForm.subtasks, null);
  assert.equal(d.linkPosts().length, 1);
});

// --- Unlink -----------------------------------------------------------------

const UNLINK_HEAD = 'Unlink SD-1 from Freshworks ticket #105?\n\n'
  + 'Both records stay in Jira and Freshworks as they are, and so do the pairing comment and note, the remote link and the ID fields. '
  + 'Queued and failed sync jobs and unfinished deliveries of this pair are discarded.';
const SUPPRESS_TAIL = '\n\nBoth records are added to the ignored records of this rule, so scheduled checks and migrations do not create a new copy of either.';
const NO_SUPPRESS_TAIL = '\n\nAutomatic re-creation is not prevented: a record changed within the last check window, or changed later, can be created again on the other side as a new copy.';

test('unlinkLink: suppression is on by default; confirm text and request body', async () => {
  const d = setup();
  await d.app.unlinkLink(link());
  assert.deepEqual(d.confirms, [UNLINK_HEAD + SUPPRESS_TAIL]);
  const posts = d.unlinkPosts();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/integrations/i1/links/l1/unlink');
  assert.equal(posts[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(posts[0].init.body), { jiraKey: 'SD-1', freshTicketId: 105, suppressRediscovery: true });
  assert.deepEqual(plain(d.app.linkPushes.l1), { busy: false, tone: 'success', text: 'Unlinked; this rule ignores both records from now on' });
  assert.deepEqual(plain(d.app.linkLastPush), { label: 'SD-1 / #105', tone: 'success', text: 'Unlinked; this rule ignores both records from now on' });
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('unlinkLink: without suppression the confirm warns about re-creation and the body says false', async () => {
  const d = setup();
  d.app.setUnlinkSuppress('l1', false);
  await d.app.unlinkLink(link());
  assert.deepEqual(d.confirms, [UNLINK_HEAD + NO_SUPPRESS_TAIL]);
  assert.equal(JSON.parse(d.unlinkPosts()[0].init.body).suppressRediscovery, false);
  assert.equal(d.app.linkPushes.l1.text, 'Unlinked');
});

test('setUnlinkSuppress is kept per pair', async () => {
  const d = setup();
  d.app.setUnlinkSuppress('l2', false);
  await d.app.unlinkLink(link());
  assert.equal(JSON.parse(d.unlinkPosts()[0].init.body).suppressRediscovery, true);
  d.app.setUnlinkSuppress('l1', false);
  d.app.setUnlinkSuppress('l1', true);
  await d.app.unlinkLink(link());
  assert.equal(JSON.parse(d.unlinkPosts()[1].init.body).suppressRediscovery, true);
});

test('unlinkLink: a pair with unfinished work says it is dropped', async () => {
  const d = setup();
  await d.app.unlinkLink(link({ state: 'NEEDS_REVIEW', pending: [{ kind: 'NEEDS_REVIEW' }] }));
  assert.equal(d.confirms[0], UNLINK_HEAD + ' This pair still has unfinished work; it is dropped and not completed.' + SUPPRESS_TAIL);
});

test('unlinkLink: a cancelled confirm sends nothing and changes nothing', async () => {
  const d = setup({ answer: false });
  await d.app.unlinkLink(link());
  assert.equal(d.confirms.length, 1);
  assert.equal(d.requests.length, 0);
  assert.deepEqual(plain(d.app.linkPushes), {});
  assert.equal(d.app.linkLastPush, null);
});

test('unlinkLink: a busy row asks nothing and sends nothing', async () => {
  const d = setup();
  d.app.linkPushes = { l1: { busy: true, tone: '', text: '' } };
  await d.app.unlinkLink(link());
  assert.equal(d.confirms.length, 0);
  assert.equal(d.requests.length, 0);
});

test('unlinkLink: a 409 for a changed pair is shown on the row and the list reloads', async () => {
  const d = setup({ unlink: [{ ok: false, status: 409, body: { error: 'Link changed; reload' } }] });
  await d.app.unlinkLink(link());
  assert.deepEqual(plain(d.app.linkPushes.l1), { busy: false, tone: 'failed', text: 'Link changed; reload' });
  assert.equal(d.app.linkLastPush.text, 'Link changed; reload');
  assert.deepEqual(d.notices.at(-1), { text: 'Link changed; reload', type: 'error' });
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('unlinkLink: an error without a body names the HTTP status', async () => {
  const d = setup({ unlink: [{ ok: false, status: 500, body: {} }] });
  await d.app.unlinkLink(link());
  assert.equal(d.app.linkPushes.l1.text, 'Unlink failed (HTTP 500)');
});

test('unlinkLink: the identifiers in the URL are encoded', async () => {
  const d = setup();
  await d.app.unlinkLink(link({ id: 'l/1', integrationId: 'i 1' }));
  assert.equal(d.unlinkPosts()[0].url, '/api/integrations/i%201/links/l%2F1/unlink');
});

test('unlinkLink: leaving the page while the request is in flight stores nothing', async () => {
  const d = setup();
  let resolve: (v: unknown) => void = () => {};
  let sent = 0;
  d.context.apiRequest = () => { sent++; return new Promise(r => { resolve = r; }); };
  const run = d.app.unlinkLink(link());
  await settle();
  assert.equal(sent, 1, 'the request was sent after the confirmation');
  d.app.leaveLinksPage();
  const before = JSON.stringify(d.app.linkPushes);
  resolve(jsonRes({ success: true }));
  await run;
  assert.equal(JSON.stringify(d.app.linkPushes), before);
  assert.equal(d.app.linkLastPush, null);
  assert.equal(d.notices.length, 0);
});

const RETIRE_TEXT = 'Retire the pair SD-1 / #105?\n\n'
  + 'Use this when both the Jira issue and the Freshworks ticket were deleted. Both are read first; if either still exists nothing is removed (unlink the pair instead). '
  + 'Nothing is written to Jira or Freshworks. Queued and failed sync jobs and unfinished deliveries of this pair are discarded.';
const MISSING = { state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } };

test('retireLink: confirm text, encoded DELETE without a body and the success outcome', async () => {
  const d = setup();
  await d.app.retireLink(link({ ...MISSING, id: 'l/1', integrationId: 'i 1' }));
  assert.deepEqual(d.confirms, [RETIRE_TEXT]);
  const deletes = d.requests.filter(r => r.init?.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].url, '/api/integrations/i%201/links/l%2F1');
  assert.equal(deletes[0].init.body, undefined);
  assert.deepEqual(plain(d.app.linkPushes['l/1']), { busy: false, tone: 'success', text: 'Retired; both records were gone' });
  assert.deepEqual(plain(d.app.linkLastPush), { label: 'SD-1 / #105', tone: 'success', text: 'Retired; both records were gone' });
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('retireLink: a cancelled confirm sends nothing and changes nothing', async () => {
  const d = setup({ answer: false });
  await d.app.retireLink(link(MISSING));
  assert.equal(d.confirms.length, 1);
  assert.equal(d.requests.length, 0);
  assert.deepEqual(plain(d.app.linkPushes), {});
  assert.equal(d.app.linkLastPush, null);
});

test('retireLink: a busy row asks nothing and sends nothing', async () => {
  const d = setup();
  d.app.linkPushes = { l1: { busy: true, tone: '', text: '' } };
  await d.app.retireLink(link(MISSING));
  assert.equal(d.confirms.length, 0);
  assert.equal(d.requests.length, 0);
});

test('retireLink: a refusal of the server is the failed outcome of the row', async () => {
  const cases: Array<[Reply, string]> = [
    [{ ok: false, status: 409, body: { error: 'A linked provider record still exists' } }, 'A linked provider record still exists'],
    [{ ok: false, status: 409, body: { error: 'Sync link is being processed' } }, 'Sync link is being processed'],
    [{ ok: false, status: 502, body: { error: 'Unable to confirm that both provider records are absent' } }, 'Unable to confirm that both provider records are absent'],
    [{ ok: false, status: 500, body: {} }, 'Retire failed (HTTP 500)'],
  ];
  for (const [reply, text] of cases) {
    const d = setup({ retire: [reply] });
    await d.app.retireLink(link(MISSING));
    assert.deepEqual(plain(d.app.linkPushes.l1), { busy: false, tone: 'failed', text });
    assert.deepEqual(d.notices.at(-1), { text, type: 'error' });
  }
});

test('retireLink: leaving the page while the request is in flight stores nothing', async () => {
  const d = setup();
  let resolve: (v: unknown) => void = () => {};
  let sent = 0;
  d.context.apiRequest = () => { sent++; return new Promise(r => { resolve = r; }); };
  const run = d.app.retireLink(link(MISSING));
  await settle();
  assert.equal(sent, 1, 'the request was sent after the confirmation');
  d.app.leaveInboxPage();
  const before = JSON.stringify(d.app.linkPushes);
  resolve(jsonRes({ success: true }));
  await run;
  assert.equal(JSON.stringify(d.app.linkPushes), before);
  assert.equal(d.app.linkLastPush, null);
  assert.equal(d.notices.length, 0);
});

test('unlinkLink and retireLink: leaving the page while the confirmation is open sends nothing and stores nothing', async () => {
  for (const [run, leave] of [
    [(app: any) => app.unlinkLink(link()), (app: any) => app.leaveLinksPage()],
    [(app: any) => app.retireLink(link(MISSING)), (app: any) => app.leaveInboxPage()],
  ] as const) {
    const d = setup();
    let answer: (yes: boolean) => void = () => {};
    d.app.askConfirm = () => new Promise<boolean>(resolve => { answer = resolve; });
    const pending = run(d.app);
    leave(d.app);
    answer(true);
    await pending;
    assert.deepEqual(d.requests, []);
    assert.deepEqual(plain(d.app.linkPushes), {});
    assert.equal(d.app.linkLastPush, null);
    assert.equal(d.notices.length, 0);
  }
});

test('openLinksPage closes the link form and resets the unlink choices', () => {
  const { app } = dashboard();
  app.fetchIntegrations = async () => {};
  app.fetchLinks = async () => {};
  app.linkFormOpen = true;
  app.unlinkSuppress = { l1: false };
  app.openLinksPage();
  assert.equal(app.linkFormOpen, false);
  assert.deepEqual(plain(app.unlinkSuppress), {});
});

// --- Markup -----------------------------------------------------------------

const pageStart = html.indexOf('id="links-page"');
const page = html.slice(pageStart, html.indexOf('<!-- TAB 2: INTEGRATIONS MANAGER', pageStart));

test('links page markup: link form, default NONE radio, artifacts checkbox and Unlink controls', () => {
  assert.ok(pageStart > 0);
  assert.match(page, /@click="linkFormOpen \? closeLinkForm\(\) : openLinkForm\(\)"/);
  assert.match(page, /<form id="link-form" x-show="linkFormOpen"[^>]*@submit\.prevent="submitLinkForm\(\)"/);
  assert.match(page, /<input type="radio" name="link-form-direction" value="NONE" x-model="linkForm\.initialDirection"/);
  assert.match(page, /None — keep both as they are/);
  assert.match(page, /<template x-for="option in linkFormDirections\(\)"/);
  assert.match(page, /<input type="checkbox" x-model="linkForm\.pairingArtifacts"/);
  assert.match(page, /@click="submitLinkForm\(true\)"[^>]*x-text="linkSubtaskButton\(\)"/);
  assert.match(page, /@click="unlinkLink\(link\)" :aria-disabled="linkPushes\[link\.id\]\?\.busy \? 'true' : 'false'"[^>]*>Unlink</);
  assert.match(page, /:checked="unlinkSuppress\[link\.id\] !== false" @change="setUnlinkSuppress\(link\.id, \$event\.target\.checked\)"/);
  assert.match(page, /Prevent automatic re-creation/);
});

test('links page bindings of the link form and Unlink call methods that exist on syncApp()', () => {
  const names = new Set<string>();
  const parser = new Parser({
    onopentag(_name, attrs) {
      for (const [attr, value] of Object.entries(attrs)) {
        if (!/^(x-|[:@])/.test(attr)) continue;
        for (const m of value.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
      }
    },
  });
  parser.write(page);
  parser.end();
  const { app } = dashboard();
  const expected = ['openLinkForm', 'closeLinkForm', 'onLinkFormRuleChange', 'linkFormDirections', 'submitLinkForm', 'linkSubtaskText', 'linkSubtaskButton', 'unlinkLink', 'setUnlinkSuppress'];
  for (const name of expected) {
    assert.ok(names.has(name), `${name} is not bound on the links page`);
    assert.equal(typeof app[name], 'function', `${name} is not a method of syncApp()`);
  }
  assert.ok(page.includes('linkFormRules'));
  assert.ok(Array.isArray(app.linkFormRules));
});
