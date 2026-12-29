import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, dashboardSource, loadSyncApp, plain } from './helpers/dashboardHarness.js';

function dashboard(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  });
  const app = loadSyncApp(context);
  const notices: Array<{ text: string; type: string }> = [];
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); return true; };
  app.fetchStats = async () => {};
  app.linkPushDelay = async () => {};
  return { app, context, notices, confirms };
}

const jsonRes = (data: unknown, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => data });

test('link state labels and classes', () => {
  const { app } = dashboard();
  const expected: Record<string, [string, string]> = {
    ACTIVE: ['Active', 'status-success'],
    CLOSED: ['Closed', 'status-skipped'],
    RECOVERY_PENDING: ['Recovery pending', 'status-skipped'],
    NEEDS_REVIEW: ['Needs review', 'status-failed'],
    MISSING_REMOTE: ['Record missing', 'status-failed'],
  };
  for (const [state, [label, cls]] of Object.entries(expected)) {
    assert.equal(app.linkStateLabel(state), label);
    const classes = app.linkStateClass(state);
    assert.deepEqual(Object.keys(classes).filter(k => classes[k]), [cls]);
  }
  assert.equal(app.linkStateLabel('WHATEVER'), '');
  assert.equal(app.linkStateLabel(undefined), '');
  const unknown = app.linkStateClass('WHATEVER');
  assert.deepEqual(Object.keys(unknown).filter(k => unknown[k]), []);
});

test('linkPendingText covers every pending kind', () => {
  const { app } = dashboard();
  const iso = '2026-11-27T10:00:00Z';
  const cases: Array<[unknown, string]> = [
    [{ kind: 'NEEDS_REVIEW' }, 'The creation was recovered without a baseline and waits for a manual resume'],
    [{ kind: 'CREATION_RECOVERY', direction: 'JIRA_TO_FRESH' }, 'A creation is still being confirmed (Jira to Freshworks)'],
    [{ kind: 'CREATION_RECOVERY', direction: 'FRESH_TO_JIRA' }, 'A creation is still being confirmed (Freshworks to Jira)'],
    [{ kind: 'POST_CREATE' }, 'The initial Jira status transition has not been applied yet'],
    [{ kind: 'JIRA_TRANSITION' }, 'A Jira status transition path stopped part way and is finished on the next Freshworks check'],
    [{ kind: 'JIRA_DESCRIPTION' }, 'The Jira description images have not been transferred yet'],
    [{ kind: 'MARKER_CLEANUP', target: 'JIRA' }, 'The creation marker is still in the Jira description'],
    [{ kind: 'MARKER_CLEANUP', target: 'FRESH' }, 'The creation marker is still in the Freshworks description'],
    [{ kind: 'JIRA_FIELDS', fields: ['a', 'b'] }, 'Jira rejected these fields: a, b'],
    [{ kind: 'SIDE_EFFECT', effect: 'COMMENT_JIRA_TO_FRESH', since: iso }, `A delivery was reserved but not finished: comment, Jira to Freshworks (since ${app.formatDate(iso)})`],
    [{ kind: 'SIDE_EFFECT', effect: 'ATTACHMENT_FRESH_TO_JIRA', since: iso }, `A delivery was reserved but not finished: attachment, Freshworks to Jira (since ${app.formatDate(iso)})`],
    [{ kind: 'SIDE_EFFECT', effect: 'SOMETHING_NEW', since: iso }, `A delivery was reserved but not finished: something new (since ${app.formatDate(iso)})`],
    [{ kind: 'SIDE_EFFECT', effect: 'TASK_JIRA_TO_FRESH', since: '' }, 'A delivery was reserved but not finished: task, Jira to Freshworks'],
  ];
  for (const [item, text] of cases) assert.equal(app.linkPendingText(item), text);
});

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'i1', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f',
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', ...over,
});
const link = (over: Record<string, unknown> = {}) => ({
  id: 'l1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105, state: 'ACTIVE', pending: [], missingRemote: null, ...over,
});
const JIRA = { label: 'Push Jira to Freshworks', resume: false, retry: false };
const FRESH = { label: 'Push Freshworks to Jira', resume: false, retry: false };
const RETRY = { label: 'Retry from Freshworks', resume: false, retry: true };
const RESUME = { label: 'Resume from Freshworks', resume: true, retry: false };
const RESUME_NOTE = 'Resuming writes the mapped fields, the description and the status of the Jira issue from the Freshworks ticket. Resuming from Jira is available through the API only and copies the status, priority, assignee and mapped fields of the new Jira issue (usually workflow defaults) to the ticket.';
const NO_RESUME_NOTE = 'This pair needs review, but the rule direction does not allow a resume from Freshworks. Resuming from Jira is available through the API only and copies the status, priority, assignee and mapped fields of the new Jira issue (usually workflow defaults) to the ticket.';
const RECOVERY = { kind: 'CREATION_RECOVERY', direction: 'FRESH_TO_JIRA' };
const REVIEW = { state: 'NEEDS_REVIEW', pending: [{ kind: 'NEEDS_REVIEW' }, RECOVERY] };

