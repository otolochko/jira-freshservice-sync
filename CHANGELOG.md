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

### Fixed

- **Retried creations no longer look stuck at once**: when a rejected creation is attempted again, its start time now restarts, so the Inbox no longer lists the new attempt as an uncertain creation while it runs, and the Freshworks marker search after a lost response starts from the new attempt.

### Upgrade Notes

- Startup creates two new `sync_logs` indexes (`idx_logs_jira_key`, `idx_logs_fresh_id`). On a large log table the first start after the upgrade takes a little longer.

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
