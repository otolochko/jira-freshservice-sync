export type SyncDirection = 'BIDIRECTIONAL' | 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

export type FreshPlatform = 'freshservice' | 'freshdesk';

export type ConflictResolution = 'LAST_WINS' | 'JIRA_WINS' | 'FRESH_WINS';

export type NotificationChannel = 'SLACK' | 'TEAMS' | 'TEAMS_WORKFLOW' | 'DISCORD' | 'OPSGENIE' | 'GENERIC_WEBHOOK';
export type OpsgenieRegion = 'US' | 'EU' | 'JSM';

export interface NotificationConfig {
  enabled: boolean;
  channel: NotificationChannel;
  webhookUrl: string;
  notifyOnFailure: boolean;
  notifyOnPermanentFailOnly: boolean; // only notify when queue attempts exhausted
  /** OPSGENIE only: API key of an Opsgenie / JSM Operations API integration (GenieKey). A secret: never returned by the API. */
  apiKey?: string;
  /** OPSGENIE only: which Alerts API receives the alert (default US). */
  opsgenieRegion?: OpsgenieRegion;
  /**
   * The sync rules whose failures this destination receives; omitted or empty = every rule. The id of a deleted rule
   * stays in the list and matches nothing (emptying the list would widen the destination to every rule).
   */
  integrationIds?: string[];
  /** Whether alerts that belong to no sync rule (server crash, failed database backup) are delivered; omitted = true. */
  includeSystemAlerts?: boolean;
  /** GENERIC_WEBHOOK only: key of the HMAC-SHA256 request signature. A secret: never returned by the API. */
  signingSecret?: string;
}

/** A saved failure-alert destination. Webhook URLs must be redacted in API responses. */
export interface AlertNotification extends NotificationConfig {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface JiraConfig {
  baseUrl: string;
  email: string;
  apiToken: string;
  serviceAccountId?: string; // accountId of the bot user to avoid echo loops
  /**
   * Set only by the server (from the site's `/_edge/tenant_info`) for scoped API tokens, which service accounts
   * must use: REST calls then go through https://api.atlassian.com/ex/jira/{cloudId}. `baseUrl` stays the site URL.
   */
  cloudId?: string;
}

export interface FreshConfig {
  platform: FreshPlatform;
  domain: string; // e.g. "mycompany.freshservice.com"
  apiKey: string;
  serviceAgentId?: number; // ID of the bot agent in Freshworks to avoid echo loops
  /** IANA time zone in which a Freshworks date with a time is a calendar day (JFSHD-206); absent means UTC. */
  dateTimezone?: string;
}

/** A named Jira site. `config` holds the credentials and is never returned by the API. */
export interface JiraConnection {
  id: string;
  name: string;
  type: 'jira';
  config: JiraConfig;
  createdAt: string;
  updatedAt: string;
}

/** A named Freshservice or Freshdesk account. `config` holds the credentials and is never returned by the API. */
export interface FreshConnection {
  id: string;
  name: string;
  type: 'fresh';
  config: FreshConfig;
  createdAt: string;
  updatedAt: string;
}

export type Connection = JiraConnection | FreshConnection;

export interface ValueMapping {
  from: string;
  to: string;
}

export interface StatusMappingItem {
  jiraStatus: string;
  freshStatus: number | string;
  direction?: SyncDirection;
  isCreationDefault?: boolean; // Set as default status only when creating
}

export interface PriorityMappingItem {
  jiraPriority: string;
  freshPriority: number | string;
  direction?: SyncDirection;
}

export interface UserMappingItem {
  jiraAccountId: string;
  jiraEmail?: string;
  jiraDisplayName?: string;
  freshUserId: number;
  freshEmail?: string;
  freshName?: string;
}

export interface UserSyncConfig {
  autoMapByEmail: boolean;
  userMappings: UserMappingItem[];
  fallbackJiraAccountId?: string;
  fallbackFreshUserId?: number;
}

export interface IssueLinkingConfig {
  syncRemoteLinks: boolean; // Create clickable remote link in Jira with Freshworks icon & URL
  jiraCustomFieldForFreshLink?: string; // e.g. customfield_10050
  freshCustomFieldForJiraLink?: string; // e.g. jira_issue_link
}

export interface SubtaskSyncConfig {
  enabled: boolean;
  jiraSubtaskTypeName?: string; // e.g. "Sub-task"
  direction?: SyncDirection;
}

/** A Freshworks field and the fixed text written to it when a ticket is resolved or closed, or updated while it is. */
export interface FreshResolveField {
  /** Freshworks field name, classified like a field-mapping target (`resolution_notes`, `custom_fields.x`). */
  field: string;
  /** Fixed text; `{{jiraKey}}` is replaced with the linked Jira issue key. */
  value: string;
}

/** A field sent with the Jira transition into `jiraStatus` (Freshworks -> Jira updates and creations). */
export interface JiraTransitionField {
  /** Destination Jira status name, case-insensitive. Applies to every transition into it, intermediate steps included. */
  jiraStatus: string;
  /** Jira field id as on the transition screen: `resolution`, `assignee`, `customfield_10116`. */
  field: string;
  /** Text shaped by the transition screen's field schema; a JSON object or array is sent as is. `{{freshId}}` is replaced with the ticket id. */
  value: string;
}

/** Intermediate statuses walked, in order, when the Jira workflow has no direct transition into `jiraStatus`. */
export interface JiraTransitionPath {
  jiraStatus: string;
  /** One or two intermediate status names (at most three transitions in total). */
  via: string[];
}

/**
 * When a field mapping applies (JFSHD-95). Each list is checked on the record the value comes from, like a trigger filter
 * list: every node must hold, and a group combines its own. An absent or empty list always holds.
 */
export interface FieldMappingCondition {
  /** Checked on the Jira issue when the mapping writes Jira -> Freshworks. */
  jiraFilters?: TriggerFilterNode[];
  /** Checked on the Freshworks ticket when the mapping writes Freshworks -> Jira. */
  freshFilters?: TriggerFilterNode[];
}

export interface FieldMapping {
  id?: string;
  jiraField: string;
  freshField: string;
  direction: SyncDirection;
  valueMapping?: ValueMapping[]; // e.g. custom choices
  defaultValueOnCreate?: string; // Applied ONLY on creation, not overwriting on updates!
  syncOnCreate?: boolean; // default true
  syncOnUpdate?: boolean; // default true
  emptyFallback?: string;
  condition?: FieldMappingCondition;
  /** Never stored: set by `ruleForRecord` on a run's copy of the rule to the direction whose condition the record does not meet. */
  conditionUnmet?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
}

export type TriggerFilterOperator =
  'CONTAINS' | 'NOT_CONTAINS' | 'EQUALS' | 'NOT_EQUALS' | 'STARTS_WITH' | 'IN' | 'IS_EMPTY' | 'IS_NOT_EMPTY';

export interface TriggerFilterCondition {
  field: string;
  operator: TriggerFilterOperator;
  value: string;
}

/** A nested group: ALL = every child matches, ANY = at least one does. */
export interface TriggerFilterGroup {
  match: 'ALL' | 'ANY';
  conditions: TriggerFilterNode[];
}

export type TriggerFilterNode = TriggerFilterCondition | TriggerFilterGroup;

export interface TriggerFilterScope {
  all?: TriggerFilterNode[];
  newItems?: TriggerFilterNode[];
  synced?: TriggerFilterNode[];
}

export type TriggerFiltersListOrScope = TriggerFilterNode[] | TriggerFilterScope;

export interface TriggerFiltersConfig {
  jiraFilters?: TriggerFiltersListOrScope;
  freshFilters?: TriggerFiltersListOrScope;
}

export type RemoteDeletePolicy = 'MARK_MISSING' | 'ADD_INTERNAL_NOTE' | 'CLOSE_COUNTERPART';

/** Where CLOSE_COUNTERPART moves the survivor; the status is required for each side the rule can close. */
export interface RemoteDeleteClose {
  /** Jira status for the issue of a deleted ticket. */
  jiraStatus?: string;
  /** Freshworks status code for the ticket of a deleted issue. */
  freshStatus?: number;
  /** Add the internal note of ADD_INTERNAL_NOTE before closing. */
  addNote?: boolean;
}

export interface IntegrationRule {
  id: string;
  name: string;
  /**
   * Stable identifier of the rule for declarative configuration (`POST /api/integrations/apply` updates the rule with
   * this slug): 1 to 64 lowercase letters, digits and hyphens, unique across rules. Absent means none.
   */
  slug?: string;
  enabled: boolean;
  jiraProjectKey: string;
  jiraIssueType: string;
  freshTicketType?: string; // e.g. Incident, Service Request
  freshDepartmentId?: number;
  freshGroupId?: number;
  freshCompanyId?: number; // Freshdesk only: matches new tickets, never sent on create
  freshProductId?: number; // Freshdesk only: matches new tickets and is set on create
  freshWorkspaceId?: number; // Freshservice only: the one workspace the rule lists, takes new tickets from and creates tickets in; unset lists and creates in the account's primary workspace and checks no ticket's workspace
  /** Jira and Freshworks connections this rule syncs between; null or absent means unassigned (the rule is skipped). */
  jiraConnectionId?: string | null;
  freshConnectionId?: string | null;
  direction: SyncDirection;
  conflictResolution: ConflictResolution;

  // Granular mappings
  statusMappings: StatusMappingItem[];
  priorityMappings: PriorityMappingItem[];
  userSync: UserSyncConfig;
  fieldMappings: FieldMapping[];
  issueLinking: IssueLinkingConfig;
  subtaskSync: SubtaskSyncConfig;

  // Options
  syncComments: boolean;
  syncAttachments: boolean;
  syncOnlyPublicAttachments?: boolean;
  syncInternalNotes: boolean; // Jira internal comment <-> Freshservice private note
  syncInlineImages: boolean;
  pairingCommentEnabled?: boolean;
  technicalSignaturesEnabled?: boolean;
  /** Visibility of Jira comments without an sd.public.comment property (restricted comments are always internal). Default INTERNAL. */
  jiraUnflaggedCommentVisibility?: 'INTERNAL' | 'PUBLIC';

