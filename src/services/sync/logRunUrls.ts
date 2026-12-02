import type { AppDatabase } from '../../db/database.js';
import type { IntegrationRule, SyncLogRun } from '../../types/index.js';
import { connectionReader, freshTicketUrl, jiraIssueUrl } from './linkRow.js';

/** Rule name and record URLs of one log run or queue job; every field is null when it cannot be resolved. */
export interface RecordRefs { integrationName: string | null; jiraUrl: string | null; freshUrl: string | null }

/**
 * Resolves rule names and record URLs with per-instance caches. Never throws: a deleted rule, a rule whose stored
 * configuration cannot be parsed and a connection that cannot be read (Project Pitfalls §25) give nulls.
 */
export function recordRefResolver(db: AppDatabase) {
  const rules = new Map<string, IntegrationRule | null>();
  const connectionOf = connectionReader(db);
  const refs = (integrationId: string | null | undefined, jiraKey?: string | null, freshId?: number | null): RecordRefs => {
    if (!integrationId) return { integrationName: null, jiraUrl: null, freshUrl: null };
    if (!rules.has(integrationId)) {
      let rule: IntegrationRule | null;
      try { rule = db.getIntegration(integrationId); } catch { rule = null; }
      rules.set(integrationId, rule);
    }
    const rule = rules.get(integrationId)!;
    return {
      integrationName: rule?.name ?? null,
      jiraUrl: jiraKey ? jiraIssueUrl(connectionOf(rule?.jiraConnectionId), jiraKey) : null,
      freshUrl: freshId ? freshTicketUrl(connectionOf(rule?.freshConnectionId), freshId) : null
    };
  };
  return {
    refs,
    /** The run with `integrationName`, `jiraUrl` and `freshUrl` added. */
    enrich: (run: SyncLogRun): SyncLogRun => ({ ...run, ...refs(run.integrationId, run.jiraKey, run.freshId) })
  };
}
