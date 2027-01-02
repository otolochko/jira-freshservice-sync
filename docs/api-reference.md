# Jira ⟷ Freshworks Sync Hub — REST API Reference

The **Jira ⟷ Freshworks Sync Hub** exposes a RESTful management API and polling status endpoints built on Fastify. This document provides a comprehensive reference for all available endpoints, request/response schemas, validation rules, and integration examples.

---

## Table of Contents

- [Overview & Conventions](#overview--conventions)
  - [Base URLs & Routing Prefixes](#base-urls--routing-prefixes)
  - [Authentication](#authentication)
  - [Common Data Types & Enums](#common-data-types--enums)
  - [Standard Error Format](#standard-error-format)
- [System & Monitoring](#system--monitoring)
  - [GET /api/health](#get-apihealth)
  - [GET /api/health/details](#get-apihealthdetails)
  - [GET /api/inbox](#get-apiinbox)
  - [GET /api/inbox/job-groups/:groupId](#get-apiinboxjob-groupsgroupid)
  - [GET /api/metrics](#get-apimetrics)
  - [GET /api/stats](#get-apistats)
  - [GET /api/stats/daily](#get-apistatsdaily)
  - [GET /api/stats/queue-hourly](#get-apistatsqueue-hourly)
  - [GET /api/polling/status](#get-apipollingstatus)
- [Connections](#connections)
  - [GET /api/connections](#get-apiconnections)
  - [POST /api/connections](#post-apiconnections)
  - [PUT /api/connections/:id](#put-apiconnectionsid)
  - [DELETE /api/connections/:id](#delete-apiconnectionsid)
  - [GET /api/connections/:id/dependencies](#get-apiconnectionsiddependencies)
  - [POST /api/connections/:id/test](#post-apiconnectionsidtest)
  - [POST /api/connections/:id/diagnostics](#post-apiconnectionsiddiagnostics)
- [Settings & Notifications](#settings--notifications)
  - [Saved Failure Alert Notifications](#saved-failure-alert-notifications)
  - [GET /api/settings/notifications](#get-apisettingsnotifications)
  - [POST /api/settings/notifications](#post-apisettingsnotifications)
  - [POST /api/notifications/test](#post-apinotificationstest)
  - [POST /api/notifications/discard](#post-apinotificationsdiscard)
  - [GET /api/settings/retention](#get-apisettingsretention)
  - [POST /api/settings/retention](#post-apisettingsretention)
  - [GET /api/settings/trace-retention](#get-apisettingstrace-retention)
  - [POST /api/settings/trace-retention](#post-apisettingstrace-retention)
  - [GET /api/settings/maintenance](#get-apisettingsmaintenance)
  - [POST /api/settings/maintenance](#post-apisettingsmaintenance)
  - [GET /api/settings/maintenance/windows](#get-apisettingsmaintenancewindows)
  - [POST /api/settings/maintenance/windows/preview](#post-apisettingsmaintenancewindowspreview)
  - [POST /api/settings/maintenance/windows](#post-apisettingsmaintenancewindows)
  - [PUT /api/settings/maintenance/windows/:id](#put-apisettingsmaintenancewindowsid)
  - [POST /api/settings/maintenance/windows/:id/end](#post-apisettingsmaintenancewindowsidend)
  - [GET /api/settings/backup](#get-apisettingsbackup)
  - [POST /api/settings/backup](#post-apisettingsbackup)
  - [POST /api/backups](#post-apibackups)
  - [GET /api/backups/:name/download](#get-apibackupsnamedownload)
- [Metadata Discovery (Wizard APIs)](#metadata-discovery-wizard-apis)
  - [GET /api/jira/projects](#get-apijiraprojects)
  - [GET /api/jira/issuetypes](#metadata-discovery-wizard-apis)
  - [GET /api/jira/statuses](#metadata-discovery-wizard-apis)
  - [GET /api/jira/priorities](#metadata-discovery-wizard-apis)
  - [GET /api/jira/project/:key/details](#get-apijiraprojectkeydetails)
  - [GET /api/jira/createmeta](#get-apijiracreatemeta)
  - [POST /api/jira/jql/test](#post-apijirajqltest)
  - [GET /api/fresh/metadata](#get-apifreshmetadata)
- [Integration Rules Management](#integration-rules-management)
  - [GET /api/integrations](#get-apiintegrations)
  - [GET /api/integrations/templates](#get-apiintegrationstemplates)
  - [POST /api/integrations/auto-map](#post-apiintegrationsauto-map)
  - [GET /api/integrations/export](#get-apiintegrationsexport)
  - [GET /api/integrations/:id/export](#get-apiintegrationsidexport)
  - [POST /api/integrations/import](#post-apiintegrationsimport)
  - [POST /api/integrations/apply](#post-apiintegrationsapply)
  - [POST /api/integrations/apply/dry-run](#post-apiintegrationsapplydry-run)
  - [GET /api/integrations/:id](#get-apiintegrationsid)
  - [POST /api/integrations](#post-apiintegrations)
  - [POST /api/integrations/:id/resync](#post-apiintegrationsidresync)
  - [POST /api/integrations/:id/poll](#post-apiintegrationsidpoll)
  - [GET /api/integrations/:id/metadata-check](#get-apiintegrationsidmetadata-check)
  - [POST /api/integrations/:id/metadata-check](#post-apiintegrationsidmetadata-check)
  - [POST /api/integrations/:id/preview](#post-apiintegrationsidpreview)
  - [POST /api/integrations/preview-draft](#post-apiintegrationspreview-draft)
  - [POST /api/integrations/preview-bulk/records](#post-apiintegrationspreview-bulkrecords)
  - [POST /api/integrations/preview-bulk](#post-apiintegrationspreview-bulk)
  - [POST /api/integrations/routing-check](#post-apiintegrationsrouting-check)
  - [GET /api/integrations/:id/creation-intents](#resolving-uncertain-remote-creations)
  - [POST /api/integrations/:id/creation-intents/resolve](#resolving-uncertain-remote-creations)
  - [POST /api/integrations/:id/creation-intents/reject](#post-apiintegrationsidcreation-intentsreject)
  - [DELETE /api/integrations/:id](#delete-apiintegrationsid)
  - [GET /api/integrations/:id/revisions](#get-apiintegrationsidrevisions)
  - [POST /api/integrations/:id/revisions/:version/rollback](#post-apiintegrationsidrevisionsversionrollback)
  - [PUT /api/integrations/:id/organization](#put-apiintegrationsidorganization)
  - [POST /api/rule-folders](#post-apirule-folders)
  - [PUT /api/rule-folders/:id](#put-apirule-foldersid)
  - [DELETE /api/rule-folders/:id](#delete-apirule-foldersid)
  - [POST /api/integrations/import/external](#post-apiintegrationsimportexternal)
- [Historical Migration & Backfill Engine](#historical-migration--backfill-engine)
  - [POST /api/migration/dry-run](#post-apimigrationdry-run)
  - [POST /api/migration/start](#post-apimigrationstart)
  - [GET /api/migration/tasks](#get-apimigrationtasks)
  - [GET /api/migration/tasks/:id/items](#get-apimigrationtasksiditems)
  - [GET /api/migration/tasks/:id/export](#get-apimigrationtasksidexport)
  - [POST /api/migration/pause/:id](#post-apimigrationpauseid)
  - [POST /api/migration/resume/:id](#post-apimigrationresumeid)
  - [POST /api/migration/retry-failed/:id](#post-apimigrationretry-failedid)
  - [POST /api/migration/cancel/:id](#post-apimigrationcancelid)
  - [DELETE /api/migration/tasks/:id](#delete-apimigrationtasksid)
  - [POST /api/migration/clear](#post-apimigrationclear)
- [Audit Logs & Manual Synchronization](#audit-logs--manual-synchronization)
  - [GET /api/logs](#get-apilogs)
  - [GET /api/logs/runs](#get-apilogsruns)
  - [GET /api/logs/export](#get-apilogsexport)
  - [GET /api/traces](#get-apitraces)
  - [GET /api/traces/:id](#get-apitracesid)
  - [GET /api/traces/:id/download](#get-apitracesiddownload)
  - [GET /api/traces/export](#get-apitracesexport)
  - [GET /api/audit/admin](#get-apiauditadmin)
  - [POST /api/sync/manual](#post-apisyncmanual)
  - [GET /api/queue](#get-apiqueue)
  - [POST /api/queue/retry-all](#post-apiqueueretry-all)
  - [POST /api/queue/:id/retry](#post-apiqueueidretry)
  - [DELETE /api/queue/failed](#delete-apiqueuefailed)
  - [DELETE /api/queue/:id](#delete-apiqueueid)
  - [GET /api/queue/jobs/:id](#get-apiqueuejobsid)
  - [GET /api/links](#get-apilinks)
  - [GET /api/links/:id/details](#get-apilinksiddetails)
  - [GET /api/integrations/:id/links](#get-apiintegrationsidlinks)
  - [DELETE /api/integrations/:id/links/:linkId](#delete-apiintegrationsidlinkslinkid)
  - [POST /api/integrations/:id/links](#post-apiintegrationsidlinks)
  - [POST /api/integrations/:id/links/bulk/check](#post-apiintegrationsidlinksbulkcheck)
  - [POST /api/integrations/:id/links/bulk](#post-apiintegrationsidlinksbulk)
  - [POST /api/integrations/:id/links/:linkId/unlink](#post-apiintegrationsidlinkslinkidunlink)
  - [POST /api/integrations/:id/links/:linkId/resync](#post-apiintegrationsidlinkslinkidresync)
  - [GET /api/integrations/:id/ignored-records](#get-apiintegrationsidignored-records)
  - [DELETE /api/integrations/:id/ignored-records/:recordId](#delete-apiintegrationsidignored-recordsrecordid)
  - [POST /api/integrations/:id/reconcile-links](#post-apiintegrationsidreconcile-links)
- [Resolving uncertain remote creations](#resolving-uncertain-remote-creations)

---

## Overview & Conventions

### Base URLs & Routing Prefixes

By default, the server listens on `http://0.0.0.0:3000` (configurable via `HOST` and `PORT` environment variables).

| Route Namespace | Base Path | Description |
|---|---|---|
| **Management API** | `/api` | Configuration, dynamic metadata discovery, integration rules, migration tasks, logs, and stats |

Unless otherwise noted, all request bodies must be JSON with `Content-Type: application/json`. All responses return JSON with UTF-8 encoding.

### Authentication

All management endpoints except `GET /api/health`, `POST /api/login`, and `POST /api/logout` accept either:

1. **Dashboard session cookie (`sync_hub_session`)**: obtained from `POST /api/login` (`HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS, fixed TTL via `SESSION_TTL_HOURS`, default 24h, stored as a SHA-256 hash in SQLite and invalidated if `MANAGEMENT_API_TOKEN` changes). Cookie-authenticated state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) also require an exact same-origin `Origin` header (`403` otherwise).
2. **Bearer token header** (for scripts, `npm run test:live`, and `curl`):

```http
Authorization: Bearer <MANAGEMENT_API_TOKEN>
```

Bearer requests do not require an `Origin` header.

Set `MANAGEMENT_API_TOKEN` before starting the server. Missing or invalid authentication returns `401` with `{ "error": "Management API authentication required" }`. Unauthenticated browser requests to `/` or `/index.html` redirect (`302`) to `/login`. The loopback-only bypass (`ALLOW_INSECURE_LOCAL=true`) skips login and Bearer checks on `127.0.0.1`/`::1`/`localhost`.

The token is trimmed of surrounding whitespace before comparison. Failed authentication is limited per client IP: after 20 wrong tokens within 5 minutes across `POST /api/login` and `Authorization: Bearer` requests (counted from the first failure; missing/expired session cookies and empty login payloads are not counted) every further request from that IP, whatever its token, returns `429` with `{ "error": "Too many failed authentication attempts" }` and a `Retry-After` header (seconds) until the window ends. `GET /api/health` is exempt. Behind a reverse proxy set `TRUST_PROXY` so the limiter sees real client addresses and HTTPS `Secure` cookies / `Origin` checks work properly. State is in memory and resets on restart.

Automatic sync is outbound polling. Inbound `/api/webhooks/*` receivers are removed; a webhook token is not used.

### Common Data Types & Enums

- **`SyncDirection`**: Direction of entity changes synchronization:
  - `"BIDIRECTIONAL"`: Syncs updates from Jira to Freshworks and Freshworks to Jira.
  - `"JIRA_TO_FRESH"`: Unidirectional sync from Jira to Freshworks.
  - `"FRESH_TO_JIRA"`: Unidirectional sync from Freshworks to Jira.
- **`ConflictResolution`**: Race condition resolution policy when both systems update concurrently:
  - `"LAST_WINS"`: Most recent modification timestamp prevails (default).
  - `"JIRA_WINS"`: Jira issue state overrides Freshworks ticket state.
  - `"FRESH_WINS"`: Freshworks ticket state overrides Jira issue state.
- **`FreshPlatform`**: Target Freshworks product:
  - `"freshservice"` (ITSM)
  - `"freshdesk"` (Customer Support)
- **`NotificationChannel`**: Transport mechanism for failure alerts:
  - `"SLACK"`: Formatted Slack attachments and block cards.
  - `"TEAMS"`: Microsoft Teams Office 365 Connector MessageCard format (deprecated; Microsoft is retiring Connectors).
  - `"TEAMS_WORKFLOW"`: Microsoft Teams Workflows (Power Automate) webhook with an Adaptive Card.
  - `"DISCORD"`: Discord incoming webhook with a rich embed and mentions disabled.
  - `"OPSGENIE"`: Opsgenie / Jira Service Management Operations Alerts API v2 (API key instead of a webhook URL).
  - `"GENERIC_WEBHOOK"`: Standard JSON POST alert payloads.
- **`SyncLogStatus`**:
  - `"SUCCESS"`, `"FAILED"`, `"SKIPPED"`, `"PENDING"`

### Standard Error Format

When an API request fails, the server responds with an appropriate HTTP status code (`400`, `401`, `404`, `409`, or `500`) and a JSON object containing the `error` message string:

```json
{
  "error": "Invalid request body",
  "details": {
    "formErrors": [],
    "fieldErrors": { "config": ["Invalid URL"] },
    "fields": { "config.baseUrl": ["Invalid URL"] }
  }
}
```

`details.fieldErrors` groups issues by the first path segment only (everything inside `config` lands under `config`). `details.fields` is keyed by the **full path** (`config.baseUrl`, `config.email`, `name`; a body-level problem uses `_form`), with one list of messages per field, so a client can show each message next to its input. Messages never contain submitted values, so secrets are not echoed.

When a Jira or Freshworks request behind a route fails (metadata lookups, migration dry-run and start), `error` is the sanitized reason, for example `HTTP 401 Authentication/Permission Denied: ...`: the HTTP status with the provider's detail, credentials redacted, at most 1000 characters. Unhandled errors answer `{ "error": "Internal server error" }`.

---

## System & Monitoring

### GET /api/health

Verifies server health, uptime, and operational readiness.

- **Method**: `GET`
- **Path**: `/api/health`
- **Authentication**: None required
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

```json
{
  "status": "ok",
  "uptime": 12485.42,
  "timestamp": "2026-11-05T14:30:00.000Z"
}
```

#### Response (503 Service Unavailable)

Returned when the SQLite probe (`SELECT 1`) fails. No error details are exposed publicly.

```json
{ "status": "error", "timestamp": "2026-11-05T14:30:00.000Z" }
```

#### Example cURL

```bash
curl -X GET http://localhost:3000/api/health
```

---

### GET /api/health/details

Detailed, read-only health evaluation. Requires the management token (Bearer or session cookie).

- **Response**: `200` with `status` `ok` or `degraded`; `503` with `status: "error"` when the database does not answer.

```json
{
  "status": "degraded",
  "checkedAt": "2026-11-05T14:30:00.000Z",
  "version": "2.0.0",
  "build": "v2.0.0-14-g4dfea75",
  "uptimeSeconds": 12485.4,
  "problems": [{ "area": "queue", "message": "1 failed queue job needs attention" }],
  "database": { "ok": true, "sizeBytes": 50331648, "walBytes": 4120032 },
  "queue": { "pending": 3, "processing": 0, "failed": 1, "oldestDueAgeSeconds": 4, "overdueSeconds": null },
  "rateLimits": [{ "connectionId": "c1", "name": "Freshservice prod", "provider": "fresh", "pausedUntil": "2026-11-05T14:34:00.000Z" }],
  "polling": [{ "integrationId": "abc", "name": "IT desk", "direction": "JIRA_TO_FRESH", "lastCompletedAt": "2026-11-05T14:29:10.000Z", "lastError": null, "nextRunAt": "2026-11-05T14:31:10.000Z", "stale": false, "cursor": "2026-11-05T14:29:10.000Z", "lastScan": "FULL", "coverage": "CURRENT", "activeSweep": { "state": "DONE", "lastAt": "2026-11-05T14:29:10.000Z" }, "closedSweep": { "state": "DONE", "lastAt": "2026-11-05T02:29:10.000Z" } }],
  "backups": { "supported": true, "enabled": true, "lastBackupAt": "2026-11-05T02:00:00.000Z", "lastError": null, "overdue": false },
  "traceStore": { "enabled": true, "sizeBytes": 18874368, "walBytes": 0, "traceCount": 412, "lastEvictionAt": null },
  "maintenance": { "paused": false, "since": null, "resumedAt": null },
  "maintenanceWindows": [],
  "inbox": { "total": 2, "counts": { "system": 0, "rules": 0, "metadata": 0, "polling": 0, "intents": 0, "links": 1, "jobs": 1 }, "unavailable": [] }
}
```

`traceStore` (omitted when the server has no trace store) is information only: `enabled: false` means the trace file could not be opened and nothing is traced, and neither that nor the file's size changes `status` or adds a problem. `lastEvictionAt` is when traces were last evicted to stay under the size cap (null since start: never). Polling problems are reported only for enabled integrations that have both connections and are inside their operating schedule (polling does not run outside it), and only for the directions the rule still polls: a polling `lastError`, or no completed cycle for `max(3 x pollingIntervalSeconds, 600)` seconds. Other problems are: FAILED queue jobs; a due PENDING job that nothing holds waiting more than 900 s (`queue.overdueSeconds`; jobs of a rate-limited site are parked until its pause ends, so they are not due); and, when backups are enabled, a backup error or no backup for `2 x intervalHours` (or none at all after 30 minutes of uptime). An enabled rule whose current [settings check](#get-apiintegrationsidmetadata-check) has findings is one problem with area `metadata` (for example `Rule "IT desk": 2 settings name something Jira or Freshworks no longer has`), also outside the operating schedule and while sync is paused; the dashboard links it to the Inbox, and no provider is called for it. `database.sizeBytes` is the SQLite file size from `page_count x page_size`; `database.walBytes` is the size of the `-wal` file (null for an in-memory database or when it does not exist). Any problem yields `degraded`. `rateLimits` lists the connections held back by a provider rate limit (an HTTP 429, or a Freshworks window whose budget the headers reported as used up), same-site siblings included; a pause alone is not a problem. Each integration row whose stored configuration cannot be parsed is one `rules` problem, whether the rule is enabled or not and also while sync is paused: `Rule "<name>" (<id>) has invalid configuration; polling and sync skip it. Restore the database from a backup to keep its synced pairs, or delete the rule on the Sync rules tab (its pairs are forgotten)`. Saved alert destinations that cannot be read (setting `notification_config` encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) are one `alerts` problem, also while sync is paused, with the fixed text of [`GET /api/notifications`](#saved-failure-alert-notifications) (`Alert destinations cannot be read, so no failure alert is sent: …`). Each problem is `{ area, message }` with `area` one of `database`, `queue`, `polling`, `backups`, `rules`, `alerts`; the dashboard uses it to link to the tab where the operator can act (`rules` opens Sync rules, `alerts` opens Notifications).

`version` is the version in `package.json`. `build` is the `git describe --tags --always --dirty` text the image was built with (build argument `APP_BUILD`; the tag for a release image), or `null` when the build did not set it. The public `GET /api/health` does not return them.

`maintenance` is the manual [maintenance pause](#get-apisettingsmaintenance) only (`{ paused: false, since: null, resumedAt: null }` in a `503` answer). `maintenanceWindows` lists the [maintenance windows](#get-apisettingsmaintenancewindows) in effect (state `ACTIVE` or `AWAITING_RESUME`, never an upcoming one; `[]` in a `503` answer), each shaped as there with `rules`, the rules it holds. Held by the pause or a window, polling and the queue wait on purpose: the `polling` rows of a held rule keep their data with `stale: false`, `coverage` `PAUSED` and raise no problem (not even a recorded `lastError`). FAILED jobs, backups, the alert destinations, the stored settings checks and the database are still checked. Neither the pause nor a window is a problem, so they alone leave `status` at `ok`.

`queue.oldestDueAgeSeconds` is the longest a due `PENDING` job has waited. While only some rules are held, their jobs do not count; while every rule is held (the pause, or a window without a connection), it is the raw age over all jobs. `queue.overdueSeconds` is the longest wait of a due job that no maintenance holds and that has waited too long: more than 900 s, and more than 900 s since the end of its rule's last maintenance. It is `null` when there is none, also while every rule is held. The queue problem and its message use this number, not `oldestDueAgeSeconds`. After a pause or window, polling staleness and the queue wait of a rule count from the end of the last one that held it (when that is later), so the backlog has the usual time to drain.

A rule switched from bidirectional to one-way keeps the `polling_state` row of the dropped direction: `polling` still lists it, with `stale: false` and the `lastError` it last recorded, but it raises no problem, and `GET /api/metrics` does not export it. The row keeps the direction's checkpoint, so switching the rule back to bidirectional continues from it.

**Polling rows.** `polling` lists every checkpoint row of a parsed rule (in `polling_state` order), then every direction an enabled rule with both connections assigned polls that has no row yet, with `cursor`, `lastCompletedAt` and `nextRunAt` null. An enabled rule without both connections gets rows only once the poller records its `No Jira/Freshworks connection assigned` error in `polling_state` (`coverage` `OFF`, with that `lastError`). Besides the fields above, each row has:

- `cursor`: the checkpoint. Changes before it were discovered and queued (the checkpoint moves only after the queue write); the next cycle reads from it minus the five-minute overlap, or exactly from it when `lastScan` is `PARTIAL`. Before the first completed cycle it is where discovery starts.
- `lastScan`: `FULL` or `PARTIAL` for the last completed cycle, `null` before the first one or for a cycle completed before this was recorded. A failed cycle does not change it.
- `coverage`, the first match of: `OFF` (the rule is disabled, a connection is missing or the rule does not poll the direction), `PAUSED` (held by the maintenance pause or a maintenance window), `OUTSIDE_SCHEDULE` (outside the operating hours), `FAILED` (`lastError`), `OVERDUE` (`stale`), `RATE_LIMITED` (the connection the direction reads, Jira for `JIRA_TO_FRESH` and Freshworks for `FRESH_TO_JIRA`, is paused by a rate limit, same-site siblings included), `INITIAL` (no cycle completed yet), `CATCHING_UP` (`lastScan` is `PARTIAL`), `CURRENT` (also a completed cycle with no recorded `lastScan`).
- `activeSweep` and `closedSweep`: `{ state, lastAt }` of the linked-pair check groups. `state` is `OFF` (the group is switched off in `linkedSweep`), `DEFERRED` (coverage is not `OFF`, the last cycle was partial or failed, and the group is due), `DONE` (`lastAt` is set) or `NEVER`. `lastAt` is the last time the poller queued the group's pairs, not when the checks finished; a deferred group keeps its previous `lastAt`.

Health monitors polling (problems and `stale`) exactly when `coverage` is not `OFF`, `PAUSED` or `OUTSIDE_SCHEDULE`. `CATCHING_UP` is neither a problem nor an Inbox item: it advances on its own, and a scan that makes no progress fails with a `lastError`, which is both.

`inbox` holds the counts of [`GET /api/inbox`](#get-apiinbox) (`total`, `counts`, `unavailable`), computed from the same database state as the rest of the report; the dashboard's Inbox badge reads it, so the badge costs no request of its own. It is absent from a `503` answer and `null` when the counts could not be computed (the server logs `Inbox summary failed`). Inbox items never change `status` or `problems`, and the two count different things: `"3 failed queue jobs need attention"` is one problem, while the Inbox counts each failed job once, under the pair or creation it belongs to or on its own, and also lists things that are not health problems (a missing `SETTINGS_ENCRYPTION_KEY`, rules without a connection, uncertain creations, pairs in review).

---

### GET /api/inbox

Everything failing or blocked that needs an operator decision, across all integrations ([`inbox.ts`](../src/services/health/inbox.ts)); the dashboard shows it on the **Inbox** tab. Requires the management token. Without a query it answers as described below; `view=groups` adds the failed jobs grouped by cause (see **Failed job groups**). Any other parameter, a filter or paging parameter without `view=groups` and any invalid value return 400 `{ "error": "Invalid inbox query" }`. The route returns 503 `{ "error": "Database is not responding" }` when the database does not answer. It is read-only and makes no provider call.

```json
{
  "total": 3,
  "counts": { "system": 1, "rules": 0, "metadata": 0, "polling": 0, "intents": 0, "links": 1, "jobs": 1 },
  "unavailable": [],
  "checkedAt": "2026-11-05T14:30:00.000Z",
  "items": {
    "system": [{ "kind": "BACKUP_OVERDUE", "severity": "warning", "message": "Database backups are overdue" }],
    "rules": [],
    "metadata": [],
    "polling": [],
    "intents": [],
    "links": [{
      "id": "LINK_ID", "integrationId": "abc", "integrationName": "IT desk", "jiraIssueKey": "ITSM-104", "freshTicketId": 2048,
      "lastSyncedAt": "2026-11-05T12:00:00.000Z", "jiraUrl": "https://example.atlassian.net/browse/ITSM-104", "freshUrl": "https://example.freshservice.com/helpdesk/tickets/2048",
      "state": "MISSING_REMOTE", "pending": [], "missingRemote": { "since": "2026-11-05T13:00:00.000Z", "error": "Request failed with status code 404" },
      "failedJobs": 1,
      "jobs": [{ "id": "JOB_ID", "type": "POLL_SYNC", "attempts": 1, "maxAttempts": 5, "retryBudget": null, "lastError": "Request failed with status code 404",
        "updatedAt": "2026-11-05 13:00:00", "integrationId": "abc", "integrationName": "IT desk", "direction": "FRESH_TO_JIRA",
        "jiraKey": null, "freshTicketId": 2048, "jiraUrl": null, "freshUrl": "https://example.freshservice.com/helpdesk/tickets/2048",
        "retryable": false, "note": "Push, retire or unlink the pair instead; a retry fails while a record is missing" }]
    }],
    "jobs": [{ "id": "JOB_ID_2", "type": "MANUAL_SYNC", "attempts": 3, "maxAttempts": 3, "retryBudget": 3, "lastError": "Request failed with status code 500",
      "updatedAt": "2026-11-05 14:10:00", "integrationId": "abc", "integrationName": "IT desk", "direction": null,
      "jiraKey": "ITSM-7", "freshTicketId": null, "jiraUrl": "https://example.atlassian.net/browse/ITSM-7", "freshUrl": null,
      "retryable": false, "note": "A manual push is not replayed from the Inbox; push the pair again from its row" }]
  }
}
```

`total` is the sum of `counts`, one per item; it is the number on the dashboard's Inbox badge, which reads it from [`GET /api/health/details`](#get-apihealthdetails). The groups, in display order:

| Group | One item per | Listed when |
|---|---|---|
| `system` | service problem | `ENCRYPTION_KEY_MISSING` (warning): `SETTINGS_ENCRYPTION_KEY` is not set. `ALERTS_UNREADABLE` (error): the saved alert destinations cannot be read, so no failure alert is sent (the `alerts` problem of `GET /api/health/details`, with the same message; also while sync is paused). `BACKUP_FAILED` (error) and `BACKUP_OVERDUE` (warning): the backup problems of `GET /api/health/details`, when backups are supported and enabled. `QUEUE_STALE` (warning): a due `PENDING` job has waited more than 900 s (`queue.overdueSeconds` of `GET /api/health/details` is not `null`, and the message prints that number: jobs that maintenance holds do not count, and after a pause or window the wait counts from its end). |
| `rules` | rule | The rule has no Jira or no Freshworks connection (`missing`: `jira`, `fresh`) and is enabled, or has `PENDING`/`PROCESSING` jobs (`waitingJobs`) that the worker postpones until both connections are assigned. A disabled rule without jobs is a draft and is not listed. An integration row whose stored configuration cannot be parsed is always listed, enabled or not, with `invalid: true` and `missing: []`; polling and sync skip it, and its `waitingJobs` are not postponed. |
| `metadata` | rule | The rule is enabled and its current [settings check](#get-apiintegrationsidmetadata-check) has findings. It is read from the stored result; the Inbox asks no provider. |
| `polling` | rule and direction | Polling is expected (maintenance does not hold the rule, the rule is enabled, has both connections, is inside its operating schedule and still polls this direction) and the direction's last cycle failed (`lastError`) or none completed within `max(3 x pollingIntervalSeconds, 600)` seconds (`stale`); one item when both apply. `connectionId` is the polled side: the Jira connection for `JIRA_TO_FRESH`, the Freshworks connection for `FRESH_TO_JIRA`. |
| `intents` | unresolved creation intent | A create request was sent and its outcome is unknown (no recorded result, not rejected), and the intent is older than 15 minutes or the `POLL_SYNC` job of its source has failed. A younger intent is a creation in flight. The operator resolves it with the record that carries its marker or, when no record does, rejects it so the next sync creates the record again. |
| `links` | pair | The pair is `NEEDS_REVIEW` or `MISSING_REMOTE` (at any age), or a comment, attachment or task delivery reserved for it by its own rule (`side_effect_intents`) is older than 15 minutes. |
| `jobs` | `FAILED` job | The `FAILED` job belongs to no listed intent or pair. |

Fifteen minutes is the job watchdog (`DEFAULT_JOB_TIMEOUT_MS`): no running job holds a reservation or an in-flight creation longer, so an older one is stuck.

**Each failed job counts once.** A pair owns the `FAILED` jobs whose queue dedup key is one of its keys: the `POLL_SYNC` job of its Jira issue (`JIRA_TO_FRESH`), the `POLL_SYNC` job of its Freshworks ticket (`FRESH_TO_JIRA`), its `RESYNC_LINK` job and its `REMOTE_DELETION` job; an intent owns the `POLL_SYNC` job of its source. Pairs take their keys first. Owned jobs are listed under their owner (`failedJobs` is their exact number, `jobs` the newest three) and do not count in `counts.jobs`, which is `queue.failed` of the health report minus the owned jobs. A `MANUAL_SYNC` job has no dedup key, so it is always listed on its own, even when it names a listed pair.

**Not listed:** pending work recorded only in the link metadata (a pending creation recovery, post-create step, Jira description repair or marker cleanup, fields Jira rejected): it has no timestamp, so stuck cannot be told from in flight; the sweep retries it and the Synced issues "Needs attention" filter (`GET /api/links?attention=1`) shows it. Also not listed: rate-limit pauses (they end on their own), resolved creation intents that were never linked, failed historical migrations, alert delivery failures, ignored records, and records skipped because another rule on the same site holds them.

**Fields.** `items.system`: `{ kind, severity, message }`. `items.rules`: `{ integrationId, integrationName, enabled, missing, waitingJobs }`, plus `invalid: true` only for a row whose configuration cannot be parsed. `items.metadata`: `{ integrationId, integrationName, checkedAt, findings, incomplete }`, where `findings` are those of the [settings check](#get-apiintegrationsidmetadata-check) and `incomplete` its lists whose status is not `CHECKED`; every such rule is listed, sorted by name. `items.polling`: `{ integrationId, integrationName, direction, connectionId, connectionName, lastError, lastCompletedAt, stale }`. `items.intents`: `{ integrationId, integrationName (null when the rule is gone), ruleEnabled (false when the rule is gone or its row cannot be parsed), ruleDirection, direction, sourceId, sourceUrl, marker, createdAt (ISO), failedJobs, jobs }`; resolve one with [`POST /api/integrations/:id/creation-intents/resolve`](#resolving-uncertain-remote-creations) or reject it with [`POST /api/integrations/:id/creation-intents/reject`](#post-apiintegrationsidcreation-intentsreject) (send its `marker` and `createdAt`). `items.links`: the row of [`GET /api/links`](#get-apilinks) (the same whitelist) plus `failedJobs` and `jobs`; unlike that list, `integrationName` is filled in for a rule whose row cannot be parsed. A job is `{ id, type, attempts, maxAttempts, retryBudget (null when it never retried), lastError, updatedAt (SQLite UTC text, YYYY-MM-DD HH:MM:SS), integrationId, integrationName (null when the rule is gone), direction, jiraKey, freshTicketId, jiraUrl, freshUrl, retryable, note }`; the entity ids are read from the payload on the server and the payload is never returned. `retryBudget` is the attempt limit its retries used, as in [`GET /api/queue`](#get-apiqueue). `jiraUrl` and `freshUrl` are the browser URLs of `jiraKey` and `freshTicketId` through the rule's connections, built as in [`GET /api/queue`](#get-apiqueue). Every stored error (backup, polling, missing record, job) is redacted as in `GET /api/queue`. A record URL is null when the connection is missing or its credentials cannot be read (encrypted rows without the key), and for a job of a rule whose configuration cannot be parsed.

**`retryable`** is true only for a `POLL_SYNC` job of an existing rule whose pair is neither `NEEDS_REVIEW` nor `MISSING_REMOTE`; the dashboard offers Retry only then. Otherwise `note` says why: "A manual push is not replayed from the Inbox; push the pair again from its row" (`MANUAL_SYNC`), "A resync is not replayed from the Inbox; the next sweep or a new resync runs the pair again" (`RESYNC_LINK`), "The deletion policy is not replayed from the Inbox; the next linked check runs it again, or retry the job on the Queue page" (`REMOTE_DELETION`), "Only scheduled sync jobs can be retried here" (another type), "The rule of this job no longer exists", "The rule of this job has invalid configuration; restore or delete the rule first" (its row cannot be parsed; the job's `integrationName` is still filled in), "Resume the pair instead; a retry fails while it needs review", "Push, retire or unlink the pair instead; a retry fails while a record is missing". [`POST /api/queue/:id/retry`](#post-apiqueueidretry) itself does not check this flag.

**Lists and order.** `items.intents`, `items.links` and `items.jobs` hold at most 100 entries each; `counts` stay exact. `system` follows the order of the kinds above, `rules` is sorted by name, `polling` by rule name and direction, `intents` oldest first, `links` in the order of `GET /api/links` (newest sync first), `jobs` newest update first.

**`unavailable`** names the groups whose evaluation failed. Such a group counts 0 and has an empty list; the server logs `Inbox group could not be evaluated` with the group, and the error never reaches the response. The `FAILED` jobs its intents or pairs would own then count as jobs of their own, so each one still counts once.

**Failed job groups (`view=groups`).** After a Jira required field changes, hundreds of records can fail with the same error while the `jobs` list holds only the newest 100. `GET /api/inbox?view=groups` adds `jobGroups`, the standalone `FAILED` jobs (the ones `counts.jobs` counts, not those a counted pair or creation intent owns, which stay under their owner) grouped by cause. It comes from the same evaluation as the counts, so without filters the groups' `jobs` add up to `counts.jobs`, and the counts and `total` are the same with or without the view.

| Parameter | Meaning |
|---|---|
| `view` | `groups`; required for every parameter below |
| `integrationId` | Only the groups of this rule |
| `direction` | `JIRA_TO_FRESH` or `FRESH_TO_JIRA` |
| `category` | `VALIDATION`, `AUTH`, `NOT_FOUND`, `RATE_LIMIT`, `UPSTREAM_OUTAGE`, `NETWORK_ERROR`, `CONFLICT` or `UNKNOWN` |
| `limit` | Groups per page, 1-200, default 50 |
| `offset` | Groups to skip, default 0 |

```json
{
  "jobGroups": {
    "total": 2, "jobs": 344, "limit": 50, "offset": 0,
    "items": [
      { "id": "9f2c41d07a3b5e68c0d1f4a2", "integrationId": "abc", "integrationName": "IT desk", "direction": "JIRA_TO_FRESH",
        "category": "VALIDATION",
        "cause": "HTTP 400 Field Validation Error: customfield_10050: Field 'customfield_10050' is required",
        "jobs": 342, "records": 342, "firstFailedAt": "2026-11-05 09:12:41", "lastFailedAt": "2026-11-05 14:10:03" },
      { "id": "c71e0b5d93a8f246e1b07d35", "integrationId": "abc", "integrationName": "IT desk", "direction": "FRESH_TO_JIRA",
        "category": "UNKNOWN", "cause": "No Jira transition to status Resolved",
        "jobs": 2, "records": 2, "firstFailedAt": "2026-11-05 13:58:20", "lastFailedAt": "2026-11-05 14:01:17" }
    ]
  }
}
```

- A group is one rule (`integrationId` of the job payload), direction, `category` and `cause`. `id` is the first 24 hex characters of a SHA-256 over them (over the job id for a job without error text), so it stays the same while they do.
- `category` is read from the template of the stored text that the error classifier wrote (`classifySyncError`): `VALIDATION`, `AUTH`, `NOT_FOUND`, `RATE_LIMIT`, `UPSTREAM_OUTAGE`, `NETWORK_ERROR`, `CONFLICT` or `UNKNOWN`. A thrown message without an HTTP status (a missing Jira transition, a record busy for too long, a fixed queue text) is `UNKNOWN`, as the classifier made it; the dashboard labels it "Other".
- The `No Jira transition to status …` cause of the example now comes only from sub-task transitions or from jobs that failed before JFSHD-214; a ticket's own Jira issue gets a `SKIPPED` entry instead.
- `cause` is the stored error redacted as `lastError` is, with creation markers and pairing signatures masked as `[marker]`, whitespace runs collapsed and what differs per record replaced: a Jira-key-shaped token by `<issue>`, `#123` by `#<id>`, a UUID by `<id>`, an email address by `<email>`, `JIRA_TO_FRESH 123` and `FRESH_TO_JIRA 123` by `… <id>`, the ` Retrying in Ns.` of a 429 dropped, `No Jira transition to status <S> for <KEY>` (with or without the ` (stopped at …)` part) cut to `No Jira transition to status <S>` and `Sync already in progress for <lock key>` to `Sync already in progress for <record>`. Field ids (`customfield_10050`, `cf_x`), status names, host names and every other number stay, so two required fields with the same HTTP status are two groups. A text with no known template groups only with an identical text; there is no catch-all bucket. A job whose stored error is null, empty or blank is a group of its own with `cause: null`.
- `jobs` is the exact number of the group's `FAILED` jobs. `records` is the number of distinct Jira keys, else Freshworks ticket ids, among them; a job that names neither counts alone. `firstFailedAt` and `lastFailedAt` (SQLite UTC text) are the oldest and the newest failure among the `FAILED` jobs still stored, so "first" means first available: retention (`RETENTION_FAILED_JOBS_DAYS`, default 30), dismissals and retries remove older ones.
- `jobGroups.total` is the number of groups matching the filters and `jobGroups.jobs` the number of jobs in them. `items` is one page, ordered by `jobs` descending, then `lastFailedAt` descending, then `id`.
- `jobGroups` is `null` when grouping threw (the server logs `Inbox job groups could not be built`), and also while the `jobs` group is in `unavailable` (it counts 0, and no grouping pass runs); the counts and the rest of the response are unaffected. Grouping runs only on request: [`GET /api/health/details`](#get-apihealthdetails) never groups.
- The groups add no action. Retry and Dismiss stay per job ([`POST /api/queue/:id/retry`](#post-apiqueueidretry) and [`DELETE /api/queue/:id`](#delete-apiqueueid)), and there is no retry or dismiss of a whole group.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" http://localhost:3000/api/inbox
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/inbox?view=groups&category=VALIDATION&limit=20"
```

---

### GET /api/inbox/job-groups/:groupId

The jobs of one [failed job group](#get-apiinbox) of the Inbox, newest first, for the dashboard's **Show jobs** drill-down. `groupId` is the `id` of a group (24 lowercase hex characters). Requires the management token; it is read-only, makes no provider call and, like every GET route, is not written to the admin audit log.

| Parameter | Meaning |
|---|---|
| `limit` | Jobs per page, 1-200, default 50 |
| `offset` | Jobs to skip, default 0 |
| `record` | Only the jobs of one record: a Jira key (matched upper-cased) or a Freshworks ticket id, with or without `#` |

```json
{
  "checkedAt": "2026-11-05T14:30:00.000Z",
  "group": {
    "id": "9f2c41d07a3b5e68c0d1f4a2", "integrationId": "abc", "integrationName": "IT desk", "direction": "JIRA_TO_FRESH",
    "category": "VALIDATION", "cause": "HTTP 400 Field Validation Error: customfield_10050: Field 'customfield_10050' is required",
    "jobs": 342, "records": 342, "firstFailedAt": "2026-11-05 09:12:41", "lastFailedAt": "2026-11-05 14:10:03"
  },
  "total": 342, "limit": 50, "offset": 0,
  "jobs": [{ "id": "JOB_ID", "type": "POLL_SYNC", "attempts": 5, "maxAttempts": 5, "retryBudget": 5,
    "lastError": "HTTP 400 Field Validation Error: customfield_10050: Field 'customfield_10050' is required",
    "updatedAt": "2026-11-05 14:10:03", "integrationId": "abc", "integrationName": "IT desk", "direction": "JIRA_TO_FRESH",
    "jiraKey": "ITSM-342", "freshTicketId": null, "jiraUrl": "https://example.atlassian.net/browse/ITSM-342", "freshUrl": null,
    "retryable": true, "note": null }]
}
```

- `group` is the group as `jobGroups.items` lists it, evaluated now, and `null` when no standalone `FAILED` job has that id any more (every job was retried, dismissed or purged, or is now listed under a pair or creation intent); `total` is then 0 and `jobs` empty. The group holds exactly the jobs `GET /api/inbox` counts in `counts.jobs`: the jobs a counted pair or creation intent owns are left out, as there. The page is evaluated like `GET /api/inbox?view=groups`, so a pair or creation group that could not be evaluated there is unavailable here too and its jobs belong to the standalone group.
- `total` is the number of the group's jobs that match `record` (`group.jobs` without it). `jobs` are the same rows as `items.jobs` of `GET /api/inbox`, with `retryable` and `note` unchanged, newest update first.
- An invalid `groupId`, an unknown parameter or an invalid value returns 400 `{ "error": "Invalid job group query" }`. The route returns 503 `{ "error": "Database is not responding" }` like `GET /api/inbox`.
- Cost: each request evaluates the Inbox and runs exactly three passes over the standalone `FAILED` jobs (the group, the count, the page), about 150 ms each for 10,000 failed jobs with 1 KB errors. Nothing is stored between requests.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/inbox/job-groups/9f2c41d07a3b5e68c0d1f4a2?record=ITSM-342"
```

---

### GET /api/metrics

Prometheus text exposition format 0.0.4 (`Content-Type: text/plain; version=0.0.4; charset=utf-8`). Requires the management token. Gauges are computed from SQLite at scrape time; counters live in memory and reset on restart.

| Metric | Type | Labels |
|---|---|---|
| `sync_hub_up` | gauge | none |
| `sync_hub_maintenance_paused` | gauge | none (1 while every rule is held: the maintenance pause, or a window without a connection; a window of one connection leaves it 0) |
| `sync_hub_maintenance_resumed_timestamp_seconds` | gauge | none (Unix time the last maintenance pause or window ended, of any connection; 0 before the first one) |
| `sync_hub_maintenance_windows_awaiting_resume` | gauge | none (windows with a manual end, of every rule or of one connection, that are past their planned end and hold sync until an operator resumes it) |
| `sync_hub_database_size_bytes` | gauge | `file` (`main`: allocated pages of the SQLite file; `wal`: write-ahead log, omitted for an in-memory database or when the file does not exist) |
| `sync_hub_queue_jobs` | gauge | `status`, `type` |
| `sync_hub_queue_oldest_due_job_age_seconds` | gauge | none (while maintenance holds only some rules, their jobs do not count) |
| `sync_hub_integrations` | gauge | `enabled` |
| `sync_hub_integration_info` | gauge | `integration_id`, `name` |
| `sync_hub_integration_active` | gauge | `integration_id` (1 when enabled, both connections assigned, inside the operating schedule and not held for maintenance) |
| `sync_hub_sync_links` | gauge | none |
| `sync_hub_polling_last_success_timestamp_seconds` | gauge | `integration_id`, `direction` |
| `sync_hub_polling_error` | gauge | `integration_id`, `direction` |
| `sync_hub_polling_checkpoint_timestamp_seconds` | gauge | `integration_id`, `direction` (Unix time of the checkpoint) |
| `sync_hub_rate_limit_pause_remaining_seconds` | gauge | `connection_id` (one series per connection, 0 when its site is not paused) |
| `sync_hub_trace_store_bytes` | gauge | `file` (`main`: the debug trace file; `wal`: its write-ahead log, omitted when unknown). Only while the trace store is open |
| `sync_hub_backup_last_success_timestamp_seconds` | gauge | none |
| `sync_hub_queue_job_outcomes_total` | counter | `type`, `outcome` (`completed`, `failed`, `retried`, `deferred`) |
| `sync_hub_rate_limit_pauses_total` | counter | `connection_id` (an untagged 429 counts on each connection of the integration) |

`sync_hub_integrations`, `sync_hub_integration_info` and `sync_hub_integration_active` cover only the integrations whose stored configuration can be parsed; a row that cannot be parsed is left out of them and reported by `GET /api/health/details` as a `rules` problem.

`sync_hub_polling_last_success_timestamp_seconds`, `sync_hub_polling_error` and `sync_hub_polling_checkpoint_timestamp_seconds` have one series per direction that a parsed integration polls (both for a bidirectional rule, one for a one-way rule), the same directions `GET /api/health/details` checks. `time()` minus the checkpoint gauge is the discovery lag: during a catch-up after a partial scan the last success is fresh while the checkpoint stays behind. A direction dropped from a rule is no longer exported, and neither are the polling states of a row that cannot be parsed. The series are exported whether or not the integration is enabled, has connections or is inside its schedule; join `sync_hub_integration_active` for that, as the [suggested alerts](deployment.md#monitoring) do.

`failed` means a job moved to FAILED, `retried` means it was rescheduled and consumed an attempt, `deferred` means it was postponed without consuming one (429 pause of its connection, schedule deferral, missing connections, a connection that cannot be read, or another run holding the same record or pair: `RecordBusyError`). A deferral records its reason and kind on the job (`lastDeferral` in [`GET /api/queue`](#get-apiqueue)) and never overwrites `last_error`. Maintenance counts no outcome: the worker claims no held job while it lasts.

The `sync_hub_polling_*` gauges and `sync_hub_queue_oldest_due_job_age_seconds` do not count from the end of a maintenance, unlike `GET /api/health/details`: the queue age is the raw wait of the jobs it covers (all jobs while every rule is held). Silence alerts built on them with `unless on() sync_hub_maintenance_paused == 1` while everything is held, with a join on `sync_hub_integration_active == 1` for the rules a window holds, and with `unless on() (time() - sync_hub_maintenance_resumed_timestamp_seconds < 900)` for the 15 minutes after an end that health gives the backlog (see [Deployment](deployment.md#monitoring)).

```text
# HELP sync_hub_up Whether the SQLite database answers queries (1) or not (0).
# TYPE sync_hub_up gauge
sync_hub_up 1
# HELP sync_hub_queue_jobs Queue jobs by status and type.
# TYPE sync_hub_queue_jobs gauge
sync_hub_queue_jobs{status="PENDING",type="POLL_SYNC"} 3
sync_hub_queue_jobs{status="FAILED",type="POLL_SYNC"} 1
# HELP sync_hub_polling_error Whether the last polling cycle failed (1) or not (0).
# TYPE sync_hub_polling_error gauge
sync_hub_polling_error{integration_id="abc",direction="JIRA_TO_FRESH"} 0
```

Prometheus scrape configuration:

```yaml
scrape_configs:
  - job_name: sync-hub
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/sync-hub-token
    static_configs:
      - targets: ['sync-hub:3000']
```

---

### POST /api/login

Validates the management token, creates a server-side session in SQLite, and sets the `sync_hub_session` `HttpOnly` cookie. Requires a matching same-origin `Origin` header (`403` otherwise) and shares the 20-failure/5-minute IP rate limiter. A successful login is written to the [admin audit log](#get-apiauditadmin) (`session.login`, actor `session:` and the first 8 hex characters of the new session's hash); a failed one is not. With `ALLOW_INSECURE_LOCAL=true` no session is created and nothing is recorded.

- **Method**: `POST`
- **Path**: `/api/login`
- **Authentication**: Public (rate-limited, same-origin `Origin` required)
- **Request Body**: `{ "token": "<MANAGEMENT_API_TOKEN>" }`

#### Response (200 OK)

```json
{
  "authenticated": true,
  "expiresAt": "2026-11-26T12:00:00.000Z"
}
```

---

### POST /api/logout

Idempotently revokes the current session in SQLite (if present) and clears the `sync_hub_session` cookie. Requires a matching same-origin `Origin` header (`403` otherwise). Only a logout that revoked a stored session is written to the [admin audit log](#get-apiauditadmin) (`session.logout`, actor from the revoked session's hash), so a request with an invented cookie writes nothing.

- **Method**: `POST`
- **Path**: `/api/logout`
- **Authentication**: None required (same-origin `Origin` required)

#### Response (200 OK)

```json
{
  "ok": true
}
```

---

### GET /api/session

Returns the active authentication mode for the current request (`session`, `bearer`, or `insecure_local`) and whether dashboard logout is applicable (`canLogout`).

- **Method**: `GET`
- **Path**: `/api/session`

#### Response (200 OK)

```json
{
  "authenticated": true,
  "mode": "session",
  "canLogout": true
}
```

---

### GET /api/stats

Returns consolidated statistics across synced entities, active queue jobs, historical sync logs, and active integration configurations.

- **Method**: `GET`
- **Path**: `/api/stats`
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

| Field | Type | Description |
|---|---|---|
| `syncLinksCount` | number | Total number of linked Jira Issue ⟷ Freshworks Ticket pairs |
| `syncedTasksCount` | number | Total number of linked Jira Sub-tasks ⟷ Freshworks child Tasks |
| `queuePendingCount` | number | Count of jobs currently `PENDING` or `PROCESSING` in the queue |
| `queueFailedCount` | number | Count of permanently failed jobs, including fatal errors stopped before exhausting attempts |
| `successLogsCount` | number | Total sync executions logged with `SUCCESS` status |
| `errorLogsCount` | number | Total sync executions logged with `FAILED` status |
| `activeIntegrationsCount` | number | Count of integration rules currently enabled (`enabled = 1`) |

```json
{
  "syncLinksCount": 412,
  "syncedTasksCount": 85,
  "queuePendingCount": 2,
  "queueFailedCount": 0,
  "successLogsCount": 1845,
  "errorLogsCount": 3,
  "activeIntegrationsCount": 4
}
```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET http://localhost:3000/api/stats
```

---

### GET /api/stats/daily

Returns per-day aggregates of the sync log for the last `days` UTC calendar days, for the dashboard charts. Days without log entries are zero-filled.

All callers share one count, and a shorter period gets the last days of a longer one. The count is kept for 50 times the time it took, for a minute at most and never past midnight UTC. It reads every log entry of its days: in the [benchmark](performance.md) a count of 14 days is kept for about a second with 10,000 pairs and for 13 seconds with 100,000, one of 30 or 90 days for more than twice as long. So on a large installation today's numbers can be up to a minute behind Activity logs. No parameter forces a new count, except `days` when it asks for more days than the kept count has.

- **Method**: `GET`
- **Path**: `/api/stats/daily`
- **Query Parameters**: `days` (integer 1-90, default 14)
- **Request Body**: None

#### Response (200 OK)

`days` holds exactly the requested number of entries, oldest first; the last entry is today (UTC). A day is `date(created_at)` of the log entry.

| Field | Type | Description |
|---|---|---|
| `date` | string | UTC calendar day, `YYYY-MM-DD` |
| `runs` | number | Distinct log runs with an entry that day |
| `failedRuns` | number | Runs whose latest attempt has a `FAILED` entry (the run status Activity logs show), each counted on the day of its newest entry; a run that succeeded on a retry is not failed on any day |
| `syncedItems` | number | Distinct records (Jira key, else Freshworks id) with a `SUCCESS` entry that day |
| `syncs` | number | Entries with `SUCCESS` or `FAILED` status |
| `failedSyncs` | number | Entries with `FAILED` status |
| `jiraToFresh` | number | Distinct runs in the Jira to Freshworks direction |
| `freshToJira` | number | Distinct runs in the Freshworks to Jira direction |

```json
{ "days": [ { "date": "2026-11-07", "runs": 0, "failedRuns": 0, "syncedItems": 0, "syncs": 0, "failedSyncs": 0, "jiraToFresh": 0, "freshToJira": 0 } ] }
```

An out-of-range or non-integer `days` returns `400` with `{ "error": "Invalid stats query" }`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/stats/daily?days=7"
```

---

### GET /api/stats/queue-hourly

Returns the queue jobs finished in each of the last 24 UTC hours, for the throughput chart on the Queue page. Hours without finished jobs are zero-filled.

- **Method**: `GET`
- **Path**: `/api/stats/queue-hourly`
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

`hours` holds 24 entries, oldest first; the last entry is the current (partial) hour. A job is counted in the hour of its `updated_at`. COMPLETED jobs are purged after the completed-job retention (`RETENTION_COMPLETED_JOBS_HOURS`, 24 h by default), so a shorter retention leaves the older hours empty; FAILED jobs that were retried or dismissed are no longer counted.

| Field | Type | Description |
|---|---|---|
| `hour` | string | Start of the UTC hour, `YYYY-MM-DDTHH:00:00Z` |
| `completed` | number | Jobs with status `COMPLETED` updated in that hour |
| `failed` | number | Jobs with status `FAILED` updated in that hour |

```json
{ "hours": [ { "hour": "2026-11-30T11:00:00Z", "completed": 202, "failed": 0 } ] }
```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/stats/queue-hourly"
```

---

### GET /api/polling/status

Returns `{ "states": PollingState[] }` for initialized integration/direction checkpoints. Requires management authentication. Each state contains `integrationId`, `direction`, `cursor`, `nextRunAt`, and optional `lastCompletedAt`, `lastReconciledAt` (last sweep of active linked pairs), `lastClosedReconciledAt` (last sweep of closed linked pairs), `lastError`, and `lastScan` (`FULL` or `PARTIAL`, how the last completed cycle read its window; absent until a cycle completes after it was first recorded). This reports discovery progress, not completion of queued destination writes. See [Scheduled Synchronization](polling.md#status-and-failures).

---

## Connections

A connection is a named set of Jira or Freshworks credentials. Each integration rule references one Jira connection (`jiraConnectionId`) and one Freshworks connection (`freshConnectionId`). Credentials are stored in the `connections` table, encrypted when `SETTINGS_ENCRYPTION_KEY` is set. The API never returns `apiToken` or `apiKey`. See [Configuration](configuration.md#21-connections). All endpoints require management authentication.

The earlier `GET/POST /api/settings/jira` and `GET/POST /api/settings/fresh` endpoints were removed.

### GET /api/connections

Lists connections, oldest first.

- **Method**: `GET`
- **Path**: `/api/connections`
- **Query Parameters**: `type` (optional): `jira` or `fresh`. Any other value or any other parameter returns `400` with `{ "error": "Invalid connections query" }`.
- **Request Body**: None

#### Response (200 OK)

```json
{
  "connections": [
    {
      "id": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
      "name": "Company Jira",
      "type": "jira",
      "createdAt": "2026-11-01T09:00:00.000Z",
      "updatedAt": "2026-11-01T09:00:00.000Z",
      "usedBy": [
        { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice" }
      ],
      "config": {
        "baseUrl": "https://company.atlassian.net",
        "email": "sync-bot@company.com",
        "serviceAccountId": "557058:c3029f62-8172-4d04-bf83-f8ac80234a91"
      }
    },
    {
      "id": "9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01",
      "name": "Company Freshservice",
      "type": "fresh",
      "createdAt": "2026-11-01T09:05:00.000Z",
      "updatedAt": "2026-11-01T09:05:00.000Z",
      "usedBy": [],
      "config": {
        "platform": "freshservice",
        "domain": "company.freshservice.com",
        "serviceAgentId": 19000123456,
        "dateTimezone": "Europe/Copenhagen"
      }
    }
  ]
}
```

`usedBy` lists the integrations (`id`, `name`) that reference the connection, in the order of the rule list (newest first). `config` carries only the non-secret fields.

A connection whose stored configuration cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or it does not decrypt or parse, or lacks a required field: `baseUrl`, `email` or `apiToken` of a Jira connection, `domain` or `apiKey` of a Freshworks one) does not fail the list: it is listed in its place, also with `?type=`, without `config` and with `unreadable: true` and the reason as `error`:

```json
{
  "id": "5b7e2c90-4d1f-4a3b-8c6e-2f9a1b0d7e44",
  "name": "Old Jira",
  "type": "jira",
  "createdAt": "2026-10-01T09:00:00.000Z",
  "updatedAt": "2026-10-01T09:00:00.000Z",
  "usedBy": [
    { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice" }
  ],
  "unreadable": true,
  "error": "Jira connection \"Old Jira\" (5b7e2c90-4d1f-4a3b-8c6e-2f9a1b0d7e44) cannot be read: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab"
}
```

`error` is a fixed text built from the row, never the stored value. For a configuration that does not decrypt or parse, or lacks a required field, it ends `cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup` (`Freshworks connection …` for a Freshworks connection). Such a connection cannot be tested ([`409`](#post-apiconnectionsidtest)); its configuration can be replaced with [`PUT /api/connections/:id`](#put-apiconnectionsid), or it can be deleted ([Project Pitfalls §25](project-pitfalls.md)).

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/connections?type=jira"
```

---

### POST /api/connections

Tests the credentials against the provider (Jira `/rest/api/3/myself`; Freshworks `/api/v2/agents/me`, with a ticket-fields fallback) and, only if the test succeeds, saves a new connection. When `serviceAccountId` (Jira) or `serviceAgentId` (Freshworks) is omitted it is filled in from the authenticated user/agent.

- **Method**: `POST`
- **Path**: `/api/connections`
- **Headers**: `Content-Type: application/json`

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `type` | string | **Yes** | `"jira"` or `"fresh"` |
| `name` | string | **Yes** | Display name, 1-120 characters |
| `config` | object | **Yes** | Credentials; fields depend on `type`, see below |

`config` for `type: "jira"`:

| Field | Type | Required | Description |
|---|---|---|---|
| `baseUrl` | string | **Yes** | Jira URL. By default only `https://*.atlassian.net` or `*.jira.com`; set `ALLOW_CUSTOM_PROVIDER_HOSTS=true` for self-hosted hosts |
| `email` | string | **Yes** | Account email for basic authentication |
| `apiToken` | string | **Yes** | Atlassian API token |
| `serviceAccountId` | string | No | Atlassian Account ID of the bot, used to detect and prevent copied comment echoes. Resolved automatically when omitted |
| `apiGateway` | boolean | No | Scoped API token / service account: the cloud ID is read from `<baseUrl>/_edge/tenant_info` (HTTPS `*.atlassian.net` only), stored as `cloudId` and every REST call goes through `https://api.atlassian.com/ex/jira/{cloudId}`. A failure returns `400 { "error": "Could not resolve the Jira cloud ID: …" }` before the credential test. A `cloudId` sent in the body is ignored |

`config` for `type: "fresh"`:

| Field | Type | Required | Description |
|---|---|---|---|
| `domain` | string | **Yes** | Freshworks domain (e.g. `company.freshservice.com` or `company.freshdesk.com`); a full URL is reduced to its host. By default only `*.freshservice.com` or `*.freshdesk.com`. The platform must match the domain: a `*.freshdesk.com` domain needs `platform: "freshdesk"` and a `*.freshservice.com` domain `platform: "freshservice"`, otherwise `400` with the error under `details.fields['config.platform']` (`This domain is a Freshdesk account; choose the Freshdesk platform`, or the Freshservice equivalent). Custom hosts (`ALLOW_CUSTOM_PROVIDER_HOSTS=true`) are not checked. An omitted `platform` is `freshservice`, so a request for a `*.freshdesk.com` domain must name it |
| `apiKey` | string | **Yes** | Freshworks API key |
| `platform` | string | No | `"freshservice"` or `"freshdesk"` (default `"freshservice"`) |
| `serviceAgentId` | number | No | ID of the bot agent in Freshworks to suppress copied comment echoes; also the requester of tickets created from Jira unless a mapping supplies `requester_id`/`email` (creation fails without it). Resolved automatically when omitted |
| `dateTimezone` | string \| null | No | IANA [time zone of dates](configuration.md#time-zone-of-dates), such as `Europe/Copenhagen`; a fixed offset or unknown name returns `400` under `details.fields['config.dateTimezone']`. `null` or `""` means UTC. On `PUT`, omitting it keeps the stored value |

```json
{
  "type": "jira",
  "name": "Company Jira",
  "config": {
    "baseUrl": "https://company.atlassian.net",
    "email": "sync-bot@company.com",
    "apiToken": "ATATT3xFfGF0exampletoken1234567890abcdef"
  }
}
```

#### Responses

- **201 Created**: Credentials verified and the connection saved. `user` is present for Jira connections, `agent` for Freshworks connections.
  ```json
  {
    "success": true,
    "connection": {
      "id": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
      "name": "Company Jira",
      "type": "jira",
      "createdAt": "2026-11-01T09:00:00.000Z",
      "updatedAt": "2026-11-01T09:00:00.000Z",
      "usedBy": [],
      "config": {
        "baseUrl": "https://company.atlassian.net",
        "email": "sync-bot@company.com",
        "serviceAccountId": "557058:c3029f62-8172-4d04-bf83-f8ac80234a91"
      }
    },
    "user": {
      "accountId": "557058:c3029f62-8172-4d04-bf83-f8ac80234a91",
      "emailAddress": "sync-bot@company.com",
      "displayName": "Jira Freshworks Sync Bot",
      "active": true
    }
  }
  ```
- **400 Bad Request**: Invalid body (`{ "error": "Invalid request body", "details": { ... } }`, where `details.fields` names each failing field by its full path, e.g. `config.baseUrl`; see [Standard Error Format](#standard-error-format)) or the credential test failed; nothing is saved.
  ```json
  {
    "error": "Connection failed: Client error - 401 Unauthorized"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/connections \
  -H "Content-Type: application/json" \
  -d '{
    "type": "fresh",
    "name": "Company Freshservice",
    "config": {
      "platform": "freshservice",
      "domain": "company.freshservice.com",
      "apiKey": "f8a9d1c3b4e5f6a7b8c9d0e1f2",
      "serviceAgentId": 19000123456
    }
  }'
```

---

### PUT /api/connections/:id

Updates a connection and re-tests the merged credentials before saving. A blank or omitted `apiToken` / `apiKey` keeps the stored secret only while the credential target is unchanged (Jira: `baseUrl` and `email`, compared case-insensitively and ignoring trailing slashes; Freshworks: `domain` and `platform`). Changing the target without supplying a new secret returns `400` before any provider call, with the error under `details.fields['config.apiToken']` / `['config.apiKey']`, so the stored secret never reaches a different site. (A Jira `cloudId` is resolved from `baseUrl`, so the API gateway route reaches the same site as the URL.) The type of a connection cannot be changed, so `config` must use the fields of the stored type. The `config` object replaces the stored one (apart from the secret and an omitted `dateTimezone`), so resend `serviceAccountId` / `serviceAgentId` to keep a custom value; when it is omitted it is resolved again from the authenticated user. A Jira `serviceAccountId` that is unchanged while `email` changes is also resolved again, since another account has another `accountId`. Resend `apiGateway: true` to keep a scoped-token connection on the gateway: without it `cloudId` is dropped. The cloud ID is read after the `400` and `409` checks, right before the credential test.

**A connection whose configuration cannot be read** (listed with `unreadable: true` by [`GET /api/connections`](#get-apiconnections)) gets the same request body, but the body replaces its whole configuration: nothing stored is reused. `config` uses the fields of the connection's type and must carry the secret; a blank or omitted `apiToken` / `apiKey` returns `400` before any provider call (bodies under Responses below). Because its old site cannot be compared with the new one, a connection with sync links or non-rejected creation intents needs `confirmSiteChange: true` even for the same site (`409` with `requiresConfirmation` otherwise, also before any provider call); confirm only if it is the site those records were synchronized with. Then `apiGateway: true` resolves the cloud ID as usual, the credentials are tested (`400` when either fails, nothing changed) and one transaction writes the configuration. `serviceAccountId` / `serviceAgentId` come from the body or are filled in from the authenticated user/agent, as for a new connection, so enter the old bot ID when the test does not sign in as the bot. An omitted `name` keeps the current one. Without `SETTINGS_ENCRYPTION_KEY` the replacement is stored in plaintext, like every write without the key, and encrypted at the next start with the key. After the replacement the connection's links count for the new site in the same-site check ([Project Pitfalls §18, §25](project-pitfalls.md)).

- **Method**: `PUT`
- **Path**: `/api/connections/:id`
- **Path Parameters**: `id` (string, required): connection UUID
- **Headers**: `Content-Type: application/json`

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | New display name (1-120 characters); omitted keeps the current name |
| `config` | object | **Yes** | Same fields as in `POST /api/connections`, except the secret is optional (required when the stored configuration cannot be read) |
| `confirmSiteChange` | boolean | No | Set `true` to confirm moving a connection that has synchronized records to a different site (Jira: `baseUrl`; Freshworks: `domain` or `platform`), or replacing the configuration of such a connection when it cannot be read |

```json
{
  "name": "Company Jira (rotated token)",
  "config": {
    "baseUrl": "https://company.atlassian.net",
    "email": "sync-bot@company.com",
    "apiToken": ""
  }
}
```

#### Responses

- **200 OK**: `{ "success": true, "connection": { ... }, "user": { ... } }` (`agent` instead of `user` for Freshworks). `connection` has the shape returned by `GET /api/connections`.
- **400 Bad Request**: Invalid body, or `Connection failed: ...` when the merged credentials do not authenticate (nothing is changed). Replacing a configuration that cannot be read without its secret returns (`Enter the API key: …` under `config.apiKey` for Freshworks):
  ```json
  {
    "error": "Invalid request body",
    "details": {
      "formErrors": [],
      "fieldErrors": { "config": ["Enter the API token: the stored configuration of this connection cannot be read"] },
      "fields": { "config.apiToken": ["Enter the API token: the stored configuration of this connection cannot be read"] }
    }
  }
  ```
- **404 Not Found**: `{ "error": "Connection not found" }`, also returned when the connection was deleted while its credentials were being verified (it is never re-created).
- **409 Conflict**: `{ "error": "This connection already has synchronized records; ...", "requiresConfirmation": true, "usedBy": [{ "id": "…", "name": "…" }] }` (`usedBy`: the rules that use the connection at that moment) when the site changes (Jira `baseUrl`, compared case-insensitively and ignoring trailing slashes; Freshworks `domain` or `platform`; `email` is not part of it) while the connection has sync links or non-rejected creation intents, and `confirmSiteChange` is not `true`. The check runs after the secret check and before any provider call. Resend the request with `confirmSiteChange: true` only if it is the same site under a new address, since existing links would otherwise pair with unrelated records. Credential-only edits (name, email, secret, `serviceAccountId` / `serviceAgentId`) are never affected.
- **409 Conflict** (replacing a configuration that cannot be read): when the connection has sync links or non-rejected creation intents and `confirmSiteChange` is not `true`, checked before any provider call and again in the transaction (records gained meanwhile):
  ```json
  {
    "error": "This connection has synchronized records, and its stored configuration cannot be read, so the new site cannot be compared with the old one. Confirm only if it is the site those records were synchronized with.",
    "requiresConfirmation": true,
    "usedBy": [
      { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice" }
    ]
  }
  ```
  `{ "error": "Connection was modified concurrently; retry the update" }` when the connection can be read by the time the transaction runs (another replacement got there first); nothing is written.

Changing the credentials of a connection takes effect for all integrations that use it. The in-process client for that connection is rebuilt on the next sync.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X PUT http://localhost:3000/api/connections/3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11 \
  -H "Content-Type: application/json" \
  -d '{ "config": { "baseUrl": "https://company.atlassian.net", "email": "sync-bot@company.com", "apiToken": "ATATT3xFfGF0newtoken..." } }'
```

---

### DELETE /api/connections/:id

Deletes a connection that no integration references, and with it the maintenance windows of that connection.

- **Method**: `DELETE`
- **Path**: `/api/connections/:id`
- **Request Body**: None

#### Responses

- **200 OK**: `{ "success": true }`
- **404 Not Found**: `{ "error": "Connection not found" }`
- **409 Conflict**: an integration still references the connection. Nothing is deleted.
  ```json
  {
    "error": "Connection is used by integrations: ITSM Incidents ⟷ Freshservice",
    "usedBy": [
      { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice" }
    ]
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X DELETE http://localhost:3000/api/connections/9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01
```

---

### GET /api/connections/:id/dependencies

What depends on a connection, to look at before its credentials are rotated or its configuration is changed (**Used by** on the Connections tab). Reads local data only: no provider is called and nothing is changed.

- **Method**: `GET`
- **Path**: `/api/connections/:id/dependencies`
- **Request Body**: None

#### Responses

- **200 OK**, also for a connection that cannot be read:
  ```json
  {
    "connectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
    "generatedAt": "2026-12-24T10:00:00.000Z",
    "rules": [
      { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice", "enabled": true, "direction": "BIDIRECTIONAL",
        "links": 14, "jobs": { "pending": 3, "processing": 0, "failed": 1 } }
    ],
    "sameSite": [
      { "id": "5b7e2c90-4d1f-4a3b-8c6e-2f9a1b0d7e44", "name": "Old Jira", "siteUnknown": true, "usedBy": [] }
    ]
  }
  ```
- **404 Not Found**: `{ "error": "Connection not found" }`

`rules` are the rules that reference this connection's id, enabled or not, in the order of the rule list. `links` counts synced pairs, one per pair whatever its directions. `jobs` counts the rule's queue jobs as `GET /api/queue?status=…&integrationId=…` lists them; completed jobs are history and are left out. A rule whose configuration cannot be parsed has `unreadable: true` and exact counts.

`sameSite` lists the other connections of the same type to the same site ([Project Pitfalls §18](project-pitfalls.md)) with the rules that use them; those rules do not depend on this connection. `siteUnknown: true` marks one whose configuration cannot be read, so it only counts as the same site. `sameSite` is `null`, not an empty list, when this connection's own configuration cannot be read.

A connection can need `confirmSiteChange` ([`PUT`](#put-apiconnectionsid)) with no pairs here: non-rejected creation intents count as synchronized records too.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" http://localhost:3000/api/connections/3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11/dependencies
```

---

### POST /api/connections/:id/test

Re-tests the stored credentials of a connection against the provider. Nothing is changed.

- **Method**: `POST`
- **Path**: `/api/connections/:id/test`
- **Request Body**: None

#### Responses

- **200 OK**: `{ "success": true, "user": { ... } }` for Jira, `{ "success": true, "agent": { ... } }` for Freshworks.
- **400 Bad Request**: `{ "error": "Connection failed: ..." }`
- **404 Not Found**: `{ "error": "Connection not found" }`
- **409 Conflict**: the stored configuration cannot be read, so there is nothing to test and no provider is called: `{ "error": "Jira connection \"<name>\" (<id>) cannot be read: …" }` (or `Freshworks connection …`; the `error` of the [unreadable row](#get-apiconnections)). Replace the configuration with [`PUT /api/connections/:id`](#put-apiconnectionsid).

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/connections/3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11/test
```

---

### POST /api/connections/:id/diagnostics

Checks what a connection can do with the reads the sync makes, one row per step. Strictly read-only: nothing is written to Jira or Freshworks, no job, log or link is created, nothing is stored and the request is not audited (the one local effect is that of any HTTP 429, the pause of its site). The one `POST` it sends to a provider is Jira's issue search, which only reads ([Project Pitfalls §52](project-pitfalls.md)).

- **Method**: `POST`
- **Path**: `/api/connections/:id/diagnostics`
- **Request Body** (optional; at most one of the two members):

| Field | Type | Description |
| :--- | :--- | :--- |
| `integrationId` | string | A rule that uses this connection. Its project and issue type (Jira) or workspace (Freshservice; ignored on Freshdesk) scope the checks |
| `projectKey` | string | Jira connections only: a project key (`^[A-Za-z][A-Za-z0-9_]*$`) |

#### Responses

- **200 OK**, also when checks failed, because each failure is a row:

```json
{
  "connectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
  "connectionUpdatedAt": "2026-12-23T09:00:00.000Z",
  "provider": "jira",
  "apiGateway": false,
  "context": { "integrationId": null, "integrationName": null, "projectKey": "PROJ", "issueType": null, "workspaceId": null },
  "startedAt": "2026-12-23T10:00:00.000Z",
  "finishedAt": "2026-12-23T10:00:02.000Z",
  "requests": 8,
  "pausedUntil": null,
  "checks": [
    { "id": "auth", "title": "Sign in", "kind": "read", "status": "CONFIRMED", "httpStatus": null,
      "explanation": "Jira accepted the credentials.", "nextAction": null, "durationMs": 210, "checkedAt": "2026-12-23T10:00:00.210Z" },
    { "id": "fields", "title": "Field catalogue", "kind": "read", "status": "DENIED", "httpStatus": 403,
      "explanation": "Access was refused (HTTP 403).", "nextAction": "Give the account access to Jira on this site, then check again",
      "durationMs": 180, "checkedAt": "2026-12-23T10:00:01.400Z" }
  ]
}
```

`provider` is `jira`, `freshservice` or `freshdesk`. `connectionUpdatedAt` is the connection's `updatedAt` at the time of the run, so a result of an earlier configuration can be dropped. `durationMs` and `checkedAt` are null for a row that sent no request (write rows, the issue type, what a product lacks, skipped steps). Every text is fixed by Sync Hub: no provider text, record content, ticket id or credential is returned.

| `status` | Meaning |
| :--- | :--- |
| `CONFIRMED` | The provider answered the read with data the sync can read |
| `DENIED` | HTTP 401 or 403 (a suspended Freshworks account, 403 `account_suspended`, is named as such), or Jira's 404 for a project (it does not exist, or the account may not browse it). A write row: Jira reports that the permission is missing |
| `UNSUPPORTED` | The product lacks the operation, the plan lacks the feature (403 `require_feature`), or the site has no such endpoint (404, 405, 410, 501) |
| `TEMPORARY` | HTTP 429, 408 or 5xx, a timeout or a network error: nothing is known about access |
| `UNEXPECTED` | Any other answer, or one in a shape the sync cannot read (for example a login page with HTTP 200) |
| `UNCONFIRMED` | A read cannot prove it: an empty list (the account may see nothing), Freshworks write rights, or Jira write permissions of a scoped token |
| `NOT_RUN` | Not checked, for the reason in `explanation` |

**Steps**, in this order, one after another:

- **Jira**: `auth`, `project` (with a project) or `projects`, `issueType` (with a rule), `search`, `statuses`, `fields`, `priorities`, `createScreen` (with a rule), `assignableUsers`, `permissions`, then the write rows `write.createIssues`, `write.editIssues`, `write.assignIssues`, `write.transitions`, `write.comments`, `write.attachments`, `write.links`, read from `permissions`. Without a project, `statuses`, `assignableUsers` and `permissions` are `NOT_RUN`.
- **Freshworks**: `auth`, `tickets`, `conversations` (of the ticket `tickets` listed), `ticketFilter`, `ticketFields`, `agents`, `groups`, `departments`, `workspaces`, `companies`, then `write.tickets`, `write.notes`, `write.tasks`, which are never tried.

**Limits**: at most 14 requests per run, no new request 60 seconds after the start, 10 seconds without data and 5 MiB per request, a request still in flight after those 60 seconds is ended (`TEMPORARY`), one run per connection at a time. After a 401 of the sign-in (a Jira connection without the API gateway, or any Freshworks one), or a temporary failure of the sign-in, the later reads are `NOT_RUN`. On the gateway a 401 does not stop the run, because it also means a missing token scope. A 429 pauses the site as for a sync request, sets `pausedUntil` and ends the run's requests; while a site is paused, a run sends none.

- **400 Bad Request**: an invalid body; `projectKey` for a Freshworks connection (`projectKey applies to Jira connections only`); a rule that uses another connection (`The rule does not use this Jira connection` / `… Freshworks connection`).
- **404 Not Found**: `{ "error": "Connection not found" }` or `{ "error": "Integration not found" }`
- **409 Conflict**: the stored configuration of the connection cannot be read (the same `error` as [`/test`](#post-apiconnectionsidtest), before any request); `Integration <id> has invalid configuration`; `Diagnostics of this connection are already running`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H 'Content-Type: application/json' \
  -X POST http://localhost:3000/api/connections/3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11/diagnostics \
  -d '{ "projectKey": "PROJ" }'
```

---

## Settings & Notifications

### Saved Failure Alert Notifications

The dashboard uses a collection of named destinations. Each configured enabled destination receives matching failures independently. An existing singleton configuration with a saved webhook is automatically preserved as one record on first access. All endpoints require management authentication.

| Method | Endpoint | Result |
|---|---|---|
| `GET` | `/api/notifications` | `200 { "notifications": [...] }` with all saved records (`{ "notifications": [], "unreadable": true, "error": "..." }` while they cannot be read) |
| `GET` | `/api/notifications/:id` | `200` with one safe record |
| `POST` | `/api/notifications` | `201` with the created safe record |
| `PUT` | `/api/notifications/:id` | `200` with the updated safe record |
| `DELETE` | `/api/notifications/:id` | `200 { "success": true }` |
| `POST` | `/api/notifications/:id/test` | `200 { "success": true }` or `{ "success": false, "error": "..." }` |
| `POST` | `/api/notifications/discard` | `200 { "success": true }`; see [below](#post-apinotificationsdiscard) |

Unknown record IDs return `404`. Webhook URLs follow the same public HTTPS target rules as the legacy settings endpoint. Invalid bodies return `400 { "error": "Invalid request body", "details": { "formErrors": [], "fieldErrors": { ... } } }` without echoing submitted secrets.

Create/update body:

```json
{
  "name": "Operations Discord",
  "enabled": true,
  "channel": "DISCORD",
  "webhookUrl": "https://discord.com/api/webhooks/WEBHOOK_ID/WEBHOOK_TOKEN",
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": false
}
```

`name` is required (trimmed, 1–120 characters), as is the boolean `enabled`. `channel` is required: `SLACK`, `TEAMS` (deprecated Office 365 Connector), `TEAMS_WORKFLOW`, `DISCORD`, `OPSGENIE`, or `GENERIC_WEBHOOK`. The two filter preferences default to `true` when omitted. Boolean fields must be JSON booleans, including `false`, rather than strings. Creating a destination for a webhook channel requires a nonblank `webhookUrl` even for a disabled record. On update, an empty or omitted URL keeps the saved URL only if the channel stays the same. Updates keep the ID and creation timestamp.

`OPSGENIE` destinations use two more fields instead of a webhook URL:

```json
{
  "name": "Operations Opsgenie",
  "enabled": true,
  "channel": "OPSGENIE",
  "apiKey": "11111111-2222-3333-4444-555555555555",
  "opsgenieRegion": "EU",
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": true
}
```

- `apiKey` is a string that is empty or matches `^[A-Za-z0-9-]{1,128}$` (the key of an Opsgenie or Jira Service Management Operations "API" integration). `opsgenieRegion` is `US` (default, `https://api.opsgenie.com/v2/alerts`), `EU` (`https://api.eu.opsgenie.com/v2/alerts`) or `JSM` (`https://api.atlassian.com/jsm/ops/integration/v2/alerts`). `webhookUrl` is stored as `""` for `OPSGENIE`.
- `POST` with channel `OPSGENIE` and no `apiKey` answers `400 { "error": "Opsgenie API key is required" }`.
- `PUT` with channel `OPSGENIE`: a blank `apiKey` keeps the stored key, but only when the stored record is already `OPSGENIE`; otherwise `400` with the same error. `PUT` with a webhook channel: a blank `webhookUrl` keeps the stored URL only when the channel is unchanged; switching channels (for example from `TEAMS` to `TEAMS_WORKFLOW`, or from `OPSGENIE`) without a new URL answers `400 { "error": "Webhook URL is required" }`.
- Switching the channel type drops the other type's secret: `apiKey` and `opsgenieRegion` are removed for webhook channels, `webhookUrl` becomes `""` for `OPSGENIE`, and `signingSecret` is removed for every channel other than `GENERIC_WEBHOOK`.
- `POST /api/notifications/:id/test` for `OPSGENIE` uses the saved API key and region (default `US`) and opens a real alert (priority P5, alias `jira-freshworks-sync:test`) that you close in Opsgenie. A failure answers `{ "success": false, "error": "Opsgenie delivery failed; check the API key and region and try again" }`, and a record without a key `Opsgenie API key is not configured`; error texts never contain the key.
- The legacy `GET`/`POST /api/settings/notifications` endpoints are unchanged and do not know `TEAMS_WORKFLOW` or `OPSGENIE`.

Every channel accepts two optional routing fields, and `GENERIC_WEBHOOK` an optional signing secret:

```json
{
  "name": "Service desk webhook",
  "enabled": true,
  "channel": "GENERIC_WEBHOOK",
  "webhookUrl": "https://alerts.example.com/hooks/sync",
  "signingSecret": "0123456789abcdef0123456789abcdef",
  "integrationIds": ["0b0f2a52-6c1e-4b0a-9d54-3a2f6c1d7e90"],
  "includeSystemAlerts": false,
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": true
}
```

- `integrationIds` is an array of at most 500 sync rule IDs (strings, trimmed, 1–200 characters each); duplicates are removed. The destination receives only the failures of these rules. Omitted or `[]` on create means the failures of every sync rule. The IDs are not checked against the existing rules.
- Deleting a sync rule does not remove its ID from a destination: emptying the list would widen the destination to every rule. An ID without a rule matches nothing, so a destination whose listed rules were all deleted receives no rule failures. A destination that receives only system alerts has no setting of its own, because an empty list means every rule; a list whose IDs all match no rule has that effect.
- `includeSystemAlerts` is a JSON boolean and counts as `true` when omitted on create. Unless it is `false`, the destination also receives system alerts, which carry no sync rule ID: `Sync server crashed`, `Database backup failed`, and a failure of a job that names no rule.
- `PUT` replaces the record, except that `integrationIds` or `includeSystemAlerts` omitted from the body keep their stored values, so a client that does not send them cannot widen a destination. Send `"integrationIds": []` to return to every sync rule.
- `signingSecret` is the key of the request signature of a `GENERIC_WEBHOOK` destination (see [External Integrations §4](external-integrations.md#3-generic-webhook-generic_webhook)): a string that is empty or matches `^[\x21-\x7e]{16,256}$` (16 to 256 printable ASCII characters without spaces). It is not trimmed. Any other string answers `400 Invalid request body` with the fixed message `Signing secret must be 16 to 256 printable ASCII characters without spaces` in `details.fieldErrors.signingSecret`; a value that is not a string gets the validator's type message there instead (`Invalid input: expected string, received number`). Neither message quotes the value. The format is checked for every channel, but any other channel never stores the value.
- `PUT` with channel `GENERIC_WEBHOOK`: a new `signingSecret` replaces the stored one; a blank or omitted one keeps the stored secret, but only when the stored record is already `GENERIC_WEBHOOK`. A blank value therefore does not remove a stored secret: to stop signing, delete the destination and create it again without one.

A safe record returned by list/create/update has this shape. Neither the webhook URL nor the Opsgenie key is returned: `apiKey` is always `""`, `apiKeyConfigured` tells whether one is stored, `apiKeyMasked` is `…` followed by its last four characters (only `…` for a key shorter than 16 characters; `""` when none), and `opsgenieRegion` is returned as stored. The signing secret is not returned either and has no masked form: `signingSecretConfigured` tells whether one is stored. `integrationIds` and `includeSystemAlerts` are always present, as `[]` and `true` for a record that stores none.

```json
{
  "id": "6d1314eb-a8e1-4540-a16e-79c38425ba69",
  "name": "Operations Discord",
  "enabled": true,
  "channel": "DISCORD",
  "webhookUrl": "",
  "webhookConfigured": true,
  "webhookUrlMasked": "https://discord.com/…OKEN",
  "apiKey": "",
  "apiKeyConfigured": false,
  "apiKeyMasked": "",
  "signingSecretConfigured": false,
  "integrationIds": [],
  "includeSystemAlerts": true,
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": false,
  "createdAt": "2026-11-12T16:00:00.000Z",
  "updatedAt": "2026-11-12T16:00:00.000Z"
}
```

**Saved destinations that cannot be read.** When the setting `notification_config` is encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, does not decrypt or parse, or has another shape (an element that is not an object with a string `id`, a `webhookUrl`, `apiKey` or `signingSecret` that is not a string, or `integrationIds` that is not an array of strings), nothing is written to it until it is discarded, no failure alert is sent, and `GET /api/notifications` answers `200`:

```json
{
  "notifications": [],
  "unreadable": true,
  "error": "Alert destinations cannot be read, so no failure alert is sent: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or discard them on the Notifications tab"
}
```

For a value that does not decrypt, parse or have the right shape, `error` ends `…: their stored configuration is not valid; discard them on the Notifications tab, or restore the database from a backup`. The text is fixed and never quotes the stored value. Every other notification route (`GET`/`PUT`/`DELETE /api/notifications/:id`, `POST /api/notifications`, `POST /api/notifications/:id/test`, and the legacy `GET`/`POST /api/settings/notifications` and `POST /api/notifications/test`) then answers `409 { "error": "<the same text>" }` before anything is read or written; a body that fails validation (`400 Invalid request body`) still gets its `400` first, while the handlers' own `Webhook URL is required` checks come after the `409`. Start the service with the key they were saved with, or replace them with none through [`POST /api/notifications/discard`](#post-apinotificationsdiscard). A missing setting or JSON `null` means no destinations, and the legacy single-object form is still upgraded. The same text is the `alerts` problem of [`GET /api/health/details`](#get-apihealthdetails) and the `ALERTS_UNREADABLE` item of [`GET /api/inbox`](#get-apiinbox); the alert service logs it once (again only after the destinations loaded in between) and sends nothing, without failing the caller.

Use the returned `id` to edit, delete, or test a specific record. Tests can run while automatic delivery is disabled. Webhook channels use the saved URL, and Opsgenie uses the saved credentials as described above. The test alert of a `GENERIC_WEBHOOK` destination with a saved signing secret is signed like a failure alert. A test ignores the routing fields. Deleting a record removes its saved secret; deleting the last record leaves an empty list after restart. The following legacy endpoints remain first-record compatibility aliases and do not manage the entire list.

---

### GET /api/settings/notifications

Legacy compatibility endpoint: retrieves the first saved destination’s failure alerting configuration, or disabled defaults if none exists. Use `GET /api/notifications` to list every saved destination.

The stored webhook URL is a secret and is never returned: `webhookUrl` is always empty, `webhookConfigured` tells whether one is stored and `webhookUrlMasked` shows its origin and last four characters. When a destination exists, the answer also carries its `integrationIds` (`[]` when unset), `includeSystemAlerts` (`true` when unset) and `signingSecretConfigured`, as in a [safe record](#saved-failure-alert-notifications); the signing secret itself is never returned. The disabled defaults carry none of the three.

- **Method**: `GET`
- **Path**: `/api/settings/notifications`
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

```json
{
  "enabled": true,
  "channel": "SLACK",
  "webhookUrl": "",
  "webhookConfigured": true,
  "webhookUrlMasked": "https://hooks.slack.com/…XXXX",
  "signingSecretConfigured": false,
  "integrationIds": [],
  "includeSystemAlerts": true,
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": true
}
```

#### Response (409 Conflict)

Returned while the saved destinations [cannot be read](#saved-failure-alert-notifications): `{ "error": "Alert destinations cannot be read, so no failure alert is sent: …" }`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET http://localhost:3000/api/settings/notifications
```

---

### POST /api/settings/notifications

Legacy compatibility endpoint: updates the first saved destination (or creates one if none exists) and preserves the remaining destinations. Use `POST /api/notifications` to add a separate record, and `PUT /api/notifications/:id` to edit one by ID.

The body has no routing fields: the first destination keeps its stored `integrationIds` and `includeSystemAlerts`, and a destination created by this endpoint receives the failures of every sync rule and system alerts. A stored `signingSecret` is not kept: after this request the first destination is unsigned.

- **Method**: `POST`
- **Path**: `/api/settings/notifications`
- **Headers**: `Content-Type: application/json`

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `enabled` | boolean | **Yes** | Enables or disables outbound alert delivery |
| `channel` | string | No | Target transport: `"SLACK"`, `"TEAMS"`, `"DISCORD"`, or `"GENERIC_WEBHOOK"` (default: `"SLACK"`) |
| `webhookUrl` | string | Conditional | Destination incoming webhook URL (mandatory when `enabled` is `true` and none is stored). An empty value keeps the stored URL. Must be HTTPS on a public host name unless `ALLOW_CUSTOM_PROVIDER_HOSTS=true`; redirects are not followed. |
| `notifyOnFailure` | boolean | No | Default `true`; setting `false` suppresses failure alerts |
| `notifyOnPermanentFailOnly` | boolean | No | Default `true`; only permanent failures are sent unless explicitly `false` |

```json
{
  "enabled": true,
  "channel": "SLACK",
  "webhookUrl": "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": true
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "success": true
  }
  ```
- **400 Bad Request**:
  ```json
  {
    "error": "Webhook URL is required when notifications are enabled"
  }
  ```
- **409 Conflict**: the saved destinations [cannot be read](#saved-failure-alert-notifications); nothing is written: `{ "error": "Alert destinations cannot be read, so no failure alert is sent: …" }`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/settings/notifications \
  -H "Content-Type: application/json" \
  -d '{
    "enabled": true,
    "channel": "SLACK",
    "webhookUrl": "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
    "notifyOnFailure": true,
    "notifyOnPermanentFailOnly": true
  }'
```

---

### POST /api/notifications/test

Legacy compatibility endpoint: triggers an immediate test alert to the first saved destination. Use `POST /api/notifications/:id/test` to choose a saved destination explicitly. As with that route, the test alert of a `GENERIC_WEBHOOK` destination with a saved signing secret is signed (`X-SyncHub-Timestamp`, `X-SyncHub-Signature`).

- **Method**: `POST`
- **Path**: `/api/notifications/test`
- **Headers**: `Content-Type: application/json`
- **Request Body**: None

#### Responses

- **200 OK (Success)**:
  ```json
  {
    "success": true
  }
  ```
- **200 OK (Failed Upstream Delivery)**:
  ```json
  {
    "success": false,
    "error": "Webhook delivery failed; check the destination and try again"
  }
  ```
- **409 Conflict**: the saved destinations [cannot be read](#saved-failure-alert-notifications); nothing is sent: `{ "error": "Alert destinations cannot be read, so no failure alert is sent: …" }`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/notifications/test
```

---

### POST /api/notifications/discard

Replaces saved alert destinations that [cannot be read](#saved-failure-alert-notifications) with none, so new ones can be added without the key they were saved with. Their webhook URLs are lost: add the destinations again afterwards. If the service only lacks the `SETTINGS_ENCRYPTION_KEY` they were saved with, start it with that key instead. The dashboard offers it on the Notifications tab as **Discard saved destinations**.

- **Method**: `POST`
- **Path**: `/api/notifications/discard`
- **Request Body**: None

#### Responses

- **200 OK**: the destinations could not be read and were replaced with an empty list.
  ```json
  {
    "success": true
  }
  ```
- **409 Conflict**: the destinations can be read (or none are saved); nothing is changed.
  ```json
  {
    "error": "Alert destinations can be read; delete them one at a time"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/notifications/discard
```

---

### GET /api/settings/retention

Returns the effective number of days sync log entries are kept and where the value comes from.

- **Method**: `GET`
- **Path**: `/api/settings/retention`
- **Response** (`200 OK`): `{ "logsDays": 30, "source": "default" }`. `source` is `settings` (saved in the dashboard), `environment` (`RETENTION_LOGS_DAYS`) or `default`.

---

### POST /api/settings/retention

Saves the log retention in days, for `sync_logs` rows and the item lists of finished migrations. It applies at the next hourly cleanup; saving does not purge anything.

- **Method**: `POST`
- **Path**: `/api/settings/retention`
- **Body**: `{ "logsDays": 14 }`. `logsDays` must be an integer from 1 to 365.
- **Response** (`200 OK`): `{ "success": true, "logsDays": 14, "source": "settings" }`
- **Validation**: any other body answers `400 { "error": "Invalid request body", "details": ... }`.

---

### GET /api/settings/trace-retention

Returns the effective [debug trace](sync-engine.md#19-debug-traces) retention, where each value comes from, and the state of the trace file.

- **Method**: `GET`
- **Path**: `/api/settings/trace-retention`
- **Response** (`200 OK`): `{ "traceHours": 24, "failedTraceDays": 7, "maxMb": 1024, "sources": { "traceHours": "default", "failedTraceDays": "default", "maxMb": "environment" }, "status": { "enabled": true, "sizeBytes": 18874368, "walBytes": 0, "traceCount": 412, "lastEvictionAt": null } }`. Each source is `settings` (saved in the dashboard), `environment` (`TRACE_RETENTION_HOURS`, `TRACE_FAILED_RETENTION_DAYS` or `TRACE_MAX_MB`) or `default`. `status` is the same object as `traceStore` in [`GET /api/health/details`](#get-apihealthdetails), or `null` when the server has no trace store.

---

### POST /api/settings/trace-retention

Saves the debug trace retention. The three values are saved together and a purge with them starts at once (it is not waited for).

- **Method**: `POST`
- **Path**: `/api/settings/trace-retention`
- **Body**: `{ "traceHours": 24, "failedTraceDays": 7, "maxMb": 1024 }`. `traceHours` is an integer from 1 to 168, `failedTraceDays` an integer from 1 to 30, `maxMb` an integer from 100 to 102400. Traces of failed executions are kept for the longer of `traceHours` and `failedTraceDays`.
- **Response** (`200 OK`): `{ "success": true, "traceHours": 24, "failedTraceDays": 7, "maxMb": 1024, "sources": { ... } }`
- **Validation**: any other body answers `400 { "error": "Invalid request body", "details": ... }`.
- **Audit**: recorded as `settings.trace_retention.update` (resource type `settings`) with the three values as its summary.

---

### GET /api/settings/maintenance

Returns the maintenance pause (setting `maintenance_paused`, [`maintenance.ts`](../src/db/maintenance.ts)).

- **Method**: `GET`
- **Path**: `/api/settings/maintenance`
- **Response** (`200 OK`): `{ "paused": true, "since": "2026-11-05T14:00:00.000Z", "resumedAt": null }`. `since` is when the current pause began (null when not paused), `resumedAt` when the last pause ended (null before the first resume). A missing or unreadable setting reads as `{ "paused": false, "since": null, "resumedAt": null }`.

---

### POST /api/settings/maintenance

Pauses or resumes sync for maintenance. Rules keep their `enabled` flag. The state is stored in SQLite, so a restart keeps it (the server logs a warning at startup while paused).

- **Windows:** planned [maintenance windows](#get-apisettingsmaintenancewindows) hold the same things for every rule or one connection; the pause and the windows are separate, and ending one never lifts the other.
- **Held:** polling starts no pass (a running direction stops at its next page without completing, so its checkpoint stays), the queue worker claims no job (waiting jobs use no attempt) and historical migrations wait before their next page or item. These background loops write nothing to Jira or Freshworks until the resume, except work that was already running when the pause started: a queue job finishes, and so does a migration item whose sync had begun (fields, comments, attachments, sub-tasks).
- **Queued:** manual pushes, resyncs, retries, `POST /api/sync/manual`, creation-intent resolutions and rejections and the initial sync of a manual link are accepted; their jobs wait in the queue until the resume. A rejection's marker search still reads the target provider inside the request.
- **Refused with 409:** `POST /api/migration/start` (a dry run is allowed), `POST /api/migration/resume/:id`, `POST /api/migration/retry-failed/:id`, Poll Now (`POST /api/integrations/:id/poll`) and a manual link with pairing artifacts (`POST /api/integrations/:id/links` with `pairingArtifacts` true, the default), whose ID fields, remote link and pairing comment and note would be written to Jira and Freshworks inside the request. A manual link with `pairingArtifacts: false` only reads both records and is accepted, and so are the [bulk link](#post-apiintegrationsidlinksbulk) and its check, which write nothing to either provider.
- **Not held:** read-only requests (a settings check asked with `POST /api/integrations/:id/metadata-check`, connection tests, metadata including the Jira create screen, JQL tests, rule previews of saved rules and of drafts, routing checks, dry runs, the record reads of a manual link without artifacts, of a bulk link and its check or of retiring a pair) still call the providers.

- **Method**: `POST`
- **Path**: `/api/settings/maintenance`
- **Body**: `{ "paused": true }` (no other field).
- **Response** (`200 OK`): `{ "success": true, "paused": true, "since": "2026-11-05T14:00:00.000Z", "resumedAt": null }`. Pausing while paused keeps the original `since`; resuming sets `since` to null and `resumedAt` to now; resuming while not paused changes nothing.
- **Validation**: any other body answers `400 { "error": "Invalid request body", "details": ... }`.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -X POST http://localhost:3000/api/settings/maintenance -d '{"paused": true}'
```

---

### GET /api/settings/maintenance/windows

Lists the planned one-time maintenance windows that have not ended: upcoming and in effect, by start ([`maintenance.ts`](../src/db/maintenance.ts), [`maintenanceWindowService.ts`](../src/services/maintenance/maintenanceWindowService.ts)). Ended and cancelled windows are not listed. See [Configuration](configuration.md#26-maintenance-pause-maintenance_paused) for what a window holds.

- **Method**: `GET`
- **Path**: `/api/settings/maintenance/windows`
- **Response** (`200 OK`):

```json
{
  "windows": [{
    "id": "5b0e2c1a-9d4f-4a3e-8c6b-2f1d0e9a7b64",
    "connection": { "id": "8d1f...", "name": "Jira Cloud", "type": "jira" },
    "startsAt": "2027-01-09T20:00:00.000Z",
    "endsAt": "2027-01-09T23:00:00.000Z",
    "timezone": "Europe/Kyiv",
    "startText": "Saturday 2027-01-09 22:00 Europe/Kyiv (UTC+02:00)",
    "endText": "Sunday 2027-01-10 01:00 Europe/Kyiv (UTC+02:00)",
    "resumeMode": "AUTO",
    "reason": "Jira upgrade",
    "state": "UPCOMING",
    "endsSoon": false,
    "rules": [{ "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM incidents", "enabled": true }]
  }]
}
```

`connection` is `null` for a window of every rule. `state` is `UPCOMING` (before `startsAt`), `ACTIVE` (from `startsAt`, included, to `endsAt`, excluded) or `AWAITING_RESUME` (a `MANUAL` window past its end that still holds). `endsSoon` is true for an `ACTIVE` window with at most 15 minutes left. `rules` are the rules it holds, or will hold, as the rules use the connection now; disabled ones are included.

---

### POST /api/settings/maintenance/windows/preview

Checks a window without storing it: the instants of its bounds and the rules it would hold. Read-only, never audited.

- **Method**: `POST`
- **Path**: `/api/settings/maintenance/windows/preview`
- **Body**: the [body of a new window](#post-apisettingsmaintenancewindows), plus optional `id`, the window being edited, which is then checked as an [update](#put-apisettingsmaintenancewindowsid).
- **Response** (`200 OK`):

```json
{
  "startsAt": "2027-01-09T20:00:00.000Z",
  "endsAt": "2027-01-09T23:00:00.000Z",
  "timezone": "Europe/Kyiv",
  "startText": "Saturday 2027-01-09 22:00 Europe/Kyiv (UTC+02:00)",
  "endText": "Sunday 2027-01-10 01:00 Europe/Kyiv (UTC+02:00)",
  "durationMinutes": 180,
  "rules": [{ "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM incidents", "enabled": true }],
  "sameSite": [{ "id": "9a2c...", "name": "Jira Cloud (service account)" }]
}
```

`sameSite` lists the other connections to the same site that have an enabled rule the window does not hold: those rules go on calling the site. A connection that cannot be read is not listed. It is `[]` for a window of every rule.

- **Errors**: those of [creating](#post-apisettingsmaintenancewindows) and, with `id`, of [updating](#put-apisettingsmaintenancewindowsid).

---

### POST /api/settings/maintenance/windows

Plans a window.

- **Method**: `POST`
- **Path**: `/api/settings/maintenance/windows`
- **Body** (no other field):

| Field | Type | Required | Description |
|---|---|---|---|
| `connectionId` | string \| null | Yes | The connection whose rules wait, or `null` for every rule |
| `start` | string | Yes (optional on an update) | Local time of `timezone`, `YYYY-MM-DDTHH:mm`. At most ten minutes in the past, which starts the window at once |
| `startOffset` | string | No | UTC offset such as `+02:00`; needed for a time that occurs twice |
| `end` | string | Yes | Local time of `timezone`, after the start and in the future |
| `endOffset` | string | No | As `startOffset` |
| `timezone` | string | Yes | IANA time zone name, such as `Europe/Kyiv` or `UTC` |
| `resumeMode` | `AUTO` \| `MANUAL` | Yes | `AUTO` ends by itself at its end; `MANUAL` keeps holding until an operator ends it |
| `reason` | string | Yes | 1–200 characters. Shown on the dashboard and in the API answers that say what holds a job |

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -X POST http://localhost:3000/api/settings/maintenance/windows \
  -d '{ "connectionId": null, "start": "2027-01-09T22:00", "end": "2027-01-10T01:00", "timezone": "Europe/Kyiv", "resumeMode": "AUTO", "reason": "Jira upgrade" }'
```

- **Response** (`201 Created`): `{ "success": true, "window": { … } }`, the window as in the [list](#get-apisettingsmaintenancewindows).
- **400**: an invalid body (`{ "error": "Invalid request body", "details": ... }`), or `{ "error", "field"?: "start" | "end", "choices"? }`:

| `error` | When |
|---|---|
| `Connection not found` | `connectionId` names no connection |
| `The start is required` | A new window without `start` |
| `The <start\|end> is not a valid date and time` | Not a real date and time, or one whose instant falls after the year 9999 |
| `The <start\|end> does not exist in <zone>: the clock goes forward over it` | A local time the clock skips |
| `The <start\|end> occurs twice in <zone>, because the clock goes back; choose the UTC offset` | A repeated local time without its offset; `choices` is `[{ "offset": "+03:00", "at": "<ISO>" }, { "offset": "+02:00", "at": "<ISO>" }]` |
| `The <start\|end> has no UTC offset <offset> in <zone>` | An offset the zone does not have then; `choices` lists the valid ones |
| `The start is more than ten minutes in the past` | |
| `The end must be after the start` | |
| `The end is in the past` | |

- **Audit**: `maintenance_window.create` (resource type `maintenance_window`, the new id), with `connectionId`, `startsAt`, `endsAt`, `timezone` and `resumeMode`; never the reason.

---

### PUT /api/settings/maintenance/windows/:id

Changes a window that has not ended. The body is that of [a new window](#post-apisettingsmaintenancewindows); `start` may be left out, which keeps it. Once a window has started, only its end, time zone, resume mode and reason can change. A `MANUAL` window past its planned end (`AWAITING_RESUME`) can change its reason or time zone, or nothing, while it keeps that end; another end in the past, or a switch to `AUTO` with a past end, is refused (`400 The end is in the past`).

- **Method**: `PUT`
- **Path**: `/api/settings/maintenance/windows/:id`
- **Response** (`200 OK`): `{ "success": true, "window": { … } }`
- **Errors**: the `400` answers of a new window; `404 { "error": "Maintenance window not found" }`; `409 { "error": "The maintenance window has already ended" }`; `409 { "error": "The maintenance window has started: only its end, time zone, resume mode and reason can still be changed" }` for another start or `connectionId` of a started window.
- **Audit**: `maintenance_window.update`, with the values of a create and `changed`, the names of the changed fields.

---

### POST /api/settings/maintenance/windows/:id/end

Cancels a window that has not started, or ends one in effect now (also a `MANUAL` one past its end). It never lifts the manual pause, another window or a site's rate-limit pause; afterwards the rules' own operating schedules apply.

- **Method**: `POST`
- **Path**: `/api/settings/maintenance/windows/:id/end`
- **Body**: none
- **Response** (`200 OK`): `{ "success": true, "result": "CANCELLED" }` (it had not started) or `"ENDED"`.
- **Errors**: `404 Maintenance window not found`; `409 The maintenance window has already ended`.
- **Audit**: `maintenance_window.end`, with the values of a create and `result`.

---

### The `maintenance` field of accepted requests

A request that is accepted while the maintenance pause or a window holds its rule carries `"maintenance": { "detail": "…", "until": "<ISO>" | null }`: its job waits in the queue. `detail` says what holds it, with the window's reason; `until` is when that ends by itself, or `null` when an operator has to end it. The field is absent when nothing holds the rule. It is added by [`POST /api/sync/manual`](#post-apisyncmanual), [`…/resync`](#post-apiintegrationsidresync), [`…/links`](#post-apiintegrationsidlinks) (with a `jobId`), [`…/links/:linkId/resync`](#post-apiintegrationsidlinkslinkidresync), creation-intent [resolve](#resolving-uncertain-remote-creations) and [reject](#post-apiintegrationsidcreation-intentsreject) (with `queued: true`), [`POST /api/queue/:id/retry`](#post-apiqueueidretry) and [`GET /api/migration/tasks`](#get-apimigrationtasks); the `409` of [Poll Now](#post-apiintegrationsidpoll) has it too. [`POST /api/queue/retry-all`](#post-apiqueueretry-all) has no `maintenance` field: it counts the requeued jobs that wait in `held`.

---

### GET /api/settings/backup

Returns the backup configuration, the backup state and the list of existing backups (newest first).

- **Method**: `GET`
- **Path**: `/api/settings/backup`
- **Response** (`200 OK`):
  ```json
  {
    "config": { "enabled": true, "intervalHours": 24, "keep": 7 },
    "supported": true,
    "downloadAllowed": false,
    "directory": "/app/data/backups",
    "running": false,
    "lastError": null,
    "backups": [{ "name": "sync-20260101T020000Z.db", "size": 1048576, "createdAt": "2026-01-01T02:00:00.000Z", "downloadable": false }]
  }
  ```
  `downloadAllowed` is `true` only when `SETTINGS_ENCRYPTION_KEY` is set; `downloadable` is additionally `false` for a backup whose stored credentials are not all encrypted (made before the key was set). `directory` is the path inside the service's file system.

---

### POST /api/settings/backup

Saves the backup configuration (`backup_config`).

- **Method**: `POST`
- **Path**: `/api/settings/backup`
- **Body**: `{ "enabled": true, "intervalHours": 24, "keep": 7 }`. `intervalHours` is an integer from 1 to 168, `keep` an integer from 1 to 90.
- **Response** (`200 OK`): same shape as `GET /api/settings/backup`.
- **Validation**: invalid input answers `400 { "error": "..." }`.

---

### POST /api/backups

Creates a backup now.

- **Method**: `POST`
- **Path**: `/api/backups`
- **Body**: `{}`
- **Response** (`201 Created`): `{ "backup": { "name": "sync-20260101T020000Z.db", "size": 1048576, "createdAt": "2026-01-01T02:00:00.000Z" } }`
- **Errors**: `409 { "error" }` when a backup is already running, `400 { "error" }` when backups are not supported, `500 { "error" }` when the backup fails.

---

### GET /api/backups/:name/download

Downloads one backup file (`Content-Disposition: attachment`).

- **Method**: `GET`
- **Path**: `/api/backups/:name/download`
- **Response** (`200 OK`): the SQLite file bytes.
- **Errors**: `403 { "error" }` when `SETTINGS_ENCRYPTION_KEY` is not set, or when this backup was written before it was set (its credentials are plaintext), `404 { "error" }` when no backup has that name. The file still contains ticket data in plaintext even with the key.

---

## Metadata Discovery (Wizard APIs)

Every metadata endpoint needs a `connectionId` query parameter: the ID of a Jira connection for `/api/jira/*` and of a Freshworks connection for `/api/fresh/metadata` (see [Connections](#connections)); [`POST /api/jira/jql/test`](#post-apijirajqltest) takes it in the body. The wizard passes the connection chosen for the integration. A missing parameter returns `400 { "error": "connectionId query parameter is required" }`; an unknown ID or one of the wrong type returns `400 { "error": "connectionId does not refer to a Jira connection" }` (or `... a Freshworks connection`). A connection of the requested type whose stored configuration [cannot be read](#get-apiconnections) returns `409 { "error": "Jira connection \"<name>\" (<id>) cannot be read: …" }` (or `Freshworks connection …`) without a provider call; one of the other type counts as the wrong type (`400`). These routes are read-only and also answer while sync is paused for maintenance. They use the same paced client per connection as the sync (provider rate-limit headers slow them down like sync requests), and the paged catalogues (Jira projects, Freshworks agents, departments, groups, companies and workspaces) are reused for 60 seconds per connection, so an entry created in the provider a moment ago can take up to a minute to appear ([Project Pitfalls §33](project-pitfalls.md)).

Additional global Jira catalogs use the same authentication and `connectionId` requirement as `/api/jira/projects`:

| Method | Path | Success response |
|---|---|---|
| `GET` | `/api/jira/issuetypes` | `{ "issueTypes": [...] }` |
| `GET` | `/api/jira/statuses` | `{ "statuses": [...] }` |
| `GET` | `/api/jira/priorities` | `{ "priorities": [...] }` |


These endpoints query upstream Atlassian and Freshworks instances live to populate dropdowns and mapping matrices in the UI setup wizard.

### GET /api/jira/projects

Fetches browsable Jira projects page by page from `/rest/api/3/project/search`. If the first page returns `404` or `405` (for example on Data Center), it falls back to the unpaged `/rest/api/3/project` with `truncated: false`. If pagination hits the 100-page cap before reaching the end of the list, `truncated` is `true` and the rule editor says that only the first projects are listed (another project can still be typed by key).

- **Method**: `GET`
- **Path**: `/api/jira/projects`
- **Query Parameters**: `connectionId` (string, required): Jira connection ID
- **Request Body**: None

#### Responses

- **200 OK**:
  ```json
  {
    "projects": [
      {
        "id": "10001",
        "key": "ITSM",
        "name": "IT Service Management",
        "projectTypeKey": "service_desk",
        "simplified": false,
        "avatarUrls": {
          "48x48": "https://company.atlassian.net/rest/api/3/universal_avatar/view/type/project/avatar/10400"
        }
      },
      {
        "id": "10002",
        "key": "DEV",
        "name": "Software Engineering",
        "projectTypeKey": "software",
        "simplified": false
      }
    ],
    "truncated": false
  }
  ```
- **400 Bad Request**: `connectionId` is missing or does not refer to a Jira connection.
- **500 Internal Server Error**: Jira API request failure.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/jira/projects?connectionId=$JIRA_CONNECTION_ID"
```

---

### GET /api/jira/project/:key/details

Performs parallel lookups to retrieve:
1. Project details and issue types (`/rest/api/3/project/:key`)
2. Workflow statuses per issue type (`/rest/api/3/project/:key/statuses`)
3. Jira field schema definitions (`/rest/api/3/field`)
4. Assignable users in the project (`/rest/api/3/user/assignable/search?project=:key`), one page of at most 100

`assignableUsersTruncated` is `true` when that page was full, so more users may exist; the rule editor's **User mappings** panel then notes that only the first 100 are listed and that other account ids can be typed ([Project Pitfalls §33](project-pitfalls.md#33-metadata-catalogues-are-paged-capped-and-say-when-they-are-cut)).

- **Method**: `GET`
- **Path**: `/api/jira/project/:key/details`
- **Path Parameters**:
  - `key` (string, required): Jira project key (e.g. `ITSM`)
- **Query Parameters**: `connectionId` (string, required): Jira connection ID
- **Request Body**: None

#### Responses

- **200 OK**:
  ```json
  {
    "project": {
      "id": "10001",
      "key": "ITSM",
      "name": "IT Service Management",
      "issueTypes": [
        { "id": "10005", "name": "Incident", "subtask": false },
        { "id": "10006", "name": "Service Request", "subtask": false },
        { "id": "10007", "name": "Sub-task", "subtask": true }
      ]
    },
    "statuses": [
      {
        "id": "10005",
        "name": "Incident",
        "statuses": [
          { "id": "1", "name": "Open", "statusCategory": { "key": "new" } },
          { "id": "3", "name": "In Progress", "statusCategory": { "key": "indeterminate" } },
          { "id": "5", "name": "Resolved", "statusCategory": { "key": "done" } },
          { "id": "6", "name": "Closed", "statusCategory": { "key": "done" } }
        ]
      }
    ],
    "fields": [
      { "id": "summary", "name": "Summary", "custom": false, "schema": { "type": "string" } },
      { "id": "description", "name": "Description", "custom": false, "schema": { "type": "string" } },
      { "id": "priority", "name": "Priority", "custom": false, "schema": { "type": "priority" } },
      { "id": "customfield_10050", "name": "Freshworks Ticket ID", "custom": true, "schema": { "type": "string" } }
    ],
    "issueTypes": [
      { "id": "10005", "name": "Incident", "subtask": false },
      { "id": "10006", "name": "Service Request", "subtask": false },
      { "id": "10007", "name": "Sub-task", "subtask": true }
    ],
    "projectStatuses": [
      { "id": "1", "name": "Open", "category": "To Do" },
      { "id": "3", "name": "In Progress", "category": "In Progress" },
      { "id": "5", "name": "Resolved", "category": "Done" },
      { "id": "6", "name": "Closed", "category": "Done" }
    ],
    "priorities": [
      { "id": "1", "name": "Highest" },
      { "id": "2", "name": "High" },
      { "id": "3", "name": "Medium" },
      { "id": "4", "name": "Low" }
    ],
    "assignableUsers": [
      {
        "accountId": "557058:c3029f62-8172-4d04-bf83-f8ac80234a91",
        "emailAddress": "alex.engineer@company.com",
        "displayName": "Alex Engineer",
        "active": true
      }
    ],
    "assignableUsersTruncated": false
  }
  ```
- **400 Bad Request**: `connectionId` is missing or does not refer to a Jira connection.
- **500 Internal Server Error**: Error querying Jira.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/jira/project/ITSM/details?connectionId=$JIRA_CONNECTION_ID"
```

---

### GET /api/jira/createmeta

Returns the fields of the create screen of one issue type in one project, so the rule editor can warn about required Jira fields that an issue created from Freshworks would leave empty ([Configuration §4.4](configuration.md#44-draft-preview-jql-test-and-warnings)). The issue type is found by name, case-insensitively, among the project's issue types (`getProjectFieldsAndStatuses`, the same lookup as [auto-map](#post-apiintegrationsauto-map)); the fields come from `/rest/api/3/issue/createmeta/:projectKey/issuetypes/:issueTypeId`. Read-only, with the connection's paced client shared with the sync; a provider rate limit pauses the site (`500` to the caller).

- **Method**: `GET`
- **Path**: `/api/jira/createmeta`
- **Query Parameters**: `connectionId` (string, required): Jira connection ID; `projectKey` (string, required); `issueType` (string, required): issue type name
- **Request Body**: None

#### Responses

- **200 OK**: `hasDefaultValue` is Jira's own flag (Jira fills the field when a create leaves it out). Raw `allowedValues` are not returned; `options` lists their labels (each option's `value`, else its `name`, trimmed, once, disabled options left out) for the rule editor's value mapping pickers, and is absent for a field without allowed values. `truncated` is `true` when the read stopped after 20 pages of fields while more were indicated, so fields may be missing.
  ```json
  {
    "issueTypeId": "10004",
    "truncated": false,
    "fields": [
      { "fieldId": "summary", "name": "Summary", "required": true, "hasDefaultValue": false, "schema": { "type": "string", "system": "summary" } },
      { "fieldId": "reporter", "name": "Reporter", "required": true, "hasDefaultValue": true, "schema": { "type": "user", "system": "reporter" } },
      { "fieldId": "customfield_10050", "name": "Impact", "required": true, "hasDefaultValue": false, "schema": { "type": "option", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:select", "customId": 10050 }, "options": ["High", "Medium", "Low"] }
    ]
  }
  ```
- **400 Bad Request**: `connectionId` missing or not a Jira connection; `{ "error": "projectKey and issueType query parameters are required" }`; `{ "error": "Issue type \"Bug\" is not available in project ITSM" }`.
- **409 Conflict**: the connection's configuration cannot be read (see above).
- **500 Internal Server Error**: Jira API request failure (sanitized text). Like every Jira and Freshworks metadata route (`/api/jira/*`, `/api/fresh/metadata`), it adds `retryAfterSec` when the site is rate limited: the whole seconds until its pause ends, `{ "error": "HTTP 429 Rate Limit Exceeded: …", "retryAfterSec": 30 }`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/jira/createmeta?connectionId=$JIRA_CONNECTION_ID&projectKey=ITSM&issueType=Incident"
```

---

### POST /api/jira/jql/test

Checks a rule's Jira JQL filter (`filterJiraJql`) without saving anything: counts the issues it matches and returns up to five sample keys. The JQL is scoped the way polling scopes its discovery search: `project = "<projectKey>" AND issuetype = "<issueType>" AND (<jql>)`, each part left out when it is not given. A trailing `ORDER BY ...` is removed first because it cannot stand inside the parentheses; the pattern only removes one with nothing quoted or parenthesised after it, and any other ordering clause makes Jira answer 400, which the test reports as invalid JQL. A JQL that is only an `ORDER BY` selects nothing by itself (the scope alone would count the whole project), so it is answered `valid: false` with `jql: ""` without calling Jira. The count comes from `countIssues` (Jira Cloud's approximate count, `/rest/api/3/search/approximate-count`, else the legacy search total), the samples from a search for at most five issues with only `summary`; both are sent at once. The sync itself checks the saved `filterJiraJql` as it is, per Jira issue the rule already selected, through `/rest/api/3/jql/match` ([Configuration §3.11](configuration.md#311-query-filters)); the test only shows what the filter selects within the rule's project and issue type. Read-only, with the connection's paced client shared with the sync; a provider rate limit pauses the site (`500` to the caller).

- **Method**: `POST`
- **Path**: `/api/jira/jql/test`
- **Request Body**: `connectionId` (string, required): Jira connection ID; `jql` (string, required, not blank); `projectKey` (string, optional); `issueType` (string, optional)

```json
{ "connectionId": "8d1f...", "jql": "labels = support ORDER BY created DESC", "projectKey": "ITSM", "issueType": "Incident" }
```

#### Responses

- **200 OK** (`JqlTestResult`): `jql` is exactly what was sent to Jira.
  ```json
  {
    "valid": true,
    "jql": "project = \"ITSM\" AND issuetype = \"Incident\" AND (labels = support)",
    "count": 42,
    "sampleKeys": ["ITSM-311", "ITSM-310", "ITSM-307", "ITSM-305", "ITSM-304"],
    "error": null
  }
  ```
  When Jira rejects the query with HTTP 400 (invalid JQL, an unknown field or value), the answer is still `200`, with `valid: false`, `count: null`, `sampleKeys: []` and the sanitized Jira message as `error` (for example `HTTP 400 ... Error in the JQL Query: ...`).
- **400 Bad Request**: invalid body (missing `connectionId`, blank `jql`), or `connectionId` does not refer to a Jira connection.
- **409 Conflict**: the connection's configuration cannot be read (see above); Jira is not called.
- **500 Internal Server Error**: any other Jira failure (401/403, 5xx, network), with the sanitized text, so a rejected token is never shown as invalid JQL.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -X POST http://localhost:3000/api/jira/jql/test \
  -d '{"connectionId": "'"$JIRA_CONNECTION_ID"'", "jql": "labels = support", "projectKey": "ITSM", "issueType": "Incident"}'
```

---

### GET /api/fresh/metadata

Fetches live Freshworks metadata in parallel:
1. Ticket fields schema (`/api/v2/ticket_fields`)
2. Agents list (`/api/v2/agents`)
3. Departments list (`/api/v2/departments`, Freshservice only; `[]` on Freshdesk)
4. Support groups (`/api/v2/groups`)
5. Companies (`/api/v2/companies`, Freshdesk only; `[]` on Freshservice)
6. Workspaces (`/api/v2/workspaces`, Freshservice only; `[]` on Freshdesk): the raw items (`id`, `name`, `primary`, ...) of the workspaces the API agent may list

With `workspaceId`, the ticket fields and the groups are those of that Freshservice workspace (`workspace_id=<id>` on `/api/v2/ticket_form_fields` and `/api/v2/groups`); without it they are those of the primary workspace, which is what a rule without a workspace reads. Groups are defined per workspace; agents and departments per account. The parameter is never sent to a Freshdesk connection, and `workspace_id=0` is never sent ([Project Pitfalls §45](project-pitfalls.md)).

Agents, departments, groups, companies and workspaces are read page by page (100 per page, following the `Link` header, at most 50 pages each). While the site is paused for a rate limit no list page is sent and the request answers `500`. `truncated` names the lists that stopped at that cap (for example `["groups"]`; `[]` when every list is complete), and the rule editor then notes under the picker that only the first 5,000 are listed. A 403 or 404 gives an empty list.

Each returned field carries `custom` (boolean): `true` for a custom field (Freshdesk `default: false`, Freshservice `default_field: false`, or a name starting with `cf_`).

`statuses` is derived from the `status` ticket field (no extra request): every choice with a positive integer code and a label, custom statuses included, once per code, sorted by code. Freshservice choices (`[{ "id": 2, "value": "Open" }, ...]`), Freshdesk choices (`{ "2": ["Open", "Open"], "6": ["Waiting on Customer", "Awaiting your Reply"], ... }`, the first (agent) label is used) and `{ "<code>": "label" }` maps are read. It is `[]` when the account exposes no `status` field. The rule editor offers these statuses in the Status matrix.

`fieldOptions` is also derived from the fields (no extra request): for each field with choices, by field `name`, the labels the auto-map compares option values by (`choiceLabels`: a string, an object's `value`, `label` or `name`, the label of an `[id, label]` pair, or the keys of a `{ key: … }` map), trimmed, once each. The built-in `status`, `priority`, `urgency`, `impact`, `source` and `product` fields give `Label (ID: code)` instead, because a ticket holds their code: it is read from Freshservice choices (`[{ "id": 3, "value": "High" }, ...]`) and Freshdesk choices (`{ "Email": 1, "Portal": 2, ... }`, for `status` the code-keyed map above); choices without a positive integer code give their labels. Fields without choices are left out. The rule editor suggests them in the field settings' **Option value mappings**. `products` holds the choices of the built-in Freshdesk `product` field as `{ id, name }` (`[]` without one, and on Freshservice), because `GET /api/v2/products` answers 403 to an agent who is not an administrator. The raw `fields` are returned with only `custom` added.

- **Method**: `GET`
- **Path**: `/api/fresh/metadata`
- **Query Parameters**: `connectionId` (string, required): Freshworks connection ID; `workspaceId` (positive integer, optional): the Freshservice workspace whose fields and groups are read
- **Request Body**: None

#### Responses

- **200 OK**:
  ```json
  {
    "fields": [
      {
        "id": 1,
        "name": "status",
        "label": "Status",
        "type": "default_status",
        "choices": {
          "2": "Open",
          "3": "Pending",
          "4": "Resolved",
          "5": "Closed"
        }
      },
      {
        "id": 2,
        "name": "priority",
        "label": "Priority",
        "type": "default_priority",
        "choices": {
          "1": "Low",
          "2": "Medium",
          "3": "High",
          "4": "Urgent"
        }
      },
      {
        "id": 3,
        "name": "subject",
        "label": "Subject",
        "type": "default_subject"
      },
      {
        "id": 4,
        "name": "description",
        "label": "Description",
        "type": "default_description"
      },
      {
        "id": 5,
        "name": "urgency",
        "label": "Urgency",
        "type": "default_urgency",
        "choices": [
          { "id": 1, "value": "Low" },
          { "id": 2, "value": "Medium" },
          { "id": 3, "value": "High" }
        ]
      },
      {
        "id": 105,
        "name": "cf_jira_key",
        "label": "Jira Issue Key",
        "type": "custom_text"
      }
    ],
    "agents": [
      {
        "id": 19000123456,
        "first_name": "Jane",
        "last_name": "Support",
        "email": "jane.support@company.com",
        "active": true
      }
    ],
    "departments": [
      { "id": 19000045678, "name": "IT Infrastructure" },
      { "id": 19000045679, "name": "Customer Success" }
    ],
    "groups": [
      { "id": 19000078901, "name": "Tier 1 Service Desk" },
      { "id": 19000078902, "name": "Cloud Platform Team" }
    ],
    "companies": [],
    "workspaces": [
      { "id": 2, "name": "IT", "primary": true }
    ],
    "products": [],
    "statuses": [
      { "id": 2, "name": "Open" },
      { "id": 3, "name": "Pending" },
      { "id": 4, "name": "Resolved" },
      { "id": 5, "name": "Closed" }
    ],
    "fieldOptions": {
      "status": ["Open (ID: 2)", "Pending (ID: 3)", "Resolved (ID: 4)", "Closed (ID: 5)"],
      "priority": ["Low (ID: 1)", "Medium (ID: 2)", "High (ID: 3)", "Urgent (ID: 4)"],
      "urgency": ["Low (ID: 1)", "Medium (ID: 2)", "High (ID: 3)"]
    },
    "truncated": []
  }
  ```
- **400 Bad Request**: `connectionId` is missing or does not refer to a Freshworks connection, or `workspaceId must be a positive integer`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/fresh/metadata?connectionId=$FRESH_CONNECTION_ID"
```

---

## Integration Rules Management

### GET /api/integrations

Lists all synchronization rules stored in the database. A rule that has no connections yet (for example one created before connections existed) has `jiraConnectionId` / `freshConnectionId` of `null` and is skipped by polling until they are assigned.

`summary` holds per-rule counts beside the rules (the rule objects themselves stay as stored): `links` is the number of sync links of the rule, `pendingJobs` and `failedJobs` count its `PENDING` and `FAILED` queue jobs, which are exactly the jobs `DELETE /api/integrations/:id` removes. `currentVersion` is the rule's latest [revision](#get-apiintegrationsidrevisions) (`null` when it has none). Every listed rule and every invalid row has an entry, with zeros when it has nothing. Each count is one grouped query per table. The version is never put on the rule object: a client that posts a listed rule back as it is (the dashboard's enable switch) must not send it.

`folders` lists the rule folders of the Sync rules page (`{ id, name, createdAt, updatedAt }`, ordered by name without regard to letter case) and `organization` maps every rule id to its `{ folderId, tags }` (JFSHD-179): `folderId` is the id of its folder or `null` (no folder), `tags` its organizational tags. There is an entry for every stored row, rows in `invalid` included, and a rule that was never organized has `{ "folderId": null, "tags": [] }`. Like `summary`, both sit beside the rules and never on them, because the dashboard posts rule rows back as they are. Folders and tags only organize the page: the sync never reads them, and they are not Jira labels or Freshworks tags ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)).

`invalid` lists the integration rows whose stored configuration cannot be parsed, as `{ id, name, enabled }` (plain columns; the parse error is never returned). They are not in `integrations`; polling and sync skip them, and the dashboard shows them on the Sync rules tab only to be deleted (`DELETE /api/integrations/:id` works for them). Restoring the database from a backup keeps their synced pairs; deleting the rule forgets them. Normally `[]`.

- **Method**: `GET`
- **Path**: `/api/integrations`
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

```json
{
  "integrations": [
    {
      "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "name": "ITSM Incidents ⟷ Freshservice",
      "enabled": true,
      "jiraConnectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
      "freshConnectionId": "9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01",
      "jiraProjectKey": "ITSM",
      "jiraIssueType": "Incident",
      "freshTicketType": "Incident",
      "freshDepartmentId": 19000045678,
      "freshGroupId": 19000078901,
      "direction": "BIDIRECTIONAL",
      "conflictResolution": "LAST_WINS",
      "syncComments": true,
      "syncAttachments": true,
      "syncOnlyPublicAttachments": false,
      "syncInternalNotes": true,
      "syncInlineImages": true,
      "jiraCustomFieldForTicketId": "customfield_10050",
      "freshCustomFieldForIssueKey": "cf_jira_key",
      "createdAt": "2026-11-01T10:00:00.000Z",
      "updatedAt": "2026-11-04T12:00:00.000Z"
    }
  ],
  "summary": {
    "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e": { "links": 128, "pendingJobs": 3, "failedJobs": 1, "currentVersion": 4 }
  },
  "invalid": [],
  "folders": [
    { "id": "b1c2d3e4-5f60-4a71-8b92-a3b4c5d6e7f8", "name": "Production", "createdAt": "2026-12-19 09:00:00", "updatedAt": "2026-12-19 09:00:00" }
  ],
  "organization": {
    "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e": { "folderId": "b1c2d3e4-5f60-4a71-8b92-a3b4c5d6e7f8", "tags": ["itsm", "prod"] }
  }
}
```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET http://localhost:3000/api/integrations
```

---

### GET /api/integrations/:id

Retrieves a single integration rule with all child mapping objects (statuses, priorities, fields, user mappings, subtask sync, issue linking).

- **Method**: `GET`
- **Path**: `/api/integrations/:id`
- **Path Parameters**:
  - `id` (string, required): Integration rule UUID
- **Query Parameters**: None
- **Request Body**: None

#### Responses

- **200 OK**: Full `IntegrationRule` object.
- **404 Not Found**:
  ```json
  {
    "error": "Integration not found"
  }
  ```

#### Response Example (200 OK)

```json
{
  "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
  "name": "ITSM Incidents ⟷ Freshservice",
  "enabled": true,
  "jiraConnectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
  "freshConnectionId": "9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01",
  "jiraProjectKey": "ITSM",
  "jiraIssueType": "Incident",
  "freshTicketType": "Incident",
  "freshDepartmentId": 19000045678,
  "freshGroupId": 19000078901,
  "direction": "BIDIRECTIONAL",
  "conflictResolution": "LAST_WINS",
  "syncComments": true,
  "syncAttachments": true,
  "syncOnlyPublicAttachments": false,
  "syncInternalNotes": true,
  "syncInlineImages": true,
  "jiraCustomFieldForTicketId": "customfield_10050",
  "freshCustomFieldForIssueKey": "cf_jira_key",
  "statusMappings": [
    { "jiraStatus": "Open", "freshStatus": 2, "isCreationDefault": true },
    { "jiraStatus": "In Progress", "freshStatus": 3 },
    { "jiraStatus": "Resolved", "freshStatus": 4 },
    { "jiraStatus": "Closed", "freshStatus": 5 }
  ],
  "priorityMappings": [
    { "jiraPriority": "Lowest", "freshPriority": 1 },
    { "jiraPriority": "Low", "freshPriority": 1 },
    { "jiraPriority": "Medium", "freshPriority": 2 },
    { "jiraPriority": "High", "freshPriority": 3 },
    { "jiraPriority": "Highest", "freshPriority": 4 }
  ],
  "userSync": {
    "autoMapByEmail": true,
    "userMappings": [
      {
        "jiraAccountId": "557058:c3029f62-8172-4d04-bf83-f8ac80234a91",
        "jiraEmail": "alex.engineer@company.com",
        "jiraDisplayName": "Alex Engineer",
        "freshUserId": 19000123456,
        "freshEmail": "alex.engineer@company.com",
        "freshName": "Alex Engineer"
      }
    ],
    "fallbackFreshUserId": 19000123456
  },
  "issueLinking": {
    "syncRemoteLinks": true,
    "jiraCustomFieldForFreshLink": "customfield_10051",
    "freshCustomFieldForJiraLink": "cf_jira_link"
  },
  "subtaskSync": {
    "enabled": true,
    "jiraSubtaskTypeName": "Sub-task",
    "direction": "BIDIRECTIONAL"
  },
  "fieldMappings": [
    {
      "jiraField": "summary",
      "freshField": "subject",
      "direction": "BIDIRECTIONAL"
    },
    {
      "jiraField": "description",
      "freshField": "description",
      "direction": "BIDIRECTIONAL"
    }
  ],
  "filterJiraJql": "labels = \"freshworks-sync\"",
  "createdAt": "2026-11-01T10:00:00.000Z",
  "updatedAt": "2026-11-04T12:00:00.000Z"
}
```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e
```

---

### POST /api/integrations

Creates a new integration rule or updates an existing rule (upsert). This is not a partial PATCH: send the complete rule on edits because most omitted properties are reset to defaults. Filters, pairing-comment settings, and schedule preferences have explicit preservation behavior in the route. If an `id` is supplied, that ID is used for the upsert; a UUID is generated only when `id` is omitted.

- **Method**: `POST`
- **Path**: `/api/integrations`
- **Headers**: `Content-Type: application/json`

#### Request Body Structure

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | string | No | Auto-generated UUID | Unique integration rule identifier |
| `name` | string | No | `${jiraProjectKey} ⟷ Freshworks` | Descriptive name |
| `slug` | string \| null | No | Stored value, else none | Config slug: the rule's stable identifier for [declarative apply](#post-apiintegrationsapply). 1–64 lowercase letters, digits and hyphens, starting and ending with a letter or digit (`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`), trimmed; anything else, uppercase included, returns `400` (it is never lowercased). Unique across rules: a slug another rule has returns `409`. Omitted edits keep the stored value; `null` or a blank string removes it |
| `organization` | object | No | Stored folder and tags stay | `{ "folderId": string \| null, "tags": string[] }` (strict, both keys required when the object is sent): the rule's folder and tags for the Sync rules page (JFSHD-179). It is not a rule setting: it is removed before the rule is built, so it is never on the rule, never in a [revision](#get-apiintegrationsidrevisions) and never changes the rule's save, and it is written in the same transaction as the rule, or not at all. Omitted keeps the stored folder and tags (the enable switch posts the rule row without it); `folderId: null` means no folder. A `folderId` that names no folder answers `409` before anything is saved. Tags are normalized and limited as in [PUT /api/integrations/:id/organization](#put-apiintegrationsidorganization) |
| `enabled` | boolean | No | `true` | Active synchronization flag. An enabled rule requires both connection IDs and both connection configurations readable, so send `enabled: false` when saving a rule that has none yet, or one whose connection [cannot be read](#get-apiconnections) (that is also how such a rule is disabled) |
| `jiraConnectionId` | string \| null | No | Stored value, else `null` | ID of the [Jira connection](#connections) the rule syncs with. Omitted edits keep the stored value; `null` or `""` unassigns |
| `freshConnectionId` | string \| null | No | Stored value, else `null` | ID of the [Freshworks connection](#connections) the rule syncs with. Omitted edits keep the stored value; `null` or `""` unassigns |
| `jiraProjectKey` | string | **Yes** | — | Target Jira project key (e.g. `"ITSM"`) |
| `jiraIssueType` | string | **Yes** | — | Target Jira issue type (e.g. `"Incident"`) |
| `freshTicketType` | string | No | `null` | Target Freshworks ticket type |
| `freshDepartmentId` | number | No | `null` | Freshworks Department ID filter/assignment |
| `freshGroupId` | number | No | `null` | Freshworks Support Group ID filter/assignment |
| `freshWorkspaceId` | number | No | absent | Freshservice workspace ID (positive integer): the one workspace the rule lists, takes new tickets from and creates tickets in. Absent: the rule lists and creates in the account's primary workspace and does not check a ticket's workspace. A field mapping into `workspace_id` still wins on create. Never `0` |
| `freshCompanyId` | number | No | absent | Freshdesk company ID filter. Only matches new tickets; a ticket created from Jira does not carry it |
| `freshProductId` | number | No | absent | Freshdesk product ID filter/assignment |
| `direction` | string | No | `"BIDIRECTIONAL"` | `"BIDIRECTIONAL"`, `"JIRA_TO_FRESH"`, or `"FRESH_TO_JIRA"` |
| `conflictResolution` | string | No | `"LAST_WINS"` | `"LAST_WINS"`, `"JIRA_WINS"`, or `"FRESH_WINS"` |
| `syncComments` | boolean | No | `true` | Synchronize comments and public notes |
| `syncAttachments` | boolean | No | `true` | Synchronize file attachments |
| `syncOnlyPublicAttachments` | boolean | No | `false` | When true, ignore attachments in internal comments. While an internal comment has a file that matches no attachment, only files embedded in a public comment or the description are copied |
| `syncInternalNotes` | boolean | No | `true` | Bidirectional sync between Jira internal comments and Freshworks private notes |
| `syncInlineImages` | boolean | No | `true` | Detect and sync inline image attachments |
| `jiraCustomFieldForTicketId` | string | No | `null` | Jira custom field ID storing Freshworks ticket ID |
| `freshCustomFieldForIssueKey` | string | No | `null` | Freshworks custom field key storing Jira issue key |
| `statusMappings` | StatusMappingItem[] | No | Default 3-status matrix | Status mappings array |
| `priorityMappings` | PriorityMappingItem[] | No | Default 4-priority matrix | Priority mappings array |
| `userSync` | UserSyncConfig | No | `{ autoMapByEmail: false }` | User auto-resolution and explicit user mapping |
| `issueLinking` | IssueLinkingConfig | No | `{ syncRemoteLinks: true }` | Web linking configuration |
| `subtaskSync` | SubtaskSyncConfig | No | `{ enabled: false }` | Subtask to Task sync configuration |
| `fieldMappings` | FieldMapping[] | No | Summary & Description defaults | Dynamic field mappings. Each may have `condition: { jiraFilters?, freshFilters? }`, lists of [trigger filter nodes](configuration.md#38-trigger-filters-triggerfilters) checked on the Jira issue (Jira → Freshworks) and on the ticket (Freshworks → Jira); see [Configuration §3.4](configuration.md#34-dynamic-field-mappings-fieldmappings) |
| `filterJiraJql` | string | No | `null` | Optional JQL filter clause |
| `triggerFilters` | TriggerFiltersConfig | No | `null` | Scoped qualification filters (`all`, `newItems`, `synced`) for Jira and Freshworks. A list holds conditions and `{ match: "ALL" \| "ANY", conditions }` groups (top level is an implicit AND; at most two group levels). Operators: `CONTAINS`, `NOT_CONTAINS`, `EQUALS`, `NOT_EQUALS`, `STARTS_WITH`, `IN`, `IS_EMPTY`, `IS_NOT_EMPTY`. Deeper nesting, empty groups and unknown operators return `400` |
| `pairingCommentEnabled` | boolean | No | `true` | Post pairing comments on initial linking; omitted edits preserve the existing value |
| `jiraUnflaggedCommentVisibility` | string | No | `INTERNAL` | `INTERNAL` or `PUBLIC`: visibility of Jira comments without a `sd.public.comment` property (restricted comments stay internal); omitted edits preserve the existing value |
| `technicalSignaturesEnabled` | boolean | No | `true` | Add technical signatures to new synced comments and Freshworks attachment notes; omitted edits preserve the existing value |
| `freshResolveFields` | `{ field, value }[]` | No | `[]` | At most 20 Freshworks fields sent with a Jira → Freshworks update that sets Resolved (4) or Closed (5), or that changes other fields of a ticket that stays there; a field that has a value in the ticket is not sent. `field` and `value` must not be blank; `{{jiraKey}}` in `value` is replaced with the issue key. `status`, `subject`, `title` and `description` are rejected. Omitted edits preserve the existing value |
| `freshBypassMandatoryOnResolve` | boolean | No | `false` | Send `bypass_mandatory=true` on those same updates (Freshservice only; needs an admin API key). Omitted edits preserve the existing value |
| `jiraTransitionFields` | `{ jiraStatus, field, value }[]` | No | `[]` | At most 20 Jira fields sent with the transition into `jiraStatus` (Freshworks → Jira updates and creations, also as an intermediate status of a path; not sub-tasks). Only fields on the transition screen are sent, never over a value the issue already has; `value` is shaped by the screen schema, a JSON object or array is sent as is, `{{freshId}}` is replaced with the ticket ID. `jiraStatus` and `field` not blank, at most 255 characters, `field` matching `^[A-Za-z0-9_.-]+$`; `value` not blank, at most 2000 characters; each field once per status (case-insensitive). `status`, `summary`, `description`, `issuetype`, `project` and `comment` are rejected. Omitted edits preserve the existing value. See [Configuration §3.5.2](configuration.md#352-jira-transition-fields-jiratransitionfields) |
| `jiraTransitionPaths` | `{ jiraStatus, via }[]` | No | `[]` | At most 20 paths, one per target status (case-insensitive): `via` holds one or two intermediate status names, distinct and different from the target (each at most 255 characters), walked in order when the workflow has no direct transition into `jiraStatus` (at most three transitions). Omitted edits preserve the existing value. See [Configuration §3.5.3](configuration.md#353-multi-step-jira-transitions-jiratransitionpaths) |
| `freshClosedStatuses` | integer[] | No | `[]` | Custom Freshworks status codes (6 or more; digit strings accepted) that the linked-record sweep counts as closed besides 4 and 5; at most 50, stored deduplicated and sorted. Resolve fields still apply only to 4 and 5. Omitted edits preserve the existing value. See [Configuration §3.5.4](configuration.md#354-custom-closed-statuses-freshclosedstatuses) |
| `onRemoteDelete` | string | No | `MARK_MISSING` | `MARK_MISSING`, `ADD_INTERNAL_NOTE` or `CLOSE_COUNTERPART`: what happens to the other record when a record of a pair is deleted. The default is stored and returned as absent; omitted edits preserve the stored value. See [Configuration §3.16](configuration.md#316-deleted-records-and-comments) |
| `remoteDeleteClose` | `{ jiraStatus?, freshStatus?, addNote? }` | With `CLOSE_COUNTERPART` | Unset | The statuses the other record is moved to, and whether a note is added too. Kept only with `CLOSE_COUNTERPART`. A sent object replaces the stored one; omitted edits preserve it |
| `onCommentDelete` | string | No | `IGNORE` | `IGNORE` or `MARK_DELETED`: what happens to the copy of a deleted comment or note. The default is stored and returned as absent; omitted edits preserve the stored value |
| `titleTemplates` | object \| null | No | Unset | `{ freshSubject?, jiraSummary? }`, titles of records the rule **creates** (later updates copy the plain title). `freshSubject` (Jira → Freshworks creation): `{{summary}}` exactly once, optional `{{jiraKey}}`; `jiraSummary` (Freshworks → Jira creation): `{{subject}}` exactly once, optional `{{freshId}}`, the result cut to 255 characters by shortening the subject. Each at most 255 characters on a single line, only those placeholders, no `[###`; a blank one is unset. Unknown keys are rejected. Omitted edits preserve the stored value; `null` removes it. See [Configuration §3.13](configuration.md#313-title-templates-comment-headers-and-labels--tags) |
| `commentHeaderTemplates` | object \| null | No | Unset (default headers) | `{ freshNote?, jiraComment? }`, the bold header of Freshworks notes copied from Jira comments (default `[Jira \| {{author}}]:`) and of Jira comments copied from Freshworks notes (default `[Freshworks \| {{author}}]:`); `false` writes no header. Placeholders `{{author}}`, `{{timestamp}}` (`YYYY-MM-DD HH:mm UTC`), `{{jiraKey}}`, `{{freshId}}`; not blank, at most 200 characters, one line, no `[###`. Unknown keys are rejected. Applies to new copies and to a copy whose source is edited. Omitted edits preserve the stored value; `null` removes it |
| `labelTagFilter` | object \| null | No | Unset | `{ mode: "ALLOW" \| "DENY", patterns }`: which Jira labels (Jira → Freshworks) and Freshworks tags (Freshworks → Jira) a field mapping between `labels` (or `fields.labels`) and `tags` syncs, applied before its value mapping. `patterns`: 1–50 strings, trimmed, not blank, at most 100 characters; a pattern matches a whole item ignoring case, `*` matching any characters. Unknown keys are rejected. A change rewrites the labels or tags of each existing pair once at its next sync (adding only). Omitted edits preserve the stored value; `null` removes it |
| `scheduleTimezone` | string \| null | No | Unset (UTC) | IANA time zone of the operating schedule (`Europe/Kyiv`, `UTC`), trimmed; fixed offsets such as `+02:00` and unknown names return `400`. A name that differs from the runtime's only in letter case is stored in the runtime's case (`utc` → `UTC`); other names, such as the alias `Europe/Kyiv` (which the runtime resolves to `Europe/Kiev`), are stored exactly as written, letter case included. Days, hours and holidays are read as wall-clock values in this zone. Omitted edits preserve the stored value; `null` or `""` removes it. See [Configuration §3.12](configuration.md#312-operating-schedule--reconciliation) |
| `workingDays` | integer[] \| null | No | Unset | Weekdays the rule runs on, `0` (Sunday) to `6` (Saturday); duplicates are removed and the days stored sorted; `[]` returns `400`. When set it replaces `workingOnWeekends`. Omitted edits preserve the stored value; `null` removes it |
| `workingOnWeekends` | boolean | No | `true` | Used only while `workingDays` is unset: `false` runs Monday–Friday, `true` every day |
| `holidayDates` | string[] \| null | No | Unset | Up to 366 calendar dates `YYYY-MM-DD` (impossible dates return `400`), stored deduplicated and sorted: local days in `scheduleTimezone` on which the rule does not run. Omitted edits preserve the stored value; `null` or `[]` removes it |
| `workingHoursFrom`, `workingHoursTo` | string | No | Unset | Local `HH:mm` operating window (start inclusive, end exclusive) in `scheduleTimezone`; both values are needed, overnight windows are allowed, equal values mean no hour restriction |
| `resyncChecks` | boolean | No | `false` | Sweep active linked pairs every polling cycle, whatever `linkedSweep.activeIntervalMinutes` says |
| `linkedSweep` | object | No | `{ activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 }` | Linked-record sweep per group. Booleans switch a group on or off; intervals are integers 1–10080 minutes. Unknown keys are rejected (400). Omitted keys, and an omitted object, preserve the stored values. See [Scheduled Synchronization](polling.md#linked-record-checks) |
| `pollingIntervalSeconds` | integer | No | `120` | Discovery interval, 30–86400 seconds; omitted edits preserve the existing value |
| `changeNote` | string | No | None | Why the rule was changed: trimmed, at most 500 characters; blank or `null` means none. Stored on the revision this save records, never on the rule, so the response, `GET /api/integrations` and exports never carry it. Only this route accepts it: a rule inside an import file or a draft preview has no such key |

Every save that changes the stored rule records a new [revision](#get-apiintegrationsidrevisions) in the same transaction: `CREATE` when the id did not exist, otherwise `UPDATE` (the enable switch of the dashboard, which posts the whole rule, records `Enabled` or `Disabled`). A save whose stored configuration equals the latest revision's records none. The revision's actor is the caller (see [GET /api/audit/admin](#get-apiauditadmin)), and the request is written to the admin audit log as `integration.save` with the version it recorded and the labels of the settings it changed. A change of the `organization` field is not a rule change: it records no revision and is not among the `changed` labels, and the summary lists it separately as `organizationChanged` (`Folder`, `Rule tags`).

Technical signatures apply only to future messages. Disabling them requires correctly configured bot accounts on relevant target systems. Uncertain writes are not automatically republished and may require manual review. Pairing comments, creation and task markers, and recovery filenames are unaffected.

A field mapping between Jira labels and Freshworks tags always merges on updates, with or without `labelTagFilter`: only the items added to or removed from the source since the last sync change the target, so labels or tags that exist only on the target are kept ([Configuration §3.13](configuration.md#313-title-templates-comment-headers-and-labels--tags)).

Invalid templates and filters return `400 Invalid request body`; the `details` carry a message that names the setting, for example `titleTemplates.freshSubject must contain {{summary}} exactly once`, `titleTemplates.jiraSummary may only use {{subject}}, {{freshId}}; unknown {{jiraKey}}`, `commentHeaderTemplates.freshNote must be a single line`, `commentHeaderTemplates.jiraComment must not contain "[###"` or `labelTagFilter needs at least one pattern`.

A field mapping `condition` also returns `400 Invalid request body`, on save, import and apply: an empty group, a group nested deeper than two levels, an unknown key in `condition`, a non-empty list for a direction the mapping does not sync (`A condition on freshFilters is never checked: this field mapping does not sync Freshworks to Jira`), and a condition on a mapping that writes the title (subject, summary) or the description in that direction (`A field mapping into the title or the description takes no condition`).

#### Request Example

```json
{
  "name": "DevOps Incidents ⟷ Freshservice Tier 2",
  "jiraConnectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
  "freshConnectionId": "9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01",
  "jiraProjectKey": "DEVOPS",
  "jiraIssueType": "Bug",
  "freshTicketType": "Incident",
  "direction": "BIDIRECTIONAL",
  "conflictResolution": "LAST_WINS",
  "syncComments": true,
  "syncAttachments": true,
  "syncInternalNotes": true,
  "jiraCustomFieldForTicketId": "customfield_10050",
  "freshCustomFieldForIssueKey": "cf_jira_key",
  "freshResolveFields": [
    { "field": "resolution_notes", "value": "Resolved in Jira {{jiraKey}}" }
  ],
  "freshBypassMandatoryOnResolve": false,
  "jiraTransitionFields": [
    { "jiraStatus": "Done", "field": "resolution", "value": "Done" }
  ],
  "jiraTransitionPaths": [
    { "jiraStatus": "Done", "via": ["In Progress"] }
  ],
  "freshClosedStatuses": [6],
  "onRemoteDelete": "CLOSE_COUNTERPART",
  "remoteDeleteClose": { "jiraStatus": "Done", "freshStatus": 5, "addNote": true },
  "onCommentDelete": "MARK_DELETED",
  "titleTemplates": { "freshSubject": "[{{jiraKey}}] {{summary}}" },
  "commentHeaderTemplates": { "freshNote": "[Jira {{jiraKey}} | {{author}}, {{timestamp}}]:", "jiraComment": false },
  "labelTagFilter": { "mode": "DENY", "patterns": ["jira-escalation", "freshworks-*"] },
  "statusMappings": [
    { "jiraStatus": "To Do", "freshStatus": 2, "isCreationDefault": true },
    { "jiraStatus": "In Progress", "freshStatus": 3 },
    { "jiraStatus": "Done", "freshStatus": 4 },
    { "jiraStatus": "Done", "freshStatus": 5, "direction": "FRESH_TO_JIRA" },
    { "jiraStatus": "Waiting for customer", "freshStatus": 6 }
  ],
  "priorityMappings": [
    { "jiraPriority": "Low", "freshPriority": 1 },
    { "jiraPriority": "Medium", "freshPriority": 2 },
    { "jiraPriority": "High", "freshPriority": 3 },
    { "jiraPriority": "Highest", "freshPriority": 4 }
  ],
  "fieldMappings": [
    { "jiraField": "summary", "freshField": "subject", "direction": "BIDIRECTIONAL" },
    { "jiraField": "description", "freshField": "description", "direction": "BIDIRECTIONAL" }
  ]
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "success": true,
    "integration": {
      "id": "e4f8b2c1-...",
      "name": "DevOps Incidents ⟷ Freshservice Tier 2",
      "enabled": true,
      "jiraProjectKey": "DEVOPS",
      "jiraIssueType": "Bug",
      ...
    }
  }
  ```
- **400 Bad Request**:
  ```json
  {
    "error": "jiraProjectKey and jiraIssueType are required"
  }
  ```
  Other `400` errors: `jiraConnectionId does not refer to a Jira connection`, `freshConnectionId does not refer to a Freshworks connection`, `An enabled integration requires both a Jira connection and a Freshworks connection`, the Freshservice Service Request creation error (checked against the platform of the chosen Freshworks connection), and, for an enabled rule on a Freshdesk connection in any direction, `Freshdesk has no ticket tasks; turn off sub-task sync for this rule` (`subtaskSync.enabled`), `Freshdesk has no departments; clear the Freshworks department of this rule` (`freshDepartmentId`) and `Freshdesk has no workspaces; clear the Freshservice workspace of this rule` (`freshWorkspaceId`); on a Freshservice connection `Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule` (`freshCompanyId`, `freshProductId`). A disabled rule can be saved with any of them. A rule with `onRemoteDelete: CLOSE_COUNTERPART`, enabled or not, is refused without the status of each side it can close: `Closing the other record needs a Freshworks status for the ticket of a deleted Jira issue` (not for `FRESH_TO_JIRA`) and `Closing the other record needs a Jira status for the issue of a deleted ticket` (not for `JIRA_TO_FRESH`); a rollback and a declarative apply run the same check. The connection types are taken from the connection rows, so they are checked also for a connection whose configuration cannot be read; the configurations are read only for an enabled rule.
- **409 Conflict**: the rule already has links and the request changes one of its assigned connections. Link identity is scoped by connection, so delete the links or the integration first. The same status is returned (with the errors `The connections of an integration cannot be changed while a sync job or historical migration for it is running; try again when it finishes` and `The connections of an integration with unresolved creation intents cannot be changed; resolve or reject them first`; see [Resolving uncertain remote creations](#resolving-uncertain-remote-creations)) when a job or migration task of the integration is running (a `RUNNING` or `CANCELLING` task), or when it has a non-rejected creation intent and one of its existing connections changes. A saved change of the Jira or Freshworks connection deletes the rule's [ignored records](#get-apiintegrationsidignored-records) of that provider and clears the `counterpart` of the other provider's. Moving away from a connection the rule had (not a first assignment) also deletes the rule's `PENDING` and `FAILED` `POLL_SYNC` and `MANUAL_SYNC` jobs of records on that side and the polling checkpoint of the direction that reads it, which the next scan seeds at the current time (older records need Bulk Migration); a discovery page of the old connection still in flight is dropped when it returns ([Scheduled Synchronization](polling.md#changing-a-rules-connections)).
  ```json
  {
    "error": "The connections of an integration with links cannot be changed; delete its links or the integration first"
  }
  ```
  A `409` is also returned when assigning connections to a rule with links from before connections existed would collide with links already stored for the chosen connection. Assigning connections to a rule that has none is allowed and stamps its existing links with them.

  A `organization.folderId` that names no folder answers `409` and nothing is saved: `{ "error": "The selected folder no longer exists; reload the page and choose another folder" }`.

  A `slug` that another rule already has answers `409` and nothing is saved: `{ "error": "The slug \"itsm-incidents\" is already used by the integration rule \"ITSM Incidents ⟷ Freshservice\"" }`.

  A save with `enabled: true` (also with `enabled` omitted) while a [link reconcile](#post-apiintegrationsidreconcile-links) of the rule is `RUNNING` or `CANCELLING` answers `409` and nothing is saved: `{ "error": "A link reconcile is running or being cancelled for this rule; wait for it to stop (cancel it if it is running) before enabling the rule" }`. A save that keeps the rule disabled is accepted (a connection change is still refused while any task of the rule runs, see above).

  A rule saved enabled (also with `enabled` omitted, which defaults to `true`) while one of its connections [cannot be read](#get-apiconnections) answers `409` and nothing is saved; the Jira connection is read first. The same body with `enabled: false` is saved, connections included, so a rule whose connection became unreadable can be disabled:
  ```json
  {
    "error": "The rule cannot be saved enabled: Jira connection \"Old Jira\" (5b7e2c90-4d1f-4a3b-8c6e-2f9a1b0d7e44) cannot be read: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations \
  -H "Content-Type: application/json" \
  -d '{
    "jiraConnectionId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
    "freshConnectionId": "9d4e7b52-1c3a-4f60-8e2b-5a6c7d8e9f01",
    "jiraProjectKey": "DEVOPS",
    "jiraIssueType": "Bug"
  }'
```

---

### POST /api/integrations/:id/resync

Queues a reconciliation of every existing link of the selected integration and answers when all of them are queued, without waiting for the jobs: at once for a few hundred links, after about 3 to 6 seconds for 50,000, and later on a slow disk. One `RESYNC_LINK` job per link is added in the `RESYNC` queue tier (claimed after manual and discovery jobs and before linked-record sweep jobs; with `QUEUE_CONCURRENCY` of 2 or more, resync and sweep jobs together hold at most N−1 slots), so real-time changes are not delayed. The queue worker runs them in its `QUEUE_CONCURRENCY` slots (default 3) with its usual retries, backoff and per-site HTTP 429 pause, taking turns with the resync or sweep jobs of other rules in the same tier. A job whose pair another run is syncing waits for it without using an attempt. While a large resync drains, the linked-record sweeps of every rule wait behind it. This endpoint does not require `resyncChecks: true`.

- **Request body**: None.
- **202 Accepted**:

```json
{ "success": true, "total": 10, "queued": 8, "alreadyQueued": 2 }
```

While maintenance holds the rule the answer also has [`maintenance`](#the-maintenance-field-of-accepted-requests).

`total` is the number of links; `alreadyQueued` counts links that already have a waiting `RESYNC_LINK` job. Links flagged as missing a remote record are included. Progress is visible in the queue (`GET /api/queue`) and in the per-record audit log runs; a summary entry (`RESYNC_CHECKS` / `RECONCILE`) records how many jobs were queued. Failed jobs can be requeued with the queue retry endpoints.

Each job fetches both records and applies the same authority rules as before: `JIRA_WINS` selects Jira; `FRESH_WINS` selects Freshworks. `LAST_WINS` selects the record with the later valid update timestamp (Jira on ties); invalid timestamps are skipped. A failed fetch is retried by the queue; a record that is not found fails the job and flags the pair as missing a remote record. Disabled rules, direction, and filters still apply. A link retired after queuing is skipped. To resync one pair, use [`POST /api/integrations/:id/links/:linkId/resync`](#post-apiintegrationsidlinkslinkidresync).

Unknown integration or an integration without Jira and Freshworks connections return `400` with `{ "error": "..." }`. So do a connection of the rule that cannot be read (its fixed `… cannot be read: …` text) and a rule row whose configuration cannot be parsed (the fixed `Integration <id> has invalid configuration`, never the parse error; [Project Pitfalls §25](project-pitfalls.md)). See [Sync Engine](sync-engine.md#16-operating-schedule--reconciliation) for details.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/resync
```

---

### POST /api/integrations/:id/poll

Poll Now: asks the polling scheduler to run discovery for the rule's directions (both for `BIDIRECTIONAL`) on its next look, instead of waiting for `pollingIntervalSeconds`. The route never runs a pass itself: the scheduler checks every second, so an idle server starts within about a second, and a pass already running takes the request when it reaches the rule. The cycle is a normal polling cycle (checkpoint, overlap window, due linked-record sweeps, queued `POLL_SYNC` jobs). Requests live in memory only; a restart loses them, and the first pass after a start polls every due direction anyway.

- **Request body**: None.
- **202 Accepted**:

```json
{ "success": true, "coalesced": false, "running": false, "directions": ["JIRA_TO_FRESH", "FRESH_TO_JIRA"] }
```

`running` is `true` when a cycle of the rule is running right now: exactly one more cycle per direction follows it, however often the request is repeated. `coalesced` is `true` then and also when a request of the rule is pending but not taken yet (held by a rate limit or the operating hours, or the pass is busy with other rules); that request still runs once. Every gate of scheduled polling still applies; a direction whose site becomes rate limited, or maintenance that starts, holds the request until it lifts, also when it stops a cycle that had already taken the request (it is put back).

**Known remainder:** the rate-limit gate is the in-memory pause of the site. After a restart it is empty, while the `nextRunAt` that the 429 wrote survives and a request skips it, so Poll Now can call a site that is still inside a 429 window from before the restart ([Project Pitfalls §24](project-pitfalls.md)).

| Status | When | Body |
|---|---|---|
| `503` | The server has no polling service, it is not started yet, or it is shutting down | `{ "error": "Polling is not running" }` |
| `404` | Unknown integration | `{ "error": "Integration not found" }` |
| `409` | The maintenance pause, or a [maintenance window](#get-apisettingsmaintenancewindows) holds the rule | `{ "error": "…", "maintenance": { "detail": "…", "until": "<ISO>" \| null } }`. `error` is `Sync is paused for maintenance; resume it before polling` for the pause; for a window it is `<detail>. End the window or wait for its end before polling` |
| `409` | The rule is disabled | `{ "error": "The integration rule is disabled; enable it before polling" }` |
| `409` | A connection of the rule cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) | `{ "error": "Jira connection \"<name>\" (<id>) cannot be read: …" }` (or `Freshworks connection …`; never the stored text) |
| `409` | The rule has no usable Jira and Freshworks connections | `{ "error": "Jira and Freshworks connections are required for polling" }` |
| `409` | Outside the rule's operating schedule (time zone, working days, holidays, hours) | `{ "error": "Outside the operating hours of this rule: …", "reason": "…", "nextAvailable": "2030-01-07T08:00:00.000Z" }`; `reason` names the next window in the rule's zone, e.g. `Weekend execution disabled (paused until Monday 2030-01-07 08:00 UTC)` ([Sync Engine §16](sync-engine.md#16-operating-schedule--reconciliation)) |
| `409` | The site of every polled direction is rate limited (HTTP 429 pause or used-up Freshworks window) | `{ "error": "…rate limited…", "pausedUntil": "<ISO, earliest end>" }` |

The checks run in this order. When only one of two directions is rate limited the request is accepted; that direction runs when its limit ends.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/poll
```

---

### GET /api/integrations/:id/metadata-check

The stored result of the last settings check of a rule: the comparison of its settings with the current Jira and Freshworks metadata ([Project Pitfalls §53](project-pitfalls.md#53-a-settings-check-reports-only-what-a-catalogue-proved)). The dashboard shows it in the **Check settings** dialog. The route makes no provider call.

- **200 OK**:

```json
{
  "check": {
    "checkedAt": "2026-12-24T09:15:00.000Z",
    "requests": 9,
    "catalogues": [
      { "catalogue": "jiraProject", "title": "Jira project and issue types", "status": "CHECKED", "reason": null, "readAt": "2026-12-24T09:15:00.000Z" },
      { "catalogue": "jiraStatuses", "title": "Jira workflow statuses", "status": "CHECKED", "reason": null, "readAt": "2026-12-24T09:15:00.000Z" },
      { "catalogue": "freshAgents", "title": "Freshworks agents", "status": "NOT_CHECKED", "reason": "Access was refused (HTTP 403).", "readAt": null }
    ],
    "findings": [
      { "catalogue": "jiraStatuses", "setting": "Status row 3 (Waiting ⟷ 6)", "message": "Project ITSM has no status \"Waiting\".",
        "action": "Choose a status of the project, or remove the setting", "stage": "statuses" }
    ]
  },
  "current": true,
  "running": false
}
```

- `check` is `null` when the rule was never checked.
- `current` is `false` when the rule or one of its connections changed after `check` (and when `check` is `null`). Health and the Inbox then ignore the result.
- `running` is `true` while a check of the rule runs.
- `requests` is the number of provider requests the check sent (at most 60).
- `catalogues` lists only the lists the rule uses. `status` is `CHECKED`, `PARTIAL` (read, but some settings could not be confirmed, see `reason`) or `NOT_CHECKED` (not read, which proves nothing). `readAt` is when the list was last read; for a `NOT_CHECKED` list it is the time of an earlier read whose findings are kept, or `null`.
- `findings` are settings that name something Jira or Freshworks no longer has. `stage` is the rule editor stage that holds the setting: `general`, `features`, `filters`, `statuses`, `priorities` or `fields`. Fields named in field mapping conditions are checked, their values are not; the `setting` reads, for example, `Field row 1 (customfield_1 ⟷ cf_cause), condition on customfield_9`. A row behind a row with a condition counts as used.

| Status | When | Body |
|---|---|---|
| `404` | Unknown integration | `{ "error": "Integration not found" }` |

---

### POST /api/integrations/:id/metadata-check

**Check now**: runs the settings check of one rule and stores its result. It only reads Jira and Freshworks. It runs also for a disabled rule, outside the operating schedule and while sync is paused for maintenance. It is recorded in the admin audit log as `integration.metadata_check`.

- **Request body**: None.
- **200 OK**: the same shape as the `GET` route. A list that could not be read (401, 403, 429, timeout and so on) is part of this answer, not an error status. A rate-limited site is not asked, and its lists are `NOT_CHECKED`.

| Status | When | Body |
|---|---|---|
| `404` | Unknown integration | `{ "error": "Integration not found" }` |
| `409` | A check of this rule is already running | `{ "error": "A settings check of this rule is already running" }` |
| `409` | A check of another rule reads the same connection | `{ "error": "A settings check of another rule reads the same connection; try again when it has ended" }` |
| `409` | The rule or a connection changed during the check; nothing is stored | `{ "error": "The rule or a connection changed during the check; run it again" }` |
| `409` | The rule has no Jira or no Freshworks connection | `{ "error": "The rule needs a Jira and a Freshworks connection" }` |
| `409` | The rule or a connection cannot be read | The fixed reason, never the stored text |

The server also checks rules on its own: every minute at most one rule that is due, enabled, connected, inside its operating schedule and not rate limited, and none while sync is paused. A rule is due when it was never checked, when it or a connection changed, 24 hours after its last check, or 1 hour after a check that a rate limit, outage or missing answer left incomplete.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/metadata-check
```

---

### POST /api/integrations/:id/preview

Rule dry-run: computes what the rule would do to one Jira issue or Freshworks ticket without writing anything (no remote writes, no database writes, no locks, no log entries). It uses the same mapping functions as the sync handlers. See [Sync Engine](sync-engine.md#rule-preview-dry-run).

- **Path Parameters**: `id` (string, required): Integration rule UUID.
- **Request body**: exactly one of `jiraKey` (string) or `freshTicketId` (string or number).

```json
{ "jiraKey": "ITSM-304" }
```

- **200 OK**:

```json
{
  "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
  "direction": "JIRA_TO_FRESH",
  "source": { "system": "jira", "id": "ITSM-304", "title": "VPN gateway packet drops in US-East" },
  "action": "UPDATE",
  "reasons": ["A normal poll writes only fields whose source changed since the last sync; this preview shows a full sync."],
  "target": { "id": "4521" },
  "fields": [
    { "field": "subject", "current": "VPN gateway drops", "proposed": "VPN gateway packet drops in US-East", "changes": true },
    { "field": "priority", "current": 3, "proposed": 3, "changes": false }
  ],
  "errors": [],
  "notPreviewed": ["comments", "attachments", "inline images", "subtasks"],
  "missingMappings": [],
  "conflict": null
}
```

| Field | Description |
|---|---|
| `direction` | Direction the record would sync in. |
| `action` | `CREATE` (no link yet), `UPDATE` (linked) or `SKIP` (see `reasons`: trigger filter or JQL not matched, out of rule scope, linked under another rule, unlinked with re-creation suppressed ([ignored records](#get-apiintegrationsidignored-records)), conflict policy blocks the write). |
| `reasons` | Why the action was chosen, plus notes such as a disabled rule, and one per field row not used because of its condition: `Field row not used: customfield_1 → cf_cause (its condition is not met: issuetype EQUALS "Bug")`. |
| `target` | The linked record, when one exists. |
| `fields` | Proposed value per field. `current` is omitted for `CREATE`; `changes` marks fields that differ from the target. The subject or summary is rendered with the rule's `titleTemplates` on `CREATE` and shown without this pair's creation affix on `UPDATE`. The `tags` / `labels` row of a labels ⟷ tags mapping shows the merged list of a full sync: the target plus the managed source items, nothing removed (`changes: false` when it holds the same items as the target, in any order). When the rule syncs comments in the record's direction, a `comment header` row (`{ "field": "comment header", "proposed": "[Jira | Ada Lovelace]:", "changes": true }`, no `current`) shows the header the copy of the record's newest copyable comment would get, `(no header)` when the rule writes none; it is absent when no comment would be copied. For a linked pair the rows also hold what the sync adds outside the field mappings: the issue key field, the resolve fields of a ticket that ends up closed and, with `"onSource": true`, the link field it fills on the source record (`Jira <field>` or `Freshworks custom_fields.<field>`). |
| `errors` | Validation failures the real create or update would hit (for example an empty subject). |
| `notPreviewed` | Parts of the sync that are not simulated. |
| `missingMappings` | `{ field, value, effect }`: a source value the rule's own tables do not cover. A status or priority with rows for the direction and no matching row, or unknown to the built-in table; an assignee for whom no user mapping or e-mail match was found, also when the fallback user takes the record; a value without a `valueMapping` entry (`sent as it is`); a value that shaping leaves out (`not written: <reason>`). Always an array. |
| `conflict` | `{ field, policy, keeps }` or `null`: a synced field of a linked pair's target differs from its last synced value and the preview changes something. `field` is the first such field, `policy` the rule's conflict resolution, `keeps` is `SOURCE` or `TARGET`: the side an automatic sync keeps. `null` without a stored baseline. A mapped field that has no baseline yet counts only when `LAST_WINS` keeps a newer target, as in the sync. |

For `UPDATE`, `proposed` is a full sync. A normal poll writes only the fields whose source changed since the last sync.

- **Errors** (`{ "error": "..." }`): `404` unknown integration, source record not found, or its linked record gone (`Linked Freshworks ticket 4521 not found`); `400` both or neither key, a key that does not fit the rule's direction, a Jira key from another project, or missing connections; `409` a connection of the rule [cannot be read](#get-apiconnections) (the fixed `Jira connection "<name>" (<id>) cannot be read: …` text, never the stored value; [Project Pitfalls §25](project-pitfalls.md)); `500` provider failure (sanitized).

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/preview \
  -H "Content-Type: application/json" \
  -d '{ "jiraKey": "ITSM-304" }'
```

---

### POST /api/integrations/preview-draft

The same read-only dry run as [`POST /api/integrations/:id/preview`](#post-apiintegrationsidpreview), on a rule that is not saved: the rule editor's **Preview draft** sends the body its Save would send. The draft is validated and normalised exactly as [`POST /api/integrations`](#post-apiintegrations) would save it (`buildIntegrationRule`: the same defaults, and for an existing `id` the same values kept from the stored rule, such as connections that are left out), but nothing is saved: no mapping baselines are initialised, and the save's 409 guards against moving connections of a rule with links, jobs or intents do not apply. Clients come from `SyncEngine.clientsForConnections` (the same cached, paced clients the rule's sync uses). Nothing is written locally or remotely, no lock is taken and nothing is logged; it also answers while sync is paused for maintenance.

- **Request body**: `rule` (object, required): the body of `POST /api/integrations`; plus exactly one of `jiraKey` (string) or `freshTicketId` (string or number).

```json
{
  "rule": { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "jiraProjectKey": "ITSM", "jiraIssueType": "Incident", "jiraConnectionId": "8d1f...", "freshConnectionId": "c2a4...", "direction": "BIDIRECTIONAL", "statusMappings": [ ... ] },
  "jiraKey": "ITSM-304"
}
```

- **200 OK**: the result of [`POST /api/integrations/:id/preview`](#post-apiintegrationsidpreview). `integrationId` is the saved rule's id when `rule.id` names an existing rule, otherwise `null`.
- **Which links apply**: with the `id` of a saved rule, the draft is that rule: its own links (so a linked record shows `UPDATE`), [ignored records](#get-apiintegrationsidignored-records) and creation intents count as its own, as they are stored now. When the draft changes the Jira or Freshworks connection, the preview still applies that provider's ignored records and does not find links from before connections existed (empty connection ids), although the save deletes the former and assigns the latter; save first to preview that state. Without an `id` (a new rule or a copy), every existing link is another rule's, so a linked record shows `SKIP` (linked under another integration). A disabled draft is previewed with the usual note in `reasons`.
- **Errors** (`{ "error": "..." }`):
  - `400` `Invalid request body` with `details`; the field names in `details.fields` carry the `rule.` prefix (for example `rule.jiraProjectKey`). Also both or neither record key.
  - `400` `Select a Jira and a Freshworks connection to preview the rule` when either connection is missing after normalisation; `400` `jiraConnectionId does not refer to a Jira connection` (or `freshConnectionId ...`) for an unknown connection or one of the wrong type, checked from the rows as in the save (nothing is decrypted).
  - `400`, `404`, `409` and `500` as for [`POST /api/integrations/:id/preview`](#post-apiintegrationsidpreview): a record outside the rule's direction or project, a missing source record, a connection that cannot be read, a provider failure.
- **Not checked** (only the save checks it): that a Freshservice connection can create the rule's Freshworks ticket type.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/preview-draft \
  -H "Content-Type: application/json" \
  -d '{ "rule": { "jiraProjectKey": "ITSM", "jiraIssueType": "Incident", "jiraConnectionId": "'"$JIRA_CONNECTION_ID"'", "freshConnectionId": "'"$FRESH_CONNECTION_ID"'" }, "freshTicketId": 4521 }'
```

---

### POST /api/integrations/preview-bulk/records

Which records a bulk preview runs on ([Sync Engine](sync-engine.md#bulk-preview-many-records)). Read-only; it also answers while sync is paused for maintenance.

- **Request body**:
  - Exactly one of `integrationId` (string, a saved rule) or `rule` (object, a draft as in [`preview-draft`](#post-apiintegrationspreview-draft)).
  - `direction` (required): `JIRA_TO_FRESH` or `FRESH_TO_JIRA`.
  - `source` (required): `LINKED` (the rule's pairs, newest synced first) or `QUERY` (a search on the source side).
  - `query` (string, only with `QUERY`): JQL or a Freshworks filter. Without it, the rule's own scope.
  - `limit` (integer 1 to 200, default 50).
- **200 OK**: `id` is a Jira key or a Freshworks ticket id as a string; a `LINKED` record has no `title`. `total` counts all records of the source, also those past the limit (for Jira it is an estimate); `null` when the listing gives none, or when its total also counts tickets outside the rule's department or company and the listing did not end. `complete` is `true` only when the listing reached its end within the limit, so that `records` are all there are.

```json
{ "records": [{ "id": "ITSM-304", "title": "VPN gateway packet drops in US-East" }], "total": 1240, "complete": false }
```

- **Errors**: `404`, `400` and `409` as for the previews above (`query is only used with the QUERY source` is one of the validation messages). `400` with the sanitized text for a query that the provider or the Freshworks client refuses, and `"field": "query"` when it is the `query` of the request. `429` `{ "error": "The Jira site is rate limited until <time>; try again after that", "pausedUntil": "<time>" }` while the source site is rate limited. `500` any other provider failure (sanitized).

---

### POST /api/integrations/preview-bulk

Previews up to 10 records, in order, one after another. Read-only.

- **Request body**: `integrationId` or `rule`, and `direction`, as above; `records` (array of 1 to 10): Jira keys for `JIRA_TO_FRESH`, positive Freshworks ticket ids (string or number) for `FRESH_TO_JIRA`.
- **200 OK**:

```json
{
  "rows": [
    {
      "id": "ITSM-304",
      "title": "VPN gateway packet drops in US-East",
      "action": "UPDATE",
      "target": "4521",
      "changes": [{ "field": "subject", "current": "VPN gateway drops", "proposed": "VPN gateway packet drops in US-East" }],
      "valuesShortened": false,
      "conflict": null,
      "missingMappings": [],
      "reasons": ["Shows a full sync. A normal poll writes only the fields whose source changed since the last sync."],
      "errors": [],
      "requests": { "jira": 1, "fresh": 2 }
    }
  ],
  "stopped": null
}
```

| Field | Description |
|---|---|
| `action` | `CREATE`, `UPDATE`, `NO_CHANGE` (linked, a full sync would leave every value as it is), `SKIP` or `ERROR` (this record could not be previewed; `errors` says why, the other records go on). |
| `changes` | Only the fields that change, as text; `null` is an empty value, and `current` is absent without a target value. A value over 500 characters is cut, ends in `…` and sets `valuesShortened`. |
| `conflict`, `missingMappings` | As in the [single preview](#post-apiintegrationsidpreview). |
| `requests` | Estimated HTTP requests of a full sync of this record for its fields and link artifacts; zeros for `ERROR`. Not counted: comments, attachments, inline images and sub-tasks; metadata that the clients cache and all records of a rule share (ticket field definitions, date fields, the Jira create screen); retries and further pages; the further hops of a transition path, a status the workflow offers no transition into, and a transition into the status the issue already has; unfinished steps of an earlier run other than the marker cleanup. |
| `stopped` | `null`, or `{ reason, pausedUntil }` when a rate limit of either site ended the batch. `rows` holds the records before it; the record that met the limit has no row. |

- **Errors**: `404`, `400`, `409` as for the previews above. A provider failure of one record is its `ERROR` row, never the status of the request.

---

### POST /api/integrations/routing-check

Checks one Jira issue or Freshworks ticket against every rule on its site, optionally with the rule editor's unsaved rule. Read-only: no lock, new job, log entry or remote write (the JQL check posts to Jira's `jql/match`, which is a query). Its one local effect is that of any provider HTTP 429: the site is paused and its waiting jobs are parked. It also answers while sync is paused for maintenance. The decisions and their order are in [Sync Engine](sync-engine.md#routing-check-one-record-every-rule).

- **Request body**:
  - `connectionId` (string, required): the connection the record is read through, a Jira connection for `jiraKey` and a Freshworks connection for `freshTicketId`.
  - Exactly one of `jiraKey` (string) or `freshTicketId` (string or number).
  - `rule` (object, optional): an unsaved rule, the body of [`POST /api/integrations`](#post-apiintegrations), validated and normalised as [`preview-draft`](#post-apiintegrationspreview-draft) does. With the `id` of a saved rule it stands in for that rule. It must use `connectionId`, or another connection to the same site, on the record's side.

```json
{ "connectionId": "8d1f...", "jiraKey": "ITSM-304" }
```

- **200 OK**:

```json
{
  "record": { "system": "jira", "id": "ITSM-304", "requestedId": "ITSM-304", "title": "VPN gateway packet drops in US-East", "connection": { "id": "8d1f...", "name": "Jira Cloud" } },
  "holders": [],
  "overlap": false,
  "maintenancePaused": false,
  "maintenance": null,
  "rules": [
    {
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "name": "ITSM incidents",
      "draft": false,
      "enabled": true,
      "direction": "BIDIRECTIONAL",
      "connection": { "id": "8d1f...", "name": "Jira Cloud" },
      "target": "Freshservice: type Incident, group 27000012345",
      "outcome": "MATCH",
      "steps": [
        { "check": "ROUTING", "result": "PASSED", "text": "Matches project ITSM, type Incident" },
        {
          "check": "FILTERS",
          "result": "PASSED",
          "text": "Matches the trigger filters for new records",
          "filters": [
            { "kind": "CONDITION", "depth": 0, "text": "priority EQUALS \"High\"", "result": true, "values": "[\"high\",\"2\"]" }
          ]
        },
        { "check": "JQL", "result": "PASSED", "text": "Matches the JQL filter: labels = vpn" }
      ],
      "hold": null,
      "blockers": []
    }
  ]
}
```

| Field | Description |
|---|---|
| `record.system` | `jira` or `fresh`. |
| `record.id` / `record.requestedId` | The id the provider returned (a moved Jira issue has its current key) and the one that was asked for. |
| `record.title` | The issue summary or ticket subject, `""` when empty. |
| `record.connection` | `{ id, name }` of `connectionId`. |
| `holders` | Every link and unfinished creation of the record on its site, whatever connection it went through. |
| `holders[].kind` | `LINK` (a synced pair) or `CREATION` (a creation intent of the record's direction that is not rejected and has no link). |
| `holders[].integrationId`, `integrationName`, `connection` | The owning rule (the name is the id when the rule is gone) and the connection `{ id, name }` it went through. |
| `holders[].counterpart` | The other record (`#12` or an issue key); `null` while the outcome of a creation is unknown. |
| `holders[].siteUnknown` | `true` when that connection cannot be read, so it only counts as the same site and the entry may be another site's record; otherwise absent. |
| `overlap` | Two or more enabled rules have `outcome` `MATCH`: whichever job runs first links the record. |
| `maintenancePaused` | Every rule is held (the maintenance pause, or a window without a connection), so no rule runs now. A rule held by a window of one connection says so in its `blockers`. |
| `maintenance` | `{ detail, until }`, as in [the `maintenance` field of accepted requests](#the-maintenance-field-of-accepted-requests), only while maintenance holds every rule (`maintenancePaused` is then `true`); otherwise `null`. |
| `rules` | Every rule whose connection on the record's side is `connectionId` or another connection to the same site, ordered by `outcome` (the order of the outcome table), then enabled first, then name. Empty when there is none. |
| `rules[].integrationId` | `null` for a draft that is not saved yet. |
| `rules[].name`, `draft`, `enabled` | `draft` marks the `rule` of the request. |
| `rules[].direction` | `null` when the stored configuration cannot be read. |
| `rules[].connection` | `{ id, name }` of the connection the rule reads the record through. |
| `rules[].target` | Where the rule creates the counterpart, as text (`<connection name>: <project and type, or the Freshworks values the rule sets>`); `null` when the rule cannot be checked. |
| `rules[].outcome` | See the table below. |
| `rules[].steps` | The checks made, each `{ check, result, text, filters? }`. |
| `rules[].hold` | Why the rule creates no (second) counterpart (also shown with `NO_MATCH` when both apply), or for `LINKED` what is not settled about the pair (its creation is not complete or waits for review, or its connection cannot be read, so it may be another site's record); otherwise `null`. |
| `rules[].blockers` | Why the rule's jobs would not run now: a missing or unreadable connection, outside the operating schedule, a provider rate limit, or a maintenance window of one connection that holds the rule. A disabled rule is `enabled: false`, not a blocker. |

| `outcome` | Meaning |
|---|---|
| `LINKED` | The record's pair belongs to this rule. |
| `CREATING` | The record matches, and this rule started the creation of the counterpart and has not finished it. |
| `MATCH` | The rule would create the counterpart. |
| `HELD` | The record matches, but it is linked or being created elsewhere (see `hold`). |
| `EXCLUDED` | The record matches, but it was unlinked with re-creation suppressed for this rule. |
| `UNKNOWN` | A check could not be made. |
| `NO_MATCH` | A check rejects the record. |

`LINKED` is reported whatever the checks say; otherwise a failed check gives `NO_MATCH`, then an unknown one `UNKNOWN`. No outcome says whether the rule can run now (`enabled`, `blockers`, `maintenancePaused`).

| `steps[].check` | Meaning |
|---|---|
| `READ` | Present only as `UNKNOWN`: the rule's connection cannot read the record, or the rule cannot be checked or its stored configuration cannot be read. |
| `ROUTING` | Direction with the Jira project and issue type, or the Freshworks ticket type, department, group, company, product and workspace; for a linked rule, the direction only. A Jira sub-task fails here and has no other step. |
| `DISCOVERY` | Freshservice, a rule without a workspace. `FAILED`: the ticket is outside the primary workspace, so polling does not list it. `UNKNOWN`: the workspaces could not be listed; the only unknown check that leaves the outcome alone, because the conditions match and an overlap must stay visible. |
| `FILTERS` | The trigger filters for new or synced records; absent when the rule has none for that scope. |
| `JQL` | The rule's JQL filter (Jira issues only). `FAILED` also covers a JQL that is not valid: Jira answers `jql/match` for one without a match and without an error. [`POST /api/jira/jql/test`](#post-apijirajqltest) tells them apart. |

`steps[].result` is `PASSED`, `FAILED`, `UNKNOWN` or `NOT_RUN` (the JQL of a record an earlier step rejected, or the filters and JQL of a pair whose recovered creation the next run completes without them). `steps[].filters`, on a `FILTERS` step, lists the filter tree in order: `kind` (`CONDITION` or `GROUP`), `depth` (0 at the top level), `text`, `result` (boolean) and, for a condition, `values`, the record's values as compared (trimmed, lower case), shortened (`[redacted]` for a field with a credential name).

- **Errors** (`{ "error": "..." }`):
  - `400` `Invalid request body` with `details` (fields of `rule` carry the `rule.` prefix): no `connectionId`, both or neither record key.
  - `400` `connectionId does not refer to a Jira connection` (or `... a Freshworks connection`); `jiraConnectionId does not refer to a Jira connection` (or `freshConnectionId ...`) for the draft; `The draft does not use this Jira connection or another one to the same site` (or `Freshworks`).
  - `401` without a management token or session.
  - `404` `Jira issue <key> not found` or `Freshworks ticket <id> not found` (a deleted ticket counts as not found).
  - `409` `connectionId` [cannot be read](#get-apiconnections) (the fixed `… cannot be read: …` text).
  - `409` with `pausedUntil` (ISO timestamp): the site of `connectionId` is paused for its rate limit and was not asked.
  - `500` provider failure (sanitized) while reading the record through `connectionId`.

A failure that concerns one rule only (its own connection cannot read the record, the JQL cannot be evaluated, its stored configuration is damaged) is part of the `200` answer.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/routing-check \
  -H "Content-Type: application/json" \
  -d '{ "connectionId": "'"$JIRA_CONNECTION_ID"'", "jiraKey": "ITSM-304" }'
```

---

### DELETE /api/integrations/:id

Deletes an integration rule from SQLite by ID. Sync links, synced tasks/comments/attachments, migration tasks and polling state cascade. Its `PENDING` and `FAILED` queue jobs, creation intents and side-effect intents are removed explicitly (no foreign key); `COMPLETED` jobs are left to retention and `sync_logs` are kept. It parses the rule only to snapshot it for its `DELETE` revision and tolerates a parse failure (no snapshot), so it also deletes a row whose stored configuration cannot be parsed (listed in `invalid` of `GET /api/integrations`); its synced pairs are then forgotten.

The rule's history is kept: the deletion records a `DELETE` [revision](#get-apiintegrationsidrevisions) with the stored rule as its snapshot (none for a row that cannot be parsed), in the same transaction, and `GET /api/integrations/:id/revisions` keeps answering for the deleted id. A refused delete (`409`) records nothing. A deleted rule cannot be restored.

- **Method**: `DELETE`
- **Path**: `/api/integrations/:id`
- **Path Parameters**:
  - `id` (string, required): Integration rule UUID
- **Request Body**: None

#### Response (200 OK)

```json
{
  "success": true,
  "jobsRemoved": 3
}
```

`jobsRemoved` is the number of queue jobs deleted.

**404 Not Found**: `{ "error": "Integration not found" }` when no integration has this ID.

**409 Conflict**: `{ "error": "Integration has a sync job or migration in progress; cancel the migration and wait for it to stop, or retry shortly" }` when a `PROCESSING` queue job or a `RUNNING`, `PAUSING` or `CANCELLING` migration task belongs to it. Nothing is deleted.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X DELETE http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e
```

---

### GET /api/integrations/:id/revisions

The history of one rule, newest first. Every write of a rule records a revision in the same transaction as the write: a save through [POST /api/integrations](#post-apiintegrations), an import, a [declarative apply](#post-apiintegrationsapply), a [rollback](#post-apiintegrationsidrevisionsversionrollback) and a deletion. A write whose stored configuration equals the latest revision's records none (`id` and timestamps are ignored, a missing value equals `null`). A revision holds a snapshot of the rule as stored after the write (read back inside the transaction), without `createdAt` and `updatedAt`; snapshots keep the connection ids, `slug` and `enabled`, and hold no credentials. The history has no foreign key to `integrations`, so it outlives a deleted rule, and retention never purges it ([Database](database.md#315-integration_revisions)).

- **Method**: `GET`
- **Path**: `/api/integrations/:id/revisions`
- **Query Parameters**:

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | No | `20` | Maximum number of revisions to return (`1`–`100`) |
| `before` | integer | No | none | Only revisions with a version below this one (`>= 1`); pass the previous page's `nextBefore` |

Unknown parameters and values outside the schema return `400 { "error": "Invalid revisions query" }`. A blank value counts as absent. `404 { "error": "Integration not found" }` only when the id has neither a rule nor any revision: the history of a deleted rule is still listed.

#### Response (200 OK)

```json
{
  "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
  "currentVersion": 4,
  "revisions": [
    {
      "version": 4,
      "kind": "ROLLBACK",
      "actor": "session:3fa91c0e",
      "summary": "Rolled back to v2",
      "note": "Back to the mappings before the priority change",
      "restoredVersion": 2,
      "createdAt": "2026-12-12 09:14:03",
      "changes": [
        {
          "field": "priorityMappings",
          "label": "Priority mappings",
          "before": [{ "jiraPriority": "Highest", "freshPriority": 4 }, { "jiraPriority": "Blocker", "freshPriority": 4 }],
          "after": [{ "jiraPriority": "Highest", "freshPriority": 4 }],
          "added": [],
          "removed": [{ "jiraPriority": "Blocker", "freshPriority": 4 }]
        }
      ],
      "restorable": false
    },
    {
      "version": 3,
      "kind": "UPDATE",
      "actor": "management-token",
      "summary": "Changed: Priority mappings",
      "note": null,
      "restoredVersion": null,
      "createdAt": "2026-12-11 16:40:51",
      "changes": [ { "field": "priorityMappings", "label": "Priority mappings", "before": ["…"], "after": ["…"], "added": ["…"], "removed": [] } ],
      "restorable": true
    }
  ],
  "nextBefore": 3
}
```

- `currentVersion` is the latest version of an existing rule, `null` when the rule was deleted.
- `kind` and its `summary`:
  - `BASELINE`: `Recorded at upgrade`, version 1 of a rule that existed before the upgrade to schema version 3 (actor `system`).
  - `CREATE`: `Created`.
  - `UPDATE`: `Changed: <label>, <label>` (the changed settings in the rule editor's order), `Enabled` or `Disabled` when that is the only change, `Updated` when the previous configuration is unknown.
  - `IMPORT`: `Imported` ([native](#post-apiintegrationsimport) or [external](#post-apiintegrationsimportexternal) import).
  - `APPLY`: `Applied: <label>, <label>` for a rule a [declarative apply](#post-apiintegrationsapply) updated, `Applied` when the previous configuration is unknown (a rule it created).
  - `ROLLBACK`: `Rolled back to v<N>`, with `restoredVersion` N.
  - `DELETE`: `Deleted`.
- `actor` is `session:<first 8 hex characters of the session's token hash>` (never part of the cookie), `management-token` for a bearer request, `insecure-local`, or `system` for a revision the server recorded itself. It is the same string as the request's [admin audit](#get-apiauditadmin) entry.
- `note` is the `changeNote` of the save or rollback, or `null`.
- `createdAt` is SQLite UTC text (`YYYY-MM-DD HH:MM:SS`).
- `changes` compares the revision with the previous revision that has a snapshot (also across pages), one entry per changed top-level setting with its `label`, the stored values `before` and `after` (`null` when unset) and, for list settings, the items `added` and `removed` (compared by their JSON with sorted keys). It is `[]` for the first revision and for a revision without a snapshot.
- `restorable` is `true` when the rule exists, the revision has a snapshot, is not a `DELETE` and is not the current version.
- `nextBefore` is the version to pass as `before` for older revisions, `null` when there are none.

A revision has no snapshot when the rule's stored configuration could not be parsed at the time (the baseline or the deletion of such a row); the stored text is never copied ([Project Pitfalls §25](project-pitfalls.md#25-one-unreadable-row-never-stops-the-other-rules)).

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/revisions?limit=20"
```

---

### POST /api/integrations/:id/revisions/:version/rollback

Restores the configuration of an earlier revision as an ordinary save of the rule. The rule is built from the revision's snapshot alone, as a new rule would be (`buildIntegrationRule` without the stored rule), so nothing falls back to the stored value: a setting the snapshot does not have (for example in a `BASELINE` of a rule saved before the setting existed) is cleared or takes its default. The rule keeps its id, `createdAt`, current `jiraConnectionId` and `freshConnectionId`, current `slug` (its identity for [declarative apply](#post-apiintegrationsapply)), current `enabled` and current folder and tags ([organization](#put-apiintegrationsidorganization), which are not part of a revision); everything else, the name included, comes from the revision. The body is validated with the schema of [POST /api/integrations](#post-apiintegrations) and goes through the same guards, mapping baselines and revision as a save: it records a new `ROLLBACK` revision and never rewrites the history.

A rollback changes only the stored rule. It writes nothing to Jira or Freshworks and does not undo writes the sync already made there. On linked pairs, the mapped targets whose field, status, priority or user mappings (or labels ⟷ tags filter) differ from the pair's stored mapping signatures are written again (a status, priority or assignee without a field mapping only when a restored row or user mapping maps the value recorded in the pair's baseline to something else than it was last sent with, [Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)) when the pair is next synced (a change of one of its records or the linked-record sweep); the other settings (templates, Jira transition settings, comment and attachment options, filters, the schedule) apply only to later processing ([Sync Engine §18](sync-engine.md#18-rule-history-and-rollback)).

- **Method**: `POST`
- **Path**: `/api/integrations/:id/revisions/:version/rollback`
- **Path Parameters**:
  - `id` (string, required): Integration rule UUID
  - `version` (integer, required): the version to restore, `1`–`999999999`
- **Headers**: `Content-Type: application/json` when a body is sent

#### Request Body

Optional. `{ "changeNote": "Back to the mappings before the priority change" }`: the note of the new revision, trimmed, at most 500 characters, blank or `null` for none. Any other key returns `400 Invalid request body`.

#### Responses

- **200 OK**:
  ```json
  {
    "success": true,
    "integration": { "id": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "name": "ITSM Incidents ⟷ Freshservice", "enabled": true, "...": "..." },
    "version": 5
  }
  ```
  `integration` is the rule as saved; `version` is the new revision.

| Status | When | Body |
|---|---|---|
| `400` | `version` is not a positive integer | `{ "error": "Invalid revision version" }` |
| `404` | No rule has this id (also a deleted rule: its history can be read, not restored) | `{ "error": "Integration not found" }` |
| `404` | The rule has no revision with this version | `{ "error": "Revision not found" }` |
| `409` | The rule's stored configuration cannot be parsed | `{ "error": "The stored configuration of this rule cannot be read, so no revision can be restored over it; delete the rule instead" }` (fixed text, never the stored row) |
| `409` | The revision records a deletion | `{ "error": "Revision 3 records a deletion and cannot be restored" }` |
| `409` | The revision has no snapshot | `{ "error": "Revision 3 has no stored configuration and cannot be restored" }` |
| `400` | The snapshot no longer passes validation (for example a setting whose rules became stricter) | `{ "error": "Revision 3 cannot be restored: <first validation message>", "details": { … } }` |
| `409` | The rule built from the snapshot, with the current connections, slug and on/off state, equals the stored rule; nothing is saved | `{ "error": "Revision 3 matches the current configuration" }` |
| `400`, `409` | A guard of [POST /api/integrations](#post-apiintegrations) refuses the save. The connections do not change, so in practice: an enabled rule whose connection cannot be read (`409 The rule cannot be saved enabled: …`), or a Service Request ticket type on a Freshservice connection (`400`) | As for `POST /api/integrations` |

The checks run in this order.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST \
  http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/revisions/2/rollback \
  -H "Content-Type: application/json" \
  -d '{ "changeNote": "Back to the mappings before the priority change" }'
```

---

### PUT /api/integrations/:id/organization

Sets the folder and the tags of one rule (JFSHD-179). Both are organization of the Sync rules page only ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)): this route is not a rule save. It runs none of the save guards, records no [revision](#get-apiintegrationsidrevisions), does not change the rule's `updatedAt`, configuration, queue jobs, checkpoints, links, owner or position in the list, and writes nothing to Jira or Freshworks. It also works on a row whose stored configuration cannot be parsed (listed in `invalid`).

- **Method**: `PUT`
- **Path**: `/api/integrations/:id/organization`
- **Headers**: `Content-Type: application/json`
- **Request Body** (strict; both keys required, unknown keys are refused):

| Field | Type | Required | Description |
|---|---|---|---|
| `folderId` | string \| null | **Yes** | Id of an existing folder, or `null` for no folder |
| `tags` | string[] | **Yes** | The rule's tags, replacing the stored ones. Each tag is trimmed, Unicode NFC, runs of white space become one space, and it is lower-cased (`Prod` and `prod` are one tag); 1 to 32 characters, no commas or control characters. Each tag is kept once and the list is sorted by code point. At most 20 tags (`A rule takes at most 20 tags`) |

- **Response `(200 OK)`**: `{ "success": true, "organization": { "folderId": "b1c2d3e4-5f60-4a71-8b92-a3b4c5d6e7f8", "tags": ["itsm", "prod"] } }` with the stored values
- **Response `(400)`**: an invalid body (a tag that is blank, too long or has a comma, more than 20 tags, an unknown key, a missing key)
- **Response `(404)`**: `{ "error": "Integration not found" }`
- **Response `(409)`**: `{ "error": "The selected folder no longer exists; reload the page and choose another folder" }` when `folderId` names no folder (for example one deleted meanwhile); nothing changes

The admin audit log records it as `integration.organize` with the summary `{ "changed": ["Folder", "Rule tags"] }` (the labels that changed) or `{ "unchanged": true }`.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X PUT \
  http://localhost:3000/api/integrations/7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e/organization \
  -H "Content-Type: application/json" \
  -d '{ "folderId": "b1c2d3e4-5f60-4a71-8b92-a3b4c5d6e7f8", "tags": ["prod", "itsm"] }'
```

---

### POST /api/rule-folders

Creates an empty folder (one level, no nesting) for the Sync rules page (JFSHD-179).

- **Method**: `POST`
- **Path**: `/api/rule-folders`
- **Request Body** (strict): `{ "name": "Production" }`. The name is trimmed, Unicode NFC, and every run of white space becomes one space; the letter case is kept. 1 to 64 characters, no control characters. Names are unique without regard to letter case (`Production` and `production` are one folder)
- **Response `(201 Created)`**: `{ "success": true, "folder": { "id", "name", "createdAt", "updatedAt" } }`
- **Response `(400)`**: an invalid body or name
- **Response `(409)`**: `{ "error": "A folder named \"Production\" already exists" }` (the stored spelling), when another folder has the name without regard to letter case

Admin audit: `rule_folder.create`, resource type `rule_folder`, resource id the new folder, summary `{ "name" }`.

---

### PUT /api/rule-folders/:id

Renames a folder. Its rules stay in it. A change of letter case only (`production` to `Production`) is a valid rename.

- **Method**: `PUT`
- **Path**: `/api/rule-folders/:id`
- **Request Body** (strict): `{ "name": "Prod" }`, normalized and limited as in [POST /api/rule-folders](#post-apirule-folders)
- **Response `(200 OK)`**: `{ "success": true, "folder": { "id", "name", "createdAt", "updatedAt" } }`
- **Response `(400)`**: an invalid body or name
- **Response `(404)`**: `{ "error": "Folder not found" }`
- **Response `(409)`**: `{ "error": "A folder named \"Prod\" already exists" }` when another folder has the name

Admin audit: `rule_folder.rename`, summary `{ "name", "previousName" }`.

---

### DELETE /api/rule-folders/:id

Deletes a folder. In one transaction its rules move to no folder and the folder is deleted. Only the folder is removed: the rules keep their settings, tags, links, history and on/off state, and nothing changes in Jira or Freshworks.

- **Method**: `DELETE`
- **Path**: `/api/rule-folders/:id`
- **Request Body**: None
- **Response `(200 OK)`**: `{ "success": true, "rulesMoved": 3 }`, the number of rules that were in the folder
- **Response `(404)`**: `{ "error": "Folder not found" }`

Admin audit: `rule_folder.delete`, summary `{ "name", "rulesMoved" }`.

---

### GET /api/integrations/templates

Starter rule templates for the setup wizard: `itsm-incident`, `service-request` (one-way `FRESH_TO_JIRA`, because Freshservice cannot create Service Requests) and `bug-escalation` (tag/label trigger filters on new items, and a two-way labels ⟷ tags mapping whose `DENY` `labelTagFilter` keeps those two routing items on their own side). A template carries no connections, project key or name. A template may carry `platforms` (`["freshservice"]` on `service-request`); absent, it is offered for both products. The editor offers 'Service request' only for a Freshservice connection (or before a connection is chosen), and on a Freshdesk connection a template sets its ticket type only when the connection's ticket types include it, otherwise the type already in the form is kept.

- **Response `(200 OK)`**:
  ```json
  { "templates": [ { "id": "itsm-incident", "name": "ITSM incident", "description": "...",
      "jiraIssueTypeCandidates": ["Incident", "[System] Incident", "Task"], "freshTicketType": "Incident",
      "rule": { "direction": "BIDIRECTIONAL", "conflictResolution": "LAST_WINS", "statusMappings": [], "priorityMappings": [],
                "fieldMappings": [], "triggerFilters": {}, "...": "..." } } ] }
  ```

### POST /api/integrations/auto-map

Suggests mappings for a rule from live metadata. Nothing is saved; the wizard adds the suggestions as unsaved rows. Reads the Jira project (statuses, priorities, issue types), the Jira create screen of the issue type (`createmeta`, for writable fields and option values) and the Freshworks ticket fields. A Jira status whose name matches a Freshworks status label of the connection (custom statuses included, the same list as `statuses` of [`GET /api/fresh/metadata`](#get-apifreshmetadata)) is suggested with that code (`reason`: `Status name "X" matches Freshworks status "Y"`) before the keyword and category rules for codes 2–5.

- **Request body**: `{ "jiraConnectionId": "...", "freshConnectionId": "...", "jiraProjectKey": "IT", "jiraIssueType": "Task", "direction": "BIDIRECTIONAL" }`, and optionally `"freshWorkspaceId": 3` (a positive integer): the Freshservice ticket fields are then read for that workspace, as the rule editor's `GET /api/fresh/metadata?workspaceId=3` reads them
- **Response `(200 OK)`**: every suggestion carries a human-readable `reason`.
  ```json
  {
    "fieldMappings": [ { "jiraField": "customfield_10050", "freshField": "cf_tier", "direction": "BIDIRECTIONAL",
                         "syncOnCreate": true, "syncOnUpdate": true, "valueMapping": [ { "from": "Bronze plan", "to": "Bronze-plan" } ], "reason": "..." } ],
    "statusMappings": [ { "jiraStatus": "To Do", "freshStatus": "2", "isCreationDefault": true, "reason": "..." } ],
    "priorityMappings": [ { "jiraPriority": "Highest", "freshPriority": 4, "reason": "..." } ],
    "skipped": [ { "side": "both", "field": "customfield_10060", "reason": "\"Approver\": type not auto-mappable (...); map manually" } ]
  }
  ```
- **Response `(400)`**: a connection id of the wrong type, or `Issue type "X" is not available in project KEY`. Provider failures return `500` with a sanitized message.

Matching rules are described in [Configuration § Setup Wizard](configuration.md#4-setup-wizard-dashboard-ui).

### GET /api/integrations/export

Downloads every integration rule in Sync Hub's own export format. Rows whose stored configuration cannot be parsed are left out, without a note in the file. Rules are exported as stored, minus `id`, `createdAt`, `updatedAt`, `jiraConnectionId` and `freshConnectionId`; `slug` is included when the rule has one. Each rule also carries `organization`, always written, after the connection names: `{ "folder": <folder name> | null, "tags": [...] }` (JFSHD-179; the folder by name, because folder ids belong to the instance). Instead of the connection ids, `jiraConnectionName` and `freshConnectionName` carry the names of the rule's assigned connections (absent when unassigned); only [POST /api/integrations/apply](#post-apiintegrationsapply) reads them. Rules contain no credentials (those live in connections, which are instance-specific and not exported). An empty list is allowed.

- **Response `(200 OK)`**, header `Content-Disposition: attachment; filename="sync-hub-integrations-YYYY-MM-DD.json"`:
  ```json
  {
    "format": "jira-fresh-sync-hub/integrations",
    "version": 1,
    "exportedAt": "2026-01-15T10:00:00.000Z",
    "integrations": [
      { "name": "SD ⟷ Freshworks", "slug": "sd-bugs", "enabled": true, "jiraProjectKey": "SD", "jiraIssueType": "Bug", "direction": "BIDIRECTIONAL", "statusMappings": [], "...": "...",
        "jiraConnectionName": "Jira Cloud", "freshConnectionName": "Freshservice",
        "organization": { "folder": "Production", "tags": ["itsm", "prod"] } }
    ]
  }
  ```

### GET /api/integrations/:id/export

Same envelope with a single rule. Filename: `sync-hub-integration-<slug-of-name>-YYYY-MM-DD.json` (slug is lowercase, non-alphanumerics become `-`, at most 60 characters, fallback `rule`). Unknown id returns `404 { "error": "Integration not found" }`.

### POST /api/integrations/import

Imports a file produced by the export endpoints. The body is the envelope itself. `version` must be `1` and `integrations` a non-empty array of at most 200 rules; each rule is validated with the same schema as `POST /api/integrations`. Every rule is saved as a NEW integration: new id, `enabled: false` (enable after review), no connections (assign a Jira and a Freshworks connection before enabling), fresh `createdAt`/`updatedAt`; `id`, timestamps, `enabled`, connection IDs and connection names (`jiraConnectionName`, `freshConnectionName`) inside the file are ignored. A rule's `slug` is kept. A rule's `organization` (`{ folder, tags }`, both optional; a blank folder is none) sets its folder and tags (JFSHD-179): the folder is found by name without regard to letter case or created, and the tags are normalized and limited as in [PUT /api/integrations/:id/organization](#put-apiintegrationsidorganization). A rule without `organization` (a file from an earlier version) is imported with no folder and no tags. Absent optional fields get the same defaults as `POST /api/integrations`. All rules are validated before any is saved, so a bad file imports nothing. Each saved rule gets an `IMPORT` [revision](#get-apiintegrationsidrevisions) in the same transaction.

Import always creates rules, so it refuses a slug that a stored rule already has; to update the rules of a file in place, apply it with [POST /api/integrations/apply](#post-apiintegrationsapply).

- **Response `(200 OK)`**: `{ "success": true, "count": 1, "integrations": [ ...saved rules... ] }`
- **Response `(400)`**: `{ "error": "Integration #3 (index 2) is invalid at jiraProjectKey: ..." }` (also for a wrong `format`, unsupported `version`, or a missing/empty/oversized `integrations` array), or `{ "error": "Integrations #1 and #2 have the same slug \"sd-bugs\"" }`
- **Response `(409)`**: `{ "error": "The slug \"sd-bugs\" is already used by the integration rule \"SD ⟷ Freshworks\"; import creates new rules, so apply the file (POST /api/integrations/apply) to update it" }`

### POST /api/integrations/apply

Declarative configuration, or config as code (JFSHD-165): creates or updates the rules of an export file, matched by their `slug`, all or nothing. The body is the envelope of [GET /api/integrations/export](#get-apiintegrationsexport), so rules exported from one instance can be kept in Git and applied to another. The [`sync-hub` CLI](tools-and-scripts.md#5-sync-hub-cli) wraps this route and its [dry run](#post-apiintegrationsapplydry-run); workflow and a CI example: [Migration Guide](migration.md#declarative-apply-config-as-code).

- **Method**: `POST`
- **Path**: `/api/integrations/apply`
- **Headers**: `Content-Type: application/json`

#### Request Body

The export envelope: `format` `"jira-fresh-sync-hub/integrations"`, `version` `1` and `integrations`, an array of 1 to 200 rules; `exportedAt` may be left out. Each rule is validated with the schema of [POST /api/integrations](#post-apiintegrations), with these differences:

| Field | Type | Required | Description |
|---|---|---|---|
| `slug` | string | **Yes** | The rule's config slug (format as in [POST /api/integrations](#post-apiintegrations)): apply finds the rule to update by it. Distinct within the file |
| `jiraConnectionName` | string | No | Name of the Jira connection to assign, 1–120 characters, as the export writes it |
| `freshConnectionName` | string | No | Name of the Freshworks connection to assign, 1–120 characters |
| `organization` | object | No | `{ folder, tags }` as in the export (JFSHD-179). Present: apply sets exactly that folder and these tags. Absent (a file from an earlier version): the rule's stored folder and tags stay |

`id`, `createdAt`, `updatedAt`, `jiraConnectionId`, `freshConnectionId` and `enabled` inside the file are ignored. A top-level key the schema does not know is ignored without an error, as in `POST /api/integrations`, so a misspelt setting takes its default (the dry run lists that as a change when the stored value differs); an unknown key inside `linkedSweep`, `titleTemplates`, `commentHeaderTemplates` or `labelTagFilter` is refused with `400`, as there. The body is limited to 1 MiB (Fastify's default, as for import; a larger one answers `413`).

#### Processing

For each rule of the file, in file order:

1. **Match by slug.** The stored rule with the same `slug` is the one to update. When no rule has it, the rule is created.
2. **Build from the file alone.** The rule is built as a new rule would be (`buildIntegrationRule` without the stored rule, as a [rollback](#post-apiintegrationsidrevisionsversionrollback) builds one): a setting the file leaves out takes the default of `POST /api/integrations`, never the stored value. Apply complete rules, such as an edited export.
3. **Instance state stays.** An updated rule keeps its id, `createdAt` and on/off state (and, when the file has no `organization`, its folder and tags). A created rule gets a new id and is saved disabled. The file's `enabled` is ignored either way: apply never switches a rule on or off.
4. **Connections by name.** A connection name must match exactly one connection of that type, otherwise the rule is refused with `No Jira connection is named "X"` or `2 Jira connections are named "X"; give them distinct names` (`Freshworks` for `freshConnectionName`). Without a name, an updated rule keeps its connection and a created rule has none.
5. **Compare.** A rule whose built configuration equals the stored one (compared after normalisation, as the [rule history](#get-apiintegrationsidrevisions) compares revisions), and whose folder and tags do not change (step 6), is `unchanged` and is not written. Otherwise its `action` is `update`, or `create` when no rule had the slug.
6. **Folder and tags.** When the file has `organization`, the folder is found by name without regard to letter case, or created when missing (at apply, not in the dry run), and the folder and tags are set as the file has them; a difference of letter case alone is no change. A difference is added to the item's `changes` as the two entries `{ "field": "organization.folder", "label": "Folder", ... }` and `{ "field": "organization.tags", "label": "Rule tags", "added": [...], "removed": [...], ... }`. A rule whose only difference is its folder or tags is `update` but is not written as a rule: no save guard runs, no `APPLY` revision is recorded and `updatedAt` stays, and its `version` is the current version. A create lists no `changes`.
7. **Guards.** Each create, and each update that changes the rule itself, must pass the guards of [POST /api/integrations](#post-apiintegrations): connection types, a slug another rule has, both connections for an enabled rule, a running link reconcile, a connection change of a rule with links or with open creation intents or while a job or migration of the rule runs, an unreadable connection of an enabled rule, the Freshservice Service Request ticket type, on a Freshdesk connection sub-task sync, a Freshworks department and a Freshservice workspace, and on a Freshservice connection a Freshdesk company and product. A stored rule with the slug whose configuration cannot be parsed is refused with the fixed text `The stored configuration of the integration rule with this slug cannot be read, so it cannot be updated; delete that rule first`.

When no rule is refused, every create and update is saved in one transaction through the save path of `POST /api/integrations`, with the folders and tags of the file's `organization` (folders it names are created in the same transaction). Each create and each update that changes the rule itself records an `APPLY` [revision](#get-apiintegrationsidrevisions) with the caller as actor and no note. When any rule is refused, nothing is saved. A save that fails inside the transaction (a collision with legacy links when connections are assigned, see [POST /api/integrations](#post-apiintegrations)) rolls back every rule of the file, and every folder it created, and answers the same `409`.

Apply never deletes a rule the file does not list, never changes on/off state and never writes to Jira or Freshworks. Mappings are copied as they are, so custom field ids, Jira account ids, Freshworks agent, workspace, group, department, company and product ids, and status and priority names must be valid on the target instance. The request is written to the admin audit log as `integration.apply` ([GET /api/audit/admin](#get-apiauditadmin)). See [Project Pitfalls §41](project-pitfalls.md#41-declarative-apply-matches-by-slug-builds-from-the-file-alone-and-saves-all-or-nothing).

#### Responses

- **200 OK**: every rule of the file, in file order.
  ```json
  {
    "dryRun": false,
    "applied": true,
    "summary": { "create": 1, "update": 1, "unchanged": 1 },
    "results": [
      {
        "slug": "itsm-incidents",
        "name": "ITSM Incidents ⟷ Freshservice",
        "action": "update",
        "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
        "changes": [
          {
            "field": "priorityMappings",
            "label": "Priority mappings",
            "before": [{ "jiraPriority": "Highest", "freshPriority": 4 }, { "jiraPriority": "Blocker", "freshPriority": 4 }],
            "after": [{ "jiraPriority": "Highest", "freshPriority": 4 }],
            "added": [],
            "removed": [{ "jiraPriority": "Blocker", "freshPriority": 4 }]
          }
        ],
        "version": 6
      },
      { "slug": "sd-requests", "name": "SD Requests ⟷ Freshservice", "action": "create", "integrationId": "2c4e6a80-1b3d-4f5a-9c7e-0d2f4b6a8c1e", "changes": [], "version": 1 },
      { "slug": "dev-bugs", "name": "DEV ⟷ Freshworks", "action": "unchanged", "integrationId": "5d7f9b1c-3e5a-4c7d-8f9a-1b3c5d7e9f2a", "changes": [] }
    ]
  }
  ```
  - `name` is the name the file sets (the `POST /api/integrations` default when it has none).
  - `action` is `create`, `update` or `unchanged`.
  - `changes` lists the settings an update changed, as the [rule history](#get-apiintegrationsidrevisions) lists them; it is `[]` for a create and an unchanged rule.
  - `version` is the revision the save recorded; an unchanged rule has none.
- **400 Bad Request**: an invalid envelope or rule (the messages of [POST /api/integrations/import](#post-apiintegrationsimport), for example `Integration #2 (index 1) is invalid at slug: slug is required: apply finds the rule to create or update by its slug`), or a slug two rules of the file share. Nothing is saved and no results are returned.
  ```json
  { "error": "Integrations #1 and #3 have the same slug \"itsm-incidents\"" }
  ```
- **409 Conflict**: at least one rule cannot be applied and nothing was saved. The body is the full result, each refused rule with its `error`; a rule that would be created has `integrationId: null`.
  ```json
  {
    "dryRun": false,
    "applied": false,
    "summary": { "create": 1, "update": 1, "unchanged": 0 },
    "results": [
      { "slug": "itsm-incidents", "name": "ITSM Incidents ⟷ Freshservice", "action": "update", "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e", "changes": [ { "field": "priorityMappings", "label": "Priority mappings", "...": "..." } ] },
      { "slug": "sd-requests", "name": "SD Requests ⟷ Freshservice", "action": "create", "integrationId": null, "changes": [],
        "error": "No Freshworks connection is named \"Freshservice Prod\"" }
    ],
    "error": "1 of 2 integration rules cannot be applied; nothing was saved"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/apply \
  -H "Content-Type: application/json" \
  -d @rules.json
```

---

### POST /api/integrations/apply/dry-run

The plan of [POST /api/integrations/apply](#post-apiintegrationsapply) for the same body, with nothing saved: the same validation, matching, connection names, comparison (folder and tags included) and guards. It is a separate route rather than a flag so that a CI job diffing every pull request writes nothing, not even an admin audit entry: it is one of the read-only `POST` routes, never audited ([GET /api/audit/admin](#get-apiauditadmin)).

- **Method**: `POST`
- **Path**: `/api/integrations/apply/dry-run`
- **Headers**: `Content-Type: application/json`

#### Request Body

The same as for [POST /api/integrations/apply](#post-apiintegrationsapply).

#### Responses

- **200 OK**: every rule of the file with the action apply would take.
  ```json
  {
    "dryRun": true,
    "applied": false,
    "summary": { "create": 1, "update": 1, "unchanged": 1 },
    "results": [
      { "slug": "itsm-incidents", "name": "ITSM Incidents ⟷ Freshservice", "action": "update", "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
        "changes": [ { "field": "priorityMappings", "label": "Priority mappings", "before": ["…"], "after": ["…"], "added": [], "removed": ["…"] } ] },
      { "slug": "sd-requests", "name": "SD Requests ⟷ Freshservice", "action": "create", "integrationId": null, "changes": [] },
      { "slug": "dev-bugs", "name": "DEV ⟷ Freshworks", "action": "unchanged", "integrationId": "5d7f9b1c-3e5a-4c7d-8f9a-1b3c5d7e9f2a", "changes": [] }
    ]
  }
  ```
  `integrationId` is `null` for a rule apply would create; no result has a `version`.
- **400 Bad Request**: as for apply.
- **409 Conflict**: the body of apply's `409`, with `"dryRun": true`.

A `200` does not guarantee that the apply succeeds. The configuration can change between the two requests, and the apply then plans again and runs every guard inside its transaction. A collision with legacy links is found only by the save itself, so the dry run cannot report it.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/apply/dry-run \
  -H "Content-Type: application/json" \
  -d @rules.json
```

---

### POST /api/integrations/import/external

Imports exported configuration JSON from external sync engines. Automatically translates status transition configurations, priority tables, user sync configs, field mappings, and trigger filters into native Integration Rules and stores them in SQLite.

Imported rules are always saved disabled (`enabled: false`); enable each one after review to start synchronization. Each saved rule gets an `IMPORT` [revision](#get-apiintegrationsidrevisions) in the import's transaction (none when a replaced rule does not change). An external configuration carries no connections and no slug: a new rule starts with none (assign connections before enabling), and a rule that replaces an existing one keeps that rule's connections, `slug`, folder and tags. The external format carries no resolve fields, Jira transition fields or paths and no custom closed statuses: `freshResolveFields`, `jiraTransitionFields`, `jiraTransitionPaths` and `freshClosedStatuses` are saved empty, also when the import replaces an existing rule, so re-enter them after a re-import.

- **Method**: `POST`
- **Path**: `/api/integrations/import/external`
- **Headers**: `Content-Type: application/json`

#### Request Body

A valid exported configuration JSON object containing `triggers`, `types`, and `propertiesConfiguration`.

A replaced enabled rule is checked against its Freshworks connection like a save: a Freshdesk connection refuses sub-task sync and a department (`400`), and a Freshservice connection refuses the Service Request ticket type, a company and a product.

```json
{
  "name": "Exported External Integration",
  "triggers": {
    "left": {
      "configuration": {
        "project": { "key": "ITSM" },
        "jql": "labels = \"synced\""
      }
    },
    "right": {
      "configuration": {
        "query": "status:2"
      }
    }
  },
  "types": [
    {
      "left": { "name": "Incident" },
      "right": { "name": "Incident" },
      "direction": "BIDIRECTIONAL",
      "statusTransitionConfiguration": {
        "groups": [
          {
            "leftValue": "In Progress",
            "rightValue": 3
          }
        ]
      }
    }
  ]
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "success": true,
    "count": 1,
    "integrations": [
      {
        "id": "a9b8c7d6-...",
        "name": "ITSM ⟷ Freshworks",
        "jiraProjectKey": "ITSM",
        "jiraIssueType": "Incident",
        "freshTicketType": "Incident",
        "statusMappings": [ ... ],
        "fieldMappings": [ ... ]
      }
    ],
    "warnings": []
  }
  ```
  `warnings` is always an array. It lists parts of the configuration that were not imported, for example a non-empty Freshworks trigger `query` (the hub does not evaluate Freshworks query strings; recreate it as Freshworks trigger filters before enabling the rule).
- **400 Bad Request**:
  ```json
  {
    "error": "Invalid configuration: expected JSON object"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/import/external \
  -H "Content-Type: application/json" \
  -d @config-export.json
```

---

## Historical Migration & Backfill Engine

### POST /api/migration/dry-run

Simulates a migration query against Jira or Freshworks to preview the matched items, record count, and sample data without modifying database state or creating entities.

- **Method**: `POST`
- **Path**: `/api/migration/dry-run`
- **Headers**: `Content-Type: application/json`

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `integrationId` | string | **Yes** | Integration rule UUID |
| `direction` | string | **Yes** | `"JIRA_TO_FRESH"` or `"FRESH_TO_JIRA"` |
| `query` | string | No | Custom query string. When migrating `JIRA_TO_FRESH`, this is a JQL string. When migrating `FRESH_TO_JIRA`, this is a Freshworks filter query. If omitted, the default query from the integration rule is used. |

```json
{
  "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
  "direction": "JIRA_TO_FRESH",
  "query": "project = \"ITSM\" AND created >= \"2026-01-01\" ORDER BY created DESC"
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "total": 42,
    "preview": [
      {
        "key": "ITSM-304",
        "summary": "VPN gateway packet drops in US-East",
        "status": "In Progress",
        "priority": "High",
        "created": "2026-10-24T14:12:00.000Z",
        "alreadySynced": false
      },
      {
        "key": "ITSM-303",
        "summary": "Okta SSO authentication failure on mobile",
        "status": "Open",
        "priority": "Highest",
        "created": "2026-10-23T09:45:00.000Z",
        "alreadySynced": true
      }
    ]
  }
  ```
- **400 Bad Request**: Missing `integrationId` or `direction`, or a refused query (an invalid one, more than 300 matches on Freshdesk, or a query with `department_id` there, which has no departments).
- **404 Not Found**: Unknown integration rule.
- **500 Internal Server Error**: API failure.

Each `preview` item carries `alreadySynced` (boolean): `true` when the record already has a sync link under the rule's connection. The Freshworks direction returns `id`, `subject`, `status`, `priority`, `created` instead of `key`, `summary`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/migration/dry-run \
  -H "Content-Type: application/json" \
  -d '{
    "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
    "direction": "JIRA_TO_FRESH"
  }'
```

---

### POST /api/migration/start

Starts an asynchronous bulk historical migration task. The task runs in the background: it first lists every matching record into SQLite, then syncs them one by one ([Migration](migration.md#1-historical-migration-engine-migrationenginets)).

- **Method**: `POST`
- **Path**: `/api/migration/start`
- **Headers**: `Content-Type: application/json`

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `integrationId` | string | **Yes** | Integration rule UUID |
| `direction` | string | **Yes** | `"JIRA_TO_FRESH"` or `"FRESH_TO_JIRA"` |
| `query` | string | No | Optional custom JQL or Freshworks query filter |

```json
{
  "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
  "direction": "JIRA_TO_FRESH",
  "query": "project = \"ITSM\" AND status != \"Closed\""
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "success": true,
    "task": {
      "id": "c1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "direction": "JIRA_TO_FRESH",
      "query": "project = \"ITSM\" AND status != \"Closed\"",
      "totalItems": 85,
      "processedItems": 0,
      "successItems": 0,
      "failedItems": 0,
      "status": "RUNNING",
      "errors": [],
      "diagnostics": [],
      "createdAt": "2026-11-05T14:45:00.000Z",
      "updatedAt": "2026-11-05T14:45:00.000Z"
    }
  }
  ```
- **400 Bad Request**: Missing mandatory parameters, a rule that cannot run this migration (disabled, a missing connection, another direction), or a query the dry run refuses (above). No task is created.
- **409 Conflict**: A migration or a [link reconcile](#post-apiintegrationsidreconcile-links) of the rule is already running, or maintenance holds the rule (`Sync is paused for maintenance; resume it before starting a migration`, or for a window `<detail>. End the window or wait for its end before starting a migration`, `<detail>` as in [`maintenance`](#the-maintenance-field-of-accepted-requests)). A task that is already running when the pause or a window starts stays `RUNNING` and waits before its next listing page or item until it ends (an item whose sync had begun finishes first); it can still be cancelled.
- **500 Internal Server Error**: Upstream failure or integration not found.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/migration/start \
  -H "Content-Type: application/json" \
  -d '{
    "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
    "direction": "JIRA_TO_FRESH"
  }'
```

---

### GET /api/migration/tasks

Returns the newest 50 migration tasks and every older one that is not finished (a `PAUSED` one waits to be resumed), newest first, with live progress counters. The list also holds the tasks of [link reconcile](#post-apiintegrationsidreconcile-links), told apart by `kind`.

- **Method**: `GET`
- **Path**: `/api/migration/tasks`
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

```json
{
  "tasks": [
    {
      "id": "c1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "kind": "MIGRATION",
      "direction": "JIRA_TO_FRESH",
      "query": "project = \"ITSM\" AND status != \"Closed\"",
      "totalItems": 85,
      "processedItems": 85,
      "successItems": 84,
      "failedItems": 1,
      "status": "COMPLETED",
      "errors": [
        "ITSM-210: Unable to resolve requester email 'unknown@external.org'"
      ],
      "diagnostics": [],
      "itemsStored": true,
      "listed": true,
      "resumable": false,
      "retryableItems": 1,
      "createdAt": "2026-11-05T14:45:00.000Z",
      "updatedAt": "2026-11-05T14:48:22.000Z"
    }
  ]
}
```

`kind` is `MIGRATION` for a historical migration (also every task stored before the field existed) or `RECONCILE` for a link reconcile. On a `RECONCILE` task, `direction` is the rule's direction (`BIDIRECTIONAL` included, used only there), `query` is the window start (ISO 8601), `successItems` counts the linked pairs and `failedItems` the records that need review; the outcome of each record is in `diagnostics` and in the Activity logs.

| Field | Description |
|---|---|
| `totalItems` | For a migration, an estimate until `listed`, then the exact number of records on the list |
| `diagnostics` | The last 100 records of a link reconcile or of a migration made before the item list existed; `[]` otherwise |
| `itemsStored` | The task keeps an [item list](#get-apimigrationtasksiditems) (`false` for a reconcile and for older tasks) |
| `listed` | Every record has been listed; syncing starts only then |
| `pauseReason` | Present only while `PAUSED`: `OPERATOR`, `RESTART` or `RULE_CHANGED` |
| `resumable` | [Resume](#post-apimigrationresumeid) accepts the task: `PAUSED`, or `FAILED` with records left to list or sync |
| `retryableItems` | Failed records of a `COMPLETED` task that [retry-failed](#post-apimigrationretry-failedid) syncs again, otherwise 0 |

A `RUNNING` historical migration that waits for maintenance also carries [`maintenance`](#the-maintenance-field-of-accepted-requests) (`{ detail, until }`); the field is absent otherwise, and never on a `RECONCILE` task.

#### Task Status Values

| Status | Description |
|---|---|
| `QUEUED` | Not written by the current server (tasks start as `RUNNING`); only the column default. A stored `QUEUED` task cannot be cancelled (404) but can be deleted |
| `RUNNING` | Listing or syncing records |
| `PAUSING` | Asked to pause while an item's sync or a listing request was running: no further provider call starts, and the task turns `PAUSED` when that operation ends (`COMPLETED` if it was the last record). Counts as running, like `CANCELLING` |
| `PAUSED` | Stopped, waiting to be resumed. A restart, crash or shutdown leaves a running migration `PAUSED` (`pauseReason: "RESTART"`), and disabling its rule or changing the rule's direction pauses it (`"RULE_CHANGED"`); it is never resumed by itself. A `PAUSED` task does not count as running and survives Clear Finished |
| `CANCELLING` | Cancelled while an item's sync (a reconcile's read or link) was running: no further provider call starts, and the task turns `CANCELLED` when that operation ends. Until then the task counts as running: its rule cannot be deleted, change connections or (a reconcile) be enabled, no other task of the rule starts, and the task cannot be deleted, cancelled again (404) or cleared. A restart turns a stored `CANCELLING` task `CANCELLED` |
| `COMPLETED` | Every record has an outcome, failures included |
| `FAILED` | An unrecoverable error stopped the run, for example a listing that did not reach its end. It can be resumed while records are left to list or sync |
| `CANCELLED` | Task explicitly aborted by administrator; written when the operation running at the cancel has ended |

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET http://localhost:3000/api/migration/tasks
```

---

### GET /api/migration/tasks/:id/items

One page of the records of a migration, in processing order, with their outcomes.

- **Method**: `GET`
- **Path**: `/api/migration/tasks/:id/items`
- **Query Parameters**: `status` (`PENDING`, `SYNCED`, `SKIPPED` or `FAILED`), `q` (up to 200 characters; matches the record or its reason, ignoring case), `limit` (1 to 500, default 100), `after` (the `nextAfter` of the previous page). Other parameters are refused.
#### Response (200 OK)

```json
{
  "items": [
    { "id": 12, "itemKey": "ITSM-210", "status": "FAILED", "reason": "Unable to resolve requester email 'unknown@external.org'", "timestamp": "2026-11-05T14:47:00.000Z" }
  ],
  "nextAfter": null
}
```

`itemKey` is the Jira key, or `#` and the ticket id. A `PENDING` item has `reason: null` and `timestamp: null`. `nextAfter` is `null` on the last page. A task without an item list, or whose list [retention](database.md#retention) removed, answers an empty page.

- **400 Bad Request**: `Invalid migration items query`.
- **404 Not Found**: `Migration task not found`.

---

### GET /api/migration/tasks/:id/export

All records of a migration as CSV, the `PENDING` ones included.

- **Method**: `GET`
- **Path**: `/api/migration/tasks/:id/export`
#### Response (200 OK)

`Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="migration-<id>.csv"`, `Cache-Control: no-store`. A UTF-8 byte order mark, then the columns `record,status,reason,finishedAt,recordUrl`, one row per record in processing order. A value that a spreadsheet would read as a formula gets a leading quote.

- **404 Not Found**: `Migration task not found`.
- **409 Conflict**: `This task keeps no item list to export` (a link reconcile or a task made before the list existed).

---

### POST /api/migration/pause/:id

Asks a running migration to pause. The provider operation in flight finishes; the task is `PAUSING` until then and `PAUSED` after.

- **Method**: `POST`
- **Path**: `/api/migration/pause/:id`
- **Request Body**: None
#### Response (200 OK)

```json
{
  "success": true
}
```

- **404 Not Found**: `Migration task is not running` (also when it is already pausing or cancelling).
- **409 Conflict**: `A link reconcile cannot be paused; cancel it instead`.

---

### POST /api/migration/resume/:id

Continues a `PAUSED` migration, or a `FAILED` one with records left to list or sync, on the rule as it is stored now. Records with an outcome are not touched. An unfinished listing runs again, from an empty list; a finished one is not checked against the migration's query again.

- **Method**: `POST`
- **Path**: `/api/migration/resume/:id`
- **Request Body**: None
#### Response (202 Accepted)

`{ "success": true, "task": { … } }`, the task now `RUNNING`, shaped as in [`GET /api/migration/tasks`](#get-apimigrationtasks).

- **404 Not Found**: `Migration task not found` or `Integration rule not found`.
- **400 Bad Request**: the rule is disabled, a connection is missing, or the rule's direction does not allow the task's direction.
- **409 Conflict**: `This migration cannot be resumed; start a new one`; `A link reconcile cannot be resumed; start it again`; another migration or reconcile of the rule is running; maintenance holds the rule (the texts of [start](#post-apimigrationstart)); `The rule's stored configuration cannot be read`; a connection cannot be read; or `The rule reads Jira from another site now; start a new migration` (or Freshworks).
- **503 Service Unavailable**: `Migration engine is shutting down`.

---

### POST /api/migration/retry-failed/:id

Syncs the failed records of a `COMPLETED` migration again, in the same task. They go back to `PENDING` and the counters go back with them.

- **Method**: `POST`
- **Path**: `/api/migration/retry-failed/:id`
- **Request Body**: None
#### Response (202 Accepted)

As [resume](#post-apimigrationresumeid), with the same refusals. A task without failed records (or not `COMPLETED`) answers 409 `This migration has no failed records to retry`.

---

### POST /api/migration/cancel/:id

Signals cancellation to an active bulk migration task, or to a [link reconcile](#post-apiintegrationsidreconcile-links) task. No further provider call starts; the provider operation already running (an item's sync, a reconcile's read or link) finishes. The task turns `CANCELLING` at once (only from `RUNNING` or `PAUSING`, never over a final status) and `CANCELLED` when that operation ends; meanwhile its rule stays guarded as while it runs (see [Task Status Values](#task-status-values)).

- **Method**: `POST`
- **Path**: `/api/migration/cancel/:id`
- **Path Parameters**:
  - `id` (string, required): Migration task UUID
- **Query Parameters**: None
- **Request Body**: None

#### Response (200 OK)

```json
{
  "success": true
}
```

**404 Not Found**: `{ "error": "Migration task is not running" }` when this server process is not running the task: unknown, already finished, `PAUSED`, already `CANCELLING`, or a stored `QUEUED` row.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/migration/cancel/c1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c
```

---

### DELETE /api/migration/tasks/:id

Deletes an individual migration task and its item list from SQLite execution history. Any task that is not `RUNNING`, `PAUSING` or `CANCELLING` can be deleted (`PAUSED` and `QUEUED` included); cancel a running task and wait for it to turn `CANCELLED` first. Also accessible via `POST /api/migration/tasks/:id/delete`.

- **Method**: `DELETE` or `POST`
- **Path**: `/api/migration/tasks/:id` (or `/api/migration/tasks/:id/delete`)
- **Path Parameters**:
  - `id` (string, required): Migration task UUID

#### Response (200 OK)

```json
{
  "success": true
}
```

- **404 Not Found**: Migration task not found.
- **409 Conflict**: `{ "error": "Cannot delete a migration task that has not stopped; cancel it first or wait for it to stop" }` when the task is `RUNNING`, `PAUSING` or `CANCELLING`.

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X DELETE http://localhost:3000/api/migration/tasks/c1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c
```

---

### POST /api/migration/clear

Bulk clears all historical migration tasks whose status is `COMPLETED`, `FAILED`, or `CANCELLED`. Tasks currently `RUNNING`, `PAUSING`, `PAUSED`, `CANCELLING` or `QUEUED` are preserved.

- **Method**: `POST`
- **Path**: `/api/migration/clear`
- **Request Body**: None

#### Response (200 OK)

```json
{
  "success": true,
  "cleared": 3
}
```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/migration/clear
```

---

## Audit Logs & Manual Synchronization

### GET /api/logs

Retrieves paginated synchronization audit logs with optional status filtering. Logs record polling activity, created/updated entities, comment syncs, attachment transfers, and error traces.

For linked-record field synchronization, `UPDATE_TICKET` / `UPDATE_ISSUE` logs use `SUCCESS` only when a target write was performed (including Jira status transitions). The message lists the sent field names, and `payload` contains `{ "remoteWrite": true, "updatedFields": ["description"] }`. A snapshot refresh with no target field update uses `SKIPPED`, `remoteWrite: false` and an empty field list. These entries do not include field contents. Older log rows are unchanged and may have reported `SUCCESS` for a snapshot-only refresh.

- **Method**: `GET`
- **Path**: `/api/logs`
- **Query Parameters**:

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | No | `50` | Maximum number of log records to return (`1`–`500`) |
| `offset` | integer | No | `0` | Number of records to skip for pagination (`>= 0`) |
| `status` | string | No | `null` | Filter by execution status (`"SUCCESS"`, `"FAILED"`, `"SKIPPED"`); other values return `400` |

#### Response (200 OK)

```json
{
  "logs": [
    {
      "id": "e8a9d1c2-3b4a-5c6d-7e8f-9a0b1c2d3e4f",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "jiraKey": "ITSM-104",
      "freshId": 2048,
      "triggerSource": "POLLING",
      "action": "UPDATE_TICKET",
      "status": "SUCCESS",
      "message": "Updated Freshworks ticket #2048 from Jira ITSM-104 (fields: status)",
      "payload": {
        "remoteWrite": true,
        "updatedFields": ["status"]
      },
      "error": null,
      "createdAt": "2026-11-05T14:50:12",
      "runId": "0d6a6f0e-5d0a-4a57-9a43-0c2a6e1c7b11",
      "attempt": 1,
      "direction": "JIRA_TO_FRESH",
      "ruleVersion": 4
    },
    {
      "id": "f9b0c1d2-4c5b-6d7e-8f9a-0b1c2d3e4f5a",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "jiraKey": "ITSM-105",
      "freshId": null,
      "triggerSource": "POLLING",
      "action": "CREATE_TICKET",
      "status": "FAILED",
      "message": "Failed to create Freshworks ticket for ITSM-105",
      "payload": {
        "summary": "Database connectivity loss"
      },
      "error": "Requester email address cannot be blank",
      "createdAt": "2026-11-05T14:48:05",
      "runId": "5b1f0c9a-7f43-4d0e-8a2b-3f1f6f0e9c22",
      "attempt": 1,
      "direction": "JIRA_TO_FRESH"
    }
  ]
}
```

Every entry carries `runId` and `attempt`; see [GET /api/logs/runs](#get-apilogsruns) for the grouped view. `ruleVersion` is the [revision](#get-apiintegrationsidrevisions) of the rule the handler used, present on the entries written after it resolved the rule (absent on earlier entries, on entries outside a handler run and on rows written before the upgrade).

#### Example cURL

```bash
# Get the first 20 failed logs
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X GET "http://localhost:3000/api/logs?limit=20&status=FAILED"
```

---

### GET /api/logs/runs

Lists the audit log grouped by run, most recent activity first. A run is the processing of one record: one queue job (polling, manual sync or link resync) with all its retries, or one migration item. An entry written outside a run (a polling failure, a resync queuing summary, rows that predate runs) is a run with one entry. The dashboard shows one row per run and expands it to `entries`.

- **Method**: `GET`
- **Path**: `/api/logs/runs`
- **Query Parameters**:

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | No | `50` | Maximum number of runs to return (`1`–`200`) |
| `offset` | integer | No | `0` | Number of matching runs to skip (`>= 0`) |
| `cursor` | integer | No | none | Continue below the previous page's `nextCursor` (`>= 1`) |
| `status` | string | No | none | Filter by run status (`"SUCCESS"`, `"FAILED"`, `"SKIPPED"`); other values return `400` |
| `q` | string | No | none | Search text (trimmed, 1-200 characters). A Jira key (`ITSM-104`, case-insensitive) matches that key exactly; `2048` or `#2048` matches that Freshworks ticket ID exactly; anything else is a case-insensitive substring search over the Jira key, the Freshworks ID, the message and the error (`%`, `_` and `\` are literal) |
| `integrationId` | string | No | none | Only entries of this rule |
| `triggerSource` | string | No | none | `POLLING`, `MANUAL`, `MIGRATION` or `RESYNC_CHECKS` |
| `direction` | string | No | none | `JIRA_TO_FRESH` or `FRESH_TO_JIRA` |
| `from`, `to` | string | No | none | `YYYY-MM-DD` or an ISO 8601 datetime, read as UTC when it has no offset. `from` is inclusive. `to` is exclusive, except that a date-only `to` includes that whole day |
| `runId` | string | No | none | Return only the run with this ID (1-100 characters), as `{ "runs": [run], "nextCursor": null }` or `{ "runs": [], "nextCursor": null }` when no entry carries it. The dashboard uses it to read the outcome of a manual push, since a manual sync job uses its job ID as the run ID |

The strict query schema applies before any lookup, including one by `runId`. Unknown parameters and values outside the schema (for example, `runId=job-1&limit=0`) return `400 { "error": "Invalid log query" }`. A blank value (`integrationId=`) counts as absent, except for `runId`.

A valid `runId` looks up that run directly, skipping filter and pagination processing. Without `runId`, the server validates and normalises the date filters before applying the filters and pagination. The list search returns the same `400` for an invalid date, `from >= to` after normalisation, or a request that supplies both `offset` and `cursor`.

A run matches when its status equals `status` and at least one of its entries matches **all** entry filters (`q`, `integrationId`, `triggerSource`, `direction`, `from`/`to`). A returned run always carries all its entries. Runs are ordered by their newest matching entry, and each run appears once across pages.

**Paging and the scan budget.** The response has `nextCursor`: pass it as `cursor` for the next page; `null` means nothing matching is left. A Jira key or Freshworks ID in `q` is served from an index and always completes. Any other search (free text, or no `q`) scans the log downward in windows and looks at no more than 100,000 log rows (`LOG_SCAN_BUDGET`) per request. When that budget is spent before `limit` runs are found, the response holds the runs found so far (possibly none) and a non-null `nextCursor`; request the next page ("load older") to keep searching. A page with zero runs and a non-null `nextCursor` is valid.

#### Response (200 OK)

```json
{
  "runs": [
    {
      "runId": "0d6a6f0e-5d0a-4a57-9a43-0c2a6e1c7b11",
      "status": "SUCCESS",
      "attempts": 2,
      "startedAt": "2026-11-05T14:48:05",
      "endedAt": "2026-11-05T14:50:12",
      "triggerSource": "POLLING",
      "action": "UPDATE_TICKET",
      "direction": "JIRA_TO_FRESH",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "ruleVersion": 4,
      "traceCount": 2,
      "jiraKey": "ITSM-104",
      "freshId": 2048,
      "message": "Updated Freshworks ticket #2048 from Jira ITSM-104 (fields: status)",
      "integrationName": "ITSM to Freshservice",
      "jiraUrl": "https://example.atlassian.net/browse/ITSM-104",
      "freshUrl": "https://example.freshservice.com/helpdesk/tickets/2048",
      "entries": [
        { "id": "…", "attempt": 1, "action": "UPDATE_TICKET", "status": "FAILED", "message": "Error syncing Jira ITSM-104 to Freshworks", "error": "HTTP 502 Upstream Service Outage / Gateway Timeout: Bad Gateway", "createdAt": "2026-11-05T14:48:05" },
        { "id": "…", "attempt": 2, "action": "UPDATE_TICKET", "status": "SUCCESS", "message": "Updated Freshworks ticket #2048 from Jira ITSM-104 (fields: status)", "createdAt": "2026-11-05T14:50:12" }
      ]
    }
  ],
  "nextCursor": 4211
}
```

- `integrationName` is the name of the run's rule, regardless of record identifiers or connection availability. It is `null` if the run has no rule ID, the rule no longer exists, or its stored configuration cannot be parsed.
- `jiraUrl` is computed from the run's Jira key and the rule's Jira connection. It is `null` if the key is missing or the Jira connection is unassigned, missing, unreadable, or of the wrong type.
- `freshUrl` is computed independently from the run's Freshworks ticket ID and the rule's Freshworks connection. It is `null` if the ticket ID is missing or zero, or if the Freshworks connection is unassigned, missing, unreadable, or of the wrong type.
- `status` is the status of the latest attempt: `FAILED` if any of its entries failed, otherwise `SUCCESS` if any succeeded, otherwise `SKIPPED`. A run that failed and then succeeded on a retry is `SUCCESS`.
- `message` and `error` come from the entry that best describes the outcome: the last failed entry of a failed run, otherwise the entry about the record itself.
- `jiraKey`, `freshId` and `action` describe the record; sub-task entries keep their own key inside `entries`. A [link reconcile](#post-apiintegrationsidreconcile-links) run spans many records: it has no `jiraKey` or `freshId`, and each entry keeps its own.
- `ruleVersion` is the rule [revision](#get-apiintegrationsidrevisions) of the run's newest entry that has one, so the version the latest attempt that resolved the rule used (`status` and `message` likewise come from the latest attempt; an attempt that ended before resolving the rule has none). It is the latest version of the rule when the handler read it (both are read with no `await` between them, so no save falls in between). Each execution reads the rule again, so a retry after a rule change reports the newer version; each entry keeps the version of its own attempt. Absent when no entry has one.
- `traceCount` is the number of [debug traces](#get-apitraces) kept for the run (0 when none; a run of repeated identical deferrals counts once). It is omitted when the server has no trace store, and one `run_id IN (…)` query on the trace file counts a whole page.
- `entries` are full log entries (the fields of [GET /api/logs](#get-apilogs)) in the order they were written.

---

### GET /api/logs/export

Downloads the filtered audit log as a file, streamed page by page (200 runs at a time) so a large log is never held in memory. The route accepts a dashboard session cookie or a Bearer token under the standard Management API rules. See [Authentication](#authentication).

- **Method**: `GET`
- **Path**: `/api/logs/export?format=csv|json`
- **Query Parameters**: `format` (required, `csv` or `json`) and the filters of [GET /api/logs/runs](#get-apilogsruns): `status`, `q`, `integrationId`, `triggerSource`, `direction`, `from`, `to`. `limit`, `offset`, `cursor` and `runId` are not accepted; an invalid query returns `400 { "error": "Invalid log query" }`.
- **Response headers**: `Content-Type: text/csv; charset=utf-8` or `application/json; charset=utf-8`, `Content-Disposition: attachment; filename="sync-logs-YYYYMMDDTHHMMSSZ.csv"` (or `.json`, UTC time of the export) and `Cache-Control: no-store`.

At most 10,000 runs are exported (`LOG_EXPORT_MAX_RUNS`), newest first, with the same scan budget per page as the list.

**JSON.** One object written incrementally: `{ "exportedAt": "<ISO>", "filters": { ... }, "runs": [ ... ], "truncated": false }`. `filters` are the normalised filters (`from`/`to` as `YYYY-MM-DD HH:MM:SS` UTC, `to` exclusive); `runs` are the runs of the list, with `integrationName`, `jiraUrl` and `freshUrl`; `truncated` is written last and is `true` when the cap stopped the export with more runs left.

**CSV.** UTF-8 with a byte order mark, CRLF line endings, a header row and one row per log entry (runs newest first, entries in the order they were written); the payload is not included. Columns: `runId,runStatus,attempt,createdAt,integrationId,integrationName,direction,triggerSource,action,status,jiraKey,freshId,jiraUrl,freshUrl,message,error`. A cell is quoted when it contains a comma, a quote or a line break (quotes doubled), and a cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'` so a spreadsheet does not run it as a formula.

---

### GET /api/traces

Lists [debug traces](sync-engine.md#19-debug-traces) (summaries only), newest first. One trace is one execution; a run's attempts and deferrals are separate traces with the same `runId`. Reads only and not audited.

- **Method**: `GET`
- **Path**: `/api/traces`
- **Query Parameters** (strict: unknown parameters answer `400 { "error": "Invalid trace query" }`; a blank value counts as absent):

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | integer | `50` | `1`–`200` |
| `cursor` | string | none | The previous page's `nextCursor` (digits only) |
| `kind` | string | none | `RUN` or `POLL` |
| `integrationId` | string | none | Only traces of this rule |
| `direction` | string | none | `JIRA_TO_FRESH` or `FRESH_TO_JIRA` |
| `failed` | string | none | Only `true` is accepted: traces kept for the failed retention |
| `record` | string | none | A Jira key (exact, as given) or a Freshworks ticket id (`2048` or `#2048`). Matches the records of a run (including a counterpart created during it) and the ids a polling cycle discovered or dropped |
| `runId` | string | none | Only traces of this run (1-100 characters) |
| `from`, `to` | string | none | As in [GET /api/logs/runs](#get-apilogsruns), compared with the trace's start; `from >= to` answers `400` |

- **Response** (`200 OK`): `{ "traces": [TraceSummary], "nextCursor": "4211" | null }`. A summary: `id`, `kind`, `runId`, `attempt`, `jobAttempt`, `integrationId`, `integrationName` (null when the rule is gone or unreadable), `direction`, `triggerSource`, `jiraKey`, `freshId`, `ruleVersion`, `outcome`, `reason`, `failed`, `repeatCount`, `lastAt`, `startedAt` (ISO), `durationMs`, `lineCount`, `droppedLines`, `rawBytes`, `storedBytes`, `recordsTruncated`. Without a trace store or with the store off the answer is `{ "traces": [], "nextCursor": null }`.
- **Paging and the scan budget.** The search walks one indexed filter (record, then `runId`, then rule, then `failed`, otherwise the whole table) and checks the other filters row by row, reading at most 5,000 rows per request. A page can therefore be short, or empty, with a `nextCursor`: continue until it is `null`, as with the [logs](#get-apilogsruns).

---

### GET /api/traces/:id

One trace with its lines.

- **Method**: `GET`
- **Path**: `/api/traces/:id`
- **Response** (`200 OK`): `{ "trace": TraceSummary, "lines": [{ "seq": 1, "t": 1767621000000, "level": "INFO", "msg": "...", "data": { } }] }`. `t` is epoch milliseconds, `level` is `DEBUG`, `INFO`, `WARN` or `ERROR`, `data` is optional. A body that cannot be decoded gives `lines: []`.
- **Errors**: `404 { "error": "Trace not found" }`, also when the trace store is off. Reads only and not audited.

---

### GET /api/traces/:id/download

One trace as a text file, with the rule revision and connection context described under [export](#get-apitracesexport). The file also has the record context block (see the **Record context** item of [export](#get-apitracesexport)) for the trace's Jira key, Freshworks ticket id and run id, between the rule and connection context and the trace; a trace without a record or run (a polling cycle) has none.

- **Method**: `GET`
- **Path**: `/api/traces/:id/download`
- **Response headers**: `Content-Type: text/plain; charset=utf-8`, `Content-Disposition: attachment; filename="sync-trace-<first 8 characters of the id>.log"` and `Cache-Control: no-store`.
- **Errors**: `404 { "error": "Trace not found" }`.

---

### GET /api/traces/export

Downloads every trace that matches the filters as one text file.

- **Method**: `GET`
- **Path**: `/api/traces/export`
- **Query Parameters**: the filters of [GET /api/traces](#get-apitraces) (`kind`, `integrationId`, `direction`, `failed`, `record`, `runId`, `from`, `to`); `limit` and `cursor` are not accepted (`400`).
- **Response headers**: `Content-Type: text/plain; charset=utf-8`, `Content-Disposition: attachment; filename="sync-traces-YYYYMMDDTHHMMSSZ.log"` and `Cache-Control: no-store`.
- **File**: a header (`# Sync Hub debug traces`, version and build, export time, the filter, the number of traces); the rule revisions the traces used (each once, as JSON, printed only when the revision is not newer than the trace's start, so a restored database never shows a rule that did not exist yet); the rules' connections as non-secret settings (id, name, type, platform, site or domain, `apiGateway`, service account ids; an unreadable one only as its fixed reason); then per trace a `==== TRACE <id> | …` header (kind, rule, direction, record, attempt, start, duration, outcome and reason, repeats) and its lines as `[LEVEL] <time> - [<runId>#<attempt>] message` with the data on a following tab-indented JSON line; and a footer with the count per outcome. Newlines in a message are written as `\n`.
- **Record context**: only with a `record` or `runId` filter (also when no trace matched), a `# context (read-only; read <time>)` block between the rule and connection context and the first trace: what the hub holds now about the records of the file. Per record (the `record` filter, and with `runId` the Jira key and ticket id of the traces found): its links with the last synced state of each side, its queue jobs (polling and resync jobs; manual sync jobs carry no record key and are not listed) with a `waits:` line for a pending job from the Queue page's hold SQL, ignored-record rows and creation intents; for the `runId`, its queue job; per rule, the enabled state, operating schedule, rate-limit pause, connection gate and polling state per direction; and the maintenance pause and windows in effect. It reads SQLite and memory only (no provider call), never claims or changes a job, uses index lookups, lists at most 20 of each kind (`… N more …`), shows an unreadable rule or connection by its fixed reason only, and sanitizes every string. Without either filter the file has no such block. Reads only and not audited, like the rest of the route. See [Debug Traces](sync-engine.md#record-context-in-a-downloaded-file).
- **Caps**: at most 5,000 traces and 200 MB of uncompressed lines (`rawBytes`, read from the summaries first); the file then ends with a `# truncated: …` line before the `# end:` footer. The response is streamed in pages of 200 traces.
- **Errors**: `400` for an invalid query; `404 { "error": "Debug traces are off" }` when the trace store is off. Reads only and not audited.

---

### GET /api/audit/admin

The admin audit log: who changed what through the management API or the dashboard, newest first. It is separate from the sync log above (`sync_logs`, the Activity logs): one row per administrative request, in `admin_audit_logs` ([Database](database.md#316-admin_audit_logs)), never purged by retention.

**What is recorded.** Every authenticated mutation request (`POST`, `PUT`, `DELETE`) when it is answered, refused ones included: `outcome` is the HTTP status, so a `400` or `409` is listed next to the successes. A successful [login](#post-apilogin) and a [logout](#post-apilogout) that revoked a session are recorded too. Not recorded: `GET` requests, a failed login, requests the authentication hook refused (`401`, a cookie request without a same-origin `Origin` answered `403`, the `429` lockout), requests that match no route, and the read-only `POST` routes: `/api/connections/:id/test`, `/api/connections/:id/diagnostics`, `/api/settings/maintenance/windows/preview`, `/api/notifications/test`, `/api/notifications/:id/test`, `/api/jira/jql/test`, `/api/integrations/auto-map`, `/api/integrations/:id/preview`, `/api/integrations/preview-draft`, `/api/integrations/preview-bulk/records`, `/api/integrations/preview-bulk`, `/api/integrations/routing-check`, `/api/integrations/:id/links/bulk/check`, `/api/integrations/apply/dry-run` and `/api/migration/dry-run`. One `onResponse` hook writes the row; a failure to write it is logged and never changes the response.

**Actor.** `session:<first 8 hex characters of the session's token hash>` for a dashboard session (the hash SQLite stores, never any part of the cookie; one value per login), `management-token` for a bearer request (every bearer client shares the one token), or `insecure-local` (`ALLOW_INSECURE_LOCAL=true`). Rule [revisions](#get-apiintegrationsidrevisions) record the same string. `ipAddress` is the client address as the server saw it (`req.ip`, which follows `TRUST_PROXY`): informative, not proof.

**Action and resource.** Each mutation route has a stable dotted action (the table `AUDITED_ROUTES` in [`src/services/http/adminAudit.ts`](../src/services/http/adminAudit.ts)): `session.login`, `session.logout`, `connection.create` / `.update` / `.delete`, `settings.notifications.update`, `settings.retention.update`, `settings.maintenance.update`, `maintenance_window.create` / `.update` / `.end`, `settings.backup.update`, `backup.create`, `notification.create` / `.update` / `.delete` / `.discard`, `integration.save`, `integration.delete`, `integration.rollback`, `integration.import`, `integration.import_external`, `integration.apply`, `integration.organize`, `rule_folder.create` / `.rename` / `.delete`, `integration.resync`, `integration.poll`, `integration.metadata_check`, `creation_intent.resolve` / `.reject`, `link.create`, `link.bulk_create`, `link.unlink`, `link.resync`, `link.retire`, `link.reconcile`, `ignored_record.delete`, `migration.start` / `.pause` / `.resume` / `.retry_failed` / `.cancel` / `.delete` / `.clear`, `sync.manual`, `queue.retry`, `queue.retry_all`, `queue.dismiss`, `queue.dismiss_failed`. `resourceType` is `session`, `connection`, `settings`, `backup`, `notification`, `integration` (also for the link, creation-intent and ignored-record routes and a manual sync, with the rule's id), `rule_folder`, `migration`, `queue_job` or `maintenance_window`. `resourceId` is the `:id` of the path; a create sets the id it generated (connection, notification, migration task, backup name, the rule of a save), an import or an apply sets none.

**Summary.** `summary` holds allowlisted details, never the request body and never a secret: the other path parameters (`linkId`, `recordId`, `version`), and per route for example a connection's `name`, `type`, `site` (Jira `baseUrl` or Freshworks `domain`) and `apiToken` / `apiKey` as `set`, `replaced` or `kept`; a notification's `name`, `channel`, `enabled`, `integrationIds`, `includeSystemAlerts` and `webhookUrl`, `apiKey`, `signingSecret` as `set`, `replaced`, `kept` or `cleared`, taken from what the write stored compared with the destination before (so a secret the channel ignores or drops is never `set` or `kept`, and a refused write reports none), also for the first destination written by `POST /api/settings/notifications`; a rule save's `name`, `revision` (the version it recorded), `kind` and `changed` (labels of the changed settings), or `unchanged: true` with the current version; a rule save's `organizationChanged` (`Folder`, `Rule tags`) when its `organization` field changed them; an organize request's `changed` (labels) or `unchanged: true`; a folder's `name`, `previousName` (rename) and `rulesMoved` (delete); a rollback's `restoredVersion`; an import's `count` and `integrationIds`; an apply's `count`, `create`, `update` and `unchanged`, with `integrationIds` (the rules it saved) or `refused` (the slugs of the rules it refused); the setting values of retention, maintenance and backup settings; a maintenance window's `connectionId`, `startsAt`, `endsAt`, `timezone` and `resumeMode`, with `changed` on an update and `result` on an end (never its reason); a manual sync's `jobId`, `jiraKey` and `freshTicketId`; a bulk link's `pairs`, its row count per status and `unprocessed`; a link reconcile's `taskId` and `since` (the window start). A summary can carry details set before the handler refused the request. `null` when there are none.

- **Method**: `GET`
- **Path**: `/api/audit/admin`
- **Query Parameters**:

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | No | `50` | Maximum number of entries to return (`1`–`200`) |
| `cursor` | integer | No | none | Continue below the previous page's `nextCursor` (`>= 1`) |
| `action` | string | No | none | Exact action, e.g. `integration.save` (at most 200 characters, as are the next three) |
| `resourceType` | string | No | none | Exact resource type |
| `resourceId` | string | No | none | Exact resource id |
| `actor` | string | No | none | Exact actor, e.g. `session:3fa91c0e` |
| `from`, `to` | string | No | none | As in [GET /api/logs/runs](#get-apilogsruns): `YYYY-MM-DD` or an ISO 8601 datetime, UTC when it has no offset; `from` inclusive, `to` exclusive except that a date-only `to` includes that whole day |

Unknown parameters, values outside the schema, an invalid date and `from >= to` return `400 { "error": "Invalid audit query" }`. A blank value counts as absent. Filters match exact values only (no search). Paging is by row: `nextCursor` is `null` when nothing older matches. A filter on `action`, `actor` or the resource is served by an index; a query with only a date range, or one that matches nothing, can read the whole table, which stays small at the volume of administrative changes ([Project Pitfalls §40](project-pitfalls.md#40-a-rollback-is-an-ordinary-local-save-history-and-audit-never-store-secrets)).

#### Response (200 OK)

```json
{
  "entries": [
    {
      "id": "c2b1e7d4-9a0f-4c5e-8b3a-1d2e3f4a5b6c",
      "actor": "session:3fa91c0e",
      "authMode": "session",
      "action": "integration.rollback",
      "resourceType": "integration",
      "resourceId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "summary": { "version": "2", "name": "ITSM Incidents ⟷ Freshservice", "revision": 4, "kind": "ROLLBACK", "changed": ["Priority mappings"], "restoredVersion": 2 },
      "outcome": 200,
      "ipAddress": "203.0.113.24",
      "createdAt": "2026-12-12 09:14:03"
    },
    {
      "id": "0a9b8c7d-6e5f-4a3b-2c1d-0e9f8a7b6c5d",
      "actor": "management-token",
      "authMode": "bearer",
      "action": "connection.update",
      "resourceType": "connection",
      "resourceId": "3c2f0a38-6b1d-4a8e-9a57-0f0b2d6c9e11",
      "summary": { "name": "Jira Cloud", "type": "jira", "site": "https://example.atlassian.net", "apiToken": "kept" },
      "outcome": 200,
      "ipAddress": "10.0.0.5",
      "createdAt": "2026-12-12 08:02:44"
    }
  ],
  "nextCursor": 187
}
```

- `authMode` is `session`, `bearer` or `insecure_local`.
- `summary` is the stored JSON object, or `null`. In a rollback's summary, `version` is the path parameter (the restored version, as text) and `revision` the version the rollback created.
- `createdAt` is SQLite UTC text (`YYYY-MM-DD HH:MM:SS`).

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/audit/admin?action=integration.save&limit=50"
```

---

### POST /api/sync/manual

Enqueues an on-demand synchronization job for a single Jira issue or Freshworks ticket (`maxAttempts = 3`) in the `MANUAL` queue tier, which is claimed before discovery, resync and sweep jobs. The request pushes a job into the queue worker, which resolves linked records and updates fields, comments, and attachments.

- **Method**: `POST`
- **Path**: `/api/sync/manual`
- **Headers**: `Content-Type: application/json`

Manual jobs fetch the current full source record and bypass operating hours and master/freshness policies. Disabled rules, direction, and trigger filters still apply; the only exception to the filters is the run of the creating side that completes a recovered creation, including `resumeCreationRecovery` from Freshworks (see [Project Pitfalls §5](project-pitfalls.md#5-creation-snapshots-and-recovery)). Supply exactly one identifier. Records are identified by connection plus key, so the job needs an integration. When `integrationId` is omitted the route picks the single enabled rule that has both connections, permits the direction and (for `jiraKey`) matches the issue's project (a rule whose stored configuration cannot be parsed is never a candidate); if none or several match it returns `400` and asks for `integrationId`. The rule must be enabled, have both connections assigned (`400` otherwise) and permit the direction; a record already linked under a different rule is rejected with `409`. When several rules match, the one that already has a sync link for the record is chosen if exactly one does; otherwise `400`. When `jiraKey` is sent together with `integrationId`, the issue's project must match the integration's `jiraProjectKey` (case-insensitive), otherwise `400`.

#### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `jiraKey` | string | Conditional | Jira issue key (e.g. `"ITSM-104"`). Required if `freshTicketId` is omitted. |
| `freshTicketId` | number | Conditional | Freshworks ticket ID (e.g. `2048`). Required if `jiraKey` is omitted. |
| `integrationId` | string | Conditional | Integration to run the job under. Optional only when exactly one enabled integration with connections matches the record; required otherwise. |
| `resumeCreationRecovery` | `true` | No | Selects the supplied record as the source of truth for a linked creation marked `creationRecoveryNeedsReview`. The job applies the enabled mappings from that record and resumes automatic field sync after successful reconciliation. Returns `409` if the link does not need review. |

When a recovered Jira creation has no saved baseline, inspect both records before resuming. Send `jiraKey` to keep Jira's values or `freshTicketId` to keep Freshworks' values for the enabled mappings. The selected direction must be allowed by the rule. Ordinary manual jobs and integration-wide resync leave the review state in place. A resume from Jira copies every enabled mapping from the Jira issue, which was only just created and usually holds workflow defaults: the ticket's status, priority, responder and mapped custom fields are overwritten (for example Pending becomes Open, and the responder becomes whatever the Jira assignee maps to). Note the ticket's values first if you need to restore them. The description is the exception only while neither side's description changed since the creation: when Jira holds only the `[Image: ...]` text the creation wrote and the Freshworks description is still the one that text was made from, that text is not written, so the `<img>` tags stay (see [Project Pitfalls §13](project-pitfalls.md#13-manual-pushes-from-the-dashboard-are-gated-by-link-state)). If the description was edited in Jira, or edited in Freshworks after the creation (text, alt text or images, also during the review), the Jira description is written as it is, and its `[Image: ...]` text then replaces the images. The dashboard offers only the resume from Freshworks.

```json
{
  "jiraKey": "ITSM-104"
}
```

or:

```json
{
  "freshTicketId": 2048
}
```

#### Responses

- **200 OK**:
  ```json
  {
    "success": true,
    "jobId": "a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d"
  }
  ```
  While maintenance holds the rule the answer also has [`maintenance`](#the-maintenance-field-of-accepted-requests).
- **400 Bad Request**:
  ```json
  {
    "error": "Invalid request body"
  }
  ```

#### Example cURL

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/sync/manual \
  -H "Content-Type: application/json" \
  -d '{ "jiraKey": "ITSM-104" }'
```

### GET /api/queue

Lists queue jobs. Query: `status` (`failed` default, `pending`, `processing`, `completed`; case-insensitive), `limit` (1-200, default 50), `offset` (default 0), `integrationId` (optional, 1-200 characters: only the jobs whose payload names that rule), `tier` (optional: `MANUAL`, `DISCOVERY`, `RESYNC` or `SWEEP`, case-insensitive) and `hold` (optional, only with `status=pending`: `READY`, `MAINTENANCE`, `SCHEDULE`, `RATE_LIMIT`, `CONNECTION`, `RECORD_BUSY`, `RETRY` or `DELAY`, case-insensitive; see Holds below). Unknown parameters, invalid values and `hold` with another status return 400 `{ "error": "Invalid queue query" }`. Returns `{ "jobs": [...], "total": N }`, newest update first; `total` counts every job that matches the filters, regardless of paging. A job's `type` is `POLL_SYNC`, `MANUAL_SYNC`, `RESYNC_LINK` or `REMOTE_DELETION` (the [deletion policy](sync-engine.md#20-deleted-records-and-comments) of one pair, in the `SWEEP` tier; its `direction` is `null`). Each job has `id`, `type`, `status`, `attempts`, `maxAttempts`, `retryBudget`, `lastError`, `scheduledAt`, `createdAt`, `updatedAt`, `entity` (a short label such as `ITSM-104 integration-id JIRA_TO_FRESH` or `#42 integration-id FRESH_TO_JIRA`), `integrationId` (the rule named in the job payload, or the job's rule column when the payload cannot be parsed; absent when neither names one; the dashboard's error hints open that rule), `direction`, `jiraKey` and `freshTicketId` (the direction and record named in the job payload; `null` when it names none), `rule`, `tier`, `lastDeferral`, `jiraUrl` and `freshUrl` (browser URLs of the record the job is about, read from the job payload and the rule's connections; `null` when the payload names no such record, the rule is gone or unparsable, or the connection cannot be read), and, for `PENDING` jobs only, `wait`. `createdAt` and `updatedAt` are SQLite UTC text (`YYYY-MM-DD HH:MM:SS`, whole seconds, no zone); read them as UTC, because `Date.parse` alone takes that form as local time. The payload is never returned.

- `lastError` is the last real error only (redacted as in `GET /api/queue/jobs/:id`): a failed attempt, a corrupt payload or a crash recovery. A deferral never writes it, so it survives a postponement and a job can show both.
- `rule` is `{ name, enabled, unreadable }`, or `null` when the job names no rule or the rule is gone. `tier` is the claim tier (`MANUAL`, `DISCOVERY`, `RESYNC`, `SWEEP`), `null` for a stored priority outside the four.
- `retryBudget` is the attempt limit of the job's retries so far (`retry_budget`: 12 for gateway outages, network errors and authentication errors, otherwise `maxAttempts`), or `null` before its first retry; the Queue page and the Inbox show attempts against it once set.
- `lastDeferral` is `{ reason (redacted), at (ISO) }` of the last time the job was postponed without consuming an attempt, or `null`. It is kept after the job runs again.
- `wait` is `{ holds, ready, notBefore, nextWindow }`. `holds` lists everything that holds the job now, so two holds can show at once: `{ kind, until, detail?, fix? }` with `until` an ISO time or `null` (no known end: it ends when someone acts or the condition clears), `detail` a short text (what holds it for maintenance, with the reason an operator typed; the schedule reason; connection names; or the connection problem) and `fix` the dashboard area that resolves it (`SETTINGS`, `RULE` or `CONNECTIONS`; it only names existing UI). `ready` is true when the job is due and has no hold: it waits for a free worker slot and its turn (the priority tier, rule fairness, and at most `QUEUE_CONCURRENCY - 1` background jobs at once), so a ready job can wait while a slot is idle. `notBefore` is the earliest time the worker may claim the job, never a promised start: it is `null` when any hold has no end, otherwise the latest of `scheduledAt` and every hold end, moved to the rule's next working window (`nextWindow: true`) when the schedule applies to the job and is closed at that instant. For a ready job it is `scheduledAt`, in the past. It does not account for a gate met later (a new `429`, a busy record).

**Holds.** The live ones are read from the worker's own gates once per listing, the stored ones from the job row; the `hold` filter and `wait.holds` use one SQL definition, so they agree. `READY` is due (`scheduledAt` not in the future) with no live hold.

| Kind | Applies to | Ends |
| :--- | :--- | :--- |
| `MAINTENANCE` | every job while the [maintenance pause](#get-apisettingsmaintenance) or a window without a connection holds; the jobs of the rules that use the connection of a [window](#get-apisettingsmaintenancewindows) | `detail` what holds it, with the window's reason; `until` the end of a gapless chain of windows that all end by themselves, `null` under the pause or when a window of the chain waits for an operator; `fix` `SETTINGS` |
| `CONNECTION` | live: a sync job of a rule with no assigned Jira or Freshworks connection or an unavailable or unreadable one; stored: its 60 s postponement | live: `until` null, `detail` the fixed reason, `fix` `RULE` (none assigned) or `CONNECTIONS`; stored: `scheduledAt` |
| `RATE_LIMIT` | live: a sync job of a rule whose Jira or Freshworks site is paused by a `429`; stored: a job parked or postponed for one | the later of the pause end and, when stored, `scheduledAt`; `detail` names the connections when live |
| `RECORD_BUSY` | live: the job's `dedup_key` belongs to a running job (`MANUAL_SYNC` has none); stored: its postponement | live: `until` null; stored: `scheduledAt` |
| `SCHEDULE` | live: a `POLL_SYNC` or `REMOTE_DELETION` job, or a job the schedule deferred before (a resync that checks a pending status), of an enabled rule outside its operating schedule now; stored: a schedule postponement. `MANUAL_SYNC` and other `RESYNC_LINK` jobs bypass the schedule, and a disabled rule's job shows no schedule hold | the later of the next allowed instant and, when stored, `scheduledAt`; `detail` the schedule reason when live |
| `RETRY` | stored: a failed attempt's backoff delay | `scheduledAt` |
| `DELAY` | stored: a future `scheduledAt` with no recorded cause (a `REMOTE_DELETION` job that is not due yet, or a row queued before the upgrade) | `scheduledAt` |

The connection and rate-limit gates hold every sync job type; none of this adds a way around a gate, and the endpoint reads only (no provider call). Processing order and retry rules are unchanged.

### POST /api/queue/retry-all

Requeues every `FAILED` job: status `PENDING`, `attempts = 0`, `scheduledAt = now`, `lastError` kept. A failed job whose dedup key (polling jobs are keyed by integration, direction and entity) already has a `PENDING` job is left unchanged and counted as skipped. Returns `{ "requeued": N, "skipped": M }`. When some of the requeued jobs wait for maintenance the answer also has `"held": <n>`, their number; the field is absent when none does.

### POST /api/queue/:id/retry

Same as above for a single job. Returns `{ "requeued", "skipped" }`, 404 if the job does not exist, 409 if it is not `FAILED`. While maintenance holds the job's rule the answer also has [`maintenance`](#the-maintenance-field-of-accepted-requests).

### DELETE /api/queue/failed

Permanently deletes every `FAILED` job (dismiss). Jobs in any other status are never touched. Returns `{ "deleted": N }`. Only the queue row is removed; links, logs and recovery records are unaffected.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X DELETE http://localhost:3000/api/queue/failed
```

### DELETE /api/queue/:id

Dismisses one `FAILED` job. Returns `{ "deleted": 1 }`, 404 `{ "error": "Queue job not found" }` if the job does not exist, 409 `{ "error": "Only FAILED jobs can be dismissed" }` if it is not `FAILED`.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X DELETE http://localhost:3000/api/queue/JOB_ID
```

### GET /api/queue/jobs/:id

Returns `{ "job": { "id", "type", "status", "attempts", "maxAttempts", "lastError", "scheduledAt", "createdAt", "updatedAt" } }`, or 404 if absent. The payload is excluded and credential-like values in the error are redacted. A `COMPLETED` job has finished processing; check the link and logs to distinguish a synchronized item from a skipped one.

### GET /api/links

Lists all sync links across integrations, most recently synced first (never-synced last), for the dashboard link browser. Query parameters (unknown ones are rejected): `limit` (1-200, default 50), `offset` (default 0), `q` (optional, up to 100 characters), `attention` (optional, only the value `1`), `integrationId` (optional, 1-200 characters: only the links of that rule; combined with `q` and `attention`, an unknown id lists nothing). `q` is a case-insensitive substring match on the Jira key (`sd-1` matches `SD-101`); if it is all digits, with an optional leading `#`, it also matches the Freshworks ticket id exactly or as a prefix (`10` matches 10, 105, 1023). Links whose Jira key or ticket id equals `q` come first, then the rest in the usual order, so an exact match is never paged out by newer partial matches. `%`, `_` and `\` are matched literally. `attention=1` keeps only links whose `state` is `NEEDS_REVIEW`, `MISSING_REMOTE` or `RECOVERY_PENDING`; `total` then counts the filtered links. Invalid parameters, including any other `attention` value, return 400 `{ "error": "Invalid links query" }`.

Returns `{ "links": [...], "total": n }`, where `total` counts all matches regardless of paging. Each link has `id`, `integrationId`, `integrationName` (null if the integration is missing or its stored configuration cannot be parsed), `jiraIssueKey`, `freshTicketId`, `lastSyncedAt`, `jiraUrl` and `freshUrl` (null when the integration has no matching connection, when its configuration cannot be parsed, or when its credentials cannot be read: encrypted rows without `SETTINGS_ENCRYPTION_KEY`; the list still answers 200), plus three status fields:

- `state`: `NEEDS_REVIEW` (a recovered creation waits for an operator decision), `MISSING_REMOTE` (a record of the pair was found missing), `RECOVERY_PENDING` (unfinished work in the link metadata or a reserved comment, attachment or task delivery), `CLOSED` (the pair is in the closed sweep group) or `ACTIVE`. The first match in this order wins.
- `pending`: the unfinished items, each `{ "kind" }` with extra fields: `NEEDS_REVIEW`; `CREATION_RECOVERY` with `direction` (`JIRA_TO_FRESH` or `FRESH_TO_JIRA`); `POST_CREATE`; `JIRA_TRANSITION` (a Jira transition path stopped part way); `JIRA_DESCRIPTION`; `MARKER_CLEANUP` with `target` (`JIRA` or `FRESH`); `JIRA_FIELDS` with `fields` (names Jira rejected); `SIDE_EFFECT` with `effect` (the delivery kind) and `since`. Empty for a pair without unfinished work.
- `missingRemote`: `{ "since", "error" }` (error redacted), or null.

The endpoint is read-only and returns only these fields: no credentials, link metadata, snapshots, checksums or creation markers.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" "http://localhost:3000/api/links?q=%23105&limit=20&offset=0"
```

### GET /api/links/:id/details

One pair for the expanded row of the dashboard's Synced issues page (the link inspector). Read-only: no provider call and no write. It takes no query parameters: any key, or an id that is blank after trimming, returns 400 `{ "error": "Invalid link details query" }`; an id over 100 characters gets 414 from Fastify before the route runs. An unknown id returns 404 `{ "error": "Sync link not found" }`.

Returns `{ "link", "jira", "fresh", "runs", "moreRuns" }`:

- `link`: the row of [`GET /api/links`](#get-apilinks) for this pair, the same whitelist (`state` and `pending` count only this pair's reserved deliveries).
- `jira`, `fresh`: what the hub recorded about each record at its last sync (the link's field snapshot), not live provider data: `{ "status", "statusCategory", "priority", "assignee", "updatedAt" }`, or null when no snapshot is stored (a pair in review, a recovered creation). Jira: the status name, `statusCategory` (`new`, `indeterminate` or `done`, set only when the issue was read), the priority name (an id when it was written by id, `""` when cleared) and the assignee's account ID. Freshworks: the status and priority numbers (2-5 and 1-4, or a custom value) and the responder ID; `statusCategory` is null. `assignee` is null when unassigned or not recorded; `updatedAt` is the record's own updated time when it was last read. A value of another type in the snapshot (an object or array) is null. The summary, description and custom fields are never returned.
- `runs`: the five newest log runs of the pair's Freshworks ticket under its rule, newest first: the indexed search of [`GET /api/logs/runs`](#get-apilogsruns)`?q=%23<ticket>&integrationId=<rule>` ([Project Pitfalls §27](project-pitfalls.md)). Each run is `{ "runId", "status", "attempts", "startedAt", "endedAt", "triggerSource", "action", "direction", "ruleVersion", "jiraKey", "freshId", "message", "error" }` (`direction`, `ruleVersion`, `jiraKey`, `freshId` and `error` only when set; times are SQLite UTC text, `YYYY-MM-DD HH:MM:SS`), without its entries or payloads. Creation markers (`syncintent…`) and pairing, delivery and comment markers (`[###…:…]`) in `message` and `error` read `[marker]`, and `error` is redacted like the queue errors. The ticket id stays when the Jira issue moves, and sub-task runs carry their parent's ticket, so both are listed; so are the runs of an earlier pair of the same ticket under the same rule and skips logged before the link existed. The Jira trigger-filter and JQL skips of a linked pair carry its ticket and are listed; a skip logged with the Jira key alone (already linked under another integration, manual and migration skips, and filter skips logged before JFSHD-122) is not.
- `moreRuns`: true when older runs exist (the dashboard opens the Activity logs with the same filter).

A rule whose stored configuration cannot be parsed gives `integrationName: null` and null URLs, and credentials that cannot be read give null URLs; the route still answers 200 ([Project Pitfalls §25](project-pitfalls.md)).

```json
{
  "link": { "id": "3f2c…", "integrationId": "a1b2…", "integrationName": "Service desk", "jiraIssueKey": "SD-101", "freshTicketId": 105,
    "lastSyncedAt": "2026-11-30 10:02:11", "jiraUrl": "https://example.atlassian.net/browse/SD-101",
    "freshUrl": "https://example.freshservice.com/helpdesk/tickets/105", "state": "ACTIVE", "pending": [], "missingRemote": null },
  "jira": { "status": "In Review", "statusCategory": "indeterminate", "priority": "High", "assignee": "5b10ac8d82e05b22cc7d4ef5", "updatedAt": "2026-11-30T10:01:58.000+0000" },
  "fresh": { "status": 3, "statusCategory": null, "priority": 3, "assignee": null, "updatedAt": "2026-11-30T10:02:10Z" },
  "runs": [
    { "runId": "c9e1…", "status": "SUCCESS", "attempts": 1, "startedAt": "2026-11-30 10:02:10", "endedAt": "2026-11-30 10:02:11",
      "triggerSource": "POLLING", "action": "UPDATE_TICKET", "direction": "JIRA_TO_FRESH", "ruleVersion": 3, "jiraKey": "SD-101", "freshId": 105,
      "message": "Updated Freshworks ticket #105 from Jira SD-101 (fields: status)" }
  ],
  "moreRuns": true
}
```

### GET /api/integrations/:id/links

Supply exactly one query parameter, `jiraKey` or `freshTicketId`. Returns `{ "link": null }` when the entity has no link under that integration, otherwise its link ID, integration ID, Jira ID and key, Freshworks ID, last sync time and `state` (as in [`GET /api/links`](#get-apilinks), counting only the reserved deliveries of this integration). A paused link includes `creationRecoveryNeedsReview: true`. The dashboard reads `state` to judge a push of a pair that is not on the reloaded Synced issues page or that ran from the Inbox. Returns 404 for an unknown integration. Both endpoints require the management bearer token.

### DELETE /api/integrations/:id/links/:linkId

Retires a local link only when Jira returns HTTP 404 and Freshworks returns HTTP 404 or the matching ticket with `deleted: true`. This operation does not delete provider records. It returns 409 if either record exists or a matching job is processing, 502 if either absence cannot be confirmed, and 404 if the scoped link is missing. To unlink a pair whose records still exist, use [`POST /api/integrations/:id/links/:linkId/unlink`](#post-apiintegrationsidlinkslinkidunlink). On success it returns `{ "success": true, "removed": true, "pendingJobsRemoved": 0 }` and, in one transaction, removes the same work as an unlink without suppression: the pair's `PENDING` and `FAILED` jobs (matched by Jira key, Freshworks ticket id or link id), its reserved comment, attachment and task deliveries (`side_effect_intents`) and the resolved creation intents of both records; it writes an `UNLINK` audit entry. Unresolved creation intents, completed jobs and logs are retained. Link-owned synced comment, attachment, and task records follow the database's cascade rules. Neither record is added to the ignored records. The dashboard offers this as **Retire pair** on Inbox rows of pairs in `MISSING_REMOTE`, after a confirmation.

### POST /api/integrations/:id/links

Links an existing Jira issue with an existing Freshworks ticket under one integration rule, without creating either record ([`ManualLinkService`](../src/services/sync/manualLinkService.ts)). By default nothing is copied between the records: both are recorded as they are now, so the next polls in both directions find no change. The dashboard offers this as **Link existing pair** on the dashboard's Synced issues page.

- **Method**: `POST`
- **Path**: `/api/integrations/:id/links`
- **Headers**: `Content-Type: application/json`

#### Request Body

Unknown keys are rejected with `400`.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `jiraKey` | string | Yes | | Jira issue key (`PROJ-123`, case-insensitive). The link stores the key and issue id Jira returns. |
| `freshTicketId` | number | Yes | | Freshworks ticket ID (positive integer). |
| `initialDirection` | `"NONE"` \| `"JIRA_TO_FRESH"` \| `"FRESH_TO_JIRA"` | No | `"NONE"` | `NONE` records both records as the baseline and writes no fields. A direction also queues one `RESYNC_LINK` job that pushes the mapped fields that way once (see below). |
| `pairingArtifacts` | boolean | No | `true` | Write the linking artifacts the rule configures: the Freshworks ticket id into `jiraCustomFieldForTicketId`, the Jira key into `freshCustomFieldForIssueKey`, the Jira remote link (`issueLinking.syncRemoteLinks`), the Jira URL into `issueLinking.freshCustomFieldForJiraLink`, and the internal pairing comment and private pairing note (unless `pairingCommentEnabled` is `false`). ID fields are overwritten, so a re-linked record does not keep a stale counterpart id; a field that already holds the value is not written. `false` writes nothing to either provider. |
| `allowSubtaskMirroring` | boolean | No | `false` | Confirms that sub-task sync may mirror the pair's existing Jira sub-tasks and Freshworks tasks (see the `409` below). Children that already mirror each other are paired again (`seeded.tasks`) and not counted. |

```json
{ "jiraKey": "ITSM-104", "freshTicketId": 2048, "initialDirection": "NONE", "pairingArtifacts": true }
```

#### Processing

1. The rule must exist and have both connections. A direction other than `NONE` needs an enabled rule whose direction allows it; `NONE` also works on a disabled rule.
2. Both records are read (without a lock). A Jira sub-task cannot be a record of a pair. An issue or a ticket that is already linked in the rule's connections answers "already linked" next, before the project and issue type check, so a linked issue that moved to another project is reported as linked. Then the issue must belong to the rule's Jira project and, when the rule sets one, its issue type. The Freshworks routing filters of the rule (ticket type, department, group, company, product, workspace) are not checked.
3. Neither record may be linked already in its connection or in another connection to the same site (the Jira issue also by its issue id, so a moved issue is found), neither may have an open creation intent (also through such a connection; a same-type connection whose configuration cannot be read counts as such a connection, and through it a resolved creation intent naming either record refuses the link too, because that connection may be another site), and neither description may carry the `syncintent` marker of a stored creation intent from the other side, except the marker of a resolved creation of this very pair (its source record on this or a same-site connection, its result the other record), which the link re-homes.
4. The comments, conversations and attachments of both records (ticket attachments and those of every conversation) are listed and recorded as already seen, so the first sync does not copy them. With sub-task sync enabled, the Jira sub-tasks without a `synced_tasks` row (unless the sub-task direction or the rule direction is `FRESH_TO_JIRA`) and the Freshworks tasks (unless either is `JIRA_TO_FRESH`) are counted: a one-way rule never runs the other handler, so that side's children are never mirrored. When no side is mirrored, the tasks are not listed. A damaged mirror marker in a child's description counts as no marker.
5. Under the record locks `jira:<connection>:<KEY>`, `jiraid:<site>:<issue id>`, `fresh:<connection>:<ID>` and `link:<new id>` (all or none), the rule's revision and its two connections and their sites are compared with what they were before the records were read, and a difference refuses the link. Then one transaction repeats the decisive checks, inserts the link with both snapshots, checksums and mapping signatures, removes resolved and rejected creation intents of both records (on the rule's connections and every connection to the same site whose configuration can be read, so a record created through a sibling connection is re-homed here) and their ignored-record rows, records the seen items and writes a `LINK` audit entry (`triggerSource: MANUAL`, payload with the options, the seeded counts and `actor`: `session`, `bearer` or `insecure_local`). The artifacts and the initial sync job follow under the same locks. An artifact write into a field that a field mapping reads also moves that side's baseline, so it is not echoed; other artifact writes leave the checksums alone.

With a direction, the job is a `RESYNC_LINK` job in the `MANUAL` queue tier whose payload carries `direction`; it runs the chosen handler with `MANUAL` and forced field sync, so trigger filters and the rule's enabled state and direction still apply when it runs. If the link already has a waiting resync job (a bulk resync started while the link was being written), that job is returned instead; it takes the chosen direction and moves to the `MANUAL` tier. Track it with [`GET /api/queue/jobs/:id`](#get-apiqueuejobsid) and [`GET /api/logs/runs?runId=`](#get-apilogsruns).

#### Responses

- **201 Created**:
  ```json
  {
    "link": { "id": "…", "integrationId": "…", "jiraIssueId": "10023", "jiraIssueKey": "ITSM-104", "freshTicketId": 2048, "lastSyncedAt": "2026-11-29T10:00:00.000Z" },
    "seeded": { "comments": 3, "notes": 2, "jiraAttachments": 1, "freshAttachments": 0, "tasks": 0 },
    "artifacts": true,
    "jobId": "a1b2c3d4-…",
    "warnings": []
  }
  ```
  `artifacts` says whether the artifact steps ran. `jobId` is present only with a direction, and with it, while maintenance holds the rule, [`maintenance`](#the-maintenance-field-of-accepted-requests). A failed artifact step does not undo the link; it is listed in `warnings` (sanitized provider error).
- **400**: invalid body; rule without both connections; a direction on a disabled rule or one the rule does not sync; a Jira sub-task; an issue from another project or of another issue type.
- **404**: unknown integration; Jira issue or Freshworks ticket not found (including a deleted ticket or a response for another id). For the issue the text is `Jira issue ITSM-104 not found, or hidden from the connection's account`, because Jira answers 404 for both.
- **409** (nothing is written), `error` plus, where shown, extra top-level fields:
  - the maintenance pause or a [maintenance window](#get-apisettingsmaintenancewindows) holds the rule and `pairingArtifacts` is `true` (the default), checked after the body and the rule and before either record is read: `{ "error": "Sync is paused for maintenance; resume it, or link without pairing artifacts (they are written to Jira and Freshworks at once)" }` for the pause, `{ "error": "<detail>. Wait for its end, or link without pairing artifacts (they are written to Jira and Freshworks at once)" }` for a window. With `pairingArtifacts: false` the link is accepted (it writes nothing to either provider); its initial sync job waits in the queue until the maintenance ends;
  - already linked: `{ "error": "Jira issue ITSM-104 is already linked", "existingLinkId": "…" }` (or the Freshworks ticket);
  - linked or being created through another connection to the same site (Jira `baseUrl`; Freshworks domain and platform): `{ "error": "Jira issue ITSM-104 is already linked to Freshworks ticket #2048 by integration 'Old rule' (…) through connection 'Old Jira' (…), which points at the same Jira site; to move the pair, unlink it there and link it manually in this integration", "integrationId": "…", "existingLinkId": "…" }`, or `"intent": { "direction", "sourceId" }` instead of `existingLinkId` for an open creation intent there ([Project Pitfalls §18](project-pitfalls.md)). A same-type connection whose configuration cannot be read counts as the same site (`…, whose configuration cannot be read, so it counts as the same Jira site …; make connection '<name>' readable again first (start the service with the SETTINGS_ENCRYPTION_KEY it was saved with, replace its configuration on the Connections tab, or restore the database from a backup)`), and there a resolved creation intent that names either record also answers `409` with `intent`; the transaction repeats that check, also for a creation of this very pair into such a connection (`A creation from JIRA_TO_FRESH ITSM-104 has a counterpart that was never linked, and a connection it used cannot be read; make that connection readable again first (…)`);
  - a creation intent: `{ "error": "…", "intent": { "direction", "sourceId" } }` for an open intent of either record, or a resolved intent of another source whose result is one of these records (resolve or reject it first);
  - a `syncintent` marker in either description;
  - sub-tasks: `{ "error": "Sub-task sync would mirror …", "subtasks": 2, "tasks": 1 }`; send the same request with `allowSubtaskMirroring: true` to continue;
  - a record lock is busy or a job of either record is `PROCESSING` (retry shortly, `busy: true`);
  - the rule was saved, or one of its connections now points at another site, while the records were read: `{ "error": "The rule or one of its connections changed while the records were read; try again", "busy": true }`.
- **502**: reading either record, or listing comments, conversations or tasks, failed for a reason other than 404. Nothing is written.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/links \
  -H "Content-Type: application/json" \
  -d '{ "jiraKey": "ITSM-104", "freshTicketId": 2048 }'
```

### POST /api/integrations/:id/links/bulk/check

Checks up to 10 pairs of existing records against one rule, before a [bulk link](#post-apiintegrationsidlinksbulk) ([`bulkLink.ts`](../src/services/sync/bulkLink.ts)). Every pair goes through the reads and checks of the [single link](#post-apiintegrationsidlinks) with `initialDirection: NONE`, no pairing artifacts and no sub-task mirroring, and an ignored record is refused. Nothing is stored and nothing is written to Jira or Freshworks. The dashboard reads a CSV file of pairs in the browser and sends them here in order; the server keeps no run state.

- **Method**: `POST`
- **Path**: `/api/integrations/:id/links/bulk/check`
- **Headers**: `Content-Type: application/json`

The rule may be on or off, and the route works while sync is [paused for maintenance](#post-apisettingsmaintenance). It is one of the read-only `POST` routes, never audited.

#### Request Body

Unknown keys are rejected with `400`.

| Field | Type | Required | Description |
|---|---|---|---|
| `pairs` | array | Yes | 1 to 10 objects `{ "jiraKey", "freshTicketId" }`, checked at the same time. `jiraKey` is a Jira issue key (case-insensitive), `freshTicketId` a positive integer. Each issue key and each ticket may appear once. |

```json
{ "pairs": [{ "jiraKey": "ITSM-104", "freshTicketId": 2048 }, { "jiraKey": "ITSM-105", "freshTicketId": 2050 }] }
```

#### Responses

- **200 OK**:
  ```json
  {
    "basis": "3f5a…",
    "rows": [
      { "jiraKey": "ITSM-104", "freshTicketId": 2048, "status": "READY", "reason": "", "jiraIssueId": "10023", "jiraUrl": "https://acme.atlassian.net/browse/ITSM-104", "freshUrl": "https://acme.freshservice.com/helpdesk/tickets/2048" },
      { "jiraKey": "ITSM-105", "freshTicketId": 2050, "status": "NOT_FOUND", "reason": "Freshworks ticket #2050 not found", "jiraIssueId": "10024", "jiraUrl": "…", "freshUrl": "…" }
    ],
    "stopped": null
  }
  ```
  - `basis` is a hash of the rule's two connection ids and the sites they point at. The link request sends it back. Renaming the rule, switching it on or off or replacing a credential does not change it.
  - `rows` holds one row per processed pair, with the pair as asked, `status`, `reason` (Sync Hub's own text, `""` when there is nothing to say; never provider text), `jiraIssueId` once it is known (two keys of one moved issue share it) and the links to both records.
  - `stopped` is `null`, or says why the request ended early. A pair without a row was not processed.

| `status` | Meaning |
|---|---|
| `READY` | Can be linked (check only). `reason` names the current key when the issue moved: `The issue is NEW-1 now`. |
| `LINKED` | Linked by this request (link only). |
| `ALREADY_LINKED` | This rule already links these two records with each other (`Linked as OLD-1` when the link knows the issue by another key). A pair found by its stored Jira key costs no provider request. |
| `CONFLICT` | One of the records is linked with another one, by this or another rule or through another connection to the same site, or the two are linked with each other by another rule. |
| `IGNORED` | One of the records is among the rule's ignored records. A bulk link never lifts it. |
| `CREATING` | An unfinished or unresolved creation names one of the records, or a description carries its marker. A creation that was resolved to one of them but never linked, and whose marker is gone from the description, is found only by the link. |
| `SUBTASKS` | Sub-task sync would mirror existing sub-tasks and tasks of the pair; link it with **Link existing pair**, which asks first. |
| `OUT_OF_SCOPE` | The issue is a sub-task, or not of the rule's project and issue type. The reason names the rule's scope, not the issue's own project or type. |
| `NOT_FOUND` | The issue or the ticket does not exist, the ticket is deleted, or Jira hides the issue from the account. |
| `NO_ACCESS` | HTTP 403: the connection's account may not read the record. |
| `BUSY` | A record is being synchronized, or the rule or one of its connections changed during the read. Ask again. |
| `FAILED` | A read failed (the reason names the site and the HTTP status), or Sync Hub met an internal error. |

`stopped` has two forms:

- **With `pausedUntil`** (ISO 8601): a site is rate limited. `{ "reason": "The Jira site is rate limited until …; try again after that", "pausedUntil": "…" }`. A pause already in force ends the request before any read (`rows: []`); an HTTP 429 during the request pauses its site, as in the sync, and the pairs that met it have no row. Send them again after `pausedUntil`.
- **Without `pausedUntil`**: an operator has to act first. A connection's credentials were rejected (HTTP 401, or Freshworks answered 403 for every pair read in the request and refuses `GET /api/v2/agents/me` as well), and the pairs concerned have no row; or every pair read in the request, at least two, was `FAILED` (`None of the last 2 pairs could be processed; …`).

- **400**: invalid body (no pairs, more than 10, a repeated key or ticket, an unknown key); `Jira and Freshworks connections are required`.
- **404**: `Integration not found`.
- **409**: a connection of the rule cannot be read.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/links/bulk/check \
  -H "Content-Type: application/json" \
  -d '{ "pairs": [{ "jiraKey": "ITSM-104", "freshTicketId": 2048 }] }'
```

### POST /api/integrations/:id/links/bulk

Links up to 10 pairs that a [check](#post-apiintegrationsidlinksbulkcheck) reported `READY`. Each pair is read and checked again and stored as a [single link](#post-apiintegrationsidlinks) with `initialDirection: NONE` and `pairingArtifacts: false`: nothing is written to Jira or Freshworks, existing comments, notes and attachments are recorded as seen, and no sync job is queued. It works on a rule that is on or off, also while sync is [paused for maintenance](#post-apisettingsmaintenance).

- **Method**: `POST`
- **Path**: `/api/integrations/:id/links/bulk`
- **Headers**: `Content-Type: application/json`

#### Request Body

Unknown keys are rejected with `400`.

| Field | Type | Required | Description |
|---|---|---|---|
| `pairs` | array | Yes | As for the [check](#post-apiintegrationsidlinksbulkcheck). |
| `basis` | string | Yes | `basis` of the check the pairs were ready in. |

```json
{ "basis": "3f5a…", "pairs": [{ "jiraKey": "ITSM-104", "freshTicketId": 2048 }] }
```

#### Responses

- **200 OK**: the shape of the check, with the [row statuses](#post-apiintegrationsidlinksbulkcheck) above and `LINKED` instead of `READY`. A pair that is refused or fails is its own row and does not affect the others. Pairs linked by the request stay linked when it ends early, and a repeated request reports them `ALREADY_LINKED`.
  ```json
  { "basis": "3f5a…", "rows": [{ "jiraKey": "ITSM-104", "freshTicketId": 2048, "status": "LINKED", "reason": "", "jiraIssueId": "10023", "jiraUrl": "…", "freshUrl": "…" }], "stopped": null }
  ```
- **400**, **404**: as for the check.
- **409**: the rule's connections or their sites differ from `basis`, checked before any read: `{ "error": "The connections of this rule changed since the check; check the rows again", "changed": true }`; or a connection of the rule cannot be read.

Each linked pair writes a `LINK` log entry as a single link does, with `source: "CSV"` in its details. The admin audit records one `link.bulk_create` entry per request with counts only: the number of pairs, the number of rows per status and `unprocessed`, never the pairs.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/links/bulk \
  -H "Content-Type: application/json" \
  -d '{ "basis": "BASIS_FROM_THE_CHECK", "pairs": [{ "jiraKey": "ITSM-104", "freshTicketId": 2048 }] }'
```

### POST /api/integrations/:id/links/:linkId/unlink

Unlinks a live pair. Nothing is sent to Jira or Freshworks: both records stay as they are, and so do the pairing comment and note, the remote link and the ID fields. The body must name the pair as it is stored, so a stale dashboard row cannot unlink a pair that changed since it was loaded.

| Field | Type | Required | Description |
|---|---|---|---|
| `jiraKey` | string | Yes | The link's current Jira key. |
| `freshTicketId` | number | Yes | The link's Freshworks ticket ID. |
| `suppressRediscovery` | boolean | Yes | `true` adds both records to the rule's [ignored records](#get-apiintegrationsidignored-records), so polling, manual sync and migration under this rule do not create a counterpart for either. With `false`, a record changed within the polling window (interval plus five minutes) or later is created again on the other side as a new record. |

Under the pair lock, one transaction removes the link and its work: `PENDING` and `FAILED` jobs of the pair (by Jira key, Freshworks ticket id or link id), reserved comment, attachment and task deliveries (`side_effect_intents`), and the resolved creation intents of both records, by source or by the record they created (a resolved intent left in place would re-pair the records on the next creation). Unresolved intents stay: their remote outcome is unknown. The synced comment, attachment and task rows cascade, and unfinished work of the pair (review, creation recovery, pending post-create steps, a pending marker cleanup) is dropped, not completed. An `UNLINK` audit entry records the counts, `suppressRediscovery` and `actor`.

- **200 OK**:
  ```json
  { "success": true, "removed": true, "suppressRediscovery": true, "pendingJobsRemoved": 1, "failedJobsRemoved": 0, "sideEffectIntentsRemoved": 0, "creationIntentsRemoved": 1 }
  ```
- **400**: invalid body (unknown keys or a missing `suppressRediscovery`).
- **404**: unknown integration or link.
- **409**: `{ "error": "Link changed; reload" }` when the identifiers do not match the stored link (or it disappeared meanwhile); `{ "error": "Sync link is being processed; retry shortly" }` when the pair lock is held or a job of the pair is `PROCESSING`.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/links/LINK_ID/unlink \
  -H "Content-Type: application/json" \
  -d '{ "jiraKey": "ITSM-104", "freshTicketId": 2048, "suppressRediscovery": true }'
```

### POST /api/integrations/:id/links/:linkId/resync

Queues a forced resync of one pair and returns immediately: one `RESYNC_LINK` job in the `MANUAL` queue tier (work an operator waits for, claimed before discovery, resync and sweep jobs), which reads both records and runs the handler of the chosen direction with `forceFieldSync`, so every mapped field is written again even when the checksums match. It is the per-pair form of [`POST /api/integrations/:id/resync`](#post-apiintegrationsidresync), with the same retries, backoff, per-site HTTP 429 pause and wait for another run of the pair. A manual push (`POST /api/sync/manual`) is not forced. The body is optional.

| Field | Type | Required | Description |
|---|---|---|---|
| `direction` | `JIRA_TO_FRESH` \| `FRESH_TO_JIRA` | No | The side to resync from. Without it the job chooses as the rule's resync does: the rule direction, then `JIRA_WINS` / `FRESH_WINS`, then `LAST_WINS` by the update timestamps (Jira on ties); while a Jira status of the pair is still being written (`POST_CREATE`, `JIRA_TRANSITION`), Freshworks → Jira runs unforced instead, under the conflict policy. |

When a resync job of the pair is already waiting, its id is returned with `queued: false` and the job moves to the `MANUAL` tier. A waiting job without a direction takes the requested one; a request without a direction keeps the waiting job's. A job of the pair that is already running does not count: a new job is queued and runs after it. When that running job goes back to waiting (a retry after a transient failure, or a postponement), two jobs of the pair wait: the request is answered with the one that carries its direction, otherwise with one that has no direction (a request without a direction: the one without a direction, otherwise the older), and is refused only when both carry the other direction. When both match equally the older one answers; it can still be waiting out its retry delay, so the other job may run first. The job id is also the run id of its audit log entries (`GET /api/logs/runs?runId=<jobId>`), whose `direction` tells which side ran; a job that found nothing to log (for example the link was retired meanwhile, or the rule no longer syncs the requested direction) completes without a run. The request is accepted while sync is paused for maintenance; the job waits in the queue.

- **202 Accepted**:
  ```json
  { "success": true, "jobId": "0b6c1c8e-6f0a-4f5e-9d3e-2b1f3c4d5e6f", "queued": true }
  ```
  While maintenance holds the rule the answer also has [`maintenance`](#the-maintenance-field-of-accepted-requests).
- **400**: invalid body (unknown keys or another `direction` value); the rule is disabled or has no Jira and Freshworks connections assigned; the rule does not sync the requested direction.
- **404**: `{ "error": "Integration not found" }` or `{ "error": "Sync link not found" }` (also for a link of another rule).
- **409**: a connection of the rule cannot be read (its fixed `… cannot be read: …` text, [Project Pitfalls §25](project-pitfalls.md)); the pair is in creation recovery review (resume it with [`POST /api/sync/manual`](#post-apisyncmanual) and `resumeCreationRecovery`), its creation is still being recovered, or a record of it was reported missing; a Jira description image repair is pending and the direction is not `FRESH_TO_JIRA` (that direction finishes it); a Jira status is still being written and the direction is `JIRA_TO_FRESH` (on a `JIRA_TO_FRESH` rule also without a direction, until the next scheduled Jira → Freshworks sync of the pair clears it); every waiting resync job of the pair carries the other direction. These are the link state gates of the dashboard's push buttons ([Project Pitfalls §13](project-pitfalls.md)). The dashboard's **Resync this pair** button (the expanded Synced issues row and the Inbox) sends this request without a body and is hidden in the states refused without a direction.

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/links/LINK_ID/resync \
  -H "Content-Type: application/json" \
  -d '{ "direction": "JIRA_TO_FRESH" }'
```

### GET /api/integrations/:id/ignored-records

Returns `{ "records": [...] }`, newest first: the records an unlink with `suppressRediscovery` excluded from re-creation under this rule. Each has `id`, `integrationId`, `provider` (`JIRA` or `FRESH`), `connectionId`, `recordId` (Jira key or ticket id as text), `jiraIssueId` (Jira only; a moved issue with a new key still matches), `counterpart` (the record it was paired with), `reason` and `createdAt`. 404 for an unknown integration. A manual link of either record removes its rows; deleting the integration removes all of them. The dashboard shows them in **Synced issues → Ignored records**.

### DELETE /api/integrations/:id/ignored-records/:recordId

Removes one ignored record by its `id`, so the rule may create a counterpart for it again. Only that side is affected; the row of its former counterpart stays until it is removed too. The dashboard sends it from **Allow re-creation** in **Synced issues → Ignored records**, after a confirmation. Returns `{ "success": true }`; 404 `{ "error": "Ignored record not found" }` or `{ "error": "Integration not found" }`.

### POST /api/integrations/:id/reconcile-links

Link reconcile after a database restore (JFSHD-134). A restored older snapshot lacks the links made after it, and enabling the rule would then create a second record for each of those pairs ([Project Pitfalls §15](project-pitfalls.md#15-restoring-an-older-database-snapshot)). This route starts a background task that rebuilds the links of one **disabled** rule from the evidence the sync left on both remote records, and writes nothing to Jira or Freshworks. A pair is linked only when both records prove it: the same pairing token of this rule in a bot comment and a private bot note, or two cross-reference fields that name each other. Everything else is reported per record in the Activity logs. The evidence, the proof and the invariants are described in [Sync Engine §17](sync-engine.md#reconcile-links-after-a-restore); the operator procedure is the [restore procedure](deployment.md#restore-procedure). The dashboard offers it as **Reconcile links after a restore** on the Bulk migration tab.

- **Method**: `POST`
- **Path**: `/api/integrations/:id/reconcile-links`
- **Headers**: `Content-Type: application/json`

#### Request Body

Optional: no body and `{}` are valid. Unknown keys are rejected with `400`.

| Field | Type | Required | Description |
|---|---|---|---|
| `since` | string | No | Start of the window: an ISO 8601 date and time with `Z` or an offset (`2026-12-01T11:00:00Z`, `2026-12-01T13:00:00+02:00`), not in the future. Use the time of the backup. Without it the window starts at the earliest polling checkpoint of the rule in this database minus the polling overlap (five minutes); the checkpoints are read, never created. |

Every pairing artifact is written to both records after the pair was made, so both records of a pair whose link the snapshot lacks were updated after the snapshot, and every restored checkpoint is at or before the snapshot time: the default window covers them.

#### Processing

1. After the body is validated, the checks run in this order: the engine is not shutting down (`503`), the rule can be read (`409`) and exists (`404`), it is disabled (`409`), it has both connections (`400`) and they can be read (`409`), no migration or reconcile of the rule is running (`409`), and the window start is valid (`400`). They run synchronously, with no `await` between the first check and the creation of the `RUNNING` task row, so the rule cannot be enabled in between; from then on [`POST /api/integrations`](#post-apiintegrations) refuses to enable it while the task is `RUNNING` or `CANCELLING`. A refusal creates no task and calls no provider.
2. The task (`kind: "RECONCILE"`, `direction` the rule's direction, `query` the window start) runs in the background and is followed through [`GET /api/migration/tasks`](#get-apimigrationtasks). It starts and runs while sync is paused for maintenance, and ignores the operating schedule. It still waits for a site's rate-limit pause: an HTTP 429 pauses only the site it came from, also one met inside the link ([Project Pitfalls §20](project-pitfalls.md)). Reads are retried like a migration's (gateway outage and network errors twice); a link refused because one of the records is being synchronized is retried twice, 5 s apart.
3. **Jira pass** (every rule direction): the issues of the rule's project and issue type updated in the window, by key, 50 per page. Each request is a new search, `project = "<P>" AND issuetype = "<T>" AND updated >= "-<N>m" AND key > "<last key>" ORDER BY key ASC` (no `key` clause on the first page), with N recomputed from the fixed window start right before it; no page token is ever sent. The pass ends when Jira reports the last page: a page shorter than 50 that Jira does not report as the last is followed by the next request. Issues that are linked (in the rule's Jira connection by key or by issue id, under any rule, or through a connection to the same site), sub-tasks and records already decided in this task are skipped. A record linked through a same-site connection whose configuration cannot be read is not skipped: it is a `CONFLICT` with the manual link's same-site text, and it is not read (both passes).
4. **Freshworks pass** (only for rules that sync Freshworks → Jira; not when the Jira pass ended incomplete): the tickets updated in the window, listed by the same request as polling (but 30 per page, by page number until a short page, and without `order_by` on Freshservice), that are not linked (in the rule's connection or one to the same site), not decided yet (a ticket that names a Jira candidate but could not be proven with it, or that names back a candidate that names several tickets, is decided with that candidate), in the rule's new-item scope (what discovery would queue) and not on the rule's [ignored records](#get-apiintegrationsidignored-records). Freshservice lists the rule's workspace (`freshWorkspaceId`; the primary workspace when the rule has none), as polling does.
5. Each candidate's claims are read (pairing tokens of its bot comments or notes and its cross-reference field) and each claimed counterpart is read. A candidate that names more than one counterpart that exists (Jira issues counted by issue id) is a conflict on either side; otherwise its counterpart is proven, and the outcome is recorded (below). A proven pair is linked through the [manual link](#post-apiintegrationsidlinks) with `initialDirection: "NONE"`, `pairingArtifacts: false` and `allowSubtaskMirroring: true`, without its project and issue-type checks: a proven pair whose issue moved out of the rule's project or issue type is linked, a Jira sub-task is still refused. Everything on both records is recorded as seen and nothing is copied. An open creation intent of this rule for either record is first resolved with the proven counterpart; the link then removes it, and a failed link leaves it open again.

#### Responses

- **202 Accepted**:
  ```json
  {
    "success": true,
    "task": {
      "id": "5d1f0b9e-3c2a-4e7b-9f10-6a8b2c4d1e33",
      "integrationId": "7f8b9c1d-2e3a-4b5c-6d7e-8f9a0b1c2d3e",
      "kind": "RECONCILE",
      "direction": "BIDIRECTIONAL",
      "query": "2026-12-01T11:00:00.000Z",
      "totalItems": 0,
      "processedItems": 0,
      "successItems": 0,
      "failedItems": 0,
      "status": "RUNNING",
      "errors": [],
      "diagnostics": [],
      "createdAt": "2026-12-13T10:00:00.000Z",
      "updatedAt": "2026-12-13T10:00:00.000Z"
    }
  }
  ```
- **400**: `Invalid request body` (unknown keys, a `since` that is not a string or has no offset); `Jira and Freshworks connections are required`; `since must not be in the future`; `since is required: this rule has no polling checkpoint in this database; use the time of the backup`.
- **404**: `Integration not found`.
- **409**: `The rule's stored configuration cannot be read` (a fixed text, never the parse error, [Project Pitfalls §25](project-pitfalls.md)); `Disable the rule before reconciling its links`; a connection of the rule cannot be read (its fixed `… cannot be read: …` text, as Poll Now answers); `A historical migration or link reconcile is already running for this rule`.
- **503**: `Migration engine is shutting down`.

Other errors reach the generic error handler (`Internal server error`). The request is recorded in the [admin audit log](#get-apiauditadmin) as `link.reconcile` with `taskId` and `since` (the window start).

#### Outcomes

Each candidate gets one outcome. `totalItems` counts the candidates examined, `processedItems` those decided, `successItems` the `LINKED` ones and `failedItems` the `CONFLICT`, `ATTENTION` and `ERROR` ones. Each outcome is added to the task's `diagnostics` (the last 100; `itemKey` `ABC-1 ↔ #12`, `ABC-1` or `#12`). Every outcome except `LINKED` also writes one Activity log entry (`triggerSource: MANUAL`, `action: RECONCILE`, `jiraKey` and/or `freshId`, payload `{ reconcileTaskId, outcome }`) with a fixed reason that holds ids and rule names only; provider text appears only as the classifier's sanitized reason.

| Outcome | When | Diagnostic | Activity log |
|---|---|---|---|
| `LINKED` | The record names exactly one counterpart that exists, the pair is proven, and neither record is ignored. | `SYNCED`, `Linked by pairing token` or `Linked by cross-reference fields`, plus `N sub-tasks / M tasks will be mirrored when the rule is enabled; check for edited mirrors` when sub-task sync will mirror children | The manual link's `LINK` entry, its details extended with `reconcileTaskId`, `evidence` (`pairingToken` or `crossReferenceFields`) and `resolvedIntent` (the intents resolved first) |
| `NO_EVIDENCE` | The record claims no counterpart, or only records that no longer exist. | `SKIPPED` | `SKIPPED`, `Reconcile: Freshworks #12 has no pairing evidence: enabling the rule creates a Jira issue for it unless its filters exclude it` (or the Jira text). A Jira issue is reported only when the rule syncs Jira → Freshworks and the issue is not ignored; otherwise it is counted in `processedItems` only. |
| `IGNORED` | A proven pair whose two records are both ignored for the rule; or with one ignored record when the rule's direction never discovers the other one as new (a Jira → Freshworks rule with the Jira issue ignored, a Freshworks → Jira rule with the ticket ignored). | `SKIPPED` | `SKIPPED`; the pair stays unlinked and the suppression stays. With one ignored record: `Reconcile: Jira ABC-1 is suppressed and the rule does not create counterparts for Freshworks #12; left unlinked` (or the mirror text). |
| `ATTENTION` | A proven pair with one ignored record whose other record the rule's direction discovers as new. | `FAILED` | `SKIPPED`, `Reconcile: needs manual review: Jira ABC-1 is suppressed; Freshworks #12 may get a counterpart when the rule is enabled; link manually if wanted` (or the mirror text); the pair stays unlinked. |
| `CONFLICT` | An unrecognised pairing comment or note; another rule's pairing token (naming the rule, or, for a rule that is not in this database, how to recreate it with its id); a record that names more than one counterpart that exists (`… names several counterparts (…)`; none of them is linked); claims without a proven counterpart (one-sided evidence, a counterpart that names other records, a field-only pair unlinked before the snapshot, also under an older key of a moved issue, or that another rule covers); a record linked through a same-site connection whose configuration cannot be read (the manual link's text, the record unread); a refusal of the link itself (its message). | `FAILED`, `Needs manual review: …` | `SKIPPED`, `Reconcile: needs manual review: …` |
| `ERROR` | A read of the record or the link failed after the retries. | `FAILED` | `FAILED` with the sanitized reason, also listed in the task's `errors` |

The task writes a start entry (`Link reconcile started for rule "<name>" from <window start>`) and an end entry, all in one log run whose id is the task id (`GET /api/logs/runs?runId=<task id>`, together with the `LINK` entries):

- `COMPLETED`: `Link reconcile finished: N linked, M need review, K without evidence`.
- `FAILED` when a listing could not be read to its end (the page cap: 10 000 Jira pages, 300 Freshdesk pages, 10 000 Freshservice pages; a key returned twice; a listing error after the retries): `Jira listing incomplete (<cause>); the links made so far are kept; run reconcile again`, or `Freshworks listing incomplete at <time>; the links made so far are kept; run reconcile again with since=<time>`, where `<time>` is the `updated_at` of the last ticket read on Freshdesk (listed by `updated_at`) and the window start on Freshservice (whose listing is not ordered by update time, so an unread page can hold an earlier update). The reason is in `errors` and in a `FAILED` entry `Link reconcile stopped: …`. An unexpected error ends the task `FAILED` with the sanitized reason (`Link reconcile failed: …`), added after the errors the task recorded before it.
- `CANCELLED` through [`POST /api/migration/cancel/:id`](#post-apimigrationcancelid) or a shutdown: the task turns `CANCELLING` at once; no further provider call starts, and a read or link already running finishes. Then the task turns `CANCELLED` and writes the end entry `Link reconcile cancelled: …`; until then enabling the rule is still refused. A restart turns a `CANCELLING` reconcile `CANCELLED`. A restart marks a running reconcile `FAILED` with `Link reconcile interrupted by server restart; run it again before enabling the rule` (no end entry is written).

The task's `errors` also name a connection whose bot id is unknown (`Jira bot account id unknown: pairing comments cannot be checked; verify the connection`, and the Freshworks counterpart): that side then yields no pairing tokens, and only fields can prove a pair. A rerun is idempotent: linked records are no candidates. The pairs a reconcile cannot prove, and what it cannot repair on the pairs it links, are listed under Known remainders in [Project Pitfalls §15](project-pitfalls.md#15-restoring-an-older-database-snapshot).

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/reconcile-links \
  -H "Content-Type: application/json" \
  -d '{ "since": "2026-12-01T11:00:00Z" }'
```

---

## Endpoint Quick Reference

| Method | Endpoint | Description | Request Body | Response (Success) |
|---|---|---|---|---|
| `GET` | `/api/health` | Healthcheck with database probe (status, uptime, timestamp; 503 when the database fails) | None | `{ status, uptime, timestamp }` |
| `GET` | `/api/health/details` | Authenticated health evaluation (503 when the database is down) | None | `{ status, problems, queue, polling, backups, maintenance, maintenanceWindows, inbox, ... }` |
| `GET` | `/api/inbox` | Failed and blocked work across all integrations, grouped and counted (read-only); query `view`, `integrationId`, `direction`, `category`, `limit`, `offset`, all but `view` only with `view=groups`, adds the failed jobs grouped by cause | None | `{ total, counts, unavailable, checkedAt, items, jobGroups? }` |
| `GET` | `/api/inbox/job-groups/:groupId` | The failed jobs of one Inbox group, newest first (read-only); query `limit`, `offset`, `record` | None | `{ checkedAt, group, total, limit, offset, jobs }` |
| `GET` | `/api/metrics` | Authenticated Prometheus metrics | None | Prometheus text format |
| `GET` | `/api/polling/status` | Discovery checkpoints, timestamps, cooldowns and errors | None | `{ states: [...] }` |
| `GET` | `/api/stats` | Dashboard statistics (link count, queue depth, error/success counts) | None | `{ syncLinksCount, queuePendingCount, ... }` |
| `GET` | `/api/stats/daily` | Per-day sync log aggregates (UTC, zero-filled) | Query: `days` (1-90, default 14) | `{ days: [...] }` |
| `GET` | `/api/stats/queue-hourly` | Queue jobs finished per UTC hour, last 24 hours (zero-filled) | None | `{ hours: [...] }` |
| `GET` | `/api/connections` | List Jira/Freshworks connections (secrets never returned; one whose configuration cannot be read is listed with `unreadable: true` and `error`, without `config`) | Query: `type?` (`jira` \| `fresh`) | `{ connections: [...] }` |
| `POST` | `/api/connections` | Test credentials and save a connection | `{ type, name, config }` | `{ success: true, connection, user? \| agent? }` (201) |
| `PUT` | `/api/connections/:id` | Update a connection (blank secret keeps the stored one); replace the whole configuration of one that cannot be read (secret required) | `{ name?, config, confirmSiteChange? }` | `{ success: true, connection, user? \| agent? }` |
| `DELETE` | `/api/connections/:id` | Delete a connection (409 while an integration uses it) | None | `{ success: true }` |
| `GET` | `/api/connections/:id/dependencies` | The rules that use a connection with their pairs and queue jobs, and the other connections to its site | None | `{ connectionId, generatedAt, rules, sameSite }` |
| `POST` | `/api/connections/:id/test` | Re-test stored credentials (409 when they cannot be read) | None | `{ success: true, user? \| agent? }` |
| `POST` | `/api/connections/:id/diagnostics` | Read-only checks of what a connection can do | `{ integrationId? \| projectKey? }` | `{ provider, context, pausedUntil, checks, … }` |
| `GET` | `/api/notifications` | List all saved failure alert destinations (masked URLs) | None | `{ notifications: [...] }`, or `{ notifications: [], unreadable: true, error }` while they cannot be read |
| `GET` | `/api/notifications/:id` | Fetch one saved destination (masked URL) | None | Safe record |
| `POST` | `/api/notifications` | Create a saved destination | `{ name, enabled, channel, flags }` plus `webhookUrl` or Opsgenie `apiKey` and optional `opsgenieRegion`, `integrationIds`, `includeSystemAlerts`, and `signingSecret` (generic webhook) | Safe record (201) |
| `PUT` | `/api/notifications/:id` | Edit one saved destination (changing channels requires the new channel's credential) | `{ name, enabled, channel, webhookUrl?, apiKey?, opsgenieRegion?, integrationIds?, includeSystemAlerts?, signingSecret?, flags }` | Safe record |
| `DELETE` | `/api/notifications/:id` | Delete one saved destination | None | `{ success: true }` |
| `POST` | `/api/notifications/:id/test` | Test only the selected saved destination | None | `{ success, error? }` |
| `GET` | `/api/settings/notifications` | Fetch alert config | None | `{ enabled, channel, webhookUrl: "", webhookConfigured, webhookUrlMasked, signingSecretConfigured, integrationIds, includeSystemAlerts, flags }` |
| `POST` | `/api/settings/notifications` | Save alert settings | `{ enabled, channel, webhookUrl, flags }` | `{ success: true }` |
| `POST` | `/api/notifications/test` | Trigger test alert | None | `{ success: true }` |
| `POST` | `/api/notifications/discard` | Replace saved alert destinations that cannot be read with none (409 while they can be read) | None | `{ success: true }` |
| `GET` | `/api/settings/retention` | Fetch effective log retention | None | `{ logsDays, source }` |
| `POST` | `/api/settings/retention` | Save log retention (1-365 days) | `{ logsDays }` | `{ success: true, logsDays, source: "settings" }` |
| `GET` | `/api/settings/trace-retention` | Fetch effective debug trace retention and trace file status | None | `{ traceHours, failedTraceDays, maxMb, sources, status }` |
| `POST` | `/api/settings/trace-retention` | Save debug trace retention (hours 1-168, failed days 1-30, size cap 100-102400 MB) | `{ traceHours, failedTraceDays, maxMb }` | `{ success: true, traceHours, failedTraceDays, maxMb, sources }` |
| `GET` | `/api/settings/maintenance` | Fetch the maintenance pause | None | `{ paused, since, resumedAt }` |
| `POST` | `/api/settings/maintenance` | Pause or resume polling, the queue worker and historical migrations | `{ paused }` | `{ success: true, paused, since, resumedAt }` |
| `GET` | `/api/settings/maintenance/windows` | Maintenance windows that have not ended | None | `{ windows }` |
| `POST` | `/api/settings/maintenance/windows/preview` | Read-only check of a window: its bounds and the rules it would hold | Window body, `id?` | `{ startsAt, endsAt, timezone, startText, endText, durationMinutes, rules, sameSite }` |
| `POST` | `/api/settings/maintenance/windows` | Plan a maintenance window (`201`) | `{ connectionId, start, startOffset?, end, endOffset?, timezone, resumeMode, reason }` | `{ success: true, window }` |
| `PUT` | `/api/settings/maintenance/windows/:id` | Change a window that has not ended | Window body, `start?` | `{ success: true, window }` |
| `POST` | `/api/settings/maintenance/windows/:id/end` | Cancel or end a window | None | `{ success: true, result }` |
| `GET` | `/api/settings/backup` | Fetch backup config, state and backup list | None | `{ config, supported, downloadAllowed, directory, running, lastError, backups }` |
| `POST` | `/api/settings/backup` | Save backup config | `{ enabled, intervalHours, keep }` | Same as `GET` |
| `POST` | `/api/backups` | Create a backup now | `{}` | `{ backup: { name, size, createdAt } }` (201) |
| `GET` | `/api/backups/:name/download` | Download a backup (needs `SETTINGS_ENCRYPTION_KEY`) | None | SQLite file |
| `GET` | `/api/jira/projects` | List browsable Jira projects (up to 100 pages) | Query: `connectionId` | `{ projects: [...], truncated }` |
| `GET` | `/api/jira/project/:key/details` | Get project issue types, statuses, fields, assignable users | Query: `connectionId` | `{ project, statuses, fields, assignableUsers }` |
| `GET` | `/api/jira/createmeta` | Fields of an issue type's create screen (required, Jira default) | Query: `connectionId`, `projectKey`, `issueType` | `{ issueTypeId, truncated, fields: [...] }` |
| `POST` | `/api/jira/jql/test` | Count and sample the issues a JQL filter matches in the project and issue type (read-only; invalid JQL is `valid: false`) | `{ connectionId, jql, projectKey?, issueType? }` | `{ valid, jql, count, sampleKeys, error }` |
| `GET` | `/api/jira/issuetypes` | List Jira issue types | Query: `connectionId` | `{ issueTypes: [...] }` |
| `GET` | `/api/jira/statuses` | List Jira statuses | Query: `connectionId` | `{ statuses: [...] }` |
| `GET` | `/api/jira/priorities` | List Jira priorities | Query: `connectionId` | `{ priorities: [...] }` |
| `GET` | `/api/fresh/metadata` | Get Freshworks ticket fields, agents, departments, groups, companies, products, workspaces, statuses | Query: `connectionId`, optional `workspaceId` | `{ fields, agents, departments, groups, companies, products, workspaces, statuses }` |
| `GET` | `/api/integrations` | List all integration rules, with per-rule link and job counts, the current revision and the rows that cannot be parsed | None | `{ integrations: [...], summary: { [id]: { links, pendingJobs, failedJobs, currentVersion } }, invalid: [{ id, name, enabled }], folders: [{ id, name, createdAt, updatedAt }], organization: { [id]: { folderId, tags } } }` |
| `GET` | `/api/integrations/export` | Export all integration rules as JSON | None | `{ format, version, exportedAt, integrations }` |
| `GET` | `/api/integrations/:id/export` | Export a single integration rule as JSON | None | `{ format, version, exportedAt, integrations }` |
| `PUT` | `/api/integrations/:id/organization` | Set a rule's folder and tags (organization only: no revision, no `updatedAt`, no save guards; 404, 409 for a missing folder) | `{ folderId, tags }` | `{ success: true, organization }` |
| `POST` | `/api/rule-folders` | Create a rule folder (409 when the name is taken without regard to case) | `{ name }` | `201 { success: true, folder }` |
| `PUT` | `/api/rule-folders/:id` | Rename a rule folder (404, 409) | `{ name }` | `{ success: true, folder }` |
| `DELETE` | `/api/rule-folders/:id` | Delete a rule folder; its rules move to no folder (404) | None | `{ success: true, rulesMoved }` |
| `POST` | `/api/integrations/import` | Import native integration export JSON | Export envelope JSON | `{ success: true, count, integrations }` |
| `POST` | `/api/integrations/apply` | Declarative apply: create or update the rules of an export file by `slug`, all or nothing, each rule write with an `APPLY` revision (none for a change of only folder and tags); never deletes, never changes on/off state, no remote writes (`409` with the results when a rule cannot be applied) | Export envelope JSON, each rule with `slug` and optional `jiraConnectionName`, `freshConnectionName` | `{ dryRun: false, applied: true, summary, results }` |
| `POST` | `/api/integrations/apply/dry-run` | The plan of the same apply; nothing saved, not audited | Same as `/apply` | `{ dryRun: true, applied: false, summary, results }` |
| `GET` | `/api/integrations/:id` | Get integration rule details | None | `IntegrationRule` object |
| `POST` | `/api/integrations` | Create/update integration rule; records a revision when the rule changes (`409` when it would enable a rule whose link reconcile is running) | `Partial<IntegrationRule>` and optional `changeNote` | `{ success: true, integration }` |
| `POST` | `/api/integrations/:id/resync` | Queue a `RESYNC_LINK` job (`RESYNC` tier) per linked record (`202`) | None | `{ success: true, total, queued, alreadyQueued }` |
| `POST` | `/api/integrations/:id/poll` | Poll Now: poll the rule on the scheduler's next look (`202`; `409` paused, disabled, no connections or one that cannot be read, outside hours or rate limited; `503` polling not running) | None | `{ success: true, coalesced, running, directions }` |
| `GET` | `/api/integrations/:id/metadata-check` | The stored result of the rule's settings check; no provider call | None | `{ check, current, running }` |
| `POST` | `/api/integrations/:id/metadata-check` | Check now: compare the rule with the provider metadata, read-only (`404`; `409` already running, connection in use by another check, changed meanwhile, no connections or unreadable) | None | `{ check, current, running }` |
| `POST` | `/api/integrations/:id/preview` | Read-only rule dry-run on one Jira issue or Freshworks ticket (409 when a connection cannot be read) | `{ jiraKey }` or `{ freshTicketId }` | `{ integrationId, direction, source, action, reasons, target?, fields, errors, notPreviewed, missingMappings, conflict }` |
| `POST` | `/api/integrations/preview-draft` | The same dry-run on an unsaved rule (normalised like a save, never saved) | `{ rule, jiraKey }` or `{ rule, freshTicketId }` | Same as `/:id/preview`; `integrationId` null for a rule not saved yet |
| `POST` | `/api/integrations/preview-bulk/records` | The records a bulk preview runs on, read-only | `{ integrationId or rule, direction, source, query?, limit? }` | `{ records, total, complete }` |
| `POST` | `/api/integrations/preview-bulk` | Preview up to 10 records, read-only | `{ integrationId or rule, direction, records }` | `{ rows, stopped }` |
| `POST` | `/api/integrations/routing-check` | Read-only check of one record against every rule on its site, optionally with an unsaved rule | `{ connectionId, jiraKey \| freshTicketId, rule? }` | `{ record, holders, overlap, maintenancePaused, rules }` |
| `DELETE` | `/api/integrations/:id` | Delete integration rule (404 if unknown); its revision history is kept, with a `DELETE` revision | None | `{ success: true, jobsRemoved }` |
| `GET` | `/api/integrations/:id/revisions` | Revision history of a rule, newest first, with the changes against the previous revision (also for a deleted rule) | Query: `limit` (1-100, default 20), `before` | `{ integrationId, currentVersion, revisions: [...], nextBefore }` |
| `POST` | `/api/integrations/:id/revisions/:version/rollback` | Restore a revision's configuration as a new `ROLLBACK` revision, keeping the current connections, slug and on/off state; writes nothing to Jira or Freshworks | `{ changeNote? }` | `{ success: true, integration, version }` |
| `POST` | `/api/integrations/import/external` | Import external config JSON | Configuration JSON object | `{ success: true, count, integrations, warnings }` |
| `POST` | `/api/migration/dry-run` | Preview migration query results | `{ integrationId, direction, query? }` | `{ total, preview: [...] }` |
| `POST` | `/api/migration/start` | Start background bulk migration (409 while maintenance holds the rule) | `{ integrationId, direction, query? }` | `{ success: true, task }` |
| `GET` | `/api/migration/tasks` | Get migration and link reconcile tasks (`kind`) and progress | None | `{ tasks: [...] }` |
| `GET` | `/api/migration/tasks/:id/items` | One page of a migration's records and outcomes | `?status&q&limit&after` | `{ items, nextAfter }` |
| `GET` | `/api/migration/tasks/:id/export` | All records of a migration as CSV | None | `text/csv` |
| `POST` | `/api/migration/pause/:id` | Pause a running migration (404 if not running) | None | `{ success: true }` |
| `POST` | `/api/migration/resume/:id` | Resume a paused or failed migration | None | `202 { success: true, task }` |
| `POST` | `/api/migration/retry-failed/:id` | Sync a completed migration's failed records again | None | `202 { success: true, task }` |
| `POST` | `/api/migration/cancel/:id` | Cancel active migration or link reconcile (404 if not running) | None | `{ success: true }` |
| `DELETE` | `/api/migration/tasks/:id` | Delete migration task record | None | `{ success: true }` |
| `POST` | `/api/migration/tasks/:id/delete` | Delete migration task record (DELETE alias) | None | `{ success: true }` |
| `POST` | `/api/migration/clear` | Clear finished migration tasks | None | `{ success: true, cleared }` |
| `GET` | `/api/logs` | Paginated sync audit logs | Query: `limit`, `offset`, `status` | `{ logs: [...] }` |
| `POST` | `/api/sync/manual` | Manual sync trigger | `{ jiraKey?, freshTicketId?, integrationId?, resumeCreationRecovery? }` | `{ success: true, jobId }` |
| `GET` | `/api/logs/runs` | Audit log grouped by run (one processed record), searchable | Query: `limit`, `offset`, `cursor`, `status`, `q`, `integrationId`, `triggerSource`, `direction`, `from`, `to`, `runId` | `{ runs: [...], nextCursor }` |
| `GET` | `/api/logs/export` | Download the filtered audit log (streamed) | Query: `format` (`csv`/`json`) and the filters | CSV or JSON file |
| `GET` | `/api/traces` | Debug trace summaries, newest first | Query: `limit` (1-200, default 50), `cursor`, `kind`, `integrationId`, `direction`, `failed`, `record`, `runId`, `from`, `to` | `{ traces: [...], nextCursor }` |
| `GET` | `/api/traces/:id` | One debug trace with its lines | None | `{ trace, lines }` |
| `GET` | `/api/traces/:id/download` | One debug trace as a text file | None | `text/plain` attachment |
| `GET` | `/api/traces/export` | Debug traces matching the filters as one text file (at most 5,000 traces / 200 MB) | The filters of `GET /api/traces` | `text/plain` attachment |
| `GET` | `/api/audit/admin` | Admin audit log: authenticated mutation requests, logins and logouts, newest first (never secrets or bodies) | Query: `limit` (1-200, default 50), `cursor`, `action`, `resourceType`, `resourceId`, `actor`, `from`, `to` | `{ entries: [...], nextCursor }` |
| `GET` | `/api/queue` | List queue jobs by status (default `failed`), filtered by rule, tier and, for `pending`, hold; `pending` jobs carry `wait` | Query: `status`, `limit`, `offset`, `integrationId`, `tier`, `hold` | `{ jobs: [...], total }` |
| `POST` | `/api/queue/retry-all` | Requeue every `FAILED` job | None | `{ requeued, skipped, held? }` |
| `POST` | `/api/queue/:id/retry` | Requeue one `FAILED` job | None | `{ requeued, skipped }` |
| `DELETE` | `/api/queue/failed` | Dismiss (delete) every `FAILED` job | None | `{ deleted }` |
| `DELETE` | `/api/queue/:id` | Dismiss one `FAILED` job | None | `{ deleted: 1 }` |
| `GET` | `/api/queue/jobs/:id` | Read one queue job (payload excluded) | None | `{ job }` |
| `GET` | `/api/links` | List and search all sync links | Query: `limit`, `offset`, `q`, `attention`, `integrationId` | `{ links, total }` |
| `GET` | `/api/links/:id/details` | One pair's last synced state (whitelisted snapshot fields) and its five newest runs, read-only | None (any query or a blank id: 400; unknown: 404; id over 100 characters: 414) | `{ link, jira, fresh, runs, moreRuns }` |
| `GET` | `/api/integrations/:id/links` | Look up a sync link by entity | Query: `jiraKey` or `freshTicketId` | `{ link }` |
| `DELETE` | `/api/integrations/:id/links/:linkId` | Retire a link whose provider records are both gone | None | `{ success: true, removed: true, pendingJobsRemoved }` |
| `POST` | `/api/integrations/:id/links` | Link an existing Jira issue with an existing Freshworks ticket (`201`; `409` with pairing artifacts while maintenance holds the rule) | `{ jiraKey, freshTicketId, initialDirection?, pairingArtifacts?, allowSubtaskMirroring? }` | `{ link, seeded, artifacts, jobId?, warnings }` |
| `POST` | `/api/integrations/:id/links/bulk/check` | Check 1 to 10 pairs before a bulk link, read-only | `{ pairs }` | `{ basis, rows, stopped }` |
| `POST` | `/api/integrations/:id/links/bulk` | Link 1 to 10 checked pairs; no remote writes (`409` `changed` when the rule's connections differ from `basis`) | `{ basis, pairs }` | `{ basis, rows, stopped }` |
| `POST` | `/api/integrations/:id/links/:linkId/unlink` | Unlink a live pair; no remote writes | `{ jiraKey, freshTicketId, suppressRediscovery }` | `{ success: true, removed: true, suppressRediscovery, ...counts }` |
| `POST` | `/api/integrations/:id/links/:linkId/resync` | Queue a forced resync of one pair (`RESYNC_LINK`, `MANUAL` tier, `202`); a waiting job of the pair is returned | `{ direction? }` | `{ success: true, jobId, queued }` |
| `GET` | `/api/integrations/:id/ignored-records` | List records excluded from re-creation by an unlink | None | `{ records: [...] }` |
| `DELETE` | `/api/integrations/:id/ignored-records/:recordId` | Allow re-creation of one ignored record again | None | `{ success: true }` |
| `POST` | `/api/integrations/:id/reconcile-links` | Link reconcile after a restore: a background `RECONCILE` task that links the pairs of a disabled rule proven on both records; no remote writes (`202`; `409` for an enabled rule or while a task of the rule runs; allowed while paused for maintenance) | `{ since? }` | `{ success: true, task }` |
| `GET` | `/api/integrations/:id/creation-intents` | List unresolved creation intents | None | `{ intents: [...] }` |
| `POST` | `/api/integrations/:id/creation-intents/resolve` | Verify and attach a target for an uncertain create | `{ direction, sourceId, freshTicketId \| jiraKey }` | `{ success: true, queued }` |
| `POST` | `/api/integrations/:id/creation-intents/reject` | Reject an uncertain create after a marker search. Queue a retry if the rule is enabled and permits the direction | `{ direction, sourceId, marker, createdAt, noRecordContainsMarker: true, markerSearchedManually? }` | `{ success: true, queued, markerSearch, failedJobsRemoved }` |

## Resolving uncertain remote creations

The following routes accept a dashboard session cookie or a Bearer token under the standard Management API rules. Cookie-authenticated resolve and reject requests require an exact same-origin `Origin` header. See [Authentication](#authentication).

These routes settle a remote creation whose response was lost. Resolving attaches the record that the request created. Rejecting records the operator's decision that it created nothing and allows a later sync of the source to create the record again.

`GET /api/integrations/:id/creation-intents` returns unresolved intents for one integration. Each item has `direction`, `sourceId`, `marker`, and `createdAt`. Resolved targets and rejected requests (rejected definitively by the provider or by an operator) are excluded; ticket bodies and credentials are not returned.

`POST /api/integrations/:id/creation-intents/resolve` verifies an administrator-supplied target against the stored creation marker and existing pair ownership. For a Jira source, send:

```json
{ "direction": "JIRA_TO_FRESH", "sourceId": "PROJ-123", "freshTicketId": 456 }
```

For a Freshworks source, send:

```json
{ "direction": "FRESH_TO_JIRA", "sourceId": "456", "jiraKey": "PROJ-123" }
```

The remote description must contain the exact persisted marker. A Jira target must also belong to the configured project and issue type. A target already paired with a different source is rejected, and so is a source or target already paired through another connection to the same site (`409` `The source or target is already paired through another connection to the same site`). Successful resolution stores the verified result and queues the original source for recovery (in the `MANUAL` queue tier) if the rule is enabled and permits that direction. The response is `{ "success": true, "queued": true }`; `queued` is false for disabled or incompatible rules. Queue schedule restrictions still apply. No remote create is performed by this endpoint. A queued answer also has [`maintenance`](#the-maintenance-field-of-accepted-requests) while maintenance holds the rule.

Errors are `400` for invalid input or missing connection configuration, `404` for a missing integration/intent, `409` for a marker, project, or pairing conflict, and `502` when recovery cannot be completed. A `502` does not authorize repeating a create: inspect the intent and retry verification. Only an explicit [reject](#post-apiintegrationsidcreation-intentsreject) lets the sync create the record again.

On first upgrade, identifiable previously attempted queue jobs are conservatively quarantined. Their new markers were not sent with the old request. An administrator must first inspect the provider to establish the intended counterpart, then add the displayed marker to that target's description before resolving it. Do not select an unrelated target or delete the intent row to bypass verification. The server marker search of a reject cannot find the counterpart of such an intent (its marker was never sent), so reject one only after confirming in the provider that the old request created nothing. Older untracked creations from completed jobs or migrations require separate reconciliation.

### POST /api/integrations/:id/creation-intents/reject

Records the operator's decision that an uncertain create request created nothing, so the next sync of the source record creates it again ([`creationIntentService.ts`](../src/services/sync/creationIntentService.ts)). It is the other way out of an unresolved intent: resolve when a record contains the intent's marker, reject when none does. The dashboard offers it as **Reject and allow retry** on the Inbox rows of uncertain creations, after a confirmation.

- **Method**: `POST`
- **Path**: `/api/integrations/:id/creation-intents/reject`
- **Body** for a Jira source:

```json
{ "direction": "JIRA_TO_FRESH", "sourceId": "PROJ-123", "marker": "syncintent0123456789abcdef0123456789abcdef", "createdAt": "2026-11-05T14:20:00Z", "noRecordContainsMarker": true }
```

- **Body** for a Freshworks source:

```json
{ "direction": "FRESH_TO_JIRA", "sourceId": "456", "marker": "syncintent0123456789abcdef0123456789abcdef", "createdAt": "2026-11-05T14:20:00Z", "noRecordContainsMarker": true }
```

| Field | Description |
|---|---|
| `direction` | `JIRA_TO_FRESH` or `FRESH_TO_JIRA`, the direction of the uncertain create. |
| `sourceId` | The source record: a Jira key (`PROJ-123`) for `JIRA_TO_FRESH`, a Freshworks ticket id as a string (`"456"`) for `FRESH_TO_JIRA`. |
| `marker` | The intent's `marker` as listed by `GET /api/integrations/:id/creation-intents` or the Inbox (`syncintent` and 32 hex digits). It must still be the stored marker, so a decision never applies to an intent that was replaced meanwhile (a new intent gets a new marker). |
| `createdAt` | Required, a non-empty string of at most 40 characters: the intent's `createdAt` exactly as `GET /api/integrations/:id/creation-intents` or the Inbox lists it (`YYYY-MM-DDTHH:MM:SSZ`). It names the attempt: a retry after a rejection keeps the marker but restarts `createdAt`, so a decision taken on an older listing never applies to a later attempt. |
| `noRecordContainsMarker` | Required, must be `true`: the caller asserts that no record contains the marker. |
| `markerSearchedManually` | Optional, only `true`: skips the server marker search. Send it only after searching the target provider yourself, for example after a `searchIncomplete` answer. |

Any other field, value or shape answers `400 { "error": "Invalid request body", "details": ... }`.

**Flow.**

1. The rule and the intent are read: the rule needs both connections; the source connection is its Jira connection for `JIRA_TO_FRESH` and its Freshworks connection for `FRESH_TO_JIRA`. The intent must belong to this rule, carry the sent marker and `createdAt` and be neither resolved nor rejected. These checks answer before the lock is taken, and are repeated under it.
2. The record lock of the source is taken (`jira:<Jira connection>:<KEY>` or `fresh:<Freshworks connection>:<ID>`, the lock the sync handlers take for an unlinked record) and held through the search and the write below, so no creation attempt of the source starts or ends meanwhile; a sync of the record that runs then is refused the lock and retried by the queue.
3. **Marker search** (skipped with `markerSearchedManually: true`): the server searches the target provider for the marker, read-only. For `JIRA_TO_FRESH` it pages through the Freshworks tickets updated since five minutes before the intent's `createdAt` (their descriptions come with the listing, on Freshdesk with `include=description`; a ticket listed without one is read by itself, and a scan without a match ends with a read of the ticket with the longest one, to check that the listing does not cut them), at most 10 pages and about 20 seconds. On Freshdesk the scan lists by creation time (`order_by=created_at`, `order_type=asc`; polling lists by `updated_at`), so a ticket updated during the scan keeps its place and a new ticket is appended; a ticket that newly matches the `updated_since` filter can only repeat one already read. A ticket deleted or moved to spam during the scan, on a page already read, still shifts the next one onto that page, where it is not read: the listing cannot show this. On Freshservice the scan sends no `order_by`, and the listing covers one workspace (`workspace_id` of the rule's `freshWorkspaceId`; the primary workspace when the rule has none), so only a match counts there: a Freshservice scan without a match answers `searchIncomplete` (`Sync Hub reads one Freshservice workspace at a time, so a scan without a match is not proof that no ticket has the marker`), and the reject then needs `markerSearchedManually: true`. For `FRESH_TO_JIRA` it runs the Jira description search for the marker over every project the connection can browse. A target site that is rate limited is not called. Any match refuses the reject; the Freshworks scan stops at its first match, so a later page or time bound or provider error cannot discard it (`found` then names that ticket). A search that cannot complete (page or time bound, provider error, HTTP 429) also refuses it: an incomplete search never authorizes a reject. An HTTP 429 pauses the target site as any other provider call does (polling and the queue skip it until the pause ends). Messages carry fixed reasons, never provider response text or credentials.
4. Still under the lock, one SQLite transaction refuses while a sync job of the source record is `PROCESSING`, sets `rejected = 1` only if the intent still has the same marker and `createdAt`, no result and is not rejected, deletes the rule's `FAILED` queue jobs of the source record (they belonged to the uncertain creation and would otherwise be listed on their own in the Inbox; `PENDING` jobs stay), queues the source record (`POLL_SYNC`, `MANUAL` queue tier) when the rule, read again under the lock, is enabled and syncs this direction, and writes a `RECONCILE` audit entry (`triggerSource: MANUAL`, `status: SUCCESS`; payload `direction`, `sourceId`, `marker`, `markerSearch`, `failedJobsRemoved`, `queued` and `actor`: `session`, `bearer` or `insecure_local`).

The queued sync creates the record again with the **same marker** and without a marker lookup, the way a creation is retried after a definitive provider rejection; the intent's `createdAt` restarts with that attempt. A record that lost its marker (edited description) or that the provider search does not return yet (indexing delay, a ticket outside the scan window, an issue the connection cannot browse) is therefore created a second time. A rejected intent no longer holds the record in the same-site check ([Project Pitfalls §18](project-pitfalls.md)): it is released for this rule's own retry, and an intent of another rule on the same connection still makes that rule's creation fail rather than create. Nothing is queued while the rule is disabled or does not sync this direction; the next sync that runs the record in that direction creates it.

Not held by the [maintenance pause](#post-apisettingsmaintenance) or a window: the request only reads the target provider and writes SQLite, and the queued job waits until the maintenance ends (a queued answer then also has [`maintenance`](#the-maintenance-field-of-accepted-requests)). Queue schedule restrictions apply to the job.

- **Response** (`200 OK`):

```json
{ "success": true, "queued": true, "markerSearch": "none-found", "failedJobsRemoved": 1 }
```

`queued` is false for a disabled rule or one that does not sync this direction. `markerSearch` is `none-found` after a server search that completed without a match and `skipped` with `markerSearchedManually: true`. `failedJobsRemoved` counts the deleted `FAILED` jobs of the source record.

- **Errors:**
  - **404 Not Found**: `{ "error": "Integration not found" }`; `{ "error": "Creation intent not found" }` when the rule has no intent for this source (also for an intent of another rule).
  - **409 Conflict**, before any provider call:
    - `{ "error": "The rule configuration cannot be read; fix or delete the rule first" }` when the rule row cannot be parsed ([Project Pitfalls §25](project-pitfalls.md));
    - `{ "error": "Jira and Freshworks connections are required" }` when the rule lacks its Jira or Freshworks connection;
    - `{ "error": "The creation intent changed; reload the Inbox" }` when the sent marker or `createdAt` is not the stored one (also for an attempt reopened after a rejection: same marker, newer `createdAt`);
    - `{ "error": "Creation intent is already resolved" }`, `{ "error": "Creation intent is already rejected" }`;
    - the fixed reason of a connection that cannot be read (`<Jira|Freshworks> connection "…" (…) cannot be read: …`), for the search;
    - `{ "error": "The marker search could not be completed: the Freshworks site is rate limited", "searchIncomplete": true, "pausedUntil": "2026-11-05T14:35:00.000Z" }` (or `the Jira site`) when the target site is paused.
  - **409 Conflict**, from the marker search:
    - `{ "error": "A record containing the creation marker exists; resolve the creation with it instead of rejecting", "found": [{ "freshTicketId": 105 }] }` (`[{ "jiraKey": "SD-101" }]` for `FRESH_TO_JIRA`). Resolve the intent with that record ([resolve](#resolving-uncertain-remote-creations));
    - `{ "error": "The marker search could not be completed: <reason>", "searchIncomplete": true }`. The reason is fixed: `the Freshworks scan ran out of time`, `more than 10 pages of Freshworks tickets changed since the creation attempt`, `the <Freshworks|Jira> search failed` (with `(HTTP <status>)` when the provider answered), or `the <Freshworks|Jira> site is rate limited` with `pausedUntil` (ISO) after a provider HTTP 429 paused the site. Retry later, or search the target provider for the marker yourself and resend with `markerSearchedManually: true` only if no record contains it.
  - **409 Conflict**, for the lock: `{ "error": "The record is being synchronized; retry shortly" }` when the source record's lock is held (by a sync of the record, before any provider call), `{ "error": "A sync job of this record is running; retry shortly" }` when one of its jobs is `PROCESSING`, `{ "error": "The creation intent changed; reload the Inbox" }` when the intent was resolved, rejected or reopened (newer `createdAt`) meanwhile by a writer that does not take the lock. Nothing is written.
  - **502 Bad Gateway**: `{ "error": "The creation intent could not be rejected; inspect it before retrying" }` for any other failure.

```bash
curl -X POST http://localhost:3000/api/integrations/INTEGRATION_ID/creation-intents/reject \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -d '{ "direction": "JIRA_TO_FRESH", "sourceId": "PROJ-123", "marker": "syncintent0123456789abcdef0123456789abcdef", "createdAt": "2026-11-05T14:20:00Z", "noRecordContainsMarker": true }'
```
