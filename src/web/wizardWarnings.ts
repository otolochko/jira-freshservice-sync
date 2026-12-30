// Pre-save warnings of the rule editor: pure rules over the form, the Jira field catalogue and the create screen.
// They only inform (the save is never blocked) and mirror what the sync engine does at runtime:
// - field types: shapeJiraFieldValue (src/services/sync/jiraFieldShaping.ts) shapes Freshworks values by the Jira
//   field schema; a user picker resolves only through the user mappings, a cascading select gets only its parent
//   option (Project Pitfalls §9);
// - required create fields: buildFreshToJiraCreateInput (src/services/sync/ruleMapping.ts), the create call of
//   freshToJira.ts and JiraClient.createIssue;
// - status and priority rows: src/services/sync/statusPriorityMapping.ts, where the first matching row wins;
// - Freshworks -> Jira status: resolveFreshStatusToJira (statusPriorityMapping.ts) has a fallback only for codes 2-5 and, on an
//   update of a linked pair, only for a rule without a status row usable Freshworks -> Jira (hasStatusRowsFor, JFSHD-214: with
//   such a row a status without its own row leaves the Jira status unchanged, 2-5 included); it is used only when no field
//   mapping owns the Jira status (systemMapping in ruleMapping.ts);
// - Jira -> Freshworks status: resolveJiraStatusToFresh (statusPriorityMapping.ts) likewise, on an update, leaves the Freshworks
//   status unchanged for a Jira status without its own row when the rule has a row usable Jira -> Freshworks; a creation keeps
//   the creation default, the row or the keyword guess;
// - dates: shapeDate (jiraFieldShaping.ts) and startFreshDatesAtLocalMidnight (ruleMapping.ts) use the time zone of the
//   Freshworks connection, UTC without one;
// - the labels <-> tags filter: isLabelTagMapping (src/services/sync/labelTagMerge.ts), the only mappings it applies to;
// - the product of a field: classifyFreshField (src/services/sync/fieldMapping.ts) sends a standard name top-level whatever
//   the product, and the provider refuses one its product lacks (Project Pitfalls §43);
// - field rows with a condition: possibleWriters (fieldMapping.ts) names the rows that can write one field; a row whose
//   condition a record does not meet writes nothing and still owns its field (ruleForRecord in mappingCondition.ts).
import { classifyFreshField, freshTargetField, jiraTargetField, mappingCondition, possibleWriters, type MappingDirection } from '../services/sync/fieldMapping.js';
import type { FieldMapping, FieldMappingCondition } from '../types/index.js';
import { FRESHDESK_ONLY_FIELD_IDS, FRESHSERVICE_ONLY_FIELD_IDS } from './parts/wizard/catalogues.js';
import type { JiraCreateMetaFieldInfo } from './dto.js';

export type WizardStage = 'general' | 'features' | 'filters' | 'statuses' | 'priorities' | 'fields';

/**
 * The checks behind the warnings, in the order the summary lists them. `form` needs only the form and `product` the chosen
 * Freshworks connection; the others need lists loaded from Jira or Freshworks, so they can be impossible to run.
 */
export type WizardCheckId = 'form' | 'product' | 'requiredFields' | 'fieldTypes' | 'jiraStatuses' | 'freshStatuses' | 'dates';

export interface WizardWarning {
  stage: WizardStage;
  /** The check that found it. */
  check: WizardCheckId;
  /** The full text, listed at the top of its stage. */
  message: string;
  /** The field, mapping or row it is about, for the summary in the footer. */
  subject: string;
  /** The problem in a few words, for the summary. */
  summary: string;
  /** DOM id of the element the summary leads to: the row or control, or the stage's group when nothing in the form is at fault yet. */
  focusId: string;
}

