/**
 * Bulk link of existing pairs from an operator's list (JFSHD-185). Every pair goes through the checks of the single manual
 * link (ManualLinkService) with none of its consents: no initial sync, no pairing artifacts, no sub-task mirroring, and no
 * record the rule ignores. The server keeps no run state: the dashboard asks for a few pairs per request, first to check
 * them (nothing is stored), then to link the ready ones. Nothing is written to Jira or Freshworks.
 */
import type { PairLinkResponse, PairLinkRow, PairLinkStatus, SyncLink } from '../../types/index.js';
import { redactMarkers } from '../http/logSafety.js';
import { rateLimitedConnections } from '../queue/rateLimitPause.js';
import { pausedSite, rateLimitStop, siteName, type BulkPreviewDeps } from './bulkPreview.js';
import type { IntegrationClients } from './handlerContext.js';
import { connectionReader, freshTicketUrl, jiraIssueUrl } from './linkRow.js';
import { ManualLinkError, type LinkTarget, type ManualLinkService } from './manualLinkService.js';

/** Pairs one request takes at most; they are processed at the same time. */
export const PAIRS_PER_REQUEST = 10;

type Stopped = NonNullable<PairLinkResponse['stopped']>;

export interface BulkLinkDeps extends BulkPreviewDeps {
  manualLinks: ManualLinkService;
}

export interface PairRequest {
  jiraKey: string;
  freshTicketId: number;
}

/** A pair's row, or why the request stops without one. `asked`: a provider was asked for it; `refusedBy`: the site that answered 403. */
type Outcome = { row: PairLinkRow; asked: boolean; refusedBy?: string } | { stopped: Stopped };

/**
 * Checks the pairs or, with `link`, links them; each record at most once per call. A refusal or an error is that pair's
 * row and never touches the others. A rate limit or rejected credentials end the call: `stopped` says why, and the pairs
 * that met it have no row.
 * @param link.basis `basis` of the check the pairs were ready in.
 * @throws ManualLinkError before the first pair: 404, 400, or 409 `changed` when the rule's connections are others by now.
 */
export async function bulkLinkPairs(deps: BulkLinkDeps, integrationId: string, pairs: PairRequest[],
  link?: { basis: string; actor?: string }): Promise<PairLinkResponse> {
  const target = deps.manualLinks.open(integrationId);
  const { basis, clients } = target;
  if (link && link.basis !== basis) {
    throw new ManualLinkError(409, 'The connections of this rule changed since the check; check the rows again', { changed: true });
  }
  const paused = pausedSite(deps, clients, [clients.jiraConnectionId, clients.freshConnectionId]);
  if (paused) return { basis, rows: [], stopped: paused };

  const outcomes = await Promise.all(pairs.map(pair => processPair(deps, target, pair, link)));
  let rows = outcomes.flatMap(outcome => 'row' in outcome ? [outcome.row] : []);
  const stops = outcomes.flatMap(outcome => 'stopped' in outcome ? [outcome.stopped] : []);
  // Rejected credentials outlast a rate limit.
  let stopped = stops.find(stop => !stop.pausedUntil) ?? stops[0] ?? null;
  const asked = outcomes.flatMap(outcome => 'row' in outcome && outcome.asked ? [outcome] : []);
  if (!stopped && asked.length > 1 && asked.every(({ row }) => row.status === 'FAILED')) {
    stopped = { reason: `None of the last ${asked.length} pairs could be processed; see the reasons of the rows, then continue` };
  }
  // Freshservice answers a rejected API key with 403, as it does for a ticket the agent may not see.
  if (!stopped && asked.length > 0 && asked.every(({ refusedBy }) => refusedBy === 'Freshworks') && await keyRejected(clients)) {
    rows = rows.filter(row => row.status !== 'NO_ACCESS');
    stopped = rejectedCredentials('Freshworks', 403);
  }
  return { basis, rows, stopped };
}

/** Whether Freshworks refuses the connection's API key itself; a probe that fails in another way says nothing about it. */
const keyRejected = ({ freshClient }: IntegrationClients): Promise<boolean> =>
  freshClient.diagnosticRead('/api/v2/agents/me').then(() => false, error => [401, 403].includes(error?.response?.status));

const rejectedCredentials = (site: string, status: number): Stopped =>
  ({ reason: `${site} rejected the credentials of its connection (HTTP ${status}); renew them on the Connections tab, then continue` });