const optionCases: Array<[string, Record<string, unknown> | null, Record<string, unknown>, unknown]> = [
  ['missing rule', null, {}, { jira: null, fresh: null, notes: ['The integration rule of this pair was not found'] }],
  ['disabled rule', rule({ enabled: false }), {}, { jira: null, fresh: null, notes: ['A push needs an enabled rule with both connections'] }],
  ['no Jira connection', rule({ jiraConnectionId: '' }), {}, { jira: null, fresh: null, notes: ['A push needs an enabled rule with both connections'] }],
  ['no Fresh connection', rule({ freshConnectionId: null }), {}, { jira: null, fresh: null, notes: ['A push needs an enabled rule with both connections'] }],
  ['JIRA_TO_FRESH', rule({ direction: 'JIRA_TO_FRESH' }), {}, { jira: JIRA, fresh: null, notes: [] }],
  ['FRESH_TO_JIRA', rule({ direction: 'FRESH_TO_JIRA' }), {}, { jira: null, fresh: FRESH, notes: [] }],
  ['bidirectional', rule(), {}, { jira: JIRA, fresh: FRESH, notes: [] }],
  ['JIRA_WINS bidirectional', rule({ conflictResolution: 'JIRA_WINS' }), {}, { jira: JIRA, fresh: null, notes: ['Jira wins in this rule, so a push from Freshworks is not offered'] }],
  ['FRESH_WINS bidirectional', rule({ conflictResolution: 'FRESH_WINS' }), {}, { jira: null, fresh: FRESH, notes: ['Freshworks wins in this rule, so a push from Jira is not offered'] }],
  ['policy ignored on one-way rule', rule({ direction: 'JIRA_TO_FRESH', conflictResolution: 'FRESH_WINS' }), {}, { jira: JIRA, fresh: null, notes: [] }],
  ['NEEDS_REVIEW bidirectional', rule(), REVIEW, { jira: null, fresh: RESUME, notes: [RESUME_NOTE] }],
  ['NEEDS_REVIEW with JIRA_WINS still resumes', rule({ conflictResolution: 'JIRA_WINS' }), REVIEW, { jira: null, fresh: RESUME, notes: [RESUME_NOTE] }],
  ['NEEDS_REVIEW on a JIRA_TO_FRESH rule', rule({ direction: 'JIRA_TO_FRESH' }), REVIEW, { jira: null, fresh: null, notes: [NO_RESUME_NOTE] }],
  ['moved issue', rule(), { jiraIssueKey: 'OTHER-7' }, { jira: null, fresh: FRESH, notes: ['This issue is no longer in project SD, so a push from Jira is not accepted'] }],
  ['moved issue compares the project case-insensitively', rule({ jiraProjectKey: 'sd' }), { jiraIssueKey: 'SD-12' }, { jira: JIRA, fresh: FRESH, notes: [] }],
  ['moved issue does not affect NEEDS_REVIEW', rule(), { ...REVIEW, jiraIssueKey: 'OTHER-7' }, { jira: null, fresh: RESUME, notes: [RESUME_NOTE] }],
  ['JIRA_WINS with JIRA_DESCRIPTION pending offers no button', rule({ conflictResolution: 'JIRA_WINS' }), { pending: [{ kind: 'JIRA_DESCRIPTION' }] }, { jira: null, fresh: null, notes: ['Jira wins in this rule, so a push from Freshworks is not offered', 'A push from Jira waits until the Jira issue creation is finished', 'The next scheduled check retries the unfinished creation'] }],
  ['CREATION_RECOVERY', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'CREATION_RECOVERY', direction: 'FRESH_TO_JIRA' }] }, { jira: null, fresh: null, notes: ['A creation is still being confirmed; it completes when its queued sync job succeeds (check the queue and the audit logs)'] }],
  ['JIRA_DESCRIPTION', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'JIRA_DESCRIPTION' }] }, { jira: null, fresh: RETRY, notes: ['A push from Jira waits until the Jira issue creation is finished'] }],
  ['POST_CREATE', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'POST_CREATE' }] }, { jira: null, fresh: RETRY, notes: ['A push from Jira waits until the Jira issue creation is finished'] }],
  ['POST_CREATE on FRESH_TO_JIRA adds no Jira note', rule({ direction: 'FRESH_TO_JIRA' }), { pending: [{ kind: 'POST_CREATE' }] }, { jira: null, fresh: RETRY, notes: [] }],
  ['JIRA_TRANSITION', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'JIRA_TRANSITION' }] }, { jira: null, fresh: RETRY, notes: ['A push from Jira waits until the Jira status transition path is finished'] }],
  ['JIRA_TRANSITION with JIRA_WINS', rule({ conflictResolution: 'JIRA_WINS' }), { pending: [{ kind: 'JIRA_TRANSITION' }] }, { jira: null, fresh: null, notes: ['Jira wins in this rule, so a push from Freshworks is not offered', 'A push from Jira waits until the Jira status transition path is finished', 'The next scheduled check finishes the transition path'] }],
  ['JIRA_FIELDS only', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'JIRA_FIELDS', fields: ['x'] }] }, { jira: JIRA, fresh: FRESH, notes: [] }],
  ['MISSING_REMOTE', rule(), { state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } }, { jira: JIRA, fresh: FRESH, notes: [] }],
];

for (const [name, r, over, expected] of optionCases) {
  test(`linkPushOptions: ${name}`, () => {
    const { app } = dashboard();
    app.integrations = r ? [r] : [];
    assert.deepEqual(JSON.parse(JSON.stringify(app.linkPushOptions(link(over)))), expected);
  });
}

function pushSetup(opts: { jobs?: unknown[]; manual?: { ok: boolean; status?: number; body: unknown }; resync?: { ok: boolean; status?: number; body: unknown }; runs?: unknown; rule?: Record<string, unknown>; reload?: unknown[]; pair?: unknown } = {}) {
  const d = dashboard();
  const requests: Array<{ url: string; init?: any }> = [];
  let jobIdx = 0;
  d.app.integrations = [rule(opts.rule)];
  const realFetchLinks = d.app.fetchLinks;
  d.app.fetchLinks = async () => {
    requests.push({ url: 'fetchLinks' });
    if (opts.reload) d.app.linksRows = opts.reload;
    return true;
  };
  d.context.apiRequest = async (url: string, init?: any) => {
    requests.push({ url, init });
    if (url === '/api/sync/manual') {
      const m = opts.manual || { ok: true, body: { success: true, jobId: 'job-1' } };
      return jsonRes(m.body, m.ok, m.status);
    }
    if (url === '/api/integrations/i1/links/l1/resync') {
      const m = opts.resync || { ok: true, status: 202, body: { success: true, jobId: 'job-1', queued: true } };
      return jsonRes(m.body, m.ok, m.status);
    }
    if (url.startsWith('/api/queue/jobs/')) {
      const jobs = opts.jobs || [{ status: 'COMPLETED' }];
      return jsonRes({ job: jobs[Math.min(jobIdx++, jobs.length - 1)] });
    }
    if (url.startsWith('/api/logs/runs')) return jsonRes({ runs: opts.runs ?? [] });
    if (url === '/api/integrations/i1/links?freshTicketId=105') return jsonRes(opts.pair ?? { link: null });
    throw new Error('unexpected ' + url);
  };
  return { ...d, requests, realFetchLinks };
}

test('pushLink: declined confirm sends nothing', async () => {
  const d = pushSetup();
  d.app.askConfirm = async () => false;
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.requests.length, 0);
  assert.equal(d.app.linkPushes.l1, undefined);
});

test('pushLink: leaving the page while the confirmation is open sends nothing', async () => {
  const d = pushSetup();
  let answer: (yes: boolean) => void = () => {};
  d.app.askConfirm = () => new Promise<boolean>(resolve => { answer = resolve; });
  const run = d.app.pushLink(link(), 'jira');
  d.app.leaveLinksPage();
  answer(true);
  await run;
  assert.equal(d.requests.length, 0);
  assert.equal(d.app.linkPushes.l1, undefined);
  assert.equal(d.app.linkLastPush, null);
});

test('pushLink: a busy pair asks nothing and sends nothing', async () => {
  const d = pushSetup();
  d.app.linkPushes = { l1: { busy: true, tone: '', text: '' } };
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.confirms.length, 0);
  assert.equal(d.requests.length, 0);
});

test('pushLink: the confirmation names the push and lists the pending work of the pair', async () => {
  const d = pushSetup();
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  await d.app.pushLink(link({ pending: [{ kind: 'JIRA_FIELDS', fields: ['customfield_1'] }] }), 'fresh');
  await d.app.pushLink(link({ pending: [{ kind: 'POST_CREATE' }] }), 'fresh');
  assert.deepEqual(plain(asked.map(r => [r.title, r.confirmLabel, r.tone, r.details])), [
    ['Push Freshworks to Jira', 'Push', 'default', ['Pending: Jira rejected these fields: customfield_1']],
    ['Retry from Freshworks', 'Retry', 'default', ['Pending: The initial Jira status transition has not been applied yet']],
  ]);
});

