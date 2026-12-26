/** Jira user <-> Freshworks agent resolution helpers. */
import type { IntegrationRule, JiraUser, UserMappingItem, UserSyncConfig } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';

/**
 * Trace lines of the user resolution (Project Pitfalls §48): how a value was found, built from values the decision
 * already holds. User mappings are numbered from 1, as the rule editor lists them. Never throw.
 */

const jiraUserLabel = (user: JiraUser): string => JSON.stringify(String(user.displayName ?? user.accountId));

/** How a user mapping matched a Jira user: the one the decision found, by account id or e-mail. */
function jiraUserMappingVia(mappings: UserMappingItem[], match: UserMappingItem, jiraUser: JiraUser): string {
  return `user mapping #${mappings.indexOf(match) + 1} by ${match.jiraAccountId === jiraUser.accountId ? 'account id' : 'e-mail'}`;
}

function traceJiraUser(trace: TraceSession, what: string, jiraUser: JiraUser, value: number | null | undefined, via: string): void {
  try {
    trace.debug(`${what} ${jiraUserLabel(jiraUser)} → ${value == null ? 'no Freshworks agent' : `Freshworks agent ${value}`} via ${via}`,
      { accountId: jiraUser.accountId ?? null, displayName: jiraUser.displayName ?? null, emailAddress: jiraUser.emailAddress ?? null, value: value ?? null, via });
  } catch { /* never throw from tracing */ }
}

/** The user mapping row of a Jira user, by account id or e-mail. */
export function jiraUserMapping(jiraUser: JiraUser, integration: IntegrationRule) {
  return integration.userSync?.userMappings?.find(
    m => m.jiraAccountId === jiraUser.accountId || (m.jiraEmail && m.jiraEmail.toLowerCase() === jiraUser.emailAddress?.toLowerCase())
  );
}

/** True when resolving a Jira user asks Freshworks for the agent by e-mail, which costs one request (JFSHD-157). */
export function looksUpAgentByEmail(jiraUser: JiraUser, integration: IntegrationRule): boolean {
  return Boolean(!jiraUserMapping(jiraUser, integration) && integration.userSync?.autoMapByEmail && jiraUser.emailAddress);
}

/**
 * A Jira user that no user mapping matched: auto-mapping by e-mail found no agent or could not run, then the fallback.
 * Jira Cloud hides most users' e-mail addresses, which silently leaves such a user without an agent: said at INFO.
 */
function traceJiraUserUnmatched(trace: TraceSession, what: string, jiraUser: JiraUser, userSync: UserSyncConfig | undefined, fallback: number | undefined): void {
  try {
    if (userSync?.autoMapByEmail && !jiraUser.emailAddress) {
      trace.info(`Jira user ${jiraUserLabel(jiraUser)} has no visible e-mail address (Jira Cloud hides it for privacy): auto-mapping by e-mail cannot match that user`,
        { accountId: jiraUser.accountId ?? null, displayName: jiraUser.displayName ?? null });
    }
    const end = fallback != null ? `fallback agent ${fallback}` : 'none';
    traceJiraUser(trace, what, jiraUser, fallback, userSync?.autoMapByEmail && jiraUser.emailAddress ? `auto-map by e-mail: no agent has that address; ${end}` : end);
  } catch { /* never throw from tracing */ }
}

export async function resolveJiraUserToFreshAgent(
  jiraUser: JiraUser | null | undefined,
  integration: IntegrationRule,
  freshClient: FreshClient
): Promise<number | undefined> {
  const trace = currentTrace();
  if (!jiraUser) {
    trace?.debug(`Jira assignee: none → ${integration.userSync?.fallbackFreshUserId != null ? `fallback agent ${integration.userSync.fallbackFreshUserId}` : 'no Freshworks agent'}`,
      { value: integration.userSync?.fallbackFreshUserId ?? null });
    return integration.userSync?.fallbackFreshUserId;
  }

  const userSync = integration.userSync;
  const match = jiraUserMapping(jiraUser, integration);
  if (match) {
    if (trace) traceJiraUser(trace, 'Jira assignee', jiraUser, match.freshUserId, jiraUserMappingVia(userSync?.userMappings ?? [], match, jiraUser));
    return match.freshUserId;
  }

  if (looksUpAgentByEmail(jiraUser, integration)) {
    const matched = await freshClient.findAgentByEmail(jiraUser.emailAddress!);
    if (matched?.id) {
      if (trace) traceJiraUser(trace, 'Jira assignee', jiraUser, matched.id, `auto-map by e-mail: agent ${String(matched.id)}`);
      return matched.id;
    }
  }

  if (trace) traceJiraUserUnmatched(trace, 'Jira assignee', jiraUser, userSync, userSync?.fallbackFreshUserId);
  return userSync?.fallbackFreshUserId;
}

/**
 * The Freshworks agent the rule alone gives a Jira account: its user mapping by account id, else the fallback agent, or
 * none with `autoMapByEmail`, which only a lookup can tell (JFSHD-216, Project Pitfalls §49).
 */
export function explainJiraAccountToFreshAgent(accountId: string, integration: IntegrationRule): { value: number | undefined; via: string } {
  const mappings = integration.userSync?.userMappings ?? [];
  const index = mappings.findIndex(m => m.jiraAccountId === accountId);
  return index >= 0 ? { value: mappings[index].freshUserId, via: `user mapping #${index + 1}` }
    : { value: integration.userSync?.autoMapByEmail ? undefined : integration.userSync?.fallbackFreshUserId, via: 'no user mapping' };
}

