import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { classifySyncError, ERROR_CATEGORIES } from '../services/queue/errorClassifier.js';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// "Copy diagnostic summary" (JFSHD-181): the text of src/web/diagnosticSummary.ts is built from an allowlist, so no
// stored string of an item, rule or connection may reach it; src/web/parts/diagnosticSummary.ts shows and copies it.

const { errorHint } = loadWebModule('src/web/errorHints.ts');

type Item = Record<string, unknown>;
type Writer = (text: string) => Promise<void>;

/** A dashboard with a stand-in dialog, preview and clipboard; `navigator: null` leaves the global out. */
function dashboard(options: { navigator?: object | null } = {}) {
  const written: string[] = [];
  const clipboard = { writeText: (async text => { written.push(text); }) as Writer };
  const globals = options.navigator === undefined ? { navigator: { clipboard } } : options.navigator ? { navigator: options.navigator } : {};
  const requests: string[] = [];
  const request = async (url: string) => { requests.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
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
    fetch: request,
    ...globals,
  });
  const app = loadSyncApp(context);
  context.apiRequest = request;
  const calls: string[] = [];
  const dialog = {
    open: false,
    showModal() { this.open = true; calls.push('showModal'); },
    close() { this.open = false; calls.push('close'); },
  };
  const preview = { focus: () => { calls.push('focus'); }, select: () => { calls.push('select'); } };
  app.$refs = { diagnosticDialog: dialog, diagnosticPreview: preview };
  return { app, context, clipboard, written, requests, calls, dialog };
}

