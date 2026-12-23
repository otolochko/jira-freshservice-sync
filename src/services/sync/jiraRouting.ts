import type { IntegrationRule, JiraIssue } from '../../types/index.js';

/**
 * Why an unlinked Jira issue does not match a rule's Jira routing (project, issue type), then a one-way
 * Freshworks ⟶ Jira direction; null when it matches. The one decision of the handler, the rule preview and the routing
 * check. Linked records keep their integration after the project or type changes.
 */
export function jiraRoutingMismatch(rule: IntegrationRule, issue: Partial<JiraIssue>): string | null {
  const projectKey = issue.fields?.project?.key;
  const issueType = issue.fields?.issuetype?.name;
  if (rule.jiraProjectKey.toUpperCase() !== projectKey?.toUpperCase()) {
    return `Project '${projectKey ?? 'unknown'}' does not match rule project '${rule.jiraProjectKey}'`;
  }
  if (rule.jiraIssueType && rule.jiraIssueType.toLowerCase() !== issueType?.toLowerCase()) {
    return `Issue type '${issueType ?? 'unknown'}' does not match rule configured type '${rule.jiraIssueType}'`;
  }
  if (rule.direction === 'FRESH_TO_JIRA') return 'Rule direction is one-way Freshworks ⟶ Jira';
  return null;
}
