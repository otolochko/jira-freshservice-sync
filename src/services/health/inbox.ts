import { deletionJobKey, pollJobKey, resyncJobKey } from '../../db/database.js';
import type { AppDatabase, FailedJobGroupRow, FailedJobRow } from '../../db/database.js';
import type {
  ErrorCategory, HealthReport, InboxDetails, InboxGroup, InboxJob, InboxJobGroup, InboxJobGroupPage, InboxJobGroups, InboxPollingItem, InboxSummary,
  LinkState, SyncLink
} from '../../types/index.js';
import { redactError } from '../http/logSafety.js';
import { DEFAULT_JOB_TIMEOUT_MS } from '../queue/queueWorker.js';
import { linkState } from '../sync/linkSnapshots.js';
import { connectionReader, freshTicketUrl, jiraIssueUrl, linkRow } from '../sync/linkRow.js';
import { isPollingMonitored } from './healthReport.js';
import { jobCause } from './inboxCause.js';
import { metadataItems } from './metadataCheck.js';

/**
 * Side-effect reservations and unresolved creation intents younger than this are still in flight: the job watchdog
 * stops any job that runs longer, so no running job holds one beyond it.
 */
export const STUCK_AFTER_MS = DEFAULT_JOB_TIMEOUT_MS;
/** At most this many intents, pairs and standalone jobs are listed per group; the counts stay exact. */
export const INBOX_ITEM_LIMIT = 100;
/** At most this many of the newest FAILED jobs are listed under one intent or pair. */
export const INBOX_OWNER_JOB_LIMIT = 3;

const GROUPS: InboxGroup[] = ['system', 'rules', 'metadata', 'polling', 'intents', 'links', 'jobs'];
const KEY_MISSING_MESSAGE = 'SETTINGS_ENCRYPTION_KEY is not set: stored credentials are not encrypted at rest and backups cannot be ' +
  'downloaded from the dashboard. Set the key and restart the service; stored credentials are encrypted at startup.';

/** Called for a group that could not be evaluated; the error never reaches the response. */
export type InboxErrorHandler = (group: InboxGroup, error: unknown) => void;

/** Filters and page of the job groups (GET /api/inbox?view=groups). */
export interface InboxJobGroupQuery {
  integrationId?: string;
  direction?: string;
  category?: ErrorCategory;
  limit: number;
  offset: number;
}

/** Page of one job group (GET /api/inbox/job-groups/:id); `record` keeps the jobs of one Jira issue or Freshworks ticket. */
export interface InboxJobGroupPageQuery {
  record?: { jiraKey: string } | { freshTicketId: number };
  limit: number;
  offset: number;
}

/** An intent or a pair: it owns the FAILED jobs of its queue dedup keys. */
interface Owner { keys: string[] }

const binary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const newestFirst = (a: FailedJobRow, b: FailedJobRow): number => binary(b.updatedAt, a.updatedAt) || binary(a.id, b.id);
/** The text format CURRENT_TIMESTAMP writes (`YYYY-MM-DD HH:MM:SS`, UTC). */
const sqliteTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Why the Inbox offers no Retry for a FAILED job, or null when it does. `invalidRule`: the rule's row exists but its
 * configuration cannot be parsed. `owner`: state of the pair that owns the job.
 */
function retryNote(job: FailedJobRow, ruleExists: boolean, invalidRule: boolean, owner: LinkState | null): string | null {
  if (job.type === 'MANUAL_SYNC') return 'A manual push is not replayed from the Inbox; push the pair again from its row';
  if (job.type === 'RESYNC_LINK') return 'A resync is not replayed from the Inbox; the next sweep or a new resync runs the pair again';
  if (job.type === 'REMOTE_DELETION') return 'The deletion policy is not replayed from the Inbox; the next linked check runs it again, or retry the job on the Queue page';
  if (job.type !== 'POLL_SYNC') return 'Only scheduled sync jobs can be retried here';
  if (!ruleExists) return invalidRule ? 'The rule of this job has invalid configuration; restore or delete the rule first' : 'The rule of this job no longer exists';
  if (owner === 'NEEDS_REVIEW') return 'Resume the pair instead; a retry fails while it needs review';
  if (owner === 'MISSING_REMOTE') return 'Push, retire or unlink the pair instead; a retry fails while a record is missing';
  return null;
}

