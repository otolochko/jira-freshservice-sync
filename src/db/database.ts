import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import {
  SyncLink,
  SyncLog,
  SyncLogRun,
  DailyStatsDay,
  QueueHourlyStats,
  DashboardStats,
  SyncLogStatus,
  QueueJob,
  IntegrationRule,
  IgnoredRecord,
  JiraConfig,
  FreshConfig,
  Connection,
  MigrationItem,
  MigrationItemDiagnostic,
  MigrationPauseReason,
  MigrationTask,
  SyncedTask,
  NotificationConfig,
  AlertNotification,
  PollingState,
  PollingScan,
  LinkedSweepConfig,
  MaintenanceResumeMode,
  MissingRemote,
  RemoteDeletionJobPayload,
  ResyncLinkJobPayload,
  ConnectionDependencies,
  ConnectionDependencyRule,
  IntegrationSummary,
  InvalidIntegration,
  RuleFolder,
  RuleOrganization,
  RevisionKind,
  RuleChange,
  AdminAuditEntry,
  AdminAuthMode,
  MetadataCheck,
  QueueDeferralKind
} from '../types/index.js';
import { decryptSetting, deriveSettingsKey, encryptSetting, isEncryptedSetting } from './settingsCrypto.js';
import { currentLogRun } from './logRun.js';
import { currentTrace } from '../services/trace/traceContext.js';
import { diffRuleSnapshots, revisionSummary, type RuleSnapshot } from '../services/config/ruleRevisions.js';
import { jobGroupId } from '../services/health/inboxCause.js';
import { folderNameKey } from '../services/config/ruleOrganization.js';

/** Linked-record sweep of an integration that has no stored setting: active pairs every 15 minutes, closed pairs daily. */
export const DEFAULT_LINKED_SWEEP: LinkedSweepConfig = {
  activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440
};

/** Bump whenever the schema changes. */
const SCHEMA_VERSION = 3;

/**
 * Settings rows that hold credentials and are encrypted when a key is configured. `jira_config` and
 * `fresh_config` are no longer read (connections replaced them) but stay encrypted if they still exist.
 * Connection credentials live in `connections.config` and are encrypted the same way.
 */
export const SECRET_SETTING_KEYS = ['jira_config', 'fresh_config', 'notification_config'];
/**
 * The secret settings rows nothing reads any more. Startup does not check their encrypted values against the key: one
 * saved with a lost key must not stop a start with a new key once every row that is read was replaced or discarded.
 */
const UNREAD_SECRET_SETTING_KEYS = ['jira_config', 'fresh_config'];
/** Key rotation: a stored value that is read decrypts with neither key. Fixed text; the start is refused. */
const ROTATION_DECRYPT_ERROR = 'Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS';
const PREVIOUS_KEY_ALONE_ERROR = 'SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both';

type CreationDirection = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

/** Side-effect kind of the internal note about a deleted record (remoteDeletion.ts). */
export const DELETION_NOTE_EFFECT = 'REMOTE_DELETED_NOTE';

/** The side a copied comment was written on. */
export type CommentSource = 'JIRA' | 'FRESH';

/** Migration tasks that have not stopped: PAUSING and CANCELLING still finish the provider operation in flight. */
const ACTIVE_MIGRATION_SQL = "('RUNNING', 'PAUSING', 'CANCELLING')";
/** Finished tasks: `Clear Finished` deletes them and retention purges their items. A PAUSED one waits to be resumed. */
const FINISHED_MIGRATION_SQL = "('COMPLETED', 'FAILED', 'CANCELLED')";
/**
 * Whether a task can go on (JFSHD-164): paused, or failed with records still to list or sync. Only a historical migration
 * records the site it reads, and only since it keeps an item list.
 */
const RESUMABLE_MIGRATION_SQL = `(t.source_site IS NOT NULL AND (t.status = 'PAUSED' OR (t.status = 'FAILED' AND (t.listed_at IS NULL
  OR EXISTS (SELECT 1 FROM migration_items WHERE task_id = t.id AND status = 'PENDING')))))`;
/** How a migrated record is named to people: the Jira key, or `#` and the ticket id. */
const MIGRATION_ITEM_LABEL_SQL = "CASE t.direction WHEN 'FRESH_TO_JIRA' THEN '#' || i.item_key ELSE i.item_key END";
const MIGRATION_TASK_SQL = `SELECT t.*, ${RESUMABLE_MIGRATION_SQL} AS resumable,
  (SELECT COUNT(*) FROM migration_items WHERE task_id = t.id AND status = 'FAILED') AS retryable FROM migration_tasks t`;

/** Dedup key of the POLL_SYNC job of one record: the Jira key for JIRA_TO_FRESH, the numeric ticket id for FRESH_TO_JIRA. */
export const pollJobKey = (integrationId: string, direction: string, entityId: string | number): string =>
  JSON.stringify([integrationId, direction, entityId]);
/** Dedup key of the RESYNC_LINK job of one link. */
export const resyncJobKey = (integrationId: string, linkId: string): string => JSON.stringify(['RESYNC_LINK', integrationId, linkId]);
/** Dedup key of the REMOTE_DELETION job of one link. */
export const deletionJobKey = (integrationId: string, linkId: string): string => JSON.stringify(['REMOTE_DELETION', integrationId, linkId]);

/**
 * Priority tiers of `queue_jobs.priority`; a lower value is claimed first. Disjoint from the 0 (normal) and 1 (background)
 * of older builds, which every start maps to these tiers.
 * MANUAL: work an operator started and waits for (manual sync and pushes, a manual link's initial sync, creation-intent
 * resolve and reject, a forced resync of one pair). DISCOVERY: records polling found changed, and handler follow-ups. RESYNC: a rule's bulk resync.
 * SWEEP: the linked-record sweep and the deletion policy of a pair that misses a record.
 */
export const QUEUE_PRIORITY = { MANUAL: 10, DISCOVERY: 20, RESYNC: 30, SWEEP: 40 } as const;
export type QueuePriority = typeof QUEUE_PRIORITY[keyof typeof QUEUE_PRIORITY];
/** The tier names, most urgent first. */
export const QUEUE_TIERS = ['MANUAL', 'DISCOVERY', 'RESYNC', 'SWEEP'] as const satisfies ReadonlyArray<keyof typeof QUEUE_PRIORITY>;

/** What `enqueuePollingEntities` did with one record id: a new job, a waiting job kept, or a waiting job raised to a more urgent tier. */
export interface EnqueuedPollingEntity {
  id: string | number;
  jobId: string;
  action: 'inserted' | 'coalesced' | 'raised';
}

/**
 * What a metadata check of a rule (`integrations i`) is made for: the version of the check itself (raise the leading
 * number when the check compares something else), the rule version and both connections as they were last saved.
 */
const METADATA_BASIS_SQL = `('3|' || COALESCE((SELECT MAX(r.version) FROM integration_revisions r WHERE r.integration_id = i.id), 0)
  || '|' || COALESCE((SELECT x.id || ' ' || x.updated_at FROM connections x WHERE x.id = i.jira_connection_id), '')
  || '|' || COALESCE((SELECT x.id || ' ' || x.updated_at FROM connections x WHERE x.id = i.fresh_connection_id), ''))`;

/** A stored metadata check; `current` is false when the rule or one of its connections changed after it. */
export interface StoredMetadataCheck {
  check: MetadataCheck;
  current: boolean;
  /** ISO 8601 UTC. */
  nextCheckAt: string;
}

/** A row of `maintenance_windows` with its connection's name and type (null for a window of every rule). Instants are ISO 8601 UTC. */
export interface StoredMaintenanceWindow {
  id: string;
  connectionId: string | null;
  connectionName: string | null;
  connectionType: Connection['type'] | null;
  startsAt: string;
  endsAt: string;
  timezone: string;
  resumeMode: MaintenanceResumeMode;
  reason: string;
  closedAt: string | null;
}

const MAINTENANCE_WINDOW_SQL = `SELECT w.id, w.connection_id AS connectionId, c.name AS connectionName, c.type AS connectionType, w.starts_at AS startsAt,
  w.ends_at AS endsAt, w.timezone, w.resume_mode AS resumeMode, w.reason, w.closed_at AS closedAt
  FROM maintenance_windows w LEFT JOIN connections c ON c.id = w.connection_id`;

/** The connections a rule names, whether or not its configuration can be read. */
export interface RuleConnections {
  id: string;
  name: string;
  enabled: boolean;
  jiraConnectionId: string | null;
  freshConnectionId: string | null;
}

const RULE_CONNECTIONS_SQL = 'SELECT id, name, enabled, jira_connection_id AS jiraConnectionId, fresh_connection_id AS freshConnectionId FROM integrations';

/** A job the queue worker is running, as the fair claim weighs it. */
export interface RunningJob {
  integrationId: string | null;
  dedupKey: string | null;
  priority: number;
}

/**
 * What the queue worker passes to `claimNextJob` for a fair claim: its running jobs (their records' follow-ups wait, and
 * an integration with fewer running jobs goes first), when it last claimed a job of each integration (`''` for none),
 * how many background jobs (RESYNC and SWEEP) may run at once, and the integrations whose jobs a maintenance window holds:
 * they stay PENDING as they are, with their attempts and their place in the queue.
 */
export interface ClaimFairness {
  running: RunningJob[];
  lastClaimed: ReadonlyMap<string, number>;
  maxBackground?: number;
  held?: readonly string[];
}

/** The job types the worker runs as sync jobs: the connection and rate-limit gates apply to them (queueGates.ts). */
export const SYNC_JOB_TYPES = ['POLL_SYNC', 'MANUAL_SYNC', 'RESYNC_LINK', 'REMOTE_DELETION'] as const;

/** Fixed deferral reason of a job held back by its site's rate-limit pause (the worker's gate and parking). */
export const RATE_LIMIT_DEFERRAL_REASON = 'Waiting for the provider rate limit of its connection';

/**
 * The gate state a listing of PENDING jobs is explained with (built by pendingWait.ts): rule ids are those of readable
 * rules (`maintenanceRules` also of the others), `runningKeys` the dedup keys of the jobs the worker runs.
 */
export interface QueueWaitSql {
  /** ISO 8601 UTC. */
  now: string;
  /** Every job is held for maintenance (the manual pause or a window of every rule). */
  paused: boolean;
  /** The rules maintenance holds. */
  maintenanceRules: string[];
  /** Enabled rules: the operating schedule applies to their POLL_SYNC jobs. */
  scheduleRules: string[];
  /** Of those, the rules outside their operating schedule now. */
  scheduleClosed: string[];
  rateLimited: string[];
  connectionDown: string[];
  runningKeys: string[];
}

/** Holds read from the gate state now. */
type LiveHold = 'MAINTENANCE' | 'SCHEDULE' | 'RATE_LIMIT' | 'CONNECTION' | 'RECORD_BUSY';
/** Holds read from what set the job's future `scheduled_at`. */
type StoredHold = 'SCHEDULE' | 'RATE_LIMIT' | 'CONNECTION' | 'RECORD_BUSY' | 'RETRY' | 'DELAY';

const SYNC_JOB_SQL = `type IN (${SYNC_JOB_TYPES.map(type => `'${type}'`).join(', ')})`;
const SCHEDULED_BY_KINDS = `('RETRY', 'SCHEDULE', 'RATE_LIMIT', 'CONNECTION', 'RECORD_BUSY')`;
/** A condition as 0 or 1: `x IN (...)` of a NULL column is NULL, which NOT would keep NULL. */
const flagSql = (condition: string) => `IFNULL((${condition}), 0)`;
/**
 * The jobs whose run checks the rule's operating schedule: polling and deletion policy jobs, and a job the schedule
 * deferred before (a resync that checks a pending status runs under it). Manual sync and other resyncs bypass it.
 */
const SCHEDULED_JOB_SQL = `(type IN ('POLL_SYNC', 'REMOTE_DELETION') OR scheduled_by = 'SCHEDULE')`;
/**
 * The single definition of what holds a PENDING job, used for both its explanation and the `hold` filter, so the two
 * cannot disagree. Live holds mirror the worker's gates in claim order: maintenance before the claim, then the
 * connection and rate-limit gates of a sync job, then in the handler the schedule (scheduled jobs of an enabled rule
 * only: a disabled rule's job is skipped before it). A running job with the same dedup key keeps the job unclaimed.
 * Stored holds are the cause of a `scheduled_at` still ahead.
 */
const LIVE_HOLD_SQL: Record<LiveHold, string> = {
  MAINTENANCE: '@paused = 1 OR integration_id IN (SELECT value FROM json_each(@maintenanceRules))',
  SCHEDULE: `${SCHEDULED_JOB_SQL} AND integration_id IN (SELECT value FROM json_each(@scheduleClosed))`,
  RATE_LIMIT: `${SYNC_JOB_SQL} AND integration_id IN (SELECT value FROM json_each(@rateLimited))`,
  CONNECTION: `${SYNC_JOB_SQL} AND integration_id IN (SELECT value FROM json_each(@connectionDown))`,
  RECORD_BUSY: `dedup_key IN (SELECT value FROM json_each(@runningKeys))`
};
const STORED_HOLD_SQL: Record<StoredHold, string> = {
  SCHEDULE: `scheduled_by = 'SCHEDULE' AND scheduled_at > @now`,
  RATE_LIMIT: `scheduled_by = 'RATE_LIMIT' AND scheduled_at > @now`,
  CONNECTION: `scheduled_by = 'CONNECTION' AND scheduled_at > @now`,
  RECORD_BUSY: `scheduled_by = 'RECORD_BUSY' AND scheduled_at > @now`,
  RETRY: `scheduled_by = 'RETRY' AND scheduled_at > @now`,
  DELAY: `scheduled_at > @now AND (scheduled_by IS NULL OR scheduled_by NOT IN ${SCHEDULED_BY_KINDS})`
};
/** Due and nothing live holds it: it waits for a free worker slot and its turn. */
const READY_SQL = `scheduled_at <= @now AND NOT (${Object.values(LIVE_HOLD_SQL).map(flagSql).join(' OR ')})`;
/** The rule's operating schedule decides when the job may run (the handler checks it): its notBefore respects the next window. */
const SCHEDULE_APPLIES_SQL = `${SCHEDULED_JOB_SQL} AND integration_id IN (SELECT value FROM json_each(@scheduleRules))`;

/** The `hold` filter of a PENDING listing: a hold kind, or READY. */
export type QueueHoldFilter = LiveHold | StoredHold | 'READY';

function holdFilterSql(hold: QueueHoldFilter): string {
  if (hold === 'READY') return flagSql(READY_SQL);
  return [LIVE_HOLD_SQL[hold as LiveHold], STORED_HOLD_SQL[hold as StoredHold]].filter(Boolean).map(sql => flagSql(sql!)).join(' OR ');
}

/** The hold flag columns of a queue row, from the same SQL as the `hold` filter (`LIVE_HOLD_SQL`, `STORED_HOLD_SQL`). */
function queueHoldColumns(): string {
  return [
    ...(Object.keys(LIVE_HOLD_SQL) as LiveHold[]).map(kind => `${flagSql(LIVE_HOLD_SQL[kind])} AS live_${kind}`),
    ...(Object.keys(STORED_HOLD_SQL) as StoredHold[]).map(kind => `${flagSql(STORED_HOLD_SQL[kind])} AS stored_${kind}`),
    `${flagSql(READY_SQL)} AS hold_ready`, `${flagSql(SCHEDULE_APPLIES_SQL)} AS schedule_applies`
  ].map(column => `, ${column}`).join('');
}

/** The parameters of the hold SQL for a wait state. */
function queueWaitParams(wait: QueueWaitSql): Record<string, unknown> {
  return {
    now: wait.now, paused: wait.paused ? 1 : 0, maintenanceRules: JSON.stringify(wait.maintenanceRules), scheduleRules: JSON.stringify(wait.scheduleRules), scheduleClosed: JSON.stringify(wait.scheduleClosed),
    rateLimited: JSON.stringify(wait.rateLimited), connectionDown: JSON.stringify(wait.connectionDown), runningKeys: JSON.stringify(wait.runningKeys)
  };
}

/** The holds of a row read with {@link queueHoldColumns}. */
function queueHoldsOf(flags: any): QueueRowHolds {
  return {
    live: (Object.keys(LIVE_HOLD_SQL) as LiveHold[]).filter(kind => flags[`live_${kind}`] === 1),
    stored: (Object.keys(STORED_HOLD_SQL) as StoredHold[]).filter(kind => flags[`stored_${kind}`] === 1),
    ready: flags.hold_ready === 1,
    scheduleApplies: flags.schedule_applies === 1
  };
}

/** The columns of a queue list row (never more of the payload than its entity label and record). */
const QUEUE_LIST_COLUMNS = `id, type, status, attempts, max_attempts, last_error, scheduled_at, created_at, updated_at, payload,
        priority, integration_id, retry_budget, scheduled_by, deferral_reason, deferred_at`;

/** A queue list row from its columns; only a short entity label and the record are derived from the payload. */
function queueListRow(row: any, holds?: QueueRowHolds): QueueListRow {
  let payload: any = {};
  try { payload = JSON.parse(row.payload) ?? {}; } catch { /* label falls back to the type */ }
  const entity = [payload.jiraKey ?? (payload.freshTicketId != null ? `#${payload.freshTicketId}` : undefined),
    payload.integrationId, payload.direction].filter(part => typeof part === 'string' || typeof part === 'number').join(' ');
  return { id: row.id, type: row.type, status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts,
    lastError: row.last_error, scheduledAt: row.scheduled_at, createdAt: row.created_at, updatedAt: row.updated_at, entity,
    // The rule, record and direction the job is about, for display URLs, error hints and the diagnostic summary.
    // A corrupt payload falls back to the column, which the hold flags read too.
    integrationId: typeof payload.integrationId === 'string' ? payload.integrationId : (row.integration_id ?? undefined),
    jiraKey: typeof payload.jiraKey === 'string' ? payload.jiraKey : undefined,
    freshTicketId: Number.isSafeInteger(Number(payload.freshTicketId)) && Number(payload.freshTicketId) > 0 ? Number(payload.freshTicketId) : undefined,
    direction: typeof payload.direction === 'string' ? payload.direction : undefined,
    priority: row.priority, retryBudget: row.retry_budget ?? null, scheduledBy: row.scheduled_by ?? null, deferralReason: row.deferral_reason ?? null, deferredAt: row.deferred_at ?? null,
    ...(holds ? { holds } : {}) };
}

/** A PENDING job's holds as read by listQueueJobs. */
export interface QueueRowHolds {
  live: LiveHold[];
  stored: StoredHold[];
  ready: boolean;
  scheduleApplies: boolean;
}

/** One row of listQueueJobs: never the payload, only a short entity label and its ids. */
export interface QueueListRow {
  id: string;
  type: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  scheduledAt: string;
  createdAt: string;
  updatedAt: string;
  entity: string;
  integrationId?: string;
  jiraKey?: string;
  freshTicketId?: number;
  direction?: string;
  priority: number;
  /** The attempt limit of the job's retries so far (`retry_budget`: 12 for outages and authentication errors); null before its first retry. */
  retryBudget: number | null;
  /** What set `scheduled_at` last (`RETRY` or a deferral kind); null when queued or requeued. */
  scheduledBy: string | null;
  deferralReason: string | null;
  /** ISO 8601 UTC. */
  deferredAt: string | null;
  /** PENDING listings with a wait state only. */
  holds?: QueueRowHolds;
}

/** Filters of listQueueJobs; `hold` needs `wait` (PENDING only). */
export interface QueueListFilters {
  integrationId?: string;
  priority?: number;
  hold?: QueueHoldFilter;
  wait?: QueueWaitSql;
}

/**
 * Superset of the links `linkState` puts in NEEDS_REVIEW or MISSING_REMOTE. Both flags are cleared with `undefined`, so
 * their key is absent from the stored JSON when unset; the key is matched with its quotes, which an occurrence escaped
 * inside a string value never has. linkState decides.
 * idx_sync_links_flagged has the same condition, and SQLite uses a partial index only for a query that repeats it. A stored
 * database keeps the index it has, so a changed condition needs a new index name and a DROP of the old one.
 */
const FLAGGED_LINK_SQL = `instr(metadata, '"missingRemote"') > 0 OR instr(metadata, '"creationRecoveryNeedsReview"') > 0`;

/**
 * Superset of the links whose metadata lists unfinished work (`pendingWork`): each of its flags is a key that begins with
 * `pending` and a capital letter, except the review flag above. An empty list of fields to retry is no work, and ordinary
 * updates store one. linkState decides. idx_sync_links_pending has the same condition, so the same holds for a change of it.
 */
const PENDING_LINK_SQL = `replace(metadata, '"pendingJiraFields":[]', '') GLOB '*"pending[A-Z]*'`;

/**
 * The order of the links list: newest sync first, never-synced links last (SQLite sorts NULL as the smallest value).
 * idx_sync_links_recent and idx_sync_links_integration_recent have it too, so a page is read without sorting all links;
 * a changed order needs new names for them as well.
 */
const LINK_ORDER_SQL = 'last_synced_at DESC, id';

/** A queue payload as JSON text; a corrupt payload reads as an empty object. */
const JOB_PAYLOAD_SQL = `CASE WHEN json_valid(payload) THEN payload ELSE '{}' END`;
/** Columns of a FailedJobRow, read from a subquery that exposes the payload as `p`. */
const FAILED_JOB_COLUMNS = `id, type, attempts, max_attempts, retry_budget, last_error, updated_at, dedup_key,
  json_extract(p, '$.integrationId') AS integration_id, json_extract(p, '$.direction') AS direction,
  COALESCE(json_extract(p, '$.jiraKey'), json_extract(p, '$.issue.key')) AS jira_key,
  COALESCE(json_extract(p, '$.freshTicketId'), json_extract(p, '$.ticket.id')) AS fresh_ticket_id`;

/** A FAILED queue job with the entity ids of its payload extracted in SQL; the payload itself is never read out. */
export interface FailedJobRow {
  id: string;
  type: string;
  attempts: number;
  maxAttempts: number;
  /** As in QueueListRow. */
  retryBudget: number | null;
  lastError: string | null;
  updatedAt: string;
  dedupKey: string | null;
  integrationId: string | null;
  direction: string | null;
  jiraKey: string | null;
  freshTicketId: number | null;
}

/** Aggregates of one Inbox group of FAILED jobs (listFailedJobGroups). */
export interface FailedJobGroupRow {
  groupId: string;
  integrationId: string | null;
  direction: string | null;
  jobs: number;
  /** Distinct records its jobs name (Jira key, else Freshworks ticket id); a job that names neither counts alone. */
  records: number;
  firstFailedAt: string;
  lastFailedAt: string;
  /** The stored error of one of its jobs; all of them have the same cause. */
  sampleError: string | null;
}

/** The FAILED jobs outside the given dedup keys (as listFailedJobsExcept), with their payload as `p` and Inbox group as `g`. */
const STANDALONE_FAILED_SQL = `SELECT *, inbox_job_group(id, json_extract(p, '$.integrationId'), json_extract(p, '$.direction'), last_error) AS g FROM (
    SELECT *, ${JOB_PAYLOAD_SQL} AS p FROM queue_jobs
    WHERE status = 'FAILED' AND (dedup_key IS NULL OR dedup_key NOT IN (SELECT value FROM json_each(?))))`;

function failedJobFromRow(row: any): FailedJobRow {
  const freshTicketId = Number(row.fresh_ticket_id);
  return {
    id: row.id, type: row.type, attempts: row.attempts, maxAttempts: row.max_attempts, retryBudget: row.retry_budget ?? null, lastError: row.last_error,
    updatedAt: row.updated_at, dedupKey: row.dedup_key,
    integrationId: typeof row.integration_id === 'string' ? row.integration_id : null,
    direction: typeof row.direction === 'string' ? row.direction : null,
    jiraKey: typeof row.jira_key === 'string' ? row.jira_key : null,
    freshTicketId: row.fresh_ticket_id !== null && Number.isSafeInteger(freshTicketId) ? freshTicketId : null
  };
}

/**
 * Column definitions of the tables whose identity is scoped by connection (schema v2). The `''` connection
 * id marks rows written before connections existed; it is replaced when their integration is assigned
 * connections. NULL is not used because NULLs never conflict under UNIQUE.
 */
const SYNC_LINKS_COLUMNS = `
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  jira_connection_id TEXT NOT NULL DEFAULT '',
  fresh_connection_id TEXT NOT NULL DEFAULT '',
  jira_issue_id TEXT NOT NULL,
  jira_issue_key TEXT NOT NULL,
  fresh_ticket_id INTEGER NOT NULL,
  jira_checksum TEXT,
  fresh_checksum TEXT,
  last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  metadata TEXT,
  UNIQUE (jira_connection_id, jira_issue_key),
  UNIQUE (fresh_connection_id, fresh_ticket_id),
  FOREIGN KEY (integration_id) REFERENCES integrations(id) ON DELETE CASCADE`;

const SYNCED_TASKS_COLUMNS = `
  id TEXT PRIMARY KEY,
  sync_link_id TEXT NOT NULL,
  jira_connection_id TEXT NOT NULL DEFAULT '',
  jira_subtask_key TEXT NOT NULL,
  fresh_task_id INTEGER NOT NULL,
  fresh_ticket_id INTEGER NOT NULL,
  status TEXT,
  metadata TEXT,
  last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (jira_connection_id, jira_subtask_key),
  FOREIGN KEY (sync_link_id) REFERENCES sync_links(id) ON DELETE CASCADE`;

const CREATION_INTENTS_COLUMNS = `
  direction TEXT NOT NULL,
  source_connection_id TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  marker TEXT NOT NULL UNIQUE,
  remote_result TEXT,
  source_snapshot TEXT,
  rejected INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (direction, source_connection_id, source_id)`;

/**
 * Existing comments, notes and attachments of a manually linked pair, recorded as already seen so the first sync
 * does not copy them. Hashes are those the comment sync compares (`jiraCommentHash`, `freshNoteHash`).
 */
export interface ManualLinkSeed {
  jiraComments: Array<{ id: string; hash: string }>;
  freshNotes: Array<{ id: number; hash: string }>;
  jiraAttachments: Array<{ id: string; fileName: string; fileSize: number }>;
  /** Ticket attachments and the attachments of every conversation. */
  freshAttachments: Array<{ id: number; fileName: string; fileSize: number }>;
  /** Jira sub-tasks and Freshworks tasks that already mirror each other (from an earlier link of the pair). */
  tasks?: Array<Pick<SyncedTask, 'jiraSubtaskKey' | 'freshTaskId' | 'status' | 'metadata'>>;
}

/** Thrown when assigning connections would make an integration's legacy links collide with existing ones. */
export class LegacyLinkConflictError extends Error {
  constructor() {
    super('Existing links of this integration conflict with links already stored for the selected connection');
  }
}

/** Thrown when a folder name is taken (folder names are unique without regard to letter case). */
export class RuleFolderNameTakenError extends Error {
  constructor(readonly existingName: string) {
    super(`A folder named "${existingName}" already exists`);
    this.name = 'RuleFolderNameTakenError';
  }
}

/** Thrown when a rule is moved into a folder that does not exist (deleted meanwhile). */
export class RuleFolderNotFoundError extends Error {
  constructor() {
    super('The selected folder no longer exists; reload the page and choose another folder');
    this.name = 'RuleFolderNotFoundError';
  }
}

/**
 * A stored connection whose configuration cannot be read: encrypted while SETTINGS_ENCRYPTION_KEY is not set, or not
 * valid (it does not parse, or lacks a required field). The message is built from the row only (type, name, id and a
 * next step), never from the decrypt or parse error: JSON.parse quotes the stored text, credentials included.
 */
export class ConnectionUnreadableError extends Error {
  constructor(readonly connectionId: string, readonly connectionType: Connection['type'], connectionName: string,
    readonly reason: 'KEY_MISSING' | 'DAMAGED') {
    super(`${connectionType === 'jira' ? 'Jira' : 'Freshworks'} connection "${connectionName}" (${connectionId}) cannot be read: ${reason === 'KEY_MISSING'
      ? 'SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab'
      : 'its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup'}`);
    this.name = 'ConnectionUnreadableError';
  }
}

/**
 * The configuration fields every connection of a type has (the API requires them): readers use them as strings without a
 * check. `platform` is not one of them: readers only compare it, so none fails without it.
 */
const REQUIRED_CONFIG_FIELDS = { jira: ['baseUrl', 'email', 'apiToken'], fresh: ['domain', 'apiKey'] } as const satisfies Record<Connection['type'], readonly string[]>;

/**
 * The error of a rule row whose stored configuration cannot be parsed. Like ConnectionUnreadableError, the text is built
 * from the row's id and the parse error is dropped: it quotes the stored text, and the queue stores it as `last_error`.
 */
const invalidIntegrationError = (id: string) => new Error(`Integration ${id} has invalid configuration`);

/** A connection whose configuration cannot be read, as GET /api/connections lists it: its row columns and the fixed error. */
export interface UnreadableConnection {
  id: string;
  type: Connection['type'];
  name: string;
  createdAt: string;
  updatedAt: string;
  unreadable: ConnectionUnreadableError;
}

/**
 * The saved alert destinations (setting `notification_config`) cannot be read: encrypted while SETTINGS_ENCRYPTION_KEY is
 * not set, or not a valid collection. Like ConnectionUnreadableError, the message is fixed and never quotes the stored text.
 */
export class NotificationsUnreadableError extends Error {
  constructor(readonly reason: 'KEY_MISSING' | 'DAMAGED') {
    super(`Alert destinations cannot be read, so no failure alert is sent: ${reason === 'KEY_MISSING'
      ? 'SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or discard them on the Notifications tab'
      : 'their stored configuration is not valid; discard them on the Notifications tab, or restore the database from a backup'}`);
    this.name = 'NotificationsUnreadableError';
  }
}

/**
 * Where a connection's credential is sent: a stored secret may only be reused while this stays the same.
 * A Jira `cloudId` is left out on purpose: it is resolved by the server from `baseUrl`, so the API gateway route
 * reaches the same tenant as the site URL.
 */
export function connectionTargetKey(type: Connection['type'], config: JiraConfig | FreshConfig): string {
  if (type === 'jira') {
    const { baseUrl, email } = config as JiraConfig;
    return `${baseUrl.trim().toLowerCase().replace(/\/+$/, '')}\n${email.trim().toLowerCase()}`;
  }
  const { domain, platform } = config as FreshConfig;
  return `${domain.trim().toLowerCase()}\n${platform}`;
}

/** Which remote site a connection points at (credentials excluded): links are only meaningful on the same site. */
export function connectionSiteKey(type: Connection['type'], config: JiraConfig | FreshConfig): string {
  if (type === 'jira') return (config as JiraConfig).baseUrl.trim().toLowerCase().replace(/\/+$/, '');
  const { domain, platform } = config as FreshConfig;
  return `${domain.trim().toLowerCase()}\n${platform}`;
}

/**
 * A record held through another connection to the same site (Project Pitfalls §18): its live link, its non-rejected
 * creation intent, or the resolved intent of the opposite direction that created it (intent.direction tells them apart).
 */
export interface SameSiteHolder {
  integrationId: string;
  integrationName?: string;
  connectionId: string;
  connectionName: string;
  linkId?: string;
  jiraIssueKey?: string;
  freshTicketId?: number;
  /** result: the created counterpart (ticket id or issue key) of a resolved intent; absent while the outcome is unknown. */
  intent?: { direction: CreationDirection; sourceId: string; marker: string; result?: string };
  /** The holder's connection cannot be read, so it counts as the same site (fail closed). */
  siteUnknown?: true;
}

/** Who saved a rule and why; recorded on the revision the save creates. */
export interface RevisionContext {
  /** `session:<8 hex>`, `management-token`, `insecure-local`; `system` when absent. */
  actor: string;
  /** Default: CREATE when the row did not exist before the save, else UPDATE. */
  kind?: 'CREATE' | 'UPDATE' | 'IMPORT' | 'APPLY' | 'ROLLBACK';
  note?: string | null;
  /** ROLLBACK: the version that was restored. */
  restoredVersion?: number;
}

/** The revision a save recorded: its version and the settings it changed against the previous readable revision. */
export interface RecordedRevision {
  version: number;
  kind: RevisionKind;
  changes: RuleChange[];
}

/** A stored row of `integration_revisions`. `snapshot` is null when the rule could not be read, or the stored text cannot be parsed. */
export interface IntegrationRevisionRecord {
  integrationId: string;
  version: number;
  kind: RevisionKind;
  snapshot: RuleSnapshot | null;
  actor: string;
  summary: string;
  note: string | null;
  restoredVersion: number | null;
  createdAt: string;
}

/** A new row of `admin_audit_logs`. `summary` must be allowlisted and secret-free; it is stored as JSON. */
export interface NewAdminAuditEntry {
  actor: string;
  authMode: AdminAuthMode;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  summary?: Record<string, unknown> | null;
  outcome: number;
  ipAddress?: string | null;
}

/** Filters of the admin audit search (all exact matches). `from`/`to` are 'YYYY-MM-DD HH:MM:SS' UTC strings, `to` exclusive. */
export interface AdminAuditFilters {
  action?: string;
  resourceType?: string;
  resourceId?: string;
  actor?: string;
  from?: string;
  to?: string;
}

