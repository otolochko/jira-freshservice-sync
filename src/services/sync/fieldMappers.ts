/** Field extraction and Jira/Freshworks custom-field mapping helpers. */
import { adfToHtml, adfToText, normalizeDescription, stripCreationMarkersHtml } from '../jira/adfHelper.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssueFields, ValueMapping } from '../../types/index.js';
import { classifyFreshField, findPreferredFieldMapping, freshTargetField, isActiveMapping, isJiraIssueKeyField, jiraTargetField } from './fieldMapping.js';
import { filterLabelTags, isLabelTagMapping } from './labelTagMerge.js';
import { currentTrace, type TraceSession } from '../trace/traceContext.js';
import { isSecretFieldName, traceFieldValue, traceValue } from '../trace/traceValues.js';

/** Kept in fieldMapping.ts, which the browser bundle can include. */
export { findPreferredFieldMapping, freshTargetField, isJiraIssueKeyField, jiraTargetField };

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

/** The entry of a value mapping that maps a value, as {@link applyValueMapping} uses it. */
export interface ValueMappingEntryMatch {
  /** Position of the entry in the value mapping, from 0. */
  index: number;
  entry: ValueMapping;
  fromMatches: boolean;
  toMatches: boolean;
  /** The side of the entry that is returned. */
  returned: 'from' | 'to';
  value: any;
}

/**
 * The first entry of `valueMappings` that maps `val` in `direction`, or undefined when none does (an empty value,
 * no matching entry, or matching entries that return nothing in that direction). The one copy of the decision of
 * {@link applyValueMapping}; the debug trace names the entry from it.
 */
export function findValueMappingEntry(
  val: any,
  valueMappings: ValueMapping[],
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'
): ValueMappingEntryMatch | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const valStr = String(val);

  for (const [index, m] of valueMappings.entries()) {
    const fromMatches = valueMatches(valStr, m.from);
    const toMatches = valueMatches(valStr, m.to);

    if (!fromMatches && !toMatches) continue;

    const fromHasId = Boolean(extractIdAndLabel(m.from).id);
    const toHasId = Boolean(extractIdAndLabel(m.to).id);
    const found = (returned: 'from' | 'to'): ValueMappingEntryMatch => ({ index, entry: m, fromMatches, toMatches, returned, value: m[returned] });

    if (direction === 'JIRA_TO_FRESH') {
      // Target is Fresh
      if (toHasId) return found('to');
      if (fromHasId) return found('from');
      // Default: from is Jira, to is Fresh; only the Jira side maps forward
      if (fromMatches) return found('to');
    } else {
      // FRESH_TO_JIRA: Target is Jira
      if (toHasId) return found('from');
      if (fromHasId) return found('to');
      // Default: to is Fresh, from is Jira; only the Fresh side maps back
      if (toMatches) return found('from');
    }
  }

  return undefined;
}

export function applyValueMapping(
  val: any,
  valueMappings: ValueMapping[],
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'
): any {
  const found = findValueMappingEntry(val, valueMappings, direction);
  return found ? found.value : val;
}

/**
 * The value of `fieldKey` in a Jira issue's fields or a Freshworks ticket and where it was found (`path`, such as
 * `summary`, `fields.customfield_100`, `custom_fields.cf_x`, `fields.status.name` or `case-insensitive fields.Cf_x`;
 * undefined when nothing matched). The one copy of the lookup of {@link extractFieldValue}.
 */
