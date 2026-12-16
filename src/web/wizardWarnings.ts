// Pre-save warnings of the rule editor: pure rules over the form, the Jira field catalogue and the create screen.
// They only inform (the save is never blocked) and mirror what the sync engine does at runtime:
// - field types: shapeJiraFieldValue (src/services/sync/jiraFieldShaping.ts) shapes Freshworks values by the Jira
//   field schema; a user picker resolves only through the user mappings, a cascading select gets only its parent
//   option (Project Pitfalls §9);
// - required create fields: buildFreshToJiraCreateInput (src/services/sync/ruleMapping.ts), the create call of
//   freshToJira.ts and JiraClient.createIssue;
// - status and priority rows: src/services/sync/statusPriorityMapping.ts, where the first matching row wins;
// - Freshworks -> Jira status: resolveFreshStatusToJira (statusPriorityMapping.ts) has a fallback only for codes 2-5, and is
//   used only when no field mapping owns the Jira status (systemMapping in ruleMapping.ts);
// - the labels <-> tags filter: isLabelTagMapping (src/services/sync/labelTagMerge.ts), the only mappings it applies to.
import type { JiraCreateMetaFieldInfo } from './dto.js';

export type WizardStage = 'general' | 'features' | 'filters' | 'statuses' | 'priorities' | 'fields';

export interface WizardWarning {
  stage: WizardStage;
  message: string;
}

/** The schema of a Jira field (GET /rest/api/3/field or the create screen). */
export interface JiraFieldSchema {
  type?: string;
  custom?: string;
  items?: string;
}

/** A field of the Jira catalogue the editor loaded for the project. */
export interface WarningJiraField {
  id: string;
  name: string;
  schema?: JiraFieldSchema;
}

/** The parts of the rule (the form or its save payload) the warnings read. */
export interface WarningRule {
  direction?: string;
  jiraIssueType?: string;
  jiraCustomFieldForTicketId?: unknown;
  statusMappings?: Array<{ jiraStatus?: string; freshStatus?: unknown; direction?: string; isCreationDefault?: boolean }>;
  priorityMappings?: Array<{ jiraPriority?: string; freshPriority?: unknown; direction?: string }>;
  fieldMappings?: Array<{ jiraField?: string; freshField?: string; direction?: string; syncOnCreate?: boolean; syncOnUpdate?: boolean;
    defaultValueOnCreate?: unknown; emptyFallback?: unknown; valueMapping?: Array<{ from?: unknown; to?: unknown }> }>;
  userSync?: { userMappings?: unknown[]; fallbackJiraAccountId?: unknown; [key: string]: unknown };
  /** The form's filter (mode '' is Off) or the payload's (null is Off). */
  labelTagFilter?: { mode?: string; patterns?: unknown[] } | null;
}

/** Jira targets the engine writes by its own rules rather than by the field schema: summary, description and the system fields. */
const SHAPED_TARGETS = ['summary', 'title', 'description', 'priority', 'assignee', 'status'];

/**
 * Required create fields a Freshworks -> Jira create always fills, or Jira fills or handles itself: project, issue type
 * and summary are always sent; the description always carries the creation marker; the priority is sent from the
 * priority matrix (default Medium); the reporter defaults to the caller; the status is reached by a transition after the
 * create. A parent is never sent (only subtask sync sets one), so a sub-task issue type that requires it is reported.
 */
const FILLED_ON_CREATE = ['project', 'issuetype', 'summary', 'description', 'priority', 'reporter', 'status'];

/**
 * What a Freshworks -> Jira mapping into a field of this schema leaves out (shapeJiraFieldValue), or null for a type
 * the engine writes in full (or an unknown one). A user picker is resolved only through the user mappings (agent id
 * or e-mail) or a value that already is a Jira account id, so it is reported only for a rule without user mappings.
 */
function partlyWrittenKind(schema: JiraFieldSchema | undefined, hasUserMappings: boolean): 'cascading select' | 'user picker' | null {
  if (!schema) return null;
  if (schema.type === 'option-with-child') return 'cascading select';
  if (!hasUserMappings && (schema.type === 'user' || (schema.type === 'array' && schema.items === 'user'))) return 'user picker';
  return null;
}

