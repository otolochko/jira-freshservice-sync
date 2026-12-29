import { ConnectionUnreadableError } from '../../db/database.js';
import type { Connection, IntegrationRule, MetadataCheck, MetadataCheckResponse } from '../../types/index.js';
import { isPollingExpected } from './healthReport.js';
import { compareRuleMetadata, type MetadataCheckDeps, type MetadataComparison } from './metadataCheck.js';

/** A rule is checked again this long after a complete check. */
export const CHECK_INTERVAL_MS = 24 * 3600_000;
/** And this long after a check a rate limit, an outage or an unexpected error left incomplete. */
export const RETRY_INTERVAL_MS = 3600_000;

/** A check that cannot start, or whose result was not stored. */
export class MetadataCheckError extends Error {
  constructor(readonly statusCode: 404 | 409, message: string) {
    super(message);
    this.name = 'MetadataCheckError';
  }
}

export interface MetadataCheckServiceDeps extends MetadataCheckDeps {
  /** Whether maintenance holds the rule, or without an id every rule: no automatic check starts then (default: never). */
  isPaused?: (integrationId?: string) => boolean;
}

/**
 * Runs the metadata checks of the saved rules (JFSHD-161): one due rule per `runDue` (the server calls it every minute) and
 * the check an operator asks for. The result is stored, so health and the Inbox only read it.
 */
export class MetadataCheckService {
  private readonly running = new Map<string, Promise<unknown>>();
  /** Connections a running check reads: checks of several rules never ask one of them at the same time. */
  private readonly busy = new Set<string>();
  private readonly stopping = new AbortController();
  /**
   * Rules whose check ended without a result (an unreadable connection, an unexpected error): left alone until `until`
   * (epoch ms) while nothing about them changes. In memory: a restart tries again.
   */
  private readonly failed = new Map<string, { basis: string | null; until: number }>();
  private readonly now: () => number;

  constructor(private readonly deps: MetadataCheckServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Ends the requests in flight and waits for the running checks; nothing is stored any more. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled(this.running.values());
  }

  /** The stored result of a rule. */
  view(integrationId: string): MetadataCheckResponse {
    const stored = this.deps.db.listMetadataChecks().get(integrationId);
    return { check: stored?.check ?? null, current: stored?.current ?? false, running: this.running.has(integrationId) };
  }

  /**
   * Checks one rule now, enabled or not. Rejects with a MetadataCheckError when the rule, a connection or a running check
   * stands in the way, or when the rule or a connection changed meanwhile (nothing is stored then).
   */
  async check(integrationId: string): Promise<MetadataCheckResponse> {
    if (this.running.has(integrationId)) throw new MetadataCheckError(409, 'A settings check of this rule is already running');
    if (!await this.start(integrationId)) throw new MetadataCheckError(409, 'The rule or a connection changed during the check; run it again');
    return this.view(integrationId);
  }

