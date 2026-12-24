import { ConnectionUnreadableError, type AppDatabase } from '../../db/database.js';
import type { Connection, ConnectionDiagnostics, DiagnosticCheck, DiagnosticStatus, FreshConfig, IntegrationRule, JiraConfig } from '../../types/index.js';
import type { SyncEngine } from '../sync/syncEngine.js';
import { ASSIGNABLE_USERS_PAGE } from '../jira/jiraClient.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../queue/rateLimitPause.js';

/** Read-only checks of what one connection can do (JFSHD-187, Project Pitfalls §52). Every text here is fixed. */

/** Requests of one run; a step that would need another one is not run. */
export const MAX_REQUESTS = 14;
/** A run sends no request after this long, and ends the one in flight. */
export const DEADLINE_MS = 60_000;

/** A run that cannot start: the connection, the rule or the input cannot be used. */
export class ConnectionDiagnosticsError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'ConnectionDiagnosticsError';
  }
}

export interface ConnectionDiagnosticsDeps {
  db: AppDatabase;
  syncEngine: Pick<SyncEngine, 'jiraClientFor' | 'freshClientFor'>;
  rateLimitPause?: RateLimitPause;
  /** Clock in epoch milliseconds; injectable so tests need no real waiting. */
  now?: () => number;
  /** MAX_REQUESTS and DEADLINE_MS unless a test lowers them. */
  maxRequests?: number;
  deadlineMs?: number;
}

/** At most one of the two: a rule gives the project, issue type or workspace; `projectKey` names a Jira project alone. */
export interface ConnectionDiagnosticsInput {
  integrationId?: string;
  projectKey?: string;
}

/** Whether an answer holds what the sync reads: usable data, an empty list, or another shape. */
type Answer = 'OK' | 'EMPTY' | 'BAD';

interface ReadStep {
  id: string;
  title: string;
  /** Explanation of a confirmed read. */
  confirmed: string;
  /** What to do after a denial or an empty list. */
  fix: string;
  /** Explanation of an empty list, when it says something else than EMPTY_LIST. */
  empty?: string;
  /** A 404 is a denial with this text (a Jira project), not a missing operation. */
  notFound?: string;
  /** The Freshservice workspace the request names. */
  workspaceId?: number | null;
  ask: () => Promise<Answer>;
}

type Verdict = Pick<DiagnosticCheck, 'status' | 'httpStatus' | 'explanation' | 'nextAction'>;

/** A request the run does not send; the step is NOT_RUN with this reason. */
class Halt {
  constructor(readonly explanation: string, readonly nextAction: string | null) {}
}

const EMPTY_LIST = 'The list is empty. That can also mean the account may see nothing.';
const CHECK_LATER = 'Check again later';
const AFTER_PAUSE = 'Check again after the pause ends';
const NO_WRITE_READ = 'Freshworks has no read that shows the write rights of an agent.';
/** No answer arrived: these codes, besides those classifySyncError calls a network error. ERR_CANCELED is the run's own deadline. */
const NO_ANSWER = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'ERR_CANCELED']);
/** Whether a request without an HTTP status failed because no answer arrived, which passes on its own. */
export const gotNoAnswer = (error: unknown): boolean =>
  classifySyncError(error).category === 'NETWORK_ERROR' || NO_ANSWER.has(String((error as { code?: unknown } | null)?.code));
/** Connections whose run is in progress. */
const running = new Set<string>();

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasValue = (value: unknown): boolean => (typeof value === 'string' && value !== '') || typeof value === 'number';
/** A test of one list entry: an object with at least one of these members. */
const entryWith = (...keys: string[]) => (item: unknown): boolean => isRecord(item) && keys.some(key => hasValue(item[key]));
const member = (data: unknown, key: string): unknown => isRecord(data) ? data[key] : undefined;
/** A Freshworks list, bare or under its name. */
const listOf = (data: unknown, key: string): unknown => Array.isArray(data) ? data : member(data, key);
const listAnswer = (list: unknown, entry: (item: unknown) => boolean): Answer =>
  !Array.isArray(list) || !list.every(entry) ? 'BAD' : list.length ? 'OK' : 'EMPTY';