async function processPair(deps: BulkLinkDeps, target: LinkTarget, pair: PairRequest, link?: { actor?: string }): Promise<Outcome> {
  const { db, manualLinks } = deps;
  const { rule, clients } = target;
  const connection = connectionReader(db);
  let asked = false;
  let jiraIssueId: string | undefined;
  const answer = (status: PairLinkStatus, reason = ''): Outcome => ({
    asked,
    row: {
      ...pair, status, reason, ...(jiraIssueId !== undefined && { jiraIssueId }),
      jiraUrl: jiraIssueUrl(connection(clients.jiraConnectionId), pair.jiraKey),
      freshUrl: freshTicketUrl(connection(clients.freshConnectionId), pair.freshTicketId)
    }
  });
  /** The answer when the link `held` holds the issue, the ticket or both. */
  const linked = (held: SyncLink): Outcome => {
    const holdsIssue = held.jiraConnectionId === clients.jiraConnectionId && (held.jiraIssueKey === pair.jiraKey || held.jiraIssueId === jiraIssueId);
    const holdsTicket = held.freshConnectionId === clients.freshConnectionId && held.freshTicketId === pair.freshTicketId;
    if (holdsIssue) jiraIssueId = held.jiraIssueId;
    if (holdsIssue && holdsTicket && held.integrationId === rule.id) {
      return answer('ALREADY_LINKED', held.jiraIssueKey === pair.jiraKey ? '' : `Linked as ${held.jiraIssueKey}`);
    }
    // The stored name: a rule whose configuration cannot be read has one, too (Project Pitfalls §25).
    const other = held.integrationId === rule.id ? undefined
      : db.getIntegrationsUsingConnection(held.jiraConnectionId ?? '').find(item => item.id === held.integrationId)?.name ?? held.integrationId;
    const owner = other === undefined ? '' : ` by the rule "${other}"`;
    if (holdsIssue && holdsTicket) {
      return answer('CONFLICT', `The two records are already linked with each other${owner}, and a pair belongs to one rule; to move it, unlink it there first`);
    }
    return answer('CONFLICT', holdsTicket
      ? `Freshworks ticket #${pair.freshTicketId} is already linked with Jira issue ${held.jiraIssueKey}${owner}`
      : `Jira issue ${holdsIssue ? pair.jiraKey : held.jiraIssueKey} is already linked with Freshworks ticket #${held.freshTicketId}${owner}`);
  };

  try {
    // A file run again: the pairs linked by then cost no provider request.
    const known = db.getSyncLinkByJiraKey(clients.jiraConnectionId, pair.jiraKey);
    if (known) return linked(known);
    asked = true;
    const issue = await manualLinks.readIssue(target, pair.jiraKey);
    jiraIssueId = String(issue.id);
    const ticket = await manualLinks.readTicket(target, pair.freshTicketId);
    const inspected = await manualLinks.inspect(target, issue, ticket, { refuseIgnored: true, allowSubtaskMirroring: false });
    const renamed = issue.key === pair.jiraKey ? '' : `The issue is ${issue.key} now`;
    if (!link) return answer('READY', renamed);
    await manualLinks.store(target, inspected, { initialDirection: 'NONE', pairingArtifacts: false }, link.actor,
      { refuseIgnored: true, logDetails: { source: 'CSV' } });
    return answer('LINKED', renamed);
  } catch (error) {
    if (!(error instanceof ManualLinkError)) {
      // Such as a damaged stored link: the message of the error may quote the record, so only its kind is logged.
      console.error(`[BulkLink] Unexpected ${(error as Error)?.name ?? 'error'} for Jira ${pair.jiraKey} and Freshworks #${pair.freshTicketId}`);
      return answer('FAILED', 'Sync Hub could not process this pair because of an internal error');
    }
    if (error.statusCode === 502) return providerFailure(deps, target, error.cause, answer);
    const { details = {}, statusCode } = error;
    // Other messages are Sync Hub's own; a creation marker in one stays inside.
    const reason = redactMarkers(error.message);
    if (details.busy) return answer('BUSY', reason);
    if (details.ignored) return answer('IGNORED', reason);
    if (details.subtasks !== undefined) {
      return answer('SUBTASKS', `Sub-task sync would mirror ${Number(details.subtasks) + Number(details.tasks)} existing sub-tasks and tasks of this pair; link it with "Link existing pair", which asks first`);
    }
    if (details.existingLinkId) {
      // With a rule named, the link goes through another connection to the same site, which the message explains.
      const held = details.integrationId ? null : db.getSyncLinkByLinkId(String(details.existingLinkId));
      return held ? linked(held) : answer('CONFLICT', reason);
    }
    if (statusCode === 404) return answer('NOT_FOUND', reason);
    // The issue's own project and type stay out of the answer: the operator may not be meant to see them.
    if (statusCode === 400) {
      return answer('OUT_OF_SCOPE', `This rule syncs only ${rule.jiraIssueType ? `"${rule.jiraIssueType}" issues` : 'issues'} of project ${rule.jiraProjectKey}, and no sub-tasks`);
    }
    return answer('CREATING', reason);
  }
}

/** A failed read: rejected credentials and a rate limit stop the request, a refusal and any other failure are the pair's row. */
function providerFailure(deps: BulkLinkDeps, { clients }: LinkTarget, cause: unknown, answer: (status: PairLinkStatus, reason: string) => Outcome): Outcome {
  const connectionIds = [clients.jiraConnectionId, clients.freshConnectionId];
  const stopped = rateLimitStop(deps, clients, connectionIds, cause);
  if (stopped) return { stopped };
  const status = (cause as { response?: { status?: number } } | undefined)?.response?.status;
  const site = rateLimitedConnections(cause, connectionIds).map(id => siteName(clients, id)).join(' or ');
  if (status === 401) return { stopped: rejectedCredentials(site, status) };
  if (status === 403) return { ...answer('NO_ACCESS', `${site} does not let the connection's account read this record (HTTP 403)`), refusedBy: site };
  return answer('FAILED', `Reading the pair from ${site} failed${status ? ` (HTTP ${status})` : ''}; check the row again`);
}
