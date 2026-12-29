# System Architecture

The Jira ⟷ Freshworks Sync Hub runs scheduled, bidirectional synchronization between Jira and Freshservice/Freshdesk. It is a single Node.js process with an embedded SQLite database, a polling scheduler, a durable execution queue, a management API, and an Alpine.js dashboard.

## Data flow

```mermaid
flowchart LR
    Scheduler[PollingService] -->|Search changed records| Jira[Jira REST API v3]
    Scheduler -->|updated_since listing| Fresh[Freshworks REST API v2]
    Scheduler -->|IDs and explicit integration| Queue[(SQLite queue_jobs)]
    Scheduler --> State[(SQLite polling_state)]
    Manual[Management API manual sync] --> Queue
    Queue --> Worker[QueueWorker]
    Worker --> Engine[SyncEngine]
    Engine --> Jira
    Engine --> Fresh
    Engine --> Links[(Links, snapshots, deduplication)]
    Engine --> Logs[(Audit logs)]
    Worker --> Alerts[AlertService]
    Migration[MigrationEngine] --> Engine
```

Automatic sync makes outbound API calls. There are no inbound webhook receiver routes or webhook token requirements. Notification webhooks remain outbound alert destinations.

Every execution (a queue job run, a historical migration item, a polling cycle that passed its due and schedule check) collects an in-memory debug trace in its own `AsyncLocalStorage` session, independent of the Activity logs run, and writes it once, when it ends, to a separate SQLite file next to the database (`<db base>.traces.db`). Tracing never changes what is synced and never throws into the caller; a trace file that cannot be opened turns tracing off for the process. See [Debug traces](sync-engine.md#19-debug-traces).

## Connections

Jira sites and Freshworks accounts are named **connections** stored in the `connections` table (credentials encrypted when `SETTINGS_ENCRYPTION_KEY` is set). Each integration rule references one Jira and one Freshworks connection; an integration without both is skipped by polling and sync. Every handler, poller and migration run derives its clients and bot identities from the integration's connections, and a record is identified by connection plus key, so two Jira sites (or Freshservice and Freshdesk) can sync side by side without link, lock or creation-intent collisions. Linking stays 1:1 per site: a record linked or being created through one connection counts as linked for every other connection to the same site. See [Sync Engine](sync-engine.md#connection-scoped-identity).

## Runtime modules

| Module | Responsibility |
|---|---|
| [`server.ts`](../src/server.ts) | Authenticated Fastify API, static dashboard, service startup and shutdown |
| [`src/web`](../src/web) | Dashboard browser code: typed TypeScript bundled by esbuild into `public/assets` (`dashboard.js` served only with a session; `theme.js` and `login.js` public). `app.ts` composes the Alpine object from parts in `src/web/parts` |
| [`pollingService.ts`](../src/services/polling/pollingService.ts) | Non-overlapping discovery passes, per-direction checkpoints, pagination, linked-record sweeps, cooldowns |
| [`queueWorker.ts`](../src/services/queue/queueWorker.ts) | `POLL_SYNC`, `MANUAL_SYNC` and `RESYNC_LINK` dispatch in `QUEUE_CONCURRENCY` slots, fair claims across rules, classified retries, schedule and busy-record postponement, shutdown drain |
| [`syncEngine.ts`](../src/services/sync/syncEngine.ts) | `SyncEngine` facade: provider clients cached per connection (`getClients(integrationId)`), in-memory locks, resource dispatch, manual resync |
| [`jiraToFresh.ts`](../src/services/sync/jiraToFresh.ts), [`freshToJira.ts`](../src/services/sync/freshToJira.ts) | Event handlers: integration selection, scope, conflict policies, create and update of the paired record |
| [`fieldMappers.ts`](../src/services/sync/fieldMappers.ts), [`statusPriorityMapping.ts`](../src/services/sync/statusPriorityMapping.ts), [`statusPriorityRules.ts`](../src/services/sync/statusPriorityRules.ts) (the status and priority decisions, also run by the dashboard), [`userMapping.ts`](../src/services/sync/userMapping.ts), [`triggerFilters.ts`](../src/services/sync/triggerFilters.ts) | Field transformations, status/priority/user resolution, trigger filters |
| [`commentSync.ts`](../src/services/sync/commentSync.ts), [`attachmentSync.ts`](../src/services/sync/attachmentSync.ts), [`subtaskSync.ts`](../src/services/sync/subtaskSync.ts) | Comments, files and tasks delivered after the record itself |
| [`database.ts`](../src/db/database.ts) | Synchronous SQLite WAL storage and schema evolution |
| [`maintenance.ts`](../src/db/maintenance.ts), [`maintenanceWindowService.ts`](../src/services/maintenance/maintenanceWindowService.ts) | The one maintenance gate (the manual pause and the planned windows, read from SQLite and the clock) used by polling, the queue worker, migrations, health and the API; planning, changing and ending windows |
| [`src/services/trace/`](../src/services/trace) | Debug traces: `traceContext.ts` (the per-execution session, roots `runTraced` / `ensureTraced`, size budget, exit flush), `traceSanitize.ts` (redaction and caps), `httpTrace.ts` (`installClientInterceptors`), `tracePass.ts` (the one-line tally of a comment, attachment, image or sub-task pass), `traceExport.ts` (the downloadable text file) and `traceRecordContext.ts` (the read-only record context of a download) |
| [`traceStore.ts`](../src/db/traceStore.ts) | The separate trace file `<db base>.traces.db`: write once per execution, list, purge by age and size, status. Never part of the main database or its backups |
| [`backup.ts`](../src/db/backup.ts) | Scheduled online SQLite backups (`db.backup()`), rotation, and encryption-gated downloads |
| [`api.ts`](../src/routes/api.ts) | Connections, settings, backups, observability, integration rules (with their history, rollback and declarative apply by slug), metadata, polling status, migration, logs, the admin audit log, manual operations |
| [`ruleOrganization.ts`](../src/services/config/ruleOrganization.ts) | Folders and rule tags of the Sync rules page (JFSHD-179): normalization and limits (folder names 1-64 characters, unique without regard to case; tags lower-case, 1-32 characters, at most 20 per rule) and the `Folder` / `Rule tags` changes shown in the apply plan. Organization only: stored beside the rule, never in its revisions, never read by the sync |
| [`ruleRevisions.ts`](../src/services/config/ruleRevisions.ts) | Pure diff of two rule snapshots (`diffRuleSnapshots`, labels per setting in `RULE_FIELD_LABELS`) and the one-line summary of a revision; used by `database.ts` when it records a revision and by the history route |
| [`adminAudit.ts`](../src/services/http/adminAudit.ts) | The admin audit log: actor strings, the action of every mutation route (`AUDITED_ROUTES`) and the read-only POSTs, allowlisted per-request details (`auditDetails`) and the one `onResponse` hook that writes `admin_audit_logs` |
| [`healthReport.ts`](../src/services/health/healthReport.ts), [`metrics.ts`](../src/services/health/metrics.ts) | Detailed operational health evaluation (`GET /api/health/details`) and Prometheus text metrics (`GET /api/metrics`) |
| [`inbox.ts`](../src/services/health/inbox.ts) | Read-only Inbox: failed and blocked work grouped by kind, each failed job counted once (`GET /api/inbox`; the counts also ride in `GET /api/health/details`) |
| [`inboxCause.ts`](../src/services/health/inboxCause.ts) | The category and cause of a stored job error and the id of an Inbox failed job group (`jobCause`, `jobGroupId`); built only on request (`GET /api/inbox?view=groups`, `GET /api/inbox/job-groups/:groupId`), never in the health report |
| [`metadataCheck.ts`](../src/services/health/metadataCheck.ts), [`metadataCheckService.ts`](../src/services/health/metadataCheckService.ts) | The settings check of a rule against the current Jira and Freshworks metadata (read-only, stored in `rule_metadata_checks`): one due rule per minute and **Check now**; health and the Inbox read only the stored result ([Project Pitfalls §53](project-pitfalls.md#53-a-settings-check-reports-only-what-a-catalogue-proved)) |
| [`linkRow.ts`](../src/services/sync/linkRow.ts) | The whitelisted link row shared by `GET /api/links`, `GET /api/links/:id/details` and the Inbox, the details route's side states (`linkSideState`), and record URLs from connections that may be unreadable |
| [`jiraClient.ts`](../src/services/jira/jiraClient.ts) | Jira REST v3, Cloud/legacy search pagination, editable fields, transitions, comments and attachments. Each client instance gets `installClientInterceptors` (`httpTrace.ts`): one request interceptor and one response/error pair that do the rate-limit pacing and the HTTP tracing, never on the global `axios` |
| [`freshClient.ts`](../src/services/freshservice/freshClient.ts) | Platform-specific Freshworks endpoints, incremental discovery, tickets, notes, attachments and tasks; the same `installClientInterceptors` per client instance |
| [`migrationEngine.ts`](../src/services/migration/migrationEngine.ts) | Explicit historical backfill: lists the records, then syncs them, with pause, resume, retry and cancel |
| [`externalConfigImporter.ts`](../src/services/migration/externalConfigImporter.ts) | External JSON configuration → native integration rules |
| [`configCli.ts`](../src/cli/configCli.ts) | The `sync-hub config export\|diff\|apply` CLI (entry `syncHub.ts`): a client of the export and apply routes for CI, with no database access of its own |
| [`alertService.ts`](../src/services/notifications/alertService.ts) | Slack, Teams, Discord, Opsgenie and generic outbound failure notifications with two-minute deduplication |

## Polling and persistence

`PollingService` checks enabled integrations at their configured interval, default 120 seconds. It skips a rule outside its operating schedule (time zone, working days, holidays, hours; [Sync Engine §16](sync-engine.md#16-operating-schedule--reconciliation)). Each `(integrationId, direction)` has its own durable `polling_state` row, so one failing provider/direction does not advance the other's lower bound.

On first activation a checkpoint is seeded at the current time, with a five-minute discovery overlap. Older unlinked records require Bulk Migration. Existing checkpoints catch up after pauses and restarts. Every completed discovery page is durably queued before the checkpoint can advance to the scan's starting time. A failed/incomplete scan retains its lower bound. Waiting entity jobs coalesce; processing jobs can receive a follow-up to avoid swallowing an update.

Existing linked records are queued on the first successful scan and afterwards in two groups with their own interval (`linkedSweep`): active pairs every fifteen minutes by default, closed pairs (Freshworks Resolved/Closed or a custom status listed in `freshClosedStatuses`, and Jira Done) every 24 hours; `resyncChecks` sweeps the active group every cycle. Automatic sweeps keep normal conflict/schedule policies. They do not use the manual resync override. See [Scheduled Synchronization](polling.md) for implementation details, limits and status fields.

SQLite stores these tables: `settings`, `connections`, `maintenance_windows`, `integrations`, `integration_revisions`, `sync_links`, `creation_intents`, `side_effect_intents`, `synced_tasks`, `synced_comments`, `synced_attachments`, `sync_logs`, `queue_jobs`, `migration_tasks`, `migration_items`, `polling_state`, `ignored_records`, `sessions`, `admin_audit_logs`, `rule_metadata_checks` and `rule_folders` (the folders of the Sync rules page; with `integrations.folder_id` and `org_tags` they only organize the page, [Database](database.md#317-rule_folders)). Foreign keys cascade linked metadata and checkpoints when an integration is deleted; its revisions have no foreign key and are kept ([Database](database.md#315-integration_revisions)). The database uses WAL and synchronous `better-sqlite3` calls.

## Queue and error handling

The worker runs up to `QUEUE_CONCURRENCY` jobs at once (1–10, default 3), each in its own slot that claims one job, runs it, and goes straight on to the next ready job or polls again after two seconds when idle. Jobs are claimed by priority tier (lower first): `MANUAL` 10 (manual sync and pushes, a manual link's initial sync, the forced resync of one pair, creation-intent resolve and reject), `DISCOVERY` 20 (records polling found changed, handler follow-ups), `RESYNC` 30 (a rule's bulk resync) and `SWEEP` 40 (the linked-record sweep). Within the most urgent tier with a due job, the rule with the fewest running jobs goes first, then the one claimed least recently, then the oldest job, so one rule's backlog cannot starve the others. A waiting job with the same dedup key as a running job (the record's follow-up for the same rule and direction) is not claimed; other jobs of the same record or pair (a manual sync, a resync, the other side's poll) can be claimed and then wait through `RecordBusyError` without using an attempt, and with two or more slots resync and sweep jobs together hold at most N−1 of the N slots, so they never occupy every slot ahead of manual and discovery work. `POLL_SYNC` jobs contain source IDs and the selected rule/direction. The worker fetches full current source state through SyncEngine; `MANUAL_SYNC` jobs use the explicit manual trigger.

HTTP 400, 404, 405, 413 and 422 delivery errors fail immediately. Gateway outages (502/503/504 and transient 500), network errors and authentication errors (401/403) share a budget of twelve attempts, with exponential backoff and jitter capped at 300 seconds; the classifier's cooldown is only a floor. An authentication rejection is therefore no longer fatal on its first attempt and raises one alert at that first rejection. Other transient failures stop at the job's own `maxAttempts` (five for polling, three for manual sync). HTTP 429 honors numeric/HTTP-date `Retry-After` (or Jira's ISO `X-RateLimit-Reset`, capped at 15 minutes) by pausing only the site it came from: the jobs of integrations using that connection (or another connection to the same site) are parked until then without consuming an attempt, while jobs of other connections keep running. Provider clients also pace their requests from the rate-limit headers before a 429 occurs (see [Project Pitfalls §20](project-pitfalls.md)). Fatal/exhausted delivery jobs become `FAILED` and invoke AlertService; failed jobs can be requeued with `POST /api/queue/retry-all` or `POST /api/queue/:id/retry`. Schedule deferrals restore the claimed attempt and postpone until the next allowed window of the rule's operating schedule. A job whose record another run holds (see below) also gets its attempt back and waits 5 s, doubling per consecutive wait up to 60 s, without an alert or log entry; after 30 minutes of waiting it takes the normal retry path, so a lock nobody releases ends `FAILED` with an alert. Each running job has its own 15-minute watchdog; the first one to trip stops claiming and exits the process, taking the other running jobs with it (their attempts count at the next start).

A deferral (the operating schedule, a rate-limit pause or parking, a missing or unreadable connection, a record held by another run) postpones the job without using an attempt and records `deferral_reason`, `deferred_at` and `scheduled_by` (the kind) on the row; `last_error` keeps the last real error and no deferral writes it. The Queue page explains each `PENDING` job (its rule, tier, holds, last deferral and the earliest time the worker may claim it) from the worker's own gate predicates (`queueGates.ts`, `isWithinSchedule`, the maintenance gate `readMaintenance` in `src/db/maintenance.ts`, the running dedup keys) and one SQL definition of the holds in `database.ts`, read once per listing; it reads only and adds no way around a gate ([Project Pitfalls §46](project-pitfalls.md)).

Discovery errors have their own durable cooldown and audit entry; they never advance the checkpoint. A completed discovery does not mean all queued writes succeeded. Remote writes can be ambiguous if a provider accepts a write but its response is lost; exactly-once mutation is not guaranteed.

## Loop prevention and conflicts

- SHA-256 checksums and per-source field snapshots suppress unchanged field writes and drive changed-field payloads.
- Linked records share an in-process `link:ID` lock across both directions; new records use connection-scoped source keys (`jira:<jiraConnectionId>:KEY` / `fresh:<freshConnectionId>:ID`), so the same key on two connections never contends. A run that finds its key held, or released after it read the source record (that read may predate the other run's writes), throws `RecordBusyError` before any write; the queue postpones the job without using an attempt and it runs again with a fresh read. An unlinked Jira issue is also locked by its issue id on its Jira site (`jiraid:<site>:<id>`), so an issue moved to another project during its creation is not created twice by another rule on the same connection or on another connection to the same site ([Project Pitfalls §35](project-pitfalls.md)).
- Bot-authored comments/notes and synchronization pairing signatures (e.g. `[###jira-sync-hub:...]` or legacy sync tokens) are skipped.
- Stored source/destination IDs deduplicate copied comments and attachments. File names/sizes alone are not attachment identity.

`LAST_WINS` compares source and current target update timestamps. A newer target suppresses field writes only when its mapped fields (summary, description, status, priority, assignee, mapped custom fields) also differ from the stored snapshot, because the entity timestamp also moves on comments, attachments and the engine's own writes. Invalid/missing timestamps or a stale source snapshot also suppress field writes; eligible auxiliary synchronization continues. `JIRA_WINS` suppresses linked Freshworks → Jira field writes; `FRESH_WINS` suppresses linked Jira → Freshworks field writes. This is entity-level conflict selection, not a field-level merge.

Manual sync fetches current source state and bypasses operating hours and master/freshness selection. Disabled rules, direction, and trigger filters still apply (trigger filters except for the run that completes a recovered creation, see [Project Pitfalls §5](project-pitfalls.md#5-creation-snapshots-and-recovery)). Explicit manual resync queues one `RESYNC_LINK` job per existing link in the `RESYNC` tier and returns immediately; each job chooses a source using the conflict policy.

## Lifecycle and deployment

Run **one server process per database file**. Startup recovers interrupted `PROCESSING` queue jobs to `PENDING` and leaves interrupted historical migrations `PAUSED` until an operator resumes them; polling checkpoints remain available for catch-up. SIGINT/SIGTERM first stops every queue slot from claiming, then drains polling, waits for all running queue jobs and migration work, and closes SQLite; the 60 s forced exit covers the slowest running job. An `unhandledRejection` or `uncaughtException` is logged, raises a permanent "Sync server crashed" alert (best effort, it can be cut by the forced exit) and triggers the same shutdown, with a forced exit after 10 s.

Fastify mounts management routes under `/api`. `GET /api/health`, `POST /api/login`, and `POST /api/logout` are exempt from prior auth; other management routes accept either the `HttpOnly` `sync_hub_session` cookie (with same-origin `Origin` checks on mutations) or `Authorization: Bearer <MANAGEMENT_API_TOKEN>`. The optional insecure development mode requires loopback binding. `@fastify/static` serves static assets and session-gated HTML routes (`/`, `/login`), and neither multipart uploads nor CORS are registered. Docker uses `node:22-alpine` and runs as the unprivileged `node` user.

The Jira client remains REST v3 with a legacy search fallback, not a general Data Center REST v2 adapter. Freshservice task endpoints are used for subtask synchronization. See [Configuration](configuration.md), [Database](database.md), [Sync Engine](sync-engine.md), and [Deployment](deployment.md).