/** A Jira Cloud account id (`557058:<uuid>`, `712020:<uuid>` or a 24-digit hex legacy id). */
const ACCOUNT_ID = /^(?:\d+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24})$/i;

/**
 * {@link resolveFreshValueToJiraAccount} with how the account was found (`user mapping #i by agent id`,
 * `user mapping #i by e-mail`, `account id`, `account id of user mapping #i`, `Jira user`, `empty value` or `none`):
 * the one copy of its decision.
 */
export function explainFreshValueToJiraAccount(value: unknown, integration: IntegrationRule): { value: string | null | undefined; via: string } {
  if (value === undefined || value === null || value === '') return { value: null, via: 'empty value' };
  if (typeof value === 'object') {
    const accountId = (value as { accountId?: unknown }).accountId;
    return typeof accountId === 'string' && accountId ? { value: accountId, via: 'Jira user' } : { value: undefined, via: 'none' };
  }
  const text = String(value).trim();
  if (!text) return { value: null, via: 'empty value' };
  const mappings = integration.userSync?.userMappings ?? [];
  if (/^\d+$/.test(text)) {
    const index = mappings.findIndex(m => m.freshUserId === Number(text));
    const account = mappings[index]?.jiraAccountId || undefined;
    return { value: account, via: account ? `user mapping #${index + 1} by agent id` : 'none' };
  }
  if (text.includes('@')) {
    const email = text.toLowerCase();
    const index = mappings.findIndex(m => m.freshEmail?.toLowerCase() === email || m.jiraEmail?.toLowerCase() === email);
    const account = mappings[index]?.jiraAccountId || undefined;
    return { value: account, via: account ? `user mapping #${index + 1} by e-mail` : 'none' };
  }
  if (ACCOUNT_ID.test(text)) return { value: text, via: 'account id' };
  const index = mappings.findIndex(m => m.jiraAccountId === text);
  return index >= 0 ? { value: text, via: `account id of user mapping #${index + 1}` } : { value: undefined, via: 'none' };
}

/**
 * The Jira account for one Freshworks value written into a Jira user field (JFSHD-106): an agent id (number or
 * digits) or an e-mail address found in `userSync.userMappings` (`freshUserId`, `freshEmail` or `jiraEmail`), or a
 * value that already is a Jira account id. `null` for an empty value (clears the field), `undefined` when nothing
 * matches. The rule's fallback account is never used here: an unmatched value must not overwrite a real user.
 */
export function resolveFreshValueToJiraAccount(value: unknown, integration: IntegrationRule): string | null | undefined {
  const resolved = explainFreshValueToJiraAccount(value, integration);
  const trace = currentTrace();
  if (trace) {
    try {
      const shown = typeof value === 'object' && value !== null ? '(Jira user)' : JSON.stringify(String(value));
      trace.debug(`Freshworks value ${shown} → ${resolved.value ? `Jira account ${resolved.value}` : resolved.value === null ? 'empty (clears the field)' : 'no Jira account'} via ${resolved.via}`,
        { value: resolved.value ?? null, via: resolved.via });
    } catch { /* never throw from tracing */ }
  }
  return resolved.value;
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
  const trace = currentTrace();
  const match = jiraUserMapping(jiraUser, integration);
  if (match) {
    if (trace) traceJiraUser(trace, 'Jira user in a mapped field', jiraUser, match.freshUserId, jiraUserMappingVia(integration.userSync?.userMappings ?? [], match, jiraUser));
    return match.freshUserId;
  }
  if (looksUpAgentByEmail(jiraUser, integration)) {
    const matched = await freshClient.findAgentByEmail(jiraUser.emailAddress!);
    if (matched?.id) {
      if (trace) traceJiraUser(trace, 'Jira user in a mapped field', jiraUser, matched.id, `auto-map by e-mail: agent ${String(matched.id)}`);
      return matched.id;
    }
  }
  if (trace) traceJiraUserUnmatched(trace, 'Jira user in a mapped field', jiraUser, integration.userSync, undefined);
  return undefined;
}

/** {@link resolveFreshAgentToJiraUser} with how the account was found (`user mapping #i`, `fallback account …`, `none`): the one copy of its decision. */
export function explainFreshAgentToJiraUser(responderId: number | null | undefined, integration: IntegrationRule): { value: string | undefined; via: string } {
  const fallback = (): { value: string | undefined; via: string } => {
    const value = integration.userSync?.fallbackJiraAccountId;
    return { value, via: value ? `fallback account ${value}` : 'none' };
  };
  if (!responderId) return fallback();

  const userSync = integration.userSync;
  if (userSync?.userMappings && userSync.userMappings.length > 0) {
    const index = userSync.userMappings.findIndex(m => m.freshUserId === responderId);
    if (index >= 0) return { value: userSync.userMappings[index].jiraAccountId, via: `user mapping #${index + 1}` };
  }

  return fallback();
}

export async function resolveFreshAgentToJiraUser(
  responderId: number | null | undefined,
  integration: IntegrationRule
): Promise<string | undefined> {
  const resolved = explainFreshAgentToJiraUser(responderId, integration);
  currentTrace()?.debug(`Freshworks responder ${responderId ? `agent ${responderId}` : 'none'} → ${resolved.value ? `Jira account ${resolved.value}` : 'no Jira account'} via ${resolved.via}`,
    { responderId: responderId ?? null, value: resolved.value ?? null, via: resolved.via });
  return resolved.value;
}