test('pushLink: request bodies and confirm texts', async () => {
  const d = pushSetup();
  await d.app.pushLink(link(), 'jira');
  await d.app.pushLink(link(), 'fresh');
  await d.app.pushLink(link(REVIEW), 'fresh');
  const bodies = d.requests.filter(r => r.url === '/api/sync/manual').map(r => JSON.parse(r.init.body));
  assert.deepEqual(bodies, [
    { jiraKey: 'SD-1', integrationId: 'i1' },
    { freshTicketId: 105, integrationId: 'i1' },
    { freshTicketId: 105, integrationId: 'i1', resumeCreationRecovery: true },
  ]);
  assert.equal(d.confirms[0], 'Push SD-1 to Freshworks ticket #105?\n\nThe Jira fields changed since the last sync are written to the Freshworks ticket, even where the ticket was edited later. Operating hours and the rule\'s conflict policy (last change wins) do not apply to a manual push.');
  assert.equal(d.confirms[1], 'Push Freshworks ticket #105 to SD-1?\n\nThe ticket fields changed since the last sync are written to the Jira issue, even where the issue was edited later. Operating hours and the rule\'s conflict policy (last change wins) do not apply to a manual push.');
  assert.equal(d.confirms[2], 'Resume SD-1 from Freshworks ticket #105?\n\nThe mapped fields, the description and the status of the Jira issue are written from the current Freshworks ticket, even where the issue was edited later. Operating hours and the rule\'s conflict policy (last change wins) do not apply. If Jira rejects a field, the pair stays in review.');
});

test('pushLink: retry confirm text and request body carry no resume flag', async () => {
  const d = pushSetup({ rule: { conflictResolution: 'JIRA_WINS', direction: 'FRESH_TO_JIRA' } });
  await d.app.pushLink(link({ pending: [{ kind: 'POST_CREATE' }] }), 'fresh');
  assert.equal(d.confirms[0], 'Retry the unfinished Jira creation steps of SD-1 from Freshworks ticket #105?\n\nDescription images are completed first; the initial status and the ticket fields changed since the last sync follow in this push or in the next scheduled check. Operating hours and the rule\'s conflict policy (Jira wins) do not apply to a manual push.');
  const body = JSON.parse(d.requests.find(r => r.url === '/api/sync/manual')!.init.body);
  assert.deepEqual(body, { freshTicketId: 105, integrationId: 'i1' });
});

test('pushLink: a rejected request becomes a failed outcome and clears busy', async () => {
  const d = pushSetup({ manual: { ok: false, status: 400, body: { error: 'Bad pair' } } });
  await d.app.pushLink(link(), 'jira');
  assert.deepEqual(JSON.parse(JSON.stringify(d.app.linkPushes.l1)), { busy: false, tone: 'failed', text: 'Bad pair' });
  assert.equal(d.notices[0].type, 'error');
});

test('pushLink: completed job without a run', async () => {
  const d = pushSetup();
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.app.linkPushes.l1.busy, false);
  assert.equal(d.app.linkPushes.l1.tone, 'skipped');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged');
  assert.ok(d.requests.some(r => r.url === '/api/logs/runs?runId=job-1'));
  assert.ok(d.requests.some(r => r.url === 'fetchLinks'));
});

test('pushLink: completed job with a SUCCESS run', async () => {
  const d = pushSetup({ jobs: [{ status: 'PROCESSING' }, { status: 'COMPLETED' }], runs: [{ status: 'SUCCESS', message: 'Updated ticket', error: null }] });
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.app.linkPushes.l1.tone, 'success');
  assert.equal(d.app.linkPushes.l1.text, 'Success: Updated ticket');
  assert.equal(d.notices[0].type, 'success');
});

test('pushLink: toast type per tone and linkLastPush', async () => {
  const cases: Array<[Parameters<typeof pushSetup>[0], string, string]> = [
    [{ jobs: [{ status: 'FAILED', lastError: 'x' }] }, 'failed', 'error'],
    [{ runs: [{ status: 'SUCCESS', message: 'ok' }] }, 'success', 'success'],
    [{}, 'skipped', 'info'],
    [{ jobs: [{ status: 'PENDING' }] }, 'pending', 'info'],
  ];
  for (const [opts, tone, type] of cases) {
    const d = pushSetup(opts);
    assert.equal(d.app.linkLastPush, null);
    await d.app.pushLink(link(), 'jira');
    assert.equal(d.notices[0].type, type);
    assert.equal(d.app.linkLastPush.tone, tone);
    assert.equal(d.app.linkLastPush.label, 'SD-1 / #105');
    assert.equal(d.app.linkLastPush.text, d.app.linkPushes.l1.text);
    d.app.openLinksPage();
    assert.equal(d.app.linkLastPush, null);
  }
});

test('pushLink: resume that still needs review becomes a failed outcome after one reload', async () => {
  const d = pushSetup({ runs: [{ status: 'SUCCESS', message: 'Updated', attempts: 1 }], jobs: [{ status: 'COMPLETED', attempts: 1 }], reload: [link(REVIEW)] });
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'failed');
  assert.equal(d.app.linkPushes.l1.text, 'Resume not completed, the pair still needs review: Updated');
  assert.equal(d.notices[0].type, 'error');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('pushLink: resume without a run points to the audit log', async () => {
  const d = pushSetup({ reload: [link(REVIEW)] });
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.text, 'Resume not completed, the pair still needs review: see the audit log');
});

test('pushLink: resume that clears the review keeps the normal outcome with one reload', async () => {
  const d = pushSetup({ runs: [{ status: 'SUCCESS', message: 'Updated', attempts: 1 }], jobs: [{ status: 'COMPLETED', attempts: 1 }], reload: [link({ state: 'ACTIVE' })] });
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'success');
  assert.equal(d.app.linkPushes.l1.text, 'Success: Updated');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('pushLink: a resume whose pair left the list is judged by a read of the pair', async () => {
  const d = pushSetup({ reload: [], pair: { link: { id: 'l1', state: 'NEEDS_REVIEW' } } });
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'failed');
  assert.equal(d.app.linkPushes.l1.text, 'Resume not completed, the pair still needs review: see the audit log');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
  assert.equal(d.requests.filter(r => r.url === '/api/integrations/i1/links?freshTicketId=105').length, 1);
});

test('pushLink: a resume whose pair read finds no pair, or another pair, keeps the normal outcome', async () => {
  for (const pair of [{ link: null }, { link: { id: 'other', state: 'NEEDS_REVIEW' } }]) {
    const d = pushSetup({ reload: [], pair });
    await d.app.pushLink(link(REVIEW), 'fresh');
    assert.equal(d.app.linkPushes.l1.tone, 'skipped');
  }
});

test('pushLink: resume with a failed reload keeps the normal outcome', async () => {
  const d = pushSetup({ reload: [link(REVIEW)] });
  d.app.fetchLinks = async () => { d.app.linksRows = [link(REVIEW)]; };
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'skipped');
});

const MISSING = { state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } };

