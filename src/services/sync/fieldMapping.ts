import type { FieldMapping, TriggerFilterNode } from '../../types/index.js';

export type MappingDirection = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

/** Canonical top-level Freshworks ticket fields supported by the sync mapper. */
const standardFields: Record<string, string> = {
  groupid: 'group_id', group_id: 'group_id', departmentid: 'department_id', department_id: 'department_id',
  responderid: 'responder_id', responder_id: 'responder_id', requesterid: 'requester_id', requester_id: 'requester_id',
  email: 'email', requester_email: 'email', category: 'category', sub_category: 'sub_category',
  subcategory: 'sub_category', item_category: 'item_category', itemcategory: 'item_category',
  status: 'status', priority: 'priority', type: 'type', source: 'source', urgency: 'urgency', impact: 'impact',
  workspace_id: 'workspace_id', company_id: 'company_id', product_id: 'product_id', tags: 'tags',
  resolution_notes: 'resolution_notes'
};

/**
 * An explicit custom_fields prefix allows custom fields with standard-looking names. It does not know the product: a standard
 * name the connection's product lacks is still sent top-level, and the rule editor warns about it (`src/web/wizardWarnings.ts`,
 * Project Pitfalls §43).
 */
export function classifyFreshField(field: string): { kind: 'standard' | 'custom'; key: string } {
  const trimmed = field.trim();
  const explicit = trimmed.match(/^custom_fields\.(.+)$/i);
  if (explicit) return { kind: 'custom', key: explicit[1] };
  const key = standardFields[trimmed.toLowerCase()];
  return key ? { kind: 'standard', key } : { kind: 'custom', key: trimmed };
}

/**
 * The Freshworks field a mapping names, the same string for every spelling of it (`title` and `subject`, `cf_x` and
 * `custom_fields.cf_x`): `subject`, `description`, `standard.<key>` or `custom.<key>`. The counterpart of {@link jiraTargetField}.
 */
export function freshTargetField(freshField: string): string {
  if (freshField === 'subject' || freshField === 'title') return 'subject';
  if (freshField === 'description') return 'description';
  const { kind, key } = classifyFreshField(freshField);
  return `${kind}.${key}`;
}

/** Whether a Jira field key (of a field mapping or a snapshot) reads the issue status: `status`, `status.name`, `fields.status`. */
export const isJiraStatusField = (key: string): boolean => /^(?:fields\.)?status(?:\.|$)/.test(key);

/** The condition a mapping has in `direction`, checked on the record its value comes from; empty when it always applies. */
export function mappingCondition(mapping: Pick<FieldMapping, 'condition'>, direction: MappingDirection): TriggerFilterNode[] {
  return (direction === 'JIRA_TO_FRESH' ? mapping.condition?.jiraFilters : mapping.condition?.freshFilters) ?? [];
}

/**
 * Whether a mapping writes its field in `direction`: it runs that way, its create or update switch is on, and the run's
 * record meets its condition (`ruleForRecord`). On a stored rule, which knows no record, a condition counts as met.
 */
export function isActiveMapping(mapping: Pick<FieldMapping, 'direction' | 'syncOnCreate' | 'syncOnUpdate' | 'conditionUnmet'>, direction: MappingDirection, isCreate: boolean): boolean {
  return mapping.direction !== (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')
    && (isCreate ? mapping.syncOnCreate : mapping.syncOnUpdate) !== false && mapping.conditionUnmet !== direction;
}

/**
 * Why a mapping takes no condition in `direction`, or null when it does: the mapping does not run that way, so nothing would
 * check it, or it writes the title or the description, whose files, markers and required values have paths of their own
 * (Project Pitfalls §57). The API refuses such a condition and the rule editor does not offer it.
 */
export function conditionRefusal(mapping: Pick<FieldMapping, 'jiraField' | 'freshField' | 'direction'>, direction: MappingDirection): 'DIRECTION' | 'TITLE_OR_DESCRIPTION' | null {
  if (mapping.direction === (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')) return 'DIRECTION';
  const target = direction === 'JIRA_TO_FRESH' ? freshTargetField(mapping.freshField) : jiraTargetField(mapping.jiraField);
  return ['subject', 'summary', 'title', 'description'].includes(target) ? 'TITLE_OR_DESCRIPTION' : null;
}

/**
 * The mapping that owns a field in `direction`: an active one of that direction (or bidirectional), else one whose
 * create/update switch is off or whose condition the record does not meet (it still owns the field, so the handler's
 * default sync stays off), else a mapping of
 * the opposite direction that pairs the same fields the handlers sync by default (a one-way `summary -> subject`
 * keeps the other direction from writing that pair). An opposite mapping into another field (Jira status mirrored
 * into a Freshworks custom field) owns nothing here.
 */
export function findPreferredFieldMapping(
  mappings: FieldMapping[],
  direction: MappingDirection,
  isCreate: boolean,
  predicate: (m: FieldMapping) => boolean
): FieldMapping | undefined {
  const opposite = direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  const candidates = mappings.filter(predicate);
  return candidates.find(m => isActiveMapping(m, direction, isCreate))
    ?? candidates.find(m => m.direction !== opposite)
    ?? candidates.find(isDefaultFieldPair);
}

/**
 * The rows of a stored rule that can write one field in `direction`, in list order: the active ones up to and including the
 * first without a condition. Which of them writes is known only for a record. `predicate` selects the rows into the field.
 */
export function possibleWriters<T extends Pick<FieldMapping, 'direction' | 'syncOnCreate' | 'syncOnUpdate' | 'conditionUnmet' | 'condition'>>(mappings: T[], direction: MappingDirection, isCreate: boolean, predicate: (m: T) => boolean): T[] {
  const active = mappings.filter(m => predicate(m) && isActiveMapping(m, direction, isCreate));
  const always = active.findIndex(m => !mappingCondition(m, direction).length);
  return always < 0 ? active : active.slice(0, always + 1);
}

/**
 * The Jira field a mapping names: without `fields.`, and a property of the status, priority or assignee (`status.name`,
 * `assignee.accountId`) as that field, since Jira writes none of those properties on its own (Project Pitfalls §31).
 */
export function jiraTargetField(jiraField: string): string {
  const canonical = jiraField.replace(/^fields\./, '');
  const root = canonical.split('.')[0];
  return root === 'status' || root === 'priority' || root === 'assignee' ? root : canonical;
}

/** True when a mapping's Jira field is the issue key ("key" or Jira's /field id "issuekey", optionally prefixed with "fields."). */
export function isJiraIssueKeyField(jiraField: string): boolean {
  const canonical = jiraField.replace(/^fields\./, '').toLowerCase();
  return canonical === 'key' || canonical === 'issuekey';
}

/** True when a mapping pairs a Jira field with the Freshworks field the handlers sync it with when no mapping exists. */
function isDefaultFieldPair(mapping: FieldMapping): boolean {
  const jira = jiraTargetField(mapping.jiraField);
  const fresh = mapping.freshField.trim();
  if (jira === 'summary' || jira === 'title') return fresh === 'subject' || fresh === 'title';
  if (jira === 'description') return fresh === 'description';
  const classified = classifyFreshField(fresh);
  if (classified.kind !== 'standard') return false;
  if (jira === 'status' || jira === 'priority') return classified.key === jira;
  return jira === 'assignee' && classified.key === 'responder_id';
}