const rule = (over: Item = {}) => ({
  id: 'i1', name: 'Rule', enabled: true, jiraProjectKey: 'SD', jiraConnectionId: 'cj', freshConnectionId: 'cf', direction: 'BIDIRECTIONAL',
  conflictResolution: 'LAST_WINS', freshBypassMandatoryOnResolve: false, ...over,
});
const jira = { id: 'cj', type: 'jira', name: 'Jira', config: { baseUrl: 'https://example.atlassian.net', email: 'sync@example.com' } };
const fresh = { id: 'cf', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice', domain: 'example.freshservice.com' } };

/** A dashboard with a loaded rule, its connections, health and the Inbox. */
function loaded(options: { navigator?: object | null } = {}) {
  const d = dashboard(options);
  d.app.integrations = [rule()];
  d.app.connections = [jira, fresh];
  d.app.health = { version: '2.1.0', build: 'v2.1.0-35-g6ecb598' };
  d.app.inbox = { checkedAt: '2026-12-25T10:00:00.000Z' };
  return d;
}

const open = (app: any, kind: string, item: unknown): string => {
  app.openDiagnostic(kind, item);
  return app.diagnosticText;
};

/** The value of the line with this label, or undefined. */
const value = (text: string, label: string) => text.split('\n').find(line => line.startsWith(label + ': '))?.slice(label.length + 2);

const ALIAS = /^(rule|run|issue|ticket)-[bcdfghjkmnpqrstvwxz]{5}$/;

/** The lines of the item: after Version, Build and Created at, up to the empty line, with each alias as its kind. */
const itemLines = (text: string) => {
  const lines = text.split('\n');
  return lines.slice(4, lines.indexOf('')).map(line => line.replace(/: (rule|run|issue|ticket)-[bcdfghjkmnpqrstvwxz]{5}$/, ': <$1>'));
};

const AUTH = 'HTTP 401 Authentication/Permission Denied: Unauthorized';
const RATE = 'HTTP 429 Rate Limit Exceeded: Too many requests. Retrying in 60s.';
const NOT_FOUND = 'HTTP 404 Entity Not Found (Deleted or moved): Issue does not exist';
const SCREEN = "HTTP 400 Field Validation Error: customfield_1: Field 'customfield_1' cannot be set. It is not on the appropriate screen, or unknown.";

// --- Nothing stored reaches the text ---------------------------------------------------------------

/**
 * Makes the strings of one item. Each canary carries the word `canary`, which must never come out. `word` and `date` give
 * the valid value in the `valid` mode and a canary in the `hostile` mode.
 */
function canaries(mode: 'valid' | 'hostile') {
  let n = 0;
  const allowed = new Set<string>();
  /** Strings and record numbers without the marker that must not come out either. */
  const hidden: string[] = [];
  const s = (what = 'text') => `canary${++n}-${what}`;
  const allow = (stored: string) => { allowed.add(stored); return stored; };
  const c = {
    mode, allowed, hidden, s,
    ruleId: s('rule'), jiraId: s('jira-connection'), freshId: s('fresh-connection'),
    word: (valid: string) => mode === 'valid' ? allow(valid) : s('word'),
    date: () => mode === 'valid' ? allow('2026-12-25 09:58:12') : s('date'),
    url: () => `https://${s('host')}.example.test/browse/${s('key')}`,
    number: () => { const id = 910_000_000 + ++n; hidden.push(String(id)); return id; },
    /** What a provider error can carry. */
    secrets: () => {
      const id = s('secret');
      const basic = Buffer.from(`${id}:pw`).toString('base64');
      hidden.push(basic);
      return `token=${id} Authorization: Basic ${basic} ${id}@example.test password=${id} https://hooks.example.test/services/T0/${id}`;
    },
  };
  return c;
}
type Canaries = ReturnType<typeof canaries>;

/** Every error template that gives a category or a hint: [category, has a hint, the stored text]. */
const ERRORS: Array<[string, boolean, (c: Canaries) => string]> = [
  ['VALIDATION', true, c => `HTTP 400 Field Validation Error: customfield_1: ${c.s()} cannot be set. It is not on the appropriate screen`],
  ['VALIDATION', true, c => `HTTP 422 Unprocessable Entity: ${c.s('cf')} (missing_field): ${c.secrets()}; Validation failed`],
  ['VALIDATION', false, c => `HTTP 400 Field Validation Error: ${c.secrets()}`],
  ['VALIDATION', false, c => `HTTP 405 Method Not Allowed: ${c.secrets()}`],
  ['VALIDATION', false, c => `HTTP 413 Payload Too Large: ${c.secrets()}`],
  ['UNKNOWN', true, c => `Editmeta validation: dropped 1 field(s) not on Jira edit screen: ${c.s('customfield')}`],
  ['UNKNOWN', true, c => `No Jira transition to status ${c.s('status')} for ${c.s('key')}`],
  ['UNKNOWN', true, c => `Initial status transition to "${c.s('status')}" is not available in the Jira workflow for ${c.s('key')}; status left unchanged`],
  ['AUTH', true, c => `HTTP 401 Authentication/Permission Denied: Bearer ${c.s('token')}`],
  ['AUTH', true, c => `HTTP 403 Authentication/Permission Denied: ${c.secrets()}`],
  ['RATE_LIMIT', true, c => `HTTP 429 Rate Limit Exceeded: ${c.secrets()}`],
  ['UPSTREAM_OUTAGE', false, c => `HTTP 502 Upstream Service Outage / Gateway Timeout: ${c.secrets()}`],
  ['UPSTREAM_OUTAGE', false, c => `HTTP 500 Transient Upstream Outage (${c.s('breaker')}): ${c.secrets()}`],
  ['UPSTREAM_OUTAGE', false, c => `HTTP 500 Internal Server Error: ${c.secrets()}`],
  ['CONFLICT', false, c => `HTTP 409 Concurrent Modification Conflict: ${c.secrets()}`],
  ['NOT_FOUND', false, c => `HTTP 404 Entity Not Found (Deleted or moved): ${c.secrets()}`],
  ['NETWORK_ERROR', false, c => `Network Socket Error (${c.s('code')}): ${c.secrets()}`],
  ['UNKNOWN', false, c => c.secrets()],
];

const inboxJob = (c: Canaries, error = c.secrets()) => ({
  id: c.s('job'), type: c.word('POLL_SYNC'), attempts: 5, maxAttempts: 8, lastError: error, updatedAt: c.date(),
  integrationId: c.ruleId, integrationName: c.s('name'), direction: c.word('JIRA_TO_FRESH'), jiraKey: c.s('key'), freshTicketId: c.number(),
  jiraUrl: c.url(), freshUrl: c.url(), retryable: true, note: c.s('note'),
});
const queueJob = (c: Canaries, error: string) => ({
  ...inboxJob(c, error), status: c.word('FAILED'), retryBudget: 12, scheduledAt: c.date(), createdAt: c.date(), entity: c.s('entity'),
  rule: { name: c.s('name'), enabled: true, unreadable: false }, tier: c.word('MANUAL'), lastDeferral: { reason: c.secrets(), at: c.date() },
  wait: { holds: [{ kind: c.word('RETRY'), until: c.date(), detail: c.secrets(), fix: c.word('RULE') }], ready: false, notBefore: c.date(), nextWindow: false },
});
const logRun = (c: Canaries, error: string | undefined, message = c.secrets()) => ({
  runId: c.s('run'), status: c.word('FAILED'), attempts: 2, startedAt: c.date(), endedAt: c.date(), triggerSource: c.word('POLLING'),
  action: c.word('UPDATE_TICKET'), direction: c.word('JIRA_TO_FRESH'), integrationId: c.ruleId, ruleVersion: 3, jiraKey: c.s('key'),
  freshId: c.number(), message, error, integrationName: c.s('name'), jiraUrl: c.url(), freshUrl: c.url(),
  entries: [{ id: c.s('log'), integrationId: c.ruleId, jiraKey: c.s('key'), freshId: c.number(), triggerSource: c.word('POLLING'),
    action: c.word('UPDATE_TICKET'), status: c.word('FAILED'), message: c.secrets(), error: c.secrets(), payload: { summary: c.s('summary'), user: { email: c.s('email') } },
    createdAt: c.date(), runId: c.s('run'), attempt: 2, direction: c.word('JIRA_TO_FRESH') }],
});
const pollingItem = (c: Canaries, error: string) => ({
  integrationId: c.ruleId, integrationName: c.s('name'), direction: c.word('JIRA_TO_FRESH'), connectionId: c.jiraId,
  connectionName: c.s('connection'), lastError: error, lastCompletedAt: c.date(), stale: true,
});
const linkItem = (c: Canaries, error: string) => ({
  id: c.s('link'), integrationId: c.ruleId, integrationName: c.s('name'), jiraIssueKey: c.s('key'), freshTicketId: c.number(),
  lastSyncedAt: c.date(), jiraUrl: c.url(), freshUrl: c.url(), state: c.word('MISSING_REMOTE'),
  pending: [{ kind: c.word('JIRA_FIELDS'), fields: [c.s('field')] }, { kind: c.word('SIDE_EFFECT'), effect: c.s('effect'), since: c.date() },
    { kind: c.word('MARKER_CLEANUP'), target: c.word('JIRA') }],
  missingRemote: { since: c.date(), error }, failedJobs: 1, jobs: [inboxJob(c)],
});

/** The kinds that show a stored error. */
const WITH_ERROR: Array<[string, string, (c: Canaries, error: string) => Item]> = [
  ['run', 'run', (c, error) => logRun(c, error)],
  ['run', 'run with the error only in its message', (c, error) => logRun(c, undefined, error)],
  ['job', 'Inbox job', inboxJob],
  ['job', 'queue job', queueJob],
  ['polling', 'polling', pollingItem],
  ['link', 'pair', linkItem],
];
const WITHOUT_ERROR: Array<[string, string, (c: Canaries) => Item]> = [
  ['system', 'service problem', c => ({ kind: c.word('QUEUE_STALE'), severity: c.word('warning'), message: c.secrets() })],
  ['rule', 'rule without a connection', c => ({ integrationId: c.ruleId, integrationName: c.s('name'), enabled: true, missing: [c.word('jira')], waitingJobs: 2 })],
  ['rule', 'unreadable rule', c => ({ integrationId: c.ruleId, integrationName: c.s('name'), enabled: true, missing: [], waitingJobs: 2, invalid: true })],
  ['metadata', 'settings check', c => ({
    integrationId: c.ruleId, integrationName: c.s('name'), checkedAt: c.date(),
    findings: [{ catalogue: c.word('jiraStatuses'), setting: c.s('setting'), message: c.secrets(), action: c.s('action'), stage: c.word('statuses') }],
    incomplete: [{ catalogue: c.word('freshAgents'), title: c.s('title'), status: c.word('PARTIAL'), reason: c.secrets(), readAt: c.date() }],
  })],
  ...['JIRA_TO_FRESH', 'FRESH_TO_JIRA'].map((direction): [string, string, (c: Canaries) => Item] => ['intent', 'creation ' + direction, c => ({
    integrationId: c.ruleId, integrationName: c.s('name'), ruleEnabled: true, ruleDirection: c.word('BIDIRECTIONAL'), direction: c.word(direction),
    sourceId: c.s('source'), sourceUrl: c.url(), marker: c.s('marker'), createdAt: c.date(), failedJobs: 1, jobs: [inboxJob(c)],
  })]),
];

/** Loads the rule, connections, health and Inbox of the item, all with canaries. */
function surround(app: any, c: Canaries) {
  app.integrations = [rule({ id: c.ruleId, name: c.s('name'), jiraProjectKey: c.s('project'), jiraConnectionId: c.jiraId, freshConnectionId: c.freshId })];
  app.connections = [
    { id: c.jiraId, type: 'jira', name: c.s('name'), config: { baseUrl: c.url(), email: c.s('email') + '@example.test', cloudId: c.s('cloud') } },
    { id: c.freshId, type: 'fresh', name: c.s('name'), config: { platform: 'freshservice', domain: c.s('domain') + '.freshservice.com' } },
  ];
  app.health = { version: c.s('version'), build: c.s('build') };
  app.inbox = { checkedAt: c.date() };
}

/** Every string at any depth of the item is a canary, except the valid words and dates of the `valid` mode. */
function assertAllCanaries(stored: unknown, c: Canaries, path: string): void {
  if (typeof stored === 'string') assert.ok(c.allowed.has(stored) || /canary/i.test(stored), `${path} holds no canary: ${stored}`);
  else if (stored && typeof stored === 'object') for (const [key, inner] of Object.entries(stored)) assertAllCanaries(inner, c, `${path}.${key}`);
}

/** Opens and copies the summary of an item and checks that nothing stored is in the shown or the copied text. */
async function checked(d: ReturnType<typeof dashboard>, c: Canaries, kind: string, item: Item, name: string): Promise<string> {
  assertAllCanaries(item, c, name);
  const text = open(d.app, kind, item);
  await d.app.copyDiagnostic();
  assert.equal(d.written.at(-1), text, name);
  for (const out of [text, d.written.at(-1)!]) {
    assert.doesNotMatch(out, /canary|:\/\/|@|password=|token=/i, name);
    for (const part of c.hidden) assert.ok(!out.includes(part), `${name}: ${part}`);
  }
  assert.ok(text.startsWith('Sync Hub diagnostic summary\n'), name);
  assert.equal(value(text, 'Version'), 'not recorded', name);
  assert.equal(value(text, 'Build'), 'not recorded', name);
  if (c.mode === 'hostile') {
    for (const line of text.split('\n')) {
      if (/\(UTC\): /.test(line) && !line.startsWith('Created at')) assert.match(line, /: not recorded$/, name);
      if (line.startsWith('Direction: ')) assert.equal(line, 'Direction: not recognized', name);
    }
  }
  return text;
}

for (const mode of ['valid', 'hostile'] as const) {
  const what = mode === 'valid' ? 'valid words and dates' : 'canaries also in the words and dates';

  test(`no stored string reaches the text of a run, job, polling item or pair (${what})`, async () => {
    for (const [kind, name, build] of WITH_ERROR) {
      for (const [category, hasHint, error] of ERRORS) {
        const d = dashboard();
        const c = canaries(mode);
        surround(d.app, c);
        const stored = error(c);
        const label = `${name}: ${stored.slice(0, 40)}`;
        const text = await checked(d, c, kind, build(c, stored), label);
        // The error was read, so the checks above are not about a line that was never built.
        assert.equal(value(text, 'Error category'), category, label);
        assert.equal(value(text, 'Hint') !== undefined, hasHint, label);
      }
    }
  });

  test(`no stored string reaches the text of the other Inbox items (${what})`, async () => {
    for (const [kind, name, build] of WITHOUT_ERROR) {
      const d = dashboard();
      const c = canaries(mode);
      surround(d.app, c);
      await checked(d, c, kind, build(c), name);
    }
  });
}

test('a prototype name as a stored word is not recognized', () => {
  const cases: Array<[string, (word: string) => Item, string[]]> = [
    ['run', word => ({ direction: word, action: word, status: word }), ['Direction', 'Operation', 'State']],
    ['job', word => ({ direction: word, type: word, status: word }), ['Direction', 'Operation', 'State']],
    ['system', word => ({ kind: word }), ['State']],
    ['metadata', word => ({ findings: [{ catalogue: word }, { catalogue: word }] }), ['Lists']],
    ['polling', word => ({ direction: word }), ['Direction']],
    ['intent', word => ({ direction: word }), ['Direction']],
    ['link', word => ({ state: word, pending: [{ kind: word }] }), ['State', 'Unfinished work']],
  ];
  const { app } = loaded();
  for (const word of ['constructor', '__proto__', 'toString']) {
    for (const [kind, item, labels] of cases) {
      const text = open(app, kind, item(word));
      for (const label of labels) assert.equal(value(text, label), 'not recognized', `${kind} ${label} ${word}`);
      assert.ok(!text.includes(word), `${kind}: ${word}`);
    }
  }
});

test('the version and build lines show only a version or a commit', () => {
  const { app } = loaded();
  const build = (stored: unknown) => { app.health = { version: stored, build: stored }; const text = open(app, 'system', {}); return [value(text, 'Version'), value(text, 'Build')]; };
  for (const ok of ['2.1.0', 'v2.1.0-rc.1', 'v2.1.0-35-g6ecb598-dirty', '6ecb598']) assert.deepEqual(build(ok), [ok, ok]);
  for (const bad of ['', 'latest', 'main', '2.1.0 acme', '2.1.0-acme', 'acme-2.1.0', '2.1.0\nName: acme', 42]) {
    assert.deepEqual(build(bad), ['not recorded', 'not recorded'], JSON.stringify(bad));
  }
});

// --- What the text says ----------------------------------------------------------------------------

const FOOTER = [
  '',
  'Left out: names, addresses, record keys, error text and configuration.',
  'Names such as rule-xxxxx are random. They match between summaries copied before the page is reloaded.',
];

/** The whole text, with the time it was made checked and replaced and each alias checked and replaced by its kind. */
function wholeText(text: string): string[] {
  const lines = text.split('\n');
  const made = value(text, 'Created at (UTC)')!;
  assert.equal(new Date(made).toISOString(), made);
  const aliased = lines.filter(line => /^(Rule|Run|Jira issue|Freshworks ticket): (?!not recorded)/.test(line));
  for (const line of aliased) assert.match(line.slice(line.indexOf(': ') + 2), ALIAS);
  return lines.map(line => line.replace(made, '<now>').replace(/: (rule|run|issue|ticket)-[bcdfghjkmnpqrstvwxz]{5}$/, ': <$1>'));
}

const failedRun = {
  runId: 'r-1', status: 'FAILED', attempts: 3, startedAt: '2026-12-25T09:57:00.000Z', endedAt: '2026-12-25T09:58:12.000Z', triggerSource: 'POLLING',
  action: 'UPDATE_TICKET', direction: 'JIRA_TO_FRESH', integrationId: 'i1', ruleVersion: 2, jiraKey: 'SD-1', freshId: 101,
  message: 'Error syncing SD-1', error: AUTH, entries: [], integrationName: 'Rule',
};
const failedQueueJob = {
  id: 'r-1', type: 'POLL_SYNC', status: 'FAILED', attempts: 5, maxAttempts: 5, retryBudget: 12, lastError: RATE, updatedAt: '2026-12-25 09:58:12',
  integrationId: 'i1', direction: 'JIRA_TO_FRESH', jiraKey: 'SD-1', freshTicketId: null,
};

test('the exact text of a failed run and of a queue job', () => {
  const { app } = loaded();
  const header = ['Sync Hub diagnostic summary', 'Version: 2.1.0', 'Build: v2.1.0-35-g6ecb598', 'Created at (UTC): <now>'];
  assert.deepEqual(wholeText(open(app, 'run', failedRun)), [
    ...header,
    'About: failed sync run',
    'Failed at (UTC): 2026-12-25T09:58:12.000Z',
    'Direction: JIRA_TO_FRESH',
    'Operation: UPDATE_TICKET',
    'State: FAILED',
    'Attempts: 3',
    'Error category: AUTH',
    'Hint: ' + errorHint(AUTH).text,
    'Rule: <rule>',
    'Run: <run>',
    'Jira issue: <issue>',
    'Freshworks ticket: <ticket>',
    ...FOOTER,
  ]);
  assert.deepEqual(wholeText(open(app, 'job', failedQueueJob)), [
    ...header,
    'About: queue job',
    'Updated at (UTC): 2026-12-25T09:58:12.000Z',
    'Direction: JIRA_TO_FRESH',
    'Operation: POLL_SYNC',
    'State: FAILED',
    'Attempts: 5',
    'Error category: RATE_LIMIT',
    'Hint: ' + errorHint(RATE).text,
    'Rule: <rule>',
    'Run: <run>',
    'Jira issue: <issue>',
    'Freshworks ticket: not recorded',
    ...FOOTER,
  ]);
});

test('the lines of each Inbox kind', () => {
  const { app } = loaded();
  const checkedAt = 'Checked at (UTC): 2026-12-25T10:00:00.000Z';
  const base = { integrationId: 'i1', integrationName: 'Rule' };
  const ruleItem = (over: Item) => ({ ...base, enabled: true, missing: [], waitingJobs: 0, ...over });
  const intent = (direction: string, sourceId: string) => ({ ...base, direction, sourceId, createdAt: '2026-12-25T08:00:00.000Z', failedJobs: 2, jobs: [] });
  const polling = (over: Item) => ({ ...base, direction: 'FRESH_TO_JIRA', connectionId: 'cf', lastError: null, lastCompletedAt: '2026-12-25 07:00:00', stale: true, ...over });
  const cases: Array<[string, string, Item, string[]]> = [
    ['job', 'Inbox job', { id: 'j', type: 'MANUAL_SYNC', attempts: 4, maxAttempts: 5, lastError: null, updatedAt: '2026-12-25 09:00:00',
      integrationId: null, direction: null, jiraKey: null, freshTicketId: null }, [
      'About: queue job', 'Updated at (UTC): 2026-12-25T09:00:00.000Z', 'Direction: not recorded', 'Operation: MANUAL_SYNC', 'State: FAILED',
      'Attempts: 4', 'Error category: UNKNOWN', 'Rule: not recorded', 'Run: <run>', 'Jira issue: not recorded',
      'Freshworks ticket: not recorded']],
    ['system', 'service problem', { kind: 'BACKUP_FAILED', severity: 'error', message: 'Backup failed' },
      ['About: service problem', checkedAt, 'State: BACKUP_FAILED']],
    ...([['jira'], ['fresh'], ['jira', 'fresh']].map((missing, i): [string, string, Item, string[]] => [
      'rule', 'rule missing ' + missing, ruleItem({ missing }),
      ['About: rule that cannot sync', checkedAt, 'State: ' + ['NO_JIRA_CONNECTION', 'NO_FRESHWORKS_CONNECTION', 'NO_CONNECTIONS'][i], 'Rule: <rule>']])),
    ['rule', 'unreadable rule', ruleItem({ invalid: true }),
      ['About: rule that cannot sync', checkedAt, 'State: CONFIGURATION_UNREADABLE', 'Rule: <rule>']],
    ['metadata', 'settings check', { ...base, checkedAt: '2026-12-24T08:00:00.000Z',
      findings: [{ catalogue: 'jiraStatuses' }, { catalogue: 'freshAgents' }, { catalogue: 'jiraStatuses' }], incomplete: [] },
      ['About: rule settings to review', 'Checked at (UTC): 2026-12-24T08:00:00.000Z', 'Findings: 3', 'Lists: jiraStatuses, freshAgents', 'Rule: <rule>']],
    ['polling', 'failed polling', polling({ lastError: AUTH }), [
      'About: polling', 'Last completed at (UTC): 2026-12-25T07:00:00.000Z', 'Direction: FRESH_TO_JIRA', 'State: FAILED', 'Error category: AUTH',
      'Hint: ' + errorHint(AUTH, { side: 'fresh' }).text, 'Rule: <rule>']],
    ['polling', 'overdue polling', polling({ direction: 'JIRA_TO_FRESH', lastCompletedAt: null }), [
      'About: polling', 'Last completed at (UTC): not recorded', 'Direction: JIRA_TO_FRESH', 'State: OVERDUE', 'Rule: <rule>']],
    ['intent', 'creation of a ticket', intent('JIRA_TO_FRESH', 'SD-1'), [
      'About: uncertain creation', 'Started at (UTC): 2026-12-25T08:00:00.000Z', 'Direction: JIRA_TO_FRESH', 'Operation: CREATE_TICKET',
      'State: ANSWER_LOST', 'Failed jobs: 2', 'Rule: <rule>', 'Jira issue: <issue>']],
    ['intent', 'creation of an issue', intent('FRESH_TO_JIRA', '101'), [
      'About: uncertain creation', 'Started at (UTC): 2026-12-25T08:00:00.000Z', 'Direction: FRESH_TO_JIRA', 'Operation: CREATE_ISSUE',
      'State: ANSWER_LOST', 'Failed jobs: 2', 'Rule: <rule>', 'Freshworks ticket: <ticket>']],
    ['link', 'pair', { ...base, id: 'l', jiraIssueKey: 'SD-1', freshTicketId: 101, lastSyncedAt: '2026-12-25 06:00:00', state: 'MISSING_REMOTE',
      pending: [{ kind: 'POST_CREATE' }, { kind: 'SIDE_EFFECT', effect: 'comment', since: '2026-12-25T06:00:00.000Z' }, { kind: 'POST_CREATE' }],
      missingRemote: { since: '2026-12-25T05:00:00.000Z', error: NOT_FOUND }, failedJobs: 0, jobs: [] }, [
      'About: synced pair', 'Last synced at (UTC): 2026-12-25T06:00:00.000Z', 'State: MISSING_REMOTE', 'Unfinished work: POST_CREATE, SIDE_EFFECT',
      'Missing since (UTC): 2026-12-25T05:00:00.000Z', 'Error category: NOT_FOUND', 'Failed jobs: 0', 'Rule: <rule>', 'Jira issue: <issue>',
      'Freshworks ticket: <ticket>']],
    ['link', 'pair with nothing unfinished', { ...base, jiraIssueKey: 'SD-2', freshTicketId: 102, lastSyncedAt: '2026-12-25 06:00:00',
      state: 'NEEDS_REVIEW', pending: [], missingRemote: null, failedJobs: 1 }, [
      'About: synced pair', 'Last synced at (UTC): 2026-12-25T06:00:00.000Z', 'State: NEEDS_REVIEW', 'Failed jobs: 1', 'Rule: <rule>',
      'Jira issue: <issue>', 'Freshworks ticket: <ticket>']],
  ];
  for (const [kind, name, item, expected] of cases) assert.deepEqual(itemLines(open(app, kind, item)), expected, name);
});

test('stored times print as UTC ISO text, and attempts only as a whole number', () => {
  // SQLite text is UTC; a zone other than UTC shows a reading as browser time.
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const { app } = loaded();
    for (const [stored, shown] of [
      ['2026-12-25 09:58:12', '2026-12-25T09:58:12.000Z'],
      ['2026-12-25 09:58:12.5', '2026-12-25T09:58:12.500Z'],
      ['2026-12-25T09:58:12.000Z', '2026-12-25T09:58:12.000Z'],
      ['2026-12-25T10:58:12+01:00', '2026-12-25T09:58:12.000Z'],
      // `new Date()` reads both of these as the year 4521: digits of a record key.
      ['SD-4521', 'not recorded'], ['Ticket 4521', 'not recorded'],
      ['soon', 'not recorded'], ['', 'not recorded'], [null, 'not recorded'], [undefined, 'not recorded'], [12345, 'not recorded'],
    ]) assert.equal(value(open(app, 'job', { updatedAt: stored }), 'Updated at (UTC)'), shown, String(stored));
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }

  const { app } = loaded();
  for (const attempts of [-1, 1.5, '3', null]) assert.equal(value(open(app, 'job', { attempts }), 'Attempts'), 'not recorded', String(attempts));
});