/** The Jira field a mapping names, as `jiraTargetField` (fieldMappers.ts) reads it: a property of status, priority or assignee is that field. */
const jiraTarget = (field: string | undefined) => {
  const canonical = String(field ?? '').replace(/^fields\./, '');
  const root = canonical.split('.')[0];
  return root === 'status' || root === 'priority' || root === 'assignee' ? root : canonical;
};
/** The Freshworks standard field `status` or `responder_id` a mapping names (as classifyFreshField reads it), else null. */
const freshStandard = (field: string | undefined): string | null => {
  const key = String(field ?? '').trim().toLowerCase();
  return key === 'status' ? 'status' : key === 'responder_id' || key === 'responderid' ? 'responder_id' : null;
};
/**
 * The Freshworks field with a catalogue of ids the editor loads (groups, departments) that a mapping names, as
 * classifyFreshField reads it, else null. Freshworks takes only a numeric id there.
 */
export function freshIdField(field: string | undefined): 'group_id' | 'department_id' | null {
  const key = String(field ?? '').trim().toLowerCase();
  return key === 'group_id' || key === 'groupid' ? 'group_id' : key === 'department_id' || key === 'departmentid' ? 'department_id' : null;
}
/**
 * The numeric id of a value as normalizeFreshPayload (freshPayload.ts) reads it: `12` or `Name (ID: 12)`; '' without one
 * it accepts (a positive safe integer).
 */
export const freshIdOf = (value: unknown): string => {
  const text = String(value ?? '').trim();
  const id = Number(/^\d+$/.test(text) ? text : /\(ID:\s*(\d+)\)$/i.exec(text)?.[1] ?? NaN);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
};
/** An option value without the `Label (ID: x)` suffix a value mapping may carry (`extractIdAndLabel` in fieldMappers.ts). */
export const optionKey = (value: unknown): string => String(value ?? '').replace(/\s*\(ID:\s*[^)]*\)\s*$/i, '').trim().toLowerCase();
/** True for a value in the `Label (ID: x)` form, the only one applyValueMapping (`extractIdAndLabel`) reads as an id: a bare number is not. */
export const hasLabelledId = (value: unknown): boolean => /\(ID:\s*[^)]+\)\s*$/i.test(String(value ?? ''));
/** The side of an option row applyValueMapping (fieldMappers.ts) sends to Freshworks: `to`, unless only `from` has a labelled id. */
export const sentToFresh = (row: { from?: unknown; to?: unknown }): unknown => !hasLabelledId(row.to) && hasLabelledId(row.from) ? row.from : row.to;
/** A mapping between Jira labels and Freshworks tags, in any direction, as isLabelTagMapping (labelTagMerge.ts) reads it. */
const isLabelTagMapping = (m: { jiraField?: string; freshField?: string }) =>
  (m.jiraField === 'labels' || m.jiraField === 'fields.labels') && m.freshField === 'tags';
const blank = (value: unknown) => value === undefined || value === null || String(value).trim() === '';

/**
 * Status or priority rows that can never be used. A row's Jira -> Freshworks use is shadowed by an earlier row usable
 * Jira -> Freshworks with the same Jira name (case-insensitive); its Freshworks -> Jira use by an earlier row usable
 * Freshworks -> Jira with the same Freshworks code. Only a row shadowed in every direction it takes part in that the rule
 * syncs is reported: several Jira names for one Freshworks code is intended (the first row is the Freshworks -> Jira one).
 */