  jiraCustomFieldForTicketId?: string; // e.g. customfield_10185
  freshCustomFieldForIssueKey?: string; // e.g. thirdparty_ticket_id

  // Jira -> Freshworks updates that move a ticket to Resolved (4) or Closed (5), or change one that stays there
  freshResolveFields?: FreshResolveField[]; // Sent with that update; never overwrites a value already in the ticket
  freshBypassMandatoryOnResolve?: boolean; // Freshservice only: send bypass_mandatory=true (admin API key)

  // Freshworks -> Jira status transitions
  jiraTransitionFields?: JiraTransitionField[]; // Sent with the transition into a status; only fields on its screen, never overwriting a value
  jiraTransitionPaths?: JiraTransitionPath[]; // Intermediate statuses used when no direct transition exists

  /** Custom Freshworks status codes the linked sweep counts as closed, besides Resolved (4) and Closed (5). */
  freshClosedStatuses?: number[];

  /**
   * What happens to the surviving record when the other one of a pair was deleted, in a direction the rule syncs
   * (JFSHD-114). MARK_MISSING (default): the pair is only marked and left out of sweeps. ADD_INTERNAL_NOTE: one
   * internal note as well. CLOSE_COUNTERPART: the survivor is moved to the status of `remoteDeleteClose` as well.
   */
  onRemoteDelete?: RemoteDeletePolicy;
  /** Settings of CLOSE_COUNTERPART. */
  remoteDeleteClose?: RemoteDeleteClose;
  /** What happens to the copy of a comment or note that was deleted. IGNORE (default): it stays. MARK_DELETED: its text becomes a placeholder. */
  onCommentDelete?: 'IGNORE' | 'MARK_DELETED';

  /** Titles of records this rule creates; absent means the source title is copied unchanged. */
  titleTemplates?: TitleTemplates;
  /** Header line of copied comments and notes; absent means the default headers. */
  commentHeaderTemplates?: CommentHeaderTemplates;
  /** Which Jira labels / Freshworks tags a labels <-> tags field mapping syncs; absent means all. */
  labelTagFilter?: LabelTagFilter;

  // Filtering
  filterJiraJql?: string; // JQL query
  triggerFilters?: TriggerFiltersConfig;

  // Grouping & Scheduling
  workingOnWeekends?: boolean; // if false (and workingDays is unset), runs are postponed outside Monday-Friday
  workingHoursFrom?: string; // "HH:mm" in scheduleTimezone (e.g. "08:00")
  workingHoursTo?: string; // "HH:mm" in scheduleTimezone (e.g. "18:00")
  scheduleTimezone?: string; // IANA time zone of the schedule (e.g. "Europe/Kyiv"); absent means UTC
  workingDays?: number[]; // Days the rule runs on, 0 = Sunday … 6 = Saturday; absent derives them from workingOnWeekends
  holidayDates?: string[]; // "YYYY-MM-DD" dates in scheduleTimezone on which the rule does not run
  resyncChecks?: boolean; // Sweep active linked pairs on every polling cycle, whatever linkedSweep.activeIntervalMinutes says
  pollingIntervalSeconds?: number; // Automatic discovery interval; default 120 seconds
  linkedSweep?: LinkedSweepConfig; // Linked-record sweep per group; default active every 15 minutes, closed daily

