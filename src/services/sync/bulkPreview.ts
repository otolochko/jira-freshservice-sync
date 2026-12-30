/**
 * The read-only bulk preview of a rule (JFSHD-157): which records, and what a sync would do to each. The server keeps no
 * job state: the dashboard asks for the records once and previews them in small batches. No database write, lock, log,
 * trace or remote write; a provider's rate limit ends a batch and pauses its site (Project Pitfalls §20).
 */
import type { AppDatabase } from '../../db/database.js';
import type {
  BulkPreviewRecords, BulkPreviewResponse, BulkPreviewRow, FreshConfig, IntegrationRule, JiraIssueFields, RulePreviewResult
} from '../../types/index.js';
import { defaultFreshFilter, ticketsInMigrationScope } from '../migration/migrationListing.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../queue/rateLimitPause.js';
import { findPreferredFieldMapping, mappedJiraUsers } from './fieldMappers.js';
import { closesFreshTicket } from './freshResolveFields.js';
import { clearedFreshFields, sentFreshCodes, unknownAfterCreation } from './freshWriteAnswer.js';
import type { IntegrationClients } from './handlerContext.js';
import { jiraTransitionOptions, transitionSetup } from './jiraTransitions.js';
import { isLabelTagMapping } from './labelTagMerge.js';
import { firstFieldChange, freshTargetSnapshot, jiraTargetSnapshot } from './linkSnapshots.js';
import { freshStandardMapping, previewRule, type PreviewRecords } from './rulePreview.js';
import { looksUpAgentByEmail } from './userMapping.js';

/** Pages one listing asks for at most: the limit needs few, the rest are for empty Jira pages that are not the last and for tickets outside the scope. */
const LISTING_PAGES = 10;

/** A longer value of a row is cut to this many characters and ends in '…'. */
export const BULK_VALUE_MAX = 500;

type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
type Stopped = NonNullable<BulkPreviewResponse['stopped']>;

export interface BulkPreviewDeps {
  db: AppDatabase;
  rateLimitPause?: RateLimitPause;
}

export interface BulkRecordsRequest {
  direction: Direction;
  /** The rule's synced pairs, or a search on the source side. */
  source: 'LINKED' | 'QUERY';
  /** JQL or a Freshworks filter; without it the rule's own scope. */
  query?: string;
  limit: number;
}

/** A site's rate limit refuses the record listing; `pausedUntil` says when to ask again. */
export class PreviewPausedError extends Error {
  constructor(readonly stopped: Stopped) {
    super(stopped.reason);
  }
}

function stoppedUntil(sites: string[], until: number): Stopped {
  const pausedUntil = new Date(until).toISOString();
  const subject = sites.length > 1 ? `${sites.join(' and ')} sites are` : `${sites[0]} site is`;
  return { reason: `The ${subject} rate limited until ${pausedUntil}; try again after that`, pausedUntil };
}

export const siteName = (clients: IntegrationClients, connectionId: string): string => connectionId === clients.jiraConnectionId ? 'Jira' : 'Freshworks';

/** The pause of the first of `connectionIds` whose site is paused, or null. */
export function pausedSite(deps: BulkPreviewDeps, clients: IntegrationClients, connectionIds: string[]): Stopped | null {
  const pause = deps.rateLimitPause;
  const paused = pause && connectionIds.find(id => pause.remainingMs(id) > 0);
  return paused ? stoppedUntil([siteName(clients, paused)], pause.until(paused)) : null;
}

/** Pauses the site a rate limit came from, as the sync does, and says until when; null for any other error. */
export function rateLimitStop(deps: BulkPreviewDeps, clients: IntegrationClients, connectionIds: string[], error: unknown): Stopped | null {
  const classified = classifySyncError(error);
  if (classified.category !== 'RATE_LIMIT') return null;
  const limited = rateLimitedConnections(error, connectionIds);
  const seconds = classified.retryDelaySec ?? 60;
  const until = deps.rateLimitPause ? applyRateLimit(deps.rateLimitPause, deps.db, limited, seconds) : Date.now() + seconds * 1000;
  return stoppedUntil(limited.map(id => siteName(clients, id)), until);
}

