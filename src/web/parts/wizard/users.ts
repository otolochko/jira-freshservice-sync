import type { App } from '../../app.js';
import type { UserMappingRow } from './types.js';

const trimmed = (value: unknown): string => String(value ?? '').trim();

/** The agent id as the API takes it: a number for digits, the text as typed otherwise (the server names the error). */
const agentId = (value: unknown): number | string => (/^\d+$/.test(trimmed(value)) ? Number(trimmed(value)) : trimmed(value));

/**
 * The User mappings panel of the Features stage (JFSHD-117): explicit Jira user ⟷ Freshworks agent rows and the two
 * fallbacks, picked from the project's assignable users and the connection's agents, or typed as ids.
 */
export function wizardUsersPart() {
  return {
    addUserMappingRow(): void {
      (this.wizardForm.userSync.userMappings ??= []).push({ jiraAccountId: '', freshUserId: '' });
    },

    removeUserMappingRow(idx: number): void {
      this.wizardForm.userSync.userMappings?.splice(idx, 1);
    },

    /**
     * After the Jira account id of a row changes: the name and e-mail of the picked user, or none for an id the loaded
     * list does not have. The old ones described another account, and `jiraEmail` also matches users (`userMapping.ts`).
     */
    onUserMappingJiraChange(row: UserMappingRow): void {
      const user = this.jiraAssignableUsers.find(u => u.accountId === trimmed(row.jiraAccountId));
      if (user) {
        row.jiraDisplayName = user.displayName;
        if (user.email) row.jiraEmail = user.email;
        else delete row.jiraEmail;
      } else {
        delete row.jiraDisplayName;
        delete row.jiraEmail;
      }
    },

    /** After the agent id of a row changes: the agent's name and e-mail, or none for an id the loaded list does not have. */
    onUserMappingFreshChange(row: UserMappingRow): void {
      const agent = this.freshAgents.find(a => String(a.id) === trimmed(row.freshUserId));
      if (agent) {
        row.freshName = agent.name;
        if (agent.email) row.freshEmail = agent.email;
        else delete row.freshEmail;
      } else {
        delete row.freshName;
        delete row.freshEmail;
      }
    },

    /** Who a Jira account id is: the loaded user, else the name saved with the row, else '' (unknown or blank). */
    jiraUserLabel(accountId: unknown, savedName?: string): string {
      const id = trimmed(accountId);
      if (!id) return '';
      const user = this.jiraAssignableUsers.find(u => u.accountId === id);
      if (user) return user.displayName + (user.email ? ' <' + user.email + '>' : '');
      return trimmed(savedName);
    },

    /** Who an agent id is: the loaded agent, else the name saved with the row, else '' (unknown or blank). */
    freshAgentLabel(id: unknown, savedName?: string): string {
      const key = trimmed(id);
      if (!key) return '';
      const agent = this.freshAgents.find(a => String(a.id) === key);
      if (agent) return agent.name + (agent.email ? ' <' + agent.email + '>' : '');
      return trimmed(savedName);
    },

    /** The line under a row's Jira account id: who it is, 'Not in the loaded list' for an unknown id, '' while blank. */
    jiraUserCaption(row: UserMappingRow): string {
      return this.jiraUserLabel(row.jiraAccountId, row.jiraDisplayName) || (String(row.jiraAccountId || '').trim() ? 'Not in the loaded list' : '');
    },

    /** The line under a row's agent id: who it is, 'Not in the loaded list' for an unknown id, '' while blank. */
    freshAgentCaption(row: UserMappingRow): string {
      return this.freshAgentLabel(row.freshUserId, row.freshName) || (trimmed(row.freshUserId) ? 'Not in the loaded list' : '');
    },

    /**
     * `userSync` as the save sends it: rows blank on both sides dropped (a half row is sent, so the server names what
     * is missing), ids trimmed, agent ids as numbers, empty names and e-mails left out, and a blank fallback left out.
     */
    userSyncPayload(): Record<string, unknown> {
      const { userMappings, fallbackJiraAccountId, fallbackFreshUserId, ...rest } = this.wizardForm.userSync || {};
      const rows = (Array.isArray(userMappings) ? userMappings : [])
        .filter(row => trimmed(row.jiraAccountId) || trimmed(row.freshUserId))
        .map(row => {
          const out: Record<string, unknown> = { ...row, jiraAccountId: trimmed(row.jiraAccountId), freshUserId: agentId(row.freshUserId) };
          for (const key of ['jiraEmail', 'jiraDisplayName', 'freshEmail', 'freshName']) if (!trimmed(out[key])) delete out[key];
          return out;
        });
      return {
        ...rest,
        userMappings: rows,
        ...(trimmed(fallbackJiraAccountId) ? { fallbackJiraAccountId: trimmed(fallbackJiraAccountId) } : {}),
        ...(trimmed(fallbackFreshUserId) ? { fallbackFreshUserId: agentId(fallbackFreshUserId) } : {})
      };
    },
  } satisfies ThisType<App>;
}
