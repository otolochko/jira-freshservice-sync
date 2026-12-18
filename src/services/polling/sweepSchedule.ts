import { DEFAULT_LINKED_SWEEP } from '../../db/database.js';
import type { IntegrationRule, PollingState } from '../../types/index.js';

/**
 * Which linked-pair sweep groups of a direction are due at `nowMs`: a group is due when it is enabled and its interval has
 * elapsed since its last sweep, or it was never swept; `resyncChecks` makes the active group due on every cycle. The
 * poller sweeps a due group only after a full scan, so a partial scan defers it (Project Pitfalls §8, §12); health reports
 * a group that is due after a partial scan as deferred. This is the one implementation of "due" for both.
 */
export function dueLinkedSweeps(rule: IntegrationRule, state: Pick<PollingState, 'lastReconciledAt' | 'lastClosedReconciledAt'>,
  nowMs: number): { active: boolean; closed: boolean } {
  const sweep = { ...DEFAULT_LINKED_SWEEP, ...rule.linkedSweep };
  const due = (last: string | undefined, minutes: number) => !last || nowMs - Date.parse(last) >= minutes * 60_000;
  return {
    active: sweep.activeEnabled && (Boolean(rule.resyncChecks) || due(state.lastReconciledAt, sweep.activeIntervalMinutes)),
    closed: sweep.closedEnabled && due(state.lastClosedReconciledAt, sweep.closedIntervalMinutes)
  };
}