async function listJiraRecords(clients: IntegrationClients, integration: IntegrationRule, query: string | undefined, limit: number): Promise<BulkPreviewRecords> {
  const jql = query || `project = ${JSON.stringify(integration.jiraProjectKey)} AND issuetype = ${JSON.stringify(integration.jiraIssueType)} ORDER BY created DESC`;
  const found = new Map<string, { id: string; title?: string }>();
  let total: number | null = null;
  let ended = false;
  let token: string | undefined;
  let startAt = 0;
  for (let pages = 0; !ended && found.size < limit && pages < LISTING_PAGES; pages++) {
    const page = await clients.jiraClient.searchIssues(jql, startAt, 100, ['summary'], token);
    // When Jira's count fails, the client gives the size of the page as the total: true only for a listing of one page.
    if (pages === 0) total = page.isLast || page.total > page.issues.length ? page.total : null;
    for (const issue of page.issues) found.set(issue.key, { id: issue.key, title: issue.fields?.summary });
    // Only Jira says which page is the last: an empty one need not be (Project Pitfalls §8).
    ended = page.isLast === true;
    token = page.nextPageToken;
    startAt += page.issues.length;
  }
  return { records: [...found.values()].slice(0, limit), total, complete: ended && found.size <= limit };
}

async function listFreshRecords(clients: IntegrationClients, integration: IntegrationRule, query: string | undefined, limit: number): Promise<BulkPreviewRecords> {
  const filter = query || defaultFreshFilter(integration);
  const read = new Set<number>();
  const found = new Map<string, { id: string; title?: string }>();
  let total: number | null = null;
  let ended = false;
  let outside = false; // a ticket of another department or company: the endpoint's total counts such ones too
  for (let page = 1; !ended && found.size < limit && page <= LISTING_PAGES; page++) {
    const listing = await clients.freshClient.filterTickets(filter, page, integration.freshWorkspaceId, true);
    const known = read.size;
    for (const ticket of listing.tickets) read.add(ticket.id);
    const inScope = ticketsInMigrationScope(filter, listing.tickets);
    outside ||= inScope.length < listing.tickets.length;
    for (const ticket of inScope) found.set(String(ticket.id), { id: String(ticket.id), title: ticket.subject });
    total = listing.total ?? total;
    ended = total === null ? listing.tickets.length < listing.pageSize : read.size >= total;
    if (read.size === known) break;
  }
  // Without the endpoint's total, only a listing that ended says how many there are.
  if (outside || total === null) total = ended ? found.size : null;
  return { records: [...found.values()].slice(0, limit), total, complete: ended && found.size <= limit };
}

/**
 * The records a bulk preview runs on, at most `limit`, each once: the rule's synced pairs from the database (newest
 * first, no provider request) or a search on the source side. Throws PreviewPausedError while that site is rate limited.
 */
export async function listPreviewRecords(deps: BulkPreviewDeps, clients: IntegrationClients, integration: IntegrationRule,
  request: BulkRecordsRequest): Promise<BulkPreviewRecords> {
  const toFresh = request.direction === 'JIRA_TO_FRESH';
  if (request.source === 'LINKED') {
    const { links, total } = deps.db.listNewestSyncLinks(integration.id, clients.jiraConnectionId, clients.freshConnectionId, request.limit);
    return { records: links.map(link => ({ id: toFresh ? link.jiraIssueKey : String(link.freshTicketId) })), total, complete: total <= links.length };
  }
  const connectionIds = [toFresh ? clients.jiraConnectionId : clients.freshConnectionId];
  const paused = pausedSite(deps, clients, connectionIds);
  if (paused) throw new PreviewPausedError(paused);
  try {
    return await (toFresh ? listJiraRecords : listFreshRecords)(clients, integration, request.query, request.limit);
  } catch (error) {
    const stopped = rateLimitStop(deps, clients, connectionIds, error);
    if (stopped) throw new PreviewPausedError(stopped);
    throw error;
  }
}

/** What the estimate of a sync needs beyond the preview result. */
export interface SyncRequestFacts extends PreviewRecords {
  freshPlatform?: FreshConfig['platform'];
}

/** One entry per request, named by its origin. */
export interface SyncRequests {
  jira: string[];
  fresh: string[];
}