  /**
   * Checks the rule that is due the longest: polling is expected to run for it (enabled, both connections, inside its
   * operating schedule), neither site is rate limited, no maintenance holds it, and it was never checked, changed since, or
   * its next check is due.
   * One rule at a time, so a restart or an upgrade never asks for every rule at once. Returns the rule it checked.
   */
  async runDue(): Promise<string | null> {
    if (this.stopping.signal.aborted || this.running.size > 0 || this.deps.isPaused?.()) return null;
    const nowMs = this.now();
    const checks = this.deps.db.listMetadataChecks();
    const limited = (id: string | null | undefined) => Boolean(id && this.deps.rateLimitPause && this.deps.rateLimitPause.remainingMs(id) > 0);
    const due = this.deps.db.listIntegrations().rules.filter(rule => isPollingExpected(rule, nowMs) && !limited(rule.jiraConnectionId) && !limited(rule.freshConnectionId)
      && !this.failedLately(rule.id, nowMs) && !this.deps.isPaused?.(rule.id)).flatMap(rule => {
      const stored = checks.get(rule.id);
      const dueAt = stored?.current ? Date.parse(stored.nextCheckAt) : 0;
      return dueAt <= nowMs ? [{ id: rule.id, dueAt }] : [];
    }).sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!due) return null;
    try {
      // Without a result to store (the rule changed meanwhile) the rule stays due.
      await this.start(due.id);
      this.failed.delete(due.id);
    } catch (error) {
      this.failed.set(due.id, { basis: this.deps.db.metadataBasis(due.id), until: nowMs + RETRY_INTERVAL_MS });
      // An unreadable or missing connection has its own place in health; it is not a failure of the check.
      if (!(error instanceof MetadataCheckError)) throw error;
    }
    return due.id;
  }

  private failedLately(integrationId: string, nowMs: number): boolean {
    const failed = this.failed.get(integrationId);
    return failed !== undefined && failed.until > nowMs && failed.basis === this.deps.db.metadataBasis(integrationId);
  }

  private async start(integrationId: string): Promise<boolean> {
    const run = this.run(integrationId);
    this.running.set(integrationId, run);
    try {
      return await run;
    } finally {
      this.running.delete(integrationId);
    }
  }

  /** False when nothing was stored: the server stops, or the rule or a connection changed during the check. */
  private async run(integrationId: string): Promise<boolean> {
    const { db } = this.deps;
    const basis = db.metadataBasis(integrationId);
    const rule = this.rule(integrationId);
    if (basis === null || !rule) throw new MetadataCheckError(404, 'Integration not found');
    const jira = this.connection(rule.jiraConnectionId);
    const fresh = this.connection(rule.freshConnectionId);
    if (jira?.type !== 'jira' || fresh?.type !== 'fresh') throw new MetadataCheckError(409, 'The rule needs a Jira and a Freshworks connection');
    if (this.busy.has(jira.id) || this.busy.has(fresh.id)) throw new MetadataCheckError(409, 'A settings check of another rule reads the same connection; try again when it has ended');
    const reading = [jira.id, fresh.id];
    reading.forEach(id => this.busy.add(id));
    let comparison: MetadataComparison;
    try {
      comparison = await compareRuleMetadata(this.deps, rule, jira, fresh, this.stopping.signal);
    } finally {
      reading.forEach(id => this.busy.delete(id));
    }
    if (this.stopping.signal.aborted) return false;
    const checkedAt = this.now();
    const stored = db.listMetadataChecks().get(integrationId);
    return db.saveMetadataCheck(integrationId, basis, merge(comparison, stored?.current ? stored.check : null, new Date(checkedAt).toISOString()),
      new Date(checkedAt + (comparison.temporary ? RETRY_INTERVAL_MS : CHECK_INTERVAL_MS)).toISOString());
  }

  private rule(integrationId: string): IntegrationRule | null {
    try {
      return this.deps.db.getIntegration(integrationId);
    } catch (error) {
      // getIntegration's text is fixed and built from the id (Project Pitfalls §25).
      throw new MetadataCheckError(409, (error as Error).message);
    }
  }

  private connection(id: string | null | undefined): Connection | null {
    try {
      return id ? this.deps.db.getConnection(id) : null;
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) throw new MetadataCheckError(409, error.message);
      throw error;
    }
  }
}

/**
 * The result to store. A catalogue that was not read now proves nothing, so what the last read of it found for the same
 * settings (`previous`) stays, with the time of that read.
 */
function merge(comparison: MetadataComparison, previous: MetadataCheck | null, checkedAt: string): MetadataCheck {
  const { requests } = comparison;
  const findings = [...comparison.findings];
  const catalogues = comparison.catalogues.map(state => {
    const last = state.status === 'NOT_CHECKED' ? previous?.catalogues.find(item => item.catalogue === state.catalogue) : undefined;
    if (!last?.readAt) return state;
    findings.push(...previous!.findings.filter(finding => finding.catalogue === state.catalogue));
    return { ...state, readAt: last.readAt };
  });
  return { checkedAt, requests, catalogues, findings };
}
