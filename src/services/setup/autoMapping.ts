/**
 * Pure auto-mapping suggestions for the setup wizard: no I/O.
 *
 * Only pairs the sync engine writes correctly are proposed. `freshToJira` writes raw values into Jira custom
 * fields, so Jira select and textarea fields would reject them; selects are therefore proposed JIRA_TO_FRESH only.
 */
import type { FieldMapping, PriorityMappingItem, StatusMappingItem, SyncDirection, ValueMapping } from '../../types/index.js';
import { resolveJiraPriorityToFresh } from '../sync/statusPriorityMapping.js';
import type { IntegrationRule } from '../../types/index.js';

export interface CreateMetaFieldLike {
  fieldId: string;
  name: string;
  required?: boolean;
  schema?: { type?: string; custom?: string; items?: string };
  allowedValues?: any[];
}

export interface SkippedSuggestion {
  side: 'jira' | 'fresh' | 'both';
  field?: string;
  value?: string;
  reason: string;
}

export type FieldSuggestion = FieldMapping & { reason: string };
export type StatusSuggestion = StatusMappingItem & { reason: string };
export type PrioritySuggestion = PriorityMappingItem & { reason: string };

/** Lowercase, diacritics and a leading `cf_` removed, non-alphanumerics collapsed to single spaces. */
export function normalizeName(value: string): string {
  return String(value ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLowerCase()
    .replace(/^cf_/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Option labels of a Freshworks `choices` value: strings, objects, `[id, label]` pairs or a plain object map. */
export function choiceLabels(choices: unknown): string[] {
  const labels: string[] = [];
  const pick = (item: unknown): string | undefined => {
    if (typeof item === 'string') return item;
    if (typeof item === 'number') return undefined;
    if (Array.isArray(item)) {
      const strings = item.filter((part): part is string => typeof part === 'string');
      return strings.find(part => !/^\d+$/.test(part)) ?? strings[0];
    }
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      for (const key of ['value', 'label', 'name']) if (typeof record[key] === 'string') return record[key] as string;
    }
    return undefined;
  };
  if (Array.isArray(choices)) {
    for (const item of choices) { const label = pick(item); if (label !== undefined && label.trim()) labels.push(label); }
  } else if (choices && typeof choices === 'object') {
    for (const key of Object.keys(choices)) if (key.trim()) labels.push(key);
  }
  return labels;
}

/**
 * Statuses offered by the Freshworks `status` ticket field, sorted by code: Freshservice `[{ id, value }]`,
 * Freshdesk `{ "<id>": [agentLabel, customerLabel] }` (the agent label is used), `[[id, label]]` or `{ "<id>": label }`.
 * Only positive integer codes with a label are kept, each once; `[]` when the field is absent.
 */
export function freshStatusChoices(fields: unknown): Array<{ id: number; name: string }> {
  const field = Array.isArray(fields) ? fields.find(item => item?.name === 'status') : undefined;
  const choices: unknown = field?.choices;
  const entries: Array<[unknown, unknown]> = [];
  if (Array.isArray(choices)) {
    for (const item of choices) {
      if (Array.isArray(item)) entries.push([item[0], item.slice(1)]);
      else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        entries.push([record.id, ['value', 'label', 'name'].map(key => record[key])]);
      }
    }
  } else if (choices && typeof choices === 'object') {
    for (const [id, value] of Object.entries(choices)) entries.push([id, Array.isArray(value) ? value : [value]]);
  }
  const statuses = new Map<number, string>();
  for (const [rawId, labels] of entries) {
    const id = typeof rawId === 'string' && /^\d+$/.test(rawId.trim()) ? Number(rawId) : rawId;
    const name = (labels as unknown[]).find((label): label is string => typeof label === 'string' && label.trim().length > 0);
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || name === undefined || statuses.has(id)) continue;
    statuses.set(id, name.trim());
  }
  return [...statuses].sort((a, b) => a[0] - b[0]).map(([id, name]) => ({ id, name }));
}

const freshLabel = (field: any): string => String(field?.label || field?.name || '');
/** Freshdesk marks custom fields with `default: false`, Freshservice with `default_field: false`. */
const isFreshCustom = (field: any): boolean =>
  field?.default === false || field?.default_field === false || String(field?.name ?? '').startsWith('cf_');

