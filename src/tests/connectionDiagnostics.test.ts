import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, CanceledError, type InternalAxiosRequestConfig } from 'axios';
import { AppDatabase } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { DEADLINE_MS, diagnoseConnection, MAX_REQUESTS, type ConnectionDiagnosticsDeps, type ConnectionDiagnosticsInput } from '../services/health/connectionDiagnostics.js';
import { ASSIGNABLE_USERS_PAGE } from '../services/jira/jiraClient.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './helpers/connections.js';
import type { ConnectionDiagnostics, DiagnosticCheck, FreshConfig, IntegrationRule, JiraConfig } from '../types/index.js';

/** Connection diagnostics (JFSHD-187): the runner with the real clients, their HTTP adapter replaced. */

/** An answer of the fake provider: a status with a body, a network error by its code, or `silent`: none until the request is ended. */
type Fake = { status?: number; data?: unknown; headers?: Record<string, string>; code?: string; silent?: boolean };
type Handler = (path: string, params: Record<string, unknown>) => Fake | undefined;
interface Sent { method: string; host: string; path: string; params: Record<string, any>; body: any }

const JIRA_PERMISSIONS = ['CREATE_ISSUES', 'EDIT_ISSUES', 'ASSIGN_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS', 'CREATE_ATTACHMENTS', 'LINK_ISSUES'];

function jiraAnswer(path: string): Fake {
  const answers: Array<[RegExp, unknown]> = [
    [/\/myself$/, { accountId: 'account-1', emailAddress: 'bot@example.invalid' }],
    [/\/project\/search$/, { values: [{ id: '10', key: 'PROJ' }] }],
    [/\/project\/PROJ$/, { id: '10', key: 'PROJ', issueTypes: [{ id: '10001', name: 'Task' }] }],
    [/\/api\/3\/search(\/jql)?$/, { issues: [{ id: 'SECRET-ISSUE-ID' }] }],
    [/\/statuses$/, [{ id: '10001', name: 'Task', statuses: [] }]],
    [/\/field$/, [{ id: 'summary' }]],
    [/\/priority$/, [{ name: 'High' }]],
    [/\/createmeta\//, { fields: [{ fieldId: 'summary' }] }],
    [/\/assignable\/search$/, [{ accountId: 'account-1' }]],
    [/\/mypermissions$/, { permissions: Object.fromEntries(JIRA_PERMISSIONS.map(key => [key, { havePermission: true }])) }]
  ];
  const found = answers.find(([pattern]) => pattern.test(path));
  return found ? { data: found[1] } : { status: 404, data: {} };
}

function freshAnswer(path: string): Fake {
  const answers: Array<[RegExp, unknown]> = [
    [/\/agents\/me$/, { agent: { id: 7 } }],
    [/\/tickets\/filter$/, { tickets: [], total: 0 }],
    [/\/search\/tickets$/, { results: [], total: 0 }],
    [/\/conversations$/, { conversations: [] }],
    [/\/tickets$/, { tickets: [{ id: 987654, subject: 'SECRET-RECORD-SUBJECT' }] }],
    [/\/(ticket_form_fields|ticket_fields)$/, { ticket_fields: [{ id: 1, name: 'subject' }] }],
    [/\/agents$/, { agents: [{ id: 7 }] }],
    [/\/groups$/, { groups: [{ id: 1 }] }],
    [/\/departments$/, { departments: [{ id: 1 }] }],
    [/\/workspaces$/, { workspaces: [{ id: 2 }] }],
    [/\/companies$/, { companies: [{ id: 1 }] }]
  ];
  const found = answers.find(([pattern]) => pattern.test(path));
  return found ? { data: found[1] } : { status: 404, data: {} };
}

function fixture(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  let clock = Date.parse('2026-12-23T10:00:00Z');
  const rateLimitPause = new RateLimitPause(() => clock, async () => {});
  const syncEngine = new SyncEngine(db, new AlertService(db), rateLimitPause);
  const sent: Sent[] = [];

  /** Replaces the HTTP adapter of the connection's cached client, so no request leaves the process. */
  const serve = (connectionId: string, handler: Handler = () => undefined, onRequest: () => void = () => {}) => {
    const connection = db.getConnection(connectionId)!;
    const jira = connection.type === 'jira';
    const client: any = jira ? syncEngine.jiraClientFor(connectionId, connection.config as JiraConfig)
      : syncEngine.freshClientFor(connectionId, connection.config as FreshConfig);
    client.client.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = new URL(axios.getUri({ baseURL: config.baseURL, url: config.url }));
      const params = { ...config.params };
      sent.push({ method: config.method!.toUpperCase(), host: url.host, path: url.pathname, params,
        body: typeof config.data === 'string' ? JSON.parse(config.data) : config.data });
      assert.equal(config.timeout, 10_000);
      assert.equal(config.maxContentLength, 5 * 1024 * 1024);
      onRequest();
      const fake = handler(url.pathname, params) ?? (jira ? jiraAnswer : freshAnswer)(url.pathname);
      if (fake.silent) {
        const signal = config.signal as AbortSignal;
        // A pending promise does not keep the process alive, and neither does the timer of AbortSignal.timeout.
        const alive = setTimeout(() => {}, 5000);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        clearTimeout(alive);
        throw new CanceledError('SECRET-NETWORK-TEXT', config);
      }
      if (fake.code) throw new AxiosError(`network failure ${fake.code} SECRET-NETWORK-TEXT`, fake.code, config);
      const response = { data: fake.data, status: fake.status ?? 200, statusText: '', headers: fake.headers ?? {}, config };
      if (response.status >= 400) throw new AxiosError(`Request failed with status code ${response.status}`, 'ERR_BAD_REQUEST', config, null, response);
      return response;
    };
  };
  const run = (connectionId: string, input: ConnectionDiagnosticsInput = {}, deps: Partial<ConnectionDiagnosticsDeps> = {}) =>
    diagnoseConnection({ db, syncEngine, rateLimitPause, now: () => clock, ...deps }, connectionId, input);
  const jira = (config: Partial<JiraConfig> = {}, handler?: Handler) => {
    const id = addJiraConnection(db, { config: { baseUrl: 'https://jira.invalid', ...config } });
    serve(id, handler);
    return id;
  };
  const fresh = (config: Partial<FreshConfig> = {}, handler?: Handler) => {
    const id = addFreshConnection(db, { config: { domain: 'fresh.invalid', ...config } });
    serve(id, handler);
    return id;
  };
  return { db, rateLimitPause, syncEngine, sent, serve, run, jira, fresh, advance: (ms: number) => { clock += ms; }, clock: () => clock };
}

