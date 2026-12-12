# AGENTS.md — Jira ⟷ Freshworks Sync Hub

## Project Summary

Self-hosted, enterprise-grade bidirectional synchronization engine between **Atlassian Jira** (Cloud & Data Center) and **Freshworks** (Freshservice ITSM & Freshdesk Support). Built as a cost-effective, high-throughput, private alternative to commercial cloud sync platforms without Atlassian Forge limitations or per-user subscription fees.

**Tech Stack:** Node.js 22 LTS · Fastify v5 · TypeScript (ES2022 / NodeNext) · SQLite via better-sqlite3 (WAL mode) · Pino logging · Zod validation · Alpine.js + Tailwind CSS dashboard.

---

## Repository Structure

```
├── src/
│   ├── server.ts                          # Fastify bootstrap, plugins, retention timer, graceful shutdown
│   ├── types/index.ts                     # Global TypeScript types & interfaces
│   ├── db/database.ts                     # SQLite abstraction, schema (v2), migrations, connections, retention purge
│   ├── db/logRun.ts                       # Execution context that groups sync log entries by run
│   ├── db/backup.ts                       # Scheduled online SQLite backups, rotation, download guard
│   ├── db/retention.ts                    # Effective log retention (dashboard setting, env, default)
│   ├── db/maintenance.ts                  # Global maintenance pause (setting maintenance_paused)
│   ├── db/settingsCrypto.ts               # AES-256-GCM encryption at rest for stored credentials
│   ├── routes/
│   │   ├── api.ts                         # Management REST API (85 routes under /api)
│   │   └── dashboard.ts                   # Session-gated HTML dashboard & /login routes + static assets
│   ├── fixtures/
│   │   └── external_config_demo.json      # Sample external configuration used by the verification test suites
│   ├── tests/                             # Node.js test-runner suites (*.test.ts), incl. externalImportVerification, advancedFeaturesVerification, resilienceVerification
│   └── services/
│       ├── setup/
│       │   ├── ruleTemplates.ts           # Starter rule templates offered by the setup wizard
│       │   └── autoMapping.ts             # Name/type-based field, value, status and priority suggestions
│       ├── sync/
│       │   ├── syncEngine.ts              # SyncEngine facade: per-connection clients, locks, resource dispatch, resync
│       │   ├── jiraToFresh.ts             # Jira → Freshworks event handler (create/update, conflict policy)
│       │   ├── freshToJira.ts             # Freshworks → Jira event handler (create/update, conflict policy)
│       │   ├── handlerContext.ts          # Engine capabilities passed to the event handlers
│       │   ├── handlerSteps.ts            # Steps identical in both handlers (diagnostics, schedule, pairing, record locks / RecordBusyError)
│       │   ├── inlineImageService.ts      # Inline image extraction & cross-platform transfer
│       │   ├── inlineMediaEmbedding.ts    # Jira ADF media embedding and media ID resolution
│       │   ├── descriptionImageSync.ts    # Jira description image transfer & embedding; Jira → Freshworks description comparison
│       │   ├── creationIntentService.ts   # Operator resolution and rejection of uncertain remote creations
│       │   ├── creationRecovery.ts        # Persist-before-POST creation with marker recovery
│       │   ├── manualLinkService.ts       # Manual link of an existing pair and unlink of a live pair
│       │   ├── sideEffectRecovery.ts      # Durable reservations for comment/attachment/task writes
│       │   ├── fieldMapping.ts            # Standard vs custom Freshworks field classification
│       │   ├── fieldMappers.ts            # Field value extraction, value mappings, custom-field mappers
│       │   ├── textTemplate.ts            # {{placeholder}} rendering (one pass), create-only title templates and their anchored strip
│       │   ├── labelTagMerge.ts           # Jira labels ⟷ Freshworks tags: filter, merge that keeps target-only items, set comparison
│       │   ├── triggerFilters.ts          # Trigger filter resolution and evaluation
│       │   ├── statusPriorityMapping.ts   # Status and priority resolution in both directions
│       │   ├── userMapping.ts             # Jira user ⟷ Freshworks agent resolution
│       │   ├── linkSnapshots.ts           # Checksums, mapping signatures, field snapshots, pending work and state of links
│       │   ├── linkRow.ts                 # Whitelisted link row of GET /api/links and the Inbox, side states of GET /api/links/:id/details; record URLs from readable connections
│       │   ├── commentSync.ts             # Comment and note delivery in both directions, comment header templates
│       │   ├── attachmentSync.ts          # Attachment transfer and the inline-image registry
│       │   ├── subtaskSync.ts             # Jira sub-task ⟷ Freshworks child-task mirroring
│       │   ├── sideEffectHelpers.ts       # Shared helpers for comment/attachment/subtask delivery
│       │   ├── jiraTransitions.ts         # Jira workflow transitions: transition fields, multi-step paths, partial-chain hops
│       │   ├── ruleMapping.ts             # Mapping core shared by the sync handlers and rule preview
│       │   ├── rulePreview.ts             # Read-only rule dry-run for one Jira issue or Freshworks ticket (saved rule or unsaved draft)
│       │   ├── freshRouting.ts            # New-record routing for Freshworks tickets
│       │   ├── freshResolveFields.ts      # Rule-defined fields added to the update that resolves/closes a ticket
│       │   └── scheduleHelper.ts          # Operating schedule in the rule's IANA time zone (working days, holidays, hours, DST-safe next window), ScheduleDeferredError
│       ├── jira/
│       │   ├── jiraClient.ts              # Jira REST API v3 client
│       │   └── adfHelper.ts              # ADF ↔ HTML/text bidirectional converter
│       ├── freshservice/
│       │   ├── freshClient.ts             # Freshworks REST API v2 client
│       │   └── freshPayload.ts            # Normalizes option IDs to JSON numbers in payloads
│       ├── http/
│       │   ├── attachmentDownloader.ts    # SSRF-safe, credential-safe attachment downloads
│       │   ├── logSafety.ts               # Safe error serialization and log redaction
│       │   ├── metadataList.ts            # Paged provider catalogues ({ items, truncated }) and their 60-second client cache
│       │   ├── securityHeaders.ts         # HTTP security headers and Content-Security-Policy
│       │   └── sessionAuth.ts             # HttpOnly session cookies, token digest binding, CSRF Origin check
│       ├── health/
│       │   ├── healthReport.ts, metrics.ts # Health evaluation (GET /api/health/details) and Prometheus metrics (GET /api/metrics)
│       │   └── inbox.ts                   # Inbox: failed and blocked work grouped and counted (GET /api/inbox, badge counts)
│       ├── polling/
│       │   └── pollingService.ts           # Scheduled incremental discovery and linked-record sweeps
│       ├── queue/
│       │   ├── queueWorker.ts             # Background SQLite queue: QUEUE_CONCURRENCY slots, fair claims, retries, backoff, busy-record waits, per-site 429 parking
│       │   ├── errorClassifier.ts         # HTTP/network error classification and cooldowns
│       │   └── rateLimitPause.ts          # Per-site HTTP 429 pauses and header-based request pacing
│       ├── migration/
│       │   ├── migrationEngine.ts         # Bulk historical backfill engine
│       │   ├── externalConfigImporter.ts  # External config → native rules importer
│       │   └── integrationTransfer.ts     # Native integration JSON export and import
│       └── notifications/
│           └── alertService.ts            # Multi-channel alerts (Slack, Teams, Discord, Opsgenie, Webhooks)
├── src/web/                               # Browser code (typed), bundled to public/assets by npm run build:web
│   ├── tsconfig.json                      # Browser TypeScript config (DOM types, no emit); excluded from the server build
│   ├── theme.ts                           # Pre-paint theme script for the dashboard and login page
│   ├── login.ts                           # Login page: sign-in request, 429 lockout countdown, token and theme toggles
│   ├── dashboard.ts                       # Dashboard entry: exposes syncApp(), lineChart() and createApiClient() as globals
│   ├── app.ts                             # syncApp(): the App type and the dashboard object composed from its parts
│   ├── compose.ts                         # Descriptor-preserving merge of the parts (getters and setters stay live)
│   ├── alpine.ts                          # Types of the Alpine magics and x-ref elements the code uses
│   ├── apiClient.ts                       # Per-dashboard API client (same-origin /api/, one redirect after a 401)
│   ├── lineChart.ts                       # SVG charts of the Activity section (x-data="lineChart(chart)")
│   ├── dto.ts                             # API response shapes the dashboard reads (shared ones re-exported from src/types)
│   ├── errorHints.ts                      # Error hint matcher: stored classifier text → fixed hint and the rule stage or connection to open
│   ├── wizardWarnings.ts                  # Non-blocking rule editor warnings that mirror runtime rules (Project Pitfalls §32)
│   └── parts/                             # Typed parts of the dashboard object, one per area, composed by app.ts
│       ├── shell.ts                       # Navigation, theme, session, logout, the 4-second poll with the Auto-refresh switch, and init() (the only one)
│       ├── confirm.ts                     # The one confirmation dialog: askConfirm()/answerConfirm(), never confirm()
│       ├── overview.ts                    # Overview cards, Inbox totals and rule polling status
│       ├── inbox.ts                       # Inbox tab: badge count, page loads, rule/connection jumps, resolve and reject of uncertain creations
│       ├── links.ts, manualLink.ts        # Synced issues tab: link list, pair details (GET /api/links/:id/details), pushes, Resync this pair, link, unlink and retire of a pair
│       ├── palette.ts                     # Command palette (Ctrl/⌘+K): tabs, rules, connections and pairs; navigates, prefills Manual sync, sends no write
│       ├── errorHints.ts                  # errorHintFor()/openErrorHint(): hint rows under stored errors and their jump to the rule editor or connection
│       ├── integrations.ts, rulePreview.ts, importExport.ts, migration.ts, connections.ts, alerts.ts, settings.ts, ...
│       └── wizard/                        # Rule editor: state, options, filters, mappings, editor (incl. Duplicate), metadata, catalogues, save (incl. the unsaved-changes guard), checks (Test JQL, Jira create screen, warnings), users (User mappings panel), schedule (operating schedule card: time zone, weekday toggles, holidays, live preview; rule list schedule summary)
├── scripts/
│   ├── build-web.mjs                      # esbuild bundling of src/web into public/assets (npm run build:web / dev:web)
│   ├── test-live.mjs                      # Live-instance test runner (npm run test:live)
│   ├── live-connections.mjs               # Reads/selects the Jira and Freshworks connections for the live runner
│   ├── live-comment-checks.mjs            # Live comment scenario checks
│   ├── live-field-checks.mjs              # Live field mapping scenario checks
│   ├── live-media-checks.mjs              # Live inline-media scenario checks
│   └── live-test-profile.mjs              # Live sandbox profile and lock helpers
├── public/
│   ├── index.html                         # Dashboard SPA markup (Alpine.js templates, Tailwind CSS); code in src/web
│   ├── login.html                         # Dedicated login page for HttpOnly cookie sessions
│   └── assets/                            # Generated by npm run build:web (git- and docker-ignored)
├── docs/                                  # Comprehensive documentation (see below, incl. testing-playbook.md)
├── Dockerfile                             # Multi-stage production build (Node 22 Alpine)
├── docker-compose.yml                     # Container orchestration with SQLite volume
├── docker-compose.live-test.yml           # Live-test container compose override
├── package.json                           # Dependencies & scripts
├── tailwind.config.cjs                    # Tailwind build config (CSS → public/tailwind.css)
├── tsconfig.json                          # TypeScript config (ES2022 / NodeNext)
├── tsconfig.build.json                    # Production TypeScript build config (excludes web/tests/fixtures)
├── .env.example                           # Environment variable template
├── .env.live-test.example                 # Live-test environment variable template
└── .nvmrc                                 # Node version (22.23.5)
```

