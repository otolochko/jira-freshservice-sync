import assert from 'node:assert/strict';
import { AppDatabase } from '../../db/database.js';
import { SyncEngine } from '../../services/sync/syncEngine.js';
import type { JiraClient } from '../../services/jira/jiraClient.js';
import { descriptionToAdf } from '../../services/jira/adfHelper.js';
import type { FieldMapping, FreshConfig, FreshTicket, IntegrationRule, JiraIssue, JiraIssueFields } from '../../types/index.js';
import { addFreshConnection, addJiraConnection, saveConnectedIntegration } from './connections.js';
import { freshdeskHtml } from './freshResponses.js';

/** Offline provider boundary with real database, sync engine, and Freshworks payload client. */
export function createSyncScenario(platform: FreshConfig['platform'], ticketType: string) {
  const db = new AppDatabase(':memory:');
  const ids = {
    jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://jira.example.invalid' } }),
    freshConnectionId: addFreshConnection(db, { config: { platform, domain: 'fresh.example.invalid' } })
  };
  // Freshdesk has no top-level category (the provider refuses it): the mapping reaches its custom field instead.
  const fieldMappings: FieldMapping[] = [{ jiraField: 'customfield_100', freshField: platform === 'freshdesk' ? 'cf_category' : 'category', direction: 'BIDIRECTIONAL' }];
  if (platform === 'freshservice') {
    fieldMappings.push({ jiraField: 'customfield_101', freshField: 'workspace_id', direction: 'JIRA_TO_FRESH' });
  }
  const rule: IntegrationRule = {
    id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', freshTicketType: ticketType,
    freshGroupId: 23, statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings,
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  };
  saveConnectedIntegration(db, rule, ids);
  const engine = new SyncEngine(db);
  const clients = engine.getClients(rule.id);
  assert.ok(clients);
  const { jiraClient: jira, freshClient: fresh } = clients;

  let issue: JiraIssue & { fields: JiraIssueFields } = { id: '10', key: 'P-1', fields: {
    project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Jira subject',
    description: descriptionToAdf('<p>Jira body</p>'), status: { name: 'Open' }, priority: { name: 'Medium' },
    assignee: null, customfield_100: 'Hardware', customfield_101: '4', updated: '2026-01-01T00:00:00.000Z'
  } };
  let ticket: FreshTicket;
  const posts: Record<string, unknown>[] = [];
  const jiraCreates: Parameters<JiraClient['createIssue']>[0][] = [];
  let jiraUpdates = 0;
  jira.getIssue = async () => structuredClone(issue);
  jira.createIssue = async params => {
    jiraCreates.push(structuredClone(params));
    issue = { id: '50', key: 'P-50', fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, summary: params.summary,
      description: descriptionToAdf(params.description ?? ''), status: { name: 'Open' }, priority: { name: 'Medium' },
      assignee: null, ...params.customFields, updated: '2026-01-01T00:00:01.000Z'
    } };
    return { id: '50', key: 'P-50' };
  };
  jira.validateFieldsAgainstEditMeta = async (_key, fields) => ({ validFields: fields, droppedFields: [] });
  jira.updateIssue = async (_key, fields, description) => {
    jiraUpdates++;
    Object.assign(issue.fields, fields);
    if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : description;
  };
  jira.transitionIssueToStatus = async () => true;

  const readback = () => {
    const saved = structuredClone(ticket);
    return { data: platform === 'freshservice' ? { ticket: saved } : saved };
  };
  /** Freshdesk stores a written description in its own markup. */
  const stored = (body: Partial<FreshTicket>) => platform === 'freshdesk' && typeof body.description === 'string'
    ? { ...body, description: freshdeskHtml(body.description) } : body;
  const transport = {
    post: async (url: string, body: Partial<FreshTicket>) => {
      assert.equal(url, '/api/v2/tickets');
      posts.push(structuredClone(body));
      ticket = { ...stored(body), id: 42, type: platform === 'freshservice' ? 'Incident' : body.type, updated_at: '2026-01-01T00:00:01.000Z' };
      return readback();
    },
    get: async (url: string, options: { params: { include: string } }) => {
      assert.equal(url, `/api/v2/tickets/${ticket.id}`);
      assert.equal(options.params.include, platform === 'freshservice' ? 'conversations,tags' : 'conversations');
      return readback();
    },
    put: async (url: string, body: Partial<FreshTicket>) => {
      assert.equal(url, `/api/v2/tickets/${ticket.id}`);
      Object.assign(ticket, stored(body));
      return readback();
    }
  };
  Object.assign(fresh, { client: transport });
  return {
    db, ids, rule, engine, fresh, posts, jiraCreates,
    get issue() { return issue; },
    get ticket() { return ticket; },
    set ticket(value: FreshTicket) { ticket = value; },
    get jiraUpdates() { return jiraUpdates; }
  };
}