const rowsOf = (result: ConnectionDiagnostics) => Object.fromEntries(result.checks.map(check => [check.id, check])) as Record<string, DiagnosticCheck>;
const statuses = (result: ConnectionDiagnostics) => result.checks.map(check => [check.id, check.status]);
const JIRA_READS = ['auth', 'project', 'search', 'statuses', 'fields', 'priorities', 'assignableUsers', 'permissions'];
const JIRA_WRITES = ['write.createIssues', 'write.editIssues', 'write.assignIssues', 'write.transitions', 'write.comments', 'write.attachments', 'write.links'];

function baseRule(over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule-1', name: 'Rule one', enabled: true, jiraProjectKey: 'PROJ', jiraIssueType: 'task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false }, fieldMappings: [], syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false,
    createdAt: '', updatedAt: '', ...over
  };
}

test('a Jira site URL: every read with a rule, and the write permissions Jira reports', async t => {
  const f = fixture(t);
  const jiraConnectionId = f.jira();
  saveConnectedIntegration(f.db, baseRule(), { jiraConnectionId, freshConnectionId: f.fresh() });
  const result = await f.run(jiraConnectionId, { integrationId: 'rule-1' });

  const ids = ['auth', 'project', 'issueType', 'search', 'statuses', 'fields', 'priorities', 'createScreen', 'assignableUsers', 'permissions', ...JIRA_WRITES];
  assert.deepEqual(statuses(result), ids.map(id => [id, 'CONFIRMED']));
  assert.deepEqual(result.context, { integrationId: 'rule-1', integrationName: 'Rule one', projectKey: 'PROJ', issueType: 'task', workspaceId: null });
  assert.equal(result.provider, 'jira');
  assert.equal(result.apiGateway, false);
  assert.equal(result.pausedUntil, null);
  assert.equal(result.connectionUpdatedAt, f.db.getConnection(jiraConnectionId)!.updatedAt);
  assert.equal(result.requests, f.sent.length);
  assert.equal(result.requests, 9);
  assert.deepEqual(f.sent.filter(request => request.method !== 'GET').map(request => [request.method, request.path, request.body]),
    [['POST', '/rest/api/3/search/jql', { jql: 'project = "PROJ"', maxResults: 1, fields: ['id'] }]]);
  assert.deepEqual([...new Set(f.sent.map(request => request.host))], ['jira.invalid']);
  assert.ok(f.sent.some(request => request.path === '/rest/api/3/issue/createmeta/PROJ/issuetypes/10001'));
  const rows = rowsOf(result);
  assert.equal(rows.issueType.checkedAt, null, 'no request of its own');
  assert.equal(rows.issueType.durationMs, null);
  assert.equal(rows.auth.checkedAt, new Date(f.clock()).toISOString());
  assert.equal(rows.auth.durationMs, 0);
  assert.equal(rows['write.comments'].kind, 'write');
  assert.match(rows['write.comments'].explanation, /nothing was written/);
});