export function locateFieldValue(data: any, fieldKey: string): { value: any; path?: string } {
  if (!data || typeof data !== 'object') return { value: undefined };

  const parts = fieldKey.split('.');
  if (parts.length > 1) {
    const read = (root: any) => parts.reduce((value: any, part: string) => value == null ? undefined : value[part], root);
    const roots: Array<[any, string]> = [[data, ''], [data.fields, 'fields.'], [data.custom_fields, 'custom_fields.']];
    for (const [root, prefix] of roots) {
      const value = read(root);
      if (value !== undefined) return { value, path: prefix + fieldKey };
    }
    if (parts[0] === 'fields' || parts[0] === 'custom_fields') {
      const value = parts.slice(1).reduce((item: any, part: string) => item == null ? undefined : item[part], data);
      if (value !== undefined) return { value, path: parts.slice(1).join('.') };
    }
  }

  // Direct property
  if (data[fieldKey] !== undefined) return { value: data[fieldKey], path: fieldKey };

  // Inside fields (Jira issue)
  if (data.fields && typeof data.fields === 'object' && data.fields[fieldKey] !== undefined) {
    return { value: data.fields[fieldKey], path: `fields.${fieldKey}` };
  }

  // Inside custom_fields (Freshworks ticket)
  if (data.custom_fields && typeof data.custom_fields === 'object' && data.custom_fields[fieldKey] !== undefined) {
    return { value: data.custom_fields[fieldKey], path: `custom_fields.${fieldKey}` };
  }

  // Case-insensitive fallback
  const lowerKey = fieldKey.toLowerCase();
  for (const [k, v] of Object.entries(data)) {
    if (k.toLowerCase() === lowerKey) return { value: v, path: `case-insensitive ${k}` };
  }
  if (data.fields && typeof data.fields === 'object') {
    for (const [k, v] of Object.entries(data.fields)) {
      if (k.toLowerCase() === lowerKey) return { value: v, path: `case-insensitive fields.${k}` };
    }
  }
  if (data.custom_fields && typeof data.custom_fields === 'object') {
    for (const [k, v] of Object.entries(data.custom_fields)) {
      if (k.toLowerCase() === lowerKey) return { value: v, path: `case-insensitive custom_fields.${k}` };
    }
  }

  return { value: undefined };
}

export function extractFieldValue(data: any, fieldKey: string): any {
  return locateFieldValue(data, fieldKey).value;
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
    if (mapping.direction === 'FRESH_TO_JIRA' || mapping.conditionUnmet === 'JIRA_TO_FRESH') continue;
    const value = extractFieldValue(jiraFields, mapping.jiraField);
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === 'object' && typeof item.accountId === 'string') users.set(item.accountId, item);
    }
  }
  return users;
}

/** One step of a field mapping that changed its value, for the debug trace. */
type MappingStep = { step: string; value: unknown } & Record<string, unknown>;

const isJiraUser = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && typeof (value as { accountId?: unknown }).accountId === 'string';

/** True when a step turned `before` into another value (a list compared item by item). */
function valueChanged(before: unknown, after: unknown): boolean {
  if (Array.isArray(before) && Array.isArray(after)) return before.length !== after.length || before.some((item, i) => item !== after[i]);
  return before !== after;
}

/** Records a step of a field mapping when it changed the value; does nothing without a trace (`steps` undefined). */
function noteStep(steps: MappingStep[] | undefined, step: string, before: unknown, after: unknown): void {
  if (steps && valueChanged(before, after)) steps.push({ step, value: traceValue(after) });
}

/**
 * A step of a field with a credential name as its line shows it: the step's value and the value-mapping entries it
 * matched (`from`, `to`, also per list item) as `[redacted]` unless empty. The step values are compact already.
 */
function redactStep(field: string, step: MappingStep): MappingStep {
  const redacted: MappingStep = { ...step, value: traceFieldValue(field, step.value) };
  if ('from' in step) redacted.from = traceFieldValue(field, step.from);
  if ('to' in step) redacted.to = traceFieldValue(field, step.to);
  if (Array.isArray(step.items)) {
    redacted.items = step.items.map(item => item !== null && typeof item === 'object'
      ? { ...item, ...('from' in item ? { from: traceFieldValue(field, item.from) } : {}), ...('to' in item ? { to: traceFieldValue(field, item.to) } : {}) }
      : item);
  }
  return redacted;
}