---

## Documentation Index

All detailed documentation lives in the [`docs/`](docs/) directory:

| Document | Description |
|---|---|
| [**Architecture**](docs/architecture.md) | High-level system design, Mermaid data-flow diagrams, module descriptions, anti-loop mechanisms (bot filtering, SHA-256 checksums, mutex locks, pairing signatures), conflict resolution strategies, and full technology stack. |
| [**API Reference**](docs/api-reference.md) | Complete REST API specification — 30+ endpoints with HTTP methods, request/response schemas, cURL examples. Covers health, settings, connections (credential verification), integration CRUD, creation intents, sync links, migration, audit logs, manual sync, queue inspection/retry, and polling status. |
| [**Sync Engine**](docs/sync-engine.md) | Deep-dive into the core bidirectional sync logic — event flow (Jira→Fresh, Fresh→Jira), connection-scoped identity, field mapping engine with lifecycle control, status/priority/user mapping, trigger filters, comment/attachment/inline-image sync, subtask mapping, and conflict resolution. |
| [**Database Schema**](docs/database.md) | SQLite schema reference — ER diagram, all 15 tables (settings, connections, integrations, sync_links, creation_intents, side_effect_intents, synced_tasks, synced_comments, synced_attachments, sync_logs, queue_jobs, migration_tasks, polling_state, sessions, ignored_records), indexes, TypeScript interfaces, and migration mechanism (schema v2 connection-scoped identity). |
| [**Configuration**](docs/configuration.md) | Environment variables, named Jira/Freshworks connections, application settings (notifications, retention), integration rule configuration (connections, direction, feature flags, field/status/priority/user mappings, trigger filters, subtask sync), and the 6-stage setup wizard. |
| [**External Integrations**](docs/external-integrations.md) | All external API interactions — Jira REST API v3 endpoints, Freshworks REST API v2 endpoints, ADF document format converter, and alert channel implementations (Slack Block Kit, Teams Workflows Adaptive Cards (legacy MessageCard), Discord rich embeds, Opsgenie / JSM Operations, Generic Webhooks with 2-min dedup and a per-destination cap). |
| [**Deployment**](docs/deployment.md) | Setup guide — prerequisites, local dev (`npm run dev`), production build, Docker multi-stage build, docker-compose with SQLite volume persistence, scheduled polling setup, and WAL mode data safety. |
| [**Migration**](docs/migration.md) | Historical bulk sync engine — dry-run preview, page-by-page batch processing, progress tracking, error handling, task cancellation. Plus external configuration importer with trigger filters, status/priority/user mappings, and lifecycle flags. |
| [**Tools & Scripts**](docs/tools-and-scripts.md) | NPM scripts (`build`, `start`, `dev`, `test`), verification test suites, Docker commands, and dashboard UI overview (grouped navigation, Overview, 6-stage wizard, dark console design system). |
| [**Scheduled Synchronization**](docs/polling.md) | Polling intervals, durable checkpoints, catch-up, linked-record sweeps, and API limits. |
| [**Live Testing**](docs/live-testing.md) | Running `npm run test:live` against Jira and Freshworks test instances. |
| [**Setup Guide**](docs/setup-guide-ua.md) | Step-by-step setup from installation to working synchronization. |
| [**Local Testing**](docs/local-testing-ngrok.md) | Local polling-based testing; no tunnel or public callback URL needed (file keeps its historical ngrok name). |
| [**Dashboard Design**](docs/ui-design.md) | Visual language of the dashboard (Vercel Geist-style tokens, fonts, icons, themes). |
| [**Project Pitfalls**](docs/project-pitfalls.md) | Living list of non-obvious invariants and past pitfalls (echo loops, duplicate uploads, lossy `[Image: X]` placeholders, visibility) with a planning checklist. Mandatory reading before planning features. |
| [**Testing**](docs/testing.md) | Test infrastructure (Node.js test runner), external import verification suite, advanced features verification (InlineImageService, ADF rendering, trigger filters, SQLite persistence), and step-by-step execution instructions. |
| [**Testing Playbook**](docs/testing-playbook.md) | Full automated suite map (`src/tests/` and `scripts/`), coverage measurement, CI checks, and live/manual testing procedures. |

