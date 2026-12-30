// Types of the rule editor (wizard). The form keeps values the way its inputs hold them: ids as strings,
// '' for unset, and editor-only fields (`isCustom`, `isFreshCustom`, `_auto`, `reason`) on mapping rows, stripped on save.
import type { FreshResolveField, JiraTransitionField, JiraTransitionPath, LinkedSweepConfig } from '../../dto.js';
import type { RemoteDeletePolicy } from '../../../types/index.js';
import type { JiraFieldSchema } from '../../wizardWarnings.js';

/** An id/name pair of a picker (fields, departments, groups, companies, products, workspaces, issue types). */
export interface IdName {
  id: string | number;
  name: string;
  [key: string]: unknown;
}

/** A Jira or Freshworks field of the field pickers. */
export interface FieldOption {
  id: string;
  name: string;
  /** Jira fields only: the field's schema from GET /rest/api/3/field (read by the pre-save warnings). */
  schema?: JiraFieldSchema;
  /** Freshworks fields only: the labels of its choices, with the code for status, priority, urgency, impact, source and product (GET /api/fresh/metadata `fieldOptions`); absent without choices. */
  options?: string[];
  /** Freshworks fields only: true for a custom ticket field of either product (GET /api/fresh/metadata `fields`). */
  custom?: boolean;
  /** Freshworks fields only: true for a Freshservice date field whose value holds a time (`date_only: false`). */
  timed?: boolean;
  [key: string]: unknown;
}

/** A Jira user the project can assign (GET /api/jira/project/:key/details `assignableUsers`). */
export interface JiraUserOption {
  accountId: string;
  displayName: string;
  /** Often hidden by the user's Atlassian privacy settings: '' then. */
  email: string;
}

/** A Freshworks agent (GET /api/fresh/metadata `agents`): Freshservice names and e-mail, or Freshdesk `contact`. */
export interface FreshAgentOption {
  id: number;
  name: string;
  email: string;
}

/**
 * One row of `userSync.userMappings` as the form holds it: the ids as typed (the save sends the agent id as a number)
 * and the names and e-mails filled in from the pickers. The e-mails take part in matching (`userMapping.ts`).
 */
export interface UserMappingRow {
  jiraAccountId: string;
  jiraEmail?: string;
  jiraDisplayName?: string;
  freshUserId: number | string;
  freshEmail?: string;
  freshName?: string;
}

export interface StatusRow {
  jiraStatus: string;
  freshStatus: string;
  /** BIDIRECTIONAL when unset. */
  direction?: string;
  isCreationDefault: boolean;
  isCustom?: boolean;
  /** The Freshworks status is typed as a number instead of picked from the list. */
  isFreshCustom?: boolean;
  [key: string]: unknown;
}

export interface PriorityRow {
  jiraPriority: string;
  freshPriority: number;
  /** BIDIRECTIONAL when unset. */
  direction?: string;
  isCustom?: boolean;
  [key: string]: unknown;
}

/** A Freshworks ticket status: its code and label. */
export interface FreshStatus {
  id: number;
  name: string;
}

export interface ValueMappingRow {
  from: string;
  to: string;
  [key: string]: unknown;
}

export interface FieldRow {
  jiraField: string;
  freshField: string;
  direction: string;
  syncOnCreate?: boolean;
  syncOnUpdate?: boolean;
  valueMapping?: ValueMappingRow[];
  /** When the row applies (the server's FieldMappingCondition, with the nodes as the editor holds them). */
  condition?: FieldRowCondition;
  [key: string]: unknown;
}

export interface FilterCondition {
  field: string;
  operator: string;
  value: string;
}

export interface FilterGroup {
  match: string;
  conditions: FilterNode[];
}

export type FilterNode = FilterCondition | FilterGroup;
export type FilterSide = 'jiraFilters' | 'freshFilters';
export type FilterScopeName = 'all' | 'newItems' | 'synced';
/** A node list the tree editor works on: a trigger filter scope, or one side of the open field mapping's condition. */
export type FilterListName = FilterScopeName | 'condition';
/** Per side, the conditions on the record the value of a field mapping comes from. */
export type FieldRowCondition = Partial<Record<FilterSide, FilterNode[]>>;
export type EditorFilterScope = Record<FilterScopeName, FilterNode[]>;
export type EditorTriggerFilters = Record<FilterSide, EditorFilterScope>;

/** One render row of a filter tree: a condition, or the start or end of a group. */
export interface FilterRow {
  type: 'group' | 'groupEnd' | 'condition';
  node: FilterNode;
  path: number[];
  depth: number;
}