/**
 * Item counts of the Inbox (the sidebar badge). Same evaluation as inboxDetails, without building the rows.
 * `report`: buildHealthReport at the same `nowMs`, called without an await in between, with a status other than 'error'.
 */
export function inboxSummary(db: AppDatabase, report: HealthReport, nowMs: number, onError?: InboxErrorHandler): InboxSummary {
  const { total, counts, unavailable } = collect(db, report, nowMs, onError, false).details;
  return { total, counts, unavailable };
}

/**
 * Everything failing or blocked that needs an operator decision (GET /api/inbox). Read-only and without provider calls;
 * links go through the linkRow whitelist and every error is redacted. A group that throws is listed in `unavailable`
 * and counts 0; the FAILED jobs of its intents or pairs then count as standalone jobs, so each FAILED job counts once.
 */
export function inboxDetails(db: AppDatabase, report: HealthReport, nowMs: number, onError?: InboxErrorHandler): InboxDetails {
  return collect(db, report, nowMs, onError, true).details;
}

/**
 * inboxDetails with `jobGroups`: the standalone FAILED jobs (those `counts.jobs` counts, from the same evaluation)
 * grouped by rule, direction, category and cause, filtered and paged. Only on request, never in the health report: it
 * reads every standalone FAILED job. Grouping that throws gives `jobGroups: null` and leaves the counts as they are;
 * `onGroupingError` gets that error. While the `jobs` group is unavailable (it counts 0) nothing is grouped either.
 */
export function inboxDetailsWithJobGroups(db: AppDatabase, report: HealthReport, nowMs: number, query: InboxJobGroupQuery,
  onError?: InboxErrorHandler, onGroupingError?: (error: unknown) => void): InboxDetails {
  const { details, taken, names } = collect(db, report, nowMs, onError, true);
  if (details.unavailable.includes('jobs')) {
    details.jobGroups = null;
    return details;
  }
  try {
    details.jobGroups = jobGroupsOf(db, taken, names, query);
  } catch (error) {
    details.jobGroups = null;
    onGroupingError?.(error);
  }
  return details;
}

/**
 * One page of the jobs of a job group, newest first, from the same evaluation as the Inbox: the jobs a counted pair or
 * creation owns are left out, so the group holds what GET /api/inbox?view=groups counts. `group` is null when no
 * standalone FAILED job has that group any more.
 */
export function inboxJobGroupPage(db: AppDatabase, report: HealthReport, nowMs: number, groupId: string, query: InboxJobGroupPageQuery,
  onError?: InboxErrorHandler): InboxJobGroupPage {
  // With rows, as GET /api/inbox: a pair or intent group whose rows cannot be built is unavailable there, and its jobs
  // must then be standalone here too.
  const { details, taken, names, job } = collect(db, report, nowMs, onError, true);
  const [row] = db.listFailedJobGroups(taken, groupId);
  const page = { checkedAt: details.checkedAt, limit: query.limit, offset: query.offset };
  if (!row) return { ...page, group: null, total: 0, jobs: [] };
  const { jobs, total } = db.listFailedJobsInGroup(taken, groupId, query);
  return { ...page, group: jobGroup(row, names), total, jobs: jobs.map(row => job(row, null)) };
}

/** Rule name of a job, group, pair or intent: a rule whose configuration cannot be parsed is named by its row. */
type RuleNames = (integrationId: string | null) => string | null;

function jobGroup(row: FailedJobGroupRow, names: RuleNames): InboxJobGroup {
  const { category, cause } = jobCause(row.sampleError);
  return {
    id: row.groupId, integrationId: row.integrationId, integrationName: names(row.integrationId), direction: row.direction, category, cause,
    jobs: row.jobs, records: row.records, firstFailedAt: row.firstFailedAt, lastFailedAt: row.lastFailedAt
  };
}

/** All groups of the standalone FAILED jobs, then the filtered page: most jobs first, then the latest failure first. */
function jobGroupsOf(db: AppDatabase, taken: string[], names: RuleNames, query: InboxJobGroupQuery): InboxJobGroups {
  const groups = db.listFailedJobGroups(taken).map(row => jobGroup(row, names)).filter(group =>
    (query.integrationId === undefined || group.integrationId === query.integrationId) &&
    (query.direction === undefined || group.direction === query.direction) &&
    (query.category === undefined || group.category === query.category));
  groups.sort((a, b) => b.jobs - a.jobs || binary(b.lastFailedAt, a.lastFailedAt) || binary(a.id, b.id));
  return {
    total: groups.length, jobs: groups.reduce((sum, group) => sum + group.jobs, 0), limit: query.limit, offset: query.offset,
    items: groups.slice(query.offset, query.offset + query.limit)
  };
}