test('pushLink: a completed push without a run on a pair that is still missing says so, after one reload', async () => {
  const d = pushSetup({ reload: [link(MISSING)] });
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.tone, 'skipped');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged; a record is still missing');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('pushLink: a completed push without a run whose pair is readable again keeps the neutral text', async () => {
  const d = pushSetup({ reload: [link({ state: 'ACTIVE' })] });
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('pushLink: a missing-record push whose reload was not applied keeps the neutral text', async () => {
  const d = pushSetup();
  d.app.fetchLinks = async () => { d.requests.push({ url: 'fetchLinks' }); d.app.linksRows = [link(MISSING)]; };
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('pushLink: a missing-record push whose pair left the list is judged by a read of the pair', async () => {
  const d = pushSetup({ reload: [], pair: { link: { id: 'l1', state: 'MISSING_REMOTE' } } });
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged; a record is still missing');
  const readable = pushSetup({ reload: [], pair: { link: { id: 'l1', state: 'ACTIVE' } } });
  await readable.app.pushLink(link(MISSING), 'jira');
  assert.equal(readable.app.linkPushes.l1.text, 'Completed: no changes were logged');
});

test('pushLink: a failed pair read keeps the normal outcome', async () => {
  const d = pushSetup({ reload: [] });
  const other = d.context.apiRequest;
  d.context.apiRequest = async (url: string, init?: any) => url.includes('?freshTicketId=') ? jsonRes({ error: 'down' }, false, 500) : other(url, init);
  await d.app.pushLink(link(MISSING), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged');
  d.context.apiRequest = async (url: string, init?: any) => { if (url.includes('?freshTicketId=')) throw new Error('network down'); return other(url, init); };
  await d.app.pushLink(link(REVIEW), 'fresh');
  assert.equal(d.app.linkPushes.l1.tone, 'skipped');
});

function resumeWithRealReload() {
  const d = pushSetup({ runs: [{ status: 'SUCCESS', message: 'Updated', attempts: 1 }], jobs: [{ status: 'COMPLETED', attempts: 1 }] });
  d.app.fetchLinks = d.realFetchLinks;
  d.app.linksRows = [link(REVIEW)];
  const lists: Array<(res: unknown) => void> = [];
  const other = d.context.apiRequest;
  d.context.apiRequest = (url: string, init?: any) => url.startsWith('/api/links')
    ? new Promise(resolve => lists.push(resolve))
    : other(url, init);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { ...d, lists, settle };
}

test('pushLink: a resume waits for its reload before judging the pair', async () => {
  const d = resumeWithRealReload();
  const push = d.app.pushLink(link(REVIEW), 'fresh');
  await d.settle();
  assert.equal(d.lists.length, 1);
  assert.equal(d.app.linkPushes.l1.busy, true);
  d.lists[0](jsonRes({ links: [link({ state: 'ACTIVE' })], total: 1 }));
  await push;
  assert.equal(d.app.linkPushes.l1.text, 'Success: Updated');
});

test('pushLink: a superseded resume reload does not judge the rows from before the push', async () => {
  const d = resumeWithRealReload();
  const push = d.app.pushLink(link(REVIEW), 'fresh');
  await d.settle();
  const newer = d.app.fetchLinks();
  d.lists[0](jsonRes({ links: [link(REVIEW)], total: 1 }));
  await push;
  assert.equal(d.app.linkPushes.l1.text, 'Success: Updated');
  d.lists[1](jsonRes({ links: [link({ state: 'ACTIVE' })], total: 1 }));
  await newer;
});

test('pushLink: a resume whose reload is answered 401 keeps the normal outcome', async () => {
  const d = resumeWithRealReload();
  const push = d.app.pushLink(link(REVIEW), 'fresh');
  await d.settle();
  d.lists[0](jsonRes({}, false, 401));
  await push;
  assert.equal(d.app.linkPushes.l1.text, 'Success: Updated');
});

test('pushLink: leaving the page during the resume reload stores nothing', async () => {
  const d = resumeWithRealReload();
  const push = d.app.pushLink(link(REVIEW), 'fresh');
  await d.settle();
  d.app.leaveLinksPage();
  d.lists[0](jsonRes({ links: [link(REVIEW)], total: 1 }));
  await push;
  assert.equal(d.app.linkPushes.l1.busy, true);
  assert.equal(d.app.linkLastPush, null);
  assert.equal(d.notices.length, 0);
});

test('links page markup: status line, aria-disabled buttons and filtered empty state', () => {
  const start = html.indexOf('id="links-page"');
  const block = html.slice(start, html.indexOf('<!-- TAB 2: INTEGRATIONS MANAGER', start));
  assert.match(block, /<p role="status"[^>]*>\s*<span x-show="linkLastPush"[^>]*x-text="linkLastPush \? linkLastPush\.label \+ ': ' \+ linkLastPush\.text : ''"/);
  assert.match(block, /@click="pushLink\(link, side\)" :aria-disabled="linkPushBusy\(link\.id\) \? 'true' : 'false'"/);
  assert.doesNotMatch(block, /pushLink\(link, side\)"[^>]*:disabled=/);
  assert.ok(block.includes("linksSearched ? (linksAttention ? 'No pairs needing attention match “' : 'No matches for “') + linksSearched + '”'"));
  assert.ok(block.includes("'No pairs need attention'"));
});

test('pushLink: a non-resume push reloads the list once', async () => {
  const d = pushSetup();
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.requests.filter(r => r.url === 'fetchLinks').length, 1);
});

test('leaving the page while the POST is rejected stores nothing and shows no toast', async () => {
  const d = pushSetup();
  let reject: (e: Error) => void = () => {};
  d.context.apiRequest = () => new Promise((_, rej) => { reject = rej; });
  const run = d.app.pushLink(link(), 'jira');
  await new Promise(resolve => setImmediate(resolve));
  d.app.leaveLinksPage();
  const before = JSON.stringify(d.app.linkPushes);
  reject(new Error('network down'));
  await run;
  assert.equal(JSON.stringify(d.app.linkPushes), before);
  assert.equal(d.app.linkLastPush, null);
  assert.equal(d.notices.length, 0);
});

const OUTCOME_LINK = { state: 'ACTIVE' };
const outcomeCases: Array<[string, any, any, any, { tone: string; text: string }]> = [
  ['a: FAILED job', { status: 'FAILED', lastError: 'boom', attempts: 3 }, null, OUTCOME_LINK, { tone: 'failed', text: 'Failed: boom' }],
  ['a: FAILED job without error', { status: 'FAILED', attempts: 3 }, null, OUTCOME_LINK, { tone: 'failed', text: 'Failed: see the queue' }],
  ['b: PENDING job ignores a FAILED run', { status: 'PENDING', lastError: 'HTTP 500', attempts: 1 }, { status: 'FAILED', message: 'Update failed', attempts: 1 }, OUTCOME_LINK, { tone: 'pending', text: 'Still retrying: HTTP 500' }],
  ['b: PROCESSING job without error', { status: 'PROCESSING', attempts: 1 }, null, OUTCOME_LINK, { tone: 'pending', text: 'Still queued: check the queue' }],
  ['c: COMPLETED without run', { status: 'COMPLETED', attempts: 1 }, null, OUTCOME_LINK, { tone: 'skipped', text: 'Completed: no changes were logged' }],
  ['c: COMPLETED without run on a missing record', { status: 'COMPLETED', attempts: 1 }, null, { state: 'MISSING_REMOTE' }, { tone: 'skipped', text: 'Completed: no changes were logged; a record is still missing' }],
  ['d: COMPLETED after a failed earlier attempt', { status: 'COMPLETED', attempts: 2 }, { status: 'FAILED', message: 'Update failed', error: 'HTTP 500', attempts: 1 }, OUTCOME_LINK, { tone: 'success', text: 'Completed on a retry; an earlier attempt failed: Update failed' }],
  ['e: FAILED run of the last attempt', { status: 'COMPLETED', attempts: 1 }, { status: 'FAILED', message: 'Update failed', error: 'HTTP 500', attempts: 1 }, OUTCOME_LINK, { tone: 'failed', text: 'Failed: Update failed (HTTP 500)' }],
  ['e: SUCCESS run', { status: 'COMPLETED', attempts: 1 }, { status: 'SUCCESS', message: 'Updated', attempts: 1 }, OUTCOME_LINK, { tone: 'success', text: 'Success: Updated' }],
  ['e: message already starts with the status word', { status: 'COMPLETED', attempts: 1 }, { status: 'SKIPPED', message: 'SKIPPED: Outside hours', attempts: 1 }, OUTCOME_LINK, { tone: 'skipped', text: 'SKIPPED: Outside hours' }],
  ['e: skipped message without the word', { status: 'COMPLETED', attempts: 1 }, { status: 'SKIPPED', message: 'Nothing to do', attempts: 1 }, OUTCOME_LINK, { tone: 'skipped', text: 'Skipped: Nothing to do' }],
];
for (const [name, job, run, lk, expected] of outcomeCases) {
  test(`linkPushOutcome ${name}`, () => {
    const { app } = dashboard();
    assert.deepEqual(JSON.parse(JSON.stringify(app.linkPushOutcome(job, run, lk))), expected);
  });
}

test('linkToneClass per tone', () => {
  const { app } = dashboard();
  const on = (tone: string) => { const c = app.linkToneClass(tone); return Object.keys(c).filter(k => c[k]); };
  assert.deepEqual(on('success'), ['status-success']);
  assert.deepEqual(on('failed'), ['status-failed']);
  assert.deepEqual(on('skipped'), ['status-skipped']);
  assert.deepEqual(on('pending'), ['status-skipped']);
  assert.deepEqual(on(''), []);
});

test('the push state of a pair reads through methods that give the bound values before any push', () => {
  const { app } = dashboard();
  const active = (c: Record<string, boolean>) => Object.keys(c).filter(k => c[k]);
  assert.equal(app.linkPushBusy('l1'), false);
  assert.equal(app.linkPushText('l1'), '');
  assert.deepEqual(active(app.linkPushToneClass('l1')), []);
  app.linkPushes = { l1: { busy: true, tone: 'pending', text: '' } };
  assert.equal(app.linkPushBusy('l1'), true);
  assert.equal(app.linkPushText('l1'), '');
  app.linkPushes = { l1: { busy: false, tone: 'failed', text: 'Failed: boom' } };
  assert.equal(app.linkPushBusy('l1'), false);
  assert.equal(app.linkPushText('l1'), 'Failed: boom');
  assert.deepEqual(active(app.linkPushToneClass('l1')), ['status-failed']);
  app.integrations = [rule({ direction: 'JIRA_TO_FRESH' })];
  assert.equal(app.linkPushLabel(link(), 'jira'), 'Push Jira to Freshworks');
  assert.equal(app.linkPushLabel(link(), 'fresh'), '', 'a side without a push has no label');
});

test('openLinksPage resets the page state and refreshes the integrations', () => {
  const { app } = dashboard();
  let integrations = 0;
  let links = 0;
  app.fetchIntegrations = async () => { integrations++; };
  app.fetchLinks = async () => { links++; };
  app.linksAttention = true;
  app.expandedLinkId = 'l1';
  app.linkPushes = { l1: { busy: false } };
  app.linkLastPush = { label: 'x', tone: 'success', text: 'y' };
  app.openLinksPage();
  assert.equal(app.linksAttention, false);
  assert.equal(app.expandedLinkId, null);
  assert.deepEqual(JSON.parse(JSON.stringify(app.linkPushes)), {});
  assert.equal(app.linkLastPush, null);
  assert.equal(integrations, 1);
  assert.equal(links, 1);
});

test('setLinksAttention resets the offset and ignores an unchanged value', () => {
  const { app } = dashboard();
  let links = 0;
  app.fetchLinks = async () => { links++; };
  app.setLinksAttention(false);
  assert.equal(links, 0);
  app.linksOffset = 50;
  app.setLinksAttention(true);
  assert.equal(app.linksAttention, true);
  assert.equal(app.linksOffset, 0);
  assert.equal(links, 1);
});

test('toggleLink expands one pair and collapses it on a second click', () => {
  const { app } = dashboard();
  app.toggleLink('a');
  assert.equal(app.expandedLinkId, 'a');
  app.toggleLink('b');
  assert.equal(app.expandedLinkId, 'b');
  app.toggleLink('b');
  assert.equal(app.expandedLinkId, null);
});

test('fetchLinks moves back to the last existing page when a page is empty', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return url.includes('offset=100') ? jsonRes({ links: [], total: 100 }) : jsonRes({ links: [{ id: 'a' }], total: 100 });
  };
  app.linksOffset = 100;
  await app.fetchLinks();
  assert.deepEqual(urls, ['/api/links?limit=50&offset=100', '/api/links?limit=50&offset=50']);
  assert.equal(app.linksOffset, 50);
  assert.equal(app.linksRows.length, 1);
  assert.equal(app.linksLoading, false);
});

test('fetchLinks does not loop when the server keeps answering empty', async () => {
  const { app, context } = dashboard();
  let calls = 0;
  context.apiRequest = async () => { calls++; return jsonRes({ links: [], total: 51 }); };
  app.linksOffset = 100;
  await app.fetchLinks();
  assert.equal(calls, 2);
  assert.equal(app.linksLoading, false);
});

test('pushLink: failed run text carries the error', async () => {
  const d = pushSetup({ runs: [{ status: 'FAILED', message: 'Update failed', error: 'HTTP 500' }] });
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.app.linkPushes.l1.tone, 'failed');
  assert.equal(d.app.linkPushes.l1.text, 'Failed: Update failed (HTTP 500)');
});

test('pushLink: a FAILED job skips the run request', async () => {
  const d = pushSetup({ jobs: [{ status: 'FAILED', lastError: 'boom' }] });
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.app.linkPushes.l1.text, 'Failed: boom');
  assert.ok(!d.requests.some(r => r.url.startsWith('/api/logs/runs')));
});