/** True when a polling run under LAST_WINS writes no field: the handlers' own comparison of the target with its baseline. */
function lastWinsKeepsTarget(rule: IntegrationRule, toFresh: boolean, { link, issue, ticket }: SyncRequestFacts): boolean {
  if (!link || !issue || !ticket) return false;
  const jiraTime = Date.parse(issue.fields?.updated || '');
  const freshTime = Date.parse(ticket.updated_at || '');
  if (!Number.isFinite(jiraTime) || !Number.isFinite(freshTime)) return true;
  if (toFresh ? freshTime <= jiraTime : jiraTime <= freshTime) return false;
  return toFresh
    ? firstFieldChange(link.metadata?.freshSnapshot, freshTargetSnapshot(ticket, rule)) !== undefined
    : firstFieldChange(link.metadata?.jiraSnapshot, jiraTargetSnapshot(issue, rule, link.metadata?.jiraSnapshot)) !== undefined;
}

/** The Freshworks agent lookups of the mapping: the assignee and each user of a mapped field that no user mapping names. */
function agentLookups(rule: IntegrationRule, fields: JiraIssueFields): number {
  const users = [...mappedJiraUsers(rule, fields).values()];
  if (fields.assignee && !freshStandardMapping(rule, 'responder_id')) users.push(fields.assignee);
  return users.filter(user => looksUpAgentByEmail(user, rule)).length;
}

/**
 * A move into `status`, as transitionJiraIssue makes it: a list and a transition, after an issue read when the rule
 * configures fields or a path. A status the issue already has costs the reads only. True when the issue moves.
 */
function addTransition(jira: string[], rule: IntegrationRule, status: string, changes: boolean): boolean {
  if (transitionSetup(status, jiraTransitionOptions(rule, 0)).configured) {
    jira.push('transition: issue read');
    if (changes) jira.push('transition list', 'transition');
  } else {
    jira.push('transition list', changes ? 'transition' : 'transition: issue read');
  }
  return changes;
}

function addLinkArtifacts({ jira, fresh }: SyncRequests, rule: IntegrationRule): void {
  if (rule.issueLinking?.syncRemoteLinks) jira.push('remote link');
  if (rule.issueLinking?.freshCustomFieldForJiraLink) fresh.push('Jira link field');
  if (rule.pairingCommentEnabled !== false) {
    jira.push('pairing comment');
    fresh.push('pairing note');
  }
}

function addTicketCreate(requests: SyncRequests, rule: IntegrationRule, result: RulePreviewResult): void {
  requests.fresh.push('create ticket');
  const { written, read } = unknownAfterCreation(rule, sentFreshCodes(sentFields(result)));
  if (written.length || read.length) requests.fresh.push('read back after create');
  if (rule.jiraCustomFieldForTicketId) requests.jira.push('ticket id field');
  addLinkArtifacts(requests, rule);
  requests.fresh.push('marker cleanup: read', 'marker cleanup: write');
}

function addIssueCreate(requests: SyncRequests, rule: IntegrationRule, result: RulePreviewResult): void {
  const { jira, fresh } = requests;
  jira.push('create issue', 'read back after create');
  if (rule.freshCustomFieldForIssueKey) fresh.push('issue key field');
  addLinkArtifacts(requests, rule);
  const status = result.fields.find(field => field.field === 'status')?.proposed;
  if (status !== undefined) {
    addTransition(jira, rule, String(status), true);
    jira.push('read back after transition');
  }
  jira.push('marker cleanup: read', 'marker cleanup: write');
}

/** The fields the sync writes on the target: without the rows of the source record and of the comment copies. */
const targetRows = (result: RulePreviewResult) => result.fields.filter(field => !field.onSource && field.field !== 'comment header');
const sentFields = (result: RulePreviewResult) => Object.fromEntries(targetRows(result).map(field => [field.field, field.proposed]));