const statusOf = (error: unknown): number | null => (error as { response?: { status?: number } } | null)?.response?.status ?? null;
/** The site has no such endpoint, as the clients' own fallbacks read 404 and 405. */
const isAbsent = (error: unknown): boolean => statusOf(error) === 404 || statusOf(error) === 405;

/**
 * Whether a Freshworks error carries this code, at the top or in `errors`: a 403 is `require_feature` when the plan lacks
 * the feature and `account_suspended` for the whole account (seen on Freshdesk, 2026-12-23), not a missing role.
 */
function hasCode(error: unknown, code: 'require_feature' | 'account_suspended'): boolean {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  const errors = member(data, 'errors');
  return member(data, 'code') === code || (Array.isArray(errors) && errors.some(item => member(item, 'code') === code));
}

/**
 * The state of one run: its rows, its request budget and why it stopped asking. Steps run one after another; before each
 * request the site's pause, the request limit and the deadline are checked, and a 429 pauses the site and ends the run's
 * requests (Project Pitfalls §20).
 */
class DiagnosticRun {
  readonly checks: DiagnosticCheck[] = [];
  requests = 0;
  pausedUntil: string | null = null;
  readonly startedAt: number;
  /** Set once no further request is sent. */
  halted: Halt | null = null;
  readonly now: () => number;
  /** Ends the request in flight at the deadline: the client's own timeout only limits how long the provider is silent. */
  readonly signal: AbortSignal;