/** The stored snapshot text as a snapshot; null when it is absent or cannot be parsed (the parse error is discarded). */
function parseSnapshot(text: string | null): RuleSnapshot | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as RuleSnapshot : null;
  } catch { return null; }
}

function revisionFromRow(r: any): IntegrationRevisionRecord {
  return {
    integrationId: r.integration_id,
    version: r.version,
    kind: r.kind,
    snapshot: parseSnapshot(r.snapshot_json),
    actor: r.actor,
    summary: r.summary,
    note: r.note ?? null,
    restoredVersion: r.restored_version ?? null,
    createdAt: r.created_at
  };
}

function ruleFolderFromRow(r: any): RuleFolder {
  return { id: r.id, name: r.name, createdAt: r.created_at, updatedAt: r.updated_at };
}

/** `folder_id` is that of an existing folder (joined) or null; `org_tags` is a JSON array, and anything else reads as no tags. */
function ruleOrganizationFromRow(r: any): RuleOrganization {
  let tags: string[] = [];
  if (r.org_tags) {
    try {
      const value = JSON.parse(r.org_tags);
      if (Array.isArray(value)) tags = value.filter((tag): tag is string => typeof tag === 'string');
    } catch { tags = []; }
  }
  return { folderId: r.folder_id ?? null, tags };
}

function adminAuditFromRow(r: any): AdminAuditEntry {
  let summary: Record<string, unknown> | null = null;
  if (r.diff_summary) {
    try { summary = JSON.parse(r.diff_summary); } catch { summary = null; }
  }
  return {
    id: r.id, actor: r.actor, authMode: r.auth_mode, action: r.action, resourceType: r.resource_type ?? null,
    resourceId: r.resource_id ?? null, summary, outcome: r.outcome, ipAddress: r.ip_address ?? null, createdAt: r.created_at
  };
}

function logFromRow(r: any): SyncLog {
  return {
    id: r.id,
    integrationId: r.integration_id,
    jiraKey: r.jira_key,
    freshId: r.fresh_id,
    triggerSource: r.trigger_source,
    action: r.action,
    status: r.status,
    message: r.message,
    payload: r.payload ? JSON.parse(r.payload) : undefined,
    error: r.error,
    createdAt: r.created_at,
    runId: r.run_id,
    attempt: r.attempt,
    direction: r.direction || undefined,
    ruleVersion: r.rule_version ?? undefined
  };
}

/** Actions that describe the record itself rather than one of its comments, attachments or sub-tasks. */
const RECORD_ACTIONS: SyncLog['action'][] = ['CREATE_TICKET', 'UPDATE_TICKET', 'CREATE_ISSUE', 'UPDATE_ISSUE'];

function summarizeLogRun(runId: string, status: SyncLogStatus, attempts: number, entries: SyncLog[]): SyncLogRun {
  const latest = entries.filter(entry => entry.attempt === attempts);
  const last = entries[entries.length - 1];
  // Headline: what failed, else what happened to the record, else the last thing written.
  const headline = (status === 'FAILED'
    ? [...latest].reverse().find(entry => entry.status === 'FAILED')
    : latest.find(entry => RECORD_ACTIONS.includes(entry.action))) ?? last;
  // Sub-task entries carry the sub-task's key, so the record's own entry is preferred for the label.
  const record = entries.find(entry => RECORD_ACTIONS.includes(entry.action)) ?? entries[0];
  // A link reconcile run spans many records: it is labelled with none of them; each entry keeps its own ids. Other
  // RECONCILE entries (a rejected creation, a missing record) are runs of their own and keep their record.
  const multiRecord = entries[0].action === 'RECONCILE' && entries[0].payload?.reconcileTaskId !== undefined;
  return {
    runId, status, attempts,
    startedAt: entries[0].createdAt,
    endedAt: last.createdAt,
    triggerSource: entries[0].triggerSource,
    action: record.action,
    direction: entries.find(entry => entry.direction)?.direction,
    integrationId: record.integrationId ?? entries.find(entry => entry.integrationId)?.integrationId,
    // The newest version a run's attempt used, like status and message come from the latest attempt: a retry can run
    // after the rule changed, and an attempt that ended before resolving the rule has none.
    ruleVersion: [...entries].reverse().find(entry => entry.ruleVersion !== undefined)?.ruleVersion,
    jiraKey: multiRecord ? undefined : record.jiraKey ?? entries.find(entry => entry.jiraKey)?.jiraKey,
    freshId: multiRecord ? undefined : record.freshId ?? entries.find(entry => entry.freshId)?.freshId,
    message: headline.message,
    error: headline.error || undefined,
    entries
  };
}

const LOG_GRADES: Record<number, SyncLogStatus> = { 2: 'FAILED', 1: 'SUCCESS', 0: 'SKIPPED' };
// attempt * 4 + grade is largest in the latest attempt, so its remainder is that attempt's worst status. The one
// definition of a run's status: Activity logs and the daily stats (Run success) both use it.
const LOG_GRADE_EXPR = `MAX(attempt * 4 + CASE status WHEN 'FAILED' THEN 2 WHEN 'SUCCESS' THEN 1 ELSE 0 END)`;
const LOG_GRADE_SQL = `
  SELECT ${LOG_GRADE_EXPR} AS grade
  FROM sync_logs WHERE run_id = ?
`;

/** Filters of the audit log search. `from`/`to` are 'YYYY-MM-DD HH:MM:SS' UTC strings, `to` exclusive. */
export interface LogRunFilters {
  status?: SyncLogStatus;
  q?: string;
  integrationId?: string;
  triggerSource?: SyncLog['triggerSource'];
  direction?: NonNullable<SyncLog['direction']>;
  from?: string;
  to?: string;
}

/** Rowids one search request scans at most when it walks windows (free-text or no `q`). */
export const LOG_SCAN_BUDGET = 100_000;
const LOG_SCAN_WINDOW = 5_000;

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, char => `\\${char}`);

/** Entry-level predicates of a search; `indexed` is set when `q` is an exact Jira key or Freshworks id (index mode). */
function logEntryFilter(filters: LogRunFilters): { clauses: string[]; params: Array<string | number>; indexed: boolean } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  let indexed = false;
  const q = filters.q?.trim();
  if (q) {
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(q)) {
      clauses.push('jira_key = ?'); params.push(q.toUpperCase()); indexed = true;
    } else if (/^#?\d+$/.test(q) && Number.isSafeInteger(Number(q.replace('#', '')))) {
      clauses.push('fresh_id = ?'); params.push(Number(q.replace('#', ''))); indexed = true;
    } else {
      const like = `%${escapeLike(q)}%`;
      clauses.push("(jira_key LIKE ? ESCAPE '\\' OR CAST(fresh_id AS TEXT) LIKE ? ESCAPE '\\' OR message LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\')");
      params.push(like, like, like, like);
    }
  }
  if (filters.integrationId) { clauses.push('integration_id = ?'); params.push(filters.integrationId); }
  if (filters.triggerSource) { clauses.push('trigger_source = ?'); params.push(filters.triggerSource); }
  if (filters.direction) { clauses.push('direction = ?'); params.push(filters.direction); }
  if (filters.from) { clauses.push('created_at >= ?'); params.push(filters.from); }
  if (filters.to) { clauses.push('created_at < ?'); params.push(filters.to); }
  return { clauses, params, indexed };
}

export class AppDatabase {
  private db: Database.Database;
  private settingsKey: Buffer | null = null;
  /** The statements of saveSyncLink. */
  private linkStatements: Record<'mark' | 'save', Database.Statement> | null = null;
  /**
   * Key rotation at this start: how many stored secrets were re-encrypted from `previousEncryptionKey` to
   * `encryptionKey` (0 when none needed it), or null when no previous key was given.
   */
  readonly rotatedSecrets: number | null = null;