function addTicketUpdate({ jira, fresh }: SyncRequests, rule: IntegrationRule, result: RulePreviewResult, facts: SyncRequestFacts, targetRead: boolean): void {
  const rows = new Map(targetRows(result).map(field => [field.field, field]));
  const tagsMapping = freshStandardMapping(rule, 'tags');
  const mergesTags = rows.has('tags') && tagsMapping !== undefined && isLabelTagMapping(tagsMapping);
  const checksType = rows.has('type') && facts.freshPlatform === 'freshservice';
  let needsTarget = mergesTags || checksType || rows.has('description');
  // What the handler holds back: an unchanged description, tags the merge leaves alone and Freshservice's own type.
  if (rows.get('description')?.changes === false) rows.delete('description');
  if (mergesTags && rows.get('tags')?.changes === false) rows.delete('tags');
  if (checksType) rows.delete('type');

  const keyField = rule.freshCustomFieldForIssueKey;
  const readsKey = Boolean(keyField) && !facts.freshFields?.includes(keyField!);
  const writes = rows.size > 0;
  const status = rows.get('status')?.proposed;
  const resolves = Boolean(rule.freshResolveFields?.length) || rule.freshBypassMandatoryOnResolve === true;
  needsTarget ||= readsKey || (resolves && writes && (status === undefined || (Boolean(rule.freshResolveFields?.length) && closesFreshTicket({ status }))));

  if (needsTarget && !targetRead) fresh.push('target read');
  // An error of the payload stops the run after this read.
  if (result.errors.length > 0) return;
  if (writes) fresh.push('update ticket');
  if (clearedFreshFields(sentFields(result)).length) fresh.push('read back after update');
  const idField = rule.jiraCustomFieldForTicketId;
  if (idField && !facts.issue?.fields?.[idField]) jira.push('ticket id field');
}

function addIssueUpdate({ jira, fresh }: SyncRequests, rule: IntegrationRule, result: RulePreviewResult, facts: SyncRequestFacts, targetRead: boolean): void {
  const rows = targetRows(result);
  const mapped = facts.jiraFields ?? [];
  const labelsMapping = findPreferredFieldMapping(rule.fieldMappings, 'FRESH_TO_JIRA', false, m => m.jiraField.replace(/^fields\./, '') === 'labels');
  const mergesLabels = mapped.includes('labels') && labelsMapping !== undefined && isLabelTagMapping(labelsMapping);
  const idField = rule.jiraCustomFieldForTicketId;
  const readsId = Boolean(idField) && !mapped.includes(idField!);
  const addsId = readsId && !facts.issue?.fields?.[idField!];

  if (!targetRead && (mergesLabels || readsId || rows.some(row => row.field === 'description'))) jira.push('target read');
  // One read per issue: it shapes the custom values and validates the write.
  if (addsId || mapped.length > 0 || rows.some(row => ['summary', 'priority', 'assignee'].includes(row.field))) jira.push('edit screen metadata');
  const writes = rows.some(row => row.field !== 'status' &&
    (row.changes || (row.field !== 'description' && !(row.field === 'labels' && mergesLabels))));
  if (writes) jira.push('update issue', 'read back after update');
  const status = rows.find(row => row.field === 'status');
  if (status && addTransition(jira, rule, String(status.proposed), status.changes)) jira.push('read back after transition');
  const keyField = rule.freshCustomFieldForIssueKey;
  if (keyField && !facts.ticket?.custom_fields?.[keyField]) fresh.push('issue key field');
}

/**
 * The HTTP requests a full sync of one record sends for its fields and link artifacts, as a polling run makes them for
 * the case the preview describes (every mapped field, no stored field baseline needed), one entry per request.
 *
 * Not counted: comments, attachments, inline images and sub-tasks (the preview does not read them); metadata that the
 * clients cache and all records of a rule share (ticket field definitions, date fields, the Jira create screen); retries
 * and further pages; what only a run learns from the workflow: the further hops of a transition path, a status without a
 * transition into it, and a transition into the status the issue already has, which a run makes; unfinished steps of an
 * earlier run other than the marker cleanup. The edit screen of an issue is cached per issue only, so it is counted.
 */