test('pushLink: a job that never finishes is polled 30 times', async () => {
  const d = pushSetup({ jobs: [{ status: 'PENDING', lastError: null }] });
  await d.app.pushLink(link(), 'jira');
  assert.equal(d.requests.filter(r => r.url.startsWith('/api/queue/jobs/')).length, 30);
  assert.equal(d.app.linkPushes.l1.tone, 'pending');
  assert.equal(d.app.linkPushes.l1.text, 'Still queued: check the queue');
});

test('pushLink: a second push while busy sends nothing', async () => {
  const d = pushSetup();
  let release: () => void = () => {};
  d.app.linkPushDelay = () => new Promise<void>(resolve => { release = resolve; });
  const first = d.app.pushLink(link(), 'jira');
  await new Promise(resolve => setImmediate(resolve));
  const before = d.requests.length;
  await d.app.pushLink(link(), 'fresh');
  assert.equal(d.requests.length, before);
  release();
  await first;
});

test('leaveLinksPage during tracking stops requests and writes nothing', async () => {
  const d = pushSetup({ jobs: [{ status: 'PENDING' }] });
  let release: () => void = () => {};
  d.app.linkPushDelay = () => new Promise<void>(resolve => { release = resolve; });
  const run = d.app.pushLink(link(), 'jira');
  await new Promise(resolve => setImmediate(resolve));
  d.app.leaveLinksPage();
  const before = d.requests.length;
  const stateBefore = JSON.stringify(d.app.linkPushes);
  release();
  await run;
  assert.equal(d.requests.length, before);
  assert.equal(JSON.stringify(d.app.linkPushes), stateBefore);
  assert.equal(d.notices.length, 0);
});

