/** Field extraction and Jira/Freshworks custom-field mapping helpers. */
import { adfToHtml, adfToText, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssueFields, ValueMapping } from '../../types/index.js';
import { classifyFreshField } from './fieldMapping.js';
import { filterLabelTags, isLabelTagMapping } from './labelTagMerge.js';

/** Splits a value-mapping entry such as `Gold (ID: 10257)` into its label and id. */
export function extractIdAndLabel(str: string): { id?: string; label?: string } {
  if (!str) return {};
  const match = String(str).match(/^(.*?)\s*\(ID:\s*([^)]+)\)\s*$/i);
  if (match) {
    return { label: match[1].trim(), id: match[2].trim() };
  }
  return {};
}

export function jiraMappedPriority(value: any): { name: string } | { id: string } | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'object') {
    if (value.id != null) return { id: String(value.id) };
    if (value.name != null) return { name: String(value.name) };
    throw new Error('Mapped Jira priority requires a name or id');
  }
  const raw = String(value);
  const parsed = extractIdAndLabel(raw);
  return parsed.id ? { id: parsed.id } : /^\d+$/.test(raw) ? { id: raw } : { name: raw };
}

export function jiraMappedAssignee(value: any): { accountId: string } | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'object') {
    if (value.accountId != null) return { accountId: String(value.accountId) };
    throw new Error('Mapped Jira assignee requires an accountId');
  }
  const raw = String(value);
  return { accountId: extractIdAndLabel(raw).id || raw };
}

/** The Jira status a mapping names; undefined (no transition, the other fields still sync) for an empty source value. */
export function jiraMappedStatus(value: any): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  const raw = typeof value === 'object' && value !== null ? value.name : value;
  if (raw === undefined || raw === null || String(raw).trim() === '') throw new Error('Mapped Jira status requires a status name');
  return extractIdAndLabel(String(raw)).label || String(raw);
}

function valueMatches(valStr: string, targetStr: string): boolean {
  if (valStr === undefined || valStr === null || targetStr === undefined || targetStr === null) return false;
  const v = String(valStr).trim().toLowerCase();
  const t = String(targetStr).trim().toLowerCase();
  if (v === t) return true;

  const targetParsed = extractIdAndLabel(targetStr);
  if (targetParsed.id && targetParsed.id.toLowerCase() === v) return true;
  if (targetParsed.label && targetParsed.label.toLowerCase() === v) return true;

  const valParsed = extractIdAndLabel(valStr);
  if (valParsed.id && valParsed.id.toLowerCase() === t) return true;
  if (valParsed.label && valParsed.label.toLowerCase() === t) return true;

  return false;
}

export function applyValueMapping(
  val: any,
  valueMappings: ValueMapping[],
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'
): any {
  if (val === undefined || val === null || val === '') return val;
  const valStr = String(val);

  for (const m of valueMappings) {
    const fromMatches = valueMatches(valStr, m.from);
    const toMatches = valueMatches(valStr, m.to);

    if (!fromMatches && !toMatches) continue;

    const fromHasId = Boolean(extractIdAndLabel(m.from).id);
    const toHasId = Boolean(extractIdAndLabel(m.to).id);

    if (direction === 'JIRA_TO_FRESH') {
      // Target is Fresh
      if (toHasId) return m.to;
      if (fromHasId) return m.from;
      // Default: from is Jira, to is Fresh; only the Jira side maps forward
      if (fromMatches) return m.to;
    } else {
      // FRESH_TO_JIRA: Target is Jira
      if (toHasId) return m.from;
      if (fromHasId) return m.to;
      // Default: to is Fresh, from is Jira; only the Fresh side maps back
      if (toMatches) return m.from;
    }
  }

  return val;
}

