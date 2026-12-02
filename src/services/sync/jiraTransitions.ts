import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshSyncEvent, IntegrationRule } from '../../types/index.js';

/** Jira workflow transitions with a deterministic "no such transition" failure. */

/** Deterministic "workflow has no such transition" failure; retrying cannot fix it. */
export class JiraTransitionUnavailableError extends Error {
  constructor(message: string, readonly currentStatus?: string) {
    super(message);
    this.name = 'JiraTransitionUnavailableError';
  }
}

export async function ensureJiraStatus(client: JiraClient, issueKey: string, status: string): Promise<boolean> {
  if (await client.transitionIssueToStatus(issueKey, status)) return true;
  const issue = await client.getIssue(issueKey);
  if (issue.fields?.status?.name?.toLowerCase() === status.toLowerCase()) return false;
  throw new JiraTransitionUnavailableError(`No Jira transition to status ${status} for ${issueKey}`, issue.fields?.status?.name);
}

/**
 * Applies the initial status of a freshly created issue. An unavailable transition is logged and
 * not retried; other errors propagate. Returns the status the Jira snapshot may claim.
 */
export async function applyInitialJiraStatus(db: AppDatabase, client: JiraClient, integration: IntegrationRule, event: FreshSyncEvent, issueKey: string, ticketId: number, status: string): Promise<string | undefined> {
  try {
    await ensureJiraStatus(client, issueKey, status);
    return status;
  } catch (err) {
    if (!(err instanceof JiraTransitionUnavailableError)) throw err;
    db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: issueKey, freshId: ticketId,
      triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'FAILED',
      message: `Initial status transition to "${status}" is not available in the Jira workflow for ${issueKey}; status left unchanged` });
    return err.currentStatus;
  }
}