// The forced resync of one pair (JFSHD-146): offered only where POST /links/:linkId/resync without a direction accepts it.
const resyncCases: Array<[string, Record<string, unknown> | null, Record<string, unknown>, boolean]> = [
  ['active pair', rule(), {}, true],
  ['missing rule', null, {}, false],
  ['disabled rule', rule({ enabled: false }), {}, false],
  ['no Jira connection', rule({ jiraConnectionId: '' }), {}, false],
  ['no Fresh connection', rule({ freshConnectionId: null }), {}, false],
  ['JIRA_TO_FRESH rule', rule({ direction: 'JIRA_TO_FRESH' }), {}, true],
  ['FRESH_TO_JIRA rule', rule({ direction: 'FRESH_TO_JIRA' }), {}, true],
  ['JIRA_WINS', rule({ conflictResolution: 'JIRA_WINS' }), {}, true],
  ['NEEDS_REVIEW', rule(), REVIEW, false],
  ['CREATION_RECOVERY', rule(), { state: 'RECOVERY_PENDING', pending: [RECOVERY] }, false],
  ['MISSING_REMOTE', rule(), { state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } }, false],
  ['missing record under review', rule(), { ...REVIEW, missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } }, false],
  ['JIRA_DESCRIPTION', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'JIRA_DESCRIPTION' }] }, false],
  ['POST_CREATE on a bidirectional rule', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'POST_CREATE' }] }, true],
  ['JIRA_TRANSITION on a FRESH_TO_JIRA rule', rule({ direction: 'FRESH_TO_JIRA' }), { pending: [{ kind: 'JIRA_TRANSITION' }] }, true],
  ['POST_CREATE on a JIRA_TO_FRESH rule', rule({ direction: 'JIRA_TO_FRESH' }), { pending: [{ kind: 'POST_CREATE' }] }, false],
  ['JIRA_TRANSITION on a JIRA_TO_FRESH rule', rule({ direction: 'JIRA_TO_FRESH' }), { pending: [{ kind: 'JIRA_TRANSITION' }] }, false],
  ['JIRA_FIELDS and a side effect', rule(), { state: 'RECOVERY_PENDING', pending: [{ kind: 'JIRA_FIELDS', fields: ['x'] }, { kind: 'SIDE_EFFECT', effect: 'COMMENT_JIRA_TO_FRESH' }] }, true],
  ['moved issue', rule(), { jiraIssueKey: 'OTHER-7' }, true],
];

for (const [name, r, over, expected] of resyncCases) {
  test(`linkResyncOffered: ${name}`, () => {
    const { app } = dashboard();
    app.integrations = r ? [r] : [];
    assert.equal(app.linkResyncOffered(link(over)), expected);
  });
}

test('resyncPair: confirm texts name the side the rule writes from, and no direction is sent', async () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
    [{}, {}, 'Last change wins in this rule, so the record updated last is written to the other one (Jira on a tie). Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.'],
    [{ conflictResolution: 'JIRA_WINS' }, {}, 'The rule copies Jira to Freshworks, so SD-1 is written to the ticket. Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.'],
    [{ direction: 'JIRA_TO_FRESH', conflictResolution: 'FRESH_WINS' }, {}, 'The rule copies Jira to Freshworks, so SD-1 is written to the ticket. Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.'],
    [{ conflictResolution: 'FRESH_WINS' }, {}, 'The rule copies Freshworks to Jira, so the ticket is written to SD-1. Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.'],
    [{ direction: 'FRESH_TO_JIRA', conflictResolution: 'JIRA_WINS' }, {}, 'The rule copies Freshworks to Jira, so the ticket is written to SD-1. Every mapped field is written again, also fields that did not change since the last sync. Operating hours do not apply.'],
    [{}, { pending: [{ kind: 'JIRA_TRANSITION' }] }, 'A Jira status of this pair is still being written, so the ticket is checked against SD-1 as in a scheduled check: only the pending status and the ticket fields changed since the last sync are written, under the rule\'s conflict policy.'],
  ];
  for (const [r, over, text] of cases) {
    const d = pushSetup({ rule: r });
    await d.app.resyncPair(link(over));
    assert.equal(d.confirms[0], 'Resync SD-1 and Freshworks ticket #105?\n\n' + text);
    const sent = d.requests.filter(q => q.url === '/api/integrations/i1/links/l1/resync');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].init.method, 'POST');
    assert.equal(sent[0].init.body, undefined);
  }
});

test('resyncPair: the confirmation lists the pending work of the pair', async () => {
  const d = pushSetup();
  const asked: any[] = [];
  d.app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  await d.app.resyncPair(link({ pending: [{ kind: 'JIRA_FIELDS', fields: ['customfield_1'] }] }));
  assert.deepEqual(plain(asked.map(r => [r.title, r.confirmLabel, r.tone, r.details])), [
    ['Resync this pair', 'Resync', 'default', ['Pending: Jira rejected these fields: customfield_1']],
  ]);
  assert.equal(d.requests.length, 0);
});

test('resyncPair: a pair the route refuses asks nothing and sends nothing', async () => {
  const d = pushSetup();
  await d.app.resyncPair(link(REVIEW));
  await d.app.resyncPair(link({ state: 'MISSING_REMOTE', missingRemote: { since: '2026-11-27T10:00:00Z', error: 'gone' } }));
  assert.equal(d.confirms.length, 0);
  assert.equal(d.requests.length, 0);
});

test('resyncPair: a busy pair asks nothing and sends nothing', async () => {
  const d = pushSetup();
  d.app.linkPushes = { l1: { busy: true, tone: '', text: '' } };
  await d.app.resyncPair(link());
  assert.equal(d.confirms.length, 0);
  assert.equal(d.requests.length, 0);
});

test('resyncPair: leaving the page while the confirmation is open sends nothing', async () => {
  const d = pushSetup();
  let answer: (yes: boolean) => void = () => {};
  d.app.askConfirm = () => new Promise<boolean>(resolve => { answer = resolve; });
  const run = d.app.resyncPair(link());
  d.app.leaveLinksPage();
  answer(true);
  await run;
  assert.equal(d.requests.length, 0);
  assert.equal(d.app.linkPushes.l1, undefined);
});

test('resyncPair: the queued job is tracked and its run decides the outcome', async () => {
  const d = pushSetup({ jobs: [{ status: 'PROCESSING' }, { status: 'COMPLETED' }], runs: [{ status: 'SUCCESS', message: 'Updated ticket', error: null }] });
  await d.app.resyncPair(link());
  assert.ok(d.requests.some(r => r.url === '/api/queue/jobs/job-1'));
  assert.ok(d.requests.some(r => r.url === '/api/logs/runs?runId=job-1'));
  assert.deepEqual(plain(d.app.linkPushes.l1), { busy: false, tone: 'success', text: 'Success: Updated ticket' });
  assert.equal(d.app.linkLastPush.label, 'SD-1 / #105');
  assert.equal(d.notices[0].type, 'success');
  assert.ok(d.requests.some(r => r.url === 'fetchLinks'));
});

test('resyncPair: a waiting job of the pair that the route returns is tracked the same way', async () => {
  const d = pushSetup({ resync: { ok: true, status: 202, body: { success: true, jobId: 'job-7', queued: false } } });
  await d.app.resyncPair(link());
  assert.ok(d.requests.some(r => r.url === '/api/queue/jobs/job-7'));
  assert.equal(d.app.linkPushes.l1.text, 'Completed: no changes were logged');
});