test('without a project the project steps are not run and the search is not scoped', async t => {
  const f = fixture(t);
  const id = f.jira();
  const result = await f.run(id);
  assert.deepEqual(statuses(result), [['auth', 'CONFIRMED'], ['projects', 'CONFIRMED'], ['search', 'CONFIRMED'], ['statuses', 'NOT_RUN'],
    ['fields', 'CONFIRMED'], ['priorities', 'CONFIRMED'], ['assignableUsers', 'NOT_RUN'], ['permissions', 'NOT_RUN'],
    ...JIRA_WRITES.map(write => [write, 'UNCONFIRMED'])]);
  assert.equal(f.sent.find(request => request.method === 'POST')!.body.jql, 'updated >= -30d');
  assert.equal(rowsOf(result).statuses.explanation, 'No project was given.');
});

test('the gateway: requests go there, a 401 names the scope and does not stop, write rights stay unconfirmed', async t => {
  const f = fixture(t);
  const id = f.jira({ cloudId: 'cloud-1' }, path => path.endsWith('/myself') ? { status: 401, data: {} } : undefined);
  const result = await f.run(id, { projectKey: 'PROJ' });
  const rows = rowsOf(result);
  assert.equal(rows.auth.status, 'DENIED');
  assert.match(rows.auth.explanation, /lacks the scope/);
  for (const step of JIRA_READS.slice(1)) assert.equal(rows[step].status, 'CONFIRMED', step);
  for (const write of JIRA_WRITES) assert.equal(rows[write].status, 'UNCONFIRMED', write);
  assert.match(rows['write.links'].explanation, /scopes of the API token cannot be read/);
  assert.equal(result.apiGateway, true);
  assert.ok(f.sent.every(request => request.host === 'api.atlassian.com' && request.path.startsWith('/ex/jira/cloud-1/rest/api/3/')));
});

test('a confirmed sign-in and a 403 on metadata are separate results, and a missing permission is denied', async t => {
  const f = fixture(t);
  const id = f.jira({}, path => path.endsWith('/field') || path.endsWith('/assignable/search') ? { status: 403, data: {} }
    : path.endsWith('/mypermissions') ? { data: { permissions: { CREATE_ISSUES: { havePermission: false }, EDIT_ISSUES: { havePermission: true } } } } : undefined);
  const rows = rowsOf(await f.run(id, { projectKey: 'PROJ' }));
  assert.equal(rows.auth.status, 'CONFIRMED');
  assert.deepEqual([rows.fields.status, rows.fields.httpStatus, rows.assignableUsers.status], ['DENIED', 403, 'DENIED']);
  assert.match(rows.assignableUsers.nextAction!, /Browse users and groups permission and access in PROJ/);
  assert.equal(rows.priorities.status, 'CONFIRMED');
  assert.deepEqual([rows['write.createIssues'].status, rows['write.editIssues'].status, rows['write.links'].status], ['DENIED', 'CONFIRMED', 'UNCONFIRMED']);
  assert.match(rows['write.createIssues'].nextAction!, /Create issues permission in PROJ/);
});

