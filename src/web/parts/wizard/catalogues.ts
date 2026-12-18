// Fallback catalogues of the rule editor, shown while (or when) the connection's metadata cannot be loaded.
import type { FieldOption, FreshStatus } from './types.js';

/** Ticket form field names that differ from the key the same value has on a ticket (the key the API reads and writes). */
const FORM_FIELD_KEYS: Record<string, string> = {
  requester: 'requester_id', ticket_type: 'type', group: 'group_id', responder: 'responder_id', agent: 'responder_id',
  department: 'department_id', company: 'company_id', product: 'product_id'
};

/**
 * The ticket key of a form field (`group` -> `group_id`); any other name is its own key. A custom field always keeps its
 * name: Freshservice custom fields have no `cf_` prefix, so one can be named `product` (Project Pitfalls §32).
 */
export function freshTicketKey(name: string, custom = false): string {
  return !custom && Object.hasOwn(FORM_FIELD_KEYS, name) ? FORM_FIELD_KEYS[name] : name;
}

export const defaultJiraFields: FieldOption[] = [
  { id: 'summary', name: 'Summary / Title' },
  { id: 'description', name: 'Description' },
  { id: 'status', name: 'Status' },
  { id: 'priority', name: 'Priority' },
  { id: 'assignee', name: 'Assignee' },
  { id: 'reporter', name: 'Reporter' },
  { id: 'labels', name: 'Labels' },
  { id: 'components', name: 'Components' },
  { id: 'environment', name: 'Environment' },
  { id: 'duedate', name: 'Due date' },
  { id: 'key', name: 'Issue Key (Readonly)' },
  { id: 'customfield_10185', name: 'Freshservice ticket ID' },
  { id: 'customfield_10191', name: 'Category' },
  { id: 'customfield_10180', name: 'Group' },
  { id: 'customfield_10195', name: 'Third-Party Vendor' },
  { id: 'customfield_10010', name: 'Affected services' },
  { id: 'customfield_10011', name: 'Affected hardware' },
  { id: 'customfield_10012', name: 'Approver groups' }
];

/**
 * Ticket keys (as `classifyFreshField` returns them) only Freshservice has: left out of the fallback list on a Freshdesk
 * connection, and warned about in a mapping or a resolve field of a Freshdesk rule (`wizardWarnings.ts`).
 */
export const FRESHSERVICE_ONLY_FIELD_IDS = ['category', 'sub_category', 'item_category', 'urgency', 'impact', 'workspace_id', 'department_id', 'resolution_notes'];

/**
 * Ticket keys (as `classifyFreshField` returns them) only Freshdesk has: warned about in a mapping or a resolve field of a
 * Freshservice rule (`wizardWarnings.ts`).
 */
export const FRESHDESK_ONLY_FIELD_IDS = ['company_id', 'product_id'];

export const defaultFreshFields: FieldOption[] = [
  { id: 'subject', name: 'Subject / Title' },
  { id: 'description', name: 'Description' },
  { id: 'status', name: 'Status' },
  { id: 'priority', name: 'Priority' },
  { id: 'responder_id', name: 'Agent / Assignee' },
  { id: 'requester_id', name: 'Requester / Reporter' },
  { id: 'group_id', name: 'Group' },
  { id: 'department_id', name: 'Department' },
  { id: 'category', name: 'Category' },
  { id: 'sub_category', name: 'Sub Category' },
  { id: 'item_category', name: 'Item Category' },
  { id: 'urgency', name: 'Urgency' },
  { id: 'impact', name: 'Impact' },
  { id: 'due_by', name: 'Due by' },
  { id: 'thirdparty_ticket_id', name: 'Third-Party Ticket ID' },
  { id: 'cf_vendor', name: 'Third-Party Vendor' }
];

export const defaultJiraProjects = [
  { key: 'ISM', name: 'IT Service Management' },
  { key: 'IT', name: 'IT Support' },
  { key: 'SD', name: 'Service Desk' },
  { key: 'PROJ', name: 'Main Project' }
];

export const defaultJiraIssueTypes = [
  { id: 'task', name: 'Task', subtask: false },
  { id: 'service_request', name: '[System] Service request', subtask: false },
  { id: 'incident', name: '[System] Incident', subtask: false },
  { id: 'change', name: '[System] Change', subtask: false },
  { id: 'problem', name: '[System] Problem', subtask: false },
  { id: 'bug', name: 'Bug', subtask: false },
  { id: 'story', name: 'Story', subtask: false },
  { id: 'subtask', name: 'Sub-task', subtask: true }
];

export const defaultJiraStatuses = [
  { name: 'To Do', category: 'To Do' },
  { name: 'In Progress', category: 'In Progress' },
  { name: 'Done', category: 'Done' },
  { name: 'Open', category: 'To Do' },
  { name: 'Pending', category: 'In Progress' },
  { name: 'Waiting for support', category: 'In Progress' },
  { name: 'Waiting for customer', category: 'In Progress' },
  { name: 'Under Review', category: 'In Progress' },
  { name: 'Resolved', category: 'Done' },
  { name: 'Closed', category: 'Done' },
  { name: 'Cancelled', category: 'Done' }
];

export const defaultJiraPriorities = [
  { name: 'Lowest' },
  { name: 'Low' },
  { name: 'Medium' },
  { name: 'High' },
  { name: 'Highest' },
  { name: 'Blocker' }
];

/** The Freshworks default statuses; custom statuses (code 6 and up) come only from the connection's metadata. */
export const defaultFreshStatuses: FreshStatus[] = [
  { id: 2, name: 'Open' },
  { id: 3, name: 'Pending' },
  { id: 4, name: 'Resolved' },
  { id: 5, name: 'Closed' }
];
