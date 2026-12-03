// Types of the rule editor (wizard). The form keeps values the way its inputs hold them: ids as strings,
// '' for unset, and editor-only fields (`isCustom`, `isFreshCustom`, `_auto`, `reason`) on mapping rows, stripped on save.
import type { FreshResolveField, JiraTransitionField, JiraTransitionPath, LinkedSweepConfig } from '../../dto.js';
import type { JiraFieldSchema } from '../../wizardWarnings.js';

/** An id/name pair of a picker (fields, departments, groups, issue types). */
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
  [key: string]: unknown;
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
  enabled?: boolean;
  jiraProjectKey?: string;
  jiraIssueType?: string;
  jiraConnectionId?: string | null;
  freshConnectionId?: string | null;
  freshTicketType?: string;
  freshDepartmentId?: number | string;
  freshGroupId?: number | string;
  direction?: string;
  conflictResolution?: string;
  statusMappings: StatusRow[];
  priorityMappings: PriorityRow[];
  fieldMappings: FieldRow[];
  freshResolveFields: FreshResolveField[];
  jiraTransitionFields: JiraTransitionField[];
  jiraTransitionPaths: JiraTransitionPath[];
  freshClosedStatuses: number[];
  triggerFilters?: EditorTriggerFilters;
  /** Jira issues sync to Freshworks only when they match this JQL as well; '' or missing: no JQL filter. */
  filterJiraJql?: string;
  userSync: { autoMapByEmail?: boolean; userMappings?: unknown[]; [key: string]: unknown };
  issueLinking: { syncRemoteLinks?: boolean; [key: string]: unknown };
  subtaskSync: { enabled?: boolean; jiraSubtaskTypeName?: string; [key: string]: unknown };
  linkedSweep: Partial<LinkedSweepConfig>;
  resyncChecks?: boolean;
  pollingIntervalSeconds?: number;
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