Write repository documentation in English.

---

## Key Concepts for AI Agents

### Planning Rule: Project Pitfalls (mandatory)

- Before planning any non-trivial feature or fix that writes to Jira or Freshworks, read [`docs/project-pitfalls.md`](docs/project-pitfalls.md) and answer its planning checklist explicitly in the plan (echo loops, duplicates, lossy representations, visibility, recovery). If an answer is uncertain, the plan must say how it will be verified.
- Keep that file current without being asked: when a new pitfall or invariant is discovered — by the agent alone or together with the maintainer — add or update an entry (rule, why, how to check) in the same change.

### Architecture at a Glance

```
PollingService → Jira/Freshworks APIs → SQLite Queue → QueueWorker → SyncEngine → Provider APIs
       ↓                                                                  ↓
SQLite polling_state                                        Links, snapshots, deduplication, logs
```

See [Scheduled Synchronization](docs/polling.md) for checkpoints, catch-up and API limits.

### Anti-Loop Defense (4 Layers)

1. **Bot Account Filtering** — skips comments/notes authored by the sync service; polled field updates use snapshots and conflict policies
2. **SHA-256 State Hashing** — compares payload checksums to skip no-op updates
3. **In-Memory Mutex Locks** — linked records share `link:ID` across both directions; new records use connection-scoped `jira:CONNECTION_ID:KEY` / `fresh:CONNECTION_ID:ID` (an unlinked Jira issue also `jiraid:JIRA_SITE:ISSUE_ID`, shared by connections to the same site). A key held by another run, or released after this run read its source record, throws `RecordBusyError` before any write; the queue postpones the job without using an attempt and re-runs it with a fresh read (Project Pitfalls §35).
4. **Pairing Comment Signatures** — detects `[###jira-sync-hub:...]` markers to avoid comment ping-pong