  createdAt: string;
  updatedAt: string;
}

/**
 * Title of a record when the rule creates it (create only: later title updates copy the plain text).
 * `freshSubject` (Jira -> Freshworks create): `{{summary}}` exactly once, optional `{{jiraKey}}`.
 * `jiraSummary` (Freshworks -> Jira create): `{{subject}}` exactly once, optional `{{freshId}}`.
 * When a linked pair is updated, the affix built with the pair's own counterpart id is stripped from the
 * templated title before it is copied back.
 */
export interface TitleTemplates {
  freshSubject?: string;
  jiraSummary?: string;
}

/**
 * Header of copied comments: `freshNote` for Freshworks notes written from Jira comments (default
 * `[Jira | {{author}}]:`), `jiraComment` for Jira comments written from Freshworks notes (default
 * `[Freshworks | {{author}}]:`); `false` writes no header. Placeholders: `{{author}}`, `{{timestamp}}`
 * (source comment creation, `YYYY-MM-DD HH:mm UTC`), `{{jiraKey}}`, `{{freshId}}`.
 */
export interface CommentHeaderTemplates {
  freshNote?: string | false;
  jiraComment?: string | false;
}

/**
 * Filter on the source items of a labels <-> tags field mapping (Jira labels in Jira -> Freshworks,
 * Freshworks tags in Freshworks -> Jira). Patterns match the whole item, case-insensitively, `*` matching
 * any run of characters. ALLOW syncs only matching items, DENY syncs every item except matching ones.
 */
export interface LabelTagFilter {
  mode: 'ALLOW' | 'DENY';
  patterns: string[];
}

/**
 * How often polling queues the existing links of an integration. A pair is closed when the Freshworks
 * ticket is Resolved or Closed and the Jira issue is in a Done status; every other pair is active.
 */
export interface LinkedSweepConfig {
  activeEnabled: boolean;
  activeIntervalMinutes: number;
  closedEnabled: boolean;
  closedIntervalMinutes: number;
}

/** A recorded baseline value and what the rule mapped it to then; see {@link EntityFieldSnapshot.statusMapping} and `priorityMapping`. */
export interface StatusMappingRecord {
  of: string | number;
  to: string | number | null;
}

export interface EntityFieldSnapshot {
  summary?: string;
  description?: string;
  status?: string | number;
  /** Jira only: key of the status category (`new`, `indeterminate`, `done`) last read with `status`; unset when not read. */
  statusCategory?: string;
  /**
   * What the rule mapped `status` to when it was last sent or changed (JFSHD-215): `of` is that status, `to` the value an
   * update in the direction that reads this side would send for it (a Freshworks code for a Jira status, a Jira status for
   * a code), null for none. A status matrix edit re-sends the status only when a row now maps `of` to something else.
   * Not part of any checksum or change comparison.
   */
  statusMapping?: StatusMappingRecord;
  priority?: string | number;
  /**
   * As `statusMapping`, for `priority` and `assignee` (JFSHD-216): the target of the priority row or the user mapping, else
   * the built-in guess or the fallback user. Unset for no value.
   */
  priorityMapping?: StatusMappingRecord;
  assigneeMapping?: StatusMappingRecord;
  /** Jira account ID or Freshworks responder ID; Freshworks reports an unassigned ticket as null. */
  assignee?: string | number | null;
  customFields?: Record<string, any>;
  updatedAt?: string;
}

export interface SyncLink {
  id: string;
  integrationId: string;
  /** Set when read from the database ('' for links from before connections existed); ignored on save, which uses the integration's. */
  jiraConnectionId?: string;
  freshConnectionId?: string;
  jiraIssueId: string;
  jiraIssueKey: string;
  freshTicketId: number;
  jiraChecksum?: string;
  freshChecksum?: string;
  lastSyncedAt: string;
  metadata?: SyncLinkMetadata;
}

/**
 * One Freshworks description image transferred to Jira: the `omittedImageKey` of its tag, the filename of its Jira copy
 * and that copy's Jira attachment id (absent when unknown, and in entries recorded before JFSHD-105 stored it).
 */
export type TransferredDescriptionImage = [key: string, filename: string, jiraAttachmentId?: string];

/** Bookkeeping stored with a sync link: field baselines, mapping baselines and unfinished creation steps. */
export interface SyncLinkMetadata {
  jiraSnapshot?: EntityFieldSnapshot;
  freshSnapshot?: EntityFieldSnapshot;
  /** Checksums of the mapping configuration last applied per target field, by direction. */
  jiraMappingSignatures?: Record<string, string>;
  freshMappingSignatures?: Record<string, string>;
  /** Direction of a remote creation whose outcome is still unconfirmed; the opposite handler waits for it. */
  pendingCreationRecovery?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  /** A recovered Jira issue has no reliable pre-create baseline and needs a manually selected source. */
  creationRecoveryNeedsReview?: true;
  /** The Jira issue exists but its initial status transition has not run yet. */
  pendingPostCreate?: boolean;
  /**
   * A configured Jira transition path stopped part way: the Jira status it was moving to. The next Freshworks -> Jira
   * run finishes it into the status the ticket maps to then.
   */
  pendingJiraTransition?: string;
  /**
   * A status of one side that a run deliberately did not carry to the other side (no status row for it, or no Jira
   * transition into its mapping; JFSHD-214). While that side still holds it, a forced write from the other side (rule
   * Resync, Resync this pair) and a status row edit leave it, as a status held by pendingJiraTransition; a real status
   * change still syncs. Cleared once a run writes the status or finds both sides in step.
   */
  unsyncedStatus?: { side: 'JIRA' | 'FRESH'; status: string | number };
  /** The Jira issue was created without its inline images; the hash is the description it was created with. */
  pendingJiraDescription?: { expectedHash: string };
  /** Keys (`omittedImageKey`) of the Freshworks description images left out of the Jira description as `[Image omitted]`, in order. */
  omittedDescriptionImages?: string[];
  /**
   * The Freshworks description images transferred to Jira by the last description write, so a Jira -> Freshworks
   * comparison can tie an image without provider metadata to its Jira copy.
   */
  transferredDescriptionImages?: TransferredDescriptionImage[];
  /** Jira target fields rejected by the last update, retried on the next one. */
  pendingJiraFields?: string[];
  /** The creation marker is still in the description of this target and is removed on the next run. */
  pendingMarkerCleanup?: { target: 'JIRA' | 'FRESH'; marker: string };
  /** A provider answered 404 for this pair; periodic sweeps skip it until a job completes while both records can be read again. */
  missingRemote?: MissingRemote;
}

/**
 * The "record not found" mark of a pair. `policy`: the rule's `onRemoteDelete` still has to run on this deletion (PENDING),
 * found both records after all and keeps watching the pair (FOUND), or ran (DONE, never again for the same mark); absent
 * for a mark set while the rule only marks pairs. `notBefore`: when a PENDING policy may act, whichever job runs it.
 */
export interface MissingRemote {
  since: string;
  error: string;
  policy?: 'PENDING' | 'FOUND' | 'DONE';
  notBefore?: string;
}

/** One unfinished step recorded in link metadata; carries no markers or hashes. */
export type PendingWork =
  | { kind: 'NEEDS_REVIEW' }
  | { kind: 'CREATION_RECOVERY'; direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' }
  | { kind: 'POST_CREATE' }
  | { kind: 'JIRA_TRANSITION' }
  | { kind: 'JIRA_DESCRIPTION' }
  | { kind: 'MARKER_CLEANUP'; target: 'JIRA' | 'FRESH' }
  | { kind: 'JIRA_FIELDS'; fields: string[] };

export type LinkState = 'NEEDS_REVIEW' | 'MISSING_REMOTE' | 'RECOVERY_PENDING' | 'CLOSED' | 'ACTIVE';

/** A pending item of a link: unfinished work from its metadata, or a reserved delivery. */
export type LinkPendingItem = PendingWork | { kind: 'SIDE_EFFECT'; effect: string; since: string };

/** One row of GET /api/links (the Synced issues tab) and of the Inbox links group: a whitelist, never link metadata. */
export interface LinkRow {
  id: string;
  integrationId: string;
  integrationName: string | null;
  jiraIssueKey: string;
  freshTicketId: number;
  lastSyncedAt: string;
  jiraUrl: string | null;
  freshUrl: string | null;
  state: LinkState;
  pending: LinkPendingItem[];
  missingRemote: { since: string; error: string } | null;
}

/**
 * What the hub recorded about one record of a pair at its last sync (a whitelist of the link's field snapshot), not
 * live provider data. A value of another type in the snapshot is null.
 */
export interface LinkSideState {
  /** Jira status name; Freshworks status number (2 Open, 3 Pending, 4 Resolved, 5 Closed, or a custom value). */
  status: string | number | null;
  /** Jira only: `new`, `indeterminate` or `done` when last read; null otherwise. */
  statusCategory: string | null;
  /** Jira priority name (sometimes an id, `''` when cleared); Freshworks priority number (1 Low to 4 Urgent). */
  priority: string | number | null;
  /** Jira account ID or Freshworks responder ID; null when unassigned or not recorded. */
  assignee: string | number | null;
  /** The record's own updated time when it was last read. */
  updatedAt: string | null;
}

/** A log run of a pair without its entries or payloads; markers in `message` and `error` are masked. */
export interface LinkRunSummary {
  runId: string;
  status: SyncLogStatus;
  attempts: number;
  startedAt: string;
  endedAt: string;
  triggerSource: SyncLog['triggerSource'];
  action: SyncLog['action'];
  direction?: SyncLog['direction'];
  /** The rule revision the run used, when it was recorded. */
  ruleVersion?: number;
  jiraKey?: string;
  freshId?: number;
  message: string;
  error?: string;
}

/** Response of GET /api/links/:id/details (the expanded row of the Synced issues page). */
export interface LinkDetails {
  link: LinkRow;
  jira: LinkSideState | null;
  fresh: LinkSideState | null;
  /** The newest runs of the pair's Freshworks ticket under its rule, newest first (at most 5). */
  runs: LinkRunSummary[];
  /** More runs exist (open the Audit logs for them). */
  moreRuns: boolean;
}

// Provider payloads are open-ended. Only the fields the engine reads are typed;
// everything else stays reachable through the index signature as `unknown`.

export interface JiraUser {
  accountId?: string;
  emailAddress?: string;
  displayName?: string;
  [key: string]: unknown;
}

export interface JiraAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType?: string;
  content?: string;
  [key: string]: unknown;
}

export interface JiraIssueFields {
  summary?: string;
  /** ADF document from REST v3; a plain string or null in some payloads. */
  description?: unknown;
  status?: { name?: string; [key: string]: unknown } | null;
  priority?: { name?: string; [key: string]: unknown } | null;
  assignee?: JiraUser | null;
  project?: { key?: string; [key: string]: unknown };
  issuetype?: { name?: string; subtask?: boolean; [key: string]: unknown };
  parent?: { key?: string; [key: string]: unknown };
  attachment?: JiraAttachment[];
  subtasks?: JiraIssue[];
  updated?: string;
  [field: string]: unknown;
}

/** A Jira issue as returned by the REST API, or a bare `{ key }` reference the handler expands itself. */
export interface JiraIssue {
  id?: string;
  key: string;
  fields?: JiraIssueFields;
  [key: string]: unknown;
}

export interface FreshAttachment {
  id: number;
  name?: string;
  file_name?: string;
  size?: number;
  content_type?: string;
  attachment_url?: string;
  url?: string;
  [key: string]: unknown;
}

/** A Freshworks ticket as returned by the REST API, or a bare `{ id }` reference the handler expands itself. */
export interface FreshTicket {
  id: number;
  subject?: string;
  description?: string | null;
  description_text?: string | null;
  status?: number;
  priority?: number;
  responder_id?: number | null;
  type?: string | null;
  department_id?: number | null;
  company_id?: number | null;
  product_id?: number | null;
  workspace_id?: number | null;
  group_id?: number | null;
  created_at?: string;
  updated_at?: string;
  attachments?: FreshAttachment[];
  tags?: string[];
  custom_fields?: Record<string, unknown>;
  [field: string]: unknown;
}

/** Outcome reported to a caller that asked for per-item diagnostics (manual sync, migration). */
export interface SyncDiagnostic {
  status: 'SKIPPED' | 'SYNCED' | 'FAILED';
  reason: string;
}

interface SyncEventBase {
  /** Defaults to POLLING where a log entry needs a source. */
  triggerSource?: SyncLog['triggerSource'];
  /** The integration the event belongs to; it determines the Jira and Freshworks connections. */
  integrationId: string;
  /** Groups the log entries of this event; a retry of the same work passes the same id. Generated when absent. */
  runId?: string;
  /** Rewrites mapped fields even when the source checksum is unchanged (resync checks). */
  forceFieldSync?: boolean;
  /** Explicitly selects this record as the source for a creation recovery that needs review. */
  resumeCreationRecovery?: true;
  /** Bind a queued recovery to the link the operator reviewed. */
  resumeCreationRecoveryLinkId?: string;
  onDiagnostic?: (diagnostic: SyncDiagnostic) => void;
}

/** Argument of `handleJiraEvent`. */
export interface JiraSyncEvent extends SyncEventBase {
  issue?: JiraIssue;
}

/** Argument of `handleFreshEvent`. */
export interface FreshSyncEvent extends SyncEventBase {
  ticket?: FreshTicket;
}

export type SyncEvent = JiraSyncEvent | FreshSyncEvent;

export interface SyncedTask {
  id: string;
  syncLinkId: string;
  jiraSubtaskKey: string;
  freshTaskId: number;
  freshTicketId: number;
  status: string;
  lastSyncedAt: string;
  /** Per-side baselines distinguish source edits from creation defaults and sync echoes. */
  metadata?: {
    origin?: 'JIRA' | 'FRESH';
    jiraSnapshot?: { title: string; status?: string };
    freshSnapshot?: { title?: string; status: string };
  };
}

export type SyncLogStatus = 'SUCCESS' | 'FAILED' | 'SKIPPED' | 'PENDING';

export interface SyncLog {
  id: string;
  integrationId?: string;
  jiraKey?: string;
  freshId?: number;
  triggerSource: 'POLLING' | 'MANUAL' | 'MIGRATION' | 'RESYNC_CHECKS';
  action: 'CREATE_ISSUE' | 'CREATE_TICKET' | 'UPDATE_ISSUE' | 'UPDATE_TICKET' | 'SYNC_COMMENTS' | 'SYNC_ATTACHMENTS' | 'SYNC_SUBTASK' | 'RECONCILE' | 'LINK' | 'UNLINK';
  status: SyncLogStatus;
  message: string;
  payload?: any;
  error?: string;
  createdAt: string;
  /** The run this entry belongs to; an entry written outside a run is a run of its own. */
  runId: string;
  /** Execution number within the run, starting at 1; a queue retry is the next attempt. */
  attempt: number;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  /** The rule revision (`integration_revisions.version`) the run used; absent for entries written before the rule was resolved. */
  ruleVersion?: number;
}

/** The processing of one record (a queue job, a manual sync, a migration item) with its log entries. */
export interface SyncLogRun {
  runId: string;
  /** Status of the latest attempt: FAILED if any entry failed, else SUCCESS if any succeeded, else SKIPPED. */
  status: SyncLogStatus;
  attempts: number;
  startedAt: string;
  endedAt: string;
  triggerSource: SyncLog['triggerSource'];
  /** The action on the record itself when the run has one, else its first entry's action. */
  action: SyncLog['action'];
  direction?: SyncLog['direction'];
  integrationId?: string;
  /** The rule revision the run used: that of its newest entry that has one (the latest attempt that resolved the rule). */
  ruleVersion?: number;
  jiraKey?: string;
  freshId?: number;
  /** Message and error of the entry that best describes the outcome. */
  message: string;
  error?: string;
  /** In the order they were written. */
  entries: SyncLog[];
  /** Added by the API: the rule's name, and browser URLs of the records (null when unknown or unreadable). */
  integrationName?: string | null;
  jiraUrl?: string | null;
  freshUrl?: string | null;
  /** Added by the API: the debug traces kept for this run (0 when none, or the trace store is off). */
  traceCount?: number;
}

/** A debug trace records one execution: a queue job's run of a record (or a migration item), or a polling cycle. */
export type TraceKind = 'RUN' | 'POLL';
export type TraceLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
/**
 * How an execution ended. RUN: SUCCESS, NO_CHANGE, SKIPPED, DEFERRED (schedule, rate limit, busy record, connection:
 * not a failure), RETRY (a failed attempt that will be retried), FAILED, TIMEOUT (job watchdog), INTERRUPTED (the
 * process exited with the execution open). POLL: FOUND (records queued), EMPTY, PARTIAL (a partial scan), FAILED,
 * ABANDONED (the rule or its connections changed during the cycle).
 */
export type TraceOutcome = 'SUCCESS' | 'NO_CHANGE' | 'SKIPPED' | 'DEFERRED' | 'RETRY' | 'FAILED' | 'TIMEOUT' | 'INTERRUPTED'
  | 'FOUND' | 'EMPTY' | 'PARTIAL' | 'ABANDONED';

/** One trace as listed: everything but its lines. Times are ISO strings. */
export interface TraceSummary {
  id: string;
  kind: TraceKind;
  /** The run (queue job id, migration item run id) the execution belongs to; null for a polling cycle. */
  runId: string | null;
  /** The Activity logs attempt the execution wrote its entries under; null when it wrote none. */
  attempt: number | null;
  /** The queue job's attempt number at the claim; null outside the queue. */
  jobAttempt: number | null;
  integrationId: string | null;
  /** Added by the API: the rule's current name (null when the rule is gone or unreadable). */
  integrationName?: string | null;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' | null;
  triggerSource: string | null;
  jiraKey: string | null;
  freshId: number | null;
  ruleVersion: number | null;
  outcome: TraceOutcome;
  /** A short fixed or sanitized reason for the outcome. */
  reason: string | null;
  /** Kept for the failed retention: the execution failed, or a later execution of its run did. */
  failed: boolean;
  /** Identical consecutive deferrals of one run are stored once: how many there were, and when the last one was. */
  repeatCount: number;
  lastAt: string | null;
  startedAt: string;
  durationMs: number | null;
  lineCount: number;
  /** Lines left out: past the size budget, or the DEBUG lines of an execution that changed nothing. */
  droppedLines: number;
  rawBytes: number;
  storedBytes: number;
  /** A polling cycle saw more record ids than the record search indexes. */
  recordsTruncated: boolean;
}

/** One line of a trace. `data` is sanitized JSON (credentials, signed URL parameters and file contents removed). */
export interface TraceLine {
  seq: number;
  /** Milliseconds since the epoch. */
  t: number;
  level: TraceLevel;
  msg: string;
  data?: unknown;
}

/** Response of GET /api/traces/:id. */
export interface TraceDetail {
  trace: TraceSummary;
  lines: TraceLine[];
}

/** Response of GET /api/traces; a short page with a cursor is not the end (bounded scan, like the Activity logs). */
export interface TracePage {
  traces: TraceSummary[];
  nextCursor: string | null;
}

export type SettingSource = 'settings' | 'environment' | 'default';

/** Debug trace retention (GET/POST /api/settings/trace-retention). */
export interface TraceRetentionConfig {
  /** Hours to keep traces (1–168). */
  traceHours: number;
  /** Days to keep the traces of failed executions (1–30); never less than `traceHours`. */
  failedTraceDays: number;
  /** Size cap of the trace store in MB (100–102400); the oldest traces are evicted above it, failed ones last. */
  maxMb: number;
  sources: { traceHours: SettingSource; failedTraceDays: SettingSource; maxMb: SettingSource };
}

/** The trace store as health and Settings show it. */
export interface TraceStoreStatus {
  /** False when the trace file could not be opened: nothing is traced, sync is unaffected. */
  enabled: boolean;
  sizeBytes: number | null;
  walBytes: number | null;
  traceCount: number | null;
  /** When traces were last evicted to stay under the size cap (null: never since start). */
  lastEvictionAt: string | null;
}

export interface QueueJob {
  id: string;
  type: 'POLL_SYNC' | 'MANUAL_SYNC' | 'RESYNC_LINK' | 'REMOTE_DELETION';
  payload: any;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  scheduledAt?: string;
  createdAt: string;
  updatedAt: string;
  /** Tier (`QUEUE_PRIORITY`, lower is claimed first); set by a claim, optional when queuing. */
  priority?: number;
  /** Set by a claim: the job's dedup key and the integration column (null when the payload has none). */
  dedupKey?: string | null;
  integrationId?: string | null;
  /** Set by a claim: what last postponed the job (`queue_jobs.scheduled_by`, a `QueueDeferralKind` or RETRY) and its redacted reason; null when none. */
  scheduledBy?: string | null;
  deferralReason?: string | null;
}

/** Name of a queue priority tier (`QUEUE_PRIORITY`); MANUAL is claimed first. */
export type QueueTier = 'MANUAL' | 'DISCOVERY' | 'RESYNC' | 'SWEEP';

/** Why the worker deferred a job without using an attempt (`queue_jobs.scheduled_by`, besides RETRY after a real error). */
export type QueueDeferralKind = 'SCHEDULE' | 'RATE_LIMIT' | 'CONNECTION' | 'RECORD_BUSY';

/**
 * What holds a PENDING job now (GET /api/queue `wait.holds` and its `hold` filter): the maintenance pause or a window that
 * holds its rule, the rule's operating schedule, its site's rate-limit pause, an unusable connection, its record in another run, the wait for a retry
 * after a real error, or a later `scheduled_at` with no recorded cause (DELAY).
 */
export type QueueHoldKind = 'MAINTENANCE' | 'SCHEDULE' | 'RATE_LIMIT' | 'CONNECTION' | 'RECORD_BUSY' | 'RETRY' | 'DELAY';

/** One hold of a PENDING job. */
export interface QueueJobHold {
  kind: QueueHoldKind;
  /** When the hold ends at the earliest (ISO 8601 UTC); null when that is not known: it ends when its condition does. */
  until: string | null;
  /** Server wording: the maintenance window, the schedule reason, the connection's fixed reason or the rate-limited connections. */
  detail?: string;
  /** For a hold with no known end: where an operator ends it (Settings, the rule, or Connections). */
  fix?: 'SETTINGS' | 'RULE' | 'CONNECTIONS';
}

/** Why a PENDING job is not running and when it may be claimed. */
export interface QueueJobWait {
  /** In the order the worker meets them. Empty when ready. */
  holds: QueueJobHold[];
  /** Due and nothing holds it: it waits for a free worker slot and its turn (priority tier, rule fairness, the background cap). */
  ready: boolean;
  /** The earliest known instant the worker may claim it (ISO 8601 UTC), never a promised start; null while a hold has no known end. */
  notBefore: string | null;
  /** `notBefore` was moved to the start of the rule's next working window. */
  nextWindow: boolean;
}

/** A job as GET /api/queue lists it; the payload is never returned. */
export interface QueueListJob {
  id: string;
  type: QueueJob['type'];
  status: QueueJob['status'];
  attempts: number;
  maxAttempts: number;
  /** The attempt limit of its retries so far (12 for outages and authentication errors), null before its first retry; it replaces maxAttempts once set. */
  retryBudget: number | null;
  /** The last real error, redacted; deferrals never write it. */
  lastError: string | null;
  scheduledAt: string;
  createdAt: string;
  updatedAt: string;
  entity: string;
  /** The rule named in the payload; absent when it names none. */
  integrationId?: string;
  /** The direction and record named in the payload; null when it names none. */
  direction: string | null;
  jiraKey: string | null;
  freshTicketId: number | null;
  /** null when the rule no longer exists. */
  rule: { name: string; enabled: boolean; unreadable: boolean } | null;
  tier: QueueTier | null;
  /** The last deferral (redacted reason, ISO 8601 UTC time): history, not necessarily what holds the job now. */
  lastDeferral: { reason: string; at: string } | null;
  jiraUrl: string | null;
  freshUrl: string | null;
  /** PENDING jobs only. */
  wait?: QueueJobWait;
}

/**
 * Payload of a RESYNC_LINK job. Without `direction` the engine picks the direction from the rule's policy;
 * with one (a manual link's initial sync) it syncs that way only, or not at all when the rule forbids it.
 */
export interface ResyncLinkJobPayload {
  integrationId: string;
  linkId: string;
  jiraKey: string;
  freshTicketId: number;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
}

/** Payload of a REMOTE_DELETION job: checks a pair marked as missing a record again and applies the rule's `onRemoteDelete`. */
export type RemoteDeletionJobPayload = Omit<ResyncLinkJobPayload, 'direction'>;

/**
 * A record an operator unlinked and asked not to be re-created by its rule. Scoped to one integration;
 * a Jira record is also matched by its issue id, so a moved issue (new key) stays ignored.
 */
export interface IgnoredRecord {
  id: string;
  integrationId: string;
  provider: 'JIRA' | 'FRESH';
  connectionId: string;
  /** Jira issue key or Freshworks ticket id (as text). */
  recordId: string;
  jiraIssueId?: string;
  /** The record it was paired with: a Freshworks ticket id or a Jira key. */
  counterpart?: string;
  reason?: string;
  createdAt: string;
}

export interface MigrationItemDiagnostic {
  itemKey: string;
  status: 'SYNCED' | 'SKIPPED' | 'FAILED';
  reason: string;
  timestamp: string;
}

/** A record on a historical migration's item list (JFSHD-164); PENDING until it has an outcome. `id` orders and pages the list. */
export interface MigrationItem {
  id: number;
  itemKey: string;
  status: 'PENDING' | MigrationItemDiagnostic['status'];
  reason: string | null;
  timestamp: string | null;
}

/** Answer of GET /api/migration/tasks/:id/items: one page in processing order; `nextAfter` is null on the last one. */
export interface MigrationItemsPage {
  items: MigrationItem[];
  nextAfter: number | null;
}

/**
 * Why a migration is PAUSED: an operator paused it, the server stopped or crashed while it ran, or its rule was disabled or
 * no longer syncs its direction.
 */
export type MigrationPauseReason = 'OPERATOR' | 'RESTART' | 'RULE_CHANGED';

export interface MigrationTask {
  id: string;
  integrationId: string;
  /** A historical migration (default) or a link reconcile after a restore (JFSHD-134). */
  kind?: 'MIGRATION' | 'RECONCILE';
  /** A migration's direction; a reconcile task records its rule's direction (`BIDIRECTIONAL` only there). */
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' | 'BIDIRECTIONAL';
  /** A migration's JQL or Freshworks filter; a reconcile task's window start (ISO). */
  query?: string;
  /** An estimate until the records are `listed`, then their exact number. */
  totalItems: number;
  processedItems: number;
  successItems: number;
  failedItems: number;
  /**
   * PAUSING and CANCELLING: asked to stop, while the current provider operation still runs; the run then writes PAUSED
   * (resumable) or CANCELLED (final).
   */
  status: 'QUEUED' | 'RUNNING' | 'PAUSING' | 'PAUSED' | 'CANCELLING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  errors?: string[];
  /** The last 100 records of a link reconcile or of a migration made before the item list (`itemsStored` false); else empty. */
  diagnostics?: MigrationItemDiagnostic[];
  /** Whether the task keeps an item list (GET /api/migration/tasks/:id/items); retention empties it, the counters stay. */
  itemsStored?: boolean;
  /** Whether every record to migrate has been listed; syncing starts only then. */
  listed?: boolean;
  pauseReason?: MigrationPauseReason;
  /** Whether POST /api/migration/resume/:id can go on with it. */
  resumable?: boolean;
  /** Failed records of a completed migration that POST /api/migration/retry-failed/:id syncs again. */
  retryableItems?: number;
  createdAt: string;
  updatedAt: string;
}

/** Per-rule counts beside GET /api/integrations: its linked pairs and the PENDING and FAILED queue jobs deleting the rule removes. */
export interface IntegrationSummary {
  links: number;
  pendingJobs: number;
  failedJobs: number;
  /** The rule's latest revision (`integration_revisions.version`), null when it has none. Never on the rule itself. */
  currentVersion: number | null;
}

/** A rule that uses a connection, with its local work (JFSHD-178). */
export interface ConnectionDependencyRule {
  id: string;
  name: string;
  enabled: boolean;
  direction: SyncDirection;
  /** Set when the rule's stored configuration cannot be parsed; the other fields are plain columns. */
  unreadable?: true;
  /** Synced pairs of the rule: one per pair, whatever its directions. */
  links: number;
  /** Queue jobs of the rule by status, as the Queue page lists them for it. */
  jobs: { pending: number; processing: number; failed: number };
}

/** What depends on a connection (GET /api/connections/:id/dependencies), read from local data only. */
export interface ConnectionDependencies {
  connectionId: string;
  generatedAt: string;
  /** The rules that reference this connection's id, in the order of the rule list. */
  rules: ConnectionDependencyRule[];
  /**
   * Other connections to the same site; their rules do not depend on this connection. `siteUnknown`: the configuration
   * of that one cannot be read, so it only counts as the same site. Null when this connection's own site cannot be read.
   */
  sameSite: Array<{ id: string; name: string; siteUnknown: boolean; usedBy: Array<{ id: string; name: string }> }> | null;
}

/** An integration row whose stored configuration cannot be parsed. */
export interface InvalidIntegration {
  id: string;
  name: string;
  enabled: boolean;
}

/**
 * A folder of the Sync rules page (JFSHD-179): organization only, never read by the sync. Names are unique without regard
 * to letter case; a folder can be empty.
 */
export interface RuleFolder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A rule's folder and tags (JFSHD-179), kept beside the rule: never on the rule object, never in its revisions, never
 * read by the sync, and not Jira labels or Freshworks tags. `folderId` null is "No folder"; tags are normalized (lower
 * case, each once, sorted).
 */
export interface RuleOrganization {
  folderId: string | null;
  tags: string[];
}

/** A rule's folder and tags in an export file: the folder by name, since folder ids are instance-specific. */
export interface ExportedRuleOrganization {
  folder: string | null;
  tags: string[];
}

/** GET /api/integrations. */
export interface IntegrationListResponse {
  integrations: IntegrationRule[];
  /** Per-rule counts by rule id, for every row (`invalid` ones included). */
  summary: Record<string, IntegrationSummary>;
  invalid: InvalidIntegration[];
  /** Every folder, by name. */
  folders: RuleFolder[];
  /** Folder and tags by rule id, for every row (`invalid` ones included). */
  organization: Record<string, RuleOrganization>;
}

/**
 * How the last completed discovery cycle of a direction read its window: `FULL` read all of it; `PARTIAL` (Freshworks
 * only) stopped at a page, time or rate limit and left the checkpoint at the exact point it had read up to.
 */
export type PollingScan = 'FULL' | 'PARTIAL';

/** Durable per-integration, per-direction discovery checkpoint. */
export interface PollingState {
  integrationId: string;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  cursor: string;
  lastCompletedAt?: string;
  /** Result of the last completed cycle; unset until a cycle completes (also for a cycle completed before this was recorded). */
  lastScan?: PollingScan;
  /** Last sweep of active linked pairs. */
  lastReconciledAt?: string;
  /** Last sweep of closed linked pairs. */
  lastClosedReconciledAt?: string;
  nextRunAt: string;
  lastError?: string;
}

/** One UTC calendar day of sync_logs aggregates, as returned by GET /api/stats/daily. */
export interface DailyStatsDay {
  /** UTC date, YYYY-MM-DD. */
  date: string;
  runs: number;
  failedRuns: number;
  syncedItems: number;
  syncs: number;
  failedSyncs: number;
  jiraToFresh: number;
  freshToJira: number;
}

/** One UTC hour of finished queue jobs, as returned by GET /api/stats/queue-hourly. */
export interface QueueHourlyStats {
  /** Start of the UTC hour, YYYY-MM-DDTHH:00:00Z. */
  hour: string;
  completed: number;
  failed: number;
}

/** One field of a rule preview: the value a sync would write and, for linked records, the value the target has now. */
export interface RulePreviewField {
  field: string;
  current?: unknown;
  proposed: unknown;
  changes: boolean;
  /** Written on the source record, not on the target: the other record's id or key in the rule's link field. */
  onSource?: true;
}

/**
 * Result of POST /api/integrations/:id/preview and POST /api/integrations/preview-draft: what a rule would do to one
 * record, computed without any write. `integrationId` is null for the draft of a rule that is not saved yet.
 */
export interface RulePreviewResult {
  integrationId: string | null;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  source: { system: 'jira' | 'fresh'; id: string; title: string };
  action: 'CREATE' | 'UPDATE' | 'SKIP';
  reasons: string[];
  target?: { id: string };
  fields: RulePreviewField[];
  errors: string[];
  notPreviewed: string[];
  /** Source values the rule's own tables do not cover, with what the sync does with each (JFSHD-157). */
  missingMappings: PreviewMissingMapping[];
  /** A linked pair edited on the target side since the last sync; null when there is no such edit or no change. */
  conflict: PreviewConflict | null;
}

/** A source value a rule's status rows, priority rows, user mappings or value mapping do not cover. */
export interface PreviewMissingMapping {
  field: string;
  value: string;
  effect: string;
}

/** A target-side edit that competes with what a sync would write, and which side the conflict policy keeps. */
export interface PreviewConflict {
  /** The first synced field of the target that changed since the last sync. */
  field: string;
  policy: IntegrationRule['conflictResolution'];
  keeps: 'SOURCE' | 'TARGET';
}

/** Result of POST /api/integrations/preview-bulk/records: which records a bulk preview runs on (JFSHD-157). */
export interface BulkPreviewRecords {
  /** `id` is a Jira key, or a Freshworks ticket id as a string. */
  records: Array<{ id: string; title?: string }>;
  /** All records of the source, also those past the limit; null when the listing gave no total. */
  total: number | null;
  /** The listing reached its end within the limit: `records` are all there are. */
  complete: boolean;
}

/** One record of a bulk preview (JFSHD-157). NO_CHANGE: a linked pair whose full sync would write nothing. */
export interface BulkPreviewRow {
  id: string;
  title: string;
  action: 'CREATE' | 'UPDATE' | 'NO_CHANGE' | 'SKIP' | 'ERROR';
  target: string | null;
  /** Only the fields that change; null is an empty value, a missing `current` one that was not read. */
  changes: Array<{ field: string; current?: string | null; proposed: string | null }>;
  /** A value was longer than BULK_VALUE_MAX and was cut, ending in '…'. */
  valuesShortened: boolean;
  conflict: PreviewConflict | null;
  missingMappings: PreviewMissingMapping[];
  reasons: string[];
  errors: string[];
  /** Estimated HTTP requests of a full sync of this record (see estimateSyncRequests); zeros for ERROR. */
  requests: { jira: number; fresh: number };
}

/** Result of POST /api/integrations/preview-bulk: the rows so far; `stopped` when a site's rate limit ended the batch. */
export interface BulkPreviewResponse {
  rows: BulkPreviewRow[];
  stopped: null | { reason: string; pausedUntil: string };
}

/** What a bulk link (JFSHD-185) found or did for one pair. READY comes only from the check, LINKED only from the link. */
export type PairLinkStatus =
  /** Can be linked. */
  | 'READY'
  /** Linked by this request. */
  | 'LINKED'
  /** This rule already links these two records with each other. */
  | 'ALREADY_LINKED'
  /** One of the records is linked with another one, by another rule, or through another connection to the same site. */
  | 'CONFLICT'
  /** One of the records is ignored by the rule: it was unlinked with re-creation suppressed. */
  | 'IGNORED'
  /** An unfinished creation names one of the records. */
  | 'CREATING'
  /** Sub-task sync would mirror existing children, which needs its own confirmation. */
  | 'SUBTASKS'
  /** The Jira issue is a sub-task, or not of the rule's project and issue type. */
  | 'OUT_OF_SCOPE'
  | 'NOT_FOUND'
  | 'NO_ACCESS'
  /** Being synchronized right now, or the rule changed during the read. */
  | 'BUSY'
  | 'FAILED';

/** One pair of a bulk link, as it was asked for. `reason` is Sync Hub's own text, never a provider's. */
export interface PairLinkRow {
  jiraKey: string;
  freshTicketId: number;
  status: PairLinkStatus;
  reason: string;
  /** The issue the key names, once it is known: two keys of one moved issue share it. */
  jiraIssueId?: string;
  jiraUrl: string | null;
  freshUrl: string | null;
}

/** Result of POST /api/integrations/:id/links/bulk and its check (JFSHD-185). */
export interface PairLinkResponse {
  /** The rule's connections and sites the pairs were read from; a link request names the one its pairs were checked under. */
  basis: string;
  /** One row per pair; fewer when `stopped`: a pair without a row was not processed. */
  rows: PairLinkRow[];
  /** Why the request ended early. With `pausedUntil` a site is rate limited until then; without it an operator has to act first. */
  stopped: null | { reason: string; pausedUntil?: string };
}

/** One line of a rule's trigger filters as a routing check evaluated them, in tree order; `depth` 0 is the top level. */
export interface RoutingFilterLine {
  kind: 'CONDITION' | 'GROUP';
  depth: number;
  text: string;
  result: boolean;
  /** The record's values a condition compared, shortened; `[redacted]` for a field with a credential name. */
  values?: string;
}

/**
 * One check of a rule in a routing check. READ: the record through the rule's own connection; ROUTING: direction, project
 * and type, or the Freshworks scope; DISCOVERY: whether automatic polling lists the record; FILTERS: trigger filters;
 * JQL: the rule's JQL. NOT_RUN: left out because an earlier check rejected the record, or because the next run completes the
 * pair's creation without it.
 */
export interface RoutingCheckStep {
  check: 'READ' | 'ROUTING' | 'DISCOVERY' | 'FILTERS' | 'JQL';
  result: 'PASSED' | 'FAILED' | 'UNKNOWN' | 'NOT_RUN';
  text: string;
  filters?: RoutingFilterLine[];
}

/**
 * What a rule means for the checked record. LINKED: the record's pair belongs to it; CREATING: it matches and
 * its own creation of the counterpart is unfinished; MATCH: it would create the counterpart; HELD: it matches, but the record is linked or being
 * created elsewhere; EXCLUDED: it matches, but the record was unlinked without re-creation; UNKNOWN: a check could not be
 * made; NO_MATCH: its conditions reject the record. Never says whether the rule can run now (`enabled`, `blockers`).
 */
export type RoutingOutcome = 'LINKED' | 'CREATING' | 'MATCH' | 'HELD' | 'EXCLUDED' | 'UNKNOWN' | 'NO_MATCH';

export interface RoutingCheckRule {
  /** Null for the draft of a rule that is not saved yet. */
  integrationId: string | null;
  name: string;
  /** The rule editor's unsaved rule; it stands in for the saved one with its id. */
  draft: boolean;
  enabled: boolean;
  /** Null when the stored configuration cannot be read. */
  direction: IntegrationRule['direction'] | null;
  /** The connection the rule reads the record through. */
  connection: { id: string; name: string };
  /** Where the rule creates the counterpart; null when its configuration cannot be read. */
  target: string | null;
  outcome: RoutingOutcome;
  steps: RoutingCheckStep[];
  /** Why the rule creates no (second) counterpart (HELD, EXCLUDED, CREATING; shown for a NO_MATCH too), or what is not settled about a LINKED pair. */
  hold: string | null;
  /** Why the rule's jobs would not run now, whatever its conditions say; a disabled rule is `enabled: false` instead. */
  blockers: string[];
}

/** A pair or an unfinished creation of the checked record, on any connection to its site. */
export interface RoutingHolder {
  kind: 'LINK' | 'CREATION';
  integrationId: string;
  integrationName: string;
  connection: { id: string; name: string };
  /** The other record (`#12` or an issue key); null while the outcome of a creation is unknown. */
  counterpart: string | null;
  /** The connection cannot be read, so it counts as the same site; the entry may be another site's record. */
  siteUnknown?: true;
}

/**
 * Result of POST /api/integrations/routing-check: every rule on the record's site against one record, read-only. The
 * rules are ordered by outcome and name, never by the rule list, and no winner of an overlap is named (none exists).
 */
export interface RoutingCheckResult {
  record: { system: 'jira' | 'fresh'; id: string; requestedId: string; title: string; connection: { id: string; name: string } };
  holders: RoutingHolder[];
  /** Two or more enabled rules would create the counterpart: whichever job runs first links the record. */
  overlap: boolean;
  /** Every rule is held for maintenance (the pause or a window of every rule), so no rule runs now; `maintenance` says by what. */
  maintenancePaused: boolean;
  maintenance: MaintenanceHold | null;
  rules: RoutingCheckRule[];
}

/**
 * What one step of the connection diagnostics proved (JFSHD-187):
 * - `CONFIRMED`: the provider answered the read the sync makes, with usable data;
 * - `DENIED`: HTTP 401 or 403, or Jira's 404 for a project the account cannot see;
 * - `UNSUPPORTED`: the product, or this site, has no such operation;
 * - `TEMPORARY`: a rate limit, a timeout, a network error or HTTP 5xx, so nothing is known about access;
 * - `UNEXPECTED`: any other answer, or one whose shape the sync cannot read;
 * - `UNCONFIRMED`: a read cannot prove it (write rights above all, or an empty catalogue that can mean a missing right);
 * - `NOT_RUN`: not checked, for the reason in `explanation`.
 */
export type DiagnosticStatus = 'CONFIRMED' | 'DENIED' | 'UNSUPPORTED' | 'TEMPORARY' | 'UNEXPECTED' | 'UNCONFIRMED' | 'NOT_RUN';

/** One step of the connection diagnostics. Every text is fixed by Sync Hub: never provider text, a record or a credential. */
export interface DiagnosticCheck {
  /** Stable id, e.g. `auth`, `project`, `search`, `ticketFields`, `write.comments`. */
  id: string;
  title: string;
  /** What the capability is: a read the step made, or a write only listed (never tried). */
  kind: 'read' | 'write';
  status: DiagnosticStatus;
  /** HTTP status of the answer that decided the step; null without one (no request, a network error or a success). */
  httpStatus: number | null;
  explanation: string;
  /** What the operator can do next; null when nothing is needed. */
  nextAction: string | null;
  /** How long the step's requests took, pacing included; null when it sent none. */
  durationMs: number | null;
  /** When the step ended (ISO); null when it sent no request. */
  checkedAt: string | null;
}

/** Result of POST /api/connections/:id/diagnostics: read-only checks of one connection, in the order they ran. */
export interface ConnectionDiagnostics {
  connectionId: string;
  /** `updatedAt` of the connection the checks used: a result of an earlier configuration is not shown. */
  connectionUpdatedAt: string;
  provider: 'jira' | 'freshservice' | 'freshdesk';
  /** Jira only: requests went through the Atlassian API gateway (scoped token). */
  apiGateway: boolean;
  /** What the checks were scoped to; null members were not given. */
  context: { integrationId: string | null; integrationName: string | null; projectKey: string | null; issueType: string | null; workspaceId: number | null };
  startedAt: string;
  finishedAt: string;
  /** Requests sent, never above the limit of one run. */
  requests: number;
  /** End of the site's rate-limit pause (ISO) when it stopped the run; null otherwise. */
  pausedUntil: string | null;
  checks: DiagnosticCheck[];
}

/** Result of POST /api/jira/jql/test: whether Jira accepts the JQL and what it matches (count is approximate on Cloud). */
export interface JqlTestResult {
  valid: boolean;
  /** The JQL actually sent: the input scoped to the project and issue type, a trailing ORDER BY removed ('' when the input is only an ORDER BY and nothing is sent). */
  jql: string;
  count: number | null;
  sampleKeys: string[];
  error: string | null;
}

/** One field of a Jira create screen, as returned by GET /api/jira/createmeta. */
export interface JiraCreateMetaFieldInfo {
  fieldId: string;
  name: string;
  required: boolean;
  /** Jira fills the field itself when it is left out (e.g. reporter). */
  hasDefaultValue: boolean;
  schema?: { type?: string; custom?: string; items?: string };
  /** Labels of the field's enabled `allowedValues` (option `value`, else `name`); absent when it lists none. */
  options?: string[];
}

/** Result of GET /api/jira/createmeta. */
export interface JiraCreateMetaResult {
  issueTypeId: string;
  fields: JiraCreateMetaFieldInfo[];
  /** The page cap stopped the read, so fields may be missing. */
  truncated: boolean;
}

/** A provider list a rule's settings are compared with by the metadata check (JFSHD-161, Project Pitfalls §53). */
export type MetadataCatalogue = 'jiraProject' | 'jiraStatuses' | 'jiraFields' | 'jiraOptions' | 'jiraPriorities' | 'jiraUsers'
  | 'freshFields' | 'freshAgents' | 'freshGroups' | 'freshDepartments' | 'freshCompanies' | 'freshWorkspaces';

/** A rule setting that names something Jira or Freshworks no longer has. */
export interface MetadataFinding {
  catalogue: MetadataCatalogue;
  /** The setting, as the rule editor numbers it: `Status row 3 (Waiting ⟷ 6)`. */
  setting: string;
  message: string;
  /** What ends the finding. */
  action: string;
  /** The rule editor stage that holds the setting. */
  stage: 'general' | 'features' | 'filters' | 'statuses' | 'priorities' | 'fields';
}

/** How one catalogue was read; only the catalogues the rule uses are listed. */
export interface MetadataCatalogueState {
  catalogue: MetadataCatalogue;
  title: string;
  /** `PARTIAL`: read, but some settings could not be confirmed (`reason`). `NOT_CHECKED`: not read, which proves nothing. */
  status: 'CHECKED' | 'PARTIAL' | 'NOT_CHECKED';
  reason: string | null;
  /** When the catalogue was last read (ISO 8601 UTC): before this check when `NOT_CHECKED`, and its findings are as old. Null when never. */
  readAt: string | null;
}

/** The stored result of one metadata check of a rule. */
export interface MetadataCheck {
  checkedAt: string;
  /** Provider requests the check sent. */
  requests: number;
  catalogues: MetadataCatalogueState[];
  findings: MetadataFinding[];
}

/** Response of GET and POST /api/integrations/:id/metadata-check. */
export interface MetadataCheckResponse {
  /** Null when the rule was never checked. */
  check: MetadataCheck | null;
  /** False when the rule or one of its connections changed after `check`: health and the Inbox then ignore it. */
  current: boolean;
  running: boolean;
}

/** One detected problem; `area` tells the dashboard where the operator can act on it. */
export interface HealthProblem {
  area: 'database' | 'queue' | 'polling' | 'backups' | 'rules' | 'alerts' | 'metadata';
  message: string;
}

/** A connection whose site is held back by a provider rate limit (an HTTP 429 or a used-up Freshworks window). */
export interface RateLimitedConnection {
  connectionId: string;
  name: string;
  provider: Connection['type'];
  pausedUntil: string;
}

/**
 * The global maintenance pause (setting `maintenance_paused`, GET/POST /api/settings/maintenance). While `paused`, polling,
 * the queue worker and historical migrations hold; `since` is when the current pause began, `resumedAt` when the last one ended
 * (health measures staleness after a resume from then). ISO 8601 UTC, null when unknown.
 */
export interface MaintenanceState {
  paused: boolean;
  since: string | null;
  resumedAt: string | null;
}

/** How a maintenance window ends: by itself at its end, or only when an operator resumes sync (its end is then the planned one). */
export type MaintenanceResumeMode = 'AUTO' | 'MANUAL';

/** `UPCOMING` before the start; `ACTIVE` from the start until the end; `AWAITING_RESUME` a MANUAL window past its end that nobody has resumed: it still holds sync. */
export type MaintenanceWindowState = 'UPCOMING' | 'ACTIVE' | 'AWAITING_RESUME';

/**
 * A planned one-time maintenance window that has not ended (JFSHD-186). It holds sync from `startsAt` (included) to
 * `endsAt` (excluded), of every rule or of the rules that use its connection on either side, apart from the manual pause.
 */
export interface MaintenanceWindow {
  id: string;
  /** The connection it is for; null for every rule. */
  connection: { id: string; name: string; type: Connection['type'] } | null;
  /** ISO 8601 UTC. */
  startsAt: string;
  endsAt: string;
  /** The IANA time zone it was planned in. */
  timezone: string;
  /** The start and end on the clock of `timezone`, with the UTC offset: `Tuesday 2026-12-29 22:00 Europe/Kyiv (UTC+02:00)`. */
  startText: string;
  endText: string;
  resumeMode: MaintenanceResumeMode;
  reason: string;
  state: MaintenanceWindowState;
  /** ACTIVE with at most 15 minutes left. */
  endsSoon: boolean;
  /** The rules it holds: those that use the connection now. */
  rules: MaintenanceRule[];
}

/** A rule a maintenance window holds; a disabled one does not run anyway. */
export interface MaintenanceRule {
  id: string;
  name: string;
  enabled: boolean;
}

/** Response of GET /api/settings/maintenance/windows: the windows that have not ended, by start. */
export interface MaintenanceWindowsResponse {
  windows: MaintenanceWindow[];
}

/**
 * Body of the maintenance window routes. `start` and `end` are local times of `timezone` (`YYYY-MM-DDTHH:mm`); in the
 * hour that repeats when the clock goes back `startOffset` / `endOffset` (`+02:00`) says which one is meant. An edit may
 * leave `start` out, which keeps it.
 */
export interface MaintenanceWindowRequest {
  connectionId: string | null;
  start?: string;
  startOffset?: string;
  end: string;
  endOffset?: string;
  timezone: string;
  resumeMode: MaintenanceResumeMode;
  reason: string;
}

/** Response of POST /api/settings/maintenance/windows/preview: what the request would store and hold. */
export interface MaintenanceWindowPreview extends Pick<MaintenanceWindow, 'startsAt' | 'endsAt' | 'timezone' | 'startText' | 'endText' | 'rules'> {
  durationMinutes: number;
  /** Other connections to the same site with rules the window does not hold: they go on calling that site. */
  sameSite: Array<{ id: string; name: string }>;
}

/** A refused window time; `choices` lists the two instants of a local time that occurs twice. */
export interface MaintenanceWindowTimeError {
  error: string;
  field: 'start' | 'end';
  choices?: Array<{ offset: string; at: string }>;
}

/** What holds a rule's sync for maintenance now: the manual pause or a window. */
export interface MaintenanceHold {
  /** What holds it, in words, with the window's reason. */
  detail: string;
  /** When it ends by itself (ISO 8601 UTC); null when an operator has to end it. */
  until: string | null;
}

/**
 * Where discovery of one rule direction stands (`pollingCoverageOf`), first match wins: `OFF` not polled (rule disabled,
 * direction not polled by the rule, a connection not assigned); `PAUSED` held by the maintenance pause or a maintenance
 * window; `OUTSIDE_SCHEDULE` outside the rule's operating hours; `FAILED` the last cycle failed and kept its checkpoint;
 * `OVERDUE` no cycle completed for too long (`stale`); `RATE_LIMITED` the site the direction reads is paused by a rate limit; `INITIAL` no cycle completed
 * yet; `CATCHING_UP` the last completed cycle was partial and the next one continues from its checkpoint; `CURRENT` the
 * last completed cycle read its whole window.
 */
export type PollingCoverage = 'OFF' | 'PAUSED' | 'OUTSIDE_SCHEDULE' | 'FAILED' | 'OVERDUE' | 'RATE_LIMITED' | 'INITIAL' | 'CATCHING_UP' | 'CURRENT';

/**
 * One linked-pair sweep group of a direction, as of the last time its pairs were queued for a check (the checks run later
 * in the queue): `OFF` switched off in `linkedSweep`; `DEFERRED` due, but held because the last cycle was partial or failed
 * (`lastAt` stays the last sweep that ran); `NEVER` not swept yet; `DONE` last swept at `lastAt`.
 */
export interface LinkedSweepStatus {
  state: 'OFF' | 'DEFERRED' | 'NEVER' | 'DONE';
  lastAt: string | null;
}

/**
 * One polling direction of a parsed rule in the health report: every direction with a checkpoint row, and every direction an
 * enabled rule with both connections assigned polls that has none yet (then `cursor`, `lastCompletedAt` and `nextRunAt` are null).
 */
export interface HealthPollingRow {
  integrationId: string;
  name: string;
  direction: string;
  lastCompletedAt: string | null;
  lastError: string | null;
  nextRunAt: string | null;
  stale: boolean;
  /**
   * The checkpoint: changes before it were discovered and queued; the next cycle reads from it minus the five-minute overlap,
   * or exactly from it when `lastScan` is `PARTIAL`. Before the first completed cycle it is where discovery starts; null without a checkpoint row.
   */
  cursor: string | null;
  /** How the last completed cycle read its window; null before the first one (or for one completed before this was recorded). */
  lastScan: PollingScan | null;
  coverage: PollingCoverage;
  activeSweep: LinkedSweepStatus;
  closedSweep: LinkedSweepStatus;
}

/** Response of GET /api/health/details (also the source of the dashboard health widget). */
export interface HealthReport {
  status: 'ok' | 'degraded' | 'error';
  checkedAt: string;
  /** Version from package.json. */
  version: string;
  /** `git describe` of the build (APP_BUILD), null when the build did not set it. */
  build: string | null;
  uptimeSeconds: number;
  problems: HealthProblem[];
  database: { ok: boolean; sizeBytes: number | null; walBytes: number | null };
  /**
   * `oldestDueAgeSeconds`: the longest a due PENDING job has waited; while only some rules are held for maintenance their
   * jobs do not count. `overdueSeconds`: the longest wait among the jobs that nothing holds and that have waited too long,
   * also since the end of their rule's last maintenance; null when none has.
   */
  queue: { pending: number; processing: number; failed: number; oldestDueAgeSeconds: number | null; overdueSeconds: number | null };
  /** Connections held back by a provider rate limit, same-site siblings included; [] when none. */
  rateLimits: RateLimitedConnection[];
  polling: HealthPollingRow[];
  backups: { supported: boolean; enabled: boolean; lastBackupAt: string | null; lastError: string | null; overdue: boolean };
  /** The manual maintenance pause; while paused, polling staleness and waiting queue jobs are not reported as problems. */
  maintenance: MaintenanceState;
  /** The maintenance windows in effect now (never an upcoming one); the rules they hold are treated like under the pause. */
  maintenanceWindows: MaintenanceWindow[];
  /** Inbox item counts; set only by GET /api/health/details, null when they could not be computed. */
  inbox?: InboxSummary | null;
  /** The debug trace store; information only, a disabled store is not a problem. Absent when the server has none. */
  traceStore?: TraceStoreStatus;
}

/** Groups of the Inbox (GET /api/inbox), in display order. */
export type InboxGroup = 'system' | 'rules' | 'metadata' | 'polling' | 'intents' | 'links' | 'jobs';

/** Item counts of the Inbox. `total` is their sum (the sidebar badge); a group in `unavailable` could not be evaluated and counts 0. */
export interface InboxSummary {
  total: number;
  counts: Record<InboxGroup, number>;
  unavailable: InboxGroup[];
}

/** A FAILED queue job as the Inbox lists it: entity ids extracted on the server, never the payload. */
export interface InboxJob {
  id: string;
  type: string;
  attempts: number;
  maxAttempts: number;
  /** The attempt limit of its retries (12 for outages and authentication errors), null when it never retried; it replaces maxAttempts once set. */
  retryBudget: number | null;
  /** Redacted. */
  lastError: string | null;
  /** SQLite UTC text (`YYYY-MM-DD HH:MM:SS`). */
  updatedAt: string;
  integrationId: string | null;
  /** null when the rule no longer exists or the job names none. */
  integrationName: string | null;
  direction: string | null;
  jiraKey: string | null;
  freshTicketId: number | null;
  /** Browser URL of `jiraKey` / `freshTicketId` through the rule's connection; null when it cannot be built. */
  jiraUrl: string | null;
  freshUrl: string | null;
  /** Whether the Inbox offers Retry; `note` says why it does not. */
  retryable: boolean;
  note: string | null;
}

/** Category of a stored sync error, read from the template of `classifySyncError` (`errorCategoryOf`). */
export type ErrorCategory = 'RATE_LIMIT' | 'UPSTREAM_OUTAGE' | 'NETWORK_ERROR' | 'VALIDATION' | 'AUTH' | 'NOT_FOUND' | 'CONFLICT' | 'UNKNOWN';

/**
 * Standalone FAILED jobs of the Inbox (those `counts.jobs` counts) of one rule and direction that failed with the same
 * cause (GET /api/inbox?view=groups). A job that stored no error text is a group of its own.
 */
export interface InboxJobGroup {
  /** Stable while the rule, direction, category and cause stay the same (24 hex characters). */
  id: string;
  integrationId: string | null;
  /** null when the rule no longer exists or the jobs name none. */
  integrationName: string | null;
  direction: string | null;
  category: ErrorCategory;
  /**
   * The redacted error with record-specific parts replaced (`<issue>`, `#<id>`, `<id>`, `<email>`, `[marker]`, the
   * retry delay of a 429, the issue and stop of a missing Jira transition); null when the job stored no error text.
   */
  cause: string | null;
  /** Exact number of its FAILED jobs. */
  jobs: number;
  /** Distinct records its jobs name (Jira issue or Freshworks ticket); a job that names none counts as one. */
  records: number;
  /** SQLite UTC text: the oldest and the newest failure among its FAILED jobs still stored. */
  firstFailedAt: string;
  lastFailedAt: string;
}

/** The `jobGroups` part of GET /api/inbox?view=groups: one page of the groups that match the filters. */
export interface InboxJobGroups {
  /** Groups matching the filters. */
  total: number;
  /** FAILED jobs in the groups matching the filters; without filters it equals `counts.jobs`. */
  jobs: number;
  limit: number;
  offset: number;
  /** Most jobs first, then the latest failure first. */
  items: InboxJobGroup[];
}

/** Response of GET /api/inbox/job-groups/:id: one page of a group's FAILED jobs, newest first. */
export interface InboxJobGroupPage {
  checkedAt: string;
  /** null when the group has no standalone FAILED job any more (retried, dismissed, purged or now listed under a pair or creation). */
  group: InboxJobGroup | null;
  /** Jobs of the group matching `record`; equals `group.jobs` without it. */
  total: number;
  limit: number;
  offset: number;
  jobs: InboxJob[];
}

/** A service-wide problem the Inbox lists. */
export interface InboxSystemItem {
  kind: 'ENCRYPTION_KEY_MISSING' | 'ALERTS_UNREADABLE' | 'BACKUP_FAILED' | 'BACKUP_OVERDUE' | 'QUEUE_STALE';
  severity: 'error' | 'warning';
  message: string;
}

/**
 * A rule without a Jira or Freshworks connection that is enabled or has queued jobs waiting for one, or a rule row whose
 * stored configuration cannot be parsed (`invalid`).
 */
export interface InboxRuleItem {
  integrationId: string;
  integrationName: string;
  enabled: boolean;
  missing: Array<'jira' | 'fresh'>;
  /** PENDING or PROCESSING jobs of the rule, postponed until it has both connections. */
  waitingJobs: number;
  /** Only for a row whose stored configuration cannot be parsed (polling and sync skip it); `missing` is then [] and its waiting jobs are not postponed. */
  invalid?: true;
}

/** An enabled rule whose last metadata check found settings that Jira or Freshworks no longer has (JFSHD-161). */
export interface InboxMetadataItem {
  integrationId: string;
  integrationName: string;
  checkedAt: string;
  findings: MetadataFinding[];
  /** The catalogues that could not be read, or only in part. */
  incomplete: MetadataCatalogueState[];
}

/** A polling direction that failed or has not completed for too long while it is expected to run. */
export interface InboxPollingItem {
  integrationId: string;
  integrationName: string;
  direction: PollingState['direction'];
  /** The polled connection: Jira for JIRA_TO_FRESH, Freshworks for FRESH_TO_JIRA. */
  connectionId: string;
  connectionName: string | null;
  /** Redacted. */
  lastError: string | null;
  lastCompletedAt: string | null;
  stale: boolean;
}

/** An unresolved creation intent: a create request was sent and its outcome is unknown. */
export interface InboxIntent {
  integrationId: string;
  integrationName: string | null;
  ruleEnabled: boolean;
  ruleDirection: SyncDirection | null;
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  sourceId: string;
  sourceUrl: string | null;
  marker: string;
  /** ISO 8601, UTC. */
  createdAt: string;
  /** Exact number of FAILED jobs of this source; `jobs` holds at most the newest three. */
  failedJobs: number;
  jobs: InboxJob[];
}

/** A pair that needs a decision, with its FAILED jobs. */
export interface InboxLink extends LinkRow {
  /** Exact number of FAILED jobs of this pair; `jobs` holds at most the newest three. */
  failedJobs: number;
  jobs: InboxJob[];
}

/** Response of GET /api/inbox. The intents, links and jobs lists hold at most 100 items; `counts` stay exact. */
export interface InboxDetails extends InboxSummary {
  checkedAt: string;
  /** Only with `view=groups`; null when the jobs could not be grouped (the counts are unaffected). */
  jobGroups?: InboxJobGroups | null;
  items: {
    system: InboxSystemItem[];
    rules: InboxRuleItem[];
    metadata: InboxMetadataItem[];
    polling: InboxPollingItem[];
    intents: InboxIntent[];
    links: InboxLink[];
    jobs: InboxJob[];
  };
}

/** Response of GET /api/stats: the dashboard KPI counters. */
export interface DashboardStats {
  syncLinksCount: number;
  syncedTasksCount: number;
  queuePendingCount: number;
  queueFailedCount: number;
  successLogsCount: number;
  errorLogsCount: number;
  activeIntegrationsCount: number;
}

/**
 * How a rule revision came about. BASELINE: recorded at the upgrade to schema v3 for a rule that existed before.
 * ROLLBACK: a restore of an earlier revision (an ordinary save). APPLY: created or updated by a declarative configuration
 * apply (`POST /api/integrations/apply`). DELETE: the rule was deleted; its history is kept.
 */
export type RevisionKind = 'BASELINE' | 'CREATE' | 'UPDATE' | 'IMPORT' | 'APPLY' | 'ROLLBACK' | 'DELETE';

/**
 * One changed top-level rule setting between two revisions. `before`/`after` are the stored values (null when unset);
 * `added`/`removed` are set for list settings only, with items compared by their canonical JSON.
 */
export interface RuleChange {
  field: string;
  label: string;
  before: unknown;
  after: unknown;
  added?: unknown[];
  removed?: unknown[];
}

/** One revision as GET /api/integrations/:id/revisions lists it. */
export interface IntegrationRevision {
  version: number;
  kind: RevisionKind;
  /** `session:<8 hex of the session hash>`, `management-token`, `insecure-local` or `system`. */
  actor: string;
  summary: string;
  note: string | null;
  /** ROLLBACK: the version that was restored. */
  restoredVersion: number | null;
  createdAt: string;
  /** Against the previous revision that has a stored configuration; empty for the first one. */
  changes: RuleChange[];
  /** The rule exists, this revision has a configuration, is not a deletion and is not the current version. */
  restorable: boolean;
}

/** Response of GET /api/integrations/:id/revisions, newest first. `nextBefore` pages to older revisions; null at the end. */
export interface IntegrationRevisionsPage {
  integrationId: string;
  /** Null when the rule no longer exists (its history is kept). */
  currentVersion: number | null;
  revisions: IntegrationRevision[];
  nextBefore: number | null;
}

/** What `POST /api/integrations/apply` does (or, in a dry run, would do) with one rule of the file. */
export type IntegrationApplyAction = 'create' | 'update' | 'unchanged';

/** One rule of a declarative apply or its dry run, in file order. */
export interface IntegrationApplyItem {
  slug: string;
  /** The rule name as the file sets it (with the POST /api/integrations default when absent). */
  name: string;
  action: IntegrationApplyAction;
  /** The rule the slug names; null for a rule a dry run would create. */
  integrationId: string | null;
  /**
   * The settings an update changes, as the rule history lists them, then its folder and tag changes
   * (`organization.folder`, `organization.tags`) when the file has `organization`; empty for a create and an unchanged rule.
   */
  changes: RuleChange[];
  /** The revision an applied create or update recorded; absent in a dry run and for an unchanged rule. */
  version?: number | null;
  /** Why this rule cannot be applied; when any rule has one, nothing is saved. */
  error?: string;
}

/** Response of POST /api/integrations/apply and POST /api/integrations/apply/dry-run (also the body of their 409). */
export interface IntegrationApplyResponse {
  dryRun: boolean;
  /** True when the rules were saved (never in a dry run or a refusal). */
  applied: boolean;
  summary: Record<IntegrationApplyAction, number>;
  results: IntegrationApplyItem[];
  /** Set on a 409: the number of rules that cannot be applied. */
  error?: string;
}

/** How an administrative request was authenticated. */
export type AdminAuthMode = 'session' | 'bearer' | 'insecure_local';

/** One row of the administrative audit log (GET /api/audit/admin). Never holds a secret or a request body. */
export interface AdminAuditEntry {
  id: string;
  /** `session:<8 hex of the session hash>`, `management-token` or `insecure-local`. */
  actor: string;
  authMode: AdminAuthMode;
  /** Stable dotted name, e.g. `integration.save`. */
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  /** Allowlisted, secret-free details of the change; null when none. */
  summary: Record<string, unknown> | null;
  /** HTTP status code of the response. */
  outcome: number;
  /** The client address as the server saw it (honours TRUST_PROXY); informative, not proof. */
  ipAddress: string | null;
  createdAt: string;
}

/** Response of GET /api/audit/admin, newest first. Pass `nextCursor` as `cursor` for older entries; null at the end. */
export interface AdminAuditPage {
  entries: AdminAuditEntry[];
  nextCursor: number | null;
}
