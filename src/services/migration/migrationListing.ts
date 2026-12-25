import type { FreshTicket, IntegrationRule } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { OVERLAP_MS } from '../polling/pollingService.js';

/** Same page cap as PollingService for Jira discovery. */
const MAX_JIRA_MIGRATION_PAGES = 10_000;
const JIRA_PAGE_SIZE = 100;
/** Freshdesk refuses page numbers above this one in its ticket listing. */
const MAX_FRESHDESK_PAGES = 300;
const FRESHDESK_PAGE_SIZE = 100;
const HISTORICAL_SINCE = '1970-01-01T00:00:00Z';
/** How long an updated ticket may still be listed at its old place, for the windows that end a Freshdesk listing. */
const LISTING_LAG_MS = 30_000;

/** The default Freshworks query of a rule: its department or company; the other routing fields have no listing parameter and are checked per ticket. */
export function defaultFreshFilter(integration: IntegrationRule): string {
  if (integration.freshDepartmentId) return `department_id:${integration.freshDepartmentId}`;
  return integration.freshCompanyId ? `company_id:${integration.freshCompanyId}` : '';
}

/** Checks a department or company scope on each ticket too: Freshservice accepts `department_id` in a query but does not document it. */
export function ticketsInMigrationScope(filter: string, tickets: FreshTicket[]): FreshTicket[] {
  const match = filter.trim().match(/^(department|company)_id:(\d+)$/);
  if (!match) return tickets;
  const key = `${match[1]}_id`;
  const scopeId = Number(match[2]);
  return tickets.filter(ticket => {
    if (!Object.hasOwn(ticket, key)) throw new Error(`Cannot verify migration ${match[1]} scope: ticket has no ${key}`);
    return Number(ticket[key]) === scopeId;
  });
}

/** Runs one provider call of a listing (with the migration's retry and rate-limit waits). */
type ListingCall = <T>(run: () => Promise<T>) => Promise<T>;

/**
 * The keys of every issue a JQL matches, page by page. Throws when Jira does not list the result to its end, so a caller
 * never takes a part of it for the whole.
 */
export async function* listJiraIssueKeys(client: JiraClient, jql: string, call: ListingCall): AsyncGenerator<string[]> {
  const seenTokens = new Set<string>();
  let nextPageToken: string | undefined;
  let startAt = 0;
  let expectedTotal: number | undefined;
  let listed = 0;
  const incomplete = () => new Error(`Jira search returned an incomplete result set (${listed} of ${expectedTotal})`);

  for (let page = 0; ; page++) {
    if (page >= MAX_JIRA_MIGRATION_PAGES) throw new Error('Jira migration page limit reached');
    const usedToken = nextPageToken;
    const batch = await call(() => client.searchIssues(jql, startAt, JIRA_PAGE_SIZE, ['updated'], usedToken, false));
    // Later token pages report their own size as the total, so the first page's total counts.
    if (Number.isFinite(batch.total) && (!usedToken || expectedTotal === undefined)) expectedTotal = batch.total;
    if (!batch.issues?.length) {
      if (batch.isLast === false) throw new Error('Jira search returned an empty non-final page');
      if (batch.isLast !== true && expectedTotal !== undefined && listed < expectedTotal) throw incomplete();
      return;
    }
    listed += batch.issues.length;
    yield batch.issues.map(issue => {
      if (typeof issue.key !== 'string' || !issue.key) throw new Error('Jira migration record is missing its key');
      return issue.key;
    });
    // `isLast` is trusted over the total, which is an estimate on Jira Cloud.
    if (batch.isLast) return;
    if (batch.nextPageToken) {
      if (seenTokens.has(batch.nextPageToken)) throw new Error('Jira migration pagination cursor did not advance');
      seenTokens.add(batch.nextPageToken);
      nextPageToken = batch.nextPageToken;
      continue;
    }
    startAt += batch.issues.length;
    if (batch.isLast === false && (batch.total === undefined || startAt >= batch.total)) {
      throw new Error('Jira search returned an incomplete result set (non-final page without nextPageToken)');
    }
    if (batch.total !== undefined && startAt >= batch.total) return;
    if (batch.total === undefined && batch.issues.length < JIRA_PAGE_SIZE) return;
  }
}