test('resyncPair: a refusal of the route becomes a failed outcome with its error and clears busy', async () => {
  const d = pushSetup({ resync: { ok: false, status: 409, body: { error: 'A resync of this pair in the other direction is already queued' } } });
  await d.app.resyncPair(link());
  assert.deepEqual(plain(d.app.linkPushes.l1), { busy: false, tone: 'failed', text: 'A resync of this pair in the other direction is already queued' });
  assert.equal(d.notices[0].type, 'error');
  assert.ok(!d.requests.some(r => r.url.startsWith('/api/queue/jobs/')));
  const bare = pushSetup({ resync: { ok: false, status: 500, body: {} } });
  await bare.app.resyncPair(link());
  assert.equal(bare.app.linkPushes.l1.text, 'Resync failed (HTTP 500)');
});

test('resyncPair: a FAILED job shows the queue error', async () => {
  const d = pushSetup({ jobs: [{ status: 'FAILED', lastError: 'Jira rejected the update' }] });
  await d.app.resyncPair(link());
  assert.equal(d.app.linkPushes.l1.text, 'Failed: Jira rejected the update');
});

test('resyncPair and pushLink share the busy state of a pair', async () => {
  const d = pushSetup();
  let release: () => void = () => {};
  d.app.linkPushDelay = () => new Promise<void>(resolve => { release = resolve; });
  const first = d.app.resyncPair(link());
  await new Promise(resolve => setImmediate(resolve));
  const before = d.requests.length;
  await d.app.pushLink(link(), 'jira');
  await d.app.resyncPair(link());
  assert.equal(d.requests.length, before);
  release();
  await first;
});

test('Resync this pair sits next to the push buttons on the Inbox and in the Synced issues row, with their busy spinner', () => {
  const buttons = html.match(/<button[^>]*@click="resyncPair\(link\)"[^>]*>[\s\S]*?<\/button>/g) || [];
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.match(button, /x-show="linkResyncOffered\(link\)"/);
    assert.match(button, /<i x-show="linkPushBusy\(link\.id\)" class="icon-loader-circle animate-spin mr-1" aria-hidden="true"><\/i>/);
    assert.match(button, /<span>Resync this pair<\/span>/);
  }
});

test('fetchLinks: URL without attention is unchanged and attention appends the flag', async () => {
  const { app, context } = dashboard();
  const urls: string[] = [];
  context.apiRequest = async (url: string) => { urls.push(url); return jsonRes({ links: [], total: 0 }); };
  await app.fetchLinks();
  app.linksAttention = true;
  await app.fetchLinks();
  app.linksQuery = 'SD-1';
  await app.fetchLinks();
  assert.deepEqual(urls, [
    '/api/links?limit=50&offset=0',
    '/api/links?limit=50&offset=0&attention=1',
    '/api/links?limit=50&offset=0&q=SD-1&attention=1',
  ]);
});

test('fetchLinks collapses an expanded link that is no longer listed', async () => {
  const { app, context } = dashboard();
  context.apiRequest = async () => jsonRes({ links: [{ id: 'a' }], total: 1 });
  app.expandedLinkId = 'b';
  await app.fetchLinks();
  assert.equal(app.expandedLinkId, null);
  app.expandedLinkId = 'a';
  await app.fetchLinks();
  assert.equal(app.expandedLinkId, 'a');
});

test('links page table: th count equals main-row td count and every colspan', () => {
  const start = html.indexOf('id="links-page"');
  const tableStart = html.indexOf('<table', start);
  const tableHtml = html.slice(tableStart, html.indexOf('</table>', tableStart) + '</table>'.length);
  let th = 0;
  let mainTd = 0;
  let trsSeen = 0;
  let inMainRow = false;
  let inTemplate = false;
  const colspans: number[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'th') th++;
      if (name === 'template' && attrs['x-for'] === 'link in linksRows') inTemplate = true;
      if (name === 'tr' && inTemplate && ++trsSeen === 1) inMainRow = true;
      if (name === 'td') {
        if (attrs.colspan) colspans.push(Number(attrs.colspan));
        else if (inMainRow) mainTd++;
      }
    },
    onclosetag(name) {
      if (name === 'tr') inMainRow = false;
    },
  });
  parser.write(tableHtml);
  parser.end();
  assert.equal(th, 6);
  assert.equal(mainTd, th);
  assert.ok(colspans.length >= 3);
  for (const c of colspans) assert.equal(c, th);
});

