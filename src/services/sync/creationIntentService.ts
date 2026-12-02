import { AppDatabase } from '../../db/database.js';
import { adfToText } from '../jira/adfHelper.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshTicket, JiraIssue } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';

type Resolution =
  | { direction: 'JIRA_TO_FRESH'; sourceId: string; freshTicketId: number }
  | { direction: 'FRESH_TO_JIRA'; sourceId: string; jiraKey: string };
type VerificationClients = { jiraClient: Pick<JiraClient, 'getIssue'>; freshClient: Pick<FreshClient, 'getTicket'>; jiraConnectionId: string; freshConnectionId: string };

export class CreationIntentResolutionError extends Error {
  constructor(public readonly statusCode: 400 | 404 | 409, message: string) { super(message); }
}

/** Allows an administrator to identify an uncertain creation without issuing another POST. */
export class CreationIntentService {
  constructor(private db: AppDatabase, private getClients: (integrationId: string) => VerificationClients | null) {}

  list(integrationId: string) {
    if (!this.db.getIntegration(integrationId)) throw new CreationIntentResolutionError(404, 'Integration not found');
    return this.db.listCreationIntents(integrationId).filter(intent => intent.remoteResult === undefined && !intent.rejected)
      .map(({ direction, sourceId, marker, createdAt }) => ({ direction, sourceId, marker, createdAt }));
  }

  /** Verify the persisted marker and pair ownership before storing a target and queuing recovery. */
  async resolve(integrationId: string, resolution: Resolution): Promise<{ queued: boolean }> {
    const rule = this.db.getIntegration(integrationId);
    if (!rule) throw new CreationIntentResolutionError(404, 'Integration not found');
    const clients = this.getClients(integrationId);
    if (!clients) throw new CreationIntentResolutionError(400, 'Jira and Freshworks connections are required');
    const { jiraConnectionId, freshConnectionId } = clients;
    const sourceConnectionId = resolution.direction === 'JIRA_TO_FRESH' ? jiraConnectionId : freshConnectionId;
    const intent = this.db.getCreationIntent(resolution.direction, resolution.sourceId, sourceConnectionId);
    if (!intent || intent.integrationId !== integrationId) throw new CreationIntentResolutionError(404, 'Creation intent not found');

    let remote: FreshTicket | JiraIssue;
    if (resolution.direction === 'JIRA_TO_FRESH') {
      remote = await clients.freshClient.getTicket(resolution.freshTicketId);
      if (Number(remote?.id) !== resolution.freshTicketId ||
          !String(remote.description ?? remote.description_text ?? '').includes(intent.marker)) {
        throw new CreationIntentResolutionError(409, 'Freshworks ticket does not contain the creation marker');
      }
      const targetLink = this.db.getSyncLinkByFreshId(freshConnectionId, resolution.freshTicketId);
      const sourceLink = this.db.getSyncLinkByJiraKey(jiraConnectionId, resolution.sourceId);
      if ((targetLink && (targetLink.integrationId !== integrationId || targetLink.jiraIssueKey !== resolution.sourceId)) ||
          (sourceLink && (sourceLink.integrationId !== integrationId || sourceLink.freshTicketId !== resolution.freshTicketId))) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired with another record');
      }
      if (this.db.findSameSiteHolder('FRESH', freshConnectionId, String(resolution.freshTicketId))?.linkId ||
          this.db.findSameSiteHolder('JIRA', jiraConnectionId, resolution.sourceId)?.linkId) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired through another connection to the same site');
      }
      if (intent.remoteResult !== undefined && Number(intent.remoteResult.id) !== resolution.freshTicketId) {
        throw new CreationIntentResolutionError(409, 'Creation intent is already resolved to a different ticket');
      }
    } else {
      remote = await clients.jiraClient.getIssue(resolution.jiraKey);
      if (typeof remote?.id !== 'string' || typeof remote?.key !== 'string' ||
          remote.key.toUpperCase() !== resolution.jiraKey.toUpperCase() ||
          !adfToText(remote.fields?.description).includes(intent.marker)) {
        throw new CreationIntentResolutionError(409, 'Jira issue does not contain the creation marker');
      }
      if (remote.fields?.project?.key?.toUpperCase() !== rule.jiraProjectKey.toUpperCase()) {
        throw new CreationIntentResolutionError(409, 'Jira issue belongs to a different project');
      }
      if (remote.fields?.issuetype?.name !== rule.jiraIssueType) {
        throw new CreationIntentResolutionError(409, 'Jira issue has a different issue type');
      }
      const targetLink = this.db.getSyncLinkByJiraKey(jiraConnectionId, remote.key);
      const sourceLink = this.db.getSyncLinkByFreshId(freshConnectionId, Number(resolution.sourceId));
      if ((targetLink && (targetLink.integrationId !== integrationId || String(targetLink.freshTicketId) !== resolution.sourceId)) ||
          (sourceLink && (sourceLink.integrationId !== integrationId || sourceLink.jiraIssueKey !== remote.key))) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired with another record');
      }
      if (this.db.findSameSiteHolder('JIRA', jiraConnectionId, remote.key, remote.id)?.linkId ||
          this.db.findSameSiteHolder('FRESH', freshConnectionId, resolution.sourceId)?.linkId) {
        throw new CreationIntentResolutionError(409, 'The source or target is already paired through another connection to the same site');
      }
      if (intent.remoteResult !== undefined && intent.remoteResult.key !== remote.key) {
        throw new CreationIntentResolutionError(409, 'Creation intent is already resolved to a different issue');
      }
    }
    if (intent.remoteResult === undefined) this.db.setCreationIntentResult(resolution.direction, resolution.sourceId, remote, sourceConnectionId);
    const queued = rule.enabled && (rule.direction === 'BIDIRECTIONAL' || rule.direction === resolution.direction);
    if (queued) this.db.enqueuePollingEntities(integrationId, resolution.direction,
      [resolution.direction === 'JIRA_TO_FRESH' ? resolution.sourceId : Number(resolution.sourceId)]);
    return { queued };
  }
}
