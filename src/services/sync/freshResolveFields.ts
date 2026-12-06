/** Fields a rule adds to the Freshworks update that resolves or closes a ticket. */
import { normalizeFreshPayload } from '../freshservice/freshPayload.js';
import type { FreshResolveField, FreshTicket } from '../../types/index.js';
import { classifyFreshField } from './fieldMapping.js';
import { renderTemplate } from './textTemplate.js';

/** The shape `FreshClient.updateTicket` accepts: top-level fields plus `customFields`. */
type FreshUpdate = { customFields?: Record<string, any>; [key: string]: any };

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

/** True when the update sets the status to Resolved (4) or Closed (5). */
export function closesFreshTicket(update: { status?: unknown }): boolean {
  if (update.status === undefined || update.status === null) return false;
  const status = normalizeFreshPayload({ status: update.status }).status;
  return status === 4 || status === 5;
}

/**
 * Adds the rule's resolve/close fields to an update that closes the ticket.
 * A field the update already sets, or that already has a value in the ticket, is left alone,
 * so a field mapping and an agent's own text both win over the fixed value.
 * Returns the configured names of the fields it added.
 */
export function addFreshResolveFields(
  update: FreshUpdate,
  fields: FreshResolveField[] | undefined,
  ticket: Partial<FreshTicket>,
  jiraKey: string
): string[] {
  const added: string[] = [];
  for (const { field, value } of fields || []) {
    const target = classifyFreshField(field);
    const text = renderTemplate(value, { jiraKey });
    if (target.kind === 'standard') {
      // The handlers set the responder as `responderId`; the client turns it into `responder_id`.
      const key = target.key === 'responder_id' ? 'responderId' : target.key;
      if (update[key] !== undefined || (key === 'responderId' && update.responder_id !== undefined) || !isEmpty(ticket[target.key])) continue;
      update[key] = text;
    } else {
      if (update.customFields?.[target.key] !== undefined || !isEmpty(ticket.custom_fields?.[target.key])) continue;
      update.customFields = { ...update.customFields, [target.key]: text };
    }
    added.push(field);
  }
  return added;
}