test('links page bindings only call methods that exist on syncApp()', () => {
  const start = html.indexOf('id="links-page"');
  assert.ok(start > 0);
  const block = html.slice(start, html.indexOf('<!-- TAB: QUEUE', start));
  const names = new Set<string>();
  const parser = new Parser({
    onopentag(_name, attrs) {
      for (const [attr, value] of Object.entries(attrs)) {
        if (!/^(x-|[:@])/.test(attr)) continue;
        for (const m of value.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
      }
    },
  });
  parser.write(block);
  parser.end();
  const { app } = dashboard();
  const globals = new Set(['if', 'in', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Math', 'Date', 'JSON', 'parseInt', 'parseFloat']);
  const called = [...names].filter(n => !globals.has(n));
  assert.ok(called.includes('linkPushOptions') && called.includes('pushLink') && called.includes('queueDate'));
  for (const name of called) assert.equal(typeof app[name], 'function', `${name} is not a method of syncApp()`);
});

// --- Synced issues page navigation -------------------------------------------

/** Runs init() with stubbed loaders and captures the Alpine watchers it registers. */
async function initWithTab(savedTab: string) {
  const d = dashboard({ localStorage: { getItem: (key: string) => (key === 'syncHub.activeTab' ? savedTab : null), setItem: () => {} } });
  const watchers: Record<string, (value: unknown, previous: unknown) => void> = {};
  const calls: string[] = [];
  d.app.$watch = (name: string, fn: (value: unknown, previous: unknown) => void) => { watchers[name] = fn; };
  d.app.$refs = {};
  for (const name of Object.keys(d.app)) {
    if (/^fetch[A-Z]/.test(name) && typeof d.app[name] === 'function') d.app[name] = async () => { calls.push(name); };
  }
  d.app.openLinksPage = () => calls.push('openLinksPage');
  d.app.leaveLinksPage = () => calls.push('leaveLinksPage');
  d.app.openQueuePage = () => calls.push('openQueuePage');
  d.app.leaveQueuePage = () => calls.push('leaveQueuePage');
  await d.app.init();
  return { ...d, watchers, calls };
}

test('init restores a saved links tab and loads the list once', async () => {
  const d = await initWithTab('links');
  assert.equal(d.app.tab, 'links');
  assert.equal(d.calls.filter(c => c === 'fetchLinks').length, 1);
  assert.equal(d.calls.includes('openLinksPage'), false);
  const other = await initWithTab('dashboard');
  assert.equal(other.calls.includes('fetchLinks'), false);
});

test('tab watcher enters and leaves the Synced issues page', async () => {
  const d = await initWithTab('dashboard');
  const watch = d.watchers.tab;
  d.calls.length = 0;
  watch('links', 'dashboard');
  assert.deepEqual(d.calls, ['openLinksPage']);
  d.calls.length = 0;
  watch('logs', 'links');
  assert.deepEqual(d.calls, ['fetchLogs', 'leaveLinksPage']);
  d.calls.length = 0;
  watch('connections', 'logs');
  assert.deepEqual(d.calls, ['fetchConnections'], 'leaving loads nothing');
});

test('tab watcher reloads the rules and their summary when the Integrations tab is entered', async () => {
  const d = await initWithTab('dashboard');
  const watch = d.watchers.tab;
  d.calls.length = 0;
  watch('integrations', 'dashboard');
  assert.deepEqual(d.calls, ['fetchIntegrations']);
  d.calls.length = 0;
  watch('connections', 'integrations');
  assert.deepEqual(d.calls, ['fetchConnections'], 'leaving loads nothing');
  // Entering the Dashboard or Settings loads it once, so it is current even with Auto-refresh off.
  d.calls.length = 0;
  watch('dashboard', 'connections');
  assert.deepEqual(d.calls, ['fetchIntegrations', 'fetchDailyStats', 'fetchRecentRuns']);
  d.calls.length = 0;
  watch('settings', 'dashboard');
  assert.deepEqual(d.calls, ['fetchHealth', 'fetchMaintenanceWindows']);
});

test('Total synced issues card and both navigations open the links tab', () => {
  const card = html.slice(html.indexOf('<!-- Metric 1: Synced Issue Links -->'), html.indexOf('<!-- Metric 2'));
  assert.match(card, /<button type="button" @click="tab = 'links'"/);
  assert.doesNotMatch(card, /aria-haspopup/);
  const { app } = dashboard();
  assert.deepEqual(plain(app.navItems.find((item: { id: string }) => item.id === 'links')), { id: 'links', label: 'Synced issues', title: 'Synced issues', icon: 'icon-link' });
  const mobile = html.slice(html.indexOf('<nav aria-label="Mobile navigation"'), html.indexOf('</nav>', html.indexOf('<nav aria-label="Mobile navigation"')));
  assert.match(mobile, /grid-cols-5/);
  assert.deepEqual(plain(app.navItems.slice(0, 4).map((item: {id: string}) => item.id)), ['dashboard', 'inbox', 'integrations', 'links']);
  assert.ok(mobile.includes('item in navItems.slice(0, 4)'));
  assert.match(html, /<div x-show="tab === 'links'" x-cloak id="links-page"/);
  assert.equal(dashboardSource.includes('links-dialog'), false);
});

// --- Queue page navigation ---------------------------------------------------

test('init restores a saved queue tab and enters the page', async () => {
  const d = await initWithTab('queue');
  assert.equal(d.app.tab, 'queue');
  assert.equal(d.calls.filter(c => c === 'openQueuePage').length, 1);
  const other = await initWithTab('dashboard');
  assert.equal(other.calls.includes('openQueuePage'), false);
});

test('tab watcher enters and leaves the Queue page', async () => {
  const d = await initWithTab('dashboard');
  const watch = d.watchers.tab;
  d.calls.length = 0;
  watch('queue', 'dashboard');
  assert.deepEqual(d.calls, ['openQueuePage']);
  d.calls.length = 0;
  watch('links', 'queue');
  assert.deepEqual(d.calls, ['openLinksPage', 'leaveQueuePage']);
  d.calls.length = 0;
  watch('queue', 'links');
  assert.deepEqual(d.calls, ['leaveLinksPage', 'openQueuePage']);
});

test('Queue processing card, both navigations and the health link open the queue tab', () => {
  const card = html.slice(html.indexOf('<!-- Metric 2'), html.indexOf('<!-- Metric 3'));
  assert.match(card, /<button type="button" @click="tab = 'queue'"/);
  assert.doesNotMatch(card, /aria-haspopup/);
  const { app } = dashboard();
  assert.deepEqual(plain(app.navItems.find((item: { id: string }) => item.id === 'queue')), { id: 'queue', label: 'Queue', title: 'Queue', icon: 'icon-layers' });
  assert.deepEqual(plain(app.navItems.slice(0, 2)), [
    { id: 'dashboard', label: 'Overview', title: 'Overview', icon: 'icon-chart-pie' },
    { id: 'inbox', label: 'Inbox', title: 'Inbox', icon: 'icon-inbox' },
  ]);
  const mobile = html.slice(html.indexOf('<nav aria-label="Mobile navigation"'), html.indexOf('</nav>', html.indexOf('<nav aria-label="Mobile navigation"')));
  assert.ok(mobile.includes('item in navItems.slice(4)'));
  assert.ok(mobile.includes('popovertarget="mobile-more"'));
  assert.match(html, /<div x-show="tab === 'queue'" x-cloak id="queue-page"/);
  assert.equal(app.healthAreaTab('queue'), 'queue');
  assert.equal(app.healthAreaLabel('queue'), 'Queue');
  // A rule row whose configuration cannot be parsed is deleted on the Integrations tab (JFSHD-140).
  assert.equal(app.healthAreaTab('rules'), 'integrations');
  assert.equal(app.healthAreaLabel('rules'), 'Sync rules');
  for (const gone of ['queue-dialog', 'queueDialog', 'queueModalOpen', 'openQueuePopup', 'closeQueuePopup']) {
    assert.equal(dashboardSource.includes(gone), false, gone);
  }
});

test('the mobile bar and its More menu show the active page in the foreground colour, with the inset line of their layout', () => {
  const mobile = html.slice(html.indexOf('<nav aria-label="Mobile navigation"'), html.indexOf('</nav>', html.indexOf('<nav aria-label="Mobile navigation"')));
  const found: Array<Record<string, string>> = [];
  const parser = new Parser({ onopentag(name, attrs) { if (name === 'button') found.push(attrs); } });
  parser.write(mobile);
  parser.end();
  assert.equal(found.length, 3, 'the pinned pages, More and the pages of its menu');
  const [pinned, more, menuItem] = found;
  // .text-slate-400 follows .text-fg in the built CSS, so a static text colour would win over a bound text-fg.
  for (const button of found) assert.doesNotMatch(button.class, /(^|\s)text-(fg|slate-\d+)(\s|$)/, button.class);

  const { app, context } = dashboard();
  const classOf = (button: Record<string, string>, tab: string, id: string) => {
    app.tab = tab;
    context.app = app;
    context.scope = { item: { id } };
    return vm.runInContext(`with (app) { with (scope) { (${button[':class']}) } }`, context);
  };
  for (const button of [pinned, menuItem]) assert.equal(button[':aria-current'], "tab === item.id ? 'page' : null");
  assert.equal(classOf(pinned, 'inbox', 'inbox'), 'text-fg');
  assert.equal(classOf(pinned, 'inbox', 'links'), 'text-slate-400');
  assert.equal(classOf(more, 'queue', ''), 'bg-slate-800 font-semibold text-fg');
  assert.equal(classOf(more, 'inbox', ''), 'text-slate-400');
  assert.equal(classOf(menuItem, 'queue', 'queue'), 'bg-slate-800 text-fg');
  assert.equal(classOf(menuItem, 'queue', 'logs'), '');

  // The line runs along the bottom of the bar and on the left of the vertical lists (the sidebar and the More menu).
  const css = readFileSync('public/tailwind.input.css', 'utf8');
  assert.match(css, /\nnav button\[aria-current="page"\] \{\s*font-weight: 600;\s*box-shadow: inset 0 -2px currentColor;\s*\}/);
  assert.match(css, /#app-sidebar nav button\[aria-current="page"\],\s*#mobile-more button\[aria-current="page"\] \{ box-shadow: inset 2px 0 currentColor; \}/);
});

test('a health problem of the alert destinations opens the Alerts tab (JFSHD-142)', () => {
  const { app } = dashboard({ document: { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null } });
  assert.equal(app.healthAreaTab('alerts'), 'alerts');
  assert.equal(app.healthAreaLabel('alerts'), 'Notifications');
  app.openHealthArea('alerts');
  assert.equal(app.tab, 'alerts');
});
