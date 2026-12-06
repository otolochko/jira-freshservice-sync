/** Jira labels <-> Freshworks tags: the rule's label/tag filter and the merge that keeps target-only items. */
import type { FieldMapping, IntegrationRule, LabelTagFilter } from '../../types/index.js';
import { applyValueMapping } from './fieldMappers.js';

/** True for a field mapping between Jira labels (`labels` or `fields.labels`) and Freshworks tags, in any direction. */
export function isLabelTagMapping(mapping: Pick<FieldMapping, 'jiraField' | 'freshField'>): boolean {
  return (mapping.jiraField === 'labels' || mapping.jiraField === 'fields.labels') && mapping.freshField === 'tags';
}

/** A filter pattern as a whole-item, case-insensitive expression; `*` matches any run of characters. */
const patternExpression = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'is');

/** True when `filter` lets `item` sync: always without a filter, a matching item under ALLOW, a non-matching one under DENY. */
export function labelTagAllowed(item: string, filter: LabelTagFilter | undefined): boolean {
  if (!filter) return true;
  const matches = filter.patterns.some(pattern => patternExpression(pattern).test(item));
  return filter.mode === 'ALLOW' ? matches : !matches;
}

/** Labels or tags as a list of non-empty strings: an array, one string, or nothing (empty list). */
function labelTagItems(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(item => item !== undefined && item !== null && item !== '').map(String);
  return typeof value === 'string' && value !== '' ? [value] : [];
}

const unique = (items: string[]): string[] => [...new Set(items)];

/** The items of `value` that `filter` lets sync, in their order. */
export function filterLabelTags(value: unknown, filter: LabelTagFilter | undefined): string[] {
  return labelTagItems(value).filter(item => labelTagAllowed(item, filter));
}

/** Filtered source items after the mapping's value mapping (the field mappers' own `applyValueMapping`), deduplicated. */
function managedItems(value: unknown, filter: LabelTagFilter | undefined, mapping: Pick<FieldMapping, 'valueMapping'>,
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): string[] {
  const items = filterLabelTags(value, filter);
  const valueMapping = mapping.valueMapping;
  return unique(valueMapping?.length ? items.map(item => String(applyValueMapping(item, valueMapping, direction))) : items);
}

/**
 * The target list an update writes for a labels <-> tags mapping. The source items the filter lets sync, value
 * mapped, are the managed ones. Without a `base` (no previous source value, a forced sync or a changed mapping or
 * filter) the result is the target plus every managed item, nothing removed. With a `base` (the source's previous
 * value) only the difference is applied: managed items added since then are appended, those removed since then are
 * dropped from the target. Target items that never came from the source are kept; the target's order is kept.
 */
export function mergeLabelTags(args: {
  mapping: Pick<FieldMapping, 'valueMapping'>;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  filter: LabelTagFilter | undefined;
  source: unknown;
  base: unknown;
  target: unknown;
}): string[] {
  const { mapping, direction, filter } = args;
  const managedSource = managedItems(args.source, filter, mapping, direction);
  const target = unique(labelTagItems(args.target));
  if (args.base === undefined) return unique([...target, ...managedSource]);
  const managedBase = new Set(managedItems(args.base, filter, mapping, direction));
  const added = managedSource.filter(item => !managedBase.has(item));
  const removed = new Set([...managedBase].filter(item => !managedSource.includes(item)));
  return unique([...target.filter(item => !removed.has(item)), ...added]);
}

/**
 * True when the direction opposite to `written` (the one that just wrote merged labels or tags) also syncs labels <->
 * tags on update: the rule runs that direction and a labels <-> tags mapping serves it (counted as `mappingSignatures`
 * counts mappings). Its handler compares the written side against that side's baseline, so the baseline must keep the
 * target's own unsynced edits visible.
 */
export function labelTagsSyncedBack(integration: Pick<IntegrationRule, 'direction' | 'fieldMappings'>, written: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'): boolean {
  return integration.direction !== written &&
    integration.fieldMappings.some(m => isLabelTagMapping(m) && m.syncOnUpdate !== false && m.direction !== written);
}

/** True when both hold the same labels or tags, whatever their order or repetitions. */
export function sameLabelTagSet(a: unknown, b: unknown): boolean {
  const left = new Set(labelTagItems(a));
  const right = new Set(labelTagItems(b));
  return left.size === right.size && [...left].every(item => right.has(item));
}
