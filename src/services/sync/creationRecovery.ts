import type { FreshTicket, SyncLink } from '../../types/index.js';
import { AppDatabase } from '../../db/database.js';
import { FreshClient } from '../freshservice/freshClient.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';
import { compactResult } from './sideEffectRecovery.js';

type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

const creationSnapshots = new Map<string, unknown>();

function rememberCreationSnapshot(marker: string, snapshot: unknown): void {
  if (creationSnapshots.size >= 500) {
    const oldest = creationSnapshots.keys().next().value;
    if (oldest !== undefined) creationSnapshots.delete(oldest);
  }
  creationSnapshots.set(marker, structuredClone(snapshot));
}

/** A created or found record as a debug trace names it: its key, else its id (never the whole record). */
function recordRef(value: unknown): string {
  const ref = compactResult(value);
  return String(ref?.key ?? ref?.id ?? 'unknown');
}

/** The text the marker scan searches. */
function descriptionOf(ticket: FreshTicket): string {
  return String(ticket.description ?? ticket.description_text ?? '');
}

/** One listing page of the marker scan: how many tickets it held, how many were read one by one, and which matched. */
function traceScanPage(trace: TraceSession, page: number, tickets: FreshTicket[], read: number, matchIds: number[]): void {
  trace.debug(`Freshworks marker scan page ${page}: ${tickets.length} tickets, ${read} read for their description, matches [${matchIds.join(', ')}]`,
    { page, tickets: tickets.length, read, matches: matchIds, ids: tickets.slice(0, 100).map(ticket => ticket?.id) });
}

/**
 * Defer an unlinked target that belongs to an unresolved or not-yet-linked create. `allowedMarkers` are markers the
 * caller has proven belong to the pair being linked (a manual link of a resolved creation's own result).
 */
export function guardPendingCreationTarget(db: AppDatabase, sourceDirection: Direction, description: string, allowedMarkers: readonly string[] = []): void {
  const opposite: Direction = sourceDirection === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  for (const marker of description.match(/syncintent[a-f0-9]{32}/g) || []) {
    if (allowedMarkers.includes(marker)) continue;
    const intent = db.getCreationIntentByMarker(marker);
    if (intent?.direction === opposite) {
      throw new Error(`Unlinked target carries creation intent ${marker}; recover ${intent.direction} ${intent.sourceId} before syncing this target`);
    }
  }
}

/** A bounded marker scan stopped at its page or time limit before it could tell that no ticket has the marker. */
export class CreationScanIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CreationScanIncompleteError';
  }
}

/**
 * Bounded positive lookup. Empty, incomplete, or failed scans do not authorize another POST. `bounds` (an operator
 * request) stops the scan after `maxPages` listing pages or at `deadline` (epoch ms, checked before each provider call)
 * with a CreationScanIncompleteError, returns at its first match, and lists Freshdesk by creation time (a ticket deleted or moved to spam on a page
 * already read still shifts the next one up unseen); without bounds the scan allows 100 pages in the polling order.
 * On Freshservice it reads the workspace `workspaceId`, or the primary one without it. The descriptions come with the
 * listing; a ticket listed without one is read by itself, because it proves nothing about the marker. A scan without a
 * match ends with a check that the listing does not cut descriptions, which would hide the marker at their end. Without
 * bounds a match is the whole ticket, because the recovery keeps it as the created record; with bounds it can be the row.
 */