test('each classifier text prints its category code and only the hint of errorHint', () => {
  const axiosLike = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true, response: { status, data: undefined, headers: {} }
  });
  const errors = [400, 401, 403, 404, 409, 429, 500, 503].map(status => axiosLike(status) as unknown);
  errors.push(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), new Error('boom'));
  const { app } = loaded();
  const seen = new Set<string>();
  const texts = [...errors.map(error => classifySyncError(error)), { category: 'VALIDATION', sanitizedMessage: SCREEN }];
  for (const { category, sanitizedMessage } of texts) {
    const text = open(app, 'job', { lastError: sanitizedMessage, integrationId: 'i1' });
    assert.equal(value(text, 'Error category'), category, sanitizedMessage);
    assert.equal(value(text, 'Hint'), errorHint(sanitizedMessage)?.text, sanitizedMessage);
    seen.add(category);
  }
  assert.deepEqual([...seen].sort(), [...ERROR_CATEGORIES].sort());

  for (const lastError of ['Corrupt job payload', null, undefined]) {
    const text = open(app, 'job', { lastError, integrationId: 'i1' });
    assert.equal(value(text, 'Error category'), 'UNKNOWN', String(lastError));
    assert.equal(value(text, 'Hint'), undefined, String(lastError));
  }
});

test('the hint does not depend on the settings of the rule and its connections', () => {
  const missingField = 'HTTP 400 Field Validation Error: cf_x (missing_field): It should be a/an String; Validation failed';
  for (const lastError of [AUTH, missingField]) {
    const hints = [{ cloudId: undefined, platform: 'freshdesk' }, { cloudId: 'cloud-1', platform: 'freshservice' }].map(({ cloudId, platform }) => {
      const { app } = loaded();
      app.connections = [{ ...jira, config: { ...jira.config, cloudId } }, { ...fresh, config: { ...fresh.config, platform } }];
      return [value(open(app, 'job', { lastError, integrationId: 'i1' }), 'Hint'), app.errorHintFor(lastError, 'i1').text];
    });
    assert.ok(hints[0][0]);
    assert.equal(hints[0][0], hints[1][0], lastError);
    assert.notEqual(hints[0][1], hints[1][1], 'the hint on the page does depend on them');
  }
});