### Conflict Resolution Strategies

- `LAST_WINS` — most recent change wins (default)
- `JIRA_WINS` — Jira is the source of truth
- `FRESH_WINS` — Freshworks is the source of truth

### Important Files to Understand First

1. [`src/services/sync/jiraToFresh.ts`](src/services/sync/jiraToFresh.ts) and [`freshToJira.ts`](src/services/sync/freshToJira.ts) — the two event handlers, the heart of the system; [`syncEngine.ts`](src/services/sync/syncEngine.ts) is the facade that wires them
2. [`src/types/index.ts`](src/types/index.ts) — all TypeScript interfaces and enums
3. [`src/db/database.ts`](src/db/database.ts) — database schema and query layer
4. [`src/routes/api.ts`](src/routes/api.ts) — full management API surface
5. [`src/server.ts`](src/server.ts) — application entry point

### Development Commands

```bash
npm install          # Install dependencies
npm run dev          # Start dev server with hot-reload (tsx watch)
npm run build        # Build Tailwind CSS (public/tailwind.css) + browser code (public/assets) + compile TypeScript → ./dist
npm run build:css    # Build Tailwind CSS once (public/tailwind.css)
npm run dev:css      # Watch Tailwind CSS while editing public/index.html
npm run build:web    # Type-check src/web and bundle it with esbuild into public/assets
npm run dev:web      # Rebuild public/assets on every change in src/web
npm start            # Run production server
npm run lint         # ESLint correctness rules (no formatting) over src/ and scripts/
npm run test:coverage  # Build, then run the compiled suite with Node's built-in coverage report
npm test             # Build CSS/TypeScript, run all node:test suites in src/tests (incl. the three verification suites)
npm run test:live    # Build, then run scripts/test-live.mjs against the configured live instances

# Docker
docker compose up -d          # Start containerized service
docker compose logs -f        # Follow logs

# Verification
npx tsx --test src/tests/externalImportVerification.test.ts   # Validate external configuration importer
npx tsx --test src/tests/advancedFeaturesVerification.test.ts # Validate sync features
npx tsx --test src/tests/resilienceVerification.test.ts       # Validate error handling and editmeta
```

### Runtime & Implementation Boundaries