/** The groups a warning without a row of its own leads to (`focusId`). */
const STATUS_GROUP_ID = 'wizard-status-mappings';
const FIELD_GROUP_ID = 'wizard-field-mappings';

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
  freshResolveFields?: Array<{ field?: string; value?: string }>;
  fieldMappings?: Array<{ jiraField?: string; freshField?: string; direction?: string; syncOnCreate?: boolean; syncOnUpdate?: boolean;
    defaultValueOnCreate?: unknown; emptyFallback?: unknown; valueMapping?: Array<{ from?: unknown; to?: unknown }>;
    /** The form's condition or the payload's: only whether a side has nodes is read. */
    condition?: Partial<Record<keyof FieldMappingCondition, unknown[]>> }>;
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
/** The Freshworks fields with a numeric id or code (normalizeFreshPayload) whose names the editor loads, and what one value is called. */
const FRESH_ID_FIELDS = { group_id: 'group', department_id: 'department', company_id: 'company', product_id: 'product', status: 'status', priority: 'priority', urgency: 'urgency', impact: 'impact', source: 'source' };
export type FreshIdField = keyof typeof FRESH_ID_FIELDS;
/** The field of `FRESH_ID_FIELDS` a mapping names, as classifyFreshField reads it, else null. Freshworks takes and returns only a number there. */
export function freshIdField(field: string | undefined): FreshIdField | null {
  const key = String(field ?? '').trim().toLowerCase().replace(/^(group|department)id$/, '$1_id');
  return Object.hasOwn(FRESH_ID_FIELDS, key) ? key as FreshIdField : null;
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
 * The standard ticket key a Freshworks field names when the product lacks it (`classifyFreshField` reads the name; a custom
 * field never counts), else null. `platform` is 'freshservice' or 'freshdesk'; anything else lacks no key.
 */
function keyMissingOnProduct(field: string | undefined, platform: string): string | null {
  const missing = platform === 'freshdesk' ? FRESHSERVICE_ONLY_FIELD_IDS : platform === 'freshservice' ? FRESHDESK_ONLY_FIELD_IDS : [];
  const { kind, key } = classifyFreshField(String(field ?? ''));
  return kind === 'standard' && missing.includes(key) ? key : null;
}

type WarningFieldMapping = NonNullable<WarningRule['fieldMappings']>[number];

/** `possibleWriters` on the rows of the form: those into one field that can write it, in list order. */
const writersOf = (mappings: WarningFieldMapping[], direction: MappingDirection, isCreate: boolean, predicate: (m: WarningFieldMapping) => boolean): WarningFieldMapping[] =>
  possibleWriters(mappings as unknown as FieldMapping[], direction, isCreate, predicate as unknown as (m: FieldMapping) => boolean) as unknown as WarningFieldMapping[];
/** True when a row has a condition in a direction. */
const conditional = (mapping: WarningFieldMapping, direction: MappingDirection): boolean => mappingCondition(mapping as unknown as FieldMapping, direction).length > 0;
/** `row 2` or `rows 1 and 3`, by their positions in the form. */
const rowNames = (mappings: WarningFieldMapping[], rows: WarningFieldMapping[]): string => {
  const numbers = rows.map(row => mappings.indexOf(row) + 1).sort((a, b) => a - b);
  return numbers.length === 1 ? `row ${numbers[0]}` : `rows ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
};

/** The fields a row can take from the status and priority matrices and the assignee settings: their names on both sides and what a row replaces. */
const MATRIX_FIELDS = [
  { fresh: 'standard.status', jira: 'status', name: 'status', offToFresh: 'the Status matrix is not used', offToJira: 'the Status matrix is not used' },
  { fresh: 'standard.priority', jira: 'priority', name: 'priority', offToFresh: 'the Priority matrix is not used', offToJira: 'the Priority matrix is not used' },
  { fresh: 'standard.responder_id', jira: 'assignee', name: 'responder', offToFresh: 'the user mappings and e-mail matching are not used', offToJira: 'the user mappings are not used' }
] as const;

/** Whether a mapping ever runs: on for create or update, and not against the rule direction. */
const runs = (m: WarningFieldMapping, direction: string | undefined): boolean => (m.syncOnCreate !== false || m.syncOnUpdate !== false)
  && !(direction === 'FRESH_TO_JIRA' && m.direction === 'JIRA_TO_FRESH') && !(direction === 'JIRA_TO_FRESH' && m.direction === 'FRESH_TO_JIRA');

/** The Jira field a mapping writes Freshworks -> Jira by its field type, for a rule that syncs that way; '' for a target the engine writes by its own rules. */
function typedTarget(m: WarningFieldMapping): string {
  if (m.direction === 'JIRA_TO_FRESH' || (m.syncOnCreate === false && m.syncOnUpdate === false)) return '';
  const target = jiraTarget(m.jiraField);
  return SHAPED_TARGETS.includes(target) || ['key', 'issuekey'].includes(target.toLowerCase()) ? '' : target;
}

/**
 * A mapping owns the Freshworks status (resolveJiraToFreshValues, findPreferredFieldMapping: one into it that is not
 * Freshworks -> Jira, or the pair status <-> status in any direction): it sets the status, the status rows are not used then.
 */
const ownsFreshStatus = (mappings: WarningFieldMapping[]): boolean => mappings.some(m => freshStandard(m.freshField) === 'status'
  && (m.direction !== 'FRESH_TO_JIRA' || jiraTarget(m.jiraField) === 'status'));
/** The same for the Jira status. */
const ownsJiraStatus = (mappings: WarningFieldMapping[]): boolean => mappings.some(m => jiraTarget(m.jiraField) === 'status'
  && (m.direction !== 'JIRA_TO_FRESH' || freshStandard(m.freshField) === 'status'));

/** The status rows the save keeps (a row still being filled in is rejected) that are usable in a direction (hasStatusRowsFor). */
const usableStatusRows = (rule: WarningRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA') => (rule.statusMappings || [])
  .filter(r => !blank(r.jiraStatus) && !blank(r.freshStatus) && r.direction !== (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH'));

/**
 * The checks of `collectWizardWarnings` that apply to a rule, by the conditions the function itself uses. `zoneless` is true
 * for a Freshservice connection without a time zone of dates.
 */
export function applicableWizardChecks(rule: WarningRule, zoneless: boolean): WizardCheckId[] {
  const { direction } = rule;
  const mappings = rule.fieldMappings || [];
  const applies: Record<WizardCheckId, boolean> = {
    form: true,
    product: mappings.some(m => runs(m, direction)) || (direction !== 'FRESH_TO_JIRA' && (rule.freshResolveFields || []).some(row => !blank(row.field))),
    requiredFields: direction !== 'JIRA_TO_FRESH',
    fieldTypes: direction !== 'JIRA_TO_FRESH' && mappings.some(typedTarget),
    jiraStatuses: direction !== 'FRESH_TO_JIRA' && !ownsFreshStatus(mappings) && usableStatusRows(rule, 'JIRA_TO_FRESH').length > 0,
    freshStatuses: direction !== 'JIRA_TO_FRESH' && !ownsJiraStatus(mappings),
    dates: zoneless && mappings.some(m => runs(m, direction))
  };
  return (Object.keys(applies) as WizardCheckId[]).filter(id => applies[id]);
}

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
  label: 'status' | 'priority',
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
    const subject = `${title} row ${index + 1} (${name} ⟷ ${row.fresh})`;
    warnings.push({ stage, check: 'form', subject, summary: 'Never used: an earlier row matches first', focusId: `wizard-${label}-row-${index}`,
      message: `${subject} is never used: ${reasons.join(' and ')}. The first matching row wins.` });
  });
  return warnings;
}

/**
 * The warnings for a rule: Jira field types a Freshworks -> Jira mapping writes only in part, required Jira create fields a
 * Freshworks -> Jira create leaves empty (only when the create screen is known), status and priority rows that are never
 * used, the status of new Freshworks tickets, Freshworks statuses that leave the Jira status unchanged (outside 2-5, or any
 * without a row once the rule has a Freshworks -> Jira row) and Jira statuses that leave the Freshworks status unchanged (once the rule
 * has a Jira -> Freshworks row), a labels <-> tags filter without a mapping to apply to, and option values without the numeric id Freshworks uses for the field (`freshIdField`). `jiraFields` is the field catalogue with schema (a field without one
 * is skipped); `createMeta` the create screen of the rule's issue type, or null while unknown; `freshStatuses` the statuses of the
 * Freshworks connection, empty while they are not loaded (then no status is reported as uncovered); `jiraStatuses` the names of the
 * statuses of the rule's Jira issue type, empty while unknown (then no Jira status is reported as uncovered); `zonelessDates` the
 * Freshservice date fields that hold a time, only for a connection without a time zone of dates. `freshPlatform` ('freshservice' or 'freshdesk', anything
 * else is unknown) is the product of the Freshworks connection: it adds the warnings for a standard ticket field in a mapping or a
 * resolve / close row that the product lacks, and for `workspace_id` written by a Freshservice update.
 */
export function collectWizardWarnings(rule: WarningRule, jiraFields: WarningJiraField[], createMeta: JiraCreateMetaFieldInfo[] | null, freshStatuses: Array<{ id: number; name: string }> = [], zonelessDates: string[] = [], freshPlatform: string = '', jiraStatuses: string[] = []): WizardWarning[] {
  const warnings: WizardWarning[] = [];
  const direction = rule.direction;
  const fieldMappings = rule.fieldMappings || [];
  const statusRows = rule.statusMappings || [];
  /** What the summary says about a field mapping row: the row and both fields. */
  const mappingRow = (mapping: (typeof fieldMappings)[number], index: number) => ({
    stage: 'fields' as const, focusId: `wizard-field-row-${index}`,
    subject: `${jiraFields.find(f => f.id === jiraTarget(mapping.jiraField))?.name || mapping.jiraField || 'No Jira field'} ⟷ ${mapping.freshField || 'no Freshworks field'}`
  });

  if (direction !== 'JIRA_TO_FRESH') {
    // a. Field types Freshworks -> Jira writes only in part.
    const hasUserMappings = (rule.userSync?.userMappings || []).length > 0;
    for (const [index, mapping] of fieldMappings.entries()) {
      const target = typedTarget(mapping);
      if (!target) continue;
      const field = jiraFields.find(f => f.id === target);
      const created = createMeta?.find(f => f.fieldId === target);
      const kind = partlyWrittenKind(field?.schema ?? created?.schema, hasUserMappings);
      if (!kind) continue;
      const name = field?.name || created?.name || target;
      const source = mapping.freshField || 'the Freshworks field';
      warnings.push({ ...mappingRow(mapping, index), check: 'fieldTypes', summary: kind === 'cascading select' ? 'Only the parent option is written to Jira' : 'No user mappings, so most values are not written to Jira',
        message: kind === 'cascading select'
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
      /** The rows that fill a Jira field on create, when each of them has a condition. */
      const onlyWithCondition = new Map<string, WarningFieldMapping[]>();
      for (const target of new Set(fieldMappings.map(mapping => jiraTarget(mapping.jiraField)))) {
        const writers = writersOf(fieldMappings, 'FRESH_TO_JIRA', true, m => jiraTarget(m.jiraField) === target);
        if (writers.length === 0) continue;
        if (writers.every(m => conditional(m, 'FRESH_TO_JIRA'))) onlyWithCondition.set(target, writers);
        else filled.add(target);
      }
      for (const field of createMeta) {
        if (!field.required || field.hasDefaultValue || filled.has(field.fieldId)) continue;
        const writers = onlyWithCondition.get(field.fieldId);
        if (writers) {
          const rows = rowNames(fieldMappings, writers);
          warnings.push({ stage: 'fields', check: 'requiredFields', subject: `${field.name} (${field.fieldId})`, summary: 'Required by Jira, but filled only when a condition is met', focusId: `wizard-field-row-${fieldMappings.indexOf(writers[0])}`,
            message: `Jira requires "${field.name}" (${field.fieldId}) to create ${rule.jiraIssueType ? 'a ' + rule.jiraIssueType : 'an issue'}, but it stays empty for a ticket that does not meet the condition of ${rows}, so that create fails. Add a row without a condition after ${writers.length === 1 ? 'it' : 'them'} for this field, or remove the condition.` });
          continue;
        }
        if (field.fieldId === 'parent') {
          warnings.push({ stage: 'fields', check: 'requiredFields', subject: `Issue type ${rule.jiraIssueType || ''}`.trim(), summary: 'Jira requires a parent, so every create from Freshworks fails', focusId: FIELD_GROUP_ID,
            message: `Jira requires a parent to create ${rule.jiraIssueType ? 'a ' + rule.jiraIssueType : 'an issue'}, a sub-task type, but an issue created from Freshworks never has one, so every Freshworks → Jira create fails. Choose an issue type that is not a sub-task.` });
          continue;
        }
        // A row for the field that does not write it on create (its direction, or On create off) is where to fix it.
        const row = fieldMappings.findIndex(m => jiraTarget(m.jiraField) === field.fieldId);
        warnings.push({ stage: 'fields', check: 'requiredFields', subject: `${field.name} (${field.fieldId})`, summary: 'Required by Jira, but left empty on create', focusId: row < 0 ? FIELD_GROUP_ID : `wizard-field-row-${row}`,
          message: `Jira requires "${field.name}" (${field.fieldId}) to create ${rule.jiraIssueType ? 'a ' + rule.jiraIssueType : 'an issue'}, but an issue created from Freshworks leaves it empty, so that create fails. Map a Freshworks field to it (Freshworks → Jira); a default value on create can be set in the field settings.` });
      }
    }
  }

  const freshStatusOwned = ownsFreshStatus(fieldMappings);

  // c. Status and priority rows that are never used.
  const usedOnCreate = direction === 'FRESH_TO_JIRA' || freshStatusOwned ? -1 : statusRows.findIndex(r => r.isCreationDefault && r.direction !== 'FRESH_TO_JIRA');
  warnings.push(...unusedRows(statusRows.map(r => ({ jira: String(r.jiraStatus ?? ''), fresh: r.freshStatus, direction: r.direction })),
    direction, usedOnCreate, 'status', 'statuses'));
  warnings.push(...unusedRows((rule.priorityMappings || []).map(r => ({ jira: String(r.jiraPriority ?? ''), fresh: r.freshPriority, direction: r.direction })),
    direction, -1, 'priority', 'priorities'));

  // c2. Field mapping rows an earlier row into the same Freshworks field shadows: the first active one gives the value, its change
  // detection and its files (mapCustomFieldsJiraToFresh, findPreferredFieldMapping), on create and on update separately. A row
  // with a condition shadows none: the rows behind it write for the records that do not meet it (possibleWriters).
  if (direction !== 'FRESH_TO_JIRA') {
    const writes = (m: WarningFieldMapping, event: 'syncOnCreate' | 'syncOnUpdate'): boolean =>
      !blank(m.jiraField) && !blank(m.freshField) && m.direction !== 'FRESH_TO_JIRA' && m[event] !== false;
    for (const [index, mapping] of fieldMappings.entries()) {
      const target = freshTargetField(String(mapping.freshField));
      const events = (['syncOnCreate', 'syncOnUpdate'] as const).filter(event => writes(mapping, event)).map(event => {
        const writers = writersOf(fieldMappings, 'JIRA_TO_FRESH', event === 'syncOnCreate', m => writes(m, event) && freshTargetField(String(m.freshField)) === target);
        // A row left out stands behind the last writer, which has no condition.
        return { event, owner: writers.includes(mapping) ? index : fieldMappings.indexOf(writers[writers.length - 1]), afterCondition: writers.length > 1 };
      });
      const shadowed = events.filter(({ owner }) => owner !== index);
      if (shadowed.length === 0) continue;
      const when = shadowed.length === events.length ? '' : shadowed[0].event === 'syncOnCreate' ? ' when a ticket is created' : ' on updates';
      const owners = [...new Set(shadowed.map(({ owner }) => owner))].map(owner => `row ${owner + 1} (${mappingRow(fieldMappings[owner], owner).subject})`).join(' and ');
      const at = mappingRow(mapping, index);
      // What to do with it without changing what Freshworks -> Jira writes (Project Pitfalls §31): a one-way row of a default pair
      // claims that direction, also while it is off, and an edited two-way row sends the ticket's value to Jira again. Dropping a
      // row that syncs on update and is spelled like the used one changes the field's mapping signature: pairs get the value again.
      const switches = shadowed.map(({ event }) => event === 'syncOnCreate' ? '"Sync on create"' : '"Sync on update"').join(' and ');
      const resend = mapping.syncOnUpdate === false ? '' : ' The next sync can then write the value of the row still in use to linked tickets again, also over an agent\'s edit.';
      const advice = direction === 'JIRA_TO_FRESH' ? `Remove one of the rows.${resend}`
        : mapping.direction === 'JIRA_TO_FRESH' ? `If you do not need it, turn off its ${switches} rather than remove a row: without a row, Freshworks can start to write its Jira field.${resend}`
          : 'It still runs Freshworks → Jira, so it can stay as it is. Changing its direction makes the next sync send the values of linked pairs again, both ways, also over an agent\'s edit.';
      warnings.push({ ...at, check: 'form', summary: `Not used Jira → Freshworks${when}: an earlier row fills the field`,
        message: `Field mapping row ${index + 1} (${at.subject}) is not used Jira → Freshworks${when}: ${owners} already fills ${String(mapping.freshField).trim()}, and ${shadowed.some(({ afterCondition }) => afterCondition) ? 'no row behind one without a condition is used' : 'the first row wins'}. ${advice}` });
    }
  }

  // c3. A row with a condition into a field of the matrices or the assignee settings keeps them off (ruleForRecord: an unmet row
  // still owns its field), so without a row that always writes it the field is left as it is when no condition is met.
  for (const way of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    if (direction === (way === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')) continue;
    for (const field of MATRIX_FIELDS) {
      const into = (m: WarningFieldMapping): boolean => !blank(m.jiraField) && !blank(m.freshField) && (way === 'JIRA_TO_FRESH'
        ? freshTargetField(String(m.freshField).trim()) === field.fresh : jiraTargetField(String(m.jiraField).trim()) === field.jira);
      const events = [true, false].map(isCreate => {
        const writers = writersOf(fieldMappings, way, isCreate, into);
        return { isCreate, writers: writers.length && writers.every(m => conditional(m, way)) ? writers : [] };
      }).filter(({ writers }) => writers.length > 0);
      if (events.length === 0) continue;
      const writers = fieldMappings.filter(m => events.some(event => event.writers.includes(m)));
      const one = writers.length === 1;
      const name = way === 'JIRA_TO_FRESH' ? field.name : field.jira;
      const side = way === 'JIRA_TO_FRESH' ? 'Freshworks' : 'Jira';
      const when = events.length === 2 ? '' : events[0].isCreate ? ' on create' : ' on updates';
      const rows = rowNames(fieldMappings, writers);
      warnings.push({ ...mappingRow(writers[0], fieldMappings.indexOf(writers[0])), check: 'form', summary: `The ${side} ${name} is not written when the condition is not met`,
        message: `Field mapping ${rows} ${one ? 'has a condition and owns' : 'have conditions and own'} the ${side} ${name}${when}: when ${one ? 'the condition is not met' : 'none of the conditions is met'}, the ${name} is not written, and ${way === 'JIRA_TO_FRESH' ? field.offToFresh : field.offToJira} for it.` });
    }
  }

  // d. The status of a Freshworks ticket created from Jira (a rule without status rows at all is saved with the default matrix).
  if (direction !== 'FRESH_TO_JIRA' && rule.statusMappings && !freshStatusOwned) {
    const defaults = statusRows.filter(r => r.isCreationDefault && r.direction !== 'FRESH_TO_JIRA');
    if (defaults.length === 0) {
      warnings.push({ stage: 'statuses', check: 'form', subject: 'Default for new Freshworks tickets', summary: 'No status row is the default', focusId: STATUS_GROUP_ID,
        message: 'No status row is the default for new Freshworks tickets: a ticket created from Jira gets the status of the first Jira → Freshworks row for the issue\'s Jira status, otherwise one by keyword (progress, doing or review: 3; done, resolved or closed: 4; anything else: 2).' });
    } else if (defaults.length > 1) {
      const first = defaults[0];
      const extra = statusRows.indexOf(defaults[1]);
      warnings.push({ stage: 'statuses', check: 'form', subject: `Status row ${extra + 1} (${defaults[1].jiraStatus} ⟷ ${defaults[1].freshStatus})`,
        summary: `Marked as the default, but row ${statusRows.indexOf(first) + 1} is used`, focusId: `wizard-status-row-${extra}`,
        message: `${defaults.length} status rows are marked as the default for new Freshworks tickets; only the first (row ${statusRows.indexOf(first) + 1}, ${first.jiraStatus} ⟷ ${first.freshStatus}) is used.` });
    }
  }

  const freshToJiraRows = usableStatusRows(rule, 'FRESH_TO_JIRA');
  const jiraToFreshRows = usableStatusRows(rule, 'JIRA_TO_FRESH');

  // d2. On an update, a Freshworks status without a Freshworks -> Jira row leaves the Jira status unchanged, unless a mapping owns it.
  // Without any such row only the codes outside 2-5 do (the fallback covers 2-5); with one, every status without its own row.
  if (direction !== 'JIRA_TO_FRESH' && !ownsJiraStatus(fieldMappings)) {
    const uncovered = freshStatuses.filter(s => (freshToJiraRows.length > 0 || !(s.id >= 2 && s.id <= 5))
      && !freshToJiraRows.some(r => Number(r.freshStatus) === s.id));
    if (uncovered.length > 0) {
      // Only an update leaves 2-5 alone: a Jira issue created from such a ticket still gets the fallback (isCreation).
      const fallbackOnCreate = uncovered.some(s => s.id >= 2 && s.id <= 5);
      warnings.push({ stage: 'statuses', check: 'freshStatuses', subject: `Freshworks statuses without a row (${uncovered.length})`, summary: 'Leave the Jira status unchanged', focusId: STATUS_GROUP_ID,
        message: `Freshworks statuses without a row leave the Jira status unchanged${freshToJiraRows.length > 0 ? ' when a linked ticket moves into them' : ''}: ${uncovered.map(s => `${s.name} (${s.id})`).join(', ')}`
        + (fallbackOnCreate ? ' (a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or Done)' : '') });
    }
  }

  // d3. On an update, a Jira status without a Jira -> Freshworks row leaves the Freshworks status unchanged once the rule has such
  // a row, unless a mapping owns the Freshworks status. A creation still gets the default or a status by keyword.
  if (direction !== 'FRESH_TO_JIRA' && !freshStatusOwned && jiraToFreshRows.length > 0) {
    const named = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const covered = new Set(jiraToFreshRows.map(r => named(r.jiraStatus)));
    const uncovered = jiraStatuses.filter(name => !covered.has(named(name)));
    if (uncovered.length > 0) {
      warnings.push({ stage: 'statuses', check: 'jiraStatuses', subject: `Jira statuses without a row (${uncovered.length})`, summary: 'Leave the Freshworks status unchanged', focusId: STATUS_GROUP_ID,
        message: `Jira statuses without a row leave the Freshworks status unchanged when a linked issue moves into them: ${uncovered.join(', ')} (new tickets still get the creation default or a status by keyword)` });
    }
  }

  // e. A labels <-> tags filter applies only to a mapping between Jira labels and Freshworks tags.
  const filterMode = rule.labelTagFilter?.mode;
  if ((filterMode === 'ALLOW' || filterMode === 'DENY') && !fieldMappings.some(isLabelTagMapping)) {
    warnings.push({ stage: 'features', check: 'form', subject: 'Labels ⟷ tags filter', summary: 'No effect: labels are not mapped to tags', focusId: 'wizard-label-tag-filter-mode',
      message: 'The labels ⟷ tags filter has no effect: the rule has no field mapping between Jira labels and Freshworks tags. Add one under Field mappings, or turn the filter off.' });
  }

  // e2. Without a time zone on the connection the day of a Freshservice date that holds a time is the UTC day.
  const shifted = fieldMappings.filter(m => runs(m, direction)
    && zonelessDates.includes(String(m.freshField ?? '').trim().replace(/^custom_fields\./i, ''))
    && (jiraFields.find(f => f.id === jiraTarget(m.jiraField))?.schema ?? createMeta?.find(f => f.fieldId === jiraTarget(m.jiraField))?.schema)?.type === 'date');
  if (shifted.length > 0) {
    warnings.push({ ...mappingRow(shifted[0], fieldMappings.indexOf(shifted[0])), check: 'dates', subject: shifted.map(m => m.freshField).join(', '), summary: 'The day can shift: the connection has no time zone of dates',
      message: `${shifted.map(m => m.freshField).join(', ')}: Freshservice stores a picked day as midnight in the agent's time zone, and the Freshworks connection has no time zone of dates, so the day can shift by one between Freshservice and Jira. Set "Time zone of dates" on the connection.` });
  }

  // f. A group, department, company, product, status, priority, urgency, impact or source is a number in Freshworks: a name fails
  // the write (normalizeFreshPayload) and never matches what Freshworks returns (applyValueMapping).
  // A field the product lacks gets only its own warning (g): its option rows do not matter.
  for (const [index, mapping] of fieldMappings.entries()) {
    const idField = freshIdField(mapping.freshField);
    if (!idField || (mapping.syncOnCreate === false && mapping.syncOnUpdate === false) || keyMissingOnProduct(mapping.freshField, freshPlatform)) continue;
    const toFresh = direction !== 'FRESH_TO_JIRA' && mapping.direction !== 'FRESH_TO_JIRA';
    if (!toFresh && (direction === 'JIRA_TO_FRESH' || mapping.direction === 'JIRA_TO_FRESH')) continue;
    const target = jiraTarget(mapping.jiraField);
    const jiraField = jiraFields.find(f => f.id === target);
    const jiraName = jiraField?.name || mapping.jiraField || 'the Jira field';
    const rows = (mapping.valueMapping || []).filter(row => !blank(row.from) || !blank(row.to));
    const noun = FRESH_ID_FIELDS[idField];
    const at = { ...mappingRow(mapping, index), check: 'form' as const };
    // What Freshworks -> Jira does with a number no row maps (jiraMappedStatus, jiraMappedPriority, shapeJiraFieldValue).
    const unmapped = target === 'status' ? 'Jira has no status with that number, so the status change fails'
      : target === 'priority' ? 'Jira reads the number as the id of one of its own priorities, which can be a different one'
      : 'Jira gets the number, or nothing when it is a select without such an option';
    // A default or fallback goes through the same rows: it needs an id itself or a row for its name (applyValueMapping).
    // The engine reads the fallback only on an update or without a default on create.
    const fallbacks = toFresh ? [mapping.syncOnCreate === false ? undefined : mapping.defaultValueOnCreate,
      mapping.syncOnUpdate === false && mapping.defaultValueOnCreate !== undefined ? undefined : mapping.emptyFallback].filter(value => value !== undefined && value !== null) : [];
    if (!idField.endsWith('_id') && fallbacks.some(blank)) {
      warnings.push({ ...at, summary: 'An empty default or fallback value fails the sync', message: `${idField} has an empty default or fallback value, which Freshworks rejects, so the sync fails when ${jiraName} is empty. Open the field settings and save them to remove it.` });
    }
    for (const value of new Set(fallbacks.filter(value => !blank(value)).map(value => String(value).trim()))) {
      if (hasLabelledId(value) && freshIdOf(value)) {
        // Its name and its id also match the Jira value of a row (Jira options `1`-`3`); a bare number can be meant as that Jira value.
        const taken = rows.find(row => [optionKey(value), freshIdOf(value)].includes(optionKey(row.from)) || String(row.to ?? '').trim().toLowerCase() === value.toLowerCase());
        if (taken && freshIdOf(sentToFresh(taken)) !== freshIdOf(value)) {
          warnings.push({ ...at, summary: `Default or fallback "${value}" is read as another option row`, message: `The default or fallback value "${value}" of ${idField} is read as the Jira value of the option row "${String(taken.from).trim()}", so "${String(sentToFresh(taken) ?? '').trim()}" is sent instead. Use the Jira value of the row for that ${noun}.` });
        }
        continue;
      }
      if (freshIdOf(value) || rows.some(row => optionKey(row.from) === optionKey(value) || (hasLabelledId(row.to) && optionKey(row.to) === optionKey(value)))) continue;
      warnings.push({ ...at, summary: `Default or fallback "${value}" has no ${noun} id`, message: `${idField} takes a numeric Freshworks ${noun} id, but its default or fallback value "${value}" has none and no option row maps it, so the sync fails when ${jiraName} is empty. Add a row for it, or use a Jira value that a row maps.` });
    }
    if (rows.length === 0 || (!toFresh && rows.every(row => blank(sentToFresh(row))))) {
      if (jiraField?.schema?.type === 'number') continue;
      warnings.push({ ...at, summary: rows.length ? `No option row has a Freshworks ${noun}` : `No option rows for the numeric ${noun} id`, message: toFresh
        ? `${idField} takes a numeric Freshworks ${noun} id, but its mapping from ${jiraName} has no option rows, so a Jira value that is a name fails the sync. Open the field settings and add a row per ${noun}.`
        : `Freshworks returns ${idField} as a numeric id, and its mapping to ${jiraName} has no option row with a Freshworks value: ${unmapped}. Open the field settings and add a row per ${noun}.` });
      continue;
    }
    // An empty cell clears an `_id` field (normalizeFreshPayload sends null for '') and fails the write of any other, as spaces do.
    for (const clears of toFresh ? [true, false] : []) {
      const empty = rows.filter(row => blank(sentToFresh(row)) && (idField.endsWith('_id') && String(sentToFresh(row) ?? '') === '') === clears).map(row => String(row.from).trim());
      if (empty.length === 0) continue;
      const one = empty.length === 1;
      const effect = clears ? `${one ? 'that value clears' : 'those values clear'} the ${noun} of the ticket` : `${one ? 'that value fails' : 'those values fail'} the sync`;
      warnings.push({ ...at, summary: `Option rows without a ${noun}: ${empty.length}`, message: `${one ? '1 option row' : empty.length + ' option rows'} of ${idField} (${empty.slice(0, 5).join(', ')}${empty.length > 5 ? `, and ${empty.length - 5} more` : ''}) ${one ? 'names' : 'name'} no ${noun}, so ${effect}.` });
    }
    // A row without a Jira value writes an empty value to Jira (applyValueMapping); an empty status makes no transition.
    const clearing = target !== 'status' && direction !== 'JIRA_TO_FRESH' && mapping.direction !== 'JIRA_TO_FRESH' ? rows.filter(row => blank(row.from) && freshIdOf(row.to)).map(row => String(row.to).trim()) : [];
    if (clearing.length > 0) {
      const one = clearing.length === 1;
      warnings.push({ ...at, summary: `Option rows without a Jira value: ${clearing.length}`, message: `${one ? '1 option row' : clearing.length + ' option rows'} of ${idField} (${clearing.slice(0, 5).join(', ')}${clearing.length > 5 ? `, and ${clearing.length - 5} more` : ''}) ${one ? 'has' : 'have'} no Jira value, so ${one ? 'that value clears' : 'those values clear'} ${jiraName} in Jira.` });
    }
    const missing = rows.map(sentToFresh).filter(value => !blank(value) && !freshIdOf(value)).map(value => String(value).trim());
    if (missing.length === 0) continue;
    const without = `${missing.length === 1 ? '1 option row has' : missing.length + ' option rows have'} none (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? `, and ${missing.length - 5} more` : ''})`;
    warnings.push({ ...at, summary: `Option rows without a ${noun} id: ${missing.length}`, message: (toFresh
      ? `${idField} takes a numeric Freshworks ${noun} id, but ${without}, so those values fail the sync.`
      : `Freshworks returns ${idField} as a numeric id, but ${without}, so those rows never match: ${unmapped}.`)
      + ` Open the field settings and pick each ${noun} from the list, as "Name (ID: 12)".` });
  }
  // g. A standard name only the other product has is sent top-level (classifyFreshField) and the provider refuses it, with the
  // whole create or update. A mapping that is off or against the rule direction never runs.
  const product = freshPlatform === 'freshdesk' ? 'Freshdesk' : 'Freshservice';
  const other = freshPlatform === 'freshdesk' ? 'Freshservice' : 'Freshdesk';
  for (const [index, mapping] of fieldMappings.entries()) {
    const key = keyMissingOnProduct(mapping.freshField, freshPlatform);
    if (!key || !runs(mapping, direction)) continue;
    const name = String(mapping.freshField).trim();
    const writes = direction !== 'FRESH_TO_JIRA' && mapping.direction !== 'FRESH_TO_JIRA';
    const lack = `${name} is not a ${product} ticket field (only ${other} has it)`;
    warnings.push({ ...mappingRow(mapping, index), check: 'product', summary: `${product} has no such ticket field`, message: writes
      ? `${lack}. ${product} refuses every create or update that sends it (HTTP 400), so the whole write fails. Map a custom field (custom_fields.<name>) instead, or remove the mapping.`
      : `${lack}, so this ${product} → Jira mapping never reads a value.` });
  }

  // g2. Freshservice refuses an update that changes the workspace of a ticket (a ticket changes workspace only by a move).
  if (freshPlatform === 'freshservice') {
    for (const [index, mapping] of fieldMappings.entries()) {
      const { kind, key } = classifyFreshField(String(mapping.freshField ?? ''));
      if (kind !== 'standard' || key !== 'workspace_id') continue;
      if (direction === 'FRESH_TO_JIRA' || mapping.direction === 'FRESH_TO_JIRA' || mapping.syncOnUpdate === false) continue;
      warnings.push({ ...mappingRow(mapping, index), check: 'product', summary: 'Freshservice refuses a workspace change on update', message: `${String(mapping.freshField).trim()} is set only when a ticket is created: Freshservice refuses an update that changes the workspace (HTTP 400; a ticket changes workspace only by a move), so the whole update fails whenever the mapped value differs from the ticket's workspace. Turn off "Sync on update" for this mapping.` });
    }
  }

  // h. The same for a "Fields on resolve / close" row; these are sent only Jira -> Freshworks.
  if (direction !== 'FRESH_TO_JIRA') {
    for (const [index, row] of (rule.freshResolveFields || []).entries()) {
      if (!keyMissingOnProduct(row.field, freshPlatform)) continue;
      warnings.push({ stage: 'statuses', check: 'product', subject: `Fields on resolve / close: ${String(row.field).trim()}`, summary: `${product} has no such ticket field`, focusId: `wizard-resolve-field-${index}`,
        message: `Fields on resolve / close: ${String(row.field).trim()} is not a ${product} ticket field (only ${other} has it), so ${product} refuses the update that resolves or closes the ticket and later updates of it (HTTP 400). Use a custom field${freshPlatform === 'freshdesk' ? ' such as cf_resolution' : ''}.` });
    }
  }
  return warnings;
}