// --- Aliases ---------------------------------------------------------------------------------------

const aliasesOf = (text: string) => ({ rule: value(text, 'Rule'), run: value(text, 'Run'), issue: value(text, 'Jira issue'), ticket: value(text, 'Freshworks ticket') });

test('one record, rule and run keep one alias across every kind of summary', () => {
  const { app } = loaded();
  const first = aliasesOf(open(app, 'run', failedRun));
  for (const alias of Object.values(first)) assert.match(alias!, ALIAS);

  const others: Array<[string, string, Item]> = [
    ['queue job', 'job', { ...failedQueueJob, freshTicketId: 101 }],
    ['Inbox job', 'job', { id: 'r-1', integrationId: 'i1', jiraKey: 'SD-1', freshTicketId: 101 }],
    ['pair', 'link', { integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 101 }],
    ['ticket creation', 'intent', { integrationId: 'i1', direction: 'JIRA_TO_FRESH', sourceId: 'SD-1' }],
    ['issue creation, its ticket id as text', 'intent', { integrationId: 'i1', direction: 'FRESH_TO_JIRA', sourceId: '101' }],
  ];
  for (const [name, kind, item] of others) {
    for (const [what, alias] of Object.entries(aliasesOf(open(app, kind, item)))) {
      if (alias !== undefined) assert.equal(alias, first[what as keyof typeof first], `${name}: ${what}`);
    }
  }

  const other = aliasesOf(open(app, 'run', { ...failedRun, runId: 'r-2', jiraKey: 'SD-2', freshId: 102 }));
  assert.equal(other.rule, first.rule);
  for (const what of ['run', 'issue', 'ticket'] as const) assert.notEqual(other[what], first[what], what);
});

