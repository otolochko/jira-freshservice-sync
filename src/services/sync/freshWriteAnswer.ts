/** Ticket fields that Freshservice leaves out of its answer to a create or an update (JFSHD-222, Project Pitfalls §1). */
import type { FreshClient } from '../freshservice/freshClient.js';
import { freshCode } from '../freshservice/freshPayload.js';
import type { FreshTicket, IntegrationRule } from '../../types/index.js';
import { freshTargetField, mappingCondition } from './fieldMapping.js';
import { warnSwallowed } from './handlerContext.js';
import { extractFilterConditions } from './triggerFilters.js';

/** Stored, and returned by a GET, but missing from the answer to a `POST` or `PUT`, also when the request wrote them. */
const UNANSWERED = ['impact', 'urgency'];

/** The codes a write sent for these fields, as Freshservice stores them (`High (ID: 3)` is 3). An empty value has none: Freshservice sets the field to its default. */
export function sentFreshCodes(sent: Record<string, any>): Record<string, number> {
  return Object.fromEntries(UNANSWERED.map(key => [key, freshCode(sent[key])] as const).filter(([, code]) => code > 0));
}

/** The fields an update cleared, which hold a default of Freshservice now. */
export function clearedFreshFields(sent: Record<string, any>): string[] {
  const codes = sentFreshCodes(sent);
  return UNANSWERED.filter(key => Object.hasOwn(sent, key) && !Object.hasOwn(codes, key));
}

/**
 * The fields a new pair needs although `known`, the answer to the creation with the codes it sent, does not hold them:
 * `written`, which a Jira -> Freshworks mapping writes, also one that is off for this creation, and `read`, which a
 * condition of the other direction reads. A field that only a Freshworks -> Jira mapping reads is not needed: Jira has no
 * value for it yet, so the first run in that direction copies it.
 */
export function unknownAfterCreation(integration: IntegrationRule, known: Record<string, any>): { written: string[]; read: string[] } {
  const unknown = UNANSWERED.filter(key => !Object.hasOwn(known, key));
  const names = (field: string, key: string) => freshTargetField(field) === `standard.${key}`;
  const conditions = integration.fieldMappings.flatMap(m => extractFilterConditions(mappingCondition(m, 'FRESH_TO_JIRA')));
  return {
    written: unknown.filter(key => integration.fieldMappings.some(m => m.direction !== 'FRESH_TO_JIRA' && names(m.freshField, key))),
    read: unknown.filter(key => conditions.some(condition => names(condition.field, key)))
  };
}

/** The answer to a write with those of `fields` it lacks, read from the ticket. When that fails, the answer as it is. */
export async function completeFreshAnswer(client: FreshClient, ticketId: number, answer: FreshTicket, fields: string[]): Promise<FreshTicket> {
  const missing = fields.filter(key => !Object.hasOwn(answer ?? {}, key));
  if (!missing.length) return answer;
  try {
    const stored = await client.getTicket(ticketId);
    return { ...answer, ...Object.fromEntries(missing.filter(key => Object.hasOwn(stored, key)).map(key => [key, stored[key]])) };
  } catch (error) {
    warnSwallowed('Reading back Freshworks ticket after a write', `#${ticketId}`, error);
    return answer;
  }
}