- Configure `MANAGEMENT_API_TOKEN` before startup; `/api/health` is public. Browsers sign in at `/login` (`POST /api/login`) to obtain an `HttpOnly`, `SameSite=Strict` session cookie (`sync_hub_session`, `Secure` when `req.protocol === 'https'`), backed by SHA-256 hashes in SQLite `sessions` bound to the active management token with fixed TTL `SESSION_TTL_HOURS` (1–168h, default 24h); `POST /api/logout` revokes the session. API endpoints accept either the session cookie or `Authorization: Bearer`; cookie-authenticated mutations, login, and logout enforce an exact same-origin `Origin` check (`403` otherwise; behind a TLS proxy configure `TRUST_PROXY`). Failed `POST /api/login` and `Bearer` attempts share the 20/5m IP lockout (`429`); expired/missing cookies do not consume attempts. Only isolated loopback development can opt into `ALLOW_INSECURE_LOCAL=true`, which skips login and Bearer checks.
- Jira and Freshworks credentials live in the SQLite `connections` table (several named connections, managed on the dashboard's Connections tab or `/api/connections`); notification credentials live in settings. `JIRA_*`, `FRESH_*`, and `ALERT_*` environment variables are not read. Legacy `jira_config` / `fresh_config` settings rows are ignored (left in place, not migrated).
- Optional `SETTINGS_ENCRYPTION_KEY` encrypts every `connections.config` (Jira/Freshworks credentials) and the `notification_config` setting (`enc:v1:` AES-256-GCM, `src/db/settingsCrypto.ts`); plaintext rows are encrypted at startup, a wrong key makes startup fail (checked against `connections.config` and `notification_config`; the legacy, unread `jira_config` / `fresh_config` rows are not checked), and without a key values stay plaintext with a startup warning. After a lost key, start without it, replace (or delete) every connection that cannot be read and discard the alert destinations, then start with a new key (Project Pitfalls §25).
- Each integration references one Jira and one Freshworks connection (`jiraConnectionId`/`freshConnectionId`); `SyncEngine.getClients(integrationId)` caches one client per connection. Link identity is connection-scoped: `sync_links` is unique on `(jira_connection_id, jira_issue_key)` and `(fresh_connection_id, fresh_ticket_id)`, so 1:1 linking holds within a connection; `synced_tasks` and `creation_intents` are scoped the same way (schema v2, a gated table rebuild; legacy rows carry `''` and are backfilled when connections are first assigned). Across connections to the same site (Jira `baseUrl`, Freshworks domain + platform) 1:1 linking is enforced in code, not by these constraints: `findSameSiteHolder` treats a record linked or being created through one connection as linked by every other, and an unreadable connection of the same type counts as the same site, so no integration creates or manually links a second counterpart (Project Pitfalls §18). Integrations without connections are skipped by polling (`No Jira/Freshworks connection assigned`); a rule whose connection cannot be read (`ConnectionUnreadableError`: encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) gets `<Jira|Freshworks> connection "…" (…) cannot be read: …` (a fixed next step, never the stored text) on its own directions and the pass goes on (Project Pitfalls §25). Such a connection stays visible and can be repaired (JFSHD-142): `GET /api/connections` lists it as `{ id, name, type, createdAt, updatedAt, usedBy, unreadable: true, error }` (no `config`), `POST /api/connections/:id/test` answers 409, and `PUT /api/connections/:id` replaces its whole configuration (nothing stored is reused, so the secret is required; with links or open creation intents it needs `confirmSiteChange: true`, because the old site cannot be compared with the new one); `POST /api/integrations` reads the configurations only for an enabled rule, so a rule using it can still be saved (and so disabled) with `enabled: false`, while an enabled save answers 409 `The rule cannot be saved enabled: …`. Changing the connections of an integration that has links, a running sync job or historical migration, or open (non-rejected) creation intents, or deleting a connection in use, returns 409; so does `PUT /api/connections/:id` when it moves a connection that has links or open creation intents to another site (Jira `baseUrl`, Freshworks `domain`/`platform`) without `confirmSiteChange: true`. Metadata routes (`/api/jira/*`, `/api/fresh/metadata`) require `?connectionId=` (`POST /api/jira/jql/test` takes `connectionId` in its JSON body) and answer 409 with the fixed reason for an unreadable connection of their type (400 for one of the other type), as do both rule previews (`/api/integrations/:id/preview`, `/api/integrations/preview-draft`); `POST /api/sync/manual` needs an `integrationId` when more than one integration could match.
- Observability: `GET /api/health` (public, used by the Docker HEALTHCHECK) probes SQLite and returns 503 `{ status: 'error', timestamp }` when it fails. `GET /api/health/details` (`src/services/health/healthReport.ts`: polling errors/staleness, failed or stuck queue jobs, backup problems, rules with invalid configuration (area `rules`), saved alert destinations that cannot be read (area `alerts`, also while paused); `ok`/`degraded` 200, `error` 503) and `GET /api/metrics` (`src/services/health/metrics.ts`, hand-written Prometheus text 0.0.4, gauges from SQLite at scrape time, in-memory counters from `QueueWorker.getOutcomeCounts()` and `RateLimitPause.pauseCounts()`) require the management token like every other route; only the exact path `/api/health` is exempt. `GET /api/inbox` (`src/services/health/inbox.ts`, JFSHD-118) lists everything failing or blocked in six groups (system (also `ALERTS_UNREADABLE` for alert destinations that cannot be read), rules (also rule rows whose configuration cannot be parsed, `invalid: true`), polling, intents, links, jobs), read-only and without provider calls, with each FAILED job counted once (under its pair or creation intent by queue dedup key, otherwise on its own); `/api/health/details` carries its counts as `inbox` (from the same snapshot) for the sidebar badge, and its items never change health `status` or `problems`. See [API Reference](docs/api-reference.md#get-apiinbox) and [Project Pitfalls §22](docs/project-pitfalls.md).
- Inbound webhook routes are removed. Automatic sync uses outbound polling; notification webhooks remain outbound alert destinations.
- Manual link and unlink (JFSHD-108): `POST /api/integrations/:id/links` pairs an existing Jira issue with an existing Freshworks ticket without copying anything by default (baselines from both records, existing comments/notes/attachments seeded as seen, `409` when sub-task sync would mirror existing children until `allowSubtaskMirroring: true`); `POST /api/integrations/:id/links/:linkId/unlink` removes a live pair with no remote call, deletes its `PENDING`/`FAILED` jobs, side-effect intents and resolved creation intents, and with `suppressRediscovery: true` adds both records to the rule's `ignored_records`, which both handlers' create branches and the Freshworks poller honour. `DELETE /api/integrations/:id/links/:linkId` (both records gone) runs the same cleanup. See [Sync Engine §17](docs/sync-engine.md#17-manual-link-unlink--ignored-records) and [Project Pitfalls §17](docs/project-pitfalls.md).
- Run one server process per database. Startup recovers interrupted queue jobs and marks interrupted migrations failed; SIGINT/SIGTERM stops every queue slot from claiming at once, then waits up to 60 s for all running queue jobs (up to `QUEUE_CONCURRENCY`) and other background work, then forces exit (code 1); historical migrations do not automatically resume a pagination checkpoint.
- Operating schedules (JFSHD-112) are evaluated in the rule's `scheduleTimezone` (IANA name, absent = UTC, a stored name the runtime does not know reads as UTC): the local day must be in `workingDays` (0 = Sunday; absent = Monday–Friday when `workingOnWeekends === false`, otherwise every day) and not in `holidayDates` (local `YYYY-MM-DD`), and the local time inside `workingHoursFrom`–`workingHoursTo` (the instant's own day decides for overnight windows). `isWithinSchedule` in `src/services/sync/scheduleHelper.ts` is the single implementation for polling, the queue, Poll Now, health and the dashboard preview; its `nextAvailable` is the first allowed instant after now, confirmed by the same check, so DST gaps and repeated hours never give a zero, negative or endless deferral ([Project Pitfalls §37](docs/project-pitfalls.md)). Schedule deferrals do not consume retries; manual sync and migration bypass schedule checks.
- Maintenance pause (JFSHD-121): `GET/POST /api/settings/maintenance` (`{ paused }`; setting `maintenance_paused`, `src/db/maintenance.ts`, read on every check, so it survives restarts; Settings tab card and an amber banner on every tab) holds polling, the queue worker and historical migrations without touching `rule.enabled`. The worker claims nothing in any slot (no attempt used, no outcome counted; running jobs finish), polling starts no pass and a running direction stops at its next page without completing (checkpoint kept, no `polling_state` writes), a running migration finishes the item it is on and waits before its next page or item (still RUNNING, cancellable) and a new start returns 409 (dry run allowed). Manual pushes, resyncs, retries, manual sync and creation-intent resolutions and rejections are accepted and wait in the queue; a manual link with pairing artifacts (written inline, not queued) returns 409, without them it is accepted. While paused, health raises no polling or waiting-queue problem, the Inbox drops its polling and `QUEUE_STALE` items (same report snapshot), `sync_hub_maintenance_paused` is 1 and `sync_hub_integration_active` 0; after a resume both checks count from `resumedAt` (metrics export it as `sync_hub_maintenance_resumed_timestamp_seconds` for alert rules) ([Project Pitfalls §23](docs/project-pitfalls.md)).
- Queue concurrency (JFSHD-124): `QUEUE_CONCURRENCY` (1–10, default 3; a value that is not a positive number gives 3, fractions are floored) sets how many jobs `QueueWorker` runs at once, each slot claiming one job at a time. `queue_jobs.priority` holds the tier (`QUEUE_PRIORITY`, lower first, strict): `MANUAL` 10 (`MANUAL_SYNC`, a manual link's initial sync, `POST /api/integrations/:id/links/:linkId/resync`, creation-intent resolve and reject requeues), `DISCOVERY` 20 (polling discovery, handler follow-ups), `RESYNC` 30 (`POST /api/integrations/:id/resync`), `SWEEP` 40 (linked-record sweep); an enqueue of a waiting record raises it, never lowers it. The worker's claim (`claimNextJob(fairness)`) skips PENDING jobs whose dedup key a running job holds, lets RESYNC and SWEEP jobs hold at most N−1 slots (N ≥ 2), and within the most urgent tier picks the integration (`queue_jobs.integration_id`) with the fewest running jobs, then the one claimed least recently, then the oldest job. Each slot has its own 15-minute watchdog; the first trip exits the process. Slots share each site's pacing budget and every running attachment transfer buffers up to 25 MB, so lower the value for low rate-limit plans or small containers ([Project Pitfalls §35](docs/project-pitfalls.md)).
- Queue retries: gateway outage, network and auth (401/403) errors get 12 attempts with exponential backoff capped at 300 s (the classifier delay is a floor); auth errors raise one alert on the first rejection. HTTP 429 pauses only the site it came from (the connection the client tagged the error with, or both connections of the integration when untagged; connections with the same `connectionSiteKey` share the pause) until `Retry-After` (or Jira `X-RateLimit-Reset`, capped at 15 minutes): the PENDING jobs of integrations using that site are parked until then without consuming an attempt, polling skips the directions that call it, and historical migration waits it out before its next call to it; other connections keep running. Clients built by `SyncEngine.getClients` also pace themselves from the provider headers (Freshworks `X-Ratelimit-Total`/`X-RateLimit-Remaining`, Jira `X-RateLimit-NearLimit` or `X-RateLimit-Remaining` below 20% of `X-RateLimit-Limit`), waiting at most 10 s per request and never failing one ([Project Pitfalls §20](docs/project-pitfalls.md)). Other transient errors stop at the job's own `maxAttempts`; 400/404/405/413/422 fail immediately. A job whose record another run holds (`RecordBusyError`) is postponed 5 s, doubling per consecutive wait up to 60 s (plus jitter), without consuming an attempt, alert or log entry (`last_error` `Waiting for another sync of the same record`); after 30 minutes of waiting (twice the watchdog) it takes the normal retry path and ends FAILED with an alert. Sync jobs (`POLL_SYNC`, `MANUAL_SYNC`, `RESYNC_LINK`) of an existing integration without usable Jira/Freshworks connections, or whose connection cannot be read, are postponed by 60 s without consuming an attempt, alert or failed log entry, so they run once the operator assigns connections (or the connection can be read again). Failed jobs can be requeued via `POST /api/queue/retry-all` or `/api/queue/:id/retry`.
- Alert channels: Slack, Teams (`TEAMS_WORKFLOW` Adaptive Card; legacy `TEAMS` MessageCard, deprecated), Discord, Opsgenie / JSM Operations (`OPSGENIE`, `apiKey` and `opsgenieRegion` instead of a webhook URL; the key is never returned) and generic webhooks. Alerts are sent without blocking the caller, deduplicated per entity for 2 minutes and capped at 10 per 10 minutes per destination (with a suppressed-count note); `notifyOnFailure` and `notifyOnPermanentFailOnly` are honoured. `AlertService.sendFailureAlert` never rejects: when the saved destinations (setting `notification_config`) cannot be read (`NotificationsUnreadableError`: encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid; nothing is written then) it logs the fixed reason once and sends nothing. `GET /api/notifications` then answers `{ notifications: [], unreadable: true, error }`, every other notification route 409 with the reason, and `POST /api/notifications/discard` replaces them with none (409 while they can be read) ([Project Pitfalls §25](docs/project-pitfalls.md)).
- Backups: `src/db/backup.ts` writes online SQLite backups (`db.backup()`) to `<dirname(DB_PATH)>/backups/` (`./data/backups` on the host) as `sync-YYYYMMDDTHHMMSSZ.db` (UTC, temp file then atomic rename, mode 0600). Setting `backup_config` `{ enabled, intervalHours, keep }` defaults to enabled, 24 h, keep 7 (1–168 h, 1–90); a timer checks every 10 minutes (first check about 2 minutes after startup), rotation keeps the newest N matching files and touches nothing else, failures raise a "Database backup failed" alert. Dashboard download (`GET /api/backups/:name/download`) is allowed only when `SETTINGS_ENCRYPTION_KEY` is set. Off-site copies use the optional `backup-offsite` rclone sidecar (`docker compose --profile offsite up -d`, copy-only). There is no restore in the UI; restore is a manual procedure, see [Deployment](docs/deployment.md#restore-procedure).
- Retention: `src/server.ts` purges COMPLETED queue jobs (24 h), FAILED jobs (30 d) and `sync_logs` (30 d) about a minute after startup and hourly; resolved, linked creation intents are purged with the failed-job retention (unresolved and rejected ones never); override with `RETENTION_COMPLETED_JOBS_HOURS`, `RETENTION_FAILED_JOBS_DAYS`, `RETENTION_LOGS_DAYS`. A log retention saved in the dashboard (`retention_config`, 1-365 days) takes precedence over `RETENTION_LOGS_DAYS` and applies at the next purge.
- `pollingIntervalSeconds` defaults to 120 (30–86400). `polling_state` retains per-integration/direction checkpoints. Initial activation checks roughly the last five minutes; older unlinked records require Bulk Migration.
- Linked records are swept on a successful cycle in two groups, each with its own switch and interval per integration (`linkedSweep`, 1–10080 minutes): active pairs (default every fifteen minutes, or each cycle with `resyncChecks`) and closed pairs (Freshworks ticket Resolved/Closed or in one of the rule's `freshClosedStatuses`, and Jira issue in a Done status, default every 24 hours). The group is decided from the link's snapshots without a remote call (`isClosedLink` in `src/services/sync/linkSnapshots.ts`); unknown state and pairs with unfinished work count as active. `POST /api/integrations/:id/resync` remains an explicit manual action; it queues one `RESYNC_LINK` job per link in the `RESYNC` tier and returns 202. `POST /api/integrations/:id/links/:linkId/resync` (JFSHD-104, optional `direction`) forces one pair: a `MANUAL`-tier `RESYNC_LINK` job (202 `{ jobId, queued }`, a waiting job of the pair is returned; the dashboard's **Resync this pair** sends it without a direction, JFSHD-146), refused with 409 in the link states the push buttons refuse ([Project Pitfalls §13](docs/project-pitfalls.md)). Sweep jobs are queued in the `SWEEP` tier, the last one (claimed only when no manual, discovery or resync job is due; a discovered change raises a waiting one to `DISCOVERY`).
- Poll Now (JFSHD-121): `POST /api/integrations/:id/poll` (no body, 202 `{ success, coalesced, running, directions }`) makes the rule's directions due on the polling scheduler's next look (about a second when idle) through an in-memory request in `PollingService` (`requestPoll`); the route never runs a pass. It never bypasses a gate: 409 while paused for maintenance, for a disabled rule, without usable (or readable) connections, outside the operating schedule (`reason`, `nextAvailable`) or when every polled site is rate limited (`pausedUntil`); 503 when polling is not running. A request is consumed only when its direction is actually polled (and put back when a pause, disable or direction change abandons that cycle); during a running cycle of the rule it answers `running: true` and exactly one more cycle follows, while a pending, not yet taken request answers `coalesced: true` with `running: false` and runs once. After a restart it can skip a provider 429 window from before the restart (the rate-limit pause is in memory). `GET /api/integrations` adds `summary` (per rule: `links`, `pendingJobs`, `failedJobs`) and `invalid` (`{ id, name, enabled }` of rows whose configuration cannot be parsed, skipped by polling and sync and offered only for Delete; Project Pitfalls §25), and `GET /api/links?integrationId=` narrows the Synced issues list to one rule ([Project Pitfalls §24](docs/project-pitfalls.md)).
- `GET /api/polling/status` exposes discovery progress/errors. Automatic queue work uses `POLL_SYNC` / `POLLING`; checkpoint advancement means durable enqueue, not completed remote delivery.
- The Jira client uses REST API v3; its legacy search fallback is not a general Data Center REST v2 adapter.
- Jira scoped API tokens (Atlassian service accounts) use Basic `email:token` through `https://api.atlassian.com/ex/jira/{cloudId}`: the connection flag `apiGateway` makes the server read `cloudId` from `<site>/_edge/tenant_info` and store it; `baseUrl` stays the site URL (links, site identity). No OAuth. See [Project Pitfalls §16](docs/project-pitfalls.md).

### Coding Conventions

- **Language:** TypeScript with strict ES2022 / NodeNext module resolution
- **Framework:** Fastify v5 with plugin architecture
- **Database:** Synchronous `better-sqlite3` with WAL mode — no async DB calls
- **HTTP Client:** Axios for all external API calls (Jira, Freshworks, alert webhooks)
- **Logging:** Pino (structured JSON in production, pretty-print in development)
- **Validation:** Zod schemas for input validation
- **Error Handling:** Try/catch with structured error logging to `sync_logs` table
- **ID Generation:** `crypto.randomUUID()` for all entity IDs
- **Comments:** JSDoc-style comments on public functions and complex logic
- **Navigation:** keep the existing tab IDs in saved state and deep links. The visible labels for `dashboard`, `integrations`, `logs` and `alerts` are Overview, Sync rules, Activity logs and Notifications. Keep the desktop sidebar, mobile navigation and command palette consistent. Opening Manual sync and choosing a palette result must never submit a job.
- **Dashboard:** typed browser code in `src/web` (strict, no explicit `any`), bundled by esbuild; the markup stays in `public/index.html`. The dashboard object is composed from part factories by `compose()`, requests go through the per-dashboard `ApiClient`, confirmations go through `askConfirm` (one `<dialog>`, never `confirm()`), and API response types come from `src/types/index.ts` or `src/web/dto.ts`. See [Project Pitfalls §19](docs/project-pitfalls.md).

### Release Process (Weekly Cadence)

This project follows **Trunk-Based Development on `main`** with **weekly stable releases** and [Semantic Versioning](https://semver.org/).

- **Day-to-day work on `main`**:
  - Merge small, reviewed PRs into `main` via **Squash and merge** once CI ([`.github/workflows/test.yml`](.github/workflows/test.yml)) is green.
  - Use **Conventional Commits** for commit messages and PR titles (`feat:`, `fix:`, `perf:`, `docs:`, `refactor:`, `test:`, `chore:`; append `!` or include `BREAKING CHANGE:` for breaking changes).
  - Stable users run versioned releases (GitHub Releases and `ghcr.io/otolochko/jira-freshservice-sync` tags); `main` stays releasable for developers and early testers.
- **Cutting a weekly release** (mid-week, avoiding Fridays when possible):
  1. Confirm the working tree is clean on up-to-date `main` and CI is green on `origin/main`.
  2. Review all commits/PRs since the previous `v*` tag (`git log <last-tag>..HEAD --oneline`) and decide the next SemVer version (`patch` for fixes/maintenance, `minor` for backwards-compatible features, `major` for breaking changes).
  3. Bump `package.json` and `package-lock.json` without creating a tag yet: `npm version --no-git-tag-version <X.Y.Z>`.
  4. Update [`CHANGELOG.md`](CHANGELOG.md) in clear, user-facing English (Keep a Changelog format: *Highlights*, *Added*, *Changed*, *Fixed*, and *Upgrade Notes* whenever schema migrations, env vars, or breaking behaviors apply), and update the comparison links at the bottom.
  5. Run `npm run lint && npm test` locally (and run `npm run test:live:sandbox` before releasing changes that touch live Jira/Freshworks sync paths when sandbox credentials are available).
  6. Commit `package.json`, `package-lock.json`, and `CHANGELOG.md` as `chore(release): vX.Y.Z` and merge/push to `main`.
  7. Publish the GitHub Release from `main` using `gh release create vX.Y.Z --target main --title "vX.Y.Z" --notes-file <notes-file>` with the release's `CHANGELOG.md` section as the release notes.
  8. Verify [`.github/workflows/release.yml`](.github/workflows/release.yml) succeeds (`gh run watch`): it checks that the release tag matches `package.json`, runs lint/audit/tests, smoke-tests the container, and pushes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/otolochko/jira-freshservice-sync` with tags `X.Y.Z`, `X.Y`, `X`, and `latest` (stable releases only; prereleases publish only `X.Y.Z-rc.N`).
- **Hotfixes**: Release an out-of-band patch (`vX.Y.(Z+1)`) directly from `main` when `main` contains no unreleased breaking/incomplete work; otherwise branch from `vX.Y.Z` (`release/X.Y`), cherry-pick the fix, bump the patch version, and tag from that branch.