export function extractFieldValue(data: any, fieldKey: string): any {
  if (!data || typeof data !== 'object') return undefined;

  const parts = fieldKey.split('.');
  if (parts.length > 1) {
    const read = (root: any) => parts.reduce((value: any, part: string) => value == null ? undefined : value[part], root);
    for (const root of [data, data.fields, data.custom_fields]) {
      const value = read(root);
      if (value !== undefined) return value;
    }
    if (parts[0] === 'fields' || parts[0] === 'custom_fields') {
      const value = parts.slice(1).reduce((item: any, part: string) => item == null ? undefined : item[part], data);
      if (value !== undefined) return value;
    }
  }

  // Direct property
  if (data[fieldKey] !== undefined) return data[fieldKey];

  // Inside fields (Jira issue)
  if (data.fields && typeof data.fields === 'object' && data.fields[fieldKey] !== undefined) {
    return data.fields[fieldKey];
  }

  // Inside custom_fields (Freshworks ticket)
  if (data.custom_fields && typeof data.custom_fields === 'object' && data.custom_fields[fieldKey] !== undefined) {
    return data.custom_fields[fieldKey];
  }

  // Case-insensitive fallback
  const lowerKey = fieldKey.toLowerCase();
  for (const [k, v] of Object.entries(data)) {
    if (k.toLowerCase() === lowerKey) return v;
  }
  if (data.fields && typeof data.fields === 'object') {
    for (const [k, v] of Object.entries(data.fields)) {
      if (k.toLowerCase() === lowerKey) return v;
    }
  }
  if (data.custom_fields && typeof data.custom_fields === 'object') {
    for (const [k, v] of Object.entries(data.custom_fields)) {
      if (k.toLowerCase() === lowerKey) return v;
    }
  }

  return undefined;
}

/**
 * The mapping that owns a field in `direction`: an active one of that direction (or bidirectional), else one whose
 * create/update switch is off (it still owns the field, so the handler's default sync stays off), else a mapping of
 * the opposite direction that pairs the same fields the handlers sync by default (a one-way `summary -> subject`
 * keeps the other direction from writing that pair). An opposite mapping into another field (Jira status mirrored
 * into a Freshworks custom field) owns nothing here.
 */
export function findPreferredFieldMapping(
  mappings: FieldMapping[],
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA',
  isCreate: boolean,
  predicate: (m: FieldMapping) => boolean
): FieldMapping | undefined {
  const opposite = direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  const candidates = mappings.filter(predicate);
  return candidates.find(m => m.direction !== opposite && (isCreate ? m.syncOnCreate !== false : m.syncOnUpdate !== false))
    ?? candidates.find(m => m.direction !== opposite)
    ?? candidates.find(isDefaultFieldPair);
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

/** True when a mapping's Jira field is the issue key ("key" or Jira's /field id "issuekey", optionally prefixed with "fields."). */
export function isJiraIssueKeyField(jiraField: string): boolean {
  const canonical = jiraField.replace(/^fields\./, '').toLowerCase();
  return canonical === 'key' || canonical === 'issuekey';
}

export function extractJiraCustomFields(fields: JiraIssueFields | undefined, mappings: FieldMapping[], issueKey?: string): Record<string, any> {
  const custom: Record<string, any> = {};
  if (!fields) return custom;
  for (const m of mappings) {
    if (!m.jiraField) continue;
    const canonical = m.jiraField.replace(/^fields\./, '');
    const value = isJiraIssueKeyField(m.jiraField) && issueKey !== undefined
      ? issueKey
      : extractFieldValue(fields, m.jiraField);
    if (value !== undefined) {
      // Built-in fields can also be mapped. Do not reintroduce raw ADF metadata
      // into the checksum through this second copy of the description.
      custom[m.jiraField] = canonical === 'description'
        ? normalizeDescription(adfToHtml(value)) : value;
    }
  }
  return custom;
}

export function extractFreshCustomFields(ticket: Partial<FreshTicket> | undefined, mappings: FieldMapping[]): Record<string, any> {
  const custom: Record<string, any> = {};
  if (!ticket) return custom;
  for (const m of mappings) {
    if (m.freshField) {
      if (m.freshField === 'description') {
        custom[m.freshField] = normalizeDescription(ticket.description ?? ticket.description_text ?? '');
      } else {
        const value = extractFieldValue(ticket, m.freshField);
        if (value !== undefined) custom[m.freshField] = value;
      }
    }
  }
  return custom;
}

/** Account ids of the Jira users held by fields that `integration` maps Jira -> Freshworks, for `freshAgents`. */
export function mappedJiraUsers(integration: IntegrationRule, jiraFields: JiraIssueFields): Map<string, any> {
  const users = new Map<string, any>();
  for (const mapping of integration.fieldMappings) {
    if (mapping.direction === 'FRESH_TO_JIRA') continue;
    const value = extractFieldValue(jiraFields, mapping.jiraField);
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === 'object' && typeof item.accountId === 'string') users.set(item.accountId, item);
    }
  }
  return users;
}

