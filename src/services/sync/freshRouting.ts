import type { FreshTicket, IntegrationRule } from '../../types/index.js';

/** Route only new records; linked records keep their integration after fields change. */
export function matchesFreshNewItem(rule: IntegrationRule, ticket: Partial<FreshTicket>): boolean {
  return rule.direction !== 'JIRA_TO_FRESH' &&
    (!rule.freshTicketType?.trim() || rule.freshTicketType.trim().toLowerCase() === String(ticket.type ?? '').trim().toLowerCase()) &&
    (!rule.freshDepartmentId || rule.freshDepartmentId === ticket.department_id) &&
    (!rule.freshGroupId || rule.freshGroupId === ticket.group_id) &&
    (!rule.freshCompanyId || rule.freshCompanyId === ticket.company_id) &&
    (!rule.freshProductId || rule.freshProductId === ticket.product_id) &&
    (!rule.freshWorkspaceId || rule.freshWorkspaceId === ticket.workspace_id);
}

/**
 * Why a ticket does not match a rule's Freshworks routing, checked in the order `matchesFreshNewItem` checks it, then
 * a one-way Jira ⟶ Freshworks direction; null when it matches. The text of the handler's SKIPPED reason and of the
 * polling trace's discovery drops. `matchesFreshNewItem` stays the decision (rule preview and reconcile use it).
 */
export function freshRoutingMismatch(rule: IntegrationRule, ticket: Partial<FreshTicket>): string | null {
  if (rule.freshTicketType?.trim() && rule.freshTicketType.trim().toLowerCase() !== String(ticket.type ?? '').trim().toLowerCase()) {
    return `Ticket type '${ticket.type || 'none'}' does not match rule ticket type '${rule.freshTicketType}'`;
  }
  if (rule.freshDepartmentId && rule.freshDepartmentId !== ticket.department_id) {
    return `Ticket department ID '${ticket.department_id || 'none'}' does not match rule department ID '${rule.freshDepartmentId}'`;
  }
  if (rule.freshGroupId && rule.freshGroupId !== ticket.group_id) {
    return `Ticket group ID '${ticket.group_id || 'none'}' does not match rule group ID '${rule.freshGroupId}'`;
  }
  if (rule.freshCompanyId && rule.freshCompanyId !== ticket.company_id) {
    return `Ticket company ID '${ticket.company_id || 'none'}' does not match rule company ID '${rule.freshCompanyId}'`;
  }
  if (rule.freshProductId && rule.freshProductId !== ticket.product_id) {
    return `Ticket product ID '${ticket.product_id || 'none'}' does not match rule product ID '${rule.freshProductId}'`;
  }
  if (rule.freshWorkspaceId && rule.freshWorkspaceId !== ticket.workspace_id) {
    return `Ticket workspace ID '${ticket.workspace_id || 'none'}' does not match rule workspace ID '${rule.freshWorkspaceId}'`;
  }
  if (rule.direction === 'JIRA_TO_FRESH') return 'Rule direction is one-way Jira ⟶ Freshworks';
  return null;
}