/** The rule being edited in the wizard. */
export interface WizardForm {
  id?: string;
  name?: string;
  /** The config slug as typed (JFSHD-165); the save sends it trimmed, and a blank one as null (removes it). */
  slug?: string | null;
  enabled?: boolean;
  jiraProjectKey?: string;
  jiraIssueType?: string;
  jiraConnectionId?: string | null;
  freshConnectionId?: string | null;
  freshTicketType?: string;
  freshDepartmentId?: number | string;
  freshGroupId?: number | string;
  freshCompanyId?: number | string;
  freshProductId?: number | string;
  freshWorkspaceId?: number | string;
  direction?: string;
  conflictResolution?: string;
  statusMappings: StatusRow[];
  priorityMappings: PriorityRow[];
  fieldMappings: FieldRow[];
  freshResolveFields: FreshResolveField[];
  jiraTransitionFields: JiraTransitionField[];
  jiraTransitionPaths: JiraTransitionPath[];
  freshClosedStatuses: number[];
  onRemoteDelete?: RemoteDeletePolicy;
  /** The targets of CLOSE_COUNTERPART as typed ('' for none); the save sends the status code as a number. */
  remoteDeleteClose: { jiraStatus: string; freshStatus: string; addNote: boolean };
  onCommentDelete?: 'IGNORE' | 'MARK_DELETED';
  triggerFilters?: EditorTriggerFilters;
  /** Jira issues sync to Freshworks only when they match this JQL as well; '' or missing: no JQL filter. */
  filterJiraJql?: string;
  userSync: {
    autoMapByEmail?: boolean;
    userMappings?: UserMappingRow[];
    fallbackJiraAccountId?: string;
    /** The agent id as typed ('' for none); the save sends a number or leaves it out. */
    fallbackFreshUserId?: number | string;
    [key: string]: unknown;
  };
  issueLinking: { syncRemoteLinks?: boolean; freshCustomFieldForJiraLink?: string; [key: string]: unknown };
  subtaskSync: { enabled?: boolean; jiraSubtaskTypeName?: string; direction?: string; [key: string]: unknown };
  jiraCustomFieldForTicketId?: string;
  freshCustomFieldForIssueKey?: string;
  linkedSweep: Partial<LinkedSweepConfig>;
  /** Create-only title templates as typed; a blank one is left out by the save. */
  titleTemplates: { freshSubject?: string; jiraSummary?: string };
  /** Comment headers: absent is the default header, false no header, a string a custom header. */
  commentHeaderTemplates: { freshNote?: string | false; jiraComment?: string | false };
  /** The labels <-> tags filter; mode '' is Off (the save sends null). */
  labelTagFilter: { mode: '' | 'ALLOW' | 'DENY'; patterns: string[] };
  resyncChecks?: boolean;
  pollingIntervalSeconds?: number;
  /** The schedule's IANA time zone as typed; '' is UTC (the save sends null). */
  scheduleTimezone?: string;
  /** The weekday toggles, 0 = Sunday … 6 = Saturday; the save derives `workingOnWeekends` from them. */
  workingDays?: number[];
  /** Holiday dates `YYYY-MM-DD`, sorted. */
  holidayDates?: string[];
  [key: string]: unknown;
}

export interface JiraProject {
  id?: string;
  key: string;
  name: string;
  projectTypeKey?: string;
}

export interface JiraIssueType {
  id: string;
  name: string;
  subtask: boolean;
}

export interface JiraStatus {
  id?: string;
  name: string;
  category?: string;
}

export interface JiraPriority {
  id?: string;
  name: string;
}

/** A starter rule of GET /api/integrations/templates. */
export interface RuleTemplate {
  id: string;
  name?: string;
  rule?: Record<string, unknown>;
  freshTicketType?: string;
  jiraIssueTypeCandidates?: string[];
  /** The Freshworks products the template suits; absent: both. */
  platforms?: Array<'freshservice' | 'freshdesk'>;
  [key: string]: unknown;
}

/** A suggestion of POST /api/integrations/auto-map that was not added, with the reason. */
export interface AutoMapSkip {
  side: string;
  field?: string;
  value?: string;
  reason: string;
}

/** Response of POST /api/integrations/auto-map. */
export interface AutoMapResult {
  fieldMappings?: FieldRow[];
  statusMappings?: Array<{ jiraStatus: string; freshStatus: string | number; isCreationDefault?: boolean }>;
  priorityMappings?: Array<{ jiraPriority: string; freshPriority: string | number }>;
  skipped?: AutoMapSkip[];
}
