import { ConnectionUnreadableError, SYNC_JOB_TYPES } from '../../db/database.js';
import type { IntegrationRule } from '../../types/index.js';
import type { SyncEngine } from '../sync/syncEngine.js';
import type { RateLimitPause } from './rateLimitPause.js';

/**
 * The connection and rate-limit gates of a sync job, shared by the queue worker (which defers a claimed job on them) and
 * the Queue page's explanation of a waiting job (pendingWait.ts), so the two cannot drift apart (Project Pitfalls §46).
 */

/** True for the job types the worker runs as sync jobs; the connection and rate-limit gates apply to them. */
export function isSyncJob(job: { type: string }): boolean {
  return (SYNC_JOB_TYPES as readonly string[]).includes(job.type);
}

/** The Jira and Freshworks connections of a rule, [] when it has none. */
export function connectionIdsOf(rule: IntegrationRule | null): string[] {
  return rule ? [rule.jiraConnectionId, rule.freshConnectionId].filter((id): id is string => Boolean(id)) : [];
}

/**
 * Why a rule's sync jobs cannot run: it has no usable (or no readable) Jira/Freshworks connection. Fixed texts only
 * (an unreadable connection's message is built from its row, Project Pitfalls §25); null when its clients resolve.
 * Reads SQLite only, never a provider. Errors other than an unreadable connection propagate.
 */
export function ruleConnectionProblem(syncEngine: Pick<SyncEngine, 'getClients'>, rule: IntegrationRule): string | null {
  try {
    if (syncEngine.getClients(rule.id)) return null;
  } catch (error) {
    if (error instanceof ConnectionUnreadableError) return error.message;
    throw error;
  }
  return rule.jiraConnectionId && rule.freshConnectionId
    ? 'Jira or Freshworks connection is unavailable' : 'No Jira/Freshworks connection assigned';
}

/** The rule's connections whose site is paused or held by a provider rate limit now. */
export function rateLimitedConnectionIds(pause: RateLimitPause, rule: IntegrationRule | null): string[] {
  return connectionIdsOf(rule).filter(id => pause.remainingMs(id) > 0);
}