/** A value as the message of a field line names it: compact JSON, cut at 120 characters. */
function previewValue(value: unknown): string {
  const text = JSON.stringify(traceValue(value)) ?? 'undefined';
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** The field ids a record holds (top level, `fields`, `custom_fields`), at most 50, for a mapping that found none. */
function availableFieldIds(record: any): { available: string[]; availableTotal?: number } {
  const ids = new Set<string>();
  for (const root of [record, record?.fields, record?.custom_fields]) {
    if (!root || typeof root !== 'object' || Array.isArray(root)) continue;
    for (const key of Object.keys(root)) if (key !== 'fields' && key !== 'custom_fields') ids.add(key);
  }
  const all = [...ids];
  return all.length > 50 ? { available: all.slice(0, 50), availableTotal: all.length } : { available: all };
}

/**
 * The debug trace of one field mapping pass (Project Pitfalls §48): one DEBUG line per field mapping, skipped ones
 * included, and one INFO summary. Mapping and value-mapping entries are numbered from 1, as the rule editor lists them.
 * Opened only inside a trace session, so rule preview and API routes build none of it. Never throws.
 */
class FieldMappingTrace {
  private mappings = 0;
  private withValue = 0;
  private skipped: Record<string, number> = {};
  private valueMappingHits = 0;
  private valueMappingMisses = 0;

  private constructor(private readonly trace: TraceSession, private readonly title: string) {}

  /** The trace of a pass titled like `Jira → Freshworks (create)`, or undefined outside a trace session. */
  static open(title: string): FieldMappingTrace | undefined {
    const trace = currentTrace();
    return trace ? new FieldMappingTrace(trace, title) : undefined;
  }

  /** A mapping the pass skipped before reading its source field. */
  skip(position: number, mapping: FieldMapping, from: string, to: string, key: string, outcome: string): void {
    try {
      this.mappings++;
      this.skipped[key] = (this.skipped[key] ?? 0) + 1;
      this.trace.debug(`Field ${from} → ${to}: ${outcome}`, { index: position + 1, direction: mapping.direction ?? null, outcome });
    } catch { /* never throw from tracing */ }
  }

  /** Records the value-mapping step: the entry each value matched or that none did. */
  valueMapping(steps: MappingStep[], lookups: Array<ValueMappingEntryMatch | undefined>, isList: boolean, after: unknown): void {
    try {
      const describe = (found: ValueMappingEntryMatch | undefined): Record<string, unknown> => found
        ? { index: found.index + 1, from: traceValue(found.entry.from), to: traceValue(found.entry.to),
          matched: found.fromMatches && found.toMatches ? 'both' : found.fromMatches ? 'from' : 'to', returned: found.returned }
        : { noEntryMatched: true };
      for (const found of lookups) {
        if (found) this.valueMappingHits++;
        else this.valueMappingMisses++;
      }
      steps.push(isList
        ? { step: 'value mapping', value: traceValue(after), items: lookups.slice(0, 20).map(describe) }
        : { step: 'value mapping', value: traceValue(after), ...describe(lookups[0]) });
    } catch { /* never throw from tracing */ }
  }

  /**
   * A mapping that read its source field: where it was found, the steps that changed the value, the value and where
   * it goes. `read` is the value after the lookup and its aliases; when undefined, the record's field ids are listed.
   * When the source or the target field name is a credential name, every value of the line (raw, steps, the value
   * mapping entries, the value and its text) shows as `[redacted]` (`traceFieldValue`).
   */
  field(position: number, mapping: FieldMapping, from: string, to: string, detail: {
    source: string | undefined; raw: unknown; read: unknown; record: unknown; steps: MappingStep[] | undefined; value: unknown; target: string;
  }, skip?: { key: string; outcome: string }): void {
    try {
      const outcome = skip ? skip.outcome : detail.value === undefined ? 'not written: no value' : 'written';
      this.mappings++;
      if (skip) this.skipped[skip.key] = (this.skipped[skip.key] ?? 0) + 1;
      else if (detail.value !== undefined) this.withValue++;
      const hit = detail.steps?.find(step => step.step === 'value mapping' && typeof step.index === 'number');
      // The name that decides redaction: the target's when it is a credential name, else the source's.
      const name = isSecretFieldName(to) ? to : from;
      // These decision messages interpolate the resolved value, including defaults and value mappings.
      if (isSecretFieldName(name) && (detail.target === 'system.assignee' || detail.target === 'system.status')) {
        this.trace.addSecretValues(detail.value, 'jiraSystemField');
      }
      const value = traceFieldValue(name, detail.value);
      const steps = detail.steps && isSecretFieldName(name) ? detail.steps.map(step => redactStep(name, step)) : detail.steps;
      const msg = `Field ${from} → ${to}: ${outcome}${outcome === 'written' ? ` ${previewValue(isSecretFieldName(name) ? value : detail.value)}` : ''}${hit ? ` (value mapping #${String(hit.index)})` : ''}`;
      this.trace.debug(msg, {
        index: position + 1,
        direction: mapping.direction ?? null,
        source: detail.source ?? null,
        ...(detail.read === undefined ? availableFieldIds(detail.record) : {}),
        raw: traceFieldValue(name, detail.raw),
        ...(steps?.length ? { steps } : {}),
        value,
        target: detail.target,
        outcome
      });
    } catch { /* never throw from tracing */ }
  }

  /** The INFO line after the pass. */
  summary(): void {
    try {
      const skippedTotal = Object.values(this.skipped).reduce((sum, n) => sum + n, 0);
      const reasons = Object.entries(this.skipped).map(([reason, n]) => `${n} ${reason}`).join(', ');
      this.trace.info(`Mapped fields ${this.title}: ${this.mappings} mappings, ${this.withValue} with a value, ${skippedTotal} skipped${reasons ? ` (${reasons})` : ''}`, {
        mappings: this.mappings, withValue: this.withValue, skipped: this.skipped,
        valueMappingHits: this.valueMappingHits, valueMappingMisses: this.valueMappingMisses
      });
    } catch { /* never throw from tracing */ }
  }
}

/**
 * Jira fields shaped for Freshworks. `freshAgents` holds the Freshworks agent of each Jira account id the mapped
 * fields hold (`undefined` when none matches); a Jira user becomes that agent id, and a field whose user has none
 * is left out and named in `skipped` (JFSHD-106). With several active mappings into one Freshworks field the first owns it
 * (JFSHD-220), as in {@link mapCustomFieldsFreshToJira}.
 */
export function mapCustomFieldsJiraToFresh(
  integration: IntegrationRule,
  jiraFields: JiraIssueFields,
  isCreate: boolean = false,
  issueKey?: string,
  freshAgents: Map<string, number | undefined> = new Map()
): { subject?: string; description?: string; standard: Record<string, any>; custom: Record<string, any>; skipped: Array<{ field: string; jiraField: string; reason: string }> } {
  const res: { subject?: string; description?: string; standard: Record<string, any>; custom: Record<string, any>; skipped: Array<{ field: string; jiraField: string; reason: string }> } = { standard: {}, custom: {}, skipped: [] };
  // The first active mapping into a Freshworks field writes it, the one findPreferredFieldMapping gives the handlers for its
  // change detection and jiraDescriptionDoc for its files; a later one into the same field is ignored, also when the first has
  // no value to write.
  const written = new Set<string>();
  const fieldTrace = FieldMappingTrace.open(`Jira → Freshworks (${isCreate ? 'create' : 'update'})`);

  for (const [position, mapping] of integration.fieldMappings.entries()) {
    if (mapping.direction === 'FRESH_TO_JIRA') {
      fieldTrace?.skip(position, mapping, mapping.jiraField, mapping.freshField, 'other direction', 'skipped: mapping of the other direction');
      continue;
    }
    if (mapping.conditionUnmet === 'JIRA_TO_FRESH') {
      fieldTrace?.skip(position, mapping, mapping.jiraField, mapping.freshField, 'condition not met', 'skipped: the record does not meet its condition');
      continue;
    }
    if (isCreate && mapping.syncOnCreate === false) {
      fieldTrace?.skip(position, mapping, mapping.jiraField, mapping.freshField, 'create switch off', 'skipped: create switch off');
      continue;
    }
    if (!isCreate && mapping.syncOnUpdate === false) {
      fieldTrace?.skip(position, mapping, mapping.jiraField, mapping.freshField, 'update switch off', 'skipped: update switch off');
      continue;
    }
    const target = freshTargetField(mapping.freshField);
    if (written.has(target)) {
      fieldTrace?.skip(position, mapping, mapping.jiraField, mapping.freshField, 'earlier mapping', `skipped: an earlier mapping writes ${target}`);
      continue;
    }
    written.add(target);

    const located = locateFieldValue(jiraFields, mapping.jiraField);
    let val = located.value;
    const steps: MappingStep[] | undefined = fieldTrace ? [] : undefined;
    let before = val;
    if (val === undefined && mapping.jiraField === 'summary') val = jiraFields['title'];
    if (val === undefined && mapping.jiraField === 'title') val = jiraFields['summary'];
    noteStep(steps, 'title alias', before, val);
    before = val;
    if (isJiraIssueKeyField(mapping.jiraField) && issueKey) val = issueKey;
    if (val === undefined && isJiraIssueKeyField(mapping.jiraField) && jiraFields['key']) val = jiraFields['key'];
    noteStep(steps, 'issue key', before, val);
    const read = val;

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
    before = val;
    if (mapping.jiraField.replace(/^fields\./, '') === 'description') {
      val = stripCreationMarkersHtml(adfToHtml(val));
      noteStep(steps, 'description HTML', before, val);
    } else if (val && typeof val === 'object' && val.type === 'doc' && Array.isArray(val.content)) {
      // A Freshworks custom paragraph field holds plain text; HTML would show its tags (JFSHD-106).
      const asText = freshTarget.kind === 'custom' && mapping.freshField !== 'description';
      val = asText ? adfToText(val).replace(/\n+$/, '') : adfToHtml(val);
      noteStep(steps, asText ? 'ADF → text' : 'ADF → HTML', before, val);
    } else if (Array.isArray(val)) {
      val = val.map(unwrap);
      if (steps) noteStep(steps, before.some(isJiraUser) ? 'Jira user → agent' : 'unwrap', before, val);
    } else {
      val = unwrap(val);
      if (steps) noteStep(steps, isJiraUser(before) ? 'Jira user → agent' : 'unwrap', before, val);
    }
    if (unmatchedUser !== undefined) {
      const reason = `no Freshworks agent is mapped to Jira user ${JSON.stringify(unmatchedUser)}`;
      res.skipped.push({ field: mapping.freshField, jiraField: mapping.jiraField, reason });
      fieldTrace?.field(position, mapping, mapping.jiraField, mapping.freshField,
        { source: located.path, raw: located.value, read, record: jiraFields, steps, value: val, target: `${freshTarget.kind}.${freshTarget.key}` },
        { key: 'no Freshworks agent', outcome: `skipped: ${reason}` });
      continue;
    }
    // Jira labels the rule's label/tag filter keeps out are not copied, before the value mapping (JFSHD-110).
    if (integration.labelTagFilter && isLabelTagMapping(mapping) && val != null) {
      before = val;
      val = filterLabelTags(val, integration.labelTagFilter);
      noteStep(steps, 'label/tag filter', before, val);
    }

    if (val === undefined || val === null || val === '') {
      before = val;
      if (isCreate && mapping.defaultValueOnCreate !== undefined) {
        val = mapping.defaultValueOnCreate;
        noteStep(steps, 'default on create', before, val);
      } else if (mapping.emptyFallback !== undefined) {
        val = mapping.emptyFallback;
        noteStep(steps, 'empty fallback', before, val);
      }
    }

    if (val !== undefined && val !== null && val !== '' && mapping.valueMapping && mapping.valueMapping.length > 0) {
      const valueMapping = mapping.valueMapping;
      const lookups: Array<ValueMappingEntryMatch | undefined> | undefined = steps ? [] : undefined;
      // applyValueMapping, keeping the entry for the trace.
      const mapValue = (v: any): any => {
        const found = findValueMappingEntry(v, valueMapping, 'JIRA_TO_FRESH');
        lookups?.push(found);
        return found ? found.value : v;
      };
      const isList = Array.isArray(val);
      val = isList ? val.map(mapValue) : mapValue(val);
      if (steps && lookups) fieldTrace?.valueMapping(steps, lookups, isList, val);
    }

    if (target === 'subject' || target === 'description') res[target] = val;
    else if (val !== undefined) {
      res[freshTarget.kind][freshTarget.key] = val;
    }
    fieldTrace?.field(position, mapping, mapping.jiraField, mapping.freshField, {
      source: located.path, raw: located.value, read, record: jiraFields, steps, value: val, target
    });
  }

  fieldTrace?.summary();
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
  const fieldTrace = FieldMappingTrace.open(`Freshworks → Jira (${isCreate ? 'create' : 'update'})`);

  for (const [position, mapping] of integration.fieldMappings.entries()) {
    if (mapping.direction === 'JIRA_TO_FRESH') {
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'other direction', 'skipped: mapping of the other direction');
      continue;
    }
    if (mapping.conditionUnmet === 'FRESH_TO_JIRA') {
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'condition not met', 'skipped: the record does not meet its condition');
      continue;
    }
    if (isJiraIssueKeyField(mapping.jiraField)) { // Jira key is read-only
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'issue key read-only', 'skipped: the issue key is read-only');
      continue;
    }
    if (isCreate && mapping.syncOnCreate === false) {
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'create switch off', 'skipped: create switch off');
      continue;
    }
    if (!isCreate && mapping.syncOnUpdate === false) {
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'update switch off', 'skipped: update switch off');
      continue;
    }
    const target = jiraTargetField(mapping.jiraField);
    const owner = target === 'title' ? 'summary' : target;
    if (written.has(owner)) {
      fieldTrace?.skip(position, mapping, mapping.freshField, mapping.jiraField, 'earlier mapping', `skipped: an earlier mapping writes ${owner}`);
      continue;
    }
    written.add(owner);

    const located = locateFieldValue(freshTicket, mapping.freshField);
    let val = located.value;
    const steps: MappingStep[] | undefined = fieldTrace ? [] : undefined;
    let before = val;
    if (mapping.freshField === 'description') {
      val = freshTicket.description ?? freshTicket.description_text;
      if (typeof val === 'string') val = stripCreationMarkersHtml(val);
      noteStep(steps, 'description HTML', before, val);
    }
    before = val;
    if (val === undefined && freshTicket.custom_fields) {
      val = freshTicket.custom_fields[mapping.freshField];
      noteStep(steps, 'custom_fields fallback', before, val);
    }
    if (val === undefined && (mapping.freshField === 'subject' || mapping.freshField === 'title')) {
      val = freshTicket.subject ?? freshTicket.title;
      noteStep(steps, 'title alias', before, val);
    }
    const read = val;
    // Freshworks tags the rule's label/tag filter keeps out are not copied, before the value mapping (JFSHD-110).
    if (integration.labelTagFilter && isLabelTagMapping(mapping) && val != null) {
      before = val;
      val = filterLabelTags(val, integration.labelTagFilter);
      noteStep(steps, 'label/tag filter', before, val);
    }

    if (val === undefined || val === null || val === '') {
      before = val;
      if (isCreate && mapping.defaultValueOnCreate !== undefined) {
        val = mapping.defaultValueOnCreate;
        noteStep(steps, 'default on create', before, val);
      } else if (mapping.emptyFallback !== undefined) {
        val = mapping.emptyFallback;
        noteStep(steps, 'empty fallback', before, val);
      }
    }

    if (val !== undefined && val !== null && val !== '' && mapping.valueMapping && mapping.valueMapping.length > 0) {
      const valueMapping = mapping.valueMapping;
      const lookups: Array<ValueMappingEntryMatch | undefined> | undefined = steps ? [] : undefined;
      // applyValueMapping, keeping the entry for the trace.
      const mapValue = (v: any): any => {
        const found = findValueMappingEntry(v, valueMapping, 'FRESH_TO_JIRA');
        lookups?.push(found);
        return found ? found.value : v;
      };
      const isList = Array.isArray(val);
      val = isList ? val.map(mapValue) : mapValue(val);
      if (steps && lookups) fieldTrace?.valueMapping(steps, lookups, isList, val);
    }

    if (target === 'summary' || target === 'title') res.summary = val;
    else if (target === 'description') res.description = val;
    else if (['priority', 'assignee', 'status'].includes(target)) res.system[target] = val;
    else if (val !== undefined) res.custom[target] = val;
    fieldTrace?.field(position, mapping, mapping.freshField, mapping.jiraField, {
      source: located.path, raw: located.value, read, record: freshTicket, steps, value: val,
      target: target === 'summary' || target === 'title' ? 'summary' : target === 'description' ? 'description'
        : ['priority', 'assignee', 'status'].includes(target) ? `system.${target}` : `custom.${target}`
    });
  }

  fieldTrace?.summary();
  return res;
}

