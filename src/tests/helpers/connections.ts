import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { FreshConfig, IntegrationRule, JiraConfig } from '../../types/index.js';

/** Shared fixtures for tests that need connections. Not a test file: the runner only picks up *.test.js. */

export const TEST_JIRA_CONFIG: JiraConfig = { baseUrl: 'https://test.atlassian.net', email: 'bot@example.com', apiToken: 'jira-secret-token', serviceAccountId: 'jira-bot' };
export const TEST_FRESH_CONFIG: FreshConfig = { platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'fresh-secret-key', serviceAgentId: 77 };

export interface ConnectionIds { jiraConnectionId: string; freshConnectionId: string }

/** Creates a Jira connection and returns its id. */
export function addJiraConnection(db: AppDatabase, options: { id?: string; name?: string; config?: Partial<JiraConfig> } = {}): string {
  const id = options.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  db.saveConnection({ id, type: 'jira', name: options.name ?? 'Jira', config: { ...TEST_JIRA_CONFIG, ...options.config }, createdAt: now, updatedAt: now });
  return id;
}

/** Creates a Freshworks connection and returns its id. */
export function addFreshConnection(db: AppDatabase, options: { id?: string; name?: string; config?: Partial<FreshConfig> } = {}): string {
  const id = options.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  db.saveConnection({ id, type: 'fresh', name: options.name ?? 'Freshworks', config: { ...TEST_FRESH_CONFIG, ...options.config }, createdAt: now, updatedAt: now });
  return id;
}

/** Creates one connection of each type. */
export function addConnections(db: AppDatabase): ConnectionIds {
  return { jiraConnectionId: addJiraConnection(db), freshConnectionId: addFreshConnection(db) };
}

/**
 * Creates one connection of each type and saves the integration bound to them.
 * Returns the connection ids, which scope every link the integration creates.
 */
export function saveConnectedIntegration(db: AppDatabase, rule: IntegrationRule, ids: ConnectionIds = addConnections(db)): ConnectionIds {
  db.saveIntegration({ ...rule, ...ids });
  return ids;
}

/**
 * Puts every saved rule into the same second. Rule lists are sorted by `created_at DESC, rowid`, so they then have the
 * order in which the rules were saved, also when a second ended between two of them. Call it after the last rule is saved.
 */
export function pinRuleOrder(db: AppDatabase): void {
  (db as any).db.prepare("UPDATE integrations SET created_at = '2026-01-01 00:00:00'").run();
}
