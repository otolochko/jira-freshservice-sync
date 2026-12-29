import type { IntegrationRule } from '../../types/index.js';

/** Fake Jira and Freshworks metadata for the metadata check tests. Not a test file: the runner only picks up *.test.js. */

export const PROJECT = '/rest/api/3/project/PROJ';
export const CREATE_SCREEN = '/rest/api/3/issue/createmeta/PROJ/issuetypes/1';

/** By path without the query: the data, an Error to throw, or a function answering either. A missing path is a 404. */
export type World = Record<string, unknown>;
type Answer = (params: Record<string, any>, path: string, signal?: AbortSignal) => unknown;

export function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error('SECRET-PROVIDER-TEXT'), { response: { status, headers, data: { message: 'SECRET-PROVIDER-TEXT' } } });
}

export async function answerFrom(world: World, path: string, params: Record<string, any> = {}, signal?: AbortSignal): Promise<unknown> {
  const key = path.split('?')[0]!;
  let value = key in world ? world[key] : httpError(404);
  if (typeof value === 'function') value = await (value as Answer)(params, path, signal);
  if (value instanceof Error) throw value;
  return structuredClone(value);
}

/** An answer that never comes: it ends only when the request is aborted. */
export const hang: Answer = (_params, _path, signal) => new Promise((_resolve, reject) => {
  // Neither a pending promise nor the timer of AbortSignal.timeout keeps the process alive.
  const alive = setTimeout(() => {}, 5000);
  signal!.addEventListener('abort', () => { clearTimeout(alive); reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })); }, { once: true });
});

export function jiraWorld(): World {
  return {
    '/rest/api/3/myself': { accountId: 'bot' },
    [PROJECT]: { key: 'PROJ', issueTypes: [{ id: '1', name: 'Task' }, { id: '2', name: 'Bug' }, { id: '3', name: 'Sub-task' }] },
    [`${PROJECT}/statuses`]: [{ name: 'Task', statuses: [{ name: 'Open' }, { name: 'Done' }] }, { name: 'Bug', statuses: [{ name: 'Triage' }] }],
    '/rest/api/3/field': [{ id: 'summary' }, { id: 'customfield_100' }],
    [CREATE_SCREEN]: { total: 2, fields: [{ fieldId: 'customfield_100', name: 'Severity', schema: { type: 'option' },
      allowedValues: [{ id: '1', value: 'Low' }, { id: '2', value: 'Retired', disabled: true }] },
    { fieldId: 'priority', name: 'Priority', schema: { type: 'priority' }, allowedValues: [{ id: '3', name: 'High' }] }] },
    // The priorities of the site; the create screen has those of the project.
    '/rest/api/3/priority': [{ id: '3', name: 'High' }, { id: '5', name: 'Trivial' }],
    '/rest/api/3/user/bulk': { values: [{ accountId: 'u1', active: true }] }
  };
}

export function freshserviceWorld(): World {
  return {
    '/api/v2/ticket_form_fields': { ticket_fields: [
      { name: 'status', default_field: true, choices: [{ id: 2, value: 'Open' }, { id: 5, value: 'Closed' }] },
      { name: 'urgency', default_field: true, choices: [{ id: 1, value: 'Low' }, { id: 2, value: 'Medium' }] },
      { name: 'ticket_type', default_field: true, choices: [{ id: 1, value: 'Incident' }, { id: 2, value: 'Change Request' }] },
      { name: 'cf_severity', default_field: false, choices: ['low', 'urgent'] },
      { name: 'cf_country', default_field: false, choices: { Ukraine: ['Kyiv'] }, nested_fields: [{ name: 'cf_city' }] },
      { name: 'cf_note', default_field: false }
    ] },
    '/api/v2/agents': { agents: [{ id: 7, active: true }] },
    '/api/v2/groups': { groups: [{ id: 11 }] },
    '/api/v2/departments': { departments: [{ id: 12 }] },
    '/api/v2/workspaces': { workspaces: [{ id: 13 }] }
  };
}

export function freshdeskWorld(): World {
  return {
    '/api/v2/ticket_fields': [
      { name: 'status', default: true, choices: { 2: ['Open', 'Open'], 5: ['Closed', 'Closed'] } },
      { name: 'product', default: true, choices: { Alpha: 100 } },
      { name: 'ticket_type', default: true, choices: ['Incident', 'Problem'] },
      { name: 'cf_severity', default: false, choices: ['low'] }
    ],
    '/api/v2/agents': [{ id: 7, deactivated: false }],
    '/api/v2/groups': [{ id: 11 }],
    '/api/v2/companies': [{ id: 14 }]
  };
}

export function bareRule(over: Partial<IntegrationRule> = {}): IntegrationRule {
  return {
    id: 'rule-1', name: 'Rule one', enabled: true, jiraProjectKey: 'PROJ', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false }, fieldMappings: [], syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false,
    createdAt: '', updatedAt: '', ...over
  };
}

/** A rule that uses every catalogue of a Freshservice site, with nothing missing in the worlds above. */
export const usedEverywhere: Partial<IntegrationRule> = {
  statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  userSync: { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'u1', freshUserId: 7 }] },
  fieldMappings: [{ jiraField: 'customfield_100', freshField: 'custom_fields.cf_severity', direction: 'BIDIRECTIONAL', valueMapping: [{ from: 'Low', to: 'low' }] }],
  onRemoteDelete: 'CLOSE_COUNTERPART', remoteDeleteClose: { jiraStatus: 'Done', freshStatus: 5 },
  freshClosedStatuses: [5], freshGroupId: 11, freshDepartmentId: 12, freshWorkspaceId: 13
};