type JiraKind = 'text' | 'number' | 'select' | 'other';
function jiraKind(field: CreateMetaFieldLike): JiraKind {
  const type = field.schema?.type;
  if (type === 'string' && String(field.schema?.custom ?? '').endsWith(':textfield')) return 'text';
  if (type === 'number') return 'number';
  if (type === 'option') return 'select';
  return 'other';
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) || []), item]);
  }
  return groups;
}

function buildValueMapping(jiraField: CreateMetaFieldLike, freshField: any, skipped: SkippedSuggestion[]): ValueMapping[] {
  const freshByName = groupBy(choiceLabels(freshField.choices), normalizeName);
  const mapping: ValueMapping[] = [];
  const seen = new Set<string>();
  for (const option of jiraField.allowedValues || []) {
    const jiraValue = typeof option === 'string' ? option : String(option?.value ?? option?.name ?? '');
    if (!jiraValue.trim() || seen.has(jiraValue)) continue;
    seen.add(jiraValue);
    const matches = freshByName.get(normalizeName(jiraValue)) || [];
    if (matches.length !== 1) {
      skipped.push({ side: 'jira', field: jiraField.fieldId, value: jiraValue,
        reason: matches.length ? `Option matches several ${freshLabel(freshField)} choices` : `No ${freshLabel(freshField)} choice with this name` });
      continue;
    }
    // Case-only differences already pass through applyValueMapping.
    if (matches[0].trim().toLowerCase() !== jiraValue.trim().toLowerCase()) mapping.push({ from: jiraValue, to: matches[0] });
  }
  return mapping;
}

/** Pairs Jira create-screen custom fields with Freshworks custom fields by unique name and compatible type. */
export function suggestFieldMappings(
  jiraCreateMeta: CreateMetaFieldLike[],
  freshFields: any[],
  direction: SyncDirection
): { mappings: FieldSuggestion[]; skipped: SkippedSuggestion[] } {
  const mappings: FieldSuggestion[] = [];
  const skipped: SkippedSuggestion[] = [];
  const jiraCandidates = (jiraCreateMeta || []).filter(field => field.fieldId.startsWith('customfield_'));
  const freshCandidates = (freshFields || []).filter(isFreshCustom);
  const jiraByName = groupBy(jiraCandidates, field => normalizeName(field.name));
  const freshByName = groupBy(freshCandidates, field => normalizeName(freshLabel(field)));

  for (const [name, jiraMatches] of jiraByName) {
    const freshMatches = freshByName.get(name);
    if (!freshMatches) continue;
    if (jiraMatches.length > 1 || freshMatches.length > 1) {
      skipped.push({ side: 'both', field: jiraMatches.map(f => f.fieldId).join(', '), reason: `Ambiguous name "${name}": ${jiraMatches.length} Jira and ${freshMatches.length} Freshworks fields match; map manually` });
      continue;
    }
    const jira = jiraMatches[0];
    const fresh = freshMatches[0];
    const kind = jiraKind(jira);
    const freshType = String(fresh.type ?? '');
    const base = { jiraField: jira.fieldId, freshField: String(fresh.name), syncOnCreate: true, syncOnUpdate: true };
    const skip = (reason: string) => skipped.push({ side: 'both', field: jira.fieldId, reason });

    if (kind === 'text' && freshType === 'custom_text') {
      mappings.push({ ...base, direction, reason: `Single-line text fields with the same name "${jira.name}"` });
    } else if (kind === 'number' && (freshType === 'custom_number' || freshType === 'custom_decimal')) {
      mappings.push({ ...base, direction, reason: `Number fields with the same name "${jira.name}"` });
    } else if (kind === 'select' && freshType === 'custom_dropdown') {
      if (direction === 'FRESH_TO_JIRA') {
        skip(`"${jira.name}": Jira select fields cannot be written from Freshworks yet; map manually if needed`);
        continue;
      }
      const valueMapping = buildValueMapping(jira, fresh, skipped);
      mappings.push({
        ...base, direction: 'JIRA_TO_FRESH', ...(valueMapping.length ? { valueMapping } : {}),
        reason: direction === 'BIDIRECTIONAL'
          ? `Select to dropdown with the same name "${jira.name}"; downgraded to Jira to Freshworks because Freshworks values cannot be written to Jira select fields`
          : `Select to dropdown with the same name "${jira.name}"`
      });
    } else if (kind === 'other' || freshType === 'custom_text' || freshType === 'custom_number' || freshType === 'custom_decimal' || freshType === 'custom_dropdown') {
      skip(`"${jira.name}": type not auto-mappable (Jira ${jira.schema?.type ?? 'unknown'}, Freshworks ${freshType || 'unknown'}); map manually`);
    } else {
      skip(`"${jira.name}": type not auto-mappable; map manually`);
    }
  }
  return { mappings, skipped };
}