  constructor(private readonly deps: ConnectionDiagnosticsDeps, private readonly connectionId: string,
    private readonly provider: 'jira' | 'fresh', private readonly gateway: boolean) {
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.signal = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);
  }

  /** Sends one request within the limits of the run; throws a Halt instead of sending it. */
  async send<T>(request: () => Promise<T>): Promise<T> {
    if (this.halted) throw this.halted;
    const { rateLimitPause: pause, maxRequests = MAX_REQUESTS } = this.deps;
    if (pause && pause.remainingMs(this.connectionId) > 0) throw this.halted = this.rateLimited(pause);
    if (this.requests >= maxRequests) throw new Halt(`This run reached its limit of ${maxRequests} requests, so this step was not run.`, 'Check again');
    if (this.signal.aborted || this.now() - this.startedAt >= DEADLINE_MS) throw new Halt(`This run reached its time limit of ${DEADLINE_MS / 1000} seconds, so this step was not run.`, CHECK_LATER);
    this.requests++;
    return request();
  }

  async read(step: ReadStep): Promise<DiagnosticCheck> {
    const began = this.now();
    const sentBefore = this.requests;
    let verdict: Verdict;
    try {
      verdict = this.answered(step, await step.ask());
    } catch (error) {
      verdict = error instanceof Halt
        ? { status: 'NOT_RUN', httpStatus: null, explanation: error.explanation, nextAction: error.nextAction }
        : this.failed(step, error);
    }
    const sent = this.requests > sentBefore;
    return this.row(step.id, step.title, verdict, sent ? this.now() - began : null, sent ? new Date(this.now()).toISOString() : null);
  }

  /** A row that needed no request of its own. */
  row(id: string, title: string, verdict: Verdict, durationMs: number | null = null, checkedAt: string | null = null,
    kind: DiagnosticCheck['kind'] = 'read'): DiagnosticCheck {
    const check = { id, title, kind, ...verdict, durationMs, checkedAt };
    this.checks.push(check);
    return check;
  }

  /** A read whose precondition is missing; once the run stopped asking, its reason is the one given. */
  skip(id: string, title: string, explanation: string, nextAction: string | null = null): void {
    this.row(id, title, { status: 'NOT_RUN', httpStatus: null, ...(this.halted ?? { explanation, nextAction }) });
  }

  /** A write listed, never tried. */
  write(id: string, title: string, status: DiagnosticStatus, explanation: string, nextAction: string | null): void {
    this.row(id, title, { status, httpStatus: null, explanation, nextAction }, null, null, 'write');
  }

  private rateLimited(pause: RateLimitPause): Halt {
    this.pausedUntil = new Date(pause.until(this.connectionId)).toISOString();
    return new Halt('The site is rate limited, so it was not asked.', AFTER_PAUSE);
  }

  private answered(step: ReadStep, answer: Answer): Verdict {
    if (answer === 'OK') return { status: 'CONFIRMED', httpStatus: null, explanation: step.confirmed, nextAction: null };
    if (answer === 'EMPTY') return { status: 'UNCONFIRMED', httpStatus: null, explanation: step.empty ?? EMPTY_LIST, nextAction: step.empty ? null : step.fix };
    return { status: 'UNEXPECTED', httpStatus: null, explanation: 'The answer is not what the sync reads, for example a login page.',
      nextAction: this.checkAddress() };
  }

  private checkAddress(): string {
    return this.provider === 'jira' ? 'Check the site URL of this connection' : 'Check the domain and the platform of this connection';
  }

  /** Classifies by HTTP status and network code only; provider text is never copied into a result. */
  private failed(step: ReadStep, error: unknown): Verdict {
    const httpStatus = statusOf(error);
    const classified = classifySyncError(error);
    const verdict = (status: DiagnosticStatus, explanation: string, nextAction: string | null): Verdict =>
      ({ status, httpStatus, explanation, nextAction });
    if (classified.category === 'RATE_LIMIT') {
      const { db, rateLimitPause: pause } = this.deps;
      if (pause) {
        applyRateLimit(pause, db, rateLimitedConnections(error, [this.connectionId]), classified.retryDelaySec ?? 60);
        this.halted = this.rateLimited(pause);
      } else this.halted = new Halt('The site answered with its rate limit, so it was not asked again.', CHECK_LATER);
      return verdict('TEMPORARY', 'The site answered with its rate limit (HTTP 429), so access was not checked.', AFTER_PAUSE);
    }
    if (httpStatus === 403 && hasCode(error, 'require_feature')) {
      return verdict('UNSUPPORTED', 'The plan of this account lacks the feature (HTTP 403).', null);
    }
    if (httpStatus === 403 && hasCode(error, 'account_suspended')) {
      return verdict('DENIED', 'The Freshworks account is suspended (HTTP 403).', 'Reactivate the account, then check again');
    }
    if (httpStatus === 401 && this.gateway) {
      return verdict('DENIED', 'Rejected (HTTP 401): the credentials are wrong, or the API token lacks the scope for this read.',
        'Check the email, the API token and its scopes');
    }
    if (httpStatus === 401) {
      return verdict('DENIED', 'The credentials were rejected (HTTP 401).',
        this.provider === 'jira' ? 'Check the email and API token of this connection; a scoped API token needs the option "Scoped API token / service account"'
          : 'Check the API key of this connection');
    }
    if (httpStatus === 403 && step.workspaceId) {
      return verdict('DENIED', `Access was refused (HTTP 403). The agent may have no role in workspace ${step.workspaceId}, or a role without this right.`, step.fix);
    }
    if (httpStatus === 403) {
      return verdict('DENIED', 'Access was refused (HTTP 403).', this.gateway ? `${step.fix}. Check the scopes of the API token too` : step.fix);
    }
    if (httpStatus === 404 && step.notFound) return verdict('DENIED', step.notFound, `Check the project key. ${step.fix}`);
    if (httpStatus !== null && [404, 405, 410, 501].includes(httpStatus)) {
      return verdict('UNSUPPORTED', `The site has no such operation (HTTP ${httpStatus}).`, this.checkAddress());
    }
    if (httpStatus !== null && (httpStatus >= 500 || httpStatus === 408)) {
      return verdict('TEMPORARY', `The provider answered with a temporary error (HTTP ${httpStatus}).`, CHECK_LATER);
    }
    if (httpStatus === null && gotNoAnswer(error)) {
      return verdict('TEMPORARY', 'The provider did not answer in time, or the network failed.', CHECK_LATER);
    }
    return verdict('UNEXPECTED', httpStatus === null ? 'The request failed with an unexpected error.' : `Unexpected answer (HTTP ${httpStatus}).`,
      this.checkAddress());
  }
}

/** Stops the run when the sign-in shows that no other request can succeed. */
function stopAfterSignIn(run: DiagnosticRun, auth: DiagnosticCheck, gateway: boolean): void {
  // The gateway also answers 401 for a scope the token lacks, so there the other reads still tell something.
  if (auth.httpStatus === 401 && !gateway) run.halted ??= new Halt('The credentials were rejected.', auth.nextAction);
  else if (auth.status === 'TEMPORARY') run.halted ??= new Halt('The site did not answer the sign-in, so nothing else was asked.', CHECK_LATER);
}