/**
 * The source values that a field mapping's own value mapping has no entry for, which the mapping passes send as they are
 * (rule preview, JFSHD-157). The mappings are selected as in {@link mapCustomFieldsJiraToFresh} and
 * {@link mapCustomFieldsFreshToJira}: direction, switches, condition, and the first mapping into a target. Each value is read by the
 * pass itself, run on that mapping alone without its value mapping and fallbacks, so an empty source gives nothing.
 */
export function findUnmappedValues(integration: IntegrationRule, record: JiraIssueFields | FreshTicket, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA',
  isCreate: boolean, issueKey?: string, freshAgents?: Map<string, number | undefined>): Array<{ field: string; value: unknown }> {
  const toFresh = direction === 'JIRA_TO_FRESH';
  const written = new Set<string>();
  const unmapped: Array<{ field: string; value: unknown }> = [];
  for (const mapping of integration.fieldMappings) {
    if (!isActiveMapping(mapping, direction, isCreate)) continue;
    if (!toFresh && isJiraIssueKeyField(mapping.jiraField)) continue;
    const jiraTarget = jiraTargetField(mapping.jiraField);
    const target = toFresh ? freshTargetField(mapping.freshField) : jiraTarget === 'title' ? 'summary' : jiraTarget;
    if (written.has(target)) continue;
    written.add(target);
    if (!mapping.valueMapping?.length) continue;

    const alone = { ...integration, fieldMappings: [{ ...mapping, valueMapping: undefined, defaultValueOnCreate: undefined, emptyFallback: undefined }] };
    let field: string;
    let value: unknown;
    if (toFresh) {
      const mapped = mapCustomFieldsJiraToFresh(alone, record as JiraIssueFields, isCreate, issueKey, freshAgents);
      const { kind, key } = classifyFreshField(mapping.freshField);
      const system = target === 'subject' || target === 'description';
      field = system ? target : kind === 'custom' ? `custom_fields.${key}` : key;
      value = system ? mapped[target] : mapped[kind][key];
    } else {
      const mapped = mapCustomFieldsFreshToJira(alone, record as FreshTicket, isCreate);
      field = target;
      value = target === 'summary' || target === 'description' ? mapped[target]
        : ['priority', 'assignee', 'status'].includes(target) ? mapped.system[target] : mapped.custom[target];
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null || item === '') continue;
      if (!findValueMappingEntry(item, mapping.valueMapping, direction)) unmapped.push({ field, value: item });
    }
  }
  return unmapped;
}