test('a project Jira answers 404 for is denied and the steps that need it are not run', async t => {
  const f = fixture(t);
  const id = f.jira({}, path => path.endsWith('/project/GONE') ? { status: 404, data: {} } : undefined);
  const result = await f.run(id, { projectKey: 'GONE' });
  const rows = rowsOf(result);
  assert.equal(rows.project.status, 'DENIED');
  assert.match(rows.project.explanation, /does not exist or the account may not browse it/);
  for (const step of ['search', 'statuses', 'assignableUsers', 'permissions']) assert.equal(rows[step].status, 'NOT_RUN', step);
  assert.equal(rows.fields.status, 'CONFIRMED');
  assert.equal(result.requests, 4);
});

test('each failure keeps its own status, without a second route', async t => {
  const cases: Array<[Fake, DiagnosticCheck['status'], number | null]> = [
    [{ status: 401, data: {} }, 'DENIED', 401],
    [{ status: 403, data: {} }, 'DENIED', 403],
    [{ status: 403, data: { code: 'require_feature' } }, 'UNSUPPORTED', 403],
    [{ status: 403, data: { errors: [{ code: 'require_feature' }] } }, 'UNSUPPORTED', 403],
    [{ status: 404, data: {} }, 'UNSUPPORTED', 404],
    [{ status: 405, data: {} }, 'UNSUPPORTED', 405],
    [{ status: 410, data: {} }, 'UNSUPPORTED', 410],
    [{ status: 501, data: {} }, 'UNSUPPORTED', 501],
    [{ status: 500, data: {} }, 'TEMPORARY', 500],
    [{ status: 503, data: '<html></html>' }, 'TEMPORARY', 503],
    [{ status: 408, data: {} }, 'TEMPORARY', 408],
    [{ status: 400, data: {} }, 'UNEXPECTED', 400],
    [{ code: 'ECONNABORTED' }, 'TEMPORARY', null],
    [{ code: 'ECONNRESET' }, 'TEMPORARY', null],
    ...['EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN'].map((code): [Fake, DiagnosticCheck['status'], null] => [{ code }, 'TEMPORARY', null]),
    [{ code: 'CERT_HAS_EXPIRED' }, 'UNEXPECTED', null],
    [{ code: 'ERR_BAD_RESPONSE' }, 'UNEXPECTED', null],
    [{ data: '<!DOCTYPE html><title>Log in</title>' }, 'UNEXPECTED', null],
    [{ data: { id: 'summary' } }, 'UNEXPECTED', null],
    [{ data: [null] }, 'UNEXPECTED', null],
    [{ data: [{ name: 'no id' }] }, 'UNEXPECTED', null],
    [{ data: [] }, 'UNCONFIRMED', null]
  ];
  for (const [fake, status, httpStatus] of cases) {
    const f = fixture(t);
    const id = f.jira({}, path => path.endsWith('/field') ? fake : undefined);
    const rows = rowsOf(await f.run(id, { projectKey: 'PROJ' }));
    const label = JSON.stringify(fake);
    assert.deepEqual([rows.fields.status, rows.fields.httpStatus], [status, httpStatus], label);
    assert.ok(rows.fields.nextAction || status === 'UNSUPPORTED', label);
    assert.equal(rows.priorities.status, 'CONFIRMED', `${label}: the other steps go on`);
    assert.equal(f.sent.filter(request => request.path.endsWith('/field')).length, 1, label);
  }
});