/** Jira's permissions for the writes of the sync: row id, permission key and its name in Jira. */
const JIRA_WRITES = [
  ['write.createIssues', 'CREATE_ISSUES', 'Create issues'],
  ['write.editIssues', 'EDIT_ISSUES', 'Edit issues'],
  ['write.assignIssues', 'ASSIGN_ISSUES', 'Assign issues'],
  ['write.transitions', 'TRANSITION_ISSUES', 'Transition issues'],
  ['write.comments', 'ADD_COMMENTS', 'Add comments'],
  ['write.attachments', 'CREATE_ATTACHMENTS', 'Create attachments'],
  ['write.links', 'LINK_ISSUES', 'Link issues']
] as const;

async function checkJira(run: DiagnosticRun, client: ReturnType<SyncEngine['jiraClientFor']>, gateway: boolean,
  projectKey: string | null, issueType: string | null): Promise<void> {
  const get = (path: string, params?: Record<string, unknown>) => run.send(() => client.diagnosticRead(path, params, run.signal));
  const inProject = projectKey ? ` in ${projectKey}` : '';
  const browse = `Give the account the Browse projects permission${projectKey ? inProject : ' in a project'}, then check again`;

  stopAfterSignIn(run, await run.read({ id: 'auth', title: 'Sign in', confirmed: 'Jira accepted the credentials.',
    fix: 'Give the account access to Jira on this site, then check again',
    ask: async () => entryWith('accountId', 'name', 'key')(await get('/rest/api/3/myself')) ? 'OK' : 'BAD' }), gateway);

  const path = `/rest/api/3/project/${encodeURIComponent(projectKey ?? '')}`;
  let issueTypes: Array<Record<string, unknown>> = [];
  let projectRead = false;
  if (projectKey) {
    projectRead = (await run.read({ id: 'project', title: `Read project ${projectKey}`, confirmed: 'The project can be read.',
      notFound: 'The project does not exist or the account may not browse it; Jira answers the same for both.',
      fix: browse,
      ask: async () => {
        const types = member(await get(path), 'issueTypes');
        if (!Array.isArray(types) || !types.every(item => entryWith('id')(item) && entryWith('name')(item))) return 'BAD';
        issueTypes = types;
        return 'OK';
      } })).status === 'CONFIRMED';
  } else {
    await run.read({ id: 'projects', title: 'Browse projects', confirmed: 'Projects can be listed.', fix: browse,
      ask: async () => {
        let list: unknown;
        try {
          list = member(await get('/rest/api/3/project/search', { startAt: 0, maxResults: 1 }), 'values');
        } catch (error) {
          if (!isAbsent(error)) throw error;
          list = await get('/rest/api/3/project');
        }
        return listAnswer(list, entryWith('key'));
      } });
  }

  const found = issueType ? issueTypes.find(item => String(item.name).toLowerCase() === issueType.toLowerCase()) : undefined;
  const noProject = !projectKey ? 'No project was given.' : projectRead ? null : `Project ${projectKey} could not be read.`;
  const giveProject = projectKey ? null : 'Give a project key or choose a rule, then check again';
  const missingType = 'The project has no issue type with this name';
  if (issueType) {
    const title = `Issue type ${issueType}`;
    if (noProject) run.skip('issueType', title, noProject, giveProject);
    else run.row('issueType', title, found
      ? { status: 'CONFIRMED', httpStatus: null, explanation: 'The project has this issue type.', nextAction: null }
      : { status: 'UNEXPECTED', httpStatus: null, explanation: `${missingType}.`, nextAction: `Choose an issue type of ${projectKey} in the rule` });
  }

  if (projectKey && !projectRead) run.skip('search', 'Search issues', noProject!);
  else {
    const jql = projectKey ? `project = ${JSON.stringify(projectKey)}` : 'updated >= -30d';
    await run.read({ id: 'search', title: 'Search issues', confirmed: 'Issues can be searched.', fix: browse,
      ask: async () => {
        let data: unknown;
        try {
          data = await run.send(() => client.diagnosticSearch(jql, run.signal));
        } catch (error) {
          if (!isAbsent(error)) throw error;
          data = await run.send(() => client.diagnosticSearch(jql, run.signal, true));
        }
        return listAnswer(member(data, 'issues'), entryWith('id', 'key'));
      } });
  }

  const projectStep = async (step: ReadStep) => {
    if (noProject) run.skip(step.id, step.title, noProject, giveProject);
    else await run.read(step);
  };
  await projectStep({ id: 'statuses', title: 'Workflow statuses', confirmed: 'The statuses of the project can be read.', fix: browse,
    ask: async () => listAnswer(await get(`${path}/statuses`), item => Array.isArray(member(item, 'statuses'))) });
  await run.read({ id: 'fields', title: 'Field catalogue', confirmed: 'The fields can be listed.',
    fix: 'Give the account access to Jira on this site, then check again',
    ask: async () => listAnswer(await get('/rest/api/3/field'), entryWith('id')) });
  await run.read({ id: 'priorities', title: 'Priorities', confirmed: 'The priorities can be listed.',
    fix: 'Give the account access to Jira on this site, then check again',
    ask: async () => listAnswer(await get('/rest/api/3/priority'), entryWith('name')) });

  if (issueType) {
    const title = `Create screen of ${issueType}`;
    if (noProject) run.skip('createScreen', title, noProject, giveProject);
    else if (!found) run.skip('createScreen', title, `${missingType}.`);
    else {
      const row = await run.read({ id: 'createScreen', title, confirmed: 'The create screen can be read.',
        fix: `Give the account the Create issues permission${inProject}, then check again`,
        ask: async () => {
          const data = await get(`/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey!)}/issuetypes/${encodeURIComponent(String(found.id))}`,
            { startAt: 0, maxResults: 1 });
          return listAnswer(member(data, 'fields') ?? member(data, 'values'), entryWith('fieldId', 'key'));
        } });
      if (row.status === 'UNCONFIRMED') row.explanation = 'No field was returned, usually because the account may not create issues of this type.';
    }
  }

  await projectStep({ id: 'assignableUsers', title: 'Assignable users', confirmed: 'Assignable users can be listed.',
    fix: `Give the account the Browse users and groups permission and access${inProject}, then check again`,
    // Jira cuts the page of users first and then drops those who cannot be assigned, so the page is the sync's own.
    empty: `None of the first ${ASSIGNABLE_USERS_PAGE} users Jira looked at can be assigned${inProject}, or the account may not see them.`,
    ask: async () => listAnswer(await get('/rest/api/3/user/assignable/search', { project: projectKey, maxResults: ASSIGNABLE_USERS_PAGE }), entryWith('accountId', 'name', 'key')) });

  let permissions: unknown;
  await projectStep({ id: 'permissions', title: 'Read own permissions', confirmed: 'Jira reports the permissions of the account.', fix: browse,
    ask: async () => {
      const data = member(await get('/rest/api/3/mypermissions', { projectKey, permissions: JIRA_WRITES.map(([, key]) => key).join(',') }), 'permissions');
      if (!isRecord(data)) return 'BAD';
      permissions = data;
      return 'OK';
    } });

  for (const [id, key, name] of JIRA_WRITES) {
    const has = member(member(permissions, key), 'havePermission');
    if (has === false) {
      run.write(id, name, 'DENIED', `Jira reports that the account lacks the ${name} permission in ${projectKey}.`,
        `Give the account the ${name} permission in ${projectKey}, then check again`);
    } else if (has !== true) {
      run.write(id, name, 'UNCONFIRMED', 'The permission of the account was not read.', giveProject);
    } else if (gateway) {
      run.write(id, name, 'UNCONFIRMED', `The account has the permission in ${projectKey}, but the scopes of the API token cannot be read.`,
        'Check the scopes of the API token');
    } else {
      run.write(id, name, 'CONFIRMED',
        `Jira reports the permission in ${projectKey}; nothing was written, and a workflow or an issue security level can still refuse one issue.`, null);
    }
  }
}

