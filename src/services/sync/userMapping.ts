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