/**
 * Evaluates every group. Besides the details it returns the dedup keys the counted pairs and intents own (`taken`: the
 * FAILED jobs outside them are the standalone jobs), the rule names and the InboxJob builder.
 */
function collect(db: AppDatabase, report: HealthReport, nowMs: number, onError: InboxErrorHandler | undefined, rows: boolean):
  { details: InboxDetails; taken: string[]; names: RuleNames; job: (job: FailedJobRow, owner: LinkState | null) => InboxJob } {
  const counts: Record<InboxGroup, number> = { system: 0, rules: 0, metadata: 0, polling: 0, intents: 0, links: 0, jobs: 0 };
  const items: InboxDetails['items'] = { system: [], rules: [], metadata: [], polling: [], intents: [], links: [], jobs: [] };
  const unavailable: InboxGroup[] = [];
  const guard = (group: InboxGroup, evaluate: () => number) => {
    try {
      counts[group] = evaluate();
    } catch (error) {
      items[group] = [];
      unavailable.push(group);
      onError?.(group, error);
    }
  };
  // Rows whose configuration cannot be parsed are left out of the rules and listed in the rules group (`invalid`).
  const { rules: ruleList, invalid } = db.listIntegrations();
  const rules = new Map(ruleList.map(rule => [rule.id, rule]));
  const invalidById = new Map(invalid.map(row => [row.id, row]));
  const connection = connectionReader(db);

  // Dedup keys owned by a counted pair or intent, and their FAILED jobs; the remaining FAILED jobs are standalone.
  const taken = new Set<string>();
  let takenFailed = 0;
  /** Gives each key to the first owner naming it, skipping keys an earlier group took; returns the keys given out. */
  const assign = (owners: Owner[]): string[] => {
    const given = new Set<string>();
    for (const owner of owners) {
      owner.keys = owner.keys.filter(key => !taken.has(key) && !given.has(key));
      for (const key of owner.keys) given.add(key);
    }
    return [...given];
  };
  /** Records the keys of a group once it was evaluated completely. */
  const take = (keys: string[], failed: Map<string, number>) => {
    for (const key of keys) {
      taken.add(key);
      takenFailed += failed.get(key) ?? 0;
    }
  };
  const names: RuleNames = id => (id ? rules.get(id)?.name ?? invalidById.get(id)?.name ?? null : null);
  const inboxJob = (job: FailedJobRow, owner: LinkState | null): InboxJob => {
    const rule = job.integrationId ? rules.get(job.integrationId) : undefined;
    const invalidRule = job.integrationId ? invalidById.get(job.integrationId) : undefined;
    const note = retryNote(job, Boolean(rule), Boolean(invalidRule), owner);
    return {
      id: job.id, type: job.type, attempts: job.attempts, maxAttempts: job.maxAttempts, retryBudget: job.retryBudget, lastError: redactError(job.lastError),
      updatedAt: job.updatedAt, integrationId: job.integrationId, integrationName: rule?.name ?? invalidRule?.name ?? null, direction: job.direction,
      jiraKey: job.jiraKey, freshTicketId: job.freshTicketId,
      // A rule whose configuration cannot be parsed has no connections here: no URL.
      jiraUrl: job.jiraKey ? jiraIssueUrl(connection(rule?.jiraConnectionId), job.jiraKey) : null,
      freshUrl: job.freshTicketId ? freshTicketUrl(connection(rule?.freshConnectionId), job.freshTicketId) : null,
      retryable: note === null, note
    };
  };
  /** Reads the newest FAILED jobs of the listed owners in one query; returns the jobs part of one owner's row. */
  const nested = (owners: Owner[], failed: Map<string, number>) => {
    const byKey = new Map<string, FailedJobRow[]>();
    for (const job of db.listFailedJobsByDedupKey(owners.flatMap(owner => owner.keys), INBOX_OWNER_JOB_LIMIT)) {
      byKey.set(job.dedupKey!, [...(byKey.get(job.dedupKey!) ?? []), job]);
    }
    return (owner: Owner, state: LinkState | null) => ({
      failedJobs: owner.keys.reduce((sum, key) => sum + (failed.get(key) ?? 0), 0),
      jobs: owner.keys.flatMap(key => byKey.get(key) ?? []).sort(newestFirst).slice(0, INBOX_OWNER_JOB_LIMIT).map(job => inboxJob(job, state))
    });
  };

  guard('system', () => {
    const { backups, queue } = report;
    if (!db.hasEncryptionKey) items.system.push({ kind: 'ENCRYPTION_KEY_MISSING', severity: 'warning', message: KEY_MISSING_MESSAGE });
    const alerts = db.notificationsReadError();
    if (alerts) items.system.push({ kind: 'ALERTS_UNREADABLE', severity: 'error', message: alerts.message });
    if (backups.supported && backups.enabled && backups.lastError) {
      items.system.push({ kind: 'BACKUP_FAILED', severity: 'error', message: `Database backup failed: ${redactError(backups.lastError)}` });
    }
    if (backups.overdue) items.system.push({ kind: 'BACKUP_OVERDUE', severity: 'warning', message: 'Database backups are overdue' });
    if (queue.overdueSeconds !== null) {
      items.system.push({ kind: 'QUEUE_STALE', severity: 'warning', message: `The oldest due queue job has been waiting ${queue.overdueSeconds}s` });
    }
    return items.system.length;
  });

  guard('rules', () => {
    const unassigned = [...rules.values()].filter(rule => !rule.jiraConnectionId || !rule.freshConnectionId);
    // Their queued jobs are postponed until the rule has both connections; a disabled rule without jobs is a draft.
    const ids = [...unassigned.map(rule => rule.id), ...invalid.map(row => row.id)];
    const waiting = ids.length ? db.countOpenJobsByIntegration(ids) : new Map<string, number>();
    items.rules = unassigned.filter(rule => rule.enabled || waiting.has(rule.id)).map(rule => ({
      integrationId: rule.id, integrationName: rule.name, enabled: rule.enabled,
      missing: (['jira', 'fresh'] as const).filter(side => !(side === 'jira' ? rule.jiraConnectionId : rule.freshConnectionId)),
      waitingJobs: waiting.get(rule.id) ?? 0
    }));
    // A row that cannot be parsed is listed enabled or not: polling and sync skip it until it is restored or deleted.
    for (const row of invalid) {
      items.rules.push({ integrationId: row.id, integrationName: row.name, enabled: row.enabled, missing: [], waitingJobs: waiting.get(row.id) ?? 0, invalid: true });
    }
    items.rules.sort((a, b) => a.integrationName.localeCompare(b.integrationName));
    return items.rules.length;
  });

  // The stored result of the last metadata check; the Inbox never asks a provider.
  guard('metadata', () => {
    items.metadata = metadataItems(db, ruleList);
    return items.metadata.length;
  });

  guard('polling', () => {
    const names = new Map(rows ? db.getConnectionSummaries().map(summary => [summary.id, summary.name]) : []);
    items.polling = report.polling.flatMap((entry): InboxPollingItem[] => {
      const rule = rules.get(entry.integrationId);
      // Held for maintenance, polling waits on purpose (the same report snapshot as health).
      if (!rule || entry.coverage === 'PAUSED' || !isPollingMonitored(rule, entry.direction, nowMs) || !(entry.lastError || entry.stale)) return [];
      const direction = entry.direction as InboxPollingItem['direction'];
      // The polled side; both connections are assigned while polling is monitored.
      const connectionId = (direction === 'JIRA_TO_FRESH' ? rule.jiraConnectionId : rule.freshConnectionId)!;
      return [{
        integrationId: rule.id, integrationName: rule.name, direction, connectionId, connectionName: names.get(connectionId) ?? null,
        lastError: redactError(entry.lastError), lastCompletedAt: entry.lastCompletedAt, stale: entry.stale
      }];
    }).sort((a, b) => a.integrationName.localeCompare(b.integrationName) || binary(a.direction, b.direction));
    return items.polling.length;
  });

  // Pairs take their jobs before intents.
  guard('links', () => {
    const counted = new Map<string, SyncLink>();
    for (const link of db.listFlaggedSyncLinks()) {
      const state = linkState(link);
      if (state === 'NEEDS_REVIEW' || state === 'MISSING_REMOTE') counted.set(link.id, link);
    }
    for (const link of db.listLinksWithStaleSideEffects(sqliteTime(nowMs - STUCK_AFTER_MS))) counted.set(link.id, link);
    const owners = [...counted.values()].map(link => ({ link, keys: [
      pollJobKey(link.integrationId, 'JIRA_TO_FRESH', link.jiraIssueKey),
      pollJobKey(link.integrationId, 'FRESH_TO_JIRA', link.freshTicketId),
      resyncJobKey(link.integrationId, link.id), deletionJobKey(link.integrationId, link.id)
    ] }));
    const failed = db.countFailedJobsByDedupKey(owners.flatMap(owner => owner.keys));
    const given = assign(owners);
    if (rows) {
      // The order of GET /api/links: newest sync first, never synced last.
      const listed = owners.sort((a, b) => Number(a.link.lastSyncedAt == null) - Number(b.link.lastSyncedAt == null) ||
        binary(b.link.lastSyncedAt ?? '', a.link.lastSyncedAt ?? '') || binary(a.link.id, b.link.id)).slice(0, INBOX_ITEM_LIMIT);
      const jobsOf = nested(listed, failed);
      const effects = new Map<string, ReturnType<AppDatabase['listSideEffectIntents']>>();
      items.links = listed.map(owner => {
        const { link } = owner;
        if (!effects.has(link.integrationId)) effects.set(link.integrationId, db.listSideEffectIntents(link.integrationId));
        const rule = rules.get(link.integrationId) ?? null;
        const row = linkRow(link, rule, connection(rule?.jiraConnectionId), connection(rule?.freshConnectionId),
          effects.get(link.integrationId)!.filter(effect => effect.linkId === link.id));
        return { ...row, integrationName: row.integrationName ?? invalidById.get(link.integrationId)?.name ?? null, ...jobsOf(owner, row.state) };
      });
    }
    take(given, failed);
    return owners.length;
  });

  guard('intents', () => {
    const open = db.listOpenCreationIntents().map(intent => ({ intent, keys: [pollJobKey(intent.integrationId, intent.direction,
      intent.direction === 'JIRA_TO_FRESH' ? intent.sourceId : Number(intent.sourceId))] }));
    const failed = db.countFailedJobsByDedupKey(open.flatMap(owner => owner.keys));
    // A younger intent without a failed job is a creation in flight.
    const owners = open.filter(({ intent, keys }) => Date.parse(intent.createdAt) < nowMs - STUCK_AFTER_MS || failed.has(keys[0]));
    const given = assign(owners);
    if (rows) {
      const listed = owners.slice(0, INBOX_ITEM_LIMIT);
      const jobsOf = nested(listed, failed);
      items.intents = listed.map(owner => {
        const { intent } = owner;
        const rule = rules.get(intent.integrationId);
        const source = connection(intent.sourceConnectionId);
        return {
          integrationId: intent.integrationId, integrationName: rule?.name ?? invalidById.get(intent.integrationId)?.name ?? null, ruleEnabled: rule?.enabled ?? false,
          ruleDirection: rule?.direction ?? null, direction: intent.direction, sourceId: intent.sourceId,
          sourceUrl: intent.direction === 'JIRA_TO_FRESH' ? jiraIssueUrl(source, intent.sourceId) : freshTicketUrl(source, Number(intent.sourceId)),
          marker: intent.marker, createdAt: intent.createdAt, ...jobsOf(owner, null)
        };
      });
    }
    take(given, failed);
    return owners.length;
  });

  guard('jobs', () => {
    if (rows) items.jobs = db.listFailedJobsExcept([...taken], INBOX_ITEM_LIMIT).map(job => inboxJob(job, null));
    // report.queue.failed comes from the same synchronous snapshot.
    return Math.max(0, report.queue.failed - takenFailed);
  });

  unavailable.sort((a, b) => GROUPS.indexOf(a) - GROUPS.indexOf(b));
  const total = GROUPS.reduce((sum, group) => sum + counts[group], 0);
  return { details: { total, counts, unavailable, checkedAt: report.checkedAt, items }, taken: [...taken], names, job: inboxJob };
}