async function checkFresh(run: DiagnosticRun, client: ReturnType<SyncEngine['freshClientFor']>, desk: boolean, workspaceId: number | null): Promise<void> {
  const get = (path: string, params?: Record<string, unknown>) => run.send(() => client.diagnosticRead(path, params, run.signal));
  const scope = workspaceId ? { workspace_id: workspaceId } : {};
  const role = (what: string, workspace: number | null = null) =>
    `Give the agent of this API key a role${workspace ? ` in workspace ${workspace}` : ''} that may view ${what}, then check again`;

  stopAfterSignIn(run, await run.read({ id: 'auth', title: 'Sign in', confirmed: 'Freshworks accepted the API key.',
    fix: 'Give the agent of this API key a role that may use the API, then check again',
    ask: async () => {
      const data = await get('/api/v2/agents/me');
      return entryWith('id')(member(data, 'agent') ?? data) ? 'OK' : 'BAD';
    } }), false);

  let ticketId: number | null = null;
  await run.read({ id: 'tickets', title: 'List tickets', confirmed: 'Tickets can be listed.', fix: role('tickets', workspaceId), workspaceId,
    ask: async () => {
      // Without updated_since the listing shows recent tickets only.
      const list = listOf(await get('/api/v2/tickets', { page: 1, per_page: 1, updated_since: '1970-01-01T00:00:00Z', ...scope }), 'tickets');
      const answer = listAnswer(list, item => Number.isSafeInteger(member(item, 'id')) && Number(member(item, 'id')) > 0);
      if (answer === 'OK') ticketId = Number(member((list as unknown[])[0], 'id'));
      return answer;
    } });

  if (ticketId === null) run.skip('conversations', 'Read conversations', 'No ticket was listed, so there is no conversation to read.');
  else {
    await run.read({ id: 'conversations', title: 'Read conversations', confirmed: 'The conversations of a ticket can be read.', fix: role('tickets'),
      // A ticket without a reply or note has an empty list, which is an answer.
      ask: async () => listAnswer(listOf(await get(`/api/v2/tickets/${ticketId}/conversations`, { page: 1, per_page: 1 }), 'conversations'), isRecord) === 'BAD' ? 'BAD' : 'OK' });
  }

  await run.read({ id: 'ticketFilter', title: 'Filter tickets (historical migration)', confirmed: 'Tickets can be filtered.', fix: role('tickets', workspaceId), workspaceId,
    ask: async () => {
      const query = workspaceId ? `"(status:2) AND workspace_id:${workspaceId}"` : '"status:2"';
      const data = await get(desk ? '/api/v2/search/tickets' : '/api/v2/tickets/filter', { query, page: 1 });
      const total = member(data, 'total');
      return Array.isArray(member(data, desk ? 'results' : 'tickets')) && Number.isSafeInteger(total) && Number(total) >= 0 ? 'OK' : 'BAD';
    } });

  let olderPath = false;
  const fields = await run.read({ id: 'ticketFields', title: 'Ticket fields', confirmed: 'The ticket fields can be read.', fix: role('ticket fields', workspaceId), workspaceId,
    ask: async () => {
      const paths = desk ? ['/api/v2/ticket_fields', '/api/v2/ticket_form_fields'] : ['/api/v2/ticket_form_fields', '/api/v2/ticket_fields'];
      let data: unknown;
      try {
        data = await get(paths[0], scope);
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
        data = await get(paths[1], scope);
        olderPath = true;
      }
      return listAnswer(listOf(data, 'ticket_fields'), entryWith('name', 'id'));
    } });
  if (olderPath && fields.status === 'CONFIRMED') fields.explanation = 'The ticket fields can be read; the older path answered.';

  const catalogue = async (name: string, title: string, options: { absent?: boolean; workspace?: number | null } = {}) => {
    if (options.absent) {
      run.row(name, title, { status: 'UNSUPPORTED', httpStatus: null, explanation: `${desk ? 'Freshdesk' : 'Freshservice'} has no ${name}.`, nextAction: null });
      return;
    }
    await run.read({ id: name, title, confirmed: `The ${name} can be listed.`, fix: role(name, options.workspace), workspaceId: options.workspace,
      ask: async () => listAnswer(listOf(await get(`/api/v2/${name}`, { page: 1, per_page: 1, ...(options.workspace && { workspace_id: options.workspace }) }), name), entryWith('id')) });
  };
  await catalogue('agents', 'Agents');
  await catalogue('groups', 'Groups', { workspace: workspaceId });
  await catalogue('departments', 'Departments', { absent: desk });
  await catalogue('workspaces', 'Workspaces', { absent: desk });
  await catalogue('companies', 'Companies', { absent: !desk });

  const checkRole = 'Check the role of the agent in the Freshworks admin settings';
  run.write('write.tickets', 'Create and update tickets', 'UNCONFIRMED', NO_WRITE_READ, checkRole);
  run.write('write.notes', 'Add notes and files', 'UNCONFIRMED', NO_WRITE_READ, checkRole);
  if (desk) run.write('write.tasks', 'Ticket tasks', 'UNSUPPORTED', 'Freshdesk has no ticket tasks.', null);
  else run.write('write.tasks', 'Ticket tasks', 'UNCONFIRMED', NO_WRITE_READ, checkRole);
}