/** The ids of every ticket a Freshworks filter matches, page by page; an empty filter lists every ticket of the workspace. */
export function listFreshTicketIds(client: FreshClient, filter: string, options: { isFreshdesk: boolean; workspaceId?: number; now: () => number },
  call: ListingCall): AsyncGenerator<string[]> {
  const company = filter.trim().match(/^company_id:(\d+)$/)?.[1];
  return options.isFreshdesk && (!filter.trim() || company)
    ? freshdeskTicketsByUpdate(client, filter, company ? Number(company) : undefined, options.now, call)
    : freshTicketsByPage(client, filter, options.workspaceId, call);
}

const ticketIds = (tickets: FreshTicket[]): string[] => tickets.map(ticket => {
  const id = Number(ticket.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Freshworks migration record is missing its ID');
  return String(id);
});

async function* freshTicketsByPage(client: FreshClient, filter: string, workspaceId: number | undefined, call: ListingCall): AsyncGenerator<string[]> {
  let listed = 0; // tickets returned by the API, before local scope filtering
  for (let page = 1; ; page++) {
    const { tickets, total, pageSize } = await call(() => client.filterTickets(filter, page, workspaceId));
    listed += tickets?.length ?? 0;
    if (tickets?.length) yield ticketIds(ticketsInMigrationScope(filter, tickets));
    if (total !== undefined && listed >= total) return;
    if ((tickets?.length ?? 0) < (pageSize ?? 30)) {
      if (total !== undefined) throw new Error(`Freshworks filter returned an incomplete result set (${listed} of ${total})`);
      return;
    }
  }
}

/**
 * Every Freshdesk ticket (of one company), oldest update first. Page numbers end at 300 (30,000 tickets), so after a full
 * page the next request asks for the tickets updated since the last one it read, one second back, as polling does (Project
 * Pitfalls §8). A group that gives no progress (one update time, or the last minutes) is read by page numbers up to its
 * end and then back to page 1: an update or a deletion only moves the other tickets up, so on the way back none can slip
 * to a page that was already read. The tickets updated meanwhile are at the end of the listing; they are the next, much
 * shorter window, until one answer holds all that is left or the window gets no shorter and brings nothing new.
 *
 * Safe only because nothing is synced until the listing ends: a sync updates its ticket.
 */
async function* freshdeskTicketsByUpdate(client: FreshClient, filter: string, companyId: number | undefined, now: () => number, call: ListingCall): AsyncGenerator<string[]> {
  const startedAt = now();
  const listed = new Set<string>();
  let since = HISTORICAL_SINCE;
  let hadNew: boolean; // in this window, not counting tickets created since the start
  const read = async (page: number) => {
    const from = since;
    const tickets = await call(() => client.getUpdatedTickets(from, page, { orderBy: 'updated_at', perPage: FRESHDESK_PAGE_SIZE, companyId }));
    const inScope = ticketsInMigrationScope(filter, tickets);
    const ids = ticketIds(inScope);
    ids.forEach((id, index) => {
      if (!listed.has(id) && !(Date.parse(inScope[index].created_at ?? '') >= startedAt)) hadNew = true;
      listed.add(id);
    });
    return { ids, times: tickets.map(ticket => Date.parse(ticket.updated_at ?? '')) };
  };

  let tailPages = 0; // pages of the last window that reached the end of the listing; 0 before the first one
  for (;;) {
    hadNew = false;
    let newest = Date.parse(since);
    let end = NaN;
    let last = false;
    let page = 0;
    while (!last && !(end - 1000 > Date.parse(since))) {
      if (++page > MAX_FRESHDESK_PAGES) {
        throw new Error(`Freshdesk listing page limit reached: more than 30,000 tickets were updated at ${since}; narrow the migration with a created_at query`);
      }
      const { ids, times } = await read(page);
      yield ids;
      last = times.length < FRESHDESK_PAGE_SIZE;
      for (const at of times) if (at > newest) newest = at;
      if (last || tailPages) continue;
      // A ticket updated just now may be listed at its old place, so only settled ones show how far the listing is.
      const settledBefore = now() - OVERLAP_MS;
      const settled = times.filter(at => at < settledBefore);
      if (settled.some((at, index) => index > 0 && at < settled[index - 1])) throw new Error('Freshdesk did not list the tickets by update time');
      const lastTime = times[times.length - 1];
      if (lastTime < settledBefore) end = lastTime;
    }
    for (let back = page - 1; back > 0; back--) yield (await read(back)).ids;

    if (last) {
      if (page === 1) return;
      // Many tickets of one time, or updates faster than they can be read: the window does not get shorter.
      if (tailPages && page >= tailPages && !hadNew) return;
      tailPages = page;
      end = Math.max(newest - LISTING_LAG_MS, Date.parse(since) + 1000);
    }
    since = new Date(end - 1000).toISOString();
  }
}
