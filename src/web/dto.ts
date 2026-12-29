// Shapes of the API responses the dashboard reads. Types the server shares live in src/types/index.ts (no
// imports, safe for browser code); import them with `import type` only.
export type {
  AdminAuditEntry, AdminAuditPage, AdminAuthMode, BulkPreviewRecords, BulkPreviewRow, ConnectionDependencies, ConnectionDependencyRule, ConnectionDiagnostics, DailyStatsDay, DiagnosticCheck, DiagnosticStatus, DashboardStats, ErrorCategory, FreshResolveField, HealthPollingRow, HealthReport, IgnoredRecord, InboxDetails, InboxGroup, InboxIntent, InboxJob, InboxJobGroup, InboxJobGroupPage, InboxJobGroups, InboxLink, InboxMetadataItem, InboxPollingItem,
  InboxRuleItem, InboxSummary, InboxSystemItem, IntegrationRevision, IntegrationRevisionsPage, IntegrationListResponse, IntegrationRule, IntegrationSummary, InvalidIntegration, JiraCreateMetaFieldInfo, JiraCreateMetaResult, JiraTransitionField, JiraTransitionPath, LinkDetails, LinkedSweepConfig, LinkedSweepStatus, LinkPendingItem, LinkRow, LinkRunSummary,
  JqlTestResult, LinkSideState, LinkState, MaintenanceHold, MaintenanceResumeMode, MaintenanceWindow, MaintenanceWindowPreview, MaintenanceWindowRequest, MaintenanceWindowsResponse, MaintenanceWindowTimeError, MetadataCatalogue, MetadataCatalogueState, MetadataCheck, MetadataCheckResponse, MetadataFinding, MigrationItem, MigrationItemDiagnostic, MigrationItemsPage,
  PendingWork, PollingCoverage, PollingScan, PollingState, QueueHoldKind, QueueHourlyStats, QueueJob, QueueJobHold, QueueJobWait, QueueListJob, QueueTier, RevisionKind, RuleChange, RuleFolder, RuleOrganization, RoutingCheckResult, RoutingCheckRule, RoutingCheckStep, RoutingHolder, RoutingOutcome, PairLinkResponse, PairLinkRow, PairLinkStatus, PreviewConflict, RulePreviewResult, SettingSource, SyncLog, SyncLogRun, SyncLogStatus, TriggerFiltersConfig,
  TraceDetail, TraceKind, TraceLevel, TraceLine, TraceOutcome, TracePage, TraceRetentionConfig, TraceStoreStatus, TraceSummary, TriggerFiltersListOrScope,
} from '../types/index.js';
import type { MaintenanceHold, MigrationTask as StoredMigrationTask } from '../types/index.js';

/** A task of GET /api/migration/tasks; a running one that waits for maintenance says what holds it. */
export type MigrationTask = StoredMigrationTask & { maintenance?: MaintenanceHold };

/** One toast of the notification stack. */
export interface Toast {
  id: string;
  text: string;
  type: string;
}

/** Body of POST /api/integrations/:id/links. */
export interface LinkRequest {
  jiraKey: string;
  freshTicketId: number;
  initialDirection: string;
  pairingArtifacts: boolean;
  allowSubtaskMirroring?: boolean;
}

/** Response of POST /api/integrations/:id/links (a 409 with `subtasks` asks to confirm sub-task mirroring). */
export interface LinkResponse {
  link?: { id: string; jiraIssueKey: string; freshTicketId: number };
  jobId?: string;
  warnings?: string[];
  subtasks?: number;
  tasks?: number;
  error?: string;
  /** The queued initial sync waits for maintenance. */
  maintenance?: MaintenanceHold;
}

/** Response of POST /api/integrations/:id/reconcile-links: 202 with the RUNNING reconcile task, or a refusal (JFSHD-134). */
export interface ReconcileResponse {
  success?: boolean;
  task?: MigrationTask;
  error?: string;
}

/**
 * Response of POST /api/integrations/:id/creation-intents/reject. A 409 with `found` names the records that contain the
 * marker; one with `searchIncomplete` asks to confirm that the operator searched for the marker.
 */
export interface RejectIntentResponse {
  success?: boolean;
  queued?: boolean;
  markerSearch?: 'none-found' | 'skipped';
  failedJobsRemoved?: number;
  found?: Array<{ freshTicketId?: number; jiraKey?: string }>;
  searchIncomplete?: boolean;
  pausedUntil?: string;
  error?: string;
  /** The queued sync waits for maintenance. */
  maintenance?: MaintenanceHold;
}

/**
 * A connection as GET /api/connections returns it: no secrets, plus the rules that use it. One whose stored configuration
 * cannot be read has no `config`, `unreadable: true` and the fixed reason as `error`.
 */
export interface PublicConnection {
  id: string;
  name: string;
  type: 'jira' | 'fresh';
  createdAt: string;
  updatedAt: string;
  usedBy: Array<{ id: string; name: string }>;
  unreadable?: true;
  error?: string;
  config?: {
    baseUrl?: string;
    email?: string;
    serviceAccountId?: string;
    cloudId?: string;
    platform?: string;
    domain?: string;
    serviceAgentId?: string | number;
    /** Freshworks only: the IANA time zone of dates; absent means UTC. */
    dateTimezone?: string;
  };
}

/** An alert destination as GET /api/notifications returns it (the webhook URL only masked). */
export interface NotificationRecord {
  id: string;
  name: string;
  enabled: boolean;
  channel: string;
  webhookConfigured: boolean;
  webhookUrlMasked?: string;
  apiKeyConfigured?: boolean;
  apiKeyMasked?: string;
  opsgenieRegion?: 'US' | 'EU' | 'JSM';
  notifyOnFailure: boolean;
  notifyOnPermanentFailOnly: boolean;
  /** The sync rules whose failures it receives; empty = every rule. May hold ids of deleted rules, which match nothing. */
  integrationIds: string[];
  includeSystemAlerts: boolean;
  /** GENERIC_WEBHOOK: whether requests are signed. The secret itself is never returned. */
  signingSecretConfigured?: boolean;
}

/** Response of GET and POST /api/settings/backup. */
export interface BackupStatus {
  config: { enabled: boolean; intervalHours: number; keep: number };
  supported: boolean;
  downloadAllowed: boolean;
  directory: string;
  running: boolean;
  lastError: string | null;
  backups: Array<{ name: string; size: number; createdAt: string }>;
  [key: string]: unknown;
}