export function estimateSyncRequests(stored: IntegrationRule, result: RulePreviewResult, facts: SyncRequestFacts): SyncRequests {
  // Field mappings whose condition the record does not meet cost nothing.
  const rule = facts.rule ?? stored;
  const requests: SyncRequests = { jira: [], fresh: [] };
  const toFresh = result.direction === 'JIRA_TO_FRESH';
  const [source, target] = toFresh ? [requests.jira, requests.fresh] : [requests.fresh, requests.jira];
  source.push('source read');
  if (facts.jqlEvaluated) requests.jira.push('JQL filter: issue read', 'JQL filter: match');
  if (result.action === 'SKIP') return requests;

  const marker = facts.link?.metadata?.pendingMarkerCleanup;
  if (marker) (marker.target === 'FRESH' ? requests.fresh : requests.jira).push('marker cleanup: read', 'marker cleanup: write');
  // Whether a polling run writes no field, because the conflict policy keeps the linked target.
  let held = Boolean(facts.link) && rule.conflictResolution === (toFresh ? 'FRESH_WINS' : 'JIRA_WINS');
  const targetRead = Boolean(facts.link) && rule.conflictResolution === 'LAST_WINS';
  if (targetRead) {
    target.push('target read (LAST_WINS)');
    held = lastWinsKeepsTarget(rule, toFresh, facts);
  }
  if (toFresh && facts.issue?.fields) {
    for (let i = agentLookups(rule, facts.issue.fields); i > 0; i--) requests.fresh.push('agent lookup by e-mail');
  }
  // A mapping or payload error stops the run before it writes; an update can have read the ticket by then.
  if (held || (result.errors.length > 0 && !(toFresh && result.action === 'UPDATE' && result.fields.length > 0))) return requests;

  if (result.action === 'CREATE') {
    if (toFresh) addTicketCreate(requests, rule, result);
    else addIssueCreate(requests, rule, result);
  } else if (toFresh) addTicketUpdate(requests, rule, result, facts, targetRead);
  else addIssueUpdate(requests, rule, result, facts, targetRead);
  return requests;
}

async function previewRow(deps: BulkPreviewDeps, clients: IntegrationClients, integration: IntegrationRule, direction: Direction, id: string,
  freshPlatform: FreshConfig['platform'] | undefined): Promise<BulkPreviewRow> {
  const records: PreviewRecords = {};
  const result = await previewRule(deps.db, clients, integration, direction === 'JIRA_TO_FRESH' ? { jiraKey: id } : { freshTicketId: id },
    { commentHeader: false, records, throwRateLimits: true });
  let valuesShortened = false;
  const text = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    const full = typeof value === 'string' ? value : JSON.stringify(value);
    if (full.length <= BULK_VALUE_MAX) return full;
    valuesShortened = true;
    return `${full.slice(0, BULK_VALUE_MAX)}…`;
  };
  const changes = result.fields.filter(field => field.changes).map(field => ({
    field: field.field, ...(field.current !== undefined && { current: text(field.current) }), proposed: text(field.proposed)
  }));
  const requests = estimateSyncRequests(integration, result, { ...records, freshPlatform });
  return {
    id, title: result.source.title,
    action: result.action === 'UPDATE' && changes.length === 0 && result.errors.length === 0 ? 'NO_CHANGE' : result.action,
    target: result.target?.id ?? null, changes, valuesShortened, conflict: result.conflict,
    missingMappings: result.missingMappings, reasons: result.reasons, errors: result.errors,
    requests: { jira: requests.jira.length, fresh: requests.fresh.length }
  };
}

function errorRow(direction: Direction, id: string, error: unknown): BulkPreviewRow {
  const notFound = (error as { response?: { status?: number } })?.response?.status === 404;
  const message = !notFound ? classifySyncError(error).sanitizedMessage
    : direction === 'JIRA_TO_FRESH' ? `Jira issue ${id} not found` : `Freshworks ticket ${id} not found`;
  return {
    id, title: '', action: 'ERROR', target: null, changes: [], valuesShortened: false, conflict: null,
    missingMappings: [], reasons: [], errors: [message], requests: { jira: 0, fresh: 0 }
  };
}

/**
 * Previews the records one after another. One record's error is its row. A rate limit, met now or already pausing one
 * of the two sites, ends the batch: `stopped` says until when, and the record that met it has no row.
 */
export async function previewRecords(deps: BulkPreviewDeps, clients: IntegrationClients, integration: IntegrationRule, direction: Direction,
  ids: string[]): Promise<BulkPreviewResponse> {
  const connectionIds = [clients.jiraConnectionId, clients.freshConnectionId];
  const freshPlatform = deps.db.getFreshConnectionConfig(clients.freshConnectionId)?.platform;
  const rows: BulkPreviewRow[] = [];
  for (const id of ids) {
    const paused = pausedSite(deps, clients, connectionIds);
    if (paused) return { rows, stopped: paused };
    try {
      rows.push(await previewRow(deps, clients, integration, direction, id, freshPlatform));
    } catch (error) {
      const stopped = rateLimitStop(deps, clients, connectionIds, error);
      if (stopped) return { rows, stopped };
      rows.push(errorRow(direction, id, error));
    }
  }
  return { rows, stopped: null };
}