/**
 * Jira fields shaped for Freshworks. `freshAgents` holds the Freshworks agent of each Jira account id the mapped
 * fields hold (`undefined` when none matches); a Jira user becomes that agent id, and a field whose user has none
 * is left out and named in `skipped` (JFSHD-106).
 */
export function mapCustomFieldsJiraToFresh(
  integration: IntegrationRule,
  jiraFields: JiraIssueFields,
  isCreate: boolean = false,
  issueKey?: string,
  freshAgents: Map<string, number | undefined> = new Map()
): { subject?: string; description?: string; standard: Record<string, any>; custom: Record<string, any>; skipped: Array<{ field: string; jiraField: string; reason: string }> } {
  const res: { subject?: string; description?: string; standard: Record<string, any>; custom: Record<string, any>; skipped: Array<{ field: string; jiraField: string; reason: string }> } = { standard: {}, custom: {}, skipped: [] };

  for (const mapping of integration.fieldMappings) {
    if (mapping.direction === 'FRESH_TO_JIRA') continue;
    if (isCreate && mapping.syncOnCreate === false) continue;
    if (!isCreate && mapping.syncOnUpdate === false) continue;

    let val = extractFieldValue(jiraFields, mapping.jiraField);
    if (val === undefined && mapping.jiraField === 'summary') val = jiraFields['title'];
    if (val === undefined && mapping.jiraField === 'title') val = jiraFields['summary'];
    if (isJiraIssueKeyField(mapping.jiraField) && issueKey) val = issueKey;
    if (val === undefined && isJiraIssueKeyField(mapping.jiraField) && jiraFields['key']) val = jiraFields['key'];

    let unmatchedUser: string | undefined;
    const unwrap = (v: any): any => {
      if (typeof v === 'object' && v !== null && typeof v.accountId === 'string') {
        const agent = freshAgents.get(v.accountId);
        if (agent === undefined) unmatchedUser ??= String(v.displayName ?? v.accountId);
        return agent;
      }
      if (typeof v === 'object' && v !== null && v.value !== undefined) return v.value;
      if (typeof v === 'object' && v !== null && v.name !== undefined) return v.name;
      return v;
    };
    const freshTarget = classifyFreshField(mapping.freshField);
    if (mapping.jiraField.replace(/^fields\./, '') === 'description') {
      val = stripCreationMarkersHtml(adfToHtml(val));
    } else if (val && typeof val === 'object' && val.type === 'doc' && Array.isArray(val.content)) {
      // A Freshworks custom paragraph field holds plain text; HTML would show its tags (JFSHD-106).
      val = freshTarget.kind === 'custom' && mapping.freshField !== 'description' ? adfToText(val).replace(/\n+$/, '') : adfToHtml(val);
    } else if (Array.isArray(val)) {
      val = val.map(unwrap);
    } else {
      val = unwrap(val);
    }
    if (unmatchedUser !== undefined) {
      res.skipped.push({ field: mapping.freshField, jiraField: mapping.jiraField, reason: `no Freshworks agent is mapped to Jira user ${JSON.stringify(unmatchedUser)}` });
      continue;
    }
    // Jira labels the rule's label/tag filter keeps out are not copied, before the value mapping (JFSHD-110).
    if (integration.labelTagFilter && isLabelTagMapping(mapping) && val != null) val = filterLabelTags(val, integration.labelTagFilter);

    if (val === undefined || val === null || val === '') {
      if (isCreate && mapping.defaultValueOnCreate !== undefined) {
        val = mapping.defaultValueOnCreate;
      } else if (mapping.emptyFallback !== undefined) {
        val = mapping.emptyFallback;
      }
    }

    if (val !== undefined && val !== null && val !== '' && mapping.valueMapping && mapping.valueMapping.length > 0) {
      const valueMapping = mapping.valueMapping;
      val = Array.isArray(val) ? val.map(v => applyValueMapping(v, valueMapping, 'JIRA_TO_FRESH')) : applyValueMapping(val, valueMapping, 'JIRA_TO_FRESH');
    }

    if (mapping.freshField === 'subject' || mapping.freshField === 'title') res.subject = val;
    else if (mapping.freshField === 'description') res.description = val;
    else if (val !== undefined) {
      res[freshTarget.kind][freshTarget.key] = val;
    }
  }

  return res;
}