test('a record key means another record on another site, and a reload starts new aliases', () => {
  const { app } = loaded();
  app.integrations = [rule(), rule({ id: 'i2', jiraConnectionId: 'cj2' }), rule({ id: 'i3', freshConnectionId: 'cf2' })];
  const of = (integrationId: string) => aliasesOf(open(app, 'run', { ...failedRun, integrationId }));
  const [a, b, c] = ['i1', 'i2', 'i3'].map(of);
  assert.equal(new Set([a.rule, b.rule, c.rule]).size, 3);
  assert.notEqual(b.issue, a.issue, 'another Jira connection');
  assert.equal(b.ticket, a.ticket, 'the same Freshworks connection');
  assert.equal(c.issue, a.issue, 'the same Jira connection');
  assert.notEqual(c.ticket, a.ticket, 'another Freshworks connection');

  // Two connections to one site: one issue.
  const site = 'https://one.atlassian.net';
  app.connections = [{ ...jira, config: { baseUrl: site } }, { ...jira, id: 'cj2', config: { baseUrl: site + '/' } }, fresh];
  assert.equal(of('i2').issue, of('i1').issue, 'the same Jira site');

  assert.notDeepEqual(aliasesOf(open(loaded().app, 'run', failedRun)), a);
});

// --- Incomplete data -------------------------------------------------------------------------------