function unusedRows(
  rows: Array<{ jira: string; fresh: unknown; direction?: string }>,
  ruleDirection: string | undefined,
  usedOnCreate: number,
  label: string,
  stage: WizardStage
): WizardWarning[] {
  const warnings: WizardWarning[] = [];
  rows.forEach((row, index) => {
    if (blank(row.jira) || blank(row.fresh)) return;
    const jiraToFresh = row.direction !== 'FRESH_TO_JIRA' && ruleDirection !== 'FRESH_TO_JIRA';
    const freshToJira = row.direction !== 'JIRA_TO_FRESH' && ruleDirection !== 'JIRA_TO_FRESH';
    if (!jiraToFresh && !freshToJira) return;
    // A row still being filled in is rejected by the save, so it never takes part at runtime.
    const earlier = rows.slice(0, index).filter(r => !blank(r.jira) && !blank(r.fresh));
    // The creation default is used for every ticket created from Jira, whatever its name.
    const shadowedJiraToFresh = index !== usedOnCreate
      && earlier.some(r => r.direction !== 'FRESH_TO_JIRA' && r.jira.trim().toLowerCase() === row.jira.trim().toLowerCase());
    const shadowedFreshToJira = earlier.some(r => r.direction !== 'JIRA_TO_FRESH' && Number(r.fresh) === Number(row.fresh));
    if ((jiraToFresh && !shadowedJiraToFresh) || (freshToJira && !shadowedFreshToJira)) return;
    const name = row.jira.trim();
    const reasons = [
      ...(jiraToFresh ? [`an earlier row already maps Jira ${label} "${name}" to Freshworks`] : []),
      ...(freshToJira ? [`an earlier row already maps Freshworks ${label} ${row.fresh} to Jira`] : [])
    ];
    const title = label.charAt(0).toUpperCase() + label.slice(1);
    warnings.push({ stage, message: `${title} row ${index + 1} (${name} ⟷ ${row.fresh}) is never used: ${reasons.join(' and ')}. The first matching row wins.` });
  });
  return warnings;
}

/**
 * The warnings for a rule: Jira field types a Freshworks -> Jira mapping writes only in part, required Jira create fields a
 * Freshworks -> Jira create leaves empty (only when the create screen is known), status and priority rows that are never
 * used, the status of new Freshworks tickets, Freshworks statuses that never reach Jira, a labels <-> tags filter without a
 * mapping to apply to, and group or department values without the numeric id Freshworks needs. `jiraFields` is the field catalogue with schema (a field without one
 * is skipped); `createMeta` the create screen of the rule's issue type, or null while unknown; `freshStatuses` the statuses of the
 * Freshworks connection, empty while they are not loaded (then no status is reported as uncovered).
 */
