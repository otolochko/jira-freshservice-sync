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
