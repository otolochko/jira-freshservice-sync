# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Audit Logs search across the whole retention window**: `GET /api/logs/runs` now searches on the server (`q` matches a Jira key or Freshworks ticket id exactly, other text in keys, ids, messages and errors) and filters by `integrationId`, `triggerSource`, `direction` and a UTC date range (`from`, `to`), with cursor paging (`cursor`, `nextCursor`). Free-text searches scan a bounded slice of the log per request; "Load older" continues the search.
- **Audit Logs export**: `GET /api/logs/export?format=csv|json` with the same filters (at most 10,000 runs, streamed; CSV cells are escaped against spreadsheet formula injection). Export buttons on the Audit logs tab.
- **Clickable records**: Jira keys and Freshworks ticket ids in Audit logs, recent activity and failed queue jobs open the remote record (`jiraUrl`, `freshUrl` on log runs and queue jobs), with quick actions to show the pair in Synced issues or preview the rule for it.
- **Shareable dashboard URLs**: the active tab and the Audit logs filters are kept in the URL (`#logs?q=…&status=FAILED…`), survive a refresh and work with the browser's back and forward buttons.
- **Reject and allow retry for uncertain creations**: an uncertain creation in the Inbox can now be rejected when no record contains its marker, so the next sync creates the record again (`POST /api/integrations/:id/creation-intents/reject`). The server first searches the target Jira issues or Freshworks tickets for the marker and refuses when one has it, naming the record to resolve with instead. When the search cannot be completed (rate limit, provider error, too many tickets), and on Freshservice whenever it finds nothing (its ticket listing covers only the primary workspace), the reject needs a second confirmation that you searched yourself. The rejection is written to the audit log, and the creation's failed jobs are removed with it.
- **Link Inspector**: expanding a pair on the Synced issues page shows the last synced state of the Jira issue and the Freshworks ticket side by side (status, priority, assignee and updated time, as the hub recorded them at the last sync, not read live), the pair's five most recent syncs, and **Open in Audit logs** and **Preview** buttons. The details come from the new read-only `GET /api/links/:id/details`, which makes no provider call and returns no snapshots, payloads or markers.
- **Auto-refresh switch**: a switch next to the Refresh buttons of the Dashboard's recent activity, the Inbox, the Queue page, Bulk migration and the Audit logs turns the background refresh of the page shown on or off (on by default, remembered in the browser). The Inbox badge, the health widget and the maintenance banner refresh either way. When you come back to a hidden browser tab, the dashboard reloads at once instead of at the next tick.
- **Command palette**: `Ctrl+K` / `⌘K`, or the Search button, searches the tabs, rules, connections and synced pairs and opens the one you choose. A Jira key or Freshworks ticket id also offers **Manual sync**, which fills in the Manual sync form and focuses **Sync now**; the palette never sends a sync itself.
- **Error hints**: under stored errors in the Audit logs, the Link Inspector, the Inbox and the Queue page, a one-line hint with a fix button for known cases: a Jira field missing from the edit or create screen (opens the rule's field mappings), Freshworks fields required on resolve or close (opens **Fields on resolve / close**), rejected credentials (opens the rule's connection) and rate limits (explains the automatic wait). Hints never repeat provider text, and nothing is saved until you save the rule or connection yourself.
- **Custom Freshworks statuses**: the Status matrix lists the statuses of the rule's Freshworks connection, custom ones included (`GET /api/fresh/metadata` now returns `statuses`), and **+ Custom** accepts any status code. Auto-map maps a Jira status to the Freshworks status with the same name first, so a custom status named like a Jira status is suggested over the keyword match.
- **Direction per status and priority row**: each Status matrix and Priority matrix row can map both ways, only Freshworks → Jira or only Jira → Freshworks. A Freshworks → Jira only row cannot be the creation default.
- **Jira transition fields** (`jiraTransitionFields`): fields sent with the Jira transition into a status, for workflows whose transition screen requires them (for example a resolution on Resolve). Only fields on the transition screen are sent, values the issue already has are kept, and the text is converted for the field type (a resolution or option by name, a user by account ID, `{{freshId}}` for the ticket ID, or a JSON value as is). When several transitions lead to the same status, the one whose screen fits the configured fields is used.
- **Multi-step Jira transitions** (`jiraTransitionPaths`): when the Jira workflow has no direct transition into the mapped status, the issue is moved through up to two configured intermediate statuses. If the chain stops part way, the status reached is recorded so it is not copied back to Freshworks, and the next run finishes the chain.
- **Custom closed statuses** (`freshClosedStatuses`): custom Freshworks statuses that the linked-record sweep treats as closed, like Resolved and Closed, so their pairs are re-checked on the closed schedule.
- **Error hint for unavailable Jira transitions**: `No Jira transition to status …` and the failed initial status of a new issue now open **Status matrix → Jira transition paths**.
- **Local/UTC dates**: a Local/UTC switch in the sidebar (and in the collapsed rail and the mobile header) shows the dashboard's timestamps in the browser's time zone or in UTC, remembered in the browser. The rule editor shows the UTC operating hours of a rule as a window in local time too, and so does the rule list in Local mode.
- **Preview draft**: the rule editor can preview the rule as edited, before saving it, on one Jira issue or Freshworks ticket, in the same read-only preview dialog (new `POST /api/integrations/preview-draft`). An edited rule sees its own synced pairs, so a linked record shows an update; nothing is saved or written.
- **Jira JQL filter in the rule editor**: the Filters stage has a **Jira JQL filter** input with **Test JQL**, which shows how many issues of the rule's project and issue type the filter matches (approximate), a few sample keys and the JQL sent, or Jira's error for invalid JQL (new `POST /api/jira/jql/test`).
- **Rule editor warnings**: the Statuses, Priorities and Fields stages warn, without blocking Save, about Freshworks → Jira mappings into Jira field types that reject raw values (selects, user pickers, paragraphs), required Jira create fields an issue created from Freshworks would leave empty (from the new `GET /api/jira/createmeta`), status and priority rows that can never be used, and a missing or repeated creation-default status.

