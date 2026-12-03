import type { AppDatabase } from '../../db/database.js';
import type { Connection, IntegrationRule, LinkRow, LinkSideState, SyncLink } from '../../types/index.js';
import { buildFreshTicketUrl } from '../freshservice/freshClient.js';
import { redactError } from '../http/logSafety.js';
import { linkState, pendingWork } from './linkSnapshots.js';

/**
 * Connection reader for display URLs, cached per reader. Returns null when the connection is missing or cannot be
 * read (encrypted credentials without SETTINGS_ENCRYPTION_KEY), so a list never fails because of a link URL.
 */
export function connectionReader(db: AppDatabase): (id: string | null | undefined) => Connection | null {
  const cache = new Map<string, Connection | null>();
  return id => {
    if (!id) return null;
    if (!cache.has(id)) {
      let connection: Connection | null = null;
      try { connection = db.getConnection(id); } catch { /* unreadable credentials: no URL */ }
      cache.set(id, connection);
    }
    return cache.get(id)!;
  };
}

/** Browser URL of a Jira issue, or null without a Jira connection. */
export function jiraIssueUrl(connection: Connection | null, key: string): string | null {
  return connection?.type === 'jira' ? `${connection.config.baseUrl.replace(/\/+$/, '')}/browse/${key}` : null;
}

/** Browser URL of a Freshworks ticket, or null without a Freshworks connection. */
export function freshTicketUrl(connection: Connection | null, ticketId: number): string | null {
  return connection?.type === 'fresh' ? buildFreshTicketUrl(connection.config, ticketId) : null;
}

/**
 * The only link row GET /api/links and GET /api/inbox return (Project Pitfalls §13): never metadata, snapshots,
 * checksums, the marker of `pendingMarkerCleanup` or the `expectedHash` of `pendingJiraDescription`; the
 * missing-remote error is redacted. `sideEffects`: the link's reserved deliveries.
 */
export function linkRow(link: SyncLink, rule: IntegrationRule | null, jira: Connection | null, fresh: Connection | null,
  sideEffects: Array<{ kind: string; createdAt: string }>): LinkRow {
  return {
    id: link.id,
    integrationId: link.integrationId,
    integrationName: rule?.name ?? null,
    jiraIssueKey: link.jiraIssueKey,
    freshTicketId: link.freshTicketId,
    lastSyncedAt: link.lastSyncedAt,
    jiraUrl: jiraIssueUrl(jira, link.jiraIssueKey),
    freshUrl: freshTicketUrl(fresh, link.freshTicketId),
    state: linkState(link, sideEffects.length > 0, rule?.freshClosedStatuses),
    pending: [
      ...pendingWork(link.metadata),
      ...sideEffects.map(effect => ({ kind: 'SIDE_EFFECT' as const, effect: effect.kind, since: effect.createdAt }))
    ],
    missingRemote: link.metadata?.missingRemote
      ? { since: link.metadata.missingRemote.since, error: redactError(link.metadata.missingRemote.error) ?? '' }
      : null
  };
}

/**
 * The last synced state of one record of a pair (GET /api/links/:id/details) from its link snapshot: only the status,
 * status category, priority, assignee and updated time, each kept only as a string (or a finite number where one is
 * stored), so a corrupt object or array gives null. Null without a snapshot. Never the summary, description or
 * custom fields: they hold user content (and a creation snapshot's description its marker).
 */
export function linkSideState(snapshot: unknown): LinkSideState | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const stored = snapshot as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' ? value : null;
  const scalar = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : text(value);
  return {
    status: scalar(stored.status),
    statusCategory: text(stored.statusCategory),
    priority: scalar(stored.priority),
    assignee: scalar(stored.assignee),
    updatedAt: text(stored.updatedAt)
  };
}