test('the fallbacks of the sync are used for 404 and 405 only', async t => {
  const f = fixture(t);
  const id = f.jira({}, path => path.endsWith('/project/search') || path.endsWith('/search/jql') ? { status: 404, data: {} }
    : path.endsWith('/rest/api/3/project') ? { data: [{ key: 'PROJ' }] } : undefined);
  const rows = rowsOf(await f.run(id));
  assert.deepEqual([rows.projects.status, rows.search.status], ['CONFIRMED', 'CONFIRMED']);
  assert.deepEqual(f.sent.filter(request => /project|search/.test(request.path)).map(request => request.path),
    ['/rest/api/3/project/search', '/rest/api/3/project', '/rest/api/3/search/jql', '/rest/api/3/search']);

  const g = fixture(t);
  const denied = g.jira({}, path => path.endsWith('/project/search') || path.endsWith('/search/jql') ? { status: 403, data: {} } : undefined);
  const other = rowsOf(await g.run(denied));
  assert.deepEqual([other.projects.status, other.search.status], ['DENIED', 'DENIED']);
  assert.ok(!g.sent.some(request => request.path === '/rest/api/3/project' || request.path === '/rest/api/3/search'));
});

test('a rejected sign-in, a rate limit, a server error or a timeout is not hidden behind the second route of a step', async t => {
  const failures: Array<[Fake, DiagnosticCheck['status']]> = [[{ status: 401, data: {} }, 'DENIED'], [{ status: 429, data: {} }, 'TEMPORARY'],
    [{ status: 503, data: {} }, 'TEMPORARY'], [{ code: 'ECONNABORTED' }, 'TEMPORARY']];
  for (const [fake, status] of failures) {
    for (const [step, first, second] of [['projects', '/rest/api/3/project/search', '/rest/api/3/project'], ['search', '/rest/api/3/search/jql', '/rest/api/3/search'],
      ['ticketFields', '/api/v2/ticket_form_fields', '/api/v2/ticket_fields']]) {
      const f = fixture(t);
      const handler: Handler = path => path === first ? fake : undefined;
      const rows = rowsOf(await f.run(step === 'ticketFields' ? f.fresh({}, handler) : f.jira({}, handler)));
      const label = `${step} ${JSON.stringify(fake)}`;
      assert.equal(rows[step].status, status, label);
      assert.deepEqual(f.sent.map(request => request.path).filter(path => path === first || path === second), [first], label);
    }
  }
});

test('assignable users are read with the page of the sync, and an empty page blames no permission', async t => {
  const f = fixture(t);
  const id = f.jira({}, path => path.endsWith('/assignable/search') ? { data: [] } : undefined);
  const { assignableUsers } = rowsOf(await f.run(id, { projectKey: 'PROJ' }));
  assert.deepEqual(f.sent.find(request => request.path.endsWith('/assignable/search'))!.params, { project: 'PROJ', maxResults: ASSIGNABLE_USERS_PAGE });
  assert.deepEqual([assignableUsers.status, assignableUsers.nextAction], ['UNCONFIRMED', null]);
  assert.match(assignableUsers.explanation, /^None of the first 100 users Jira looked at can be assigned in PROJ/);
});

test('a suspended Freshworks account is named as such, not as a missing role', async t => {
  const f = fixture(t);
  const rows = rowsOf(await f.run(f.fresh({ platform: 'freshdesk', domain: 'desk.freshdesk.com' }, () => ({ status: 403, data: { code: 'account_suspended', message: 'secret text' } }))));
  for (const id of ['auth', 'tickets', 'groups']) {
    assert.deepEqual([rows[id].status, rows[id].explanation], ['DENIED', 'The Freshworks account is suspended (HTTP 403).'], id);
  }
});