### Changed

- `GET /api/queue` rows now include `integrationId`, the rule named in the job payload, for the Queue page's error hints. The payload is still never returned.
- The Bulk migration list refreshes every 4 seconds only while a migration is queued or running; it loads on entering the tab, after its own actions and on Refresh.
- A **Poll now** refused outside the operating hours now says when the next window starts.
- `GET /api/links` lists the pairs whose Jira key or Freshworks ticket id equals `q` before the partial matches, so searching `SD-101` or `#42` (on the Synced issues page or in the command palette) is no longer crowded out by newer pairs such as `SD-1010` or `#420`.
- Freshworks validation errors keep the provider's error code right after the field name and list missing mandatory fields first (for example `cf_category (missing_field): It should be a/an String; Validation failed`), so a missing mandatory field is recognizable and gets its error hint, also when a long list of allowed values runs past the 1000-character limit of the stored text.
- A Jira trigger-filter or JQL skip of a linked pair is now logged with the pair's Freshworks ticket, so it appears in the pair's recent syncs and under the pair in the Audit logs.
- A Freshworks → Jira status change whose transition had to leave configured fields out names them in its audit log entry. A pair with an unfinished Jira transition path shows it as pending work on the Synced issues page and offers no push from Jira until it is finished.
- A rule preview, the wizard metadata routes (`/api/jira/*`, `/api/fresh/metadata`) and the new JQL test and create-screen routes answer `409` with the fixed "cannot be read" reason when the connection's stored configuration cannot be read, instead of a generic `500`.

### Fixed

- **Dates without a time zone**: the failed-jobs card and the Bulk migration list, details and diagnostics showed raw UTC text next to local times; they now follow the Local/UTC switch.
- **Log times off by the browser's UTC offset**: the Audit logs, the Dashboard's recent activity and the Inbox's uncertain creations read the stored UTC times as local time; they now show the real time.
- **Rule operating hours**: a rule with only one end of its operating hours set no longer shows `08:00-undefined UTC`; the hours are shown only when both ends are set, as the server applies them only then.
- **Retried creations no longer look stuck at once**: when a rejected creation is attempted again, its start time now restarts, so the Inbox no longer lists the new attempt as an uncertain creation while it runs, and the Freshworks marker search after a lost response starts from the new attempt.