export async function findFreshCreationMarker(client: Pick<FreshClient, 'getUpdatedTickets' | 'getTicket'>, marker: string, createdAt: string,
  bounds?: { maxPages?: number; deadline?: number; now?: () => number }, workspaceId?: number): Promise<FreshTicket[]> {
  const timestamp = Date.parse(createdAt);
  if (!Number.isFinite(timestamp)) throw new Error('Invalid creation intent timestamp');
  const since = new Date(timestamp - 300_000).toISOString();
  const matches: FreshTicket[] = [];
  const seen = new Set<number>();
  const trace = currentTrace();
  let pages = 0;
  let listed = 0;
  /** Tickets judged by their listed description, with its length. */
  const judged: Array<{ id: number; length: number }> = [];
  /** The scan's one INFO summary at its return. */
  const summarize = (found: FreshTicket[]): FreshTicket[] => {
    if (trace) {
      const ids = found.map(ticket => ticket?.id);
      trace.info(`Freshworks marker scan for ${marker}: ${pages} pages, ${listed} tickets, matches [${ids.join(', ')}]`, { marker, pages, tickets: listed, matches: ids });
    }
    return found;
  };
  const checkDeadline = () => {
    if (bounds?.deadline !== undefined && (bounds.now ?? Date.now)() >= bounds.deadline) {
      throw new CreationScanIncompleteError('the Freshworks scan ran out of time');
    }
  };
  /**
   * The tickets whose marker the listing cut off (with bounds the first one). A listing that cuts descriptions cuts the
   * longest one, so the tickets are read by themselves, longest first, until one has no more text than its row: usually
   * the first.
   */
  const findCutOff = async (): Promise<FreshTicket[]> => {
    let read = 0;
    const found: FreshTicket[] = [];
    for (const row of judged.sort((a, b) => b.length - a.length)) {
      checkDeadline();
      read++;
      const ticket = await client.getTicket(row.id);
      if (descriptionOf(ticket).includes(marker)) found.push(ticket);
      if ((bounds && found.length > 0) || descriptionOf(ticket).length <= row.length) break;
    }
    trace?.debug(`Freshworks marker scan: ${read} tickets read to check that the listing gives whole descriptions, matches [${found.map(ticket => ticket.id).join(', ')}]`,
      { read, matches: found.map(ticket => ticket.id) });
    return found;
  };
  for (let page = 1; page <= (bounds?.maxPages ?? 100); page++) {
    checkDeadline();
    // A bounded (operator) scan lists Freshdesk by creation time, so a ticket updated meanwhile keeps its place and
    // cannot push an unread one onto a page already read; the default scan keeps the polling order.
    const tickets = await client.getUpdatedTickets(since, page, { ...(bounds ? { orderBy: 'created_at' as const } : {}), workspaceId, includeDescription: true });
    pages++;
    listed += tickets.length;
    let read = 0;
    const pageMatches: number[] = [];
    for (const candidate of tickets) {
      if (!Number.isSafeInteger(Number(candidate.id))) throw new Error('Invalid Freshworks ticket in creation scan');
      // Listings shift while tickets are updated during paging, so repeats are expected and harmless here.
      if (seen.has(Number(candidate.id))) continue;
      seen.add(Number(candidate.id));
      const described = candidate.description !== undefined;
      if (!described) { checkDeadline(); read++; }
      const ticket = described ? candidate : await client.getTicket(Number(candidate.id));
      if (descriptionOf(ticket).includes(marker)) {
        // One match already refuses an operator's reject: stop, so a later bound or provider error cannot discard it.
        pageMatches.push(Number(ticket.id));
        if (bounds) {
          if (trace) traceScanPage(trace, page, tickets, read, pageMatches);
          return summarize([ticket]);
        }
        matches.push(described ? await client.getTicket(Number(candidate.id)) : ticket);
      } else if (described) {
        judged.push({ id: Number(candidate.id), length: descriptionOf(candidate).length });
      }
    }
    if (trace) traceScanPage(trace, page, tickets, read, pageMatches);
    if (tickets.length < 30) return summarize(matches.length > 0 ? matches : await findCutOff());
  }
  if (bounds?.maxPages !== undefined) {
    throw new CreationScanIncompleteError(`more than ${bounds.maxPages} pages of Freshworks tickets changed since the creation attempt`);
  }
  throw new Error('Freshworks creation scan exceeded 100 pages');
}

