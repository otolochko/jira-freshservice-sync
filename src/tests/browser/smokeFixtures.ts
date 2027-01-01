import type { BrowserContext } from 'playwright-core';
import { AppDatabase } from '../../db/database.js';
import { setMaintenancePaused } from '../../db/maintenance.js';
import type { IntegrationRule, JiraCreateMetaResult, MetadataCheck } from '../../types/index.js';
import { addFreshConnection, addJiraConnection, pinRuleOrder } from '../helpers/connections.js';

const JIRA_STATUSES = [
  { id: '1', name: 'To Do', statusCategory: { name: 'To Do' } },
  { id: '3', name: 'In Progress', statusCategory: { name: 'In Progress' } },
  { id: '5', name: 'Done', statusCategory: { name: 'Done' } },
];
const JIRA_PRIORITIES = [{ id: '2', name: 'High' }, { id: '3', name: 'Medium' }, { id: '4', name: 'Low' }];
const JIRA_ISSUE_TYPES = [{ id: '10001', name: 'Task' }, { id: '10002', name: 'Bug' }, { id: '10003', name: 'Sub-task', subtask: true }];
const CREATE_META: JiraCreateMetaResult = { issueTypeId: '10001', truncated: false, fields: [
  { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false, schema: { type: 'string' } },
  { fieldId: 'customfield_10010', name: 'Category', required: false, hasDefaultValue: false, schema: { type: 'option' }, options: ['Hardware', 'Software'] },
] };

const FRESH_METADATA = {
  fields: [
    { id: 1, name: 'subject', label: 'Subject', type: 'default_subject' },
    { id: 2, name: 'description', label: 'Description', type: 'default_description' },
    { id: 3, name: 'ticket_type', label: 'Type', type: 'default_ticket_type', choices: ['Incident', 'Service Request'] },
    { id: 4, name: 'category', label: 'Category', type: 'default_category', choices: ['Hardware', 'Software'] },
  ],
  agents: [{ id: 7, first_name: 'Smoke', last_name: 'Agent', email: 'agent@smoke.invalid' }],
  departments: [{ id: 11, name: 'IT' }], groups: [{ id: 21, name: 'Service Desk' }], companies: [], products: [],
  workspaces: [{ id: 2, name: 'IT', primary: true }, { id: 3, name: 'HR', primary: false }],
  statuses: [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 4, name: 'Resolved' }, { id: 5, name: 'Closed' }],
  fieldOptions: { category: ['Hardware', 'Software'] }, truncated: [],
};
/** The Freshdesk connection (`desk-1`): no departments or workspaces, but companies and products. */
const FRESHDESK_METADATA = { ...FRESH_METADATA, departments: [], workspaces: [],
  companies: [{ id: 31, name: 'Acme' }, { id: 32, name: 'Globex' }], products: [{ id: 41, name: 'Alpha' }, { id: 42, name: 'Beta' }] };

/**
 * Answers in the browser the dashboard requests that the server would forward to Jira or Freshworks (the rule editor's
 * metadata), so the wizard shows projects, fields and statuses while nothing reaches a provider.
 */
