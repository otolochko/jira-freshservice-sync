/** Field mappings with a condition: which of a rule's rows apply to one record (JFSHD-95, Project Pitfalls §57). */
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssue } from '../../types/index.js';
import { currentTrace } from '../trace/traceContext.js';
import { conditionRefusal, mappingCondition, type MappingDirection } from './fieldMapping.js';
import { describeTriggerFilters, matchesTriggerFilters, traceFilterNodes } from './triggerFilters.js';

/** Whether a field mapping of the rule has a condition in `direction`. */
export const hasConditions = (rule: IntegrationRule, direction: MappingDirection): boolean => rule.fieldMappings.some(m => mappingCondition(m, direction).length > 0);

/**
 * The rule as it applies to one record in `direction`: a mapping whose condition the source record does not meet is marked
 * `conditionUnmet`, which every mapping decision reads like a create or update switch that is off (`isActiveMapping`). The
 * single evaluation of a mapping's condition, for the handlers, the rule preview and the mapping signatures. Returns the
 * same object when no mapping has a condition in this direction, so a rule without conditions maps exactly as before.
 */
export function ruleForRecord(rule: IntegrationRule, direction: MappingDirection, record: Partial<JiraIssue> | Partial<FreshTicket>): IntegrationRule {
  if (!hasConditions(rule, direction)) return rule;
  const fieldMappings = rule.fieldMappings.map((mapping): FieldMapping => {
    const nodes = mappingCondition(mapping, direction);
    if (nodes.length && !matchesTriggerFilters(record, nodes, rule)) return { ...mapping, conditionUnmet: direction };
    return mapping.conditionUnmet === direction ? { ...mapping, conditionUnmet: undefined } : mapping;
  });
  return { ...rule, fieldMappings };
}

/** Writes each condition of `direction` and its result to the debug trace (Project Pitfalls §48). `rule` comes from {@link ruleForRecord}. Never throws. */
export function traceMappingConditions(rule: IntegrationRule, direction: MappingDirection, record: Partial<JiraIssue> | Partial<FreshTicket>): void {
  const trace = currentTrace();
  if (!trace) return;
  try {
    rule.fieldMappings.forEach((mapping, index) => {
      const nodes = mappingCondition(mapping, direction);
      if (!nodes.length || conditionRefusal(mapping, direction) === 'DIRECTION') return;
      const met = mapping.conditionUnmet !== direction;
      const [from, to] = direction === 'JIRA_TO_FRESH' ? [mapping.jiraField, mapping.freshField] : [mapping.freshField, mapping.jiraField];
      trace.debug(`Condition of field mapping #${index + 1} ${from} → ${to}: ${met ? 'met' : 'not met'}`, { index: index + 1, direction, met });
      traceFilterNodes(record, nodes, rule, direction === 'JIRA_TO_FRESH' ? 'jira' : 'fresh', 'debug');
    });
  } catch { /* never throw from tracing */ }
}

/** The mappings of `direction` the record does not meet, as the rule preview lists them. `rule` comes from {@link ruleForRecord}. */
export function unmetConditions(rule: IntegrationRule, direction: MappingDirection, isCreate: boolean): string[] {
  return rule.fieldMappings.filter(m => m.conditionUnmet === direction && conditionRefusal(m, direction) !== 'DIRECTION' && (isCreate ? m.syncOnCreate : m.syncOnUpdate) !== false)
    .map(m => `${direction === 'JIRA_TO_FRESH' ? `${m.jiraField} → ${m.freshField}` : `${m.freshField} → ${m.jiraField}`} (its condition is not met: ${describeTriggerFilters(mappingCondition(m, direction))})`);
}
