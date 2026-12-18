import type { FreshTicket, SyncLink } from '../../types/index.js';
import { AppDatabase } from '../../db/database.js';
import { FreshClient } from '../freshservice/freshClient.js';

type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

const creationSnapshots = new Map<string, unknown>();

function rememberCreationSnapshot(marker: string, snapshot: unknown): void {
  if (creationSnapshots.size >= 500) {
    const oldest = creationSnapshots.keys().next().value;
    if (oldest !== undefined) creationSnapshots.delete(oldest);
  }
  creationSnapshots.set(marker, structuredClone(snapshot));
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
 * On Freshservice it reads the workspace `workspaceId`, or the primary one without it.
 */
export async function findFreshCreationMarker(client: Pick<FreshClient, 'getUpdatedTickets' | 'getTicket'>, marker: string, createdAt: string,
  bounds?: { maxPages?: number; deadline?: number; now?: () => number }, workspaceId?: number): Promise<FreshTicket[]> {
  const timestamp = Date.parse(createdAt);
  if (!Number.isFinite(timestamp)) throw new Error('Invalid creation intent timestamp');
  const since = new Date(timestamp - 300_000).toISOString();
  const matches: FreshTicket[] = [];
  const seen = new Set<number>();
  const checkDeadline = () => {
    if (bounds?.deadline !== undefined && (bounds.now ?? Date.now)() >= bounds.deadline) {
      throw new CreationScanIncompleteError('the Freshworks scan ran out of time');
    }
  };
  for (let page = 1; page <= (bounds?.maxPages ?? 100); page++) {
    checkDeadline();
    // A bounded (operator) scan lists Freshdesk by creation time, so a ticket updated meanwhile keeps its place and
    // cannot push an unread one onto a page already read; the default scan keeps the polling order.
    const tickets = await client.getUpdatedTickets(since, page, { ...(bounds ? { orderBy: 'created_at' as const } : {}), workspaceId });
    for (const candidate of tickets) {
      if (!Number.isSafeInteger(Number(candidate.id))) throw new Error('Invalid Freshworks ticket in creation scan');
      // Listings shift while tickets are updated during paging, so repeats are expected and harmless here.
      if (seen.has(Number(candidate.id))) continue;
      seen.add(Number(candidate.id));
      if (candidate.description === undefined) checkDeadline();
      const ticket = candidate.description === undefined ? await client.getTicket(Number(candidate.id)) : candidate;
      if (String(ticket.description ?? ticket.description_text ?? '').includes(marker)) {
        // One match already refuses an operator's reject: stop, so a later bound or provider error cannot discard it.
        if (bounds) return [ticket];
        matches.push(ticket);
      }
    }
    if (tickets.length < 30) return matches;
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
  let intent = db.getCreationIntent(direction, sourceId, sourceConnectionId);
  if (intent && intent.integrationId !== integrationId) {
    throw new Error(`Creation for ${direction} ${sourceId} is already reserved by integration ${intent.integrationId}; inspect intent ${intent.marker}`);
  }
  if (!intent || intent.rejected) {
    if (!intent) intent = db.beginCreationIntent(direction, sourceId, integrationId, sourceConnectionId);
    else db.setCreationIntentRejected(direction, sourceId, false, sourceConnectionId);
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
      }
      throw err;
    }
    if (!options.valid(result)) throw new Error(`Invalid create response for ${direction} ${sourceId}; reconcile marker ${intent.marker} before retrying`);
    db.setCreationIntentResult(direction, sourceId, result, sourceConnectionId);
    return result;
  }
  const savedSnapshot = (intent as any).sourceSnapshot ?? creationSnapshots.get(intent.marker);
  if (intent.remoteResult !== undefined) {
    if (!options.valid(intent.remoteResult)) throw new Error(`Invalid stored creation result for ${direction} ${sourceId}; inspect marker ${intent.marker}`);
    options.onRecovered?.(savedSnapshot !== undefined ? structuredClone(savedSnapshot) : undefined);
    return intent.remoteResult as T;
  }
  if (options.find) {
    let matches: T[];
    try { matches = await options.find(intent.marker); }
    catch (err: any) { throw new Error(`Creation lookup failed for ${direction} ${sourceId}, marker ${intent.marker}: ${err.message}`); }
    if (matches.length === 1 && options.valid(matches[0])) {
      db.setCreationIntentResult(direction, sourceId, matches[0], sourceConnectionId);
      options.onRecovered?.(savedSnapshot !== undefined ? structuredClone(savedSnapshot) : undefined);
      return matches[0];
    }
  }
  throw new Error(`Creation outcome unknown for ${direction} ${sourceId}; inspect provider for marker ${intent.marker} and reconcile before retrying. Search indexing can be delayed.`);
}

export const CREATION_RECOVERY_REVIEW_MESSAGE = 'Creation recovery requires operator review because the original creation snapshot is unavailable. Inspect both records, then POST /api/sync/manual with the selected source and resumeCreationRecovery set to true. A resume from Jira copies the status, priority, assignee and mapped fields of the new Jira issue to the ticket.';

/** Persist quarantine for recovered legacy creations whose original write is unknowable. */
export function needsCreationRecoveryReview(db: AppDatabase, link: SyncLink, freshConnectionId: string): boolean {
  if (link.metadata?.creationRecoveryNeedsReview) return true;
  const direction = link.metadata?.pendingCreationRecovery;
  if (direction !== 'FRESH_TO_JIRA') return false;
  const intent = db.getCreationIntent(direction, String(link.freshTicketId), link.freshConnectionId || freshConnectionId);
  if (intent && (intent.sourceSnapshot !== undefined || creationSnapshots.has(intent.marker))) return false;
  link.metadata = { ...link.metadata, creationRecoveryNeedsReview: true, jiraSnapshot: undefined, freshSnapshot: undefined };
  link.jiraChecksum = undefined;
  link.freshChecksum = undefined;
  db.saveSyncLink(link);
  return true;
}