test('an item with no data, with nothing loaded, never throws', () => {
  const { app } = dashboard();
  app.health = null;
  app.inbox = null;
  app.integrations = [];
  for (const kind of ['run', 'job', 'system', 'rule', 'metadata', 'polling', 'intent', 'link']) {
    const text = open(app, kind, {});
    assert.ok(text.startsWith('Sync Hub diagnostic summary\n'), kind);
    assert.equal(value(text, 'Version'), 'not recorded', kind);
    assert.equal(value(text, 'Build'), 'not recorded', kind);
    assert.doesNotMatch(text, /undefined|null|NaN|\[object/, kind);
    for (const label of ['Rule', 'Run', 'Jira issue', 'Freshworks ticket']) {
      if (value(text, label) !== undefined) assert.equal(value(text, label), 'not recorded', `${kind}: ${label}`);
    }
  }
});

// --- Dialog and copy -------------------------------------------------------------------------------

test('only Copy writes, exactly the shown text, and nothing is requested', async () => {
  const { app, written, requests, calls, dialog } = loaded();
  const item = { ...failedRun };
  const text = open(app, 'run', item);
  assert.deepEqual(calls, ['showModal']);
  assert.equal(app.diagnosticCopy, '');
  assert.deepEqual(written, [], 'nothing before Copy');

  item.error = RATE;
  item.jiraKey = 'SD-9';
  app.health = { version: '9.9.9', build: null };
  assert.equal(app.diagnosticText, text, 'later data does not change the shown text');
  await app.copyDiagnostic();
  assert.deepEqual(written, [text]);
  assert.equal(app.diagnosticCopy, 'copied');

  // Opening another item while open keeps the one dialog and starts without a Copy result.
  app.openDiagnostic('system', { kind: 'QUEUE_STALE' });
  assert.equal(app.diagnosticCopy, '');
  assert.deepEqual(calls, ['showModal']);

  await app.copyDiagnostic();
  app.closeDiagnostic();
  assert.equal(dialog.open, false);
  app.onDiagnosticClosed();
  assert.deepEqual([app.diagnosticText, app.diagnosticCopy], ['', '']);
  assert.deepEqual(plain(requests), []);
});

test('a late close event of the dialog keeps the summary opened meanwhile', () => {
  const { app } = loaded();
  app.openDiagnostic('run', failedRun);
  app.closeDiagnostic();
  const text = open(app, 'job', failedQueueJob);
  app.onDiagnosticClosed();
  assert.equal(app.diagnosticText, text);
});

test('a refused or missing clipboard selects the text for a manual copy', async () => {
  const refusing = { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } };
  for (const [name, navigator] of [['refused', refusing], ['no clipboard', {}], ['no navigator', null]] as const) {
    const { app, calls, requests } = loaded({ navigator });
    const text = open(app, 'run', failedRun);
    await app.copyDiagnostic();
    assert.equal(app.diagnosticCopy, 'blocked', name);
    assert.equal(app.diagnosticText, text, name);
    assert.deepEqual(calls, ['showModal', 'focus', 'select'], name);
    assert.deepEqual(plain(requests), [], name);
  }
});

