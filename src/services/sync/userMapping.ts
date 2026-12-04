/** Jira user <-> Freshworks agent resolution helpers. */
import type { IntegrationRule, JiraUser } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';

export async function resolveJiraUserToFreshAgent(
  jiraUser: JiraUser | null | undefined,
  integration: IntegrationRule,
  freshClient: FreshClient
): Promise<number | undefined> {
  if (!jiraUser) return integration.userSync?.fallbackFreshUserId;

  const userSync = integration.userSync;
  if (userSync?.userMappings && userSync.userMappings.length > 0) {
    const match = userSync.userMappings.find(
      m => m.jiraAccountId === jiraUser.accountId || (m.jiraEmail && m.jiraEmail.toLowerCase() === jiraUser.emailAddress?.toLowerCase())
    );
    if (match) return match.freshUserId;
  }

  if (userSync?.autoMapByEmail && jiraUser.emailAddress) {
    const matched = await freshClient.findAgentByEmail(jiraUser.emailAddress);
    if (matched?.id) return matched.id;
  }

  return userSync?.fallbackFreshUserId;
}

/** A Jira Cloud account id (`557058:<uuid>`, `712020:<uuid>` or a 24-digit hex legacy id). */
const ACCOUNT_ID = /^(?:\d+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24})$/i;

/**
 * The Jira account for one Freshworks value written into a Jira user field (JFSHD-106): an agent id (number or
 * digits) or an e-mail address found in `userSync.userMappings` (`freshUserId`, `freshEmail` or `jiraEmail`), or a
 * value that already is a Jira account id. `null` for an empty value (clears the field), `undefined` when nothing
 * matches. The rule's fallback account is never used here: an unmatched value must not overwrite a real user.
 */
export function resolveFreshValueToJiraAccount(value: unknown, integration: IntegrationRule): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') {
    const accountId = (value as { accountId?: unknown }).accountId;
    return typeof accountId === 'string' && accountId ? accountId : undefined;
  }
  const text = String(value).trim();
  if (!text) return null;
  const mappings = integration.userSync?.userMappings ?? [];
  if (/^\d+$/.test(text)) {
    const match = mappings.find(m => m.freshUserId === Number(text));
    return match?.jiraAccountId || undefined;
  }
  if (text.includes('@')) {
    const email = text.toLowerCase();
    const match = mappings.find(m => m.freshEmail?.toLowerCase() === email || m.jiraEmail?.toLowerCase() === email);
    return match?.jiraAccountId || undefined;
  }
  return ACCOUNT_ID.test(text) || mappings.some(m => m.jiraAccountId === text) ? text : undefined;
}

/**
 * The Freshworks agent for a Jira user read from a mapped field (JFSHD-106): `userMappings`, then the agent with
 * the user's e-mail when `autoMapByEmail` is on. `null` for an empty field, `undefined` when nothing matches; the
 * rule's fallback agent is never used, unlike `resolveJiraUserToFreshAgent` for the assignee.
 */
export async function resolveJiraUserToFreshAgentStrict(
  jiraUser: JiraUser | null | undefined,
  integration: IntegrationRule,
  freshClient: FreshClient
): Promise<number | null | undefined> {
  if (!jiraUser) return null;
  const match = integration.userSync?.userMappings?.find(
    m => m.jiraAccountId === jiraUser.accountId || (m.jiraEmail && m.jiraEmail.toLowerCase() === jiraUser.emailAddress?.toLowerCase())
  );
  if (match) return match.freshUserId;
  if (integration.userSync?.autoMapByEmail && jiraUser.emailAddress) {
    const matched = await freshClient.findAgentByEmail(jiraUser.emailAddress);
    if (matched?.id) return matched.id;
  }
  return undefined;
}

export async function resolveFreshAgentToJiraUser(
  responderId: number | null | undefined,
  integration: IntegrationRule
): Promise<string | undefined> {
  if (!responderId) return integration.userSync?.fallbackJiraAccountId;

  const userSync = integration.userSync;
  if (userSync?.userMappings && userSync.userMappings.length > 0) {
    const match = userSync.userMappings.find(m => m.freshUserId === responderId);
    if (match) return match.jiraAccountId;
  }

  return userSync?.fallbackJiraAccountId;
}
