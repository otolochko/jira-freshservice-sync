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

/** Whether a Jira field key (of a field mapping or a snapshot) reads the issue status: `status`, `status.name`, `fields.status`. */
export const isJiraStatusField = (key: string): boolean => /^(?:fields\.)?status(?:\.|$)/.test(key);
