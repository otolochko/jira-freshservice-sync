# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
