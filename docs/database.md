# Database Architecture & Schema Specification

This document provides a comprehensive specification of the SQLite database architecture, entity schemas, indexes, TypeScript mappings, and automatic migration system implemented in [`AppDatabase`](../src/db/database.ts) ([`src/db/database.ts`](../src/db/database.ts)) and [`src/types/index.ts`](../src/types/index.ts).

---

## 1. Overview

The synchronization engine employs an embedded **SQLite 3** relational database managed via the [`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) native C++ binding for Node.js. It requires zero external database daemon infrastructure and provides high-throughput, low-latency synchronous operations.

### Key Database Properties

* **File Storage**: Defaults to `./data/sync.db`. The parent directory is created recursively on startup if missing ([`src/db/database.ts`](../src/db/database.ts)).
* **Write-Ahead Logging (WAL)**: Enabled on connection via `PRAGMA journal_mode = WAL;` ([`src/db/database.ts`](../src/db/database.ts)). WAL provides concurrent reads during active writes, significantly reduces disk I/O bottlenecks, and guarantees ACID compliance.
* **Foreign Key Constraints**: Enabled on connection via `PRAGMA foreign_keys = ON;` ([`src/db/database.ts`](../src/db/database.ts)). Enforces referential integrity with cascading deletions (`ON DELETE CASCADE`) across child entities. `queue_jobs` (`integration_id`), `creation_intents` and `side_effect_intents` have no foreign key to `integrations`, so `deleteIntegration` removes their `PENDING`/`FAILED` jobs and intents explicitly in one transaction (it also deletes the rule's `ignored_records` explicitly, although they cascade, so the cleanup does not depend on the foreign-key pragma) (and refuses while a job is `PROCESSING` or a migration task `RUNNING`, `PAUSING` or `CANCELLING`). `integration_revisions` has no foreign key either, on purpose: the rule's history is kept, with a `DELETE` revision on top. `countWorkByIntegration` (the `summary` of `GET /api/integrations`) counts the same `PENDING`/`FAILED` jobs per `integration_id`, next to the links per rule, with one grouped query per table.
* **Concurrency & Job Locking**: Uses atomic SQLite transactions (`db.transaction(...)`) for queue job reservation and status updates. The worker claims jobs by priority tier and shares claims fairly among integrations within the highest eligible tier (see Claiming under [`queue_jobs`](#38-queue_jobs)).
* **Debug trace file**: Debug traces are not stored in this database. They go to a second SQLite file next to it, `<db base>.traces.db` (`./data/sync.traces.db` by default), see [§3.18](#318-the-trace-file-tracesdb).
* **JSON Serialization**: Complex relational properties (mappings, trigger filters, user mappings, payloads) are stored as UTF-8 `TEXT` JSON columns and mapped into strongly typed TypeScript structures on hydration.

---

## 2. Entity-Relationship Diagram

The following Mermaid diagram outlines the relational structure, primary keys, foreign keys, and cardinalities between tables:

```mermaid
erDiagram
    connections ||--o{ integrations : "jira_connection_id / fresh_connection_id (logical, no FK)"
    integrations ||--o{ polling_state : "discovery checkpoints"
    integrations ||--o{ sync_links : "defines pairing for"
    integrations ||--o{ migration_tasks : "target of batch"
    migration_tasks ||--o{ migration_items : "records to sync"
    sync_links ||--o{ synced_tasks : "has subtasks"
    sync_links ||--o{ synced_comments : "tracks synced notes"
    sync_links ||--o{ synced_attachments : "tracks synced files"
    integrations ||--o{ sync_logs : "records logs (logical)"
    integrations ||--o{ creation_intents : "owns create attempts (logical, no FK)"
    integrations ||--o{ side_effect_intents : "reserves side effects (logical, no FK)"
    sync_links ||--o{ side_effect_intents : "link-scoped effects (logical, no FK)"
    rule_folders ||--o{ integrations : "organizes (logical, no FK; organization only)"
    integrations ||--o{ ignored_records : "records excluded from re-creation"
    integrations ||--o| rule_metadata_checks : "last settings check"
    connections ||--o{ maintenance_windows : "planned windows"
    integrations ||--o{ integration_revisions : "configuration history (logical, no FK; kept after delete)"

    settings {
        TEXT key PK "Configuration key identifier"
        TEXT value "JSON or raw string configuration payload"
        DATETIME updated_at "Timestamp of last modification"
    }

    connections {
        TEXT id PK "Connection UUID"
        TEXT type "jira | fresh"
        TEXT name "Display name"
        TEXT config "JSON JiraConfig or FreshConfig (enc:v1 when a key is set)"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Last modification timestamp"
    }

    integrations {
        TEXT id PK "Rule UUID"
        TEXT name "Human-readable rule name"
        TEXT slug "Config slug for declarative apply (NULL = none; unique when set)"
        TEXT folder_id "Rule folder of the Sync rules page (NULL = none; organization only, not on IntegrationRule)"
        TEXT org_tags "JSON array of organizational tags (NULL = none; not on IntegrationRule)"
        INTEGER enabled "Flag: 1 active, 0 disabled"
        TEXT jira_connection_id "Jira connection (NULL = unassigned)"
        TEXT fresh_connection_id "Freshworks connection (NULL = unassigned)"
        TEXT jira_project_key "Jira project identifier"
        TEXT jira_issue_type "Jira issue type name"
        TEXT fresh_ticket_type "Freshworks ticket type"
        INTEGER fresh_department_id "Freshservice department ID"
        INTEGER fresh_group_id "Freshworks assignment group ID"
        INTEGER fresh_company_id "Freshdesk company ID"
        INTEGER fresh_product_id "Freshdesk product ID"
        INTEGER fresh_workspace_id "Freshservice workspace ID"
        TEXT direction "BIDIRECTIONAL | JIRA_TO_FRESH | FRESH_TO_JIRA"
        TEXT conflict_resolution "LAST_WINS | JIRA_WINS | FRESH_WINS"
        INTEGER sync_comments "Flag: 1 enables comment sync"
        INTEGER sync_attachments "Flag: 1 enables attachment sync"
        INTEGER sync_only_public_attachments "Flag: 1 syncs public attachments only"
        INTEGER sync_internal_notes "Flag: 1 mirrors internal comments/notes"
        INTEGER sync_inline_images "Flag: 1 parses & transforms inline images"
        INTEGER pairing_comment_enabled "Flag: 1 posts reciprocal pairing comment"
        INTEGER technical_signatures_enabled "Flag: 1 adds technical signatures to new synced comments"
        TEXT jira_unflagged_comment_visibility "INTERNAL | PUBLIC for unflagged Jira comments"
        TEXT fresh_resolve_fields "JSON array of FreshResolveField"
        INTEGER fresh_bypass_mandatory_on_resolve "Flag: 1 sends bypass_mandatory=true on resolve and on later updates while closed"
        TEXT jira_transition_fields "JSON array of JiraTransitionField"
        TEXT jira_transition_paths "JSON array of JiraTransitionPath"
        TEXT fresh_closed_statuses "JSON array of custom closed Freshworks codes"
        TEXT on_remote_delete "ADD_INTERNAL_NOTE | CLOSE_COUNTERPART (NULL = mark only)"
        TEXT remote_delete_close "JSON RemoteDeleteClose"
        TEXT on_comment_delete "MARK_DELETED (NULL = ignore)"
        TEXT title_templates "JSON TitleTemplates (NULL = unset)"
        TEXT comment_header_templates "JSON CommentHeaderTemplates (NULL = default headers)"
        TEXT label_tag_filter "JSON LabelTagFilter (NULL = no filter)"
        TEXT trigger_filters "JSON TriggerFiltersConfig object"
        TEXT jira_custom_field_for_ticket_id "Jira custom field key for Fresh ticket ID"
        TEXT fresh_custom_field_for_issue_key "Fresh custom field key for Jira issue key"
        TEXT status_mappings "JSON array of StatusMappingItem"
        TEXT priority_mappings "JSON array of PriorityMappingItem"
        TEXT user_sync "JSON UserSyncConfig object"
        TEXT issue_linking "JSON IssueLinkingConfig object"
        TEXT subtask_sync "JSON SubtaskSyncConfig object"
        TEXT field_mappings "JSON array of FieldMapping"
        TEXT filter_jira_jql "Optional JQL filter condition"
        TEXT filter_fresh_condition "Legacy, no longer read or written"
        INTEGER working_on_weekends "Allow weekend processing (when working_days is NULL)"
        TEXT working_hours_from "HH:mm start in schedule_timezone"
        TEXT working_hours_to "HH:mm end in schedule_timezone"
        TEXT schedule_timezone "IANA time zone of the schedule (NULL = UTC)"
        TEXT working_days "JSON array of weekdays 0-6 (NULL = from working_on_weekends)"
        TEXT holiday_dates "JSON array of YYYY-MM-DD local dates (NULL = none)"
        INTEGER resync_checks "Sweep linked records every polling cycle"
        INTEGER polling_interval_seconds "Discovery interval; default 120"
        TEXT linked_sweep "JSON: linked-record sweep per group"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Last update timestamp"
    }

    sync_links {
        TEXT id PK "Sync link UUID"
        TEXT integration_id FK "References integrations(id)"
        TEXT jira_connection_id "Jira connection of the issue ('' = legacy)"
        TEXT fresh_connection_id "Freshworks connection of the ticket ('' = legacy)"
        TEXT jira_issue_id "Jira numerical issue ID"
        TEXT jira_issue_key UK "Jira issue key; UNIQUE with jira_connection_id"
        INTEGER fresh_ticket_id UK "Freshworks ticket ID; UNIQUE with fresh_connection_id"
        TEXT jira_checksum "SHA-256 hash of last synced Jira issue state"
        TEXT fresh_checksum "SHA-256 hash of last synced Freshworks state"
        DATETIME last_synced_at "Timestamp of last successful synchronization"
        TEXT metadata "JSON object for arbitrary link metadata"
    }

    synced_tasks {
        TEXT id PK "Synced task UUID"
        TEXT sync_link_id FK "References sync_links(id)"
        TEXT jira_connection_id "Jira connection of the subtask ('' = legacy)"
        TEXT jira_subtask_key UK "Jira subtask key; UNIQUE with jira_connection_id"
        INTEGER fresh_task_id "Freshservice task ID"
        INTEGER fresh_ticket_id "Freshservice parent ticket ID"
        TEXT status "Cached task status"
        TEXT metadata "JSON origin and per-side title/status snapshots"
        DATETIME last_synced_at "Timestamp of last subtask sync"
    }

    synced_comments {
        INTEGER id PK "Autoincrementing surrogate ID"
        TEXT sync_link_id FK "References sync_links(id)"
        TEXT jira_comment_id "Jira comment ID"
        INTEGER fresh_note_id "Freshworks conversation note ID"
        TEXT content_hash "Cryptographic hash of normalized comment text"
        INTEGER target_private "Target copy visibility (1 private/internal, 0 public, NULL legacy)"
        TEXT source "JIRA | FRESH: side the comment was written on; UNKNOWN: settled as unprovable (NULL: not recorded)"
        DATETIME created_at "Creation timestamp"
    }

    synced_attachments {
        INTEGER id PK "Autoincrementing surrogate ID"
        TEXT sync_link_id FK "References sync_links(id)"
        TEXT jira_attachment_id "Jira attachment ID"
        INTEGER fresh_attachment_id "Freshworks attachment ID"
        TEXT file_name "Original file name"
        INTEGER file_size "File size in bytes"
        TEXT file_hash "Cryptographic SHA256 content hash"
        DATETIME created_at "Creation timestamp"
    }

    sync_logs {
        TEXT id PK "Audit log entry UUID"
        TEXT integration_id "Associated integration ID (optional)"
        TEXT jira_key "Associated Jira issue key (optional)"
        INTEGER fresh_id "Associated Freshworks ticket ID (optional)"
        TEXT trigger_source "POLLING | MANUAL | MIGRATION"
        TEXT action "CREATE_ISSUE | CREATE_TICKET | UPDATE_... | SYNC_... | RECONCILE | LINK | UNLINK"
        TEXT status "SUCCESS | FAILED | SKIPPED | PENDING"
        TEXT message "Descriptive summary message"
        TEXT payload "JSON dump of request/event context"
        TEXT error "Error message or stack trace"
        DATETIME created_at "Creation timestamp"
        TEXT run_id "Run (processed record) the entry belongs to"
        INTEGER attempt "Execution number within the run"
        TEXT direction "JIRA_TO_FRESH | FRESH_TO_JIRA (optional)"
        INTEGER rule_version "Rule revision the run used (optional)"
    }

    queue_jobs {
        TEXT id PK "Queue job UUID"
        TEXT type "POLL_SYNC | MANUAL_SYNC | RESYNC_LINK | REMOTE_DELETION"
        TEXT payload "JSON payload arguments"
        TEXT status "PENDING | PROCESSING | COMPLETED | FAILED"
        INTEGER attempts "Current attempt counter"
        INTEGER max_attempts "Retry threshold limit (default 5; outage-class errors allow 12)"
        INTEGER retry_budget "Effective retry limit persisted for crash recovery"
        TEXT last_error "Most recent real error; deferrals never write it"
        TEXT scheduled_by "What set scheduled_at last: RETRY or a deferral kind (optional)"
        TEXT deferral_reason "Text of the last deferral (optional)"
        TEXT deferred_at "Time of the last deferral (optional)"
        TEXT dedup_key "Polling integration/direction/entity identity"
        INTEGER priority "Claim tier: 10 manual, 20 discovery, 30 resync, 40 sweep"
        TEXT integration_id "Rule from the payload, for fair claims"
        DATETIME scheduled_at "Timestamp when job is eligible for processing"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Status change timestamp"
    }

    creation_intents {
        TEXT direction PK "JIRA_TO_FRESH | FRESH_TO_JIRA (composite PK with source_connection_id, source_id)"
        TEXT source_connection_id PK "Connection the source record lives in ('' = legacy)"
        TEXT source_id PK "Source record identity (composite PK)"
        TEXT integration_id "Owning integration ID (no foreign key)"
        TEXT marker UK "Random marker embedded in the target description"
        TEXT remote_result "JSON provider creation response or recovered target"
        TEXT source_snapshot "JSON creation baseline snapshot recorded before create"
        INTEGER rejected "Flag: 1 when the provider definitively rejected the create or an operator rejected it"
        DATETIME created_at "Creation timestamp"
    }

    side_effect_intents {
        TEXT intent_key PK "Composite identity across kind, integration, link, and source ID"
        TEXT kind "Effect kind (COMMENT_*, ATTACHMENT_*, INLINE_*, TASK_*)"
        TEXT integration_id "Owning integration ID (no foreign key)"
        TEXT sync_link_id "Owning sync_links.id (no foreign key)"
        TEXT source_id "Source comment, attachment, or task identifier"
        TEXT marker "Deterministic recovery marker"
        TEXT remote_result "JSON minimal acceptance envelope"
        TEXT source_snapshot "Optional JSON metadata snapshot (e.g. fileHash)"
        DATETIME created_at "Reservation timestamp"
    }

    migration_tasks {
        TEXT id PK "Migration task UUID"
        TEXT integration_id FK "References integrations(id)"
        TEXT kind "MIGRATION | RECONCILE"
        TEXT direction "JIRA_TO_FRESH | FRESH_TO_JIRA | BIDIRECTIONAL"
        TEXT query "JQL, Freshworks query or reconcile window start"
        INTEGER total_items "Total count of items targeted for migration"
        INTEGER processed_items "Number of items processed"
        INTEGER success_items "Number of successful item migrations"
        INTEGER failed_items "Number of failed item migrations"
        TEXT status "QUEUED | RUNNING | PAUSING | PAUSED | CANCELLING | COMPLETED | FAILED | CANCELLED"
        TEXT errors "JSON array of error detail strings"
        TEXT diagnostics "JSON array of MigrationItemDiagnostic"
        TEXT listed_at "When the item list was complete"
        TEXT source_site "Site the source records are read from"
        TEXT pause_reason "OPERATOR | RESTART | RULE_CHANGED"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Progress update timestamp"
    }

    migration_items {
        INTEGER id PK "Processing order"
        TEXT task_id FK "References migration_tasks(id)"
        TEXT item_key "Jira key or ticket id"
        TEXT status "PENDING | SYNCED | SKIPPED | FAILED"
        TEXT reason "Why"
        TEXT finished_at "Outcome time"
    }

    ignored_records {
        TEXT id PK "Row UUID"
        TEXT integration_id FK "References integrations(id) ON DELETE CASCADE"
        TEXT provider "JIRA | FRESH"
        TEXT connection_id "Connection the record lives in"
        TEXT record_id "Jira key or Freshworks ticket id (unique per integration and provider)"
        TEXT jira_issue_id "Jira issue id (JIRA rows), matches a moved issue"
        TEXT counterpart "Record it was paired with"
        TEXT reason "Why it is ignored"
        DATETIME created_at "Creation timestamp"
    }

    rule_folders {
        TEXT id PK "Folder UUID"
        TEXT name "Display name, letter case kept"
        TEXT name_key UK "Lower-case name: unique without regard to letter case"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Rename timestamp"
    }

    rule_metadata_checks {
        TEXT integration_id PK "References integrations(id) ON DELETE CASCADE"
        TEXT basis "What the check was made for"
        TEXT result "JSON MetadataCheck"
        TEXT next_check_at "ISO 8601 UTC"
    }

    maintenance_windows {
        TEXT id PK "Window UUID"
        TEXT connection_id FK "NULL: every rule"
        TEXT starts_at "ISO 8601 UTC"
        TEXT ends_at "ISO 8601 UTC"
        TEXT timezone "IANA time zone"
        TEXT resume_mode "AUTO | MANUAL"
        TEXT reason "Operator text"
        TEXT closed_at "When an operator ended it"
        DATETIME created_at "Creation timestamp"
        DATETIME updated_at "Last modification timestamp"
    }

    sessions {
        TEXT token_hash PK "SHA-256 hex digest of the session cookie token"
        TEXT token_digest "SHA-256 digest binding the session to MANAGEMENT_API_TOKEN"
        INTEGER created_at "Session creation epoch ms"
        INTEGER expires_at "Absolute session expiry epoch ms"
    }

    integration_revisions {
        TEXT id PK "Row UUID"
        TEXT integration_id UK "Rule ID (no foreign key); UNIQUE with version"
        INTEGER version UK "1, 2, ... per rule"
        TEXT kind "BASELINE | CREATE | UPDATE | IMPORT | APPLY | ROLLBACK | DELETE"
        TEXT snapshot_json "JSON rule without timestamps (NULL = could not be read)"
        TEXT actor "session:<8 hex> | management-token | insecure-local | system"
        TEXT summary "One-line description of the change"
        TEXT note "Optional change note"
        INTEGER restored_version "ROLLBACK: the version restored"
        DATETIME created_at "Creation timestamp"
    }

    admin_audit_logs {
        TEXT id PK "Row UUID"
        TEXT actor "session:<8 hex> | management-token | insecure-local"
        TEXT auth_mode "session | bearer | insecure_local"
        TEXT action "Stable dotted action, e.g. integration.save"
        TEXT resource_type "Resource kind (optional)"
        TEXT resource_id "Resource ID (optional)"
        TEXT diff_summary "JSON allowlisted, secret-free summary (optional)"
        INTEGER outcome "HTTP status of the response"
        TEXT ip_address "Client address (honours TRUST_PROXY)"
        DATETIME created_at "Creation timestamp"
    }
```

---

## 3. Table Schemas

### 3.1 `settings`

Key-value storage for alert settings and other application-level configuration. Jira and Freshworks credentials are no longer stored here: they live in [`connections`](#31a-connections).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `key` | `TEXT` | `PRIMARY KEY` | *None* | Configuration identifier (e.g. `'notification_config'`, `'retention_config'`, `'maintenance_paused'`). |
| `value` | `TEXT` | `NOT NULL` | *None* | Serialized JSON object, array, or raw string configuration payload. |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Timestamp of the most recent configuration update. |

#### Stored Keys & Value Formats

1. **`notification_config`**: Serialized `AlertNotification[]`. Each entry includes `id`, `name`, `createdAt`, `updatedAt` and the [`NotificationConfig`](../src/types/index.ts) fields (`enabled`, `channel`, `webhookUrl`, `notifyOnFailure`, `notifyOnPermanentFailOnly`, for `OPSGENIE` `apiKey` and `opsgenieRegion`, the optional routing fields `integrationIds` and `includeSystemAlerts`, and for `GENERIC_WEBHOOK` the optional `signingSecret`; the API key and the signing secret are encrypted with the rest of the setting). `integrationIds` lists the sync rules whose failures the destination receives: omitted or empty means every rule, and the id of a deleted rule stays in the list and matches nothing. `includeSystemAlerts` says whether alerts that belong to no sync rule (server crash, failed database backup) are delivered; omitted means `true`. A legacy singleton with a saved webhook is converted into one record on first access, preserving its settings and secret. The conversion persists stable IDs, and an empty array remains empty after restart; a missing row or JSON `null` means no destinations. No new table is needed. Legacy `getNotificationConfig` / `setNotificationConfig` access only the first record and preserve the rest; `setNotificationConfig` keeps that record's `integrationIds` and `includeSystemAlerts` where the caller passes none (routing it passes wins) and drops its `signingSecret`, as it drops `apiKey` and `opsgenieRegion`. A value that is encrypted while no key is set, does not decrypt or parse, or has another shape (an element that is not an object with a string `id`, a `webhookUrl`, `apiKey` or `signingSecret` that is not a string, `integrationIds` that are not an array of strings) makes `getNotifications` throw `NotificationsUnreadableError` and write nothing (`Alert destinations cannot be read, so no failure alert is sent: …`, never quoting the stored text); `notificationsReadError()` reports it without writing (health, the Inbox), and `discardUnreadableNotifications()` replaces such a value with `[]` (false, and nothing written, while it can be read). See [Configuration](configuration.md#23-alert--notification-configuration-notification_config).

2. **`retention_config`**: `{ "logsDays": n }`, never encrypted.

3. **`backup_config`**: `{ "enabled": boolean, "intervalHours": 1-168, "keep": 1-90 }` (defaults `true`, 24, 7), never encrypted. Controls the scheduled online backups written to `backups/` next to the database file; see [Deployment](deployment.md#database-backups).

4. **`maintenance_paused`**: `{ "paused": boolean, "since": ISO string | null, "resumedAt": ISO string | null }`, never encrypted, written by `POST /api/settings/maintenance` ([`src/db/maintenance.ts`](../src/db/maintenance.ts)). Planned windows are stored apart, in [`maintenance_windows`](#320-maintenance_windows). While `paused`, polling, the queue worker and historical migrations hold; the queue worker, polling and migration read it on every check, so it survives restarts. A missing or invalid row reads as not paused. See [Configuration](configuration.md#26-maintenance-pause-maintenance_paused).

5. **`trace_retention`**: `{ "traceHours": 1-168, "failedTraceDays": 1-30, "maxMb": 100-102400 }` (defaults 24, 7, 1024), never encrypted, written by `POST /api/settings/trace-retention`. A value that is not an integer in range is ignored and the environment variable, then the default, applies; see [Configuration](configuration.md#27-debug-trace-retention-trace_retention).

**Legacy rows.** Databases created before connections existed may still hold `jira_config` and `fresh_config` rows (a single Jira site and Freshworks account). They are ignored: nothing reads them, they are not migrated into `connections` and they are not deleted. If a key is configured, a plaintext row is still encrypted at startup, but an encrypted one never stops a start: a row the key does not decrypt is left as it is, so a row encrypted with a lost key does not block a start with a new key (it keeps its old value). During a key rotation (below) such a row is re-encrypted with the current key when the previous key decrypts it, and is left untouched otherwise.

#### Encryption at Rest

When `SETTINGS_ENCRYPTION_KEY` is configured, `setSetting` stores `notification_config` (and any surviving legacy `jira_config` / `fresh_config` row) as `enc:v1:<iv>:<tag>:<ciphertext>` (base64 parts; AES-256-GCM with a random 12-byte IV, key derived from the secret with scrypt). Other settings are never encrypted, and `getSetting` still reads plaintext rows with or without a key (implemented in [`src/db/settingsCrypto.ts`](../src/db/settingsCrypto.ts)).

- **Startup migration:** on start with a key, one transaction validates already-encrypted rows (decrypting each once; the unread legacy rows above never fail it) and encrypts plaintext rows, both in `settings` and in `connections.config`. With a previous key (key rotation, below) the same transaction re-encrypts with the current key every value that only the previous key decrypts. `secure_delete` is enabled for it and the WAL is checkpointed afterwards so the old plaintext, or the value encrypted with the previous key, is not left in the database file.
- **Wrong key:** without a previous key, the constructor throws `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY` and the service does not start. Restore the old key, or pass it as the previous key to change the key (next item). If it is lost, start without a key, replace (or delete) every connection that cannot be read and discard the alert destinations, then start with the new key ([Configuration](configuration.md#2-connections-and-application-settings), **Lost key**).
- **Key rotation:** the `AppDatabase` option `previousEncryptionKey` (environment variable `SETTINGS_ENCRYPTION_KEY_PREVIOUS`, read only in [`src/server.ts`](../src/server.ts); both keys are trimmed, and a blank one counts as unset) makes the startup migration treat each value in this order: plaintext is encrypted with the current key; a value the current key decrypts is left; a value the previous key decrypts is re-encrypted with the current key. `rotatedSecrets` is the number of values re-encrypted from the previous key at this start (`null` when no previous key was given). `server.ts` logs `Encryption key rotation complete: …` with it as the `reencrypted` field when it is above zero, and `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it` when it is zero; neither key nor any stored text is logged. A previous key left set changes nothing at later starts (it is derived only when a value needs it), and a previous key equal to the current one re-encrypts nothing. Operator procedure and backups: [Deployment](deployment.md#rotating-the-encryption-key).
- **Neither key decrypts:** with a previous key, a connection or `notification_config` that neither key decrypts makes the constructor throw `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS`. The transaction rolls back, so no value is changed, and the service does not start. The unread legacy rows are the exception (see **Legacy rows** above).
- **Previous key without a current key:** the constructor throws `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both` before the database file is opened.
- **No key on an encrypted database:** the database opens, but reading the credentials throws: an encrypted setting `SETTINGS_ENCRYPTION_KEY is required to read stored credentials` (`notification_config` a `NotificationsUnreadableError`, see above), an encrypted `connections.config` a `ConnectionUnreadableError` (`<Jira|Freshworks> connection "<name>" (<id>) cannot be read: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab`). A connection config that cannot be decrypted or parsed, or lacks a required field (`baseUrl`, `email`, `apiToken`; `domain`, `apiKey`), gives `… cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup`; the message never quotes the stored text ([Project Pitfalls §25](project-pitfalls.md)). Writes without a key store plaintext, also a replaced connection configuration; the next start with a key encrypts it.
- **No key at all:** values stay plaintext, as before. Back up the key separately from database backups.

---

### 3.1a `connections`

Named Jira sites and Freshworks accounts. Integrations reference them by ID (columns `integrations.jira_connection_id` / `fresh_connection_id`, a logical reference without a foreign key; `deleteConnection` refuses while an integration uses the connection).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Connection UUID. |
| `type` | `TEXT` | `NOT NULL`, `CHECK (type IN ('jira', 'fresh'))` | *None* | Provider kind; fixed after creation. |
| `name` | `TEXT` | `NOT NULL` | *None* | Display name chosen by the operator (1-120 characters through the API). |
| `config` | `TEXT` | `NOT NULL` | *None* | Serialized [`JiraConfig`](../src/types/index.ts) (`baseUrl`, `email`, `apiToken`, `serviceAccountId`) or [`FreshConfig`](../src/types/index.ts) (`platform`, `domain`, `apiKey`, `serviceAgentId`, `dateTimezone`). Stored as `enc:v1:...` when `SETTINGS_ENCRYPTION_KEY` is set. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Creation time; connections are listed oldest first. |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Last modification. |

Access goes through `getConnections(type?)`, `getConnection(id)`, `getJiraConnectionConfig(id)`, `getFreshConnectionConfig(id)` (null for a missing connection or one of the other type), `saveConnection`, `deleteConnection` (result `removed`, `notFound` or `inUse` with the integrations) and `getIntegrationsUsingConnection(id)`. Reading a configuration that cannot be read throws `ConnectionUnreadableError`; `listConnections(type?)` (`GET /api/connections`) returns such a connection, oldest first in its place, as its row columns and the error instead of failing the list, and `replaceUnreadableConnection({ id, name?, config, confirmSiteChange? })` replaces its whole configuration in one transaction (result `updated`, `notFound`, `concurrentModification` when it can be read by then, or `siteChangeRequiresConfirmation` when it has links or non-rejected creation intents and `confirmSiteChange` is not `true`). `connectionSiteKey(type, config)` names the site a connection points at (Jira `baseUrl`, trimmed, lowercase, without trailing slashes; Freshworks domain and platform). `sameSiteConnectionIds(id)` returns the other connections of the same type and site (none for an unknown or `''` id), and `findSameSiteHolder(provider, connectionId, recordId, jiraIssueId?)` the live link or non-rejected creation intent of a record under one of them, in any integration, open intents first, then a resolved, non-rejected intent of the opposite direction that created the record through one of them (its rule's target connection) and was never linked, or `null` ([Project Pitfalls §18](project-pitfalls.md)). Encryption of `config` is described under [Encryption at Rest](#encryption-at-rest). The management API never returns the secret fields.

---

### 3.2 `integrations`

Stores synchronization rules, routing parameters, field transformation maps, and feature toggles defining how tickets synchronize between Jira and Freshworks.

Databases created before the removal of the cosmetic rule group label keep an unused `group_name` column (with a default, so inserts without it work); it is no longer read or written.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Unique rule identifier (UUID). |
| `name` | `TEXT` | `NOT NULL` | *None* | Descriptive label for the integration rule. |
| `slug` | `TEXT` | `NULL` (added via `ensureColumn`), unique when set (`idx_integrations_slug`) | `NULL` | Config slug: the rule's stable identifier for [declarative apply](api-reference.md#post-apiintegrationsapply), 1–64 lowercase letters, digits and hyphens (checked by the API). `NULL` means none. Read without parsing the row by `findIntegrationBySlug`. |
| `enabled` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1` = enabled, `0` = disabled). |
| `jira_connection_id` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | Jira [connection](#31a-connections) the rule syncs with. `NULL` means unassigned: polling and sync skip the rule. |
| `fresh_connection_id` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | Freshworks [connection](#31a-connections) the rule syncs with. `NULL` means unassigned. |
| `jira_project_key` | `TEXT` | `NOT NULL` | *None* | Jira project key (e.g., `'IT'`, `'DEV'`). |
| `jira_issue_type` | `TEXT` | `NOT NULL` | *None* | Jira issue type name (e.g., `'Task'`, `'Bug'`, `'Incident'`). |
| `fresh_ticket_type` | `TEXT` | `NULL` | `NULL` | Target Freshworks ticket type (e.g., `'Incident'`, `'Service Request'`). |
| `fresh_department_id` | `INTEGER`| `NULL` | `NULL` | Target Freshservice department ID. |
| `fresh_group_id` | `INTEGER`| `NULL` | `NULL` | Target Freshworks assignment group ID. |
| `fresh_company_id` | `INTEGER`| `NULL` | `NULL` | Freshdesk company whose new tickets the rule takes. |
| `fresh_product_id` | `INTEGER`| `NULL` | `NULL` | Freshdesk product whose new tickets the rule takes, set on created tickets. |
| `fresh_workspace_id` | `INTEGER`| `NULL` | `NULL` | Freshservice workspace the rule lists, takes new tickets from and creates tickets in (added via `ensureColumn`). `NULL` means the account's primary workspace; never `0`. |
| `direction` | `TEXT` | `NOT NULL` | *None* | Synchronization direction: `'BIDIRECTIONAL'`, `'JIRA_TO_FRESH'`, or `'FRESH_TO_JIRA'`. |
| `conflict_resolution` | `TEXT` | `NULL` | `'LAST_WINS'` | Strategy for write conflicts: `'LAST_WINS'`, `'JIRA_WINS'`, or `'FRESH_WINS'`. |
| `sync_comments` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1`/`0`) controlling comment replication. |
| `sync_attachments` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1`/`0`) controlling file attachment syncing. |
| `sync_only_public_attachments` | `INTEGER` | `NULL` | `0` | Boolean flag (`1`/`0`) to filter out private attachments. |
| `sync_internal_notes` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1`/`0`) syncing Jira internal comments with Freshworks private notes. |
| `sync_inline_images` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1`/`0`) converting and mirroring inline images in descriptions/notes. |
| `pairing_comment_enabled` | `INTEGER` | `NULL` | `1` | Boolean flag (`1`/`0`) posting a reciprocal link comment when items are linked. |
| `technical_signatures_enabled` | `INTEGER` | `NOT NULL` | `1` | Boolean flag (`1`/`0`) including technical signatures in newly synced comments and Freshworks attachment notes. |
| `jira_unflagged_comment_visibility` | `TEXT` | `NOT NULL` | `'INTERNAL'` | `INTERNAL` or `PUBLIC`: visibility of Jira comments without an `sd.public.comment` property; added by migration. |
| `trigger_filters` | `TEXT` | `NULL` | `'{"jiraFilters":[],"freshFilters":[]}'` | JSON serialized [`TriggerFiltersConfig`](../src/types/index.ts) evaluating criteria before triggering sync. |
| `jira_custom_field_for_ticket_id` | `TEXT` | `NULL` | `NULL` | Jira custom field key storing the Freshworks Ticket ID (e.g. `'customfield_10185'`). |
| `fresh_custom_field_for_issue_key`| `TEXT` | `NULL` | `NULL` | Freshworks custom field key storing the Jira Issue Key (e.g. `'thirdparty_ticket_id'`). |
| `fresh_resolve_fields` | `TEXT` | `NULL` | `'[]'` | JSON array of [`FreshResolveField`](../src/types/index.ts): fields sent with a Jira → Freshworks update that sets status 4/5 or changes a ticket that stays in 4/5. |
| `fresh_bypass_mandatory_on_resolve` | `INTEGER` | `NOT NULL` | `0` | Boolean flag (`1`/`0`) sending `bypass_mandatory=true` on that update (Freshservice only). |
| `jira_transition_fields` | `TEXT` | `NULL` (added via `ensureColumn`) | `'[]'` | JSON array of [`JiraTransitionField`](../src/types/index.ts): fields sent with the Jira transition into a status on Freshworks → Jira updates and creations. `NULL` or empty reads as `[]`. |
| `jira_transition_paths` | `TEXT` | `NULL` (added via `ensureColumn`) | `'[]'` | JSON array of [`JiraTransitionPath`](../src/types/index.ts): intermediate statuses walked when the workflow has no direct transition. `NULL` or empty reads as `[]`. |
| `fresh_closed_statuses` | `TEXT` | `NULL` (added via `ensureColumn`) | `'[]'` | JSON array of custom Freshworks status codes the linked-record sweep counts as closed besides 4 and 5. `NULL` or empty reads as `[]`. |
| `on_remote_delete` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | `ADD_INTERNAL_NOTE` or `CLOSE_COUNTERPART`; `NULL` reads as `MARK_MISSING` ([Configuration §3.16](configuration.md#316-deleted-records-and-comments)). |
| `remote_delete_close` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON [`RemoteDeleteClose`](../src/types/index.ts) (`jiraStatus`, `freshStatus`, `addNote`) of `CLOSE_COUNTERPART`. |
| `on_comment_delete` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | `MARK_DELETED`; `NULL` reads as `IGNORE`. |
| `title_templates` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON [`TitleTemplates`](../src/types/index.ts) (`freshSubject`, `jiraSummary`): titles of records the rule creates. `NULL` (written for an unset value) reads as unset. |
| `comment_header_templates` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON [`CommentHeaderTemplates`](../src/types/index.ts) (`freshNote`, `jiraComment`, each a template or `false`). `NULL` reads as unset: the default headers. |
| `label_tag_filter` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON [`LabelTagFilter`](../src/types/index.ts) (`mode`, `patterns`) for labels ⟷ tags field mappings. `NULL` reads as no filter. |
| `status_mappings` | `TEXT` | `NULL` | `'[]'` | JSON array of [`StatusMappingItem`](../src/types/index.ts). |
| `priority_mappings` | `TEXT` | `NULL` | `'[]'` | JSON array of [`PriorityMappingItem`](../src/types/index.ts). |
| `user_sync` | `TEXT` | `NULL` | `'{"autoMapByEmail":true,"userMappings":[]}'` | JSON serialized [`UserSyncConfig`](../src/types/index.ts). |
| `issue_linking` | `TEXT` | `NULL` | `'{"syncRemoteLinks":true}'` | JSON serialized [`IssueLinkingConfig`](../src/types/index.ts). |
| `subtask_sync` | `TEXT` | `NULL` | `'{"enabled":false}'` | JSON serialized [`SubtaskSyncConfig`](../src/types/index.ts). |
| `field_mappings` | `TEXT` | `NOT NULL` | *None* | JSON array of [`FieldMapping`](../src/types/index.ts). A mapping's optional `condition` (`jiraFilters`, `freshFilters`, JFSHD-95) is part of this JSON, so it needs no migration. |
| `filter_jira_jql` | `TEXT` | `NULL` | `NULL` | Additional JQL query expression to restrict sync scope. |
| `filter_fresh_condition` | `TEXT` | `NULL` | `NULL` | Legacy column, no longer read or written. Use `trigger_filters` to qualify live events. |
| `working_on_weekends` | `INTEGER` | `NOT NULL` | `1` | Allow Saturday/Sunday automatic processing (local days in `schedule_timezone`). Read only while `working_days` is `NULL`. |
| `working_hours_from` | `TEXT` | `NULL` | `NULL` | `HH:mm` start of operating window, wall clock in `schedule_timezone`. |
| `working_hours_to` | `TEXT` | `NULL` | `NULL` | `HH:mm` end of operating window, wall clock in `schedule_timezone`. |
| `schedule_timezone` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | IANA time zone of the operating schedule (`Europe/Kyiv`). `NULL` reads as UTC; a stored name the runtime does not know is evaluated as UTC. |
| `working_days` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON array of weekdays the rule runs on (`0` = Sunday … `6` = Saturday). `NULL` (written for an empty list) derives them from `working_on_weekends`. |
| `holiday_dates` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | JSON array of `YYYY-MM-DD` dates in `schedule_timezone` on which the rule does not run. `NULL` (written for an empty list) means none. |
| `resync_checks` | `INTEGER` | `NOT NULL` | `0` | Sweep active links every polling cycle, whatever the active interval in `linked_sweep` says. |
| `polling_interval_seconds` | `INTEGER` | `NOT NULL` | `120` | Seconds between successful discovery passes. |
| `linked_sweep` | `TEXT` | `NULL` | `NULL` | JSON `LinkedSweepConfig`; `NULL` and missing keys read as active enabled / 15 min, closed enabled / 1440 min. |
| `folder_id` | `TEXT` | `NULL` (added via `ensureColumn`), no foreign key | `NULL` | The rule's folder ([`rule_folders`](#317-rule_folders)) on the Sync rules page (JFSHD-179). `NULL` means no folder. An id that names no folder reads as no folder. Organization only: it is not mapped into `IntegrationRule`, so a rule save never touches it, rule revisions never contain it and the sync never reads it. |
| `org_tags` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | The rule's organizational tags (JFSHD-179): a JSON array of normalized, sorted strings; `NULL`, or a value that is not a JSON array, reads as no tags, and elements that are not strings are dropped. Same scope as `folder_id`. Not Jira labels and not Freshworks tags. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Rule creation timestamp, whole seconds. Rules are listed newest first (`ORDER BY created_at DESC, rowid`), and rules created in the same second keep their creation order. The dashboard, the export and each polling pass follow this order; it never decides which of several matching rules syncs a record ([Sync Engine §2](sync-engine.md#2-event-flow)). |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Rule modification timestamp. |

---

### 3.3 `sync_links`

Maintains the authoritative bidirectional 1:1 mapping between a Jira issue and a Freshworks ticket, including state checksums to prevent update loops and detect changes. Identity is scoped by connection: the same key or ticket number on a different connection is a different record. The `UNIQUE` constraints stay per connection; that a record has one counterpart across all connections to the same site is enforced in code by `findSameSiteHolder` (handlers, rule preview, manual link, creation-intent resolution).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Unique pairing record ID (UUID). |
| `integration_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES integrations(id) ON DELETE CASCADE` | *None* | Target integration rule applied to this link. |
| `jira_connection_id` | `TEXT` | `NOT NULL` | `''` | Jira connection the issue lives in. Set from the link's integration on save; `''` marks a link from before connections existed (see [Schema Version 2](#2b-schema-version-2-connection-scoped-identity)). |
| `fresh_connection_id` | `TEXT` | `NOT NULL` | `''` | Freshworks connection the ticket lives in; `''` for legacy links. |
| `jira_issue_id` | `TEXT` | `NOT NULL` | *None* | Jira internal numerical ID (e.g., `'10023'`). Stable when an issue is moved; a link is found by it and re-keyed when the key changed. |
| `jira_issue_key` | `TEXT` | `NOT NULL`, `UNIQUE (jira_connection_id, jira_issue_key)` | *None* | Jira human-readable issue key (e.g., `'PROJ-101'`). |
| `fresh_ticket_id` | `INTEGER`| `NOT NULL`, `UNIQUE (fresh_connection_id, fresh_ticket_id)` | *None* | Freshworks ticket number (e.g., `4501`). |
| `jira_checksum` | `TEXT` | `NULL` | `NULL` | SHA-256 hash of last synced Jira issue payload for echo suppression. |
| `fresh_checksum` | `TEXT` | `NULL` | `NULL` | SHA-256 hash of last synced Freshworks ticket payload for echo suppression. |
| `last_synced_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Timestamp when fields were last synchronized. |
| `metadata` | `TEXT` | `NULL` | `NULL` | JSON `SyncLinkMetadata`: `jiraSnapshot`, `freshSnapshot`, mapping signatures (for a [field with conditional rows](sync-engine.md#conditions), `~<signature>` of the row that fills it, and keys `~<signature>` with an empty value for the rows that are in step) and pending-recovery flags (including `pendingMarkerCleanup`, the target whose description still carries a creation marker); snapshots drive field diffs and stale-event checks. A snapshot's `statusMapping`, `priorityMapping` and `assigneeMapping` (`{ of, to }`) record what the rule mapped its `status`, `priority` and `assignee` to when the value was last sent or changed (the target of the row or user mapping, else the built-in guess or fallback). They are in no checksum. `missingRemote` (`{ since, error, policy?, notBefore? }`) marks a pair one of whose records answered 404; `policy` is `PENDING` while the rule's [deletion policy](sync-engine.md#20-deleted-records-and-comments) has to run on that mark, `FOUND` when it found both records and the sweeps keep checking the pair, `DONE` after it ran, and absent when the rule only marks pairs; `notBefore` is when a `PENDING` policy may act. |

---

### 3.4 `synced_tasks`

Maps child items between systems (Jira Sub-tasks ↔ Freshservice Child Tasks).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Synced task record ID (UUID). |
| `sync_link_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES sync_links(id) ON DELETE CASCADE` | *None* | Reference to the parent ticket sync link. |
| `jira_connection_id` | `TEXT` | `NOT NULL` | `''` | Jira connection of the sub-task, taken from the link's integration; `''` for legacy rows. |
| `jira_subtask_key` | `TEXT` | `NOT NULL`, `UNIQUE (jira_connection_id, jira_subtask_key)` | *None* | Jira subtask key (e.g., `'PROJ-102'`), unique within its connection. |
| `fresh_task_id` | `INTEGER`| `NOT NULL` | *None* | Freshservice child task ID. |
| `fresh_ticket_id` | `INTEGER`| `NOT NULL` | *None* | Freshservice parent ticket ID. |
| `status` | `TEXT` | `NULL` | `NULL` | Cached Freshworks task status string. |
| `metadata` | `TEXT` | `NULL` | `NULL` | JSON origin and per-side title/status snapshots; legacy rows establish baselines before writing. |
| `last_synced_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Timestamp of the last subtask synchronization. |

---

### 3.5 `synced_comments`

Tracks synced comments and conversation notes to prevent infinite duplicate loops and avoid reposting comments.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | *Auto* | Surrogate sequence ID. |
| `sync_link_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES sync_links(id) ON DELETE CASCADE` | *None* | Reference to the parent sync link. |
| `jira_comment_id` | `TEXT` | `NULL` | `NULL` | Jira comment identifier. |
| `fresh_note_id` | `INTEGER`| `NULL` | `NULL` | Freshworks conversation note identifier. |
| `target_private` | `INTEGER` | `NULL` | `NULL` | Visibility the target copy was created with (`1` private/internal, `0` public); `NULL` for rows created before this column existed. Edits from an internal/private source are propagated only when this is `1`. Added by migration. |
| `content_hash` | `TEXT` | `NOT NULL` | *None* | md5 of the source comment's plain text (`jiraCommentHash` / `freshNoteHash`). A row with only one id set is either a comment or note seen but not copied (a manual link seeds one for every existing comment and conversation; such a row is never copied or edited), or a copy whose original was deleted: after `onCommentDelete: MARK_DELETED` marked the copy, the id of the original is cleared. Compared on every pass to detect source edits (formatting-only edits are not detected) and updated after an edit is propagated. |
| `source` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | `JIRA` or `FRESH`, the side the comment was written on; the other id is its copy. `NULL` for a row that records no copy and for a row saved before the column; such a row is acted on only when the copy carries our marker of the deleted comment, and becomes `UNKNOWN` (never acted on) when it does not. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Timestamp of comment sync. |

---

### 3.6 `synced_attachments`

Maintains a registry of replicated file attachments between paired tickets to prevent repeated downloads and duplicate uploads.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | *Auto* | Surrogate sequence ID. |
| `sync_link_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES sync_links(id) ON DELETE CASCADE` | *None* | Reference to the parent sync link. |
| `jira_attachment_id` | `TEXT` | `NULL` | `NULL` | Jira attachment identifier. |
| `fresh_attachment_id`| `INTEGER`| `NULL` | `NULL` | Freshworks attachment identifier. |
| `file_name` | `TEXT` | `NOT NULL` | *None* | Base file name (including extension). |
| `file_size` | `INTEGER` | `NOT NULL` | *None* | File size in bytes. |
| `file_hash` | `TEXT` | `NULL` | `NULL` | `NULL` also for the one-sided rows a manual link seeds for existing attachments (one provider id set). Lookup key for inline images: `inline:id:<data-id>` or `inline:sha:<SHA-256 of content>` (see [Sync Engine](sync-engine.md#11-inline-image-processing)); `NULL` for ordinary attachments. `oversize:jira:<Jira attachment id>`, `oversize:fresh:<Freshworks attachment id>` or `oversize:image:<key>` marks a file over a size limit that was seen and never transferred: a one-sided row (only one provider id set) that stops later passes from trying the file again ([Project Pitfalls §44](project-pitfalls.md#44-attachment-size-limits-count-the-files-of-one-note-an-oversized-file-is-skipped-once)). |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Timestamp when attachment was recorded. |

---

### 3.7 `sync_logs`

Comprehensive append-only audit log capturing all polling activity, polling cycles, field updates, errors, and skipped operations.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Log entry UUID. |
| `integration_id` | `TEXT` | `NULL` | `NULL` | Associated integration ID if known. |
| `jira_key` | `TEXT` | `NULL` | `NULL` | Jira issue key involved in the operation. |
| `fresh_id` | `INTEGER`| `NULL` | `NULL` | Freshworks ticket ID involved in the operation. |
| `trigger_source` | `TEXT` | `NOT NULL` | *None* | Origin of trigger: `'POLLING'`, `'MANUAL'`, `'MIGRATION'`, `'RESYNC_CHECKS'`. |
| `action` | `TEXT` | `NOT NULL` | *None* | Action type: `'CREATE_ISSUE'`, `'CREATE_TICKET'`, `'UPDATE_ISSUE'`, `'UPDATE_TICKET'`, `'SYNC_COMMENTS'`, `'SYNC_ATTACHMENTS'`, `'SYNC_SUBTASK'`, `'RECONCILE'`, `'LINK'` (manual link of an existing pair), `'UNLINK'` (unlink or retirement of a pair). `LINK`/`UNLINK` entries use `trigger_source` `'MANUAL'`; their payload holds the options or removal counts and `actor` (`session`, `bearer` or `insecure_local`; absent for a retirement). An operator reject of an uncertain creation writes a `RECONCILE` entry with `trigger_source` `'MANUAL'` and a payload of `direction`, `sourceId`, `marker`, `markerSearch`, `failedJobsRemoved`, `queued` and `actor`. A link reconcile writes `RECONCILE` entries with `trigger_source` `'MANUAL'` and payload `reconcileTaskId`: its start and end, and one per record it did not link (`outcome` in the payload; `SKIPPED`, or `FAILED` for an error), all in the run whose id is the task id; the pairs it links get the manual link's `LINK` entry, whose payload adds `reconcileTaskId`, `evidence` and `resolvedIntent`. That run spans many records, so its summary (`GET /api/logs/runs`) names none: a run whose first entry is a `RECONCILE` entry with `reconcileTaskId` has no `jiraKey` or `freshId`, and each entry keeps its own. |
| `status` | `TEXT` | `NOT NULL` | *None* | Execution status: `'SUCCESS'`, `'FAILED'`, `'SKIPPED'`, `'PENDING'`. |
| `message` | `TEXT` | `NOT NULL` | *None* | Human-readable log narrative or outcome description. |
| `payload` | `TEXT` | `NULL` | `NULL` | JSON dump of the payload or contextual data. |
| `error` | `TEXT` | `NULL` | `NULL` | Failure reason if the execution failed: HTTP status with the provider's validation detail, credentials redacted, at most 1000 characters ([`classifySyncError`](../src/services/queue/errorClassifier.ts)). |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Entry creation timestamp. |
| `run_id` | `TEXT` | `NULL` | `NULL` | The run the entry belongs to. A run is the processing of one record: a queue job (its id), a manual sync or a migration item; a link reconcile is one run over many records (its task id). An entry written outside a run uses its own `id`; rows that predate runs are backfilled the same way at startup. |
| `attempt` | `INTEGER` | `NOT NULL` | `1` | Execution number within the run, starting at 1. A queue retry or a migration retry of the same record is the next attempt. |
| `direction` | `TEXT` | `NULL` | `NULL` | `'JIRA_TO_FRESH'` or `'FRESH_TO_JIRA'` for entries written while an event handler runs. |
| `rule_version` | `INTEGER` | `NULL` (added via `ensureColumn`, schema v3) | `NULL` | The [`integration_revisions`](#315-integration_revisions) version of the rule the run used, for entries written after the handler resolved the rule. |

The run comes from the execution context ([`src/db/logRun.ts`](../src/db/logRun.ts)): `SyncEngine.handleJiraEvent` / `handleFreshEvent` open it and `AppDatabase.addLog` reads it, so call sites do not pass it. Right after a handler resolves the rule, with no `await` in between, `stampRunRuleVersion` stores the rule's latest revision on the run (`currentRuleVersion`), so no save can fall between the two reads; `addLog` writes it as `rule_version`. `AppDatabase.getLogRuns()` lists runs by latest activity; a run's status is that of its latest attempt (`FAILED` if any entry failed, else `SUCCESS` if any succeeded, else `SKIPPED`).

---

### 3.8 `queue_jobs`

Persistent, retryable job queue for automatic `POLL_SYNC` jobs, manual sync, and delayed retries. Historical migrations execute in the separate migration engine.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Queue job UUID. |
| `type` | `TEXT` | `NOT NULL` | *None* | Job category: `'POLL_SYNC'`, `'MANUAL_SYNC'`, `'RESYNC_LINK'`, `'REMOTE_DELETION'`. |
| `payload` | `TEXT` | `NOT NULL` | *None* | JSON serialized arguments and event payload. A `RESYNC_LINK` payload (`ResyncLinkJobPayload`) may carry `direction`: the initial sync of a manual link, run that way only. A `REMOTE_DELETION` payload (`RemoteDeletionJobPayload`) is the same without `direction`. |
| `status` | `TEXT` | `NOT NULL` | `'PENDING'` | Lifecycle state: `'PENDING'`, `'PROCESSING'`, `'COMPLETED'`, `'FAILED'`. |
| `attempts` | `INTEGER` | `NOT NULL` | `0` | Number of executed execution attempts. |
| `max_attempts` | `INTEGER` | `NOT NULL` | `5` | Maximum attempts before marking permanently `FAILED`. Gateway outage, network and authentication errors use `max(max_attempts, 12)`. |
| `retry_budget` | `INTEGER` | `NULL` | `NULL` | Effective retry limit persisted for crash recovery; null uses `max_attempts`. Manual retry clears it. |
| `last_error` | `TEXT` | `NULL` | `NULL` | The most recent real error (a failed attempt, a corrupt payload, crash recovery). Deferrals never write it. |
| `dedup_key` | `TEXT` | `NULL` | `NULL` | Polling entity identity for coalescing waiting jobs; indexed with status. |
| `priority` | `INTEGER` | `NOT NULL` | `0` | Claim tier (`QUEUE_PRIORITY` in `src/db/database.ts`; lower is claimed first): `10` `MANUAL` (`MANUAL_SYNC`, a manual link's initial `RESYNC_LINK`, the requeue of a creation-intent resolve or reject), `20` `DISCOVERY` (polling discovery and handler follow-ups; the default of `enqueuePollingEntities` and of `pushQueueJob` for types other than `MANUAL_SYNC`), `30` `RESYNC` (`enqueueResyncLinks`, the bulk resync), `40` `SWEEP` (the linked-record sweep, and `enqueueRemoteDeletion`, which queues the deletion policy of a marked pair 15 minutes ahead, or at once from a sweep, and keeps a job of the pair that is already waiting). An enqueue of a record that already has a `PENDING` job sets `priority = MIN(priority, tier)`: a discovered change raises a waiting sweep job to `20`, and nothing lowers a tier. Every writer sets the tier explicitly; the column default `0` only exists for rows of older builds, which every start remaps (see below). |
| `integration_id` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | The payload's `integrationId`, set by every insert, so the fair claim can group jobs by rule with an index. It also says which jobs belong to a rule when they are counted (rules list, Queue page, **Used by**, and the waiting jobs of a rule in the Inbox) or deleted with the rule. The Inbox takes the rule of a failed job from the payload. `NULL` (a payload without one) is a group of its own. |
| `scheduled_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Scheduled execution time (used for exponential backoff delays capped at 300 s, and for rate-limit parking and schedule, connection and busy-record postponement). What set it last is recorded in `scheduled_by`. |
| `scheduled_by` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | What set `scheduled_at` last: `'RETRY'` (`failJob` with a delay) or a deferral kind, `'SCHEDULE'`, `'RATE_LIMIT'`, `'CONNECTION'` or `'RECORD_BUSY'` (`postponeJob`, and rate-limit parking for `'RATE_LIMIT'`). `NULL` when the job was queued or requeued (`retryFailedJobs` clears it) and for rows from before the column. The Queue page reads it as a stored hold while `scheduled_at` is in the future. |
| `deferral_reason` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | Text of the last deferral (redacted when listed). Kept after the job runs again, so the Queue page can show the last deferral next to the last error. |
| `deferred_at` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | ISO time of the last deferral. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Job creation timestamp. |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Last status transition timestamp. |

**Deferrals.** `postponeJob(id, runAt, reason?, kind = 'SCHEDULE')` writes `deferral_reason`, `deferred_at`, `scheduled_by` and `scheduled_at`, and gives back the claimed attempt (`attempts = MAX(0, attempts - 1)`); it never writes `last_error`. Rate-limit parking (`parkQueueJobsForConnections`) sets `scheduled_by = 'RATE_LIMIT'`, the fixed `deferral_reason` (`RATE_LIMIT_DEFERRAL_REASON`) and `deferred_at`, and leaves `attempts` and `last_error` alone. The Queue page ([`GET /api/queue`](api-reference.md#get-apiqueue)) derives a `PENDING` job's holds from these columns and the live gates with one SQL definition (`LIVE_HOLD_SQL`, `STORED_HOLD_SQL`, `READY_SQL` in `src/db/database.ts`). The three columns are added at every start by `ensureColumn`; `SCHEMA_VERSION` does not change. Rows queued before the upgrade keep an earlier deferral text in `last_error` until they run again.

**Claiming.** `claimNextJob()` without arguments (direct callers and tests) takes the most urgent tier first, then the oldest job (`scheduled_at`, then insertion order). The queue worker, which runs up to `QUEUE_CONCURRENCY` jobs at once, calls `claimNextJob(fairness)` with its running jobs and its claim history (`ClaimFairness`): it skips `PENDING` jobs whose `dedup_key` belongs to a running job (that record's follow-up waits instead of contending for its lock), skips the background tiers (`RESYNC`, `SWEEP`) while `maxBackground` (N−1 with two or more slots) of them run, and within the most urgent tier with an eligible due job lets each `integration_id` offer its oldest one; the winner is the integration with the fewest running jobs, then the one claimed least recently (never claimed first), then the oldest job. With nothing running and no history this is oldest-first. The candidate is read with `MIN()` skip scans over `idx_queue_fair` and one ordered probe per integration, so a claim stays in the low milliseconds with tens of thousands of `PENDING` rows. Tiers are strict: a large bulk resync holds back every rule's sweep jobs until it drains.

**Every start** (inside the schema transaction, idempotent because the old and new values are disjoint) remaps rows that an older build wrote with `priority` `0` (normal) or `1` (background): `MANUAL_SYNC` → `10`, `RESYNC_LINK` at `0` (a manual link's initial sync) → `10`, `RESYNC_LINK` at `1` → `30`, any other row at `1` (a sweep `POLL_SYNC`) → `40`, everything else → `20`. It also backfills `integration_id` from the payload for rows that are not `COMPLETED` and still have none (a corrupt payload gives `NULL`). `SCHEMA_VERSION` stays `2`. An older build orders by `priority ASC` as well, so after a downgrade it would claim the rows this build wrote (10–40) after its own `0`/`1` rows; to restore its order, run this before starting the older build:

```sql
UPDATE queue_jobs SET priority = CASE WHEN priority <= 20 THEN 0 ELSE 1 END WHERE priority >= 10;
```

---

### 3.9 `migration_tasks`

Tracks asynchronous bulk migration tasks importing historical tickets between Jira and Freshworks, and the link reconcile tasks that rebuild a rule's links after a database restore ([Sync Engine §17](sync-engine.md#reconcile-links-after-a-restore)).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Migration task UUID. |
| `integration_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES integrations(id) ON DELETE CASCADE` | *None* | Target integration rule used for mapping. |
| `kind` | `TEXT` | `NULL` (added via `ensureColumn`) | `'MIGRATION'` | `'MIGRATION'` (a historical migration; also every row from before the column) or `'RECONCILE'` (a link reconcile, `MigrationEngine.startReconcile`). Read as `'MIGRATION'` when missing. |
| `direction` | `TEXT` | `NOT NULL` | *None* | Migration direction: `'JIRA_TO_FRESH'` or `'FRESH_TO_JIRA'`. A `RECONCILE` task records its rule's direction, `'BIDIRECTIONAL'` included. |
| `query` | `TEXT` | `NULL` | `NULL` | Filter query expression (JQL or Freshworks query); for a `RECONCILE` task the window start (ISO 8601). |
| `total_items` | `INTEGER` | `NULL` | `0` | Total number of candidate items. For a historical migration an estimate until `listed_at` is set, then the number of its `migration_items`. |
| `processed_items`| `INTEGER` | `NULL` | `0` | Total number of items processed. |
| `success_items` | `INTEGER` | `NULL` | `0` | Total number of successfully migrated items (for `RECONCILE`, the linked pairs). |
| `failed_items` | `INTEGER` | `NULL` | `0` | Total number of failed item migrations (for `RECONCILE`, the records that need review or failed). |
| `status` | `TEXT` | `NOT NULL` | `'QUEUED'` | Migration status: `'QUEUED'`, `'RUNNING'`, `'PAUSING'`, `'PAUSED'`, `'CANCELLING'`, `'COMPLETED'`, `'FAILED'`, `'CANCELLED'`. `PAUSING` and `CANCELLING` (written by `markMigrationStopping`: `PAUSING` only over `RUNNING`, `CANCELLING` also over `PAUSING`) are tasks asked to stop whose provider operation in flight has not ended; the run writes `PAUSED` or `CANCELLED` when it ends. `integrationIsBusy`, `hasRunningMigration` and `deleteMigrationTask` treat both like `RUNNING`; `clearMigrationTasks` removes only `COMPLETED`, `FAILED` and `CANCELLED`. |
| `errors` | `TEXT` | `NULL` | `NULL` | JSON error array; creation/reading methods normalize missing values to `[]`. |
| `diagnostics` | `TEXT` | `NULL` | `'[]'` | JSON array of `MigrationItemDiagnostic` ({ itemKey, status, reason, timestamp }), filled only for link reconciles and migrations made before `migration_items` existed. |
| `listed_at` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | ISO time when the item list was complete. |
| `source_site` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | The site (`connectionSiteKey`) a historical migration reads its records from; `NULL` for reconciles and older tasks. A resume is refused when the rule reads another site. |
| `pause_reason` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | `'OPERATOR'`, `'RESTART'` or `'RULE_CHANGED'`; read only while `PAUSED`. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Migration initiation timestamp. |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Progress update timestamp. |

A task is *resumable* (computed, not stored) when it has a `source_site` and is `PAUSED`, or `FAILED` with no `listed_at` or with a `PENDING` item.

#### `migration_items`

The records of a historical migration, in the order they are synced, each with its outcome. A resume goes on from the `PENDING` ones. `finishMigrationItem` writes an outcome and the task counters in one transaction.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY` | Processing order and page cursor. |
| `task_id` | `TEXT` | `NOT NULL`, `REFERENCES migration_tasks(id) ON DELETE CASCADE` | The task. |
| `item_key` | `TEXT` | `NOT NULL`, `UNIQUE (task_id, item_key)` | Jira key, or the Freshworks ticket id. |
| `status` | `TEXT` | `NOT NULL DEFAULT 'PENDING'`, `CHECK` | `PENDING`, `SYNCED`, `SKIPPED` or `FAILED`. |
| `reason` | `TEXT` | `NULL` | Why it was synced, skipped or failed. |
| `finished_at` | `TEXT` | `NULL` | ISO time of the outcome. |

---

### 3.10 `polling_state`

| Column | Type | Description |
|---|---|---|
| `integration_id` | TEXT | Foreign key to integrations with cascade delete; part of composite primary key |
| `direction` | TEXT | `JIRA_TO_FRESH` or `FRESH_TO_JIRA`; part of composite primary key |
| `cursor` | TEXT NOT NULL | UTC ISO lower-bound checkpoint; updated to scan start only after all work is queued |
| `last_completed_at` | TEXT | Last successful discovery completion |
| `last_reconciled_at` | TEXT | Last completed enqueue sweep of active linked pairs |
| `last_closed_reconciled_at` | TEXT | Last completed enqueue sweep of closed linked pairs |
| `last_scan` | TEXT | How the last completed cycle read its window: `FULL` or `PARTIAL` (Freshworks stopped at a page limit, the direction budget or a rate limit and advanced the cursor only to the point it had read up to). Written only by a completed cycle, in the same update as the cursor; a failed cycle leaves it. NULL until a cycle completes after the column was added; the column is added at every start (`ensureColumn`, no schema version change) |
| `next_run_at` | TEXT NOT NULL | Next eligible discovery time or error cooldown |
| `last_error` | TEXT | Last discovery error; cleared on success |

`getOrCreatePollingState()` seeds the lower bound before the first request. `enqueuePollingEntities()` transactionally coalesces waiting identities; processing identities may receive follow-up work. `completePollingCycle()` advances progress only after all pages/sweeps are queued. A failed scan retains its cursor and `last_scan`. A partial scan stores its cursor, `last_scan = 'PARTIAL'` and `next_run_at` equal to its completion time (after a 429, the end of that pause), and touches no sweep timestamp. Checkpoints survive process restart. When `saveIntegration()` moves a rule away from a stored connection (not a first assignment), it deletes the row of the direction that reads that side, and the rule's `PENDING`/`FAILED` `POLL_SYNC` and `MANUAL_SYNC` `queue_jobs` whose payload names a record of that side (`$.jiraKey` or `$.freshTicketId`), in the transaction of the save. See [Scheduled Synchronization](polling.md#changing-a-rules-connections).

### 3.11 `creation_intents`

Durable record of each remote create attempt, written before the POST so a restart can recover instead of creating a duplicate. It has no foreign keys and no explicit indexes beyond its primary key and the `UNIQUE` marker. Recovery semantics are described in [Startup Data Normalization & Recovery](#4-startup-data-normalization--recovery).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `direction` | `TEXT` | `NOT NULL`, part of `PRIMARY KEY (direction, source_connection_id, source_id)` | *None* | `JIRA_TO_FRESH` or `FRESH_TO_JIRA`. |
| `source_connection_id` | `TEXT` | `NOT NULL`, part of the primary key | `''` | Connection the source record lives in: the integration's Jira connection for `JIRA_TO_FRESH`, its Freshworks connection for `FRESH_TO_JIRA`. `''` for legacy intents. |
| `source_id` | `TEXT` | `NOT NULL`, part of the primary key | *None* | Identity of the source record being created on the other side, unique within `source_connection_id`. |
| `integration_id` | `TEXT` | `NOT NULL` | *None* | Integration that owns the attempt (not a foreign key; retained if the rule is deleted). |
| `marker` | `TEXT` | `NOT NULL`, `UNIQUE` | *None* | Random marker embedded in the target description. |
| `remote_result` | `TEXT` | `NULL` | `NULL` | JSON creation response or verified recovered target. |
| `source_snapshot` | `TEXT` | `NULL` | `NULL` | JSON creation baseline snapshot recorded before calling create, used on recovery. |
| `rejected` | `INTEGER` | `NOT NULL` (added via `ensureColumn`) | `0` | `1` after a definitive HTTP rejection or an operator reject (`POST /api/integrations/:id/creation-intents/reject`), which permits a later retry with the same marker. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Start of the current attempt: reset to `CURRENT_TIMESTAMP` when a rejected intent is reopened for a retry. |

---

### 3.12 `side_effect_intents`

Durable reservation table for non-idempotent comment, attachment, inline-image, and child-task creations on linked records. Like `creation_intents`, it has no foreign keys (integration deletion removes its rows explicitly). See [Durable linked-item delivery](#durable-linked-item-delivery-side_effect_intents).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `intent_key` | `TEXT` | `PRIMARY KEY` | *None* | Deterministic composite key across `kind`, `integration_id`, `sync_link_id`, and `source_id`. |
| `kind` | `TEXT` | `NOT NULL` | *None* | Side-effect kind (`COMMENT_*`, `ATTACHMENT_*`, `INLINE_*`, `TASK_*`, `REMOTE_DELETED_NOTE`). |
| `integration_id` | `TEXT` | `NOT NULL` | *None* | Integration that owns the reservation. |
| `sync_link_id` | `TEXT` | `NOT NULL` | *None* | Parent `sync_links.id`. |
| `source_id` | `TEXT` | `NOT NULL` | *None* | Source comment, attachment, or task identifier. |
| `marker` | `TEXT` | `NOT NULL` | *None* | Deterministic marker (or recovery filename) used to locate an unconfirmed write. |
| `remote_result` | `TEXT` | `NULL` | `NULL` | Minimal JSON acceptance envelope once the provider confirmed creation. |
| `source_snapshot` | `TEXT` | `NULL` (added via `ensureColumn`) | `NULL` | Optional JSON metadata snapshot (e.g. `fileHash` for attachments). |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Reservation creation timestamp. |

---

### 3.13 `sessions`

Server-side dashboard sessions created by `POST /api/login`. Only the SHA-256 hash of the session token is stored, and every row is bound to a digest of `MANAGEMENT_API_TOKEN` so rotating the token invalidates existing sessions on the next check or purge.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `token_hash` | `TEXT` | `PRIMARY KEY` | *None* | SHA-256 hex hash of the random 256-bit `sync_hub_session` cookie value. |
| `token_digest` | `TEXT` | `NOT NULL` | *None* | SHA-256 binding digest of the active `MANAGEMENT_API_TOKEN`. |
| `created_at` | `INTEGER` | `NOT NULL` | *None* | Session creation timestamp (Unix epoch ms). |
| `expires_at` | `INTEGER` | `NOT NULL` | *None* | Absolute session expiration timestamp (Unix epoch ms). |

---

### 3.14 `ignored_records`

Records an operator unlinked with `suppressRediscovery: true` ([`POST /api/integrations/:id/links/:linkId/unlink`](api-reference.md#post-apiintegrationsidlinkslinkidunlink)); the rule does not create a counterpart for them. Created with `CREATE TABLE IF NOT EXISTS` (no schema version bump). Read by `isRecordIgnored()` in the no-link create branch of both handlers and by the Freshworks poller; see [Sync Engine §17](sync-engine.md#17-manual-link-unlink--ignored-records).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Row UUID; `DELETE /api/integrations/:id/ignored-records/:recordId` takes it. |
| `integration_id` | `TEXT` | `NOT NULL`, `FOREIGN KEY REFERENCES integrations(id) ON DELETE CASCADE` | *None* | Rule the record is ignored for. The lookup matches the rule only; `saveIntegration()` deletes a provider's rows when the rule's connection for that provider changes. |
| `provider` | `TEXT` | `NOT NULL`, `CHECK (provider IN ('JIRA', 'FRESH'))` | *None* | Side of the record. |
| `connection_id` | `TEXT` | `NOT NULL` | *None* | Connection the record lived in when it was unlinked (informational). |
| `record_id` | `TEXT` | `NOT NULL`, `UNIQUE (integration_id, provider, record_id)` | *None* | Jira issue key or Freshworks ticket id as text. Unlinking again refreshes the row. |
| `jira_issue_id` | `TEXT` | `NULL` | `NULL` | Jira issue id of a `JIRA` row; a moved issue (new key) still matches. |
| `counterpart` | `TEXT` | `NULL` | `NULL` | The record it was paired with (ticket id or Jira key); display only. `saveIntegration()` clears it when the rule's connection of the other provider changes. |
| `reason` | `TEXT` | `NULL` | `NULL` | Why it is ignored (`unlinked by an operator`). |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | When the row was added or last refreshed. |

A manual link of either record deletes its rows; `deleteIntegration` deletes all rows of the rule.

---

### 3.15 `integration_revisions`

The configuration history of each rule (JFSHD-127): one row per change, written in the transaction of the change by `AppDatabase.saveIntegration(rule, revision?)` (create, update, import, declarative apply, rollback) and `deleteIntegration(id, revision?)`. It has no foreign key to `integrations`, so the history outlives a deleted rule; nothing deletes its rows, and retention never purges them. Created in schema version 3. Read by `listIntegrationRevisions`, `getIntegrationRevision`, `previousRevisionSnapshot`, `currentRuleVersion` and `currentRuleVersions` (the `currentVersion` of `GET /api/integrations`). API: [`GET /api/integrations/:id/revisions`](api-reference.md#get-apiintegrationsidrevisions), [`POST …/revisions/:version/rollback`](api-reference.md#post-apiintegrationsidrevisionsversionrollback).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Row UUID. |
| `integration_id` | `TEXT` | `NOT NULL`, `UNIQUE (integration_id, version)` | *None* | Rule the revision belongs to (no foreign key). |
| `version` | `INTEGER` | `NOT NULL` | *None* | `MAX(version) + 1` of the rule, in the same transaction: 1, 2, 3, ... |
| `kind` | `TEXT` | `NOT NULL` | *None* | `BASELINE` (recorded at the upgrade to schema v3), `CREATE`, `UPDATE`, `IMPORT`, `APPLY` (`POST /api/integrations/apply`), `ROLLBACK` or `DELETE`. Without a kind, `saveIntegration` records `CREATE` when the id did not exist before the write, else `UPDATE`. |
| `snapshot_json` | `TEXT` | `NULL` | `NULL` | The rule as `getIntegration` reads it back after the write (for `DELETE`, before it), without `createdAt` and `updatedAt`: connection ids, `slug` and `enabled` included, no credentials. `NULL` when the row could not be parsed; the stored text is never copied. |
| `actor` | `TEXT` | `NOT NULL` | *None* | `session:<first 8 hex of the session's token hash>`, `management-token`, `insecure-local`, or `system` (baseline, and writes without a caller). |
| `summary` | `TEXT` | `NOT NULL` | *None* | `Recorded at upgrade`, `Created`, `Imported`, `Applied` / `Applied: <labels>`, `Changed: <labels>`, `Enabled` / `Disabled`, `Updated` (previous configuration unknown), `Rolled back to v<N>` or `Deleted` (`revisionSummary` in [`ruleRevisions.ts`](../src/services/config/ruleRevisions.ts)). |
| `note` | `TEXT` | `NULL` | `NULL` | The trimmed `changeNote` of the save or rollback. |
| `restored_version` | `INTEGER` | `NULL` | `NULL` | `ROLLBACK` only: the version restored. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | When the revision was recorded. |

A save records no row when the stored snapshot equals the latest revision's (`diffRuleSnapshots` finds no change), unless the latest revision is a `DELETE`: a rule re-created with the same id always gets one. A `DELETE` is recorded only when the rule exists and is not busy.

---

### 3.16 `admin_audit_logs`

The admin audit log (JFSHD-127): one row per authenticated mutation request to the management API (refused ones included), per successful login and per logout that revoked a session, written by the `onResponse` hook of [`src/services/http/adminAudit.ts`](../src/services/http/adminAudit.ts) through `AppDatabase.addAdminAudit`. Read by `searchAdminAudit` ([`GET /api/audit/admin`](api-reference.md#get-apiauditadmin)), newest first, keyset-paged by `rowid` (`rowid < cursor ORDER BY rowid DESC LIMIT limit + 1`). Never purged. Created in schema version 3.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Row UUID. |
| `actor` | `TEXT` | `NOT NULL` | *None* | `session:<first 8 hex of the session's token hash>` (never part of the cookie), `management-token` or `insecure-local`. |
| `auth_mode` | `TEXT` | `NOT NULL` | *None* | `session`, `bearer` or `insecure_local`. |
| `action` | `TEXT` | `NOT NULL` | *None* | Stable dotted action of the route (`integration.save`, `connection.update`, ...; `AUDITED_ROUTES`). |
| `resource_type` | `TEXT` | `NULL` | `NULL` | `integration`, `connection`, `notification`, `settings`, ... |
| `resource_id` | `TEXT` | `NULL` | `NULL` | The `:id` path parameter, or the id a create generated. |
| `diff_summary` | `TEXT` | `NULL` | `NULL` | JSON of an allowlisted summary built by the handler (`auditDetails`), never the request body and never a secret (secrets only as `set`, `replaced`, `kept` or `cleared`). |
| `outcome` | `INTEGER` | `NOT NULL` | *None* | HTTP status code of the response. |
| `ip_address` | `TEXT` | `NULL` | `NULL` | `req.ip` (follows `TRUST_PROXY`); informative, not proof. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Same text format as `sync_logs.created_at`; the `from`/`to` filters compare it directly. |

---

### 3.17 `rule_folders`

The folders of the Sync rules page (JFSHD-179), one level, no nesting. A folder only organizes the page: the sync never reads it, and it is not part of a rule's configuration or history ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)). A rule belongs to at most one folder through `integrations.folder_id` (and carries its tags in `integrations.org_tags`).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Folder UUID. |
| `name` | `TEXT` | `NOT NULL` | *None* | Display name as normalized: Unicode NFC, trimmed, every run of white space one space, letter case kept; 1 to 64 characters, no control characters (checked by the API). |
| `name_key` | `TEXT` | `NOT NULL UNIQUE` | *None* | The name in lower case: two names that differ only in letter case are one folder. |
| `created_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Creation timestamp. |
| `updated_at` | `DATETIME` | `NULL` | `CURRENT_TIMESTAMP` | Set by a rename. |

There is no foreign key between `integrations.folder_id` and this table. `deleteRuleFolder` sets `folder_id` to `NULL` for the folder's rules and deletes the folder in one transaction; `deleteIntegration` removes a rule's `folder_id` and `org_tags` with its row. Setting a rule's folder and tags (`setRuleOrganization`) never changes `integrations.updated_at`, and it also works on a row whose configuration cannot be parsed. Retention never purges folders.

---

### 3.18 The trace file (`*.traces.db`)

[Debug traces](sync-engine.md#19-debug-traces) live in their own SQLite file, `<db base>.traces.db` next to the main database (`DB_PATH=./data/sync.db` gives `./data/sync.traces.db`), implemented in [`src/db/traceStore.ts`](../src/db/traceStore.ts). The file is opened by `server.ts` after the main database, is never part of a [backup](deployment.md#database-backups) and holds no secret (the sanitizer runs before a line is stored, see [Sync Engine §19](sync-engine.md#what-is-never-recorded)); a `:memory:` main database gets an in-memory store.

- **Pragmas and mode.** `auto_vacuum = INCREMENTAL` (set before the first table), `journal_mode = WAL`, `synchronous = NORMAL`, `secure_delete = FAST`, `busy_timeout = 5000`. The file and its `-wal` are created with mode `0600`.
- **Version.** The file has its own `user_version` (1). A file with another version (or a non-empty file with none), or one SQLite reports as corrupt or not a database, is **recreated, never migrated**: the file with its `-wal` and `-shm` is deleted and created again. Any other open error turns tracing off for the process (`GET /api/health/details` shows `traceStore.enabled: false`) and never stops the start.
- **Writes** happen once per execution, synchronously, in one transaction, with the body compressed (gzip level 1). A flush after the store is closed is dropped.

#### `traces`

One small row per execution; `rowid` follows the order traces were written, not the order they started.

| Column | Type | Description |
| :--- | :--- | :--- |
| `rowid` | `INTEGER` | `PRIMARY KEY`. Used as the paging cursor. |
| `id` | `TEXT` | `NOT NULL UNIQUE`. Trace UUID. |
| `kind` | `TEXT` | `NOT NULL`. `RUN` or `POLL`. |
| `run_id` | `TEXT` | The queue job id (or migration item run id) the execution belongs to; `NULL` for `POLL`. |
| `attempt` | `INTEGER` | The Activity logs attempt the execution wrote its entries under, when it wrote any. |
| `job_attempt` | `INTEGER` | The queue job's attempt number at the claim. |
| `integration_id` | `TEXT` | The rule. No foreign key: traces outlive a deleted rule until retention removes them. |
| `direction` | `TEXT` | `JIRA_TO_FRESH` or `FRESH_TO_JIRA`. |
| `trigger_source` | `TEXT` | For `RUN` the Activity logs trigger source of the execution (`POLLING`, `MANUAL`, ..., `DELETION` for a deletion policy job); for `POLL` `SCHEDULED` or `POLL_NOW`. |
| `jira_key`, `fresh_id` | `TEXT`, `INTEGER` | The record pair, when known (a counterpart created during the run is added). |
| `rule_version` | `INTEGER` | The rule revision the run used (`stampRunRuleVersion`). |
| `outcome` | `TEXT` | `NOT NULL`. See [Sync Engine §19](sync-engine.md#outcomes). |
| `reason` | `TEXT` | Short, sanitized, one line. |
| `failed` | `INTEGER` | `NOT NULL DEFAULT 0`. Selects the failed retention. |
| `repeat_count`, `last_at` | `INTEGER` | `NOT NULL DEFAULT 1` / epoch ms. Coalesced identical consecutive deferrals. |
| `started_at`, `duration_ms` | `INTEGER` | Epoch ms. |
| `line_count`, `dropped_lines` | `INTEGER` | Lines kept and lines left out (size budget, quiet rule). |
| `raw_bytes`, `stored_bytes` | `INTEGER` | Body size before and after compression. |
| `records_truncated` | `INTEGER` | `NOT NULL DEFAULT 0`. A polling cycle saw more record ids than the record search indexes (10,000). |
| `coalescible` | `INTEGER` | `NOT NULL DEFAULT 0`. 1 when the execution changed nothing and wrote no WARN or ERROR line: only such a `DEFERRED` trace takes the repeats of the next identical deferrals of its run. |

Indexes: `idx_traces_started(started_at)`, `idx_traces_run(run_id)`, `idx_traces_integration(integration_id)`, `idx_traces_failed(failed)`.

#### `trace_bodies`

`trace_rowid INTEGER PRIMARY KEY`, `body BLOB NOT NULL`: the gzip-compressed JSON array of the trace's lines (`seq`, `t`, `level`, `msg`, optional `data`). Kept apart so listing never reads bodies.

#### `trace_records`

`record TEXT`, `trace_rowid INTEGER`, `PRIMARY KEY (record, trace_rowid)` as a `WITHOUT ROWID` table, plus `idx_trace_records_trace(trace_rowid)`. The record search: a run's Jira key and `#<freshId>` (a counterpart created during the run included), and for a polling cycle the ids it discovered or dropped (at most 10,000). Sweep ids are never indexed.

#### Retention and size

[Settings](configuration.md#27-debug-trace-retention-trace_retention) decide: normal traces expire after `traceHours`, failed ones after `max(traceHours, failedTraceDays × 24h)`. The purge runs hourly with the main retention (`runRetention` in `server.ts`) and right after the setting is saved, in batches of 500 that yield between transactions, then evicts over the size cap (`maxMb`; oldest non-failed first, then oldest failed, until under 90%; also checked every 200 writes), runs `incremental_vacuum` in steps when more than a quarter of the file is free, and truncates the WAL. `trace_records` rows go with their trace. Unlike `sync_logs`, traces have no other purge: the main database's retention does not touch this file.

---

### 3.19 `rule_metadata_checks`

The stored result of the last settings check of each rule ([`GET /api/integrations/:id/metadata-check`](api-reference.md#get-apiintegrationsidmetadata-check), JFSHD-161, [Project Pitfalls §53](project-pitfalls.md#53-a-settings-check-reports-only-what-a-catalogue-proved)). Health and the Inbox read it. It is a cache: its rows can be deleted, and the server checks those rules again. Created with `CREATE TABLE IF NOT EXISTS` (no schema version bump).

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `integration_id` | `TEXT` | `PRIMARY KEY`, `FOREIGN KEY REFERENCES integrations(id) ON DELETE CASCADE` | *None* | The rule. |
| `basis` | `TEXT` | `NOT NULL` | *None* | What the check was made for: the version of the check, the rule's latest revision, and both connection ids with their `updated_at`. A row whose basis differs from the current one is not current. |
| `result` | `TEXT` | `NOT NULL` | *None* | JSON `MetadataCheck`: time, request count, catalogue states and findings. A row that cannot be parsed is ignored. |
| `next_check_at` | `TEXT` | `NOT NULL` | *None* | ISO 8601 UTC time the automatic check is due again while the basis holds. |

---

### 3.20 `maintenance_windows`

Planned one-time maintenance windows ([API](api-reference.md#get-apisettingsmaintenancewindows), JFSHD-186). The manual pause is not here but the setting `maintenance_paused`. Created with `CREATE TABLE IF NOT EXISTS` (no schema version bump). Instants are ISO 8601 UTC in the format of `toISOString()`, so they compare as text. Ended and cancelled windows are kept: health counts waits from their end, and nothing purges them. Deleting a connection deletes its windows.

| Column | Type | Constraints | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | *None* | Window UUID. |
| `connection_id` | `TEXT` | `REFERENCES connections(id) ON DELETE CASCADE` | `NULL` | The connection whose rules wait; `NULL` for every rule. |
| `starts_at` | `TEXT` | `NOT NULL` | *None* | It holds from here (included). |
| `ends_at` | `TEXT` | `NOT NULL` | *None* | The end (excluded); for `MANUAL` the planned one. |
| `timezone` | `TEXT` | `NOT NULL` | *None* | IANA time zone it was planned in. |
| `resume_mode` | `TEXT` | `NOT NULL`, `CHECK` | *None* | `AUTO` or `MANUAL`. |
| `reason` | `TEXT` | `NOT NULL` | *None* | Operator text, 1 to 200 characters. |
| `closed_at` | `TEXT` | `NULL` | *None* | When an operator ended or cancelled it. |
| `created_at`, `updated_at` | `DATETIME` | | `CURRENT_TIMESTAMP` | Creation and last change. |

---

## 4. Indexes

The following database indexes are explicitly defined in [`AppDatabase.initSchema()`](../src/db/database.ts) to guarantee optimal query performance. `sync_links` `(jira_connection_id, jira_issue_key)` and `(fresh_connection_id, fresh_ticket_id)` are served by the automatic indexes of their `UNIQUE` constraints; the former explicit `idx_sync_links_jira_key` / `idx_sync_links_fresh_id` duplicates are dropped on startup.

| Index Name | Table | Columns | Purpose |
| :--- | :--- | :--- | :--- |
| `idx_sync_links_integration` | `sync_links` | `(integration_id)` | Speeds up per-integration link lookups, the per-rule link counts and cascade deletes. It returns the links of a rule in the order they were stored, which is the order a sweep queues them in. |
| `idx_sync_links_jira_issue_id` | `sync_links` | `(jira_issue_id)` | Speeds up link lookup by stable Jira numerical issue ID (including moved-issue re-keying). |
| `idx_sync_links_recent` | `sync_links` | `(last_synced_at DESC, id)` | The order of `GET /api/links` (`LINK_ORDER_SQL`): one page of the plain list without reading and sorting every link. |
| `idx_sync_links_integration_recent` | `sync_links` | `(integration_id, last_synced_at DESC, id)` | The same for the links of one rule, and the newest pairs of the bulk preview. |
| `idx_sync_links_flagged` | `sync_links` | `(integration_id) WHERE` the metadata names `missingRemote` or `creationRecoveryNeedsReview` (`FLAGGED_LINK_SQL`) | Partial index: the few links that the health report and the Inbox look for, without reading the metadata of every link. Keyed by rule only for the order of the reads: the marked links of a rule come in the order of the table. |
| `idx_sync_links_pending` | `sync_links` | `(id) WHERE` the metadata names unfinished work (`PENDING_LINK_SQL`) | Partial index: with `idx_sync_links_flagged` and `side_effect_intents`, the links that the **Needs attention** filter of `GET /api/links` can list, without reading the metadata of every link. `linkState` decides. |
| `idx_effect_marker` | `side_effect_intents` | `(integration_id, sync_link_id, marker)` | Looks up active side-effect markers on a link to prevent duplicate uploads/notes. |
| `idx_synced_tasks_link` | `synced_tasks` | `(sync_link_id)` | Speeds up subtask lookups per sync link and cascade deletes. |
| `idx_synced_tasks_jira` | `synced_tasks` | `(jira_subtask_key)` | Subtask lookups by key (the `UNIQUE (jira_connection_id, jira_subtask_key)` constraint serves the connection-scoped lookup). |
| `idx_synced_tasks_fresh` | `synced_tasks` | `(fresh_ticket_id, fresh_task_id)` | Composite index for finding subtask links given a Freshservice parent ticket and child task ID. |
| `idx_comments_link` | `synced_comments` | `(sync_link_id)` | Speeds up comment lookups per sync link and cascade deletes. |
| `idx_comments_jira` | `synced_comments` | `(jira_comment_id)` | Prevents duplicate comment creation by performing indexed lookups on incoming Jira comment IDs. |
| `idx_comments_fresh` | `synced_comments` | `(fresh_note_id)` | Prevents duplicate note creation by performing indexed lookups on incoming Freshworks note IDs. |
| `idx_attachments_link_hash` | `synced_attachments` | `(sync_link_id, file_hash)` | Speeds up attachment duplicate checks by content hash within a link. |
| `idx_attachments_jira` | `synced_attachments` | `(jira_attachment_id)` | Accelerates attachment duplication checks using Jira attachment IDs. |
| `idx_attachments_fresh` | `synced_attachments` | `(fresh_attachment_id)` | Accelerates attachment duplication checks using Freshworks attachment IDs. |
| `idx_logs_created_at` | `sync_logs` | `(created_at DESC)` | Speeds up audit log pagination and chronological UI dashboards. |
| `idx_logs_status_created` | `sync_logs` | `(status, created_at DESC)` | Serves status-filtered log counts and listings (e.g. failed-log statistics). |
| `idx_logs_run` | `sync_logs` | `(run_id, attempt, status)` | Groups log entries into runs and grades each run without reading the rows. |
| `idx_logs_jira_key` | `sync_logs` | `(jira_key)` | Audit log search by exact Jira key; the implicit rowid makes `jira_key = ? AND rowid < ? ORDER BY rowid DESC` an index-order walk. Single column on purpose. |
| `idx_logs_fresh_id` | `sync_logs` | `(fresh_id)` | The same for an exact Freshworks ticket ID. |
| `idx_queue_dedup` | `queue_jobs` | `(dedup_key, status)` | Coalesces pending polling identities. |
| `idx_queue_fair` | `queue_jobs` | `(status, priority, integration_id, scheduled_at)` | Serves the fair claim of the queue worker: the skip scans over the tiers and each tier's integrations and the probe for each integration's oldest due job. Also the job counts per rule. |
| `idx_queue_status_type` | `queue_jobs` | `(status, type)` | The job counts of the health report, the Inbox and the metrics. |
| `idx_queue_status_updated` | `queue_jobs` | `(status, updated_at)` | Serves the retention purge of COMPLETED/FAILED jobs. |
| `idx_queue_status_sched` | `queue_jobs` | `(status, scheduled_at)` | `PENDING` jobs scheduled before a time: rate-limit parking (a second HTTP 429 with the same end finds nothing to move) and the plain `claimNextJob()` of direct callers. |
| `idx_migrations_created` | `migration_tasks` | `(created_at DESC)` | Optimizes listing and status monitoring for bulk migration tasks. |
| `idx_migration_items_status` | `migration_items` | `(task_id, status, id)` | Finds a task's next `PENDING` record, its failed records and filtered pages. |
| `idx_sessions_expires_at` | `sessions` | `(expires_at)` | Speeds up periodic cleanup of expired dashboard sessions. |
| `rule_folders.name_key` (automatic) | `rule_folders` | `(name_key)` | The `UNIQUE` constraint: at most one folder per name without regard to letter case; serves `findRuleFolderByName` and the name order of `listRuleFolders`. |
| `idx_integrations_slug` | `integrations` | `(slug) WHERE slug IS NOT NULL` | Partial `UNIQUE` index: at most one rule per config slug (rules without one are not indexed); serves `findIntegrationBySlug`. |
| `idx_admin_audit_action` | `admin_audit_logs` | `(action)` | Admin audit filter by action; the implicit rowid serves the newest-first order. |
| `idx_admin_audit_resource` | `admin_audit_logs` | `(resource_type, resource_id)` | Admin audit filter by resource. |
| `idx_admin_audit_actor` | `admin_audit_logs` | `(actor)` | Admin audit filter by actor. |
| `idx_admin_audit_created` | `admin_audit_logs` | `(created_at)` | Admin audit date range. |

The history of a rule (`integration_revisions`) is read through the automatic index of its `UNIQUE (integration_id, version)` constraint.

---

## 5. TypeScript Interfaces

The database layer interfaces directly with core TypeScript types defined in [`src/types/index.ts`](../src/types/index.ts).

### 5.1 Core Types & Enums

```typescript
// Conflict resolution strategies
export type ConflictResolution = 'LAST_WINS' | 'JIRA_WINS' | 'FRESH_WINS';

// Synchronization direction
export type SyncDirection = 'BIDIRECTIONAL' | 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

// Freshworks platform variants
export type FreshPlatform = 'freshservice' | 'freshdesk';

// Notification channels
export type NotificationChannel = 'SLACK' | 'TEAMS' | 'TEAMS_WORKFLOW' | 'DISCORD' | 'OPSGENIE' | 'GENERIC_WEBHOOK';

// Audit log status
export type SyncLogStatus = 'SUCCESS' | 'FAILED' | 'SKIPPED' | 'PENDING';
```

### 5.2 Settings & Notifications

Defined in [`src/types/index.ts`](../src/types/index.ts):

```typescript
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
}

export interface FreshConfig {
  platform: FreshPlatform;
  domain: string; // e.g. "mycompany.freshservice.com"
  apiKey: string;
  serviceAgentId?: number; // ID of the bot agent in Freshworks to avoid echo loops
  dateTimezone?: string; // IANA time zone in which a date with a time is a calendar day; absent means UTC
}

// A named Jira site / Freshworks account; `config` holds the credentials and is never returned by the API
export interface JiraConnection {
  id: string;
  name: string;
  type: 'jira';
  config: JiraConfig;
  createdAt: string;
  updatedAt: string;
}

export interface FreshConnection {
  id: string;
  name: string;
  type: 'fresh';
  config: FreshConfig;
  createdAt: string;
  updatedAt: string;
}

export type Connection = JiraConnection | FreshConnection;
```

### 5.3 Integration Rules & Field Mappings

Defined in [`src/types/index.ts`](../src/types/index.ts):

```typescript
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

/** A field sent with the Jira transition into `jiraStatus` (Freshworks -> Jira updates and creations). */
export interface JiraTransitionField {
  jiraStatus: string; // Destination Jira status name, case-insensitive; also applies when a path passes through it
  field: string; // Jira field id as on the transition screen: resolution, assignee, customfield_10116
  value: string; // Text shaped by the screen's field schema; a JSON object or array is sent as is; {{freshId}} is replaced
}

/** Intermediate statuses walked, in order, when the Jira workflow has no direct transition into `jiraStatus`. */
export interface JiraTransitionPath {
  jiraStatus: string;
  via: string[]; // One or two intermediate status names (at most three transitions in total)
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
  condition?: FieldMappingCondition; // when the mapping applies (JFSHD-95); absent: always
}

export interface FieldMappingCondition {
  jiraFilters?: TriggerFilterNode[]; // checked on the Jira issue, Jira -> Freshworks
  freshFilters?: TriggerFilterNode[]; // checked on the ticket, Freshworks -> Jira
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

export interface IntegrationRule {
  id: string;
  name: string;
  slug?: string; // Config slug: what POST /api/integrations/apply matches the rule by; unique when set
  enabled: boolean;
  jiraProjectKey: string;
  jiraIssueType: string;
  freshTicketType?: string; // e.g. Incident, Service Request
  freshDepartmentId?: number;
  freshGroupId?: number;
  freshCompanyId?: number;
  freshProductId?: number;
  freshWorkspaceId?: number;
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

  /** What happens to the other record when a record of a pair was deleted; absent means MARK_MISSING. */
  onRemoteDelete?: RemoteDeletePolicy; // 'MARK_MISSING' | 'ADD_INTERNAL_NOTE' | 'CLOSE_COUNTERPART'
  remoteDeleteClose?: RemoteDeleteClose; // { jiraStatus?: string; freshStatus?: number; addNote?: boolean }
  onCommentDelete?: 'IGNORE' | 'MARK_DELETED';

  /** Titles of records this rule creates; absent means the source title is copied unchanged. */
  titleTemplates?: TitleTemplates; // { freshSubject?: string; jiraSummary?: string }
  /** Header line of copied comments and notes; absent means the default headers. */
  commentHeaderTemplates?: CommentHeaderTemplates; // { freshNote?: string | false; jiraComment?: string | false }
  /** Which Jira labels / Freshworks tags a labels <-> tags field mapping syncs; absent means all. */
  labelTagFilter?: LabelTagFilter; // { mode: 'ALLOW' | 'DENY'; patterns: string[] }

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
```

### 5.4 Operational Entities

Defined in [`src/types/index.ts`](../src/types/index.ts):

```typescript
export interface EntityFieldSnapshot {
  summary?: string;
  description?: string;
  status?: string | number;
  priority?: string | number;
  assignee?: string | number | null; // Freshworks reports an unassigned ticket as null
  customFields?: Record<string, any>;
  updatedAt?: string;
}

export interface SyncLink {
  id: string;
  integrationId: string;
  jiraConnectionId?: string; // set when read from the database ('' for links from before connections existed)
  freshConnectionId?: string;
  jiraIssueId: string;
  jiraIssueKey: string;
  freshTicketId: number;
  jiraChecksum?: string;
  freshChecksum?: string;
  lastSyncedAt: string;
  metadata?: SyncLinkMetadata;
}

export interface SyncLinkMetadata {
  jiraSnapshot?: EntityFieldSnapshot;
  freshSnapshot?: EntityFieldSnapshot;
  jiraMappingSignatures?: Record<string, string>; // Mapping configuration last applied per target field
  freshMappingSignatures?: Record<string, string>;
  // For a field with conditional rows both maps hold `<field>: ~<signature>`, the row that fills it, and keys `~<signature>` with an empty value, the rows that are in step (Pitfalls §57)
  // Each snapshot's `statusMapping?`, `priorityMapping?` and `assigneeMapping?` `{ of, to }`: what the rule mapped its status,
  // priority and assignee to when the value was last sent or changed (Pitfalls §49)
  pendingCreationRecovery?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'; // Remote creation with an unconfirmed outcome
  creationRecoveryNeedsReview?: true; // Recovered Jira issue needs an operator to select a field sync source
  pendingPostCreate?: boolean; // Initial Jira status transition has not run yet; also cleared once a Jira move made meanwhile was copied to the ticket
  pendingJiraTransition?: string; // A Jira transition path stopped part way: the status it was moving to; the next Freshworks -> Jira run finishes it into the mapped status
  unsyncedStatus?: { side: 'JIRA' | 'FRESH'; status: string | number }; // A status a run deliberately did not carry to the other side (no row, no transition); the other direction does not write over it while the side holds it
  pendingJiraDescription?: { expectedHash: string }; // Jira issue created without its inline images
  omittedDescriptionImages?: string[]; // Freshworks description images written to Jira as "[Image omitted]", in order
  transferredDescriptionImages?: Array<[string, string, string?]>; // [omittedImageKey, Jira filename, Jira attachment id] of the description images transferred to Jira (no id in entries recorded before JFSHD-105)
  pendingMarkerCleanup?: { target: 'JIRA' | 'FRESH'; marker: string }; // creation marker still in the target description
  pendingJiraFields?: string[]; // Jira target fields rejected by the last update
  missingRemote?: MissingRemote; // a record of the pair answered 404
}

export interface MissingRemote {
  since: string;
  error: string;
  policy?: 'PENDING' | 'FOUND' | 'DONE'; // state of the rule's deletion policy for this mark
  notBefore?: string; // when a PENDING policy may act
}

export interface SyncedTask {
  id: string;
  syncLinkId: string;
  jiraSubtaskKey: string;
  freshTaskId: number;
  freshTicketId: number;
  status: string;
  lastSyncedAt: string;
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
  runId: string;
  attempt: number;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  ruleVersion?: number; // integration_revisions.version the run used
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
}

export interface ResyncLinkJobPayload {
  integrationId: string;
  linkId: string;
  jiraKey: string;
  freshTicketId: number;
  direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'; // manual link's initial sync or a per-pair resync; without it the policy chooses
}

export type RemoteDeletionJobPayload = Omit<ResyncLinkJobPayload, 'direction'>;

export interface IgnoredRecord {
  id: string;
  integrationId: string;
  provider: 'JIRA' | 'FRESH';
  connectionId: string;
  recordId: string; // Jira issue key or Freshworks ticket id (as text)
  jiraIssueId?: string;
  counterpart?: string; // the record it was paired with
  reason?: string;
  createdAt: string;
}

export interface MigrationItemDiagnostic {
  itemKey: string;
  status: 'SYNCED' | 'SKIPPED' | 'FAILED';
  reason: string;
  timestamp: string;
}

export interface MigrationTask {
  id: string;
  integrationId: string;
  /** A historical migration (default) or a link reconcile after a restore (JFSHD-134). */
  kind?: 'MIGRATION' | 'RECONCILE';
  /** A migration's direction; a reconcile task records its rule's direction (`BIDIRECTIONAL` only there). */
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' | 'BIDIRECTIONAL';
  /** A migration's JQL or Freshworks filter; a reconcile task's window start (ISO). */
  query?: string;
  totalItems: number;
  processedItems: number;
  successItems: number;
  failedItems: number;
  /** PAUSING and CANCELLING: asked to stop while the current provider operation still runs. */
  status: 'QUEUED' | 'RUNNING' | 'PAUSING' | 'PAUSED' | 'CANCELLING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  errors?: string[];
  /** Link reconciles and migrations made before the item list only. */
  diagnostics?: MigrationItemDiagnostic[];
  itemsStored?: boolean;
  listed?: boolean;
  pauseReason?: 'OPERATOR' | 'RESTART' | 'RULE_CHANGED';
  resumable?: boolean;
  retryableItems?: number;
  createdAt: string;
  updatedAt: string;
}
```

---

## Retention

`AppDatabase.purgeExpired()` runs about one minute after startup and then hourly from `src/server.ts`. It deletes COMPLETED `queue_jobs` older than `RETENTION_COMPLETED_JOBS_HOURS` (24), FAILED jobs older than `RETENTION_FAILED_JOBS_DAYS` (30) and `sync_logs` older than the log retention (the dashboard setting `retention_config` when saved, otherwise `RETENTION_LOGS_DAYS`, default 30), in batches of 5000 rows, then truncates the WAL. Alongside it, `AppDatabase.purgeExpiredSessions()` removes expired `sessions` rows and any rows bound to a previous `MANAGEMENT_API_TOKEN` (also run once at startup). PENDING and PROCESSING jobs are never purged. Age is compared directly on `updated_at` / `created_at` (every writer uses `CURRENT_TIMESTAMP`, the same text format as the cutoff) so the `idx_logs_created_at` and `idx_queue_status_updated` indexes are used. Resolved `creation_intents` (stored `remote_result`) whose source has a `sync_links` row are purged once older than the failed-job window; unresolved and rejected intents are never purged. `migration_items` of `COMPLETED`, `FAILED` and `CANCELLED` tasks are deleted once the task's `updated_at` is older than the log retention; the task row and its counters stay, and a `PAUSED` task keeps its list. After that a `FAILED` task whose listing was complete can no longer be resumed, and a `COMPLETED` task has no failed records to retry. `integration_revisions` and `admin_audit_logs` are never purged: retention does not touch them, and deleting a rule keeps its revisions. Dashboard failed-job and log counters only reflect rows still retained.

## 6. Schema Migrations & Evolution

The system applies an **automatic self-migrating schema pattern** embedded directly in [`AppDatabase.initSchema()`](../src/db/database.ts). This eliminates the requirement for separate external migration scripts while preventing breaking changes during upgrades:

### 1. Idempotent DDL
Tables and indexes are initialized with `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`. Tables added later without a data change, such as `ignored_records`, are created this way on existing databases and do not change the schema version.

### 2. Runtime Dynamic Column Patching (`ensureColumn`)
When updating existing databases from older versions, new columns are dynamically injected without modifying existing table data using a wrapped `ALTER TABLE` routine:

```typescript
// Extracted from src/db/database.ts
const ensureColumn = (table: string, column: string, typeDef: string) => {
  try {
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef};`);
  } catch (error) {
    if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
};

// Safe non-destructive column additions
ensureColumn('synced_tasks', 'metadata', 'TEXT');
ensureColumn('queue_jobs', 'retry_budget', 'INTEGER');
ensureColumn('synced_comments', 'target_private', 'INTEGER');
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
ensureColumn('synced_comments', 'source', 'TEXT');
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
ensureColumn('migration_tasks', 'listed_at', 'TEXT');
ensureColumn('migration_tasks', 'source_site', 'TEXT');
ensureColumn('migration_tasks', 'pause_reason', 'TEXT');
ensureColumn('integrations', 'polling_interval_seconds', 'INTEGER NOT NULL DEFAULT 120');
ensureColumn('integrations', 'linked_sweep', 'TEXT');
ensureColumn('integrations', 'jira_connection_id', 'TEXT');
ensureColumn('integrations', 'fresh_connection_id', 'TEXT');
ensureColumn('integrations', 'slug', 'TEXT');
ensureColumn('integrations', 'fresh_company_id', 'INTEGER');
ensureColumn('integrations', 'fresh_product_id', 'INTEGER');
ensureColumn('integrations', 'fresh_workspace_id', 'INTEGER');
ensureColumn('integrations', 'folder_id', 'TEXT');
ensureColumn('integrations', 'org_tags', 'TEXT');
ensureColumn('queue_jobs', 'dedup_key', 'TEXT');
ensureColumn('queue_jobs', 'priority', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('queue_jobs', 'integration_id', 'TEXT');
ensureColumn('queue_jobs', 'scheduled_by', 'TEXT');
ensureColumn('queue_jobs', 'deferral_reason', 'TEXT');
ensureColumn('queue_jobs', 'deferred_at', 'TEXT');
ensureColumn('creation_intents', 'rejected', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('sync_logs', 'run_id', 'TEXT');
ensureColumn('sync_logs', 'attempt', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('sync_logs', 'direction', 'TEXT');
ensureColumn('sync_logs', 'rule_version', 'INTEGER');
```

If the column already exists, SQLite throws an error (`duplicate column name`), which is caught and ignored; any other error is rethrown. If the column is missing, it is appended with its default value.

### 2a. Schema Version, Transaction and Busy Timeout
`PRAGMA user_version` stores the schema version (`SCHEMA_VERSION` in `src/db/database.ts`, bumped whenever the schema changes). On startup, a database whose version is newer than the build supports is refused with an error before anything is changed. Otherwise the version-gated steps run once (see 2b and 2c) and then all schema steps (table/index DDL, `ensureColumn` calls, index drops) run on every start inside a single transaction that sets `user_version` last, so a failing step leaves the database untouched. Meanwhile SQLite keeps its temporary data in memory (`temp_store`), so a start needs no writable temporary directory. The connection also sets `busy_timeout = 5000` (ms) so brief lock contention waits instead of failing immediately.

### 2b. Schema Version 2: connection-scoped identity
Version 2 is the first version-gated step: `migrateToConnectionScopedIdentity()` runs only when `user_version < 2`, before the idempotent schema above. SQLite cannot alter a `UNIQUE` constraint or a primary key, so `sync_links`, `synced_tasks` and `creation_intents` are rebuilt following SQLite's documented procedure:

1. `PRAGMA foreign_keys = OFF` is set **outside** the transaction (the pragma is a no-op inside one). With foreign keys on, dropping `sync_links` would cascade-delete `synced_comments`, `synced_tasks` and `synced_attachments`.
2. In one transaction, for each table that exists and does not yet have its marker column: create `<table>_v2` with the new definition, copy the shared columns, `DROP TABLE` the old table and `ALTER TABLE ... RENAME` the new one. Its indexes are recreated by the normal schema step that follows.
3. `PRAGMA foreign_key_check` runs inside the transaction; any violation throws, rolling everything back (the database stays at version 1).
4. `PRAGMA foreign_keys = ON` is restored in a `finally` block, whether or not the rebuild succeeded.

What changes:

| Table | New column | New key |
|---|---|---|
| `sync_links` | `jira_connection_id`, `fresh_connection_id` (`TEXT NOT NULL DEFAULT ''`) | `UNIQUE (jira_connection_id, jira_issue_key)` and `UNIQUE (fresh_connection_id, fresh_ticket_id)` replace the column-level `UNIQUE`s |
| `synced_tasks` | `jira_connection_id` (`TEXT NOT NULL DEFAULT ''`) | `UNIQUE (jira_connection_id, jira_subtask_key)` |
| `creation_intents` | `source_connection_id` (`TEXT NOT NULL DEFAULT ''`) | `PRIMARY KEY (direction, source_connection_id, source_id)`; `marker` stays `UNIQUE` |

`side_effect_intents` is unchanged: its `intent_key` already includes the sync link ID, which is unique. The new keys are per connection, so they do not stop the same record from being linked through two connections to the same site; the same-site check in code (`findSameSiteHolder`) treats such connections as one record identity (see [`connections`](#31a-connections)). The `connections` table and `integrations.jira_connection_id` / `fresh_connection_id` are added by the idempotent steps (`CREATE TABLE IF NOT EXISTS`, `ensureColumn`).

**Legacy rows.** Existing rows keep the empty-string connection ID `''` (NULL is not used because NULLs never conflict under `UNIQUE`). When `saveIntegration` assigns a Jira and/or Freshworks connection to an integration, it stamps that integration's `''` links, their sub-tasks and its creation intents with the chosen connection IDs in one transaction. If the stamped identities would collide with rows already stored for that connection, `LegacyLinkConflictError` is raised and the API answers `409`. After links exist the API refuses to change an integration's connections (`409`). Existing integrations start with `NULL` connections and are skipped by polling and sync until connections are assigned.

### 2c. Schema Version 3: rule history and admin audit
`SCHEMA_VERSION` is `3`. The idempotent schema step creates [`integration_revisions`](#315-integration_revisions) and [`admin_audit_logs`](#316-admin_audit_logs) with their indexes and adds `sync_logs.rule_version`. Then, only when `user_version < 3` and inside the same transaction, `seedBaselineRevisions()` gives every rule that has no revision a `BASELINE` revision 1 (actor `system`, summary `Recorded at upgrade`) with its current configuration as the snapshot, so its first change has something to compare with; a row that cannot be parsed gets no snapshot. It skips rules that already have a revision, so a rerun adds nothing.

**Rolling back to v2.0.0.** A v2 build refuses a version 3 database (`Database schema version 3 is newer than this build supports (2)`). Stop the service, then either restore the backup taken before the upgrade, or run `PRAGMA user_version = 2;` on the database (for example `sqlite3 ./data/sync.db "PRAGMA user_version = 2;"`). The new tables and the column stay and are inert: v2 neither reads nor writes them. Rule changes made under v2 record no revision, and its admin requests no audit row. Upgrading again runs the baseline step once more, for rules created meanwhile only; a rule that already has revisions keeps them, so its next save compares with the last revision recorded before the rollback.

### 2d. Folders and rule tags (no schema version change)
The first start with JFSHD-179 creates [`rule_folders`](#317-rule_folders) and adds `integrations.folder_id` and `integrations.org_tags` with `ensureColumn`. `SCHEMA_VERSION` stays `3`; existing rules have no folder and no tags, and an earlier build ignores the table and the columns, so a rollback of the program needs no database step.

### 2e. Deletion settings and comment origin (no schema version change)
The first start with JFSHD-114 adds `integrations.on_remote_delete`, `remote_delete_close`, `on_comment_delete` and `synced_comments.source` with `ensureColumn`. `SCHEMA_VERSION` stays `3`; existing rules read the defaults, and existing comment rows have no `source` ([Sync Engine §20](sync-engine.md#deleted-comments-and-notes)).

### 2f. Indexes of the health report and the lists (no schema version change)
The first start with JFSHD-225 creates `idx_sync_links_recent`, `idx_sync_links_integration_recent`, `idx_sync_links_flagged` and `idx_queue_status_type` ([Indexes](#4-indexes)) and drops `idx_queue_claim`: only the walk over the tiers used it, and `idx_queue_fair` starts with the two columns that walk needs, `status` and `priority`. `SCHEMA_VERSION` stays `3`. The port opens when the indexes are done ([how long it takes](performance.md#81-indexes-jfshd-225)). An earlier build leaves the new indexes alone and creates `idx_queue_claim` again, so a rollback of the program needs no database step.

- From about 200,000 jobs on, that earlier build needs a temporary file to create `idx_queue_claim`. In a container with a read-only root file system its start can end with `disk I/O error`; set `SQLITE_TMPDIR` to a writable directory there.
- The server never runs `ANALYZE`. If somebody ran it on the file, run it again after this start: with statistics for the old indexes only, SQLite can prefer a new index where it is slower, and a claim then reads every waiting job.

### 2g. Index of the links with unfinished work (no schema version change)
The first start with JFSHD-227 creates `idx_sync_links_pending` ([Indexes](#4-indexes)). `SCHEMA_VERSION` stays `3`. It reads the metadata of every link once before the port opens: 0.6 s with 100,000 links, 10 s with 1,000,000, and longer when the file is not in the cache ([Performance](performance.md#83-the-links-of-a-rule-in-pages-jfshd-227)). An earlier build leaves the index alone, so a rollback of the program needs no database step.

### 3. ORM Mapping & Resilience
Data reading methods (such as [`mapIntegrationRow()`](../src/db/database.ts)) provide safe defaults when parsing JSON columns:
- Missing or null JSON fields gracefully fall back to default arrays or empty objects (e.g. `r.status_mappings ? JSON.parse(r.status_mappings) : []`).
- Boolean flags stored as SQLite integers (`0` or `1`) are cast via `Boolean(r.field)` or tri-state comparisons (`r.pairing_comment_enabled !== false ? 1 : 0`).


### 4. Startup Data Normalization & Recovery

After schema initialization, the constructor normalizes legacy conflict values (`JIRA_MASTER` → `JIRA_WINS`, `FRESH_MASTER` → `FRESH_WINS`), returns all interrupted `PROCESSING` queue jobs to `PENDING`, turns `PAUSING` migrations and `RUNNING` ones with an item list into `PAUSED` (`pause_reason` `RESTART` for the running ones; the operator resumes them), marks `RUNNING` migrations without an item list (from an older version) `FAILED` with `Migration interrupted by server restart; start a new migration to resume.`, and interrupted link reconcile tasks `FAILED` with `Link reconcile interrupted by server restart; run it again before enabling the rule` (a historical migration needs the rule enabled, a reconcile runs on the still disabled rule); a `CANCELLING` task of either kind becomes `CANCELLED` (its last operation ended with the process, and the operator had asked to cancel). The schema step before it maps queue priorities written by older builds to the current tiers and backfills `queue_jobs.integration_id` (see [`queue_jobs`](#38-queue_jobs)). Migration progress is retained, but pagination is not automatically resumed.

`creation_intents` records a unique marker and source identity before each remote create. A stored `remote_result` allows a restart to reuse the returned target; a missing result means the POST may have succeeded. Definitive HTTP 400, 401, 403, 404, 405, 413, 422 and 429 responses (and local pre-flight errors with such a `status`) mark the intent `rejected` and permit a later retry; timeouts, connection errors and server errors remain uncertain. Recovery accepts a uniquely matched marker, but an empty, incomplete, failed, or ambiguous lookup never authorizes another create. Operators can inspect uncertain intents through the management API and either resolve one with its target or reject it ([`POST /api/integrations/:id/creation-intents/reject`](api-reference.md#post-apiintegrationsidcreation-intentsreject)): `rejectCreationIntent()` sets `rejected = 1` in one transaction only while the intent still has the expected marker and `created_at` (sent as `createdAt`), no `remote_result` and `rejected = 0` and no job of its source record is `PROCESSING`, deletes the `FAILED` jobs of that source record in the integration (`PENDING` ones stay), queues the source when the rule syncs that direction and writes a `RECONCILE` log entry. A retry reopens a rejected intent (`rejected = 0`) with the same marker and resets its `created_at` to `CURRENT_TIMESTAMP`, so the Inbox in-flight window and the Freshworks marker scan start from the new attempt. Markers are added to the target description only until the link is saved: the link records `pendingMarkerCleanup`, and the sync removes the marker from the target (a Freshworks description PUT or a Jira ADF PUT that keeps all formatting) at the end of the create and, if that failed, on the next run of either handler. Description normalization ignores markers, so this write does not change checksums, snapshots, conflict decisions or what is synced back, and outbound descriptions never carry a marker. Links created before this behavior keep their marker (no backfill).

During the first upgrade, identifiable unlinked `POLL_SYNC` jobs that were processing or had already been attempted are quarantined with an intent before queue recovery. Those legacy markers were not included in the original POST; an operator must inspect the provider and add the marker to the intended target before resolving it. Unattributable manual jobs, previously completed or failed jobs, and interrupted migrations can have older orphaned remote records that this upgrade cannot identify automatically; inspect those records before restarting historical work.

| `creation_intents` column | Purpose |
|---|---|
| `direction`, `source_connection_id`, `source_id` | Composite primary key identifying the source creation within its connection |
| `integration_id` | Integration that owns the attempt; retained even if a rule is removed |
| `marker` | Unique random identity embedded in the target description |
| `remote_result` | Provider creation response or verified recovered target, as JSON |
| `source_snapshot` | Field baseline captured before creating the Jira issue, as JSON |
| `rejected` | Explicit HTTP rejection or an operator reject permits a retry; ambiguous failures leave this false |
| `created_at` | UTC start of the current attempt (reset when a rejected intent is reopened), used to bound Freshworks recovery discovery |

Persisting a verified result clears rejection state. Recovered pairs retain `metadata.pendingCreationRecovery` until source reconciliation, preventing the opposite polling direction from copying the older create payload back to its source. The reconciling run of the creating direction does not apply that side's trigger filters or `filterJiraJql`, so a record that left the filter scope meanwhile cannot keep the flag forever (except for a pair in review, which needs an explicit resume). Freshworks→Jira recovery uses the saved pre-create snapshot and adds the resolved Jira key for key mappings. A legacy pair without a reliable snapshot records `metadata.creationRecoveryNeedsReview` on its durable link. Automatic field writes pause in both directions until an operator selects the source through the [manual sync endpoint](api-reference.md#post-apisyncmanual).

These recovery updates assume **one server process per database file**. The application also holds in-memory pair locks, which are not shared across processes. SIGINT/SIGTERM stops every queue slot from claiming, closes Fastify, drains all running queue jobs (up to `QUEUE_CONCURRENCY`) and in-flight migration operations, and then closes SQLite. Use the online backup procedure in [Deployment](deployment.md#zero-downtime-database-backups) for a consistent snapshot while the service runs.


### Durable linked-item delivery (`side_effect_intents`)

`side_effect_intents` reserves non-idempotent comment, attachment and child-task creations before
POST. `intent_key` is the primary identity across kind, integration, link and source ID; the row
also stores those fields, a deterministic `marker`, optional `source_snapshot` JSON, a minimal
`remote_result` acceptance envelope, and `created_at`. Accepted results survive a subsequent
local ledger failure and are cleared only after `synced_comments`, `synced_attachments` or
`synced_tasks` is durable. Uncertain results without a positive remote marker match remain
reserved for reconciliation; they are not silently repeated or automatically purged.

### Manual link and unlink (`insertManualSyncLink`, `unlinkSyncLink`)

Both run as one transaction each. `insertManualSyncLink()` checks the rule's connections and every other connection to the same site (`sameSiteConnectionIds`, passed as JSON arrays to `json_each`). It re-checks that neither record is linked on them (Jira also by `jira_issue_id`), that no job of the pair is `PROCESSING` and that no creation intent blocks it (an open intent of either record on them, or a resolved intent of another source whose `remote_result` names either record: `$.id` of a ticket for `JIRA_TO_FRESH`, `$.id`/`$.key` of an issue for `FRESH_TO_JIRA`; the same record on a same-site connection is not another source). It then inserts the link with a plain `INSERT` (connection ids from the rule), deletes resolved and rejected intents of both records on those connections and the `ignored_records` rows of both records, seeds one-sided `synced_comments` and `synced_attachments` rows, pairs children that already mirror each other as `synced_tasks` rows and writes a `LINK` log entry.

`unlinkSyncLink()` refuses while a job of the pair is `PROCESSING`, deletes the pair's `PENDING` and `FAILED` jobs (payload `jiraKey`, `issue.key`, `freshTicketId`, `ticket.id` or `linkId`, within the integration), its `side_effect_intents` and the resolved `creation_intents` of both records (by source, and by `remote_result` naming either record in the target connection of the intent's rule), optionally adds two `ignored_records` rows, deletes the link (ledger rows cascade) and writes an `UNLINK` log entry. Unresolved creation intents are kept. `retireSyncLink()` calls it without suppression.