test('a rejected sign-in or a site that does not answer stops the run', async t => {
  for (const [kind, fake, status] of [['jira', { status: 401, data: {} }, 'DENIED'], ['jira', { code: 'ECONNABORTED' }, 'TEMPORARY'], ['jira', { code: 'EHOSTUNREACH' }, 'TEMPORARY'],
    ['fresh', { status: 401, data: {} }, 'DENIED'], ['fresh', { status: 503, data: {} }, 'TEMPORARY']] as const) {
    const f = fixture(t);
    const handler: Handler = path => /\/(myself|agents\/me)$/.test(path) ? fake : undefined;
    const result = await f.run(kind === 'jira' ? f.jira({}, handler) : f.fresh({}, handler), kind === 'jira' ? { projectKey: 'PROJ' } : {});
    assert.equal(result.checks[0].status, status, kind);
    assert.equal(result.requests, 1, kind);
    for (const check of result.checks.slice(1).filter(row => row.kind === 'read' && row.id !== 'companies')) {
      assert.equal(check.status, 'NOT_RUN', `${kind} ${check.id}`);
    }
  }
});

test('Freshservice with a workspace: every read, writes listed as unconfirmed', async t => {
  const f = fixture(t);
  const freshConnectionId = f.fresh();
  saveConnectedIntegration(f.db, baseRule({ freshWorkspaceId: 3 }), { jiraConnectionId: f.jira(), freshConnectionId });
  const result = await f.run(freshConnectionId, { integrationId: 'rule-1' });
  assert.deepEqual(statuses(result), [
    ...['auth', 'tickets', 'conversations', 'ticketFilter', 'ticketFields', 'agents', 'groups', 'departments', 'workspaces'].map(id => [id, 'CONFIRMED']),
    ['companies', 'UNSUPPORTED'], ['write.tickets', 'UNCONFIRMED'], ['write.notes', 'UNCONFIRMED'], ['write.tasks', 'UNCONFIRMED']]);
  assert.equal(result.provider, 'freshservice');
  assert.equal(result.context.workspaceId, 3);
  assert.equal(result.context.projectKey, null);
  assert.equal(result.requests, 9);
  assert.ok(f.sent.every(request => request.method === 'GET' && request.host === 'fresh.invalid'));
  const byPath = Object.fromEntries(f.sent.map(request => [request.path, request.params]));
  assert.deepEqual(byPath['/api/v2/tickets'], { page: 1, per_page: 1, updated_since: '1970-01-01T00:00:00Z', workspace_id: 3 });
  assert.deepEqual(byPath['/api/v2/tickets/987654/conversations'], { page: 1, per_page: 1 });
  assert.deepEqual(byPath['/api/v2/tickets/filter'], { query: '"(status:2) AND workspace_id:3"', page: 1 });
  assert.deepEqual(byPath['/api/v2/ticket_form_fields'], { workspace_id: 3 });
  assert.deepEqual(byPath['/api/v2/groups'], { page: 1, per_page: 1, workspace_id: 3 });
  assert.deepEqual(byPath['/api/v2/agents'], { page: 1, per_page: 1 });
  assert.equal(rowsOf(result).companies.nextAction, null);
  assert.ok(!JSON.stringify(result).includes('987654'), 'no ticket id');
});

test('Freshdesk: its own endpoints, no workspace, what it lacks is unsupported without a request', async t => {
  const f = fixture(t);
  const freshConnectionId = f.fresh({ platform: 'freshdesk' });
  saveConnectedIntegration(f.db, baseRule({ freshWorkspaceId: 3 }), { jiraConnectionId: f.jira(), freshConnectionId });
  const result = await f.run(freshConnectionId, { integrationId: 'rule-1' });
  const rows = rowsOf(result);
  assert.equal(result.provider, 'freshdesk');
  assert.equal(result.context.workspaceId, null);
  for (const id of ['departments', 'workspaces', 'write.tasks']) assert.equal(rows[id].status, 'UNSUPPORTED', id);
  assert.equal(rows.companies.status, 'CONFIRMED');
  assert.deepEqual(f.sent.map(request => request.path), ['/api/v2/agents/me', '/api/v2/tickets', '/api/v2/tickets/987654/conversations',
    '/api/v2/search/tickets', '/api/v2/ticket_fields', '/api/v2/agents', '/api/v2/groups', '/api/v2/companies']);
  assert.ok(f.sent.every(request => !('workspace_id' in request.params)));
});

