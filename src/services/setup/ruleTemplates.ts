/** Starter rule templates for the setup wizard. They carry no connection ids, project key or rule name. */
import type { IntegrationRule } from '../../types/index.js';

export interface RuleTemplate {
  id: 'itsm-incident' | 'service-request' | 'bug-escalation';
  name: string;
  description: string;
  /** The first candidate the Jira project offers wins; otherwise the wizard keeps the current issue type. */
  jiraIssueTypeCandidates: string[];
  freshTicketType: string;
  /** Products the template is for; absent: offered for both products. */
  platforms?: Array<'freshservice' | 'freshdesk'>;
  rule: Partial<IntegrationRule>;
}

/**
 * No Closed row: not every Jira workflow has one. Freshworks 5 then falls back to Done only when a Jira issue is created;
 * an update leaves the Jira status of a ticket moved to 5 unchanged (JFSHD-214). Auto-map adds the row when the project has it.
 */
const statusMappings = () => [
  { jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true },
  { jiraStatus: 'In Progress', freshStatus: '3' },
  { jiraStatus: 'Done', freshStatus: '4' }
];
const priorityMappings = () => [
  { jiraPriority: 'Low', freshPriority: 1 },
  { jiraPriority: 'Medium', freshPriority: 2 },
  { jiraPriority: 'High', freshPriority: 3 },
  { jiraPriority: 'Highest', freshPriority: 4 }
];
const fieldMappings = () => [
  { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' as const },
  { jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL' as const }
];
const common = () => ({
  conflictResolution: 'LAST_WINS' as const,
  syncComments: true,
  syncAttachments: true,
  syncInlineImages: true,
  technicalSignaturesEnabled: true,
  jiraUnflaggedCommentVisibility: 'INTERNAL' as const,
  statusMappings: statusMappings(),
  priorityMappings: priorityMappings(),
  fieldMappings: fieldMappings()
});

export const RULE_TEMPLATES: RuleTemplate[] = [
  {
    id: 'itsm-incident',
    name: 'ITSM incident',
    description: 'Two-way sync of incidents with status, priority, comments and attachments.',
    jiraIssueTypeCandidates: ['Incident', '[System] Incident', 'Task'],
    freshTicketType: 'Incident',
    rule: {
      ...common(),
      direction: 'BIDIRECTIONAL',
      triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }
    }
  },
  {
    id: 'service-request',
    name: 'Service request',
    description: 'Freshworks service requests create Jira issues. One-way because Freshservice cannot create Service Requests from outside the service catalog.',
    jiraIssueTypeCandidates: ['Service Request', '[System] Service request', 'Task'],
    freshTicketType: 'Service Request',
    platforms: ['freshservice'],
    rule: {
      ...common(),
      direction: 'FRESH_TO_JIRA',
      triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }
    }
  },
  {
    id: 'bug-escalation',
    name: 'Bug escalation',
    description: 'Escalate only tagged Freshworks incidents to Jira bugs, and only labelled Jira bugs back to Freshworks.',
    jiraIssueTypeCandidates: ['Bug'],
    freshTicketType: 'Incident',
    rule: {
      ...common(),
      direction: 'BIDIRECTIONAL',
      triggerFilters: {
        jiraFilters: { all: [], newItems: [{ field: 'labels', operator: 'CONTAINS', value: 'freshworks-escalation' }], synced: [] },
        freshFilters: { all: [], newItems: [{ field: 'tags', operator: 'CONTAINS', value: 'jira-escalation' }], synced: [] }
      },
      // Labels and tags sync both ways; the routing tag and label stay on their own side.
      fieldMappings: [...fieldMappings(), { jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' as const }],
      labelTagFilter: { mode: 'DENY', patterns: ['jira-escalation', 'freshworks-escalation'] }
    }
  }
];