  constructor(dbPath: string = './data/sync.db', options: { encryptionKey?: string; previousEncryptionKey?: string } = {}) {
    const encryptionKey = options.encryptionKey?.trim();
    const previousKey = options.previousEncryptionKey?.trim();
    // Without a current key the rows of the previous one could only stay unreadable, and new ones be stored in plaintext.
    if (previousKey && !encryptionKey) throw new Error(PREVIOUS_KEY_ALONE_ERROR);
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    // The Inbox group of a FAILED job (listFailedJobGroups); arguments the payload holds with another type count as absent.
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    this.db.function('inbox_job_group', { deterministic: true },
      (id: unknown, integrationId: unknown, direction: unknown, lastError: unknown) => jobGroupId(String(id), text(integrationId), text(direction), text(lastError)));
    this.initSchema();
    if (encryptionKey) {
      this.settingsKey = deriveSettingsKey(encryptionKey);
      const rotated = this.encryptStoredSecrets(previousKey);
      if (previousKey) this.rotatedSecrets = rotated;
    }
    this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM settings WHERE key = 'creation_intents_migrated'").get()) {
        this.quarantineLegacyCreations();
        this.db.prepare("INSERT INTO settings (key, value) VALUES ('creation_intents_migrated', '1')").run();
      }
    })();
    this.db.prepare("UPDATE integrations SET conflict_resolution = CASE conflict_resolution WHEN 'JIRA_MASTER' THEN 'JIRA_WINS' WHEN 'FRESH_MASTER' THEN 'FRESH_WINS' END WHERE conflict_resolution IN ('JIRA_MASTER', 'FRESH_MASTER')").run();
    // A database belongs to one server process. Recover work interrupted by a crash.
    this.db.transaction(() => {
      // A crash consumes the claimed attempt. Never reclaim an exhausted poison job forever.
      this.db.prepare(`UPDATE queue_jobs SET status = 'FAILED',
        last_error = 'Interrupted job exhausted its retry budget', updated_at = CURRENT_TIMESTAMP
        WHERE status = 'PROCESSING' AND attempts >= COALESCE(retry_budget, max_attempts)`).run();
      this.db.prepare("UPDATE queue_jobs SET status = 'PENDING', updated_at = CURRENT_TIMESTAMP WHERE status = 'PROCESSING'").run();
    })();
    // A historical migration keeps its item list, so an operator can resume it (never by itself: the restart may be a crash
    // it caused). One without a list (an older version) and a link reconcile have to be started again.
    this.db.prepare(`UPDATE migration_tasks SET status = 'PAUSED', pause_reason = CASE status WHEN 'RUNNING' THEN 'RESTART' ELSE pause_reason END,
      updated_at = CURRENT_TIMESTAMP WHERE status = 'PAUSING' OR (status = 'RUNNING' AND kind = 'MIGRATION' AND source_site IS NOT NULL)`).run();
    this.db.prepare(`UPDATE migration_tasks SET status = 'FAILED', errors = CASE kind WHEN 'RECONCILE' THEN ? ELSE ? END,
      updated_at = CURRENT_TIMESTAMP WHERE status = 'RUNNING'`)
      .run(JSON.stringify(['Link reconcile interrupted by server restart; run it again before enabling the rule']),
        JSON.stringify(['Migration interrupted by server restart; start a new migration to resume.']));
    // A task being cancelled was asked to stop, and its last operation ended with the process.
    this.db.prepare("UPDATE migration_tasks SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE status = 'CANCELLING'").run();
  }

  /** Preserve identifiable pre-upgrade in-flight attempts before queue recovery can retry them. */
  private quarantineLegacyCreations(): void {
    const jobs = this.db.prepare("SELECT payload FROM queue_jobs WHERE type = 'POLL_SYNC' AND (status = 'PROCESSING' OR (status = 'PENDING' AND attempts > 0))").all() as Array<{ payload: string }>;
    for (const job of jobs) {
      let payload: any;
      try { payload = JSON.parse(job.payload); } catch { continue; }
      if (!payload || typeof payload.integrationId !== 'string' || !payload.integrationId) continue;
      // Work from before connections existed has the '' legacy connection until its integration is assigned one.
      if (payload.direction === 'JIRA_TO_FRESH' && typeof payload.jiraKey === 'string' && payload.jiraKey &&
          !this.getSyncLinkByJiraKey(this.sourceConnectionIdOf('JIRA_TO_FRESH', payload.integrationId), payload.jiraKey)) {
        this.beginCreationIntent('JIRA_TO_FRESH', payload.jiraKey, payload.integrationId, this.sourceConnectionIdOf('JIRA_TO_FRESH', payload.integrationId));
      } else if (payload.direction === 'FRESH_TO_JIRA' && Number.isSafeInteger(payload.freshTicketId) && payload.freshTicketId > 0 &&
          !this.getSyncLinkByFreshId(this.sourceConnectionIdOf('FRESH_TO_JIRA', payload.integrationId), payload.freshTicketId)) {
        this.beginCreationIntent('FRESH_TO_JIRA', String(payload.freshTicketId), payload.integrationId, this.sourceConnectionIdOf('FRESH_TO_JIRA', payload.integrationId));
      }
    }
  }

  private initSchema() {
    const found = this.db.pragma('user_version', { simple: true }) as number;
    if (found > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${found} is newer than this build supports (${SCHEMA_VERSION})`);
    }
    // A step over a large table needs a temporary file by default, and the server would not start where no directory for one
    // is writable (a container with a read-only root file system).
    this.db.pragma('temp_store = MEMORY');
    // Version-gated steps run once, before the idempotent schema that runs on every start.
    if (found < 2) this.migrateToConnectionScopedIdentity();
    // One transaction: a failing step leaves the database untouched.
    this.db.transaction(() => {
      this.applySchema();
      // Data steps that need the current schema run after it, in the same transaction.
      if (found < 3) this.seedBaselineRevisions();
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
    this.db.pragma('temp_store = DEFAULT');
  }

  /**
   * Schema v3: every rule without a revision gets a BASELINE revision 1 (actor `system`), so its first change has
   * something to compare with. A row that cannot be read gets no snapshot (never its stored text). Idempotent.
   */
  private seedBaselineRevisions(): void {
    const rows = this.db.prepare(`SELECT * FROM integrations WHERE id NOT IN (SELECT integration_id FROM integration_revisions)
      ORDER BY created_at, rowid`).all() as any[];
    for (const row of rows) {
      let snapshot: RuleSnapshot | null;
      try { snapshot = this.snapshotOf(this.mapIntegrationRow(row)); } catch { snapshot = null; }
      this.insertRevision(row.id, 1, 'BASELINE', snapshot, { actor: 'system' }, revisionSummary('BASELINE', null));
    }
  }

  /**
   * Schema v2: sync_links, synced_tasks and creation_intents become connection-scoped. SQLite cannot alter a
   * UNIQUE constraint, so each table is rebuilt (create new, copy, drop old, rename), following SQLite's
   * documented procedure. Foreign keys are switched off OUTSIDE the transaction (the pragma is a no-op inside
   * one): with them on, dropping sync_links would cascade-delete its comments, tasks and attachments.
   * Rows keep the `''` legacy connection id. A database without these tables, or already rebuilt, is left alone.
   */
  private migrateToConnectionScopedIdentity(): void {
    const columnsOf = (table: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ? (this.db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(column => column.name) : [];
    const tables: Array<{ name: string; columns: string; marker: string }> = [
      { name: 'sync_links', columns: SYNC_LINKS_COLUMNS, marker: 'jira_connection_id' },
      { name: 'synced_tasks', columns: SYNCED_TASKS_COLUMNS, marker: 'jira_connection_id' },
      { name: 'creation_intents', columns: CREATION_INTENTS_COLUMNS, marker: 'source_connection_id' }
    ].filter(table => {
      const existing = columnsOf(table.name);
      return existing.length > 0 && !existing.includes(table.marker);
    });
    if (tables.length === 0) return;

    this.db.pragma('foreign_keys = OFF');
    try {
      this.db.transaction(() => {
        // The check covers the whole database, so only violations the rebuild introduces may block startup.
        // Rebuilt tables may get new rowids, so violations are compared as counts per table/parent/foreign key.
        type Violation = { table: string; rowid: number | null; parent: string; fkid: number };
        const violationKey = (v: Violation) => `${v.table}|${v.parent}|${v.fkid}`;
        const beforeList = this.db.pragma('foreign_key_check') as Violation[];
        const before = new Map<string, number>();
        for (const v of beforeList) before.set(violationKey(v), (before.get(violationKey(v)) ?? 0) + 1);
        for (const { name, columns } of tables) {
          const rebuilt = `${name}_v2`;
          const old = new Set(columnsOf(name));
          this.db.exec(`CREATE TABLE ${rebuilt} (${columns})`);
          const shared = columnsOf(rebuilt).filter(column => old.has(column)).join(', ');
          this.db.exec(`INSERT INTO ${rebuilt} (${shared}) SELECT ${shared} FROM ${name}`);
          this.db.exec(`DROP TABLE ${name}`);
          this.db.exec(`ALTER TABLE ${rebuilt} RENAME TO ${name}`);
        }
        const after = this.db.pragma('foreign_key_check') as Violation[];
        const remaining = new Map(before);
        const introduced = after.filter(v => {
          const left = remaining.get(violationKey(v)) ?? 0;
          if (left > 0) { remaining.set(violationKey(v), left - 1); return false; }
          return true;
        });
        if (introduced.length > 0) {
          const detail = introduced.slice(0, 5).map(v => `${v.table} rowid ${v.rowid} -> ${v.parent}`).join('; ');
          throw new Error(`Schema migration introduced ${introduced.length} foreign key violation(s): ${detail}`);
        }
        if (beforeList.length > 0) console.warn(`Schema migration left ${beforeList.length} pre-existing foreign key violation(s) untouched`);
      })();
    } finally {
      this.db.pragma('foreign_keys = ON');
    }
  }

  private applySchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS integrations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        jira_project_key TEXT NOT NULL,
        jira_issue_type TEXT NOT NULL,
        fresh_ticket_type TEXT,
        fresh_department_id INTEGER,
        fresh_group_id INTEGER,
        fresh_company_id INTEGER,
        fresh_product_id INTEGER,
        fresh_workspace_id INTEGER,
        direction TEXT NOT NULL,
        conflict_resolution TEXT DEFAULT 'LAST_WINS',
        sync_comments INTEGER NOT NULL DEFAULT 1,
        sync_attachments INTEGER NOT NULL DEFAULT 1,
        sync_only_public_attachments INTEGER DEFAULT 0,
        sync_internal_notes INTEGER NOT NULL DEFAULT 1,
        sync_inline_images INTEGER NOT NULL DEFAULT 1,
        pairing_comment_enabled INTEGER DEFAULT 1,
        technical_signatures_enabled INTEGER NOT NULL DEFAULT 1,
        jira_unflagged_comment_visibility TEXT NOT NULL DEFAULT 'INTERNAL',
        fresh_resolve_fields TEXT DEFAULT '[]',
        fresh_bypass_mandatory_on_resolve INTEGER NOT NULL DEFAULT 0,
        jira_transition_fields TEXT DEFAULT '[]',
        jira_transition_paths TEXT DEFAULT '[]',
        fresh_closed_statuses TEXT DEFAULT '[]',
        on_remote_delete TEXT,
        remote_delete_close TEXT,
        on_comment_delete TEXT,
        title_templates TEXT,
        comment_header_templates TEXT,
        label_tag_filter TEXT,
        trigger_filters TEXT DEFAULT '{"jiraFilters":[],"freshFilters":[]}',
        jira_custom_field_for_ticket_id TEXT,
        fresh_custom_field_for_issue_key TEXT,
        status_mappings TEXT DEFAULT '[]',
        priority_mappings TEXT DEFAULT '[]',
        user_sync TEXT DEFAULT '{"autoMapByEmail":true,"userMappings":[]}',
        issue_linking TEXT DEFAULT '{"syncRemoteLinks":true}',
        subtask_sync TEXT DEFAULT '{"enabled":false}',
        field_mappings TEXT NOT NULL,
        filter_jira_jql TEXT,
        filter_fresh_condition TEXT, -- legacy: no longer read or written
        working_on_weekends INTEGER NOT NULL DEFAULT 1,
        working_hours_from TEXT,
        working_hours_to TEXT,
        resync_checks INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('jira', 'fresh')),
        name TEXT NOT NULL,
        config TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sync_links (${SYNC_LINKS_COLUMNS});

      CREATE INDEX IF NOT EXISTS idx_sync_links_integration ON sync_links(integration_id);
      CREATE INDEX IF NOT EXISTS idx_sync_links_jira_issue_id ON sync_links(jira_issue_id);
      CREATE INDEX IF NOT EXISTS idx_sync_links_recent ON sync_links(${LINK_ORDER_SQL});
      CREATE INDEX IF NOT EXISTS idx_sync_links_integration_recent ON sync_links(integration_id, ${LINK_ORDER_SQL});
      -- Keyed by rule, so the marked links of a rule are read in the order of the table and not from all over the file.
      CREATE INDEX IF NOT EXISTS idx_sync_links_flagged ON sync_links(integration_id) WHERE ${FLAGGED_LINK_SQL};
      CREATE INDEX IF NOT EXISTS idx_sync_links_pending ON sync_links(id) WHERE ${PENDING_LINK_SQL};

      CREATE TABLE IF NOT EXISTS creation_intents (${CREATION_INTENTS_COLUMNS});

      CREATE TABLE IF NOT EXISTS side_effect_intents (
        intent_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        integration_id TEXT NOT NULL,
        sync_link_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        marker TEXT NOT NULL,
        remote_result TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS synced_tasks (${SYNCED_TASKS_COLUMNS});

      CREATE INDEX IF NOT EXISTS idx_synced_tasks_link ON synced_tasks(sync_link_id);
      CREATE INDEX IF NOT EXISTS idx_synced_tasks_jira ON synced_tasks(jira_subtask_key);
      CREATE INDEX IF NOT EXISTS idx_synced_tasks_fresh ON synced_tasks(fresh_ticket_id, fresh_task_id);

      CREATE TABLE IF NOT EXISTS synced_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sync_link_id TEXT NOT NULL,
        jira_comment_id TEXT,
        fresh_note_id INTEGER,
        content_hash TEXT NOT NULL,
        target_private INTEGER,
        source TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (sync_link_id) REFERENCES sync_links(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_comments_link ON synced_comments(sync_link_id);
      CREATE INDEX IF NOT EXISTS idx_comments_jira ON synced_comments(jira_comment_id);
      CREATE INDEX IF NOT EXISTS idx_comments_fresh ON synced_comments(fresh_note_id);

      CREATE TABLE IF NOT EXISTS synced_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sync_link_id TEXT NOT NULL,
        jira_attachment_id TEXT,
        fresh_attachment_id INTEGER,
        file_name TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        file_hash TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (sync_link_id) REFERENCES sync_links(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_link_hash ON synced_attachments(sync_link_id, file_hash);
      CREATE INDEX IF NOT EXISTS idx_attachments_jira ON synced_attachments(jira_attachment_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_fresh ON synced_attachments(fresh_attachment_id);

      CREATE TABLE IF NOT EXISTS sync_logs (
        id TEXT PRIMARY KEY,
        integration_id TEXT,
        jira_key TEXT,
        fresh_id INTEGER,
        trigger_source TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL,
        payload TEXT,
        error TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        run_id TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        direction TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_logs_created_at ON sync_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_status_created ON sync_logs(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS queue_jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        last_error TEXT,
        scheduled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_queue_status_sched ON queue_jobs(status, scheduled_at);

      CREATE TABLE IF NOT EXISTS migration_tasks (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        query TEXT,
        total_items INTEGER DEFAULT 0,
        processed_items INTEGER DEFAULT 0,
        success_items INTEGER DEFAULT 0,
        failed_items INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'QUEUED',
        errors TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (integration_id) REFERENCES integrations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_migrations_created ON migration_tasks(created_at DESC);
    `);

    // Ensure columns exist if table was created earlier
    const ensureColumn = (table: string, column: string, typeDef: string) => {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef};`);
      } catch (error) {
        if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    };

    ensureColumn('synced_tasks', 'metadata', 'TEXT');
    ensureColumn('queue_jobs', 'retry_budget', 'INTEGER');
    ensureColumn('synced_comments', 'target_private', 'INTEGER');
    ensureColumn('synced_comments', 'inline_media_complete', 'INTEGER');
    ensureColumn('synced_comments', 'source', 'TEXT');
    ensureColumn('side_effect_intents', 'source_snapshot', 'TEXT');
    ensureColumn('creation_intents', 'source_snapshot', 'TEXT');
    ensureColumn('integrations', 'conflict_resolution', "TEXT DEFAULT 'LAST_WINS'");
    ensureColumn('integrations', 'sync_inline_images', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('integrations', 'sync_only_public_attachments', 'INTEGER DEFAULT 0');
    ensureColumn('integrations', 'pairing_comment_enabled', 'INTEGER DEFAULT 1');
    ensureColumn('integrations', 'technical_signatures_enabled', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('integrations', 'jira_unflagged_comment_visibility', "TEXT NOT NULL DEFAULT 'INTERNAL'");
    ensureColumn('integrations', 'fresh_resolve_fields', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'fresh_bypass_mandatory_on_resolve', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('integrations', 'jira_transition_fields', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'jira_transition_paths', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'fresh_closed_statuses', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'on_remote_delete', 'TEXT');
    ensureColumn('integrations', 'remote_delete_close', 'TEXT');
    ensureColumn('integrations', 'on_comment_delete', 'TEXT');
    ensureColumn('integrations', 'title_templates', 'TEXT');
    ensureColumn('integrations', 'comment_header_templates', 'TEXT');
    ensureColumn('integrations', 'label_tag_filter', 'TEXT');
    ensureColumn('integrations', 'trigger_filters', "TEXT DEFAULT '{\"jiraFilters\":[],\"freshFilters\":[]}'");
    ensureColumn('integrations', 'jira_custom_field_for_ticket_id', 'TEXT');
    ensureColumn('integrations', 'fresh_custom_field_for_issue_key', 'TEXT');
    ensureColumn('integrations', 'status_mappings', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'priority_mappings', "TEXT DEFAULT '[]'");
    ensureColumn('integrations', 'user_sync', "TEXT DEFAULT '{\"autoMapByEmail\":true,\"userMappings\":[]}'");
    ensureColumn('integrations', 'issue_linking', "TEXT DEFAULT '{\"syncRemoteLinks\":true}'");
    ensureColumn('integrations', 'subtask_sync', "TEXT DEFAULT '{\"enabled\":false}'");
    ensureColumn('integrations', 'working_on_weekends', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('integrations', 'working_hours_from', 'TEXT');
    ensureColumn('integrations', 'working_hours_to', 'TEXT');
    ensureColumn('integrations', 'schedule_timezone', 'TEXT');
    ensureColumn('integrations', 'working_days', 'TEXT');
    ensureColumn('integrations', 'holiday_dates', 'TEXT');
    ensureColumn('integrations', 'resync_checks', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('migration_tasks', 'diagnostics', "TEXT DEFAULT '[]'");
    ensureColumn('migration_tasks', 'kind', "TEXT DEFAULT 'MIGRATION'");
    // Resumable migrations (JFSHD-164): when the item list was complete, the site it was read from, and who paused the task.
    ensureColumn('migration_tasks', 'listed_at', 'TEXT');
    ensureColumn('migration_tasks', 'source_site', 'TEXT');
    ensureColumn('migration_tasks', 'pause_reason', 'TEXT');
    ensureColumn('integrations', 'polling_interval_seconds', 'INTEGER NOT NULL DEFAULT 120');
    ensureColumn('integrations', 'linked_sweep', 'TEXT');
    ensureColumn('integrations', 'jira_connection_id', 'TEXT');
    ensureColumn('integrations', 'fresh_connection_id', 'TEXT');
    ensureColumn('integrations', 'slug', 'TEXT');
    // A rule's folder and tags (JFSHD-179): organization only, never mapped into the rule, so no save, revision or sync reads them.
    ensureColumn('integrations', 'folder_id', 'TEXT');
    ensureColumn('integrations', 'org_tags', 'TEXT');
    ensureColumn('integrations', 'fresh_company_id', 'INTEGER');
    ensureColumn('integrations', 'fresh_product_id', 'INTEGER');
    ensureColumn('integrations', 'fresh_workspace_id', 'INTEGER');
    ensureColumn('queue_jobs', 'dedup_key', 'TEXT');
    ensureColumn('queue_jobs', 'priority', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('queue_jobs', 'integration_id', 'TEXT');
    // What set `scheduled_at` last (a retry backoff or a deferral kind), and the last deferral: `last_error` keeps real errors only.
    ensureColumn('queue_jobs', 'scheduled_by', 'TEXT');
    ensureColumn('queue_jobs', 'deferral_reason', 'TEXT');
    ensureColumn('queue_jobs', 'deferred_at', 'TEXT');
    ensureColumn('creation_intents', 'rejected', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('sync_logs', 'run_id', 'TEXT');
    ensureColumn('sync_logs', 'attempt', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('sync_logs', 'direction', 'TEXT');
    ensureColumn('sync_logs', 'rule_version', 'INTEGER');
    this.db.exec(`
      -- Declarative apply finds a rule by its slug; rules without one are not indexed.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_integrations_slug ON integrations(slug) WHERE slug IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_logs_run ON sync_logs(run_id, attempt, status);
      -- Single column on purpose: the rowid is implicit, so "key = ? AND rowid < ? ORDER BY rowid DESC" is served in index order.
      CREATE INDEX IF NOT EXISTS idx_logs_jira_key ON sync_logs(jira_key);
      CREATE INDEX IF NOT EXISTS idx_logs_fresh_id ON sync_logs(fresh_id);
      -- Entries written before runs existed each form a run of their own.
      UPDATE sync_logs SET run_id = id WHERE run_id IS NULL;
      DROP INDEX IF EXISTS idx_sync_links_jira_key;
      DROP INDEX IF EXISTS idx_sync_links_fresh_id;
      CREATE INDEX IF NOT EXISTS idx_queue_dedup ON queue_jobs(dedup_key, status);
      CREATE INDEX IF NOT EXISTS idx_queue_fair ON queue_jobs(status, priority, integration_id, scheduled_at);
      CREATE INDEX IF NOT EXISTS idx_queue_status_type ON queue_jobs(status, type);
      -- Only the walk over the tiers used it, and idx_queue_fair starts with the two columns that walk needs.
      DROP INDEX IF EXISTS idx_queue_claim;
      -- Every start, so rows an older build wrote land in the tiers too: its 0 (normal) and 1 (background) by job type.
      -- A RESYNC_LINK at 0 was a manual link's initial sync; a POLL_SYNC at 0 was discovery or an operator's requeue.
      UPDATE queue_jobs SET priority = CASE
          WHEN type = 'MANUAL_SYNC' THEN ${QUEUE_PRIORITY.MANUAL}
          WHEN type = 'RESYNC_LINK' AND priority = 0 THEN ${QUEUE_PRIORITY.MANUAL}
          WHEN type = 'RESYNC_LINK' THEN ${QUEUE_PRIORITY.RESYNC}
          WHEN priority = 1 THEN ${QUEUE_PRIORITY.SWEEP}
          ELSE ${QUEUE_PRIORITY.DISCOVERY} END
        WHERE priority IN (0, 1);
      UPDATE queue_jobs SET integration_id = json_extract(${JOB_PAYLOAD_SQL}, '$.integrationId')
        WHERE integration_id IS NULL AND status <> 'COMPLETED';
      CREATE INDEX IF NOT EXISTS idx_queue_status_updated ON queue_jobs(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_effect_marker ON side_effect_intents(integration_id, sync_link_id, marker);
      CREATE TABLE IF NOT EXISTS polling_state (
        integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
        direction TEXT NOT NULL,
        cursor TEXT NOT NULL,
        last_completed_at TEXT,
        last_reconciled_at TEXT,
        last_closed_reconciled_at TEXT,
        next_run_at TEXT NOT NULL,
        last_error TEXT,
        PRIMARY KEY (integration_id, direction)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        token_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
      -- Last metadata check of a rule (JFSHD-161). basis: what it was made for (METADATA_BASIS_SQL).
      CREATE TABLE IF NOT EXISTS rule_metadata_checks (
        integration_id TEXT PRIMARY KEY REFERENCES integrations(id) ON DELETE CASCADE,
        basis TEXT NOT NULL,
        result TEXT NOT NULL,
        next_check_at TEXT NOT NULL
      );
      -- Records an operator unlinked and asked not to be re-created by the rule (manual unlink).
      CREATE TABLE IF NOT EXISTS ignored_records (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('JIRA', 'FRESH')),
        connection_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        jira_issue_id TEXT,
        counterpart TEXT,
        reason TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (integration_id, provider, record_id)
      );
      -- The records of a historical migration in the order they are synced (id), each with its outcome: what a resume goes on from.
      CREATE TABLE IF NOT EXISTS migration_items (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES migration_tasks(id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SYNCED', 'SKIPPED', 'FAILED')),
        reason TEXT,
        finished_at TEXT,
        UNIQUE (task_id, item_key)
      );
      CREATE INDEX IF NOT EXISTS idx_migration_items_status ON migration_items(task_id, status, id);
      -- Rule history (schema v3). No foreign key to integrations: the history outlives a deleted rule.
      CREATE TABLE IF NOT EXISTS integration_revisions (
        id TEXT PRIMARY KEY,
        integration_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        kind TEXT NOT NULL,
        snapshot_json TEXT,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        note TEXT,
        restored_version INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (integration_id, version)
      );
      -- Administrative changes through the management API (schema v3). Never a secret or a request body.
      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        auth_mode TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT,
        resource_id TEXT,
        diff_summary TEXT,
        outcome INTEGER NOT NULL,
        ip_address TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_action ON admin_audit_logs(action);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_resource ON admin_audit_logs(resource_type, resource_id);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_actor ON admin_audit_logs(actor);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at);
      -- Folders of the Sync rules page (JFSHD-179): organization only. name_key is the name in lower case: unique without regard to case.
      CREATE TABLE IF NOT EXISTS rule_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      -- Planned one-time maintenance windows (JFSHD-186); the manual pause is the setting maintenance_paused. Instants are
      -- ISO 8601 UTC, all in the format of toISOString(), so they compare as text. connection_id NULL: every rule.
      CREATE TABLE IF NOT EXISTS maintenance_windows (
        id TEXT PRIMARY KEY,
        connection_id TEXT REFERENCES connections(id) ON DELETE CASCADE,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        timezone TEXT NOT NULL,
        resume_mode TEXT NOT NULL CHECK (resume_mode IN ('AUTO', 'MANUAL')),
        reason TEXT NOT NULL,
        -- When an operator ended or cancelled it; NULL while none did.
        closed_at TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // polling_state is created just above, so its later columns are added here.
    ensureColumn('polling_state', 'last_closed_reconciled_at', 'TEXT');
    // 'FULL' or 'PARTIAL' (PollingScan); NULL until a cycle completes after the column was added.
    ensureColumn('polling_state', 'last_scan', 'TEXT');
  }

  // --- Settings ---
  /**
   * Validates the key against already-encrypted credentials that are read (a wrong key throws) and encrypts
   * plaintext ones. With `previousSecret` (key rotation) a value that only the previous key decrypts is re-encrypted
   * with the current key; one that neither key decrypts throws, unless nothing reads its row. One transaction: a throw
   * leaves every row as it was. secure_delete zeroes the overwritten values; the WAL is truncated afterwards.
   * Returns how many values were re-encrypted from the previous key.
   */
  private encryptStoredSecrets(previousSecret?: string): number {
    const key = this.settingsKey!;
    let previousKey: Buffer | undefined;
    let rotated = 0;
    /** What to store instead of `stored`, or null to leave it. `unread`: a row nothing reads, which never stops a start. */
    const replacement = (stored: string, unread: boolean): string | null => {
      if (!isEncryptedSetting(stored)) return encryptSetting(stored, key);
      try {
        decryptSetting(stored, key);
        return null;
      } catch (error) {
        if (!previousSecret) {
          if (unread) return null;
          throw error;
        }
      }
      let plaintext: string;
      try {
        // Derived only when a value needs it: a previous key left in the environment costs later starts nothing.
        plaintext = decryptSetting(stored, previousKey ??= deriveSettingsKey(previousSecret));
      } catch {
        if (unread) return null;
        throw new Error(ROTATION_DECRYPT_ERROR);
      }
      rotated++;
      return encryptSetting(plaintext, key);
    };
    this.db.pragma('secure_delete = ON');
    this.db.transaction(() => {
      for (const name of SECRET_SETTING_KEYS) {
        const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(name) as { value: string } | undefined;
        if (!row) continue;
        const value = replacement(row.value, UNREAD_SECRET_SETTING_KEYS.includes(name));
        if (value !== null) this.db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(value, name);
      }
      for (const row of this.db.prepare('SELECT id, config FROM connections').all() as Array<{ id: string; config: string }>) {
        const config = replacement(row.config, false);
        if (config !== null) this.db.prepare('UPDATE connections SET config = ? WHERE id = ?').run(config, row.id);
      }
    })();
    if (this.db.name !== ':memory:') this.db.pragma('wal_checkpoint(TRUNCATE)');
    return rotated;
  }

  getSetting<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    let value = row.value;
    if (isEncryptedSetting(value)) {
      if (!this.settingsKey) throw new Error('SETTINGS_ENCRYPTION_KEY is required to read stored credentials');
      value = decryptSetting(value, this.settingsKey);
    }
    try {
      return JSON.parse(value) as T;
    } catch {
      return value as unknown as T;
    }
  }

  setSetting(key: string, value: any): void {
    let valStr = typeof value === 'string' ? value : JSON.stringify(value);
    if (this.settingsKey && SECRET_SETTING_KEYS.includes(key)) valStr = encryptSetting(valStr, this.settingsKey);
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, valStr);
  }

  // --- Connections ---
  private connectionFromRow(row: any): Connection {
    const stored = row.config as string;
    if (isEncryptedSetting(stored) && !this.settingsKey) throw new ConnectionUnreadableError(row.id, row.type, row.name, 'KEY_MISSING');
    let config: any;
    try {
      config = JSON.parse(isEncryptedSetting(stored) ? decryptSetting(stored, this.settingsKey!) : stored);
    } catch {
      // The caught error is discarded: JSON.parse quotes the stored text, credentials included.
      throw new ConnectionUnreadableError(row.id, row.type, row.name, 'DAMAGED');
    }
    const required: readonly string[] = REQUIRED_CONFIG_FIELDS[row.type as Connection['type']];
    if (!required.every(field => typeof config?.[field] === 'string' && config[field].trim())) {
      throw new ConnectionUnreadableError(row.id, row.type, row.name, 'DAMAGED');
    }
    return { id: row.id, name: row.name, type: row.type, config, createdAt: row.created_at, updatedAt: row.updated_at } as Connection;
  }

  /** All connections (credentials included, for server-side use only), oldest first. */
  getConnections(type?: Connection['type']): Connection[] {
    const rows = (type
      ? this.db.prepare('SELECT * FROM connections WHERE type = ? ORDER BY created_at, rowid').all(type)
      : this.db.prepare('SELECT * FROM connections ORDER BY created_at, rowid').all()) as any[];
    return rows.map(row => this.connectionFromRow(row));
  }

  /**
   * Every connection, oldest first, like getConnections, except that one whose configuration cannot be read comes back
   * as an UnreadableConnection instead of failing the whole list (GET /api/connections).
   */
  listConnections(type?: Connection['type']): Array<Connection | UnreadableConnection> {
    const rows = (type
      ? this.db.prepare('SELECT * FROM connections WHERE type = ? ORDER BY created_at, rowid').all(type)
      : this.db.prepare('SELECT * FROM connections ORDER BY created_at, rowid').all()) as any[];
    return rows.map(row => {
      try {
        return this.connectionFromRow(row);
      } catch (error) {
        if (!(error instanceof ConnectionUnreadableError)) throw error;
        return { id: row.id, type: row.type, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at, unreadable: error };
      }
    });
  }

  getConnection(id: string): Connection | null {
    const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
    return row ? this.connectionFromRow(row) : null;
  }

  /** Credentials of a Jira connection; null when it does not exist or is a Freshworks connection. */
  getJiraConnectionConfig(id: string): JiraConfig | null {
    const connection = this.getConnection(id);
    return connection?.type === 'jira' ? connection.config : null;
  }

  /** Credentials of a Freshworks connection; null when it does not exist or is a Jira connection. */
  getFreshConnectionConfig(id: string): FreshConfig | null {
    const connection = this.getConnection(id);
    return connection?.type === 'fresh' ? connection.config : null;
  }

  /** Config as stored: JSON, encrypted when a settings key is configured. */
  private serializeConnectionConfig(connection: Connection): string {
    const config = JSON.stringify(connection.config);
    return this.settingsKey ? encryptSetting(config, this.settingsKey) : config;
  }

  /** Creates or updates a connection. The type of an existing connection never changes. */
  saveConnection(connection: Connection): void {
    this.db.prepare(`
      INSERT INTO connections (id, type, name, config, created_at, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, config = excluded.config, updated_at = CURRENT_TIMESTAMP
    `).run(connection.id, connection.type, connection.name, this.serializeConnectionConfig(connection));
  }

  /** Runs `fn` atomically inside a SQLite transaction. */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Updates an existing connection's name and credentials; false when it no longer exists (never re-creates it). */
  updateConnection(connection: Connection): boolean {
    return this.db.prepare('UPDATE connections SET name = ?, config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(connection.name, this.serializeConnectionConfig(connection), connection.id).changes > 0;
  }

  /**
   * Atomically verifies that `id` still exists, was not concurrently moved to a different site/target
   * (or secret when reused), and still satisfies the `confirmSiteChange` guard before updating it.
   */
  updateConnectionIfSafe(params: {
    id: string;
    name?: string;
    config: JiraConfig | FreshConfig;
    expectedConfig: JiraConfig | FreshConfig;
    reusedSecret: boolean;
    confirmSiteChange?: boolean;
  }): { status: 'updated'; connection: Connection } | { status: 'notFound' } | { status: 'siteChangeRequiresConfirmation' } | { status: 'concurrentModification' } {
    return this.db.transaction(() => {
      const current = this.getConnection(params.id);
      if (!current) return { status: 'notFound' as const };
      if (
        connectionSiteKey(current.type, current.config) !== connectionSiteKey(current.type, params.expectedConfig) ||
        connectionTargetKey(current.type, current.config) !== connectionTargetKey(current.type, params.expectedConfig)
      ) {
        return { status: 'concurrentModification' as const };
      }
      if (params.reusedSecret) {
        const currentSecret = current.type === 'jira'
          ? (current.config as JiraConfig).apiToken
          : (current.config as FreshConfig).apiKey;
        const expectedSecret = current.type === 'jira'
          ? (params.expectedConfig as JiraConfig).apiToken
          : (params.expectedConfig as FreshConfig).apiKey;
        if (currentSecret !== expectedSecret) {
          return { status: 'concurrentModification' as const };
        }
      }
      const siteChanged = connectionSiteKey(current.type, params.config) !== connectionSiteKey(current.type, current.config);
      if (siteChanged && params.confirmSiteChange !== true && this.connectionHasSyncData(current.id)) {
        return { status: 'siteChangeRequiresConfirmation' as const };
      }
      const next = {
        ...current,
        name: params.name ?? current.name,
        config: params.config
      } as Connection;
      if (!this.updateConnection(next)) return { status: 'notFound' as const };
      return { status: 'updated' as const, connection: this.getConnection(current.id)! };
    })();
  }

  /**
   * Replaces the whole configuration of a connection that cannot be read (PUT /api/connections/:id), atomically.
   * `concurrentModification` when it can be read by now: every write stores a readable configuration, so a connection
   * that is still unreadable is unchanged since the caller found it so. `siteChangeRequiresConfirmation` when it has
   * synchronized records and `confirmSiteChange` is not true: its old site cannot be compared with the new one (§18).
   */
  replaceUnreadableConnection(params: {
    id: string;
    name?: string;
    config: JiraConfig | FreshConfig;
    confirmSiteChange?: boolean;
  }): { status: 'updated'; connection: Connection } | { status: 'notFound' } | { status: 'siteChangeRequiresConfirmation' } | { status: 'concurrentModification' } {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(params.id) as any;
      if (!row) return { status: 'notFound' as const };
      try {
        this.connectionFromRow(row);
        return { status: 'concurrentModification' as const };
      } catch (error) {
        if (!(error instanceof ConnectionUnreadableError)) throw error;
      }
      if (params.confirmSiteChange !== true && this.connectionHasSyncData(row.id)) return { status: 'siteChangeRequiresConfirmation' as const };
      const next = { id: row.id, type: row.type, name: params.name ?? row.name, config: params.config } as Connection;
      if (!this.updateConnection(next)) return { status: 'notFound' as const };
      return { status: 'updated' as const, connection: this.getConnection(row.id)! };
    })();
  }

  /** Whether synchronized records (links or non-rejected creation intents) exist on a connection. */
  connectionHasSyncData(connectionId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM sync_links WHERE jira_connection_id = ? OR fresh_connection_id = ?)
        OR EXISTS (SELECT 1 FROM creation_intents WHERE source_connection_id = ? AND rejected = 0)
    `).get(connectionId, connectionId, connectionId));
  }

  /** Integrations that reference a connection, in the order of the rule list (`listIntegrations`). */
  getIntegrationsUsingConnection(id: string): Array<{ id: string; name: string }> {
    return this.db.prepare('SELECT id, name FROM integrations WHERE jira_connection_id = ? OR fresh_connection_id = ? ORDER BY created_at DESC, rowid')
      .all(id, id) as Array<{ id: string; name: string }>;
  }

  /**
   * The rules that use a connection with their pairs and queue jobs, and the other connections to its site; null when it
   * does not exist. Counts come from plain columns, so they are exact also for a connection or rule that cannot be read;
   * `sameSite` is null for a connection whose own site cannot be read.
   */
  getConnectionDependencies(id: string): Pick<ConnectionDependencies, 'rules' | 'sameSite'> | null {
    let sameSite: ConnectionDependencies['sameSite'] = null;
    try {
      if (!this.getConnection(id)) return null;
      const { ids, unknown } = this.sameSiteConnections(id);
      sameSite = ids.map(other => ({ id: other, name: this.connectionNameOf(other) ?? other, siteUnknown: unknown.has(other), usedBy: this.getIntegrationsUsingConnection(other) }));
    } catch (error) {
      if (!(error instanceof ConnectionUnreadableError)) throw error;
    }
    const rows = this.db.prepare('SELECT * FROM integrations WHERE jira_connection_id = ? OR fresh_connection_id = ? ORDER BY created_at DESC, rowid').all(id, id) as any[];
    const ruleIds = JSON.stringify(rows.map(row => row.id));
    const links = new Map((this.db.prepare(`SELECT integration_id AS id, COUNT(*) AS n FROM sync_links
      WHERE integration_id IN (SELECT value FROM json_each(?)) GROUP BY 1`).all(ruleIds) as Array<{ id: string; n: number }>).map(row => [row.id, row.n]));
    // The column the Queue page filters by, so each number is the total of the list it opens.
    const jobs = new Map((this.db.prepare(`SELECT integration_id AS id, status, COUNT(*) AS n FROM queue_jobs
      WHERE status IN ('PENDING', 'PROCESSING', 'FAILED') AND integration_id IN (SELECT value FROM json_each(?)) GROUP BY 1, 2`)
      .all(ruleIds) as Array<{ id: string; status: string; n: number }>).map(row => [row.id + ' ' + row.status, row.n]));
    const count = (ruleId: string, status: string) => jobs.get(ruleId + ' ' + status) ?? 0;
    const rules = rows.map((row): ConnectionDependencyRule => {
      let unreadable = false;
      try { this.mapIntegrationRow(row); } catch { unreadable = true; }
      return {
        id: row.id, name: row.name, enabled: Boolean(row.enabled), direction: row.direction, ...(unreadable ? { unreadable: true as const } : {}), links: links.get(row.id) ?? 0,
        jobs: { pending: count(row.id, 'PENDING'), processing: count(row.id, 'PROCESSING'), failed: count(row.id, 'FAILED') }
      };
    });
    return { rules, sameSite };
  }

  // --- Maintenance windows ---
  /** The windows that have not ended at `now` (ISO 8601 UTC), by start: upcoming, in effect, or waiting for an operator to resume. */
  listOpenMaintenanceWindows(now: string): StoredMaintenanceWindow[] {
    return this.db.prepare(`${MAINTENANCE_WINDOW_SQL} WHERE w.closed_at IS NULL AND (w.resume_mode = 'MANUAL' OR w.ends_at > ?)
      ORDER BY w.starts_at, w.rowid`).all(now) as StoredMaintenanceWindow[];
  }

  getMaintenanceWindow(id: string): StoredMaintenanceWindow | null {
    return (this.db.prepare(`${MAINTENANCE_WINDOW_SQL} WHERE w.id = ?`).get(id) as StoredMaintenanceWindow | undefined) ?? null;
  }

  /** Stores a window: a new one, or the changed plan of a stored one (its `closedAt` stays). */
  saveMaintenanceWindow(window: Pick<StoredMaintenanceWindow, 'id' | 'connectionId' | 'startsAt' | 'endsAt' | 'timezone' | 'resumeMode' | 'reason'>): void {
    this.db.prepare(`
      INSERT INTO maintenance_windows (id, connection_id, starts_at, ends_at, timezone, resume_mode, reason)
      VALUES (@id, @connectionId, @startsAt, @endsAt, @timezone, @resumeMode, @reason)
      ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        timezone = excluded.timezone, resume_mode = excluded.resume_mode, reason = excluded.reason, updated_at = CURRENT_TIMESTAMP
    `).run(window);
  }

  /** Ends a window at `at` (ISO 8601 UTC); before its start that cancels it. */
  closeMaintenanceWindow(id: string, at: string): void {
    this.db.prepare('UPDATE maintenance_windows SET closed_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND closed_at IS NULL').run(at, id);
  }

  /** The latest end of the windows that held something and have ended by `now`, per connection (null: windows of every rule). */
  lastMaintenanceWindowEnds(now: string): Array<{ connectionId: string | null; endedAt: string }> {
    return this.db.prepare(`SELECT connection_id AS connectionId, MAX(COALESCE(closed_at, ends_at)) AS endedAt FROM maintenance_windows
      WHERE (closed_at > starts_at OR (closed_at IS NULL AND resume_mode = 'AUTO' AND ends_at <= ?)) GROUP BY connection_id`)
      .all(now) as Array<{ connectionId: string | null; endedAt: string }>;
  }

  /** The connections of every rule in the order of the rule list, from plain columns, so also of a rule that cannot be read. */
  listRuleConnections(): RuleConnections[] {
    return (this.db.prepare(`${RULE_CONNECTIONS_SQL} ORDER BY created_at DESC, rowid`).all() as any[]).map(row => ({ ...row, enabled: Boolean(row.enabled) }));
  }

  /** The connections of one rule; null when it does not exist. */
  getRuleConnections(id: string): RuleConnections | null {
    const row = this.db.prepare(`${RULE_CONNECTIONS_SQL} WHERE id = ?`).get(id) as any;
    return row ? { ...row, enabled: Boolean(row.enabled) } : null;
  }

  /** Id, name and type of every connection; reads no credentials, so nothing is decrypted (health, metrics). */
  getConnectionSummaries(): Array<{ id: string; name: string; type: Connection['type'] }> {
    return this.db.prepare('SELECT id, name, type FROM connections ORDER BY created_at, rowid').all() as Array<{ id: string; name: string; type: Connection['type'] }>;
  }

  /** Deletes a connection unless an integration still uses it. */
  deleteConnection(id: string): { status: 'removed' } | { status: 'notFound' } | { status: 'inUse'; integrations: Array<{ id: string; name: string }> } {
    return this.db.transaction(() => {
      const integrations = this.getIntegrationsUsingConnection(id);
      if (integrations.length > 0) return { status: 'inUse' as const, integrations };
      return this.db.prepare('DELETE FROM connections WHERE id = ?').run(id).changes > 0
        ? { status: 'removed' as const } : { status: 'notFound' as const };
    })();
  }

  /**
   * The stored `notification_config`: the collection, the legacy singleton object, or null when none is stored. Throws
   * NotificationsUnreadableError when it is encrypted without a key, cannot be decrypted or parsed, or has another shape
   * (an element that is not an object with a string id, a webhookUrl, apiKey or signingSecret that is not a string,
   * integrationIds that are not an array of strings); the caught error is discarded.
   */
  private readStoredNotifications(): AlertNotification[] | NotificationConfig | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'notification_config'").get() as { value: string } | undefined;
    if (!row) return null;
    let text = row.value;
    if (isEncryptedSetting(text)) {
      if (!this.settingsKey) throw new NotificationsUnreadableError('KEY_MISSING');
      try { text = decryptSetting(text, this.settingsKey); } catch { throw new NotificationsUnreadableError('DAMAGED'); }
    }
    let stored: unknown;
    try { stored = JSON.parse(text); } catch { throw new NotificationsUnreadableError('DAMAGED'); }
    const record = (value: unknown): value is Record<string, unknown> => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const { webhookUrl, apiKey, signingSecret, integrationIds } = value as Record<string, unknown>;
      return [webhookUrl, apiKey, signingSecret].every(secret => secret === undefined || typeof secret === 'string')
        // Routing reads the list as it is stored: a string would match its substrings, and a value without a length would read as every rule.
        && (integrationIds === undefined || (Array.isArray(integrationIds) && integrationIds.every(id => typeof id === 'string')));
    };
    if (stored === null) return null;
    if (Array.isArray(stored) ? stored.every(item => record(item) && typeof item.id === 'string') : record(stored)) {
      return stored as AlertNotification[] | NotificationConfig;
    }
    throw new NotificationsUnreadableError('DAMAGED');
  }

  /** Why the saved alert destinations cannot be read, or null when they can (or none are saved). Writes nothing (health, the Inbox). */
  notificationsReadError(): NotificationsUnreadableError | null {
    try {
      this.readStoredNotifications();
      return null;
    } catch (error) {
      if (error instanceof NotificationsUnreadableError) return error;
      throw error;
    }
  }

  /**
   * Replaces saved alert destinations that cannot be read with an empty collection (POST /api/notifications/discard).
   * False, and nothing written, when they can be read: those are deleted one at a time.
   */
  discardUnreadableNotifications(): boolean {
    return this.db.transaction(() => {
      if (!this.notificationsReadError()) return false;
      this.setSetting('notification_config', []);
      return true;
    })();
  }

  /**
   * Persistently upgrades the legacy singleton without recreating deleted destinations. Throws
   * NotificationsUnreadableError, writing nothing, when the stored destinations cannot be read.
   */
  getNotifications(): AlertNotification[] {
    return this.db.transaction(() => {
      const stored = this.readStoredNotifications();
      if (Array.isArray(stored)) return stored;
      const notifications: AlertNotification[] = [];
      if (stored?.webhookUrl?.trim()) {
        const now = new Date().toISOString();
        notifications.push({ ...stored, id: crypto.randomUUID(), name: 'Failure alert notification', createdAt: now, updatedAt: now });
      }
      this.setSetting('notification_config', notifications);
      return notifications;
    })();
  }

  getNotification(id: string): AlertNotification | null {
    return this.getNotifications().find(notification => notification.id === id) ?? null;
  }

  createNotification(config: NotificationConfig & { name: string }): AlertNotification {
    return this.db.transaction(() => {
      const notifications = this.getNotifications();
      const now = new Date().toISOString();
      const record = { ...config, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
      this.setSetting('notification_config', [...notifications, record]);
      return record;
    })();
  }

  updateNotification(id: string, config: NotificationConfig & { name: string }): AlertNotification | null {
    return this.db.transaction(() => {
      const notifications = this.getNotifications();
      const index = notifications.findIndex(notification => notification.id === id);
      if (index < 0) return null;
      const existing = notifications[index];
      const record = { ...config, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString() };
      notifications[index] = record;
      this.setSetting('notification_config', notifications);
      return record;
    })();
  }

  deleteNotification(id: string): boolean {
    return this.db.transaction(() => {
      const notifications = this.getNotifications();
      const remaining = notifications.filter(notification => notification.id !== id);
      if (remaining.length === notifications.length) return false;
      this.setSetting('notification_config', remaining);
      return true;
    })();
  }

  /** Legacy callers address the first saved destination and never replace the collection. */
  getNotificationConfig(): NotificationConfig | null {
    const notification = this.getNotifications()[0];
    if (!notification) return null;
    const { id: _id, name: _name, createdAt: _created, updatedAt: _updated, ...config } = notification;
    return config;
  }

  setNotificationConfig(config: NotificationConfig): void {
    this.db.transaction(() => {
      const existing = this.getNotifications()[0];
      // The legacy body has no routing fields: the stored ones fill what the caller leaves out, or the destination would
      // widen to every rule. Routing the caller does pass wins.
      const integrationIds = config.integrationIds ?? existing?.integrationIds;
      const includeSystemAlerts = config.includeSystemAlerts ?? existing?.includeSystemAlerts;
      if (existing) this.updateNotification(existing.id, { ...config, name: existing.name, ...(integrationIds && { integrationIds }), ...(includeSystemAlerts !== undefined && { includeSystemAlerts }) });
      else if (config.webhookUrl.trim()) this.createNotification({ ...config, name: 'Failure alert notification' });
    })();
  }

  // --- Integrations ---
  /**
   * Every integration row, newest first: `rules` are the rows that parse, `invalid` the rows whose stored configuration
   * cannot be parsed (id, name and enabled are plain columns). The parse error is discarded: it quotes the stored text.
   * `created_at` has whole seconds; rules created in the same second keep their creation order (`rowid`), so an export
   * applied or imported elsewhere, which saves in file order, lists in the same order there.
   */
  listIntegrations(): { rules: IntegrationRule[]; invalid: InvalidIntegration[] } {
    const rows = this.db.prepare('SELECT * FROM integrations ORDER BY created_at DESC, rowid').all() as any[];
    const rules: IntegrationRule[] = [];
    const invalid: InvalidIntegration[] = [];
    for (const row of rows) {
      try { rules.push(this.mapIntegrationRow(row)); }
      catch { invalid.push({ id: row.id, name: row.name, enabled: Boolean(row.enabled) }); }
    }
    return { rules, invalid };
  }

  /**
   * The integrations whose configuration can be parsed, newest first. Rows that cannot be parsed are skipped (`onInvalid`
   * is called for each); readers that must report them use listIntegrations().
   */
  getAllIntegrations(onInvalid?: (id: string, error: Error) => void): IntegrationRule[] {
    const { rules, invalid } = this.listIntegrations();
    for (const row of invalid) onInvalid?.(row.id, invalidIntegrationError(row.id));
    return rules;
  }

  /** Id and name of the rule with this slug, without parsing its configuration (plain columns); null when none has it. */
  findIntegrationBySlug(slug: string): { id: string; name: string } | null {
    return (this.db.prepare('SELECT id, name FROM integrations WHERE slug = ?').get(slug) as { id: string; name: string } | undefined) ?? null;
  }

  /** Whether an integration row exists, without parsing its configuration (a corrupt row can still be deleted). */
  integrationExists(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM integrations WHERE id = ?').get(id));
  }

  /** The rule with this id, or null; throws a fixed text when its stored configuration cannot be parsed. */
  getIntegration(id: string): IntegrationRule | null {
    const r = this.db.prepare('SELECT * FROM integrations WHERE id = ?').get(id) as any;
    if (!r) return null;
    try {
      return this.mapIntegrationRow(r);
    } catch {
      throw invalidIntegrationError(id);
    }
  }

  private mapIntegrationRow(r: any): IntegrationRule {
    return {
      id: r.id,
      name: r.name,
      slug: r.slug || undefined,
      enabled: Boolean(r.enabled),
      jiraProjectKey: r.jira_project_key,
      jiraIssueType: r.jira_issue_type,
      freshTicketType: r.fresh_ticket_type,
      freshDepartmentId: r.fresh_department_id,
      freshGroupId: r.fresh_group_id,
      freshCompanyId: r.fresh_company_id ?? undefined,
      freshProductId: r.fresh_product_id ?? undefined,
      freshWorkspaceId: r.fresh_workspace_id ?? undefined,
      jiraConnectionId: r.jira_connection_id ?? null,
      freshConnectionId: r.fresh_connection_id ?? null,
      direction: r.direction,
      conflictResolution: r.conflict_resolution === 'JIRA_MASTER' ? 'JIRA_WINS' : r.conflict_resolution === 'FRESH_MASTER' ? 'FRESH_WINS' : r.conflict_resolution || 'LAST_WINS',
      syncComments: Boolean(r.sync_comments),
      syncAttachments: Boolean(r.sync_attachments),
      syncOnlyPublicAttachments: Boolean(r.sync_only_public_attachments),
      syncInternalNotes: Boolean(r.sync_internal_notes),
      syncInlineImages: Boolean(r.sync_inline_images),
      pairingCommentEnabled: r.pairing_comment_enabled !== undefined && r.pairing_comment_enabled !== null ? Boolean(r.pairing_comment_enabled) : true,
      technicalSignaturesEnabled: r.technical_signatures_enabled !== undefined && r.technical_signatures_enabled !== null ? Boolean(r.technical_signatures_enabled) : true,
      jiraUnflaggedCommentVisibility: r.jira_unflagged_comment_visibility === 'PUBLIC' ? 'PUBLIC' : 'INTERNAL',
      freshResolveFields: r.fresh_resolve_fields ? JSON.parse(r.fresh_resolve_fields) : [],
      freshBypassMandatoryOnResolve: Boolean(r.fresh_bypass_mandatory_on_resolve),
      jiraTransitionFields: r.jira_transition_fields ? JSON.parse(r.jira_transition_fields) : [],
      jiraTransitionPaths: r.jira_transition_paths ? JSON.parse(r.jira_transition_paths) : [],
      freshClosedStatuses: r.fresh_closed_statuses ? JSON.parse(r.fresh_closed_statuses) : [],
      onRemoteDelete: r.on_remote_delete ?? undefined,
      remoteDeleteClose: r.remote_delete_close ? JSON.parse(r.remote_delete_close) : undefined,
      onCommentDelete: r.on_comment_delete ?? undefined,
      titleTemplates: r.title_templates ? JSON.parse(r.title_templates) : undefined,
      commentHeaderTemplates: r.comment_header_templates ? JSON.parse(r.comment_header_templates) : undefined,
      labelTagFilter: r.label_tag_filter ? JSON.parse(r.label_tag_filter) : undefined,
      jiraCustomFieldForTicketId: r.jira_custom_field_for_ticket_id || undefined,
      freshCustomFieldForIssueKey: r.fresh_custom_field_for_issue_key || undefined,
      statusMappings: r.status_mappings ? JSON.parse(r.status_mappings) : [],
      priorityMappings: r.priority_mappings ? JSON.parse(r.priority_mappings) : [],
      userSync: r.user_sync ? JSON.parse(r.user_sync) : { autoMapByEmail: true, userMappings: [] },
      issueLinking: r.issue_linking ? JSON.parse(r.issue_linking) : { syncRemoteLinks: true },
      subtaskSync: r.subtask_sync ? JSON.parse(r.subtask_sync) : { enabled: false },
      fieldMappings: r.field_mappings ? JSON.parse(r.field_mappings) : [],
      filterJiraJql: r.filter_jira_jql,
      triggerFilters: r.trigger_filters ? JSON.parse(r.trigger_filters) : undefined,
      workingOnWeekends: r.working_on_weekends !== undefined && r.working_on_weekends !== null ? Boolean(r.working_on_weekends) : true,
      workingHoursFrom: r.working_hours_from || undefined,
      workingHoursTo: r.working_hours_to || undefined,
      scheduleTimezone: r.schedule_timezone || undefined,
      workingDays: r.working_days ? JSON.parse(r.working_days) : undefined,
      holidayDates: r.holiday_dates ? JSON.parse(r.holiday_dates) : undefined,
      resyncChecks: Boolean(r.resync_checks),
      pollingIntervalSeconds: r.polling_interval_seconds ?? 120,
      linkedSweep: { ...DEFAULT_LINKED_SWEEP, ...(r.linked_sweep ? JSON.parse(r.linked_sweep) : {}) },
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  /**
   * Creates or updates an integration. Assigning connections to an integration that still has links from before
   * connections existed stamps those links, their sub-tasks and creation intents with the connection ids.
   * Throws LegacyLinkConflictError (nothing saved) when a stamped link would collide with an existing one.
   * Moving the rule away from a stored Jira or Freshworks connection deletes that provider's ignored records, the
   * waiting and failed jobs of records on that side and the checkpoint of the direction that discovers them
   * (`dropWorkOfMovedConnections`); a first assignment keeps jobs and checkpoints.
   * In the same transaction it records a revision of the stored rule (`revision.actor`, `system` by default), unless the
   * stored configuration equals the latest revision's; returns the recorded revision, or null when none was recorded.
   */
  saveIntegration(rule: IntegrationRule, revision?: RevisionContext): RecordedRevision | null {
    return this.db.transaction(() => {
      const existed = this.integrationExists(rule.id);
      this.dropIgnoredRecordsOfMovedConnections(rule);
      this.dropWorkOfMovedConnections(rule);
      this.dropWaitingDeletionPolicies(rule);
      this.upsertIntegration(rule);
      this.backfillLegacyConnectionIds(rule);
      return this.recordRevision(rule.id, revision?.kind ?? (existed ? 'UPDATE' : 'CREATE'), revision ?? { actor: 'system' });
    })();
  }

  /**
   * When a rule goes back to only marking pairs, the deletion policies that still wait are cancelled: left PENDING, they
   * would act on old deletions, without a new delay, once a policy is chosen again. A rule that is only switched off keeps them.
   */
  private dropWaitingDeletionPolicies(rule: IntegrationRule): void {
    if (rule.onRemoteDelete && rule.onRemoteDelete !== 'MARK_MISSING') return;
    if (!this.db.prepare('SELECT 1 FROM integrations WHERE id = ? AND on_remote_delete IS NOT NULL').get(rule.id)) return;
    this.db.prepare(`UPDATE sync_links SET metadata = json_remove(metadata, '$.missingRemote.policy', '$.missingRemote.notBefore')
      WHERE integration_id = ? AND (${FLAGGED_LINK_SQL})
        AND CASE WHEN json_valid(metadata) THEN metadata ->> '$.missingRemote.policy' END IN ('PENDING', 'FOUND')`).run(rule.id);
  }

  /** The rule as a revision stores it. */
  private snapshotOf(rule: IntegrationRule): RuleSnapshot {
    const { createdAt: _created, updatedAt: _updated, ...snapshot } = rule;
    return snapshot;
  }

  /** The stored rule as a snapshot, read after the write; null when the row cannot be read. */
  private storedSnapshot(integrationId: string): RuleSnapshot | null {
    try {
      const rule = this.getIntegration(integrationId);
      return rule ? this.snapshotOf(rule) : null;
    } catch { return null; }
  }

  private insertRevision(integrationId: string, version: number, kind: RevisionKind, snapshot: RuleSnapshot | null,
    context: { actor: string; note?: string | null; restoredVersion?: number }, summary: string): void {
    this.db.prepare(`INSERT INTO integration_revisions (id, integration_id, version, kind, snapshot_json, actor, summary, note, restored_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), integrationId, version, kind, snapshot ? JSON.stringify(snapshot) : null,
      context.actor, summary, context.note?.trim() || null, kind === 'ROLLBACK' ? context.restoredVersion ?? null : null);
  }

  /** Records a revision of the stored rule; call inside the transaction of the write. Null when nothing changed. */
  private recordRevision(integrationId: string, kind: RevisionKind, context: RevisionContext): RecordedRevision | null {
    const snapshot = this.storedSnapshot(integrationId);
    const latest = this.db.prepare('SELECT * FROM integration_revisions WHERE integration_id = ? ORDER BY version DESC LIMIT 1')
      .get(integrationId) as any;
    const previous = latest ? revisionFromRow(latest) : null;
    const changes = previous?.snapshot && snapshot ? diffRuleSnapshots(previous.snapshot, snapshot) : null;
    // A save that changes nothing (the dashboard re-saving a rule as it is) adds no history; a re-created rule always does.
    if (changes && changes.length === 0 && previous!.kind !== 'DELETE') return null;
    const version = (previous?.version ?? 0) + 1;
    this.insertRevision(integrationId, version, kind, snapshot, context, revisionSummary(kind, changes, context.restoredVersion));
    return { version, kind, changes: changes ?? [] };
  }

  /**
   * `ignored_records` name records of the rule's current connections. When the rule's Jira or Freshworks connection
   * changes, that provider's rows are deleted, so a record with the same key or id on the new connection is not skipped.
   * The other provider's rows stay ignored, but their `counterpart` (display only) names a record of the old
   * connection, so it is cleared: the dashboard would otherwise offer to link that key or id on the new connection.
   */
  private dropIgnoredRecordsOfMovedConnections(rule: IntegrationRule): void {
    const before = this.db.prepare('SELECT jira_connection_id, fresh_connection_id FROM integrations WHERE id = ?').get(rule.id) as
      { jira_connection_id: string | null; fresh_connection_id: string | null } | undefined;
    if (!before) return;
    const drop = this.db.prepare('DELETE FROM ignored_records WHERE integration_id = ? AND provider = ?');
    const forgetCounterpart = this.db.prepare('UPDATE ignored_records SET counterpart = NULL WHERE integration_id = ? AND provider = ?');
    if ((before.jira_connection_id || null) !== (rule.jiraConnectionId || null)) {
      drop.run(rule.id, 'JIRA');
      forgetCounterpart.run(rule.id, 'FRESH');
    }
    if ((before.fresh_connection_id || null) !== (rule.freshConnectionId || null)) {
      drop.run(rule.id, 'FRESH');
      forgetCounterpart.run(rule.id, 'JIRA');
    }
  }

  /**
   * Jobs and checkpoints name records of the connection they were discovered on, while the worker resolves the rule's
   * current connections, so after a move a waiting job would sync the record with the same key or id on the new
   * connection (JFSHD-147). When the rule moves away from a stored connection (also to none; a first assignment is no
   * move), its PENDING and FAILED POLL_SYNC and MANUAL_SYNC jobs whose source record is on that side are deleted, and
   * so is the `polling_state` row of the direction that discovers that side: the next scan seeds it like a first
   * activation. PROCESSING jobs are left (the API refuses a connection change while one runs), and so are RESYNC_LINK
   * jobs (they name a link, and a rule with links cannot move). The poller drops a page read from the old connection (`isActive`).
   */
  private dropWorkOfMovedConnections(rule: IntegrationRule): void {
    const before = this.db.prepare('SELECT jira_connection_id, fresh_connection_id FROM integrations WHERE id = ?').get(rule.id) as
      { jira_connection_id: string | null; fresh_connection_id: string | null } | undefined;
    if (!before) return;
    const sides = [
      { stored: before.jira_connection_id, next: rule.jiraConnectionId, record: '$.jiraKey', direction: 'JIRA_TO_FRESH' },
      { stored: before.fresh_connection_id, next: rule.freshConnectionId, record: '$.freshTicketId', direction: 'FRESH_TO_JIRA' }
    ];
    for (const side of sides) {
      if (!side.stored || side.stored === (side.next || null)) continue;
      this.db.prepare(`DELETE FROM queue_jobs WHERE status IN ('PENDING', 'FAILED') AND type IN ('POLL_SYNC', 'MANUAL_SYNC')
        AND json_extract(${JOB_PAYLOAD_SQL}, '$.integrationId') = ? AND json_extract(${JOB_PAYLOAD_SQL}, '${side.record}') IS NOT NULL`).run(rule.id);
      this.db.prepare('DELETE FROM polling_state WHERE integration_id = ? AND direction = ?').run(rule.id, side.direction);
    }
  }

  private backfillLegacyConnectionIds(rule: IntegrationRule): void {
    if (!rule.jiraConnectionId && !rule.freshConnectionId) return;
    try {
      // The + and unlikely() make SQLite look for these links and sub-tasks by their connection, also when the statistics of an ANALYZE
      // say that all of them have the same one. Otherwise each save reads all links of the rule, or of all rules, to find none.
      if (rule.jiraConnectionId) {
        this.db.prepare("UPDATE sync_links SET jira_connection_id = ? WHERE +integration_id = ? AND unlikely(jira_connection_id = '')").run(rule.jiraConnectionId, rule.id);
        this.db.prepare(`UPDATE synced_tasks SET jira_connection_id = ? WHERE unlikely(jira_connection_id = '')
          AND +sync_link_id IN (SELECT id FROM sync_links WHERE integration_id = ?)`).run(rule.jiraConnectionId, rule.id);
        this.db.prepare("UPDATE creation_intents SET source_connection_id = ? WHERE integration_id = ? AND direction = 'JIRA_TO_FRESH' AND source_connection_id = ''").run(rule.jiraConnectionId, rule.id);
      }
      if (rule.freshConnectionId) {
        this.db.prepare("UPDATE sync_links SET fresh_connection_id = ? WHERE +integration_id = ? AND unlikely(fresh_connection_id = '')").run(rule.freshConnectionId, rule.id);
        this.db.prepare("UPDATE creation_intents SET source_connection_id = ? WHERE integration_id = ? AND direction = 'FRESH_TO_JIRA' AND source_connection_id = ''").run(rule.freshConnectionId, rule.id);
      }
    } catch (error: any) {
      if (typeof error?.code === 'string' && error.code.startsWith('SQLITE_CONSTRAINT')) throw new LegacyLinkConflictError();
      throw error;
    }
  }

  /** Whether any link exists for the integration; its connections are then fixed. */
  integrationHasLinks(integrationId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM sync_links WHERE integration_id = ? LIMIT 1').get(integrationId));
  }

  /**
   * Whether the integration has a creation intent that has not been rejected. Resolved-but-unlinked and
   * unresolved intents are both keyed by the current source connection, so its connections must stay fixed.
   */
  integrationHasOpenCreationIntents(integrationId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM creation_intents WHERE integration_id = ? AND rejected = 0 LIMIT 1').get(integrationId));
  }

  /**
   * Whether a queue job of the integration is PROCESSING or one of its migration tasks is RUNNING, PAUSING or CANCELLING
   * (the provider operation in flight of a paused or cancelled task still runs until the task writes its next status).
   */
  integrationIsBusy(integrationId: string): boolean {
    const owned = `json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.integrationId') = ?`;
    return Boolean(this.db.prepare(`SELECT 1 FROM queue_jobs WHERE status = 'PROCESSING' AND ${owned} LIMIT 1`).get(integrationId)
      || this.db.prepare(`SELECT 1 FROM migration_tasks WHERE integration_id = ? AND status IN ${ACTIVE_MIGRATION_SQL} LIMIT 1`).get(integrationId));
  }

  private upsertIntegration(rule: IntegrationRule): void {
    this.db.prepare(`
      INSERT INTO integrations (
        id, name, enabled, jira_project_key, jira_issue_type,
        fresh_ticket_type, fresh_department_id, fresh_group_id, fresh_company_id, fresh_product_id, fresh_workspace_id, direction,
        conflict_resolution, sync_comments, sync_attachments, sync_only_public_attachments,
        sync_internal_notes, sync_inline_images, pairing_comment_enabled, technical_signatures_enabled, jira_unflagged_comment_visibility, trigger_filters,
        jira_custom_field_for_ticket_id, fresh_custom_field_for_issue_key,
        status_mappings, priority_mappings, user_sync, issue_linking, subtask_sync,
        field_mappings, filter_jira_jql,
        working_on_weekends, working_hours_from, working_hours_to, schedule_timezone, working_days, holiday_dates,
        resync_checks, polling_interval_seconds, linked_sweep,
        fresh_resolve_fields, fresh_bypass_mandatory_on_resolve, jira_transition_fields, jira_transition_paths, fresh_closed_statuses,
        on_remote_delete, remote_delete_close, on_comment_delete, title_templates, comment_header_templates, label_tag_filter,
        jira_connection_id, fresh_connection_id, slug, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        enabled = excluded.enabled,
        jira_project_key = excluded.jira_project_key,
        jira_issue_type = excluded.jira_issue_type,
        fresh_ticket_type = excluded.fresh_ticket_type,
        fresh_department_id = excluded.fresh_department_id,
        fresh_group_id = excluded.fresh_group_id,
        fresh_company_id = excluded.fresh_company_id,
        fresh_product_id = excluded.fresh_product_id,
        fresh_workspace_id = excluded.fresh_workspace_id,
        direction = excluded.direction,
        conflict_resolution = excluded.conflict_resolution,
        sync_comments = excluded.sync_comments,
        sync_attachments = excluded.sync_attachments,
        sync_only_public_attachments = excluded.sync_only_public_attachments,
        sync_internal_notes = excluded.sync_internal_notes,
        sync_inline_images = excluded.sync_inline_images,
        pairing_comment_enabled = excluded.pairing_comment_enabled,
        technical_signatures_enabled = excluded.technical_signatures_enabled,
        jira_unflagged_comment_visibility = excluded.jira_unflagged_comment_visibility,
        trigger_filters = excluded.trigger_filters,
        jira_custom_field_for_ticket_id = excluded.jira_custom_field_for_ticket_id,
        fresh_custom_field_for_issue_key = excluded.fresh_custom_field_for_issue_key,
        status_mappings = excluded.status_mappings,
        priority_mappings = excluded.priority_mappings,
        user_sync = excluded.user_sync,
        issue_linking = excluded.issue_linking,
        subtask_sync = excluded.subtask_sync,
        field_mappings = excluded.field_mappings,
        filter_jira_jql = excluded.filter_jira_jql,
        working_on_weekends = excluded.working_on_weekends,
        working_hours_from = excluded.working_hours_from,
        working_hours_to = excluded.working_hours_to,
        schedule_timezone = excluded.schedule_timezone,
        working_days = excluded.working_days,
        holiday_dates = excluded.holiday_dates,
        resync_checks = excluded.resync_checks,
        polling_interval_seconds = excluded.polling_interval_seconds,
        linked_sweep = excluded.linked_sweep,
        fresh_resolve_fields = excluded.fresh_resolve_fields,
        fresh_bypass_mandatory_on_resolve = excluded.fresh_bypass_mandatory_on_resolve,
        jira_transition_fields = excluded.jira_transition_fields,
        jira_transition_paths = excluded.jira_transition_paths,
        fresh_closed_statuses = excluded.fresh_closed_statuses,
        on_remote_delete = excluded.on_remote_delete,
        remote_delete_close = excluded.remote_delete_close,
        on_comment_delete = excluded.on_comment_delete,
        title_templates = excluded.title_templates,
        comment_header_templates = excluded.comment_header_templates,
        label_tag_filter = excluded.label_tag_filter,
        jira_connection_id = excluded.jira_connection_id,
        fresh_connection_id = excluded.fresh_connection_id,
        slug = excluded.slug,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      rule.id,
      rule.name,
      rule.enabled ? 1 : 0,
      rule.jiraProjectKey,
      rule.jiraIssueType,
      rule.freshTicketType || null,
      rule.freshDepartmentId || null,
      rule.freshGroupId || null,
      rule.freshCompanyId || null,
      rule.freshProductId || null,
      rule.freshWorkspaceId || null,
      rule.direction,
      rule.conflictResolution || 'LAST_WINS',
      rule.syncComments ? 1 : 0,
      rule.syncAttachments ? 1 : 0,
      rule.syncOnlyPublicAttachments ? 1 : 0,
      rule.syncInternalNotes ? 1 : 0,
      rule.syncInlineImages ? 1 : 0,
      rule.pairingCommentEnabled !== false ? 1 : 0,
      rule.technicalSignaturesEnabled !== false ? 1 : 0,
      rule.jiraUnflaggedCommentVisibility === 'PUBLIC' ? 'PUBLIC' : 'INTERNAL',
      rule.triggerFilters ? JSON.stringify(rule.triggerFilters) : JSON.stringify({ jiraFilters: [], freshFilters: [] }),
      rule.jiraCustomFieldForTicketId || null,
      rule.freshCustomFieldForIssueKey || null,
      JSON.stringify(rule.statusMappings || []),
      JSON.stringify(rule.priorityMappings || []),
      JSON.stringify(rule.userSync || { autoMapByEmail: true, userMappings: [] }),
      JSON.stringify(rule.issueLinking || { syncRemoteLinks: true }),
      JSON.stringify(rule.subtaskSync || { enabled: false }),
      JSON.stringify(rule.fieldMappings || []),
      rule.filterJiraJql || null,
      rule.workingOnWeekends !== false ? 1 : 0,
      rule.workingHoursFrom || null,
      rule.workingHoursTo || null,
      rule.scheduleTimezone || null,
      rule.workingDays?.length ? JSON.stringify(rule.workingDays) : null,
      rule.holidayDates?.length ? JSON.stringify(rule.holidayDates) : null,
      rule.resyncChecks ? 1 : 0,
      rule.pollingIntervalSeconds ?? 120,
      JSON.stringify({ ...DEFAULT_LINKED_SWEEP, ...rule.linkedSweep }),
      JSON.stringify(rule.freshResolveFields || []),
      rule.freshBypassMandatoryOnResolve ? 1 : 0,
      JSON.stringify(rule.jiraTransitionFields || []),
      JSON.stringify(rule.jiraTransitionPaths || []),
      JSON.stringify(rule.freshClosedStatuses || []),
      rule.onRemoteDelete || null,
      rule.remoteDeleteClose ? JSON.stringify(rule.remoteDeleteClose) : null,
      rule.onCommentDelete || null,
      rule.titleTemplates ? JSON.stringify(rule.titleTemplates) : null,
      rule.commentHeaderTemplates ? JSON.stringify(rule.commentHeaderTemplates) : null,
      rule.labelTagFilter ? JSON.stringify(rule.labelTagFilter) : null,
      rule.jiraConnectionId || null,
      rule.freshConnectionId || null,
      rule.slug || null
    );
  }

  /**
   * Delete an integration. `queue_jobs`, `creation_intents` and `side_effect_intents` have no foreign key
   * to `integrations`, so they are cleaned explicitly;
   * so are `ignored_records` (they cascade too, but not with foreign keys off); the remaining children cascade. Refuses while a job or migration for it is running. `sync_logs` are kept.
   * A deletion records a DELETE revision (`revision.actor`, `system` by default); the rule's revisions are kept.
   */
  deleteIntegration(id: string, revision?: { actor: string; note?: string | null }): { status: 'removed'; jobsRemoved: number } | { status: 'busy' } {
    return this.db.transaction(() => {
      if (this.integrationIsBusy(id)) return { status: 'busy' as const };
      // The history is kept: a DELETE revision with the stored rule (none when its row cannot be read).
      if (this.integrationExists(id)) {
        const version = (this.currentRuleVersion(id) ?? 0) + 1;
        this.insertRevision(id, version, 'DELETE', this.storedSnapshot(id), revision ?? { actor: 'system' }, revisionSummary('DELETE', null));
      }
      // The jobs countWorkByIntegration counts.
      const jobs = this.db.prepare("DELETE FROM queue_jobs WHERE status IN ('PENDING', 'FAILED') AND integration_id = ?").run(id);
      this.db.prepare('DELETE FROM creation_intents WHERE integration_id = ?').run(id);
      this.db.prepare('DELETE FROM side_effect_intents WHERE integration_id = ?').run(id);
      this.db.prepare('DELETE FROM ignored_records WHERE integration_id = ?').run(id);
      this.db.prepare('DELETE FROM integrations WHERE id = ?').run(id);
      return { status: 'removed' as const, jobsRemoved: jobs.changes };
    })();
  }

  // --- Rule organization (JFSHD-179) ---
  // Folders and tags of the Sync rules page. Stored in rule_folders and the integrations columns folder_id and org_tags,
  // which mapIntegrationRow and upsertIntegration never touch: a rule save keeps them, a revision never holds them and the
  // sync never reads them. Writes here never change the rule's configuration, updated_at, revisions, jobs or checkpoints.

  /** Every folder, ordered by name without regard to case. */
  listRuleFolders(): RuleFolder[] {
    return (this.db.prepare('SELECT * FROM rule_folders ORDER BY name_key, id').all() as any[]).map(ruleFolderFromRow);
  }

  getRuleFolder(id: string): RuleFolder | null {
    const row = this.db.prepare('SELECT * FROM rule_folders WHERE id = ?').get(id);
    return row ? ruleFolderFromRow(row) : null;
  }

  /** The folder with this name, compared without regard to case; null when none has it. */
  findRuleFolderByName(name: string): RuleFolder | null {
    const row = this.db.prepare('SELECT * FROM rule_folders WHERE name_key = ?').get(folderNameKey(name));
    return row ? ruleFolderFromRow(row) : null;
  }

  /** Creates an empty folder with a normalized name; throws RuleFolderNameTakenError when another folder has the name. */
  createRuleFolder(name: string): RuleFolder {
    const taken = this.findRuleFolderByName(name);
    if (taken) throw new RuleFolderNameTakenError(taken.name);
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO rule_folders (id, name, name_key) VALUES (?, ?, ?)').run(id, name, folderNameKey(name));
    return this.getRuleFolder(id)!;
  }

  /** The folder with this name, created when none has it (apply and import name folders). */
  ensureRuleFolder(name: string): RuleFolder {
    return this.findRuleFolderByName(name) ?? this.createRuleFolder(name);
  }

  /**
   * Renames a folder (its rules stay in it); null when it does not exist. A change of letter case only is a rename;
   * throws RuleFolderNameTakenError when another folder has the name.
   */
  renameRuleFolder(id: string, name: string): RuleFolder | null {
    const taken = this.findRuleFolderByName(name);
    if (taken && taken.id !== id) throw new RuleFolderNameTakenError(taken.name);
    const changes = this.db.prepare('UPDATE rule_folders SET name = ?, name_key = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(name, folderNameKey(name), id).changes;
    return changes ? this.getRuleFolder(id) : null;
  }

  /** Deletes a folder and moves its rules to No folder, in one transaction; null when it does not exist. */
  deleteRuleFolder(id: string): { rulesMoved: number } | null {
    return this.db.transaction(() => {
      if (!this.getRuleFolder(id)) return null;
      const rulesMoved = this.db.prepare('UPDATE integrations SET folder_id = NULL WHERE folder_id = ?').run(id).changes;
      this.db.prepare('DELETE FROM rule_folders WHERE id = ?').run(id);
      return { rulesMoved };
    })();
  }

  /** Folder and tags of every integration row (unreadable ones included), by rule id. Plain columns: nothing is parsed but the tags. */
  listRuleOrganization(): Map<string, RuleOrganization> {
    const rows = this.db.prepare(`SELECT i.id, f.id AS folder_id, i.org_tags FROM integrations i
      LEFT JOIN rule_folders f ON f.id = i.folder_id`).all() as any[];
    return new Map(rows.map(row => [row.id, ruleOrganizationFromRow(row)]));
  }

  /** Folder and tags of one integration row (also an unreadable one); null when the row does not exist. */
  getRuleOrganization(integrationId: string): RuleOrganization | null {
    const row = this.db.prepare(`SELECT i.id, f.id AS folder_id, i.org_tags FROM integrations i
      LEFT JOIN rule_folders f ON f.id = i.folder_id WHERE i.id = ?`).get(integrationId);
    return row ? ruleOrganizationFromRow(row) : null;
  }

  /**
   * Sets a rule's folder and tags (normalized by the caller); false when the integration row does not exist. Throws
   * RuleFolderNotFoundError when `folderId` names no folder. Only these two columns change: never updated_at.
   */
  setRuleOrganization(integrationId: string, organization: RuleOrganization): boolean {
    return this.db.transaction(() => {
      if (organization.folderId && !this.getRuleFolder(organization.folderId)) throw new RuleFolderNotFoundError();
      return this.db.prepare('UPDATE integrations SET folder_id = ?, org_tags = ? WHERE id = ?')
        .run(organization.folderId, organization.tags.length ? JSON.stringify(organization.tags) : null, integrationId).changes > 0;
    })();
  }

  // --- Rule revisions ---
  /** Revisions of a rule, newest first, at most `limit`, older than version `before` when given. Kept after the rule is deleted. */
  listIntegrationRevisions(integrationId: string, options: { limit: number; before?: number }): IntegrationRevisionRecord[] {
    return (this.db.prepare(`SELECT * FROM integration_revisions WHERE integration_id = ? AND version < ? ORDER BY version DESC LIMIT ?`)
      .all(integrationId, options.before ?? Number.MAX_SAFE_INTEGER, options.limit) as any[]).map(revisionFromRow);
  }

  /** One revision of a rule, or null. */
  getIntegrationRevision(integrationId: string, version: number): IntegrationRevisionRecord | null {
    const row = this.db.prepare('SELECT * FROM integration_revisions WHERE integration_id = ? AND version = ?').get(integrationId, version);
    return row ? revisionFromRow(row) : null;
  }

  /** The newest snapshot of a rule older than `version` that can be read; null when there is none. */
  previousRevisionSnapshot(integrationId: string, version: number): RuleSnapshot | null {
    const rows = this.db.prepare(`SELECT snapshot_json FROM integration_revisions
      WHERE integration_id = ? AND version < ? AND snapshot_json IS NOT NULL ORDER BY version DESC`).iterate(integrationId, version) as Iterable<{ snapshot_json: string }>;
    for (const row of rows) {
      const snapshot = parseSnapshot(row.snapshot_json);
      if (snapshot) return snapshot;
    }
    return null;
  }

  /** The latest revision number of a rule, or null when it has none. */
  currentRuleVersion(integrationId: string): number | null {
    return (this.db.prepare('SELECT MAX(version) AS version FROM integration_revisions WHERE integration_id = ?').get(integrationId) as { version: number | null }).version;
  }

  /** The latest revision number of every rule that has one. */
  currentRuleVersions(): Map<string, number> {
    const rows = this.db.prepare('SELECT integration_id, MAX(version) AS version FROM integration_revisions GROUP BY integration_id').all() as Array<{ integration_id: string; version: number }>;
    return new Map(rows.map(row => [row.integration_id, row.version]));
  }

  // --- Metadata checks ---
  /** What a metadata check of the rule made now would be made for; null when the rule does not exist. */
  metadataBasis(integrationId: string): string | null {
    const row = this.db.prepare(`SELECT ${METADATA_BASIS_SQL} AS basis FROM integrations i WHERE i.id = ?`).get(integrationId) as { basis: string } | undefined;
    return row?.basis ?? null;
  }

  /** The stored metadata checks by rule id; one whose stored result cannot be parsed is left out, so the rule is checked again. */
  listMetadataChecks(): Map<string, StoredMetadataCheck> {
    const rows = this.db.prepare(`SELECT c.integration_id, c.basis, c.result, c.next_check_at, ${METADATA_BASIS_SQL} AS current_basis
      FROM rule_metadata_checks c JOIN integrations i ON i.id = c.integration_id`).all() as Array<Record<string, string>>;
    return new Map(rows.flatMap((row): Array<[string, StoredMetadataCheck]> => {
      try {
        return [[row.integration_id, { check: JSON.parse(row.result), current: row.basis === row.current_basis, nextCheckAt: row.next_check_at }]];
      } catch {
        return [];
      }
    }));
  }

  /** Stores the result of a metadata check, unless the rule is gone or it or a connection changed since `basis` was read. */
  saveMetadataCheck(integrationId: string, basis: string, check: MetadataCheck, nextCheckAt: string): boolean {
    return this.db.transaction(() => {
      if (this.metadataBasis(integrationId) !== basis) return false;
      this.db.prepare(`INSERT INTO rule_metadata_checks (integration_id, basis, result, next_check_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(integration_id) DO UPDATE SET basis = excluded.basis, result = excluded.result, next_check_at = excluded.next_check_at`)
        .run(integrationId, basis, JSON.stringify(check), nextCheckAt);
      return true;
    }).immediate();
  }

  // --- Admin audit ---
  /** Writes one administrative audit entry. The caller passes an allowlisted, secret-free summary only. */
  addAdminAudit(entry: NewAdminAuditEntry): void {
    this.db.prepare(`INSERT INTO admin_audit_logs (id, actor, auth_mode, action, resource_type, resource_id, diff_summary, outcome, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), entry.actor, entry.authMode, entry.action, entry.resourceType ?? null,
      entry.resourceId ?? null, entry.summary ? JSON.stringify(entry.summary) : null, entry.outcome, entry.ipAddress ?? null);
  }

  /**
   * Admin audit entries newest first, keyset-paged by rowid: `cursor` is the `nextCursor` of the previous page (entries
   * below it). `nextCursor` is null when there are no more.
   */
  searchAdminAudit(options: { limit: number; cursor?: number } & AdminAuditFilters): { entries: AdminAuditEntry[]; nextCursor: number | null } {
    const clauses = ['rowid < ?'];
    const params: Array<string | number> = [options.cursor ?? Number.MAX_SAFE_INTEGER];
    const equal: Array<[keyof AdminAuditFilters, string]> = [['action', 'action'], ['resourceType', 'resource_type'], ['resourceId', 'resource_id'], ['actor', 'actor']];
    for (const [key, column] of equal) {
      if (options[key] !== undefined) { clauses.push(`${column} = ?`); params.push(options[key]!); }
    }
    if (options.from !== undefined) { clauses.push('created_at >= ?'); params.push(options.from); }
    if (options.to !== undefined) { clauses.push('created_at < ?'); params.push(options.to); }
    const rows = this.db.prepare(`SELECT rowid AS seq, * FROM admin_audit_logs WHERE ${clauses.join(' AND ')} ORDER BY rowid DESC LIMIT ?`)
      .all(...params, options.limit + 1) as any[];
    const page = rows.slice(0, options.limit);
    return { entries: page.map(adminAuditFromRow), nextCursor: rows.length > options.limit ? page[page.length - 1].seq : null };
  }

  // --- Sync Links ---
  private creationIntentFromRow(row: any) {
    return {
      direction: row.direction as CreationDirection,
      sourceConnectionId: row.source_connection_id as string,
      sourceId: row.source_id as string,
      integrationId: row.integration_id as string,
      marker: row.marker as string,
      createdAt: `${row.created_at.replace(' ', 'T')}Z`,
      rejected: Boolean(row.rejected),
      remoteResult: row.remote_result ? JSON.parse(row.remote_result) : undefined,
      sourceSnapshot: row.source_snapshot ? JSON.parse(row.source_snapshot) : undefined
    };
  }

  /** The creation intent of a source record; `sourceConnectionId` is the connection the source record lives in. */
  getCreationIntent(direction: CreationDirection, sourceId: string, sourceConnectionId: string): ReturnType<AppDatabase['creationIntentFromRow']> | null {
    const row = this.db.prepare('SELECT * FROM creation_intents WHERE direction = ? AND source_connection_id = ? AND source_id = ?').get(direction, sourceConnectionId, sourceId) as any;
    return row ? this.creationIntentFromRow(row) : null;
  }

  listCreationIntents(integrationId?: string) {
    const rows = (integrationId
      ? this.db.prepare('SELECT * FROM creation_intents WHERE integration_id = ? ORDER BY created_at DESC').all(integrationId)
      : this.db.prepare('SELECT * FROM creation_intents ORDER BY created_at DESC').all()) as any[];
    return rows.map(row => this.creationIntentFromRow(row));
  }

  /** Unresolved, not rejected creation intents, oldest first. Never reads the remote result or the source snapshot. */
  listOpenCreationIntents(): Array<{ direction: CreationDirection; sourceConnectionId: string; sourceId: string; integrationId: string; marker: string; createdAt: string }> {
    const rows = this.db.prepare(`SELECT direction, source_connection_id, source_id, integration_id, marker, created_at FROM creation_intents
      WHERE remote_result IS NULL AND rejected = 0 ORDER BY created_at, rowid`).all() as any[];
    return rows.map(row => ({ direction: row.direction, sourceConnectionId: row.source_connection_id, sourceId: row.source_id,
      integrationId: row.integration_id, marker: row.marker, createdAt: `${row.created_at.replace(' ', 'T')}Z` }));
  }

  getCreationIntentByMarker(marker: string) {
    const row = this.db.prepare('SELECT * FROM creation_intents WHERE marker = ?').get(marker) as any;
    return row ? this.creationIntentFromRow(row) : null;
  }

  /** The connection a creation's source record lives in: the Jira one for JIRA_TO_FRESH, else the Freshworks one. */
  private sourceConnectionIdOf(direction: CreationDirection, integrationId: string): string {
    const row = this.db.prepare('SELECT jira_connection_id, fresh_connection_id FROM integrations WHERE id = ?').get(integrationId) as
      { jira_connection_id: string | null; fresh_connection_id: string | null } | undefined;
    return (direction === 'JIRA_TO_FRESH' ? row?.jira_connection_id : row?.fresh_connection_id) ?? '';
  }

  /** Records the decision to create; `sourceConnectionId` is the connection the source record lives in (Jira for JIRA_TO_FRESH, else Freshworks), as resolved by the caller. */
  beginCreationIntent(direction: CreationDirection, sourceId: string, integrationId: string, sourceConnectionId: string) {
    this.db.prepare('INSERT OR IGNORE INTO creation_intents (direction, source_connection_id, source_id, integration_id, marker) VALUES (?, ?, ?, ?, ?)')
      .run(direction, sourceConnectionId, sourceId, integrationId, `syncintent${crypto.randomUUID().replace(/-/g, '')}`);
    return this.getCreationIntent(direction, sourceId, sourceConnectionId)!;
  }

  setCreationIntentSnapshot(direction: CreationDirection, sourceId: string, sourceConnectionId: string, snapshot: unknown): void {
    this.db.prepare('UPDATE creation_intents SET source_snapshot = ? WHERE direction = ? AND source_connection_id = ? AND source_id = ?')
      .run(snapshot === undefined ? null : JSON.stringify(snapshot), direction, sourceConnectionId, sourceId);
  }

  setCreationIntentResult(direction: CreationDirection, sourceId: string, result: unknown, sourceConnectionId: string): void {
    const updated = this.db.prepare('UPDATE creation_intents SET remote_result = ?, rejected = 0 WHERE direction = ? AND source_connection_id = ? AND source_id = ? AND remote_result IS NULL')
      .run(JSON.stringify(result), direction, sourceConnectionId, sourceId);
    if (updated.changes !== 1) throw new Error(`Creation intent missing or already resolved: ${direction} ${sourceId}`);
  }

  /**
   * Reopens an intent that `setCreationIntentResult` resolved with `result` (link reconcile, when the link then failed):
   * only while it still holds exactly that result and is not rejected; otherwise nothing changes.
   */
  clearCreationIntentResult(direction: CreationDirection, sourceId: string, sourceConnectionId: string, result: unknown): void {
    this.db.prepare(`UPDATE creation_intents SET remote_result = NULL WHERE direction = ? AND source_connection_id = ? AND source_id = ?
      AND remote_result = ? AND rejected = 0`).run(direction, sourceConnectionId, sourceId, JSON.stringify(result));
  }

  /**
   * Marks an unresolved intent rejected, or reopens it for a new creation attempt. Reopening restarts `created_at`,
   * so the Inbox in-flight window and the Freshworks marker scan start from the new attempt.
   */
  setCreationIntentRejected(direction: CreationDirection, sourceId: string, rejected: boolean, sourceConnectionId: string): void {
    const changed = this.db.prepare(`UPDATE creation_intents SET rejected = ?${rejected ? '' : ', created_at = CURRENT_TIMESTAMP'}
      WHERE direction = ? AND source_connection_id = ? AND source_id = ? AND remote_result IS NULL`)
      .run(rejected ? 1 : 0, direction, sourceConnectionId, sourceId);
    if (changed.changes !== 1) throw new Error(`Creation intent missing or already resolved: ${direction} ${sourceId}`);
  }

  /**
   * An operator's reject of an uncertain creation (JFSHD-116), atomically: refuses while a job of the source record
   * is PROCESSING, rejects the intent only while it is still the unresolved, not rejected attempt with `marker` and
   * `createdAt` (ISO, as `getCreationIntent` returns it; a reopened attempt restarts it), deletes
   * the FAILED jobs of the source record (they belonged to the intent; PENDING ones stay), queues the source record
   * when `queue` is set and writes a `RECONCILE` log entry.
   */
  rejectCreationIntent(integrationId: string, direction: CreationDirection, sourceId: string, sourceConnectionId: string, marker: string, createdAt: string,
    options: { queue: boolean; markerSearch: 'none-found' | 'skipped'; actor?: string }):
    { status: 'rejected'; failedJobsRemoved: number } | { status: 'processing' } | { status: 'changed' } {
    return this.db.transaction(() => {
      const matches = this.recordJobMatcher();
      // Only the source side: null never matches, so jobs of the other side or of a link are not touched.
      const args = { jiraKey: direction === 'JIRA_TO_FRESH' ? sourceId : null, freshId: direction === 'FRESH_TO_JIRA' ? sourceId : null,
        linkId: null, integrationId };
      if (this.db.prepare(`SELECT 1 FROM queue_jobs WHERE status = 'PROCESSING' AND ${matches} LIMIT 1`).get(args)) {
        return { status: 'processing' as const };
      }
      const rejected = this.db.prepare(`UPDATE creation_intents SET rejected = 1 WHERE direction = ? AND source_connection_id = ?
        AND source_id = ? AND marker = ? AND replace(created_at, ' ', 'T') || 'Z' = ? AND remote_result IS NULL AND rejected = 0`)
        .run(direction, sourceConnectionId, sourceId, marker, createdAt);
      if (rejected.changes !== 1) return { status: 'changed' as const };
      const failedJobsRemoved = this.db.prepare(`DELETE FROM queue_jobs WHERE status = 'FAILED' AND ${matches}`).run(args).changes;
      if (options.queue) this.enqueuePollingEntities(integrationId, direction, [direction === 'JIRA_TO_FRESH' ? sourceId : Number(sourceId)], { priority: QUEUE_PRIORITY.MANUAL });
      const record = direction === 'JIRA_TO_FRESH' ? `Jira ${sourceId}` : `Freshworks #${sourceId}`;
      this.addLog({
        id: crypto.randomUUID(), integrationId, triggerSource: 'MANUAL', action: 'RECONCILE', status: 'SUCCESS',
        jiraKey: direction === 'JIRA_TO_FRESH' ? sourceId : undefined, freshId: direction === 'FRESH_TO_JIRA' ? Number(sourceId) : undefined,
        message: `Rejected uncertain creation of ${record} (marker ${marker}): ${options.markerSearch === 'none-found'
          ? 'marker search found nothing' : 'operator searched manually'}; ${options.queue
          ? 'the next sync creates it again' : 'nothing was queued because the rule is disabled or does not sync this direction'}`,
        payload: { direction, sourceId, marker, markerSearch: options.markerSearch, failedJobsRemoved, queued: options.queue, actor: options.actor }
      });
      return { status: 'rejected' as const, failedJobsRemoved };
    })();
  }

  private syncLinkFromRow(row: any): SyncLink {
    return {
      id: row.id,
      integrationId: row.integration_id,
      jiraConnectionId: row.jira_connection_id,
      freshConnectionId: row.fresh_connection_id,
      jiraIssueId: row.jira_issue_id,
      jiraIssueKey: row.jira_issue_key,
      freshTicketId: row.fresh_ticket_id,
      jiraChecksum: row.jira_checksum,
      freshChecksum: row.fresh_checksum,
      lastSyncedAt: row.last_synced_at,
      metadata: row.metadata ? JSON.parse(row.metadata) : undefined
    };
  }

  /** The link of a Jira issue, identified by the Jira connection it lives in and its key. */
  getSyncLinkByJiraKey(jiraConnectionId: string, jiraKey: string): SyncLink | null {
    const row = this.db.prepare('SELECT * FROM sync_links WHERE jira_connection_id = ? AND jira_issue_key = ?').get(jiraConnectionId, jiraKey) as any;
    return row ? this.syncLinkFromRow(row) : null;
  }

  /**
   * Follows a Jira issue that was moved: its id is stable while its key changes.
   * Returns the previous key when a link was re-keyed, otherwise null.
   */
  rekeyMovedJiraIssue(jiraConnectionId: string, jiraIssueId: string, jiraKey: string): string | null {
    const row = this.db.prepare('SELECT id, jira_issue_key FROM sync_links WHERE jira_connection_id = ? AND jira_issue_id = ? AND jira_issue_key <> ?')
      .get(jiraConnectionId, jiraIssueId, jiraKey) as { id: string; jira_issue_key: string } | undefined;
    if (!row) return null;
    this.db.prepare('UPDATE sync_links SET jira_issue_key = ? WHERE id = ?').run(jiraKey, row.id);
    return row.jira_issue_key;
  }

  /**
   * Sets or clears the "remote record not found" mark without touching the rest of the link. A cleared mark takes the
   * reservation of its deletion note along: the note names that mark, so nothing would ever complete it.
   */
  setSyncLinkMissingRemote(linkId: string, missing: MissingRemote | null): void {
    const row = this.db.prepare('SELECT metadata FROM sync_links WHERE id = ?').get(linkId) as { metadata: string | null } | undefined;
    if (!row) return;
    const metadata = { ...(row.metadata ? JSON.parse(row.metadata) : {}), missingRemote: missing ?? undefined };
    this.db.prepare('UPDATE sync_links SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), linkId);
    if (!missing) this.db.prepare('DELETE FROM side_effect_intents WHERE sync_link_id = ? AND kind = ?').run(linkId, DELETION_NOTE_EFFECT);
  }

  /**
   * Starts the deletion policy of a marked pair: it may act from `notBefore`. The time is kept in the mark, since a job of
   * the pair that is already queued or running keeps its own; a policy that is already PENDING keeps its time.
   */
  startDeletionPolicy(link: SyncLink, notBefore: Date): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE sync_links SET metadata = json_set(metadata, '$.missingRemote.policy', 'PENDING', '$.missingRemote.notBefore', ?)
        WHERE id = ? AND json_type(metadata, '$.missingRemote') = 'object' AND metadata ->> '$.missingRemote.policy' IS NOT 'PENDING'`)
        .run(notBefore.toISOString(), link.id);
      this.enqueueRemoteDeletion(link, notBefore);
    })();
  }

  /** Records what the deletion policy of a marked pair came to; nothing when the mark was cleared meanwhile. */
  setDeletionPolicyState(linkId: string, policy: 'FOUND' | 'DONE'): void {
    this.db.prepare(`UPDATE sync_links SET metadata = json_set(metadata, '$.missingRemote.policy', ?)
      WHERE id = ? AND json_type(metadata, '$.missingRemote') = 'object'`).run(policy, linkId);
  }

  /** The link of a Freshworks ticket, identified by the Freshworks connection it lives in and its id. */
  getSyncLinkByFreshId(freshConnectionId: string, freshTicketId: number): SyncLink | null {
    const row = this.db.prepare('SELECT * FROM sync_links WHERE fresh_connection_id = ? AND fresh_ticket_id = ?').get(freshConnectionId, freshTicketId) as any;
    return row ? this.syncLinkFromRow(row) : null;
  }

  /**
   * Pages through all sync links for the dashboard, newest sync first (never-synced last); with `q`, the pairs whose
   * Jira key (case-insensitive) or Freshworks ticket id equals it come before the partial matches.
   * `q` matches the Jira key as a case-insensitive substring; when it is all digits (optional leading `#`)
   * it also matches the Freshworks ticket id exactly or as a prefix. LIKE wildcards in `q` are escaped.
   * `integrationId` keeps the links of that rule only (ANDed with the search). `attention` keeps the links it returns true
   * for; it is asked only about links with unfinished work, a review or a missing record in their metadata, or a reserved delivery.
   */
  listSyncLinks(options: { q?: string; integrationId?: string; limit: number; offset: number; attention?: (link: SyncLink) => boolean }): { links: SyncLink[]; total: number } {
    const q = (options.q ?? '').trim();
    const where: string[] = [];
    const params: Array<string | number> = [];
    // An exact key or ticket id comes first, so newer pairs whose longer keys or ids contain it never push it off a page.
    const exact: string[] = [];
    const exactParams: Array<string | number> = [];
    if (q) {
      const like = (value: string) => value.replace(/[\\%_]/g, '\\$&');
      where.push(`jira_issue_key LIKE ? ESCAPE '\\'`);
      params.push(`%${like(q)}%`);
      exact.push('jira_issue_key = ? COLLATE NOCASE');
      exactParams.push(q);
      const digits = q.startsWith('#') ? q.slice(1) : q;
      if (/^\d+$/.test(digits)) {
        where.push(`CAST(fresh_ticket_id AS TEXT) LIKE ? ESCAPE '\\'`);
        params.push(`${like(digits)}%`);
        exact.push('CAST(fresh_ticket_id AS TEXT) = ?');
        exactParams.push(digits);
      }
    }
    // The search terms are alternatives; the rule narrows all of them.
    const conditions = where.length ? [`(${where.join(' OR ')})`] : [];
    if (options.integrationId) {
      conditions.unshift('integration_id = ?');
      params.unshift(options.integrationId);
    }
    const clause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const exactFirst = exact.length ? `(${exact.join(' OR ')}) DESC, ` : '';
    if (options.attention) {
      // The + before the columns with an index leaves the few candidates as the only way to the links, and a plain UNION would
      // read all links in the order of their ids to merge them. The candidates are read one by one, so the metadata of all
      // of them is never in memory at once.
      const ids = this.db.prepare(`SELECT id FROM sync_links WHERE id IN (SELECT id FROM sync_links WHERE ${FLAGGED_LINK_SQL}
        UNION ALL SELECT id FROM sync_links WHERE ${PENDING_LINK_SQL} UNION ALL SELECT sync_link_id FROM side_effect_intents)
        ${conditions.map(condition => `AND +${condition}`).join(' ')} ORDER BY ${exactFirst}+${LINK_ORDER_SQL}`).pluck().all(...params, ...exactParams) as string[];
      const byId = this.db.prepare('SELECT * FROM sync_links WHERE id = ?');
      const links: SyncLink[] = [];
      let total = 0;
      for (const id of ids) {
        const link = this.syncLinkFromRow(byId.get(id));
        if (!options.attention(link)) continue;
        if (total++ >= options.offset && links.length < options.limit) links.push(link);
      }
      return { links, total };
    }
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM sync_links ${clause}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM sync_links ${clause} ORDER BY ${exactFirst}${LINK_ORDER_SQL} LIMIT ? OFFSET ?`)
      .all(...params, ...exactParams, options.limit, options.offset) as any[];
    return { links: rows.map(row => this.syncLinkFromRow(row)), total };
  }

  /** All links of a rule at once, for tests. The server reads them with `syncLinkPages` (Project Pitfalls §58). */
  getSyncLinksByIntegration(integrationId: string): SyncLink[] {
    const rows = this.db.prepare('SELECT * FROM sync_links WHERE integration_id = ?').all(integrationId) as any[];
    return rows.map(row => this.syncLinkFromRow(row));
  }

  /**
   * All links of a rule in pages, in the order they were created: with its metadata a link takes 5 to 10 KB of memory, and
   * all links of a large rule more than the process has. A page is read when the caller asks for it, so the caller may write
   * to the links or give the event loop a turn in between, and then sees what the others changed, but no pair linked after
   * the first page: a resync would overwrite a pair that was linked without copying anything. A link whose metadata cannot be
   * parsed comes without it, because an error would stop a sweep that has queued its first pages. `strict` is for a caller
   * that writes the metadata back, and throws.
   */
  *syncLinkPages(integrationId: string, { size = 500, strict = false } = {}): Generator<SyncLink[], void> {
    const newest = this.db.prepare('SELECT MAX(rowid) FROM sync_links WHERE integration_id = ?').pluck().get(integrationId) as number | null;
    const page = this.db.prepare('SELECT rowid, * FROM sync_links WHERE integration_id = ? AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?');
    for (let last = 0; last < (newest ?? 0);) {
      const rows = page.all(integrationId, last, newest, size) as any[];
      if (!rows.length) return;
      yield rows.map(row => {
        try { return this.syncLinkFromRow(row); } catch (error) {
          if (strict) throw error;
          return this.syncLinkFromRow({ ...row, metadata: null });
        }
      });
      last = rows[rows.length - 1].rowid;
    }
  }

  /**
   * The most recently synced pairs of a rule on two connections, at most `limit`, with the number of all of them (bulk
   * preview, JFSHD-157). A draft with another connection has none: its site has other records under the same ids.
   */
  listNewestSyncLinks(integrationId: string, jiraConnectionId: string, freshConnectionId: string, limit: number): { links: SyncLink[]; total: number } {
    const where = 'integration_id = ? AND jira_connection_id = ? AND fresh_connection_id = ?';
    const scope = [integrationId, jiraConnectionId, freshConnectionId];
    const rows = this.db.prepare(`SELECT * FROM sync_links WHERE ${where} ORDER BY ${LINK_ORDER_SQL} LIMIT ?`)
      .all(...scope, limit) as any[];
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM sync_links WHERE ${where}`).get(...scope) as { n: number };
    return { links: rows.map(row => this.syncLinkFromRow(row)), total: n };
  }

  getSyncLinkById(integrationId: string, linkId: string): SyncLink | null {
    const row = this.db.prepare('SELECT * FROM sync_links WHERE integration_id = ? AND id = ?').get(integrationId, linkId) as any;
    return row ? this.syncLinkFromRow(row) : null;
  }

  /** A link by its id alone, whatever its integration (the link details of the Synced issues page). */
  getSyncLinkByLinkId(linkId: string): SyncLink | null {
    const row = this.db.prepare('SELECT * FROM sync_links WHERE id = ?').get(linkId) as any;
    return row ? this.syncLinkFromRow(row) : null;
  }

  /** Links whose metadata names the review or the missing-remote flag: a superset of the NEEDS_REVIEW and MISSING_REMOTE pairs. */
  listFlaggedSyncLinks(): SyncLink[] {
    return (this.db.prepare(`SELECT * FROM sync_links WHERE ${FLAGGED_LINK_SQL}`).all() as any[]).map(row => this.syncLinkFromRow(row));
  }

  /**
   * SQL condition matching the queue jobs of one record pair of an integration, by Jira key, Freshworks ticket id
   * or link id in the payload. Named parameters: @jiraKey, @freshId (as text), @linkId and @integrationId.
   */
  private recordJobMatcher(): string {
    const payload = `CASE WHEN json_valid(payload) THEN payload ELSE '{}' END`;
    const record = `
      json_extract(${payload}, '$.jiraKey') = @jiraKey OR
      json_extract(${payload}, '$.issue.key') = @jiraKey OR
      CAST(json_extract(${payload}, '$.freshTicketId') AS TEXT) = @freshId OR
      CAST(json_extract(${payload}, '$.ticket.id') AS TEXT) = @freshId OR
      json_extract(${payload}, '$.linkId') = @linkId`;
    // Jobs name their integration; a record with the same key in another connection is not ours.
    return `(${record}) AND COALESCE(json_extract(${payload}, '$.integrationId'), @integrationId) = @integrationId`;
  }

  /** Adds (or refreshes) one record of `ignored_records`; runs inside the caller's transaction. */
  private ignoreRecord(integrationId: string, provider: IgnoredRecord['provider'], connectionId: string, recordId: string,
    jiraIssueId: string | null, counterpart: string, reason?: string): void {
    this.db.prepare(`INSERT INTO ignored_records (id, integration_id, provider, connection_id, record_id, jira_issue_id, counterpart, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(integration_id, provider, record_id) DO UPDATE SET connection_id = excluded.connection_id,
        jira_issue_id = excluded.jira_issue_id, counterpart = excluded.counterpart, reason = excluded.reason, created_at = CURRENT_TIMESTAMP`)
      .run(crypto.randomUUID(), integrationId, provider, connectionId, recordId, jiraIssueId, counterpart, reason ?? null);
  }

  /**
   * Whether the rule must not create a counterpart for this record (it was unlinked with re-discovery suppressed).
   * A Jira record also matches by issue id, so a moved issue with a new key stays ignored.
   */
  isRecordIgnored(integrationId: string, provider: IgnoredRecord['provider'], recordId: string, jiraIssueId?: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM ignored_records WHERE integration_id = ? AND provider = ?
      AND (record_id = ? OR (? IS NOT NULL AND jira_issue_id = ?)) LIMIT 1`)
      .get(integrationId, provider, recordId, jiraIssueId ?? null, jiraIssueId ?? null));
  }

  /** The other connections of the same type whose connectionSiteKey equals this one's or cannot be read; [] for an unknown or legacy '' id. */
  sameSiteConnectionIds(connectionId: string): string[] {
    return this.sameSiteConnections(connectionId).ids;
  }

  /**
   * sameSiteConnectionIds, with the siblings whose site is unknown: a configuration that cannot be read, or has no
   * site, counts as the same site (fail closed), so their links and intents keep blocking a second counterpart.
   */
  private sameSiteConnections(connectionId: string): { ids: string[]; unknown: Set<string> } {
    const own = connectionId ? this.getConnection(connectionId) : null;
    const unknown = new Set<string>();
    if (!own) return { ids: [], unknown };
    const site = connectionSiteKey(own.type, own.config);
    const ids: string[] = [];
    for (const row of this.db.prepare('SELECT * FROM connections WHERE type = ? AND id != ? ORDER BY created_at, rowid').all(own.type, own.id) as any[]) {
      let key: string | null = null;
      try {
        const sibling = this.connectionFromRow(row);
        key = connectionSiteKey(sibling.type, sibling.config);
      } catch { /* cannot be read, or has no site field */ }
      // An empty baseUrl or Freshworks domain is no site either.
      if (!key?.split('\n')[0]) {
        ids.push(row.id);
        unknown.add(row.id);
      } else if (key === site) {
        ids.push(row.id);
      }
    }
    return { ids, unknown };
  }

  /** A connection's name, read without its configuration; null when it does not exist. */
  private connectionNameOf(id: string): string | null {
    return (this.db.prepare('SELECT name FROM connections WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null;
  }

  /**
   * A live link (a Jira record also by issue id, so a moved issue matches) or a non-rejected creation intent of this
   * record under ANOTHER connection to the same site, in any integration, enabled or not; open intents before resolved
   * ones. Then a resolved, non-rejected intent of the opposite direction that created this record through such a
   * connection (its rule's target connection) and was never linked, as insertManualSyncLink blocks it. Null when there
   * is none. Never matches the connection itself (the connection-scoped checks cover it). A connection whose
   * configuration cannot be read counts as the same site (`siteUnknown`).
   */
  findSameSiteHolder(provider: IgnoredRecord['provider'], connectionId: string, recordId: string, jiraIssueId?: string): SameSiteHolder | null {
    const { ids, unknown } = this.sameSiteConnections(connectionId);
    if (!ids.length) return null;
    const siteUnknown = (conn: string) => (unknown.has(conn) ? { siteUnknown: true as const } : {});
    const conns = JSON.stringify(ids);
    const select = `SELECT l.id, l.integration_id, l.${provider === 'JIRA' ? 'jira' : 'fresh'}_connection_id AS conn, l.jira_issue_key, l.fresh_ticket_id,
      i.name AS integration_name FROM sync_links l LEFT JOIN integrations i ON i.id = l.integration_id`;
    const link = (provider === 'JIRA'
      ? this.db.prepare(`${select} WHERE l.jira_connection_id IN (SELECT value FROM json_each(?))
          AND (l.jira_issue_key = ? OR (? IS NOT NULL AND l.jira_issue_id = ?)) LIMIT 1`).get(conns, recordId, jiraIssueId ?? null, jiraIssueId ?? null)
      : this.db.prepare(`${select} WHERE l.fresh_connection_id IN (SELECT value FROM json_each(?)) AND l.fresh_ticket_id = ? LIMIT 1`)
        .get(conns, Number(recordId))) as any;
    if (link) {
      return { integrationId: link.integration_id, integrationName: link.integration_name ?? undefined, connectionId: link.conn,
        connectionName: this.connectionNameOf(link.conn) ?? link.conn, linkId: link.id, jiraIssueKey: link.jira_issue_key,
        freshTicketId: link.fresh_ticket_id, ...siteUnknown(link.conn) };
    }
    const row = this.db.prepare(`
      SELECT ci.direction, ci.source_connection_id, ci.source_id, ci.integration_id, ci.marker, i.name AS integration_name,
        CASE WHEN ci.remote_result IS NOT NULL AND json_valid(ci.remote_result)
          THEN COALESCE(json_extract(ci.remote_result, '$.key'), CAST(json_extract(ci.remote_result, '$.id') AS TEXT)) END AS result,
        ci.remote_result IS NOT NULL AS resolved
      FROM creation_intents ci LEFT JOIN integrations i ON i.id = ci.integration_id
      WHERE ci.direction = ? AND ci.source_connection_id IN (SELECT value FROM json_each(?)) AND ci.source_id = ? AND ci.rejected = 0
      ORDER BY resolved LIMIT 1`).get(provider === 'JIRA' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA', conns, recordId) as any;
    if (row) {
      return { integrationId: row.integration_id, integrationName: row.integration_name ?? undefined, connectionId: row.source_connection_id,
        connectionName: this.connectionNameOf(row.source_connection_id) ?? row.source_connection_id,
        intent: { direction: row.direction, sourceId: row.source_id, marker: row.marker, result: row.resolved ? String(row.result ?? '?') : undefined },
        ...siteUnknown(row.source_connection_id) };
    }
    // F->J intents store the created issue ({ id, key }), J->F intents the created ticket ({ id }).
    const created = this.db.prepare(`
      SELECT ci.direction, ci.source_id, ci.integration_id, ci.marker, i.name AS integration_name, i.${provider === 'JIRA' ? 'jira' : 'fresh'}_connection_id AS conn
      FROM creation_intents ci JOIN integrations i ON i.id = ci.integration_id
      WHERE ci.direction = ? AND ci.rejected = 0 AND ci.remote_result IS NOT NULL AND json_valid(ci.remote_result)
        AND i.${provider === 'JIRA' ? 'jira' : 'fresh'}_connection_id IN (SELECT value FROM json_each(?))
        AND ${provider === 'JIRA'
          ? `(json_extract(ci.remote_result, '$.key') = ? OR (? IS NOT NULL AND CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = ?))`
          : `CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = ?`}
      LIMIT 1`).get(provider === 'JIRA' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH', conns,
        ...(provider === 'JIRA' ? [recordId, jiraIssueId ?? null, jiraIssueId ?? null] : [recordId])) as any;
    if (!created) return null;
    return { integrationId: created.integration_id, integrationName: created.integration_name ?? undefined, connectionId: created.conn,
      connectionName: this.connectionNameOf(created.conn) ?? created.conn,
      intent: { direction: created.direction, sourceId: created.source_id, marker: created.marker, result: recordId }, ...siteUnknown(created.conn) };
  }

  /** The ignored records of an integration, newest first. */
  listIgnoredRecords(integrationId: string): IgnoredRecord[] {
    const rows = this.db.prepare('SELECT * FROM ignored_records WHERE integration_id = ? ORDER BY created_at DESC, id').all(integrationId) as any[];
    return rows.map(row => ({
      id: row.id,
      integrationId: row.integration_id,
      provider: row.provider,
      connectionId: row.connection_id,
      recordId: row.record_id,
      jiraIssueId: row.jira_issue_id ?? undefined,
      counterpart: row.counterpart ?? undefined,
      reason: row.reason ?? undefined,
      createdAt: `${String(row.created_at).replace(' ', 'T')}Z`
    }));
  }

  /** Lets the rule create a counterpart for an ignored record again; false when no such row exists. */
  deleteIgnoredRecord(integrationId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM ignored_records WHERE integration_id = ? AND id = ?').run(integrationId, id).changes > 0;
  }

  /**
   * Unlink a verified pair atomically, leaving both remote records as they are. Refuses while a job of the pair is
   * PROCESSING. Removes the pair's PENDING and FAILED jobs, its reserved comment/attachment/task deliveries and the
   * resolved creation intents of both records, as source or as created record (a resolved intent would silently
   * re-pair them on the next creation, and one under a moved issue's old key would block a later manual link);
   * unresolved intents stay, as their remote outcome is unknown. With `suppressRediscovery` both records are added
   * to `ignored_records`, so the rule does not create a counterpart for them again. Comment, attachment and task
   * rows of the link cascade. Writes an `UNLINK` log entry.
   */
  unlinkSyncLink(integrationId: string, linkId: string, jiraKey: string, freshId: number,
    options: { suppressRediscovery: boolean; reason?: string; actor?: string }): {
    status: 'removed' | 'notFound' | 'processing';
    pendingJobsRemoved: number; failedJobsRemoved: number; sideEffectIntentsRemoved: number; creationIntentsRemoved: number;
  } {
    return this.db.transaction(() => {
      const none = { pendingJobsRemoved: 0, failedJobsRemoved: 0, sideEffectIntentsRemoved: 0, creationIntentsRemoved: 0 };
      const row = this.db.prepare(`SELECT jira_connection_id, fresh_connection_id, jira_issue_id FROM sync_links
        WHERE integration_id = ? AND id = ? AND jira_issue_key = ? AND fresh_ticket_id = ?`)
        .get(integrationId, linkId, jiraKey, freshId) as { jira_connection_id: string; fresh_connection_id: string; jira_issue_id: string } | undefined;
      if (!row) return { status: 'notFound' as const, ...none };
      const matches = this.recordJobMatcher();
      const args = { jiraKey, freshId: String(freshId), linkId, integrationId };
      if (this.db.prepare(`SELECT 1 FROM queue_jobs WHERE status = 'PROCESSING' AND ${matches} LIMIT 1`).get(args)) {
        return { status: 'processing' as const, ...none };
      }
      const counts = {
        pendingJobsRemoved: this.db.prepare(`DELETE FROM queue_jobs WHERE status = 'PENDING' AND ${matches}`).run(args).changes,
        failedJobsRemoved: this.db.prepare(`DELETE FROM queue_jobs WHERE status = 'FAILED' AND ${matches}`).run(args).changes,
        sideEffectIntentsRemoved: this.db.prepare('DELETE FROM side_effect_intents WHERE integration_id = ? AND sync_link_id = ?').run(integrationId, linkId).changes,
        // By source, and by the record they created (the target side's connection is that of the intent's rule):
        // the source key of a J->F intent is not updated when the issue moves.
        creationIntentsRemoved: this.db.prepare(`DELETE FROM creation_intents WHERE remote_result IS NOT NULL AND (
          (direction = 'JIRA_TO_FRESH' AND source_connection_id = @jiraConn AND source_id = @jiraKey) OR
          (direction = 'FRESH_TO_JIRA' AND source_connection_id = @freshConn AND source_id = @freshId) OR
          (json_valid(remote_result) AND integration_id IN (SELECT id FROM integrations WHERE
            (creation_intents.direction = 'JIRA_TO_FRESH' AND fresh_connection_id = @freshConn
              AND CAST(json_extract(creation_intents.remote_result, '$.id') AS TEXT) = @freshId) OR
            (creation_intents.direction = 'FRESH_TO_JIRA' AND jira_connection_id = @jiraConn
              AND (json_extract(creation_intents.remote_result, '$.key') = @jiraKey
                OR CAST(json_extract(creation_intents.remote_result, '$.id') AS TEXT) = @jiraId)))))`)
          .run({ jiraConn: row.jira_connection_id, freshConn: row.fresh_connection_id, jiraKey, freshId: String(freshId), jiraId: row.jira_issue_id }).changes
      };
      if (options.suppressRediscovery) {
        this.ignoreRecord(integrationId, 'JIRA', row.jira_connection_id, jiraKey, row.jira_issue_id, String(freshId), options.reason);
        this.ignoreRecord(integrationId, 'FRESH', row.fresh_connection_id, String(freshId), null, jiraKey, options.reason);
      }
      this.db.prepare('DELETE FROM sync_links WHERE integration_id = ? AND id = ?').run(integrationId, linkId);
      this.addLog({
        id: crypto.randomUUID(), integrationId, jiraKey, freshId, triggerSource: 'MANUAL', action: 'UNLINK', status: 'SUCCESS',
        message: `Unlinked Jira ${jiraKey} from Freshworks #${freshId}${options.reason ? `: ${options.reason}` : ''}`,
        payload: { counts, suppressRediscovery: options.suppressRediscovery, actor: options.actor }
      });
      return { status: 'removed' as const, ...counts };
    })();
  }

  /** Remove a verified pair whose provider records are both gone, with its waiting and failed work, atomically. */
  retireSyncLink(integrationId: string, linkId: string, jiraKey: string, freshId: number): ReturnType<AppDatabase['unlinkSyncLink']> {
    return this.unlinkSyncLink(integrationId, linkId, jiraKey, freshId,
      { suppressRediscovery: false, reason: 'both provider records are gone' });
  }

  /**
   * Store a manually linked pair of existing records, atomically. Re-checks, inside the transaction, that neither
   * record is linked in its connection (the Jira one also by issue id), that no job of the pair is PROCESSING and
   * that no creation intent is open for either record or resolved onto either of them from another source. Uses a
   * plain INSERT (never the re-binding upsert of `saveSyncLink`); connection ids come from the rule. Removes the
   * resolved or rejected creation intents and the ignored-record rows of both records, records the seeded comments,
   * notes and attachments as seen (so the first sync does not copy them) and writes a `LINK` log entry. Link and intent
   * checks cover every connection to the same site (connectionSiteKey) and every connection whose site is unknown (its
   * configuration cannot be read), where a resolved intent of either record, or one whose rule's target holds either
   * record as its result, blocks as well, also for this very pair; resolved or rejected intents
   * of both records are removed with the link only on the rule's connections and the same-site connections that can be read.
   */
  insertManualSyncLink(link: SyncLink, seed: ManualLinkSeed, audit: { actor?: string; details?: Record<string, unknown> } = {}):
    | { status: 'created'; link: SyncLink; seeded: { comments: number; notes: number; jiraAttachments: number; freshAttachments: number; tasks: number } }
    | { status: 'jiraLinked' | 'freshLinked'; existingLinkId: string }
    | { status: 'intentPending'; direction: CreationDirection; sourceId: string; marker: string; resolved: boolean; siteUnknown?: true }
    | { status: 'processing' }
    | { status: 'notFound' } {
    return this.db.transaction(() => {
      const rule = this.db.prepare('SELECT jira_connection_id, fresh_connection_id FROM integrations WHERE id = ?').get(link.integrationId) as
        { jira_connection_id: string | null; fresh_connection_id: string | null } | undefined;
      if (!rule?.jira_connection_id || !rule.fresh_connection_id) return { status: 'notFound' as const };
      const jiraSite = this.sameSiteConnections(rule.jira_connection_id);
      const freshSite = this.sameSiteConnections(rule.fresh_connection_id);
      const ids = { jiraConn: rule.jira_connection_id, freshConn: rule.fresh_connection_id, jiraKey: link.jiraIssueKey,
        jiraId: link.jiraIssueId, freshId: String(link.freshTicketId),
        jiraConns: JSON.stringify([rule.jira_connection_id, ...jiraSite.ids]),
        freshConns: JSON.stringify([rule.fresh_connection_id, ...freshSite.ids]) };

      const jiraLinked = this.db.prepare(`SELECT id FROM sync_links WHERE jira_connection_id IN (SELECT value FROM json_each(@jiraConns))
        AND (jira_issue_key = @jiraKey OR jira_issue_id = @jiraId) LIMIT 1`).get(ids) as { id: string } | undefined;
      if (jiraLinked) return { status: 'jiraLinked' as const, existingLinkId: jiraLinked.id };
      const freshLinked = this.db.prepare('SELECT id FROM sync_links WHERE fresh_connection_id IN (SELECT value FROM json_each(@freshConns)) AND fresh_ticket_id = @freshId LIMIT 1')
        .get({ freshConns: ids.freshConns, freshId: link.freshTicketId }) as { id: string } | undefined;
      if (freshLinked) return { status: 'freshLinked' as const, existingLinkId: freshLinked.id };

      const args = { jiraKey: ids.jiraKey, freshId: ids.freshId, linkId: link.id, integrationId: link.integrationId };
      if (this.db.prepare(`SELECT 1 FROM queue_jobs WHERE status = 'PROCESSING' AND ${this.recordJobMatcher()} LIMIT 1`).get(args)) {
        return { status: 'processing' as const };
      }

      // An open intent of either record is a creation of unknown outcome. A resolved intent of another source that
      // names either record as its result would re-pair that source with it on its next creation attempt.
      // J->F intents store the created ticket ({ id }), F->J intents the created issue ({ id, key }).
      const sourceOn = (jiraList: string, freshList: string) => `(direction = 'JIRA_TO_FRESH' AND source_connection_id IN (SELECT value FROM json_each(@${jiraList})) AND source_id = @jiraKey) OR
        (direction = 'FRESH_TO_JIRA' AND source_connection_id IN (SELECT value FROM json_each(@${freshList})) AND source_id = @freshId)`;
      const siteSource = sourceOn('jiraConns', 'freshConns');
      // A resolved intent through a connection whose site is unknown blocks too, as the source of either record or as its
      // rule's target holding either record as its result (also for this very pair): re-homing it is right only on the
      // same site, and keeping it there would let its rule recover a second link once the connection can be read.
      const unknown = { jiraUnknown: JSON.stringify([...jiraSite.unknown]), freshUnknown: JSON.stringify([...freshSite.unknown]) };
      const blocking = this.db.prepare(`
        SELECT direction, source_id, marker, 0 AS resolved, 0 AS site_unknown FROM creation_intents
        WHERE remote_result IS NULL AND rejected = 0 AND (${siteSource})
        UNION ALL
        SELECT direction, source_id, marker, 1 AS resolved, 1 AS site_unknown FROM creation_intents
        WHERE remote_result IS NOT NULL AND rejected = 0 AND (${sourceOn('jiraUnknown', 'freshUnknown')})
        UNION ALL
        SELECT ci.direction, ci.source_id, ci.marker, 1 AS resolved, 1 AS site_unknown FROM creation_intents ci JOIN integrations i ON i.id = ci.integration_id
        WHERE ci.remote_result IS NOT NULL AND json_valid(ci.remote_result) AND (
          (ci.direction = 'JIRA_TO_FRESH' AND i.fresh_connection_id IN (SELECT value FROM json_each(@freshUnknown))
            AND CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = @freshId) OR
          (ci.direction = 'FRESH_TO_JIRA' AND i.jira_connection_id IN (SELECT value FROM json_each(@jiraUnknown))
            AND (json_extract(ci.remote_result, '$.key') = @jiraKey OR CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = @jiraId)))
        UNION ALL
        SELECT ci.direction, ci.source_id, ci.marker, 1 AS resolved, 0 AS site_unknown FROM creation_intents ci JOIN integrations i ON i.id = ci.integration_id
        WHERE ci.remote_result IS NOT NULL AND json_valid(ci.remote_result) AND (
          (ci.direction = 'JIRA_TO_FRESH' AND i.fresh_connection_id IN (SELECT value FROM json_each(@freshConns))
            AND CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = @freshId
            AND NOT (ci.source_connection_id IN (SELECT value FROM json_each(@jiraConns)) AND ci.source_id = @jiraKey)) OR
          (ci.direction = 'FRESH_TO_JIRA' AND i.jira_connection_id IN (SELECT value FROM json_each(@jiraConns))
            AND (json_extract(ci.remote_result, '$.key') = @jiraKey OR CAST(json_extract(ci.remote_result, '$.id') AS TEXT) = @jiraId)
            AND NOT (ci.source_connection_id IN (SELECT value FROM json_each(@freshConns)) AND ci.source_id = @freshId)))
        LIMIT 1`).get({ ...ids, ...unknown }) as { direction: CreationDirection; source_id: string; marker: string; resolved: number; site_unknown: number } | undefined;
      if (blocking) {
        return { status: 'intentPending' as const, direction: blocking.direction, sourceId: blocking.source_id, marker: blocking.marker, resolved: blocking.resolved === 1,
          ...(blocking.site_unknown ? { siteUnknown: true as const } : {}) };
      }

      this.db.prepare(`
        INSERT INTO sync_links (
          id, integration_id, jira_connection_id, fresh_connection_id, jira_issue_id, jira_issue_key, fresh_ticket_id,
          jira_checksum, fresh_checksum, last_synced_at, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
      `).run(link.id, link.integrationId, ids.jiraConn, ids.freshConn, link.jiraIssueId, link.jiraIssueKey, link.freshTicketId,
        link.jiraChecksum || null, link.freshChecksum || null, link.metadata ? JSON.stringify(link.metadata) : null);
      // Not on a connection whose site is unknown: it may be another site, where its resolved intent prevents a second
      // POST once the connection can be read again.
      const readable = (own: string, site: { ids: string[]; unknown: Set<string> }) => JSON.stringify([own, ...site.ids.filter(id => !site.unknown.has(id))]);
      this.db.prepare(`DELETE FROM creation_intents WHERE (remote_result IS NOT NULL OR rejected = 1) AND (${siteSource})`)
        .run({ ...ids, jiraConns: readable(ids.jiraConn, jiraSite), freshConns: readable(ids.freshConn, freshSite) });
      this.db.prepare(`DELETE FROM ignored_records WHERE integration_id = @integrationId AND (
        (provider = 'JIRA' AND (record_id = @jiraKey OR jira_issue_id = @jiraId)) OR (provider = 'FRESH' AND record_id = @freshId))`)
        .run({ integrationId: link.integrationId, jiraKey: ids.jiraKey, jiraId: ids.jiraId, freshId: ids.freshId });

      // Seen, not to be transferred: one-sided rows, as for the pairing comment and note.
      const seeded = { comments: 0, notes: 0, jiraAttachments: 0, freshAttachments: 0, tasks: 0 };
      const once = <T>(items: T[], key: (item: T) => string) => {
        const seen = new Set<string>();
        return items.filter(item => {
          if (seen.has(key(item))) return false;
          seen.add(key(item));
          return true;
        });
      };
      for (const comment of once(seed.jiraComments, item => item.id)) { this.recordSyncedComment(link.id, comment.id, null, comment.hash); seeded.comments++; }
      for (const note of once(seed.freshNotes, item => String(item.id))) { this.recordSyncedComment(link.id, null, note.id, note.hash); seeded.notes++; }
      for (const att of once(seed.jiraAttachments, item => item.id)) {
        this.recordSyncedAttachment(link.id, att.id, null, att.fileName, att.fileSize, null); seeded.jiraAttachments++;
      }
      for (const att of once(seed.freshAttachments, item => String(item.id))) {
        this.recordSyncedAttachment(link.id, null, att.id, att.fileName, att.fileSize, null); seeded.freshAttachments++;
      }
      // Existing mirrors are paired again; a sub-task already mirrored under another link keeps that row.
      for (const task of seed.tasks ?? []) {
        if (this.getSyncedTaskByJiraKey(task.jiraSubtaskKey, ids.jiraConn)) continue;
        this.saveSyncedTask({ ...task, id: crypto.randomUUID(), syncLinkId: link.id, freshTicketId: link.freshTicketId, lastSyncedAt: new Date().toISOString() });
        seeded.tasks++;
      }

      this.addLog({
        id: crypto.randomUUID(), integrationId: link.integrationId, jiraKey: link.jiraIssueKey, freshId: link.freshTicketId,
        triggerSource: 'MANUAL', action: 'LINK', status: 'SUCCESS',
        message: `Linked Jira ${link.jiraIssueKey} with existing Freshworks #${link.freshTicketId}`,
        payload: { ...audit.details, seeded, actor: audit.actor }
      });
      return { status: 'created' as const, link: this.getSyncLinkById(link.integrationId, link.id)!, seeded };
    })();
  }

  saveSyncLink(link: SyncLink): void {
    // Prepared once: the save of a rule can write every link of the rule in one step (initializeMappingSignatures), and the
    // 30 KB that SQLite keeps for these two statements are freed only after that step.
    const statements = this.linkStatements ??= {
      mark: this.db.prepare(`SELECT CASE WHEN json_valid(metadata) THEN metadata -> '$.missingRemote' END AS mark
        FROM sync_links WHERE jira_connection_id = (SELECT COALESCE(jira_connection_id, '') FROM integrations WHERE id = ?)
          AND jira_issue_key = ?`),
      save: this.db.prepare(`
        INSERT INTO sync_links (
          id, integration_id, jira_connection_id, fresh_connection_id, jira_issue_id, jira_issue_key, fresh_ticket_id,
          jira_checksum, fresh_checksum, last_synced_at, metadata
        ) VALUES (?, ?,
          (SELECT COALESCE(jira_connection_id, '') FROM integrations WHERE id = ?),
          (SELECT COALESCE(fresh_connection_id, '') FROM integrations WHERE id = ?),
          ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
        ON CONFLICT(jira_connection_id, jira_issue_key) DO UPDATE SET
          integration_id = excluded.integration_id,
          fresh_connection_id = excluded.fresh_connection_id,
          jira_issue_id = excluded.jira_issue_id,
          fresh_ticket_id = excluded.fresh_ticket_id,
          jira_checksum = excluded.jira_checksum,
          fresh_checksum = excluded.fresh_checksum,
          last_synced_at = CURRENT_TIMESTAMP,
          metadata = excluded.metadata
      `)
    };
    // The "record not found" mark belongs to setSyncLinkMissingRemote: an update keeps the stored mark, so a copy of the
    // link read before the mark was set or cleared (a run of the pair in another queue slot) cannot undo it.
    const stored = statements.mark.get(link.integrationId, link.jiraIssueKey) as { mark: string | null } | undefined;
    const missingRemote = stored?.mark ? JSON.parse(stored.mark) ?? undefined : undefined;
    const metadata = stored && (missingRemote || link.metadata?.missingRemote) ? { ...link.metadata, missingRemote } : link.metadata;
    statements.save.run(
      link.id,
      link.integrationId,
      link.integrationId,
      link.integrationId,
      link.jiraIssueId,
      link.jiraIssueKey,
      link.freshTicketId,
      link.jiraChecksum || null,
      link.freshChecksum || null,
      metadata ? JSON.stringify(metadata) : null
    );
  }

  // --- Durable non-idempotent side-effect delivery ---
  getSideEffectIntent(key: string): { remoteResult?: { result: any }; marker: string; sourceSnapshot?: any; createdAt?: string } | null {
    const row = this.db.prepare('SELECT marker, remote_result, source_snapshot, created_at FROM side_effect_intents WHERE intent_key = ?').get(key) as any;
    return row ? { sourceSnapshot: row.source_snapshot ? JSON.parse(row.source_snapshot) : undefined, marker: row.marker, remoteResult: row.remote_result ? JSON.parse(row.remote_result) : undefined,
      createdAt: row.created_at ? `${row.created_at.replace(' ', 'T')}Z` : undefined } : null;
  }

  /** Reserved comment, attachment and task deliveries of an integration, one entry per row. */
  listSideEffectIntents(integrationId: string): Array<{ linkId: string; kind: string; createdAt: string }> {
    const rows = this.db.prepare('SELECT sync_link_id, kind, created_at FROM side_effect_intents WHERE integration_id = ?')
      .all(integrationId) as Array<{ sync_link_id: string; kind: string; created_at: string | null }>;
    return rows.map(row => ({ linkId: row.sync_link_id, kind: row.kind, createdAt: row.created_at ? `${row.created_at.replace(' ', 'T')}Z` : '' }));
  }

  /** Find the Freshworks ID of an unambiguous pending regular upload with these bytes. */
  findPendingFreshAttachmentId(integrationId: string, syncLinkId: string, fileHash: string): number | undefined {
    const rows = this.db.prepare(`
      SELECT source_id FROM side_effect_intents
      WHERE integration_id = ? AND sync_link_id = ? AND kind = 'ATTACHMENT_FRESH_TO_JIRA'
        AND json_extract(source_snapshot, '$.fileHash') = ?
      LIMIT 2
    `).all(integrationId, syncLinkId, fileHash) as Array<{ source_id: string }>;
    const id = Number(rows.length === 1 ? rows[0].source_id : undefined);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  /** Recognize an in-flight system write before the opposite direction has a local ledger row. */
  hasSideEffectMarker(integrationId: string, linkId: string, marker: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM side_effect_intents
      WHERE integration_id = ? AND sync_link_id = ? AND marker = ?`).get(integrationId, linkId, marker));
  }

  /** Links with a comment, attachment or task delivery that is reserved but not finished. */
  getLinkIdsWithSideEffectIntents(integrationId: string): Set<string> {
    const rows = this.db.prepare('SELECT DISTINCT sync_link_id FROM side_effect_intents WHERE integration_id = ?')
      .all(integrationId) as Array<{ sync_link_id: string }>;
    return new Set(rows.map(row => row.sync_link_id));
  }

  /**
   * Links with a reserved delivery of their own integration created before `before` (SQLite UTC text,
   * `YYYY-MM-DD HH:MM:SS`); a reservation without a creation time counts as old.
   */
  listLinksWithStaleSideEffects(before: string): SyncLink[] {
    const rows = this.db.prepare(`SELECT l.* FROM sync_links l JOIN (
        SELECT integration_id, sync_link_id FROM side_effect_intents
        GROUP BY integration_id, sync_link_id HAVING MIN(COALESCE(created_at, '')) < ?
      ) s ON s.integration_id = l.integration_id AND s.sync_link_id = l.id`).all(before) as any[];
    return rows.map(row => this.syncLinkFromRow(row));
  }

  beginSideEffectIntent(key: string, identity: { kind: string; integrationId: string; linkId: string; sourceId: string; marker: string; sourceSnapshot?: unknown }): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO side_effect_intents
      (intent_key, kind, integration_id, sync_link_id, source_id, marker, source_snapshot) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(key, identity.kind, identity.integrationId, identity.linkId, identity.sourceId, identity.marker, identity.sourceSnapshot === undefined ? null : JSON.stringify(identity.sourceSnapshot)).changes === 1;
  }

  setSideEffectIntentResult(key: string, result: { result: any }): void {
    const saved = this.db.prepare('UPDATE side_effect_intents SET remote_result = ? WHERE intent_key = ? AND remote_result IS NULL')
      .run(JSON.stringify(result), key);
    if (saved.changes !== 1) throw new Error(`Side-effect intent missing or already accepted: ${key}`);
  }

  deleteUnacceptedSideEffectIntent(key: string): void {
    this.db.prepare('DELETE FROM side_effect_intents WHERE intent_key = ? AND remote_result IS NULL').run(key);
  }

  completeSideEffectIntent(key: string): void {
    this.db.prepare('DELETE FROM side_effect_intents WHERE intent_key = ? AND remote_result IS NOT NULL').run(key);
  }

  // --- Synced Subtasks / Tasks ---
  private syncedTaskFromRow(row: any): SyncedTask {
    return {
      id: row.id,
      syncLinkId: row.sync_link_id,
      jiraSubtaskKey: row.jira_subtask_key,
      freshTaskId: row.fresh_task_id,
      freshTicketId: row.fresh_ticket_id,
      status: row.status,
      lastSyncedAt: row.last_synced_at,
      metadata: row.metadata ? JSON.parse(row.metadata) : undefined
    };
  }

  /** The task mirrored for a Jira sub-task, identified by the Jira connection it lives in and its key. */
  getSyncedTaskByJiraKey(jiraKey: string, jiraConnectionId: string): SyncedTask | null {
    const row = this.db.prepare('SELECT * FROM synced_tasks WHERE jira_connection_id = ? AND jira_subtask_key = ?').get(jiraConnectionId, jiraKey) as any;
    return row ? this.syncedTaskFromRow(row) : null;
  }

  /** The task mirrored for a Freshworks task; ticket ids repeat across accounts, so the link scopes the lookup. */
  getSyncedTaskByFreshId(freshTicketId: number, freshTaskId: number, syncLinkId: string): SyncedTask | null {
    const row = this.db.prepare('SELECT * FROM synced_tasks WHERE sync_link_id = ? AND fresh_ticket_id = ? AND fresh_task_id = ?').get(syncLinkId, freshTicketId, freshTaskId) as any;
    return row ? this.syncedTaskFromRow(row) : null;
  }

  /** Saves a task; its Jira connection is that of the link's integration. */
  saveSyncedTask(task: SyncedTask): void {
    this.db.prepare(`
      INSERT INTO synced_tasks (
        id, sync_link_id, jira_connection_id, jira_subtask_key, fresh_task_id, fresh_ticket_id, status, metadata, last_synced_at
      ) VALUES (?, ?,
        (SELECT COALESCE(i.jira_connection_id, '') FROM sync_links l JOIN integrations i ON i.id = l.integration_id WHERE l.id = ?),
        ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(jira_connection_id, jira_subtask_key) DO UPDATE SET
        fresh_task_id = excluded.fresh_task_id,
        fresh_ticket_id = excluded.fresh_ticket_id,
        status = excluded.status,
        metadata = excluded.metadata,
        last_synced_at = CURRENT_TIMESTAMP
    `).run(
      task.id,
      task.syncLinkId,
      task.syncLinkId,
      task.jiraSubtaskKey,
      task.freshTaskId,
      task.freshTicketId,
      task.status || null,
      task.metadata ? JSON.stringify(task.metadata) : null
    );
  }

  // --- Synced Comments & Attachments Tracking ---
  isCommentSynced(syncLinkId: string, jiraCommentId?: string, freshNoteId?: number): boolean {
    if (jiraCommentId) {
      const row = this.db.prepare('SELECT id FROM synced_comments WHERE sync_link_id = ? AND jira_comment_id = ?').get(syncLinkId, jiraCommentId);
      if (row) return true;
    }
    if (freshNoteId) {
      const row = this.db.prepare('SELECT id FROM synced_comments WHERE sync_link_id = ? AND fresh_note_id = ?').get(syncLinkId, freshNoteId);
      if (row) return true;
    }
    return false;
  }

  /** The synced_comments row for a Jira comment or Freshworks note, if any. */
  getSyncedComment(syncLinkId: string, jiraCommentId?: string, freshNoteId?: number): { id: number; jiraCommentId: string | null; freshNoteId: number | null; contentHash: string; targetPrivate: boolean | null; inlineMediaComplete: boolean | null; source: CommentSource | null } | undefined {
    const row: any = jiraCommentId
      ? this.db.prepare('SELECT * FROM synced_comments WHERE sync_link_id = ? AND jira_comment_id = ?').get(syncLinkId, jiraCommentId)
      : freshNoteId
        ? this.db.prepare('SELECT * FROM synced_comments WHERE sync_link_id = ? AND fresh_note_id = ?').get(syncLinkId, freshNoteId)
        : undefined;
    return row ? { id: row.id, jiraCommentId: row.jira_comment_id, freshNoteId: row.fresh_note_id, contentHash: row.content_hash, targetPrivate: row.target_private == null ? null : Boolean(row.target_private), inlineMediaComplete: row.inline_media_complete == null ? null : Boolean(row.inline_media_complete), source: row.source } : undefined;
  }

  /** Settles that nothing tells which side a comment was written on: the row belongs to neither `listCommentCopies` from now on. */
  markCommentSourceUnknown(rowId: number): void {
    this.db.prepare("UPDATE synced_comments SET source = 'UNKNOWN' WHERE id = ?").run(rowId);
  }

  /** The copies of comments written on `source`, and the rows from before the ledger kept that (`known` false: the "copy" could be the original). */
  listCommentCopies(syncLinkId: string, source: CommentSource): Array<{ id: number; sourceId: string; copyId: string; targetPrivate: boolean | null; known: boolean }> {
    const [own, copy] = source === 'JIRA' ? ['jira_comment_id', 'fresh_note_id'] : ['fresh_note_id', 'jira_comment_id'];
    return (this.db.prepare(`SELECT id, CAST(${own} AS TEXT) AS source_id, CAST(${copy} AS TEXT) AS copy_id, target_private, source FROM synced_comments
      WHERE sync_link_id = ? AND (source = ? OR source IS NULL) AND ${own} IS NOT NULL AND ${copy} IS NOT NULL ORDER BY id`).all(syncLinkId, source) as any[])
      .map(row => ({ id: row.id, sourceId: row.source_id, copyId: row.copy_id, targetPrivate: row.target_private == null ? null : Boolean(row.target_private), known: row.source != null }));
  }

  /**
   * Forgets the deleted original of a copy: the copy stays known (never copied back) and is not looked at again. Its
   * reservations go too: a delivery is completed only while its comment is listed.
   */
  forgetDeletedComment(syncLinkId: string, row: { id: number; sourceId: string }, source: CommentSource): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE synced_comments SET ${source === 'JIRA' ? 'jira_comment_id' : 'fresh_note_id'} = NULL, source = ? WHERE id = ?`).run(source, row.id);
      this.db.prepare(`DELETE FROM side_effect_intents WHERE sync_link_id = @link AND ((kind = @kind AND source_id = @id)
        OR (kind = 'COMMENT_INLINE_JIRA_TO_FRESH' AND @kind = 'COMMENT_JIRA_TO_FRESH' AND substr(source_id, 1, length(@id) + 1) = @id || ':'))`)
        .run({ link: syncLinkId, id: row.sourceId, kind: source === 'JIRA' ? 'COMMENT_JIRA_TO_FRESH' : 'COMMENT_FRESH_TO_JIRA' });
    })();
  }

  /**
   * Since when a recorded comment of the pair can have been deleted; null without one. Ten minutes before the first record:
   * a comment is recorded only after its copy was delivered and can be deleted meanwhile, and the provider's clock may differ.
   */
  commentLedgerStart(syncLinkId: string): Date | null {
    const { at } = this.db.prepare("SELECT datetime(MIN(created_at), '-10 minutes') AS at FROM synced_comments WHERE sync_link_id = ?").get(syncLinkId) as { at: string | null };
    return at ? new Date(`${at.replace(' ', 'T')}Z`) : null;
  }

  /** How many deleted originals of `source` the ledger has already settled (`forgetDeletedComment`). */
  countForgottenComments(syncLinkId: string, source: CommentSource): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM synced_comments WHERE sync_link_id = ? AND source = ?
      AND ${source === 'JIRA' ? 'jira_comment_id' : 'fresh_note_id'} IS NULL`).get(syncLinkId, source) as { n: number }).n;
  }

  updateSyncedCommentHash(rowId: number, contentHash: string): void {
    this.db.prepare('UPDATE synced_comments SET content_hash = ? WHERE id = ?').run(contentHash, rowId);
  }

  /**
   * Durable completion of the follow-up note embedding edit. false: the files were sent with the new note; NULL: a legacy
   * delivery, or images uploaded to the note one by one. Both are replayed, but only false may bind files found on the note.
   */
  setSyncedCommentInlineMediaComplete(rowId: number, complete: boolean | null): void {
    this.db.prepare('UPDATE synced_comments SET inline_media_complete = ? WHERE id = ?').run(complete == null ? null : complete ? 1 : 0, rowId);
  }

  recordSyncedComment(syncLinkId: string, jiraCommentId: string | null, freshNoteId: number | null, contentHash: string, targetPrivate: boolean | null = null, source: CommentSource | null = null): void {
    this.db.prepare(`
      INSERT INTO synced_comments (sync_link_id, jira_comment_id, fresh_note_id, content_hash, target_private, source)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(syncLinkId, jiraCommentId, freshNoteId, contentHash, targetPrivate == null ? null : targetPrivate ? 1 : 0, source);
  }

  /** Every exact destination identity for one source file on this link (visibility is checked remotely). */
  getSyncedFreshAttachmentCandidates(syncLinkId: string, jiraAttachmentId: string): number[] {
    return (this.db.prepare('SELECT DISTINCT fresh_attachment_id AS id FROM synced_attachments WHERE sync_link_id = ? AND jira_attachment_id = ? AND fresh_attachment_id IS NOT NULL')
      .all(syncLinkId, jiraAttachmentId) as Array<{ id: number }>).map(row => row.id);
  }

  /** Whether this Freshworks attachment is already recorded on the link for anything other than the given Jira attachment. */
  isFreshAttachmentRecordedForOther(syncLinkId: string, freshAttachmentId: number, jiraAttachmentId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM synced_attachments
      WHERE sync_link_id = ? AND fresh_attachment_id = ? AND (jira_attachment_id IS NULL OR jira_attachment_id <> ?)`)
      .get(syncLinkId, freshAttachmentId, jiraAttachmentId));
  }

  isAttachmentSynced(syncLinkId: string, fileName: string, fileSize: number, fileHash?: string, jiraAttachmentId?: string, freshAttachmentId?: number): boolean {
    return this.findSyncedAttachmentRow(syncLinkId, fileName, fileSize, fileHash, jiraAttachmentId, freshAttachmentId) !== null;
  }

  /**
   * The ledger row {@link isAttachmentSynced} decides on, or null: the first match by Jira attachment id, Freshworks
   * attachment id, then file hash. Its `fileHash` tells a file copied from one skipped for its size (`oversize:…`).
   */
  findSyncedAttachmentRow(syncLinkId: string, _fileName: string, _fileSize: number, fileHash?: string, jiraAttachmentId?: string, freshAttachmentId?: number):
    { jiraAttachmentId: string | null; freshAttachmentId: number | null; fileHash: string | null } | null {
    const pick = (row: any) => row ? { jiraAttachmentId: row.jira_attachment_id ?? null, freshAttachmentId: row.fresh_attachment_id ?? null, fileHash: row.file_hash ?? null } : null;
    if (jiraAttachmentId) {
      const row = this.db.prepare('SELECT jira_attachment_id, fresh_attachment_id, file_hash FROM synced_attachments WHERE sync_link_id = ? AND jira_attachment_id = ?').get(syncLinkId, jiraAttachmentId);
      if (row) return pick(row);
    }
    if (freshAttachmentId) {
      const row = this.db.prepare('SELECT jira_attachment_id, fresh_attachment_id, file_hash FROM synced_attachments WHERE sync_link_id = ? AND fresh_attachment_id = ?').get(syncLinkId, freshAttachmentId);
      if (row) return pick(row);
    }
    if (fileHash) {
      const row = this.db.prepare('SELECT jira_attachment_id, fresh_attachment_id, file_hash FROM synced_attachments WHERE sync_link_id = ? AND file_hash = ?').get(syncLinkId, fileHash);
      if (row) return pick(row);
    }
    // Names and sizes can coincide for different content; they are not identities.
    return null;
  }

  /** Bind one unclaimed inline upload to a provider attachment, within the same link. */
  claimSyncedInlineAttachment(syncLinkId: string, hash: string, freshId: number) {
    return this.db.prepare(`
      UPDATE synced_attachments SET fresh_attachment_id = @freshId
      WHERE id = (
        SELECT candidate.id FROM synced_attachments AS candidate
        WHERE candidate.sync_link_id = @link AND candidate.file_hash = @hash
          AND candidate.fresh_attachment_id IS NULL AND candidate.jira_attachment_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM synced_attachments AS linked
            WHERE linked.sync_link_id = candidate.sync_link_id AND linked.jira_attachment_id = candidate.jira_attachment_id
              AND (linked.fresh_attachment_id IS NOT NULL OR linked.file_hash LIKE 'inline:id:%')
          )
        ORDER BY candidate.id LIMIT 1
      )
      RETURNING jira_attachment_id
    `).get({ link: syncLinkId, hash, freshId }) as { jira_attachment_id: string } | undefined;
  }

  /** Anonymous inline media may reuse a completed regular upload when the hash identifies one Jira file. */
  findSyncedRegularAttachment(syncLinkId: string, hash: string) {
    const rows = this.db.prepare(`
      SELECT DISTINCT file_name, jira_attachment_id FROM synced_attachments
      WHERE sync_link_id = ? AND file_hash = ? AND fresh_attachment_id IS NOT NULL AND jira_attachment_id IS NOT NULL
      LIMIT 2
    `).all(syncLinkId, hash) as Array<{ file_name: string; jira_attachment_id: string }>;
    return rows.length === 1 ? rows[0] : undefined;
  }

  private findSyncedAttachment(syncLinkId: string, key: string, freshId?: number) {
    return this.db.prepare(`
      SELECT file_name, jira_attachment_id FROM synced_attachments AS candidate
      WHERE sync_link_id = @link AND jira_attachment_id IS NOT NULL
        AND (fresh_attachment_id = @freshId OR file_hash = @idKey OR (
          file_hash = @key AND (@freshId IS NULL OR NOT EXISTS (
            SELECT 1 FROM synced_attachments AS linked
            WHERE linked.sync_link_id = candidate.sync_link_id AND linked.jira_attachment_id = candidate.jira_attachment_id
              AND ((linked.fresh_attachment_id IS NOT NULL AND linked.fresh_attachment_id <> @freshId)
                OR (linked.file_hash LIKE 'inline:id:%' AND linked.file_hash <> @idKey))
          ))
        ))
      ORDER BY (file_hash = @idKey) DESC, (fresh_attachment_id = @freshId) DESC, id LIMIT 1
    `).get({ link: syncLinkId, key, freshId: freshId ?? null, idKey: freshId ? `inline:id:${freshId}` : null }) as
      { file_name: string; jira_attachment_id: string } | undefined;
  }

  /** File name recorded for a hash or a verified Freshworks attachment id on this link. */
  getSyncedAttachmentName(syncLinkId: string, key: string, freshId?: number): string | undefined {
    return this.findSyncedAttachment(syncLinkId, key, freshId)?.file_name;
  }

  /** Jira attachment id recorded for a hash or a verified Freshworks attachment id on this link. */
  getSyncedAttachmentJiraId(syncLinkId: string, key: string, freshId?: number): string | undefined {
    return this.findSyncedAttachment(syncLinkId, key, freshId)?.jira_attachment_id;
  }

  /**
   * Freshworks attachment id of every Jira attachment recorded for this link, by Jira attachment id.
   * A recorded attachment without a known Freshworks id (older rows, comment uploads) maps to null; a file skipped for
   * its size (`oversize:` row) was never sent and is left out.
   */
  getSyncedFreshAttachmentIds(syncLinkId: string): Map<string, number | null> {
    const rows = this.db.prepare('SELECT jira_attachment_id, fresh_attachment_id FROM synced_attachments WHERE sync_link_id = ? AND jira_attachment_id IS NOT NULL AND COALESCE(file_hash, \'\') NOT LIKE \'oversize:%\' ORDER BY id')
      .all(syncLinkId) as Array<{ jira_attachment_id: string; fresh_attachment_id: number | null }>;
    const ids = new Map<string, number | null>();
    for (const row of rows) {
      const key = String(row.jira_attachment_id);
      if (!ids.has(key) || ids.get(key) == null) ids.set(key, row.fresh_attachment_id ?? null);
    }
    return ids;
  }

  recordSyncedAttachment(syncLinkId: string, jiraAttachmentId: string | null, freshAttachmentId: number | null, fileName: string, fileSize: number, fileHash: string | null): void {
    this.db.prepare(`
      INSERT INTO synced_attachments (sync_link_id, jira_attachment_id, fresh_attachment_id, file_name, file_size, file_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(syncLinkId, jiraAttachmentId, freshAttachmentId, fileName, fileSize, fileHash);
  }

  // --- Logs ---
  /** Writes a log entry; inside a log run it joins that run, otherwise it forms a run of its own. */
  addLog(log: Omit<SyncLog, 'createdAt' | 'runId' | 'attempt' | 'direction' | 'ruleVersion'>): void {
    const run = currentLogRun();
    if (run && run.attempt === undefined) {
      // Each execution of a run (a queue retry, for example) is one more attempt.
      run.attempt = (this.db.prepare('SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM sync_logs WHERE run_id = ?').get(run.runId) as any).next;
    }
    this.db.prepare(`
      INSERT INTO sync_logs (
        id, integration_id, jira_key, fresh_id, trigger_source,
        action, status, message, payload, error, created_at, run_id, attempt, direction, rule_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?)
    `).run(
      log.id,
      log.integrationId || null,
      log.jiraKey || null,
      log.freshId || null,
      log.triggerSource,
      log.action,
      log.status,
      log.message,
      log.payload ? JSON.stringify(log.payload) : null,
      log.error || null,
      run?.runId ?? log.id,
      run?.attempt ?? 1,
      run?.direction ?? null,
      run?.ruleVersion ?? null
    );
    // The debug trace of the execution mirrors every entry (Project Pitfalls §48).
    currentTrace()?.noteSyncLog(log, run);
  }

  /** Whether an entry with exactly this message exists for the issue: for a skip that is logged once, not on every pass. */
  hasLogMessage(integrationId: string, jiraKey: string, message: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM sync_logs WHERE jira_key = ? AND integration_id = ? AND message = ? LIMIT 1').get(jiraKey, integrationId, message));
  }

  getLogs(limit = 100, offset = 0, status?: string): SyncLog[] {
    let query = 'SELECT * FROM sync_logs';
    const params: any[] = [];
    if (status) {
      query += ' WHERE status = ?';
      params.push(status);
    }
    query += ' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    return (this.db.prepare(query).all(...params) as any[]).map(logFromRow);
  }

  /** Lists log runs, newest first; see {@link searchLogRuns}. `status` filters runs, not entries. */
  getLogRuns(limit = 50, offset = 0, status?: SyncLogStatus): SyncLogRun[] {
    return this.searchLogRuns({ limit, offset, filters: { status }, scanBudget: Infinity }).runs;
  }

  /**
   * Searches log runs, most recent activity first, each with all its entries in the order they were written.
   * A run's status is that of its latest attempt (FAILED if any entry failed, else SUCCESS if any succeeded, else
   * SKIPPED). A run matches when that status equals `filters.status` (if given) and at least one entry matches all
   * entry filters; runs are ordered by their newest matching entry.
   *
   * An exact Jira key or Freshworks id in `q` walks the single-column index. Otherwise rowid windows are scanned
   * downward, at most `scanBudget` rowids per call: when the budget runs out first, fewer runs than `limit` come back
   * with a `nextCursor` (possibly with zero runs) to continue from. `cursor` is the rowid below which to continue;
   * runs with a matching entry at or above it were already considered and are skipped. `offset` (without cursor)
   * skips the first N matching runs. `nextCursor` is null when nothing matching is left.
   */
  searchLogRuns(options: { limit: number; offset?: number; cursor?: number; filters?: LogRunFilters; scanBudget?: number; scanWindow?: number }): { runs: SyncLogRun[]; nextCursor: number | null } {
    const { limit, offset = 0, cursor, filters = {} } = options;
    const budget = options.scanBudget ?? LOG_SCAN_BUDGET;
    const windowSize = options.scanWindow ?? LOG_SCAN_WINDOW;
    const wanted = filters.status ? Number(Object.keys(LOG_GRADES).find(grade => LOG_GRADES[Number(grade)] === filters.status)) : null;
    const entry = logEntryFilter(filters);
    const where = entry.clauses.length ? ` AND ${entry.clauses.join(' AND ')}` : '';

    // Rowid bounds from the date filters. Rowids and created_at grow together, so this only narrows the scan; the
    // created_at predicates stay in the WHERE and decide.
    let lo = (this.db.prepare('SELECT MIN(rowid) AS row FROM sync_logs').get() as { row: number | null }).row;
    if (lo === null) return { runs: [], nextCursor: null };
    let hi = cursor ?? (this.db.prepare('SELECT MAX(rowid) AS row FROM sync_logs').get() as { row: number }).row + 1;
    if (filters.to) {
      const row = (this.db.prepare('SELECT rowid AS row FROM sync_logs WHERE created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(filters.to) as { row: number } | undefined)?.row;
      if (row === undefined) return { runs: [], nextCursor: null };
      hi = Math.min(hi, row + 1);
    }
    if (filters.from) {
      const row = (this.db.prepare('SELECT rowid AS row FROM sync_logs WHERE created_at >= ? ORDER BY created_at ASC, rowid ASC LIMIT 1').get(filters.from) as { row: number } | undefined)?.row;
      if (row === undefined) return { runs: [], nextCursor: null };
      lo = Math.max(lo, row);
    }

    const gradeOf = this.db.prepare(LOG_GRADE_SQL);
    // Forced onto idx_logs_run: a run has few entries, while a key index could hold thousands above the cursor.
    const alreadyConsidered = this.db.prepare(`SELECT 1 FROM sync_logs INDEXED BY idx_logs_run WHERE run_id = ? AND rowid >= ?${where} LIMIT 1`);
    const seen = new Set<string>();
    // One more than `limit` is collected: it tells whether anything is left without a separate probe.
    const found: Array<{ run_id: string; grade: number; row: number }> = [];
    let skipped = 0;
    const consider = (rows: Array<{ row: number; run_id: string }>): void => {
      for (const { row, run_id } of rows) {
        if (found.length > limit) return;
        if (seen.has(run_id)) continue;
        seen.add(run_id);
        if (cursor !== undefined && alreadyConsidered.get(run_id, cursor, ...entry.params)) continue;
        const grade = (gradeOf.get(run_id) as { grade: number }).grade;
        if (wanted !== null && grade % 4 !== wanted) continue;
        if (skipped < offset) { skipped++; continue; }
        found.push({ run_id, grade, row });
      }
    };

    let exhausted = false;
    if (entry.indexed) {
      const chunk = this.db.prepare(`SELECT rowid AS row, run_id FROM sync_logs WHERE rowid < ? AND rowid >= ?${where} ORDER BY rowid DESC LIMIT 500`);
      while (found.length <= limit) {
        const page = chunk.all(hi, lo, ...entry.params) as Array<{ row: number; run_id: string }>;
        if (page.length === 0) { exhausted = true; break; }
        hi = page[page.length - 1].row;
        consider(page);
      }
    } else {
      const window = this.db.prepare(`SELECT rowid AS row, run_id FROM sync_logs WHERE rowid < ? AND rowid >= ?${where} ORDER BY rowid DESC`);
      let scanned = 0;
      while (found.length <= limit) {
        if (hi <= lo) { exhausted = true; break; }
        if (scanned >= budget) break;
        const bottom = Math.max(lo, hi - windowSize);
        consider(window.all(hi, bottom, ...entry.params) as Array<{ row: number; run_id: string }>);
        scanned += hi - bottom;
        hi = bottom;
      }
    }

    let nextCursor: number | null = null;
    if (found.length > limit) nextCursor = found[limit - 1].row;
    else if (!exhausted) nextCursor = hi;
    const runs = found.slice(0, limit);
    if (runs.length === 0) return { runs: [], nextCursor };

    const rows = this.db.prepare(`SELECT * FROM sync_logs WHERE run_id IN (${runs.map(() => '?').join(', ')}) ORDER BY rowid`)
      .all(...runs.map(run => run.run_id)) as any[];
    const entriesByRun = new Map<string, SyncLog[]>();
    for (const row of rows) {
      const list = entriesByRun.get(row.run_id) ?? [];
      list.push(logFromRow(row));
      entriesByRun.set(row.run_id, list);
    }
    return {
      runs: runs.map(run => summarizeLogRun(run.run_id, LOG_GRADES[run.grade % 4], Math.floor(run.grade / 4), entriesByRun.get(run.run_id) ?? [])),
      nextCursor
    };
  }

  /** One log run with its entries, or null when no entry carries the run id. */
  getLogRun(runId: string): SyncLogRun | null {
    const grade = (this.db.prepare(LOG_GRADE_SQL).get(runId) as { grade: number | null }).grade;
    if (grade === null) return null;
    const entries = (this.db.prepare('SELECT * FROM sync_logs WHERE run_id = ? ORDER BY rowid').all(runId) as any[]).map(logFromRow);
    return summarizeLogRun(runId, LOG_GRADES[grade % 4], Math.floor(grade / 4), entries);
  }

  // --- Scheduled discovery ---
  getPollingStates(): PollingState[] {
    return (this.db.prepare('SELECT * FROM polling_state').all() as any[]).map(row => ({
      integrationId: row.integration_id, direction: row.direction, cursor: row.cursor,
      lastCompletedAt: row.last_completed_at || undefined,
      lastScan: row.last_scan || undefined,
      lastReconciledAt: row.last_reconciled_at || undefined,
      lastClosedReconciledAt: row.last_closed_reconciled_at || undefined,
      nextRunAt: row.next_run_at, lastError: row.last_error || undefined
    }));
  }

  /** Seed before discovery so failed first runs retain their original lower bound. */
  getOrCreatePollingState(integrationId: string, direction: PollingState['direction'], now: string, onCreated?: () => void): PollingState {
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO polling_state (integration_id, direction, cursor, next_run_at)
      VALUES (?, ?, ?, ?)`).run(integrationId, direction, now, now);
    // Trace only: tells the caller that this call created the row.
    if (inserted.changes > 0) onCreated?.();
    return this.getPollingStates().find(state => state.integrationId === integrationId && state.direction === direction)!;
  }

  /**
   * Called only after every discovered page and linked-record sweep is durably queued.
   * `reconciled` is the sweep of active pairs, `closedReconciled` the sweep of closed pairs, `scan` how the cycle read its
   * window (a failed cycle keeps the result of the last completed one).
   */
  completePollingCycle(integrationId: string, direction: PollingState['direction'], cursor: string,
    completedAt: string, nextRunAt: string, reconciled: boolean, closedReconciled = false, scan: PollingScan = 'FULL'): void {
    this.db.prepare(`UPDATE polling_state SET cursor = ?, last_completed_at = ?, next_run_at = ?, last_scan = ?,
      last_reconciled_at = CASE WHEN ? THEN ? ELSE last_reconciled_at END,
      last_closed_reconciled_at = CASE WHEN ? THEN ? ELSE last_closed_reconciled_at END, last_error = NULL
      WHERE integration_id = ? AND direction = ?`)
      .run(cursor, completedAt, nextRunAt, scan, reconciled ? 1 : 0, completedAt, closedReconciled ? 1 : 0, completedAt, integrationId, direction);
  }

  failPollingCycle(integrationId: string, direction: PollingState['direction'], error: string, nextRunAt: string): void {
    this.db.prepare(`UPDATE polling_state SET last_error = ?, next_run_at = ?
      WHERE integration_id = ? AND direction = ?`).run(error, nextRunAt, integrationId, direction);
  }

  /**
   * Coalesce waiting jobs; an in-flight record can still acquire one follow-up job. Jobs are queued at `priority`
   * (default DISCOVERY; the linked-record sweep passes SWEEP, operator requeues MANUAL). A waiting job of the same record
   * is raised to the more urgent of its tier and this one, never lowered. Returns what happened to each id, in order:
   * `inserted` a new job, `coalesced` a waiting job kept as it was, `raised` a waiting job moved to this more urgent tier.
   */
  enqueuePollingEntities(integrationId: string, direction: PollingState['direction'], ids: Array<string | number>,
    options?: { priority?: QueuePriority }): EnqueuedPollingEntity[] {
    const priority = options?.priority ?? QUEUE_PRIORITY.DISCOVERY;
    const results: EnqueuedPollingEntity[] = [];
    this.db.transaction(() => {
      const waiting = this.db.prepare("SELECT id FROM queue_jobs WHERE dedup_key = ? AND status = 'PENDING'");
      // The + leaves the key as the only way to the job. SQLite has no statistics here and would rather take the range of the
      // priority, which walks the whole backlog for each record.
      const raise = this.db.prepare("UPDATE queue_jobs SET priority = ? WHERE dedup_key = ? AND status = 'PENDING' AND +priority > ?");
      const insert = this.db.prepare(`INSERT INTO queue_jobs
        (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
        VALUES (?, 'POLL_SYNC', ?, 'PENDING', 0, 5, ?, ?, ?, ?)`);
      for (const entityId of ids) {
        const key = pollJobKey(integrationId, direction, entityId);
        const existing = waiting.get(key) as { id: string } | undefined;
        if (existing) {
          const raised = raise.run(priority, key, priority).changes > 0;
          results.push({ id: entityId, jobId: existing.id, action: raised ? 'raised' : 'coalesced' });
          continue;
        }
        const payload = direction === 'JIRA_TO_FRESH'
          ? { integrationId, direction, jiraKey: String(entityId) }
          : { integrationId, direction, freshTicketId: Number(entityId) };
        const jobId = crypto.randomUUID();
        insert.run(jobId, JSON.stringify(payload), new Date().toISOString(), key, priority, integrationId);
        results.push({ id: entityId, jobId, action: 'inserted' });
      }
    })();
    return results;
  }

  /**
   * Queue one RESYNC-tier RESYNC_LINK job per link, atomically. A link that already has a PENDING
   * resync job is counted as alreadyQueued instead of being queued twice.
   */
  enqueueResyncLinks(integrationId: string, links: SyncLink[]): { queued: number; alreadyQueued: number } {
    let queued = 0;
    let alreadyQueued = 0;
    this.db.transaction(() => {
      const waiting = this.db.prepare("SELECT 1 FROM queue_jobs WHERE dedup_key = ? AND status = 'PENDING'");
      const insert = this.db.prepare(`INSERT INTO queue_jobs
        (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
        VALUES (?, 'RESYNC_LINK', ?, 'PENDING', 0, 5, ?, ?, ${QUEUE_PRIORITY.RESYNC}, ?)`);
      for (const link of links) {
        const key = resyncJobKey(integrationId, link.id);
        if (waiting.get(key)) { alreadyQueued++; continue; }
        const payload = { integrationId, linkId: link.id, jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId };
        insert.run(crypto.randomUUID(), JSON.stringify(payload), new Date().toISOString(), key, integrationId);
        queued++;
      }
    })();
    return { queued, alreadyQueued };
  }

  /**
   * Queue the initial one-way sync of a manually linked pair: a MANUAL-tier RESYNC_LINK job that carries the
   * direction. A link that already has a waiting resync job (a bulk resync started while the link was being written)
   * keeps that job, which takes this direction and the MANUAL tier (its id is returned, `queued` false).
   */
  enqueueLinkSync(integrationId: string, link: SyncLink, direction: CreationDirection): { jobId: string; queued: boolean } {
    return this.db.transaction(() => {
      const key = resyncJobKey(integrationId, link.id);
      const waiting = this.db.prepare("SELECT id FROM queue_jobs WHERE dedup_key = ? AND status = 'PENDING'").get(key) as { id: string } | undefined;
      if (waiting) {
        this.db.prepare(`UPDATE queue_jobs SET payload = json_set(payload, '$.direction', ?), priority = ${QUEUE_PRIORITY.MANUAL} WHERE id = ?`).run(direction, waiting.id);
        return { jobId: waiting.id, queued: false };
      }
      const jobId = crypto.randomUUID();
      const payload: ResyncLinkJobPayload = { integrationId, linkId: link.id, jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId, direction };
      this.db.prepare(`INSERT INTO queue_jobs
        (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
        VALUES (?, 'RESYNC_LINK', ?, 'PENDING', 0, 5, ?, ?, ${QUEUE_PRIORITY.MANUAL}, ?)`).run(jobId, JSON.stringify(payload), new Date().toISOString(), key, integrationId);
      return { jobId, queued: true };
    })();
  }

  /**
   * Queue a forced resync of one link (`POST /api/integrations/:id/links/:linkId/resync`): a MANUAL-tier RESYNC_LINK
   * job, carrying `direction` when one is given. A waiting resync job of the link is returned instead (`queued` false),
   * raised to the MANUAL tier and given the direction when it has none. Two can wait (a run that went back to waiting,
   * and the follow-up queued while it ran): the one that carries the requested direction is chosen first, then one
   * without a direction, the older among equals (JFSHD-149). Null when every waiting job carries the other direction:
   * answering with one would run the pair the way the caller did not ask for.
   */
  enqueueLinkResync(integrationId: string, link: SyncLink, direction?: CreationDirection): { jobId: string; queued: boolean } | null {
    return this.db.transaction(() => {
      const key = resyncJobKey(integrationId, link.id);
      const waiting = this.db.prepare(`SELECT id, json_extract(payload, '$.direction') AS direction FROM queue_jobs
        WHERE dedup_key = ? AND status = 'PENDING'
        ORDER BY (json_extract(payload, '$.direction') IS ?) DESC, (json_extract(payload, '$.direction') IS NULL) DESC, rowid LIMIT 1`)
        .get(key, direction ?? null) as { id: string; direction: string | null } | undefined;
      if (waiting) {
        if (direction && waiting.direction && waiting.direction !== direction) return null;
        if (direction && !waiting.direction) this.db.prepare("UPDATE queue_jobs SET payload = json_set(payload, '$.direction', ?) WHERE id = ?").run(direction, waiting.id);
        this.db.prepare(`UPDATE queue_jobs SET priority = ${QUEUE_PRIORITY.MANUAL} WHERE id = ? AND priority > ${QUEUE_PRIORITY.MANUAL}`).run(waiting.id);
        return { jobId: waiting.id, queued: false };
      }
      const jobId = crypto.randomUUID();
      const payload: ResyncLinkJobPayload = { integrationId, linkId: link.id, jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId, ...(direction ? { direction } : {}) };
      this.db.prepare(`INSERT INTO queue_jobs
        (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
        VALUES (?, 'RESYNC_LINK', ?, 'PENDING', 0, 5, ?, ?, ${QUEUE_PRIORITY.MANUAL}, ?)`).run(jobId, JSON.stringify(payload), new Date().toISOString(), key, integrationId);
      return { jobId, queued: true };
    })();
  }

  /**
   * Queue the deletion policy of a pair marked as missing a record: one SWEEP-tier REMOTE_DELETION job, not before
   * `runAt`. A waiting job of the pair is kept as it is.
   */
  enqueueRemoteDeletion(link: SyncLink, runAt: Date): void {
    this.db.transaction(() => {
      const key = deletionJobKey(link.integrationId, link.id);
      if (this.db.prepare("SELECT 1 FROM queue_jobs WHERE dedup_key = ? AND status = 'PENDING'").get(key)) return;
      const payload: RemoteDeletionJobPayload = { integrationId: link.integrationId, linkId: link.id, jiraKey: link.jiraIssueKey, freshTicketId: link.freshTicketId };
      this.db.prepare(`INSERT INTO queue_jobs
        (id, type, payload, status, attempts, max_attempts, scheduled_at, dedup_key, priority, integration_id)
        VALUES (?, 'REMOTE_DELETION', ?, 'PENDING', 0, 5, ?, ?, ${QUEUE_PRIORITY.SWEEP}, ?)`)
        .run(crypto.randomUUID(), JSON.stringify(payload), runAt.toISOString(), key, link.integrationId);
    })();
  }

  // --- Queue ---
  /** Read queue progress without loading or exposing its payload. */
  getQueueJob(id: string): { id: string; type: string; status: string; attempts: number; maxAttempts: number; lastError: string | null; scheduledAt: string; createdAt: string; updatedAt: string; integrationId: string | null } | null {
    const row = this.db.prepare('SELECT id, type, status, attempts, max_attempts, last_error, scheduled_at, created_at, updated_at, integration_id FROM queue_jobs WHERE id = ?').get(id) as any;
    return row ? { id: row.id, type: row.type, status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts,
      lastError: row.last_error, scheduledAt: row.scheduled_at, createdAt: row.created_at, updatedAt: row.updated_at, integrationId: row.integration_id ?? null } : null;
  }

  /**
   * List queue jobs for the dashboard, newest update first; only a short entity label is derived from the payload.
   * Filters: the rule (`integration_id`), the priority tier and, for PENDING with a wait state, what holds the job now
   * (`hold`); `total` counts every match. With `wait`, each PENDING row carries its holds from the same SQL as the filter.
   */
  listQueueJobs(status: string, limit: number, offset: number, filters: QueueListFilters = {}): { jobs: QueueListRow[]; total: number } {
    const wait = status === 'PENDING' ? filters.wait : undefined;
    if (filters.hold && !wait) throw new Error('A hold filter needs the wait state of PENDING jobs');
    const where = ['status = @status'];
    if (filters.integrationId !== undefined) where.push('integration_id = @integrationId');
    if (filters.priority !== undefined) where.push('priority = @priority');
    if (filters.hold) where.push(`(${holdFilterSql(filters.hold)})`);
    const holdColumns = wait ? queueHoldColumns() : '';
    const params: Record<string, unknown> = {
      status, limit, offset, integrationId: filters.integrationId, priority: filters.priority, ...(wait ? queueWaitParams(wait) : {})
    };
    const rows = this.db.prepare(`SELECT ${QUEUE_LIST_COLUMNS}
      FROM queue_jobs WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id LIMIT @limit OFFSET @offset`).all(params) as any[];
    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM queue_jobs WHERE ${where.join(' AND ')}`).get(params) as any).count as number;
    // The holds of the page's rows only (the sort would otherwise compute them for every match), with the same parameters
    // in the same synchronous call, so they agree with the filter.
    const flagsById = new Map<string, any>();
    if (wait && rows.length) {
      for (const flags of this.db.prepare(`SELECT id${holdColumns} FROM queue_jobs WHERE id IN (SELECT value FROM json_each(@ids))`)
        .all({ ...params, ids: JSON.stringify(rows.map(row => row.id)) }) as any[]) flagsById.set(flags.id, flags);
    }
    const jobs = rows.map(row => queueListRow(row, wait ? queueHoldsOf(flagsById.get(row.id) ?? {}) : undefined));
    return { jobs, total };
  }

  /** Number of FAILED jobs per dedup key, for the given keys; keys without a FAILED job are absent. */
  countFailedJobsByDedupKey(keys: string[]): Map<string, number> {
    const rows = this.db.prepare(`SELECT dedup_key, COUNT(*) AS n FROM queue_jobs
      WHERE status = 'FAILED' AND dedup_key IN (SELECT value FROM json_each(?)) GROUP BY dedup_key`)
      .all(JSON.stringify(keys)) as Array<{ dedup_key: string; n: number }>;
    return new Map(rows.map(row => [row.dedup_key, row.n]));
  }

  /** FAILED jobs of the given dedup keys, at most `perKey` of each, newest first. */
  listFailedJobsByDedupKey(keys: string[], perKey: number): FailedJobRow[] {
    return (this.db.prepare(`SELECT ${FAILED_JOB_COLUMNS} FROM (
        SELECT *, ${JOB_PAYLOAD_SQL} AS p, ROW_NUMBER() OVER (PARTITION BY dedup_key ORDER BY updated_at DESC, id) AS n
        FROM queue_jobs WHERE status = 'FAILED' AND dedup_key IN (SELECT value FROM json_each(?))
      ) WHERE n <= ? ORDER BY updated_at DESC, id`).all(JSON.stringify(keys), perKey) as any[]).map(failedJobFromRow);
  }

  /** FAILED jobs without a dedup key or with one not in `keys`, newest first, at most `limit`. */
  listFailedJobsExcept(keys: string[], limit: number): FailedJobRow[] {
    return (this.db.prepare(`SELECT ${FAILED_JOB_COLUMNS} FROM (
        SELECT *, ${JOB_PAYLOAD_SQL} AS p FROM queue_jobs
        WHERE status = 'FAILED' AND (dedup_key IS NULL OR dedup_key NOT IN (SELECT value FROM json_each(?)))
      ) ORDER BY updated_at DESC, id LIMIT ?`).all(JSON.stringify(keys), limit) as any[]).map(failedJobFromRow);
  }

  /**
   * The Inbox groups of the FAILED jobs outside `exceptKeys` (the jobs listFailedJobsExcept lists), or only group
   * `groupId`. One pass: each job's error goes through `inbox_job_group` once; the payload stays in SQLite and one error
   * per group is returned.
   */
  listFailedJobGroups(exceptKeys: string[], groupId?: string): FailedJobGroupRow[] {
    const rows = this.db.prepare(`SELECT g, json_extract(p, '$.integrationId') AS integration_id, json_extract(p, '$.direction') AS direction,
        COUNT(*) AS jobs, COUNT(DISTINCT CASE
          WHEN COALESCE(json_extract(p, '$.jiraKey'), json_extract(p, '$.issue.key')) IS NOT NULL
            THEN 'j:' || COALESCE(json_extract(p, '$.jiraKey'), json_extract(p, '$.issue.key'))
          WHEN COALESCE(json_extract(p, '$.freshTicketId'), json_extract(p, '$.ticket.id')) IS NOT NULL
            THEN 'f:' || COALESCE(json_extract(p, '$.freshTicketId'), json_extract(p, '$.ticket.id'))
          ELSE 'x:' || id END) AS records,
        MIN(updated_at) AS first_failed_at, MAX(updated_at) AS last_failed_at, MAX(last_error) AS sample_error
      FROM (${STANDALONE_FAILED_SQL}) ${groupId === undefined ? 'GROUP BY g' : 'WHERE g = ?'}`)
      .all(...(groupId === undefined ? [JSON.stringify(exceptKeys)] : [JSON.stringify(exceptKeys), groupId])) as any[];
    // One group is a single aggregate row without GROUP BY (a filter and a GROUP BY would each call the function):
    // COUNT 0 when no job has it.
    return rows.filter(row => row.jobs > 0).map(row => ({
      groupId: row.g, integrationId: typeof row.integration_id === 'string' ? row.integration_id : null,
      direction: typeof row.direction === 'string' ? row.direction : null, jobs: row.jobs, records: row.records,
      firstFailedAt: row.first_failed_at, lastFailedAt: row.last_failed_at, sampleError: row.sample_error
    }));
  }

  /**
   * One page of the FAILED jobs of Inbox group `groupId` outside `exceptKeys`, newest first, and how many there are.
   * `record` keeps the jobs of one Jira issue (`jiraKey`, matched exactly) or Freshworks ticket.
   */
  listFailedJobsInGroup(exceptKeys: string[], groupId: string, options: { record?: { jiraKey: string } | { freshTicketId: number }; limit: number; offset: number }): { jobs: FailedJobRow[]; total: number } {
    const record = !options.record ? ''
      : 'jiraKey' in options.record ? "AND COALESCE(json_extract(p, '$.jiraKey'), json_extract(p, '$.issue.key')) = ?"
        : "AND CAST(COALESCE(json_extract(p, '$.freshTicketId'), json_extract(p, '$.ticket.id')) AS TEXT) = ?";
    const params = [JSON.stringify(exceptKeys), groupId,
      ...(!options.record ? [] : 'jiraKey' in options.record ? [options.record.jiraKey] : [String(options.record.freshTicketId)])];
    const matching = `FROM (${STANDALONE_FAILED_SQL}) WHERE g = ? ${record}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS n ${matching}`).get(...params) as { n: number }).n;
    const jobs = total === 0 ? [] : (this.db.prepare(`SELECT ${FAILED_JOB_COLUMNS} ${matching} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`)
      .all(...params, options.limit, options.offset) as any[]).map(failedJobFromRow);
    return { jobs, total };
  }

  /**
   * Per integration: its sync links, and its PENDING and FAILED queue jobs (exactly the jobs deleteIntegration deletes).
   * One grouped query per table; integrations with nothing are absent.
   */
  countWorkByIntegration(): Map<string, Omit<IntegrationSummary, 'currentVersion'>> {
    const counts = new Map<string, Omit<IntegrationSummary, 'currentVersion'>>();
    const entry = (id: string) => {
      let summary = counts.get(id);
      if (!summary) counts.set(id, summary = { links: 0, pendingJobs: 0, failedJobs: 0 });
      return summary;
    };
    for (const row of this.db.prepare('SELECT integration_id, COUNT(*) AS n FROM sync_links GROUP BY integration_id').all() as Array<{ integration_id: string; n: number }>) {
      entry(row.integration_id).links = row.n;
    }
    // Grouped as idx_queue_fair is ordered, so no row is read and nothing is sorted; the tiers of a rule are added up here.
    const jobs = this.db.prepare(`SELECT integration_id, status, COUNT(*) AS n FROM queue_jobs
      WHERE status IN ('PENDING', 'FAILED') AND integration_id IS NOT NULL GROUP BY status, priority, integration_id`)
      .all() as Array<{ integration_id: string; status: string; n: number }>;
    for (const row of jobs) {
      if (row.status === 'PENDING') entry(row.integration_id).pendingJobs += row.n;
      else entry(row.integration_id).failedJobs += row.n;
    }
    return counts;
  }

  /** PENDING and PROCESSING jobs of the given integrations, per integration. */
  countOpenJobsByIntegration(integrationIds: string[]): Map<string, number> {
    const rows = this.db.prepare(`SELECT integration_id, COUNT(*) AS n FROM queue_jobs
      WHERE status IN ('PENDING', 'PROCESSING') AND integration_id IN (SELECT value FROM json_each(?)) GROUP BY 1`)
      .all(JSON.stringify(integrationIds)) as Array<{ integration_id: string; n: number }>;
    return new Map(rows.map(row => [row.integration_id, row.n]));
  }

  /**
   * Requeue FAILED jobs (all or the given ids). A job whose dedup key already has a PENDING job is left untouched and counted
   * as skipped. `requeuedRules` counts the requeued jobs per integration (null: none).
   */
  retryFailedJobs(ids?: string[], requeuedRules?: Map<string | null, number>): { requeued: number; skipped: number } {
    return this.db.transaction(() => {
      const failed = (ids
        ? ids.map(id => this.db.prepare("SELECT id, dedup_key, integration_id FROM queue_jobs WHERE status = 'FAILED' AND id = ?").get(id))
        : this.db.prepare("SELECT id, dedup_key, integration_id FROM queue_jobs WHERE status = 'FAILED' ORDER BY updated_at").all()
      ).filter(Boolean) as Array<{ id: string; dedup_key: string | null; integration_id: string | null }>;
      const waiting = this.db.prepare("SELECT 1 FROM queue_jobs WHERE dedup_key = ? AND status = 'PENDING'");
      const requeue = this.db.prepare("UPDATE queue_jobs SET status = 'PENDING', attempts = 0, retry_budget = NULL, scheduled_at = ?, scheduled_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?");
      let requeued = 0, skipped = 0;
      for (const job of failed) {
        if (job.dedup_key && waiting.get(job.dedup_key)) { skipped++; continue; }
        requeue.run(new Date().toISOString(), job.id);
        requeued++;
        requeuedRules?.set(job.integration_id, (requeuedRules.get(job.integration_id) ?? 0) + 1);
      }
      return { requeued, skipped };
    })();
  }

  /** Permanently delete FAILED jobs (all, or only the given ids) in one transaction. Other statuses are never touched. Returns the number of deleted rows. */
  deleteFailedJobs(ids?: string[]): number {
    return this.db.transaction(() => {
      if (!ids) return this.db.prepare("DELETE FROM queue_jobs WHERE status = 'FAILED'").run().changes;
      const remove = this.db.prepare("DELETE FROM queue_jobs WHERE status = 'FAILED' AND id = ?");
      return ids.reduce((count, id) => count + remove.run(id).changes, 0);
    })();
  }

  /**
   * Queues one job. Its tier is `job.priority` when given, otherwise MANUAL for a MANUAL_SYNC (the only job type the
   * routes push directly) and DISCOVERY for any other type. The integration comes from the payload.
   */
  pushQueueJob(job: Omit<QueueJob, 'status' | 'attempts' | 'createdAt' | 'updatedAt' | 'dedupKey' | 'integrationId'>): void {
    const priority = job.priority ?? (job.type === 'MANUAL_SYNC' ? QUEUE_PRIORITY.MANUAL : QUEUE_PRIORITY.DISCOVERY);
    const integrationId = typeof job.payload?.integrationId === 'string' ? job.payload.integrationId : null;
    this.db.prepare(`
      INSERT INTO queue_jobs (
        id, type, payload, status, attempts, max_attempts, scheduled_at, priority, integration_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(
      job.id,
      job.type,
      JSON.stringify(job.payload),
      job.maxAttempts || 5,
      job.scheduledAt || new Date().toISOString(),
      priority,
      integrationId
    );
  }

  /**
   * Claims the next due PENDING job and marks it PROCESSING (one attempt). Without `fairness` (direct callers): the most
   * urgent tier first, then the oldest job (`scheduled_at`, then insertion order). With `fairness` (the queue worker):
   * jobs of an integration held for maintenance are skipped, and so are jobs whose dedup key a running job holds (that
   * record's follow-up waits instead of contending for its lock), background tiers (RESYNC, SWEEP) are skipped while `maxBackground` of them run, and within the most urgent
   * tier left each integration offers its oldest job; the integration with the fewest running jobs wins, then the one
   * claimed least recently, then the oldest job. A corrupt payload is failed in place so it cannot block later jobs.
   */
  claimNextJob(fairness?: ClaimFairness): QueueJob | null {
    const job = this.db.transaction(() => {
      const now = new Date().toISOString();
      for (;;) {
        const row = fairness ? this.fairClaimCandidate(now, fairness) : this.db.prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'PENDING' AND scheduled_at <= ?
          ORDER BY priority ASC, scheduled_at ASC, rowid ASC LIMIT 1
        `).get(now) as any;

        if (!row) return null;

        let payload: any;
        try {
          payload = JSON.parse(row.payload);
        } catch {
          this.db.prepare(`
            UPDATE queue_jobs
            SET status = 'FAILED', last_error = 'Corrupt job payload', updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(row.id);
          continue;
        }

        this.db.prepare(`
          UPDATE queue_jobs
          SET status = 'PROCESSING', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(row.id);

        return {
          id: row.id,
          type: row.type,
          payload,
          status: 'PROCESSING',
          attempts: row.attempts + 1,
          maxAttempts: row.max_attempts,
          lastError: row.last_error,
          scheduledAt: row.scheduled_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          priority: row.priority,
          dedupKey: row.dedup_key ?? null,
          integrationId: row.integration_id ?? null,
          scheduledBy: row.scheduled_by ?? null,
          deferralReason: row.deferral_reason ?? null
        } as QueueJob;
      }
    })();

    return job;
  }

  /** The priorities that have PENDING jobs, most urgent first (a skip scan of idx_queue_fair). */
  private pendingTiers(): number[] {
    return (this.db.prepare(`
      WITH RECURSIVE t(p) AS (
        SELECT (SELECT MIN(priority) FROM queue_jobs WHERE status = 'PENDING')
        UNION ALL
        SELECT (SELECT MIN(priority) FROM queue_jobs WHERE status = 'PENDING' AND priority > t.p) FROM t WHERE t.p IS NOT NULL
      ) SELECT p FROM t WHERE p IS NOT NULL
    `).all() as Array<{ p: number }>).map(row => row.p);
  }

  /** The integrations with PENDING jobs of a tier (a skip scan of idx_queue_fair), and null for jobs of none. */
  private pendingIntegrations(tier: number): Array<string | null> {
    return [null, ...(this.db.prepare(`
      WITH RECURSIVE g(id) AS (
        SELECT (SELECT MIN(integration_id) FROM queue_jobs WHERE status = 'PENDING' AND priority = @tier)
        UNION ALL
        SELECT (SELECT MIN(integration_id) FROM queue_jobs WHERE status = 'PENDING' AND priority = @tier AND integration_id > g.id)
          FROM g WHERE g.id IS NOT NULL
      ) SELECT id FROM g WHERE id IS NOT NULL
    `).all({ tier }) as Array<{ id: string }>).map(row => row.id)];
  }

  /**
   * The job a fair claim takes, read with index probes only (a claim runs on the event loop, and a sweep or bulk resync
   * can queue tens of thousands of rows): the tiers and each tier's integrations are walked with MIN() skip scans over
   * idx_queue_fair, and each integration's oldest eligible job is one ordered probe.
   */
  private fairClaimCandidate(now: string, fairness: ClaimFairness): any {
    const runningKeys = JSON.stringify(fairness.running.map(job => job.dedupKey).filter((key): key is string => Boolean(key)));
    const runningBackground = fairness.running.filter(job => job.priority >= QUEUE_PRIORITY.RESYNC).length;
    const headOf = this.db.prepare(`
      SELECT rowid AS claim_rowid, * FROM queue_jobs
      WHERE status = 'PENDING' AND priority = @tier AND integration_id IS @group AND scheduled_at <= @now
        AND (dedup_key IS NULL OR dedup_key NOT IN (SELECT value FROM json_each(@runningKeys)))
      ORDER BY scheduled_at ASC, rowid ASC LIMIT 1
    `);
    const held = new Set(fairness.held);
    const runningOf = (group: string | null) => fairness.running.filter(job => (job.integrationId ?? null) === group).length;
    for (const tier of this.pendingTiers()) {
      // Tiers ascend, so every later tier is background too.
      if (fairness.maxBackground !== undefined && tier >= QUEUE_PRIORITY.RESYNC && runningBackground >= fairness.maxBackground) break;
      const groups = this.pendingIntegrations(tier).filter(id => id === null || !held.has(id));
      const heads = groups
        .map(group => headOf.get({ tier, group, now, runningKeys }) as any)
        .filter(Boolean)
        .map(row => ({ row, running: runningOf(row.integration_id ?? null), claimed: fairness.lastClaimed.get(row.integration_id ?? '') ?? -1 }));
      if (!heads.length) continue;
      heads.sort((a, b) => a.running - b.running || a.claimed - b.claimed ||
        (a.row.scheduled_at < b.row.scheduled_at ? -1 : a.row.scheduled_at > b.row.scheduled_at ? 1 : 0) || a.row.claim_rowid - b.row.claim_rowid);
      return heads[0]!.row;
    }
    return null;
  }

  completeJob(id: string): void {
    this.db.prepare(`
      UPDATE queue_jobs
      SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(id);
  }

  /** Records a real error: with a delay the job waits for its retry (`scheduled_by` RETRY), without one it ends FAILED. */
  failJob(id: string, error: string, retryDelaySec?: number, retryBudget?: number): void {
    if (retryDelaySec) {
      const nextDate = new Date(Date.now() + retryDelaySec * 1000).toISOString();
      this.db.prepare(`
        UPDATE queue_jobs
        SET status = 'PENDING', last_error = ?, scheduled_at = ?, scheduled_by = 'RETRY', retry_budget = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(error, nextDate, retryBudget ?? null, id);
    } else {
      this.db.prepare(`
        UPDATE queue_jobs
        SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(error, id);
    }
  }

  /**
   * Moves the due-earlier PENDING jobs of every integration that uses one of the connections to `runAt` (a provider
   * rate-limit pause), recorded as their last deferral. Attempts, priority, dedup key and last error stay; a job already
   * scheduled later is not touched.
   */
  parkQueueJobsForConnections(connectionIds: string[], runAt: Date): number {
    if (!connectionIds.length) return 0;
    const ids = JSON.stringify(connectionIds);
    const at = runAt.toISOString();
    return this.db.prepare(`
      UPDATE queue_jobs SET scheduled_at = ?, scheduled_by = 'RATE_LIMIT', deferral_reason = ?, deferred_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE status = 'PENDING' AND scheduled_at < ?
        AND json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.integrationId') IN (
          SELECT id FROM integrations
          WHERE jira_connection_id IN (SELECT value FROM json_each(?)) OR fresh_connection_id IN (SELECT value FROM json_each(?)))
    `).run(at, RATE_LIMIT_DEFERRAL_REASON, new Date().toISOString(), at, ids, ids).changes;
  }

  /**
   * Defers a claimed job without using an attempt (the claim's attempt is given back): it waits until `runAt`, and the
   * reason and kind are recorded as its last deferral. The last real error (`last_error`) is kept.
   */
  postponeJob(id: string, runAt: Date, reason?: string, kind: QueueDeferralKind = 'SCHEDULE'): void {
    this.db.prepare(`
      UPDATE queue_jobs
      SET status = 'PENDING', attempts = MAX(0, attempts - 1), deferral_reason = ?, deferred_at = ?, scheduled_by = ?, scheduled_at = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(reason || 'Postponed by schedule', new Date().toISOString(), kind, runAt.toISOString(), id);
  }

  // --- Migration Tasks ---
  /** @param sourceSite The site a historical migration reads its records from (`connectionSiteKey`): their keys mean nothing on another one. */
  createMigrationTask(task: MigrationTask, sourceSite?: string): void {
    this.db.prepare(`
      INSERT INTO migration_tasks (
        id, integration_id, kind, direction, query, total_items, processed_items,
        success_items, failed_items, status, errors, diagnostics, source_site, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(
      task.id,
      task.integrationId,
      task.kind ?? 'MIGRATION',
      task.direction,
      task.query || null,
      task.totalItems || 0,
      task.processedItems || 0,
      task.successItems || 0,
      task.failedItems || 0,
      task.status,
      task.errors ? JSON.stringify(task.errors) : '[]',
      task.diagnostics ? JSON.stringify(task.diagnostics) : '[]',
      sourceSite ?? null
    );
  }

  updateMigrationProgress(
    id: string,
    update: {
      processedItems?: number;
      successItems?: number;
      failedItems?: number;
      status?: string;
      errors?: string[];
      diagnostics?: any[];
      totalItems?: number;
    }
  ): void {
    const fields: string[] = ['updated_at = CURRENT_TIMESTAMP'];
    const params: any[] = [];

    if (update.totalItems !== undefined) {
      fields.push('total_items = ?');
      params.push(update.totalItems);
    }
    if (update.processedItems !== undefined) {
      fields.push('processed_items = ?');
      params.push(update.processedItems);
    }
    if (update.successItems !== undefined) {
      fields.push('success_items = ?');
      params.push(update.successItems);
    }
    if (update.failedItems !== undefined) {
      fields.push('failed_items = ?');
      params.push(update.failedItems);
    }
    if (update.status !== undefined) {
      fields.push('status = ?');
      params.push(update.status);
    }
    if (update.errors !== undefined) {
      fields.push('errors = ?');
      params.push(JSON.stringify(update.errors));
    }
    if (update.diagnostics !== undefined) {
      fields.push('diagnostics = ?');
      params.push(JSON.stringify(update.diagnostics));
    }

    params.push(id);
    this.db.prepare(`UPDATE migration_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  }

  private migrationTaskFromRow(r: any): MigrationTask {
    return {
      id: r.id,
      integrationId: r.integration_id,
      kind: r.kind ?? 'MIGRATION',
      direction: r.direction,
      query: r.query,
      totalItems: r.total_items,
      processedItems: r.processed_items,
      successItems: r.success_items,
      failedItems: r.failed_items,
      status: r.status,
      errors: r.errors ? JSON.parse(r.errors) : [],
      diagnostics: r.diagnostics ? JSON.parse(r.diagnostics) : [],
      itemsStored: r.source_site !== null,
      listed: r.listed_at !== null,
      pauseReason: r.status === 'PAUSED' ? r.pause_reason ?? undefined : undefined,
      resumable: r.resumable === 1,
      retryableItems: r.status === 'COMPLETED' ? r.retryable : 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  getMigrationTask(id: string): MigrationTask | null {
    const row = this.db.prepare(`${MIGRATION_TASK_SQL} WHERE t.id = ?`).get(id);
    return row ? this.migrationTaskFromRow(row) : null;
  }

  /** The newest 50 tasks and every older one that is not finished: a PAUSED migration waits for the operator (JFSHD-164). */
  getAllMigrationTasks(): MigrationTask[] {
    return this.db.prepare(`${MIGRATION_TASK_SQL} WHERE t.status NOT IN ${FINISHED_MIGRATION_SQL}
      OR t.id IN (SELECT id FROM migration_tasks ORDER BY created_at DESC LIMIT 50) ORDER BY t.created_at DESC`).all().map(row => this.migrationTaskFromRow(row));
  }

  /** The site a historical migration reads its records from; null for a task of an older version or a link reconcile. */
  getMigrationSourceSite(id: string): string | null {
    return (this.db.prepare('SELECT source_site FROM migration_tasks WHERE id = ?').get(id) as { source_site: string | null } | undefined)?.source_site ?? null;
  }

  /** Whether a migration task (either kind) of the integration is RUNNING, PAUSING or CANCELLING, that is, not stopped yet. */
  hasRunningMigration(integrationId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM migration_tasks WHERE integration_id = ? AND status IN ${ACTIVE_MIGRATION_SQL} LIMIT 1`).get(integrationId));
  }

  /**
   * Whether a link reconcile (a RECONCILE migration task) of the integration is RUNNING or CANCELLING; the rule must not
   * be enabled then.
   */
  hasRunningReconcile(integrationId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM migration_tasks WHERE integration_id = ? AND kind = 'RECONCILE' AND status IN ('RUNNING', 'CANCELLING') LIMIT 1").get(integrationId));
  }

  /**
   * Marks a task that is asked to stop: PAUSING (with its reason) only over RUNNING, CANCELLING also over PAUSING, never
   * over a status the run already ended with. The run writes PAUSED or CANCELLED when its current operation ends. Returns
   * whether the row changed.
   */
  markMigrationStopping(id: string, status: 'PAUSING' | 'CANCELLING', pauseReason?: MigrationPauseReason): boolean {
    return this.db.prepare(`UPDATE migration_tasks SET status = ?, pause_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status IN ${status === 'PAUSING' ? "('RUNNING')" : "('RUNNING', 'PAUSING')"}`).run(status, pauseReason ?? null, id).changes > 0;
  }

  /** Adds listed records to a migration's item list, in order; one that is already on it stays as it is. */
  addMigrationItems(taskId: string, keys: string[]): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO migration_items (task_id, item_key) VALUES (?, ?)');
    this.db.transaction(() => { for (const key of keys) insert.run(taskId, key); })();
  }

  /** Marks a migration's item list as complete; from then on its length is the task's exact total. */
  completeMigrationListing(taskId: string): void {
    this.db.prepare(`UPDATE migration_tasks SET listed_at = ?, total_items = (SELECT COUNT(*) FROM migration_items WHERE task_id = migration_tasks.id),
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(new Date().toISOString(), taskId);
  }

  /** The key of the next record of a migration that has no outcome yet, or null when none is left. */
  nextMigrationItem(taskId: string): string | null {
    const row = this.db.prepare("SELECT item_key FROM migration_items WHERE task_id = ? AND status = 'PENDING' ORDER BY id LIMIT 1").get(taskId);
    return (row as { item_key: string } | undefined)?.item_key ?? null;
  }

  /** Records the outcome of one record and counts it on the task, together, so the counters always match the item list. */
  finishMigrationItem(taskId: string, key: string, outcome: { status: MigrationItemDiagnostic['status']; reason: string }): void {
    this.db.transaction(() => {
      const { changes } = this.db.prepare("UPDATE migration_items SET status = ?, reason = ?, finished_at = ? WHERE task_id = ? AND item_key = ? AND status = 'PENDING'")
        .run(outcome.status, outcome.reason, new Date().toISOString(), taskId, key);
      if (!changes) return;
      this.db.prepare(`UPDATE migration_tasks SET processed_items = processed_items + 1, success_items = success_items + ?, failed_items = failed_items + ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(outcome.status === 'SYNCED' ? 1 : 0, outcome.status === 'FAILED' ? 1 : 0, taskId);
    })();
  }

  /**
   * Puts a stopped migration back to RUNNING: a resume of a task that can go on, or with `retryFailed` a completed one whose
   * failed records lose their outcome. The errors of what is done again are dropped: those of the failed records, or of a
   * listing that failed, and else the one that ended a FAILED run. The records of an unfinished listing go too: some may
   * not match the query any more. Returns how many records are left (0 when they are still to be listed), or null,
   * changing nothing, when the task is not in that state.
   */
  reopenMigrationTask(taskId: string, retryFailed: boolean): number | null {
    return this.db.transaction(() => {
      const task = this.getMigrationTask(taskId);
      if (!task || !(retryFailed ? task.retryableItems : task.resumable)) return null;
      if (retryFailed) {
        const { changes } = this.db.prepare("UPDATE migration_items SET status = 'PENDING', reason = NULL, finished_at = NULL WHERE task_id = ? AND status = 'FAILED'").run(taskId);
        this.db.prepare("UPDATE migration_tasks SET processed_items = processed_items - ?, failed_items = failed_items - ? WHERE id = ?").run(changes, changes, taskId);
      }
      if (!task.listed) this.db.prepare('DELETE FROM migration_items WHERE task_id = ?').run(taskId);
      this.db.prepare("UPDATE migration_tasks SET status = 'RUNNING', pause_reason = NULL, errors = CASE WHEN ? THEN '[]' WHEN status = 'FAILED' THEN json_remove(errors, '$[#-1]') ELSE errors END, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(retryFailed || !task.listed ? 1 : 0, taskId);
      return (this.db.prepare("SELECT COUNT(*) AS n FROM migration_items WHERE task_id = ? AND status = 'PENDING'").get(taskId) as { n: number }).n;
    })();
  }

  /**
   * One page of a migration's item list in processing order, at most `limit` items after the item `after`. `query` matches
   * the record or its reason, ignoring case.
   */
  listMigrationItems(taskId: string, options: { limit: number; after?: number; status?: MigrationItem['status']; query?: string }): MigrationItem[] {
    const clauses = ['i.task_id = ?', 'i.id > ?'];
    const params: Array<string | number> = [taskId, options.after ?? 0];
    if (options.status) { clauses.push('i.status = ?'); params.push(options.status); }
    if (options.query) {
      const like = `%${escapeLike(options.query)}%`;
      clauses.push(`(${MIGRATION_ITEM_LABEL_SQL} LIKE ? ESCAPE '\\' OR i.reason LIKE ? ESCAPE '\\')`);
      params.push(like, like);
    }
    return this.db.prepare(`SELECT i.id, ${MIGRATION_ITEM_LABEL_SQL} AS itemKey, i.status, i.reason, i.finished_at AS timestamp
      FROM migration_items i JOIN migration_tasks t ON t.id = i.task_id WHERE ${clauses.join(' AND ')} ORDER BY i.id LIMIT ?`)
      .all(...params, options.limit) as MigrationItem[];
  }

  /**
   * Ids of the links an operator removed (unlink or retire, answered 2xx), from the admin audit log, for every rule. The
   * audit hook records the `:linkId` path parameter in the entry's summary. Reconcile drops pairing tokens of these links.
   */
  auditedRemovedLinkIds(): Set<string> {
    const rows = this.db.prepare(`SELECT diff_summary FROM admin_audit_logs
      WHERE action IN ('link.unlink', 'link.retire') AND outcome BETWEEN 200 AND 299 AND diff_summary IS NOT NULL`).all() as Array<{ diff_summary: string }>;
    const ids = new Set<string>();
    for (const row of rows) {
      try {
        const linkId = JSON.parse(row.diff_summary)?.linkId;
        if (typeof linkId === 'string' && linkId) ids.add(linkId);
      } catch { /* an unreadable summary names no link */ }
    }
    return ids;
  }

  /** The pairs (`JIRAKEY|freshId`, key upper-cased) the integration's successful UNLINK log entries name (unlink and retire). */
  unlinkedPairs(integrationId: string): Set<string> {
    const rows = this.db.prepare(`SELECT jira_key, fresh_id FROM sync_logs WHERE integration_id = ? AND action = 'UNLINK' AND status = 'SUCCESS'
      AND jira_key IS NOT NULL AND fresh_id IS NOT NULL`).all(integrationId) as Array<{ jira_key: string; fresh_id: number }>;
    return new Set(rows.map(row => `${String(row.jira_key).toUpperCase()}|${Number(row.fresh_id)}`));
  }

  /** Deletes a migration task with its items unless it is RUNNING, PAUSING or CANCELLING (all answer 'RUNNING': the task has not stopped). */
  deleteMigrationTask(id: string): 'NOT_FOUND' | 'RUNNING' | 'DELETED' {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT status IN ${ACTIVE_MIGRATION_SQL} AS active FROM migration_tasks WHERE id = ?`).get(id) as { active: number } | undefined;
      if (!row) return 'NOT_FOUND';
      if (row.active) return 'RUNNING';
      this.db.prepare('DELETE FROM migration_tasks WHERE id = ?').run(id);
      return 'DELETED';
    })();
  }

  clearMigrationTasks(): number {
    const res = this.db.prepare(`DELETE FROM migration_tasks WHERE status IN ${FINISHED_MIGRATION_SQL}`).run();
    return res.changes;
  }

  /**
   * Per-day aggregates of sync_logs for the last `days` UTC calendar days, oldest first, ending today.
   * Days without log entries are zero-filled. A day is `date(created_at)`; runs are counted by distinct run_id.
   * `syncedItems` counts distinct entities (Jira key, else Freshworks id) with a SUCCESS entry that day.
   * `failedRuns` counts the runs whose latest attempt has a FAILED entry (the run status Activity logs show:
   * LOG_GRADE_EXPR over all of the run's entries), each on the day of its newest entry. A run that succeeded on a retry
   * is not failed, and a failed run with entries on several days is failed once, as in the Failed list of Activity logs.
   * `runs` still counts a run on every day it has an entry.
   */
  getDailyStats(days: number): DailyStatsDay[] {
    const rows = this.db.prepare(`
      WITH since AS (SELECT date('now', ?) AS day),
      failed AS (
        SELECT date(MAX(created_at)) AS day FROM sync_logs
        WHERE run_id IN (SELECT run_id FROM sync_logs WHERE status = 'FAILED')
        GROUP BY run_id
        HAVING ${LOG_GRADE_EXPR} % 4 = 2 AND MAX(created_at) >= (SELECT day FROM since)
      ),
      failed_days AS (SELECT day, COUNT(*) AS failedRuns FROM failed GROUP BY day),
      counts AS (
        SELECT date(created_at) AS day,
          COUNT(DISTINCT run_id) AS runs,
          COUNT(DISTINCT CASE WHEN status = 'SUCCESS' THEN COALESCE(jira_key, 'fresh:' || fresh_id) END) AS syncedItems,
          SUM(status IN ('SUCCESS', 'FAILED')) AS syncs,
          SUM(status = 'FAILED') AS failedSyncs,
          COUNT(DISTINCT CASE WHEN direction = 'JIRA_TO_FRESH' THEN run_id END) AS jiraToFresh,
          COUNT(DISTINCT CASE WHEN direction = 'FRESH_TO_JIRA' THEN run_id END) AS freshToJira
        FROM sync_logs
        WHERE created_at >= (SELECT day FROM since)
        GROUP BY day
      )
      SELECT counts.*, COALESCE(failed_days.failedRuns, 0) AS failedRuns
      FROM counts LEFT JOIN failed_days USING (day)
    `).all(`-${days - 1} days`) as Array<DailyStatsDay & { day: string }>;
    const byDay = new Map(rows.map(({ day, ...counts }) => [day, counts]));
    const today = (this.db.prepare("SELECT date('now') AS today").get() as { today: string }).today;
    const result: DailyStatsDay[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(Date.parse(`${today}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10);
      result.push({ date, runs: 0, failedRuns: 0, syncedItems: 0, syncs: 0, failedSyncs: 0, jiraToFresh: 0, freshToJira: 0, ...byDay.get(date) });
    }
    return result;
  }

  /**
   * Queue jobs finished per UTC hour over the last `hours` hours, oldest first, ending with the current hour.
   * A finished job is a COMPLETED or FAILED row, bucketed by `updated_at`; hours without one are zero-filled.
   * COMPLETED rows are purged after the completed-job retention (24 h by default), which bounds the history.
   */
  getQueueHourlyStats(hours: number): QueueHourlyStats[] {
    const rows = this.db.prepare(`
      SELECT strftime('%Y-%m-%dT%H:00:00Z', updated_at) AS hour,
        SUM(status = 'COMPLETED') AS completed,
        SUM(status = 'FAILED') AS failed
      FROM queue_jobs
      WHERE status IN ('COMPLETED', 'FAILED') AND updated_at >= strftime('%Y-%m-%d %H:00:00', 'now', ?)
      GROUP BY hour
    `).all(`-${hours - 1} hours`) as QueueHourlyStats[];
    const byHour = new Map(rows.map(row => [row.hour, row]));
    const current = Date.parse((this.db.prepare("SELECT strftime('%Y-%m-%dT%H:00:00Z', 'now') AS hour").get() as { hour: string }).hour);
    const result: QueueHourlyStats[] = [];
    for (let i = hours - 1; i >= 0; i--) {
      const hour = new Date(current - i * 3_600_000).toISOString().replace('.000Z', 'Z');
      const row = byHour.get(hour);
      result.push({ hour, completed: row?.completed ?? 0, failed: row?.failed ?? 0 });
    }
    return result;
  }

  /** Cheap liveness probe: throws when the database cannot answer a trivial query. */
  ping(): void {
    this.db.prepare('SELECT 1').get();
  }

  /**
   * Size of the SQLite main file (allocated pages) and of its write-ahead log in bytes.
   * `walBytes` is null for an in-memory database or when the WAL file does not exist.
   */
  getStorageInfo(): { sizeBytes: number; walBytes: number | null } {
    const pageSize = this.db.pragma('page_size', { simple: true }) as number;
    const pageCount = this.db.pragma('page_count', { simple: true }) as number;
    let walBytes: number | null = null;
    if (!this.db.memory) {
      try { walBytes = fs.statSync(`${this.db.name}-wal`).size; } catch { walBytes = null; }
    }
    return { sizeBytes: pageSize * pageCount, walBytes };
  }

  /** Queue job counts grouped by status and type; only groups that exist are returned. */
  getQueueJobGroups(): Array<{ status: string; type: string; count: number }> {
    return this.db.prepare('SELECT status, type, COUNT(*) AS count FROM queue_jobs GROUP BY status, type ORDER BY status, type').all() as Array<{ status: string; type: string; count: number }>;
  }

  /**
   * Per integration (null: none) the age in whole seconds of its oldest PENDING job that is already due; [] when none is.
   * Index probes only, like a claim: health and metrics ask on the event loop.
   */
  getOldestDueJobAges(nowMs: number = Date.now()): Array<{ integrationId: string | null; ageSeconds: number }> {
    const oldest = this.db.prepare(`SELECT MIN(scheduled_at) AS at FROM queue_jobs
      WHERE status = 'PENDING' AND priority = @tier AND integration_id IS @integrationId AND scheduled_at <= @now`);
    const now = new Date(nowMs).toISOString();
    const ages = new Map<string | null, number>();
    for (const tier of this.pendingTiers()) {
      for (const integrationId of this.pendingIntegrations(tier)) {
        const { at } = oldest.get({ tier, integrationId, now }) as { at: string | null };
        // Rows written by SQLite defaults use "YYYY-MM-DD HH:MM:SS" (UTC) instead of ISO.
        const ms = at ? Date.parse(at.includes('T') ? at : `${at.replace(' ', 'T')}Z`) : NaN;
        if (Number.isFinite(ms)) ages.set(integrationId, Math.max(ages.get(integrationId) ?? 0, Math.floor((nowMs - ms) / 1000)));
      }
    }
    return [...ages].map(([integrationId, ageSeconds]) => ({ integrationId, ageSeconds }));
  }

  getStats(): DashboardStats {
    const syncLinks = (this.db.prepare('SELECT COUNT(*) as count FROM sync_links').get() as any)?.count || 0;
    const syncedTasks = (this.db.prepare('SELECT COUNT(*) as count FROM synced_tasks').get() as any)?.count || 0;
    const queuePending = (this.db.prepare("SELECT COUNT(*) as count FROM queue_jobs WHERE status IN ('PENDING', 'PROCESSING')").get() as any)?.count || 0;
    const queueFailed = (this.db.prepare("SELECT COUNT(*) as count FROM queue_jobs WHERE status = 'FAILED'").get() as any)?.count || 0;
    const successLogs = (this.db.prepare("SELECT COUNT(*) as count FROM sync_logs WHERE status = 'SUCCESS'").get() as any)?.count || 0;
    const errorLogs = (this.db.prepare("SELECT COUNT(*) as count FROM sync_logs WHERE status = 'FAILED'").get() as any)?.count || 0;
    const activeIntegrations = (this.db.prepare("SELECT COUNT(*) as count FROM integrations WHERE enabled = 1").get() as any)?.count || 0;

    return {
      syncLinksCount: syncLinks,
      syncedTasksCount: syncedTasks,
      queuePendingCount: queuePending,
      queueFailedCount: queueFailed,
      successLogsCount: successLogs,
      errorLogsCount: errorLogs,
      activeIntegrationsCount: activeIntegrations
    };
  }

  /**
   * Delete expired finished queue jobs, old sync logs and resolved creation intents in bounded batches.
   * PENDING/PROCESSING jobs are never touched. Timestamps are compared directly (so the indexes apply):
   * every writer of `sync_logs.created_at`, `queue_jobs.updated_at` and `creation_intents.created_at`
   * uses CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS'), the same text format as the cutoff.
   * An intent is purged only once resolved (`remote_result` stored) and its source is linked; unresolved
   * and rejected intents are operator/retry state and stay.
   */
  purgeExpired(options: { completedJobsHours: number; failedJobsDays: number; logsDays: number }, now: Date = new Date()): { completedJobs: number; failedJobs: number; logs: number; creationIntents: number; migrationItems: number } {
    const BATCH = 5000;
    const cutoff = (ms: number) => new Date(now.getTime() - ms).toISOString().slice(0, 19).replace('T', ' ');
    const purge = (table: string, column: string, where: string, cutoffValue: string): number => {
      const stmt = this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE ${where}${column} < ? LIMIT ${BATCH})`);
      let total = 0;
      for (;;) {
        const deleted = stmt.run(cutoffValue).changes;
        total += deleted;
        if (deleted < BATCH) return total;
      }
    };
    const result = {
      completedJobs: purge('queue_jobs', 'updated_at', "status = 'COMPLETED' AND ", cutoff(options.completedJobsHours * 3600_000)),
      failedJobs: purge('queue_jobs', 'updated_at', "status = 'FAILED' AND ", cutoff(options.failedJobsDays * 86400_000)),
      logs: purge('sync_logs', 'created_at', '', cutoff(options.logsDays * 86400_000)),
      creationIntents: purge('creation_intents', 'created_at', `remote_result IS NOT NULL AND (
        (direction = 'JIRA_TO_FRESH' AND EXISTS (SELECT 1 FROM sync_links WHERE sync_links.jira_connection_id = creation_intents.source_connection_id AND sync_links.jira_issue_key = creation_intents.source_id))
        OR (direction = 'FRESH_TO_JIRA' AND EXISTS (SELECT 1 FROM sync_links WHERE sync_links.fresh_connection_id = creation_intents.source_connection_id AND sync_links.fresh_ticket_id = CAST(creation_intents.source_id AS INTEGER)))
      ) AND `, cutoff(options.failedJobsDays * 86400_000)),
      // The items of a finished migration are its per-record log; the task row with its counters stays.
      migrationItems: purge('migration_items', `(SELECT updated_at FROM migration_tasks WHERE id = migration_items.task_id AND status IN ${FINISHED_MIGRATION_SQL})`, '',
        cutoff(options.logsDays * 86400_000))
    };
    if (result.completedJobs + result.failedJobs + result.logs + result.creationIntents + result.migrationItems > 0 && this.db.name !== ':memory:') {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    }
    return result;
  }

  /** Creates a dashboard session row, pruning expired sessions and capping active rows at `maxSessions`. */
  createSession(tokenHash: string, tokenDigest: string, createdAt: number, expiresAt: number, maxSessions: number = 100): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(createdAt);
      this.db.prepare(
        'INSERT OR REPLACE INTO sessions (token_hash, token_digest, created_at, expires_at) VALUES (?, ?, ?, ?)'
      ).run(tokenHash, tokenDigest, createdAt, expiresAt);
      this.db.prepare(
        `DELETE FROM sessions WHERE token_hash NOT IN (
          SELECT token_hash FROM sessions ORDER BY created_at DESC, rowid DESC LIMIT ?
        )`
      ).run(Math.max(1, maxSessions));
    })();
  }

  /** Returns true when an unexpired session exists for the given token hash and management token digest. */
  hasValidSession(tokenHash: string, tokenDigest: string, nowMs: number): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND token_digest = ? AND expires_at > ?')
        .get(tokenHash, tokenDigest, nowMs)
    );
  }

  /** Revokes a single dashboard session by its token hash. */
  deleteSession(tokenHash: string): boolean {
    return this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash).changes > 0;
  }

  /** Deletes expired sessions (and sessions bound to older management tokens when `currentTokenDigest` is given). */
  purgeExpiredSessions(nowMs: number, currentTokenDigest?: string): number {
    if (currentTokenDigest) {
      return this.db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR token_digest != ?')
        .run(nowMs, currentTokenDigest).changes;
    }
    return this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowMs).changes;
  }

  /** Online backup into `dest` (better-sqlite3 backup API); safe while writes continue. */
  backupTo(dest: string) {
    return this.db.backup(dest);
  }

  /** Path of the database file (`:memory:` for an in-memory database). */
  get filePath(): string {
    return this.db.name;
  }

  /** Whether stored credentials are encrypted with SETTINGS_ENCRYPTION_KEY. */
  get hasEncryptionKey(): boolean {
    return this.settingsKey !== null;
  }

  close(): void {
    this.db.close();
  }

  // --- Debug trace file context (JFSHD-213, Project Pitfalls §48): read-only lookups by record, link or job id (§27) ---

  /**
   * The queue jobs with one of `match.dedupKeys` (`idx_queue_dedup`) or `match.ids` (primary key), newest update first:
   * at most `limit`, and how many match. Never the payload. With `wait`, each row carries its holds from the same SQL as
   * listQueueJobs and its `hold` filter (`LIVE_HOLD_SQL`, `STORED_HOLD_SQL`, `READY_SQL`, `SCHEDULE_APPLIES_SQL`); they
   * mean something for PENDING rows only. Reads only.
   */
  listQueueJobsByKeys(match: { dedupKeys: string[]; ids: string[] }, limit: number, wait?: QueueWaitSql): { jobs: QueueListRow[]; total: number } {
    const params: Record<string, unknown> = {
      keys: JSON.stringify(match.dedupKeys), ids: JSON.stringify(match.ids), limit, ...(wait ? queueWaitParams(wait) : {})
    };
    const matched = `SELECT rowid FROM queue_jobs WHERE dedup_key IN (SELECT value FROM json_each(@keys))
      UNION SELECT rowid FROM queue_jobs WHERE id IN (SELECT value FROM json_each(@ids))`;
    const rows = this.db.prepare(`SELECT ${QUEUE_LIST_COLUMNS}
      FROM queue_jobs WHERE rowid IN (${matched}) ORDER BY updated_at DESC, id LIMIT @limit`).all(params) as any[];
    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM (${matched})`).get(params) as { count: number }).count;
    // The holds of the returned rows only, as listQueueJobs does, in the same synchronous call.
    const flagsById = new Map<string, any>();
    if (wait && rows.length) {
      for (const flags of this.db.prepare(`SELECT id${queueHoldColumns()} FROM queue_jobs WHERE id IN (SELECT value FROM json_each(@rowIds))`)
        .all({ ...params, rowIds: JSON.stringify(rows.map(row => row.id)) }) as any[]) flagsById.set(flags.id, flags);
    }
    const jobs = rows.map(row => queueListRow(row, wait ? queueHoldsOf(flagsById.get(row.id) ?? {}) : undefined));
    return { jobs, total };
  }

  /** The ignored_records row of one record under one rule (its unique index); null when the record is not ignored there. */
  getIgnoredRecord(integrationId: string, provider: IgnoredRecord['provider'], recordId: string): IgnoredRecord | null {
    const row = this.db.prepare('SELECT * FROM ignored_records WHERE integration_id = ? AND provider = ? AND record_id = ?')
      .get(integrationId, provider, recordId) as any;
    return row ? {
      id: row.id, integrationId: row.integration_id, provider: row.provider, connectionId: row.connection_id, recordId: row.record_id,
      jiraIssueId: row.jira_issue_id ?? undefined, counterpart: row.counterpart ?? undefined, reason: row.reason ?? undefined,
      createdAt: `${String(row.created_at).replace(' ', 'T')}Z`
    } : null;
  }
}