test('Freshworks: a 404 sign-in and a 403 go on, the older field path answers a 404, a workspace 403 names the role', async t => {
  const f = fixture(t);
  const freshConnectionId = f.fresh({}, path => path.endsWith('/agents/me') || path.endsWith('/ticket_form_fields') ? { status: 404, data: {} }
    : path.endsWith('/api/v2/tickets') ? { status: 403, data: {} } : path.endsWith('/agents') ? { status: 403, data: {} } : undefined);
  saveConnectedIntegration(f.db, baseRule({ freshWorkspaceId: 4 }), { jiraConnectionId: f.jira(), freshConnectionId });
  const rows = rowsOf(await f.run(freshConnectionId, { integrationId: 'rule-1' }));
  assert.equal(rows.auth.status, 'UNSUPPORTED');
  assert.equal(rows.tickets.status, 'DENIED');
  assert.match(rows.tickets.explanation, /no role in workspace 4/);
  assert.match(rows.tickets.nextAction!, /a role in workspace 4 that may view tickets/);
  assert.equal(rows.conversations.status, 'NOT_RUN');
  assert.equal(rows.ticketFields.status, 'CONFIRMED');
  assert.match(rows.ticketFields.explanation, /older path answered/);
  assert.equal(rows.agents.status, 'DENIED');
  assert.doesNotMatch(rows.agents.explanation, /workspace/);
  assert.equal(rows.groups.status, 'CONFIRMED');

  const g = fixture(t);
  const id = g.fresh({}, path => path.endsWith('/agents/me') || path.endsWith('/ticket_form_fields') ? { status: 403, data: {} }
    : path.endsWith('/api/v2/tickets') ? { data: { tickets: [] } } : undefined);
  const other = rowsOf(await g.run(id));
  assert.equal(other.auth.status, 'DENIED');
  assert.equal(other.tickets.status, 'UNCONFIRMED');
  assert.equal(other.ticketFields.status, 'DENIED');
  assert.ok(!g.sent.some(request => request.path.endsWith('/ticket_fields')), 'a 403 has no fallback');
  assert.equal(other.agents.status, 'CONFIRMED');
});

test('a 429 pauses the site: later reads are not run, its sibling sends nothing, another site goes on', async t => {
  const f = fixture(t);
  const limited: Handler = path => path.endsWith('/statuses') ? { status: 429, data: {}, headers: { 'retry-after': '120' } } : undefined;
  const id = f.jira({}, limited);
  const sibling = f.jira();
  const other = f.fresh();
  saveConnectedIntegration(f.db, baseRule(), { jiraConnectionId: id, freshConnectionId: other });
  saveConnectedIntegration(f.db, baseRule({ id: 'rule-2', name: 'Rule two', jiraProjectKey: 'ELSE' }), { jiraConnectionId: addJiraConnection(f.db, { config: { baseUrl: 'https://elsewhere.invalid' } }), freshConnectionId: other });
  const dueAt = '2026-12-01T00:00:00.000Z';
  for (const integrationId of ['rule-1', 'rule-2']) {
    f.db.pushQueueJob({ id: `job-${integrationId}`, type: 'POLL_SYNC', payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5, scheduledAt: dueAt });
  }
  const result = await f.run(id, { projectKey: 'PROJ' });
  const until = new Date(f.clock() + 120_000).toISOString();
  const waitsUntil = (jobId: string) => (f.db as any).db.prepare('SELECT scheduled_at FROM queue_jobs WHERE id = ?').get(jobId).scheduled_at;
  assert.equal(waitsUntil('job-rule-1'), until, 'the waiting jobs of the site are parked');
  assert.equal(waitsUntil('job-rule-2'), dueAt, 'those of another site are not');
  const rows = rowsOf(result);
  assert.deepEqual([rows.statuses.status, rows.statuses.httpStatus], ['TEMPORARY', 429]);
  for (const step of ['fields', 'priorities', 'assignableUsers', 'permissions']) {
    assert.equal(rows[step].status, 'NOT_RUN', step);
    assert.equal(rows[step].explanation, 'The site is rate limited, so it was not asked.', step);
    assert.equal(rows[step].checkedAt, null);
  }
  for (const write of JIRA_WRITES) assert.equal(rows[write].status, 'UNCONFIRMED', write);
  assert.equal(result.pausedUntil, until);
  assert.equal(result.requests, 4);
  assert.equal(f.sent.length, 4);
  assert.equal(f.rateLimitPause.remainingMs(id), 120_000);

  const same = await f.run(sibling, { projectKey: 'PROJ' });
  assert.equal(same.requests, 0);
  assert.equal(f.sent.length, 4, 'a same-site sibling sends nothing');
  assert.equal(same.pausedUntil, until);
  assert.ok(same.checks.filter(check => check.kind === 'read').every(check => check.status === 'NOT_RUN' && check.checkedAt === null));

  const elsewhere = await f.run(other);
  assert.equal(elsewhere.pausedUntil, null);
  assert.equal(rowsOf(elsewhere).tickets.status, 'CONFIRMED');
});