/** The connection; a ConnectionDiagnosticsError when there is none or it cannot be read (Project Pitfalls §25). */
function connectionFor(db: AppDatabase, connectionId: string): Connection {
  try {
    const connection = db.getConnection(connectionId);
    if (connection) return connection;
  } catch (error) {
    if (error instanceof ConnectionUnreadableError) throw new ConnectionDiagnosticsError(409, error.message);
    throw error;
  }
  throw new ConnectionDiagnosticsError(404, 'Connection not found');
}

/** The rule that scopes the checks; it must use this connection on the matching side. */
function ruleFor(db: AppDatabase, integrationId: string, connection: Connection): IntegrationRule {
  let rule: IntegrationRule | null;
  try {
    rule = db.getIntegration(integrationId);
  } catch (error) {
    // getIntegration's text is fixed and built from the id.
    throw new ConnectionDiagnosticsError(409, (error as Error).message);
  }
  if (!rule) throw new ConnectionDiagnosticsError(404, 'Integration not found');
  if ((connection.type === 'jira' ? rule.jiraConnectionId : rule.freshConnectionId) !== connection.id) {
    throw new ConnectionDiagnosticsError(400, `The rule does not use this ${connection.type === 'jira' ? 'Jira' : 'Freshworks'} connection`);
  }
  return rule;
}

