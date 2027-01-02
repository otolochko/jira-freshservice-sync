# Sync Engine Architecture & Bidirectional Synchronization Guide

This document provides a comprehensive technical reference for the core bidirectional synchronization engine in `jira-freshservice-sync`. It covers synchronization logic, event orchestration, loop prevention, data transformation, conflict resolution, and subsystem handling.

---

## Table of Contents

1. [Overview](#1-overview)
   - [Connection-scoped identity](#connection-scoped-identity)
2. [Event Flow](#2-event-flow)
3. [Anti-Loop Mechanisms (The 4 Defense Layers)](#3-anti-loop-mechanisms)
   - [Layer 1: Service Bot Account Filtering](#layer-1-service-bot-account-filtering)
   - [Layer 2: SHA-256 State Hashing & Change Detection](#layer-2-sha-256-state-hashing)
   - [Layer 3: In-Memory Mutex Locks per Entity Key](#layer-3-in-memory-mutex-locks-per-entity-key)
   - [Layer 4: Pairing Comment Signatures](#layer-4-pairing-comment-signatures)
4. [Field Mapping Engine](#4-field-mapping-engine)
   - [Value Conversion](#value-conversion)
   - [Lifecycle Controls (`syncOnCreate`, `syncOnUpdate`, `defaultValueOnCreate`, `emptyFallback`)](#lifecycle-controls)
   - [Conditions](#conditions)
   - [Value Mapping & ID/Label Resolution](#value-mapping--idlabel-resolution)
   - [Title Templates](#title-templates)
   - [Labels ⟷ Tags: Filter and Merge](#labels--tags-filter-and-merge)
5. [Status Mapping](#5-status-mapping)
6. [Priority Mapping](#6-priority-mapping)
7. [User Mapping](#7-user-mapping)
8. [Trigger Filters](#8-trigger-filters)
9. [Comment & Note Sync](#9-comment--note-sync)
10. [Attachment Sync & Public-Only Filtering](#10-attachment-sync--public-only-filtering)
11. [Inline Image Processing](#11-inline-image-processing)
12. [Subtask & Task Sync](#12-subtask--task-sync)
13. [Conflict Resolution](#13-conflict-resolution)
14. [Code Reference Map](#14-code-reference-map)
15. [Production Hardening & Error Resilience](#15-production-hardening--error-resilience-phase-3)
16. [Operating Schedule & Reconciliation](#16-operating-schedule--reconciliation)
17. [Manual Link, Unlink & Ignored Records](#17-manual-link-unlink--ignored-records)
18. [Rule History and Rollback](#18-rule-history-and-rollback)
19. [Debug Traces](#19-debug-traces)
20. [Deleted Records and Comments](#20-deleted-records-and-comments)

---

## 1. Overview

The synchronization engine ([`SyncEngine`](../src/services/sync/syncEngine.ts)) coordinates bidirectional data synchronization between **Atlassian Jira Cloud** (REST API v3) and **Freshworks** products (**Freshservice** and **Freshdesk** via REST API v2).

```mermaid
flowchart LR
    subgraph Atlassian["Atlassian Jira Cloud"]
        JI[Jira Issue / Sub-task]
        JC[Comments]
        JA[Attachments]
    end

    subgraph SyncEngineHub["Sync Engine Hub (Local / Node.js)"]
        direction TB
        WH[Polling Discovery & Queue]
        SE[SyncEngine Controller]
        DB[(SQLite Persistence)]
        AL[4-Layer Anti-Loop Engine]
        TR[Field & Value Transformer]
        IMG[InlineImageService]
    end

    subgraph FreshworksCloud["Freshworks Service / Desk"]
        FT[Freshworks Ticket]
        FN[Notes & Conversations]
        FA[Ticket Attachments]
        TT[Ticket Tasks]
    end

    JI <-->|REST v3 API| SyncEngineHub
    JC <-->|Comments ↔ Notes| SyncEngineHub
    JA <-->|Files & Inline Images| SyncEngineHub
    SyncEngineHub <-->|REST v2 API| FT
    SyncEngineHub <-->|Conversations ↔ Comments| FN
    SyncEngineHub <-->|Multipart Attachments| FA
    SyncEngineHub <-->|Sub-tasks ↔ Tasks| TT
```

### Core Design Principles
- **Stateless Core with SQLite Mapping Registry**: The state of linked entities is maintained in a local SQLite database ([`AppDatabase`](../src/db/database.ts)), persisting active link pairs ([`SyncLink`](../src/types/index.ts)), comments ([`synced_comments`](../src/db/database.ts)), attachments ([`synced_attachments`](../src/db/database.ts)), and subtasks ([`synced_tasks`](../src/db/database.ts)).
- **Connections**: Every integration references one Jira and one Freshworks connection (see [Connection-scoped identity](#connection-scoped-identity)); clients, bot identities, locks and link lookups all derive from them.
- **Directional Isolation**: Integrations support three modes: `BIDIRECTIONAL`, `JIRA_TO_FRESH`, and `FRESH_TO_JIRA`.
- **Loop Prevention**: Bot author checks, state checksums, pair locks, and pairing signatures reduce echo loops and duplicate updates.

### Connection-scoped identity

Jira sites and Freshworks accounts are separate named [connections](configuration.md#21-connections), and a record is identified by **connection plus key**, not by key alone: `ABC-1` on two Jira connections are different issues, and ticket `#5` in Freshservice and in Freshdesk are different tickets. Linking stays 1:1 per site: a Jira issue links to at most one ticket and a ticket to at most one issue, also across several connections to the same site (see the same-site bullet below).

- **Handlers start from the integration.** `handleJiraEvent()` / `handleFreshEvent()` call `getClients(event.integrationId)`, which reads the integration's `jiraConnectionId` / `freshConnectionId` and returns the two clients plus the connection IDs. It returns `null` (the handler fails with "Jira or Freshworks connection is missing") when the integration has no connections or one is missing or of the wrong type. Polling skips such integrations before reaching this point (see [Scheduled Synchronization](polling.md)). It throws `ConnectionUnreadableError` when a connection's stored configuration cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid), with a fixed text that names the connection and the next step and never quotes the stored configuration: polling records it on that rule's directions and goes on with the next rule, the queue worker postpones the rule's sync jobs by 60 s without consuming an attempt, and Poll Now answers `409` (see [Project Pitfalls §25](project-pitfalls.md)).
- **Clients are cached per connection.** `SyncEngine` keeps one `JiraClient` / `FreshClient` per connection ID, rebuilt only when that connection's stored config changes, so the `/editmeta` cache survives between jobs and integrations on the same connection share a client.
- **Bot identities per connection.** The comment/note author filters use the `serviceAccountId` of the Jira connection and the `serviceAgentId` of the Freshworks connection that the integration is bound to.
- **Link lookups are connection-scoped.** `sync_links` is unique on `(jira_connection_id, jira_issue_key)` and on `(fresh_connection_id, fresh_ticket_id)`; `synced_tasks` on `(jira_connection_id, jira_subtask_key)`; `creation_intents` are keyed by `(direction, source_connection_id, source_id)`. `getSyncLinkByJiraKey`, `getSyncLinkByFreshId`, `rekeyMovedJiraIssue`, the creation-intent getters and `getSyncedTaskByJiraKey` take the connection ID; `getSyncedTaskByFreshId` is scoped by the parent `syncLinkId` instead. `saveSyncLink` stamps a link with its integration's connections.
- **Connections to the same site share one identity.** Two connections of one type with the same `connectionSiteKey` (Jira `baseUrl`; Freshworks domain and platform) see the same records. A record linked, or being created (a non-rejected creation intent; an operator reject releases it), through one of them counts as linked for the others, in any integration, enabled or not (`AppDatabase.findSameSiteHolder`, Jira also by issue id). So does a record that a resolved creation of another rule produced through such a connection and that was never linked (`… was created from … and never linked`), whether or not its `syncintent` marker is still in the description. Both handlers check this in the no-link create branch twice (`skipSameSiteRecord`): after the trigger filters, and again right before `createWithRecovery` with no `await` up to its intent insert, which closes the race with a concurrent creation through the other connection. The record is `SKIPPED` with one log entry for every trigger, `POLLING` included (`SKIPPED: Not creating a duplicate: …`, naming the holder and the next step); there is no retry, alert or remote write. The rule's own creation awaiting recovery (an intent of this integration) is exempt. This holds whatever the target account, so a record is never mirrored into a second Freshworks account (or Jira site) through a sibling connection. A same-type connection whose stored configuration cannot be read counts as the same site (fail closed), and the skip reason then says `… whose configuration cannot be read, so it counts as the same Jira site` (or `Freshworks account`). See [Project Pitfalls §18](project-pitfalls.md).
- **Locks include the connection**: `jira:<jiraConnectionId>:<KEY>` and `fresh:<freshConnectionId>:<ID>` for unlinked records, `link:<linkId>` for linked ones (see [Layer 3](#layer-3-in-memory-mutex-locks-per-entity-key)).
- **Connections are fixed once links exist.** Changing an integration's connections after it has links returns `409`, because the stored links would no longer match. A rule without links that moves away from a connection drops its queued discovery and manual-sync jobs and its discovery checkpoint of that side, and discovery drops a page of the old connection still in flight ([Scheduled Synchronization](polling.md#changing-a-rules-connections)). Links created before connections existed carry the empty connection ID `''`; the first time connections are assigned to their integration they are stamped with them (and the request is refused with `409` if that would collide with a link already stored for the connection). Schema details are in [Database Schema](database.md#6-schema-migrations--evolution).

---

## 2. Event Flow

Automatic discovery is performed by [`PollingService`](../src/services/polling/pollingService.ts). It queries changed records and commits `POLL_SYNC` jobs before advancing each integration/direction checkpoint. The queue worker fetches current full source data and calls `handleJiraEvent()` or `handleFreshEvent()` with `triggerSource: POLLING` and the explicit integration ID.

The handler resolves the link/rule, checks enablement, direction, operating schedule and scoped trigger filters, compares snapshots/checksums and conflict timestamps, writes eligible fields, then synchronizes enabled comments, attachments and subtasks. Linked records use a shared pair lock; a job that meets another run of the same record waits for it in the queue without using an attempt. Freshworks routing fields (ticket type, department, group, company, product and, on Freshservice, workspace) qualify new records, while existing pairs keep their bound integration.

**Freshservice workspace.** A rule reads one Freshservice workspace: `freshWorkspaceId`, or the account's primary workspace when it is unset ([Configuration §3](configuration.md), [Project Pitfalls §45](project-pitfalls.md)). Discovery, the Freshworks pass of link reconcile, both creation-marker scans and the migration listing send `workspace_id` with it, and a new ticket qualifies only when `ticket.workspace_id` equals it (`matchesFreshNewItem`), so a manual sync or a migration item of an unlinked ticket of another workspace is skipped with a reason (`Ticket workspace ID '3' does not match rule workspace ID '2'`), and its preview says that the ticket is outside the rule scope. A rule without a workspace does not check a ticket's workspace. A linked pair stays eligible whatever its workspace, like group and department. A ticket created from Jira gets `workspace_id` from the rule; a field mapping into `workspace_id` still wins, and the automatic creation recovery scan looks in the workspace the ticket would be created in (`freshCreateWorkspace` in `ruleMapping.ts`: the mapping, else the rule). An update never sends the rule's workspace, because the provider changes a ticket's workspace only through its move operation. The field types and timed date fields the mapping core reads come from the rule's workspace. A Freshdesk connection has no workspaces: an enabled rule with one is refused, and the client never adds a workspace there; only a field mapping into `workspace_id` sends one, which Freshdesk rejects ([Project Pitfalls §43](project-pitfalls.md)).

**Several rules matching one record.** Rule scopes may overlap: the same Jira project and issue type, or Freshworks routing fields that one ticket satisfies for more than one rule. There is no precedence between rules. Each rule polls on its own schedule and queues its own jobs, and every job names its rule. The job that creates the counterpart first links the record to its rule. While it runs it holds the record's lock, so a job of another rule that starts meanwhile is postponed without using an attempt. After that, the other rules' jobs find the link and skip the record: `already linked under another integration` on the same connection (logged only for manual and migration runs), `Not creating a duplicate` through a sibling connection to the same site ([Project Pitfalls §18](project-pitfalls.md)). Which job runs first depends on when each rule polls and on the queue, not on the order of the rule list. When a record must reach a particular rule, give overlapping rules disjoint scopes (issue type, routing fields, trigger filters or JQL). A manual sync without `integrationId` answers `400` when several rules match ([Project Pitfalls §42](project-pitfalls.md)). The [routing check](#routing-check-one-record-every-rule) shows which rules match one record.

Jira subtask discovery includes `subTaskIssueTypes()` when subtask synchronization is enabled. The handler resolves the parent pair before creating/updating the corresponding Freshservice task. An issue is routed as a subtask only when `fields.issuetype.subtask === true` and it has a `fields.parent.key`.

Manual jobs use `MANUAL`; historical backfill uses `MIGRATION`. They share the engine and retain their existing override semantics. An unlinked record that an operator excluded from re-creation (an [ignored record](#17-manual-link-unlink--ignored-records)) is skipped by the create branch of either handler, whatever the trigger, and the Freshworks poller does not queue such a ticket. No inbound webhook route invokes these handlers. See [Scheduled Synchronization](polling.md) for initial activation, catch-up, pagination, cooldowns and linked-record sweeps.

---

## 3. Anti-Loop Mechanisms

Bidirectional synchronization between distributed systems without loop prevention causes **echo storms** or **infinite update cascades**: Platform A updates Platform B, Platform B fires a webhook, Platform A receives it and updates Platform A, which fires another webhook to Platform B, forever.

The engine implements a **4-layer defense in depth**:

```mermaid
flowchart TD
    E[Polled Source Record] --> L2{Pair Lock?}
    L2 -- Key locked, or released during the read --> S2[WAIT: job postponed without an attempt, re-read later]
    L2 -- Lock acquired --> L3{Layer 3: SHA-256 Checksum?}
    L3 -- Checksum matches stored hash --> S3[BYPASS: No field changes; sync side-effects only]
    L3 -- Checksum differs --> S4[PROCEED: Core field synchronization]
    S4 --> L4{Layer 4: Comment / Attachment Filter?}
    L4 -- Contains pairing token or hash in DB --> S5[DROP: Avoid comment ping-pong]
    L4 -- Normal user content --> S6[SYNC: Comment / Attachment replicated]
```

---

### Layer 1: Service Bot Account Filtering

Polling has no inbound event author. Source ticket fields are evaluated using state snapshots and conflict policies, rather than treating an assigned bot as the author of a user change. Comments whose author matches the `serviceAccountId` of the integration's Jira connection or the `serviceAgentId` of its Freshworks connection are skipped. Pairing tokens provide an additional comment echo guard.

---

### Layer 2: SHA-256 State Hashing

- **Source Code**: [`linkSnapshots.ts`](../src/services/sync/linkSnapshots.ts), [`jiraToFresh.ts`](../src/services/sync/jiraToFresh.ts), [`freshToJira.ts`](../src/services/sync/freshToJira.ts)
- **Concept**: Polling may return records when non-mapped attributes change (e.g. system metadata, unmapped labels, watchers). Comparing SHA-256 checksums of the normalized synchronized fields ensures API calls only occur when relevant data changed.
- **Implementation**:
  ```typescript
  private calculateChecksum(data: any): string {
    return crypto.createHash('sha256').update(JSON.stringify(data || {})).digest('hex');
  }
  ```
- **State Snapshot (Jira)**:
  ```typescript
  const stateSnapshot = {
    summary: rawSummary,
    desc: normalizeDescription(rawDescHtml),
    status: rawStatus,
    priority: rawPriority,
    assignee: issue.fields?.assignee?.accountId || assigneeEmail,
    customFields: jiraCustomFields
  };
  const currentChecksum = calculateChecksum(stateSnapshot);

  if (link && link.jiraChecksum === currentChecksum) {
    // Skip ticket field updates; only sync new comments or attachments
    if (integration.syncComments || integration.syncInternalNotes) await this.syncJiraCommentsToFresh(...);
    if (integration.syncAttachments) await this.syncJiraAttachmentsToFresh(...);
    if (integration.subtaskSync?.enabled) await this.syncJiraSubtasksToFresh(...);
    return;
  }
  ```
- The stored hash is updated in SQLite table `sync_links` (`jira_checksum` and `fresh_checksum`) upon every successful mutation.
- Description hashes and snapshot comparisons use normalized supported document structure. Equivalent paragraph wrappers, bold/italic tag aliases, mark order and adjacent text runs do not count as changes; actual supported formatting, links, lists, tables and code whitespace do. Snapshots retain the original provider HTML.
- Mapped descriptions also use this normalized value inside `customFields` snapshots/checksums; editor node IDs and link attributes such as `rel="noreferrer"` cannot reintroduce a raw-format checksum change through a duplicated mapping.
- Before updating a linked description, the engine compares the intended value with the current target description and omits an equivalent value. The target read is reused from `LAST_WINS` when available.
- A successful description write also records the expected target description in the opposite snapshot. This persisted baseline prevents the sync's own conversion from returning as a new edit, including lossy image placeholders. Other target fields and timestamps are not advanced by that description receipt.

---

### Layer 3: In-Memory Mutex Locks per Entity Key

- **Source Code**: [`syncEngine.ts`](../src/services/sync/syncEngine.ts) (locks), [`jiraToFresh.ts`](../src/services/sync/jiraToFresh.ts), [`freshToJira.ts`](../src/services/sync/freshToJira.ts)
- **Concept**: When an event for issue `DEMO-102` is currently being transformed and synced to Freshworks, any secondary event for `jira:<jiraConnectionId>:DEMO-102` or `fresh:<freshConnectionId>:132442` arriving before completion must not initiate a duplicate concurrent sync thread.
- **Implementation**:
  ```typescript
  private activeLocks: Set<string> = new Set();
  /** When each lock key was last released (pruned after 10 minutes). */
  private releasedLocks = new Map<string, { mark: number; at: number }>();
  private lockSequence = 0;

  private acquireLock(key: string): boolean {
    if (this.activeLocks.has(key)) return false;
    this.activeLocks.add(key);
    return true;
  }

  private releaseLock(key: string): void {
    this.activeLocks.delete(key);
    this.releasedLocks.set(key, { mark: ++this.lockSequence, at: Date.now() });
  }

  /** True while `key` is held, or when it was released after `mark`. */
  private lockBusySince(key: string, mark: number): boolean {
    return this.activeLocks.has(key) || (this.releasedLocks.get(key)?.mark ?? 0) > mark;
  }
  ```
- Linked records use the same `link:${link.id}` lock in both directions. Unlinked records use `jira:${jiraConnectionId}:${jiraKey}` or `fresh:${freshConnectionId}:${ticketId}`, so the same key on two connections never contends. A Jira subtask uses its parent link/entity lock. An unlinked Jira issue is also locked by its issue id on its Jira site, `jiraid:${connectionSiteKey('jira', jiraConfig)}:${issue.id}` (all or none with the key lock), so an issue moved to another project while its creation is in flight cannot be created a second time under its new key by another rule on the same connection or on another connection to the same site (Project Pitfalls §18), nor linked by a manual link meanwhile.
- The queue runs up to `QUEUE_CONCURRENCY` jobs at once, so two runs of one pair can overlap (a Jira and a Freshworks job of the same link, or a job and a resync). Each handler takes a lock mark (`ctx.lockMark()`) and checks the key it expects (`link:ID` when the event's record is linked, otherwise the connection-scoped key) **before** it reads the source record; a key that is held throws `RecordBusyError` without any provider call. After the read, `acquireRecordLocks(ctx, keys, readMark)` (`handlerSteps.ts`) takes every key, all or none, and throws `RecordBusyError` when one is held or was released after the mark: the other run may have written the pair after this run's read, so the read is stale. `SyncEngine.resyncLink()` checks `link:ID` the same way around its two reads. These throws happen before the handlers' `try` blocks, so only reads happened: no `FAILED` log entry and no alert. The queue worker postpones the job without consuming an attempt (5 s, doubling per consecutive wait up to 60 s, plus jitter; recorded as the deferral reason `Waiting for another sync of the same record`, never as `last_error`) and the next run reads the record again; after 30 minutes of waiting the job takes the normal retry path, so a lock nobody releases ends `FAILED` with an alert. The worker also does not claim a waiting job whose dedup key belongs to a running job, so a record's follow-up job waits for the run instead of contending for its lock. See [Project Pitfalls §35](project-pitfalls.md).
- The lock sites inside the handlers' `try` blocks (a moved issue's new-key lock, the lock of a link created during the run) still throw a plain `Sync already in progress for …` error, which the queue retries like any other error, using an attempt. Historical migration retries an item on the same message prefix (`RecordBusyError` keeps it) twice, 5 s apart. Locks are in-process, so each database must have a single server process.
- A manual link ([§17](#17-manual-link-unlink--ignored-records)) takes `jira:<jiraConnectionId>:<KEY>`, `jiraid:<Jira site>:<issue id>`, `fresh:<freshConnectionId>:<ID>` and `link:<newLinkId>` together through `SyncEngine.withRecordLocks()`, all or none, and holds them only around its database transaction, the linking artifacts and the enqueue; every remote read happens before. Contention there is answered with `409` instead of a queue retry. An unlink takes the pair's `link:<linkId>` lock.
- All lock blocks use `try ... finally` guarantees:
  ```typescript
  const lockKey = existingLink ? `link:${existingLink.id}` : `jira:${jiraConnectionId}:${jiraKey}`;
  acquireRecordLocks(ctx, idLockKey ? [lockKey, idLockKey] : [lockKey], readMark); // throws RecordBusyError
  try {
    // Perform synchronization logic
  } finally {
    if (idLockKey) ctx.releaseLock(idLockKey);
    ctx.releaseLock(lockKey);
  }
  ```

---

### Layer 4: Pairing Comment Signatures

- **Source Code**: [`inlineImageService.ts`](../src/services/sync/inlineImageService.ts), [`jiraToFresh.ts`](../src/services/sync/jiraToFresh.ts), [`freshToJira.ts`](../src/services/sync/freshToJira.ts), [`commentSync.ts`](../src/services/sync/commentSync.ts)
- **Concept**: When a ticket is paired, the sync engine creates an audit pairing comment/note in both systems. When sync engine comment synchronization is active, sync bot comments or pairing notifications must not bounce back and forth between systems.
- **Signature Tokens**:
  - `[###jira-sync-hub:${integrationId}|${linkId}]`
  - `[###external-sync:...]` (Full backwards compatibility with legacy synchronization signatures)
- **Verification Logic**:
  ```typescript
  static isPairingComment(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    return text.includes('[###jira-sync-hub:') || text.includes('[###external-sync:') || /\[###[a-z0-9_.-]+:/.test(text);
  }
  ```
- **Generation Logic**:
  ```typescript
  static createPairingComment(targetApp, targetId, targetUrl, integrationId, linkId): string {
    return `Paired with ${targetId} - ${targetUrl}\n\n[###jira-sync-hub:${integrationId}|${linkId}]`;
  }
  ```
- When `syncJiraCommentsToFresh` or `syncFreshConversationsToJira` inspects comments, `InlineImageService.isPairingComment()` detects this token and skips replication.
- The pairing comment and note are posted by `writeLinkArtifacts()` ([`handlerSteps.ts`](../src/services/sync/handlerSteps.ts)), which both create branches and the manual link share. It also writes the ID fields (`jiraCustomFieldForTicketId`, `freshCustomFieldForIssueKey`), the Jira remote link and the Jira link field in Freshworks. A recovered creation writes the ID fields but no pairing comment and note. Every step is best effort: a failure is logged and never undoes the link.

---

## 4. Field Mapping Engine

Custom field mappings are configured via [`FieldMapping`](../src/types/index.ts) objects and evaluated by [`mapCustomFieldsJiraToFresh`](../src/services/sync/fieldMappers.ts) and [`mapCustomFieldsFreshToJira`](../src/services/sync/fieldMappers.ts).

```typescript
export interface FieldMapping {
  id?: string;
  jiraField: string;
  freshField: string;
  direction: SyncDirection;       // 'BIDIRECTIONAL' | 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'
  valueMapping?: ValueMapping[];  // custom choice transformations
  defaultValueOnCreate?: string;  // Applied ONLY when the target entity is created
  syncOnCreate?: boolean;         // default: true
  syncOnUpdate?: boolean;         // default: true
  emptyFallback?: string;         // Fallback value when source field is empty/null
  condition?: FieldMappingCondition; // when the mapping applies, see Conditions
}

export interface FieldMappingCondition {
  jiraFilters?: TriggerFilterNode[];  // checked on the Jira issue, Jira -> Freshworks
  freshFilters?: TriggerFilterNode[]; // checked on the ticket, Freshworks -> Jira
}
```

When several active mappings write one field, the first one wins, in either direction: it gives the value and the change detection, and Jira → Freshworks also the files embedded in a description. A later row is not used, also while the first has no value to write. A row is active by its direction, its create or update switch and its [condition](#conditions) ([Project Pitfalls §31](project-pitfalls.md#31-one-way-mappings-claim-only-their-own-field-pair)).

### Value Conversion

Conversion follows field-specific logic and `valueMapping`; the former `transformType` property was removed. Behavior is:

- Jira `description` is converted from ADF to HTML by field name. Other Jira ADF values (paragraph fields) become plain text in a Freshworks custom field and HTML elsewhere.
- Jira option objects expose their `value` or `name` when available. A Jira user in a field mapped to Freshworks becomes its Freshworks agent id (`userMappings`, then the agent with the user's e-mail when `autoMapByEmail` is on; never `fallbackFreshUserId`); when no agent matches, the field is left out and a `SKIPPED` entry `Freshworks field value not written: …` is logged once per Jira change.
- Non-empty values use `valueMapping` if provided.
- Freshworks → Jira values are then shaped by the Jira field's schema (JFSHD-106, [`jiraFieldShaping.ts`](../src/services/sync/jiraFieldShaping.ts)), read from the issue's editmeta on an update and from the create screen of the rule's project and issue type on a create: a select option becomes `{ id }` of the allowed value matching by id, value or name (case-insensitive, also `Label (ID: x)`), a multi select a list of them, a user picker `{ accountId }` (a Freshworks agent id or e-mail found in `userMappings`, or a Jira account id; never the fallback account), a version or component `{ id }` or `{ name }`, a number a JSON number, a date `YYYY-MM-DD`, a date-time `YYYY-MM-DDTHH:mm:ss.SSS+0000` in UTC (the day of a Freshworks date that holds a time is the one in the connection's [time zone of dates](configuration.md#time-zone-of-dates), and a Jira date is written to such a Freshservice field as the start of that day there), labels a list, a paragraph field ADF, other text a string; an empty value clears the field. A value that cannot be written (not allowed, not a number or date, no mapped user, a label with a space) leaves only that field out, with a `SKIPPED` entry `Jira field value not written: <field> (<reason>)`; the job does not fail and the value is written again only after the next Freshworks change or a forced sync. When the screen metadata cannot be read, the values are sent as mapped with a `SKIPPED` diagnostic; a 429 on that read parks the job. A cascading select gets only its parent option. See [Project Pitfalls §9](project-pitfalls.md#9-freshworks--jira-field-values-are-shaped-by-the-jira-field-schema).
- Freshworks values are read from root ticket properties or `custom_fields`. Description sync prefers HTML `description`, with `description_text` as a fallback. HTML descriptions are converted into structured ADF by the Jira client; plain-text descriptions keep paragraph/text ADF. Snapshots retain HTML; checksums and description diffs use normalized supported structure so real formatting changes are detected without treating equivalent HTML serialization as an edit.

### Lifecycle Controls

The engine supports granular control over when fields are synchronized during the life of a ticket:

1. **`syncOnCreate` (boolean)**:
   - When `true`, this field is evaluated during initial ticket/issue creation.
   - If set to `false`, the field is ignored during creation, leaving it unpopulated or set to target platform defaults.
2. **`syncOnUpdate` (boolean)**:
   - When `true`, subsequent updates sync this field.
   - If set to `false`, the field will only be set on creation and frozen thereafter (useful for fields like Reporter, Creation Source, or Initial Category).
3. **`defaultValueOnCreate` (string)**:
   - Applied **only** when `isCreate === true` and the incoming source value is `null`, `undefined`, or `""`.
   - Never overwrites existing values during subsequent update syncs.
4. **`emptyFallback` (string)**:
   - Applied on both creation and updates whenever the source field resolves to empty, ensuring mandatory target fields always have valid content.

### Conditions

A mapping can have a `condition` (JFSHD-95, [Project Pitfalls §57](project-pitfalls.md#57-a-field-mapping-condition-is-a-switch-of-one-row-for-one-record)). Its nodes are trigger filter nodes (conditions and `ALL` / `ANY` groups, two levels at most, the same operators, no scopes), and comparison is on lower-cased text. All top-level nodes must hold; an absent or empty list always holds. There are no numeric, date or field-to-field comparisons.

- **Evaluation**: `ruleForRecord` ([`mappingCondition.ts`](../src/services/sync/mappingCondition.ts)) checks `jiraFilters` on the Jira issue in Jira → Freshworks and `freshFilters` on the ticket in Freshworks → Jira, so always on the source record, once per run and before the baselines.
- **Ownership**: a row whose condition is not met is skipped whole, like a row with its create or update switch off: no value, default or fallback, and the target keeps its value. The row still owns its field, so the status rows, priority rows and user mappings stay off for it.
- **First match**: of several rows into one field, the first in list order that is on and whose condition is met fills it.
- **What a switch sends**: when a condition starts to hold, or another row takes over the field, the value is sent once at the next sync, even if the source did not change. When a condition ends, nothing is sent. An edit of a condition alone sends a value only to linked pairs it newly applies to; a row whose condition is removed also clears the target there when its source is empty, like an added row. A rule without conditions behaves as before, and an upgrade re-sends nothing.
- **In step**: a row sends nothing when it starts if the pair already had the present value of its source, for example after a write in the other direction through a row of the same two fields. Labels and tags are merged, so such a write does not count for them. An empty source never clears the target at that moment, unless the row has an `emptyFallback`. A row that takes over from another row does send an empty value.
- **Conflict policy**: `LAST_WINS` does not compare a mapped field whose condition is not met. The status, priority and assignee / responder are always compared.
- **Refused conditions**: a condition for a direction the mapping does not sync, and one on a mapping that writes the title (subject, summary) or the description in that direction. Using the description as the source is allowed.

### Value Mapping & ID/Label Resolution

Custom fields often use internal numeric IDs in Freshworks (e.g. choice option ID `52000192831`) while Jira uses human-readable labels (e.g. `"Tier 2 Escalation"`).

The engine handles this via [`applyValueMapping`](../src/services/sync/fieldMappers.ts) and [`extractIdAndLabel`](../src/services/sync/fieldMappers.ts):

```typescript
function extractIdAndLabel(str: string): { id?: string; label?: string } {
  if (!str) return {};
  const match = String(str).match(/^(.*?)\s*\(ID:\s*([^\)]+)\)\s*$/i);
  if (match) {
    return { label: match[1].trim(), id: match[2].trim() };
  }
  return {};
}
```

#### Mapping Logic:
- Without IDs, mapping is strictly directional: Jira→Fresh matches only `from` and returns `to`; Fresh→Jira matches only `to` and returns `from`. A value that matches only the opposite side passes through unchanged.
- Jira array values (multi-select, labels, components) are unwrapped per element (`value`, else `name`) and `valueMapping` applies to each element; ADF documents in custom fields become plain text in a Freshworks custom field and HTML otherwise. A mapping with `jiraField: "key"` sends the Jira issue key to Freshworks; Freshworks→Jira never writes `key`.
- If a mapping configuration contains `"Hardware Issue (ID: 52001)"` mapped to `"Hardware"`, [`valueMatches`](../src/services/sync/fieldMappers.ts) matches either the label `"Hardware Issue"` or the ID `"52001"`.
- When syncing **Jira to Freshworks**:
  - If target mapping string contains an ID, the ID is chosen.
  - If the source is matched, target value is returned.
- When syncing **Freshworks to Jira**:
  - The reverse lookup selects the appropriate Jira label.

### Title Templates

`titleTemplates` ([Configuration §3.13](configuration.md#313-title-templates-comment-headers-and-labels--tags)) sets the title of a record the rule creates. The shared create builders in [`ruleMapping.ts`](../src/services/sync/ruleMapping.ts) render it after their "title is required" check (so an empty title is still refused, never created as a bare affix): `buildJiraToFreshCreateInput` with `renderFreshSubjectOnCreate` (`{{summary}}`, `{{jiraKey}}`) and `buildFreshToJiraCreateInput` with `renderJiraSummaryOnCreate` (`{{subject}}`, `{{freshId}}`, at most 255 characters, the subject part shortened), both in [`textTemplate.ts`](../src/services/sync/textTemplate.ts). Rendering is pure and synchronous, so every `createWithRecovery` attempt and the rule preview get the same title and no await comes between the same-site check and the creation intent. The creation snapshot holds the stored (rendered) title, so the next poll of the other side sees no change.

Updates never render a template. When an update of a linked pair copies the title of the side that was created with a template, `jiraToFreshUpdateSubject` and `freshToJiraUpdateSummary` (`ruleMapping.ts`, shared with the preview) remove the affix rendered with the pair's own id: `stripJiraSummary` with `link.freshTicketId`, `stripFreshSubject` with `link.jiraIssueKey` (`stripRenderedTemplate`). The value must start with the rendered prefix and end with the rendered suffix (compared after `trimStart()` / `trimEnd()`, since providers trim titles); the part between them, trimmed, is copied. Anything else, including another record's affix or a title that is only the affix (an empty title is never written), is copied unchanged, and the affix is removed only once. Change detection, snapshots and checksums keep the raw stored titles, and title templates have no mapping signature: changing one re-renders nothing. The strip reads the rule's current template, so after a change or removal the affix of earlier records is no longer removed. See [Project Pitfalls §36](project-pitfalls.md#36-text-templates-and-the-labels--tags-merge).

### Labels ⟷ Tags: Filter and Merge

A field mapping is a labels ⟷ tags mapping when its `jiraField` is `labels` or `fields.labels` and its `freshField` is `tags`, in any direction (`isLabelTagMapping` in [`labelTagMerge.ts`](../src/services/sync/labelTagMerge.ts)). Every such mapping merges, with or without a filter:

- **Filter**: when the rule has a `labelTagFilter`, `mapCustomFieldsJiraToFresh` and `mapCustomFieldsFreshToJira` pass the source list of such a mapping through `filterLabelTags` before its `valueMapping`, so creation, updates and the preview share one filter. Patterns match the whole item, ignoring case, with `*` for any run of characters.
- **Create**: the mapped (filtered, value-mapped) list is written.
- **Update**: the handlers keep their conditions for writing the field (its source changed since the snapshot, `forceFieldSync`, the mapping's signature changed) and add one: the `@labelTagFilter` signature changed. When the field is written, `mergeLabelTags` computes the list. Managed items are `applyValueMapping(filterLabelTags(source))`; the base goes through the same functions. Without a base the result is the target plus the managed items (nothing removed); with one, the managed items added since the base are appended and those removed since are dropped from the target, which otherwise keeps its items and order. The base is the source side's previous snapshot value of the mapping's source field; it is left out (union) without a previous snapshot, on `forceFieldSync`, when the mapping's or the `@labelTagFilter` signature changed, and for Freshworks → Jira also while `labels` is pending from a write the edit screen dropped. The target is the record's current value read before any write of the run: the ticket already read in the run or `getTicket` (Jira → Freshworks), `targetJiraIssue` or `getIssue` (Freshworks → Jira). The field is written only when `sameLabelTagSet` finds the result different from the target (order and repetitions ignored); otherwise it is left out of the update.
- **Baselines**: for a one-way rule or mapping, `recordFreshWrite` / `recordJiraWrite` store the written (merged) list. When the other direction also syncs labels ⟷ tags (`labelTagsSyncedBack`), the target-side baseline instead becomes the previous baseline moved by this run's difference (also when the target already held the result and nothing was written), so the target's own edits made since the last sync still reach the other side, while our items are not copied back. See [Project Pitfalls §36](project-pitfalls.md#36-text-templates-and-the-labels--tags-merge).
- **Signature**: `mappingSignatures` (`linkSnapshots.ts`) adds `@labelTagFilter`, the checksum of the filter, in both directions, but only for a rule with a filter: links saved before the key existed see no change on a rule without one. Because removing the filter removes the key, `jiraConfigChanged` / `freshConfigChanged` also check it by name, so after a removal every pair of the rule goes through the full comparison once (a union write for a labels ⟷ tags mapping, a `SKIPPED` "no field changes" entry for a rule without one).
- Items are compared exactly (case-sensitive); only filter matching ignores case. See [Project Pitfalls §36](project-pitfalls.md#36-text-templates-and-the-labels--tags-merge).

---

## 5. Status Mapping

Status mapping is handled by [`resolveJiraStatusToFresh`](../src/services/sync/statusPriorityMapping.ts) and [`resolveFreshStatusToJira`](../src/services/sync/statusPriorityMapping.ts). The decisions themselves, for statuses and priorities, are in [`statusPriorityRules.ts`](../src/services/sync/statusPriorityRules.ts), which the rule editor's mapping diagram also runs ([Project Pitfalls §55](project-pitfalls.md#55-the-mapping-diagram-asks-the-engines-own-decisions)).

```typescript
export interface StatusMappingItem {
  jiraStatus: string;           // e.g. "In Progress", "Closed"
  freshStatus: number | string; // e.g. 2 (Open), 3 (Pending), 4 (Resolved), 5 (Closed), or a custom code (6 and up)
  direction?: SyncDirection;   // default: BIDIRECTIONAL
  isCreationDefault?: boolean;  // Set as default status only when creating
}
```

### Evaluation Logic:
1. **Creation Default**:
   ```typescript
   if (isCreation) {
     const creationDefault = integration.statusMappings?.find(m => m.isCreationDefault && m.direction !== 'FRESH_TO_JIRA');
     if (creationDefault) return Number(creationDefault.freshStatus);
   }
   ```
2. **Explicit Mapping**: Searches `statusMappings` where `m.jiraStatus.toLowerCase() === jiraStatus.toLowerCase()` and direction permits.
3. **Built-in Heuristic Fallback**:
   - If Jira status contains `'progress'`, `'doing'`, or `'review'` → Freshworks `3` (Pending / In Progress).
   - If Jira status contains `'done'`, `'resolved'`, or `'closed'` → Freshworks `4` (Resolved).
   - Default fallback → Freshworks `2` (Open).

The heuristic applies on a creation, and on an update only when the rule has no status row usable in Jira → Freshworks (`hasStatusRowsFor`: any row whose direction is not `FRESH_TO_JIRA`). With such rows, an update leaves a Jira status without its own row unchanged in Freshworks: no status is written, the other fields still sync, and one `SKIPPED` entry (after the link save, before the summary entry) says `Freshworks status of #<id> left unchanged: Jira status "<name>" of <key> has no Jira → Freshworks row in the status matrix`. There is no list of ignored statuses: a status without a row is simply not synced in that direction. The baseline still takes the new status, so sweeps do not retry or log it again; a row added later for it re-sends it once ([Project Pitfalls §50](project-pitfalls.md#50-with-status-rows-an-update-leaves-a-status-without-its-own-row-alone), [§49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)).

In reverse (Freshworks → Jira), the first row with the ticket's code whose direction is not `JIRA_TO_FRESH` gives the Jira status. Without such a row on a creation (and its post-create resume), or on an update of a rule with no row usable in Freshworks → Jira, the default codes fall back to Jira workflow states and a custom code (6 and up) leaves the Jira status unchanged:
- `2` → `"To Do"`
- `3` → `"In Progress"`
- `4`, `5` → `"Done"`

On an update of a rule that has rows usable in Freshworks → Jira, a code without its own row (Closed `5` with the default rows, for example) leaves the Jira status unchanged: no transition is made, the other fields still sync, and one `SKIPPED` entry (written only for the status rows' decision, so a rule without Freshworks → Jira rows, or a field mapping that gives no Jira status, stays silent) says `Jira status of <key> left unchanged: Freshworks status <code> of ticket #<id> has no Freshworks → Jira row in the status matrix`.

Custom Freshworks statuses are plain codes in `statusMappings`; the rule editor lists them from the connection's `status` ticket field (`freshStatusChoices`, [`src/services/setup/autoMapping.ts`](../src/services/setup/autoMapping.ts)). Freshworks → Jira never derives anything from a status label.

### Jira Transitions:
Jira statuses change only through workflow transitions. [`transitionJiraIssue`](../src/services/sync/jiraTransitions.ts) moves the issue into the mapped status for every Freshworks → Jira status change, the initial status of a created issue (`applyInitialJiraStatus`) and its post-create resume:

1. **Without configuration for the status** (no `jiraTransitionFields` row for it or for an intermediate status of its path, and no `jiraTransitionPaths` row), it calls [`transitionIssueToStatus`](../src/services/jira/jiraClient.ts) as before: the first transition whose destination status (else whose name) matches. When none matches and the issue is not already in the status, it throws `JiraTransitionUnavailableError` (`No Jira transition to status <status> for <key>`). On an update this error does not fail the job (item 3); on a creation it is logged `SKIPPED`.
2. **With configuration**, it reads the issue once (current status and field values) and the transitions with their screens (`expand=transitions.fields` when field rows apply), then:
   - **Several transitions into the status**: drops those with a required screen field (without a default) that would stay empty, unless that drops all; then prefers the one whose screen holds the most configured fields; a tie keeps Jira's order.
   - **Fields** (`shapeTransitionFields`): each row for the destination that is on the chosen transition's screen and empty on the issue is shaped by the screen schema (allowed values matched to `{ id }`, users to `{ accountId }`, textareas to ADF, JSON passed as is, `{{freshId}}` replaced) and sent in the same `POST /transitions`. Rows not on the screen (`skippedFields`) and values the screen does not allow (`unmatchedFields`) are not sent; the update's `UPDATE_ISSUE` log entry names them. The issue is read again after a step only when a later screen has a configured field, or when several transitions into the next status include one with a required field (a step or its post-functions may have filled it).
   - **Paths**: without a direct transition (the transition name counts only on the first lookup), it moves to the furthest intermediate status of the path after the current one that a transition reaches directly (destination name only), and repeats, at most `via.length + 1` transitions. When no step can continue it throws `JiraTransitionUnavailableError` with ` (stopped at "<status>" after N transition(s))` appended.
3. **Partial chains**: an error after at least one step (the unavailable error, a 400, 5xx, network error or 429) carries `jiraTransitionHops` (the statuses reached) on the original error object, so a 429 keeps its response and connection tag ([Project Pitfalls §20](project-pitfalls.md#20-provider-rate-limits-are-per-site-pacing-never-throws)). `freshToJira.ts` then records the reached status as the Jira baseline (`recordJiraWrite` with the readback, which gives the status category; without a readback the category is cleared), so the next Jira → Freshworks poll does not copy the intermediate status (fields the steps made set are copied like any post-function change), and leaves the Freshworks snapshot as it was. On an update it also sets `pendingJiraTransition` (not for the unavailable error, see the end of this item): the next Freshworks → Jira run, before and regardless of the conflict policy and the unchanged-checksum shortcut, transitions into the status the ticket maps to then (a ticket moved meanwhile wins), records it and clears the flag (only clears it when nothing is mapped, when creation recovery preserves the Jira status, or when the Jira issue is no longer in the reached status because someone moved it). The flag holds the status the path was moving to: when the issue was moved and the ticket still maps to that status, a `LAST_WINS` run that is not a manual push leaves the Jira status alone (the later Jira move wins, also over a newer unrelated Freshworks edit); when the ticket's status changed since, that change counts as a Freshworks status change for the conflict policy. When a conflict policy suppresses the other field updates of that run, the finished transition is still logged (`Finished the Jira transition path of <key> …`). While the flag (or `pendingPostCreate`) is set, or the link's `unsyncedStatus` marker holds the Jira status (below), Jira → Freshworks copies the status only when it changed since the reached status (never on `forceFieldSync` or a mapping change alone, also for a status mapped by a field mapping to the Freshworks status or a custom field), and such a change clears `pendingJiraTransition`; a rule that no longer syncs Freshworks → Jira drops the flag on its next Jira → Freshworks run. `SyncEngine.resyncLink` then runs Freshworks → Jira as a scheduled check would (`RESYNC_CHECKS`, nothing forced, the conflict policy applies), so a rule resync finishes the pending status instead of copying it and overwrites no newer Jira edit. A path that stops part way with no further transition sets no flag; it records `unsyncedStatus { side: 'FRESH', status }` (the ticket status the Jira issue could not follow) instead, which gives Resync and a forced run the same protection (see the end of this item). On a creation the saved link keeps `pendingPostCreate`, so the post-create resume continues from the reached status. An unavailable initial transition is logged `SKIPPED` (the creation succeeded, so the run counts as a success): `Initial status transition to "<status>" is not available in the Jira workflow for <key>; status left unchanged` (or `status stopped at "<status>"`), and the snapshot claims the status reached.

   **A pending initial status** (`pendingPostCreate`, JFSHD-217): right after the first link save a creation reads the new issue back and records its status, priority and assignee as the Jira baseline, so a Jira → Freshworks run before the retry sees no change and does not write the workflow's default status over the ticket's. When that read failed, the next run in either direction completes the baseline with what the issue has now instead of copying it (`completeJiraBaseline`). A Jira user's move that a Jira → Freshworks run copies to the ticket before the retry clears `pendingPostCreate`, so the retry does not undo it. A retry that runs first applies the initial status over the move, and so does one after a move that was not copied (no status row, or made before a missing baseline was completed) ([Project Pitfalls §30](project-pitfalls.md#30-jira-transitions-fields-paths-and-partial-chains)).

   **An unavailable transition on an update** (the status block or the `pendingJiraTransition` resume) does not fail the job (JFSHD-214). The other fields are written, the Freshworks baseline advances, and one `SKIPPED` entry, written before the run's summary entry so it is the run headline in Activity logs (and carries the error hint), starts with the error text (`No Jira transition to status <status> for <key>`, plus ` (stopped at …)` for a path) and adds `; the Jira status stays "<current>" (Freshworks ticket #<id> status <code>)`. The entry is written after the link save, so a run that fails later does not log it. A path that stopped part way and has no further transition records the reached status as the Jira baseline (readback for the category) and does not set `pendingJiraTransition`, because a retry cannot help. Any other error after a hop (400, 5xx, network, 429) keeps the behaviour above: the flag is set and the error fails or defers the run.

   **`unsyncedStatus`** (`SyncLinkMetadata`, JFSHD-214) records `{ side: 'JIRA' | 'FRESH', status }`: a status of one side that a run deliberately did not carry to the other (no status row, or no Jira transition). It is set only when the skip comes from a real status change of that side, a resumed path or a full sync without baseline, never from a forced run, a pending field or a status row edit. While that side's baseline status still equals it, the opposite direction treats it like a status held by `pendingJiraTransition`: Jira → Freshworks writes the Jira status only when it really changed since the baseline (`jiraStatusHeld`, never for `forceFieldSync` or a row edit), and Freshworks → Jira moves Jira only on a real change of the ticket's status. Rule Resync and Resync this pair therefore force the other fields but no longer write a status left alone on purpose, whichever side they pick. A run that writes the status or finds the pair in step clears it, and a later real skip replaces it. The Freshworks → Jira hold needs a rule that syncs Jira → Freshworks (a marker of a side the rule no longer syncs from is dropped on the next run of the other direction) and applies only to a Jira status the status rows decide, not to a field mapping into the Jira status. In Jira → Freshworks a `FRESH` marker holds the default status write and any mapping into the Freshworks standard `status`, not a custom-field mirror of the Jira status (the pending flags still hold those). A suppressed run drops a marker whose side's status differs from it. A Freshworks → Jira run whose field sync is suppressed and whose pending resume is skipped records the marker and moves the Freshworks baseline status to the ticket status; a creation or post-create resume whose initial status the workflow refuses records `{ side: 'FRESH', status }`. It is not pending work (`pendingWork`), so the sweep groups do not change.
4. **Echo**: after a successful transition the baseline records the status and its category from the readback only. Fields set by the transition (configured transition fields, or workflow post-functions such as an assignee change) are therefore seen as Jira changes: when mapped Jira → Freshworks they are copied to Freshworks once by the next Jira → Freshworks poll and then stay stable; unmapped ones are invisible to the sync. The new rule settings are not part of the mapping signatures, so changing them re-sends nothing.

See [Configuration §3.5.2–3.5.3](configuration.md#352-jira-transition-fields-jiratransitionfields) and [Project Pitfalls §30](project-pitfalls.md#30-jira-transitions-fields-paths-and-partial-chains).

### Closed custom statuses:
`freshClosedStatuses` lists custom codes that [`isClosedLink`](../src/services/sync/linkSnapshots.ts) counts as closed besides `4` and `5` (only for the linked-record sweep groups and the `CLOSED` link state). They do not trigger resolve/close fields.

### Resolve/Close Fields:
Freshservice can reject a bare `{ status: 4 }` when business rules require, for example, a resolution note. It checks them on every update of a ticket in such a status, not only on the one that closes it. When a Jira → Freshworks update leaves the ticket in `4` or `5` ([`leavesFreshTicketClosed`](../src/services/sync/freshResolveFields.ts): it sets that status, or it writes other fields and no status and the ticket is there now), [`addFreshResolveFields`](../src/services/sync/freshResolveFields.ts) adds the rule's `freshResolveFields` to the same request (`{{jiraKey}}` is replaced by the issue key). A field that already has a value in the ticket, or that the update already sets (for example through a field mapping), is left alone. With `freshBypassMandatoryOnResolve` the request also carries `bypass_mandatory=true`. Updates that reopen the ticket or have nothing to write, custom closed statuses (`freshClosedStatuses`) and ticket creation are unaffected. See [Configuration §3.5.1](configuration.md#351-resolve-and-close-fields-freshresolvefields-freshbypassmandatoryonresolve) and [Project Pitfalls §51](project-pitfalls.md#51-freshservice-checks-its-business-rules-on-every-update-of-a-resolved-or-closed-ticket).

---

## 6. Priority Mapping

Priority mapping is governed by [`resolveJiraPriorityToFresh`](../src/services/sync/statusPriorityMapping.ts) and [`resolveFreshPriorityToJira`](../src/services/sync/statusPriorityMapping.ts).

```typescript
export interface PriorityMappingItem {
  jiraPriority: string;           // "Highest", "High", "Medium", "Low", "Lowest"
  freshPriority: number | string; // 1 (Low), 2 (Medium), 3 (High), 4 (Urgent)
  direction?: SyncDirection;
}
```

### Freshworks Standard Priority IDs:
- `1` = Low
- `2` = Medium
- `3` = High
- `4` = Urgent

### Heuristic Fallbacks (when unmapped):
- **Jira → Freshworks**:
  - `'urgent'`, `'highest'`, `'blocker'` → `4` (Urgent)
  - `'high'`, `'critical'` → `3` (High)
  - `'low'`, `'trivial'` → `1` (Low)
  - Default → `2` (Medium)
- **Freshworks → Jira**:
  - `1` → `'Low'`
  - `3` → `'High'`
  - `4` → `'Highest'`
  - Default → `'Medium'`

---

## 7. User Mapping

User synchronization maps Jira Assignees / Reporters to Freshworks Responders / Requesters using [`UserSyncConfig`](../src/types/index.ts).

### Resolution Pipeline:

```mermaid
flowchart TD
    Start[User to Resolve] --> MapTable{Explicit UserMapping Match?}
    MapTable -- Match Found (by accountId or email) --> DoneUser[Use Assigned Agent / Jira Account]
    MapTable -- No Match --> AutoEmail{autoMapByEmail == true?}
    AutoEmail -- Yes --> Lookup[Query API by Email]
    Lookup -- User Found --> DoneUser
    Lookup -- Not Found --> Fallback[Assign Fallback User ID / Account ID]
    AutoEmail -- No --> Fallback
```

1. **Explicit Mappings Table**:
   Checked first via `userMappings` matching `jiraAccountId` or `jiraEmail` to `freshUserId`.
2. **Auto-Map by Email (`autoMapByEmail: true`)**:
   - Applies only to Jira → Freshworks: looks up a Freshworks agent via `freshClient.findAgentByEmail(jiraUser.emailAddress)`.
   - Freshworks → Jira uses only `userMappings` and `fallbackJiraAccountId`.
   - User fields in field mappings (JFSHD-106) never use a fallback: Jira → Freshworks uses `userMappings`, then the e-mail lookup when `autoMapByEmail` is on; Freshworks → Jira uses `userMappings` (agent id or e-mail) or a value that already is a Jira account id. An unmatched user leaves the field out with a `SKIPPED` log entry ([Value Conversion](#value-conversion)).
   - Jira Cloud often hides `emailAddress` for privacy; the lookup is then skipped and explicit `userMappings` are needed.
3. **Fallback Account**:
   If no match is found, the engine falls back to `fallbackFreshUserId` or `fallbackJiraAccountId`.

**Unassigning is not propagated (by design).** When the source record has no assignee, or the assignee cannot be mapped, the target receives the fallback user if one is configured; otherwise the target's assignee is left unchanged. Clearing the assignee in Jira never clears the Freshworks responder, and vice versa, so a failed lookup can never wipe an existing assignment.

---

## 8. Trigger Filters

Trigger filters determine whether a ticket or issue qualifies for synchronization before any writes occur ([`matchesTriggerFilters`](../src/services/sync/triggerFilters.ts)).

```typescript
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
```

A scope list holds conditions and/or groups. The top-level list of a scope is an implicit AND, and `all` is still combined with the scoped list (`newItems` or `synced`) by AND. A group `{ "match": "ALL" | "ANY", "conditions": [...] }` passes when every child matches (`ALL`) or at least one does (`ANY`). Groups nest at most two levels (group → subgroup → conditions only). Flat filters stored before groups existed evaluate exactly as before. Read filters only through `triggerFilters.ts` (`matchesTriggerFilters`, `extractFilterConditions`, `describeTriggerFilters`); see [Project Pitfalls §11](project-pitfalls.md).

Skip reasons in sync logs and the rule preview render the filter with `describeTriggerFilters`, for example `labels CONTAINS "x" AND (status EQUALS "Open" OR priority IS_EMPTY)`.

### Lifecycle Scopes (All vs. New Items vs. Synced Items):

To mirror enterprise synchronization standards, filters can be scoped to specific phases of the entity lifecycle:

| Scope | Evaluation Context | Description |
| :--- | :--- | :--- |
| **`all`** | Always (`isLinked` = true OR false) | Universal gate. Must match for both initial ticket creation and every subsequent update. |
| **`newItems`** | Only when unlinked (`!isLinked`) | Creation gate. Evaluated ONLY when creating the initial link in `sync_links`. |
| **`synced`** | Only when already linked (`isLinked`) | Update gate. Evaluated for subsequent changes on already synchronized tickets. |

One exception: the run that completes a creation recovered after a lost response (`pendingCreationRecovery` of its own direction) does not apply the filters of its source side (`all` + `synced`), and a Jira → Freshworks run of that kind also skips `filterJiraJql`. The record passed the creation filters when the create was sent, so the second half of that creation runs once even if the record has left the scope meanwhile; the mismatch is logged as a `SKIPPED` entry "... not applied: this run completes the recovered creation ...". A pair in review gets this only through an explicit resume. See [Project Pitfalls §5](project-pitfalls.md#5-creation-snapshots-and-recovery).

#### Real-World Operational Example:
- **Jira side (`ALL items`)**: `labels CONTAINS "freshservice-integration"`
  - Only Jira tasks bearing the `freshservice-integration` tag are ever touched by the engine. Removing the label instantly freezes synchronization, except for the one completion write of a recovered creation that was already sent (see above).
- **Freshworks side (`NEW items`)**: `status CONTAINS "Pending Third-Party"` **AND** `thirdparty_vendor CONTAINS "Acme Vendor"`
  - An agent transitions a ticket to *Pending Third-Party* and sets the vendor. Only then is a Jira issue spawned.
- **Freshworks side (`SYNCED items`)**: `thirdparty_vendor CONTAINS "Acme Vendor"`
  - **Status is deliberately omitted from `synced`**: Once Jira developers take the task into *In Progress* or *Resolved*, ticket updates continue to synchronize smoothly without getting blocked by a stale *Pending Third-Party* requirement.

#### Which side's filters apply

Each handler evaluates only the filters of the side the change comes from: a Freshworks change is checked against `freshFilters`, a Jira change against `jiraFilters`. The engine never adds a label or tag of its own on the other side when it creates a record: labels and tags are copied only by a [labels ⟷ tags field mapping](#labels--tags-filter-and-merge), and only the items the source holds that the rule's `labelTagFilter` lets through (the Bug escalation template's filter keeps its routing items on their own side). A condition in `all` or `synced` therefore blocks updates from the other side for records that were created there: in the example above, a Jira issue created from a Freshworks ticket has no `freshservice-integration` label, so its Jira changes never reach Freshworks until someone adds the label.

To escalate from either system and keep the pair synchronized both ways afterwards, put the qualifying condition only in `newItems` on each side and leave `all` and `synced` empty:

- **Jira `newItems`**: `labels CONTAINS "freshservice-integration"`
- **Freshworks `newItems`**: `tags CONTAINS "escalate"` (add more conditions, such as the group, to require them all)

The condition then only decides whether a record enters synchronization. Once linked, the pair syncs in both directions regardless of where it was created, and removing the tag or label does not stop it.

### Supported Operators:

| Operator | Evaluation Rule |
| :--- | :--- |
| `CONTAINS` | Returns true if any candidate value includes the target string (case-insensitive). Default operator. |
| `EQUALS` | Returns true if any candidate value strictly equals target string (case-insensitive). |
| `NOT_EQUALS` | Returns true if all candidate values differ from target string. |
| `STARTS_WITH` | Returns true if any candidate value starts with target string prefix. |
| `NOT_CONTAINS` | Returns true if no candidate value includes the target string. Passes when the field is empty. |
| `IN` | The value is a comma-separated list. Returns true if any candidate value equals any list item (case-insensitive, exact). Fails when the field is empty. |
| `IS_EMPTY` | Returns true if the field has no value. The value is ignored. `''`, null, missing, `[]` and whitespace-only count as empty. |
| `IS_NOT_EMPTY` | Returns true if the field has a non-empty value. The value is ignored. |

On an empty field only `NOT_EQUALS`, `NOT_CONTAINS` and `IS_EMPTY` pass; `CONTAINS`, `EQUALS`, `STARTS_WITH`, `IN` and `IS_NOT_EMPTY` fail.

### Advanced Value Resolution Features:
- **Case-Insensitive Nested Resolution**: Extracts properties from root object, `fields.*` (Jira), or `custom_fields.*` (Freshworks).
- **Array Resolution**: Automatically unwraps array fields such as Jira `labels`, components, or multi-select dropdowns.
- **Status Cross-Referencing**: When filtering by `status`, the filter engine cross-references `statusMappings`. For example, a filter for `Pending Third-Party` matches a Freshworks ticket whose numeric status is `6` if `statusMappings` associates `6` with `"Pending Third-Party"`.
- **Early Bailout**: When a filter fails, the engine logs a `SKIPPED` log and exits immediately before destination writes or checksum updates (except for the run that completes a recovered creation, see above). The handler has already acquired an in-process lock and may have fetched the source record.

---

## 9. Comment & Note Sync

Comment synchronization maintains conversation continuity while respecting privacy boundaries ([`syncJiraCommentsToFresh`](../src/services/sync/commentSync.ts) and [`syncFreshConversationsToJira`](../src/services/sync/commentSync.ts)). Which side of the public/internal line a comment is on, and which rule options hold it, its images or its files back, is decided in [`contentVisibility.ts`](../src/services/sync/contentVisibility.ts), shared with the attachment pass and the rule editor's data visibility report.

```mermaid
sequenceDiagram
    participant J as Jira Comments
    participant SE as SyncEngine
    participant DB as SQLite (synced_comments)
    participant F as Freshworks Conversations/Notes

    Note over J,F: Jira Comment -> Freshworks Private Note
    J->>SE: getComments(jiraKey)
    SE->>DB: isCommentSynced(linkId, comment.id)
    alt Already Synced or Bot Author or Pairing Token
        SE-->>SE: Skip comment
    else New User Comment
        Note over SE,F: Default header [Jira | User]: (freshNote can customize or omit it)
        SE->>F: addNote(ticketId, optional bold header + comment text, isInternal)
        SE->>DB: recordSyncedComment(linkId, jiraCommentId, noteId, md5Hash)
    end

    Note over J,F: Freshworks Conversation -> Jira Comment
    F->>SE: getConversations(ticketId)
    SE->>DB: isCommentSynced(linkId, null, conv.id)
    alt Already Synced or Bot Agent or Pairing Token
        SE-->>SE: Skip conversation
    else New Freshworks Note
        Note over SE,J: Default header [Freshworks | User]: (jiraComment can customize or omit it)
        SE->>J: addComment(jiraKey, ADF doc: optional bold header + converted body + marker, isPrivate)
        SE->>DB: recordSyncedComment(linkId, jiraCommentId, conv.id, md5Hash)
    end
```

Successful comment and standalone attachment deliveries create `SYNC_COMMENTS` / `SYNC_ATTACHMENTS` audit entries with both linked record IDs and the trigger source, including when ticket fields are unchanged. Already synchronized items do not produce repeated success entries.

With `syncInlineImages` enabled, Jira ADF comment media is matched to an attachment on the source issue by REST attachment ID or an unambiguous filename. The comment text and files are sent in one multipart Freshworks note, preserving its privacy. These files are recorded in the attachment ledger so the standalone attachment pass does not copy them again. Missing or ambiguous media metadata fails delivery for retry rather than selecting an arbitrary file. Private comment media is omitted when `syncOnlyPublicAttachments` is enabled. On Freshservice and Freshdesk the note is then edited once (`PUT /api/v2/conversations/{id}`) so each `[Image: filename]` placeholder of a file attached to that note becomes `<img src="https://<domain>/helpdesk/attachments/<id>">`: Freshworks strips `data:` URIs, and a note cannot reference its own uploads before it exists. That URL is served to signed-in portal users. Filenames are compared after Freshworks renaming (non-word characters become `_`); unmatched or ambiguous names, files that were already synced and so not attached to the note, and a failed edit all keep the text placeholder. Edit propagation reapplies the same replacement from the note's attachments. When an edit adds an image to an already-synced comment, the file is uploaded before that replacement: on both Freshdesk and Freshservice (verified live 2026-11-26) it is appended to the comment's own note with a multipart `PUT /api/v2/conversations/{id}` (`body` and `attachments[]`), so no extra note or marker text appears; marker-only notes created by earlier versions are not removed and a reservation still pending from them is recovered by its marker note. The upload is reserved in `side_effect_intents`, so a retry after a crash finds the stored file instead of uploading it again; that is the one file added to the note since the reservation: when the upload is known to have been applied the filename only disambiguates several, while after an unknown outcome (5xx, timeout, crash before the result was stored) the filename must match. A Freshdesk reservation of unknown outcome that is at least five minutes old is released automatically, and the upload repeated, once a successful re-read of the note (with its attachment list) shows no new file; a new file under another name keeps it pending for an operator. A note deleted before the upload (404) is skipped like any deleted target copy. A Freshdesk upload rejected with HTTP 400, 413 or 422 (for example the attachment size limit) does not fail the comment: the image stays a text placeholder, the text edit is delivered, one `SKIPPED` entry names the comment, file and status, and the upload is tried again only when the comment is edited again. The same holds for an image over the download cap of 25 MiB: nothing is sent, the placeholder stays and one `SKIPPED` entry says so.

The limit on files counts all files of one note, not of the ticket: 40 MB on Freshservice, 25 MB on the tested Freshdesk account (the Freshdesk documentation says 20 MB), refused with HTTP 400 and the error code `invalid_size` (an HTTP 413 above about 100 MB on Freshdesk). When a new Jira comment has inline images and one of them is over the 25 MiB cap, or Freshworks answers 400, 413 or 422 to the note with its files, the note is posted again as text only. The comment is then processed once more in the same run through the edit path above, which appends the images one by one: those that fit are embedded, and each refused image keeps its `[Image: filename]` placeholder with one `SKIPPED` `SYNC_COMMENTS` entry. No attachment ledger row is written for a refused image, so the standalone attachment pass (with `syncAttachments` on) can still copy that file as a private note of its own. After a crash following the text-only note, the note marker recovers the note and the images follow the same way. 401, 403, 429 and 5xx still fail the comment. See [Project Pitfalls §44](project-pitfalls.md#44-attachment-size-limits-count-the-files-of-one-note-an-oversized-file-is-skipped-once).

Comments authored by the configured service account are still skipped; use a different account to test human comment synchronization.

A manual link records the comments and conversations that exist at link time as one-sided `synced_comments` rows: a Jira comment with no Freshworks note id, a Freshworks conversation (replies included) with no Jira comment id, each with the hash the sync compares (`jiraCommentHash`, `freshNoteHash` in [`commentSync.ts`](../src/services/sync/commentSync.ts)). Such a row means "seen, not copied": the item is never copied, and an edit of it is not propagated and logs nothing (on the Freshworks side the stored hash is updated silently). The same applies to a Freshworks row whose Jira comment id was not returned on delivery. Comments added after the link are synced normally.

### Privacy & Note Mapping:
- **Jira Service Desk Internal Comments** (identified by `sd.public.comment` property `internal === true`) map to **Freshservice Private Notes** (`private: true`).
- **Explicitly public Jira Comments** map to **Freshworks Public Notes**. Unknown Jira visibility is treated as private. Public and private flows are controlled independently by `syncComments` and `syncInternalNotes`.
- Freshworks private and unknown-visibility notes are synced only when `syncInternalNotes` is enabled. They become internal Jira comments and carry their inline images like public notes: Jira Service Management shows issue attachments on the portal only when they are part of a public comment, so the images of an internal comment are not exposed.
- By default, Freshworks notes start with an author header such as `<strong>[Jira | John Doe]:</strong><br/>`, and Jira comments start with a bold paragraph such as `[Freshworks | Jane Smith]:`. The direction's template can customize or omit the header (see Header templates below). The Freshworks author of an incoming conversation (a requester's email or reply) is `from_email`. An agent's conversation (`incoming: false`) is named by its `user_id`, resolved through the agent endpoint, then the requester endpoint (Freshdesk: contact; `first_name last_name`, else the email, cached per client): Freshdesk puts the helpdesk mailbox (`support <support@…>`) in `from_email` of every agent conversation, and private notes have none. When the lookup finds no name, the header falls back to `from_email`, then to `Freshworks User`. On Freshservice the lookup needs an account-level admin role on the connection's agent; otherwise both endpoints answer HTTP 403 and the header says `Freshworks User` (Project Pitfalls §36).

### Header templates (`commentHeaderTemplates`):
- `renderCommentHeader` (`commentSync.ts`) renders the rule's `freshNote` (Jira → Freshworks) or `jiraComment` (Freshworks → Jira) template with `renderTemplate` and trims it; an absent template is the default `[Jira | {{author}}]:` / `[Freshworks | {{author}}]:`, so default copies are byte-for-byte those of earlier versions. Values: `{{author}}` as above (Jira display name, else `Jira User`), `{{timestamp}}` from the source comment's `created` / `created_at` as `YYYY-MM-DD HH:mm UTC` (empty when missing or unparseable), `{{jiraKey}}` and `{{freshId}}` of the pair. `false`, or a header that renders empty, writes no header.
- Jira → Freshworks: `<strong>${escapeHtml(header)}</strong><br/>`, the whole rendered string escaped. The header is computed once per comment, outside the media pass, so the `<em>[Image: token]</em>` placeholders of `renderFreshNoteBodyWithMedia` cannot match it. Freshworks → Jira: a paragraph of its own with one `strong` text node, separate from the converted body that `embedInlineMedia` works on.
- The header is never part of `jiraCommentHash` / `freshNoteHash`, and comment identity (rows, markers, reservations) is unchanged. A template change therefore edits no existing copy; a copy gets the current header when its source is edited and re-rendered.
- The bot-author, pairing-marker and visibility checks are `copiesJiraComment` / `copiesFreshConversation`, shared by the comment passes and the rule preview's header row.

### Formatting:
- **Jira -> Freshworks**: the comment's ADF is rendered with `adfToHtml` (bold, italic, code, strike, underline, links, lists, headings, quotes, code blocks, tables). Text and attribute values are HTML-escaped and only `http(s)`, `mailto` and `tel` links are kept. Media nodes render as an `[Image: filename]` label (never an `<img>`); the files themselves travel as note attachments.
- **Freshworks -> Jira**: the HTML body is converted with `htmlToAdf` and posted as an ADF document with an optional bold header paragraph, followed by the converted body and the marker as its own paragraph (unless technical signatures are disabled). Unsafe links are dropped. Note images (public and private) are transferred as Jira attachments and rendered inline: a paragraph holding only the `[Image: filename]` placeholder (surrounding whitespace and line breaks, as the Freshdesk editor produces, are ignored) of an image transferred by that same call is replaced by a `mediaSingle`/`media` node (`type: file`, the attachment's Media Services UUID resolved by `getAttachmentMediaId`, `alt` = filename). The image is still an issue attachment, because Jira requires that. Without a resolvable UUID (Jira Data Center, unexpected redirect) or after a non-transient lookup error the text placeholder stays; a transient lookup error (429, 5xx, network) is retried before the comment is created. User-typed `[Image: ...]` text is never converted, and media ids never come from HTML attributes. Description images follow the separate embedding flow below. Images become `[Image omitted]` when `syncInlineImages` is off, when an image without provider metadata is rejected by the download policy (external host, same-origin attachment path; never downloaded), or when an image is over a size limit (the 25 MiB download cap, read from the provider's `size` before any request when it is known; one `SKIPPED` `SYNC_ATTACHMENTS` entry per image), so one such image cannot block the note or a description; other verified-metadata failures and transient errors still fail for retry. The omitted image is recorded like a policy-rejected one, so a later Jira to Freshworks write puts its original tag back. Notes without an HTML body fall back to `body_text` as plain paragraphs.
- Checksums and pairing/marker detection remain based on plain text.

### Edit propagation:
- A source comment that already has a `synced_comments` row is re-checked on every pass, after the bot-author and pairing/marker filters (our own target copies therefore never count as source edits) and after the `syncComments` / `syncInternalNotes` gating.
- The stored `content_hash` (md5 of the plain text: `adfToText` for Jira comments, the derived body text for Freshworks notes) is compared with the current one. When it differs, the target is re-rendered with the same code as creation (header from the current template, formatting, marker) and overwritten: Freshworks via `PUT /api/v2/conversations/{id}`, Jira via `PUT /rest/api/3/issue/{key}/comment/{id}`. Attachments are not re-sent on edit: a Jira comment edit uploads only images that were not delivered before (see the inline image paragraph above), and public-note images reuse the inline image registry, so uploads are not duplicated. The hash is then updated and a `SYNC_COMMENTS` success is logged.
- Formatting-only edits (same text) are not detected. Local edits made on the target copy are overwritten by the next source edit.
- A deleted source comment is not an edit: its copy stays as it is, unless the rule has `onCommentDelete: MARK_DELETED` ([§20](#deleted-comments-and-notes)). If the target copy is gone (404) the new hash is recorded, a `SKIPPED` entry is logged and nothing is recreated. Rows without the counterpart id (older rows) are skipped with a console warning.
- Visibility changes on edit are not propagated; visibility is decided when the copy is created. The visibility of the copy is stored in `synced_comments.target_private`. If the source is now internal/private but the copy is public or its visibility is unknown (`NULL`, older rows), the edit is not propagated: the new hash is recorded and one `SKIPPED` entry is logged, so internal text never overwrites a possibly public copy. A public source edit still reaches a private copy.

### Unflagged Jira comment visibility (`jiraUnflaggedCommentVisibility`):
`INTERNAL` (default) or `PUBLIC`. It applies only to Jira comments with no `sd.public.comment` property. A comment with a Jira visibility restriction is always internal, and an explicit `sd.public.comment` flag is always honored.

---

## 10. Attachment Sync & Public-Only Filtering

File attachments are transferred as raw buffers between systems ([`syncJiraAttachmentsToFresh`](../src/services/sync/attachmentSync.ts) and [`syncFreshAttachmentsToJira`](../src/services/sync/attachmentSync.ts)).

### Deduplication Table (`synced_attachments`):
Attachment sync tracks: `sync_link_id`, `jira_attachment_id`, `fresh_attachment_id`, `file_name`, `file_size`, and `file_hash`. Deduplication matches Jira/Freshworks attachment IDs or an explicitly supplied content hash within the link. Matching file names and sizes alone do not establish identity.

A file over a size limit (the 25 MiB download cap, or a provider answer of HTTP 413 or HTTP 400 with `invalid_size`) is recorded once as seen: a one-sided row whose `file_hash` is `oversize:jira:<id>` or `oversize:fresh:<id>`, with one `SKIPPED` `SYNC_ATTACHMENTS` entry. Later passes find the row, so they neither try the file nor log it again, and the job does not fail. A Jira description image over a limit is handled the same way and keeps its `[Image: X]` placeholder. A skipped file is not tried again after a limit is raised until its row is deleted ([Project Pitfalls §44](project-pitfalls.md#44-attachment-size-limits-count-the-files-of-one-note-an-oversized-file-is-skipped-once)).

A manual link records the attachments that exist at link time (the Jira issue's, the ticket's and those of every conversation) as one-sided rows by provider id, so they are not copied. These rows have no `file_hash`, so an image of one side's description is not recognised by content and can be transferred once by a later description sync ([Project Pitfalls §2](project-pitfalls.md#2-duplicates-content-coming-back-must-be-recognised)).

In the Freshworks-to-Jira direction, `syncAttachments` copies ordinary files from the ticket
and conversations independently of comment copying. Files from private and unknown-visibility
conversations are copied only when `syncInternalNotes` is enabled (mirroring comment sync) and
withheld otherwise. Files from bot-authored and pairing conversations are always excluded. Exclusion
takes precedence when the same ID appears in the ticket's attachments.

### Public-Only Attachment Filtering (`syncOnlyPublicAttachments: true`):
In Jira Service Desk, attachments may be attached to internal comments. To prevent internal attachments from leaking to Freshworks customers:
1. The engine fetches all Jira comments and filters for internal ones (a restricted comment, or `sd.public.comment.internal == true`; unflagged comments follow `jiraUnflaggedCommentVisibility`).
2. Scans internal comment body content for referenced attachment IDs and filenames, including the URL of an external image. Its `media` and `mediaInline` nodes (a file inside a line of text) are matched to attachments by ID, `alt` filename or media UUID; when the file the `alt` names has another media UUID, the node's own UUID decides, and both files are held back.
3. Excludes any attachment matching these IDs/filenames from being synced to Freshworks.
4. When such a node matches no attachment of the issue (the node of a deleted attachment, for example), excludes every attachment that neither a public comment nor a description embeds (the Jira description, or the field mapped into the ticket description). Each attachment held for this reason gets one `SKIPPED` `SYNC_ATTACHMENTS` entry that names the internal comment, and is copied by a later pass once it is embedded publicly or the node is removed. A file name typed in a public comment does not release it. Media UUIDs are looked up only while a file without a ledger row is not yet held back by its name or by the text of a comment. A lookup that fails with 401, 403, 408, 429, 5xx or a network error fails the pass for a retry. See [Project Pitfalls §4](project-pitfalls.md).

---

## 11. Inline Image Processing

Inline images embedded in rich-text ticket descriptions and notes present a specific sync challenge: Freshworks inline images point to short-lived, authenticated JWT URLs (e.g. `https://eucattachment.freshservice.com/inline/attachment?token=...`). Placing these URLs into Jira results in broken images once the token expires.

The [`InlineImageService`](../src/services/sync/inlineImageService.ts) resolves this:

`syncInlineImages` controls description image transfer in both directions and the transfer of inline images in Freshworks conversations to Jira (private notes only with `syncInternalNotes`, as internal comments). It operates independently of `syncAttachments`, which controls ordinary attachments. Creation and updates honor the inline setting. The corresponding comment flag (`syncComments` / `syncInternalNotes`) is checked before any download or upload. Private-note images are uploaded and embedded in the internal Jira comment.

```mermaid
flowchart TD
    HTML[Freshworks HTML Description / Note] --> Parse[Regex Parse: img tags]
    Parse --> Extract[Extract src URL and optional data-id]
    Extract --> Download[Download Image Buffer via freshClient or axios]
    Download --> Upload[Upload Permanent Attachment to Jira Issue via multipart POST]
    Upload --> Replace["Replace img tag with an [Image: filename] HTML placeholder"]
    Replace --> Out["Clean Output: [Image: inline_dataId_1.png]"]
```

1. **Tag Discovery**: Matches all `<img\b[^>]*>` elements in Freshworks HTML.
2. **Download Pipeline**: Downloads the image binary using `freshClient.downloadAttachment(src)`, with automatic fallback to direct `axios` streaming.
3. **Permanent Attachment**: Uploads the buffer to the linked Jira issue via `jiraClient.addAttachment(jiraKey, filename, buffer)`.
4. **Content Rewriting**:
   - Replaces HTML tag with `<p><em>[Image: filename]</em></p>`.
   - Derives plain comment text from the transformed HTML (images appear as `[Image: inline_52082940555_1.png]`; no wiki markup or tags).
5. **Upload Once**: The inline registry records an `inline:sha:<sha256 of content>` key for the link. When Freshworks metadata identifies the file, both inline and regular delivery use the same attachment ID and upload reservation. A known ID skips the download, including IDs stored in older `inline:id:<id>` rows. The inline hash can recover an image without an ID. It does not merge distinct regular attachments.
6. **Inline media in Jira.** The engine resolves transferred attachments to Media Services UUIDs with `jiraClient.getAttachmentMediaId`. It replaces eligible top-level placeholders in comments and descriptions with ADF `mediaSingle` nodes. Placeholders inside lists or tables stay as text.
7. **Inline media in Freshworks descriptions.** The engine resolves Jira ADF media against issue attachments, uploads or reuses the file on the paired ticket, and embeds the attachment-page URL (`/helpdesk/attachments/<id>`) in the description, on both Freshservice and Freshdesk.

**Rejected description images.** A description image without provider metadata whose URL the download policy rejects (external host such as an email-signature logo, same-origin `/helpdesk/attachments/<id>`, unverified `/api/v2/attachments/<id>`) is never downloaded. On creation, on the `pendingJiraDescription` repair and on updates it becomes `[Image omitted]` text in the Jira description, while allowed images are transferred and embedded as usual, so such an image no longer blocks the issue. The URL is not written to Jira. The link stores a SHA-256 key per omitted image (never the URL) in `metadata.omittedDescriptionImages`; when a Jira description is later compared with or written to Freshworks, `restoreOmittedImages` replaces each placeholder with the original `<img>` tag from the current Freshworks description, with `syncInlineImages` on or off, also when the placeholder inherited bold, underline, strike-through or a link from the image's position. A forced resync therefore writes no description, and a Jira text edit keeps the customer's images. If a placeholder was deleted or lost its italic in Jira, or an image is gone from Freshworks (or its URL changed), nothing is restored and the remaining placeholders reach Freshworks as text. An update whose images were all omitted and whose text Jira already holds writes nothing, so an image URL that differs on every read causes no write per poll. A transferred image next to a rejected one is put back as its original tag too, a forced resync from Jira writes nothing also when the transfer split the transferred image's block, and with `syncInlineImages` off a forced resync from Freshworks leaves both the copy and the placeholder in Jira (see Transferred description images below). Verified in the [rejected description image suite](../src/tests/descriptionRejectedImages.test.ts).

**Untransferred description images.** A Freshworks -> Jira write that does not transfer an image (a recovered creation, a failed or skipped transfer, `syncInlineImages` off) stores each `<img>` in Jira as plain `[Image: <alt or attached>]` text, and a link around the image is lost. Before a Jira description is written to Freshworks, `isLossyImageRendering` (`src/services/jira/adfHelper.ts`) compares it with the current Freshworks description after both went through the same HTML -> ADF -> HTML round trip: when the Freshworks description holds an `<img>` and the two are equal, the Jira description carries no change and is dropped from the update, with `syncInlineImages` on or off. This covers a resume from Jira of a pair in review and a forced resync while neither description changed since that write. The comparison is with the whole current Freshworks description, so any edit on either side makes the Jira description differ: a genuine Jira edit next to such text, or a Freshworks description edit that did not reach Jira (during review, or under `JIRA_WINS`) followed by a Jira-side write, sends the Jira text, and the text then replaces the `<img>` in Freshworks (no positional matching, see [Project Pitfalls §3](project-pitfalls.md#3-image-x-placeholders-are-lossy)). The rule preview uses the same predicate. Verified in the [placeholder echo suite](../src/tests/descriptionPlaceholderEcho.test.ts).

**Transferred description images.** A Freshworks description image transferred to Jira is stored there as a media node named after the Jira copy (`inline_image.sync-<hash>.png`), while the Freshworks `<img>` keeps its own alt. Before a Jira description is written to Freshworks, `freshDescriptionToWrite` (`src/services/sync/descriptionImageSync.ts`, shared with the rule preview) labels such a tag with the filename of its Jira copy, so the tag and the media node compare equal and a forced Resync or resume from Jira with no Jira change writes nothing and uploads nothing, with `syncInlineImages` on or off. The tag is tied to its copy through the attachment registry (the verified Freshworks id of a Jira attachment is the tag's `data-id`, the ticket attachment whose provider URL the tag's `src` carries, or the id in an attachment URL) or, for an image without provider metadata, through `metadata.transferredDescriptionImages` (a SHA-256 key per transferred tag, the Jira filename and the copy's Jira attachment id), which the creation, the `pendingJiraDescription` repair and description updates record next to `omittedDescriptionImages`. A Jira copy that is no longer on the issue, or a key recorded for two different files, ties nothing. Because the transfer gives each image a paragraph of its own, the Freshworks description is also compared as that write leaves it in Jira (`descriptionAsWrittenToJira`, JFSHD-105), so an image next to text in one block, in a list item, a table cell or a blockquote stays quiet too; an image the download policy rejected is compared there as its `[Image omitted]` placeholder (`omittedImagesAsPlaceholders`), so an email signature logo anywhere in the description does not turn that comparison off. Only the Freshworks side is converted, so every Jira change is still written: text, order, blank paragraphs, removed, replaced or added images. Before comparing, `restoreTransferredImages` (JFSHD-105) puts the tag Freshworks holds back in place of the italic `[Image: <copy filename>]` placeholder of each tied copy, wherever Jira holds it (a media node, or text in a list item, table cell, blockquote or heading, or inside a link or other marks), with `syncInlineImages` on or off; a `src` attribute with signature parameters of a verified attachment becomes its attachment page URL (the attributes are read as HTML reads them, so ` src=` inside an alt text is left alone). A genuine Jira edit therefore keeps the customer's image instead of turning it into `[Image: …]` text or a private-note copy, and is written in Jira's layout, so a block the transfer split arrives split. Nothing is restored when two Jira attachments share the copy's filename, the attachment with that filename is not the copy transferred for the tag (a new upload under the copy's name, also once `syncAttachments` sent it to Freshworks and the registry recorded it; an image list recorded before JFSHD-105, without the Jira attachment id, names the copy only through a registry row without a Freshworks id), two different tags tie to one copy, or Jira dropped the media alt. With `syncInlineImages` off, a Freshworks -> Jira update skips a description that Jira already holds with each image as its copy or, for a rejected image, as its `[Image omitted]` placeholder (`jiraHoldsTransferredImages`), so a forced resync from Freshworks does not write `[Image: …]` text over the copies and the placeholders; the Freshworks -> Jira rule preview applies the same skip. When a genuine Freshworks edit is written with images off, each image the attachment registry ties to its Jira copy by a verified Freshworks id (`registryTiedCopy`; for a pair created from Jira, the source image the Jira -> Freshworks transfer embedded in Freshworks) becomes that copy's block placeholder (`tiedImagesAsPlaceholders`), and the description is built with no download or upload, so the copy stays a media node as long as the current Jira description shows it (JFSHD-146); other images are written as `[Image: <alt>]` text. These limits and the other remainders are listed in [Project Pitfalls §3](project-pitfalls.md#3-image-x-placeholders-are-lossy). Verified in the [transferred image resync suite](../src/tests/resyncTransferredImage.test.ts).

For placeholder recovery, Jira candidates must already appear in the current Jira description. On Freshservice, legacy records without a recorded attachment ID can recover a file from a note marked for that specific transfer. The description flows use provider readback for the stored baseline to account for normalized media nodes or rewritten URLs. Use the [description image regression suite](../src/tests/descriptionInlineImages.test.ts) to verify provider rewrites, replay, and duplicate prevention, and the [live media checks](live-testing.md#attachments-and-inline-images) to check a rebuilt sandbox.

---

## 12. Subtask & Task Sync

The engine provides full bidirectional mapping between **Jira Sub-tasks** and **Freshservice Ticket Tasks** ([`handleJiraSubtask`](../src/services/sync/subtaskSync.ts), [`syncJiraSubtasksToFresh`](../src/services/sync/subtaskSync.ts), and [`syncFreshTasksToJira`](../src/services/sync/subtaskSync.ts)).

```mermaid
flowchart LR
    subgraph JiraParent["Jira Issue (Parent)"]
        JSub["Jira Sub-task (e.g. DEMO-105)"]
    end

    subgraph SyncedTasksDB["synced_tasks DB Table"]
        Link["sync_link_id<br/>jira_subtask_key<br/>fresh_task_id<br/>status"]
    end

    subgraph FreshParent["Freshservice Ticket (Parent)"]
        FTask["Ticket Task (e.g. Task #401)"]
    end

    JSub <-->|Bi-directional Sync| Link
    Link <-->|Bi-directional Sync| FTask
```

Tasks exist only in Freshservice. [`FreshClient`](../src/services/freshservice/freshClient.ts) refuses `createTask`, `updateTask` and `getTasks` on a Freshdesk connection before any request, with a `400` (`Freshdesk has no ticket tasks; turn off sub-task sync for this rule`), which the queue classifies as a fatal validation error, so the job fails once with that message instead of a `404` that would flag the pair as missing remotely. A save of an enabled Freshdesk rule with sub-task sync on is refused for the same reason.

### Task Status Translation Table:

| Jira Status Name (Case-Insensitive) | Freshservice Task Status ID | Task Status Meaning |
| :--- | :--- | :--- |
| Contains `'done'`, `'resolved'`, `'closed'` | `3` | **Completed** |
| Contains `'progress'`, `'doing'` | `2` | **In Progress** |
| Any other status (default) | `1` | **Open** |

### Parent-Child Relationship Resolution:
- A polled Jira issue is treated as a subtask only when `fields.issuetype.subtask === true` and `fields.parent.key` is present; the engine reads `fields.parent.key`.
- It queries `getSyncLinkByJiraKey(jiraConnectionId, parentKey)` to find the associated Freshworks ticket ID.
- The task is created directly under that Freshworks ticket (`/api/v2/tickets/{ticketId}/tasks`).
- The relationship is recorded in `synced_tasks` to ensure subsequent updates modify the existing task rather than creating a duplicate.
- Parent sweeps update already linked child titles and statuses, including edits missed by individual child discovery. Sparse Jira child references are hydrated before comparing values.
- Per-side task snapshots distinguish source edits from synchronization echoes. Legacy rows first observe both sides without overwriting either. Fresh-origin titles remain unprefixed; Jira-origin Fresh titles retain `[KEY]`, which is removed when sending a matching prefixed title back to Jira.
- Fresh task status changes use task values **1 → To Do**, **2 → In Progress**, **3 → Done**. Status **4 (Blocked)** has no Jira counterpart: the sub-task keeps its status, the Freshworks baseline is recorded as `4` (so the next poll sees no change), and a later change to 1, 2 or 3 is processed normally. Any other status fails with `Unsupported Freshworks task status`. Ticket `statusMappings` do not apply because ticket status IDs have different meanings, and neither do `jiraTransitionFields` or `jiraTransitionPaths`: a sub-task moves through the first transition whose destination (else name) matches, as before. Initial Jira creation continues to use the workflow's default status, which is recorded to prevent an echo.
- Jira summary and workflow changes are acknowledged independently after successful delivery. Failed updates retain their previous baseline for queue retry; an unavailable Jira workflow transition fails for retry rather than silently marking the task synchronized. Other children are still attempted and failures are aggregated.
- A manually linked pair has no `synced_tasks` rows for its existing children, except children recognised as existing mirrors (seeded by the link), so the first sync would mirror the others. The manual link therefore refuses with `409` and the counts until the operator confirms with `allowSubtaskMirroring: true` ([§17](#17-manual-link-unlink--ignored-records)).


---

## Rule preview (dry-run)

`POST /api/integrations/:id/preview` shows what a rule would do to one Jira issue or Freshworks ticket before it is enabled or changed, and the dashboard exposes it as the Preview button on each rule card. `previewRule` (`src/services/sync/rulePreview.ts`) fetches the record, checks scope, trigger filters and the link, then computes the proposed fields (status, priority, assignee, custom fields, subject, description). Field mapping [conditions](#conditions) apply, and `reasons` names each row not used because of one. For a linked record it also reads the target and marks which fields differ. A status without a status row (when the rule has rows for that direction) gives no status row and the reason `Not written: status (Jira status "<name>" has no Jira → Freshworks row in the status matrix; the Freshworks status stays as it is)`, or `(Freshworks status <code> has no Freshworks → Jira row in the status matrix; the Jira status stays as it is)`.

- **Read-only**: no remote writes, no database writes, no locks, no log entries.
- **Same mapping as the handlers**: it calls the functions in `src/services/sync/ruleMapping.ts`, which `jiraToFresh.ts` and `freshToJira.ts` also use, so the preview cannot drift from the real sync.
- **Not previewed**: comments, attachments, inline images and subtasks (listed in `notPreviewed`). When the rule syncs comments in the record's direction (`syncComments` or `syncInternalNotes`), a `comment header` row shows the header the sync would write on the copy of the newest comment it would copy from the record (`newestCommentHeader` in `commentSync.ts`: the last item of the provider's list after the same bot, pairing and visibility checks as the pass), `(no header)` for `false`; no row when no such comment exists. On `CREATE` the id of the record still to be created stays a literal placeholder (`{{freshId}}` or `{{jiraKey}}`). A failed comment read is reported in `errors`.
- **Text templates and labels ⟷ tags**: `CREATE` shows the title rendered with `titleTemplates` (the shared create builders), `UPDATE` the title without this pair's creation affix (`jiraToFreshUpdateSubject` / `freshToJiraUpdateSummary`). The `tags` (Jira → Freshworks) or `labels` (Freshworks → Jira) row of a labels ⟷ tags mapping shows the result of `mergeLabelTags` against the target the preview reads, without a base, like the rest of this full-sync preview and like a forced sync (Resync, a push): it adds the managed items and removes nothing; `changes` is false when the sets are equal. A poll that writes the field also removes what the source removed since the last sync.
- **Ticket type**: `CREATE` lists the `type` the create sends: none on Freshservice, on Freshdesk the rule's ticket type, else the mapped one. On `UPDATE` of a Freshservice ticket, a mapped type that differs from the ticket's is reported in `errors`, because the sync refuses it and fails the whole update; an equal one (ignoring case) is shown unchanged.
- **Creation recovery is not modelled**: neither the "awaiting ... creation recovery" throw nor the one-time filter bypass of the run that completes a recovered creation, so for a pending pair the preview can report a filter `SKIP` for a run that writes. See [Project Pitfalls §5](project-pitfalls.md#5-creation-snapshots-and-recovery).
- **UPDATE is a full sync**: the proposed values are what a forced sync would send. A normal poll writes only the fields whose source changed since the last sync.
- **Connections that cannot be read**: the preview answers `409` with the fixed `… cannot be read: …` text ([Project Pitfalls §25](project-pitfalls.md#25-one-unreadable-row-never-stops-the-other-rules)).

**Draft preview.** `POST /api/integrations/preview-draft` runs the same `previewRule` on a rule that is not saved: the rule editor's **Preview draft** sends the body its Save would send. The route normalises it with `buildIntegrationRule`, the same function `POST /api/integrations` uses, and builds the clients with `SyncEngine.clientsForConnections` (the cached, paced clients `getClients` returns for a saved rule), but writes nothing: no save, no mapping baselines, no connection-move checks. A draft with the `id` of a saved rule is that rule, so its links (UPDATE), ignored records and creation intents apply and the result carries its `integrationId`; a draft without one gets a random id, so every existing link belongs to another rule (SKIP) and `integrationId` is null. An edited draft sees the rule's records as they are stored now, not as its save would leave them after a connection change. Not modelled: another rule that matches the same new record; the [routing check](#routing-check-one-record-every-rule) shows that ([Project Pitfalls §10](project-pitfalls.md#10-rule-preview-must-not-re-implement-mapping)).

### Bulk preview (many records)

The preview dialog's **Many records** mode runs the same preview on up to 200 records and sums it up (`src/services/sync/bulkPreview.ts`). The server keeps no job state: the dashboard asks for the records once (`POST /api/integrations/preview-bulk/records`) and previews them 5 at a time (`POST /api/integrations/preview-bulk`), one request after another, so **Stop** and a rate limit need nothing to cancel on the server. Both routes are read-only like the single preview and take a saved rule or an unsaved draft.

**Which records.**

- **Linked pairs of this rule**: the rule's pairs from the database, the most recently synced first, with the exact total and no provider request. A draft of a new rule has none.
- **Records matching a query**: a JQL search or a Freshworks filter on the source side. Without a query it is the rule's own scope: the project and issue type, newest first, or the rule's department or company. A Jira total is Jira's estimate. A Freshworks listing without a total is exact when it ended, else unknown. A listing reads at most 10 pages. A Freshdesk query that matches more than 300 tickets can be sampled, although a migration refuses it.

**A row** says what a full sync would do: `CREATE`, `UPDATE`, `NO_CHANGE` (a linked pair whose full sync would leave every value as it is; a number and the same number as text are equal), `SKIP` or `ERROR` (the record could not be previewed; it never ends the batch). It lists only the fields that change, with values cut at 500 characters. It has no `comment header` row, which would cost a comment listing per record.

- **Missing mappings**: source values the rule's status rows, priority rows, user mappings or value mapping do not cover, with what the sync does with each.
- **Conflicts**: a linked pair whose target holds a synced field that differs from its last synced value while the preview still changes something, with the side the [conflict policy](#13-conflict-resolution) keeps.
- **Estimated requests**: the HTTP requests a full sync of the record sends for its fields and link artifacts (`estimateSyncRequests`). The dashboard adds them up and, when the previewed records are only a part of a known total, applies the same rate to all of them. `ERROR` rows have no estimate and are left out. Comments, attachments, inline images, sub-tasks and retries add more.

**Sampling.** The dialog always says which part it previewed, for example `Previewed 50 of 1,240 records: the most recently synced pairs.` It says `the newest records` only for a Jira search without a typed query; for a typed query and for Freshworks the order is the provider's. A rate limit stops the run with the rows so far, and **Continue** asks for the rest. **Export CSV** builds the file in the browser from the rows: one line per changed field, the request counts on the first line of each record, and the coverage sentence on every line.

## Routing check (one record, every rule)

`POST /api/integrations/routing-check` ([API Reference](api-reference.md#post-apiintegrationsrouting-check)) answers which rules would take one Jira issue or Freshworks ticket, and why the others do not. The dashboard opens it with **Check a record** on the Sync rules page and with **Check overlaps** in the rule editor, which adds the unsaved rule. `checkRouting` (`src/services/sync/routingCheck.ts`) is read-only: no lock, new job, log entry or remote write. It maps no fields; that is the [rule preview](#rule-preview-dry-run).

**Which rules.** Every rule whose connection on the record's side is the chosen connection or another connection to the same site ([Project Pitfalls §18](project-pitfalls.md#18-two-connections-to-the-same-site-share-one-record-identity)), enabled or not. Each rule is judged on the record as its own connection returns it, because another account may see other fields or no record at all. A rule that cannot be checked is an `UNKNOWN` row, or `LINKED` when the pair is its own, and never hides the others. A draft stands in for the saved rule with its id.

**Order of checks** for each rule:

1. A Jira sub-task follows the pair of its parent and is never routed on its own; nothing else is checked.
2. Routing. For the rule that owns the record's pair only the direction is checked, because a linked record stays with its rule whatever its project, type or group. For every other rule it is `jiraRoutingMismatch` or `freshRoutingMismatch`, the handlers' decisions, so a rule that does not own the pair is judged as for a new record.
3. Freshservice only, when routing passed for a rule without a workspace: polling lists only the primary workspace, so a ticket of another one fails here ([Project Pitfalls §45](project-pitfalls.md#45-a-freshservice-request-without-workspace_id-covers-only-the-primary-workspace)). A manual sync would still take it. When the workspaces cannot be listed, the step is unknown and the outcome stays what the other checks say.
4. Trigger filters: the synced scope for the rule that owns the pair, the new-record scope for the others. Every condition and group is listed with its result.
5. The JQL filter, only when nothing above failed; otherwise it is reported as not run. A JQL that is not valid fails like one that does not match, because Jira answers `jql/match` alike for both, and the sync skips the record in both cases. The queries of all rules on one connection go together, each once, up to 10 per request.
6. For a rule that does not own the pair, why it would create no counterpart, in the handlers' order: the record is linked; it was unlinked with re-creation suppressed; a same-site connection holds it; its description carries the marker of a creation in the other direction; another rule reserved the creation on this connection; this rule's own creation is unfinished (`CREATING`). A failed or unknown check above still gives `NO_MATCH` or `UNKNOWN`, with this reason beside it: the handlers skip such a record, so an unfinished creation is not completed while the record does not match.

For a pair whose recovered creation is not complete yet (`pendingCreationRecovery` in the record's direction, not in review), the trigger filters and the JQL are reported as not run: the next run completes the creation without them, as the handlers do.

**Rate limits.** A site that is paused or held for its rate limit is not asked: the check answers `409`. An HTTP 429 met by the check pauses the site and parks its waiting jobs, as for a sync request, and stops the later JQL requests; their rules become `UNKNOWN` ([Project Pitfalls §20](project-pitfalls.md#20-provider-rate-limits-are-per-site-pacing-never-throws)).

**Conditions and readiness are separate.** The outcome says what the rule's conditions mean for the record. Whether the rule can run now is told apart: `enabled`, `blockers` (a maintenance window of a connection that holds the rule, connections, operating schedule, rate limit) and `maintenancePaused` (every rule is held: the maintenance pause or a window without a connection, which is then not repeated in `blockers`). For a draft these use the draft's values. Stored links, intents and ignored records are read as they are now, not as a save of the draft would leave them.

**What it does not predict.**

- Which rule wins an overlap. There is no precedence: the job that creates the counterpart first links the record ([Project Pitfalls §42](project-pitfalls.md#42-overlapping-rules-have-no-precedence-the-rule-list-order-is-display-order-only)). The rules are ordered by outcome and name, not by the rule list.
- Whether automatic polling reaches an older record at all. A first activation looks back about five minutes, so an older unlinked record needs a [bulk migration](migration.md).

---

## 13. Conflict Resolution

When simultaneous updates occur on both Jira and Freshworks before a sync cycle completes, or when fields conflict, the engine uses the integration's [`ConflictResolution`](../src/types/index.ts) strategy:

```typescript
export type ConflictResolution = 'LAST_WINS' | 'JIRA_WINS' | 'FRESH_WINS';
```

```mermaid
flowchart TD
    Event[Incoming Update Event] --> Strategy{Conflict Resolution Strategy?}
    
    Strategy -- LAST_WINS --> LW[Compare source and current target timestamps before field writes.]
    
    Strategy -- JIRA_WINS --> JW{Source of Event?}
    JW -- Jira Event --> JW_Proceed[Apply Jira update to Freshworks]
    JW -- Freshworks Event --> JW_Check{Is Manual Trigger?}
    JW_Check -- No --> JW_Drop[Suppress fields: Jira is designated authority]
    JW_Check -- Yes --> JW_Proceed2[Apply Manual override]

    Strategy -- FRESH_WINS --> FW{Source of Event?}
    FW -- Freshworks Event --> FW_Proceed[Apply Freshworks update to Jira]
    FW -- Jira Event --> FW_Check{Is Manual Trigger?}
    FW_Check -- No --> FW_Drop[Suppress fields: Freshworks is designated authority]
    FW_Check -- Yes --> FW_Proceed2[Apply Manual override]
```

### Strategy Behaviors:

1. **`LAST_WINS` (Default)** compares the source update timestamp with the current target timestamp for linked records. A newer target suppresses field writes only if its own fields changed since the stored snapshot (`fieldsChangedSince`; custom-field values only of mappings that can write in the source's direction, [Project Pitfalls §31](project-pitfalls.md#31-one-way-mappings-claim-only-their-own-field-pair)); a newer timestamp caused only by comments, attachments or the engine's own writes does not. Missing or invalid timestamps suppress field writes and produce a diagnostic log. This is an entity-level policy, not a field-level merge. Comments and attachments still synchronize. Source events older than the saved source snapshot cannot overwrite fields. The target is fetched only after the unchanged-checksum short-circuit, so an already-synced linked record costs no extra provider read per sweep.
2. **`JIRA_WINS`** suppresses Freshworks-to-Jira field updates for linked records. Comments and attachments still synchronize within the configured direction.
3. **`FRESH_WINS`** suppresses Jira-to-Freshworks field updates for linked records. Comments and attachments still synchronize within the configured direction.

Manual synchronization bypasses the master/freshness policy and fetches the current source record. Disabled rules and direction restrictions still apply. Linked records use a shared in-process pair lock; a job that meets another run of the pair is postponed by the queue without using an attempt and re-read when it runs again. Run one server process per database.

---

## 14. Code Reference Map

| Component / Subsystem | Primary Implementation | Key Methods & Classes |
| :--- | :--- | :--- |
| **Sync Engine Core** | [`src/services/sync/syncEngine.ts`](../src/services/sync/syncEngine.ts) | [`SyncEngine`](../src/services/sync/syncEngine.ts), [`handleJiraEvent`](../src/services/sync/jiraToFresh.ts), [`handleFreshEvent`](../src/services/sync/freshToJira.ts) |
| **Jira Transitions** | [`src/services/sync/jiraTransitions.ts`](../src/services/sync/jiraTransitions.ts) | [`transitionJiraIssue`](../src/services/sync/jiraTransitions.ts), [`shapeTransitionFields`](../src/services/sync/jiraTransitions.ts), [`ensureJiraStatus`](../src/services/sync/jiraTransitions.ts), [`applyInitialJiraStatus`](../src/services/sync/jiraTransitions.ts), [`JiraTransitionUnavailableError`](../src/services/sync/jiraTransitions.ts), [`jiraTransitionHops`](../src/services/sync/jiraTransitions.ts) |
| **Text Templates** | [`src/services/sync/textTemplate.ts`](../src/services/sync/textTemplate.ts) | [`renderTemplate`](../src/services/sync/textTemplate.ts), [`templatePlaceholders`](../src/services/sync/textTemplate.ts), [`stripRenderedTemplate`](../src/services/sync/textTemplate.ts), [`renderFreshSubjectOnCreate`](../src/services/sync/textTemplate.ts), [`renderJiraSummaryOnCreate`](../src/services/sync/textTemplate.ts) |
| **Labels ⟷ Tags** | [`src/services/sync/labelTagMerge.ts`](../src/services/sync/labelTagMerge.ts) | [`isLabelTagMapping`](../src/services/sync/labelTagMerge.ts), [`filterLabelTags`](../src/services/sync/labelTagMerge.ts), [`mergeLabelTags`](../src/services/sync/labelTagMerge.ts), [`sameLabelTagSet`](../src/services/sync/labelTagMerge.ts) |
| **Field Mapping Conditions** | [`src/services/sync/mappingCondition.ts`](../src/services/sync/mappingCondition.ts), [`src/services/sync/triggerFilterText.ts`](../src/services/sync/triggerFilterText.ts) | [`ruleForRecord`](../src/services/sync/mappingCondition.ts), [`describeTriggerFilters`](../src/services/sync/triggerFilterText.ts) |
| **Freshworks Write Answers** | [`src/services/sync/freshWriteAnswer.ts`](../src/services/sync/freshWriteAnswer.ts) | [`unknownAfterCreation`](../src/services/sync/freshWriteAnswer.ts), [`completeFreshAnswer`](../src/services/sync/freshWriteAnswer.ts), [`sentFreshCodes`](../src/services/sync/freshWriteAnswer.ts): the values of `impact` and `urgency` for the baseline, which Freshservice leaves out of its answer to a write |
| **Resolve/Close Fields** | [`src/services/sync/freshResolveFields.ts`](../src/services/sync/freshResolveFields.ts) | [`leavesFreshTicketClosed`](../src/services/sync/freshResolveFields.ts), [`addFreshResolveFields`](../src/services/sync/freshResolveFields.ts) |
| **Inline Images & Pairing** | [`src/services/sync/inlineImageService.ts`](../src/services/sync/inlineImageService.ts) | [`InlineImageService`](../src/services/sync/inlineImageService.ts), [`processFreshHtmlImagesForJira`](../src/services/sync/inlineImageService.ts), [`isPairingComment`](../src/services/sync/inlineImageService.ts) |
| **Manual Link / Unlink** | [`src/services/sync/manualLinkService.ts`](../src/services/sync/manualLinkService.ts) | [`ManualLinkService`](../src/services/sync/manualLinkService.ts), [`insertManualSyncLink`](../src/db/database.ts), [`unlinkSyncLink`](../src/db/database.ts), [`writeLinkArtifacts`](../src/services/sync/handlerSteps.ts) |
| **Bulk Link** | [`src/services/sync/bulkLink.ts`](../src/services/sync/bulkLink.ts) | [`bulkLinkPairs`](../src/services/sync/bulkLink.ts), [`ManualLinkService`](../src/services/sync/manualLinkService.ts) |
| **Deletions** | [`src/services/sync/remoteDeletion.ts`](../src/services/sync/remoteDeletion.ts) | [`applyDeletionPolicy`](../src/services/sync/remoteDeletion.ts), [`markDeletedComments`](../src/services/sync/commentSync.ts) |
| **Database Persistence** | [`src/db/database.ts`](../src/db/database.ts) | [`AppDatabase`](../src/db/database.ts), [`saveSyncLink`](../src/db/database.ts), [`recordSyncedComment`](../src/db/database.ts) |
| **ADF Conversion** | [`src/services/jira/adfHelper.ts`](../src/services/jira/adfHelper.ts) | [`adfToHtml`](../src/services/jira/adfHelper.ts), [`adfToText`](../src/services/jira/adfHelper.ts), [`textToAdf`](../src/services/jira/adfHelper.ts) |
| **Alert Notifications** | [`src/services/notifications/alertService.ts`](../src/services/notifications/alertService.ts) | [`AlertService`](../src/services/notifications/alertService.ts), [`sendFailureAlert`](../src/services/notifications/alertService.ts) |
| **Type Definitions** | [`src/types/index.ts`](../src/types/index.ts) | [`IntegrationRule`](../src/types/index.ts), [`SyncLink`](../src/types/index.ts), [`FieldMapping`](../src/types/index.ts) |
| **Feature Verification** | [`src/tests/advancedFeaturesVerification.test.ts`](../src/tests/advancedFeaturesVerification.test.ts) | Comprehensive verification suite covering all Phase 2 features |
| **Resilience & Production Tests** | [`src/tests/resilienceVerification.test.ts`](../src/tests/resilienceVerification.test.ts) | Verification suite for ErrorClassifier, /editmeta pre-flight checks, and property-level diffing |

---

## 15. Production Hardening & Error Resilience (Phase 3)

### 15.1 Property-by-Property Snapshot Diffing
Following the reverse-engineered `JiraArtifactsComparator` pattern from commercial sync logs:
- Rather than pushing the entire entity payload on every update, the engine captures `EntityFieldSnapshot` objects at creation and update time in `sync_links.metadata`.
- On each polling update, current fields are diffed against the previous snapshot:
  - If no mapped fields changed, the API update call is completely skipped (saving API calls and preventing echo loops).
  - When changes exist, **only the fields that actually changed** are included in the PATCH/PUT payload to the destination system.
  - Conflict selection remains entity-level; snapshot diffing is not a field-level merge of concurrent edits.

### 15.2 Jira `/editmeta` Pre-flight Screen Validation
- In Jira, attempting to update a custom field that does not belong to the target issue type's edit screen results in an immediate `HTTP 400 Bad Request`: `Field 'customfield_XXXXX' cannot be set. It is not on the appropriate screen, or unknown.`
- [`JiraClient.validateFieldsAgainstEditMeta`](../src/services/jira/jiraClient.ts) queries `GET /rest/api/3/issue/{key}/editmeta` (cached in-memory for 5 minutes).
- Before this check, the mapped values are shaped by the field schema of the same editmeta ([Value Conversion](#value-conversion)).
- Any custom field not present on the issue's edit screen is gracefully dropped with a `SKIPPED` log entry, allowing remaining fields to be attempted. If metadata is unavailable or empty, fields pass through unchanged; pre-flight filtering does not guarantee every update succeeds.

### 15.3 Resilient Error Classification & Smart Backoff
Implemented in [`errorClassifier.ts`](../src/services/queue/errorClassifier.ts):
- **Fatal Errors (Non-retryable)**:
  - `HTTP 400`, `405`, `413`, `422` (Validation) and `HTTP 404` (Entity Deleted).
  - Stops retries immediately, marks job `FAILED`, and sends an instant alert without wasting retry attempts.
- **Authentication (`HTTP 401/403`)**: Classified as fatal by the classifier, but the queue worker treats it as an outage-class error (a rotated or revoked token is system-wide and the polling checkpoint has already moved past the queued record). It is retried like the outage errors below and raises one alert at the first rejection.
- **Rate limit (`HTTP 429`)**: Parses `Retry-After` (numeric or HTTP-date), then Jira's `X-RateLimit-Reset` (ISO 8601); default 60s, capped at 15 minutes. The provider client tags the error with its connection; the worker pauses that connection's site (every connection with the same `connectionSiteKey`; both connections of the integration when the error is untagged), parks the PENDING jobs of integrations using it until the pause ends, and puts the job back without consuming an attempt. Jobs of other connections keep running; a job claimed while one of its connections is paused is postponed the same way.
- **Transient Errors (Retryable with Backoff & Jitter)**:
  - `HTTP 502/503/504` (Gateway timeouts).
  - `HTTP 500` with Atlassian AWS RDS Postgres pool exhaustion (`semaphore`), `CircuitBreaker OPEN`, or Lucene index glitches (`SearchInternalException`); other `HTTP 500` and unclassified errors are also retried.
  - Network disconnection (`ECONNRESET`, `ETIMEDOUT`, `socket hang up`).
  - Retries with exponential backoff plus randomized jitter, capped at 300 seconds; the classifier's per-category delay is only a minimum.
  - Gateway/outage, network and authentication errors get twelve attempts ([`queueWorker.ts`](../src/services/queue/queueWorker.ts)); every other transient error stops at the job's own `maxAttempts` (five for polling, three for manual sync).
- **Record busy (`RecordBusyError`)**: not a provider error. Another run holds the record's lock, or released it while this run read the record ([Layer 3](#layer-3-in-memory-mutex-locks-per-entity-key)). The worker restores the attempt and postpones the job 5 s, doubling per consecutive wait up to 60 s (plus up to 1 s jitter), without an alert or log entry; a job that has waited longer than twice the job watchdog (30 minutes) takes the normal retry path and ends `FAILED` with an alert.
- **HTML Error Page Sanitization**:
  - Automatically extracts `<title>` or `<h1>` from HTML responses during upstream outages, preventing database log bloat.


## 16. Operating Schedule & Reconciliation

`isWithinSchedule()` in [`scheduleHelper.ts`](../src/services/sync/scheduleHelper.ts) evaluates the rule's schedule in its time zone (`scheduleTimezone`, an IANA name; unset, or a stored name the runtime does not know, means UTC). An instant is allowed when its local date is not in `holidayDates`, its local weekday is a working day (`workingDays` when set, otherwise Monday–Friday for `workingOnWeekends: false` and every day for anything else), and its local time is inside the window. Both `workingHoursFrom` and `workingHoursTo` are needed for a time window; start is inclusive, end is exclusive, and overnight windows are supported; equal values (e.g. `09:00`–`09:00`) mean no hour restriction. The day of the instant decides, so an overnight window stops at midnight before a non-working day or holiday and its after-midnight part runs on a working day that follows a non-working one. Polling (`PollingService`), the handlers (`assertWithinSchedule`, sub-task sync), Poll Now and the health report (`isPollingExpected`) all call this one function; the dashboard's schedule preview imports it too. Manual and migration handlers bypass these checks.

Outside the schedule, `nextAvailable` is the first instant after now that `isWithinSchedule()` allows. Allowed time can only begin at a local midnight, at the window start, or at a clock change that sets the clock back into the window (fall back, e.g. a `00:30`–`01:30` window at 01:45 local time reopens when 02:00 becomes 01:00 again), so those candidates are tried day by day (holidays and non-working days skipped) and each is confirmed with the same check; a deferral is therefore always strictly positive and always lands inside the schedule. Daylight saving time follows the wall clock: a candidate in a skipped hour (spring forward) becomes the end of the gap (a `03:30` start on a day the clocks jump from 03:00 to 04:00 opens at 04:00), a window entirely inside the gap does not run that day, and both occurrences of a repeated hour (fall back) count as local time. The search is bounded (seven days per holiday plus four weeks); if it finds nothing (the API limits, at least one working day and at most 366 holidays, keep a valid schedule inside it), the rule is checked again in 24 hours (`No working time found in the operating schedule (checked again in 24 hours)`). For UTC rules the result equals the old UTC evaluation, except that a few next-window times are now exact instead of later (with Monday–Friday and `22:00`–`06:00`, Sunday evening defers to Monday 00:00, which was already allowed, instead of Monday 22:00).

The reason (Poll Now `reason`, the deferred job's `deferral_reason`) names the cause and the next window as `<Weekday> <YYYY-MM-DD> <HH:mm> <zone>` in the rule's zone:

| Cause | Reason |
|---|---|
| Local date in `holidayDates` (checked first) | `Holiday 2026-12-25 (paused until Monday 2026-12-28 08:00 Europe/Kyiv)` |
| Saturday or Sunday with `workingOnWeekends: false` and no `workingDays` | `Weekend execution disabled (paused until Monday 2026-12-07 08:00 UTC)` |
| Day missing from `workingDays` | `Not a working day (Friday) (paused until Sunday 2026-12-13 08:00 Asia/Dubai)` |
| Before / after a same-day window | `Before working hours (paused until …)`, `After working hours (paused until …)` |
| Between the end and the start of an overnight window | `Outside overnight working hours (paused until …)` |

The Queue page shows the schedule as a hold of the waiting job (`SCHEDULE`, with this reason and the next window); see [`GET /api/queue`](api-reference.md#get-apiqueue).

When automatic processing falls outside the window, the handler throws `ScheduleDeferredError`. The queue sets the job back to `PENDING` at `nextAvailable` and restores the consumed attempt. Schedule deferral does not exhaust retries.

`enqueueResync()` is exposed as `POST /api/integrations/:id/resync`. It queues one `RESYNC_LINK` job per existing link in the `RESYNC` queue tier, after manual and discovery work and before linked-record sweeps (links already waiting are not queued twice), and answers when all are queued. It reads and queues the links in pages of 500 and gives the rest of the server a turn after each. A pair unlinked meanwhile gets no job, and neither does one linked after the request. A shutdown lets the request finish, for 60 seconds at most. When the process ends before the last page, or a database error ends the request with `400`, the pages before it stay queued and there is no log entry; request the resync again. The queue worker runs each job through `resyncLink()`, which follows a one-way rule's permitted direction, and otherwise chooses Jira for `JIRA_WINS`, Freshworks for `FRESH_WINS`, or the record with the later valid timestamp for `LAST_WINS`. Equal valid timestamps select Jira for explicit resync; invalid timestamps are skipped. Selected handlers use `MANUAL`, so the schedule/master freshness restrictions are bypassed, while rule enablement, direction, and filters remain effective. A forced run still forces the other fields but never writes a status over one a run left alone on purpose while the marker holds it (`unsyncedStatus`, [Project Pitfalls §50](project-pitfalls.md#50-with-status-rows-an-update-leaves-a-status-without-its-own-row-alone)).

The endpoint result is `{ total, queued, alreadyQueued }`, and a summary audit event (`RESYNC_CHECKS` / `RECONCILE`) records the queued count. Per-link outcomes appear in the per-job audit log runs. Provider errors are not caught in `resyncLink()`; the worker classifies them, so retries, backoff, the per-site 429 pause and the missing-remote marking apply. A link retired after queuing is a no-op. A `RESYNC_LINK` job whose payload carries `direction` (the initial sync of a manual link, [§17](#17-manual-link-unlink--ignored-records)) runs that direction instead of the policy's choice, and does nothing when the rule direction does not allow it. `POST /api/integrations/:id/links/:linkId/resync` queues such a job for one pair in the `MANUAL` tier, with or without `direction`, after the link state gates of [Project Pitfalls §13](project-pitfalls.md) (JFSHD-104). The dashboard's **Resync this pair** (the expanded Synced issues row and the Inbox) sends it without a direction and is hidden where those gates refuse it (JFSHD-146).

Automatic polling re-checks existing links on a timer set per integration (`linkedSweep`): active pairs every fifteen minutes and closed pairs every 24 hours by default. `resyncChecks` sweeps the active pairs every cycle. These automatic jobs use `POLLING` and retain normal policies. The explicit endpoint/dashboard Resync action above remains a separate manual override. See [Scheduled Synchronization](polling.md).



### Mapping application and partial delivery

Links retain separate Jira-to-Freshworks and Freshworks-to-Jira mapping signatures. Source comparisons follow each mapping's actual field path, including nested/custom fields. A field that a row with a [condition](#conditions) can write has the signature of the row that fills it for the record, so a change of that row also sends the value. Updating an integration captures old signatures for legacy links before saving the new configuration; later changes replay affected targets even when source data did not change, except the status, priority and assignee without a field mapping. An edit of the status rows, the priority rows or `userSync` re-sends such a value only when a row or user mapping now maps the recorded value to something else than it was last sent with (`statusMapping`, `priorityMapping`, `assigneeMapping`), in that direction only; a value without a row is never re-sent (no guess, e-mail match or fallback) ([Project Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)). Newly created pairs record signatures immediately. A manual integration resync forces mapped fields through the allowed direction and authority selection while preserving mapping lifecycle controls.

Mapped Freshworks standard fields (including `resolution_notes`) are serialized at the payload top level; explicitly prefixed `custom_fields.<name>` destinations remain custom fields. Numeric field IDs/codes accept numeric strings and formatted `Label (ID: N)` values and are validated before creating a remote record. Jira priority/assignee mappings produce REST objects; status mappings use transitions rather than an issue-field PUT. A mapping owns its destination: a disabled mapping (`syncOnCreate`/`syncOnUpdate` off) of that direction or bidirectional suppresses the implicit fallback write there whatever it reads, and an opposite-direction mapping suppresses it only for its default field pair (`summary`/`title` ↔ `subject`/`title`, `description` ↔ `description`, `status` ↔ `status`, `priority` ↔ `priority`, `assignee` ↔ `responder_id`; `findPreferredFieldMapping` in `fieldMappers.ts`). A property path of the Jira status, priority or assignee (`status.name`, `assignee.accountId`) counts as that field (`jiraTargetField`). A one-way mirror into another field, such as Jira `status` → Freshworks `custom_fields.cf_jira_status`, leaves the default sync of the status in the other direction alone ([Project Pitfalls §31](project-pitfalls.md#31-one-way-mappings-claim-only-their-own-field-pair)). On a linked pair, when that default sync writes the Jira status, the next Jira → Freshworks run that syncs fields copies it into the mirror once (JFSHD-144); the same holds for other one-way mirrors whose source field the other direction wrote without a field mapping, with the exceptions listed in Project Pitfalls §31 (for example new pairs, and no Jira → Freshworks field sync under `FRESH_WINS`).

Jira fields rejected by edit-screen validation remain in `metadata.pendingJiraFields`; the source checksum does not suppress their retry. Accepted unrelated fields are not repeated solely because another field is pending.

A failed image transfer during Freshworks-to-Jira creation records `metadata.pendingJiraDescription` before uploading (an image rejected by the download policy is not a failure; it is omitted, see section 11). Recovery retries only the missing description work, comparing the current Jira description with the expected original creation representation before writing; an observed target edit is preserved and reported as a conflict. Disabling inline images or that description update mapping clears the pending work. This comparison cannot prevent an edit racing between the provider GET and PUT because the current Jira update path has no conditional-write token.

The recovery marker (`syncintent` plus 32 hex characters) that creation appends to the target description exists only until the link is saved. Creation records `metadata.pendingMarkerCleanup`, then removes the marker from the target as its last step; if that write fails, the flag stays and the next run of either handler for the link retries it, without failing the job. Description normalization ignores markers, so the cleanup write changes no checksum or snapshot and is not echoed back, and descriptions sent to the counterpart are always marker-free. An unlinked target that still carries a marker is deferred until its creation intent is resolved. An unresolved intent ends in one of two operator decisions: resolve it with the record that carries its marker, or reject it ([`POST /api/integrations/:id/creation-intents/reject`](api-reference.md#post-apiintegrationsidcreation-intentsreject), refused when the server's marker search finds the marker or cannot complete), after which the next sync creates the record again with the same marker ([Project Pitfalls §28](project-pitfalls.md)). Links created before this behavior keep their marker; there is no backfill.

Successful field writes also advance the opposite provider snapshot for only the fields actually applied. This prevents the next poll from treating our own mirrored values as independent edits and echoing them over a newer user change. Fields dropped by editmeta and unrelated target fields retain their prior state.

## Recovery for comments, attachments and child tasks

Linked-item creates reserve a durable `side_effect_intents` row before POST. Ordinary bridged
comments carry a deterministic source-ID marker, task descriptions carry a scoped effect
marker, and Fresh attachment notes carry that marker in their body. Jira-target attachment
filenames use `<stem>.sync-<24-hex-source-identity><extension>` so a successfully accepted
upload can be found after a lost response. Separate source IDs remain separate deliveries,
even when their human text or filenames are identical.

On retry, an accepted intent supplies its minimal result or a positive remote marker match
recovers the result. The intent is removed after the local synced-item ledger is durable.
Authoritative listing errors are failures, never evidence that an item is absent. Downloads
and other preparatory work happen before reserving an attachment POST.

If a reserved POST has an unknown outcome and no matching item is visible, the job reports
reconciliation required and does not repeat the POST. This also covers a process death
between reservation and submission. If the marker becomes visible, requeue the failed job
to recover it. If an operator can establish that the original request did not create an item,
the specific unresolved reservation can be removed from SQLite before requeueing; removing
an uncertain reservation without that evidence can create a duplicate. Provider-side
idempotency is unavailable, so automatic exactly-once delivery is not promised.

Individual comments, attachments and tasks are attempted independently. Failures are logged
per item and reported after the remaining resource groups run; completed item IDs suppress
replays. Rate-limit and authentication classifications remain available to the queue worker.

---

## 17. Manual Link, Unlink & Ignored Records

Operators can pair an existing Jira issue with an existing Freshworks ticket, and unlink a live pair, without creating, deleting or copying anything ([`ManualLinkService`](../src/services/sync/manualLinkService.ts); API: [`POST /api/integrations/:id/links`](api-reference.md#post-apiintegrationsidlinks), [`POST /api/integrations/:id/links/:linkId/unlink`](api-reference.md#post-apiintegrationsidlinkslinkidunlink); dashboard: **Link existing pair**, **Unlink** and the **Ignored records** view on the Synced issues page; **Unlink** also on the Inbox). After a database restore, [link reconcile](#reconcile-links-after-a-restore) links the pairs it proves the same way.

### Manual link

- **Remote reads first.** Both records, their comments, conversations, attachments and (with sub-task sync) tasks are read before any lock is taken; a read failure answers `502` and writes nothing. Only the database transaction, the linking artifacts and the enqueue run under the record locks (see [Layer 3](#layer-3-in-memory-mutex-locks-per-entity-key)).
- **Read and stored under the same rule.** `ManualLinkService.basis()` is a hash of the rule's two connection ids and the sites they point at. `open()` notes it with the rule's revision before the reads, and `store()` compares both again under the record locks, with no `await` before the transaction. A difference refuses the link with `409` and `busy: true`: the same key or ticket id names another record on another site. This covers the single link, the [bulk link](#bulk-link-from-a-csv) and [link reconcile](#reconcile-links-after-a-restore), which also passes the `basis` taken when its run started, so a pair proven on one site is never stored for another.
- **Plain insert, never a re-bind.** `AppDatabase.insertManualSyncLink()` re-checks, inside its transaction, that neither record is linked in its connection or another connection to the same site (the Jira issue also by issue id), that no job of the pair is `PROCESSING`, and that no creation intent is open for either record or resolved onto either of them from another source. It then uses a plain `INSERT`, never the Jira-side upsert of `saveSyncLink`, so an existing pair is never silently re-bound. Before the transaction, a record linked, or with an open creation intent, through another connection to the same site is refused with `409` naming the holder. A resolved intent of the record under such a connection does not block when that connection's configuration can be read: the link re-homes the record and the transaction deletes that intent. A connection whose configuration cannot be read counts as the same site but may be another one, where its resolved intent stops a second POST once it can be read again: there a resolved intent answers `409` too, also from the transaction whichever holder the earlier check met, and the transaction never deletes that connection's intents ([Project Pitfalls §18](project-pitfalls.md)). The creation marker such a resolved creation of the pair left in its target description does not block either; markers of open or rejected intents and of other records' creations still answer `409`.
- **Baselines from the stored state.** `buildJiraBaseline()` / `buildFreshBaseline()` ([`linkSnapshots.ts`](../src/services/sync/linkSnapshots.ts)), the same builders both handlers use, turn the records as read into snapshots and checksums; the link also gets the mapping signatures of both directions and no pending flags. Each baseline status carries `statusMapping`, what the status rows mapped it to when it was recorded (`of`, `to`; Project Pitfalls §49). With `initialDirection: NONE` the next polls of both directions and the linked-record sweep therefore end at the unchanged-checksum early return and write nothing, whatever the conflict policy.
- **Seen, not copied.** Existing comments, conversations and attachments are recorded as one-sided ledger rows in the same transaction ([§9](#9-comment--note-sync), [§10](#10-attachment-sync--public-only-filtering)). With sub-task sync, children that already mirror each other (a pair linked before and unlinked) are paired again as `synced_tasks` rows with both current states as baselines: a Freshworks task with a `TASK_JIRA_TO_FRESH` marker or the `[KEY] ` title prefix of one of the issue's sub-tasks, or a Jira sub-task whose description carries a `TASK_FRESH_TO_JIRA` marker of one of the ticket's tasks. When sub-task sync would mirror other existing Jira sub-tasks or Freshworks tasks, the request is refused with `409` and their counts until it is repeated with `allowSubtaskMirroring: true`. A Jira sub-task cannot itself be linked.
- **Artifacts.** With `pairingArtifacts` (default on) `writeLinkArtifacts()` writes the ID fields (overwriting a stale value), the remote link, the Jira link field and the pairing comment and note, as the rule configures them ([Layer 4](#layer-4-pairing-comment-signatures)). A field that already holds the value is not written. When a field mapping reads a written field, that side's baseline is advanced (`recordJiraWrite` / `recordFreshWrite`) so the write is not echoed; writes to unmapped fields leave the checksums alone. Failures are returned as warnings and keep the link.
- **Initial direction.** `JIRA_TO_FRESH` or `FRESH_TO_JIRA` first stores the same clean baselines (a lost job leaves a valid `NONE` link), then queues one `RESYNC_LINK` job in the `MANUAL` queue tier with `direction` in its payload. `resyncLink(…, direction)` runs that handler with `MANUAL` and `forceFieldSync` instead of choosing by policy, and does nothing when the rule does not sync that way.
- **Audit.** A `LINK` entry (`triggerSource: MANUAL`) records the options, the seeded counts and the auth kind as `actor`.

### Bulk link from a CSV

For a team that moves from another sync tool and already has the list of pairs (JFSHD-185; [`bulkLink.ts`](../src/services/sync/bulkLink.ts); API: [check](api-reference.md#post-apiintegrationsidlinksbulkcheck) and [link](api-reference.md#post-apiintegrationsidlinksbulk)). The browser reads and checks the file (columns `jira_key` and `fresh_ticket_id`, at most 1,000 rows and 1 MB, repeats and contradictions inside the file) and sends at most 10 pairs per request: first to the check, which stores nothing, then the ready ones to the link. The server keeps no run state.

- **The single link's checks, none of its consents.** `processPair()` runs `readIssue`, `readTicket`, `inspect` and, to link, `store` with `initialDirection: NONE` and `pairingArtifacts: false`. It refuses an ignored record (`refuseIgnored`, checked again under the locks) and never allows sub-task mirroring. Nothing is written to Jira or Freshworks, not even the ID fields the rule configures: the first later sync that processes fields (a field change, or a sweep after an edit of the rule's mappings) writes them. A Freshworks key field that holds another key, for example of the earlier tool, is replaced by a Jira → Freshworks sync; a Jira ticket field that holds another number is kept. The rule may be on or off, and sync may be paused.
- **One pair, one row.** A refusal or an error is the status of that pair only. A pair whose Jira key is already linked is answered from the database without a provider request, so a file can be run again.
- **Requests.** The check reads the issue and the ticket, and their sub-tasks and tasks when the rule mirrors them; the link reads them again with their comments and conversations. A long file uses a noticeable part of the rate limit that the site's other rules share.
- **What ends a request.** A rate limit (with `pausedUntil`), rejected credentials, or a request whose every read pair failed (without it). The pairs that met a rate limit or rejected credentials get no row.
- **Audit.** Each pair writes the `LINK` entry of a single link with `source: CSV`; the admin audit records counts per request.

### Unlink

`AppDatabase.unlinkSyncLink()` runs in one transaction under the pair lock and makes no remote call; both records, the pairing comment and note, the remote link and the ID fields stay. It refuses while a job of the pair is `PROCESSING`, then removes the pair's `PENDING` and `FAILED` jobs (so `POST /api/queue/retry-all` has nothing to replay), its `side_effect_intents`, and the resolved creation intents of both records, as source or as created record (a Jira-to-Freshworks intent keeps the issue's key from before a move): `createWithRecovery` would otherwise return the old counterpart and silently re-pair the records on the next creation. Unresolved intents stay because their remote outcome is unknown. The link's comment, attachment and task rows cascade, and its unfinished work is dropped. An `UNLINK` entry records the counts. `retireSyncLink()` (`DELETE /api/integrations/:id/links/:linkId`, both records gone) is the same cleanup without suppression; the dashboard offers it as **Retire pair** on Inbox rows of pairs in `MISSING_REMOTE`, and the route still reads both records first.

### Ignored records

An unlink with `suppressRediscovery: true` adds both records to `ignored_records` for that rule (a Jira record also by its issue id, so a moved issue stays ignored). Without it, polling re-discovers any record updated within its window (interval plus five minutes) or later and creates a new counterpart. `AppDatabase.isRecordIgnored()` is checked:

- in the no-link create branch of both handlers, after the rule is chosen: the event is `SKIPPED` with a diagnostic, and a log entry is written only for `MANUAL` and `MIGRATION` triggers. Historical migration calls the handlers directly, so it is covered too;
- by the Freshworks poller, which does not queue such tickets. The Jira poller still queues them; the handler skips them;
- by the rule preview (`POST /api/integrations/:id/preview`), which reports such a record as `SKIP` with the same reason instead of `CREATE` ([Project Pitfalls §10](project-pitfalls.md)).

The [same-site check](#connection-scoped-identity) runs next to it in both handlers and the preview; unlike this skip, it is logged for `POLLING` too, and the Freshworks poller does not filter for it.

Linked records are never affected. A manual link of either record removes its rows (a bulk link refuses the pair instead), `DELETE /api/integrations/:id/ignored-records/:recordId` removes one, and deleting the integration removes all. The dashboard lists a rule's rows in the **Ignored records** view of Synced issues: **Allow re-creation** removes one row (that side only; the counterpart's row and other rules' rows stay, and nothing is synced or written remotely), and **Link existing pair** on a row restores the pair through the manual link. The scope is the rule: when the rule's Jira or Freshworks connection changes, saving it deletes that provider's rows, so a record with the same key or id on the new connection is not skipped, and clears the former pair (`counterpart`) of the other provider's rows, which stay ignored but no longer name a record of the old connection.

### Reconcile links after a restore

A restored older database lacks the links made after its snapshot, and enabling a rule would then create a second record for each of those pairs ([Project Pitfalls §15](project-pitfalls.md#15-restoring-an-older-database-snapshot)). Link reconcile (JFSHD-134; [`linkReconciler.ts`](../src/services/migration/linkReconciler.ts), evidence parsing in [`pairingEvidence.ts`](../src/services/sync/pairingEvidence.ts), lifecycle in `MigrationEngine.startReconcile`; API: [`POST /api/integrations/:id/reconcile-links`](api-reference.md#post-apiintegrationsidreconcile-links); dashboard: **Reconcile links after a restore** on the Bulk migration tab) rebuilds them for one disabled rule from what the sync wrote to both remote records. It links only pairs proven on both records and reports everything else per record.

- **Pairing token.** The pairing comment and note ([Layer 4](#layer-4-pairing-comment-signatures)): `Paired with <partner> - <url>` and `[###jira-sync-hub:<ruleId>|<linkId>]`. It counts only in a Jira comment authored by the Jira connection's `serviceAccountId` and in a private Freshworks note authored by the Freshworks connection's `serviceAgentId`, and only when the template matches the whole trimmed text, partner and token from the same match (Jira: the comment's ADF as text; Freshworks: `body_text` with entities decoded, then the HTML `body` as text, the first that matches). Text by anyone else is ignored, so a requester cannot forge a token. A bot text with a comment-copy or side-effect marker (`[###jira-sync-hub:comment|…]`, `[###jira-sync-hub:effect|…]`) is a copied comment or an attachment note, never a token, whatever file name or header it holds. Any other bot text that holds `[###jira-sync-hub:` without matching the template, or that names a record of its own side (a Jira comment naming a Jira key, a Freshworks note naming a ticket), is *unrecognised*: the record needs review. When a connection's bot id is unknown, that side yields no token and the task records one error.
- **Cross-reference fields.** The issue's `jiraCustomFieldForTicketId` holds the ticket id (a positive integer, as a number or numeric text) and the ticket's `freshCustomFieldForIssueKey` holds the issue key, read from `custom_fields` under the key `writeLinkArtifacts` writes, compared case-insensitively ([Configuration §3.10](configuration.md#310-reciprocal-custom-field-keys)). Jira remote links are not used.
- **Negative evidence from the restored database.** A token of a link an operator removed (an admin audit `link.unlink` or `link.retire` row answered 2xx, under any rule; the audit summary holds the `linkId`) is dropped, and the pair it named counts as unlinked before the snapshot; so does a pair named by a successful `UNLINK` log entry of the rule. The Jira key such evidence names matches when it names the issue now, also an older key of a moved issue (resolved with `getIssue` and compared by issue id). A token of another rule makes the record a conflict that names the rule, or, for a rule that is not in this database, says to recreate it with that id (`POST /api/integrations` with `id` and `enabled: false`) and reconcile it.
- **Proof of a pair.** Each counterpart the candidate claims is read with its comments or notes. A candidate that names more than one counterpart that still exists (Freshworks tickets by id, Jira issues by issue id, so an old and a new key of one moved issue count once) is a conflict before any proof, on either side, so a pair's outcome does not depend on which pass reaches it first. All of the one counterpart's own claims must point back to the candidate; a claim of a record that no longer exists (404, or a deleted ticket) is dropped, and a Jira key that differs is resolved with `getIssue` and compared by issue id, so a moved issue counts. Then the pair is proven by a token of this rule with the same link id on both records, or by two fields that name each other. A field-only proof is refused when the pair counts as unlinked before the snapshot, or when another rule could own it: any rule, enabled or not, whose connections are the rule's or [same-site](#connection-scoped-identity) ones, with the same project (the rule's or the issue's current one, case-insensitive) and a compatible issue type (equal, or empty on either side). A rule whose stored configuration cannot be read is not considered.
- **Decision.** A candidate without claims has no evidence; an unrecognised text or another rule's token is a conflict; a candidate that names several counterparts that exist is a conflict (`names several counterparts (…)`), and none of them is linked; claims whose one counterpart is not proven are a conflict (one-sided evidence, or the reason); a proven counterpart is linked. Each record is decided once per task (`J:<issue id>`, `F:<ticket id>`): both records of a linked pair, and the counterparts of a conflicting candidate that name it back, unless they have a conflict of their own (an unrecognised text or another rule's token), which they report on their own. A counterpart that names the candidate but is not proven with it is decided with the candidate and not examined again (one that also names another Jira issue or Freshworks ticket makes the candidate a conflict that says so).
- **Ignored records and intents.** A proven pair whose two records are both [ignored](#ignored-records) for the rule stays unlinked and the suppression stays (`IGNORED`); with one of them ignored it stays unlinked and is reported for review (`ATTENTION`) when the other record may get a counterpart once the rule is enabled, that is when the rule's direction discovers that side as new (Jira issues unless the rule syncs only Freshworks → Jira, Freshworks tickets unless it syncs only Jira → Freshworks); otherwise it is `IGNORED` (`… is suppressed and the rule does not create counterparts for …; left unlinked`). An open creation intent of this rule for either record (no result, not rejected) first gets the proven counterpart as its result, in the shape a creation stores (the ticket for `JIRA_TO_FRESH`, the issue's `{ id, key }` for `FRESH_TO_JIRA`); the link accepts that resolved intent and its transaction deletes it. When the link then fails, that result is removed again (only while the intent still holds it), so the intent stays open and keeps blocking a second creation.
- **The link** is `ManualLinkService.link()` with `initialDirection: NONE`, `pairingArtifacts: false`, `allowSubtaskMirroring: true` and `skipScopeCheck`, which skips only the project and issue-type checks (a pair whose issue moved out of the rule's scope is linked; a Jira sub-task is still refused). As with any [manual link](#manual-link), everything on both records is recorded as seen and nothing is copied; children without a mirror are mirrored when the rule is enabled, and the outcome counts them. Its `LINK` entry adds `reconcileTaskId`, `evidence` and `resolvedIntent`. Any other refusal of the link is a conflict with its message.
- **Candidates.** The window starts at `since` or at the rule's earliest polling checkpoint minus the polling overlap: every pairing artifact is written to both records after the pair was made, so both records of a lost pair were updated after the snapshot. The Jira pass (every rule direction) runs its own key-ordered search of the rule's project and issue type, `updated >= "-<N>m"` with N recomputed from the fixed start before every request and `key > "<last key>"` instead of a page token, until Jira reports the last page (a short page that Jira does not report as the last is followed by the next request), and skips linked issues (by key or issue id, under any rule, or through a same-site connection) and sub-tasks. A record linked through a same-site connection whose configuration cannot be read (it may be another site, [§1](#connection-scoped-identity)) is not skipped but reported as a conflict with the manual link's same-site text, without reading it; both passes do this. The Freshworks pass runs only for rules that sync Freshworks → Jira and examines the tickets discovery would queue: updated in the window (the polling listing, of the rule's Freshservice workspace), unlinked, in the rule's new-item scope and not ignored. A record without evidence is reported only where enabling the rule creates a counterpart for it: a Jira issue only when the rule syncs Jira → Freshworks and the issue is not ignored, every examined Freshworks ticket. A listing that cannot be read to its end (page cap, a repeated key, an error after the retries) ends the task `FAILED` with a fixed reason; the links made so far stay. For the Freshworks listing the reason names the `since` to run again from: the `updated_at` of the last ticket read on Freshdesk, which lists by `updated_at`, and the window start on Freshservice, whose listing is not ordered by update time. A restart fails a running reconcile with its own text (run it again before enabling the rule).
- **Invariants.** The rule must be disabled, and enabling it is refused while its reconcile is `RUNNING`, and after a cancel while it is `CANCELLING` until the read or link in flight has ended (the start's checks and the task row run with no `await` between them, so no save falls in between). Nothing is written to Jira or Freshworks, and an ignored record is never lifted. One task per rule at a time (migration or reconcile). It runs during the maintenance pause and outside the operating schedule; it waits only for a site's rate-limit pause, and an HTTP 429, also inside the link, pauses only its site ([Project Pitfalls §20](project-pitfalls.md)). Reasons are fixed texts with ids and rule names; provider text appears only as the classifier's sanitized reason ([Project Pitfalls §25](project-pitfalls.md)). A rerun is idempotent: linked records are no candidates. The outcomes, counters and log entries are listed in the [API reference](api-reference.md#post-apiintegrationsidreconcile-links).

---

## 18. Rule History and Rollback

Every change of a rule is kept as a numbered revision (JFSHD-127; table [`integration_revisions`](database.md#315-integration_revisions); API: [`GET /api/integrations/:id/revisions`](api-reference.md#get-apiintegrationsidrevisions), [`POST /api/integrations/:id/revisions/:version/rollback`](api-reference.md#post-apiintegrationsidrevisionsversionrollback); dashboard: **History** on a rule row, [Configuration §4.5](configuration.md#45-change-notes-and-rule-history)). See [Project Pitfalls §40](project-pitfalls.md#40-a-rollback-is-an-ordinary-local-save-history-and-audit-never-store-secrets).

### Revisions

- **In the transaction of the write.** `AppDatabase.saveIntegration(rule, revision?)` and `deleteIntegration(id, revision?)` record the revision themselves, so every write path (a save, the enable switch, both imports, a declarative apply, a rollback, a delete) gets one and a failed write leaves none. The snapshot is the rule read back after the write, not the request body, so it holds what the handlers will read: defaults, preserved settings and normalised values included.
- **No change, no revision.** A write whose snapshot equals the latest revision's (`diffRuleSnapshots` in [`ruleRevisions.ts`](../src/services/config/ruleRevisions.ts): top-level settings compared as JSON with sorted keys, `id` and timestamps ignored, a missing value equal to `null`) records nothing, so re-saving an unchanged rule does not fill the history.
- **Declarative apply records `APPLY`.** [`POST /api/integrations/apply`](api-reference.md#post-apiintegrationsapply) saves each rule it creates or updates through the same `saveRule` path as a save, all rules of the file in one transaction, each with an `APPLY` revision (`Applied: <labels>`, or `Applied` for a rule it created). A rule it finds unchanged is not written and gets none ([Project Pitfalls §41](project-pitfalls.md#41-declarative-apply-matches-by-slug-builds-from-the-file-alone-and-saves-all-or-nothing)).
- **Folder and tags are not in a revision.** A rule's folder and rule tags ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)) are stored beside the rule (`integrations.folder_id`, `org_tags`) and are not mapped into the rule object, so no snapshot contains them, setting them records no revision (the organization route does not change `updated_at` either), and the sync never reads them. A change of them is in the admin audit log only (`integration.organize`, `organizationChanged` on `integration.save`, or the `integration.import` / `integration.apply` entry that set them). A declarative apply that changes only a rule's folder or tags records no `APPLY` revision.
- **Kept after a delete.** The table has no foreign key to `integrations`; the deletion adds a `DELETE` revision and the history stays readable. A rule re-created with the same id continues the numbering.
- **Runs name the revision they used.** Each handler stores the rule's latest version on its log run right after it resolves the rule, with no `await` in between (`stampRunRuleVersion`), and the log entries carry it as `ruleVersion` (`rule v<N>` in the Activity logs). A historical migration item runs through the same handlers.

### Rollback

- **An ordinary save of a rule built from the snapshot alone.** The route validates the revision's snapshot with the save's schema, with the rule's current connections, `slug`, `enabled` and id, and builds the rule from it as a new rule would be built (`buildIntegrationRule` without the stored rule, keeping the current `createdAt`), so no setting falls back to the stored value: one the snapshot does not have (a `BASELINE` of a rule saved before the setting existed) is cleared or takes its default. It passes the rule to the same `saveRule` path as `POST /api/integrations`: the connection and creation guards, then the save, which records a `ROLLBACK` revision. The guards and the write run with no `await` in between.
- **Folder and tags stay.** A rollback never changes the rule's folder or rule tags: they are not part of a revision. An external import that replaces a rule keeps them too.
- **Connections, slug and on/off state stay.** Link identity is scoped by connection ([§1](#connection-scoped-identity)), so a restored snapshot never moves a rule with links to other connections, never drops ignored records, and never switches a rule on or off. The config slug is the rule's identity for declarative apply, so a restore never changes it either. A rule built from the snapshot that equals the current rule (connections, slug and `enabled` aside, compared after that normalisation) is refused, and nothing is saved.
- **Mapping signatures replay the change.** Before a save that changes a mapping, `initializeMappingSignatures` gives links that have no mapping signatures yet the signatures of the rule as stored now (never the restored ones). At its next sync in each direction, a pair whose stored signatures differ from the rule's (field mappings per target, `@status`, `@priority`, `@assignee`, `@labelTagFilter`; `jiraConfigChanged` / `freshConfigChanged`) writes the affected targets even when its source did not change (a status, priority or assignee without a field mapping only when a restored row or user mapping maps the value recorded in the pair's baseline to something else than it was last sent with, [Project Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)), exactly as after an edit ([Mapping application and partial delivery](#mapping-application-and-partial-delivery)). The writes record their baselines as usual ([Layer 2](#layer-2-sha-256-state-hashing)), so they are not echoed.
- **Nothing remote is undone.** A rollback writes only the local rule. Records created or updated under the newer configuration, comments and attachments already copied, transitions already made and pairing artifacts stay as they are. Settings without a signature (title and comment header templates, Jira transition fields and paths, comment, attachment and sub-task options, trigger filters, the schedule) apply only to later processing.

---

## 19. Debug Traces

A debug trace is the line-by-line record of one **execution**, kept for a short time so an operator can see why a record was or was not synced without reproducing it. It complements the [Activity logs](ui-design.md#activity-logs) (which hold decisions in a fixed vocabulary, kept for the log retention) and never replaces them. Storage: the separate [trace file](database.md#32-the-trace-file-tracesdb); API: [`GET /api/traces`](api-reference.md#get-apitraces); dashboard: Activity logs → **Debug traces**; retention: [Configuration §2.7](configuration.md#27-debug-trace-retention-trace_retention). See [Project Pitfalls §48](project-pitfalls.md).

### What is one trace

- **A queue job execution** (`kind` `RUN`): one trace per claim, so a job that is deferred, retried and then delivered has one trace per attempt, all with the job id as `run_id`. A historical migration item is one trace per handler call. A resync of one pair is a `RUN` of its job, and so is a [deletion policy](#20-deleted-records-and-comments) job (trigger source `DELETION`).
- **A polling cycle** (`kind` `POLL`): one trace per rule and direction that passed the due and operating-schedule check, empty cycles included (a short trace). A cycle skipped before that point (not due, outside the schedule, a site's rate-limit pause, the maintenance pause or a window) leaves no trace. The one exception is a rule with no readable clients, which writes a short `FAILED` trace with its fixed reason.
- Each execution collects its lines in memory in its own `AsyncLocalStorage` session (`traceContext.ts`), independent of the Activity logs run, and writes once when it ends. Closed sessions drop later writes. A session still open at process exit (the watchdog, the drain timeout, a fatal path) is flushed `INTERRUPTED` by the `exit` hook; the watchdog marks its own job `TIMEOUT` first.

### Outcomes

| Kind | Outcome | Meaning |
|---|---|---|
| `RUN` | `SUCCESS` | The handler finished and changed something, or the run ended normally |
| `RUN` | `NO_CHANGE` | A decision point found nothing to do (checksum no-op, no field changes, suppression) |
| `RUN` | `SKIPPED` | The handler left the record on purpose (scope, filters, ignored, conflict policy) |
| `RUN` | `DEFERRED` | Postponed without using an attempt: schedule, rate limit, connection, busy record ([§46](project-pitfalls.md)); not failed |
| `RUN` | `RETRY` | A transient failure with attempts left; the reason carries the retry arithmetic; failed |
| `RUN` | `FAILED` | Fatal, exhausted or any other error out of the root; failed |
| `RUN` | `TIMEOUT` / `INTERRUPTED` | The job watchdog tripped / the process exited with the execution open; failed |
| `POLL` | `FOUND` / `EMPTY` | The cycle queued records / found nothing |
| `POLL` | `PARTIAL` | The scan stopped at a page, time or rate limit and the checkpoint is partial (shown as catching up) |
| `POLL` | `FAILED` / `ABANDONED` | An error / the rule, its connection or the pause changed during the cycle; failed / not failed |

Handlers set a `NO_CHANGE` or `SKIPPED` hint at their decision points; the root maps the end of the execution (`classifyRunTraceError`): `ScheduleDeferredError`, `RecordBusyError`, a classified `RATE_LIMIT` and the worker's gates give `DEFERRED`.

- **Failed marking.** A trace is `failed` when its outcome is `RETRY`, `FAILED`, `TIMEOUT`, `INTERRUPTED`, or when the execution wrote a `FAILED` Activity log entry. A flush with `failed` and a `run_id` also marks the earlier traces of that run failed (backward only, same transaction), so the attempts that led to a failure keep the longer failed retention. Later traces are never changed.
- **Deferral coalescing.** A `DEFERRED` trace that did nothing (no remote write, no WARN or ERROR line, not failed), whose run's latest trace is such a `DEFERRED` trace with the same reason, updates that row (`repeat_count`, `last_at`) instead of inserting one: a record waiting on a connection gate re-defers every minute and would otherwise fill the file. Only the run's latest trace coalesces; a rate limit met after a write keeps its own trace.
- **Quiet rule.** An execution that ends `NO_CHANGE` or `DEFERRED` with no remote write, no alert sent, no `WARN` or `ERROR` and no failure keeps its `INFO` (and above) lines only; the DEBUG lines are replaced by one marker (`N DEBUG lines omitted`). A remote write is a successful non-GET request noticed by the HTTP layer. A `SKIPPED` execution keeps its DEBUG lines, since the source record it read explains the skip.

### Size budget

Per trace: the first 768 KB are kept, then a ring of the last 256 KB, and `WARN` and `ERROR` lines that fall out of the ring are kept from the middle up to a further 256 KB. A marker line says how many lines were dropped (`dropped_lines`). Per line: data over 64 KB becomes a truncated preview; strings are cut at 8 KB, arrays at 100 items, objects at 200 keys, nesting at 32 levels (ADF). A failed HTTP call repeats its sanitized request body in its `WARN` line, so it survives the cap. Bodies are gzip-compressed (level 1) in the file. The final `Summary: …` line is written at the flush, after the budget and the quiet rule: it is always the last line and is never dropped, and it is not counted against the budget.

### What is traced

Roots and outcome (worker, polling, migration items), the HTTP layer and the handlers' decisions. A decision line says what was decided and why: the value, the rule or the comparison that led to it. Lines a no-op or a deferral must explain are `INFO`, because the [quiet rule](#outcomes) keeps only those; the values and steps behind them are `DEBUG`. The detail lines come from the helper that makes the decision (a sibling of it that returns the detail), never from a second copy of its logic ([Project Pitfalls §48](project-pitfalls.md)).

- **Worker:** job header (id, type, tier, attempt/max, rule, record; a job that an earlier postponement or retry scheduled also names `scheduled by <kind>` with its redacted deferral reason, as the Queue page shows them), each gate that held it, the outcome and the retry arithmetic (attempts, the maximum including the outage bump, the classifier's delay, the backoff), the rate-limit source and parked count, and `linkRecordsReadable`. A busy deferral names the holder: `held by run <runId> (trace <traceId>)` when another run holds the record's lock now, `released by run <runId> (trace <traceId>) after this run read the record` when it released the lock after this run read the record (the run must start over with a fresh read), or `held by another run` / `released by another run after this run read the record` when the holder had no run id or trace (a lock taken outside a run); `data` has `busy` (`held` / `released`), `holderRunId` and `holderTraceId`. The holder is looked up only for this line, never part of the error message. A rate-limit deferral names where its delay came from: `(delay from the retry-after header)`, `(delay from the x-ratelimit-reset header)` or `(no usable retry header, default delay)` (`delaySource` in `data`).
- **Polling cycle:** see [Polling](polling.md#debug-trace-of-a-cycle): trigger, first cycle (written only by the first cycle that runs: none completed, scanned or failed before), window, the JQL or Freshworks parameters, ids per page, discovery drops with their reasons, the enqueue result per id (inserted, coalesced, raised), sweeps and the checkpoint.
- **Handlers, skeleton** (`jiraToFresh.ts`, `freshToJira.ts`): the start with the event meta, a dump of the source record after each read, the link (read or saved summary, or "no link"), the create and update payloads with their results, a `WARN` for every silent `return false`, and local validation errors (`ERROR` with the key and the value) before they throw. Three mirrors add the existing diagnostics to the trace: every Activity log entry as `[sync log] …` (a `FAILED` entry marks the trace failed), every `reportDiagnostic` decision as `[decision] …`, and every swallowed warning (`console.warn('[SyncEngine] …')`, `warnSwallowed`) as `WARN`.
- **Field mapping** (`fieldMappers.ts`, `ruleMapping.ts`): one `DEBUG` line per field mapping, `Field <source> → <target>: <outcome>`, with the source path, the raw value, the steps (each value-mapping entry that matched, by index, `from`, `to` and the side it matched on), the resolved target and the outcome (written, a skip reason such as `other direction`, `create switch off` or `no Freshworks agent`). One `INFO` line per mapping pass (`Mapped fields …: N mappings, M with a value, K skipped`) counts the value-mapping hits and misses. After the pass: the changes of the post-mappers (empty text fields cleared with `''`, dates moved to the start of the day in the rule's zone, the issue-key and ticket-id fields), the title templates and affix stripping (`before` / `after`), and the responder, status and priority (Jira side: status, priority, assignee) that no field mapping owns. When the source or the target field name of a mapping is a credential name (`cf_temporary_password`, as `isSecretKey` decides the sanitizer's key-based redaction), every value of its line (raw, steps, value-mapping entries, the value and the `written "…"` text) is `[redacted]`; an empty value stays visible. A mapping with a [condition](#conditions) in the run's direction also has a `DEBUG` line, `Condition of field mapping #1 customfield_1 → cf_cause: not met` (or `met`), followed by one line per condition node; its field line then ends `skipped: the record does not meet its condition`.
- **Status, priority and user resolution** (`statusPriorityMapping.ts`, `userMapping.ts`): one `DEBUG` line per resolved value ending in `via <how>` (`status mapping #2`, `priority mapping #1`, `creation default (status mapping #1)`, `heuristic ("progress")`, `fallback`, `default switch`, `user mapping #3 by e-mail`, `fallback account …`). When Jira hides a user's e-mail, an `INFO` line says that auto-mapping by e-mail cannot match that user. `normalizeFreshPayload` writes what it changed (before and after).
- **Trigger filters** (`triggerFilters.ts`, `traceTriggerFilters`): the result (`Trigger filters (new|update records): matched|not matched`, always `INFO`), then one line per condition (field, operator, target, the candidate values after display-name resolution, at most 10 in the message and 20 in `data`, the result) and per group (`ALL` / `ANY`, result), and the result of the JQL filter. The condition and group lines are `INFO` when the set did not match (the run is `SKIPPED` and they explain it) and `DEBUG` when it matched, so a linked no-op sweep keeps only the result line. A condition on a credential field shows its target, candidates and value as `[redacted]`. The condition uses the source product's side of the mapping. A password mapped to Jira summary still leaves an unrelated Freshworks subject filter readable. If the trace evaluation ever differed from the decision, a `WARN` says so; the decision is never taken from the trace.
- **No-op and suppression:** the checksum lines with the compared fields (`Checksum unchanged: no field sync needed`, `Checksum changed`, `Checksum unchanged: the fields are compared again` with the reason), the mapping-signature keys that changed since the last sync (`Mapping configuration changed since the last sync`, or `Mapping configuration, or the field rows whose condition is met, changed since the last sync` when the rule has conditions in that direction), the LAST_WINS decision (the first differing field of the newer side, a description by both hashes and the first differing offset with 200 characters around it, or `LAST_WINS: no conflict` with the reason), one `DEBUG` line per field of the change detection (`Change detection: <field> changed`, previous and current value, `why`), the exclusions and additions (`Excluded from the update: <field>` with the reason), and `Field update decision: write […], unchanged […], excluded […]` (`INFO`) whose `data` in both directions is `{ baseline, write, unchanged, excluded: [{ field, reason }], added? }`, so a no-op whose `DEBUG` lines are dropped still says why a changed field was left out. A field the Jira edit screen refuses for the first time is a `WARN` (`Jira edit screen validation dropped fields not on the screen`); it stays pending and is sent again by every later run, which writes `INFO` `Jira edit screen validation still drops fields pending from an earlier run` instead (a `WARN` would keep every `DEBUG` line of every sweep). The change detection, `Checksum changed` and LAST_WINS lines show the values of a field whose name, or the other side of a field mapping naming it (a Jira field id mapped from `cf_temporary_password`), is a credential name as `[redacted]`. A summary, description, subject, priority, assignee or status a mapping fills from such a field is redacted too (names compared without prefixes, property paths and case, `title`/`summary`/`subject` as one field), and the values of such fields read from the source record and the link are redacted by value in every later line of the run, messages, HTTP bodies and the Jira source dump included (`TraceSession.addSecretValues`), and a description difference is cut from both texts sanitized in full (a change inside a signed URL's signature shows only that the texts differ). The `changedFields` of `Checksum changed` compare custom fields as the run's own change detection does: order-free in the Jira → Freshworks handler, by JSON equality (a reordered list is a change) in the Freshworks → Jira one.
- **Jira field shaping and screen metadata** (`jiraFieldShaping.ts`, `jiraClient.ts`): one `DEBUG` line per field (`Jira field <id> (<type>): <value> → <shaped value>`, or `skipped: <reason>`), and the allowed value matched by id, value or name (or only a disabled option), named by the option id and how it matched only: that line does not know its field, so it cannot tell a credential name; the edit and create screen metadata from the cache (age and field count), freshly read, or unreadable (`WARN`: the values are sent without shaping).
- **Jira transitions** (`jiraTransitions.ts`, `jiraClient.transitionIssueToStatus`, `freshToJira.ts`): the available transitions, the candidate rule, the one chosen (by destination status or by name), transitions blocked by required fields, configured transition fields that are not on the transition's screen or whose value it does not allow (`WARN`), the fields sent, a pending path and the decision on it (finish, Freshworks changed, Jira wins, policy, cleared), the resume decision after a create, and why no transition was attempted (`No Jira transition: …`, `… is already in "…": no transition`).
- **Creation recovery and side-effect dedup** (`creationRecovery.ts`, `sideEffectRecovery.ts`): one `INFO` line per branch: a reserved or new or re-used creation intent, a create rejected, failed without a definite answer or answered with an invalid response, a stored result re-used, the marker search (pages, matches) and its result, a recovered record, and an outcome that stays unknown. A recovery that needs an operator is a `WARN`; every failed side effect of a run is a `WARN` with its category.
- **Write baselines** (`linkSnapshots.ts`): after a Freshworks or Jira write, what became the new baseline: the fields and the mirrors kept, and that the checksum was cleared.
- **Resource passes** (`tracePass.ts`, Project Pitfalls §48): a linked sweep walks every comment, attachment and sub-task of every pair, so each pass writes **one `INFO` line** with its counts per reason, most frequent first (`Comments (Jira → Freshworks): 12 already copied, 1 copied, 1 skipped (bot author)`; `none` when the pass saw nothing), and a `DEBUG` line only for an item that was acted on or skipped for a reason worth naming (`INFO` for the few decisions a no-op run must explain). A plain "already copied" item has no line of its own, so a pass over unchanged records stays one line. An item that failed is counted as `failed`, with a line naming the error (`WARN` in the attachment, image and sub-task passes; the comment passes' `FAILED` Activity log entry already marks the trace failed), next to the Activity log entry the handler writes as before.
- **Comments** (`commentSync.ts`): `Comments (Jira → Freshworks)` and `Comments (Freshworks → Jira)`. Reasons: `already copied`, `copied`, `edit propagated`, `images completed`, `images delivered after text`, `delivered text first, images follow`, `images already embedded`, `images placeholder kept` (a comment whose inline images Freshworks refused: counted once per comment, its `DEBUG` line lists each refusal), `seen without a copy` (a manual link's existing comment: its hash is recorded, nothing to edit), `visibility tightened` (the source became internal while its copy is public or of unknown visibility: the edit is not propagated), `target note deleted` / `target comment deleted` (never recreated; the `INFO` line is written once per deletion, as the hash is recorded), `target note edited` (a Freshworks note edited after delivery: recovery does not overwrite it, so images not on it stay out without a `SKIPPED` log), `note visibility differs, images not embedded`, `failed`, and `skipped (<why>)` with `bot author`, `pairing or effect marker`, `visibility: comments off` or `visibility: internal notes off`; the `DEBUG` line gives the facts behind it (the author's account id against the service account, the visibility basis such as the `sd.public.comment` flag or `jiraUnflaggedCommentVisibility`, the setting that is off). The pass line also states whether a service account id (Jira) or service agent id (Freshworks) is configured, and without one adds `no service account id is configured: own copies are recognised only by their markers (the usual cause of a copy-back)`. Per comment, a `DEBUG` line names where the comment header came from (`rule template`, `default template`, or `none (commentHeaderTemplates is false)`) and, for a Freshworks conversation, where its author came from (`author`: `from_email`, `user <id>`, or the fallback with its cause, such as a user lookup the connection may not make, HTTP 403) and why inline images were not embedded (`syncInlineImages is off`, or `internal comment and syncOnlyPublicAttachments is on`).
- **Attachments, description and inline images** (`attachmentSync.ts`, `descriptionImageSync.ts`, `inlineImageService.ts`, `inlineMediaEmbedding.ts`): `Attachments (Jira → Freshworks)` and `Attachments (Freshworks → Jira)` count `already copied`, `copied`, `linked to an existing Jira attachment` (the inline registry holds the same content hash), `failed` (or `failed (download policy rejected the URL)`), and the skips `skipped (referenced by an internal comment)` (`syncOnlyPublicAttachments`; by attachment id or by file name), `skipped (an internal comment embeds an unmatched file)` (the same option; `internal comment media unresolved` counts the unmatched nodes, only in a pass that looks up media UUIDs), `skipped (own upload from Freshworks)` (a reserved delivery's file-name marker), `skipped (private note, syncInternalNotes off)`, `skipped (bot-authored note)`, `skipped (pairing note)`, `skipped (over size limit)` (recorded once as an `oversize:` ledger row, Pitfalls §44) and `skipped (over size limit, in ledger)` (a later pass meeting that row). The ledger keys of the second kind are also listed in the pass line's `data` (`oversizeInLedger`, at most 20), as the pass line is `INFO` and survives a no-op run that drops the `DEBUG` lines. `Images (Jira description → Freshworks)` counts per image `already copied`, `found by marker`, `copied`, `no placeholder in the Freshworks description`, `failed`; `Images (Freshworks → Jira)` (inline images of a description or comment) counts `transferred`, `already in Jira (Freshworks attachment id)`, `already in Jira (same content)` (no Freshworks attachment id to match by, so the image is downloaded and found by its content hash; it is not uploaded again), `shown as its Jira copy`, `placeholder kept (unverified URL | size limit | policy rejection)`, `skipped (no src)`, `failed (download)` and `failed (upload to Jira)`; an image is named by its position, provider attachment id and size, never by its URL. Description decisions are `DEBUG` lines: `Description not written to Freshworks: <reason>` names the predicate that fired (`sameAsFresh`, `sameWithOmitted` or `isLossyImageRendering`, or `sameAsFresh` again once the images with a known Freshworks attachment were embedded), `Description not written to Jira (jiraHoldsTransferredImages): <reason>` names which comparison found Jira already holding the transferred images, and `Description placeholders kept as text` lists the labels no image of the current Jira description stands behind.
- **Sub-tasks and Freshservice tasks** (`subtaskSync.ts`): `Jira sub-tasks → Freshworks tasks` counts `created`, `updated`, `unchanged`, `skipped (pending side-effect marker)` and `failed`; `Freshservice tasks → Jira sub-tasks` counts the same, plus `baseline moved` when Jira already matched and only the stored baseline moved (`updated` means a write to Jira). A rule that does not sync them in that direction writes one `INFO` line instead of a pass (`Jira sub-tasks → Freshworks tasks: not synced, sub-task sync is off in the rule`, or `… of the rule is one-way …`). A single sub-task run (the Jira event of a sub-task) that ends without writing says why at `INFO`, `[decision] SKIPPED: <reason>`, and sets the `SKIPPED` outcome hint: no parent issue, the parent not linked yet, the parent linked under another rule, the rule gone, disabled or one-way, a pending side-effect marker. An update that finds the task already equal sets `NO_CHANGE`.
- **HTTP:** one line before and one after every Jira and Freshworks client call, see [External Integrations](external-integrations.md#6-http-tracing). Attachment downloads log the host only. Each call is also counted for the summary.
- **Phases and summary:** the handlers mark their phases (`Phase: read`, `rule`, `filters`, `baseline`, `mapping`, `write`, `link`, `comments`, `attachments`, `images`, `subtasks`) with a `DEBUG` line that also names the time spent in the previous phase. The last line of every trace that counted or timed anything is `INFO` `Summary: …`: HTTP calls by provider and status class (`429` by itself), remote writes, fields unchanged and skipped (counted at the update decision) and written (counted only once the create or update resolved, so a rejected write reports no written fields; a recovered creation counts none), Activity log entries by action and status, the duration and the time per phase (a repeated phase is summed). Phase markers are `DEBUG`, so a `NO_CHANGE` or `DEFERRED` run that the quiet rule thinned keeps only the phase durations of its summary.

### Reading a trace

Excerpts of real output (level, message, `data` shortened where marked), taken from the offline test scenario (stubbed providers, so the times are small and the create run counts no HTTP calls).

A create from Jira with a value-mapped field (`customfield_100` → `category`, `Hardware` → `HW`). The mapping line names the raw value, the entry that matched (`index` is the position in the rule's list, counted from 1) and the target; the pass line counts the hits:

```
DEBUG  Field customfield_100 → category: written "HW" (value mapping #2)
       {"index":1,"direction":"JIRA_TO_FRESH","source":"customfield_100","raw":"Hardware",
        "steps":[{"step":"value mapping","value":"HW","index":2,"from":"Hardware","to":"HW","matched":"from","returned":"to"}],
        "value":"HW","target":"standard.category","outcome":"written"}
INFO   Mapped fields Jira → Freshworks (create): 1 mappings, 1 with a value, 0 skipped
       {"mappings":1,"withValue":1,"skipped":{},"valueMappingHits":1,"valueMappingMisses":0}
```

A polled Jira issue that the rule's trigger filters refuse (`summary CONTAINS "printer"` and `labels CONTAINS "freshservice-integration"`). The outcome is `SKIPPED`, which keeps the DEBUG lines too; the two condition lines show which condition failed and against which candidates (lower-cased, as the comparison sees them):

```
INFO   Trigger filters (new records): not matched
       {"scope":"new","sets":{"all":2,"newItems":0},"matched":false}
INFO   Condition summary CONTAINS "printer": false (candidates: ["jira subject"])
       {"path":"#1","field":"summary","operator":"CONTAINS","target":"printer","candidates":["jira subject"],"actual":"Jira subject","result":false}
INFO   Condition labels CONTAINS "freshservice-integration": false (candidates: [])
       {"path":"#2","field":"labels","operator":"CONTAINS","target":"freshservice-integration","candidates":[],"result":false}
INFO   [sync log] UPDATE_TICKET SKIPPED: SKIPPED: Jira issue P-1 did not match trigger filters (new): summary CONTAINS "printer" AND labels CONTAINS "freshservice-integration"
```

The last line of an update run (the Jira summary was edited; Freshworks answered through an instrumented client). It shows what the run did without reading its other lines: two HTTP calls, one remote write, one field written and six compared and unchanged (`written` is counted after the write resolved, so it follows the decision's counters):

```
INFO   Field update decision: write [subject], unchanged [description, status, priority, responderId, category, workspace_id], excluded []
INFO   Summary: HTTP 2 (fresh 2xx 2); fields unchanged 6, skipped 0, written 1; remote writes 1; sync logs: UPDATE_TICKET SUCCESS 1; 10 ms (read 1, rule 0, filters 0, baseline 5, mapping 1, write 1, link 1)
       {"durationMs":10,"counters":{"http.fresh.2xx":2,"fields.unchanged":6,"fields.skipped":0,"remoteWrites":1,"fields.written":1,
        "syncLogs.UPDATE_TICKET SUCCESS":1},"phasesMs":{"read":1,"rule":0,"filters":0,"baseline":5,"mapping":1,"write":1,"link":1}}
```

A linked sweep over a pair's comments (Jira → Freshworks). One `INFO` line counts every comment by reason, the bot comment and the marker comment included; the `DEBUG` lines name the skipped ones and are dropped by the quiet rule when the sweep copied nothing, so the `INFO` line alone must say that no service account id means copies are recognised only by their markers:

```
INFO   Comments (Jira → Freshworks): 2 already copied, 2 skipped (bot author), 1 skipped (pairing or effect marker), 1 skipped (visibility: internal notes off)
       {"total":6,"counts":{"already copied":2,"skipped (bot author)":2,"skipped (pairing or effect marker)":1,"skipped (visibility: internal notes off)":1},"serviceAccountId":"configured"}
DEBUG  Jira comment 10002 not copied: bot author (author accountId sa-1 = service account)
       {"reason":"bot author"}
```

### Record context in a downloaded file

A download or export about a record or a run also says what the hub holds **now** about that record, so a record with no trace (never claimed, held by a gate, not due yet, ignored) is explained too. The block is a run of `# context …` comment lines after the rule and connection context and before the first trace:

- **When:** [`GET /api/traces/export`](api-reference.md#get-apitracesexport) with a `record` or `runId` filter (also when no trace matched; a `runId` adds the records of the traces found), and [`GET /api/traces/:id/download`](api-reference.md#get-apitracesiddownload) for the trace's own Jira key, ticket id and run id. An export without either filter, and a trace without a record or run (a polling cycle), has none.
- **Per record** (a Jira key or `#ticket id`; any other text is shown as "nothing to look up"): its links (rule, the pair, state, last synced, pending work (side effects, creation recovery, marker cleanup, Jira fields), a remote record found missing) with the last synced status, status category, priority, assignee and update time of each side; its queue jobs (the record's polling job under every rule and the resync and deletion policy jobs of its links) with type, status, tier, rule, attempts, scheduled time and `scheduled by`, the last deferral and the last error, and for a `PENDING` job a `waits:` line with every hold at once and the time it ends, from the same SQL and explanation as the Queue page's **Waiting for** column ([Project Pitfalls §46](project-pitfalls.md)); ignored-record rows; creation intents (`OPEN` with its marker, `RESOLVED`, `REJECTED`).
- **Per run:** the queue job with that id (none for a migration item, or a job already purged by retention).
- **Per rule** (the rules of the links, jobs, ignored rows, intents and traces, and the rules that could discover the record: those polling the record's Jira project or Freshworks): enabled or disabled, direction, the operating schedule (`open`, or `closed` with the reason and when it opens), the rate-limit pause of its connections, the connection gate (`usable` or its fixed reason), and per direction the polling state (cursor, next run, last scan, last completed, last error). The maintenance pause is stated once at the top, followed by one `maintenance window in effect` line per window in effect, with what it holds, its end and its reason.
- **Read-only:** it reads SQLite and memory only, never a provider, and never claims, retries or changes a job. Every lookup is by record, link, rule or job id on an index. Each list shows at most 20 items and then `… N more <what>`. A rule that cannot be parsed is listed with the fixed reason `its stored configuration cannot be parsed (polling and sync skip it)` and a connection that cannot be read with its fixed reason, never the stored text ([Pitfalls §25](project-pitfalls.md)). If the whole read fails the block is one line, `the record context could not be read`.
- **Not in it:** manual sync jobs (they carry no record key), the payload of a job, link snapshots beyond the five fields above, and any credential. Every string is sanitized like the trace lines.

### What is never recorded

Credentials and tokens (keys such as `authorization`, `cookie`, `password`, `token`, `apiKey`, `secret`, `webhookUrl`), `Authorization` and other request headers, the `baseURL`, URL userinfo, and the signed parameters of a URL in any string (`sig`, `key`, `access_token`, `credential` and the inline-image signature parameters; `Bearer` or `Basic` tokens of 16 or more characters). File contents are never read: buffers become `[binary N bytes]`, streams `[stream]`, multipart bodies `[multipart]`. A decision line shows the value of a field whose name is a credential name (`cf_temporary_password`), or of a Jira field mapped from one, as `[redacted]` (`traceFieldValue`), as the key-based redaction would. The source dump masks entire fields using both the job rule and the link owner, including after a Jira key change. Later lines, including HTTP bodies, also mask registered values after credential and signed URL sanitization and before truncation. For a secret mapped to a title, this includes the complete rendered title. A short PIN mapped to Jira assignee or status is also masked in user resolution and transition messages. See [Project Pitfalls §48](project-pitfalls.md#48-debug-traces-observe-an-execution-they-never-change-it) for the limits of matching by value. Personal data in the records (names, emails, descriptions, comments) and the pairing and creation markers **are** kept, as the trace is meant to show the values; access to the traces needs the management token like every route, and the file is `0600`.

### What is not traced

Rule preview and other API routes (the sessions are never opened there, so `currentTrace()` is empty), connection tests, alert deliveries, and polling cycles skipped by a gate before they start. A skipped polling cycle and a job that is never claimed still leave no trace of their own: the [record context](#record-context-in-a-downloaded-file) of a file filtered by that record is where their gate, schedule and polling state show.

---

## 20. Deleted Records and Comments

What a rule does when a record of a pair, or a comment that was copied, is deleted (JFSHD-114, [Project Pitfalls §56](project-pitfalls.md#56-a-deletion-is-acted-on-once-after-a-second-look)). The settings, `onRemoteDelete` and `onCommentDelete`, are in [Configuration §3.16](configuration.md#316-deleted-records-and-comments). Code: [`remoteDeletion.ts`](../src/services/sync/remoteDeletion.ts) for records, `markDeletedComments` in [`commentSync.ts`](../src/services/sync/commentSync.ts) for comments.

### Marking a pair

A job of a pair that gets a 404 marks the pair as missing a record (`metadata.missingRemote`), with one Activity log entry and one alert. Sweeps then leave the pair out ([Polling](polling.md#linked-record-checks)). The mark is cleared when a job of the pair other than its deletion policy job completes and both records can be read. This happens with every `onRemoteDelete`.

Freshworks still answers for a ticket in the trash, with `deleted: true`. The Freshworks → Jira run of a linked ticket treats that answer as a 404, so the pair is marked and nothing is copied from the trashed ticket. A rule that syncs only Jira → Freshworks has no such run from polling, so a trashed ticket does not mark its pair this way.

### The deletion policy job

With `ADD_INTERNAL_NOTE` or `CLOSE_COUNTERPART`, the 404 also sets the mark's `policy` to `PENDING` and queues one `REMOTE_DELETION` job: `SWEEP` tier, due 15 minutes later, at most one waiting per pair. The time is also kept in the mark (`notBefore`), so a job of the pair that was already queued does not act earlier: it queues itself again for that time. The job takes the pair's lock and reads both records from their own endpoints. A record is gone when that read answers 404, or, for a ticket, `deleted: true`. A 404 of anything else (a file, a sub-resource) therefore never starts an action: the job reads both records, writes nothing and sets `policy` to `FOUND`. The mark itself is cleared as on a rule without a policy, by the next other job of the pair that completes while both records can be read. Until then each linked-record sweep queues this job for the pair, so a deletion that happens later is noticed: it sets `PENDING` again and waits its own 15 minutes.

| What the job finds | What it does | `policy` |
|---|---|---|
| Both records exist | Nothing | `FOUND`; the sweeps keep checking the pair |
| `FOUND` before, and a record is missing now | Nothing yet; queues the job again, due in 15 minutes | `PENDING` |
| The pair needs review, or the issue is gone and the account cannot browse its project (checked before the rows below) | Nothing; one `SKIPPED` entry | stays `PENDING` |
| Both are gone | Nothing; one `SKIPPED` entry | `DONE` |
| One is gone, and the rule does not sync from that side | Nothing; one `SKIPPED` entry | `DONE` |
| One is gone | Applies the policy to the other record | `DONE` |
| The rule is off, or was switched off while the job read the records or wrote the note | Nothing more | stays `PENDING` |
| Another error (401, 403, 5xx, timeout) | Retried like any job; a 429 defers it without an attempt | stays `PENDING` |

- **Direction.** A deletion travels like any other change. A deleted Jira issue acts on the ticket only when the rule syncs Jira → Freshworks, and a deleted ticket acts on the issue only when it syncs Freshworks → Jira.
- **Jira visibility.** Jira also answers 404 for an issue the account may not see. Before the job treats an issue as gone, it checks that the account can still browse the project ([`GET /rest/api/3/mypermissions`](external-integrations.md#jira-api-endpoint-reference)), so a lost project permission closes nothing. When it can, the job reads the issue once more, because the permission may have come back in between. An issue hidden by issue security, or moved to a project the account cannot browse, still counts as deleted.
- **Once per mark.** A `DONE` mark is never acted on again. While the policy is `PENDING`, each linked-record sweep queues the job again (so does a later 404 of the pair). On a rule with both linked-record checks switched off only such a 404 does, for example a push from the deleted record's side. A record that comes back clears the mark; deleting it again is a new deletion, with a new note.
- **Pairs marked earlier.** A pair marked while the rule only marked pairs is left alone until a job meets the 404 again, for example a push of the pair.
- **Taking the policy back.** Saving the rule with `MARK_MISSING` (also by a rollback or an apply) cancels every policy that still waits; these pairs then count as marked earlier, also when a policy is chosen again. Switching the rule off cancels nothing.
- **Gates.** The job obeys the operating schedule, the maintenance pause and windows, rate limits and the connection gate. A `FAILED` job of this type has no Retry in the Inbox; it is listed with its pair.
- **The link stays.** The pair is still listed as missing a record in the Inbox and on Synced issues until an operator unlinks it (or retires it, when both records are gone).

### The internal note

The note is a private note in Freshworks, or an internal comment in Jira. A Jira project without service desk features has no internal comments, so everyone who sees the issue there can read it. The text names only the deleted record and says that this one is no longer synchronized, for example `Jira issue ITSM-4 was deleted, or the sync account can no longer see it. This ticket is no longer synchronized.` or `Freshservice ticket #12 was deleted (it is in the trash). This issue is no longer synchronized.`

The note carries a technical marker, and it is delivered through a `side_effect_intents` reservation ([Recovery](#recovery-for-comments-attachments-and-child-tasks)), so a lost answer does not post it twice. When an attempt got no clear answer and no note is found afterwards, one `SKIPPED` entry says that it may be missing, and the policy goes on without it. A rule without technical signatures writes no marker and needs the bot account of the target configured; without it the job fails.

### Closing the counterpart

- **Ticket of a deleted issue:** moved to `remoteDeleteClose.freshStatus`. When that status is `4` or `5`, the update carries the rule's [fields on resolve / close](configuration.md#351-resolve-and-close-fields-freshresolvefields-freshbypassmandatoryonresolve) and the mandatory-field bypass.
- **Issue of a deleted ticket:** moved to `remoteDeleteClose.jiraStatus` with the rule's transition fields and paths. A transition the workflow does not offer is one `SKIPPED` entry and is not repeated.
- **Already closed:** the record stays as it is. A ticket counts as closed in `4`, `5`, one of the rule's `freshClosedStatuses` or the target status; an issue in a status of the Done category.
- **Note:** with `remoteDeleteClose.addNote` the note is written first, and the record is read again before its status is checked, because the note can reopen it through an automation. One that runs later than that leaves the record open.
- **Baseline:** the status the record then has goes into its baseline, with every other field the close changed (a resolution, an assignee set by the workflow), so its next poll writes nothing to the deleted record. Another edit that could not be delivered meanwhile stays an edit and is sent if the deleted record comes back; the changes of the close are not. When the answer to the close was lost, the retry can no longer tell those other fields from an edit, so the next poll can fail and alert.

### Deleted comments and notes

With `onCommentDelete: MARK_DELETED`, a comment pass lists all comments of the source record. A comment that was copied and is missing from the list is looked up again. If it was really deleted, the text of the copy becomes `[Original comment deleted]`, followed by a technical marker when signatures are on.

- The author header goes with the text. The visibility of the copy does not change, and files and images that were already copied stay.
- Each copy is written once. Deleting a copy never touches the original.
- A copy of a visibility the rule no longer syncs is left alone.
- **Jira.** A comment the sync account may not see is missing from the list and answers 404 exactly like a deleted one, for example after the account lost a role. Only the history of the issue tells them apart: Jira records each deletion there. So the missing comments that answer 404 are marked only when the history holds at least as many deletions as there are such comments, not counting deletions already handled and those from more than ten minutes before the pair's first recorded comment. Otherwise all their copies are left as they are, with one `SKIPPED` entry per comment (none for a row saved before the ledger recorded the side), and the next pass looks again.
- **Freshworks.** The conversations are listed a second time; there is no read of one conversation.
- **The copy is not found, either.** A Jira copy that answers 404 may be hidden, too. While the history shows no deletion that is not handled yet, nothing is settled: one `SKIPPED` entry (none for a row without a recorded side), and the next pass tries again.
- A copy that was marked is not used again: if the comment shows up again after all, it is copied as a new one.
- The ledger records on which side a copied comment was written (`synced_comments.source`). A row saved before that is marked only when the copy carries our technical marker of the deleted comment, so on a rule without technical signatures only comments copied after the upgrade are covered. Without the marker the row is settled as `UNKNOWN` and never acted on. Comments that were deleted before the setting was chosen are marked, too, when the pair is synced next.
- Jira moves the issue's `updated` time when a comment is deleted (checked live on Jira Cloud, 2026-12-29), so the next poll notices it. This was not checked for Freshworks; the linked-record sweep notices a deleted note at the latest.