test('a copy that ends after the dialog closed or showed another item changes nothing', async () => {
  for (const outcome of ['resolve', 'reject'] as const) {
    for (const then of ['closed', 'another item'] as const) {
      const d = loaded();
      let settle!: () => void;
      d.clipboard.writeText = () => new Promise<void>((resolve, reject) => { settle = () => outcome === 'resolve' ? resolve() : reject(new Error('refused')); });
      d.app.openDiagnostic('run', failedRun);
      const copy = d.app.copyDiagnostic();
      if (then === 'closed') {
        d.app.closeDiagnostic();
        d.app.onDiagnosticClosed();
      } else {
        d.app.openDiagnostic('job', failedQueueJob);
      }
      const text = d.app.diagnosticText;
      settle();
      await copy;
      const label = `${outcome}, ${then}`;
      assert.equal(d.app.diagnosticCopy, '', label);
      assert.equal(d.app.diagnosticText, text, label);
      assert.ok(!d.calls.includes('select') && !d.calls.includes('focus'), label);
    }
  }
});

// --- Markup ----------------------------------------------------------------------------------------

interface Tag { name: string; attrs: Record<string, string>; ancestors: Array<{ name: string; attrs: Record<string, string> }> }

function tags(): Tag[] {
  const found: Tag[] = [];
  const stack: Tag['ancestors'] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      found.push({ name, attrs, ancestors: [...stack] });
      stack.push({ name, attrs });
    },
    onclosetag() { stack.pop(); },
  }, { recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  return found;
}

