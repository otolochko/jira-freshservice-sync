import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentTrace } from '../services/trace/traceContext.js';

/**
 * A run is the processing of one record: one queue job, one manual sync, one migration item.
 * Every sync log entry written while a run is active carries its id, so the dashboard can show
 * one row per run and expand it to the entries.
 */
export interface LogRun {
  runId: string;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  /** Execution number within the run; set by `AppDatabase.addLog` on the first entry of an execution. */
  attempt?: number;
  /** The rule revision the run uses; set by `stampRunRuleVersion` when the handler resolves the rule. */
  ruleVersion?: number;
}

const storage = new AsyncLocalStorage<LogRun>();

/**
 * Runs `fn` inside a log run. A retry passes the same `runId`, so its entries join the same run as a
 * new attempt. Called inside an active run it joins that run instead of starting another.
 */
export function withLogRun<T>(run: { runId?: string; direction?: LogRun['direction'] }, fn: () => Promise<T>): Promise<T> {
  if (storage.getStore()) return fn();
  return storage.run({ runId: run.runId ?? crypto.randomUUID(), direction: run.direction }, fn);
}

/** The run the current code executes in, if any. */
export function currentLogRun(): LogRun | undefined {
  return storage.getStore();
}

/**
 * Records on the active run the rule revision it uses: the rule's latest revision, read right after the handler read
 * the rule (call it with no `await` in between, so no save can come between the two reads). No-op outside a run.
 */
export function stampRunRuleVersion(db: { currentRuleVersion?(integrationId: string): number | null }, integrationId: string): void {
  const run = storage.getStore();
  // `?.`: the handler suites' stand-in databases do not have it.
  const version = db.currentRuleVersion?.(integrationId) ?? undefined;
  if (run) run.ruleVersion = version;
  currentTrace()?.setMeta({ integrationId, ruleVersion: version });
}