export function collectWizardWarnings(rule: WarningRule, jiraFields: WarningJiraField[], createMeta: JiraCreateMetaFieldInfo[] | null, freshStatuses: Array<{ id: number; name: string }> = []): WizardWarning[] {
  const warnings: WizardWarning[] = [];
  const direction = rule.direction;
  const fieldMappings = rule.fieldMappings || [];
  const statusRows = rule.statusMappings || [];

  if (direction !== 'JIRA_TO_FRESH') {
    // a. Field types Freshworks -> Jira writes only in part.
    const hasUserMappings = (rule.userSync?.userMappings || []).length > 0;
    for (const mapping of fieldMappings) {
      if (mapping.direction === 'JIRA_TO_FRESH' || (mapping.syncOnCreate === false && mapping.syncOnUpdate === false)) continue;
      const target = jiraTarget(mapping.jiraField);
      if (!target || SHAPED_TARGETS.includes(target) || ['key', 'issuekey'].includes(target.toLowerCase())) continue;
      const field = jiraFields.find(f => f.id === target);
      const created = createMeta?.find(f => f.fieldId === target);
      const kind = partlyWrittenKind(field?.schema ?? created?.schema, hasUserMappings);
      if (!kind) continue;
      const name = field?.name || created?.name || target;
      const source = mapping.freshField || 'the Freshworks field';
      warnings.push({ stage: 'fields', message: kind === 'cascading select'
        ? `"${name}" (${target}) is a Jira cascading select field. Freshworks → Jira writes only the parent option from ${source}; the child option is never set.`
        : `"${name}" (${target}) is a Jira user picker field. Freshworks → Jira resolves the value of ${source} only through the rule's user mappings (Freshworks agent id or e-mail) or as a Jira account id, and this rule has no user mappings, so any other value is not written (the field is skipped with a log entry).` });
    }

    // b. Required create fields a Freshworks -> Jira create leaves empty.
    if (createMeta) {
      const filled = new Set(FILLED_ON_CREATE);
      if (!blank(rule.jiraCustomFieldForTicketId)) filled.add(String(rule.jiraCustomFieldForTicketId));
      // Freshworks -> Jira assigns from the user mappings (or the fallback account); matching by e-mail is Jira -> Freshworks
      // only. A mapping that owns the assignee (findPreferredFieldMapping: one into it that is not Jira -> Freshworks, even
      // off on create, or the pair assignee <-> responder_id in any direction) replaces them; it fills only when it writes on create.
      const assigneeOwned = fieldMappings.some(m => jiraTarget(m.jiraField) === 'assignee'
        && (m.direction !== 'JIRA_TO_FRESH' || freshStandard(m.freshField) === 'responder_id'));
      if (!assigneeOwned && ((rule.userSync?.userMappings || []).length > 0 || !blank(rule.userSync?.fallbackJiraAccountId))) filled.add('assignee');
      for (const mapping of fieldMappings) {
        if (mapping.direction !== 'JIRA_TO_FRESH' && mapping.syncOnCreate !== false) filled.add(jiraTarget(mapping.jiraField));
      }
      for (const field of createMeta) {
        if (!field.required || field.hasDefaultValue || filled.has(field.fieldId)) continue;
        if (field.fieldId === 'parent') {
          warnings.push({ stage: 'fields', message: `Jira requires a parent to create ${rule.jiraIssueType ? 'a ' + rule.jiraIssueType : 'an issue'}, a sub-task type, but an issue created from Freshworks never has one, so every Freshworks → Jira create fails. Choose an issue type that is not a sub-task.` });
          continue;
        }
        warnings.push({ stage: 'fields', message: `Jira requires "${field.name}" (${field.fieldId}) to create ${rule.jiraIssueType ? 'a ' + rule.jiraIssueType : 'an issue'}, but an issue created from Freshworks leaves it empty, so that create fails. Map a Freshworks field to it (Freshworks → Jira); a default value on create can be set in the field settings.` });
      }
    }
  }

  // A mapping that owns the Freshworks status (resolveJiraToFreshValues, findPreferredFieldMapping: one into it that is not
  // Freshworks -> Jira, or the pair status <-> status in any direction) sets it on create; the status rows are not used then.
  const freshStatusOwned = fieldMappings.some(m => freshStandard(m.freshField) === 'status'
    && (m.direction !== 'FRESH_TO_JIRA' || jiraTarget(m.jiraField) === 'status'));

  // c. Status and priority rows that are never used.
  const usedOnCreate = direction === 'FRESH_TO_JIRA' || freshStatusOwned ? -1 : statusRows.findIndex(r => r.isCreationDefault && r.direction !== 'FRESH_TO_JIRA');
  warnings.push(...unusedRows(statusRows.map(r => ({ jira: String(r.jiraStatus ?? ''), fresh: r.freshStatus, direction: r.direction })),
    direction, usedOnCreate, 'status', 'statuses'));
  warnings.push(...unusedRows((rule.priorityMappings || []).map(r => ({ jira: String(r.jiraPriority ?? ''), fresh: r.freshPriority, direction: r.direction })),
    direction, -1, 'priority', 'priorities'));

  // d. The status of a Freshworks ticket created from Jira (a rule without status rows at all is saved with the default matrix).
  if (direction !== 'FRESH_TO_JIRA' && rule.statusMappings && !freshStatusOwned) {
    const defaults = statusRows.filter(r => r.isCreationDefault && r.direction !== 'FRESH_TO_JIRA');
    if (defaults.length === 0) {
      warnings.push({ stage: 'statuses', message: 'No status row is the default for new Freshworks tickets: a ticket created from Jira gets the status of the first Jira → Freshworks row for the issue\'s Jira status, otherwise one by keyword (progress, doing or review: 3; done, resolved or closed: 4; anything else: 2).' });
    } else if (defaults.length > 1) {
      const first = defaults[0];
      warnings.push({ stage: 'statuses', message: `${defaults.length} status rows are marked as the default for new Freshworks tickets; only the first (row ${statusRows.indexOf(first) + 1}, ${first.jiraStatus} ⟷ ${first.freshStatus}) is used.` });
    }
  }

  // d2. Freshworks statuses outside 2-5 without a Freshworks -> Jira row leave the Jira status unchanged, unless a mapping owns it.
  const jiraStatusOwned = fieldMappings.some(m => jiraTarget(m.jiraField) === 'status'
    && (m.direction !== 'JIRA_TO_FRESH' || freshStandard(m.freshField) === 'status'));
  if (direction !== 'JIRA_TO_FRESH' && !jiraStatusOwned) {
    const uncovered = freshStatuses.filter(s => !(s.id >= 2 && s.id <= 5)
      && !statusRows.some(r => Number(r.freshStatus) === s.id && r.direction !== 'JIRA_TO_FRESH'));
    if (uncovered.length > 0) {
      warnings.push({ stage: 'statuses', message: `Freshworks statuses without a row leave the Jira status unchanged: ${uncovered.map(s => `${s.name} (${s.id})`).join(', ')}` });
    }
  }

  // e. A labels <-> tags filter applies only to a mapping between Jira labels and Freshworks tags.
  const filterMode = rule.labelTagFilter?.mode;
  if ((filterMode === 'ALLOW' || filterMode === 'DENY') && !fieldMappings.some(isLabelTagMapping)) {
    warnings.push({ stage: 'features', message: 'The labels ⟷ tags filter has no effect: the rule has no field mapping between Jira labels and Freshworks tags. Add one under Field mappings, or turn the filter off.' });
  }

  // f. A group or department is written as a numeric id; a name without one fails the write (normalizeFreshPayload).
  if (direction !== 'FRESH_TO_JIRA') {
    for (const mapping of fieldMappings) {
      const idField = freshIdField(mapping.freshField);
      if (!idField || mapping.direction === 'FRESH_TO_JIRA' || (mapping.syncOnCreate === false && mapping.syncOnUpdate === false)) continue;
      const source = jiraFields.find(f => f.id === jiraTarget(mapping.jiraField));
      const rows = (mapping.valueMapping || []).filter(row => !blank(row.from) || !blank(row.to));
      const noun = idField === 'group_id' ? 'group' : 'department';
      // A default or fallback goes through the same rows: it needs an id itself or a row for its name (applyValueMapping).
      const fallbacks = new Set([mapping.syncOnCreate === false ? '' : mapping.defaultValueOnCreate, mapping.emptyFallback]
        .filter(value => !blank(value)).map(value => String(value).trim()));
      for (const value of fallbacks) {
        if (freshIdOf(value) || rows.some(row => optionKey(row.from) === optionKey(value) || (hasLabelledId(row.to) && optionKey(row.to) === optionKey(value)))) continue;
        warnings.push({ stage: 'fields', message: `${idField} takes a numeric Freshworks ${noun} id, but its default or fallback value "${value}" has none and no option row maps it, so the sync fails when ${source?.name || mapping.jiraField || 'the Jira field'} is empty. Add a row for it, or use a ${noun} id.` });
      }
      if (rows.length === 0) {
        if (source?.schema?.type === 'number') continue;
        warnings.push({ stage: 'fields', message: `${idField} takes a numeric Freshworks ${noun} id, but its mapping from ${source?.name || mapping.jiraField || 'the Jira field'} has no option rows, so a Jira value that is a name fails the sync. Open the field settings and add a row per ${noun}.` });
        continue;
      }
      // An empty cell is sent as null (normalizeFreshPayload): it clears the field instead of failing.
      const cleared = rows.filter(row => blank(sentToFresh(row))).map(row => String(row.from).trim());
      if (cleared.length > 0) {
        warnings.push({ stage: 'fields', message: `${cleared.length === 1 ? '1 option row' : cleared.length + ' option rows'} of ${idField} (${cleared.slice(0, 5).join(', ')}${cleared.length > 5 ? `, and ${cleared.length - 5} more` : ''}) ${cleared.length === 1 ? 'names' : 'name'} no ${noun}, so ${cleared.length === 1 ? 'that value clears' : 'those values clear'} the ${noun} of the ticket.` });
      }
      const missing = rows.map(sentToFresh).filter(value => !blank(value) && !freshIdOf(value)).map(value => String(value).trim());
      if (missing.length === 0) continue;
      const names = missing.slice(0, 5).join(', ') + (missing.length > 5 ? `, and ${missing.length - 5} more` : '');
      warnings.push({ stage: 'fields', message: `${idField} takes a numeric Freshworks ${noun} id, but ${missing.length === 1 ? '1 option row has' : missing.length + ' option rows have'} none (${names}), so those values fail the sync. Open the field settings and pick each ${noun} from the list, as "Name (ID: 12)".` });
    }
  }
  return warnings;
}