test('one top-level dialog shows the read-only text with Close and Copy', () => {
  const all = tags();
  const dialogs = all.filter(t => t.name === 'dialog' && t.attrs['x-ref'] === 'diagnosticDialog');
  assert.equal(dialogs.length, 1);
  const [dialog] = dialogs;
  assert.ok(!dialog.ancestors.some(a => a.name === 'dialog'), 'never nested');
  assert.equal(dialog.attrs['@close'], 'onDiagnosticClosed()');
  assert.equal(dialog.attrs['@click.self'], 'diagnosticBackdropPress && closeDiagnostic()');

  const inside = all.filter(t => t.ancestors.some(a => a.attrs['x-ref'] === 'diagnosticDialog'));
  for (const attribute of ['aria-labelledby', 'aria-describedby']) {
    const id = dialog.attrs[attribute];
    assert.ok(id, attribute);
    assert.equal(all.filter(t => t.attrs.id === id).length, 1, attribute);
    assert.ok(inside.some(t => t.attrs.id === id), attribute);
  }
  const areas = inside.filter(t => t.name === 'textarea');
  assert.equal(areas.length, 1);
  assert.ok('readonly' in areas[0].attrs);
  assert.equal(areas[0].attrs[':value'], 'diagnosticText');
  assert.equal(areas[0].attrs['x-ref'], 'diagnosticPreview');
  assert.deepEqual(inside.filter(t => t.name === 'button').map(t => t.attrs['@click']), ['closeDiagnostic()', 'closeDiagnostic()', 'copyDiagnostic()']);
});

test('the entry points: failed runs, the Queue row and the seven Inbox groups', () => {
  const entries = tags().filter(t => /^openDiagnostic\(/.test(t.attrs['@click'] ?? ''));
  for (const t of entries) assert.deepEqual([t.name, t.attrs['aria-haspopup'], t.attrs.type], ['button', 'dialog', 'button']);
  /** The Inbox section or page the button sits in, and the lists around it. */
  const where = (t: Tag) => [
    t.ancestors.map(a => a.attrs['aria-labelledby']).filter(Boolean).at(-1) ?? '',
    ...t.ancestors.filter(a => a.attrs['x-for']).map(a => a.attrs['x-for']),
  ];

  const runs = entries.filter(t => t.attrs['@click'].startsWith("openDiagnostic('run'"));
  assert.deepEqual(runs.map(t => t.attrs['@click']).sort(),
    ["openDiagnostic('run', item.run)", "openDiagnostic('run', run)", "openDiagnostic('run', run)"]);
  for (const t of runs) {
    const variable = t.attrs['@click'].includes('item.run') ? 'item.run' : 'run';
    assert.equal(t.ancestors.at(-1)!.attrs['x-show'], `${variable}.status === 'FAILED'`);
  }

  const queue = entries.filter(t => t.ancestors.some(a => a.attrs.id === 'queue-page'));
  assert.deepEqual(queue.map(t => [t.attrs['@click'], t.ancestors.at(-1)!.attrs['x-show']]),
    [["openDiagnostic('job', job)", "job.lastError || job.status === 'FAILED'"]]);

  const inbox = entries.filter(t => t.ancestors.some(a => a.attrs.id === 'inbox-page'));
  assert.deepEqual(inbox.map(t => [t.attrs['@click'], ...where(t)]), [
    ["openDiagnostic('system', item)", 'inbox-system-heading', 'item in inbox.items.system'],
    ["openDiagnostic('rule', rule)", 'inbox-rules-heading', 'rule in inbox.items.rules'],
    ["openDiagnostic('metadata', item)", 'inbox-metadata-heading', 'item in inbox.items.metadata'],
    ["openDiagnostic('polling', item)", 'inbox-polling-heading', 'item in inbox.items.polling'],
    ["openDiagnostic('intent', intent)", 'inbox-intents-heading', 'intent in inbox.items.intents'],
    ["openDiagnostic('job', job)", 'inbox-intents-heading', 'intent in inbox.items.intents', 'job in intent.jobs'],
    ["openDiagnostic('link', link)", 'inbox-links-heading', 'link in inbox.items.links'],
    ["openDiagnostic('job', job)", 'inbox-links-heading', 'link in inbox.items.links', 'job in link.jobs'],
    ["openDiagnostic('job', job)", 'inbox-jobs-heading', 'job in inboxJobRows'],
  ]);
  // Every button is in one of the places above, so none sits on a By cause group row.
  assert.equal(entries.length, runs.length + queue.length + inbox.length);
});