const phrase = (name: string, words: string[]) => words.some(word => ` ${name} `.includes(` ${word} `));

/** [Freshworks code, keywords] in match priority order. */
const STATUS_KEYWORDS: Array<[number, string[]]> = [
  [5, ['closed', 'cancelled', 'canceled', 'rejected', 'declined', 'won t do', 'wont do']],
  [4, ['resolved', 'done', 'fixed']],
  [3, ['pending', 'waiting', 'on hold', 'blocked']],
  [2, ['open', 'new', 'to do', 'backlog']]
];
const CATEGORY_CODES: Record<string, number> = { 'to do': 2, new: 2, 'in progress': 3, indeterminate: 3, done: 4 };

/**
 * Maps Jira statuses to Freshworks codes, preferred status first for each code (Fresh to Jira uses the first row).
 * A Freshworks status (custom ones included, see `freshStatusChoices`) with the same normalized name wins;
 * otherwise keywords and the Jira status category pick one of the default codes 2-5.
 */
export function suggestStatusMappings(
  jiraStatuses: Array<{ name: string; category?: string }>,
  freshStatuses: Array<{ id: number; name: string }> = []
): { mappings: StatusSuggestion[]; skipped: SkippedSuggestion[] } {
  const skipped: SkippedSuggestion[] = [];
  const freshByName = new Map<string, { id: number; name: string }>();
  for (const status of freshStatuses) {
    const key = normalizeName(status.name);
    if (key && !freshByName.has(key)) freshByName.set(key, status);
  }
  const ranked: Array<{ code: number; rank: number; index: number; row: StatusSuggestion }> = [];
  const seen = new Set<string>();
  (jiraStatuses || []).forEach((status, index) => {
    const name = String(status?.name ?? '').trim();
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    const normalized = normalizeName(name);
    const named = freshByName.get(normalized);
    if (named) {
      ranked.push({ code: named.id, rank: 0, index, row: { jiraStatus: name, freshStatus: String(named.id), reason: `Status name "${name}" matches Freshworks status "${named.name}"` } });
      return;
    }
    const keyword = STATUS_KEYWORDS.find(([, words]) => phrase(normalized, words));
    const categoryCode = CATEGORY_CODES[normalizeName(status.category ?? '')];
    const code = keyword?.[0] ?? categoryCode;
    if (code === undefined) {
      skipped.push({ side: 'jira', value: name, reason: 'No keyword or status category matches a Freshworks status; map manually' });
      return;
    }
    const literal = code === 2 && (normalized === 'to do' || normalized === 'open');
    const rank = literal ? 0 : keyword ? 1 : 2;
    ranked.push({
      code, rank, index,
      row: { jiraStatus: name, freshStatus: String(code), reason: keyword ? `Status name "${name}" matches a Freshworks status keyword` : `Status category "${status.category}" maps to this Freshworks status` }
    });
  });
  ranked.sort((a, b) => a.code - b.code || a.rank - b.rank || a.index - b.index);
  const mappings = ranked.map(item => item.row);
  const firstCreation = mappings.find(row => row.freshStatus === '2');
  if (firstCreation) firstCreation.isCreationDefault = true;
  return { mappings, skipped };
}

/** Maps Jira priorities to Freshworks 1-4 with the engine's own name rules. */
export function suggestPriorityMappings(jiraPriorities: Array<{ name: string }>): PrioritySuggestion[] {
  const seen = new Set<string>();
  const result: PrioritySuggestion[] = [];
  for (const priority of jiraPriorities || []) {
    const name = String(priority?.name ?? '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const freshPriority = resolveJiraPriorityToFresh(name, {} as IntegrationRule);
    result.push({ jiraPriority: name, freshPriority, reason: `Priority name "${name}" resolves to Freshworks priority ${freshPriority}` });
  }
  return result;
}