export function mapCustomFieldsFreshToJira(
  integration: IntegrationRule,
  freshTicket: Partial<FreshTicket>,
  isCreate: boolean = false
): { summary?: string; description?: string; system: Record<string, any>; custom: Record<string, any> } {
  const res: { summary?: string; description?: string; system: Record<string, any>; custom: Record<string, any> } = { system: {}, custom: {} };
  // The first active mapping into a Jira field writes it, the one findPreferredFieldMapping gives the handlers for its
  // change detection; a later one into the same field (`status` and `status.name`) is ignored.
  const written = new Set<string>();

  for (const mapping of integration.fieldMappings) {
    if (mapping.direction === 'JIRA_TO_FRESH') continue;
    if (isJiraIssueKeyField(mapping.jiraField)) continue; // Jira key is read-only
    if (isCreate && mapping.syncOnCreate === false) continue;
    if (!isCreate && mapping.syncOnUpdate === false) continue;
    const target = jiraTargetField(mapping.jiraField);
    const owner = target === 'title' ? 'summary' : target;
    if (written.has(owner)) continue;
    written.add(owner);

    let val = extractFieldValue(freshTicket, mapping.freshField);
    if (mapping.freshField === 'description') {
      val = freshTicket.description ?? freshTicket.description_text;
      if (typeof val === 'string') val = stripCreationMarkersHtml(val);
    }
    if (val === undefined && freshTicket.custom_fields) {
      val = freshTicket.custom_fields[mapping.freshField];
    }
    if (val === undefined && (mapping.freshField === 'subject' || mapping.freshField === 'title')) {
      val = freshTicket.subject ?? freshTicket.title;
    }
    // Freshworks tags the rule's label/tag filter keeps out are not copied, before the value mapping (JFSHD-110).
    if (integration.labelTagFilter && isLabelTagMapping(mapping) && val != null) val = filterLabelTags(val, integration.labelTagFilter);

    if (val === undefined || val === null || val === '') {
      if (isCreate && mapping.defaultValueOnCreate !== undefined) {
        val = mapping.defaultValueOnCreate;
      } else if (mapping.emptyFallback !== undefined) {
        val = mapping.emptyFallback;
      }
    }

    if (val !== undefined && val !== null && val !== '' && mapping.valueMapping && mapping.valueMapping.length > 0) {
      const valueMapping = mapping.valueMapping;
      val = Array.isArray(val)
        ? val.map(v => applyValueMapping(v, valueMapping, 'FRESH_TO_JIRA'))
        : applyValueMapping(val, valueMapping, 'FRESH_TO_JIRA');
    }

    if (target === 'summary' || target === 'title') res.summary = val;
    else if (target === 'description') res.description = val;
    else if (['priority', 'assignee', 'status'].includes(target)) res.system[target] = val;
    else if (val !== undefined) res.custom[target] = val;
  }

  return res;
}