- **One-way field mappings into another field no longer switch off the default sync the other way**: a Jira → Freshworks mapping that mirrors the Jira status, priority, assignee, summary or description into a Freshworks custom field stopped that field from syncing Freshworks → Jira (no status transitions, no priority or assignee, creations failing with "summary is required" or created with an empty description); the same held the other way for Freshworks subject, description, status, priority or responder mirrored into a Jira custom field. Only a one-way mapping of the same pair (for example `summary` → `subject`) still keeps the other direction from writing it.

- **More than 30 Freshworks groups, departments or agents, and large Jira project lists**: the rule editor listed only the first 30 Freshworks groups and departments (one default page). They are now read page by page (up to 5,000 each), Jira projects come from the paged `/rest/api/3/project/search` (with a fallback for Jira Data Center), and the editor says when a list was cut short. `GET /api/jira/projects` and `GET /api/fresh/metadata` add a `truncated` field. The metadata requests now share the paced client of each connection with the sync, and the lists are reused for 60 seconds.

### Upgrade Notes

- Startup creates two new `sync_logs` indexes (`idx_logs_jira_key`, `idx_logs_fresh_id`). On a large log table the first start after the upgrade takes a little longer.
- Startup adds three columns to `integrations` (`jira_transition_fields`, `jira_transition_paths`, `fresh_closed_statuses`, each defaulting to `[]`); the schema version does not change and existing rules behave as before. Rules exported from this version and imported into an older one lose these three settings. An external configuration import saves them empty, also when it replaces an existing rule.
- Rules with a one-way mapping that mirrors a status, priority, assignee/responder, summary/subject or description into a custom field of the other side now sync that field in the other direction again, through the status and priority matrices, user mappings or the default summary and description. On linked pairs this happens with the next change of that field; creations that failed with "summary is required" or "subject is required" need a retry. To keep a direction from writing it, add a one-way mapping of the same pair (for example Jira → Freshworks `status` → `status`).

## [1.0.0] - 2026-12-02

Initial public release of **Jira ⟷ Freshworks Sync Hub** — a self-hosted, bidirectional synchronization engine between Atlassian Jira (Cloud & Data Center) and Freshworks (Freshservice ITSM & Freshdesk Support).

### Highlights

- **Bidirectional Sync Engine**: Scheduled outbound polling with durable checkpoints, linked-record sweeps, 4-layer anti-loop protection (bot filtering, SHA-256 checksums, connection-scoped mutex locks, pairing signatures), and configurable conflict resolution (`LAST_WINS`, `JIRA_WINS`, `FRESH_WINS`).
- **Multiple Named Connections**: Manage multiple Jira (including Atlassian Service Account scoped API tokens via API Gateway) and Freshservice/Freshdesk connections with optional AES-256-GCM encryption at rest (`SETTINGS_ENCRYPTION_KEY`) and unreadable-connection recovery.
- **Rich Data Sync**: Custom field mapping with lifecycle controls (`syncOnCreate`, `syncOnUpdate`, `defaultValueOnCreate`, `emptyFallback`), status/priority/user mapping, grouped trigger filters, public/internal comment and note sync, attachment transfer, inline image transfer & Jira ADF embedding, and Jira sub-task ⟷ Freshworks child-task mirroring.
- **Resilience & Recovery**: Persistent SQLite (WAL) background queue with exponential backoff, per-site HTTP 429 rate-limit parking and header-based pacing, persist-before-POST creation recovery with operator resolution intents, durable side-effect reservations, and manual link/unlink with rediscovery suppression.
- **Operations & Observability**: Web dashboard with 6-stage rule setup wizard, rule dry-run preview, bulk historical migration, Inbox for failing/blocked work, Maintenance Pause, Poll Now, scheduled online SQLite backups (plus optional off-site `rclone` sidecar), multi-channel failure alerts (Slack, Teams, Discord, Webhooks), `/api/health/details`, and Prometheus `/api/metrics`.
- **Security Hardening**: HttpOnly `SameSite=Strict` session cookies, same-origin CSRF protection, IP login lockout, SSRF-safe attachment downloads, and redacted sync logs.

[Unreleased]: https://github.com/otolochko/jira-freshservice-sync/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/otolochko/jira-freshservice-sync/releases/tag/v1.0.0