export async function stubProviderMetadata(context: BrowserContext): Promise<void> {
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  const answers: Array<[RegExp, unknown]> = [
    [/^\/api\/jira\/projects$/, { projects: [{ id: '10000', key: 'SD', name: 'Service Desk', projectTypeKey: 'service_desk' }], truncated: false }],
    [/^\/api\/jira\/issuetypes$/, { issueTypes: JIRA_ISSUE_TYPES }],
    [/^\/api\/jira\/statuses$/, { statuses: JIRA_STATUSES }],
    [/^\/api\/jira\/priorities$/, { priorities: JIRA_PRIORITIES }],
    [/^\/api\/jira\/project\/[^/]+\/details$/, {
      fields: [
        { id: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
        { id: 'description', name: 'Description', schema: { type: 'string', system: 'description' } },
        { id: 'customfield_10010', name: 'Category', custom: true, schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' } },
      ],
      issueTypes: JIRA_ISSUE_TYPES, statuses: JIRA_ISSUE_TYPES.map(type => ({ name: type.name, statuses: JIRA_STATUSES })), projectStatuses: JIRA_STATUSES, priorities: JIRA_PRIORITIES,
      assignableUsers: [{ accountId: 'smoke-user-1', displayName: 'Smoke Agent', emailAddress: 'agent@smoke.invalid' }],
      assignableUsersTruncated: false,
    }],
    [/^\/api\/jira\/createmeta$/, CREATE_META],
    [/^\/api\/fresh\/metadata$/, FRESH_METADATA],
  ];
  await context.route(url => url.pathname.startsWith('/api/jira/') || url.pathname.startsWith('/api/fresh/'), route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/fresh/metadata' && searchParams.get('connectionId') === 'desk-1') return route.fulfill(json(FRESHDESK_METADATA));
    const answer = route.request().method() === 'GET' ? answers.find(([pattern]) => pattern.test(pathname)) : undefined;
    return answer ? route.fulfill(json(answer[1])) : route.fallback();
  });
}

const CHECKED_AT = new Date(Date.now() - 3_600_000).toISOString();
const METADATA_CHECK: MetadataCheck = {
  checkedAt: CHECKED_AT,
  requests: 14,
  catalogues: [
    { catalogue: 'jiraStatuses', title: 'Jira statuses', status: 'CHECKED', reason: null, readAt: CHECKED_AT },
    { catalogue: 'jiraOptions', title: 'Jira field options', status: 'PARTIAL', readAt: CHECKED_AT,
      reason: 'Not on the create screen of Task, so the options were not checked: customfield_10010_with_a_very_long_identifier_without_spaces.' },
    { catalogue: 'freshFields', title: 'Freshworks ticket fields', status: 'CHECKED', reason: null, readAt: CHECKED_AT },
    { catalogue: 'freshAgents', title: 'Freshworks agents', status: 'NOT_CHECKED', reason: 'Access was refused (HTTP 403).',
      readAt: new Date(Date.now() - 2 * 86_400_000).toISOString() },
  ],
  findings: [
    { catalogue: 'jiraStatuses', setting: 'Status row 2 (Done \u27f7 5)', stage: 'statuses',
      message: 'Jira project SD has no status "Done" for the issue type Task.', action: 'Choose another Jira status' },
    { catalogue: 'jiraStatuses', setting: 'Priority row 1 (High \u27f7 3)', stage: 'priorities', message: 'Jira has no priority "High".', action: 'Choose another priority' },
    { catalogue: 'jiraOptions', setting: 'Field mapping 1 (customfield_10010 \u27f7 category)', stage: 'fields',
      message: 'Jira has no field customfield_10010.', action: 'Choose another field or remove the row' },
    { catalogue: 'freshFields', setting: 'Freshworks group', stage: 'general', message: 'Freshworks has no group with the ID 123456789012.', action: 'Choose another group' },
    { catalogue: 'freshAgents', setting: 'Fallback Freshworks agent', stage: 'features',
      message: 'The agent with the ID 7 is deactivated.', action: 'Choose an active agent' },
    { catalogue: 'freshFields', setting: 'Filter on the ticket field cf_very_long_custom_field_name_without_any_spaces_at_all', stage: 'filters',
      message: 'Freshworks has no ticket field cf_very_long_custom_field_name_without_any_spaces_at_all.', action: 'Remove the condition' },
  ],
};

/**
 * The database of the dashboard smoke suite: enough rows that every tab, dialog and wizard stage has something to show.
 * Credentials point at `.invalid` hosts and sync is paused for maintenance, so the server never polls or contacts a
 * provider. Written with `encryptionKey`, so a server started without it cannot read the credentials.
 */
export function seedSmokeDatabase(dbPath: string, encryptionKey: string): void {
  const db = new AppDatabase(dbPath, { encryptionKey });
  try {
    addJiraConnection(db, { id: 'jira-1', name: 'Smoke Jira', config: { baseUrl: 'https://smoke-jira.invalid' } });
    addFreshConnection(db, { id: 'fresh-1', name: 'Smoke Freshservice', config: { domain: 'smoke-fresh.invalid' } });
    addFreshConnection(db, { id: 'desk-1', name: 'Smoke Freshdesk', config: { platform: 'freshdesk', domain: 'smoke-desk.invalid' } });
    db.saveIntegration(rule('rule-1', 'Service desk incidents', true));
    db.saveIntegration(rule('rule-2', 'Hardware requests', false));
    // A second Jira connection to the same site and a rule on it: the topology map shows one site frame with two
    // connections, and rule-1 and rule-2 stay between the same two nodes.
    addJiraConnection(db, { id: 'jira-2', name: 'Operations Jira', config: { baseUrl: 'https://smoke-jira.invalid' } });
    db.saveIntegration({ ...rule('rule-3', 'Platform operations', true), jiraConnectionId: 'jira-2', jiraProjectKey: 'OPS' });
    pinRuleOrder(db);

    // Folders and tags of the Sync rules page (JFSHD-179): rule-3 has neither.
    const operations = db.createRuleFolder('Operations');
    const support = db.createRuleFolder('Support');
    db.setRuleOrganization('rule-1', { folderId: operations.id, tags: ['eu', 'prod'] });
    db.setRuleOrganization('rule-2', { folderId: support.id, tags: ['prod'] });

    const now = new Date().toISOString();
    db.saveSyncLink({ id: 'link-1', integrationId: 'rule-1', jiraIssueId: '10001', jiraIssueKey: 'SD-1', freshTicketId: 101, lastSyncedAt: now });
    db.saveSyncLink({ id: 'link-2', integrationId: 'rule-1', jiraIssueId: '10002', jiraIssueKey: 'SD-2', freshTicketId: 102, lastSyncedAt: now,
      metadata: { creationRecoveryNeedsReview: true } });
    db.saveSyncLink({ id: 'link-3', integrationId: 'rule-1', jiraIssueId: '10003', jiraIssueKey: 'SD-3', freshTicketId: 103, lastSyncedAt: now,
      metadata: { missingRemote: { since: now, error: 'HTTP 404 Not Found' } } });

    for (const [n, status] of [[1, 'SUCCESS'], [2, 'SUCCESS'], [3, 'FAILED'], [4, 'SKIPPED']] as const) {
      db.addLog({ id: `log-${n}`, integrationId: 'rule-1', jiraKey: `SD-${n}`, freshId: 100 + n, triggerSource: 'POLLING',
        action: 'UPDATE_TICKET', status, message: `Smoke log entry ${n}`, error: status === 'FAILED' ? 'HTTP 500 from Freshservice' : undefined });
    }

    // One waiting job and one that used up the 12 attempts of an outage (an Inbox item).
    db.enqueuePollingEntities('rule-1', 'JIRA_TO_FRESH', ['SD-4', 'SD-5']);
    (db as unknown as { db: { prepare(sql: string): { run(): unknown } } }).db
      .prepare(`UPDATE queue_jobs SET status = 'FAILED', attempts = 12, retry_budget = 12, last_error = 'HTTP 500 from Freshservice'
        WHERE json_extract(payload, '$.jiraKey') = 'SD-4'`).run();

    // An unlinked pair of rule-1 (both sides ignored) and the same ticket number ignored under rule-3.
    const insertIgnored = (db as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
      .prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id, counterpart, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insertIgnored.run('ignored-1', 'rule-1', 'JIRA', 'jira-1', 'SD-7', '10007', '107', 'unlinked by an operator');
    insertIgnored.run('ignored-2', 'rule-1', 'FRESH', 'fresh-1', '107', null, 'SD-7', 'unlinked by an operator');
    insertIgnored.run('ignored-3', 'rule-3', 'FRESH', 'fresh-1', '107', null, 'OPS-7', 'unlinked by an operator');

    db.createMigrationTask({ id: 'migration-1', integrationId: 'rule-1', direction: 'JIRA_TO_FRESH', query: 'project = SD',
      totalItems: 2, processedItems: 2, successItems: 1, failedItems: 1, status: 'COMPLETED', errors: ['SD-9: HTTP 500'],
      diagnostics: [
        { itemKey: 'SD-8', status: 'SYNCED', reason: 'Created ticket 108', timestamp: now },
        { itemKey: 'SD-9', status: 'FAILED', reason: 'HTTP 500', timestamp: now },
      ], createdAt: now, updatedAt: now });

    db.createNotification({ name: 'Smoke webhook', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.smoke.invalid/alert',
      notifyOnFailure: true, notifyOnPermanentFailOnly: false });
    // The stored settings check of rule-1 (an Inbox item and a health problem): six findings, so the Inbox row folds one,
    // and every catalogue state. Stored after the last rule and connection change, so it counts as current.
    const basis = db.metadataBasis('rule-1')!;
    db.saveMetadataCheck('rule-1', basis, METADATA_CHECK, '2999-01-01T00:00:00.000Z');
    setMaintenancePaused(db, true);
  } finally {
    db.close();
  }
}

function rule(id: string, name: string, enabled: boolean): IntegrationRule {
  return {
    id, name, enabled, jiraConnectionId: 'jira-1', freshConnectionId: 'fresh-1',
    jiraProjectKey: 'SD', jiraIssueType: 'Task', freshTicketType: 'Incident',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
    userSync: { autoMapByEmail: true, userMappings: [] },
    fieldMappings: [{ jiraField: 'customfield_10010', freshField: 'category', direction: 'BIDIRECTIONAL' }],
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: false, syncAttachments: true, syncInlineImages: false,
    createdAt: '', updatedAt: '',
  };
}