/**
 * Checks what a connection can do with the reads the sync makes. Strictly read-only: no write to Jira or Freshworks, no
 * job, log or link; the one local effect is that of any HTTP 429, the pause of its site. A failed check is a row of the
 * answer; only a run that cannot start throws.
 */
export async function diagnoseConnection(deps: ConnectionDiagnosticsDeps, connectionId: string,
  input: ConnectionDiagnosticsInput): Promise<ConnectionDiagnostics> {
  const connection = connectionFor(deps.db, connectionId);
  const rule = input.integrationId ? ruleFor(deps.db, input.integrationId, connection) : null;
  if (connection.type === 'fresh' && input.projectKey !== undefined) {
    throw new ConnectionDiagnosticsError(400, 'projectKey applies to Jira connections only');
  }
  if (running.has(connectionId)) throw new ConnectionDiagnosticsError(409, 'Diagnostics of this connection are already running');

  const jira = connection.type === 'jira' ? connection.config as JiraConfig : null;
  const platform = jira ? null : (connection.config as FreshConfig).platform === 'freshdesk' ? 'freshdesk' : 'freshservice';
  const gateway = Boolean(jira?.cloudId);
  const projectKey = jira ? rule?.jiraProjectKey || input.projectKey || null : null;
  const issueType = jira ? rule?.jiraIssueType || null : null;
  const workspaceId = platform === 'freshservice' ? rule?.freshWorkspaceId || null : null;

  running.add(connectionId);
  try {
    const run = new DiagnosticRun(deps, connectionId, connection.type, gateway);
    // Resolving the client registers the site with the pause, so it is taken before the pause is read.
    if (jira) await checkJira(run, deps.syncEngine.jiraClientFor(connectionId, jira), gateway, projectKey, issueType);
    else await checkFresh(run, deps.syncEngine.freshClientFor(connectionId, connection.config as FreshConfig), platform === 'freshdesk', workspaceId);
    return {
      connectionId,
      connectionUpdatedAt: connection.updatedAt,
      provider: platform ?? 'jira',
      apiGateway: gateway,
      context: { integrationId: rule?.id ?? null, integrationName: rule?.name ?? null, projectKey, issueType, workspaceId },
      startedAt: new Date(run.startedAt).toISOString(),
      finishedAt: new Date(run.now()).toISOString(),
      requests: run.requests,
      pausedUntil: run.pausedUntil,
      checks: run.checks
    };
  } finally {
    running.delete(connectionId);
  }
}
