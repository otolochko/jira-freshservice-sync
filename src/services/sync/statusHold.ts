import type { EntityFieldSnapshot, FieldMapping, IntegrationRule, SyncLink } from '../../types/index.js';
import { classifyFreshField, isJiraStatusField } from './fieldMapping.js';
import { completeJiraBaseline } from './linkSnapshots.js';

// Which status a pair's earlier run holds back (Project Pitfalls §30, §50), shared by the handlers and the rule preview.

/** Why a Jira -> Freshworks run does not copy the Jira status unless it changed since the baseline; both false: no hold. */
export interface JiraStatusHold {
  /**
   * A Freshworks -> Jira status write is unfinished (a transition path stopped part way, or a creation's initial status):
   * the baseline holds a status the sync reached on the way, which must not go back to the ticket.
   */
  pendingHeld: boolean;
  /** The ticket still has a Freshworks status that a Freshworks -> Jira run deliberately left unsynced (JFSHD-214). */
  freshStatusKept: boolean;
}

/** Not for a Jira -> Freshworks rule, which hands the pair to Jira. */
export function jiraStatusHold(link: SyncLink, integration: IntegrationRule): JiraStatusHold {
  if (integration.direction === 'JIRA_TO_FRESH') return { pendingHeld: false, freshStatusKept: false };
  const { pendingJiraTransition, pendingPostCreate, unsyncedStatus, freshSnapshot } = link.metadata ?? {};
  return {
    pendingHeld: Boolean(pendingJiraTransition || pendingPostCreate),
    freshStatusKept: unsyncedStatus?.side === 'FRESH' && freshSnapshot?.status !== undefined && String(freshSnapshot.status) === String(unsyncedStatus.status)
  };
}

/**
 * The Jira baseline a run compares with. A held one without a status shows no Jira change since the hold: what the issue
 * has now becomes the baseline, uncopied (JFSHD-217).
 */
export function jiraBaselineUnderHold(hold: JiraStatusHold, stored: EntityFieldSnapshot | undefined, current: EntityFieldSnapshot): EntityFieldSnapshot | undefined {
  return (hold.pendingHeld || hold.freshStatusKept) && stored && stored.status === undefined ? completeJiraBaseline(stored, current) : stored;
}

/**
 * A field mapping held back like the status: while a Freshworks -> Jira status write is unfinished, one that copies the
 * Jira status (to the Freshworks status or a custom field); while the ticket keeps a status left unsynced, one that
 * writes the Freshworks status, whatever Jira field it reads (a mirror of the Jira status in a custom field is not held).
 */
export function holdsStatusMapping(hold: JiraStatusHold, mapping: FieldMapping | undefined): boolean {
  if (!mapping) return false;
  const target = classifyFreshField(mapping.freshField);
  return (hold.pendingHeld && isJiraStatusField(mapping.jiraField)) || (hold.freshStatusKept && target.kind === 'standard' && target.key === 'status');
}

/**
 * Whether the issue still has a Jira status that a Jira -> Freshworks run deliberately left unsynced (JFSHD-214): only a
 * change of the ticket's status moves it. Only for a rule that syncs Jira -> Freshworks; the caller leaves out a Jira
 * status that a field mapping owns, which has its own change detection.
 */
export function jiraStatusLeftUnsynced(link: SyncLink, integration: IntegrationRule): boolean {
  const { unsyncedStatus, jiraSnapshot } = link.metadata ?? {};
  return integration.direction !== 'FRESH_TO_JIRA' && unsyncedStatus?.side === 'JIRA'
    && jiraSnapshot?.status !== undefined && String(jiraSnapshot.status) === String(unsyncedStatus.status);
}