/** Persist the decision to create before calling a provider; never repeat an uncertain POST. */
export async function createWithRecovery<T>(options: {
  db: AppDatabase;
  direction: Direction;
  sourceId: string;
  /** The connection the source record lives in (Jira for JIRA_TO_FRESH, Freshworks for FRESH_TO_JIRA). */
  sourceConnectionId: string;
  integrationId: string;
  create: (marker: string) => Promise<T>;
  find?: (marker: string) => Promise<T[]>;
  valid: (value: T) => boolean;
  initialSnapshot?: unknown;
  onRecovered?: (initialSnapshot?: any) => void;
}): Promise<T> {
  const { db, direction, sourceId, sourceConnectionId, integrationId } = options;
  const trace = currentTrace();
  let intent = db.getCreationIntent(direction, sourceId, sourceConnectionId);
  const intentData = (extra?: Record<string, unknown>) => ({ direction, sourceId, marker: intent?.marker, createdAt: intent?.createdAt, ...extra });
  if (intent && intent.integrationId !== integrationId) {
    trace?.info(`Creation intent of ${direction} ${sourceId} is reserved by rule ${intent.integrationId}: not created`, intentData());
    throw new Error(`Creation for ${direction} ${sourceId} is already reserved by integration ${intent.integrationId}; inspect intent ${intent.marker}`);
  }
  if (!intent || intent.rejected) {
    if (!intent) {
      intent = db.beginCreationIntent(direction, sourceId, integrationId, sourceConnectionId);
      trace?.info(`New creation intent ${intent.marker}: creating`, intentData());
    } else {
      db.setCreationIntentRejected(direction, sourceId, false, sourceConnectionId);
      trace?.info(`Re-using rejected creation intent ${intent.marker} (created ${intent.createdAt}): creating again`, intentData());
    }
    if (options.initialSnapshot !== undefined) {
      rememberCreationSnapshot(intent.marker, options.initialSnapshot);
      (db as any).setCreationIntentSnapshot?.(direction, sourceId, sourceConnectionId, options.initialSnapshot);
    }
    let result: T;
    try { result = await options.create(intent.marker); }
    catch (err: any) {
      const status = err?.response?.status ?? err?.status;
      if ([400, 401, 403, 404, 405, 413, 422, 429].includes(status)) {
        db.setCreationIntentRejected(direction, sourceId, true, sourceConnectionId);
        trace?.info(`Create answered HTTP ${status}: intent ${intent.marker} marked rejected, a later run may create again`, intentData({ status }));
      } else {
        trace?.info(`Create failed without a definite answer (${status ?? err?.code ?? err?.name ?? 'error'}): intent ${intent.marker} stays open, the next run searches for its marker`,
          intentData({ status, code: err?.code, error: err?.message }));
      }
      throw err;
    }
    if (!options.valid(result)) {
      trace?.info(`Create returned an invalid response (${recordRef(result)}): intent ${intent.marker} stays open, reconcile it before retrying`, intentData({ result: compactResult(result) }));
      throw new Error(`Invalid create response for ${direction} ${sourceId}; reconcile marker ${intent.marker} before retrying`);
    }
    db.setCreationIntentResult(direction, sourceId, result, sourceConnectionId);
    trace?.debug(`Create result stored in intent ${intent.marker}`, intentData({ result: compactResult(result) }));
    return result;
  }
  const savedSnapshot = (intent as any).sourceSnapshot ?? creationSnapshots.get(intent.marker);
  if (intent.remoteResult !== undefined) {
    if (!options.valid(intent.remoteResult)) throw new Error(`Invalid stored creation result for ${direction} ${sourceId}; inspect marker ${intent.marker}`);
    trace?.info(`Creation already succeeded in an earlier attempt: re-using the stored result ${recordRef(intent.remoteResult)}`, intentData({ result: compactResult(intent.remoteResult) }));
    options.onRecovered?.(savedSnapshot !== undefined ? structuredClone(savedSnapshot) : undefined);
    return intent.remoteResult as T;
  }
  let matches: T[] | undefined;
  if (options.find) {
    try { matches = await options.find(intent.marker); }
    catch (err: any) {
      trace?.info(`Marker search for ${intent.marker} failed: ${err?.message}`, intentData());
      throw new Error(`Creation lookup failed for ${direction} ${sourceId}, marker ${intent.marker}: ${err.message}`);
    }
    if (trace) {
      const refs = matches.map(recordRef);
      trace.info(`Marker search for ${intent.marker} found ${matches.length} records [${refs.join(', ')}]`, intentData({ matches: refs }));
    }
    if (matches.length === 1 && options.valid(matches[0])) {
      db.setCreationIntentResult(direction, sourceId, matches[0], sourceConnectionId);
      trace?.info(`Recovered the record created by an earlier attempt: ${recordRef(matches[0])}`, intentData({ result: compactResult(matches[0]) }));
      options.onRecovered?.(savedSnapshot !== undefined ? structuredClone(savedSnapshot) : undefined);
      return matches[0];
    }
  }
  trace?.info(`Creation outcome unknown for intent ${intent.marker}: ${matches ? `${matches.length} matches` : 'no marker search available'}`,
    intentData({ matches: matches?.map(recordRef) }));
  throw new Error(`Creation outcome unknown for ${direction} ${sourceId}; inspect provider for marker ${intent.marker} and reconcile before retrying. Search indexing can be delayed.`);
}

export const CREATION_RECOVERY_REVIEW_MESSAGE = 'Creation recovery requires operator review because the original creation snapshot is unavailable. Inspect both records, then POST /api/sync/manual with the selected source and resumeCreationRecovery set to true. A resume from Jira copies the status, priority, assignee and mapped fields of the new Jira issue to the ticket.';

/** Whether a pair's recovered creation waits for operator review; only reads, unlike {@link needsCreationRecoveryReview}. */
export function awaitsCreationRecoveryReview(db: AppDatabase, link: SyncLink, freshConnectionId: string): boolean {
  if (link.metadata?.creationRecoveryNeedsReview) return true;
  const direction = link.metadata?.pendingCreationRecovery;
  if (direction !== 'FRESH_TO_JIRA') return false;
  const intent = db.getCreationIntent(direction, String(link.freshTicketId), link.freshConnectionId || freshConnectionId);
  return !(intent && (intent.sourceSnapshot !== undefined || creationSnapshots.has(intent.marker)));
}

/** Persist quarantine for recovered legacy creations whose original write is unknowable. */
export function needsCreationRecoveryReview(db: AppDatabase, link: SyncLink, freshConnectionId: string): boolean {
  if (link.metadata?.creationRecoveryNeedsReview) return true;
  if (!awaitsCreationRecoveryReview(db, link, freshConnectionId)) return false;
  const intent = db.getCreationIntent('FRESH_TO_JIRA', String(link.freshTicketId), link.freshConnectionId || freshConnectionId);
  currentTrace()?.warn(`Creation recovery of link ${link.id} needs operator review: the creation snapshot of intent ${intent?.marker ?? 'none'} is unavailable`,
    { linkId: link.id, marker: intent?.marker, freshTicketId: link.freshTicketId });
  link.metadata = { ...link.metadata, creationRecoveryNeedsReview: true, jiraSnapshot: undefined, freshSnapshot: undefined };
  link.jiraChecksum = undefined;
  link.freshChecksum = undefined;
  db.saveSyncLink(link);
  return true;
}