test('a run stops at its request limit and its deadline', async t => {
  const f = fixture(t);
  const id = f.jira();
  const limited = await f.run(id, { projectKey: 'PROJ' }, { maxRequests: 3 });
  assert.equal(limited.requests, 3);
  assert.equal(rowsOf(limited).statuses.status, 'NOT_RUN');
  assert.match(rowsOf(limited).statuses.explanation, /limit of 3 requests/);
  assert.equal(limited.pausedUntil, null);

  const slow = f.jira();
  f.serve(slow, () => undefined, () => f.advance(DEADLINE_MS / 2));
  const late = await f.run(slow, { projectKey: 'PROJ' });
  assert.equal(late.requests, 2);
  assert.match(rowsOf(late).search.explanation, /time limit of 60 seconds/);
  assert.equal(rowsOf(late).search.status, 'NOT_RUN');
  assert.equal(rowsOf(late).project.durationMs, DEADLINE_MS / 2);

  // A request in flight at the deadline is ended, whatever the provider still sends.
  const silent = f.jira({}, path => path.endsWith('/project/PROJ') ? { silent: true } : undefined);
  const ended = await f.run(silent, { projectKey: 'PROJ' }, { deadlineMs: 50 });
  assert.deepEqual([rowsOf(ended).project.status, rowsOf(ended).project.httpStatus], ['TEMPORARY', null]);
  assert.deepEqual([rowsOf(ended).fields.status, ended.requests], ['NOT_RUN', 2]);
  assert.doesNotMatch(JSON.stringify(ended), /SECRET/);

  const full = await f.run(f.jira(), { projectKey: 'PROJ' });
  assert.ok(full.requests <= MAX_REQUESTS);
});

test('no result holds provider text, a credential or record content', async t => {
  const poison = { errorMessages: ['SECRET-BODY Bearer SECRET-BEARER'], description: 'SECRET-BODY', message: 'token=SECRET-TOKEN',
    stack: 'Error: SECRET-STACK\n    at /srv/app.js:1', errors: [{ field: 'SECRET-FIELD', message: 'SECRET-RECORD-TEXT' }] };
  for (const status of [400, 401, 403, 404, 429, 500, 0]) {
    const f = fixture(t);
    const fail: Handler = () => status ? { status, data: poison, headers: { 'set-cookie': 'SECRET-COOKIE' } } : { code: 'ECONNRESET' };
    // The sign-in succeeds, so every later step meets the failure.
    const handler: Handler = (path, params) => /\/(myself|agents\/me)$/.test(path) ? undefined : fail(path, params);
    for (const id of [f.jira({}, handler), f.fresh({}, handler)]) {
      const text = JSON.stringify(await f.run(id));
      assert.doesNotMatch(text, /SECRET|jira-secret-token|fresh-secret-key|bot@example|Basic /, `${status}`);
    }
  }
  const f = fixture(t);
  for (const id of [f.jira(), f.fresh()]) {
    assert.doesNotMatch(JSON.stringify(await f.run(id)), /SECRET|jira-secret-token|fresh-secret-key|bot@example|987654|account-1/);
  }
});
